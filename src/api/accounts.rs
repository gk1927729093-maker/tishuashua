//! 账号仅在专用云服务上注册。邀请码和设备登录凭据都只保存摘要。
//! 密码校验在线程池运行，执行期间不持有 SQLite 锁。
use super::{devices::Device, sessions, ApiError, AppState};
use argon2::{
    password_hash::{PasswordHash, PasswordHasher, PasswordVerifier, SaltString},
    Argon2,
};
use axum::{
    extract::State,
    http::{HeaderMap, StatusCode},
    Extension, Json,
};
use rand::{rngs::OsRng, Rng};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    net::IpAddr,
    sync::{Mutex, OnceLock},
    time::{Duration, Instant},
};
use tokio::sync::Semaphore;

const ALPHABET: &[u8] = b"23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
const MIN_PASSWORD_CHARS: usize = 6;
const MAX_PASSWORD_CHARS: usize = 128;
const DAY: i64 = 86_400;
pub(super) const SESSION_SECONDS: i64 = 90 * DAY;
static HASH_SLOTS: Semaphore = Semaphore::const_new(2);

pub(super) fn init(db: &Connection) -> rusqlite::Result<()> {
    let tx = db.unchecked_transaction()?;
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS cloud_accounts (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            username TEXT NOT NULL,
            name_key TEXT NOT NULL UNIQUE,
            password_hash TEXT NOT NULL,
            created INTEGER NOT NULL
         );
         CREATE TABLE IF NOT EXISTS cloud_invites (
            code_hash BLOB PRIMARY KEY NOT NULL,
            expires INTEGER NOT NULL
         );",
    )?;
    let migrated: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('cloud_devices') WHERE name='account_id')",
        [], |row| row.get(0),
    )?;
    if !migrated {
        tx.execute_batch("ALTER TABLE cloud_devices ADD COLUMN account_id INTEGER NOT NULL DEFAULT 0;")?;
    }
    tx.execute_batch(
        "CREATE INDEX IF NOT EXISTS idx_cloud_sessions ON cloud_devices(account_id,id DESC);"
    )?;
    sessions::init(&tx)?;
    super::manage::init(&tx)?;
    super::members::init(&tx)?;
    if tx.table_exists(None,"cloud_banks")? {
        super::plaza_search::init(&tx)?;
    }
    super::learning::init_server(&tx)?;
    tx.commit()
}

fn digest(code: &str) -> Vec<u8> {
    Sha256::digest(code.as_bytes()).to_vec()
}

pub(super) fn issue_invite(db: &Connection) -> rusqlite::Result<String> {
    issue_for(db,0)
}
pub(super) fn issue_for(db:&Connection, issuer:i64) -> rusqlite::Result<String> {
    issue_with_lifetime(db, issuer, DAY)
}

pub(super) fn issue_with_lifetime(db:&Connection, issuer:i64, lifetime:i64) -> rusqlite::Result<String> {
    let code: String = (0..12).map(|_| ALPHABET[OsRng.gen_range(0..ALPHABET.len())] as char).collect();
    db.execute("DELETE FROM cloud_invites WHERE expires<=unixepoch()", [])?;
    db.execute(
        "INSERT INTO cloud_invites(code_hash,expires,issuer) VALUES(?1,unixepoch()+?2,?3)",
        params![digest(&code), lifetime, issuer],
    )?;
    Ok(code)
}

fn busy() -> ApiError {
    ApiError { status: StatusCode::TOO_MANY_REQUESTS, message: "操作过于频繁，请稍后再试。".into() }
}

// 入口代理始终覆写客户端地址。直连本机的调试请求共用一个桶，不依赖用户提供的转发链。
pub(super) fn limit(headers: &HeaderMap, class: &str, maximum: u32) -> Result<(), ApiError> {
    let peer = headers.get("x-tss-peer").and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse::<IpAddr>().ok()).map(|v| v.to_string()).unwrap_or_default();
    consume(format!("{class}:{peer}"), maximum)
}

pub(super) fn consume(key: String, maximum: u32) -> Result<(), ApiError> {
    type Counts = Mutex<HashMap<String, (Instant, u32)>>;
    static SLOTS: OnceLock<Counts> = OnceLock::new();
    let mut counts = SLOTS.get_or_init(|| Mutex::new(HashMap::new())).lock().unwrap();
    let now = Instant::now();
    let window = Duration::from_secs(60);
    if counts.len() >= 4096 {
        counts.retain(|_, (start, _)| now.duration_since(*start) < window);
        if counts.len() >= 4096 && !counts.contains_key(&key) { return Err(busy()); }
    }
    let entry = counts.entry(key).or_insert((now, 0));
    if now.duration_since(entry.0) >= window { *entry = (now, 0); }
    if entry.1 >= maximum { return Err(busy()); }
    entry.1 += 1;
    Ok(())
}

