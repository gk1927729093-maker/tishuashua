//! 云题库：把题库存到自己的服务器上，支持上传（导入到服务器）和下载（从服务器导入到本机）。
//!
//! 同一个程序两种角色：
//! - **服务器端**（部署在阿里云 / 任意服务器，设置环境变量 `TISHUA_CLOUD_TOKEN` 作为访问令牌）：
//!   `GET /api/cloud/info`、`GET/POST /api/cloud/banks`、`GET/PUT/DELETE /api/cloud/banks/{id}`
//!   题库以 JSON 整份存在 SQLite 的 `cloud_banks` 表里，上传时按导入同一套规则校验 / 归一化。
//! - **本机 App**：`GET/PUT /api/settings/cloud` 保存服务器地址和令牌；`POST /api/cloud/test` 测试连接；
//!   `GET /api/cloud/remote`、`POST /api/cloud/upload`、`POST /api/cloud/download`、`DELETE /api/cloud/remote/{id}`
//!   由本机后端代调服务器（前端不直接跨域访问，令牌也只留在后端）。

use super::{accounts, devices::Device, sessions, ApiError, AppState};
use crate::db::{self, Q_SELECT};
use crate::models::QRow;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::{Extension, Json};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::time::Duration;
use rand::{rngs::OsRng, Rng};
use sha2::{Digest, Sha256};

const CLOUD_SETTINGS_KEY: &str = "cloud_config";
/// 单个云题库最多多少题
pub(super) const MAX_CLOUD_QUESTIONS: usize = 20000;

// ===========================================================================
// 一、服务器端：云题库存储
// ===========================================================================

pub(super) fn header_token(headers: &HeaderMap) -> Option<String> {
    if let Some(v) = headers.get("x-token").and_then(|v| v.to_str().ok()) {
        let t = v.trim();
        if !t.is_empty() {
            return Some(t.to_string());
        }
    }
    if let Some(v) = headers.get("authorization").and_then(|v| v.to_str().ok()) {
        let v = v.trim();
        if let Some(rest) = v.strip_prefix("Bearer ").or_else(|| v.strip_prefix("bearer ")) {
            let t = rest.trim();
            if !t.is_empty() {
                return Some(t.to_string());
            }
        } else if !v.is_empty() {
            return Some(v.to_string());
        }
    }
    None
}

/// 校验访问令牌：服务器设置了 TISHUA_CLOUD_TOKEN 就必须带对（`X-Token` 或 `Authorization: Bearer …`）
fn check_token(st: &AppState, headers: &HeaderMap) -> Result<(), ApiError> {
    match st.cloud_token.as_deref().map(str::trim).filter(|t| !t.is_empty()) {
        None => Ok(()),
        Some(expected) => match header_token(headers) {
            Some(t) if t == expected => Ok(()),
            Some(_) => Err(ApiError {
                status: StatusCode::UNAUTHORIZED,
                message: "访问令牌不正确：请检查 App「云题库」设置里的令牌".into(),
            }),
            None => Err(ApiError {
                status: StatusCode::UNAUTHORIZED,
                message: "服务器要求访问令牌：请在 App「云题库」设置里填写令牌".into(),
            }),
        },
    }
}

pub(super) fn cloud_bank_meta(row: &rusqlite::Row) -> rusqlite::Result<Value> {
    Ok(json!({
        "id": row.get::<_, i64>(0)?,
        "name": row.get::<_, String>(1)?,
        "description": row.get::<_, String>(2)?,
        "color": row.get::<_, String>(3)?,
        "question_count": row.get::<_, i64>(4)?,
        "size": row.get::<_, i64>(5)?,
        "created_at": row.get::<_, String>(6)?,
        "updated_at": row.get::<_, String>(7)?,
    }))
}

/// 上传的题库（App 上传本机题库时就是这个结构）
#[derive(Deserialize)]
pub struct CloudBankInput {
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub color: String,
    pub questions: Vec<crate::ai::AiQuestion>,
    /// 覆盖服务器上已有的某个题库（按 id）
    #[serde(default)]
    pub replace_id: Option<i64>,
    #[serde(default)]
    pub expected_revision: Option<i64>,
    #[serde(default)]
    pub automatic: bool,
    #[serde(default)]
    pub local_slots: Option<Vec<Option<usize>>>,
}

/// 用与导入相同的规则校验 / 归一化题目；有任何一题不合格就整份拒绝
pub(super) fn normalize_cloud_questions(qs: &[crate::ai::AiQuestion]) -> Result<Vec<Value>, String> {
    if qs.is_empty() {
        return Err("题库里没有题目".into());
    }
    if qs.len() > MAX_CLOUD_QUESTIONS {
        return Err(format!("题目太多（单个题库最多 {} 题）", MAX_CLOUD_QUESTIONS));
    }
    let mut out = Vec::with_capacity(qs.len());
    for (i, q) in qs.iter().enumerate() {
        let src_empty = q.source.trim().is_empty();
        let mut pr = crate::import::finalize_ai_row(i + 1, q);
        if src_empty {
            pr.source = String::new(); // 不是 AI 识别的题不要被标成「AI 识别」
        }
        if pr.status == "error" {
            return Err(format!("第 {} 题有问题：{}", i + 1, pr.errors.join("；")));
        }
        out.push(json!({
            "qtype": pr.qtype,
            "stem": pr.stem,
            "options": pr.options,
            "answer": pr.answer,
            "explanation": pr.explanation,
            "chapter": pr.chapter,
            "knowledge": pr.knowledge,
            "difficulty": pr.difficulty,
            "tags": pr.tags,
            "source": pr.source,
        }));
    }
    Ok(out)
}

pub(super) const MAX_BANKS: i64 = 100;
pub(super) const QUOTA_BYTES: i64 = 100 * 1024 * 1024;
type Session = Option<Extension<Device>>;

/// 普通自建服务和旧配对使用原有空间。专用服务的会话只能由鉴权中间件填入。
fn owner(db: &Connection, device: Session) -> Result<i64, ApiError> {
    let Some(Extension(device)) = device else { return Ok(0) };
    sessions::check(db, device)?;
    Ok(device.1)
}

fn missing_bank() -> ApiError {
    ApiError::not_found("题库不存在或已被删除。")
}

pub async fn cloud_info(State(st): State<AppState>, device: Session, headers: HeaderMap) -> Result<Json<Value>, ApiError> {
    check_token(&st, &headers)?;
    let conn = st.db.lock().unwrap();
    let (bank_count,total_questions): (i64,i64) = conn.query_row(
        "SELECT COUNT(*),COALESCE(SUM(question_count),0) FROM cloud_banks WHERE account_id=?1",
        [owner(&conn, device)?], |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    Ok(Json(json!({
        "ok":true,"service":"题刷刷云题库","version":env!("CARGO_PKG_VERSION"),
        "token_required":device.is_some() || st.cloud_token.as_deref().is_some_and(|t|!t.trim().is_empty()),
        "bank_count":bank_count,"total_questions":total_questions
    })))
}

pub async fn cloud_list(State(st): State<AppState>, device: Session, headers: HeaderMap) -> Result<Json<Value>,ApiError> {
    check_token(&st, &headers)?;
    let conn = st.db.lock().unwrap();
    let mut stmt = conn.prepare(
        "SELECT id,name,description,color,question_count,size,created_at,updated_at,revision,published_at,downloads
         FROM cloud_banks WHERE account_id=?1 ORDER BY updated_at DESC,id DESC"
    )?;
    let banks = stmt.query_map([owner(&conn, device)?], |r| {
        let mut meta = cloud_bank_meta(r)?;
        let published = r.get::<_,Option<String>>(9)?;
        meta["published"] = json!(published.is_some());
        meta["published_at"] = json!(published);
        meta["revision"] = json!(r.get::<_,i64>(8)?);
        meta["downloads"] = json!(r.get::<_,i64>(10)?);
        Ok(meta)
    })?.collect::<rusqlite::Result<Vec<_>>>()?;
    let used: i64 = banks.iter().filter_map(|b|b["size"].as_i64()).sum();
    Ok(Json(json!({"banks":banks,"used_bytes":used,"quota_bytes":QUOTA_BYTES,"max_banks":MAX_BANKS})))
}

pub(super) fn with_questions(mut bank: Value,payload: String) -> Result<Json<Value>,ApiError> {
    bank["questions"] = serde_json::from_str(&payload)
        .map_err(|_| ApiError::internal("服务器上的题库数据格式不正确。"))?;
    Ok(Json(json!({"bank":bank})))
}

pub async fn cloud_get(
    State(st): State<AppState>, device: Session, Path(id): Path<i64>, headers: HeaderMap,
) -> Result<Json<Value>,ApiError> {
    check_token(&st,&headers)?;
    let conn = st.db.lock().unwrap();
    let account=owner(&conn,device)?;
    let (mut meta,data) = conn.query_row(
        "SELECT id,name,description,color,question_count,size,created_at,updated_at,payload
         FROM cloud_banks WHERE id=?1 AND account_id=?2",
        params![id,account],|r|Ok((cloud_bank_meta(r)?,r.get(8)?)),
    ).optional()?.ok_or_else(missing_bank)?;
    if account>0 {super::bank_versions::augment(&conn,id,&mut meta)?;}
    drop(conn);
    with_questions(meta,data)
}

pub async fn cloud_upload(
    State(st): State<AppState>, device: Session, headers: HeaderMap, Json(input): Json<CloudBankInput>,
) -> Result<Json<Value>,ApiError> {
    check_token(&st,&headers)?;
    let name = input.name.trim().to_string();
    if name.is_empty() {
        return Err(ApiError::bad("题库名称不能为空"));
    }
    if name.chars().count() > 60 {
        return Err(ApiError::bad("题库名称太长（最多 60 字）"));
    }
    let desc: String = input.description.trim().chars().take(500).collect();
    let color = {
        let c = input.color.trim();
        if ["red", "amber", "green", "blue", "ink", "orange", "rose", "purple"].contains(&c) { c.to_string() } else { "blue".to_string() }
    };
    let questions = normalize_cloud_questions(&input.questions).map_err(ApiError::bad)?;
    let payload = serde_json::to_string(&questions)?;
    let size = payload.len() as i64;
    let count = questions.len() as i64;

    drop(questions);
    let mut conn = st.db.lock().unwrap();
    let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    // 等待上传正文时可能已被另一台设备替换，入库前再核对一次。
    let uid = owner(&tx, device)?;
    let rid = input.replace_id.unwrap_or(0);
    if input.replace_id.is_some() {
        let revision = tx.query_row("SELECT revision FROM cloud_banks WHERE account_id=?1 AND id=?2",
            params![uid,rid],|r|r.get::<_,i64>(0)).optional()?.ok_or_else(missing_bank)?;
        if input.expected_revision.is_some_and(|r| r!=revision) {
            return Err(ApiError::conflict("其他设备已经更新该题库，请查看最新版后再确认覆盖。"));
        }
    }
    if tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM cloud_banks WHERE account_id=?1 AND name=?2 AND id<>?3)",
        params![uid,name,rid],|r|r.get::<_,bool>(0),
    )? { return Err(ApiError::conflict(format!("云端已有同名题库「{name}」，请刷新后确认覆盖或先改名。"))); }

    if device.is_some() {
        let (total,used): (i64,i64) = tx.query_row(
            "SELECT COUNT(*),COALESCE(SUM(size),0) FROM cloud_banks WHERE account_id=?1 AND id<>?2",
            params![uid,rid],|r|Ok((r.get(0)?,r.get(1)?)),
        )?;
        if total>=MAX_BANKS || used+size>QUOTA_BYTES {
            return Err(ApiError::bad("当前空间最多可存 100 个题库，共 100 MiB。请先清理不再使用的云端副本。"));
        }
    }
    let prior=super::bank_versions::before_upload(&tx,uid,input.replace_id,input.expected_revision,input.automatic)?;
    let (id,action) = if input.replace_id.is_some() {
        // 新内容必须由本人再次确认发布。覆盖绝不沿用原版的可见性。
        tx.execute(
            "UPDATE cloud_banks SET name=?1,description=?2,color=?3,question_count=?4,payload=?5,size=?6,
             revision=revision+1,published_at=NULL,downloads=0,updated_at=datetime('now','localtime')
             WHERE id=?7 AND account_id=?8",
            params![name,desc,color,count,payload,size,rid,uid],
        )?;
        (rid,"updated")
    } else {
        tx.execute(
            "INSERT INTO cloud_banks(name,description,color,question_count,payload,size,account_id,created_at,updated_at)
             VALUES (?1,?2,?3,?4,?5,?6,?7,datetime('now','localtime'),datetime('now','localtime'))",
            params![name,desc,color,count,payload,size,uid],
        )?;
        (tx.last_insert_rowid(),"created")
    };
    let mut result=json!({"ok":true,"action":action,"id":id,"name":name,"question_count":count,"size":size,"published":false});
    if uid>0 {super::bank_versions::save_release(&tx,id,prior,&payload,input.local_slots.as_deref(),&mut result)?;}
    tx.commit()?;
    Ok(Json(result))
}

