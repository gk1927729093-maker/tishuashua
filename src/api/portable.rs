//! 只迁移当前学习空间的白名单资料。校验值用于识别文件损坏，不代替归属和字段检查。
use super::{portability, profiles, ApiError, AppState};
use axum::{extract::State, http::HeaderMap, Json};
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

mod history;
pub(super) const LIMIT: usize = 26 * 1024 * 1024;
pub(super) fn init(db: &Connection) -> rusqlite::Result<()> {
    db.execute_batch("CREATE TEMP VIEW IF NOT EXISTS portable_banks AS
         SELECT b.* FROM available_banks b LEFT JOIN bank_links l ON l.bank_id=b.id
         WHERE b.source!='plaza' AND (l.source IS NULL OR (l.source!='plaza' AND l.uid=(SELECT uid FROM study_current)))
           AND NOT EXISTS(SELECT 1 FROM import_jobs j WHERE j.bank_id=b.id AND j.source_type='plaza');")
}
fn bad() -> ApiError {
    ApiError::bad("迁移文件损坏或格式不受支持，原数据未改动。")
}
fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}
fn space(uid: i64) -> String {
    if uid == 0 {
        "guest".into()
    } else {
        digest(format!("tss-local-v1:{uid}").as_bytes())
    }
}
fn owner(db: &Connection, headers: &HeaderMap) -> Result<i64, ApiError> {
    let uid = profiles::current(db)?;
    if let Some(v) = headers.get("x-tss-profile") {
        if v.to_str().ok().and_then(|s| s.parse::<i64>().ok()) != Some(uid) {
            return Err(ApiError::conflict("学习空间已切换，请重新打开换机迁移。"));
        }
    }
    Ok(uid)
}

pub async fn index(State(st): State<AppState>) -> Result<Json<Value>, ApiError> {
    let db = st.db.lock().unwrap();
    let entry = |sql: &str| -> Result<Value, ApiError> {
        let text: String = db.query_row(sql, [], |r| r.get(0))?;
        Ok(serde_json::from_str(&text)?)
    };
    Ok(Json(json!({
        "banks":entry("SELECT json_group_array(id) FROM portable_banks")?,
        "questions":entry("SELECT json_group_object(q.id,q.bank_id) FROM available_questions q JOIN portable_banks b ON b.id=q.bank_id")?,
        "exams":entry("SELECT json_group_object(e.id,e.bank_id) FROM exams e JOIN portable_banks b ON b.id=e.bank_id WHERE e.status='ongoing'")?,
    })))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Options {
    local: Value,
    media: bool,
    include_banks: bool,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Contents {
    format: String,
    owner: String,
    local: Value,
    study: Value,
    history: history::Archive,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Bundle {
    body: String,
    sha256: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Import {
    bundle: Bundle,
    token: Option<String>,
}

fn check_local(local: &Value) -> Result<(), ApiError> {
    let fields = local.as_object().ok_or_else(bad)?;
    if local["v"] != 1
        || fields.keys().any(|k| {
            !matches!(
                k.as_str(),
                "v" | "plans"
                    | "subject"
                    | "budget"
                    | "bank"
                    | "groups"
                    | "layouts"
                    | "templates"
                    | "exams"
                    | "practice"
                    | "notes"
                    | "listening"
            )
        })
    {
        return Err(bad());
    }
    Ok(())
}

fn create(db: &Connection, uid: i64, opts: Options) -> Result<Value, ApiError> {
    check_local(&opts.local)?;
    let study = portability::collect(db, uid, opts.media, opts.include_banks)?;
    let history = history::collect(db, uid)?;
    let count = |field: &str| study[field].as_array().map_or(0, Vec::len);
    let summary = json!({"banks":count("banks"),"cards":count("cards"),"images":count("images"),"flags":count("flags"),
        "questions":study["banks"].as_array().into_iter().flatten().map(|b|b["questions"].as_array().map_or(0,Vec::len)).sum::<usize>(),
        "exams":history.exams.len(),"records":history.records.len(),"signed_in":uid>0});
    let body = serde_json::to_string(&Contents {
        format: "tss-local-1".into(),
        owner: space(uid),
        study,
        history,
        local: opts.local,
    })?;
    let bundle = Bundle {
        sha256: digest(body.as_bytes()),
        body,
    };
    if bundle.body.len() > LIMIT || serde_json::to_vec(&bundle)?.len() > 38 * 1024 * 1024 {
        return Err(ApiError::bad(
            "迁移资料过大，请先取消配图或题库内容，再试一次。",
        ));
    }
    Ok(json!({"bundle":bundle,"summary":summary}))
}

pub async fn export(
    State(st): State<AppState>,
    headers: HeaderMap,
    Json(opts): Json<Options>,
) -> Result<Json<Value>, ApiError> {
    let db = st.db.lock().unwrap();
    let uid = owner(&db, &headers)?;
    Ok(Json(create(&db, uid, opts)?))
}

fn run(db: &Connection, uid: i64, input: Import, commit: bool) -> Result<Value, ApiError> {
    let Import { bundle, token } = input;
    if bundle.body.len() > LIMIT || bundle.sha256 != digest(bundle.body.as_bytes()) {
        return Err(bad());
    }
    let data: Contents = serde_json::from_str(&bundle.body).map_err(|_| bad())?;
    if data.format != "tss-local-1" {
        return Err(bad());
    }
    if data.owner != space(uid) {
        return Err(ApiError::conflict(
            "请切换到导出时的账号。未登录空间的备份只可在未登录时恢复。",
        ));
    }
    check_local(&data.local)?;
    let tx = db.unchecked_transaction()?;
    let mut stats = portability::apply(&tx, uid, &data.study)?;
    history::apply(&tx, uid, data.history, &mut stats)?;
    let expected = digest(&serde_json::to_vec(&(&bundle.sha256, &stats))?);
    if !commit {
        tx.rollback()?;
        return Ok(json!({"local":data.local,"stats":stats,"token":expected}));
    }
    if token.as_ref() != Some(&expected) {
        return Err(ApiError::conflict(
            "本机资料或待恢复文件已改变，请重新预览。",
        ));
    }
    tx.commit()?;
    Ok(json!({"stats":stats}))
}

pub async fn preview(
    State(st): State<AppState>,
    headers: HeaderMap,
    Json(input): Json<Import>,
) -> Result<Json<Value>, ApiError> {
    let db = st.db.lock().unwrap();
    Ok(Json(run(&db, owner(&db, &headers)?, input, false)?))
}
pub async fn restore(
    State(st): State<AppState>,
    headers: HeaderMap,
    Json(input): Json<Import>,
) -> Result<Json<Value>, ApiError> {
    let db = st.db.lock().unwrap();
    Ok(Json(run(&db, owner(&db, &headers)?, input, true)?))
}
