//! 广场纠错只记录公开题号和用户主动填写的说明，不上传本机题目或学习记录。
//! 审核、云题库版本变化、同版本反馈过期和检索索引更新共享一个数据库事务。
use super::{accounts, cloud, devices::Device, manage, plaza_search, profiles, ApiError, AppState};
use crate::{ai::AiQuestion, english, import::finalize_ai_row, question::fingerprint};
use axum::{
    extract::State,
    http::{HeaderMap, StatusCode},
    Extension, Json,
};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::Deserialize;
use serde_json::{json, Value};

const PAGE: i64 = 15;
const MAX_BANK_BYTES: i64 = 40 * 1024 * 1024;
const ACCOUNT_BUDGET: i64 = 100 * 1024 * 1024;
const ENDPOINT: &str = "/api/cloud/corrections";

pub(super) fn init(db: &Connection) -> rusqlite::Result<()> {
    if !db.table_exists(None, "cloud_banks")? {
        return Ok(());
    }
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS cloud_corrections (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            bank_id INTEGER NOT NULL REFERENCES cloud_banks(id) ON DELETE CASCADE,
            revision INTEGER NOT NULL CHECK(revision>0),
            position INTEGER NOT NULL CHECK(position>=0),
            reporter INTEGER NOT NULL REFERENCES cloud_accounts(id) ON DELETE CASCADE,
            category TEXT NOT NULL, message TEXT NOT NULL, excerpt TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'pending'
                CHECK(status IN ('pending','approved','rejected','stale')),
            reviewer INTEGER REFERENCES cloud_accounts(id) ON DELETE SET NULL,
            reason TEXT NOT NULL DEFAULT '', published_revision INTEGER,
            created INTEGER NOT NULL DEFAULT (unixepoch()), reviewed INTEGER
         );
         CREATE INDEX IF NOT EXISTS cloud_corrections_mine ON cloud_corrections(reporter,id DESC);
         CREATE INDEX IF NOT EXISTS cloud_corrections_review ON cloud_corrections(status,id DESC);
         CREATE INDEX IF NOT EXISTS cloud_corrections_bank ON cloud_corrections(bank_id,status);
         CREATE UNIQUE INDEX IF NOT EXISTS cloud_corrections_pending
            ON cloud_corrections(bank_id,revision,position,reporter) WHERE status='pending';
         CREATE TRIGGER IF NOT EXISTS expire_cloud_corrections
         AFTER UPDATE OF revision,published_at ON cloud_banks
         WHEN OLD.revision<>NEW.revision OR NEW.published_at IS NULL
         BEGIN
            UPDATE cloud_corrections SET status='stale',reviewed=unixepoch()
            WHERE bank_id=NEW.id AND status='pending'
              AND (revision<>NEW.revision OR NEW.published_at IS NULL);
         END;",
    )
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Choice {
    key: String,
    text: String,
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
enum Command {
    Submit {
        remote_id: i64,
        revision: i64,
        position: usize,
        category: String,
        message: String,
    },
    List {
        scope: String,
        status: Option<String>,
        page: Option<u32>,
    },
    Detail {
        id: i64,
    },
    Approve {
        id: i64,
        stem: Option<String>,
        answer: Option<String>,
        explanation: Option<String>,
        options: Option<Vec<Choice>>,
        reason: Option<String>,
    },
    Reject {
        id: i64,
        reason: String,
    },
}

fn parse(raw: &Value) -> Result<Command, ApiError> {
    serde_json::from_value(raw.clone())
        .map_err(|_| ApiError::bad("纠错请求格式不正确，请刷新后重试。"))
}

fn denied() -> ApiError {
    ApiError {
        status: StatusCode::FORBIDDEN,
        message: "仅站主和管理员可以审核纠错。".into(),
    }
}
fn missing() -> ApiError {
    ApiError::not_found("未找到这条纠错记录。")
}
fn outdated() -> ApiError {
    ApiError::conflict("题库已更新、已下架或反馈已处理，请刷新后重新核对。")
}
fn invalid() -> ApiError {
    ApiError::bad("题库内容不完整，请联系发布者重新上传。")
}
fn clean(text: &str, max: usize, label: &str, required: bool) -> Result<String, ApiError> {
    let text = text.trim();
    if text.is_empty() && required {
        return Err(ApiError::bad(format!("请填写{label}。")));
    }
    if text.chars().count() > max {
        return Err(ApiError::bad(format!("{label}最多可填写 {max} 个字符。")));
    }
    if text
        .chars()
        .any(|ch| ch.is_control() && !matches!(ch, '\t' | '\n' | '\r'))
    {
        return Err(ApiError::bad(format!("{label}中含有不可见控制字符。")));
    }
    Ok(text.to_string())
}

fn preview(kind: &str, text: &str) -> String {
    let prompt = english::split(kind, text).1;
    let mut result = prompt.chars().take(88).collect::<String>();
    if result.len() < prompt.len() {
        result.push('…');
    }
    result
}

// 公开状态、行号和版本须同时匹配。只抽取指定题目，管理页不拉取整份题库。
fn public_question(db: &Connection, bank: i64, rev: i64, pos: usize) -> Result<Value, ApiError> {
    if bank <= 0 || rev <= 0 || pos >= 20_000 {
        return Err(ApiError::bad("题目编号无效。"));
    }
    let raw: Option<String> = db
        .query_row(
            "SELECT CASE WHEN json_valid(payload) THEN
          CASE WHEN json_array_length(payload)=question_count THEN json_extract(payload,?4) END END
         FROM cloud_banks WHERE id=?1 AND account_id>0 AND revision=?2 AND published_at IS NOT NULL
         AND ?3<question_count",
            params![bank, rev, pos as i64, format!("$[{pos}]")],
            |r| r.get(0),
        )
        .optional()?
        .ok_or_else(outdated)?;
    serde_json::from_str(&raw.ok_or_else(invalid)?).map_err(|_| invalid())
}

fn read_question(raw: &Value) -> Result<AiQuestion, ApiError> {
    serde_json::from_value(raw.clone()).map_err(|_| invalid())
}

fn submit(
    db: &Connection,
    uid: i64,
    bank: i64,
    rev: i64,
    pos: usize,
    category: String,
    message: String,
) -> Result<Value, ApiError> {
    if !matches!(
        category.as_str(),
        "answer" | "explanation" | "stem" | "options" | "other"
    ) {
        return Err(ApiError::bad("请选择问题类型。"));
    }
    let message = clean(&message, 800, "纠错说明", true)?;
    let q = read_question(&public_question(db, bank, rev, pos)?)?;
    let pending: i64 = db.query_row(
        "SELECT count(*) FROM cloud_corrections WHERE reporter=?1 AND status='pending'",
        [uid],
        |r| r.get(0),
    )?;
    if pending >= 100 {
        return Err(ApiError::bad(
            "已有 100 条待审核的反馈，请等待审核后再提交。",
        ));
    }
    let changed = db.execute(
        "INSERT INTO cloud_corrections(bank_id,revision,position,reporter,category,message,excerpt)
         VALUES(?1,?2,?3,?4,?5,?6,?7) ON CONFLICT DO NOTHING",
        params![
            bank,
            rev,
            pos as i64,
            uid,
            category,
            message,
            preview(&q.qtype, &q.stem)
        ],
    )?;
    if changed != 1 {
        return Err(ApiError::conflict(
            "这道题已有待审核的反馈，可以在「我的纠错」查看进度。",
        ));
    }
    Ok(json!({"ok":true,"id":db.last_insert_rowid(),"status":"pending"}))
}

// 不返回报告人和审核人的身份。撤下的题库仅保留报告人自己的提交进度。
const FIELDS: &str =
    "r.id,r.revision,r.position,r.category,r.message,r.status,r.reason,r.created,r.reviewed,
     r.published_revision,CASE WHEN b.published_at IS NOT NULL THEN b.name END,
     CASE WHEN b.published_at IS NOT NULL THEN r.excerpt END,
     CASE WHEN b.published_at IS NOT NULL THEN b.id END";
fn report_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Value> {
    Ok(json!({
        "id":row.get::<_,i64>(0)?,"revision":row.get::<_,i64>(1)?,
        "position":row.get::<_,i64>(2)?,"category":row.get::<_,String>(3)?,
        "message":row.get::<_,String>(4)?,"status":row.get::<_,String>(5)?,
        "reason":row.get::<_,String>(6)?,"created":row.get::<_,i64>(7)?,
        "reviewed":row.get::<_,Option<i64>>(8)?,
        "published_revision":row.get::<_,Option<i64>>(9)?,
        "name":row.get::<_,Option<String>>(10)?,
        "excerpt":row.get::<_,Option<String>>(11)?,"remote_id":row.get::<_,Option<i64>>(12)?
    }))
}

fn list(
    db: &Connection,
    uid: i64,
    admin: bool,
    scope: &str,
    status: Option<&str>,
    page: Option<u32>,
) -> Result<Value, ApiError> {
    let filter = match scope {
        "mine" => "r.reporter=?1",
        "review" if admin => "?1>0 AND b.published_at IS NOT NULL AND b.account_id>0",
        "review" => return Err(denied()),
        _ => return Err(ApiError::bad("纠错列表类型不正确。")),
    };
    let status = status.unwrap_or(if scope == "mine" { "all" } else { "pending" });
    if !matches!(
        status,
        "pending" | "approved" | "rejected" | "stale" | "all"
    ) {
        return Err(ApiError::bad("请选择有效的纠错状态。"));
    }
    let source = format!(
        "FROM cloud_corrections r JOIN cloud_banks b ON b.id=r.bank_id
          WHERE {filter} AND (?2='all' OR r.status=?2)"
    );
    let total: i64 = db.query_row(
        &format!("SELECT count(*) {source}"),
        params![uid, status],
        |r| r.get(0),
    )?;
    let pages = ((total + PAGE - 1) / PAGE).max(1);
    let page = i64::from(page.unwrap_or(1)).clamp(1, pages);
    let mut query = db.prepare(&format!(
        "SELECT {FIELDS} {source} ORDER BY r.id DESC LIMIT ?3 OFFSET ?4"
    ))?;
    let items = query
        .query_map(params![uid, status, PAGE, (page - 1) * PAGE], report_row)?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(
        json!({"items":items,"page":page,"pages":pages,"total":total,"scope":scope,
        "status":status,"may_review":admin}),
    )
}

fn detail(db: &Connection, uid: i64, admin: bool, id: i64) -> Result<Value, ApiError> {
    let mut data=db.query_row(&format!(
        "SELECT {FIELDS} FROM cloud_corrections r JOIN cloud_banks b ON b.id=r.bank_id
         WHERE r.id=?1 AND (r.reporter=?2 OR (?3 AND b.published_at IS NOT NULL AND b.account_id>0))"),
        params![id,uid,admin],report_row).optional()?.ok_or_else(missing)?;
    if admin && data["status"] == "pending" {
        let bank = data["remote_id"].as_i64().ok_or_else(outdated)?;
        let rev = data["revision"].as_i64().ok_or_else(invalid)?;
        let pos = data["position"].as_u64().ok_or_else(invalid)? as usize;
        let q = read_question(&public_question(db, bank, rev, pos)?)?;
        let (passage, stem) = english::split(&q.qtype, &q.stem);
        data["question"] = json!({"qtype":q.qtype, "stem":stem,
            "passage":if passage.is_empty(){q.passage.as_str()}else{passage},
            "options":q.options, "answer":q.answer, "explanation":q.explanation});
    }
    Ok(data)
}

struct Edit {
    stem: Option<String>,
    answer: Option<String>,
    explanation: Option<String>,
    options: Option<Vec<Choice>>,
}

// 只修改指定题目的允许字段。保留阅读材料、选项键、版本映射与以后新增的未知字段。
fn edited_question(
    mut raw: Value,
    position: usize,
    edit: Edit,
) -> Result<(Value, String), ApiError> {
    let mut q = read_question(&raw)?;
    let old = raw.clone();
    if let Some(stem) = &edit.stem {
        let stem = clean(stem, 64_000, "题干", true)?;
        if (english::is_group(&q.qtype) || q.qtype == "word_bank") && stem.contains(english::SEP) {
            return Err(ApiError::bad(
                "请只编辑问题本身，共享材料由发布者统一维护。",
            ));
        }
        let (article, _) = english::split(&q.qtype, &q.stem);
        q.stem = english::pack(&q.qtype, article, &stem);
    }
    if let Some(answer) = &edit.answer {
        q.answer = clean(answer, 24_000, "答案", true)?;
    }
    if let Some(explanation) = &edit.explanation {
        q.explanation = clean(explanation, 48_000, "解析", false)?;
    }
    if let Some(choices) = &edit.options {
        if choices.len() != q.options.len() {
            return Err(ApiError::bad("请保留原题的选项数量和顺序。"));
        }
        for (target, item) in q.options.iter_mut().zip(choices) {
            if item.key != target.key {
                return Err(ApiError::bad("不能更改选项编号。"));
            }
            target.text = clean(&item.text, 16_000, "选项内容", true)?;
        }
    }
    let row = finalize_ai_row(position + 1, &q);
    if row.status == "error" {
        return Err(ApiError::bad(row.errors.join("；")));
    }
    if edit.stem.is_some() {
        raw["stem"] = json!(row.stem);
    }
    if edit.answer.is_some() {
        raw["answer"] = json!(row.answer);
    }
    if edit.explanation.is_some() {
        raw["explanation"] = json!(row.explanation);
    }
    if edit.options.is_some() && !q.options.is_empty() {
        if row.options.len() != q.options.len() {
            return Err(ApiError::bad("选项格式不正确，请重新核对。"));
        }
        for (index, opt) in row.options.iter().enumerate() {
            if opt.key != q.options[index].key {
                return Err(ApiError::bad("选项格式不正确，请重新核对。"));
            }
            raw["options"][index]["text"] = json!(opt.text);
        }
    }
    if old == raw {
        return Err(ApiError::bad("请先修正题目内容，再发布新版本。"));
    }
    Ok((raw, row.fingerprint))
}

// 逐题扫描，避免将大题库解析成多个完整副本。格式校验沿用同一导入规则。
fn verify_unique(db: &Connection, bank: i64, pos: usize, proposed: &str) -> Result<(), ApiError> {
    let mut stmt = db.prepare(
        "SELECT entry.value FROM cloud_banks b,json_each(b.payload) entry
         WHERE b.id=?1 AND entry.key<>?2",
    )?;
    let mut rows = stmt.query(params![bank, pos as i64])?;
    while let Some(row) = rows.next()? {
        let text: String = row.get(0)?;
        let q: AiQuestion = serde_json::from_str(&text).map_err(|_| invalid())?;
        if fingerprint(&q.qtype, &q.stem, &q.options, &q.answer) == proposed {
            return Err(ApiError::conflict(
                "修改后的题目与题库中的其他题目重复，请重新核对。",
            ));
        }
    }
    Ok(())
}

fn review(
    db: &Connection,
    uid: i64,
    id: i64,
    reason: String,
    edit: Option<Edit>,
) -> Result<Value, ApiError> {
    let approved = edit.is_some();
    let reason = clean(&reason, 500, "审核说明", !approved)?;
    let (bank, revision, pos, author): (i64, i64, usize, i64) = db
        .query_row(
            "SELECT r.bank_id,r.revision,r.position,b.account_id
         FROM cloud_corrections r JOIN cloud_banks b ON r.bank_id=b.id
         WHERE r.id=?1 AND r.status='pending' AND b.published_at IS NOT NULL
           AND b.revision=r.revision AND b.account_id>0 AND r.position<b.question_count",
            [id],
            |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get::<_, u32>(2)? as usize,
                    r.get(3)?,
                ))
            },
        )
        .optional()?
        .ok_or_else(outdated)?;
    let status = if approved { "approved" } else { "rejected" };
    let published = if approved {
        Some(revision.checked_add(1).ok_or_else(invalid)?)
    } else {
        None
    };
    // 在题库版本触发器执行前标记当前记录。后续任一环节失败会回滚整个事务。
    if db.execute(
        "UPDATE cloud_corrections SET status=?2,reason=?3,reviewer=?4,reviewed=unixepoch(),published_revision=?5
         WHERE id=?1 AND status='pending'",
        params![id,status,reason,uid,published])?!=1 {
        return Err(outdated());
    }
    if let Some(edit) = edit {
        let raw = public_question(db, bank, revision, pos)?;
        let (updated, fp) = edited_question(raw, pos, edit)?;
        verify_unique(db, bank, pos, &fp)?;
        let used: i64 = db.query_row(
            "SELECT coalesce(sum(size),0) FROM cloud_banks WHERE account_id=?1 AND id<>?2",
            params![author, bank],
            |r| r.get(0),
        )?;
        let payload: String = db.query_row(
            "SELECT json_replace(payload,?2,json(?3)) FROM cloud_banks WHERE id=?1",
            params![bank, format!("$[{pos}]"), serde_json::to_string(&updated)?],
            |r| r.get(0),
        )?;
        let size = payload.len() as i64;
        if size > MAX_BANK_BYTES || used.saturating_add(size) > ACCOUNT_BUDGET {
            return Err(ApiError::bad(
                "修订后会超出题库大小或发布者的存储限额，请缩短内容。",
            ));
        }
        // 审核只改变该题。其余题目的序号与内容不变，保留待审反馈；同题反馈由触发器置为失效。
        db.execute(
            "UPDATE cloud_corrections SET revision=revision+1
             WHERE bank_id=?1 AND revision=?2 AND position<>?3 AND status='pending'",
            params![bank, revision, pos as i64],
        )?;
        if db.execute(
            "UPDATE cloud_banks SET payload=?1,size=?2,updated_at=datetime('now','localtime'),revision=revision+1
             WHERE id=?3 AND revision=?4 AND account_id=?5 AND published_at IS NOT NULL",
            params![payload,size,bank,revision,author])?!=1 {
            return Err(outdated());
        }
        drop(payload);
        super::bank_versions::refreshed(db, bank)?;
        plaza_search::index(db, bank)?;
    }
    Ok(json!({"ok":true,"status":status,"id":id,"remote_id":bank,"revision":published}))
}

