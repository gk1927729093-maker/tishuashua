//! 题库发布、历史快照与撤回。事务中核对两层版本，防止覆盖另一个标签页或 App 的修改。
use super::*;

pub(super) fn active_path(db: &Connection, uid: i64, id: i64) -> Result<(Value, i64)> {
    let mut path = json!({});
    let rev = db
        .query_row(
            "SELECT revision FROM cloud_banks WHERE id=?1 AND account_id=?2",
            params![id, uid],
            |r| r.get::<_, i64>(0),
        )
        .optional()?
        .ok_or_else(missing)?;
    bank_versions::augment(db, id, &mut path)?;
    if !path["lineage"].is_object() {
        return Err(broken());
    }
    Ok((path["lineage"].take(), rev))
}
pub(super) fn slots(path: &Value) -> Result<Vec<Option<usize>>> {
    path["items"]
        .as_array()
        .ok_or_else(broken)?
        .iter()
        .map(|v| {
            v[0].as_u64()
                .and_then(|n| usize::try_from(n).ok())
                .map(Some)
                .ok_or_else(broken)
        })
        .collect()
}
fn checked_bank(db: &Connection, uid: i64, v: &Target) -> Result<bool> {
    let (rev,public)=db.query_row("SELECT revision,published_at IS NOT NULL FROM cloud_banks WHERE id=?1 AND account_id=?2",
        params![v.id,uid],|r|Ok((r.get::<_,i64>(0)?,r.get::<_,bool>(1)?))).optional()?.ok_or_else(missing)?;
    if v.revision <= 0 || v.revision != rev {
        return Err(changed());
    }
    Ok(public)
}
struct Stored {
    name: String,
    description: String,
    color: String,
    payload: String,
    lineage: Value,
    count: i64,
    published: bool,
}
fn retrieve(db: &Connection, uid: i64, id: i64, prev: Option<i64>) -> Result<Stored> {
    let sql = if prev.is_some() {
        "SELECT name,description,color,payload,lineage,count,published FROM web_studio_history WHERE bank=?1 AND account=?2 AND revision=?3"
    } else {
        "SELECT b.name,b.description,b.color,b.payload,r.lineage,b.question_count,b.published_at IS NOT NULL
         FROM cloud_banks b JOIN bank_releases r ON r.remote_id=b.id WHERE b.id=?1 AND b.account_id=?2 AND ?3 IS NULL"
    };
    let (name, description, color, payload, raw, count, published) = db
        .query_row(sql, params![id, uid, prev], |r| {
            Ok((
                r.get(0)?,
                r.get(1)?,
                r.get(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, String>(4)?,
                r.get::<_, i64>(5)?,
                r.get(6)?,
            ))
        })
        .optional()?
        .ok_or_else(missing)?;
    if !(1..=cloud::MAX_CLOUD_QUESTIONS as i64).contains(&count) || payload.len() > BANK_LIMIT {
        return Err(oversized());
    }
    let lineage: Value = serde_json::from_str(&raw).map_err(|_| broken())?;
    bank_versions::Lineage::read(&json!({"lineage":&lineage}), count as usize)?;
    Ok(Stored {
        name,
        description,
        color,
        payload,
        lineage,
        count,
        published,
    })
}

pub(super) fn open(db: &Connection, uid: i64, v: &Target, history: bool) -> Result<Value> {
    checked_bank(db, uid, v)?;
    let src = retrieve(db, uid, v.id, history.then_some(v.previous))?;
    if src.payload.len() > SHEET_LIMIT {
        return Err(oversized());
    }
    let mut questions: Vec<AiQuestion> =
        serde_json::from_str(&src.payload).map_err(|_| broken())?;
    if questions.len() as i64 != src.count {
        return Err(broken());
    }
    for q in &mut questions {
        let (passage, text) = english::split(&q.qtype, &q.stem);
        if !passage.is_empty() {
            q.passage = passage.to_string();
            q.stem = text.to_string();
        }
    }
    let mut sheet = Sheet {
        questions,
        slots: slots(&src.lineage)?,
        lines: vec![],
    };
    sheet.prepare()?;
    sheet.encoded()?;
    let mut reply = opened(
        Draft {
            id: 0,
            version: 0,
            bank: v.id,
            revision: v.revision,
            name: src.name,
            description: src.description,
            color: src.color,
            sheet,
        },
        src.published,
    )?;
    reply["previous"] = json!(if history { v.previous } else { 0 });
    Ok(reply)
}

pub(super) fn history(db: &Connection, uid: i64, v: Target) -> Result<Value> {
    let published = checked_bank(db, uid, &v)?;
    let mut stmt = db.prepare(
        "SELECT revision,name,count,bytes,published,saved FROM web_studio_history
        WHERE account=?1 AND bank=?2 ORDER BY revision DESC LIMIT 5",
    )?;
    let items=stmt.query_map(params![uid,v.id],|r|Ok(json!({
        "revision":r.get::<_,i64>(0)?,"name":r.get::<_,String>(1)?,"count":r.get::<_,i64>(2)?,
        "bytes":r.get::<_,i64>(3)?,"published":r.get::<_,bool>(4)?,"saved":r.get::<_,i64>(5)?
    })))?.collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(json!({"items":items,"published":published,"revision":v.revision}))
}

fn quota(db: &Connection, uid: i64, id: i64, name: &str, size: usize) -> Result<()> {
    let (n, used, taken): (i64, i64, bool) = db.query_row(
        "SELECT count(*),coalesce(sum(size),0),coalesce(max(name=?3),0)
        FROM cloud_banks WHERE account_id=?1 AND id<>?2",
        params![uid, id, name],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )?;
    if taken {
        return Err(ApiError::conflict(
            "你的云端已有同名题库，请更改名称或打开原题库编辑。",
        ));
    }
    if n >= cloud::MAX_BANKS || used + size as i64 > cloud::QUOTA_BYTES {
        return Err(ApiError::bad(
            "云端空间不足。每个账号最多 100 个题库，合计 100 MiB。",
        ));
    }
    Ok(())
}
fn snapshot(db: &Connection, uid: i64, id: i64) -> Result<()> {
    db.execute("INSERT OR IGNORE INTO web_studio_history(bank,account,revision,name,description,color,count,bytes,payload,lineage,published)
        SELECT b.id,b.account_id,b.revision,b.name,b.description,b.color,b.question_count,b.size,b.payload,r.lineage,b.published_at IS NOT NULL
        FROM cloud_banks b JOIN bank_releases r ON r.remote_id=b.id WHERE b.id=?1 AND b.account_id=?2",
        params![id,uid])?;
    if !db.query_row(
        "SELECT EXISTS(SELECT 1 FROM cloud_banks b JOIN web_studio_history h ON h.bank=b.id
        AND h.account=b.account_id AND h.revision=b.revision WHERE b.id=?1 AND b.account_id=?2)",
        params![id, uid],
        |r| r.get::<_, bool>(0),
    )? {
        return Err(ApiError::conflict("原版本未能存档，已取消本次修改。"));
    }
    Ok(())
}
pub(super) fn withdraw(db: &Connection, uid: i64, v: Target) -> Result<Value> {
    if !checked_bank(db, uid, &v)? {
        return Err(stale());
    }
    if db.execute("UPDATE cloud_banks SET published_at=NULL,revision=revision+1,updated_at=datetime('now','localtime')
        WHERE id=?1 AND account_id=?2 AND revision=?3 AND published_at IS NOT NULL",params![v.id,uid,v.revision])?!=1{return Err(changed())}
    audit(
        db,
        uid,
        "studio-withdraw",
        v.id,
        &format!("第 {} 版", v.revision),
    )?;
    Ok(json!({"revision":v.revision+1,"published":false}))
}

pub(super) fn publish(db: &Connection, uid: i64, v: Target) -> Result<Value> {
    let (mut d, _) = read_draft(db, uid, &v)?;
    if (d.revision > 0) != (d.bank > 0) {
        return Err(changed());
    }
    if d.sheet.questions.is_empty() {
        return Err(ApiError::bad("请先加入题目再发布。"));
    }
    let report = quality::check(&d.sheet.questions)?;
    if report.errors > 0 {
        return Err(ApiError::bad(format!(
            "仍有 {} 道题需要修正，草稿与原版均已保留。",
            report.errors
        )));
    }
    if report.warnings > 0 && !v.acknowledge {
        return Err(ApiError::bad("请在预览中核对质量提示，再确认发布。"));
    }
    let questions = cloud::normalize_cloud_questions(&d.sheet.questions).map_err(ApiError::bad)?;
    let payload = serde_json::to_string(&questions)?;
    let n = questions.len() as i64;
    drop(questions);
    let size = payload.len() as i64;
    if payload.len() > SHEET_LIMIT {
        return Err(oversized());
    }
    let existing = (d.bank > 0).then_some(d.bank);
    if let Some(id) = existing {
        let (_, rev) = active_path(db, uid, id)?;
        if rev != d.revision {
            return Err(changed());
        }
        snapshot(db, uid, id)?;
    }
    quota(db, uid, d.bank, &d.name, payload.len())?;
    let prior = bank_versions::before_upload(db, uid, existing, Some(d.revision), false)?;
    let id = if let Some(id) = existing {
        if db.execute("UPDATE cloud_banks SET name=?1,description=?2,color=?3,question_count=?4,payload=?5,size=?6,
            published_at=datetime('now','localtime'),updated_at=datetime('now','localtime'),revision=revision+1
            WHERE id=?7 AND account_id=?8 AND revision=?9",
            params![d.name,d.description,d.color,n,payload,size,id,uid,d.revision])?!=1{return Err(changed())}
        id
    } else {
        db.execute("INSERT INTO cloud_banks(name,description,color,question_count,payload,size,account_id,created_at,updated_at,published_at)
            VALUES(?1,?2,?3,?4,?5,?6,?7,datetime('now','localtime'),datetime('now','localtime'),datetime('now','localtime'))",
            params![d.name,d.description,d.color,n,payload,size,uid])?;
        db.last_insert_rowid()
    };
    let mut meta = json!({});
    bank_versions::save_release(db, id, prior, &payload, Some(&d.sheet.slots), &mut meta)?;
    plaza_search::index(db, id)?;
    let revision = meta["revision"].as_i64().ok_or_else(broken)?;
    d.sheet.slots = slots(&meta["lineage"])?;
    let content = d.sheet.encoded()?;
    let used: i64 = db.query_row(
        "SELECT coalesce(sum(bytes),0) FROM web_studio_drafts WHERE id<>?1 AND account=?2",
        params![v.id, uid],
        |r| r.get(0),
    )?;
    if used + content.len() as i64 > cloud::QUOTA_BYTES {
        return Err(ApiError::bad("草稿空间不足。请先清理不再需要的草稿。"));
    }
    if db.execute("UPDATE web_studio_drafts SET version=version+1,bank=?1,revision=?2,sheet=?3,bytes=?4,updated=unixepoch()
        WHERE id=?5 AND account=?6 AND version=?7 AND removed IS NULL",
        params![id,revision,content,content.len() as i64,d.id,uid,d.version])?!=1{return Err(stale())}
    audit(
        db,
        uid,
        "studio-publish",
        id,
        &format!("第 {revision} 版 · {n} 题"),
    )?;
    Ok(
        json!({"ok":true,"id":d.id,"bank":id,"version":d.version+1,"revision":revision,
        "published":true,"slots":d.sheet.slots,"count":n}),
    )
}

pub(super) fn revert(db: &Connection, uid: i64, v: Target) -> Result<Value> {
    let public = checked_bank(db, uid, &v)?;
    if v.previous <= 0 || v.previous >= v.revision {
        return Err(stale());
    }
    let mut old = retrieve(db, uid, v.id, Some(v.previous))?;
    if old.payload.len() > SHEET_LIMIT {
        return Err(oversized());
    }
    let questions: Vec<AiQuestion> = serde_json::from_str(&old.payload).map_err(|_| broken())?;
    if questions.len() as i64 != old.count {
        return Err(broken());
    }
    let _ = cloud::normalize_cloud_questions(&questions).map_err(ApiError::bad)?;
    drop(questions);
    quota(db, uid, v.id, &old.name, old.payload.len())?;
    let (current, _) = active_path(db, uid, v.id)?;
    if current["scope"] != old.lineage["scope"] {
        return Err(changed());
    }
    // 恢复旧题的原始学习编号。以后新增题不能复用被移除题目的编号。
    let high = current["next"]
        .as_u64()
        .ok_or_else(broken)?
        .max(old.lineage["next"].as_u64().ok_or_else(broken)?);
    old.lineage["next"] = json!(high);
    bank_versions::Lineage::read(&json!({"lineage":old.lineage}), old.count as usize)?;
    snapshot(db, uid, v.id)?;
    if db.execute("UPDATE cloud_banks SET name=?1,description=?2,color=?3,question_count=?4,payload=?5,size=?6,
        published_at=CASE WHEN published_at IS NULL THEN NULL ELSE datetime('now','localtime') END,
        updated_at=datetime('now','localtime'),revision=revision+1 WHERE id=?7 AND account_id=?8 AND revision=?9",
        params![old.name,old.description,old.color,old.count,old.payload,old.payload.len() as i64,v.id,uid,v.revision])?!=1{return Err(changed())}
    if db.execute(
        "UPDATE bank_releases SET lineage=?1 WHERE remote_id=?2",
        params![serde_json::to_string(&old.lineage)?, v.id],
    )? != 1
    {
        return Err(broken());
    }
    bank_versions::refreshed(db, v.id)?;
    if public {
        plaza_search::index(db, v.id)?
    }
    audit(
        db,
        uid,
        "studio-revert",
        v.id,
        &format!("以第 {} 版恢复为第 {} 版", v.previous, v.revision + 1),
    )?;
    Ok(json!({"ok":true,"revision":v.revision+1,"published":public}))
}
