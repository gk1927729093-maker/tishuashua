use super::*;
const COOKIE: &str = "__Secure-tss_admin";
const LOCAL_COOKIE: &str = "tss_preview";
fn preview_origin() -> Option<String> {
    // 仅隔离验收服务可选择回环地址。正式服务不从 Host 或转发请求头推导可信来源。
    let port = std::env::var("TISHUA_ADMIN_LOCAL_PORT")
        .ok()?
        .parse::<u16>()
        .ok()?;
    if port == 0 || std::env::var("PORT").ok() != Some(port.to_string()) {
        return None;
    }
    Some(format!("http://127.0.0.1:{port}"))
}
pub(super) fn local() -> bool {
    preview_origin().is_some()
}
fn header<'a>(h: &'a HeaderMap, k: &str) -> &'a str {
    h.get(k).and_then(|x| x.to_str().ok()).unwrap_or_default()
}
pub(super) fn trusted(h: &HeaderMap) -> bool {
    let origin = preview_origin().unwrap_or_else(|| ADMIN_ORIGIN.to_string());
    header(h, "origin") == origin
        && header(h, "x-tss-admin") == "1"
        && header(h, "content-type")
            .split(';')
            .next()
            .is_some_and(|s| s.trim().eq_ignore_ascii_case("application/json"))
        && matches!(header(h, "sec-fetch-site"), "" | "same-origin")
}
pub(super) fn cookie(h: &HeaderMap) -> Option<&str> {
    let name = if local() { LOCAL_COOKIE } else { COOKIE };
    let mut keys = h
        .get_all("cookie")
        .iter()
        .filter_map(|h| h.to_str().ok())
        .flat_map(|s| s.split(';'))
        .filter_map(|s| s.trim().split_once('='))
        .filter(|(k, _)| *k == name)
        .map(|(_, v)| v);
    let key = keys.next()?;
    (keys.next().is_none() && key.len() == 64 && key.bytes().all(|b| b.is_ascii_hexdigit()))
        .then_some(key)
}
fn csrf(key: &str) -> String {
    format!(
        "{:x}",
        Sha256::digest(format!("tss-management-request|{key}").as_bytes())
    )
}
pub(super) fn check_csrf(h: &HeaderMap, key: &str) -> Result<()> {
    if !bool::from(
        header(h, "x-csrf-token")
            .as_bytes()
            .ct_eq(csrf(key).as_bytes()),
    ) {
        return Err(ApiError {
            status: StatusCode::FORBIDDEN,
            message: "当前页面的登录已变化，请刷新后重试。".into(),
        });
    }
    Ok(())
}
pub(super) fn reply(data: Value, key: Option<&str>) -> Result<Response> {
    let (name, attrs) = if local() {
        (LOCAL_COOKIE, "Path=/admin/")
    } else {
        (COOKIE, "Secure; Path=/tishuashua/admin/")
    };
    let age = if key.is_some() { MAX_AGE } else { 0 };
    let cookie = format!(
        "{name}={}; {attrs}; HttpOnly; SameSite=Strict; Max-Age={age}",
        key.unwrap_or("")
    );
    let mut r = Json(data).into_response();
    r.headers_mut().insert(
        header::SET_COOKIE,
        HeaderValue::from_str(&cookie).map_err(|_| bad())?,
    );
    Ok(r)
}
pub(super) fn purge(db: &Connection) -> rusqlite::Result<()> {
    db.execute("DELETE FROM cloud_devices WHERE id IN (SELECT device FROM web_sessions WHERE expires<=unixepoch() OR seen<=unixepoch()-?1)",[IDLE])?;
    db.execute("DELETE FROM web_recovery WHERE expires<=unixepoch()", [])?;
    Ok(())
}
pub(super) fn viewer(db: &Connection, key: &str, touch: bool) -> Result<Viewer> {
    let identity=db.query_row(
        "SELECT d.id,a.id,a.username,a.role FROM web_sessions s JOIN cloud_devices d ON d.id=s.device
        JOIN cloud_accounts a ON a.id=d.account_id
        WHERE s.token_hash=?1 AND s.seen>unixepoch()-?2 AND s.expires>unixepoch()
        AND a.role IN ('owner','admin') AND NOT EXISTS (SELECT 1 FROM web_blocked w WHERE w.account=a.id)",
        params![Sha256::digest(key.as_bytes()).as_slice(),IDLE],|r|Ok(Viewer{
            device:Device(r.get(0)?,r.get(1)?),username:r.get(2)?,role:r.get(3)?
        })).optional()?.ok_or_else(expired)?;
    if touch {
        db.execute(
            "UPDATE web_sessions SET seen=unixepoch() WHERE device=?1 AND seen<unixepoch()",
            [identity.device.0],
        )?;
    }
    Ok(identity)
}
pub(super) fn profile(db: &Connection, v: &Viewer, key: &str) -> Result<Value> {
    let remaining: i64 = db.query_row(
        "SELECT min(expires,seen+?1)-unixepoch() FROM web_sessions WHERE device=?2",
        params![IDLE, v.device.0],
        |r| r.get(0),
    )?;
    let mut result = json!({"id":v.uid(),"username":v.username,"role":v.role,"csrf":csrf(key),
        "device_id":v.device.0,"remaining":remaining,"idle":IDLE});
    sessions::describe(db, v.uid(), &mut result)?;
    Ok(result)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Login {
    username: String,
    password: String,
    #[serde(default)]
    replace: bool,
}
fn platform(h: &HeaderMap) -> (&'static str, &'static str) {
    let ua = header(h, "user-agent").to_ascii_lowercase();
    if ua.contains("ipad") || (ua.contains("android") && !ua.contains("mobile")) {
        ("Android Tablet", "网页后台 · 平板")
    } else if ua.contains("mobile") || ua.contains("iphone") || ua.contains("phone") {
        ("Android", "网页后台 · 手机")
    } else if ua.contains("windows") {
        ("Windows", "网页后台 · 电脑")
    } else if ua.contains("linux") || ua.contains("macintosh") || ua.contains("cros") {
        ("Linux", "网页后台 · 电脑")
    } else {
        ("其他设备", "网页后台")
    }
}
fn refused() -> ApiError {
    ApiError {
        status: StatusCode::UNAUTHORIZED,
        message: "账号、密码或后台访问权限不正确。".into(),
    }
}
pub(super) async fn login(st: &AppState, h: &HeaderMap, input: Login) -> Result<Response> {
    accounts::limit(h, "auth", 25)?;
    let (_, key) = accounts::normalize_name(&input.username)?;
    accounts::consume(format!("login:{key}"), 12)?;
    accounts::password_length(&input.password)?;
    let found:Option<(i64,String)>=st.db.lock().unwrap().query_row(
        "SELECT id,password_hash FROM cloud_accounts WHERE name_key=?1 AND role IN ('owner','admin')",
        [key],|r|Ok((r.get(0)?,r.get(1)?))).optional()?;
    if !accounts::verify(input.password, found.as_ref().map(|x| x.1.clone())).await? {
        return Err(refused());
    }
    let (uid, hash) = found.ok_or_else(refused)?;
    let mut db = st.db.lock().unwrap();
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    if !tx.query_row("SELECT EXISTS(SELECT 1 FROM cloud_accounts WHERE id=?1 AND password_hash=?2 AND role IN ('owner','admin'))",
        params![uid,hash],|r|r.get::<_,bool>(0))? || blocked(&tx,uid)?{return Err(refused());}
    purge(&tx)?;
    if let Some(previous) = cookie(h) {
        tx.execute("DELETE FROM cloud_devices WHERE id IN (SELECT device FROM web_sessions WHERE token_hash=?1)",
           [Sha256::digest(previous.as_bytes()).as_slice()])?;
    }
    let (kind, label) = platform(h);
    let mut stats = json!({});
    sessions::describe(&tx, uid, &mut stats)?;
    let phone = matches!(kind, "Android" | "其他设备")
        && stats["sessions"]["phones"] == stats["session_limits"]["phones"];
    if !input.replace && (phone || stats["sessions"]["total"] == stats["session_limits"]["total"]) {
        return Err(ApiError::conflict(if phone {
            "两台手机均已登录。继续后，最早登录的手机会退出。"
        } else {
            "已有三台设备登录。继续后，最早登录的设备会退出。"
        }));
    }
    // 只用签发编号统一计算登录名额，丢弃 App 凭据。浏览器 Cookie 独立随机生成。
    let (id, _) = accounts::session(&tx, uid, kind, None)?;
    let token = format!("{:x}", Sha256::digest(OsRng.gen::<[u8; 32]>()));
    tx.execute("INSERT INTO web_sessions(device,token_hash,seen,expires) VALUES(?1,?2,unixepoch(),unixepoch()+?3)",
        params![id,Sha256::digest(token.as_bytes()).as_slice(),MAX_AGE])?;
    tx.execute(
        "INSERT INTO cloud_device_names(account_id,legacy_id,name) VALUES(?1,?2,?3)",
        params![uid, id, label],
    )?;
    audit(&tx, uid, "login", id, label)?;
    let data = profile(&tx, &viewer(&tx, &token, false)?, &token)?;
    tx.commit()?;
    reply(data, Some(&token))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Recover {
    username: String,
    code: String,
    password: String,
}
pub(super) async fn recover(st: &AppState, h: &HeaderMap, input: Recover) -> Result<Response> {
    accounts::limit(h, "recovery", 8)?;
    let (_, key) = accounts::normalize_name(&input.username)?;
    accounts::consume(format!("recovery:{key}"), 6)?;
    accounts::password_length(&input.password)?;
    let code: String = input
        .code
        .chars()
        .filter(|c| !c.is_whitespace() && *c != '-')
        .map(|c| c.to_ascii_uppercase())
        .collect();
    let invalid = || ApiError::bad("账号或重置码无效，请联系站主重新获取。");
    if code.len() != 20 || !code.bytes().all(|c| c.is_ascii_alphanumeric()) {
        return Err(invalid());
    }
    let digest = Sha256::digest(code.as_bytes());
    let uid: i64 = st
        .db
        .lock()
        .unwrap()
        .query_row(
            "SELECT a.id FROM cloud_accounts a JOIN web_recovery r ON a.id=r.account
        WHERE a.name_key=?1 AND a.role='user' AND r.code_hash=?2 AND r.expires>unixepoch()",
            params![key, digest.as_slice()],
            |r| r.get(0),
        )
        .optional()?
        .ok_or_else(invalid)?;
    let hash = accounts::hash_password(input.password).await?;
    let mut db = st.db.lock().unwrap();
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    if blocked(&tx, uid)?
        || tx.execute(
            "DELETE FROM web_recovery WHERE account=?1 AND code_hash=?2 AND expires>unixepoch()",
            params![uid, digest.as_slice()],
        )? != 1
    {
        return Err(invalid());
    }
    if tx.execute(
        "UPDATE cloud_accounts SET password_hash=?1 WHERE id=?2 AND role='user'",
        params![hash, uid],
    )? != 1
    {
        return Err(invalid());
    }
    tx.execute("DELETE FROM cloud_devices WHERE account_id=?1", [uid])?;
    audit(&tx, uid, "recovered", uid, "")?;
    tx.commit()?;
    Ok(Json(json!({"ok":true})).into_response())
}
