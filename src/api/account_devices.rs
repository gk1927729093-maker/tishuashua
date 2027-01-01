//! 本人登录的设备。设备名按账号隔离，不向客户端发送安装摘要、令牌或网络地址。
use super::{accounts, cloud, devices::Device, manage, profiles, sessions, ApiError, AppState};
use axum::{extract::State, Extension, Json};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use unicode_normalization::UnicodeNormalization;

const PATH: &str = "/api/cloud/account/devices";
const INACTIVE_NAMES: i64 = 12;

pub(super) fn init(db: &Connection) -> rusqlite::Result<()> {
    // 新版同一安装重新登录后保留名称。没有安装编号的旧版只能给当前会话命名，
    // 升级补录时将该名称转到安装编号上。注销账号时一并清除名称。
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS cloud_device_names (
            id INTEGER PRIMARY KEY,
            account_id INTEGER NOT NULL REFERENCES cloud_accounts(id) ON DELETE CASCADE,
            installation_hash BLOB,
            legacy_id INTEGER UNIQUE REFERENCES cloud_devices(id) ON DELETE CASCADE,
            name TEXT NOT NULL,
            CHECK ((installation_hash IS NULL) <> (legacy_id IS NULL)),
            UNIQUE(account_id,installation_hash)
         );
         CREATE TRIGGER IF NOT EXISTS bind_legacy_device_name
         AFTER UPDATE OF installation_hash ON cloud_devices
         WHEN OLD.installation_hash IS NULL AND NEW.installation_hash IS NOT NULL
          AND EXISTS (SELECT 1 FROM cloud_device_names WHERE legacy_id=NEW.id)
         BEGIN
            DELETE FROM cloud_device_names
              WHERE account_id=NEW.account_id AND installation_hash=NEW.installation_hash;
            UPDATE cloud_device_names SET legacy_id=NULL, installation_hash=NEW.installation_hash
              WHERE account_id=NEW.account_id AND legacy_id=NEW.id;
         END;",
    )
}

#[derive(Deserialize, Serialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub(super) enum Operation {
    List {},
    Rename { device_id: i64, name: String },
    Revoke { device_id: i64 },
}

fn nickname(raw: &str) -> Result<String, ApiError> {
    let name: String = raw.trim().nfc().collect();
    if name.chars().count() > 24
        || raw.chars().any(|c| {
            c.is_control()
                || matches!(c, '\u{061c}' | '\u{200b}' | '\u{200e}' | '\u{200f}'
                | '\u{2028}'..='\u{202e}' | '\u{2060}'..='\u{206f}' | '\u{feff}')
        })
    {
        return Err(ApiError::bad(
            "设备名最多 24 个字符，不能包含换行或控制字符。",
        ));
    }
    Ok(name)
}

fn stale() -> ApiError {
    // 别人的设备、已离线的旧编号、过期和不存在的编号返回同一错误。
    ApiError::conflict("该设备的登录状态已变化，请刷新设备列表。")
}

fn rename(db: &Connection, uid: i64, target: i64, raw: &str) -> Result<(), ApiError> {
    let name = nickname(raw)?;
    let installation: Option<Vec<u8>> = db
        .query_row(
            "SELECT installation_hash FROM cloud_devices
             WHERE account_id=?1 AND id=?2 AND issued>unixepoch()-?3",
            params![uid, target, accounts::SESSION_SECONDS],
            |r| r.get(0),
        )
        .optional()?
        .ok_or_else(stale)?;
    db.execute(
        "DELETE FROM cloud_device_names
         WHERE account_id=?1 AND (installation_hash=?2 OR legacy_id=?3)",
        params![uid, installation, target],
    )?;
    if name.is_empty() {
        return Ok(());
    }
    let legacy = installation.is_none().then_some(target);
    db.execute(
        "INSERT INTO cloud_device_names(account_id,installation_hash,legacy_id,name)
         VALUES(?1,?2,?3,?4)",
        params![uid, installation, legacy, name],
    )?;
    // 即使频繁换机也只额外保留少量非在用名称，不能清掉仍在使用的设备名。
    db.execute(
        "DELETE FROM cloud_device_names WHERE id IN (
             SELECT n.id FROM cloud_device_names n
             WHERE n.account_id=?1 AND n.installation_hash IS NOT NULL AND NOT EXISTS (
                SELECT 1 FROM cloud_devices d
                WHERE d.account_id=?1 AND d.installation_hash=n.installation_hash)
             ORDER BY n.id DESC LIMIT -1 OFFSET ?2)",
        params![uid, INACTIVE_NAMES],
    )?;
    Ok(())
}

