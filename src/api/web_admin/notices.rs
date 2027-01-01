//! 公告只含站主主动发布的普通文本。公开通道不接收身份信息，也不向客户端返回草稿或日志。
use super::*;
use axum::extract::Query;
use std::time::Duration;
use tokio::sync::{Notify, Semaphore};

static CHANGED: Notify = Notify::const_new();
static LISTENERS: Semaphore = Semaphore::const_new(150);
const MAX_ONLINE: i64 = 20;

pub(super) fn init(db: &Connection) -> rusqlite::Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS web_notices(
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        title TEXT NOT NULL,body TEXT NOT NULL,kind TEXT NOT NULL,
        pinned INTEGER NOT NULL DEFAULT 0,
        starts INTEGER NOT NULL,ends INTEGER NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('draft','published','withdrawn','archived')),
        revision INTEGER NOT NULL DEFAULT 1,updated INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER)));
        CREATE INDEX IF NOT EXISTS web_notice_active ON web_notices(status,starts,ends);",
    )
}
fn now(db: &Connection) -> rusqlite::Result<i64> {
    db.query_row("SELECT unixepoch()", [], |r| r.get(0))
}
fn status(raw: &str, start: i64, end: i64, clock: i64) -> &str {
    if raw != "published" {
        raw
    } else if end <= clock {
        "expired"
    } else if start > clock {
        "scheduled"
    } else {
        "live"
    }
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Edit {
    #[serde(default)]
    id: i64,
    #[serde(default)]
    revision: i64,
    title: String,
    body: String,
    kind: String,
    pinned: bool,
    starts: i64,
    ends: i64,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Target {
    id: i64,
    revision: i64,
}
fn text_ok(s: &str, n: usize, lines: bool) -> bool {
    !s.is_empty()
        && s.chars().count() <= n
        && !s.chars().any(|ch| {
            (ch.is_control() && !(lines && ch == '\n'))
                || matches!(ch,'\u{202A}'..='\u{202E}'|'\u{2066}'..='\u{2069}')
        })
}
fn validate_window(start: i64, end: i64, clock: i64) -> Result<()> {
    if start < 0
        || start > clock + 366 * 86400
        || end <= clock.max(start)
        || end > clock + 730 * 86400
    {
        return Err(ApiError::bad(
            "开始时间须在一年内，结束时间须晚于开始时间和当前时间，且不超过两年。",
        ));
    }
    Ok(())
}
#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct Filter {
    page: i64,
    query: String,
    filter: String,
}
fn list(db: &Connection, v: Filter) -> Result<Value> {
    let clock = now(db)?;
    let (filter, query, page) = (v.filter, v.query.trim().to_lowercase(), v.page.max(1));
    if !matches!(
        filter.as_str(),
        "" | "draft" | "scheduled" | "live" | "expired" | "withdrawn" | "archived"
    ) || query.chars().count() > 80
        || page > 1_000_000
    {
        return Err(bad());
    }
    let mut q = db.prepare(
        "SELECT id,title,body,kind,pinned,starts,ends,status,revision,updated
        FROM web_notices WHERE (?1='archived' OR status<>'archived')
        ORDER BY CASE WHEN status='published' AND ends>?2 AND starts<=?2 THEN 0
          WHEN status='published' AND starts>?2 THEN 1 WHEN status='draft' THEN 2 ELSE 3 END,
          updated DESC,id DESC",
    )?;
    let mut rows = q.query(params![filter, clock])?;
    let mut items = Vec::new();
    let (mut total, mut live, mut drafts, mut scheduled) = (0i64, 0, 0, 0);
    while let Some(row) = rows.next()? {
        let (start, end) = (row.get(5)?, row.get(6)?);
        let raw = row.get::<_, String>(7)?;
        let state = status(&raw, start, end, clock);
        match state {
            "live" => live += 1,
            "scheduled" => scheduled += 1,
            "draft" => drafts += 1,
            _ => {}
        }
        if !filter.is_empty() && filter != state {
            continue;
        }
        let title = row.get::<_, String>(1)?;
        let body = row.get::<_, String>(2)?;
        if !query.is_empty()
            && !title.to_lowercase().contains(&query)
            && !body.to_lowercase().contains(&query)
        {
            continue;
        }
        total += 1;
        if total <= (page - 1) * 12 || total > page * 12 {
            continue;
        }
        items.push(json!({"id":row.get::<_,i64>(0)?,"title":title,"body":body,
            "kind":row.get::<_,String>(3)?,"pinned":row.get::<_,bool>(4)?,"starts":start,"ends":end,
            "status":state,"revision":row.get::<_,i64>(8)?,"updated":row.get::<_,i64>(9)?}));
    }
    Ok(
        json!({"items":items,"total":total,"pages":((total+11)/12).max(1),"page":page,"live":live,
              "scheduled":scheduled,"drafts":drafts,"server_time":clock}),
    )
}

fn save(db: &Connection, user: &Viewer, v: Edit) -> Result<Value> {
    let clock = now(db)?;
    let title = v.title.trim();
    let body = v.body.replace("\r\n", "\n");
    let body = body.trim();
    if !text_ok(title, 60, false)
        || !text_ok(body, 2000, true)
        || !matches!(
            v.kind.as_str(),
            "general" | "exam" | "maintenance" | "version"
        )
    {
        return Err(ApiError::bad(
            "请检查公告分类、标题和正文。标题最多 60 字，正文最多 2000 字。",
        ));
    }
    validate_window(v.starts, v.ends, clock)?;
    let id = if v.id == 0 && v.revision == 0 {
        db.execute("INSERT INTO web_notices(title,body,kind,pinned,starts,ends,status) VALUES(?1,?2,?3,?4,?5,?6,'draft')",
                   params![title,body,v.kind,v.pinned,v.starts,v.ends])?;
        db.last_insert_rowid()
    } else {
        if db.execute("UPDATE web_notices SET title=?1,body=?2,kind=?3,pinned=?4,starts=?5,ends=?6,revision=revision+1,
            updated=unixepoch() WHERE id=?7 AND revision=?8 AND status='draft'",
            params![title,body,v.kind,v.pinned,v.starts,v.ends,v.id,v.revision])?!=1{return Err(stale())}
        v.id
    };
    audit(db, user.uid(), "notice-save", id, "")?;
    Ok(json!({"id":id,"revision":v.revision+1}))
}
fn change(db: &Connection, user: &Viewer, op: &str, v: Target) -> Result<Value> {
    let clock = now(db)?;
    let (raw, starts, ends): (String, i64, i64) = db
        .query_row(
            "SELECT status,starts,ends FROM web_notices WHERE id=?1 AND revision=?2",
            params![v.id, v.revision],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()?
        .ok_or_else(stale)?;
    let current = status(&raw, starts, ends, clock);
    let next = match (op, current) {
        ("notice-publish", "draft") => {
            validate_window(starts, ends, clock)?;
            if db.query_row(
                "SELECT count(*) FROM web_notices WHERE status='published' AND ends>?1",
                [clock],
                |r| r.get::<_, i64>(0),
            )? >= MAX_ONLINE
            {
                return Err(ApiError::bad("最多同时保留 20 条展示中或待发布的公告。"));
            }
            "published"
        }
        ("notice-withdraw", "live" | "scheduled") => "withdrawn",
        ("notice-archive", "draft" | "expired" | "withdrawn") => "archived",
        ("notice-restore", "archived" | "expired" | "withdrawn") => "draft",
        _ => return Err(stale()),
    };
    let start = if next == "published" {
        starts.max(clock)
    } else {
        starts
    };
    if db.execute("UPDATE web_notices SET status=?1,starts=?2,revision=revision+1,updated=?3 WHERE id=?4 AND revision=?5",
        params![next,start,clock,v.id,v.revision])?!=1{return Err(stale());}
    audit(
        db,
        user.uid(),
        op,
        v.id,
        if next == "published" && start > clock {
            "定时发布"
        } else {
            ""
        },
    )?;
    Ok(json!({"ok":true,"status":status(next,start,ends,clock),"revision":v.revision+1,"id":v.id}))
}
pub(super) async fn handle(
    st: &AppState,
    h: &HeaderMap,
    key: &str,
    op: &str,
    mut input: Value,
) -> Result<Value> {
    let sensitive = matches!(op, "notice-publish" | "notice-withdraw");
    let proof = if sensitive {
        let viewer = auth::viewer(&st.db.lock().unwrap(), key, false)?;
        viewer.require_owner()?;
        let pw = input
            .as_object_mut()
            .and_then(|v| v.remove("password"))
            .and_then(|v| v.as_str().map(str::to_string))
            .filter(|p| !p.is_empty())
            .ok_or_else(|| ApiError::bad("请验证站主密码。"))?;
        Some(accounts::authenticate(st, viewer.device, h, pw).await?)
    } else {
        None
    };
    let mut db = st.db.lock().unwrap();
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let user = auth::viewer(&tx, key, true)?;
    user.require_owner()?;
    if let Some(hash) = proof {
        if !tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM cloud_accounts WHERE id=?1 AND password_hash=?2)",
            params![user.uid(), hash],
            |r| r.get::<_, bool>(0),
        )? {
            return Err(expired());
        }
    }
    let data = match op {
        "notices" => list(&tx, read(input)?)?,
        "notice-save" => save(&tx, &user, read(input)?)?,
        "notice-publish" | "notice-withdraw" | "notice-archive" | "notice-restore" => {
            change(&tx, &user, op, read(input)?)?
        }
        _ => return Err(bad()),
    };
    tx.commit()?;
    if sensitive {
        CHANGED.notify_waiters();
    }
    Ok(data)
}

