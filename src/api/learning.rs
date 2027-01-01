//! 私有学习记录的同步协议。账号只从认证过的设备会话取得。
//! 作答与错题操作保留有序历史，收藏、笔记和断点独立保留各自的最新值。
mod mirror;
pub(super) mod options;
pub(super) mod omissions;
mod progress;
use super::{devices::Device, manage, ApiError, AppState};
use axum::{extract::State, Extension, Json};
pub(super) use mirror::{answer, claim, marks, preferences, status, sync, wrong};
pub(super) use progress::{position, positions};
use rand::{rngs::OsRng, Rng};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::HashSet,
    time::{SystemTime, UNIX_EPOCH},
};

const PAGE: usize = 256;
const UNIT: usize = 2 * 1024 * 1024;
const BUDGET: usize = 3 * 1024 * 1024;
fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}
fn malformed() -> ApiError {
    ApiError::bad("学习记录格式异常，请检查设备时间或更新应用。")
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Event {
    id: String,
    at: i64,
    key: String,
    data: Change,
}
#[derive(Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
enum Change {
    Answer {
        mode: String,
        answer: String,
        correct: bool,
        ms: i64,
        date: String,
    },
    Wrong {
        mastered: bool,
        date: String,
    },
    Star {
        value: bool,
    },
    Note {
        text: String,
    },
    Resume {
        mode: String,
        index: usize,
        elapsed: i64,
        order: Vec<usize>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        mixed: Vec<String>,
        work: Vec<(usize, String, bool)>,
        label: String,
        started: bool,
    },
}
impl Change {
    fn name(&self) -> &'static str {
        match self {
            Self::Answer { .. } => "answer",
            Self::Wrong { .. } => "wrong",
            Self::Star { .. } => "star",
            Self::Note { .. } => "note",
            Self::Resume { .. } => "resume",
        }
    }
    fn compact(&self) -> bool {
        !matches!(self, Self::Answer { .. } | Self::Wrong { .. })
    }
}
fn is_hex(value: &str, len: usize) -> bool {
    value.len() == len && value.bytes().all(|b| b.is_ascii_hexdigit())
}
fn valid_date(date: &str) -> bool {
    date.len() == 19
        && date.bytes().enumerate().all(|(i, b)| match i {
            4 | 7 => b == b'-',
            10 => b == b' ',
            13 | 16 => b == b':',
            _ => b.is_ascii_digit(),
        })
}
impl Event {
    fn validate(&self) -> Result<(), ApiError> {
        if !is_hex(&self.id, 32)
            || !is_hex(&self.key, 64)
            || self.at <= 0
            || self.at > now() + 86_400_000
        {
            return Err(malformed());
        }
        let valid = match &self.data {
            Change::Answer {
                mode,
                answer,
                ms,
                date,
                ..
            } => mode.len() <= 64 && answer.len() <= 256 * 1024 && *ms >= 0 && valid_date(date),
            Change::Wrong { date, .. } => valid_date(date),
            Change::Note { text } => text.chars().count() <= 2000,
            Change::Star { .. } => true,
            Change::Resume {
                order,
                mixed,
                index,
                elapsed,
                work,
                mode,
                label,
                ..
            } => {
                let mut ranks = HashSet::new();
                (mixed.is_empty()
                    || (mixed.len() == order.len()
                        && mixed.iter().all(|k| is_hex(k, 64))
                        && order.iter().all(|i| *i < mixed.len())))
                    && order.len() <= 100_000
                    && work.len() <= order.len()
                    && mode.len() <= 64
                    && label.len() <= 160
                    && *index < order.len().max(1)
                    && *elapsed >= 0
                    && *elapsed < 10_000_000_000_000
                    && order.iter().all(|i| *i < 1_000_000 && ranks.insert(*i))
                    && work
                        .iter()
                        .all(|(i, a, _)| a.len() <= 256 * 1024 && ranks.remove(i))
            }
        };
        if !valid {
            return Err(malformed());
        }
        Ok(())
    }
    fn fresh(key: String, at: i64, data: Change) -> Self {
        Event {
            id: format!("{:032x}", OsRng.gen::<u128>()),
            at,
            key,
            data,
        }
    }
}

pub(super) fn init_server(db: &Connection) -> rusqlite::Result<()> {
    options::init(db)?;
    db.execute_batch("CREATE TABLE IF NOT EXISTS cloud_study(
        seq INTEGER PRIMARY KEY AUTOINCREMENT,account INTEGER NOT NULL REFERENCES cloud_accounts(id) ON DELETE CASCADE,
        eid TEXT NOT NULL,stamp INTEGER NOT NULL,ref TEXT NOT NULL,kind TEXT NOT NULL,data TEXT NOT NULL,
        UNIQUE(account,eid));
        CREATE INDEX IF NOT EXISTS cloud_study_history ON cloud_study(account,seq);
        CREATE INDEX IF NOT EXISTS cloud_study_state ON cloud_study(account,ref,kind,stamp,eid);
        CREATE TABLE IF NOT EXISTS cloud_study_size(account INTEGER PRIMARY KEY REFERENCES cloud_accounts(id) ON DELETE CASCADE,
            bytes INTEGER NOT NULL);
        CREATE TRIGGER IF NOT EXISTS cloud_study_add AFTER INSERT ON cloud_study BEGIN
          INSERT INTO cloud_study_size(account,bytes) VALUES (NEW.account,length(CAST(NEW.data AS BLOB))+256)
          ON CONFLICT(account) DO UPDATE SET bytes=bytes+excluded.bytes;
        END;
        CREATE TRIGGER IF NOT EXISTS cloud_study_sub AFTER DELETE ON cloud_study BEGIN
          UPDATE cloud_study_size SET bytes=bytes-length(CAST(OLD.data AS BLOB))-256 WHERE account=OLD.account;
        END;")?;
    prepare_study_stats(db)
}

