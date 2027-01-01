//! 站主专有的聚合统计与运维。排除已确认的考试空答，不发送答案、题目、笔记或设备凭据。
use super::*;
use rusqlite::OpenFlags;
use std::{
    env,
    path::PathBuf,
    process::{Command, Stdio},
    sync::Mutex,
    time::Duration,
};
use tokio::sync::Semaphore;

const DAY: i64 = 86_400;
const PAGE: i64 = 8;
static JOB: Semaphore = Semaphore::const_new(1);
static SAMPLES: Semaphore = Semaphore::const_new(2);
static REPORTS: Semaphore = Semaphore::const_new(2);
// 最新一次运维任务的状态只含提交编号与结果，用于文件系统故障时仍能反馈。
static LAST: Mutex<Option<Value>> = Mutex::new(None);

pub(super) fn init(db: &Connection) -> rusqlite::Result<()> {
    db.execute_batch(include_str!("operations.sql"))
}

fn enabled() -> Option<(PathBuf, PathBuf)> {
    let tool = PathBuf::from(env::var_os("TISHUA_OPS_TOOL")?);
    let db = PathBuf::from(env::var_os("TISHUA_DB")?);
    if !tool.is_absolute()
        || !tool.ends_with("web_ops.py")
        || !tool.is_file()
        || tool.is_symlink()
        || !db.is_absolute()
        || !db.is_file()
        || db.is_symlink()
    {
        return None;
    }
    Some((tool, db))
}

fn service_error() -> ApiError {
    ApiError::internal("运维服务暂时不可用，请稍后再试。")
}

fn busy() -> ApiError {
    ApiError::conflict("已有任务在运行，请稍后刷新。")
}

fn call_helper(operation: &str, ticket: &str, selected: &str) -> Result<Value> {
    let (tool, db) = enabled().ok_or_else(service_error)?;
    let valid_id = |s: &str| s.len() == 16 && s.bytes().all(|b| b.is_ascii_hexdigit());
    if !matches!(operation, "daily" | "manual" | "verify" | "status")
        || (operation != "status" && !valid_id(ticket))
        || (operation == "verify" && !valid_id(selected))
    {
        return Err(bad());
    }
    // 命令、脚本和数据库由服务配置固定，不经 shell，也不继承服务密钥。
    #[cfg(unix)]
    let mut cmd = Command::new("/usr/bin/python3");
    #[cfg(not(unix))]
    let mut cmd = Command::new("python");
    cmd.env_clear();
    #[cfg(windows)]
    for key in [
        "SystemRoot",
        "Path",
        "TMP",
        "TEMP",
        "USERPROFILE",
        "LOCALAPPDATA",
    ] {
        if let Some(v) = env::var_os(key) {
            cmd.env(key, v);
        }
    }
    let result = cmd
        .arg("-I")
        .arg(tool)
        .arg(operation)
        .env("TISHUA_DB", db)
        .env("TISHUA_OPS_TICKET", ticket)
        .env("TISHUA_OPS_VERIFY", selected)
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .map_err(|_| service_error())?;
    if !result.status.success() || result.stdout.len() > 32 * 1024 {
        return Err(service_error());
    }
    serde_json::from_slice(&result.stdout).map_err(|_| service_error())
}

fn ticket() -> String {
    format!("{:016x}", OsRng.gen::<u64>())
}

fn run_job(mode: &str, id: &str, target: &str) {
    let response = call_helper(mode, id, target).unwrap_or(Value::Null);
    if response["result"] == "idle" {
        return;
    }
    let code = match response["result"].as_str() {
        Some(
            value @ ("ok" | "busy" | "space" | "timeout" | "source" | "missing" | "integrity"
            | "changed" | "storage" | "retention"),
        ) => value,
        _ => "failed",
    };
    if code != "ok" {
        eprintln!("运维任务未完成，请站主查看运维中心。");
    }
    *LAST.lock().unwrap() =
        Some(json!({"ticket":id,"mode":if mode=="daily"{"auto"}else{mode},"result":code}));
}