pub async fn cloud_replace(
    State(st): State<AppState>, device: Session, Path(id): Path<i64>, headers: HeaderMap, Json(mut input): Json<CloudBankInput>,
) -> Result<Json<Value>,ApiError> {
    input.replace_id = Some(id);
    cloud_upload(State(st),device,headers,Json(input)).await
}

#[derive(Deserialize)]
pub struct ExpectedRevision { revision: Option<i64> }

pub async fn cloud_delete(
    State(st): State<AppState>, device: Session, Path(id): Path<i64>, Query(expected): Query<ExpectedRevision>, headers: HeaderMap,
) -> Result<Json<Value>,ApiError> {
    check_token(&st,&headers)?;
    let conn = st.db.lock().unwrap();
    let n = conn.execute(
        "DELETE FROM cloud_banks WHERE id=?1 AND account_id=?2 AND (?3 IS NULL OR revision=?3)",
        params![id,owner(&conn, device)?,expected.revision],
    )?;
    if n==0 {
        if expected.revision.is_some() {return Err(ApiError::conflict("该题库已变化或不存在，未删除任何内容，请刷新后确认。"));}
        return Err(missing_bank());
    }
    Ok(Json(json!({"ok":true})))
}

#[derive(Deserialize)]
pub(super) struct Visibility {
    published: bool,
    revision: i64,
}

pub(super) async fn publish(
    State(st): State<AppState>, Extension(Device(device_id,uid)): Extension<Device>,
    Path(id): Path<i64>, Json(v): Json<Visibility>,
) -> Result<Json<Value>,ApiError> {
    if uid<=0 {return Err(ApiError::bad("请使用注册账号发布题库。"));}
    let db=st.db.lock().unwrap();
    let tx=db.unchecked_transaction()?;
    sessions::check(&tx, Device(device_id, uid))?;
    let changed=tx.execute(
        "UPDATE cloud_banks SET published_at=CASE WHEN ?1 THEN COALESCE(published_at,datetime('now','localtime')) ELSE NULL END,
         revision=revision+1 WHERE id=?2 AND account_id=?3 AND revision=?4
         AND EXISTS(SELECT 1 FROM cloud_devices WHERE id=?5 AND account_id=?3)",
        params![v.published,id,uid,v.revision,device_id],
    )?;
    if changed==0 {return Err(ApiError::conflict("该题库已变化或不存在，请刷新后重新确认。"));}
    if v.published {super::plaza_search::index(&tx,id)?;}
    tx.commit()?;
    Ok(Json(json!({"ok":true,"published":v.published,"revision":v.revision+1})))
}

#[derive(Deserialize,Default)]
pub(super) struct Search {
    #[serde(default)]
    q: String,
    page: Option<u32>,
    #[serde(default)] kind:String,
    #[serde(default)] days:u16,
    #[serde(default)] scope:String,
}

impl Search {
    fn checked(&self) -> Result<(&str,i64),ApiError> {
        let q = self.q.trim();
        if !matches!(self.scope.as_str(),""|"all"|"favorites"|"subscriptions"|"updates") {return Err(ApiError::bad("请重新选择广场范围。"));}
        if q.chars().count()>64 {return Err(ApiError::bad("关键词不能超过 64 字。"));}
        if !matches!(self.days,0|7|30|90)||(!self.kind.is_empty() && crate::models::type_label(&self.kind)=="题目") {
            return Err(ApiError::bad("请重新选择题型或时间范围"));
        }
        Ok((q,self.page.unwrap_or(1).max(1) as i64))
    }
}

// 在读取广场和计下载次数的同一把锁下复核会话，避免等待数据库期间账号已退出。
fn plaza_db(st: &AppState, device: Device) -> Result<std::sync::MutexGuard<'_, Connection>, ApiError> {
    let db = st.db.lock().unwrap();
    super::manage::identity(&db, device)?;
    Ok(db)
}

pub(super) async fn public_list(
    State(st): State<AppState>, Extension(device): Extension<Device>, headers: HeaderMap, Query(search): Query<Search>,
) -> Result<Json<Value>,ApiError> {
    accounts::limit(&headers,"plaza",120)?;
    let (q,page) = search.checked()?;
    let conn = plaza_db(&st, device)?;
    // 旧端未指定范围时保持原来的精简响应。当前用户由已复核的登录会话确定。
    if search.scope.is_empty(){
        return Ok(Json(super::plaza_search::filtered(&conn,q,page,&search.kind,search.days)?));
    }
    Ok(Json(super::plaza_search::scoped(&conn,q,page,&search.kind,search.days,Some((device.1,&search.scope)))?))
}

pub(super) async fn public_head(
    State(st): State<AppState>, Extension(device): Extension<Device>, headers: HeaderMap, Path(id): Path<i64>,
) -> Result<StatusCode,ApiError> {
    accounts::limit(&headers,"plaza",120)?;
    let exists: bool = plaza_db(&st, device)?.query_row(
        "SELECT EXISTS(SELECT 1 FROM cloud_banks WHERE id=?1 AND account_id>0 AND published_at IS NOT NULL)",
        [id], |r| r.get(0),
    )?;
    Ok(if exists {StatusCode::OK} else {StatusCode::NOT_FOUND})
}