fn execute(db: &Connection, device: Device, action: Command) -> Result<Value, ApiError> {
    let (_, role) = manage::identity(db, device)?;
    let admin = matches!(role.as_str(), "admin" | "owner");
    let uid = device.1;
    match action {
        Command::Submit {
            remote_id,
            revision,
            position,
            category,
            message,
        } => {
            accounts::consume(format!("correction-submit:{uid}"), 12)?;
            submit(db, uid, remote_id, revision, position, category, message)
        }
        Command::List {
            scope,
            status,
            page,
        } => list(db, uid, admin, &scope, status.as_deref(), page),
        Command::Detail { id } => detail(db, uid, admin, id),
        Command::Approve {
            id,
            stem,
            answer,
            explanation,
            options,
            reason,
        } => {
            if !admin {
                return Err(denied());
            }
            accounts::consume(format!("correction-review:{uid}"), 30)?;
            review(
                db,
                uid,
                id,
                reason.unwrap_or_default(),
                Some(Edit {
                    stem,
                    answer,
                    explanation,
                    options,
                }),
            )
        }
        Command::Reject { id, reason } => {
            if !admin {
                return Err(denied());
            }
            accounts::consume(format!("correction-review:{uid}"), 30)?;
            review(db, uid, id, reason, None)
        }
    }
}

