use super::*;
use crate::api::recovery;
use local::Bank;

fn blocked(bank: &Bank, catalog: &Catalog, uid: i64) -> Option<&'static str> {
    if bank.origin == "plaza" {
        return Some("广场题库不能再次上传。");
    }
    if bank.count == 0 {
        return Some("题库中还没有题目。");
    }
    if bank.count > 20_000 {
        return Some("单个题库最多备份 20,000 题。");
    }
    if bank.name.chars().count() > 60 {
        return Some("题库名称超过 60 字，请先改名。");
    }
    if let Some(link) = &bank.link {
        if link.source != "cloud" || link.owner != uid {
            return Some("该副本已关联其他账号。");
        }
        let Some(e) = local::available(link, catalog) else {
            return Some("找不到原云端副本。请先手动上传。");
        };
        if e.published {
            return Some("已在广场发布。请手动更新，或撤回发布后再备份。");
        }
        if link.rev != e.revision {
            return Some("云端版本已变化，请先查看题库更新。");
        }
    } else if bank.origin == "cloud" {
        return Some("请先关联原题库或手动上传。");
    }
    if catalog
        .private
        .iter()
        .any(|e| e.name == bank.name && Some(e.remote_id) != bank.link.as_ref().map(|l| l.remote))
    {
        return Some("云端已有同名题库。请先关联、改名或手动确认覆盖。");
    }
    None
}

pub(super) fn list(
    db: &Connection,
    banks: &[Bank],
    catalog: &Catalog,
    uid: i64,
) -> Result<Vec<Value>> {
    let mut items = Vec::new();
    for bank in banks {
        if bank.origin == "plaza" || bank.link.as_ref().is_some_and(|l| !l.accessible(uid)) {
            continue;
        }
        let mut reason = blocked(bank, catalog, uid);
        if bank.link.is_some()
            && db
                .prepare_cached(
                    "SELECT EXISTS(SELECT 1 FROM bank_link_items WHERE bank_id=?1 AND position<0)",
                )?
                .query_row([bank.id], |r| r.get::<_, bool>(0))?
        {
            reason = Some("含新版移除后保留的题目。请手动确认上传。");
        }
        if bank.auto {
            db.execute(
                "UPDATE bank_auto SET paused=?3 WHERE bank_id=?1 AND uid=?2 AND paused<>?3",
                params![bank.id, uid, reason.is_some()],
            )?;
        }
        // 暂存题目是可撤销的本机操作，无需改变原来的自动备份开关和暂停状态。
        if recovery::has_hidden(db,bank.id)? {
            reason=Some(recovery::UPLOAD_PAUSED);
        }
        items.push(json!({"bank_id":bank.id,"name":bank.name,"count":bank.count,"enabled":bank.auto,
            "remote_id":bank.link.as_ref().map(|l|l.remote),"dirty":bank.link.as_ref().map_or(true,|l|l.stamp!=bank.stamp),
            "last_backup":bank.last_backup,"blocked":reason}));
    }
    Ok(items)
}

pub(super) fn pending(db: &Connection, uid: i64) -> Result<Value> {
    let mut stmt = db.prepare_cached(
        "SELECT a.bank_id FROM bank_auto a JOIN bank_stamps s ON s.bank_id=a.bank_id
        JOIN available_banks b ON b.id=a.bank_id LEFT JOIN bank_links l ON l.bank_id=a.bank_id
        WHERE a.uid=?1 AND a.enabled=1 AND a.paused=0 AND b.source<>'plaza'
        AND ((l.bank_id IS NULL AND b.source<>'cloud') OR
            (l.uid=?1 AND l.source='cloud' AND l.content_stamp<>s.stamp))
        AND EXISTS(SELECT 1 FROM questions q WHERE q.bank_id=a.bank_id)
        AND a.bank_id NOT IN (SELECT bank_id FROM visible_question_trash)
        AND NOT EXISTS(SELECT 1 FROM bank_link_items i WHERE i.bank_id=a.bank_id AND i.position<0)
        ORDER BY a.last_backup,a.bank_id",
    )?;
    let ids = stmt
        .query_map([uid], |r| r.get::<_, i64>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(json!({"account_id":uid,"pending":ids}))
}

pub(super) async fn configure(
    st: &AppState,
    cfg: &cloud::CloudConfig,
    id: i64,
    enable: bool,
) -> Result<Value> {
    let uid = profiles::checked(&st.db.lock().unwrap(), cfg)?;
    let catalog = if enable {
        Some(local::catalog(st, cfg, uid).await?)
    } else {
        None
    };
    let db = st.db.lock().unwrap();
    let tx = db.unchecked_transaction()?;
    profiles::checked(&tx, cfg)?;
    if let Some(catalog) = catalog {
        let bank = local::bank(&tx, uid, id)?;
        if recovery::has_hidden(&tx,id)? {
            return Err(ApiError::conflict(recovery::UPLOAD_PAUSED));
        }
        if let Some(reason) = blocked(&bank, &catalog, uid) {
            return Err(ApiError::conflict(reason));
        }
        if tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM bank_link_items WHERE bank_id=?1 AND position<0)",
            [id],
            |r| r.get::<_, bool>(0),
        )? {
            return Err(ApiError::conflict(
                "含新版移除后保留的题目。请手动确认上传。",
            ));
        }
        let n=tx.execute("INSERT INTO bank_auto(bank_id,uid,enabled) VALUES(?1,?2,1)
             ON CONFLICT(bank_id) DO UPDATE SET enabled=1,paused=0 WHERE bank_auto.uid=excluded.uid",params![id,uid])?;
        if n != 1 {
            return Err(ApiError::conflict("这套题库已由其他账号开启自动备份。"));
        }
    } else {
        tx.execute(
            "DELETE FROM bank_auto WHERE bank_id=?1 AND uid=?2",
            params![id, uid],
        )?;
    }
    tx.commit()?;
    Ok(json!({"ok":true,"bank_id":id,"enabled":enable}))
}

