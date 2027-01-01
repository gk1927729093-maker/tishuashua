//! 题库发行记录与账号备份。学习事件单独同步，不进入题库载荷。
use super::{accounts, cloud, devices::Device, manage, profiles, ApiError, AppState};
use crate::{ai::AiQuestion, db};
use axum::{extract::State, http::HeaderMap, Extension, Json};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};

mod backup;
pub(super) mod impact;
mod local;
mod server;
mod updates;
pub(super) use backup::{after_send, before_send};
pub(super) use local::{already_here, bind_copy, plaza_source, prepare_refs};
pub(super) use server::{augment, before_upload, init_server, refreshed, remote, save_release};

type Result<T, E = ApiError> = std::result::Result<T, E>;
const ENDPOINT: &str = "/api/cloud/bank-updates";
const MAX_SLOT: usize = 1_000_000;

// slot 和 seed 使用首次入库时的顺序与题目指纹，此后的纠错不改变同步身份。
#[derive(Clone, Serialize, Deserialize, Debug)]
pub(in crate::api) struct Lineage {
    scope: String,
    next: usize,
    items: Vec<(usize, String)>,
}
fn invalid() -> ApiError {
    ApiError::bad("题库版本信息不完整，请刷新后重试。")
}
fn changed() -> ApiError {
    ApiError::conflict("题库已发生变化，请刷新并重新确认。")
}
fn forbidden() -> ApiError {
    ApiError::not_found("找不到该题库，可能已经撤回发布或删除。")
}
fn hash(bytes: impl AsRef<[u8]>) -> String {
    format!("{:x}", Sha256::digest(bytes))
}
fn valid_tag(s: &str, len: usize) -> bool {
    s.len() == len && s.bytes().all(|c| c.is_ascii_hexdigit())
}

fn fp(q: &AiQuestion) -> String {
    crate::question::fingerprint(&q.qtype, &q.stem, &q.options, &q.answer)
}
fn content_mark(qs: &[AiQuestion]) -> String {
    let mut sha = Sha256::new();
    sha.update(b"bank-edition-v1:");
    for q in qs {
        // 旧版导入会为来源为空的行补写“广场题库 X”，匹配旧副本时单独核验原始标题。
        sha.update(
            serde_json::to_vec(&(
                &q.qtype,
                &q.stem,
                &q.options,
                &q.answer,
                &q.explanation,
                &q.chapter,
                &q.knowledge,
                q.difficulty.unwrap_or(3),
                &q.tags,
            ))
            .expect("题目字段可序列化"),
        );
        sha.update([0]);
    }
    format!("{:x}", sha.finalize())
}
impl Lineage {
    fn first(qs: &[AiQuestion]) -> Self {
        let mut sorted = qs
            .iter()
            .enumerate()
            .map(|(i, q)| (fp(q), i))
            .collect::<Vec<_>>();
        sorted.sort_unstable();
        let mut sha = Sha256::new();
        sha.update(b"study-bank-v1:");
        let mut items = vec![(0, String::new()); qs.len()];
        for (slot, (seed, i)) in sorted.into_iter().enumerate() {
            sha.update(seed.as_bytes());
            sha.update([0]);
            items[i] = (slot, seed);
        }
        let scope = format!("{:x}", sha.finalize());
        for (slot, seed) in &mut items {
            *seed = hash(format!("{scope}/{slot}/{seed}"));
        }
        Self {
            scope,
            next: items.len(),
            items,
        }
    }
    fn check(&self, count: usize) -> Result<()> {
        let mut seen = HashSet::new();
        if !valid_tag(&self.scope, 64)
            || self.next > MAX_SLOT
            || count == 0
            || count != self.items.len()
            || self
                .items
                .iter()
                .any(|(s, h)| *s >= self.next || !valid_tag(h, 64) || !seen.insert(*s))
        {
            return Err(invalid());
        }
        Ok(())
    }
    pub(in crate::api) fn read(bank: &Value, count: usize) -> Result<Self> {
        let link: Self = serde_json::from_value(bank["lineage"].clone()).map_err(|_| invalid())?;
        link.check(count)?;
        Ok(link)
    }
}

