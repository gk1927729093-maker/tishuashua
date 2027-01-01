//! 账号和原有设备配对共用会话管理。只有服务器本机命令可以生成邀请码、配对码。
//! 配对码 10 分钟过期，最多输错 8 次。使用一次即失效，每台设备单独授权。
use super::{accounts, cloud, ApiError, AppState};
use axum::{
    extract::{DefaultBodyLimit, Request, State},
    http::{header, HeaderValue, StatusCode},
    middleware::{self, Next},
    response::Response,
    routing::{get, post},
    Extension, Json, Router,
};
use rand::{rngs::OsRng, Rng};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;

const VALID_SECONDS: i64 = 600;
const MAX_FAILURES: i64 = 8;

pub fn init(db: &Connection) -> rusqlite::Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS device_invitation (
             id INTEGER PRIMARY KEY CHECK(id=1),
             code_hash BLOB NOT NULL,
             expires INTEGER NOT NULL,
             failures INTEGER NOT NULL DEFAULT 0
         );
         CREATE TABLE IF NOT EXISTS cloud_devices (
             id INTEGER PRIMARY KEY AUTOINCREMENT,
             token_hash BLOB NOT NULL UNIQUE,
             platform TEXT NOT NULL,
             issued INTEGER NOT NULL
         );",
    )?;
    accounts::init(db)?;
    if db.table_exists(None, "cloud_banks")? {
        super::corrections::init(db)?;
        super::plaza_quality::init(db)?;
        super::diagnostics::init(db)?;
        super::bank_versions::init_server(db)?;
        #[cfg(feature = "web-admin")]
        super::web_admin::init(db)?;
    }
    Ok(())
}

fn issue(db: &Connection) -> rusqlite::Result<String> {
    let code = format!("{:010}", OsRng.gen_range(0..10_000_000_000u64));
    let digest = Sha256::digest(code.as_bytes());
    db.execute(
        "INSERT OR REPLACE INTO device_invitation (id,code_hash,expires,failures)
         VALUES (1,?1,unixepoch()+?2,0)",
        params![digest.as_slice(), VALID_SECONDS],
    )?;
    Ok(code)
}