/// 仅返回公开快照的前三题，试做不增加下载数或创建本机副本。
pub(super) async fn public_trial(
    State(st): State<AppState>, Extension(device): Extension<Device>, headers: HeaderMap, Path(id): Path<i64>,
) -> Result<Json<Value>,ApiError> {
    accounts::limit(&headers,"plaza",120)?;
    let db=plaza_db(&st,device)?;
    let mut stmt=db.prepare_cached("SELECT j.value FROM cloud_banks b,json_each(b.payload) j
        WHERE b.id=?1 AND b.account_id>0 AND b.published_at IS NOT NULL LIMIT 3")?;
    let mut rows=stmt.query([id])?;
    let mut questions=Vec::new();
    while let Some(row)=rows.next()? {
        let q:Value=serde_json::from_str(&row.get::<_,String>(0)?)?;
        let (passage,stem)=crate::english::split(q["qtype"].as_str().unwrap_or(""),q["stem"].as_str().unwrap_or(""));
        questions.push(json!({"qtype":q["qtype"],"stem":stem,"passage":passage,"options":q["options"],
            "answer":q["answer"],"explanation":q["explanation"]}));
    }
    if questions.is_empty(){return Err(ApiError::not_found("题库已撤下或没有可试做的题目。"));}
    Ok(Json(json!({"questions":questions})))
}

pub(super) async fn public_download(
    State(st): State<AppState>, Extension(device): Extension<Device>, headers: HeaderMap, Path(id): Path<i64>,
) -> Result<Json<Value>,ApiError> {
    accounts::limit(&headers,"download",30)?;
    let db = plaza_db(&st,device)?;
    let mut data = db.query_row(
        "UPDATE cloud_banks SET downloads=downloads+1 WHERE id=?1 AND account_id>0 AND published_at IS NOT NULL
         RETURNING id,name,description,color,question_count,size,created_at,updated_at,payload",
        [id], |r|Ok((cloud_bank_meta(r)?,r.get(8)?)),
    ).optional()?.ok_or_else(||ApiError::not_found("题库已撤下，无法下载。"))?;
    super::bank_versions::augment(&db,id,&mut data.0)?;
    drop(db);
    with_questions(data.0,data.1)
}

// ===========================================================================
// 二、本机 App：云题库设置 + 代调服务器（上传 / 下载 / 列表 / 删除）
// ===========================================================================

pub const PRIVATE_SERVER: &str = "https://akun.uno/tishuashua";

#[derive(Serialize, Deserialize, Clone, Default)]
pub struct CloudConfig {
    #[serde(default)]
    pub base_url: String,
    #[serde(default)]
    pub token: String,
    #[serde(default)]
    pub device_id: Option<i64>,
    #[serde(default)]
    pub username: Option<String>,
    #[serde(default)]
    pub account_id: Option<i64>,
    #[serde(default)]
    pub role: Option<String>,
}

impl CloudConfig {
    fn is_configured(&self) -> bool {
        !self.base_url.trim().is_empty() && (self.base_url != PRIVATE_SERVER || !self.token.is_empty())
    }
    fn api(&self, path: &str) -> String {
        format!("{}{}", self.base_url.trim().trim_end_matches('/'), path)
    }
}

pub(super) fn load_cloud_config(conn: &Connection) -> CloudConfig {
    db::get_setting(conn, CLOUD_SETTINGS_KEY)
        .and_then(|s| serde_json::from_str::<CloudConfig>(&s).ok())
        .unwrap_or_default()
}

fn cloud_settings_json(cfg: &CloudConfig) -> Value {
    json!({
        "configured": cfg.is_configured(),
        "base_url": if cfg.base_url.is_empty(){ PRIVATE_SERVER } else { &cfg.base_url },
        "default_url": PRIVATE_SERVER,
        "device_id": cfg.device_id,
        "username": cfg.username,
        "account_id": cfg.account_id,
        "role": cfg.role,
        "has_token": !cfg.token.trim().is_empty(),
        "token_hint": if cfg.device_id.is_some(){String::new()} else {super::ai_api::mask_key(&cfg.token)},
    })
}

fn require_cloud(st: &AppState) -> Result<CloudConfig, ApiError> {
    require_cloud_config(&st.db.lock().unwrap())
}

fn require_cloud_config(conn: &Connection) -> Result<CloudConfig, ApiError> {
    let cfg = load_cloud_config(conn);
    if !cfg.is_configured() {
        return Err(ApiError::bad("请在「我的」中打开「云题库」登录账号或配对设备。"));
    }
    Ok(cfg)
}

/// GET /api/settings/cloud
pub async fn get_cloud_settings(State(st): State<AppState>) -> Result<Json<Value>, ApiError> {
    let conn = st.db.lock().unwrap();
    Ok(Json(cloud_settings_json(&load_cloud_config(&conn))))
}

#[derive(Deserialize)]
pub struct CloudConfigInput {
    #[serde(default)]
    pub base_url: String,
    /// 留空 / 不传 = 保持原有令牌不变
    pub token: Option<String>,
    #[serde(default)]
    pub clear_token: bool,
}

/// PUT /api/settings/cloud
pub async fn put_cloud_settings(State(st): State<AppState>, Json(input): Json<CloudConfigInput>) -> Result<Json<Value>, ApiError> {
    let base_url = input.base_url.trim().trim_end_matches('/').to_string();
    if !base_url.is_empty() && !(base_url.starts_with("http://") || base_url.starts_with("https://")) {
        return Err(ApiError::bad("服务器地址需要以 http:// 或 https:// 开头，例如 http://1.2.3.4:3000"));
    }
    let conn = st.db.lock().unwrap();
    let old = load_cloud_config(&conn);
    let unchanged = base_url == old.base_url && !input.clear_token &&
        input.token.as_deref().unwrap_or_default().trim().is_empty();
    let token = if input.clear_token {
        String::new()
    } else {
        match input.token.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            Some(t) => t.to_string(),
            None if unchanged => old.token,
            None => String::new(),
        }
    };
    let cfg = CloudConfig {
        base_url, token, device_id: if unchanged {old.device_id} else {None},
        username: if unchanged {old.username} else {None},
        role: if unchanged {old.role} else {None},
        account_id: if unchanged {old.account_id} else {None},
    };
    save_link(&conn,cfg.account_id,&serde_json::to_string(&cfg)?,false)?;
    Ok(Json(cloud_settings_json(&cfg)))
}

/// 调服务器的一个 JSON 接口：返回 (HTTP 状态码, JSON)。网络错误直接是中文说明
fn save_link(conn:&Connection,account:Option<i64>,config:&str,remove:bool)->rusqlite::Result<()>{
    let tx=conn.unchecked_transaction()?;
    let old=super::profiles::current(&tx)?;
    super::profiles::switch(&tx,account.unwrap_or(0))?;
    db::set_setting(&tx,CLOUD_SETTINGS_KEY,config)?;
    if remove {super::profiles::remove(&tx,old)?;}
    tx.commit()
}

pub(super) async fn remote_json(method: reqwest::Method, cfg: &CloudConfig, path: &str, body: Option<&Value>) -> Result<(u16, Value), String> {
    remote_request(method, cfg, path, body, None).await
}

async fn remote_request(method: reqwest::Method, cfg: &CloudConfig, path: &str,
                        body: Option<&Value>, installation: Option<String>) -> Result<(u16, Value), String> {
    let url = cfg.api(path);
    // 访问凭据仅发送至已选定的地址。不跟随重定向，避免敏感请求头或题库被带到其他主机。
    static CLIENT: std::sync::OnceLock<Result<reqwest::Client,String>> = std::sync::OnceLock::new();
    let client = CLIENT.get_or_init(|| reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(12))
        .pool_idle_timeout(Duration::from_secs(90))
        .build().map_err(|e|format!("初始化云题库连接失败，{e}")))
        .as_ref().map_err(Clone::clone)?;
    let timeout=match path {
        "/api/cloud/study"|"/api/cloud/profile"=>20,
        "/api/cloud/notices"|"/api/cloud/update?platform=android"=>12,
        x if x.starts_with("/api/cloud/notices?")=>38,
        x if x.starts_with("/api/cloud/update?")=>58,
        _=>120
    };
    let mut rb = client.request(method, &url).timeout(Duration::from_secs(timeout));
    if cfg.base_url == PRIVATE_SERVER {
        rb=rb.header(super::updates::VERSION_HEADER,super::updates::CODE.to_string());
        if let Some(id) = installation {
            rb = rb.header("X-TSS-Platform", local_platform()).header("X-TSS-Install", id);
        }
    }
    if !cfg.token.trim().is_empty() {
        let mut value = axum::http::HeaderValue::from_str(cfg.token.trim())
            .map_err(|_| "访问令牌格式不正确，请重新输入".to_owned())?;
        value.set_sensitive(true);
        rb = rb.header("X-Token",value);
    }
    if let Some(b) = body {
        rb = rb.json(b);
    }
    let resp = rb.send().await.map_err(|e| {
        if e.is_timeout() {
            format!("连接服务器超时：{}", url)
        } else if e.is_connect() {
            format!("连不上服务器（{}）：请检查服务器地址、端口是否正确，服务器防火墙 / 安全组是否放行", url)
        } else {
            format!("请求服务器失败：{}", e)
        }
    })?;
    let status = resp.status().as_u16();
    if status == 200 && path.starts_with("/api/cloud/public")
        && !resp.headers().get("x-tss-plaza").is_some_and(|v| v == "account")
    {
        return Err("广场服务暂未启用账号验证，请稍后再试。".into());
    }
    if resp.status().is_redirection(){
        return Err("服务器发生了跳转，请填写最终的 HTTPS 地址。".into());
    }
    let limit:usize=if path.starts_with("/api/cloud/update"){16*1024}else if path.starts_with("/api/cloud/notices"){256*1024}else{48*1024*1024};
    if resp.content_length().is_some_and(|len|len>limit as u64) {
        return Err("服务器返回的数据过大，请先拆分题库。".into());
    }
    let mut response = resp;
    let mut data = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_|"读取服务器响应失败。".to_string())? {
        if data.len().saturating_add(chunk.len())>limit {
            return Err("服务器返回的数据过大，请先拆分题库。".into());
        }
        data.extend_from_slice(&chunk);
    }
    let val: Value = serde_json::from_slice(&data).unwrap_or_else(|_|json!({"error":"服务器响应异常，请稍后重试。"}));
    // 第三方的协议升级错误不代表本机需要安装新版本。
    Ok((if status==426 && cfg.base_url!=PRIVATE_SERVER {400}else{status}, val))
}

pub(super) fn remote_err(status: u16, val: &Value) -> ApiError {
    let msg = val.get("error").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    match status {
        401 => ApiError::bad(if msg.is_empty() { "服务器要求访问令牌：请检查云题库设置里的令牌".into() } else { msg }),
        403 => ApiError{status:StatusCode::FORBIDDEN,message:"当前账号没有此权限，请刷新账号信息。".into()},
        426 => ApiError {status:StatusCode::UPGRADE_REQUIRED,message:if msg.is_empty() {"请先更新题刷刷再继续使用。".to_string()}else{msg}},
        429 => ApiError {status:StatusCode::TOO_MANY_REQUESTS, message:"请求频繁，请稍后再试。".into()},
        413 => ApiError::bad("请求过大，请尝试拆分题库。"),
        400 if !msg.is_empty() => ApiError::bad(msg),
        404 => ApiError::not_found(if msg.is_empty() { "服务器上没有这个题库（可能已被删除）".into() } else { msg }),
        409 => ApiError::conflict(if msg.is_empty() { "服务器上已有同名题库".into() } else { msg }),
        _ => ApiError::bad(if msg.is_empty() {
            format!("服务器返回错误（HTTP {}）", status)
        } else {
            format!("服务器返回错误（HTTP {}）：{}", status, msg)
        }),
    }
}

pub(super) fn valid_code(code:&str) -> bool {
    code.len()==10 && code.bytes().all(|b|b.is_ascii_digit())
}

#[derive(Deserialize)]
pub struct PairCode {
    code: String,
}

/// 本机兑换短码。长期凭据只存放在本机后端，不回传给 WebView。
pub async fn connect_device(State(st): State<AppState>, Json(input): Json<PairCode>) -> Result<Json<Value>,ApiError> {
    let code = input.code.trim();
    if !valid_code(code) {
        return Err(ApiError::bad("请输入 10 位数字配对码"));
    }
    begin_session(st,"/api/cloud/pair",json!({"code":code})).await
}