fn denied() -> ApiError {
    ApiError { status: StatusCode::UNAUTHORIZED, message: "账号或密码不正确，请检查后重试。".into() }
}
fn invalid_invite() -> ApiError {
    ApiError::bad("邀请码不正确、已使用或已过期，请向管理员索取新的邀请码。")
}
fn retired() -> ApiError {
    ApiError { status: StatusCode::UNAUTHORIZED, message: "登录状态已变化，请重新登录。".into() }
}

pub(super) fn normalize_name(input: &str) -> Result<(String,String), ApiError> {
    let name = input.trim();
    if !(2..=24).contains(&name.chars().count()) || !name.chars().all(|ch|
        ch.is_ascii_alphanumeric() || matches!(ch,'_'|'-'|'\u{3400}'..='\u{4dbf}'|'\u{4e00}'..='\u{9fff}')) {
        return Err(ApiError::bad("用户名需为 2 至 24 位，可使用中文、字母、数字、下划线或短横线。"));
    }
    Ok((name.into(), name.to_ascii_lowercase()))
}

pub(super) fn password_length(value: &str) -> Result<(),ApiError> {
    if !(MIN_PASSWORD_CHARS..=MAX_PASSWORD_CHARS).contains(&value.chars().count()) || value.trim().is_empty() {
        return Err(ApiError::bad(format!("密码需为 {MIN_PASSWORD_CHARS} 至 {MAX_PASSWORD_CHARS} 个字符，不能全为空白。")));
    }
    Ok(())
}

fn invite_hash(invite: &str) -> Result<Vec<u8>, ApiError> {
    let code: String = invite.chars().filter(|ch| !ch.is_whitespace() && *ch!='-')
        .map(|ch| ch.to_ascii_uppercase()).collect();
    if code.len()!=12 || !code.bytes().all(|b| ALPHABET.contains(&b)) { return Err(invalid_invite()); }
    Ok(digest(&code))
}

fn hash_error() -> ApiError { ApiError::internal("暂时无法验证账号，请稍后再试。") }

pub(super) async fn hash_password(password: String) -> Result<String,ApiError> {
    let slot = HASH_SLOTS.try_acquire().map_err(|_| busy())?;
    tokio::task::spawn_blocking(move || {
        let _slot = slot;
        let salt = SaltString::generate(&mut OsRng);
        Argon2::default().hash_password(password.as_bytes(), &salt)
            .map(|hash| hash.to_string()).map_err(|_| hash_error())
    }).await.map_err(|_| hash_error())?
}

pub(super) async fn verify(password: String, hash: Option<String>) -> Result<bool,ApiError> {
    let slot = HASH_SLOTS.try_acquire().map_err(|_| busy())?;
    tokio::task::spawn_blocking(move || {
        let _slot = slot;
        let Some(encoded) = hash else {
            // 不存在的账号也执行一次同规格校验计算。
            let salt = SaltString::generate(&mut OsRng);
            Argon2::default().hash_password(password.as_bytes(), &salt).map_err(|_| hash_error())?;
            return Ok(false);
        };
        let parsed = PasswordHash::new(&encoded).map_err(|_| hash_error())?;
        Ok(Argon2::default().verify_password(password.as_bytes(), &parsed).is_ok())
    }).await.map_err(|_| hash_error())?
}

pub(super) fn session(
    db: &rusqlite::Transaction<'_>, account_id: i64, platform: &str, installation: Option<&[u8]>,
) -> rusqlite::Result<(i64, String)> {
    let platform = sessions::platform(platform);
    let token = format!("{:x}", Sha256::digest(OsRng.gen::<[u8; 32]>()));
    sessions::replace_installation(db, account_id, installation)?;
    db.execute(
        "INSERT INTO cloud_devices(token_hash,platform,issued,account_id,installation_hash)
         VALUES (?1,?2,unixepoch(),?3,?4)",
        params![digest(&token), platform, account_id, installation],
    )?;
    let id = db.last_insert_rowid();
    sessions::enforce(db, account_id)?;
    Ok((id, token))
}

