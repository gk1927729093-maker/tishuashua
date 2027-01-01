//! 无需登录的版本检查。固定版本服务器与下载路径，不读取题库连接令牌或学习记录。
use super::{cloud, ApiError, AppState};
use axum::{extract::Query, Json};
use axum::{
    extract::State,
    http::{HeaderMap, StatusCode},
};
use rusqlite::{Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{fs, path::PathBuf, time::Duration};
use tokio::sync::Semaphore;

// 运行时比较和离线安装包核对使用同一版本编码。
macro_rules! build_info {
    ($code:literal) => {
        pub(super) const CODE: u32 = $code;
        const BUILD: &str = concat!(
            "TSS-RELEASE:",
            env!("CARGO_PKG_VERSION"),
            ":",
            stringify!($code),
            ";"
        );
    };
}
build_info!(27);
// 编码 15 及以前的检查请求未区分平台。历史双端清单只读，迁移策略单独保存。
const ANDROID_FIRST: u32 = 16;
pub(super) const VERSION_HEADER: &str = "x-tss-version";
const LOCK_KEY: &str = "required_release_v1";
const VERSION: &str = env!("CARGO_PKG_VERSION");
const LIMIT: u64 = 16 * 1024;
static WATCHERS: Semaphore = Semaphore::const_new(160);

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Artifact {
    bytes: u64,
    sha256: String,
}
impl Artifact {
    fn valid(&self) -> bool {
        (1..=300 * 1024 * 1024).contains(&self.bytes)
            && self.sha256.len() == 64
            && self.sha256.bytes().all(|c| c.is_ascii_hexdigit())
    }
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Release {
    code: u32,
    #[serde(default)]
    min_code: u32,
    #[serde(skip)]
    includes_policy: bool,
    version: String,
    published: String,
    notify: bool,
    notes: Vec<String>,
    android: Artifact,
    #[serde(skip_serializing_if="Option::is_none")]
    windows: Option<Artifact>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Since {
    after: Option<u32>,
    platform: Option<String>,
}
impl Release {
    fn valid(&self) -> bool {
        self.valid_for(self.code < ANDROID_FIRST)
    }

    // 旧客户端在升级前会把包含两端字段的迁移清单写入本地。
    // 仅在旧通道和读取该缓存时接受它，新 Android 通道仍只接受单端清单。
    fn is_migration(&self) -> bool {
        self.version == "2.0.0"
            && self.code == 17
            && self.min_code == ANDROID_FIRST
            && self.valid_for(true)
    }

    fn valid_for(&self, dual: bool) -> bool {
        let parts: Vec<_> = self.version.split('.').collect();
        self.code > 0
            && self.code < 2_100_000_000
            && self.min_code <= self.code
            && parts.len() == 3
            && parts
                .iter()
                .all(|p| !p.is_empty() && p.len() < 6 && p.bytes().all(|c| c.is_ascii_digit()))
            && self.published.len() == 10
            && self
                .published
                .bytes()
                .all(|b| b.is_ascii_digit() || b == b'-')
            && (1..=12).contains(&self.notes.len())
            && self
                .notes
                .iter()
                .all(|s| !s.trim().is_empty() && s.chars().count() <= 180)
            && self.android.valid()
            && if dual { self.windows.as_ref().is_some_and(Artifact::valid) } else { self.windows.is_none() }
    }
}
fn manifest_path(android:bool) -> PathBuf {
    let legacy = std::env::var_os("TISHUA_RELEASE_FILE").map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("/opt/tishuashua/releases/latest.json"));
    if !android {return legacy;}
    std::env::var_os("TISHUA_ANDROID_RELEASE_FILE").map(PathBuf::from)
        .unwrap_or_else(|| legacy.with_file_name("android.json"))
}
fn load_manifest(android:bool) -> Result<Release, ApiError> {
    manifest_and_bytes(android).map(|(r, _)| r)
}

fn manifest_and_bytes(android:bool) -> Result<(Release, Vec<u8>), ApiError> {
    let bad = || ApiError::internal("版本暂未发布，请稍后重试。");
    let mut path = manifest_path(android);
    // 旧端严格要求双字段。仅该过渡文件可以在 2.0.0 使用旧协议，不放宽 Android 清单校验。
    let mut migration = false;
    if !android {
        let policy = path.with_file_name("migration.json");
        if policy.try_exists().map_err(|_| bad())? {
            path = policy;
            migration = true;
        }
    }
    let meta = fs::metadata(&path).map_err(|_| bad())?;
    if !meta.is_file() || meta.len() > LIMIT {
        return Err(bad());
    }
    let buf = fs::read(path).map_err(|_| bad())?;
    let mut release = serde_json::from_slice::<Release>(&buf)
        .ok()
        .filter(|r| {
            if migration {
                r.is_migration()
            } else {
                r.valid() && (r.code>=ANDROID_FIRST)==android
            }
        })
        .ok_or_else(bad)?;
    release.includes_policy =
        serde_json::from_slice::<Value>(&buf).is_ok_and(|v| v.get("min_code").is_some());
    if release.min_code > 0 {
        release.notify = true;
    }
    Ok((release, buf))
}
#[cfg(feature = "web-admin")]
pub(super) fn web_manifest() -> Result<Value, ApiError> {
    Ok(json!(load_manifest(true)?))
}

pub(super) fn client_code(headers: &HeaderMap) -> Option<u32> {
    let mut values = headers.get_all(VERSION_HEADER).iter();
    let raw = values.next()?.to_str().ok()?;
    if values.next().is_some() || raw.is_empty() || !raw.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    raw.parse::<u32>()
        .ok()
        .filter(|n| (1..2_100_000_000).contains(n))
}

fn required_error(release: &Release) -> ApiError {
    ApiError {
        status: StatusCode::UPGRADE_REQUIRED,
        message: format!(
            "请先更新至题刷刷 {}。打开「我的」里的「检查更新」下载新版，覆盖安装即可保留本机数据。",
            release.version
        ),
    }
}

// 最低版本只负责兼容性，始终与设备凭据、账号权限分开判定。
pub(super) fn require_supported(headers: &HeaderMap) -> Result<(), ApiError> {
    let code=client_code(headers).unwrap_or(0);
    let android=code>=ANDROID_FIRST;
    let configured=if android {"TISHUA_ANDROID_RELEASE_FILE"} else {"TISHUA_RELEASE_FILE"};
    if std::env::var_os(configured).is_none() && !manifest_path(android).try_exists().unwrap_or(true) {
        // 允许仅提供题库服务的独立部署。存在旧清单时，过渡阶段沿用已有最低要求。
        if android && manifest_path(false).try_exists().unwrap_or(true) {
            let _ = load_manifest(false)?;
        }
        return Ok(());
    }
    let release=load_manifest(android)?;
    if code<release.min_code {
        return Err(required_error(&release));
    }
    Ok(())
}

fn should_notify(r: &Release, after: u32, client: Option<u32>) -> bool {
    (r.code > after && r.notify) || client.is_some_and(|n| n < r.min_code)
}
fn public_manifest(release: Release, client: Option<u32>) -> Json<Value> {
    let mut out = json!(release);
    // 0.6.0 和 0.7.0 使用 deny_unknown_fields，仍须能检查并下载后续版本。
    if client.is_none() || !release.includes_policy {
        out.as_object_mut().unwrap().remove("min_code");
    }
    Json(out)
}
/// 网关覆盖 X-TSS-Peer。旧客户端的匿名版本请求没有安装 ID，按本次版本和出口地址稳定分组。
/// 不写入 IP，不给未携带版本号的旧客户端返回额外字段，灰度仅提示更新。
#[cfg(feature = "web-admin")]
fn select_preview(
    stable: &Release,
    stable_bytes: &[u8],
    headers: &HeaderMap,
    record: &[u8],
) -> Option<Release> {
    use sha2::{Digest, Sha256};
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Rollout {
        base: String,
        percent: u8,
        release: Release,
        created: u64,
    }
    let client = client_code(headers)?;
    if client < stable.min_code {
        return None;
    }
    let mut values = headers.get_all("x-tss-peer").iter();
    let origin = values
        .next()?
        .to_str()
        .ok()?
        .parse::<std::net::IpAddr>()
        .ok()?;
    if values.next().is_some() {
        return None;
    }
    let item: Rollout = serde_json::from_slice(record).ok()?;
    let mut preview = item.release;
    if !preview.valid()
        || preview.windows.is_some()!=stable.windows.is_some()
        || preview.code <= stable.code
        || item.created == 0
        || !matches!(item.percent, 5 | 10 | 25 | 50 | 75)
        || item.base != format!("{:x}", Sha256::digest(stable_bytes))
    {
        return None;
    }
    let digest = Sha256::digest(format!("tss-rollout:{}:{}", preview.code, origin));
    let bucket = u16::from_be_bytes([digest[0], digest[1]]) % 100;
    if client < preview.code && bucket >= u16::from(item.percent) {
        return None;
    }
    // 即便站主选择正式发布后强制更新，灰度期间仍只按正式版的最低要求处理。
    preview.min_code = stable.min_code;
    preview.includes_policy = true;
    preview.notify = true;
    Some(preview)
}

fn for_check(headers: &HeaderMap, android:bool) -> Result<Release, ApiError> {
    #[cfg(feature = "web-admin")]
    {
        if !android {return load_manifest(false);}
        let (stable, bytes) = manifest_and_bytes(true)?;
        let preview = || {
            let path = manifest_path(true).with_file_name("android-rollout.json");
            let meta = fs::symlink_metadata(&path).ok()?;
            if !meta.is_file() || meta.len() > LIMIT * 2 {
                return None;
            }
            select_preview(&stable, &bytes, headers, &fs::read(path).ok()?)
        };
        Ok(preview().unwrap_or(stable))
    }
    #[cfg(not(feature = "web-admin"))]
    {
        let _ = headers;
        load_manifest(android)
    }
}

pub(super) async fn latest(
    headers: HeaderMap,
    Query(since): Query<Since>,
) -> Result<Json<Value>, ApiError> {
    let client = client_code(&headers);
    let android = match since.platform.as_deref() {
        Some("android") => true,
        None => false,
        _ => return Err(ApiError::bad("不支持此更新通道")),
    };
    let mut release = for_check(&headers,android)?;
    if let Some(after) = since.after {
        if !should_notify(&release, after, client) {
            let Ok(_permit) = WATCHERS.try_acquire() else {
                return Ok(Json(json!({"quiet":true,"retry":180})));
            };
            for _ in 0..10 {
                tokio::time::sleep(Duration::from_secs(4)).await;
                release = for_check(&headers,android)?;
                if should_notify(&release, after, client) {
                    return Ok(public_manifest(release, client));
                }
            }
            return Ok(Json(json!({"quiet":true,"retry":4})));
        }
    }
    Ok(public_manifest(release, client))
}

// 缓存的是已校验的版本信息，下载地址每次均由内置服务和版本编码构造。
fn client_response(r: Release) -> Json<Value> {
    let base = format!("{}/releases/{}", cloud::PRIVATE_SERVER, r.code);
    Json(
        json!({"current":VERSION,"code":CODE,"build":BUILD,"available":r.code>CODE,
        "mandatory":r.min_code>CODE,"android_url":format!("{base}/android.apk"),
        "latest":r}),
    )
}
fn cached(conn: &Connection) -> Result<Option<Release>, ApiError> {
    let data: Option<String> = conn
        .prepare_cached("SELECT value FROM settings WHERE key=?1")?
        .query_row([LOCK_KEY], |r| r.get(0))
        .optional()?;
    let Some(raw) = data else { return Ok(None) };
    let release = serde_json::from_str::<Release>(&raw)
        .ok()
        .filter(|r| r.valid() || r.is_migration())
        .ok_or_else(|| ApiError::internal("更新记录损坏，请联网重新检查更新。"))?;
    if release.min_code <= CODE {
        conn.execute("DELETE FROM settings WHERE key=?1", [LOCK_KEY])?;
        return Ok(None);
    }
    Ok(Some(release))
}
fn remember(conn: &Connection, release: Release, explicit: bool) -> Result<Release, ApiError> {
    let tx = conn.unchecked_transaction()?;
    let previous: Option<String> = tx
        .query_row("SELECT value FROM settings WHERE key=?1", [LOCK_KEY], |r| {
            r.get(0)
        })
        .optional()?;
    let old = previous
        .as_deref()
        .and_then(|s| serde_json::from_str::<Release>(s).ok())
        .filter(Release::valid);
    if let Some(old) = old {
        // 旧清单、早到晚回的旧响应，或只支持普通通知的中间版本都不能覆盖已经收到的强制要求。
        if old.min_code > CODE && (!explicit || release.code < old.code) {
            return Ok(old);
        }
    }
    if release.min_code > CODE {
        let serialized = serde_json::to_string(&release)?;
        if previous.as_deref() != Some(&serialized) {
            crate::db::set_setting(&tx, LOCK_KEY, &serialized)?;
        }
    } else if previous.is_some() && explicit {
        tx.execute("DELETE FROM settings WHERE key=?1", [LOCK_KEY])?;
    }
    tx.commit()?;
    Ok(release)
}

pub(super) fn allow_local(conn: &Connection) -> Result<(), ApiError> {
    if let Some(release) = cached(conn)? {
        return Err(required_error(&release));
    }
    Ok(())
}

pub(super) async fn status(State(st): State<AppState>) -> Result<Json<Value>, ApiError> {
    Ok(match cached(&st.db.lock().unwrap())? {
        Some(r) => client_response(r),
        None => Json(json!({"mandatory":false,"current":VERSION,"code":CODE})),
    })
}
pub(super) async fn check(
    State(st): State<AppState>,
    Query(since): Query<Since>,
) -> Result<Json<Value>, ApiError> {
    let mut path = "/api/cloud/update?platform=android".to_string();
    if let Some(after) = since.after {
        if cached(&st.db.lock().unwrap())?.is_none() {
            path.push_str(&format!("&after={after}"));
        }
    }
    let fail = || ApiError::bad("暂时无法检查更新，请检查网络后重试。");
    let (status, data) =
        cloud::remote_json(reqwest::Method::GET, &cloud::default_server(), &path, None)
            .await
            .map_err(|_| fail())?;
    if status != 200 {
        return Err(fail());
    }
    if since.after.is_some() && data["quiet"] == true {
        if let Some(r) = cached(&st.db.lock().unwrap())? {
            return Ok(client_response(r));
        }
        return Ok(Json(
            json!({"quiet":true,"retry":data["retry"].as_u64().unwrap_or(20).clamp(4,300)}),
        ));
    }
    let explicit = data.get("min_code").is_some();
    let release = serde_json::from_value::<Release>(data)
        .ok()
        .filter(|r|r.code>=ANDROID_FIRST && r.valid())
        .ok_or_else(fail)?;
    let release = remember(&st.db.lock().unwrap(), release, explicit)?;
    Ok(client_response(release))
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn fixed_update_schema_requires_valid_packages() {
        let build = json!({"bytes":12345,"sha256":"a".repeat(64)});
        let mut release = json!({"code":CODE,"version":VERSION,"published":"2026-12-27","notify":true,
            "notes":["版本更新"],"android":build});
        assert!(serde_json::from_value::<Release>(release.clone())
            .unwrap()
            .valid());
        release["windows"] = build.clone();
        assert!(!serde_json::from_value::<Release>(release.clone()).unwrap().valid());
        release["code"]=json!(15);
        assert!(serde_json::from_value::<Release>(release.clone()).unwrap().valid());
        release.as_object_mut().unwrap().remove("windows");
        assert!(!serde_json::from_value::<Release>(release.clone()).unwrap().valid());
        release["code"]=json!(CODE);
        release["android"]["sha256"] = json!("missing");
        assert!(!serde_json::from_value::<Release>(release.clone())
            .unwrap()
            .valid());
        release["url"] = json!("https://invalid.example/");
        assert!(serde_json::from_value::<Release>(release).is_err());
    }
}

#[cfg(all(test, feature = "web-admin"))]
mod rollout_tests {
    use super::*;
    use axum::http::HeaderValue;
    use sha2::{Digest, Sha256};

    #[test]
    fn preview_never_raises_stable_floor_and_keeps_legacy_clients_on_stable() {
        let app = json!({"bytes":1,"sha256":"f".repeat(64)});
        let manifest = json!({"version":"0.8.0","code":12,"min_code":12,"published":"2026-12-28",
            "notify":true,"notes":["正式版"],"android":app,"windows":app});
        let bytes = serde_json::to_vec(&manifest).unwrap();
        let stable = serde_json::from_value::<Release>(manifest.clone()).unwrap();
        let mut candidate = manifest.clone();
        candidate["version"] = json!("0.8.1");
        candidate["code"] = json!(13);
        candidate["min_code"] = json!(13);
        let rollout = |percent| {
            serde_json::to_vec(&json!({"base":format!("{:x}",Sha256::digest(&bytes)),
            "percent":percent,"release":candidate,"created":1}))
            .unwrap()
        };
        let ten = rollout(10);
        let half = rollout(50);
        let mut h = HeaderMap::new();
        h.insert(VERSION_HEADER, HeaderValue::from_static("12"));
        assert!(select_preview(&stable, &bytes, &h, &half).is_none());
        let mut seen = 0;
        for n in 1..255 {
            h.insert(
                "x-tss-peer",
                HeaderValue::from_str(&format!("192.0.2.{n}")).unwrap(),
            );
            let r = select_preview(&stable, &bytes, &h, &half);
            if select_preview(&stable, &bytes, &h, &ten).is_some() {
                assert!(r.is_some())
            }
            assert_eq!(
                r.is_some(),
                select_preview(&stable, &bytes, &h, &half).is_some()
            );
            if let Some(release) = r {
                seen += 1;
                assert_eq!((release.code, release.min_code), (13, 12));
                assert!(release.includes_policy && release.notify);
            }
        }
        assert!((1..254).contains(&seen));
        h.insert(VERSION_HEADER, HeaderValue::from_static("13"));
        assert!(select_preview(&stable, &bytes, &h, &half).is_some());
        assert!(select_preview(&stable, &bytes, &h, &rollout(0)).is_none());
        assert!(select_preview(&stable, &bytes, &h, &rollout(100)).is_none());
        assert!(select_preview(&stable, b"changed", &h, &half).is_none());
        assert!(select_preview(&stable, &bytes, &h, b"bad").is_none());
        h.insert(VERSION_HEADER, HeaderValue::from_static("11"));
        assert!(select_preview(&stable, &bytes, &h, &half).is_none());
        h.remove(VERSION_HEADER);
        assert!(select_preview(&stable, &bytes, &h, &half).is_none());
    }
}

#[cfg(test)]
mod required_tests {
    use super::*;
    use axum::http::HeaderValue;
    fn release(minimum: u32) -> Release {
        let build = json!({"bytes":1234,"sha256":"f".repeat(64)});
        serde_json::from_value(json!({"code":CODE+1,"min_code":minimum,"version":"0.7.3",
            "published":"2026-12-28","notify":true,"notes":["升级说明"],"android":build})).unwrap()
    }
    #[test]
    fn client_header_and_legacy_manifest_are_strict() {
        let mut h = HeaderMap::new();
        assert_eq!(client_code(&h), None);
        for s in [
            "0",
            "+10",
            "10.0",
            " 10",
            "9, 10",
            "2100000000",
            "4294967296",
        ] {
            h.insert(VERSION_HEADER, HeaderValue::from_str(s).unwrap());
            assert_eq!(client_code(&h), None);
        }
        h.insert(VERSION_HEADER, HeaderValue::from_static("10"));
        assert_eq!(client_code(&h), Some(10));
        h.append(VERSION_HEADER, HeaderValue::from_static("10"));
        assert_eq!(client_code(&h), None);
        let mut r = release(CODE + 1);
        assert!(should_notify(&r, CODE + 1, Some(CODE)));
        assert!(!should_notify(&r, CODE + 1, Some(CODE + 1)));
        assert!(!should_notify(&r, CODE + 1, None));
        assert!(!release(CODE + 2).valid());
        r.includes_policy = true;
        assert!(public_manifest(r, None).0.get("min_code").is_none());
        assert!(public_manifest(release(0), Some(CODE))
            .0
            .get("min_code")
            .is_none());
    }
    #[test]
    fn offline_upgrade_clears_only_the_known_legacy_migration() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT NOT NULL)")
            .unwrap();
        let mut r = release(ANDROID_FIRST);
        r.code = 17;
        r.version = "2.0.0".into();
        r.windows = Some(Artifact { bytes: 1234, sha256: "f".repeat(64) });
        assert!(!r.valid());
        assert!(r.is_migration());
        crate::db::set_setting(&db, LOCK_KEY, &serde_json::to_string(&r).unwrap()).unwrap();
        assert!(allow_local(&db).is_ok());
        assert!(crate::db::get_setting(&db, LOCK_KEY).is_none());
        r.min_code = CODE + 1;
        r.code = CODE + 1;
        assert!(!r.is_migration());
        crate::db::set_setting(&db, LOCK_KEY, &serde_json::to_string(&r).unwrap()).unwrap();
        assert!(allow_local(&db).is_err());
    }
    #[test]
    fn persisted_install_gate_survives_unknown_and_stale_policies() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT NOT NULL)")
            .unwrap();
        assert!(allow_local(&db).is_ok());
        remember(&db, release(CODE + 1), true).unwrap();
        assert_eq!(
            allow_local(&db).unwrap_err().status,
            StatusCode::UPGRADE_REQUIRED
        );
        assert_eq!(remember(&db, release(0), false).unwrap().min_code, CODE + 1);
        let mut old = release(0);
        old.code = CODE;
        assert_eq!(remember(&db, old, true).unwrap().min_code, CODE + 1);
        assert!(allow_local(&db).is_err());
        let response = client_response(cached(&db).unwrap().unwrap()).0;
        assert_eq!(response["mandatory"], true);
        assert_eq!(
            response["android_url"],
            format!(
                "{}/releases/{}/android.apk",
                cloud::PRIVATE_SERVER,
                CODE + 1
            )
        );
        remember(&db, release(0), true).unwrap();
        assert!(allow_local(&db).is_ok());
        crate::db::set_setting(
            &db,
            LOCK_KEY,
            &serde_json::to_string(&release(CODE)).unwrap(),
        )
        .unwrap();
        assert!(allow_local(&db).is_ok());
        assert!(crate::db::get_setting(&db, LOCK_KEY).is_none());
    }
}
