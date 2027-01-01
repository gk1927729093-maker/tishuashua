//! 站主题库工作台。公开可见性只能由发布操作改变，草稿编辑不触碰原库。
use super::*;
use crate::{
    ai::AiQuestion,
    api::{bank_versions, cloud},
    english, import,
};
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use tokio::sync::Semaphore;

mod archive;
mod files;
mod quality;

const SHEET_LIMIT: usize = 12 * 1024 * 1024;
const BANK_LIMIT: usize = 40 * 1024 * 1024;
static WORKER: Semaphore = Semaphore::const_new(1);

pub(super) fn init(db: &Connection) -> rusqlite::Result<()> {
    db.execute_batch(include_str!("studio.sql"))?;
    db.execute(
        "DELETE FROM web_studio_drafts WHERE removed<=unixepoch()-2592000",
        [],
    )?;
    Ok(())
}

pub(in crate::api) fn run_parser() {
    files::run_parser()
}

fn missing() -> ApiError {
    ApiError::not_found("未找到你的题库或草稿，请刷新查看。")
}
fn oversized() -> ApiError {
    ApiError::bad("这份题库过大，请拆分后导入。每份草稿最多 2 万题，编辑内容不超过 12 MiB。")
}
fn broken() -> ApiError {
    ApiError::bad("题目数据不完整，已保留原内容。请检查文件或重新打开。")
}
fn changed() -> ApiError {
    ApiError::conflict("原题库已更新，请重新打开最新版本。未保存的内容可以另存为新草稿。")
}

#[derive(Serialize, Deserialize, Default)]
#[serde(default, deny_unknown_fields)]
struct Sheet {
    questions: Vec<AiQuestion>,
    // 每一项对应 App 首次发布时的学习编号。新增题目的位置在发布时分配。
    slots: Vec<Option<usize>>,
    lines: Vec<Option<usize>>,
}
impl Sheet {
    fn prepare(&mut self) -> Result<()> {
        let n = self.questions.len();
        if n > cloud::MAX_CLOUD_QUESTIONS {
            return Err(oversized());
        }
        if self.slots.is_empty() {
            self.slots.resize(n, None)
        }
        if self.lines.is_empty() {
            self.lines.resize(n, None)
        }
        if self.slots.len() != n || self.lines.len() != n {
            return Err(bad());
        }
        let mut unique = HashSet::new();
        if self
            .slots
            .iter()
            .flatten()
            .any(|n| !unique.insert(*n) || *n > 1_000_000)
            || self.lines.iter().flatten().any(|n| *n > 10_000_000)
        {
            return Err(bad());
        }
        Ok(())
    }

    fn encoded(&self) -> Result<String> {
        let s = serde_json::to_string(self)?;
        if s.len() > SHEET_LIMIT {
            return Err(oversized());
        }
        Ok(s)
    }
}
#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct Target {
    id: i64,
    version: i64,
    revision: i64,
    previous: i64,
    acknowledge: bool,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Draft {
    #[serde(default)]
    id: i64,
    #[serde(default)]
    version: i64,
    #[serde(default)]
    bank: i64,
    #[serde(default)]
    revision: i64,
    name: String,
    #[serde(default)]
    description: String,
    #[serde(default)]
    color: String,
    sheet: Sheet,
}
struct Edit {
    data: Draft,
    content: String,
    report: quality::Report,
}

impl Edit {
    fn from(mut data: Draft) -> Result<Self> {
        data.name = data.name.trim().to_owned();
        data.description = data.description.trim().to_owned();
        if data.id < 0
            || data.version < 0
            || data.bank < 0
            || data.revision < 0
            || (data.id == 0) != (data.version == 0)
            || (data.bank == 0) != (data.revision == 0)
        {
            return Err(bad());
        }
        if data.name.is_empty()
            || data.name.chars().count() > 60
            || data.name.chars().any(|c| c.is_control())
        {
            return Err(ApiError::bad("题库名称应为 1 至 60 个字符，不能包含换行。"));
        }
        if data.description.chars().count() > 500 || data.description.contains('\0') {
            return Err(ApiError::bad("简介最多 500 个字符。"));
        }
        if !matches!(
            data.color.as_str(),
            "red" | "amber" | "green" | "blue" | "ink" | "orange" | "rose" | "purple"
        ) {
            data.color = "blue".into()
        }
        data.sheet.prepare()?;
        if data.bank == 0 && data.sheet.slots.iter().any(Option::is_some) {
            return Err(bad());
        }
        let content = data.sheet.encoded()?;
        let report = quality::check(&data.sheet.questions)?;
        Ok(Edit {
            data,
            content,
            report,
        })
    }
}