#[derive(Deserialize)]
pub(super) struct Credentials {
    username: String,
    password: String,
    #[serde(default)]
    invite: String,
    #[serde(default)]
    platform: String,
    installation_id: Option<String>,
}

pub(super) async fn register(
    State(st): State<AppState>, headers: HeaderMap, Json(input): Json<Credentials>,
) -> Result<Json<Value>,ApiError> {
    limit(&headers,"auth",25)?;
    let (name,key) = normalize_name(&input.username)?;
    password_length(&input.password)?;
    let code = invite_hash(&input.invite)?;
    let install = sessions::installation_hash(input.installation_id.as_deref())?;
    {
        let db = st.db.lock().unwrap();
        let valid: bool = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM cloud_invites WHERE code_hash=?1 AND expires>unixepoch())",
            [&code], |r| r.get(0),
        )?;
        if !valid { return Err(invalid_invite()); }
    }
    let hash = hash_password(input.password).await?;
    let mut db = st.db.lock().unwrap();
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    // 邀请码最终核销和账号、会话创建同一事务。用户名冲突不会消耗邀请。
    if tx.execute(
        "INSERT INTO cloud_accounts(username,name_key,password_hash,created)
         VALUES (?1,?2,?3,unixepoch()) ON CONFLICT(name_key) DO NOTHING", params![name,key,hash],
    )? != 1 {
        return Err(ApiError::conflict("这个用户名已有人使用，请换一个。邀请码仍可使用。"));
    }
    let uid = tx.last_insert_rowid();
    if !super::members::redeem(&tx,&code,uid)? {return Err(invalid_invite());}
    let role = "user";
    let (id,token) = session(&tx, uid, &input.platform, install.as_deref())?;
    tx.commit()?;
    Ok(Json(json!({"username":name,"account_id":uid,"role":role,"device_id":id,"token":token})))
}

pub(super) async fn login(
    State(st): State<AppState>, headers: HeaderMap, Json(input): Json<Credentials>,
) -> Result<Json<Value>,ApiError> {
    limit(&headers,"auth",25)?;
    let (_,key) = normalize_name(&input.username)?;
    let install = sessions::installation_hash(input.installation_id.as_deref())?;
    consume(format!("login:{key}"),12)?;
    let row: Option<(i64,String,String)> = st.db.lock().unwrap().query_row(
        "SELECT id,username,password_hash FROM cloud_accounts WHERE name_key=?1",
        [key], |row| Ok((row.get(0)?,row.get(1)?,row.get(2)?)),
    ).optional()?;
    if !verify(input.password, row.as_ref().map(|v|v.2.clone())).await? { return Err(denied()); }
    let (uid, name, hash) = row.ok_or_else(denied)?;
    let mut db = st.db.lock().unwrap();
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    if !tx.query_row("SELECT EXISTS(SELECT 1 FROM cloud_accounts WHERE id=?1 AND password_hash=?2)",
                     params![uid,hash], |r| r.get::<_,bool>(0))? {
        return Err(retired());
    }
    #[cfg(feature = "web-admin")]
    if super::web_admin::blocked(&tx, uid)? {
        return Err(ApiError {status: StatusCode::FORBIDDEN, message:"该账号已被停用，请联系站主。".into()});
    }
    // 回收刚好超时的网页登录，避免在定时清理前挤掉仍在线的设备。
    #[cfg(feature = "web-admin")]
    super::web_admin::expire_web(&tx)?;
    let role:String=tx.query_row("SELECT role FROM cloud_accounts WHERE id=?1",[uid],|r|r.get(0))?;
    let (id,token) = session(&tx,uid,&input.platform,install.as_deref())?;
    tx.commit()?;
    Ok(Json(json!({"username":name,"account_id":uid,"role":role,"device_id":id,"token":token})))
}

#[derive(Deserialize)]
pub(super) struct Change {
    current_password: String,
    new_password: String,
}
#[derive(Deserialize)]
pub(super) struct Close {
    password: String,
    confirm: String,
}

pub(super) async fn authenticate(st: &AppState, device: Device, headers: &HeaderMap, password: String) -> Result<String,ApiError> {
    limit(headers,"auth",25)?;
    if device.1<=0 { return Err(ApiError::bad("请先使用账号登录。")); }
    consume(format!("change:{}",device.1),10)?;
    let hash: String = st.db.lock().unwrap().query_row(
        "SELECT password_hash FROM cloud_accounts WHERE id=?1",[device.1],|r|r.get(0)
    ).optional()?.ok_or_else(retired)?;
    // 二次确认密码填错时，首次登录的令牌仍然有效。401 只用于失效的会话。
    if !verify(password,Some(hash.clone())).await? {
        return Err(ApiError::bad("当前密码不正确，请重新输入。"));
    }
    Ok(hash)
}