/// 管理操作不注册 HTTP 路由。命令行只输出配对码或设备编号，不显示长期凭据。
pub fn admin(db: &Connection, args: &[String]) -> Result<(), String> {
    let fail = |e: rusqlite::Error| format!("管理设备失败，{e}");
    match args {
        [cmd] if cmd == "provision-owner" => return super::manage::provision(db),
        [cmd] if cmd == "invite-code" => {
            println!("{}",accounts::issue_invite(db).map_err(fail)?);
        }
        [cmd] if cmd == "cancel-invites" => {
            let n = db.execute("DELETE FROM cloud_invites",[]).map_err(fail)?;
            println!("已取消 {n} 个尚未使用的邀请码");
        }
        [cmd,id] if cmd == "unpublish" => {
            let id: i64 = id.parse().map_err(|_| "请指定公开题库编号")?;
            let n = db.execute("UPDATE cloud_banks SET published_at=NULL, revision=revision+1
                 WHERE id=?1 AND published_at IS NOT NULL", [id]).map_err(fail)?;
            if n == 0 {return Err("未找到已发布的题库".into());}
            println!("已从广场撤下题库 {id}，私有题库仍保留");
        }
        [cmd] if cmd == "pair-code" => {
            println!("{}", issue(db).map_err(fail)?);
        }
        [cmd] if cmd == "devices" => {
            let mut stmt = db.prepare(
                "SELECT id,platform,datetime(issued,'unixepoch','+8 hours')
                 FROM cloud_devices ORDER BY id"
            ).map_err(fail)?;
            let rows = stmt.query_map([], |r| Ok((
                r.get::<_,i64>(0)?, r.get::<_,String>(1)?, r.get::<_,String>(2)?
            ))).map_err(fail)?;
            for row in rows {
                let (id, platform, time) = row.map_err(fail)?;
                println!("{id}\t{platform}\t{time}");
            }
        }
        [cmd,id] if cmd == "revoke" => {
            let id: i64 = id.parse().map_err(|_| "设备编号应为整数")?;
            if db.execute("DELETE FROM cloud_devices WHERE id=?1", [id]).map_err(fail)? == 0 {
                return Err("未找到该设备编号".into());
            }
            println!("已撤销设备 {id}");
        }
        [cmd] if cmd == "cancel-code" => {
            db.execute("DELETE FROM device_invitation WHERE id=1", []).map_err(fail)?;
            println!("配对码已失效");
        }
        _ => return Err("可用命令为 invite-code、cancel-invites、pair-code、cancel-code、devices、revoke <编号>、unpublish <题库编号>".into()),
    }
    Ok(())
}

#[derive(Deserialize)]
struct PairRequest {
    code: String,
    platform: String,
}

fn unauthorized(message: &str) -> ApiError {
    ApiError { status: StatusCode::UNAUTHORIZED, message: message.to_owned() }
}
fn invalid_code() -> ApiError {
    unauthorized("配对码不正确、已使用或已过期，请在电脑上重新生成。")
}

fn redeem(db: &mut Connection, input: &PairRequest) -> Result<(i64, String), ApiError> {
    if !cloud::valid_code(&input.code) {
        return Err(ApiError::bad("请输入 10 位数字配对码"));
    }
    // 与签发、失效和其他配对操作互斥，同一个码只能由一台设备领取。
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let expected: Option<Vec<u8>> = tx.query_row(
        "SELECT code_hash FROM device_invitation
         WHERE id=1 AND expires>unixepoch() AND failures<?1", [MAX_FAILURES], |r|r.get(0),
    ).optional()?;
    let Some(expected) = expected else { return Err(invalid_code()); };
    let candidate = Sha256::digest(input.code.as_bytes());
    if !bool::from(expected.as_slice().ct_eq(candidate.as_slice())) {
        tx.execute("UPDATE device_invitation SET failures=failures+1 WHERE id=1", [])?;
        tx.commit()?;
        return Err(invalid_code());
    }
    tx.execute("DELETE FROM device_invitation WHERE id=1", [])?;
    let (id,token) = accounts::session(&tx,0,&input.platform,None)?;
    tx.commit()?;
    Ok((id, token))
}

async fn pair(State(st): State<AppState>, headers: axum::http::HeaderMap, Json(input): Json<PairRequest>) -> Result<Json<Value>,ApiError> {
    accounts::limit(&headers,"pair",25)?;
    let (id,token) = redeem(&mut st.db.lock().unwrap(), &input)?;
    Ok(Json(json!({"device_id":id, "token":token})))
}

#[derive(Clone,Copy)]
/// 设备编号、空间编号。0 仅供原有设备配对功能使用。
pub struct Device(pub i64, pub i64);

fn authorize(db: &Connection, token: &str) -> Result<Device, ApiError> {
    let denied = || unauthorized("连接已失效，请退出后重新登录或配对。");
    if token.len()!=64 || !token.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(denied());
    }
    let hash = Sha256::digest(token.as_bytes());
    db.query_row(
        "SELECT d.id,d.account_id FROM cloud_devices d WHERE token_hash=?1 AND
         (d.account_id=0 OR (d.issued>unixepoch()-?2 AND EXISTS(
             SELECT 1 FROM cloud_accounts a WHERE a.id=d.account_id)))",
        params![hash.as_slice(),accounts::SESSION_SECONDS], |row|Ok(Device(row.get(0)?,row.get(1)?)),
    ).optional()?.ok_or_else(denied)
}

