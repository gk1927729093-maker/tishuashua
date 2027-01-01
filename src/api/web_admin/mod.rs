//! 只在云服务构建启用的同源管理站。独立 Cookie 不能用作 App 的 X-Token。
use super::{
    accounts, corrections, devices::Device, members, plaza_search, sessions, updates, ApiError,
    AppState,
};
use axum::{
    body::to_bytes,
    extract::{Path, Request, State},
    http::{header, HeaderMap, HeaderValue, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Redirect, Response},
    routing::{get, post},
    Json, Router,
};
use rand::{rngs::OsRng, Rng};
use rusqlite::{params, Connection, OptionalExtension, Transaction, TransactionBehavior};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
mod actions;
mod auth;
mod notices;
mod operations;
mod publisher;
mod queries;
pub(super) mod studio;
static FILE_WORK: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(1);
static PUBLISH_WORK: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);

fn custom_page(op: &str) -> bool {
    matches!(
        op,
        "studio" | "publisher" | "operations" | "analytics" | "notices"
    ) || ["studio-", "publisher-", "ops-", "notice-"]
        .iter()
        .any(|prefix| op.starts_with(prefix))
}
fn authorize(st: &AppState, h: &HeaderMap, op: &str) -> Result<()> {
    if !custom_page(op) {
        return Ok(());
    }
    let key = auth::cookie(h).ok_or_else(expired)?;
    auth::check_csrf(h, key)?;
    auth::viewer(&st.db.lock().unwrap(), key, false)?.require_owner()
}
fn busy() -> Response {
    ApiError {
        status: StatusCode::TOO_MANY_REQUESTS,
        message: "已有文件在处理，请稍候重试。".into(),
    }
    .into_response()
}

type Result<T> = std::result::Result<T, ApiError>;
const IDLE: i64 = 1800;
const MAX_AGE: i64 = 28800;
const ADMIN_ORIGIN: &str = "https://akun.uno";

pub(super) fn init(db: &Connection) -> rusqlite::Result<()> {
    let tx = db.unchecked_transaction()?;
    tx.execute_batch(include_str!("schema.sql"))?;
    notices::init(&tx)?;
    operations::init(&tx)?;
    studio::init(&tx)?;
    publisher::init(&tx)?;
    auth::purge(&tx)?;
    tx.commit()
}
pub(super) fn expire_web(db: &Connection) -> rusqlite::Result<()> {
    auth::purge(db)
}

pub(super) fn blocked(db: &Connection, uid: i64) -> rusqlite::Result<bool> {
    db.query_row(
        "SELECT EXISTS(SELECT 1 FROM web_blocked WHERE account=?1)",
        [uid],
        |r| r.get(0),
    )
}
fn audit(
    db: &Connection,
    actor: i64,
    action: &str,
    target: i64,
    summary: &str,
) -> rusqlite::Result<()> {
    // 只收录受控的操作类型、对象编号和数量。密码、恢复码、邀请码和题目内容不入日志。
    db.execute(
        "INSERT INTO web_audit(actor,action,target,summary) VALUES(?1,?2,?3,?4)",
        params![actor, action, target, summary],
    )?;
    Ok(())
}
fn expired() -> ApiError {
    ApiError {
        status: StatusCode::UNAUTHORIZED,
        message: "登录已过期，请重新登录。".into(),
    }
}
fn denied() -> ApiError {
    ApiError {
        status: StatusCode::FORBIDDEN,
        message: "当前账号无权执行此操作。".into(),
    }
}
fn stale() -> ApiError {
    ApiError::conflict("内容已经变化，请刷新后再操作。")
}
fn bad() -> ApiError {
    ApiError::bad("请检查提交的内容。")
}
fn read<T: serde::de::DeserializeOwned>(v: Value) -> Result<T> {
    serde_json::from_value(v).map_err(|_| bad())
}

struct Viewer {
    device: Device,
    username: String,
    role: String,
}
impl Viewer {
    fn uid(&self) -> i64 {
        self.device.1
    }
    fn owner(&self) -> bool {
        self.role == "owner"
    }
    fn require_owner(&self) -> Result<()> {
        if self.owner() {
            Ok(())
        } else {
            Err(denied())
        }
    }
}

