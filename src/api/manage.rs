//! 站主只能在服务器本机初始化。每个管理请求都按当前会话重新检查权限。
use super::{accounts, devices::Device, ApiError, AppState};
use argon2::{
    password_hash::{PasswordHasher, SaltString},
    Argon2,
};
use axum::{
    extract::State,
    http::{HeaderMap, StatusCode},
    Extension, Json,
};
use rand::rngs::OsRng;
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::Deserialize;
use serde_json::{json, Value};
use std::io::Read;

pub(super) fn init(db: &Connection) -> rusqlite::Result<()> {
    for (table,column,sql) in [
        ("cloud_accounts","role","ALTER TABLE cloud_accounts ADD COLUMN role TEXT NOT NULL DEFAULT 'user' CHECK(role IN ('owner','admin','user'))"),
        ("cloud_invites","issuer","ALTER TABLE cloud_invites ADD COLUMN issuer INTEGER NOT NULL DEFAULT 0"),
    ]{
        if !db.query_row("SELECT EXISTS(SELECT 1 FROM pragma_table_info(?1) WHERE name=?2)",params![table,column],|r|r.get::<_,bool>(0))?{
            db.execute_batch(sql)?;
        }
    }
    db.execute_batch(
        "CREATE UNIQUE INDEX IF NOT EXISTS single_owner ON cloud_accounts(role) WHERE role='owner';
        CREATE INDEX IF NOT EXISTS invited_by ON cloud_invites(issuer,expires);",
    )
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Owner {
    username: String,
    password: String,
}

pub(super) fn provision(db: &Connection) -> Result<(), String> {
    // 不接受命令行参数里的口令，避免被进程列表、历史记录或服务日志采集。
    let mut bytes = Vec::new();
    std::io::stdin()
        .lock()
        .take(2049)
        .read_to_end(&mut bytes)
        .map_err(|_| "读取标准输入失败")?;
    if bytes.len() > 2048 {
        return Err("输入过长".into());
    }
    let input: Owner =
        serde_json::from_slice(&bytes).map_err(|_| "请通过标准输入提供用户名和密码")?;
    let (name, key) = accounts::normalize_name(&input.username).map_err(|e| e.message)?;
    accounts::password_length(&input.password).map_err(|e| e.message)?;
    let hash = Argon2::default()
        .hash_password(input.password.as_bytes(), &SaltString::generate(&mut OsRng))
        .map_err(|_| "密码处理失败")?
        .to_string();
    let changed=db.execute("INSERT INTO cloud_accounts(username,name_key,password_hash,created,role)
        SELECT ?1,?2,?3,unixepoch(),'owner' WHERE NOT EXISTS(SELECT 1 FROM cloud_accounts WHERE role='owner' OR name_key=?2)",
        params![name,key,hash]).map_err(|_|"无法创建站主")?;
    if changed != 1 {
        return Err("已有站主或用户名已注册。没有改动已有账号。".into());
    }
    println!("OWNER_CREATED");
    Ok(())
}

fn denied() -> ApiError {
    ApiError {
        status: StatusCode::FORBIDDEN,
        message: "当前账号没有此权限，请刷新账号信息。".into(),
    }
}
pub(super) fn identity(db: &Connection, device: Device) -> Result<(String, String), ApiError> {
    if device.1 <= 0 {
        return Err(denied());
    }
    db.query_row(
        "SELECT a.username,a.role FROM cloud_accounts a JOIN cloud_devices d ON d.account_id=a.id
        WHERE d.id=?1 AND a.id=?2 AND d.issued>unixepoch()-?3",
        params![device.0, device.1, accounts::SESSION_SECONDS],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )
    .optional()?
    .ok_or_else(|| ApiError {
        status: StatusCode::UNAUTHORIZED,
        message: "登录已失效，请重新登录。".into(),
    })
}
fn can_invite(role: &str) -> bool {
    matches!(role, "admin" | "owner")
}
fn outstanding(db: &Connection, uid: i64) -> rusqlite::Result<i64> {
    db.query_row(
        "SELECT COUNT(*) FROM cloud_invites WHERE issuer=?1 AND expires>unixepoch()",
        [uid],
        |r| r.get(0),
    )
}
pub(super) async fn profile(
    State(st): State<AppState>,
    headers: HeaderMap,
    Extension(device): Extension<Device>,
) -> Result<Json<Value>, ApiError> {
    let db = st.db.lock().unwrap();
    let (username, role) = identity(&db, device)?;
    if let (Some(kind), Some(id)) = (
        headers.get("X-TSS-Platform").and_then(|h| h.to_str().ok()),
        headers.get("X-TSS-Install").and_then(|h| h.to_str().ok()),
    ) {
        if let Some(hash) = super::sessions::installation_hash(Some(id))? {
            super::sessions::upgrade_android(&db, device, kind, &hash)?;
        }
    }
    let mut data = json!({"username":username,"account_id":device.1,"role":role});
    super::sessions::describe(&db, device.1, &mut data)?;
    if can_invite(&role) {
        data["active_invites"] = json!(outstanding(&db, device.1)?);
    }
    if role == "owner" {
        let mut stmt =
            db.prepare("SELECT username FROM cloud_accounts WHERE role='admin' ORDER BY name_key")?;
        data["admins"] = json!(stmt
            .query_map([], |r| r.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?);
    }
    Ok(Json(data))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Invite {
    #[serde(default)]
    revoke: bool,
}

pub(super) async fn invite(
    State(st): State<AppState>,
    Extension(device): Extension<Device>,
    headers: HeaderMap,
    Json(input): Json<Invite>,
) -> Result<Json<Value>, ApiError> {
    accounts::limit(&headers, "invite", 20)?;
    let mut db = st.db.lock().unwrap();
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    if !can_invite(&identity(&tx, device)?.1) {
        return Err(denied());
    }
    let data = if input.revoke {
        let n = tx.execute(
            "DELETE FROM cloud_invites WHERE issuer=?1 AND expires>unixepoch()",
            [device.1],
        )?;
        json!({"revoked":n,"active_invites":0})
    } else {
        let n = outstanding(&tx, device.1)?;
        if n >= 100 {
            return Err(ApiError::bad(
                "还有 100 个未使用的邀请码，请等待过期或先撤销。",
            ));
        }
        let code = accounts::issue_for(&tx, device.1)?;
        let now: i64 = tx.query_row("SELECT unixepoch()", [], |r| r.get(0))?;
        json!({"code":code,"active_invites":n+1,"expires":now+86400})
    };
    tx.commit()?;
    Ok(Json(data))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Role {
    username: String,
    admin: bool,
    password: String,
}

pub(super) async fn role(
    State(st): State<AppState>,
    Extension(device): Extension<Device>,
    headers: HeaderMap,
    Json(input): Json<Role>,
) -> Result<Json<Value>, ApiError> {
    if identity(&st.db.lock().unwrap(), device)?.1 != "owner" {
        return Err(denied());
    }
    let (_, key) = accounts::normalize_name(&input.username)?;
    let hash = accounts::authenticate(&st, device, &headers, input.password).await?;
    let mut db = st.db.lock().unwrap();
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    if identity(&tx, device)?.1 != "owner"
        || !tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM cloud_accounts WHERE id=?1 AND password_hash=?2)",
            params![device.1, hash],
            |r| r.get::<_, bool>(0),
        )?
    {
        return Err(denied());
    }
    let (uid, name, old): (i64, String, String) = tx
        .query_row(
            "SELECT id,username,role FROM cloud_accounts WHERE name_key=?1",
            [key],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()?
        .ok_or_else(|| ApiError::not_found("未找到这个账号，请先邀请对方注册。"))?;
    if uid == device.1 || old == "owner" {
        return Err(ApiError::bad("不能更改站主身份。"));
    }
    #[cfg(feature = "web-admin")]
    if input.admin && super::web_admin::blocked(&tx, uid)? {
        return Err(ApiError::bad("该账号已停用，请先在管理后台恢复账号。"));
    }
    let new = if input.admin { "admin" } else { "user" };
    tx.execute(
        "UPDATE cloud_accounts SET role=?1 WHERE id=?2 AND role<>'owner'",
        params![new, uid],
    )?;
    if new == "user" {
        tx.execute("DELETE FROM cloud_invites WHERE issuer=?1", [uid])?;
    }
    tx.commit()?;
    Ok(Json(json!({"username":name,"role":new})))
}
