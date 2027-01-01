//! HTTP 接口层：路由、共享状态、统一错误

use axum::extract::DefaultBodyLimit;
use axum::http::{header, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use rusqlite::Connection;
use serde_json::json;
use std::sync::{Arc, Mutex};

pub mod ai_api;
pub mod banks;
pub mod cloud;
pub mod devices;
mod accounts;
mod sessions;
mod account_devices;
mod corrections;
pub(crate) mod bank_versions;
mod manage;
#[cfg(feature = "web-admin")]
mod web_admin;
#[cfg(feature = "web-admin")]
pub(crate) fn run_studio_parser() { web_admin::studio::run_parser() }
mod announcements;
mod members;
mod updates;
mod plaza_search;
mod plaza_quality;
mod diagnostics;
pub(crate) mod learning;
pub(crate) mod profiles;
pub mod exam;
pub mod import_api;
pub mod practice;
mod review;
mod revision;
mod insights;
mod night;
mod portable;
mod portability;
mod cards;
mod media;
mod recovery;
pub mod prepared;
pub mod share;

#[derive(Clone)]
pub struct AppState {
    pub db: Arc<Mutex<Connection>>,
    /// 云题库访问令牌（环境变量 TISHUA_CLOUD_TOKEN）：设置了就要求 /api/cloud/* 带对令牌；不设 = 不校验
    pub cloud_token: Option<String>,
}

#[cfg_attr(test, derive(Debug))]
pub struct ApiError {
    pub status: StatusCode,
    pub message: String,
}

impl ApiError {
    pub fn bad(m: impl Into<String>) -> Self {
        Self { status: StatusCode::BAD_REQUEST, message: m.into() }
    }
    pub fn not_found(m: impl Into<String>) -> Self {
        Self { status: StatusCode::NOT_FOUND, message: m.into() }
    }
    pub fn conflict(m: impl Into<String>) -> Self {
        Self { status: StatusCode::CONFLICT, message: m.into() }
    }
    pub fn internal(m: impl Into<String>) -> Self {
        Self { status: StatusCode::INTERNAL_SERVER_ERROR, message: m.into() }
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (self.status, Json(json!({ "error": self.message }))).into_response()
    }
}

impl From<rusqlite::Error> for ApiError {
    fn from(e: rusqlite::Error) -> Self {
        Self::internal(format!("数据库错误：{}", e))
    }
}

impl From<serde_json::Error> for ApiError {
    fn from(e: serde_json::Error) -> Self {
        Self::internal(format!("数据解析错误：{}", e))
    }
}

/// 正确率（百分比，保留 1 位小数）
pub fn pct(correct: i64, attempts: i64) -> f64 {
    if attempts > 0 {
        (correct as f64 * 1000.0 / attempts as f64).round() / 10.0
    } else {
        0.0
    }
}

/// 拆分知识点字符串（逗号 / 分号 / 竖线分隔）
pub fn split_knowledge(s: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for part in s.split([',', '，', ';', '；', '|']) {
        let p = part.trim();
        if !p.is_empty() && !out.iter().any(|x| x == p) {
            out.push(p.to_string());
        }
    }
    out
}

// ---------------------------- 内嵌前端静态文件 ----------------------------

async fn index_html() -> impl IntoResponse {
    (
        [
            (header::CONTENT_TYPE, "text/html; charset=utf-8"),
            (header::CACHE_CONTROL, "no-store"),
            (header::CONTENT_SECURITY_POLICY, "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; object-src 'none'; frame-src 'none'; frame-ancestors 'none'; base-uri 'none'"),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
        ],
        include_str!("../../static/index.html"),
    )
}

// 只提供随程序一起编译的前端资源，离线运行时不需要外部服务。
async fn asset(axum::extract::Path(name): axum::extract::Path<String>) -> Response {
    macro_rules! file {
        ($($mime:literal => [$($path:literal),* $(,)?]),+ $(,)?) => {
            match name.as_str() {
                $($($path => ($mime, include_bytes!(concat!("../../static/", $path)).as_slice()),)*)+
                _ => return StatusCode::NOT_FOUND.into_response(),
            }
        };
    }
    let (mime, bytes) = file!(
        "text/javascript; charset=utf-8" => [
            "changes.js", "admin.js", "announcements.js", "app.js", "art.js", "bank-updates.js",
            "cloud-ui.js", "composer.js", "corrections.js", "device-center.js", "english.js",
            "kit.js", "library.js", "listening.js", "members.js", "memo-pace.js", "motion.js",
            "paper.js", "settings.js", "study.js", "sync.js", "transfer.js",
            "updates.js", "review.js", "workbench.js", "tutor.js", "photos.js", "recall.js", "season.js", "season-core.js", "data-care.js", "night.js", "reasons.js", "portable.js", "portable-file.js", "import-pick.js", "import-progress.js", "exam-focus.js", "diagnostics.js", "study-tools.js", "import-quality.js", "coach-widget.js", "coach-core.js", "coach.js", "study-aids.js", "memo-review.js", "sync-options.js",
            "plaza-quality.js", "study-time.js", "study-shelf.js", "revision.js", "revision-core.js", "forecast.js", "english-lab.js", "english-core.js"
        ],
        "text/css; charset=utf-8" => [
            "announcements.css", "bank-updates.css", "cloud.css", "corrections.css", "devices.css",
            "light.css", "listening.css", "paper.css", "study-motion.css", "style.css",
            "sync.css", "season.css", "reasons.css", "night.css", "portable.css", "import-pick.css", "import-progress.css", "exam-focus.css", "coach.css", "revision.css",
            "memo-review.css"
        ],
        "image/webp" => ["orbit.webp"],
    );
    ([(header::CONTENT_TYPE, mime), (header::CACHE_CONTROL, "no-store")], bytes).into_response()
}

async fn favicon() -> impl IntoResponse {
    ([(header::CONTENT_TYPE, "image/svg+xml")], include_str!("../../static/favicon.svg"))
}

async fn fallback() -> impl IntoResponse {
    (StatusCode::NOT_FOUND, Json(json!({ "error": "接口不存在" })))
}

fn cloud_routes() -> Router<AppState> {
    Router::new()
        .route("/api/cloud/info", get(cloud::cloud_info))
        .route("/api/cloud/banks", get(cloud::cloud_list).post(cloud::cloud_upload))
        .route("/api/cloud/banks/{id}", get(cloud::cloud_get).put(cloud::cloud_replace).delete(cloud::cloud_delete))
}

/// 页面保存在后台时另一窗口可能已经切换账号。拒绝过期页面的读写。
async fn local_profile(axum::extract::State(st):axum::extract::State<AppState>,req:axum::extract::Request,
                       next:axum::middleware::Next)->Result<Response,ApiError>{
    let api=req.uri().path().starts_with("/api/");
    let check_session=req.uri().path().starts_with("/api/cloud/") || req.uri().path()=="/api/study/sync";
    let mut was_signed_in=false;
    if api {
        if req.headers().get("sec-fetch-site").is_some_and(|s|s=="cross-site"){
            return Err(ApiError{status:StatusCode::FORBIDDEN,message:"请在本机应用内操作。".into()});
        }
        let path=req.uri().path();
        let public=matches!(path,"/api/health"|"/api/update"|"/api/update/status"|"/api/settings/cloud")
            && matches!(*req.method(),axum::http::Method::GET|axum::http::Method::HEAD);
        if !public {
            updates::allow_local(&st.db.lock().unwrap())?;
        }
        if let Some(uid)=req.headers().get("x-tss-profile").filter(|_| !matches!(path,"/api/update"|"/api/update/status")){
            let expected=uid.to_str().ok().and_then(|s|s.parse::<i64>().ok());
            was_signed_in=expected.is_some_and(|v| v>0);
            if expected!=Some(profiles::current(&st.db.lock().unwrap())?){
                let mut response=ApiError::conflict("当前账号已改变，请刷新页面。").into_response();
                response.headers_mut().insert("x-tss-refresh",header::HeaderValue::from_static("1"));
                return Ok(response)
            }
        }
    }
    let mut response=next.run(req).await;
    if api{response.headers_mut().insert(header::CACHE_CONTROL,header::HeaderValue::from_static("no-store"));}
    if check_session && was_signed_in && !response.status().is_success() && profiles::current(&st.db.lock().unwrap())?==0 {
        response.headers_mut().insert("x-tss-refresh",header::HeaderValue::from_static("expired"));
    }
    Ok(response)
}

pub fn router(state: AppState) -> Router {
    Router::new()
        // 页面
        .route("/", get(index_html))
        .route("/s/{code}", get(index_html))
        .route("/favicon.svg", get(favicon))
        .route("/static/{name}", get(asset))
        .route("/api/announcements", get(announcements::inbox))
        .route("/api/update", get(updates::check))
        .route("/api/update/status", get(updates::status))
        .route("/api/health", get(|| async { concat!("tishuashua-", env!("CARGO_PKG_VERSION")) }))
        // 题库
        .route("/api/banks", get(banks::list).post(banks::create))
        .route("/api/banks/{id}", get(banks::detail).patch(banks::update).delete(recovery::hide))
        .route("/api/banks/{id}/questions", get(banks::questions).post(banks::add_question))
        .route("/api/banks/{id}/share", post(share::create).delete(share::revoke))
        .route(
            "/api/questions/{id}",
            get(banks::question_detail).patch(banks::patch_question).delete(banks::delete_question),
        )
        .route("/api/recovery", get(recovery::overview))
        .route("/api/recovery/questions", get(recovery::question_trash))
        .route("/api/recovery/question/{id}/restore", post(recovery::restore_question))
        .route("/api/portable/index", get(portable::index))
        .route("/api/portable/export", post(portable::export))
        .route("/api/portable/preview", post(portable::preview))
        .route("/api/portable/restore", post(portable::restore))
        .route("/api/recovery/bank/{id}", post(recovery::restore).delete(recovery::purge))
        .route("/api/recovery/import/{id}", post(recovery::rollback))
        // 导入
        .route("/api/import/prepare", post(prepared::prepare))
        .route("/api/import/progress/{id}", get(prepared::status))
        .route("/api/import/progress/{id}/cancel", post(prepared::cancel))
        .route("/api/import/confirm", post(prepared::confirm))
        .route("/api/import/original", post(prepared::original).layer(DefaultBodyLimit::max(1024)))
        .route("/api/import/parts", post(prepared::parts))
        .route("/api/import/preview", post(import_api::preview))
        .route("/api/import/preview-xlsx", post(import_api::preview_xlsx))
        .route("/api/import/commit", post(import_api::commit))
        .route("/api/import/commit-xlsx", post(import_api::commit_xlsx))
        .route("/api/import/undo/{job_id}", post(import_api::undo))
        .route("/api/import/jobs", get(import_api::jobs))
        .route("/api/import/template", get(import_api::template))
        .route("/api/import/sample", get(import_api::sample))
        // AI 识别导入：模型设置、连接测试、Word/PDF 文本抽取、AI 识别、按行提交
        .route("/api/settings/ai", get(ai_api::get_settings).put(ai_api::put_settings))
        .route("/api/ai/test", post(ai_api::test))
        .route("/api/ai/tutor", post(ai_api::tutor))
        .route("/api/import/photos", post(ai_api::photos).layer(DefaultBodyLimit::max(16*1024*1024)))
        .route("/api/import/extract", post(ai_api::extract_doc))
        .route("/api/import/ai", post(ai_api::ai_recognize))
        .route("/api/import/commit-rows", post(ai_api::commit_ai_rows))
        .route("/api/import/recheck", post(ai_api::recheck_rows))
        // 在线导入（分享码 / 链接）
        .route("/api/share/{code}", get(share::preview))
        .route("/api/share/{code}/import", post(share::import_bank))
        // 云题库 · 服务器端（题库存在服务器上：上传 / 列表 / 下载 / 覆盖 / 删除）
        .merge(cloud_routes())
        // 云题库 · 本机 App（设置服务器地址 / 令牌，代调服务器做上传、下载）
        .route("/api/settings/cloud", get(cloud::get_cloud_settings).put(cloud::put_cloud_settings))
        .route("/api/cloud/test", post(cloud::cloud_test))
        .route("/api/cloud/connect", post(cloud::connect_device))
        .route("/api/cloud/register", post(cloud::register_account))
        .route("/api/cloud/login", post(cloud::login_account))
        .route("/api/cloud/profile", get(cloud::account_profile))
        .route("/api/cloud/account/devices", post(account_devices::local).layer(axum::extract::DefaultBodyLimit::max(4096)))
        .route("/api/cloud/corrections", post(corrections::local).layer(axum::extract::DefaultBodyLimit::max(256*1024)))
        .route("/api/cloud/bank-updates", post(bank_versions::local).layer(axum::extract::DefaultBodyLimit::max(256*1024)))
        .route("/api/cloud/admin/invite", post(cloud::invite))
        .route("/api/cloud/admin/role", post(cloud::set_role))
        .route("/api/cloud/admin/members", post(cloud::members))
        .route("/api/study/sync",post(learning::sync))
        .route("/api/cloud/study-options",post(learning::options::local).layer(DefaultBodyLimit::max(1024*1024)))
        .route("/api/study/status",get(learning::status))
        .route("/api/study/claim",post(learning::claim))
        .route("/api/study/preferences",post(learning::preferences))
        .route("/api/study/position",post(learning::position))
        .route("/api/study/positions",get(learning::positions))
        .route("/api/cloud/password", post(cloud::change_password))
        .route("/api/cloud/close-account", post(cloud::close_account))
        .route("/api/cloud/publish", post(cloud::publish_remote))
        .route("/api/cloud/plaza", get(cloud::plaza))
        .route("/api/cloud/diagnostics", post(diagnostics::local).layer(DefaultBodyLimit::max(1024)))
        .route("/api/cloud/plaza/quality", post(plaza_quality::local).layer(DefaultBodyLimit::max(8*1024)))
        .route("/api/cloud/plaza/download", post(cloud::plaza_download))
        .route("/api/cloud/plaza/{id}/trial", get(cloud::plaza_trial))
        .route("/api/cloud/unpair", post(cloud::forget_device))
        .route("/api/cloud/remote", get(cloud::cloud_remote_list))
        .route("/api/cloud/remote/{id}", delete(cloud::cloud_remote_delete))
        .route("/api/cloud/upload", post(cloud::cloud_upload_local))
        .route("/api/cloud/download", post(cloud::cloud_download))
        // 刷题
        .route("/api/practice/start", post(practice::start))
        .route("/api/practice/check", post(practice::check))
        .route("/api/practice/answer", post(practice::answer))
        // 错题本
        .route("/api/wrong", get(practice::wrong_list))
        .route("/api/wrong/{qid}/reasons", post(practice::set_reasons))
        .route("/api/season/insights", get(insights::summary))
        .route("/api/season/today", get(review::today))
        .route("/api/season/night", get(night::list).post(night::save))
        .route("/api/review/{id}", get(review::history).post(review::flag))
        .route("/api/questions/{id}/media", get(media::get).post(media::set))
        .route("/api/cards", get(cards::list).post(cards::save))
        .route("/api/cards/{id}", post(cards::mark).delete(cards::remove))
        .route("/api/review/schedule", post(review::schedule))
        .route("/api/banks/{id}/queue", get(review::queue))
        .route("/api/banks/{id}/revision", get(revision::outline))
        .route("/api/wrong/{qid}/master", post(practice::wrong_master))
        .route("/api/wrong/{qid}/reset", post(practice::wrong_reset))
        // 模拟考
        .route("/api/exam/start", post(exam::start))
        .route("/api/exam/options", get(exam::paper::options))
        .route("/api/exam/catalog", get(exam::custom::catalog))
        .route("/api/exam/{id}/focus", get(exam::focus::focus))
        .route("/api/exam/{id}/assess", post(exam::paper::assess))
        .route("/api/exam/{id}", get(exam::detail))
        .route("/api/exam/{id}/answer", post(exam::save_answer))
        .route("/api/exam/{id}/submit", post(exam::submit))
        .route("/api/exams", get(exam::history))
        // 统计与演示数据
        .route("/api/stats", get(exam::stats))
        .route("/api/demo/reset", post(exam::demo_reset))
        .fallback(fallback)
        .layer(DefaultBodyLimit::max(40 * 1024 * 1024))
        .layer(axum::Extension(prepared::Cache::default()))
        .layer(axum::Extension(bank_versions::impact::Cache::default()))
        .layer(axum::middleware::from_fn_with_state(state.clone(),local_profile))
        .with_state(state)
}