pub(super) fn router(state: AppState) -> Router {
    operations::start();
    if let Ok(handle) = tokio::runtime::Handle::try_current() {
        let db = std::sync::Arc::downgrade(&state.db);
        handle.spawn(async move {
            loop {
                tokio::time::sleep(std::time::Duration::from_secs(30)).await;
                let Some(db) = db.upgrade() else {
                    break;
                };
                if let Ok(guard) = db.lock() {
                    let _ = auth::purge(&guard);
                };
            }
        });
    }
    Router::new()
        .route(
            "/admin",
            get(|| async {
                Redirect::permanent(if auth::local() {
                    "/admin/"
                } else {
                    "/tishuashua/admin/"
                })
            }),
        )
        .route(
            "/admin/",
            get(|| async {
                (
                    [(header::CONTENT_TYPE, "text/html; charset=utf-8")],
                    include_str!("../../../web-admin/index.html"),
                )
            }),
        )
        .route("/notices", get(notices::redirect))
        .route("/notices/", get(notices::landing))
        .route("/notices/{file}", get(notices::resource))
        .route("/api/cloud/notices", get(notices::feed))
        .route("/admin/{file}", get(asset))
        .route("/admin/api/{action}", post(api))
        .route_layer(middleware::from_fn(protect))
        .with_state(state)
}
async fn asset(Path(file): Path<String>) -> Response {
    let (kind, data): (&str, &'static [u8]) = match file.as_str() {
        "console.css" => (
            "text/css; charset=utf-8",
            include_bytes!("../../../web-admin/console.css"),
        ),
        "app.js" => (
            "text/javascript; charset=utf-8",
            include_bytes!("../../../web-admin/app.js"),
        ),
        "icons.js" => (
            "text/javascript; charset=utf-8",
            include_bytes!("../../../web-admin/icons.js"),
        ),
        "panels.js" => (
            "text/javascript; charset=utf-8",
            include_bytes!("../../../web-admin/panels.js"),
        ),
        "studio.js" => (
            "text/javascript; charset=utf-8",
            include_bytes!("../../../web-admin/studio.js"),
        ),
        "studio.css" => (
            "text/css; charset=utf-8",
            include_bytes!("../../../web-admin/studio.css"),
        ),
        "publisher.js" => (
            "text/javascript; charset=utf-8",
            include_bytes!("../../../web-admin/publisher.js"),
        ),
        "publisher.css" => (
            "text/css; charset=utf-8",
            include_bytes!("../../../web-admin/publisher.css"),
        ),
        "operations.js" => (
            "text/javascript; charset=utf-8",
            include_bytes!("../../../web-admin/operations.js"),
        ),
        "operations.css" => (
            "text/css; charset=utf-8",
            include_bytes!("../../../web-admin/operations.css"),
        ),
        "notices.js" => (
            "text/javascript; charset=utf-8",
            include_bytes!("../../../web-admin/notices.js"),
        ),
        "notices.css" => (
            "text/css; charset=utf-8",
            include_bytes!("../../../web-admin/notices.css"),
        ),
        "desk.css" => (
            "text/css; charset=utf-8",
            include_bytes!("../../../web-admin/desk.css"),
        ),
        "orbit.webp" => ("image/webp", include_bytes!("../../../static/orbit.webp")),
        _ => return StatusCode::NOT_FOUND.into_response(),
    };
    ([(header::CONTENT_TYPE, kind)], data).into_response()
}
async fn protect(req: Request, next: Next) -> Response {
    let mut response = next.run(req).await;
    for (name,value) in [
        ("cache-control","private, no-store"),
        ("referrer-policy","no-referrer"),
        ("x-frame-options","DENY"),
        ("x-robots-tag","noindex, nofollow, noarchive"),
        ("x-content-type-options","nosniff"),
        ("cross-origin-opener-policy","same-origin"),
        ("cross-origin-resource-policy","same-origin"),
        ("permissions-policy","camera=(), microphone=(), geolocation=(), payment=()"),
        ("content-security-policy","default-src 'none'; style-src 'self'; script-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; object-src 'none'; form-action 'self'; frame-ancestors 'none'"),
    ] {response.headers_mut().insert(name,HeaderValue::from_static(value));}
    response
}