#[derive(Deserialize, Default)]
pub(super) struct Watch {
    after: Option<String>,
}
fn published(db: &Connection) -> rusqlite::Result<(Value, u64)> {
    let clock = now(db)?;
    // 最早的生效和到期时间均是等待边界，定时公告不依赖后台网页保持在线。
    let next: i64 = db.query_row(
        "SELECT coalesce(min(CASE WHEN starts>?1 THEN starts ELSE ends END),?1+25)
        FROM web_notices WHERE status='published' AND ends>?1",
        [clock],
        |r| r.get(0),
    )?;
    let mut stmt=db.prepare("SELECT id,title,body,kind,pinned,starts,ends,revision FROM web_notices
        WHERE status='published' AND starts<=?1 AND ends>?1 ORDER BY pinned DESC,starts DESC,id DESC LIMIT ?2")?;
    let mut digest = Sha256::new();
    let items=stmt.query_map(params![clock,MAX_ONLINE],|r|{
        let (id,rev)=(r.get::<_,i64>(0)?,r.get::<_,i64>(7)?);
        digest.update(id.to_le_bytes());digest.update(rev.to_le_bytes());
        Ok(json!({"id":id,"title":r.get::<_,String>(1)?,"body":r.get::<_,String>(2)?,"kind":r.get::<_,String>(3)?,
            "pinned":r.get::<_,bool>(4)?,"starts":r.get::<_,i64>(5)?,"ends":r.get::<_,i64>(6)?,"revision":rev}))
    })?.collect::<rusqlite::Result<Vec<_>>>()?;
    let cursor = format!("{:x}", digest.finalize());
    Ok((
        json!({"server_time":clock,"cursor":cursor,"items":items}),
        (next - clock).clamp(1, 25) as u64,
    ))
}

pub(super) async fn feed(
    State(st): State<AppState>,
    Query(q): Query<Watch>,
) -> Result<Json<Value>> {
    if q.after
        .as_ref()
        .is_some_and(|s| s.len() != 64 || !s.bytes().all(|b| b.is_ascii_hexdigit()))
    {
        return Err(bad());
    }
    let wake = CHANGED.notified();
    tokio::pin!(wake);
    wake.as_mut().enable();
    let (current, seconds) = published(&st.db.lock().unwrap())?;
    if q.after.is_none() || current["cursor"].as_str() != q.after.as_deref() {
        return Ok(Json(current));
    }
    let Ok(_guard) = LISTENERS.try_acquire() else {
        return Ok(Json(json!({"quiet":true,"retry":90})));
    };
    drop(current);
    let _ = tokio::time::timeout(Duration::from_secs(seconds), wake).await;
    let (fresh, _) = published(&st.db.lock().unwrap())?;
    Ok(Json(if fresh["cursor"].as_str() == q.after.as_deref() {
        json!({"quiet":true,"retry":2})
    } else {
        fresh
    }))
}
pub(super) async fn redirect() -> Redirect {
    Redirect::permanent(if auth::local() {
        "/notices/"
    } else {
        "/tishuashua/notices/"
    })
}
pub(super) async fn landing() -> Response {
    (
        [(header::CONTENT_TYPE, "text/html; charset=utf-8")],
        include_str!("../../../web-admin/bulletin.html"),
    )
        .into_response()
}
pub(super) async fn resource(Path(file): Path<String>) -> Response {
    match file.as_str() {
        "bulletin.css" => (
            [(header::CONTENT_TYPE, "text/css; charset=utf-8")],
            include_str!("../../../web-admin/bulletin.css"),
        )
            .into_response(),
        "bulletin.js" => (
            [(header::CONTENT_TYPE, "text/javascript; charset=utf-8")],
            include_str!("../../../web-admin/bulletin.js"),
        )
            .into_response(),
        "orbit.webp" => super::asset(Path(file)).await,
        _ => StatusCode::NOT_FOUND.into_response(),
    }
}