// 先鉴权再读取上传正文，未授权请求不会触发题目反序列化或导入。
async fn require_compatible(req:Request, next:Next) -> Result<Response,ApiError> {
    super::updates::require_supported(req.headers())?;
    Ok(next.run(req).await)
}
async fn gate(State(st): State<AppState>, mut req: Request, next: Next) -> Result<Response, ApiError> {
    let token = cloud::header_token(req.headers()).unwrap_or_default();
    let path = req.uri().path();
    let plaza = matches!(path,"/api/cloud/public"|"/api/cloud/plaza-quality") || path.starts_with("/api/cloud/public/");
    if plaza && token.is_empty() {
        return Err(unauthorized("请登录后使用题库广场。已登录的旧版用户请先更新题刷刷。"));
    }
    let device = authorize(&st.db.lock().unwrap(), &token)?;
    // 先验证会话，游客始终收到 401。旧客户端可以正常断开自己的设备。
    if path!="/api/cloud/disconnect" {
        super::updates::require_supported(req.headers())?;
    }
    if path=="/api/cloud/profile" && device.1>0 {
        if let Some(code)=super::updates::client_code(req.headers()) {
            // 统计不可用时不打断正常的资料读取。
            let _=super::diagnostics::note_build(&st.db.lock().unwrap(),device,code);
        }
    }
    req.extensions_mut().insert(device);
    if plaza {
        if device.1 <= 0 {
            return Err(ApiError {
                status: StatusCode::FORBIDDEN,
                message: "设备配对仅可访问原有云题库，请登录账号后使用广场。".into(),
            });
        }
        let mut response = next.run(req).await;
        let headers = response.headers_mut();
        headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
        // 让新客户端能识别仍提供匿名广场的旧服务，避免把旧响应当成登录成功。
        headers.insert("x-tss-plaza", HeaderValue::from_static("account"));
        return Ok(response);
    }
    // 小规格服务器限制大型请求的并发占用。普通列表、账号验证仍可在导入期间响应。
    let path = req.uri().path();
    if matches!(path,"/api/cloud/study"|"/api/cloud/study-options") {
        if device.1<=0 {return Err(ApiError{status:StatusCode::FORBIDDEN,message:"请先使用账号登录。".into()});}
        accounts::consume(format!("study:{}",device.1),360)?;
        static SYNC:tokio::sync::Semaphore=tokio::sync::Semaphore::const_new(2);
        let _slot=tokio::time::timeout(std::time::Duration::from_secs(4),SYNC.acquire()).await.ok().and_then(Result::ok)
            .ok_or_else(||ApiError{status:StatusCode::SERVICE_UNAVAILABLE,message:"同步繁忙，稍后自动重试。".into()})?;
        return tokio::time::timeout(std::time::Duration::from_secs(25),next.run(req)).await
            .map_err(|_|ApiError{status:StatusCode::REQUEST_TIMEOUT,message:"同步超时，稍后自动重试。".into()});
    }
    let upload = req.method()==axum::http::Method::PUT ||
        (req.method()==axum::http::Method::POST && path=="/api/cloud/banks");
    if !upload { return Ok(next.run(req).await); }
    accounts::limit(req.headers(),"upload",30)?;
    static UPLOAD: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(1);
    let _permit = tokio::time::timeout(std::time::Duration::from_secs(8),UPLOAD.acquire())
        .await.ok().and_then(Result::ok)
        .ok_or_else(||ApiError{status:StatusCode::SERVICE_UNAVAILABLE,message:"当前有大题库正在上传，请稍后重试。".into()})?;
    tokio::time::timeout(std::time::Duration::from_secs(90), next.run(req)).await
        .map_err(|_|ApiError{status:StatusCode::REQUEST_TIMEOUT,message:"上传超时，请检查网络后重试。".into()})
}

async fn disconnect(State(st): State<AppState>, Extension(Device(id,_)): Extension<Device>) -> Result<Json<Value>,ApiError> {
    st.db.lock().unwrap().execute("DELETE FROM cloud_devices WHERE id=?1", [id])?;
    Ok(Json(json!({"ok":true})))
}