pub(super) fn start() {
    if enabled().is_none() {
        return;
    }
    if let Ok(runtime) = tokio::runtime::Handle::try_current() {
        runtime.spawn(async move {
            loop {
                if let Ok(permit) = JOB.try_acquire() {
                    let _ = tokio::task::spawn_blocking(move || {
                        let _permit = permit;
                        run_job("daily", &ticket(), "")
                    })
                    .await;
                }
                // 北京时间 03:15 后执行一次，服务重启后当日可补做。
                tokio::time::sleep(Duration::from_secs(15 * 60)).await;
            }
        });
    }
}

async fn sample() -> Result<Value> {
    if enabled().is_none() {
        return Ok(json!({"available":false,"reason":"unconfigured"}));
    }
    let permit = SAMPLES.try_acquire().map_err(|_| busy())?;
    // 采样期间任务可能完成，只把采样前已知的结果作为磁盘事件的补充。
    let previous = LAST.lock().unwrap().clone();
    let mut data = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        call_helper("status", "", "")
    })
    .await
    .map_err(|_| service_error())?
    .unwrap_or(Value::Null);
    if data["available"] != true {
        return Ok(json!({"available":false,"reason":"unavailable"}));
    }
    data["running"] = json!(JOB.available_permits() == 0 || previous != *LAST.lock().unwrap());
    data["last"] = json!(previous);
    Ok(data)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Backup {
    password: String,
    #[serde(default)]
    id: String,
}

async fn enqueue(
    st: &AppState,
    h: &HeaderMap,
    key: &str,
    viewer: Viewer,
    op: &str,
    v: Backup,
) -> Result<Value> {
    let verify = op == "ops-verify";
    if (verify && (v.id.len() != 16 || !v.id.bytes().all(|b| b.is_ascii_hexdigit())))
        || (!verify && !v.id.is_empty())
        || v.password.is_empty()
    {
        return Err(bad());
    }
    if enabled().is_none() {
        return Err(ApiError::bad("请先在服务端配置运维助手。"));
    }
    let hash = accounts::authenticate(st, viewer.device, h, v.password).await?;
    let permit = JOB.try_acquire().map_err(|_| busy())?;
    let id = ticket();
    {
        let mut db = st.db.lock().unwrap();
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let user = auth::viewer(&tx, key, true)?;
        user.require_owner()?;
        if viewer.uid() != user.uid()
            || !tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM cloud_accounts WHERE id=?1 AND password_hash=?2)",
                params![user.uid(), hash],
                |r| r.get::<_, bool>(0),
            )?
        {
            return Err(expired());
        }
        accounts::consume(format!("web-ops:{}", user.uid()), 3)?;
        audit(
            &tx,
            user.uid(),
            if verify { "verify-backup" } else { "backup" },
            0,
            &format!("已提交 · {}", &id[..8]),
        )?;
        tx.commit()?;
    }
    let work = id.clone();
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        run_job(if verify { "verify" } else { "manual" }, &work, &v.id)
    });
    Ok(json!({"queued":true,"ticket":id}))
}

#[derive(Deserialize, Default)]
#[serde(default, deny_unknown_fields)]
struct Period {
    days: i64,
    page: i64,
}
#[derive(Deserialize, Default)]
#[serde(default, deny_unknown_fields)]
struct Branch {
    id: i64,
    query: String,
    page: i64,
}

fn bounds(page: i64, total: i64) -> (i64, i64, i64) {
    let pages = ((total + PAGE - 1) / PAGE).max(1);
    let page = page.clamp(1, pages);
    (page, pages, (page - 1) * PAGE)
}

