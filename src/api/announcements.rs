//! 只从内置站点读取公开公告。与个人题库连接、配对码和学习同步完全分开。
use super::{cloud, ApiError};
use axum::{extract::Query, Json};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

#[derive(Deserialize)]
pub(super) struct Since {
    after: Option<String>,
}

#[derive(Deserialize, Serialize)]
struct Message {
    id: i64,
    revision: i64,
    title: String,
    body: String,
    kind: String,
    pinned: bool,
    starts: i64,
    ends: i64,
}
#[derive(Deserialize, Serialize)]
struct Feed {
    server_time: i64,
    cursor: String,
    items: Vec<Message>,
}

fn valid_cursor(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit())
}
fn validate(v: Value) -> Option<Feed> {
    let f: Feed = serde_json::from_value(v).ok()?;
    if !valid_cursor(&f.cursor) || f.items.len() > 20 || f.server_time <= 0 {
        return None;
    }
    let mut seen = std::collections::HashSet::new();
    for m in &f.items {
        if m.id <= 0
            || m.revision <= 0
            || !seen.insert(m.id)
            || !matches!(
                m.kind.as_str(),
                "general" | "exam" | "maintenance" | "version"
            )
            || m.starts <= 0
            || m.starts > f.server_time
            || m.ends <= f.server_time
            || m.title.trim().is_empty()
            || m.title.chars().count() > 60
            || m.body.trim().is_empty()
            || m.body.chars().count() > 2000
        {
            return None;
        }
    }
    Some(f)
}
pub(super) async fn inbox(Query(since): Query<Since>) -> Result<Json<Value>, ApiError> {
    let mut path = "/api/cloud/notices".to_string();
    if let Some(cursor) = &since.after {
        if !valid_cursor(cursor) {
            return Err(ApiError::bad("公告游标无效。"));
        }
        path.push_str("?after=");
        path.push_str(cursor);
    }
    let fail = || ApiError::bad("暂时无法获取公告，请联网后重试。");
    let (status, data) =
        cloud::remote_json(reqwest::Method::GET, &cloud::default_server(), &path, None)
            .await
            .map_err(|_| fail())?;
    if status != 200 {
        return Err(fail());
    }
    if since.after.is_some() && data["quiet"] == true {
        return Ok(Json(
            json!({"quiet":true,"retry":data["retry"].as_u64().unwrap_or(8).clamp(1,180)}),
        ));
    }
    Ok(Json(json!(validate(data).ok_or_else(fail)?)))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn public_notice_contract() {
        let mut good = json!({"server_time":8001,"cursor":"b".repeat(64),"items":[{"id":1,"title":"维护","body":"测试",
            "kind":"maintenance","revision":2,"starts":8000,"ends":9010,"pinned":true,"private":"internal"}]});
        let filtered = json!(validate(good.clone()).unwrap());
        assert!(filtered["items"][0].get("private").is_none());
        for (k, error) in [
            ("kind", json!("html")),
            ("ends", json!(8001)),
            ("starts", json!(9010)),
            ("revision", json!(0)),
            ("body", json!("")),
            ("title", json!("测".repeat(61))),
        ] {
            let mut v = good.clone();
            v["items"][0][k] = error;
            assert!(validate(v).is_none());
        }
        let same = good["items"][0].clone();
        good["items"].as_array_mut().unwrap().push(same);
        assert!(validate(good).is_none());
        assert!(!valid_cursor(&format!("{}&extra=1", "1".repeat(56))));
    }
}