fn list(db: &Connection, uid: i64) -> Result<Value> {
    db.execute(
        "DELETE FROM web_studio_drafts WHERE account=?1 AND removed<=unixepoch()-2592000",
        [uid],
    )?;
    let mut stmt=db.prepare("SELECT d.id,d.version,d.name,d.count,d.errors,d.warnings,d.updated,d.removed,d.bytes,d.bank,d.revision,b.revision,b.published_at IS NOT NULL
        FROM web_studio_drafts d LEFT JOIN cloud_banks b ON b.id=d.bank AND b.account_id=d.account
        WHERE d.account=?1 ORDER BY d.updated DESC,d.id DESC")?;
    let drafts=stmt.query_map([uid],|r|Ok(json!({
        "id":r.get::<_,i64>(0)?,"version":r.get::<_,i64>(1)?,"name":r.get::<_,String>(2)?,
        "count":r.get::<_,i64>(3)?,"errors":r.get::<_,i64>(4)?,"warnings":r.get::<_,i64>(5)?,
        "updated":r.get::<_,i64>(6)?,"removed":r.get::<_,Option<i64>>(7)?,"bytes":r.get::<_,i64>(8)?,
        "bank":r.get::<_,Option<i64>>(9)?,"revision":r.get::<_,i64>(10)?,
        "current":r.get::<_,Option<i64>>(11)?,"published":r.get::<_,bool>(12)?
    })))?.collect::<rusqlite::Result<Vec<_>>>()?;
    let mut stmt=db.prepare("SELECT b.id,b.name,b.question_count,b.revision,b.published_at IS NOT NULL,b.updated_at,b.size,
        (SELECT count(*) FROM web_studio_history h WHERE h.bank=b.id AND h.account=b.account_id)
        FROM cloud_banks b WHERE b.account_id=?1 ORDER BY b.updated_at DESC,b.id DESC")?;
    let banks=stmt.query_map([uid],|r|Ok(json!({
        "id":r.get::<_,i64>(0)?,"name":r.get::<_,String>(1)?,"count":r.get::<_,i64>(2)?,
        "revision":r.get::<_,i64>(3)?,"published":r.get::<_,bool>(4)?,"updated":r.get::<_,String>(5)?,
        "bytes":r.get::<_,i64>(6)?,"history":r.get::<_,i64>(7)?
    })))?.collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(
        json!({"drafts":drafts,"banks":banks,"max":cloud::MAX_BANKS,"quota":cloud::QUOTA_BYTES,"sheet_limit":SHEET_LIMIT}),
    )
}

fn read_draft(db: &Connection, uid: i64, v: &Target) -> Result<(Draft, bool)> {
    let mut result=db.query_row("SELECT d.version,d.name,d.description,d.color,d.sheet,d.bank,d.revision,b.published_at IS NOT NULL
        FROM web_studio_drafts d LEFT JOIN cloud_banks b ON b.id=d.bank AND d.account=b.account_id
        WHERE d.id=?1 AND d.account=?2 AND d.removed IS NULL",
        params![v.id,uid],|r|Ok((Draft{
            id:v.id,version:r.get(0)?,name:r.get(1)?,description:r.get(2)?,color:r.get(3)?,
            bank:r.get::<_,Option<i64>>(5)?.unwrap_or_default(),revision:r.get(6)?,sheet:Sheet::default(),
        },r.get::<_,bool>(7)?,r.get::<_,String>(4)?))).optional()?.ok_or_else(missing)?;
    if v.version != result.0.version {
        return Err(stale());
    }
    result.0.sheet = serde_json::from_str(&result.2).map_err(|_| broken())?;
    result.0.sheet.prepare()?;
    Ok((result.0, result.1))
}
fn opened(data: Draft, published: bool) -> Result<Value> {
    let report = quality::check(&data.sheet.questions)?;
    Ok(
        json!({"id":data.id,"version":data.version,"bank":data.bank,"revision":data.revision,
        "published":published,"name":data.name,"description":data.description,"color":data.color,
        "sheet":data.sheet,"report":report}),
    )
}

fn save(db: &Connection, uid: i64, draft: Edit) -> Result<Value> {
    let Edit {
        data,
        content,
        report,
    } = draft;
    let id = data.id;
    if id != 0 {
        let prior=db.query_row("SELECT version,bank,revision FROM web_studio_drafts WHERE id=?1 AND account=?2 AND removed IS NULL",params![id,uid],
            |r|Ok((r.get::<_,i64>(0)?,r.get::<_,Option<i64>>(1)?.unwrap_or_default(),r.get::<_,i64>(2)?))).optional()?.ok_or_else(missing)?;
        if prior != (data.version, data.bank, data.revision) {
            return Err(stale());
        }
    }
    if data.bank != 0 {
        let (path, rev) = archive::active_path(db, uid, data.bank)?;
        if data.revision != rev {
            return Err(changed());
        }
        let allowed = archive::slots(&path)?
            .into_iter()
            .flatten()
            .collect::<HashSet<_>>();
        if data
            .sheet
            .slots
            .iter()
            .flatten()
            .any(|n| !allowed.contains(n))
        {
            return Err(changed());
        }
    }
    let (count, used): (i64, i64) = db.query_row(
        "SELECT count(*),coalesce(sum(bytes),0) FROM web_studio_drafts WHERE account=?1 AND id<>?2",
        params![uid, id],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    if count >= cloud::MAX_BANKS || used + content.len() as i64 > cloud::QUOTA_BYTES {
        return Err(ApiError::bad(
            "草稿和回收站共用 100 份、100 MiB 的额度。请精简草稿或清空不需要的回收项。",
        ));
    }
    let bank = (data.bank > 0).then_some(data.bank);
    let n = data.sheet.questions.len() as i64;
    let v = if id == 0 {
        db.execute("INSERT INTO web_studio_drafts(account,bank,revision,name,description,color,sheet,bytes,count,errors,warnings)
           VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11)",params![uid,bank,data.revision,data.name,data.description,data.color,content,content.len() as i64,n,report.errors as i64,report.warnings as i64])?;
        db.last_insert_rowid()
    } else {
        if db.execute("UPDATE web_studio_drafts SET version=version+1,name=?1,description=?2,color=?3,sheet=?4,bytes=?5,count=?6,errors=?7,warnings=?8,updated=unixepoch()
            WHERE id=?9 AND version=?10 AND account=?11 AND removed IS NULL",
            params![data.name,data.description,data.color,content,content.len() as i64,n,report.errors as i64,report.warnings as i64,id,data.version,uid])?!=1{return Err(stale())}
        id
    };
    audit(db, uid, "studio-save", v, &format!("草稿 · {n} 题"))?;
    Ok(json!({"ok":true,"id":v,"version":data.version+1,"report":report}))
}

fn recycle(db: &Connection, uid: i64, op: &str, v: Target) -> Result<Value> {
    let sql=match op{
        "studio-trash"=>"UPDATE web_studio_drafts SET removed=unixepoch(),updated=unixepoch(),version=version+1
            WHERE id=?1 AND account=?2 AND version=?3 AND removed IS NULL",
        "studio-restore"=>"UPDATE web_studio_drafts SET removed=NULL,updated=unixepoch(),version=version+1
            WHERE id=?1 AND account=?2 AND version=?3 AND removed>unixepoch()-2592000",
        "studio-purge"=>"DELETE FROM web_studio_drafts WHERE id=?1 AND account=?2 AND version=?3 AND removed IS NOT NULL",
        _=>return Err(bad())
    };
    if db.execute(sql, params![v.id, uid, v.version])? != 1 {
        return Err(stale());
    }
    audit(db, uid, op, v.id, "工作台草稿")?;
    Ok(json!({"ok":true}))
}

fn run(st: &AppState, key: &str, op: &str, input: Value, proof: Option<String>) -> Result<Value> {
    // 外部文档与编辑内容在数据库锁之外解析。返回前再检查会话，防止解析时登录被撤销。
    if matches!(op, "studio-import" | "studio-check") {
        let reply = if op == "studio-import" {
            files::parse(input)?
        } else {
            let mut sheet: Sheet = read(input)?;
            sheet.prepare()?;
            sheet.encoded()?;
            json!({"report":quality::check(&sheet.questions)?})
        };
        auth::viewer(&st.db.lock().unwrap(), key, true)?.require_owner()?;
        return Ok(reply);
    }
    let (edit, input) = if op == "studio-save" {
        (Some(Edit::from(read(input)?)?), Value::Null)
    } else {
        (None, input)
    };
    let mut db = st.db.lock().unwrap();
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let viewer = auth::viewer(&tx, key, true)?;
    viewer.require_owner()?;
    let uid = viewer.uid();
    if let Some(hash) = proof {
        if !tx.query_row("SELECT EXISTS(SELECT 1 FROM cloud_accounts WHERE id=?1 AND password_hash=?2 AND role='owner')",
            params![uid,hash],|r|r.get::<_,bool>(0))?{return Err(expired())}
    }
    let data = match op {
        "studio" => list(&tx, uid)?,
        "studio-open" => {
            let (draft, published) = read_draft(&tx, uid, &read(input)?)?;
            opened(draft, published)?
        }
        "studio-bank" => archive::open(&tx, uid, &read(input)?, false)?,
        "studio-revision" => archive::open(&tx, uid, &read(input)?, true)?,
        "studio-history" => archive::history(&tx, uid, read(input)?)?,
        "studio-save" => save(&tx, uid, edit.ok_or_else(bad)?)?,
        "studio-trash" | "studio-restore" | "studio-purge" => recycle(&tx, uid, op, read(input)?)?,
        "studio-publish" => archive::publish(&tx, uid, read(input)?)?,
        "studio-withdraw" => archive::withdraw(&tx, uid, read(input)?)?,
        "studio-revert" => archive::revert(&tx, uid, read(input)?)?,
        _ => return Err(ApiError::not_found("未找到这项操作。")),
    };
    tx.commit()?;
    Ok(data)
}

pub(super) async fn handle(
    st: &AppState,
    h: &HeaderMap,
    key: &str,
    op: &str,
    mut input: Value,
) -> Result<Value> {
    let viewer = { auth::viewer(&st.db.lock().unwrap(), key, false)? };
    viewer.require_owner()?;
    let proof = if matches!(
        op,
        "studio-publish" | "studio-withdraw" | "studio-revert" | "studio-purge"
    ) {
        let pwd = input
            .as_object_mut()
            .and_then(|o| o.remove("password"))
            .and_then(|v| v.as_str().map(str::to_owned))
            .filter(|p| !p.is_empty())
            .ok_or_else(|| ApiError::bad("请验证站主密码。"))?;
        Some(accounts::authenticate(st, viewer.device, h, pwd).await?)
    } else {
        None
    };
    if op == "studio-import" {
        accounts::consume(format!("studio-import:{}", viewer.uid()), 16)?;
    }
    let (st, key, op) = (st.clone(), key.to_string(), op.to_string());
    tokio::task::spawn_blocking(move || {
        let _permit = WORKER
            .try_acquire()
            .map_err(|_| ApiError::conflict("正在处理其他题库操作，请稍后重试。"))?;
        run(&st, &key, &op, input, proof)
    })
    .await
    .map_err(|_| ApiError::bad("处理失败，未提交本次更改。请检查文件格式或分批导入。"))?
}
