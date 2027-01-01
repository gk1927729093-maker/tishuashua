//! 应用发布只对站主开放。上传文件和发布目录由独立低权限进程管理，Web 服务不给调用方执行命令或选择路径的能力。
use super::*;
use std::io::{Read, Write};
use std::time::Duration;

static SLOT: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(1);

pub(super) fn init(_db: &Connection) -> rusqlite::Result<()> {
    // 发布状态保存在发布助手的专用目录，站内只复用 web_audit。
    Ok(())
}

fn busy_error() -> ApiError {
    ApiError::conflict("发布中心正在处理其他请求，请稍后刷新核对。")
}

fn offline() -> ApiError {
    ApiError::conflict("暂时无法联系发布助手。若刚刚提交发布，请刷新核对线上状态。")
}

fn exchange(mut channel: impl Read + Write, op: &str, input: Value, key: &str) -> Result<Value> {
    let mut line =
        serde_json::to_vec(&json!({"op":op, "params":input, "key":key})).map_err(|_| bad())?;
    line.push(b'\n');
    if line.len() > 3 * 1024 * 1024 {
        return Err(bad());
    }
    channel.write_all(&line).map_err(|_| offline())?;
    let mut bytes = Vec::new();
    channel
        .take(256 * 1024)
        .read_to_end(&mut bytes)
        .map_err(|_| offline())?;
    if bytes.last() != Some(&b'\n') || bytes.len() >= 256 * 1024 {
        return Err(offline());
    }
    let mut reply: Value = serde_json::from_slice(&bytes).map_err(|_| offline())?;
    if reply["ok"].is_object() {
        return Ok(reply["ok"].take());
    }
    let text = reply["error"]
        .as_str()
        .filter(|s| !s.is_empty() && s.chars().count() < 256)
        .unwrap_or("发布请求未完成，请刷新核对。");
    Err(if reply["status"] == 400 {
        ApiError::bad(text)
    } else {
        ApiError::conflict(text)
    })
}

fn service(op: &str, input: Value) -> Result<Value> {
    let wait = Some(Duration::from_secs(31));
    if auth::local() {
        // 隔离验收只可访问回环测试进程，不能误接到本机的正式发布助手。
        let port = std::env::var("TSS_PUBLISH_TEST_PORT")
            .ok()
            .and_then(|v| v.parse::<u16>().ok())
            .filter(|p| *p != 0)
            .ok_or_else(offline)?;
        let key = std::env::var("TSS_PUBLISH_TEST_KEY")
            .ok()
            .filter(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))
            .ok_or_else(offline)?;
        let channel = std::net::TcpStream::connect_timeout(
            &std::net::SocketAddr::from(([127, 0, 0, 1], port)),
            Duration::from_secs(2),
        )
        .map_err(|_| offline())?;
        channel.set_read_timeout(wait).map_err(|_| offline())?;
        channel.set_write_timeout(wait).map_err(|_| offline())?;
        return exchange(channel, op, input, &key);
    }
    #[cfg(unix)]
    {
        let channel = std::os::unix::net::UnixStream::connect("/run/tss-publisher/publish.sock")
            .map_err(|_| offline())?;
        channel.set_read_timeout(wait).map_err(|_| offline())?;
        channel.set_write_timeout(wait).map_err(|_| offline())?;
        exchange(channel, op, input, "")
    }
    #[cfg(not(unix))]
    Err(offline())
}

fn require_auth(st: &AppState, key: &str, touch: bool) -> Result<Viewer> {
    let account = auth::viewer(&st.db.lock().unwrap(), key, touch)?;
    account.require_owner()?;
    Ok(account)
}

pub(super) async fn handle(
    st: &AppState,
    headers: &HeaderMap,
    key: &str,
    op: &str,
    mut input: Value,
) -> Result<Value> {
    let user = require_auth(st, key, false)?;
    let (label, require_password) = match op {
        "publisher" | "publisher-chunk" => ("", false),
        "publisher-start" => ("创建发布草稿", false),
        "publisher-check" => ("预检安装包", false),
        "publisher-discard" => ("丢弃发布草稿", false),
        "publisher-apply" => ("发布新版本", true),
        "publisher-rollout" => ("调整灰度发布", true),
        "publisher-policy" => ("更新公告与升级策略", true),
        _ => return Err(ApiError::not_found("未找到此项操作。")),
    };
    let permit = SLOT.try_acquire().map_err(|_| busy_error())?;
    if op != "publisher" && op != "publisher-chunk" {
        accounts::consume(format!("web-publish:{}", user.uid()), 40)?;
    }
    let password = input.as_object_mut().and_then(|v| v.remove("password"));
    let proof = if require_password {
        let value = password
            .and_then(|s| s.as_str().map(str::to_owned))
            .filter(|s| !s.is_empty())
            .ok_or_else(|| ApiError::bad("请填写站主密码。"))?;
        Some(accounts::authenticate(st, user.device, headers, value).await?)
    } else {
        if password.is_some() {
            return Err(bad());
        }
        None
    };
    // 把重新验证权限和发送指令放在一起。校验安装包期间不占用云数据库锁。
    let attempt = {
        let mut db = st.db.lock().unwrap();
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let current = auth::viewer(&tx, key, true)?;
        current.require_owner()?;
        if current.uid() != user.uid() || current.device.0 != user.device.0 {
            return Err(expired());
        }
        if let Some(hash) = proof {
            if !tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM cloud_accounts WHERE id=?1 AND password_hash=?2)",
                params![current.uid(), hash],
                |r| r.get::<_, bool>(0),
            )? {
                return Err(expired());
            }
        }
        let attempt = if require_password {
            audit(&tx, current.uid(), "publisher_attempt", 0, label)?;
            Some(tx.last_insert_rowid())
        } else {
            None
        };
        tx.commit()?;
        attempt
    };
    let action = op.to_owned();
    let result = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        service(&action, input)
    })
    .await
    .map_err(|_| offline())?;
    let response = match result {
        Ok(reply) => reply,
        Err(_) if op == "publisher" => {
            return Ok(json!({"available":false,"current":updates::web_manifest()?,
                "history":[], "draft":null, "rollout":null}));
        }
        Err(e) => return Err(e),
    };
    if !label.is_empty() {
        let target = response["code"].as_i64().unwrap_or(0);
        let summary = match response["percent"].as_i64() {
            Some(-1) => "结束灰度，保留已发布的安装包".to_owned(),
            Some(0) => "暂停灰度".to_owned(),
            Some(100) => "全量发布".to_owned(),
            Some(n) => format!("灰度发布 · {n}%"),
            None => match response["minimum"].as_i64() {
                Some(n) => format!("更新说明与策略 · 最低编号 {n}"),
                None => label.to_owned(),
            },
        };
        let db = st.db.lock().unwrap();
        if let Some(id) = attempt {
            db.execute(
                "UPDATE web_audit SET action='publisher',target=?1,summary=?2
                WHERE id=?3 AND actor=?4 AND action='publisher_attempt'",
                params![target, summary, id, user.uid()],
            )?;
        } else {
            audit(&db, user.uid(), "publisher", target, &summary)?;
        }
    }
    require_auth(st, key, false)?;
    Ok(response)
}