pub(super) async fn change(
    State(st): State<AppState>, Extension(device): Extension<Device>, headers: HeaderMap, Json(input): Json<Change>,
) -> Result<Json<Value>,ApiError> {
    password_length(&input.new_password)?;
    if input.current_password == input.new_password { return Err(ApiError::bad("新密码不能与当前密码相同。")); }
    let old = authenticate(&st,device,&headers,input.current_password).await?;
    let hash = hash_password(input.new_password).await?;
    let mut db = st.db.lock().unwrap();
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    sessions::check(&tx, device)?;
    if tx.execute(
        "UPDATE cloud_accounts SET password_hash=?1 WHERE id=?2 AND password_hash=?3
         AND EXISTS(SELECT 1 FROM cloud_devices WHERE id=?4 AND account_id=?2)",
        params![hash,device.1,old,device.0],
    )?!=1 { return Err(retired()); }
    tx.execute("DELETE FROM cloud_devices WHERE account_id=?1 AND id<>?2",params![device.1,device.0])?;
    tx.commit()?;
    Ok(Json(json!({"ok":true})))
}

pub(super) async fn close(
    State(st): State<AppState>, Extension(device): Extension<Device>, headers: HeaderMap, Json(input): Json<Close>,
) -> Result<Json<Value>,ApiError> {
    if input.confirm != "注销" { return Err(ApiError::bad("请输入“注销”进行确认。")); }
    let hash = authenticate(&st, device, &headers, input.password).await?;
    let mut db = st.db.lock().unwrap();
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    if super::manage::identity(&tx,device)?.1=="owner" {
        return Err(ApiError::bad("站主账号不能在 App 内注销。"));
    }
    if tx.execute(
        "DELETE FROM cloud_accounts WHERE id=?1 AND password_hash=?2
         AND EXISTS(SELECT 1 FROM cloud_devices WHERE id=?3 AND account_id=?1)",
        params![device.1,hash,device.0],
    )?!=1 { return Err(retired()); }
    tx.execute("DELETE FROM cloud_invites WHERE issuer=?1",[device.1])?;
    tx.execute("DELETE FROM cloud_study WHERE account=?1",[device.1])?;
    tx.execute("DELETE FROM cloud_banks WHERE account_id=?1", [device.1])?;
    tx.execute("DELETE FROM cloud_devices WHERE account_id=?1", [device.1])?;
    tx.commit()?;
    Ok(Json(json!({"ok":true})))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn invites_are_independent_and_stored_as_digests() {
        let db = Connection::open_in_memory().unwrap();
        super::super::devices::init(&db).unwrap();
        let first = issue_invite(&db).unwrap();
        let second = issue_invite(&db).unwrap();
        assert_ne!(first, second);
        let printable = format!("{}-{} {}",&first[..4],&first[4..8],&first[8..]);
        assert_eq!(invite_hash(&printable.to_ascii_lowercase()).ok(),Some(digest(&first)));
        assert_eq!(2,db.query_row("SELECT count(*) FROM cloud_invites WHERE length(code_hash)=32",[],|r|r.get::<_,i64>(0)).unwrap());
        assert!(invite_hash("1234567890").is_err());
        assert!(invite_hash("23456789abcd#").is_err());
    }

    #[test]
    fn name_and_password_validation_preserve_user_input() {
        assert_eq!(normalize_name(" 试题_Ab-09 ").ok(),Some(("试题_Ab-09".into(),"试题_ab-09".into())));
        for value in ["", "a","A B","*注入", "a@b","用户<script>","user\u{202e}name"] {
            assert!(normalize_name(value).is_err());
        }
    }

    #[test]
    fn password_accepts_six_digits_and_counts_unicode_characters() {
        for valid in ["012345", "我的题库密码", "🔐12345", "a1b2c3", "1234567890"] {
            assert!(password_length(valid).is_ok());
        }
        for invalid in ["", "12345", "🔐1234", "      ", "　　\t　　\n"] {
            assert!(password_length(invalid).is_err());
        }
        assert!(password_length(&"字".repeat(128)).is_ok());
        assert!(password_length(&"字".repeat(129)).is_err());
        assert!(password_length("我用中文输入较长的测试密码").is_ok());
    }
}