fn apply(db: &Connection, device: Device, action: &Operation) -> Result<Value, ApiError> {
    // 排队或等待请求体期间，当前登录或目标登录可能已失效。
    manage::identity(db, device)?;
    match action {
        Operation::List {} => (),
        Operation::Rename { device_id, name } => rename(db, device.1, *device_id, name)?,
        Operation::Revoke { device_id } => {
            if *device_id == device.0 {
                return Err(ApiError::bad("请在账号管理中退出当前设备。"));
            }
            // 只按本次签发编号退出，过期列表不能退出同一台设备稍后取得的新登录。
            if db.execute(
                "DELETE FROM cloud_devices
                 WHERE account_id=?1 AND id=?2 AND issued>unixepoch()-?3",
                params![device.1, device_id, accounts::SESSION_SECONDS],
            )? != 1
            {
                return Err(stale());
            }
        }
    }
    let mut query = db.prepare(
        "SELECT d.id,d.platform,d.issued,coalesce(n.name,'')
         FROM cloud_devices d LEFT JOIN cloud_device_names n
           ON n.account_id=d.account_id
          AND (n.installation_hash=d.installation_hash OR n.legacy_id=d.id)
         WHERE d.account_id=?1 AND d.issued>unixepoch()-?2
         ORDER BY (d.id=?3) DESC,d.id DESC",
    )?;
    let devices = query
        .query_map(
            params![device.1, accounts::SESSION_SECONDS, device.0],
            |r| {
                let id = r.get::<_, i64>(0)?;
                let platform = sessions::platform(&r.get::<_, String>(1)?);
                Ok(json!({
                    "device_id":id, "current":id==device.0, "platform":platform,
                    "issued":r.get::<_, i64>(2)?, "name":r.get::<_,String>(3)?
                }))
            },
        )?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut result = json!({"devices":devices});
    sessions::describe(db, device.1, &mut result)?;
    Ok(result)
}

pub(super) async fn remote(
    State(st): State<AppState>,
    Extension(device): Extension<Device>,
    Json(action): Json<Operation>,
) -> Result<Json<Value>, ApiError> {
    accounts::consume(format!("account_devices:{}", device.1), 90)?;
    let mut db = st.db.lock().unwrap();
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let result = apply(&tx, device, &action)?;
    tx.commit()?;
    Ok(Json(result))
}

