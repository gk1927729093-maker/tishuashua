//! 站主只能看到按日期和构建号汇总的自愿诊断。请求使用已登录通道，
//! 统计表不写入账号、题库、事件原文、文件名、设备标识、地址或精确时刻。
use super::{accounts, cloud, devices::Device, profiles, sessions, updates, ApiError, AppState};
use axum::{
    extract::State,
    http::{HeaderMap, StatusCode},
    Extension, Json,
};
use rusqlite::{params, Connection};
use serde::Deserialize;
use serde_json::{json, Value};

const PATH: &str = "/api/cloud/diagnostics";
const CATEGORIES: usize = 8;

pub(super) fn init(db: &Connection) -> rusqlite::Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS cloud_client_builds(
           device INTEGER PRIMARY KEY REFERENCES cloud_devices(id) ON DELETE CASCADE,
           code INTEGER NOT NULL, day TEXT NOT NULL);
         CREATE TRIGGER IF NOT EXISTS cloud_forget_client_build AFTER DELETE ON cloud_devices
           BEGIN DELETE FROM cloud_client_builds WHERE device=old.id; END;
         CREATE TABLE IF NOT EXISTS cloud_diagnostic_totals(
           day TEXT NOT NULL, code INTEGER NOT NULL, kind INTEGER NOT NULL,
           amount INTEGER NOT NULL, PRIMARY KEY(day,code,kind)) WITHOUT ROWID;
         CREATE TABLE IF NOT EXISTS cloud_diagnostic_receipts(
           ticket TEXT PRIMARY KEY, day TEXT NOT NULL) WITHOUT ROWID;",
    )
}