// 索引不包含答案、笔记或整题。只向服务端发送本人已登录下载过的广场编号和旧副本摘要。
#[derive(Default, Deserialize, Serialize)]
struct CatalogQuery {
    #[serde(default)]
    known: Vec<i64>,
    #[serde(default)]
    legacy: Vec<String>,
}
#[derive(Clone, Serialize, Deserialize)]
struct Edition {
    remote_id: i64,
    name: String,
    count: i64,
    size: i64,
    revision: i64,
    content_revision: i64,
    initial_revision: i64,
    current: String,
    initial: String,
    updated_at: String,
    published: bool,
}
#[derive(Default, Deserialize, Serialize)]
struct Catalog {
    private: Vec<Edition>,
    public: Vec<Edition>,
}
#[derive(Deserialize)]
pub(super) struct Request {
    action: String,
    account_id: Option<i64>,
    bank_id: Option<i64>,
    remote_id: Option<i64>,
    revision: Option<i64>,
    enabled: Option<bool>,
    impact_id: Option<String>,
    filter: Option<String>,
    offset: Option<usize>,
}
fn positive(n: Option<i64>) -> Result<i64> {
    n.filter(|v| *v > 0).ok_or_else(invalid)
}

async fn rpc(st: &AppState, cfg: &cloud::CloudConfig, body: Value) -> Result<Value> {
    let (code, v) = cloud::session_json(st, reqwest::Method::POST, cfg, ENDPOINT, Some(&body))
        .await
        .map_err(ApiError::bad)?;
    if code != 200 {
        return Err(cloud::remote_err(code, &v));
    }
    profiles::checked(&st.db.lock().unwrap(), cfg)?;
    Ok(v)
}

async fn fetch(
    st: &AppState,
    cfg: &cloud::CloudConfig,
    remote_id: i64,
    revision: i64,
    source: &str,
) -> Result<Value> {
    let result = rpc(
        st,
        cfg,
        json!({"action":"fetch","remote_id":remote_id,"revision":revision,"source":source}),
    )
    .await?;
    if result["bank"]["id"] != remote_id || result["bank"]["revision"] != revision {
        return Err(changed());
    }
    Ok(result)
}

pub(super) async fn local(
    State(st): State<AppState>,
    Extension(cache):Extension<impact::Cache>,
    Json(req): Json<Request>,
) -> Result<Json<Value>> {
    let cfg = cloud::active_account(&st)?;
    let uid = profiles::checked(&st.db.lock().unwrap(), &cfg)?;
    if !matches!(req.action.as_str(), "pending" | "status" | "preview")
        && req.account_id != Some(uid)
    {
        return Err(ApiError::conflict("当前账号已变化，请刷新页面。"));
    }
    if req.account_id.is_some_and(|value|value!=uid){return Err(changed());}
    let result = match req.action.as_str() {
        "status" => local::status(&st, &cfg, uid).await?,
        "pending" => backup::pending(&st.db.lock().unwrap(), uid)?,
        "auto" => {
            backup::configure(
                &st,
                &cfg,
                positive(req.bank_id)?,
                req.enabled.ok_or_else(invalid)?,
            )
            .await?
        }
        "backup" => backup::backup(&st, &cfg, positive(req.bank_id)?).await?,
        "restore" => {
            local::restore(&st, &cfg, positive(req.remote_id)?, positive(req.revision)?).await?
        }
        "link" => {
            local::link(
                &st,
                &cfg,
                positive(req.bank_id)?,
                positive(req.remote_id)?,
                positive(req.revision)?,
            )
            .await?
        }
        "impact" | "retained" => {
            let db=st.db.lock().unwrap();
            profiles::checked(&db,&cfg)?;
            let bank=local::bank(&db,uid,positive(req.bank_id)?)?;
            let filter=req.filter.as_deref().unwrap_or("all");
            let offset=req.offset.unwrap_or(0);
            if req.action=="retained"{
                impact::retained(&db,uid,&bank,filter,offset)?
            }else{
                impact::hidden(&db,bank.id)?;
                let scope=impact::Scope::new(uid,&cfg,&bank,positive(req.revision)?)?;
                cache.check(&db,&scope,req.impact_id.as_deref().ok_or_else(invalid)?,Some((filter,offset)))?
            }
        }
        "preview" | "apply" => {
            updates::change(
                &st,
                &cfg,
                positive(req.bank_id)?,
                positive(req.revision)?,
                req.action == "apply",
                &cache,req.impact_id.as_deref(),
            )
            .await?
        }
        _ => return Err(ApiError::bad("未知的题库操作。")),
    };
    Ok(Json(result))
}

