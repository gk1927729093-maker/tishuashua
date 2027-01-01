//! 只向当前站主提供汇总。查询不输出邀请码、设备凭证、笔记内容或单题答案。
use super::{accounts, devices::Device, manage, ApiError, AppState};
use axum::{extract::State, http::StatusCode, Extension, Json};
use rusqlite::{params, Connection, OptionalExtension};
use serde::Deserialize;
use serde_json::{json, Value};

pub(super) fn init(db: &Connection) -> rusqlite::Result<()> {
    // 只为尚未消费的邀请保留摘要。使用、撤销、过期时在原事务中去掉摘要。
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS cloud_invite_log(
        id INTEGER PRIMARY KEY AUTOINCREMENT, code_hash BLOB UNIQUE,
        issuer INTEGER NOT NULL, issued INTEGER, expires INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending', recipient INTEGER, changed INTEGER);
        CREATE INDEX IF NOT EXISTS invite_log_issuer ON cloud_invite_log(issuer,status,expires);
        CREATE UNIQUE INDEX IF NOT EXISTS invite_log_user ON cloud_invite_log(recipient);
        CREATE TABLE IF NOT EXISTS cloud_activity(
          account INTEGER PRIMARY KEY REFERENCES cloud_accounts(id) ON DELETE CASCADE,
          synced INTEGER NOT NULL);
        INSERT OR IGNORE INTO cloud_invite_log(code_hash,issuer,expires)
            SELECT code_hash,issuer,expires FROM cloud_invites;
        CREATE TRIGGER IF NOT EXISTS log_created AFTER INSERT ON cloud_invites BEGIN
            INSERT INTO cloud_invite_log(code_hash,issuer,issued,expires)
                VALUES (NEW.code_hash,NEW.issuer,unixepoch(),NEW.expires);
        END;
        CREATE TRIGGER IF NOT EXISTS log_closed AFTER DELETE ON cloud_invites BEGIN
            UPDATE cloud_invite_log SET code_hash=NULL, changed=unixepoch(),
            status=CASE WHEN OLD.expires<=unixepoch() THEN 'expired' ELSE 'revoked' END
            WHERE code_hash=OLD.code_hash;
        END;
        CREATE TRIGGER IF NOT EXISTS log_renewed AFTER UPDATE OF expires ON cloud_invites BEGIN
            UPDATE cloud_invite_log SET expires=NEW.expires WHERE code_hash=NEW.code_hash;
        END;",
    )
}

pub(super) fn redeem(tx: &Connection, code: &[u8], uid: i64) -> rusqlite::Result<bool> {
    let n = tx.execute(
        "UPDATE cloud_invite_log SET code_hash=NULL,recipient=?2,status='used',changed=unixepoch()
        WHERE code_hash=?1 AND status='pending' AND expires>unixepoch()",
        params![code, uid],
    )?;
    Ok(n == 1
        && tx.execute(
            "DELETE FROM cloud_invites WHERE code_hash=?1 AND expires>unixepoch()",
            [code],
        )? == 1)
}

#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub(super) struct Query {
    view: String,
    query: String,
    filter: String,
    id: i64,
    offset: i64,
}
const PAGE: i64 = 24;

fn summary(db: &Connection) -> rusqlite::Result<Value> {
    db.query_row("SELECT (SELECT count(*) FROM cloud_accounts),
        (SELECT count(*) FROM cloud_accounts WHERE role='admin'),
        (SELECT count(*) FROM cloud_invites WHERE expires>unixepoch()),
        (SELECT count(*) FROM cloud_invite_log WHERE status='used'),
        (SELECT count(*) FROM cloud_activity WHERE synced>unixepoch()-604800)",[],|r|
        Ok(json!({"members":r.get::<_,i64>(0)?,"admins":r.get::<_,i64>(1)?,"pending":r.get::<_,i64>(2)?,
        "used":r.get::<_,i64>(3)?,"recent":r.get::<_,i64>(4)?})))
}