pub(super) fn prepare_study_stats(db: &Connection) -> rusqlite::Result<()> {
    // 旧版事件没有原卷或填空数，汇总时只能排除确认全空的考试答案。
    // SQLite 默认 trim 只去掉半角空格，这里与客户端 str::trim 使用相同的空白字符。
    // 临时视图只供本站统计，增量同步、事件 ID 和容量统计继续读取原表。
    db.execute_batch(
        "CREATE TEMP VIEW IF NOT EXISTS cloud_learning_events AS
         SELECT * FROM main.cloud_study
         WHERE CASE
           WHEN kind <> 'answer' OR NOT json_valid(data) THEN 1
           WHEN json_extract(data,'$.mode') IS 'exam' AND json_type(data,'$.answer') IS 'text'
             THEN trim(json_extract(data,'$.answer'),
                  char(9,10,11,12,13,32,133,160,5760,8192,8193,8194,8195,8196,8197,8198,
                       8199,8200,8201,8202,8232,8233,8239,8287,12288)) <> ''
           ELSE 1 END;",
    )
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Batch {
    #[serde(default)]
    memorize: bool,
    after: i64,
    events: Vec<Event>,
}

// 返回冻结在同一事务内的一页。服务端序号只作为游标，冲突按事件发生时间及唯一编号裁决。
pub(super) async fn exchange(
    State(st): State<AppState>,
    Extension(device): Extension<Device>,
    Json(input): Json<Batch>,
) -> Result<Json<Value>, ApiError> {
    if input.after < 0 || input.events.len() > PAGE {
        return Err(malformed());
    }
    for e in &input.events {
        e.validate()?;
    }
    let db = st.db.lock().unwrap();
    let tx = db.unchecked_transaction()?;
    manage::identity(&tx, device)?;
    let uid = device.1;
    tx.execute("INSERT INTO cloud_activity(account,synced) VALUES (?1,unixepoch())
        ON CONFLICT(account) DO UPDATE SET synced=excluded.synced WHERE synced<excluded.synced-60",[uid])?;
    let mut accepted = 0;
    for e in &input.events {
        let encoded = serde_json::to_string(&e.data)?;
        if encoded.len() > UNIT {
            return Err(ApiError::bad("单条进度超过 2 MB。"));
        }
        // 老客户端只有一个练习位置，同步时不能让背题覆盖普通练习。
        let kind = match &e.data {
            Change::Resume {mode, ..} if mode == "memorize" => "memorize",
            _ => e.data.name(),
        };
        if e.data.compact() {
            let prior: Option<(i64, String)> = tx
                .query_row(
                    "SELECT stamp,eid FROM cloud_study WHERE account=?1 AND ref=?2 AND kind=?3",
                    params![uid, e.key, kind],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()?;
            if let Some((stamp, id)) = prior {
                if (stamp, &id) >= (e.at, &e.id) {
                    continue;
                }
                tx.execute(
                    "DELETE FROM cloud_study WHERE account=?1 AND eid=?2",
                    params![uid, id],
                )?;
            }
        }
        accepted += tx.execute(
            "INSERT INTO cloud_study(account,eid,stamp,ref,kind,data) VALUES (?1,?2,?3,?4,?5,?6)
            ON CONFLICT(account,eid) DO NOTHING",
            params![uid, e.id, e.at, e.key, kind, encoded],
        )?;
    }
    if accepted > 0
        && tx.query_row(
            "SELECT bytes FROM cloud_study_size WHERE account=?1",
            [uid],
            |r| r.get::<_, i64>(0),
        )? > 256 * 1024 * 1024
    {
        return Err(ApiError::bad(
            "此账号的学习记录已达服务端容量上限，待同步记录仍保留在本机。",
        ));
    }
    let mut events = Vec::new();
    let mut after = input.after;
    let mut more = false;
    let mut size = 0;
    {
        let mut stmt = tx.prepare(
            "SELECT seq,eid,stamp,ref,data FROM cloud_study
            WHERE account=?1 AND seq>?2 AND (?4 OR kind<>'memorize') ORDER BY seq LIMIT ?3",
        )?;
        let mut rows = stmt.query(params![uid, after, PAGE as i64 + 1, input.memorize])?;
        while let Some(r) = rows.next()? {
            let data: String = r.get(4)?;
            size += data.len() + 192;
            if events.len() == PAGE || size > BUDGET {
                more = true;
                break;
            }
            after = r.get(0)?;
            events.push(Event {
                id: r.get(1)?,
                at: r.get(2)?,
                key: r.get(3)?,
                data: serde_json::from_str(&data)?,
            });
        }
    }
    tx.commit()?;
    Ok(Json(
        json!({"account_id":uid,"events":events,"after":after,"more":more,"accepted":accepted}),
    ))
}