#[derive(Deserialize)]
pub struct AccountInput {
    username: String,
    password: String,
    #[serde(default)]
    invite: String,
}

pub async fn register_account(
    State(st): State<AppState>, Json(input): Json<AccountInput>,
) -> Result<Json<Value>,ApiError> {
    begin_session(st,"/api/cloud/register",json!({
        "username":input.username,"password":input.password,"invite":input.invite
    })).await
}

pub async fn login_account(
    State(st): State<AppState>, Json(input): Json<AccountInput>,
) -> Result<Json<Value>,ApiError> {
    begin_session(st,"/api/cloud/login",json!({"username":input.username,"password":input.password})).await
}

pub(super) fn default_server() -> CloudConfig {
    CloudConfig {base_url: PRIVATE_SERVER.into(), ..Default::default()}
}

const INSTALL_KEY: &str = "account_installation_v1";

fn local_platform() -> &'static str {
    if cfg!(target_os = "android") {
        if std::env::var("TISHUA_DEVICE_KIND").as_deref() == Ok("tablet") { "Android Tablet" }
        else { "Android" }
    } else if cfg!(windows) { "Windows" }
    else if cfg!(target_os = "linux") { "Linux" }
    else { "其他设备" }
}

// 安卓在不随系统备份迁移的目录保存随机数。恢复旧数据库到新设备时只退出原登录，
// 原账号在本地的笔记、草稿和待同步事件保留，重新登录后仍能使用。
pub fn bind_installation(db: &Connection, directory: &std::path::Path) -> Result<(), Box<dyn std::error::Error>> {
    use std::{fs, io::Write};
    let path = directory.join("account-install.v1");
    match fs::OpenOptions::new().write(true).create_new(true).open(&path) {
        Ok(mut file) => {
            file.write_all(&OsRng.gen::<[u8; 32]>())?;
            file.sync_all()?;
        }
        Err(e) if e.kind()==std::io::ErrorKind::AlreadyExists => (),
        Err(e) => return Err(e.into()),
    }
    let bytes = fs::read(path)?;
    if bytes.len() != 32 { return Err("本机安装信息损坏".into()) }
    let current = format!("{:x}", Sha256::digest(&bytes));
    let old = db.query_row("SELECT value FROM settings WHERE key=?1", [INSTALL_KEY],
                           |row| row.get::<_, String>(0)).optional()?;
    if old.as_ref() == Some(&current) { return Ok(()) }
    let cfg = load_cloud_config(db);
    if old.is_some() && cfg.base_url == PRIVATE_SERVER && cfg.account_id.is_some() {
        save_link(db, None, "{}", false)?;
    }
    db::set_setting(db, INSTALL_KEY, &current)?;
    Ok(())
}

// 只向个人服务器发送按账号隔离的随机安装编号，不采集硬件序列号。
fn installation_id(db: &Connection, username: &str) -> rusqlite::Result<String> {
    let seed = match db.query_row("SELECT value FROM settings WHERE key=?1", [INSTALL_KEY],
                                  |row| row.get::<_, String>(0)).optional()? {
        Some(value) => value,
        None => {
            let value = format!("{:x}", Sha256::digest(OsRng.gen::<[u8; 32]>()));
            db::set_setting(db, INSTALL_KEY, &value)?;
            value
        }
    };
    let name = username.trim().to_ascii_lowercase();
    Ok(format!("{:x}", Sha256::digest(format!("tss-install-v1:{seed}:{name}").as_bytes())))
}

/// 账号、邀请码只交给内置 HTTPS 服务，不使用自定义服务器地址或原服务器的访问令牌。
async fn begin_session(st: AppState, path: &str, mut body: Value) -> Result<Json<Value>,ApiError> {
    // 本机多个窗口重复点击时只提交一次，避免第二次登录使刚保存的令牌失效。
    static SIGNING_IN: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _pending = SIGNING_IN.try_lock().map_err(|_| ApiError::conflict("正在连接账号，请稍候。"))?;
    let saved = {
        let db = st.db.lock().unwrap();
        if load_cloud_config(&db).device_id.is_some() {
            return Err(ApiError::conflict("请先退出当前账号或解除设备配对。"));
        }
        if let Some(username) = body["username"].as_str() {
            body["installation_id"] = json!(installation_id(&db, username)?);
        }
        db::get_setting(&db,CLOUD_SETTINGS_KEY)
    };
    body["platform"] = json!(local_platform());
    let mut cfg = default_server();
    let (status,res) = remote_json(reqwest::Method::POST,&cfg,path,Some(&body)).await.map_err(ApiError::bad)?;
    drop(body);
    if status != 200 {
        return Err(remote_err(status,&res));
    }
    let token = res.get("token").and_then(Value::as_str)
        .filter(|s|s.len()==64 && s.bytes().all(|b|b.is_ascii_hexdigit()))
        .ok_or_else(|| ApiError::bad("服务器没有返回有效的设备凭据，请重新连接。"))?;
    let id = res.get("device_id").and_then(Value::as_i64)
        .filter(|n| *n > 0).ok_or_else(||ApiError::bad("未能获取新设备编号。"))?;
    cfg.device_id = Some(id);
    if path!="/api/cloud/pair" {
        let name = res["username"].as_str().filter(|s|!s.is_empty())
            .ok_or_else(||ApiError::bad("服务器未返回账号信息，请重新登录。"))?;
        cfg.username = Some(name.to_string());
        cfg.account_id = res["account_id"].as_i64().filter(|n|*n>0);
        cfg.role = res["role"].as_str().map(str::to_owned);
    }
    cfg.token = token.into();
    let serialized = serde_json::to_string(&cfg)?;
    let stored = {
        let db = st.db.lock().unwrap();
        db::get_setting(&db,CLOUD_SETTINGS_KEY) == saved &&
            save_link(&db,cfg.account_id,&serialized,false).is_ok()
    };
    if !stored {
        // 本地写入失败或连接中途手动改了配置，尽量撤销刚刚领到的设备权限。
        let _ = remote_json(reqwest::Method::POST,&cfg,"/api/cloud/disconnect",None).await;
        return Err(ApiError::bad("连接设置已变化或无法保存，请重新连接。"));
    }
    Ok(Json(cloud_settings_json(&cfg)))
}

/// 在服务端撤销本设备，然后才清空本地的凭据。网络异常时保留原设置以便重试。
pub async fn forget_device(State(st): State<AppState>) -> Result<Json<Value>,ApiError> {
    let cfg = require_cloud(&st)?;
    if cfg.base_url != PRIVATE_SERVER || cfg.device_id.is_none() {
        return Err(ApiError::bad("当前未配对个人服务器。"));
    }
    let (status,res) = remote_json(reqwest::Method::POST,&cfg,"/api/cloud/disconnect",None).await.map_err(ApiError::bad)?;
    if status != 401 && !(status==200 && res.get("ok")==Some(&Value::Bool(true))) {
        return Err(remote_err(status,&res));
    }
    clear_session(&st, &cfg,false)
}

fn clear_session(st: &AppState,cfg: &CloudConfig,remove:bool) -> Result<Json<Value>,ApiError> {
    let db = st.db.lock().unwrap();
    if load_cloud_config(&db).token == cfg.token {
        save_link(&db,None,"{}",remove)?;
    }
    Ok(Json(cloud_settings_json(&load_cloud_config(&db))))
}

// 只在内置服务明确拒绝登录凭据时切回游客。断网、超时、限流、密码输入错误均保留本机进度。
// clear_session 在同一把锁下比较令牌，不能让旧请求登出后来登录的设备。
pub(super) async fn session_json(
    st: &AppState, method: reqwest::Method, cfg: &CloudConfig, path: &str, body: Option<&Value>,
) -> Result<(u16, Value), String> {
    let installation = if path == "/api/cloud/profile" && cfg.base_url == PRIVATE_SERVER && cfg!(target_os="android") {
        cfg.username.as_deref().map(|username| installation_id(&st.db.lock().unwrap(), username))
            .transpose().map_err(|_| "读取本机安装信息失败。".to_string())?
    } else { None };
    let result = remote_request(method, cfg, path, body, installation).await?;
    if result.0 == 401 && cfg.base_url == PRIVATE_SERVER && cfg.account_id.is_some_and(|id| id>0) {
        // 旧服务的二次确认也会返回 401。只用令牌单独复核登录状态，不重发密码。
        let confirm = matches!(path, "/api/cloud/password" | "/api/cloud/close-account" | "/api/cloud/admin/role");
        if !confirm || matches!(
            remote_json(reqwest::Method::GET, cfg, "/api/cloud/profile", None).await, Ok((401, _))
        ) {
            let _ = clear_session(st, cfg, false).map_err(|e| e.message)?;
        }
    }
    Ok(result)
}

pub(super) fn active_account(st: &AppState) -> Result<CloudConfig,ApiError> {
    let cfg = require_cloud(st)?;
    if cfg.base_url!=PRIVATE_SERVER || cfg.username.is_none() || cfg.device_id.is_none() {
        return Err(ApiError::bad("请先使用账号登录。"));
    }
    Ok(cfg)
}

async fn account_action(st: &AppState, cfg: &CloudConfig, path: &str, body: Value) -> Result<(),ApiError> {
    let (s,v) = session_json(st,reqwest::Method::POST,cfg,path,Some(&body)).await.map_err(ApiError::bad)?;
    if s!=200 {return Err(remote_err(s,&v));}
    if v["ok"]!=true {return Err(ApiError::bad("操作未完成，请刷新后确认。"));}
    Ok(())
}

#[derive(Deserialize)]
pub struct PasswordInput {
    current_password: String,
    new_password: String,
}

pub async fn change_password(
    State(st): State<AppState>, Json(input): Json<PasswordInput>,
) -> Result<Json<Value>,ApiError> {
    let cfg = active_account(&st)?;
    account_action(&st,&cfg,"/api/cloud/password",json!({
        "current_password":input.current_password,"new_password":input.new_password
    })).await?;
    Ok(Json(json!({"ok":true})))
}

#[derive(Deserialize)]
pub struct CloseInput { password: String, confirm: String }