fn tree(db: &Connection, request: Branch) -> Result<Value> {
    if request.id < 0 || request.page < 0 || request.query.chars().count() > 48 {
        return Err(bad());
    }
    let query = request.query.trim().to_lowercase();
    let root = if query.is_empty() { request.id } else { 0 };
    // 按层分页，始终只返回当前路径与直接成员。历史服务器发码或已注销邀请人归在起始层。
    let source=" FROM cloud_accounts a LEFT JOIN cloud_invite_log i ON i.recipient=a.id AND i.status='used'
        LEFT JOIN cloud_accounts parent ON parent.id=i.issuer
        WHERE CASE WHEN ?1<>'' THEN instr(a.name_key,?1)>0 OR CAST(a.id AS TEXT)=?1
        WHEN ?2=0 THEN parent.id IS NULL ELSE parent.id=?2 END";
    let total = db.query_row(
        &format!("SELECT count(*){source}"),
        params![query, root],
        |r| r.get::<_, i64>(0),
    )?;
    let (page, pages, offset) = bounds(request.page, total);
    let mut q = db.prepare(&format!(
        "SELECT a.id,a.username,a.role,a.created,parent.username,i.issuer,
        (SELECT count(*) FROM cloud_invite_log child JOIN cloud_accounts c ON c.id=child.recipient
        WHERE child.issuer=a.id AND child.status='used') {source}
        ORDER BY 7 DESC,a.id LIMIT ?3 OFFSET ?4"
    ))?;
    let items = q
        .query_map(params![query, root, PAGE, offset], |r| {
            Ok(json!({
                "id":r.get::<_,i64>(0)?,"name":r.get::<_,String>(1)?,"role":r.get::<_,String>(2)?,
                "created":r.get::<_,i64>(3)?,"parent":r.get::<_,Option<String>>(4)?,
                "issuer":r.get::<_,Option<i64>>(5)?,"children":r.get::<_,i64>(6)?
            }))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut path = vec![];
    let mut current = root;
    let mut visited = std::collections::HashSet::new();
    while current > 0 && visited.len() < 12 && visited.insert(current) {
        let parent = db
            .query_row(
                "SELECT a.username,p.id FROM cloud_accounts a
            LEFT JOIN cloud_invite_log i ON i.recipient=a.id AND i.status='used'
            LEFT JOIN cloud_accounts p ON p.id=i.issuer WHERE a.id=?1",
                [current],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<i64>>(1)?)),
            )
            .optional()?;
        let Some((username, pid)) = parent else {
            return Err(ApiError::not_found("未找到此成员，请刷新。"));
        };
        path.push(json!({"id":current,"name":username}));
        current = pid.unwrap_or(0);
    }
    path.reverse();
    Ok(
        json!({"id":root,"path":path,"short":current>0,"query":request.query.trim(),"items":items,
        "total":total,"page":page,"pages":pages}),
    )
}

fn retention(db: &Connection, today: i64, n: i64, offset: i64) -> rusqlite::Result<Value> {
    // 仅使用已完整度过目标日的注册批次，次日和第七日的分母分别计算。
    let start = today - (n + offset) * DAY;
    let until = today - offset * DAY;
    db.query_row(
        "SELECT count(*),count(*) FILTER(WHERE EXISTS(
        SELECT 1 FROM cloud_learning_events s WHERE s.kind='answer' AND s.account=a.id
        AND substr(json_extract(s.data,'$.date'),1,10)=date(a.created,'unixepoch','+8 hours',?3)))
        FROM cloud_accounts a WHERE a.created>=?1 AND a.created<?2",
        params![start, until, format!("+{offset} days")],
        |r| {
            Ok(json!({
                "offset":offset,"start":start,"end":until-1,
                "eligible":r.get::<_,i64>(0)?,"kept":r.get::<_,i64>(1)?
            }))
        },
    )
}