// 网页审核与 App 走相同校验、题库修订及索引更新，审计写入外层事务。
#[cfg(feature = "web-admin")]
pub(super) fn from_web(db: &Connection, device: Device, raw: &Value) -> Result<Value, ApiError> {
    let action = parse(raw)?;
    if matches!(&action, Command::Submit {..}) ||
       matches!(&action, Command::List{scope,..} if scope != "review") {
        return Err(denied());
    }
    execute(db, device, action)
}

pub(super) async fn remote(
    State(st): State<AppState>,
    Extension(device): Extension<Device>,
    headers: HeaderMap,
    Json(raw): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    accounts::limit(&headers, "corrections", 180)?;
    let action = parse(&raw)?;
    let behavior = if matches!(action, Command::Detail { .. } | Command::List { .. }) {
        TransactionBehavior::Deferred
    } else {
        TransactionBehavior::Immediate
    };
    let mut db = st.db.lock().unwrap();
    let tx = db.transaction_with_behavior(behavior)?;
    let result = execute(&tx, device, action)?;
    tx.commit()?;
    Ok(Json(result))
}

pub(super) async fn local(
    State(st): State<AppState>,
    Json(mut raw): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    let cfg = cloud::active_account(&st)?;
    {
        let db = st.db.lock().unwrap();
        profiles::checked(&db, &cfg)?;
        if matches!(raw["action"].as_str(), Some("context" | "submit")) {
            let question_id = raw["question_id"]
                .as_i64()
                .filter(|id| *id > 0)
                .ok_or_else(|| ApiError::bad("请选择一道广场题目。"))?;
            let (bank, revision, position) = super::bank_versions::plaza_source(&db, question_id)?;
            if raw["action"] == "context" {
                let (name, kind, stem): (String, String, String) = db
                    .query_row(
                        "SELECT b.name,q.qtype,q.stem FROM available_questions q
                     JOIN available_banks b ON b.id=q.bank_id WHERE q.id=?1 AND b.source='plaza'",
                        [question_id],
                        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                    )
                    .optional()?
                    .ok_or_else(outdated)?;
                return Ok(Json(
                    json!({"name":name,"revision":revision,"position":position,
                    "excerpt":preview(&kind,&stem)}),
                ));
            }
            let map = raw.as_object_mut().ok_or_else(invalid)?;
            if let Some(expected) = map.remove("expected_revision") {
                if expected.as_i64() != Some(revision) {
                    return Err(outdated());
                }
            }
            if map.keys().any(|key| {
                !matches!(
                    key.as_str(),
                    "action" | "question_id" | "category" | "message"
                )
            }) {
                return Err(ApiError::bad("请只提交问题类型和纠错说明。"));
            }
            map.remove("question_id");
            map.insert("remote_id".into(), json!(bank));
            map.insert("revision".into(), json!(revision));
            map.insert("position".into(), json!(position));
        }
    }
    // 在本机先拒绝未知字段，不将草稿、账号信息等多余数据转发至服务端。
    parse(&raw)?;
    let (status, data) =
        cloud::session_json(&st, reqwest::Method::POST, &cfg, ENDPOINT, Some(&raw))
            .await
            .map_err(ApiError::bad)?;
    if status != 200 {
        return Err(cloud::remote_err(status, &data));
    }
    profiles::checked(&st.db.lock().unwrap(), &cfg)?;
    Ok(Json(data))
}