pub fn router(state: AppState) -> Router {
    // 列表、搜索、下载以及 HEAD 探测都必须经过会话校验。检查更新仍允许匿名访问。
    let small = DefaultBodyLimit::max(4096);
    let router = super::cloud_routes()
        .route("/api/cloud/profile", get(super::manage::profile))
        .route("/api/cloud/account/devices", post(super::account_devices::remote).layer(axum::extract::DefaultBodyLimit::max(4096)))
        .route("/api/cloud/diagnostics",post(super::diagnostics::remote).layer(DefaultBodyLimit::max(1024)))
        .route("/api/cloud/plaza-quality", post(super::plaza_quality::remote).layer(DefaultBodyLimit::max(8*1024)))
        .route("/api/cloud/corrections", post(super::corrections::remote).layer(axum::extract::DefaultBodyLimit::max(256*1024)))
        .route("/api/cloud/bank-updates", post(super::bank_versions::remote).layer(axum::extract::DefaultBodyLimit::max(256*1024)))
        .route("/api/cloud/admin/invite", post(super::manage::invite).layer(small.clone()))
        .route("/api/cloud/admin/role", post(super::manage::role).layer(small.clone()))
        .route("/api/cloud/admin/members", post(super::members::members).layer(small.clone()))
        .route("/api/cloud/study-options", post(super::learning::options::remote).layer(DefaultBodyLimit::max(4*1024*1024)))
        .route("/api/cloud/study", post(super::learning::exchange).layer(DefaultBodyLimit::max(4*1024*1024)))
        .route("/api/cloud/disconnect", post(disconnect))
        .route("/api/cloud/password", post(accounts::change).layer(small.clone()))
        .route("/api/cloud/close-account", post(accounts::close).layer(small.clone()))
        .route("/api/cloud/banks/{id}/publish", post(cloud::publish).layer(small.clone()))
        .route("/api/cloud/public",get(cloud::public_list))
        .route("/api/cloud/public/{id}/trial",get(cloud::public_trial))
        .route("/api/cloud/public/{id}",get(cloud::public_download).head(cloud::public_head))
        .layer(DefaultBodyLimit::max(40 * 1024 * 1024))
        .route_layer(middleware::from_fn_with_state(state.clone(),gate))
        .route("/api/cloud/update",get(super::updates::latest))
        .merge(Router::new()
            .route("/api/cloud/pair", post(pair).layer(DefaultBodyLimit::max(512)))
            .route("/api/cloud/register",post(accounts::register).layer(small.clone()))
            .route("/api/cloud/login",post(accounts::login).layer(small))
            .route_layer(middleware::from_fn(require_compatible)))
        .with_state(state.clone());
    #[cfg(feature = "web-admin")]
    let router = router.merge(super::web_admin::router(state));
    router
}

#[cfg(test)]
mod tests {
    use super::*;

    fn db() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        init(&db).unwrap();
        db
    }

    fn with_code(code: String) -> PairRequest {
        PairRequest { code, platform:"Android".into() }
    }

    #[test]
    fn code_is_single_use_and_revocation_is_per_device() {
        let mut db = db();
        let input = with_code(issue(&db).unwrap());
        let (first, key) = redeem(&mut db, &input).ok().unwrap();
        assert_eq!(authorize(&db, &key).ok().unwrap().0, first);
        assert!(redeem(&mut db, &input).is_err());
        assert!(authorize(&db, &input.code).is_err());
        let next = with_code(issue(&db).unwrap());
        let (other, key2) = redeem(&mut db,&next).ok().unwrap();
        assert_ne!(key,key2);
        admin(&db, &["revoke".into(),first.to_string()]).unwrap();
        assert!(authorize(&db,&key).is_err());
        assert_eq!(authorize(&db,&key2).ok().unwrap().0, other);
    }

    #[test]
    fn expired_revoked_and_exhausted_codes_are_invalid() {
        let mut db = db();
        let input = with_code(issue(&db).unwrap());
        db.execute("UPDATE device_invitation SET expires=unixepoch()-1",[]).unwrap();
        assert!(redeem(&mut db,&input).is_err());
        let fresh = with_code(issue(&db).unwrap());
        admin(&db, &["cancel-code".into()]).unwrap();
        assert!(redeem(&mut db,&fresh).is_err());
        let input = with_code(issue(&db).unwrap());
        let wrong = with_code(format!("{:010}",(input.code.parse::<u64>().unwrap()+1)%10_000_000_000));
        for _ in 0..MAX_FAILURES {
            assert!(redeem(&mut db,&wrong).is_err());
        }
        assert!(redeem(&mut db,&input).is_err());
        let new_input = with_code(issue(&db).unwrap());
        assert!(redeem(&mut db,&new_input).is_ok());
    }

    #[test]
    fn device_credentials_are_not_logged_in_plain_text() {
        let mut db = db();
        let input = with_code(issue(&db).unwrap());
        let bytes:Vec<u8> = db.query_row("SELECT code_hash FROM device_invitation",[],|r|r.get(0)).unwrap();
        assert_eq!(bytes.len(),32);
        let (_,token) = redeem(&mut db,&input).ok().unwrap();
        let bytes:Vec<u8> = db.query_row("SELECT token_hash FROM cloud_devices",[],|r|r.get(0)).unwrap();
        assert_eq!(bytes.len(),32);
        assert_ne!(bytes,token.as_bytes());
        assert!(!cloud::valid_code("123"));
        assert!(cloud::valid_code("0123456789"));
        assert!(!cloud::valid_code("１２３４５６７８９０"));
    }
}