async fn api(State(st): State<AppState>, Path(op): Path<String>, req: Request) -> Response {
    let (parts, body) = req.into_parts();
    let h = parts.headers;
    if !auth::trusted(&h) {
        return denied().into_response();
    }
    // 先验证账户和权限再接收文件，防止访客占用大请求内存。
    if let Err(e) = authorize(&st, &h, &op) {
        return e.into_response();
    }
    let studio_file = matches!(
        op.as_str(),
        "studio-import" | "studio-check" | "studio-save" | "studio-publish"
    );
    let publish_chunk = op == "publisher-chunk";
    let _guard = if studio_file || publish_chunk {
        let permits = if studio_file {
            &FILE_WORK
        } else {
            &PUBLISH_WORK
        };
        let Ok(guard) = permits.try_acquire() else {
            return busy();
        };
        Some(guard)
    } else {
        None
    };
    let limit = match op.as_str() {
        "studio-import" => 56 * 1024 * 1024,
        _ if studio_file => 18 * 1024 * 1024,
        "publisher-chunk" => 3 * 1024 * 1024,
        "corrections" => 256 * 1024,
        _ if custom_page(&op) => 64 * 1024,
        _ => 8192,
    };
    let Ok(Ok(data)) = tokio::time::timeout(
        std::time::Duration::from_secs(if studio_file { 120 } else { 40 }),
        to_bytes(body, limit),
    )
    .await
    else {
        return ApiError::bad("提交内容超出限制或上传已超时。").into_response();
    };
    let Ok(input) = serde_json::from_slice::<Value>(&data) else {
        return bad().into_response();
    };
    drop(data);
    if !input.is_object() {
        return bad().into_response();
    }
    match dispatch(&st, &h, &op, input).await {
        Ok(response) => response,
        Err(err) if err.status.is_server_error() => {
            eprintln!("网页后台请求失败，已隐藏内部详情。");
            ApiError::internal("暂时无法完成操作，请稍后重试。").into_response()
        }
        Err(err) => err.into_response(),
    }
}
async fn dispatch(st: &AppState, h: &HeaderMap, op: &str, mut input: Value) -> Result<Response> {
    match op {
        "login" => return auth::login(st, h, read(input)?).await,
        "recover" => return auth::recover(st, h, read(input)?).await,
        _ => {}
    }
    let key = auth::cookie(h).ok_or_else(expired)?;
    if op != "session" {
        auth::check_csrf(h, key)?;
    }
    if custom_page(op) {
        let data = if op == "notices" || op.starts_with("notice-") {
            notices::handle(st, h, key, op, input).await?
        } else if op == "studio" || op.starts_with("studio-") {
            studio::handle(st, h, key, op, input).await?
        } else if op == "publisher" || op.starts_with("publisher-") {
            publisher::handle(st, h, key, op, input).await?
        } else {
            operations::handle(st, h, key, op, input).await?
        };
        return Ok(Json(data).into_response());
    }
    let proof = match op {
        "member-action" | "unpublish" => {
            let viewer = { auth::viewer(&st.db.lock().unwrap(), key, false)? };
            viewer.require_owner()?;
            let password = input
                .as_object_mut()
                .and_then(|o| o.remove("password"))
                .and_then(|p| p.as_str().map(str::to_owned))
                .unwrap_or_default();
            if password.is_empty() {
                return Err(ApiError::bad("请填写站主密码。"));
            }
            Some(accounts::authenticate(st, viewer.device, h, password).await?)
        }
        _ => None,
    };
    let mut db = st.db.lock().unwrap();
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let user = auth::viewer(&tx, key, op != "session")?;
    if let Some(hash) = proof {
        user.require_owner()?;
        if !tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM cloud_accounts WHERE id=?1 AND password_hash=?2)",
            params![user.uid(), hash],
            |r| r.get::<_, bool>(0),
        )? {
            return Err(expired());
        }
    }
    let data = match op {
        "session" => auth::profile(&tx, &user, key)?,
        "logout" => {
            audit(&tx, user.uid(), "logout", user.device.0, "")?;
            tx.execute("DELETE FROM cloud_devices WHERE id=?1", [user.device.0])?;
            json!({"ok":true})
        }
        "overview" => queries::overview(&tx, &user)?,
        "members" => queries::people(&tx, &user, read(input)?)?,
        "member" => queries::person(&tx, &user, read(input)?)?,
        "member-action" => actions::member(&tx, &user, read(input)?)?,
        "invites" => queries::invites(&tx, &user, read(input)?)?,
        "issue" => actions::issue(&tx, &user, read(input)?)?,
        "revoke-invite" => actions::revoke(&tx, &user, read(input)?)?,
        "banks" => queries::banks(&tx, &user, read(input)?)?,
        "questions" => queries::questions(&tx, read(input)?)?,
        "feature" | "unpublish" => actions::moderate(&tx, &user, op, read(input)?)?,
        "corrections" => actions::review(&tx, &user, &input)?,
        "audit" => queries::history(&tx, &user, read(input)?)?,
        "release" => updates::web_manifest()?,
        _ => return Err(ApiError::not_found("未找到此项操作。")),
    };
    tx.commit()?;
    if op == "logout" {
        auth::reply(data, None)
    } else {
        Ok(Json(data).into_response())
    }
}