fn accounts_page(db: &Connection, input: &Query) -> Result<Value, ApiError> {
    let key = input.query.trim().to_lowercase();
    let filter = &input.filter;
    if !matches!(filter.as_str(), "" | "owner" | "admin" | "user") {
        return Err(ApiError::bad("无效的身份筛选。"));
    }
    let total: i64 = db.query_row(
        "SELECT count(*) FROM cloud_accounts WHERE instr(name_key,?1)>0 AND (?2='' OR role=?2)",
        params![key, filter],
        |r| r.get(0),
    )?;
    let mut stmt = db.prepare(
        "SELECT a.id,a.username,a.role,a.created,v.synced,
        (SELECT count(*) FROM cloud_banks WHERE account_id=a.id),
        (SELECT count(*) FROM cloud_invite_log WHERE issuer=a.id AND status='used'),
        (SELECT count(*) FROM cloud_invites WHERE issuer=a.id AND expires>unixepoch()),
        (SELECT count(*) FROM cloud_learning_events WHERE account=a.id AND kind='answer')
        FROM cloud_accounts a LEFT JOIN cloud_activity v ON a.id=v.account
        WHERE instr(a.name_key,?1)>0 AND (?2='' OR a.role=?2)
        ORDER BY a.id DESC LIMIT ?3 OFFSET ?4",
    )?;
    let rows=stmt.query_map(params![key,filter,PAGE,input.offset],|r|{
        Ok(json!({"id":r.get::<_,i64>(0)?,"username":r.get::<_,String>(1)?,"role":r.get::<_,String>(2)?,
            "created":r.get::<_,i64>(3)?,"synced":r.get::<_,Option<i64>>(4)?,"banks":r.get::<_,i64>(5)?,
            "used":r.get::<_,i64>(6)?,"pending":r.get::<_,i64>(7)?,"attempts":r.get::<_,i64>(8)?}))
    })?.collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(json!({"total":total,"items":rows}))
}

fn invites_page(db: &Connection, input: &Query) -> Result<Value, ApiError> {
    if !matches!(
        input.filter.as_str(),
        "" | "pending" | "used" | "expired" | "revoked"
    ) {
        return Err(ApiError::bad("无效的邀请状态。"));
    }
    let key = input.query.trim().to_lowercase();
    // 过期邀请即使尚未触发清理，也按到期时间实时显示。
    let base=" FROM cloud_invite_log i LEFT JOIN cloud_accounts a ON a.id=i.issuer
        LEFT JOIN cloud_accounts b ON b.id=i.recipient
        WHERE (?1=0 OR i.issuer=?1) AND (?2='' OR instr(a.name_key,?2)>0 OR instr(b.name_key,?2)>0)
        AND (?3='' OR ?3=CASE WHEN status='pending' AND expires<=unixepoch() THEN 'expired' ELSE status END)";
    let total: i64 = db.query_row(
        &format!("SELECT count(*){base}"),
        params![input.id, key, input.filter],
        |r| r.get(0),
    )?;
    let mut stmt = db.prepare(&format!(
        "SELECT i.id,i.issuer,a.username,b.username,i.issued,i.expires,i.changed,
        CASE WHEN status='pending' AND expires<=unixepoch() THEN 'expired' ELSE status END
        {base} ORDER BY i.id DESC LIMIT ?4 OFFSET ?5"
    ))?;
    let rows=stmt.query_map(params![input.id,key,input.filter,PAGE,input.offset], |r|{
        Ok(json!({"id":r.get::<_,i64>(0)?,"server":r.get::<_,i64>(1)?==0,"issuer":r.get::<_,Option<String>>(2)?,
            "recipient":r.get::<_,Option<String>>(3)?,"issued":r.get::<_,Option<i64>>(4)?,"expires":r.get::<_,i64>(5)?,
            "changed":r.get::<_,Option<i64>>(6)?,"status":r.get::<_,String>(7)?}))
    })?.collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(json!({"total":total,"items":rows}))
}

