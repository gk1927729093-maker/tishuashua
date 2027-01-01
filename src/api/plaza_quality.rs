//! 广场评分只给出总分和人数。收藏、订阅和反馈归账号所有，不带出本机学习记录。
use super::{accounts, cloud, devices::Device, manage, profiles, ApiError, AppState};
use axum::{
    extract::State,
    http::{HeaderMap, StatusCode},
    Extension, Json,
};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::Deserialize;
use serde_json::{json, Value};

const ENDPOINT: &str = "/api/cloud/plaza-quality";

pub(super) fn init(db: &Connection) -> rusqlite::Result<()> {
    db.execute_batch("CREATE TABLE IF NOT EXISTS plaza_marks(
        bank INTEGER NOT NULL REFERENCES cloud_banks(id) ON DELETE CASCADE,
        uid INTEGER NOT NULL REFERENCES cloud_accounts(id) ON DELETE CASCADE,
        rating INTEGER CHECK(rating BETWEEN 1 AND 5),
        favorite INTEGER NOT NULL DEFAULT 0 CHECK(favorite IN (0,1)),
        seen INTEGER CHECK(seen>0),
        PRIMARY KEY(bank,uid)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS plaza_marks_mine ON plaza_marks(uid,bank);
    CREATE TABLE IF NOT EXISTS plaza_feedback(
        bank INTEGER NOT NULL REFERENCES cloud_banks(id) ON DELETE CASCADE,
        uid INTEGER NOT NULL REFERENCES cloud_accounts(id) ON DELETE CASCADE,
        revision INTEGER NOT NULL CHECK(revision>0), category TEXT NOT NULL,
        message TEXT NOT NULL, changed INTEGER NOT NULL DEFAULT(unixepoch()),
        PRIMARY KEY(bank,uid)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS plaza_feedback_mine ON plaza_feedback(uid);
    CREATE INDEX IF NOT EXISTS plaza_feedback_latest ON plaza_feedback(bank,revision,changed DESC);")
}
#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
enum Command {
    Rate {
        remote_id: i64,
        revision: i64,
        rating: u8,
    },
    Favorite {
        remote_id: i64,
        revision: i64,
        enabled: bool,
    },
    Subscribe {
        remote_id: i64,
        revision: i64,
        enabled: bool,
    },
    Seen {
        remote_id: i64,
        revision: i64,
    },
    Feedback {
        remote_id: i64,
        revision: i64,
        category: String,
        message: String,
    },
    ClearUnavailable {},
}
impl Command {
    fn target(&self) -> Option<(i64, i64)> {
        match self {
            Self::Rate {
                remote_id,
                revision,
                ..
            }
            | Self::Favorite {
                remote_id,
                revision,
                ..
            }
            | Self::Subscribe {
                remote_id,
                revision,
                ..
            }
            | Self::Seen {
                remote_id,
                revision,
            }
            | Self::Feedback {
                remote_id,
                revision,
                ..
            } => Some((*remote_id, *revision)),
            Self::ClearUnavailable {} => None,
        }
    }
}
fn parse(raw: &Value) -> Result<Command, ApiError> {
    let cmd: Command = serde_json::from_value(raw.clone())
        .map_err(|_| ApiError::bad("广场操作格式不正确，请刷新后重试。"))?;
    if cmd.target().is_some_and(|(id, rev)| id <= 0 || rev <= 0) {
        return Err(ApiError::bad("请重新选择公开题库。"));
    }
    match &cmd {
        Command::Rate { rating, .. } if !(1..=5).contains(rating) => {
            return Err(ApiError::bad("请在 1 至 5 星之间评分。"))
        }
        Command::Feedback {
            category, message, ..
        } => {
            if !matches!(
                category.as_str(),
                "answer" | "duplicate" | "format" | "incomplete" | "other"
            ) {
                return Err(ApiError::bad("请选择反馈类型。"));
            }
            if message.trim().is_empty()
                || message.chars().count() > 300
                || message
                    .chars()
                    .any(|c| c.is_control() && !matches!(c, '\r' | '\n' | '\t'))
            {
                return Err(ApiError::bad("请填写 1 至 300 字的问题说明。"));
            }
        }
        _ => {}
    }
    Ok(cmd)
}
fn changed() -> ApiError {
    ApiError::conflict("题库已修订或撤回，请刷新广场后重新查看。")
}

fn execute(db: &Connection, device: Device, cmd: Command) -> Result<Value, ApiError> {
    manage::identity(db, device)?;
    let uid = device.1;
    let Some((bank, rev)) = cmd.target() else {
        // 仅清理自己已不可见的收藏和订阅，保留评分、反馈和已下载副本。
        let n=db.execute("UPDATE plaza_marks SET favorite=0,seen=NULL WHERE uid=?1 AND (favorite=1 OR seen IS NOT NULL)
            AND NOT EXISTS(SELECT 1 FROM cloud_banks b WHERE b.id=plaza_marks.bank AND b.account_id>0 AND b.published_at IS NOT NULL)",[uid])?;
        db.execute("DELETE FROM plaza_marks WHERE uid=?1 AND rating IS NULL AND favorite=0 AND seen IS NULL",[uid])?;
        return Ok(json!({"ok":true,"cleared":n}));
    };
    let valid: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM cloud_banks WHERE id=?1 AND revision=?2
        AND account_id>0 AND published_at IS NOT NULL)",
        [bank, rev],
        |r| r.get(0),
    )?;
    if !valid {
        return Err(changed());
    }
    match cmd {
        Command::Rate { rating, .. } => {
            db.execute(
                "INSERT INTO plaza_marks(bank,uid,rating) VALUES(?1,?2,?3)
          ON CONFLICT(bank,uid) DO UPDATE SET rating=excluded.rating",
                params![bank, uid, rating],
            )?;
        }
        Command::Favorite { enabled, .. } => {
            db.execute(
                "INSERT INTO plaza_marks(bank,uid,favorite) VALUES(?1,?2,?3)
          ON CONFLICT(bank,uid) DO UPDATE SET favorite=excluded.favorite",
                params![bank, uid, enabled],
            )?;
        }
        Command::Subscribe { enabled, .. } => {
            db.execute("INSERT INTO plaza_marks(bank,uid,seen) VALUES(?1,?2,?3)
          ON CONFLICT(bank,uid) DO UPDATE SET seen=CASE WHEN excluded.seen IS NOT NULL THEN coalesce(plaza_marks.seen,excluded.seen) END",
          params![bank,uid,enabled.then_some(rev)])?;
        }
        Command::Seen { .. } => {
            if db.execute(
                "UPDATE plaza_marks SET seen=?3 WHERE bank=?1 AND uid=?2 AND seen IS NOT NULL",
                [bank, uid, rev],
            )? == 0
            {
                return Err(ApiError::conflict("订阅已取消，请刷新广场。"));
            }
        }
        Command::Feedback {
            category, message, ..
        } => {
            db.execute("INSERT INTO plaza_feedback(bank,uid,revision,category,message) VALUES(?1,?2,?3,?4,?5)
          ON CONFLICT(bank,uid) DO UPDATE SET revision=excluded.revision,category=excluded.category,
          message=excluded.message,changed=unixepoch()",params![bank,uid,rev,category,message.trim()])?;
        }
        Command::ClearUnavailable {} => unreachable!(),
    }
    db.execute("DELETE FROM plaza_marks WHERE bank=?1 AND uid=?2 AND rating IS NULL AND favorite=0 AND seen IS NULL",[bank,uid])?;
    Ok(json!({"ok":true,"quality":entry(db,uid,bank,rev)?,"summary":summary(db,uid,"all")?}))
}

pub(super) fn summary(db: &Connection, uid: i64, scope: &str) -> Result<Value, ApiError> {
    let row = db
        .prepare_cached(
            "SELECT
        count(*) FILTER(WHERE m.favorite=1 AND b.published_at IS NOT NULL),
        count(*) FILTER(WHERE m.seen IS NOT NULL AND b.published_at IS NOT NULL),
        count(*) FILTER(WHERE m.seen<b.revision AND b.published_at IS NOT NULL),
        count(*) FILTER(WHERE b.published_at IS NULL)
        FROM plaza_marks m JOIN cloud_banks b ON b.id=m.bank AND b.account_id>0
        WHERE m.uid=?1 AND (m.favorite=1 OR m.seen IS NOT NULL)",
        )?
        .query_row([uid], |r| {
            Ok(json!({
              "scope":scope,"favorites":r.get::<_,i64>(0)?,"subscriptions":r.get::<_,i64>(1)?,
              "updates":r.get::<_,i64>(2)?,"unavailable":r.get::<_,i64>(3)?
            }))
        })?;
    Ok(row)
}

pub(super) fn entry(
    db: &Connection,
    uid: i64,
    bank: i64,
    revision: i64,
) -> Result<Value, ApiError> {
    let mut info=db.prepare_cached("SELECT count(rating),round(avg(rating),1),
        coalesce(max(rating) FILTER(WHERE uid=?2),0),
        coalesce(max(favorite) FILTER(WHERE uid=?2),0),
        max(seen) FILTER(WHERE uid=?2)
        FROM plaza_marks WHERE bank=?1")?.query_row([bank,uid],|r|{
            let seen=r.get::<_,Option<i64>>(4)?;
            Ok(json!({"revision":revision,"votes":r.get::<_,i64>(0)?,"average":r.get::<_,Option<f64>>(1)?,
                "rating":r.get::<_,i64>(2)?,"favorite":r.get::<_,bool>(3)?,
                "subscribed":seen.is_some(),"updated":seen.is_some_and(|v|v<revision)}))
        })?;
    let feedback = db
        .prepare_cached(
            "SELECT category,message FROM plaza_feedback WHERE bank=?1 AND uid=?2 AND revision=?3",
        )?
        .query_row([bank, uid, revision], |r| {
            Ok(json!({"category":r.get::<_,String>(0)?,"message":r.get::<_,String>(1)?}))
        })
        .optional()?;
    info["feedback"] = json!(feedback);
    Ok(info)
}

pub(super) async fn remote(
    State(st): State<AppState>,
    Extension(device): Extension<Device>,
    headers: HeaderMap,
    Json(raw): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    accounts::limit(&headers, "plaza-quality", 120)?;
    let cmd = parse(&raw)?;
    if matches!(cmd, Command::Feedback { .. }) {
        accounts::consume(format!("plaza-feedback:{}", device.1), 12)?;
    }
    let mut db = st.db.lock().unwrap();
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let result = execute(&tx, device, cmd)?;
    tx.commit()?;
    Ok(Json(result))
}

pub(super) async fn local(
    State(st): State<AppState>,
    cloud::PlazaSession(cfg): cloud::PlazaSession,
    Json(raw): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    parse(&raw)?;
    profiles::checked(&st.db.lock().unwrap(), &cfg)?;
    let (status, data) =
        cloud::session_json(&st, reqwest::Method::POST, &cfg, ENDPOINT, Some(&raw))
            .await
            .map_err(ApiError::bad)?;
    if status == 401 {
        return Err(ApiError {
            status: StatusCode::UNAUTHORIZED,
            message: "登录已失效，请重新登录后使用题库广场。".into(),
        });
    }
    profiles::checked(&st.db.lock().unwrap(), &cfg)?;
    match status {
        200 if data["ok"] == true => Ok(Json(data)),
        404 | 405 => Err(ApiError::bad("当前服务暂不支持题库评价，请刷新广场。")),
        _ => Err(cloud::remote_err(status, &data)),
    }
}

/// 本机已有副本时直接进入既有的逐题对比。服务器既不接收也不提供本机题库 ID。
pub(super) fn link_updates(db: &Connection, data: &mut Value) -> Result<(), ApiError> {
    if !data["quality"].is_object() {
        return Ok(());
    }
    let Some(banks) = data["banks"].as_array_mut() else {
        return Ok(());
    };
    let mut links = db.prepare_cached(
        "SELECT l.bank_id FROM bank_links l JOIN available_banks b ON b.id=l.bank_id
        WHERE b.source='plaza' AND l.source='plaza' AND l.uid=0 AND l.remote_id=?1 AND l.revision<?2
        ORDER BY l.revision DESC, l.bank_id DESC LIMIT 1",
    )?;
    for b in banks {
        let (Some(id), Some(rev)) = (b["id"].as_i64(), b["quality"]["revision"].as_i64()) else {
            continue;
        };
        let local: Option<i64> = links.query_row([id, rev], |r| r.get(0)).optional()?;
        b["update_bank"] = json!(local);
    }
    Ok(())
}

// 管理端只读取聚合结果。反馈正文是用户明确提交的文字，不关联姓名、账号或学习数据。
#[cfg(feature = "web-admin")]
pub(super) fn metrics(db: &Connection, bank: i64, rev: i64) -> Result<Value, ApiError> {
    let stats=db.prepare_cached("SELECT count(rating),round(avg(rating),1),count(*) FILTER(WHERE favorite=1),count(seen),
        (SELECT count(*) FROM plaza_feedback WHERE bank=?1 AND revision=?2)
        FROM plaza_marks WHERE bank=?1")?.query_row([bank,rev],|r|Ok(json!({
        "votes":r.get::<_,i64>(0)?,"average":r.get::<_,Option<f64>>(1)?,"favorites":r.get::<_,i64>(2)?,
        "subscriptions":r.get::<_,i64>(3)?,"feedback":r.get::<_,i64>(4)?
    })))?;
    Ok(stats)
}
#[cfg(feature = "web-admin")]
pub(super) fn report(db: &Connection, bank: i64, rev: i64) -> Result<Value, ApiError> {
    let mut stats = metrics(db, bank, rev)?;
    let comments = db
        .prepare_cached(
            "SELECT category,message FROM plaza_feedback WHERE bank=?1 AND revision=?2
          ORDER BY changed DESC LIMIT 10",
        )?
        .query_map([bank, rev], |r| {
            Ok(json!({
              "category":r.get::<_,String>(0)?,"message":r.get::<_,String>(1)?
            }))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    stats["comments"] = json!(comments);
    Ok(stats)
}

#[cfg(test)]
mod tests;