pub(super) async fn local(
    State(st): State<AppState>,
    Json(action): Json<Operation>,
) -> Result<Json<Value>, ApiError> {
    let cfg = cloud::active_account(&st)?;
    profiles::checked(&st.db.lock().unwrap(), &cfg)?;
    let body = serde_json::to_value(action)?;
    let (status, value) = cloud::session_json(&st, reqwest::Method::POST, &cfg, PATH, Some(&body))
        .await
        .map_err(ApiError::bad)?;
    match status {
        200 => (),
        404 => return Err(ApiError::bad("服务器尚未支持设备管理，请稍后重试。")),
        409 => return Err(stale()),
        _ => return Err(cloud::remote_err(status, &value)),
    }
    profiles::checked(&st.db.lock().unwrap(), &cfg)?;
    if !value["devices"].as_array().is_some_and(|items| {
        items
            .iter()
            .any(|d| d["current"] == true && d["device_id"].as_i64() == cfg.device_id)
    }) {
        return Err(ApiError::conflict("本机登录状态已变化，请刷新账号信息。"));
    }
    Ok(Json(value))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::devices;
    use axum::http::StatusCode;

    fn database() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("PRAGMA foreign_keys=ON;").unwrap();
        devices::init(&db).unwrap();
        db.execute_batch(
            "INSERT INTO cloud_accounts(id,username,name_key,password_hash,created)
             VALUES (1,'甲','a','unused',1),(2,'乙','b','unused',1);",
        )
        .unwrap();
        db
    }

    #[test]
    fn names_are_normalized_and_requests_are_scoped_to_the_session() {
        assert_eq!(nickname("  Cafe\u{301}  ").unwrap(), "Café");
        assert_eq!(nickname("　 ").unwrap(), "");
        assert!(nickname(&"📱".repeat(24)).is_ok());
        for name in ["A\nB", "A\u{202e}B", "A\u{200b}B", &"甲".repeat(25)] {
            assert!(nickname(name).is_err());
        }
        for body in [
            json!({"action":"list","account_id":2}),
            json!({"action":"revoke","device_id":8,"account_id":2}),
            json!({"action":"rename","device_id":8,"name":"甲","token":"unused"}),
            json!({"action":"delete","device_id":8}),
        ] {
            assert!(serde_json::from_value::<Operation>(body).is_err());
        }
    }

    #[test]
    fn legacy_name_survives_upgrade_but_does_not_follow_the_token_or_another_user() {
        let mut db = database();
        let tx = db.transaction().unwrap();
        let hash = [8u8; 32];
        let old = accounts::session(&tx, 1, "Android", None).unwrap().0;
        rename(&tx, 1, old, "教室平板").unwrap();
        sessions::upgrade_android(&tx, Device(old, 1), "Android Tablet", &hash).unwrap();
        let new = accounts::session(&tx, 1, "Android Tablet", Some(&hash))
            .unwrap()
            .0;
        let other = accounts::session(&tx, 2, "Android Tablet", Some(&hash))
            .unwrap()
            .0;
        let action = Operation::List {};
        let rows = apply(&tx, Device(new, 1), &action).unwrap();
        assert_eq!(rows["devices"][0]["name"], "教室平板");
        assert_eq!(rows["devices"][0]["platform"], "Android Tablet");
        assert_eq!(
            apply(&tx, Device(other, 2), &action).unwrap()["devices"][0]["name"],
            ""
        );
        assert_eq!(
            apply(&tx, Device(old, 1), &action).unwrap_err().status,
            StatusCode::UNAUTHORIZED
        );
        for target in [old, other] {
            assert_eq!(
                apply(
                    &tx,
                    Device(new, 1),
                    &Operation::Revoke { device_id: target }
                )
                .unwrap_err()
                .status,
                StatusCode::CONFLICT
            );
        }
        assert_eq!(
            apply(&tx, Device(new, 1), &Operation::Revoke { device_id: new })
                .unwrap_err()
                .status,
            StatusCode::BAD_REQUEST
        );
        assert!(sessions::check(&tx, Device(new, 1)).is_ok());
        assert!(sessions::check(&tx, Device(other, 2)).is_ok());
    }

    #[test]
    fn renaming_keeps_a_bounded_history_and_rolls_back_on_failure() {
        let mut db = database();
        let current = {
            let tx = db.transaction().unwrap();
            let id = accounts::session(&tx, 1, "Windows", Some(&[0u8; 32]))
                .unwrap()
                .0;
            rename(&tx, 1, id, "本机").unwrap();
            for index in 1..=20 {
                let target = accounts::session(&tx, 1, "Android", Some(&[index; 32]))
                    .unwrap()
                    .0;
                rename(&tx, 1, target, "临时手机").unwrap();
                apply(&tx, Device(id, 1), &Operation::Revoke { device_id: target }).unwrap();
            }
            // 刚退出的设备在下次修改名称前保留，活跃设备的名称始终不会被清除。
            rename(&tx, 1, id, "本机").unwrap();
            tx.commit().unwrap();
            id
        };
        let count = |db: &Connection| {
            db.query_row("SELECT count(*) FROM cloud_device_names", [], |r| {
                r.get::<_, i64>(0)
            })
            .unwrap()
        };
        assert_eq!(count(&db), INACTIVE_NAMES + 1);
        db.execute_batch(
            "CREATE TRIGGER reject_name BEFORE INSERT ON cloud_device_names
             BEGIN SELECT RAISE(ABORT,'test'); END;",
        )
        .unwrap();
        {
            let tx = db.transaction().unwrap();
            assert!(rename(&tx, 1, current, "书桌").is_err());
        }
        assert_eq!(
            apply(&db, Device(current, 1), &Operation::List {}).unwrap()["devices"][0]["name"],
            "本机"
        );
        db.execute("DELETE FROM cloud_accounts WHERE id=1", [])
            .unwrap();
        assert_eq!(count(&db), 0);
    }
}