pub async fn close_account(
    State(st): State<AppState>, Json(input): Json<CloseInput>,
) -> Result<Json<Value>,ApiError> {
    let cfg = active_account(&st)?;
    account_action(&st,&cfg,"/api/cloud/close-account",json!({
        "password":input.password,"confirm":input.confirm
    })).await?;
    clear_session(&st,&cfg,true)
}

#[derive(Deserialize)]
pub struct PublishInput {
    remote_id: i64,
    published: bool,
    revision: i64,
}

pub async fn publish_remote(
    State(st): State<AppState>, Json(input): Json<PublishInput>,
) -> Result<Json<Value>,ApiError> {
    let cfg = active_account(&st)?;
    account_action(&st,&cfg,&format!("/api/cloud/banks/{}/publish",input.remote_id),
        json!({"published":input.published,"revision":input.revision})).await?;
    Ok(Json(json!({"ok":true,"published":input.published})))
}

// 只使用本机账号登录时保存的会话。手动配置的令牌、设备配对和请求头都不能代替登录。
pub(super) struct PlazaSession(pub(super) CloudConfig);

impl PlazaSession {
    fn load(db: &Connection) -> Result<Self, ApiError> {
        let cfg = load_cloud_config(db);
        if cfg.base_url != PRIVATE_SERVER
            || !cfg.device_id.is_some_and(|id| id > 0)
            || !cfg.account_id.is_some_and(|id| id > 0)
            || !cfg.username.as_deref().is_some_and(|name| !name.trim().is_empty())
            || cfg.token.len() != 64
            || !cfg.token.bytes().all(|b| b.is_ascii_hexdigit())
        {
            return Err(ApiError {
                status: StatusCode::UNAUTHORIZED,
                message: "请先登录题刷刷账号，再使用题库广场。".into(),
            });
        }
        super::profiles::checked(db, &cfg)?;
        Ok(Self(cfg))
    }
}

impl axum::extract::FromRequestParts<AppState> for PlazaSession {
    type Rejection = ApiError;

    async fn from_request_parts(
        _: &mut axum::http::request::Parts,
        st: &AppState,
    ) -> Result<Self, Self::Rejection> {
        Self::load(&st.db.lock().unwrap())
    }
}

async fn plaza_get(st: &AppState, cfg: &CloudConfig, path: &str) -> Result<Value, ApiError> {
    let (s, v) = session_json(st,reqwest::Method::GET, cfg, path, None).await.map_err(ApiError::bad)?;
    match s {
        200 => Ok(v),
        401 | 403 => Err(ApiError {
            status: StatusCode::UNAUTHORIZED,
            message: "登录已失效，请重新登录后使用题库广场。".into(),
        }),
        _ => Err(remote_err(s, &v)),
    }
}

pub(super) async fn plaza(
    State(st): State<AppState>, PlazaSession(cfg): PlazaSession, Query(search): Query<Search>,
) -> Result<Json<Value>,ApiError> {
    let (q,page) = search.checked()?;
    let mut url = reqwest::Url::parse(PRIVATE_SERVER).map_err(|_|ApiError::internal("未配置题库广场。"))?;
    url.query_pairs_mut().append_pair("q",q).append_pair("page",&page.to_string());
    if search.days>0 {url.query_pairs_mut().append_pair("days",&search.days.to_string());}
    if !search.scope.is_empty(){url.query_pairs_mut().append_pair("scope",&search.scope);}
    if !search.kind.is_empty(){url.query_pairs_mut().append_pair("kind",&search.kind);}
    let path = format!("/api/cloud/public?{}",url.query().unwrap_or_default());
    let mut v = plaza_get(&st,&cfg, &path).await?;
    let db=st.db.lock().unwrap();
    super::profiles::checked(&db,&cfg)?;
    if !v["banks"].is_array() {return Err(ApiError::bad("广场暂时无法打开，请稍后重试。"));}
    super::plaza_quality::link_updates(&db,&mut v)?;
    Ok(Json(v))
}

pub(super) async fn plaza_trial(
    State(st): State<AppState>, PlazaSession(cfg): PlazaSession, Path(id):Path<i64>,
)->Result<Json<Value>,ApiError>{
    let v=plaza_get(&st,&cfg,&format!("/api/cloud/public/{id}/trial")).await?;
    super::profiles::checked(&st.db.lock().unwrap(),&cfg)?;
    if !v["questions"].as_array().is_some_and(|qs|(1..=3).contains(&qs.len())){
        return Err(ApiError::bad("暂时无法试做，请稍后重试。"));
    }
    Ok(Json(v))
}

pub(super) async fn plaza_download(
    State(st): State<AppState>, PlazaSession(cfg): PlazaSession, Json(req): Json<CloudDownloadReq>,
) -> Result<Json<Value>,ApiError> {
    let path = format!("/api/cloud/public/{}",req.remote_id);
    let v = plaza_get(&st,&cfg, &path).await?;
    save_copy(&st, &v, req.remote_id, Some(&cfg))
}

/// POST /api/cloud/test —— 用已保存的云题库设置测试服务器连通性
pub async fn cloud_test(State(st): State<AppState>) -> Result<Json<Value>, ApiError> {
    let cfg = {
        let conn = st.db.lock().unwrap();
        load_cloud_config(&conn)
    };
    if !cfg.is_configured() {
        return Ok(Json(json!({ "ok": false, "message": "请先登录或配置服务器" })));
    }
    match session_json(&st,reqwest::Method::GET, &cfg, "/api/cloud/info", None).await {
        Ok((200, v)) if v.get("bank_count").and_then(Value::as_i64).is_none() => {
            Ok(Json(json!({"ok":false,"message":"此地址没有返回题刷刷云题库信息，请检查服务器地址。"})))
        }
        Ok((200, v)) => {
            let banks = v.get("bank_count").and_then(|x| x.as_i64()).unwrap_or(0);
            let qs = v.get("total_questions").and_then(|x| x.as_i64()).unwrap_or(0);
            let token_note = if v.get("token_required").and_then(|x| x.as_bool()).unwrap_or(false) {
                " · 服务器已启用访问令牌"
            } else {
                " · 服务器未设置访问令牌"
            };
            Ok(Json(json!({
                "ok": true,
                "message": format!("连接成功：服务器上有 {} 个题库、{} 道题{}", banks, qs, token_note),
                "info": v,
            })))
        }
        Ok((s, v)) => Ok(Json(json!({ "ok": false, "message": remote_err(s, &v).message }))),
        Err(e) => Ok(Json(json!({ "ok": false, "message": e }))),
    }
}

/// GET /api/cloud/remote —— 服务器上的题库列表（App 代调）
pub async fn cloud_remote_list(State(st): State<AppState>) -> Result<Json<Value>, ApiError> {
    let cfg = require_cloud(&st)?;
    let (s, v) = session_json(&st,reqwest::Method::GET, &cfg, "/api/cloud/banks", None).await.map_err(ApiError::bad)?;
    if s != 200 {
        return Err(remote_err(s, &v));
    }
    if !v.get("banks").is_some_and(Value::is_array) {
        return Err(ApiError::bad("这个地址未返回有效的云题库列表，请检查服务器设置。"));
    }
    Ok(Json(v))
}

#[derive(Deserialize)]
pub struct CloudUploadReq {
    pub bank_id: i64,
    /// 服务器上已有同名题库时，覆盖这个 id 的题库
    #[serde(default)]
    pub replace_remote_id: Option<i64>,
    #[serde(default)]
    pub expected_revision: Option<i64>,
}

/// POST /api/cloud/upload —— 把本机题库上传到服务器（同名 409，可带 replace_remote_id 覆盖）
pub async fn cloud_upload_local(State(st): State<AppState>, Json(req): Json<CloudUploadReq>) -> Result<Json<Value>, ApiError> {
    Ok(Json(send_bank(&st,req,None).await?))
}

pub(super) async fn send_bank(st:&AppState,req:CloudUploadReq,automatic:Option<&CloudConfig>)->Result<Value,ApiError>{
    let (cfg, name, desc, color, questions,sending,slots) = {
        let conn = st.db.lock().unwrap();
        let (name, desc, color, source): (String, String, String, String) = conn
            .query_row("SELECT name, description, color, source FROM available_banks WHERE id = ?1", params![req.bank_id], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))
            })
            .optional()?
            .ok_or_else(|| ApiError::not_found("本机没有这个题库"))?;
        super::banks::check_redistribution(&source)?;
        if super::recovery::has_hidden(&conn,req.bank_id)? {
            return Err(ApiError::conflict(super::recovery::UPLOAD_PAUSED));
        }
        let cfg = require_cloud_config(&conn)?;
        let mut stmt = conn.prepare(&format!("{} WHERE q.bank_id = ?1 ORDER BY q.sort_index, q.id", Q_SELECT))?;
        let qs: Vec<QRow> = stmt.query_map(params![req.bank_id], db::map_q)?.collect::<rusqlite::Result<Vec<_>>>()?;
        drop(stmt);
        let questions: Vec<Value> = qs
            .iter()
            .map(|q| {
                json!({
                    "qtype": q.qtype, "stem": q.stem, "options": q.options, "answer": q.answer,
                    "explanation": q.explanation, "chapter": q.chapter, "knowledge": q.knowledge,
                    "difficulty": q.difficulty, "tags": q.tags, "source": q.source,
                })
            })
            .collect();
        let (sending,slots)=super::bank_versions::before_send(&conn,&cfg,&req,automatic,&qs)?;
        (cfg, name, desc, color, questions,sending,slots)
    };
    if questions.is_empty() {
        return Err(ApiError::bad("这个题库里还没有题目，不能上传"));
    }
    let mut body = json!({
        "name":name, "description":desc, "color":color, "questions":questions, "expected_revision":req.expected_revision,
    });
    if automatic.is_some(){body["automatic"]=json!(true);}
    if let Some(slots)=slots{body["local_slots"]=json!(slots);}
    let (s, mut v) = match req.replace_remote_id {
        Some(rid) => session_json(&st,reqwest::Method::PUT, &cfg, &format!("/api/cloud/banks/{}", rid), Some(&body)).await,
        None => session_json(&st,reqwest::Method::POST, &cfg, "/api/cloud/banks", Some(&body)).await,
    }
    .map_err(ApiError::bad)?;
    if s != 200 {
        return Err(remote_err(s, &v));
    }
    super::bank_versions::after_send(&st.db.lock().unwrap(),&cfg,sending,&v)?;
    if let Some(data)=v.as_object_mut(){data.remove("lineage");}
    Ok(v)
}

