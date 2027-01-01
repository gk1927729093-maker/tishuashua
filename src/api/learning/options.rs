//! 额外学习资料只在用户选择后交换。与原学习事件分表，旧客户端不消费这些数据。
use super::{is_hex, now, ApiError, AppState, Device};
use crate::api::{
    cloud, manage,
    portability::{self, Card},
    profiles,
};
use axum::{extract::State, Extension, Json};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashSet};

mod device;
#[cfg(test)]
mod tests;
use device::{collect, review, Local};
type Result<T> = std::result::Result<T, ApiError>;
type Index = BTreeMap<String, Item>;
const LIMIT: usize = 3 * 1024 * 1024;
const MAX: usize = 16000;
fn invalid() -> ApiError {
    ApiError::bad("可选同步的资料格式不正确，请核对设置或更新应用。")
}
fn too_large() -> ApiError {
    ApiError::bad("可选同步超过容量限制，请使用离线换机保存更多资料。")
}
fn stale() -> ApiError {
    ApiError::conflict("账号或资料已变化，请重新预览。")
}
fn hash(value: impl Serialize) -> Result<String> {
    Ok(format!("{:x}", Sha256::digest(serde_json::to_vec(&value)?)))
}

#[derive(Clone, Copy, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord, Hash)]
#[serde(rename_all = "lowercase")]
enum Kind {
    Plans,
    Cards,
    Flags,
    Pace,
}
fn selection(selected: &[Kind]) -> Result<()> {
    if selected.is_empty()
        || selected.len() > 4
        || selected.iter().collect::<HashSet<_>>().len() != selected.len()
    {
        return Err(invalid());
    }
    Ok(())
}

#[derive(Clone, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
struct Plan {
    date: String,
    target: u16,
    reserve: u8,
    #[serde(default)]
    archived: bool,
}

#[derive(Clone, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
struct Link {
    key: String,
    check: String,
}
impl Link {
    fn valid(&self) -> bool {
        is_hex(&self.key, 64) && is_hex(&self.check, 64)
    }
}

#[derive(Clone, Serialize, Deserialize, PartialEq)]
#[serde(
    tag = "type",
    content = "value",
    rename_all = "snake_case",
    deny_unknown_fields
)]
enum Item {
    Course { bank: String, plan: Plan },
    Subject(String),
    Budget(u16),
    Card(Card<Link>),
    Flag { question: Link, at: String },
    Clock { enabled: bool, seconds: u16 },
    Special { question: Link, seconds: u16 },
}
impl Item {
    fn kind(&self) -> Kind {
        match self {
            Self::Course { .. } | Self::Subject(_) | Self::Budget(_) => Kind::Plans,
            Self::Card(_) => Kind::Cards,
            Self::Flag { .. } => Kind::Flags,
            Self::Clock { .. } | Self::Special { .. } => Kind::Pace,
        }
    }
    fn key(&self) -> Result<String> {
        Ok(match self {
            Self::Course { bank, .. } => format!("bank/{bank}"),
            Self::Budget(_) => "budget".into(),
            Self::Subject(_) => "subject".into(),
            Self::Clock { .. } => "clock".into(),
            Self::Special { question, .. } => format!("special/{}", hash(question)?),
            Self::Flag { question, .. } => format!("flag/{}", hash(question)?),
            Self::Card(c) => hash((&c.kind, &c.front, &c.back, &c.hint, &c.peer))?,
        })
    }
    fn validate(&self, db: &Connection) -> Result<()> {
        let ok = match self {
            Self::Course { bank, plan } => {
                is_hex(bank, 64)
                    && (1..=720).contains(&plan.target)
                    && plan.reserve <= 60
                    && plan.date.len() == 10
                    && db
                        .prepare_cached("SELECT date(?1,'+0 days') IS ?1")?
                        .query_row([&plan.date], |r| r.get::<_, bool>(0))?
            }
            Self::Subject(bank) => is_hex(bank, 64),
            Self::Budget(n) => (1..=720).contains(n),
            Self::Clock { seconds, .. } => *seconds <= 3600,
            Self::Special { question, seconds } => question.valid() && (1..=3600).contains(seconds),
            Self::Flag { question, at } => {
                question.valid()
                    && at.len() == 19
                    && db
                        .prepare_cached("SELECT datetime(?1,'+0 seconds') IS ?1")?
                        .query_row([at], |r| r.get::<_, bool>(0))?
            }
            Self::Card(c) => {
                c.peer.as_ref().is_none_or(Link::valid) && portability::validate_card(db, c).is_ok()
            }
        };
        if ok {
            Ok(())
        } else {
            Err(invalid())
        }
    }
}
fn index(db: &Connection, selected: &[Kind], items: Vec<Item>) -> Result<Index> {
    if items.len() > MAX || serde_json::to_vec(&items)?.len() > LIMIT {
        return Err(too_large());
    }
    let mut result = Index::new();
    for item in items {
        item.validate(db)?;
        if !selected.contains(&item.kind()) || result.insert(item.key()?, item).is_some() {
            return Err(invalid());
        }
    }
    Ok(result)
}