fn contributions(db: &Connection, start: i64, now: i64, page: i64) -> rusqlite::Result<Value> {
    let (total, delay) = db.query_row(
        "SELECT count(DISTINCT issuer),avg(changed-issued)
         FILTER(WHERE status='used' AND changed BETWEEN issued AND ?2)
         FROM cloud_invite_log WHERE issued>=?1 AND issued<=?2",
        params![start, now],
        |r| Ok((r.get::<_, i64>(0)?, r.get::<_, Option<f64>>(1)?)),
    )?;
    let (page, pages, offset) = bounds(page, total);
    let mut q=db.prepare("SELECT i.issuer,a.username,a.role,count(*),
        count(*) FILTER(WHERE i.status='used'),count(*) FILTER(WHERE i.status='pending' AND i.expires>?2)
        FROM cloud_invite_log i LEFT JOIN cloud_accounts a ON a.id=i.issuer
        WHERE i.issued>=?1 AND i.issued<=?2 GROUP BY i.issuer ORDER BY 5 DESC,4 DESC,i.issuer
        LIMIT ?3 OFFSET ?4")?;
    let items = q
        .query_map(params![start, now, PAGE, offset], |r| {
            Ok(json!({
                "id":r.get::<_,i64>(0)?,"name":r.get::<_,Option<String>>(1)?,
                "role":r.get::<_,Option<String>>(2)?,"issued":r.get::<_,i64>(3)?,
                "used":r.get::<_,i64>(4)?,"pending":r.get::<_,i64>(5)?
            }))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(json!({"page":page,"pages":pages,"total":total,"items":items,"mean_seconds":delay}))
}

fn analytics(db: &Connection, v: Period) -> Result<Value> {
    let n = match v.days {
        0 | 30 => 30,
        7 => 7,
        _ => return Err(bad()),
    };
    if v.page < 0 {
        return Err(bad());
    }
    let (now, today) = db.query_row(
        "SELECT unixepoch(),unixepoch(date('now','+8 hours'),'-8 hours')",
        [],
        |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?)),
    )?;
    let start = today - (n - 1) * DAY;
    let mut q=db.prepare("WITH RECURSIVE days(d) AS (
        SELECT date(?1,'unixepoch','+8 hours') UNION ALL SELECT date(d,'+1 day') FROM days
        WHERE d<date(?2,'unixepoch','+8 hours')),
        activity AS (SELECT substr(json_extract(data,'$.date'),1,10) AS d,
            count(DISTINCT account) AS active,count(*) AS answers FROM cloud_learning_events WHERE kind='answer'
            AND substr(json_extract(data,'$.date'),1,10) BETWEEN date(?1,'unixepoch','+8 hours')
                AND date(?2,'unixepoch','+8 hours') GROUP BY 1),
        created AS (SELECT date(created,'unixepoch','+8 hours') AS d,count(*) AS signups
            FROM cloud_accounts WHERE created>=?1 AND created<=?2 GROUP BY 1)
        SELECT days.d,coalesce(active,0),coalesce(answers,0),coalesce(signups,0) FROM days
            LEFT JOIN activity USING(d) LEFT JOIN created USING(d) ORDER BY days.d")?;
    let trend=q.query_map(params![start,now],|r|Ok(json!({
        "date":r.get::<_,String>(0)?,"active":r.get::<_,i64>(1)?,"answers":r.get::<_,i64>(2)?,"signups":r.get::<_,i64>(3)?
    })))?.collect::<rusqlite::Result<Vec<_>>>()?;

    // 日活、周活与月活按不同账号计数，不能将每日人数直接相加。
    let active=db.query_row("WITH activity AS (SELECT account,max(substr(json_extract(data,'$.date'),1,10)) AS last_day
        FROM cloud_learning_events WHERE kind='answer' AND substr(json_extract(data,'$.date'),1,10)
        BETWEEN date(?1,'unixepoch','+8 hours','-29 days') AND date(?1,'unixepoch','+8 hours') GROUP BY account)
        SELECT count(*) FILTER(WHERE last_day=date(?1,'unixepoch','+8 hours')),
         count(*) FILTER(WHERE last_day>=date(?1,'unixepoch','+8 hours','-6 days')),count(*) FROM activity",
         [today],|r|Ok(json!({"day":r.get::<_,i64>(0)?,"week":r.get::<_,i64>(1)?,"month":r.get::<_,i64>(2)?})))?;
    let invites=db.query_row("SELECT count(*),count(*) FILTER(WHERE i.status='used'),
        count(*) FILTER(WHERE i.status='pending' AND i.expires>?2),
        count(*) FILTER(WHERE i.status='expired' OR (i.status='pending' AND i.expires<=?2)),
        count(*) FILTER(WHERE i.status='revoked'),
        count(*) FILTER(WHERE i.status='used' AND EXISTS(SELECT 1 FROM cloud_learning_events s WHERE s.kind='answer'
            AND s.account=i.recipient AND substr(json_extract(s.data,'$.date'),1,10)
            BETWEEN date(i.changed,'unixepoch','+8 hours') AND date(?2,'unixepoch','+8 hours')))
        FROM cloud_invite_log i WHERE i.issued>=?1 AND i.issued<=?2",
        params![start,now],|r|Ok(json!({"issued":r.get::<_,i64>(0)?,"used":r.get::<_,i64>(1)?,
          "pending":r.get::<_,i64>(2)?,"expired":r.get::<_,i64>(3)?,
          "revoked":r.get::<_,i64>(4)?,"practiced":r.get::<_,i64>(5)?})))?;
    let contributors = contributions(db, start, now, v.page)?;
    let kept = [retention(db, today, n, 1)?, retention(db, today, n, 7)?];
    let tree = tree(db, Branch::default())?;
    Ok(
        json!({"span":n,"start":start,"sampled":now,"active":active,"invites":invites,
        "diagnostics":super::super::diagnostics::summary(db,start)?,
        "retention":kept,"trend":trend,"contributors":contributors,"tree":tree}),
    )
}