#[derive(Deserialize)]
pub struct CloudDownloadReq {
    pub remote_id: i64,
}

pub(super) fn parse_download_questions(bank: &Value, remote_id: i64) -> Result<Vec<crate::ai::AiQuestion>, ApiError> {
    if let Some(id) = bank.get("id") {
        if id.as_i64() != Some(remote_id) {
            return Err(ApiError::bad("服务器返回的题库编号与请求不一致"));
        }
    }
    let questions = bank.get("questions").and_then(Value::as_array)
        .ok_or_else(|| ApiError::bad("服务器返回的题目格式不正确"))?;
    if let Some(count) = bank.get("question_count") {
        let count = count.as_u64().ok_or_else(|| ApiError::bad("服务器返回的题目数量格式不正确"))?;
        if count != questions.len() as u64 {
            return Err(ApiError::bad(format!("服务器声明有 {} 题，实际返回 {} 题，请重试", count, questions.len())));
        }
    }
    if questions.is_empty() || questions.len()>MAX_CLOUD_QUESTIONS {
        return Err(ApiError::bad("云端题库为空或题目数量超出限制。"));
    }
    questions.iter().enumerate().map(|(i, q)| {
        serde_json::from_value(q.clone())
            .map_err(|_| ApiError::bad(format!("服务器上的第 {} 题格式不正确", i + 1)))
    }).collect()
}

/// POST /api/cloud/download —— 把服务器上的题库下载到本机（复制为新的本地题库，重名加「（云端）」）
pub async fn cloud_download(State(st): State<AppState>, Json(req): Json<CloudDownloadReq>) -> Result<Json<Value>, ApiError> {
    let cfg = require_cloud(&st)?;
    let (s, v) = session_json(&st,reqwest::Method::GET, &cfg, &format!("/api/cloud/banks/{}", req.remote_id), None)
        .await
        .map_err(ApiError::bad)?;
    if s != 200 {
        return Err(remote_err(s, &v));
    }
    save_versioned(&st, &v, req.remote_id, None,Some(&cfg),false)
}

fn save_copy(st: &AppState, v: &Value, remote_id: i64, plaza_session: Option<&CloudConfig>) -> Result<Json<Value>,ApiError> {
    save_versioned(st,v,remote_id,plaza_session,plaza_session,false)
}

pub(super) fn save_versioned(st:&AppState,v:&Value, remote_id:i64,plaza_session:Option<&CloudConfig>,session:Option<&CloudConfig>,restore:bool)->Result<Json<Value>,ApiError>{
    let bank = v.get("bank").ok_or_else(|| ApiError::bad("服务器返回的数据格式不对"))?;
    let name = bank.get("name").and_then(|x| x.as_str()).unwrap_or("").trim().to_string();
    let name = if name.is_empty() { "云端题库".to_string() } else { name };
    let desc = bank.get("description").and_then(|x| x.as_str()).unwrap_or("").trim().to_string();
    let color = bank.get("color").and_then(|x| x.as_str()).unwrap_or("blue").to_string();
    let questions = parse_download_questions(bank, remote_id)?;

    let mut conn = st.db.lock().unwrap();
    let signed=session.filter(|cfg|cfg.base_url==PRIVATE_SERVER&&cfg.account_id.is_some_and(|id|id>0));
    Ok(Json(import_copy(&mut conn, &name, &desc, &color, &questions, remote_id, plaza_session, signed.map(|cfg|(cfg,bank)),restore)?))
}

#[cfg(test)]
fn import_cloud_bank(conn:&mut Connection,name:&str,desc:&str,color:&str,questions:&[crate::ai::AiQuestion],remote_id:i64,
                    plaza_session:Option<&CloudConfig>)->Result<Value,ApiError>{
    import_copy(conn,name,desc,color,questions,remote_id,plaza_session,None,false)
}

fn import_copy(
    conn: &mut Connection,
    name: &str,
    desc: &str,
    color: &str,
    questions: &[crate::ai::AiQuestion],
    remote_id: i64,
    plaza_session: Option<&CloudConfig>,
    signed:Option<(&CloudConfig,&Value)>,
    restore:bool,
) -> Result<Value, ApiError> {
    if questions.is_empty() {
        return Err(ApiError::bad("服务器上的这个题库是空的"));
    }

    let tx = conn.transaction()?;
    // 写入时再次核对登录会话，来源只取自下载入口，不信任响应中的同名字段。
    let (origin, label) = if let Some(cfg) = plaza_session {
        super::profiles::checked(&tx, cfg)?;
        ("plaza", "广场题库")
    } else {
        ("cloud", "云题库")
    };
    let binding=if let Some((cfg,meta))=signed{
        let uid=super::profiles::checked(&tx,cfg)?;
        if restore{
            if let Some(id)=super::bank_versions::already_here(&tx,uid,remote_id,name,questions)?{
                return Ok(json!({"ok":true,"skipped":true,"bank_id":id,"imported":0}))
            }
        }
        if restore||meta.get("lineage").is_some(){Some((uid,meta))}else{None}
    }else{None};
    let taken = |n: &str| -> Result<bool, ApiError> {
        Ok(tx
            .query_row("SELECT 1 FROM available_banks WHERE name = ?1", params![n], |r| r.get::<_, i64>(0))
            .optional()?
            .is_some())
    };
    let mut new_name = name.to_string();
    if taken(&new_name)? {
        new_name = format!("{}（云端）", name);
        let mut i = 2;
        while taken(&new_name)? {
            new_name = format!("{}（云端 {}）", name, i);
            i += 1;
        }
    }
    let changed = tx.execute(
        "INSERT INTO banks (name, description, color, source, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, datetime('now','localtime'), datetime('now','localtime'))",
        params![new_name, desc, color, origin],
    )?;
    if changed != 1 {
        return Err(ApiError::internal("创建云题库副本失败"));
    }
    let new_id = tx.last_insert_rowid();
    let changed = tx.execute(
        "INSERT INTO import_jobs (bank_id, source_type, file_name, status, created_at)
         VALUES (?1, ?2, ?3, 'running', datetime('now','localtime'))",
        params![new_id, origin, format!("{}：{}", label, name)],
    )?;
    if changed != 1 {
        return Err(ApiError::internal("创建云题库导入记录失败"));
    }
    let job_id = tx.last_insert_rowid();

    let mut inserted_ids = Vec::with_capacity(questions.len());
    {
        let mut insert = tx.prepare(
            "INSERT INTO questions (bank_id, qtype, stem, options, answer, explanation, chapter, knowledge, difficulty, tags, source, fingerprint, import_batch_id, sort_index, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, datetime('now','localtime'))",
        )?;
        for (i, q) in questions.iter().enumerate() {
            let pr = crate::import::finalize_ai_row(i + 1, q);
            if pr.status == "error" {
                return Err(ApiError::bad(format!("服务器上的第 {} 题有问题：{}", i + 1, pr.errors.join("；"))));
            }
            let options_json = serde_json::to_string(&pr.options)?;
            let source = if q.source.trim().is_empty() { format!("{} {}", label, name) } else { pr.source.clone() };
            let changed = insert.execute(params![
                new_id,
                pr.qtype,
                pr.stem,
                options_json,
                pr.answer,
                pr.explanation,
                pr.chapter,
                pr.knowledge,
                pr.difficulty,
                pr.tags,
                source,
                pr.fingerprint,
                job_id,
                i as i64
            ])?;
            if changed != 1 {
                return Err(ApiError::internal(format!("第 {} 题写入失败", i + 1)));
            }
            inserted_ids.push(tx.last_insert_rowid());
        }
    }
    let n_ok = inserted_ids.len() as i64;
    let report = json!({
        "inserted_ids": inserted_ids,
        "inserted": n_ok, "updated": 0, "skipped": 0, "failed": 0,
        "failed_rows": [], "warning_rows": [], "note": "",
    });
    let changed = tx.execute(
        "UPDATE import_jobs SET status = 'done', total = ?1, success = ?1, report = ?2 WHERE id = ?3",
        params![n_ok, report.to_string(), job_id],
    )?;
    if changed != 1 {
        return Err(ApiError::internal("更新云题库导入记录失败"));
    }
    if let Some((uid,meta))=binding{
        super::bank_versions::bind_copy(&tx,new_id,meta,origin,uid,false)?;
    }
    tx.commit()?;
    Ok(json!({
        "ok": true,
        "bank_id": new_id,
        "bank_name": new_name,
        "imported": n_ok,
        "job_id": job_id,
        "remote_id": remote_id,
    }))
}