// 仅利用原有账号资料请求已携带的构建号。每条有效登录记录只保留最近一天和版本。
pub(super) fn note_build(db: &Connection, device: Device, code: u32) -> rusqlite::Result<()> {
    if device.1 <= 0 || code == 0 {
        return Ok(());
    }
    db.execute(
        "INSERT INTO cloud_client_builds(device,code,day)
         SELECT id,?3,date('now','+8 hours') FROM cloud_devices
         WHERE id=?1 AND account_id=?2 AND platform IN ('Android','Android Tablet')
         ON CONFLICT(device) DO UPDATE SET code=excluded.code,day=excluded.day
           WHERE code<>excluded.code OR day<>excluded.day",
        params![device.0, device.1, code],
    )?;
    Ok(())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Submission {
    ticket: String,
    counts: [u16; CATEGORIES],
}

fn parse(raw: &Value) -> Result<Submission, ApiError> {
    let invalid = || ApiError::bad("诊断摘要格式不正确，请重新生成。");
    let s: Submission = serde_json::from_value(raw.clone()).map_err(|_| invalid())?;
    if s.ticket.len() != 32
        || !s
            .ticket
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        || s.counts.iter().any(|&n| n > 999)
        || s.counts.iter().all(|&n| n == 0)
    {
        return Err(invalid());
    }
    Ok(s)
}

// 随机回执只用来排除重复提交，不拼接用户标识。服务器留一个月 + 当天，旧数据随提交清理。
fn ingest(db: &Connection, build: u32, report: &Submission) -> rusqlite::Result<bool> {
    let day = db.query_row("SELECT date('now','+8 hours')", [], |row| {
        row.get::<_, String>(0)
    })?;
    db.execute(
        "DELETE FROM cloud_diagnostic_receipts WHERE day<date(?1,'-30 days')",
        [&day],
    )?;
    db.execute(
        "DELETE FROM cloud_diagnostic_totals WHERE day<date(?1,'-30 days')",
        [&day],
    )?;
    if db.execute(
        "INSERT OR IGNORE INTO cloud_diagnostic_receipts(ticket,day) VALUES(?1,?2)",
        params![report.ticket, day],
    )? == 0
    {
        return Ok(false);
    }
    let mut stmt = db.prepare_cached(
        "INSERT INTO cloud_diagnostic_totals(day,code,kind,amount) VALUES(?1,?2,?3,?4)
         ON CONFLICT(day,code,kind) DO UPDATE SET amount=amount+excluded.amount",
    )?;
    for (kind, n) in report.counts.iter().enumerate() {
        if *n > 0 {
            stmt.execute(params![day, build, kind as i64, *n])?;
        }
    }
    Ok(true)
}

pub(super) async fn remote(
    State(st): State<AppState>,
    Extension(device): Extension<Device>,
    headers: HeaderMap,
    Json(raw): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    if device.1 <= 0 {
        return Err(ApiError {
            status: StatusCode::FORBIDDEN,
            message: "请先登录账号。".into(),
        });
    }
    let code =
        updates::client_code(&headers).ok_or_else(|| ApiError::bad("请更新后再提交摘要。"))?;
    let body = parse(&raw)?;
    accounts::consume(format!("diagnostics:{}", device.1), 8)?;
    let mut db = st.db.lock().unwrap();
    let tx = db.transaction()?;
    sessions::check(&tx, device)?;
    let new = ingest(&tx, code, &body)?;
    tx.commit()?;
    Ok(Json(json!({"ok":true,"duplicate":!new})))
}

pub(super) async fn local(
    State(st): State<AppState>,
    Json(raw): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    parse(&raw)?;
    let cfg = cloud::active_account(&st)?;
    profiles::checked(&st.db.lock().unwrap(), &cfg)?;
    let (status, out) = cloud::session_json(&st, reqwest::Method::POST, &cfg, PATH, Some(&raw))
        .await
        .map_err(|_| ApiError::bad("暂时无法连接，摘要仍在本机。"))?;
    profiles::checked(&st.db.lock().unwrap(), &cfg)?;
    match status {
        200 if out["ok"] == true => Ok(Json(json!({"ok":true}))),
        404 | 405 => Err(ApiError::bad("服务器暂不支持诊断摘要，数据保留在本机。")),
        429 => Err(ApiError::bad("提交较频繁，请稍后再试。")),
        _ => Err(ApiError::bad("摘要未提交成功，请稍后再试。")),
    }
}

#[cfg(any(feature = "web-admin", test))]
pub(super) fn summary(db: &Connection, start: i64) -> rusqlite::Result<Value> {
    let mut builds = db.prepare(
        "SELECT b.code,count(*) FROM cloud_client_builds b JOIN cloud_devices d ON b.device=d.id
         WHERE d.account_id>0 AND d.issued>unixepoch()-?1 AND b.day>=date(?2,'unixepoch','+8 hours')
         GROUP BY b.code ORDER BY count(*) DESC,b.code DESC LIMIT 40",
    )?;
    let by_build = builds
        .query_map(params![accounts::SESSION_SECONDS, start], |r| {
            Ok(json!({
                "code":r.get::<_,u32>(0)?,"devices":r.get::<_,i64>(1)?
            }))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut query=db.prepare(
        "SELECT code,kind,sum(amount) FROM cloud_diagnostic_totals WHERE day>=date(?1,'unixepoch','+8 hours')
         GROUP BY code,kind ORDER BY code DESC,kind LIMIT 320")?;
    let records = query
        .query_map([start], |r| {
            Ok(json!({
                "code":r.get::<_,u32>(0)?,"kind":r.get::<_,i64>(1)?,"count":r.get::<_,i64>(2)?
            }))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(json!({"builds":by_build,"records":records}))
}

#[cfg(test)]
mod tests {
    use super::*;
    fn sample() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE cloud_devices(id INTEGER PRIMARY KEY, account_id INTEGER, platform TEXT, issued INTEGER);
            INSERT INTO cloud_devices VALUES(41,8,'Android',unixepoch()),(42,8,'Android Tablet',unixepoch()),(43,8,'Linux',unixepoch());").unwrap();
        init(&db).unwrap();
        db
    }

    #[test]
    fn builds_are_unique_and_expire_with_session() {
        let db = sample();
        for (id, code) in [(41, 24), (41, 25), (42, 25), (43, 24)] {
            note_build(&db, Device(id, 8), code).unwrap();
        }
        assert_eq!(
            summary(&db, 0).unwrap()["builds"],
            json!([{"code":25,"devices":2}])
        );
        db.execute("DELETE FROM cloud_devices WHERE id=41", [])
            .unwrap();
        assert_eq!(summary(&db, 0).unwrap()["builds"][0]["devices"], 1);
        db.execute("UPDATE cloud_devices SET issued=1", []).unwrap();
        assert_eq!(summary(&db, 0).unwrap()["builds"], json!([]));
    }

    #[test]
    fn fixed_fields_and_idempotent_aggregate() {
        let mut db = sample();
        let mut raw = json!({"ticket":"a".repeat(32),"counts":[0,1,0,2,0,0,0,4]});
        let body = parse(&raw).unwrap();
        let tx = db.transaction().unwrap();
        assert!(ingest(&tx, 25, &body).unwrap());
        assert!(!ingest(&tx, 25, &body).unwrap());
        tx.commit().unwrap();
        let output = summary(&db, 0).unwrap();
        assert_eq!(output["records"].as_array().unwrap().len(), 3);
        assert_eq!(output["records"][2], json!({"code":25,"kind":7,"count":4}));
        assert!(!output.to_string().contains("ticket"));
        raw["notes"] = json!("不允许附带内容");
        assert!(parse(&raw).is_err());
        raw.as_object_mut().unwrap().remove("notes");
        for v in [
            json!([0, 0, 0, 0, 0, 0, 0, 0]),
            json!([]),
            json!([0, 1, 2, 3, 4, 5, 6, 1000]),
        ] {
            raw["counts"] = v;
            assert!(parse(&raw).is_err());
        }
    }
}