pub(super) async fn backup(st: &AppState, cfg: &cloud::CloudConfig, id: i64) -> Result<Value> {
    let req = {
        let db = st.db.lock().unwrap();
        let uid = profiles::checked(&db, cfg)?;
        let bank = local::bank(&db, uid, id)?;
        if recovery::has_hidden(&db,id)? {
            return Err(ApiError::conflict(recovery::UPLOAD_PAUSED));
        }
        if !bank.auto
            || bank.origin == "plaza"
            || bank
                .link
                .as_ref()
                .is_some_and(|l| l.owner != uid || l.source != "cloud")
            || (bank.origin == "cloud" && bank.link.is_none())
        {
            return Err(ApiError::conflict("请先为这套题库开启自动备份。"));
        }
        if bank.link.as_ref().is_some_and(|l| l.stamp == bank.stamp) {
            return Ok(json!({"ok":true,"skipped":true}));
        }
        cloud::CloudUploadReq {
            bank_id: id,
            replace_remote_id: bank.link.as_ref().map(|l| l.remote),
            expected_revision: bank.link.map(|l| l.rev),
        }
    };
    cloud::send_bank(st, req, Some(cfg)).await?;
    Ok(json!({"ok":true,"skipped":false}))
}

pub(in crate::api) struct Sending {
    bank_id: i64,
    stamp: i64,
    uid: i64,
    automatic: bool,
    previous: Option<(i64, i64, i64)>,
}

pub(in crate::api) fn before_send(
    db: &Connection,
    cfg: &cloud::CloudConfig,
    req: &cloud::CloudUploadReq,
    automatic: Option<&cloud::CloudConfig>,
    rows: &[crate::models::QRow],
) -> Result<(Option<Sending>, Option<Vec<Option<usize>>>)> {
    if let Some(active) = automatic {
        profiles::checked(db, active)?;
        if cfg.token != active.token || cfg.account_id != active.account_id {
            return Err(changed());
        }
    }
    if cfg.base_url != cloud::PRIVATE_SERVER || cfg.account_id.is_none() {
        if automatic.is_some() {
            return Err(changed());
        }
        return Ok((None, None));
    }
    let uid = profiles::checked(db, cfg)?;
    let bank = local::bank(db, uid, req.bank_id)?;
    let previous = bank.link.as_ref().map(|l| (l.owner, l.remote, l.rev));
    let same = bank.link.as_ref().is_some_and(|l| {
        l.owner == uid
            && l.source == "cloud"
            && Some(l.remote) == req.replace_remote_id
            && Some(l.rev) == req.expected_revision
    });
    if automatic.is_some()
        && (!bank.auto
            || bank.origin == "plaza"
            || (!same
                && (bank.link.is_some()
                    || req.replace_remote_id.is_some()
                    || bank.origin == "cloud"))
            || db.query_row(
                "SELECT EXISTS(SELECT 1 FROM bank_link_items WHERE bank_id=?1 AND position<0)",
                [bank.id],
                |r| r.get::<_, bool>(0),
            )?)
    {
        return Err(ApiError::conflict("自动备份条件已变化，已暂停本次备份。"));
    }
    let mut slots = None;
    if same {
        let mut stmt = db.prepare_cached(
            "SELECT qid,slot FROM bank_link_items WHERE bank_id=?1 AND position>=0",
        )?;
        let map = stmt
            .query_map([bank.id], |r| {
                Ok((r.get::<_, i64>(0)?, r.get::<_, u32>(1)? as usize))
            })?
            .collect::<rusqlite::Result<HashMap<_, _>>>()?;
        slots = Some(rows.iter().map(|q| map.get(&q.id).copied()).collect());
    }
    Ok((
        Some(Sending {
            bank_id: bank.id,
            stamp: bank.stamp,
            uid,
            previous,
            automatic: automatic.is_some(),
        }),
        slots,
    ))
}

pub(in crate::api) fn after_send(
    db: &Connection,
    cfg: &cloud::CloudConfig,
    sending: Option<Sending>,
    response: &Value,
) -> Result<()> {
    let Some(s) = sending else { return Ok(()) };
    let tx = db.unchecked_transaction()?;
    let uid = profiles::checked(&tx, cfg)?;
    if uid != s.uid {
        return Err(changed());
    }
    let b = local::bank(&tx, uid, s.bank_id)?;
    if b.stamp != s.stamp || b.link.as_ref().map(|l| (l.owner, l.remote, l.rev)) != s.previous {
        return Err(ApiError::conflict(
            "已上传当时的内容，但本机题库随后有变化，请刷新后核对两份题库。",
        ));
    }
    if !response["lineage"].is_null() {
        local::bind_copy(&tx, s.bank_id, response, "cloud", uid, false)?;
        tx.execute(
            "DELETE FROM bank_auto WHERE bank_id=?1 AND uid<>?2",
            params![s.bank_id, uid],
        )?;
        tx.execute(
            "UPDATE bank_auto SET last_backup=unixepoch(),paused=0 WHERE bank_id=?1 AND uid=?2",
            params![s.bank_id, uid],
        )?;
    } else if s.automatic {
        return Err(invalid());
    }
    tx.commit()?;
    Ok(())
}
