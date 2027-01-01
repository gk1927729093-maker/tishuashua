use super::actions::Ref;
use super::*;

const PAGE: i64 = 16;
#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub(super) struct Page {
    page: i64,
    query: String,
    filter: String,
    id: i64,
}
impl Page {
    fn key(&self) -> Result<String> {
        if self.query.chars().count() > 80
            || self.filter.len() > 24
            || self.id < 0
            || !(0..=1_000_000).contains(&self.page)
        {
            return Err(ApiError::bad("请检查搜索条件或页码。"));
        }
        Ok(self.query.trim().to_lowercase())
    }
    fn number(&self) -> i64 {
        self.page.max(1)
    }
    fn paged(&self, total: i64, items: Vec<Value>) -> Value {
        json!({"total":total,"items":items,"page":self.number(),"limit":PAGE,"pages":((total+PAGE-1)/PAGE).max(1)})
    }
    fn offset(&self) -> i64 {
        (self.number() - 1) * PAGE
    }
}

fn pending(db: &Connection) -> rusqlite::Result<i64> {
    db.query_row(
        "SELECT count(*) FROM cloud_corrections r JOIN cloud_banks b ON b.id=r.bank_id
        WHERE r.status='pending' AND b.published_at IS NOT NULL AND b.account_id>0",
        [],
        |r| r.get(0),
    )
}
fn outstanding(db: &Connection, issuer: i64) -> rusqlite::Result<i64> {
    db.query_row(
        "SELECT count(*) FROM cloud_invites WHERE expires>unixepoch() AND (?1=0 OR issuer=?1)",
        [issuer],
        |r| r.get(0),
    )
}