enum Report {
    Activity(Period),
    People(Branch),
}
fn report(db: &Connection, kind: Report) -> Result<Value> {
    let tx = db.unchecked_transaction()?;
    let data = match kind {
        Report::People(v) => tree(&tx, v)?,
        Report::Activity(v) => analytics(&tx, v)?,
    };
    tx.commit()?;
    Ok(data)
}
async fn read_report(st: &AppState, kind: Report) -> Result<Value> {
    let permit = REPORTS.try_acquire().map_err(|_| busy())?;
    let source = st.db.lock().unwrap().path().map(PathBuf::from);
    if let Some(path) = source.filter(|p| !p.as_os_str().is_empty()) {
        // 查询使用独立只读快照，在工作线程执行，不长期占用 App 写入锁。
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            let db = Connection::open_with_flags(
                path,
                OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
            )?;
            db.busy_timeout(Duration::from_secs(3))?;
            // 临时视图只在创建它的连接内可见。只读快照也需要相同的筛选规则。
            crate::api::learning::prepare_study_stats(&db)?;
            db.execute_batch("PRAGMA query_only=ON;PRAGMA cache_size=-4096;")?;
            report(&db, kind)
        })
        .await
        .map_err(|_| service_error())?
    } else {
        report(&st.db.lock().unwrap(), kind)
    }
}

pub(super) async fn handle(
    st: &AppState,
    h: &HeaderMap,
    key: &str,
    op: &str,
    input: Value,
) -> Result<Value> {
    let viewer = auth::viewer(&st.db.lock().unwrap(), key, true)?;
    viewer.require_owner()?;
    let out = match op {
        "ops-backup" | "ops-verify" => return enqueue(st, h, key, viewer, op, read(input)?).await,
        "analytics" => read_report(st, Report::Activity(read(input)?)).await?,
        "ops-tree" => read_report(st, Report::People(read(input)?)).await?,
        "operations" if input == json!({}) => sample().await?,
        _ => return Err(bad()),
    };
    let current = auth::viewer(&st.db.lock().unwrap(), key, false)?;
    current.require_owner()?;
    if current.uid() != viewer.uid() {
        return Err(expired());
    }
    Ok(out)
}