/// DELETE /api/cloud/remote/{id} —— 删除服务器上的题库
pub async fn cloud_remote_delete(State(st): State<AppState>, Path(id): Path<i64>, Query(expected): Query<ExpectedRevision>) -> Result<Json<Value>,ApiError> {
    let cfg = require_cloud(&st)?;
    let suffix = expected.revision.map(|v|format!("?revision={v}")).unwrap_or_default();
    let (s,v) = session_json(&st,reqwest::Method::DELETE, &cfg, &format!("/api/cloud/banks/{id}{suffix}"), None)
        .await
        .map_err(ApiError::bad)?;
    if s != 200 {
        return Err(remote_err(s, &v));
    }
    Ok(Json(v))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ai::AiQuestion;
    use crate::models::OptionItem;
    use std::sync::{Arc, Mutex};

    fn memory_db() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch("PRAGMA foreign_keys = ON;").unwrap();
        db::init_schema(&conn);
        conn
    }

    #[test]
    fn installation_identity_is_private_and_restored_data_needs_fresh_login() {
        let db = memory_db();
        let root = std::env::temp_dir().join(format!("tss-install-{:032x}", OsRng.gen::<u128>()));
        std::fs::create_dir(&root).unwrap();
        bind_installation(&db, &root).unwrap();
        let first = installation_id(&db, " 组员Ab ").unwrap();
        assert_eq!(first, installation_id(&db, "组员ab").unwrap());
        assert_ne!(first, installation_id(&db, "组员乙").unwrap());
        assert!(sessions::installation_hash(Some(&first)).is_ok());
        let cfg = CloudConfig {
            base_url: PRIVATE_SERVER.into(), token: "f1".repeat(32), device_id: Some(41),
            username: Some("组员Ab".into()), account_id: Some(7), role: Some("user".into()),
        };
        save_link(&db, Some(7), &serde_json::to_string(&cfg).unwrap(), false).unwrap();
        bind_installation(&db, &root).unwrap();
        assert_eq!(load_cloud_config(&db).account_id, Some(7));
        let public = cloud_settings_json(&cfg).to_string();
        assert!(!public.contains(&first) && !public.contains(&cfg.token));
        let moved = root.join("new");
        std::fs::create_dir(&moved).unwrap();
        bind_installation(&db, &moved).unwrap();
        assert_ne!(first, installation_id(&db, "组员ab").unwrap());
        assert_eq!(crate::api::profiles::current(&db).unwrap(), 0);
        assert!(!load_cloud_config(&db).is_configured());
        for path in [moved, root] {
            std::fs::remove_file(path.join("account-install.v1")).unwrap();
            std::fs::remove_dir(path).unwrap();
        }
    }

    fn assert_empty_import(conn: &Connection) {
        for table in ["banks", "questions", "import_jobs"] {
            let count: i64 = conn.query_row(&format!("SELECT COUNT(*) FROM {}", table), [], |r| r.get(0)).unwrap();
            assert_eq!(count, 0, "{}", table);
        }
    }

    fn sample_qs() -> Vec<AiQuestion> {
        vec![
            AiQuestion {
                qtype: "单选".into(),
                stem: "1 + 1 = ?".into(),
                options: vec![
                    OptionItem { key: "A".into(), text: "1".into() },
                    OptionItem { key: "B".into(), text: "2".into() },
                ],
                answer: "b".into(),
                explanation: "基础".into(),
                ..Default::default()
            },
            AiQuestion { qtype: "判断".into(), stem: "地球是圆的。".into(), answer: "√".into(), ..Default::default() },
            AiQuestion { qtype: "填空".into(), stem: "首都是____。".into(), answer: "北京".into(), ..Default::default() },
        ]
    }

    #[test]
    fn cloud_questions_are_normalized() {
        let out = normalize_cloud_questions(&sample_qs()).unwrap();
        assert_eq!(out.len(), 3);
        assert_eq!(out[0]["qtype"], "single");
        assert_eq!(out[0]["answer"], "B");
        assert_eq!(out[1]["qtype"], "judge");
        assert_eq!(out[1]["answer"], "对");
        assert_eq!(out[2]["answer"], "北京");
        // 不是 AI 识别的题不会被标成「AI 识别」
        assert_eq!(out[0]["source"], "");
    }

    #[test]
    fn cloud_questions_reject_invalid() {
        let bad = vec![AiQuestion {
            qtype: "single".into(),
            stem: "答案不在选项".into(),
            options: vec![
                OptionItem { key: "A".into(), text: "1".into() },
                OptionItem { key: "B".into(), text: "2".into() },
            ],
            answer: "D".into(),
            ..Default::default()
        }];
        let e = normalize_cloud_questions(&bad).unwrap_err();
        assert!(e.contains("第 1 题") && e.contains("不在选项中"), "{e}");
        assert!(normalize_cloud_questions(&[]).is_err());
    }

    #[test]
    fn download_rejects_malformed_questions_with_position() {
        assert!(parse_download_questions(&json!({"questions": "无效"}), 1).is_err());
        assert!(parse_download_questions(&json!({"questions": []}), 1).is_err());
        let bank = json!({"questions": [
            {"qtype": "judge", "stem": "测试", "answer": "对"},
            {"qtype": "single"}
        ]});
        let err = parse_download_questions(&bank, 1).err().expect("格式错误的题目应被拒绝");
        assert_eq!(err.status, StatusCode::BAD_REQUEST);
        assert!(err.message.contains("第 2 题"));
    }

    #[test]
    fn download_checks_bank_id_and_question_count() {
        let q = json!({"qtype": "judge", "stem": "测试", "answer": "对"});
        let bank = json!({"id": 42, "question_count": 1834, "questions": vec![q.clone(); 1834]});
        let questions = parse_download_questions(&bank, 42)
            .unwrap_or_else(|e| panic!("完整题库应被接受：{}", e.message));
        assert_eq!(questions.len(), 1834);
        let err = parse_download_questions(&bank, 43).err().expect("题库编号不一致应被拒绝");
        assert!(err.message.contains("题库编号"));

        let shortened = json!({"id": 42, "question_count": 1834, "questions": vec![q; 1833]});
        let err = parse_download_questions(&shortened, 42).err().expect("题目数量不一致应被拒绝");
        assert!(err.message.contains("1834") && err.message.contains("1833"));
        let malformed_count = json!({"id": 42, "question_count": "1834", "questions": []});
        assert!(parse_download_questions(&malformed_count, 42).is_err());
        let legacy = json!({"questions": [{"qtype": "judge", "stem": "测试", "answer": "对"}]});
        assert_eq!(parse_download_questions(&legacy, 42).unwrap_or_else(|e| panic!("旧格式应被接受：{}", e.message)).len(), 1);
    }

    #[tokio::test]
    async fn corrupt_server_payload_is_not_reported_as_empty() {
        let conn = memory_db();
        conn.execute(
            "INSERT INTO cloud_banks (name, payload, created_at, updated_at) VALUES ('测试题库', '无效', '测试', '测试')",
            [],
        ).unwrap();
        let st = AppState { db: Arc::new(Mutex::new(conn)), cloud_token: None };
        let err = cloud_get(State(st), None, Path(1), HeaderMap::new()).await.err().expect("损坏的数据应返回错误");
        assert_eq!(err.status, StatusCode::INTERNAL_SERVER_ERROR);
        assert!(err.message.contains("格式不正确"));
    }

    #[tokio::test]
    async fn download_keeps_report_order_and_undo_behavior() {
        let conn = memory_db();
        conn.execute(
            "INSERT INTO banks (name, created_at, updated_at) VALUES ('测试题库', '测试', '测试'), ('测试题库（云端）', '测试', '测试')",
            [],
        ).unwrap();
        let st = AppState { db: Arc::new(Mutex::new(conn)), cloud_token: None };
        let result = import_cloud_bank(&mut st.db.lock().unwrap(), "测试题库", "说明", "blue", &sample_qs(), 42, None)
            .unwrap_or_else(|e| panic!("导入失败：{}", e.message));
        assert_eq!(result["bank_name"], "测试题库（云端 2）");
        assert_eq!(result["imported"], 3);
        assert_eq!(result["remote_id"], 42);
        let bank_id = result["bank_id"].as_i64().unwrap();
        let job_id = result["job_id"].as_i64().unwrap();
        {
            let conn = st.db.lock().unwrap();
            let mut stmt = conn.prepare(
                "SELECT id, qtype, answer, import_batch_id, sort_index FROM questions WHERE bank_id = ?1 ORDER BY sort_index",
            ).unwrap();
            let copied: Vec<(i64, String, String, i64, i64)> = stmt.query_map(params![bank_id], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))
            }).unwrap().collect::<rusqlite::Result<_>>().unwrap();
            assert_eq!(copied.len(), 3);
            assert_eq!((&copied[0].1, &copied[0].2), (&"single".to_string(), &"B".to_string()));
            assert_eq!((&copied[1].1, &copied[1].2), (&"judge".to_string(), &"对".to_string()));
            assert!(copied.iter().enumerate().all(|(i, q)| q.3 == job_id && q.4 == i as i64));
            let (status, report): (String, String) = conn.query_row(
                "SELECT status, report FROM import_jobs WHERE id = ?1", params![job_id], |r| Ok((r.get(0)?, r.get(1)?)),
            ).unwrap();
            assert_eq!(status, "done");
            let report: Value = serde_json::from_str(&report).unwrap();
            assert_eq!(report["inserted_ids"], json!([copied[0].0, copied[1].0, copied[2].0]));
        }
        let Json(undone) = crate::api::import_api::undo(State(st.clone()), Path(job_id)).await
            .unwrap_or_else(|e| panic!("撤销失败：{}", e.message));
        assert_eq!(undone["removed"], 3);
        assert_eq!(undone["removed_bank"], false);
        let conn = st.db.lock().unwrap();
        let remaining: i64 = conn.query_row("SELECT COUNT(*) FROM questions WHERE bank_id = ?1", params![bank_id], |r| r.get(0)).unwrap();
        assert_eq!(remaining, 0);
    }

    #[test]
    fn invalid_or_failed_download_rolls_back_all_writes() {
        let mut conn = memory_db();
        let mut questions = sample_qs();
        questions[1].stem.clear();
        let err = import_cloud_bank(&mut conn, "测试题库", "", "red", &questions, 1, None)
            .err().expect("无效题目应被拒绝");
        assert_eq!(err.status, StatusCode::BAD_REQUEST);
        assert!(err.message.contains("第 2 题"));
        assert_empty_import(&conn);

        conn.execute_batch(
            "CREATE TRIGGER skip_question BEFORE INSERT ON questions
             WHEN NEW.sort_index = 1 BEGIN SELECT RAISE(IGNORE); END",
        ).unwrap();
        assert!(import_cloud_bank(&mut conn, "测试题库", "", "red", &sample_qs(), 1, None).is_err());
        assert_empty_import(&conn);
        conn.execute_batch("DROP TRIGGER skip_question;").unwrap();

        conn.execute_batch(
            "CREATE TRIGGER skip_job BEFORE UPDATE OF status ON import_jobs BEGIN SELECT RAISE(IGNORE); END",
        ).unwrap();
        assert!(import_cloud_bank(&mut conn, "测试题库", "", "red", &sample_qs(), 1, None).is_err());
        assert_empty_import(&conn);
        conn.execute_batch("DROP TRIGGER skip_job;").unwrap();

        conn.execute_batch(
            "CREATE TRIGGER fail_job BEFORE UPDATE OF status ON import_jobs
             WHEN NEW.status = 'done' BEGIN SELECT RAISE(ABORT, '测试失败'); END",
        ).unwrap();
        assert!(import_cloud_bank(&mut conn, "测试题库", "", "red", &sample_qs(), 1, None).is_err());
        assert_empty_import(&conn);
    }

    #[test]
    fn download_handles_maximum_sized_question_bank() {
        let mut conn = memory_db();
        let questions = vec![sample_qs()[0].clone(); MAX_CLOUD_QUESTIONS];
        let result = import_cloud_bank(&mut conn, "测试题库", "", "red", &questions, 1, None)
            .unwrap_or_else(|e| panic!("导入失败：{}", e.message));
        assert_eq!(result["imported"], MAX_CLOUD_QUESTIONS);
        let report: String = conn.query_row("SELECT report FROM import_jobs", [], |r| r.get(0)).unwrap();
        let report: Value = serde_json::from_str(&report).unwrap();
        assert_eq!(report["inserted_ids"].as_array().unwrap().len(), MAX_CLOUD_QUESTIONS);
    }

    #[tokio::test]
    async fn cloud_settings_are_private_and_scoped_to_one_server() {
        let conn = Connection::open_in_memory().unwrap();
        db::init_schema(&conn);
        let st = AppState { db: Arc::new(Mutex::new(conn)), cloud_token: None };
        let personal = get_cloud_settings(State(st.clone())).await.ok().unwrap().0;
        assert_eq!(personal["configured"], false);
        assert_eq!(personal["base_url"], PRIVATE_SERVER);
        let cfg = CloudConfig { base_url: PRIVATE_SERVER.into(), token: "private-device".into(), device_id: Some(9), username: None, ..Default::default() };
        db::set_setting(&st.db.lock().unwrap(), CLOUD_SETTINGS_KEY, &serde_json::to_string(&cfg).unwrap()).unwrap();
        let paired = get_cloud_settings(State(st.clone())).await.ok().unwrap().0;
        assert_eq!(paired["configured"], true);
        assert_eq!(paired["device_id"], 9);
        assert_eq!(paired["token_hint"], "");
        assert!(paired.get("token").is_none());
        let other = CloudConfigInput { base_url: "https://example.org/backup/".into(), token: None, clear_token: false };
        let changed = put_cloud_settings(State(st.clone()), Json(other)).await.ok().unwrap().0;
        assert_eq!(changed["base_url"], "https://example.org/backup");
        assert_eq!(changed["has_token"], false);
        assert!(changed["device_id"].is_null());
        assert!(load_cloud_config(&st.db.lock().unwrap()).token.is_empty());
    }

    #[test]
    fn plaza_requires_a_local_account_on_the_builtin_server() {
        let db = memory_db();
        let signed_in = CloudConfig {
            base_url: PRIVATE_SERVER.into(),
            token: "ab".repeat(32),
            device_id: Some(5),
            username: Some("测试甲".into()),
            account_id: Some(7),
            ..Default::default()
        };
        for cfg in [
            CloudConfig::default(),
            CloudConfig { username: None, account_id: None, ..signed_in.clone() },
            CloudConfig { base_url: "https://example.invalid".into(), ..signed_in.clone() },
            CloudConfig { token: String::new(), ..signed_in.clone() },
            CloudConfig { token: "zz".repeat(32), ..signed_in.clone() },
            CloudConfig { account_id: Some(0), ..signed_in.clone() },
            CloudConfig { device_id: None, ..signed_in.clone() },
        ] {
            save_link(&db, cfg.account_id, &serde_json::to_string(&cfg).unwrap(), false).unwrap();
            let denied = PlazaSession::load(&db).err().expect("非账号配置不能发起广场请求");
            assert_eq!(denied.status, StatusCode::UNAUTHORIZED);
        }
        let data = serde_json::to_string(&signed_in).unwrap();
        save_link(&db, Some(9), &data, false).unwrap();
        assert_eq!(PlazaSession::load(&db).err().unwrap().status, StatusCode::CONFLICT);
        save_link(&db, signed_in.account_id, &data, false).unwrap();
        assert!(PlazaSession::load(&db).is_ok());
    }

    #[test]
    fn plaza_download_does_not_cross_login_sessions() {
        let st = AppState { db: Arc::new(Mutex::new(memory_db())), cloud_token: None };
        let original = CloudConfig {
            base_url: PRIVATE_SERVER.into(),
            token: "ab".repeat(32),
            device_id: Some(5),
            username: Some("测试甲".into()),
            account_id: Some(7),
            ..Default::default()
        };
        let payload = json!({"bank": {"id": 42, "name": "测试广场", "source": "cloud", "question_count": 1,
            "questions": [{"qtype": "judge", "stem": "测试", "answer": "对"}]}});
        let store = |cfg: &CloudConfig| {
            save_link(&st.db.lock().unwrap(), cfg.account_id, &serde_json::to_string(cfg).unwrap(), false).unwrap();
        };
        store(&original);
        let PlazaSession(saved) = PlazaSession::load(&st.db.lock().unwrap()).ok().unwrap();
        for current in [
            CloudConfig::default(),
            CloudConfig { device_id: Some(6), token: "cd".repeat(32), ..original.clone() },
            CloudConfig { device_id: Some(7), token: "ef".repeat(32), username: Some("测试乙".into()),
                account_id: Some(8), ..original.clone() },
        ] {
            store(&current);
            let denied = save_copy(&st, &payload, 42, Some(&saved)).err().expect("旧会话不能写入题库");
            assert_eq!(denied.status, StatusCode::CONFLICT);
            assert_empty_import(&st.db.lock().unwrap());
        }
        store(&original);
        let copied = save_copy(&st, &payload, 42, Some(&saved)).unwrap_or_else(|e| panic!("{}", e.message));
        let qid: i64 = st.db.lock().unwrap().query_row(
            "SELECT q.id FROM available_questions q JOIN available_banks b ON b.id=q.bank_id
             JOIN available_import_jobs j ON j.id=q.import_batch_id
             WHERE b.id=?1 AND j.id=?2 AND b.source='plaza' AND j.source_type='plaza'",
            params![copied["bank_id"].as_i64(), copied["job_id"].as_i64()], |r| r.get(0),
        ).unwrap();
        store(&CloudConfig::default());
        {
            let conn = st.db.lock().unwrap();
            db::init_schema(&conn);
            crate::api::profiles::prepare(&conn).unwrap();
            assert!(db::get_q(&conn, qid).unwrap().is_none());
            for (table, expected) in [("questions", 1), ("study_refs", 1), ("available_banks", 0),
                                      ("available_questions", 0), ("available_import_jobs", 0)] {
                let count: i64 = conn.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r.get(0)).unwrap();
                assert_eq!(count, expected, "{table}");
            }
        }
        // 同样的内容从私人云下载时仍是普通副本，游客可用。
        let private = save_copy(&st, &payload, 42, None).unwrap_or_else(|e| panic!("{}", e.message));
        let origin: String = st.db.lock().unwrap().query_row(
            "SELECT source FROM available_banks WHERE id=?1", [private["bank_id"].as_i64().unwrap()], |r| r.get(0),
        ).unwrap();
        assert_eq!(origin, "cloud");
        store(&original);
        let restored = db::get_q(&st.db.lock().unwrap(), qid).unwrap().unwrap();
        assert_eq!(restored.bank_name, "测试广场");
        assert_eq!(restored.stem, "测试");
    }

    #[test]
    fn header_token_reads_x_token_and_bearer() {
        let mut h = HeaderMap::new();
        assert_eq!(header_token(&h), None);
        h.insert("x-token", "abc".parse().unwrap());
        assert_eq!(header_token(&h).as_deref(), Some("abc"));
        let mut h2 = HeaderMap::new();
        h2.insert("authorization", "Bearer xyz".parse().unwrap());
        assert_eq!(header_token(&h2).as_deref(), Some("xyz"));
        let mut h3 = HeaderMap::new();
        h3.insert("x-token", "  ".parse().unwrap());
        assert_eq!(header_token(&h3), None);
    }
}