fn trend(db: &Connection, user: &Viewer) -> rusqlite::Result<Vec<Value>> {
    let source = if user.owner() {
        "SELECT substr(json_extract(data,'$.date'),1,10) AS d,count(*) AS n,count(DISTINCT account) AS users
        FROM cloud_learning_events WHERE kind='answer' AND substr(json_extract(data,'$.date'),1,10)>=date('now','+8 hours','-29 days')
        GROUP BY substr(json_extract(data,'$.date'),1,10)"
    } else {
        "SELECT date(reviewed,'unixepoch','+8 hours') AS d,count(*) AS n,0 AS users FROM cloud_corrections
        WHERE reviewer=?1 AND status IN ('approved','rejected') AND reviewed>=unixepoch()-2592000 GROUP BY 1"
    };
    let mut q=db.prepare(&format!("WITH RECURSIVE days(day) AS (
        SELECT date('now','+8 hours','-29 days') UNION ALL SELECT date(day,'+1 day') FROM days
        WHERE day<date('now','+8 hours')), stats AS ({source})
        SELECT day,coalesce(n,0),coalesce(users,0) FROM days LEFT JOIN stats ON d=day WHERE ?1>0 ORDER BY day"))?;
    let rows = q
        .query_map([user.uid()], |r| {
            Ok(json!({
                "date":r.get::<_,String>(0)?,"value":r.get::<_,i64>(1)?,"active":r.get::<_,i64>(2)?
            }))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows)
}
pub(super) fn overview(db: &Connection, user: &Viewer) -> Result<Value> {
    let mut data=db.query_row("SELECT count(*),coalesce(sum(question_count),0),coalesce(sum(downloads),0),
        (SELECT count(*) FROM web_featured) FROM cloud_banks WHERE published_at IS NOT NULL AND account_id>0",[],
        |r|Ok(json!({"public":r.get::<_,i64>(0)?,"questions":r.get::<_,i64>(1)?,
            "downloads":r.get::<_,i64>(2)?,"featured":r.get::<_,i64>(3)?})))?;
    let mut q=db.prepare("SELECT b.id,b.name,b.question_count,b.downloads,b.revision FROM cloud_banks b
        WHERE b.account_id>0 AND b.published_at IS NOT NULL ORDER BY b.downloads DESC,b.published_at DESC,b.id DESC LIMIT 5")?;
    let top = q
        .query_map([], |r| {
            Ok(json!({"id":r.get::<_,i64>(0)?,"name":r.get::<_,String>(1)?,
        "count":r.get::<_,i64>(2)?,"downloads":r.get::<_,i64>(3)?,"revision":r.get::<_,i64>(4)?}))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    data["popular"] = json!(top);
    data["pending"] = json!(pending(db)?);
    data["invites"] = json!(outstanding(db, if user.owner() { 0 } else { user.uid() })?);
    data["own_invites"] = json!(outstanding(db, user.uid())?);
    data["used"] = json!(db.query_row(
        "SELECT count(*) FROM cloud_invite_log WHERE status='used' AND (?1 OR issuer=?2)",
        params![user.owner(), user.uid()],
        |r| r.get::<_, i64>(0)
    )?);
    data["trend"] = json!(trend(db, user)?);
    data["activity"] = json!(events(db, user, "", 5, 0)?);
    data["reviewed"]=json!(db.query_row("SELECT count(*) FROM cloud_corrections WHERE reviewer=?1 AND status IN ('approved','rejected')",
        [user.uid()],|r|r.get::<_,i64>(0))?);
    data["version"] = updates::web_manifest()
        .map(|v| v["version"].clone())
        .unwrap_or(Value::Null);
    if user.owner() {
        data["site"]=db.query_row("SELECT (SELECT count(*) FROM cloud_accounts),
            (SELECT count(*) FROM cloud_accounts WHERE role='admin'),
            (SELECT count(*) FROM cloud_accounts WHERE created>=unixepoch(date('now','+8 hours'),'-8 hours')),
            (SELECT count(*) FROM cloud_activity WHERE synced>unixepoch()-604800),
            (SELECT count(*) FROM cloud_banks WHERE account_id>0),
            (SELECT coalesce(sum(size),0) FROM cloud_banks WHERE account_id>0),
            (SELECT coalesce(sum(bytes),0) FROM cloud_study_size),
            (SELECT count(*) FROM web_blocked),
            (SELECT count(*) FROM cloud_devices WHERE account_id>0 AND issued>unixepoch()-?1),
            (SELECT count(*) FROM cloud_learning_events WHERE kind='answer')",[accounts::SESSION_SECONDS],|r|
            Ok(json!({"members":r.get::<_,i64>(0)?,"admins":r.get::<_,i64>(1)?,"new":r.get::<_,i64>(2)?,
            "recent":r.get::<_,i64>(3)?,"banks":r.get::<_,i64>(4)?,"bank_bytes":r.get::<_,i64>(5)?,
            "study_bytes":r.get::<_,i64>(6)?,"blocked":r.get::<_,i64>(7)?,"sessions":r.get::<_,i64>(8)?,
            "answers":r.get::<_,i64>(9)?})))?;
    }
    Ok(data)
}

pub(super) fn people(db: &Connection, user: &Viewer, v: Page) -> Result<Value> {
    user.require_owner()?;
    let key = v.key()?;
    if !matches!(
        v.filter.as_str(),
        "" | "admin" | "user" | "owner" | "blocked"
    ) {
        return Err(bad());
    }
    let base = " FROM cloud_accounts a LEFT JOIN web_blocked b ON a.id=b.account
      LEFT JOIN cloud_activity c ON c.account=a.id WHERE instr(a.name_key,?1)>0
      AND (?2='' OR a.role=?2 OR (?2='blocked' AND b.account IS NOT NULL))";
    let total = db.query_row(
        &format!("SELECT count(*){base}"),
        params![key, v.filter],
        |r| r.get(0),
    )?;
    let mut q = db.prepare(&format!(
        "SELECT a.id,a.username,a.role,a.created,c.synced,b.since,
        (SELECT count(*) FROM cloud_banks WHERE account_id=a.id),
        (SELECT count(*) FROM cloud_learning_events WHERE account=a.id AND kind='answer'),
        (SELECT count(*) FROM cloud_devices WHERE account_id=a.id AND issued>unixepoch()-?3)
         {base} ORDER BY a.id DESC LIMIT ?4 OFFSET ?5"
    ))?;
    let items=q.query_map(params![key,v.filter,accounts::SESSION_SECONDS,PAGE,v.offset()],|r|Ok(json!({
        "id":r.get::<_,i64>(0)?,"username":r.get::<_,String>(1)?,"role":r.get::<_,String>(2)?,
        "created":r.get::<_,i64>(3)?,"synced":r.get::<_,Option<i64>>(4)?,"blocked":r.get::<_,Option<i64>>(5)?,
        "banks":r.get::<_,i64>(6)?,"answers":r.get::<_,i64>(7)?,"sessions":r.get::<_,i64>(8)?
    })))?.collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(v.paged(total, items))
}
pub(super) fn person(db: &Connection, user: &Viewer, v: Ref) -> Result<Value> {
    user.require_owner()?;
    let mut item = members::detail(db, v.id)?;
    item["blocked"] = json!(blocked(db, v.id)?);
    item["reset_until"] = json!(db
        .query_row(
            "SELECT expires FROM web_recovery WHERE account=?1 AND expires>unixepoch()",
            [v.id],
            |r| r.get::<_, i64>(0)
        )
        .optional()?);
    let mut q=db.prepare("SELECT d.id,d.platform,d.issued,w.device IS NOT NULL FROM cloud_devices d
        LEFT JOIN web_sessions w ON d.id=w.device WHERE account_id=?1 AND issued>unixepoch()-?2 ORDER BY d.id DESC")?;
    let devices=q.query_map(params![v.id,accounts::SESSION_SECONDS],|r|Ok(json!({
        "id":r.get::<_,i64>(0)?,"platform":r.get::<_,String>(1)?,"issued":r.get::<_,i64>(2)?,"web":r.get::<_,bool>(3)?
    })))?.collect::<rusqlite::Result<Vec<_>>>()?;
    item["devices"] = json!(devices);
    Ok(item)
}
pub(super) fn invites(db: &Connection, user: &Viewer, v: Page) -> Result<Value> {
    let key = v.key()?;
    if !matches!(
        v.filter.as_str(),
        "" | "pending" | "expired" | "revoked" | "used"
    ) {
        return Err(bad());
    }
    let issuer = if user.owner() { v.id } else { user.uid() };
    let status =
        "CASE WHEN i.status='pending' AND i.expires<=unixepoch() THEN 'expired' ELSE i.status END";
    let base=format!(" FROM cloud_invite_log i LEFT JOIN cloud_accounts a ON a.id=i.issuer
        LEFT JOIN cloud_accounts b ON b.id=i.recipient AND ?3
        WHERE (?1=0 OR i.issuer=?1) AND (?2='' OR instr(a.name_key,?2)>0 OR instr(b.name_key,?2)>0 OR CAST(i.id AS TEXT)=?2)
        AND (?4='' OR ?4={status})");
    let total = db.query_row(
        &format!("SELECT count(*){base}"),
        params![issuer, key, user.owner(), v.filter],
        |r| r.get(0),
    )?;
    let mut q = db.prepare(&format!(
        "SELECT i.id,i.issuer,a.username,b.username,i.issued,i.expires,i.changed,{status}
        {base} ORDER BY i.id DESC LIMIT ?5 OFFSET ?6"
    ))?;
    let items=q.query_map(params![issuer,key,user.owner(),v.filter,PAGE,v.offset()],|r|Ok(json!({
        "id":r.get::<_,i64>(0)?,"issuer_id":r.get::<_,i64>(1)?,"issuer":r.get::<_,Option<String>>(2)?,
        "recipient":r.get::<_,Option<String>>(3)?,"issued":r.get::<_,Option<i64>>(4)?,"expires":r.get::<_,i64>(5)?,
        "changed":r.get::<_,Option<i64>>(6)?,"status":r.get::<_,String>(7)?
    })))?.collect::<rusqlite::Result<Vec<_>>>()?;
    let mut data = v.paged(total, items);
    data["own_invites"] = json!(outstanding(db, user.uid())?);
    Ok(data)
}

pub(super) fn banks(db: &Connection, user: &Viewer, v: Page) -> Result<Value> {
    let key = v.key()?;
    let mut data = plaza_search::find(db, &key, v.number())?;
    let mut items = data["banks"].take().as_array().cloned().ok_or_else(bad)?;
    let mut fields=db.prepare("SELECT b.revision,f.bank IS NOT NULL,CASE WHEN ?2 THEN a.username END,
        (SELECT count(*) FROM cloud_corrections r WHERE r.bank_id=b.id AND r.status='pending')
        FROM cloud_banks b LEFT JOIN cloud_accounts a ON a.id=b.account_id
        LEFT JOIN web_featured f ON f.bank=b.id WHERE b.id=?1 AND b.account_id>0 AND b.published_at IS NOT NULL")?;
    for item in &mut items {
        let (rev, pin, author, pending) =
            fields.query_row(params![item["id"].as_i64(), user.owner()], |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, bool>(1)?,
                    r.get::<_, Option<String>>(2)?,
                    r.get::<_, i64>(3)?,
                ))
            })?;
        item["revision"] = json!(rev);
        item["featured"] = json!(pin);
        item["author"] = json!(author);
        item["pending"] = json!(pending);
        item["quality"]=super::super::plaza_quality::metrics(db,item["id"].as_i64().ok_or_else(bad)?,rev)?;
    }
    let total = data["total"].as_i64().unwrap_or(0);
    let size = data["page_size"].as_i64().unwrap_or(20);
    Ok(
        json!({"page":v.number(),"total":total,"items":items,"limit":size,"pages":((total+size-1)/size).max(1)}),
    )
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Questions {
    id: i64,
    revision: i64,
    #[serde(default)]
    page: u32,
    #[serde(default)]
    query: String,
}
pub(super) fn questions(db: &Connection, v: Questions) -> Result<Value> {
    let key = v.query.trim().to_lowercase();
    if key.chars().count() > 64 {
        return Err(bad());
    }
    let (name,revision,count):(String,i64,i64)=db.query_row(
        "SELECT name,revision,question_count FROM cloud_banks WHERE id=?1 AND account_id>0 AND published_at IS NOT NULL",
        [v.id],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).optional()?.ok_or_else(stale)?;
    if v.revision != revision {
        return Err(stale());
    }
    let body=" FROM json_each((SELECT payload FROM cloud_banks WHERE id=?1 AND account_id>0 AND published_at IS NOT NULL)) j
         WHERE (?2='' OR instr(lower(json_extract(j.value,'$.stem')),?2)>0 OR instr(lower(json_extract(j.value,'$.chapter')),?2)>0)";
    let total = if key.is_empty() {
        count
    } else {
        db.query_row(&format!("SELECT count(*){body}"), params![v.id, key], |r| {
            r.get(0)
        })?
    };
    let pages = ((total + 7) / 8).max(1);
    let page = i64::from(v.page).clamp(1, pages);
    let mut stmt = db.prepare(&format!("SELECT j.key,j.value {body} LIMIT 8 OFFSET ?3"))?;
    let mut rows = stmt.query(params![v.id, key, (page - 1) * 8])?;
    let mut items = Vec::new();
    while let Some(row) = rows.next()? {
        let num: i64 = row.get(0)?;
        let q: crate::ai::AiQuestion = serde_json::from_str(&row.get::<_, String>(1)?)?;
        let (passage, stem) = crate::english::split(&q.qtype, &q.stem);
        let text = if passage.is_empty() {
            &q.passage
        } else {
            passage
        };
        items.push(
            json!({"position":num,"qtype":q.qtype,"stem":stem,"passage":text,
            "chapter":q.chapter,"options":q.options,"answer":q.answer,"explanation":q.explanation}),
        );
    }
    Ok(
        json!({"items":items,"name":name,"total":total,"page":page,"pages":pages,"revision":revision,
            "quality":super::super::plaza_quality::report(db,v.id,revision)?}),
    )
}
fn events(
    db: &Connection,
    user: &Viewer,
    key: &str,
    limit: i64,
    offset: i64,
) -> rusqlite::Result<Vec<Value>> {
    let mut q = db.prepare(
        "SELECT w.id,a.username,w.action,w.target,w.summary,w.created FROM web_audit w
        LEFT JOIN cloud_accounts a ON w.actor=a.id WHERE (?1 OR w.actor=?2)
        AND (?3='' OR instr(a.name_key,?3)>0 OR CAST(w.target AS TEXT)=?3)
        ORDER BY w.id DESC LIMIT ?4 OFFSET ?5",
    )?;
    let items=q.query_map(params![user.owner(),user.uid(),key,limit,offset],|r|Ok(json!({
        "id":r.get::<_,i64>(0)?,"actor":r.get::<_,Option<String>>(1)?,"action":r.get::<_,String>(2)?,
        "target":r.get::<_,i64>(3)?,"summary":r.get::<_,String>(4)?,"created":r.get::<_,i64>(5)?
    })))?.collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(items)
}
pub(super) fn history(db: &Connection, user: &Viewer, v: Page) -> Result<Value> {
    let key = v.key()?;
    let total=db.query_row("SELECT count(*) FROM web_audit w LEFT JOIN cloud_accounts a ON a.id=w.actor
        WHERE (?1 OR w.actor=?2) AND (?3='' OR instr(a.name_key,?3)>0 OR CAST(w.target AS TEXT)=?3)",
        params![user.owner(),user.uid(),key],|r|r.get(0))?;
    Ok(v.paged(total, events(db, user, &key, PAGE, v.offset())?))
}
