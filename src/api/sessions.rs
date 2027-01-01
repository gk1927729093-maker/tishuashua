//! 账号登录名额只由云端管理。所有会话增删与签发在同一个写事务中完成。
use super::{accounts::SESSION_SECONDS, devices::Device, ApiError};
use axum::http::StatusCode;
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

const DEVICES: i64 = 3;
const PHONES: i64 = 2;
const PHONE_FILTER: &str = "platform NOT IN ('Windows','Linux','Android Tablet')";

// 旧版 Android 没有细分机型。无法辨认的类型按手机计，不能靠省略字段多占手机名额。
pub(super) fn platform(raw: &str) -> &'static str {
    match raw.trim().to_ascii_lowercase().as_str() {
        "android tablet" | "android_tablet" | "tablet" => "Android Tablet",
        "windows" => "Windows",
        "linux" => "Linux",
        "android" | "android phone" | "android_phone" | "phone" | "iphone" | "ios" => "Android",
        _ => "其他设备",
    }
}

pub(super) fn installation_hash(id: Option<&str>) -> Result<Option<Vec<u8>>, ApiError> {
    let Some(id) = id else { return Ok(None) };
    if id.len() != 64 || !id.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(ApiError::bad("无法识别本机安装信息，请重启应用后再试。"));
    }
    Ok(Some(
        Sha256::digest(id.to_ascii_lowercase().as_bytes()).to_vec(),
    ))
}

pub(super) fn init(db: &Connection) -> rusqlite::Result<()> {
    if !db.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('cloud_devices') WHERE name='installation_hash')",
        [], |row| row.get::<_, bool>(0),
    )? {
        db.execute_batch("ALTER TABLE cloud_devices ADD COLUMN installation_hash BLOB;")?;
    }
    db.execute_batch(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_cloud_installations
         ON cloud_devices(account_id,installation_hash)
         WHERE account_id>0 AND installation_hash IS NOT NULL;",
    )?;
    super::account_devices::init(db)?;
    // 兼容已经有多台设备的账号。先释放过期会话，只处理超额账号，保留原配对空间。
    db.execute(
        "DELETE FROM cloud_devices WHERE account_id>0 AND issued<=unixepoch()-?1",
        [SESSION_SECONDS],
    )?;
    let mut query = db.prepare(&format!(
        "SELECT account_id FROM cloud_devices WHERE account_id>0 GROUP BY account_id
         HAVING count(*)>?1 OR sum({PHONE_FILTER})>?2"
    ))?;
    let accounts = query
        .query_map(params![DEVICES, PHONES], |row| row.get::<_, i64>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for uid in accounts {
        enforce(db, uid)?;
    }
    Ok(())
}

pub(super) fn replace_installation(
    db: &Connection,
    uid: i64,
    installation: Option<&[u8]>,
) -> rusqlite::Result<()> {
    if uid > 0 {
        db.execute(
            "DELETE FROM cloud_devices WHERE account_id=?1
             AND (issued<=unixepoch()-?2 OR installation_hash=?3)",
            params![uid, SESSION_SECONDS, installation],
        )?;
    }
    Ok(())
}

pub(super) fn enforce(db: &Connection, uid: i64) -> rusqlite::Result<()> {
    if uid <= 0 {
        return Ok(());
    }
    // 必须先算手机。电脑先登录、再登录第三台手机时，只退出最早的手机。
    // 自增主键按签发先后排序，避免同一秒并发登录或系统校时造成的误判。
    db.execute(
        &format!(
            "DELETE FROM cloud_devices WHERE id IN
         (SELECT id FROM cloud_devices WHERE account_id=?1 AND {PHONE_FILTER}
          ORDER BY id DESC LIMIT -1 OFFSET ?2)"
        ),
        params![uid, PHONES],
    )?;
    db.execute(
        "DELETE FROM cloud_devices WHERE id IN
         (SELECT id FROM cloud_devices WHERE account_id=?1
          ORDER BY id DESC LIMIT -1 OFFSET ?2)",
        params![uid, DEVICES],
    )?;
    Ok(())
}

pub(super) fn describe(db: &Connection, uid: i64, result: &mut Value) -> rusqlite::Result<()> {
    let (total, phones): (i64, i64) = db.query_row(
        &format!(
            "SELECT count(*),coalesce(sum({PHONE_FILTER}),0) FROM cloud_devices
         WHERE account_id=?1 AND issued>unixepoch()-?2"
        ),
        params![uid, SESSION_SECONDS],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    result["session_limits"] = json!({"total": DEVICES, "phones": PHONES});
    result["sessions"] = json!({"total": total, "phones": phones});
    Ok(())
}

// 旧版手机和平板都上报 Android。覆盖安装后，仅允许还没有绑定安装编号的旧会话
// 在首次刷新账号时补录一次。不能用刷新请求挤掉其他设备或续期。
pub(super) fn upgrade_android(
    db: &Connection,
    device: Device,
    reported: &str,
    installation: &[u8],
) -> rusqlite::Result<()> {
    let kind = platform(reported);
    if !matches!(kind, "Android" | "Android Tablet") || device.1 <= 0 {
        return Ok(());
    }
    db.execute(
        "UPDATE OR IGNORE cloud_devices SET platform=?1,installation_hash=?2
         WHERE id=?3 AND account_id=?4 AND platform='Android' AND installation_hash IS NULL",
        params![kind, installation, device.0, device.1],
    )?;
    Ok(())
}

// 排队等待数据库期间可能发生新登录，执行业务时在同一把锁内再次核对。
pub(super) fn check(db: &Connection, device: Device) -> Result<(), ApiError> {
    db.query_row(
        "SELECT 1 FROM cloud_devices WHERE id=?1 AND account_id=?2
         AND (account_id=0 OR issued>unixepoch()-?3)",
        params![device.0, device.1, SESSION_SECONDS],
        |_| Ok(()),
    )
    .optional()?
    .ok_or_else(|| ApiError {
        status: StatusCode::UNAUTHORIZED,
        message: "登录状态已失效，请重新登录。".into(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::{accounts, devices};

    #[test]
    fn signing_in_is_atomic_even_when_the_new_session_cannot_be_saved() {
        let mut db = Connection::open_in_memory().unwrap();
        devices::init(&db).unwrap();
        let seed = vec![1_u8; 32];
        let original = {
            let tx = db.transaction().unwrap();
            let (id, _) = accounts::session(&tx, 1, "Android", Some(&seed)).unwrap();
            accounts::session(&tx, 1, "Android", None).unwrap();
            accounts::session(&tx, 1, "Windows", None).unwrap();
            tx.commit().unwrap();
            Device(id, 1)
        };
        db.execute_batch(
            "CREATE TEMP TRIGGER reject_new BEFORE INSERT ON cloud_devices
            BEGIN SELECT RAISE(ABORT, 'simulated write failure'); END;",
        )
        .unwrap();
        {
            let tx = db.transaction().unwrap();
            assert!(accounts::session(&tx, 1, "Android", Some(&seed)).is_err());
        }
        check(&db, original).unwrap();
        let mut result = json!({});
        describe(&db, 1, &mut result).unwrap();
        assert_eq!(result["sessions"], json!({"total":3,"phones":2}));
        db.execute_batch("DROP TRIGGER reject_new;").unwrap();
        let tx = db.transaction().unwrap();
        accounts::session(&tx, 1, "Android", None).unwrap();
        tx.commit().unwrap();
        assert_eq!(
            check(&db, original).unwrap_err().status,
            StatusCode::UNAUTHORIZED
        );
        assert!(check(&db, Device(original.0 + 1, 2)).is_err());
    }
}