// 本机代理只转发到内置私有服务。账号切换期间迟到的响应不能覆盖新登录。
pub(super) async fn account_profile(State(st):State<AppState>)->Result<Json<Value>,ApiError>{
    let mut cfg=active_account(&st)?;
    let (s,v)=session_json(&st,reqwest::Method::GET,&cfg,"/api/cloud/profile",None).await.map_err(ApiError::bad)?;
    if s!=200{return Err(remote_err(s,&v));}
    let uid=v["account_id"].as_i64().filter(|i|*i>0).ok_or_else(||ApiError::bad("无法获取账号身份。"))?;
    if cfg.account_id.is_some_and(|current|current!=uid)||cfg.username.as_deref()!=v["username"].as_str(){
        return Err(ApiError::conflict("登录状态已变化，请重新登录。"));
    }
    let db=st.db.lock().unwrap();
    if load_cloud_config(&db).token!=cfg.token{return Err(ApiError::conflict("请刷新账号信息。"));}
    let role=v["role"].as_str().map(str::to_owned);
    if cfg.role!=role||cfg.account_id.is_none(){
        cfg.account_id=Some(uid);
        cfg.role=role;
        save_link(&db,Some(uid),&serde_json::to_string(&cfg)?,false)?;
    }
    Ok(Json(v))
}
async fn manage_request(st:&AppState,path:&str,body:Value)->Result<Json<Value>,ApiError>{
    let cfg=active_account(st)?;
    let (s,v)=session_json(st,reqwest::Method::POST,&cfg,path,Some(&body)).await.map_err(ApiError::bad)?;
    if s!=200{return Err(remote_err(s,&v));}
    super::profiles::checked(&st.db.lock().unwrap(),&cfg)?;
    Ok(Json(v))
}
pub(super) async fn invite(State(st):State<AppState>,Json(input):Json<Value>)->Result<Json<Value>,ApiError>{
    manage_request(&st,"/api/cloud/admin/invite",input).await
}
pub(super) async fn set_role(State(st):State<AppState>,Json(input):Json<Value>)->Result<Json<Value>,ApiError>{
    manage_request(&st,"/api/cloud/admin/role",input).await
}
pub(super) async fn members(State(st):State<AppState>,Json(input):Json<Value>)->Result<Json<Value>,ApiError>{
    manage_request(&st,"/api/cloud/admin/members",input).await
}