pub(super) fn init(db: &Connection) -> rusqlite::Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS cloud_study_options(
        account INTEGER NOT NULL REFERENCES cloud_accounts(id) ON DELETE CASCADE,
        kind TEXT NOT NULL, data TEXT NOT NULL, total INTEGER NOT NULL,
        PRIMARY KEY(account,kind)) WITHOUT ROWID;
        CREATE TRIGGER IF NOT EXISTS clear_study_options AFTER DELETE ON cloud_accounts BEGIN
          DELETE FROM cloud_study_options WHERE account=OLD.id;
        END;",
    )
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(in crate::api) struct Exchange {
    selected: Vec<Kind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    base: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    changes: Vec<Item>,
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Snapshot {
    account_id: i64,
    items: Vec<Item>,
}

// 用接收方现有内容的摘要做并发检查，绝不将整台设备的快照覆盖到云端。
fn exchange(db: &Connection, device: Device, req: Exchange) -> Result<Snapshot> {
    let Exchange {
        selected,
        base,
        changes,
    } = req;
    selection(&selected)?;
    let tx = db.unchecked_transaction()?;
    manage::identity(&tx, device)?;
    let uid = device.1;
    let mut stored = Index::new();
    for kind in &selected {
        let name = serde_json::to_value(kind)?;
        let data: Option<String> = tx
            .prepare_cached("SELECT data FROM cloud_study_options WHERE account=?1 AND kind=?2")?
            .query_row(params![uid, name.as_str()], |r| r.get(0))
            .optional()?;
        if let Some(data) = data {
            stored.extend(index(&tx, &[*kind], serde_json::from_str(&data)?)?);
        }
    }
    if let Some(base) = base {
        if base != hash(&stored)? {
            return Err(stale());
        }
        let changes = index(&tx, &selected, changes)?;
        let modified = changes.values().map(Item::kind).collect::<HashSet<_>>();
        stored.extend(changes);
        for kind in modified {
            let group = stored
                .values()
                .filter(|v| v.kind() == kind)
                .collect::<Vec<_>>();
            tx.execute(
                "INSERT INTO cloud_study_options(account,kind,data,total) VALUES (?1,?2,?3,?4)
                ON CONFLICT(account,kind) DO UPDATE SET data=excluded.data,total=excluded.total",
                params![
                    uid,
                    serde_json::to_value(kind)?.as_str(),
                    serde_json::to_string(&group)?,
                    group.len() as i64
                ],
            )?;
        }
        let (size, n): (i64, i64) = tx.query_row(
            "SELECT coalesce(sum(length(CAST(data AS BLOB))),0),coalesce(sum(total),0)
            FROM cloud_study_options WHERE account=?1",
            [uid],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        if size > LIMIT as i64 || n > MAX as i64 {
            return Err(too_large());
        }
        stored.clear();
    } else if !changes.is_empty() {
        return Err(invalid());
    }
    tx.commit()?;
    Ok(Snapshot {
        account_id: uid,
        items: stored.into_values().collect(),
    })
}

pub(in crate::api) async fn remote(
    State(st): State<AppState>,
    Extension(device): Extension<Device>,
    Json(req): Json<Exchange>,
) -> Result<Json<Value>> {
    Ok(Json(serde_json::to_value(exchange(
        &st.db.lock().unwrap(),
        device,
        req,
    )?)?))
}

#[derive(Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Mode {
    Upload,
    Restore,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(in crate::api) struct Request {
    account_id: i64,
    mode: Mode,
    selected: Vec<Kind>,
    local: Local,
    token: Option<String>,
    #[serde(default)]
    replace: Vec<Kind>,
}
impl Request {
    fn check(&self, db: &Connection, cfg: &cloud::CloudConfig) -> Result<()> {
        if self.account_id != profiles::checked(db, cfg)? {
            return Err(stale());
        }
        selection(&self.selected)?;
        if self.replace.len() > 4
            || self.replace.iter().any(|k| !self.selected.contains(k))
            || self.token.is_none() && !self.replace.is_empty()
        {
            return Err(invalid());
        }
        Ok(())
    }
}

async fn send(st: &AppState, cfg: &cloud::CloudConfig, request: Exchange) -> Result<Snapshot> {
    let body = serde_json::to_value(request)?;
    let (status, value) = tokio::time::timeout(
        std::time::Duration::from_secs(25),
        cloud::session_json(
            st,
            reqwest::Method::POST,
            cfg,
            "/api/cloud/study-options",
            Some(&body),
        ),
    )
    .await
    .ok()
    .and_then(|v| v.ok())
    .ok_or_else(|| ApiError::bad("暂时无法连接服务器，请联网后重新预览。"))?;
    match status {
        200 => serde_json::from_value(value).map_err(|_| invalid()),
        404 | 405 | 501 => Err(ApiError::bad(
            "当前服务器暂不支持可选同步，原有学习同步仍可使用。",
        )),
        _ => Err(cloud::remote_err(status, &value)),
    }
}

pub(in crate::api) async fn local(
    State(st): State<AppState>,
    Json(req): Json<Request>,
) -> Result<Json<Value>> {
    let cfg = cloud::active_account(&st)?;
    req.check(&st.db.lock().unwrap(), &cfg)?;
    // 预览仅请求所选分类。此时不发送任何本机偏好、卡片或题库引用。
    let snapshot = send(
        &st,
        &cfg,
        Exchange {
            selected: req.selected.clone(),
            base: None,
            changes: vec![],
        },
    )
    .await?;
    if snapshot.account_id != req.account_id {
        return Err(stale());
    }
    let (response, upload) = {
        let db = st.db.lock().unwrap();
        req.check(&db, &cfg)?;
        let tx = db.unchecked_transaction()?;
        let other = index(&tx, &req.selected, snapshot.items)?;
        let here = collect(&tx, &req)?;
        let result = review(&tx, &req, &cfg.token, here, other)?;
        tx.commit()?;
        result
    };
    if let Some(patch) = upload {
        let reply = send(&st, &cfg, patch).await?;
        req.check(&st.db.lock().unwrap(), &cfg)?;
        if reply.account_id != req.account_id || !reply.items.is_empty() {
            return Err(stale());
        }
    }
    Ok(Json(response))
}
