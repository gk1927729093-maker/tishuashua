use super::*;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Issue {
    count: i64,
    hours: i64,
}
pub(super) fn issue(db: &Transaction<'_>, user: &Viewer, v: Issue) -> Result<Value> {
    if !(1..=20).contains(&v.count) || !matches!(v.hours, 1 | 24 | 72 | 168) {
        return Err(ApiError::bad(
            "每批最多生成 20 个一次性邀请码，请选择有效期。",
        ));
    }
    accounts::consume(format!("web-issue:{}", user.uid()), 10)?;
    let outstanding: i64 = db.query_row(
        "SELECT count(*) FROM cloud_invites WHERE issuer=?1 AND expires>unixepoch()",
        [user.uid()],
        |r| r.get(0),
    )?;
    if outstanding + v.count > 100 {
        return Err(ApiError::bad(format!(
            "此账号最多保留 100 个有效邀请，目前还可生成 {} 个。",
            (100 - outstanding).max(0)
        )));
    }
    let mut items = vec![];
    for _ in 0..v.count {
        let code = accounts::issue_with_lifetime(db, user.uid(), v.hours * 3600)?;
        items.push(db.query_row(
            "SELECT id,expires FROM cloud_invite_log WHERE code_hash=?1",
            [Sha256::digest(code.as_bytes()).as_slice()],
            |r| {
                Ok(json!({
                    "id":r.get::<_,i64>(0)?,"expires":r.get::<_,i64>(1)?,"code":code
                }))
            },
        )?);
    }
    audit(
        db,
        user.uid(),
        "issue",
        0,
        &format!("{} 个 · {} 小时", v.count, v.hours),
    )?;
    Ok(json!({"items":items}))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Ref {
    pub(super) id: i64,
}
pub(super) fn revoke(db: &Transaction<'_>, user: &Viewer, v: Ref) -> Result<Value> {
    let n=db.execute("DELETE FROM cloud_invites WHERE expires>unixepoch() AND code_hash IN
        (SELECT code_hash FROM cloud_invite_log WHERE id=?1 AND status='pending' AND (issuer=?2 OR ?3))",
        params![v.id,user.uid(),user.owner()])?;
    if n != 1 {
        return Err(ApiError::not_found("邀请已使用、到期或不在管理范围内。"));
    }
    audit(db, user.uid(), "revoke", v.id, "")?;
    Ok(json!({"ok":true}))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct MemberAction {
    id: i64,
    op: String,
    #[serde(default)]
    device: i64,
    role: String,
}
pub(super) fn member(db: &Transaction<'_>, user: &Viewer, v: MemberAction) -> Result<Value> {
    user.require_owner()?;
    let uid = v.id;
    let role: String = db
        .query_row("SELECT role FROM cloud_accounts WHERE id=?1", [uid], |r| {
            r.get(0)
        })
        .optional()?
        .ok_or_else(stale)?;
    if role != v.role {
        return Err(stale());
    }
    if uid == user.uid() || role == "owner" {
        return Err(ApiError::bad("不能在这里修改站主本人的账号。"));
    }
    let off = blocked(db, uid)?;
    let mut result = json!({"ok":true});
    match v.op.as_str() {
        "promote" if role == "user" && !off => {
            db.execute("UPDATE cloud_accounts SET role='admin' WHERE id=?1", [uid])?;
        }
        "demote" if role == "admin" => {
            db.execute("UPDATE cloud_accounts SET role='user' WHERE id=?1", [uid])?;
            db.execute("DELETE FROM cloud_invites WHERE issuer=?1", [uid])?;
        }
        "block" if !off && role == "user" => {
            db.execute("INSERT INTO web_blocked(account) VALUES(?1)", [uid])?;
            db.execute("DELETE FROM cloud_devices WHERE account_id=?1", [uid])?;
            db.execute("DELETE FROM web_recovery WHERE account=?1", [uid])?;
            db.execute("DELETE FROM cloud_invites WHERE issuer=?1", [uid])?;
        }
        "unblock" if off => {
            db.execute("DELETE FROM web_blocked WHERE account=?1", [uid])?;
        }
        "signout" if !off => {
            if db.execute(
                "DELETE FROM cloud_devices WHERE id=?1 AND account_id=?2",
                params![v.device, uid],
            )? != 1
            {
                return Err(stale());
            }
        }
        "reset" if !off && role == "user" => {
            const ALPHABET: &[u8] = b"23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
            let code: String = (0..20)
                .map(|_| ALPHABET[OsRng.gen_range(0..ALPHABET.len())] as char)
                .collect();
            let expires:i64=db.query_row("INSERT INTO web_recovery(account,code_hash,expires)
                VALUES(?1,?2,unixepoch()+1200) ON CONFLICT(account) DO UPDATE SET code_hash=excluded.code_hash,
                expires=excluded.expires RETURNING expires",params![uid,Sha256::digest(code.as_bytes()).as_slice()],|r|r.get(0))?;
            result = json!({"code":code,"expires":expires});
        }
        "cancel-reset" if db.execute("DELETE FROM web_recovery WHERE account=?1", [uid])? == 1 => {}
        _ => return Err(stale()),
    }
    let note = if v.op == "signout" {
        format!("登录编号 {}", v.device)
    } else {
        String::new()
    };
    audit(db, user.uid(), &v.op, uid, &note)?;
    Ok(result)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Moderate {
    id: i64,
    revision: i64,
    featured: Option<bool>,
}
pub(super) fn moderate(
    db: &Transaction<'_>,
    user: &Viewer,
    op: &str,
    v: Moderate,
) -> Result<Value> {
    user.require_owner()?;
    let exists: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM cloud_banks WHERE id=?1
        AND revision=?2 AND account_id>0 AND published_at IS NOT NULL)",
        params![v.id, v.revision],
        |r| r.get(0),
    )?;
    if !exists {
        return Err(stale());
    }
    let action = match (op, v.featured) {
        ("feature", Some(true)) => {
            if db.execute(
                "INSERT OR IGNORE INTO web_featured(bank,placed) VALUES(?1,unixepoch())",
                [v.id],
            )? != 1
            {
                return Err(stale());
            }
            "feature"
        }
        ("feature", Some(false)) => {
            if db.execute("DELETE FROM web_featured WHERE bank=?1", [v.id])? != 1 {
                return Err(stale());
            }
            "unfeature"
        }
        ("unpublish", None) => {
            if db.execute("UPDATE cloud_banks SET published_at=NULL,revision=revision+1 WHERE id=?1 AND revision=?2
                AND account_id>0 AND published_at IS NOT NULL",params![v.id,v.revision])?!=1{return Err(stale());}
            "unpublish"
        }
        _ => return Err(bad()),
    };
    audit(
        db,
        user.uid(),
        action,
        v.id,
        &format!("第 {} 版", v.revision),
    )?;
    Ok(json!({"ok":true}))
}
pub(super) fn review(db: &Transaction<'_>, user: &Viewer, v: &Value) -> Result<Value> {
    let data = corrections::from_web(db, user.device, v)?;
    if let Some(action @ ("approve" | "reject")) = v["action"].as_str() {
        let target = data["id"].as_i64().ok_or_else(bad)?;
        let bank = data["remote_id"].as_i64().ok_or_else(bad)?;
        audit(db, user.uid(), action, target, &format!("题库 #{bank}"))?;
    }
    Ok(data)
}