fn study_stats(db: &Connection, id: i64) -> rusqlite::Result<Value> {
    let mut attempts = 0i64;
    let mut correct = 0i64;
    let mut unique = 0i64;
    let mut active = 0i64;
    let mut mastered = 0i64;
    let mut last = String::new();
    let mut streak = None;
    let mut done = false;
    let mut by_date = std::collections::BTreeMap::<String, i64>::new();
    // 与客户端的错题本使用相同顺序：每题按事件时间、唯一编号重放。
    let mut query=db.prepare("SELECT ref,kind,coalesce(json_extract(data,'$.correct'),json_extract(data,'$.mastered'),0),
        substr(json_extract(data,'$.date'),1,10) FROM cloud_learning_events
        WHERE account=?1 AND kind IN ('answer','wrong') ORDER BY ref,stamp,eid")?;
    let mut rows = query.query([id])?;
    while let Some(row) = rows.next()? {
        let key: String = row.get(0)?;
        if key != last {
            last = key;
            streak = None;
            done = false;
        }
        let yes: bool = row.get(2)?;
        let before = streak;
        if row.get::<_, String>(1)? == "answer" {
            if !done {
                unique += 1;
                done = true;
            }
            attempts += 1;
            *by_date.entry(row.get(3)?).or_default() += 1;
            if yes {
                correct += 1;
                streak = streak.map(|s: i32| (s + 1).min(3));
            } else {
                streak = Some(0);
            }
        } else if streak.is_some() {
            streak = Some(if yes { 3 } else { 0 });
        }
        if before != streak {
            match before {
                Some(3) => mastered -= 1,
                Some(_) => active -= 1,
                None => {}
            }
            match streak {
                Some(3) => mastered += 1,
                Some(_) => active += 1,
                None => {}
            }
        }
    }
    let (stars, notes, resume, memo): (i64, i64, i64, i64) = db.query_row(
        "SELECT
        count(*) FILTER(WHERE kind='star' AND json_extract(data,'$.value')=1),
        count(*) FILTER(WHERE kind='note' AND length(trim(json_extract(data,'$.text')))>0),
        count(*) FILTER(WHERE kind='resume' AND json_array_length(data,'$.order')>0),
        count(*) FILTER(WHERE kind='memorize' AND json_array_length(data,'$.order')>0)
        FROM cloud_study WHERE account=?1 AND kind IN ('star','note','resume','memorize')",
        [id],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
    )?;
    let recent: Vec<_> = by_date
        .iter()
        .rev()
        .take(7)
        .map(|(day, count)| json!({"day":day,"count":count}))
        .collect();
    Ok(
        json!({"attempts":attempts,"correct":correct,"questions":unique,"wrong":active,"mastered":mastered,
        "stars":stars,"notes":notes,"resume":resume,"memorize":memo,"days":by_date.len(),"recent":recent}),
    )
}

pub(super) fn detail(db: &Connection, id: i64) -> Result<Value, ApiError> {
    let mut member=db.query_row("SELECT a.username,a.role,a.created,v.synced,
        (SELECT count(*) FROM cloud_devices WHERE account_id=a.id AND issued>unixepoch()-?2),
        (SELECT max(issued) FROM cloud_devices WHERE account_id=a.id AND issued>unixepoch()-?2),
        coalesce(z.bytes,0), i.issuer, b.username
        FROM cloud_accounts a LEFT JOIN cloud_activity v ON a.id=v.account
        LEFT JOIN cloud_study_size z ON z.account=a.id
        LEFT JOIN cloud_invite_log i ON i.recipient=a.id LEFT JOIN cloud_accounts b ON b.id=i.issuer
        WHERE a.id=?1",params![id,accounts::SESSION_SECONDS],|r|
        Ok(json!({"id":id,"username":r.get::<_,String>(0)?,"role":r.get::<_,String>(1)?,"created":r.get::<_,i64>(2)?,
        "synced":r.get::<_,Option<i64>>(3)?,"sessions":r.get::<_,i64>(4)?,"login":r.get::<_,Option<i64>>(5)?,
        "study_bytes":r.get::<_,i64>(6)?,"invited_by":r.get::<_,Option<i64>>(7)?,"issuer":r.get::<_,Option<String>>(8)?})))
        .optional()?.ok_or_else(||ApiError::not_found("该成员已不存在。"))?;
    member["banks"]=db.query_row("SELECT count(*),count(published_at),coalesce(sum(size),0),coalesce(sum(question_count),0),coalesce(sum(downloads),0)
        FROM cloud_banks WHERE account_id=?1",[id],|r|Ok(json!({"total":r.get::<_,i64>(0)?,"published":r.get::<_,i64>(1)?,
        "bytes":r.get::<_,i64>(2)?,"questions":r.get::<_,i64>(3)?,"downloads":r.get::<_,i64>(4)?})))?;
    member["invitations"]=db.query_row("SELECT count(*),count(*) FILTER(WHERE status='used'),
        count(*) FILTER(WHERE status='pending' AND expires>unixepoch()),
        count(*) FILTER(WHERE status='revoked'),count(*) FILTER(WHERE status='expired' OR (status='pending' AND expires<=unixepoch()))
        FROM cloud_invite_log WHERE issuer=?1",[id],|r|Ok(json!({"total":r.get::<_,i64>(0)?,"used":r.get::<_,i64>(1)?,
        "pending":r.get::<_,i64>(2)?,"revoked":r.get::<_,i64>(3)?,"expired":r.get::<_,i64>(4)?})))?;
    member["study"] = study_stats(db, id)?;
    Ok(member)
}

pub(super) async fn members(
    State(st): State<AppState>,
    Extension(device): Extension<Device>,
    Json(input): Json<Query>,
) -> Result<Json<Value>, ApiError> {
    let db = st.db.lock().unwrap();
    let tx = db.unchecked_transaction()?;
    if manage::identity(&tx, device)?.1 != "owner" {
        return Err(ApiError {
            status: StatusCode::FORBIDDEN,
            message: "仅站主可查看成员与邀请统计。".into(),
        });
    }
    if input.offset < 0 || input.id < 0 || input.query.chars().count() > 60 {
        return Err(ApiError::bad("请检查检索条件。"));
    }
    let mut data = match input.view.as_str() {
        "" | "members" => accounts_page(&tx, &input)?,
        "invites" => invites_page(&tx, &input)?,
        "detail" => detail(&tx, input.id)?,
        _ => return Err(ApiError::bad("无效的查看方式。")),
    };
    if input.view != "detail" {
        data["summary"] = summary(&tx)?;
        data["limit"] = json!(PAGE);
    }
    tx.commit()?;
    Ok(Json(data))
}