pub(crate) fn init(db: &Connection) -> rusqlite::Result<()> {
    db.execute_batch("
    CREATE TABLE IF NOT EXISTS bank_links(
      bank_id INTEGER PRIMARY KEY REFERENCES banks(id) ON DELETE CASCADE,
      remote_id INTEGER NOT NULL, source TEXT NOT NULL CHECK(source IN ('cloud','plaza')),
      uid INTEGER NOT NULL, revision INTEGER NOT NULL, scope TEXT NOT NULL, next_slot INTEGER NOT NULL, item_count INTEGER NOT NULL,
      content_stamp INTEGER NOT NULL, original_name TEXT NOT NULL, original_desc TEXT NOT NULL, original_color TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS linked_remote ON bank_links(source,uid,remote_id);
    CREATE TABLE IF NOT EXISTS bank_link_items(
      qid INTEGER PRIMARY KEY REFERENCES questions(id) ON DELETE CASCADE,
      bank_id INTEGER NOT NULL REFERENCES bank_links(bank_id) ON DELETE CASCADE,
      slot INTEGER NOT NULL, seed TEXT NOT NULL, position INTEGER NOT NULL,
      snapshot TEXT NOT NULL, UNIQUE(bank_id,slot));
    CREATE INDEX IF NOT EXISTS linked_items_order ON bank_link_items(bank_id,position);
    CREATE TABLE IF NOT EXISTS bank_digest(bank_id INTEGER PRIMARY KEY REFERENCES banks(id) ON DELETE CASCADE,
      stamp INTEGER NOT NULL, digest TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS bank_auto(
      bank_id INTEGER PRIMARY KEY REFERENCES banks(id) ON DELETE CASCADE,
      uid INTEGER NOT NULL, enabled INTEGER NOT NULL, paused INTEGER NOT NULL DEFAULT 0, last_backup INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS bank_stamps(
      bank_id INTEGER PRIMARY KEY REFERENCES banks(id) ON DELETE CASCADE, stamp INTEGER NOT NULL DEFAULT 0);
    INSERT OR IGNORE INTO bank_stamps(bank_id) SELECT id FROM banks;
    CREATE TRIGGER IF NOT EXISTS version_bank_create AFTER INSERT ON banks BEGIN
      INSERT OR IGNORE INTO bank_stamps(bank_id) VALUES(NEW.id); END;
    CREATE TRIGGER IF NOT EXISTS version_bank_edit AFTER UPDATE OF name,description,color ON banks
      WHEN NEW.name<>OLD.name OR NEW.description<>OLD.description OR NEW.color<>OLD.color BEGIN
      UPDATE bank_stamps SET stamp=stamp+1 WHERE bank_id=NEW.id; END;
    CREATE TRIGGER IF NOT EXISTS version_new AFTER INSERT ON questions BEGIN
      UPDATE bank_stamps SET stamp=stamp+1 WHERE bank_id=NEW.bank_id; END;
    CREATE TRIGGER IF NOT EXISTS version_delete AFTER DELETE ON questions BEGIN
      UPDATE bank_stamps SET stamp=stamp+1 WHERE bank_id=OLD.bank_id; END;
    CREATE TRIGGER IF NOT EXISTS version_edit AFTER UPDATE OF qtype,stem,options,answer,explanation,chapter,knowledge,difficulty,tags,source,sort_index,bank_id ON questions
      WHEN NEW.qtype<>OLD.qtype OR NEW.stem<>OLD.stem OR NEW.options<>OLD.options OR NEW.answer<>OLD.answer OR
          NEW.explanation<>OLD.explanation OR NEW.chapter<>OLD.chapter OR NEW.knowledge<>OLD.knowledge OR
          NEW.difficulty<>OLD.difficulty OR NEW.tags<>OLD.tags OR NEW.source<>OLD.source OR
          NEW.sort_index<>OLD.sort_index OR NEW.bank_id<>OLD.bank_id BEGIN
      UPDATE bank_stamps SET stamp=stamp+1 WHERE bank_id IN (OLD.bank_id,NEW.bank_id); END;
    ")?;
    Ok(())
}
