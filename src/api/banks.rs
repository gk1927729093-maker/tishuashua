//! 题库与题目相关接口

use super::{pct, split_knowledge, ApiError, AppState};
use crate::db::{self, Q_SELECT};
use crate::models::OptionItem;
use crate::question::{fingerprint, normalize_answer, normalize_qtype};
use axum::extract::{Path, Query, State};
use axum::Json;
use rusqlite::{params, OptionalExtension};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;

#[derive(Deserialize)]
pub struct BankInput {
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub color: Option<String>,
}

fn bank_exists(conn: &rusqlite::Connection, id: i64) -> Result<bool, ApiError> {
    let exists: Option<i64> = conn
        .query_row("SELECT 1 FROM available_banks WHERE id = ?1", params![id], |r| r.get(0))
        .optional()?;
    Ok(exists.is_some())
}

/// 分享码和私人云下载会产生无需登录的独立副本，不能用来转发广场题库。
pub(super) fn check_redistribution(source: &str) -> Result<(), ApiError> {
    if source == "plaza" {
        return Err(ApiError {
            status: axum::http::StatusCode::FORBIDDEN,
            message: "广场题库不支持生成分享码或再次上传，请登录后从题库广场下载。".into(),
        });
    }
    Ok(())
}

/// GET /api/banks
pub async fn list(State(st): State<AppState>) -> Result<Json<Value>, ApiError> {
    let conn = st.db.lock().unwrap();
    let mut stmt = conn.prepare(
        "SELECT b.id, b.name, b.description, b.color, b.source, b.share_code, b.created_at, b.updated_at,
           (SELECT COUNT(*) FROM available_questions q WHERE q.bank_id = b.id),
           (SELECT COUNT(DISTINCT r.question_id) FROM visible_answers r WHERE r.bank_id = b.id),
           (SELECT COUNT(*) FROM visible_answers r WHERE r.bank_id = b.id),
           (SELECT COALESCE(SUM(r.is_correct), 0) FROM visible_answers r WHERE r.bank_id = b.id),
           (SELECT COUNT(*) FROM visible_wrongs w WHERE w.bank_id = b.id AND w.status = 'active')
         FROM available_banks b ORDER BY b.updated_at DESC, b.id DESC",
    )?;
    let rows = stmt.query_map([], |r| {
        let qcount: i64 = r.get(8)?;
        let done: i64 = r.get(9)?;
        let attempts: i64 = r.get(10)?;
        let corrects: i64 = r.get(11)?;
        let wrong_active: i64 = r.get(12)?;
        let accuracy = pct(corrects, attempts);
        Ok(json!({
            "id": r.get::<_, i64>(0)?,
            "name": r.get::<_, String>(1)?,
            "description": r.get::<_, String>(2)?,
            "color": r.get::<_, String>(3)?,
            "source": r.get::<_, String>(4)?,
            "share_code": r.get::<_, Option<String>>(5)?,
            "created_at": r.get::<_, String>(6)?,
            "updated_at": r.get::<_, String>(7)?,
            "question_count": qcount,
            "done_count": done,
            "attempts": attempts,
            "accuracy": accuracy,
            "wrong_active": wrong_active,
            "progress": if qcount > 0 { (done as f64 * 100.0 / qcount as f64).round() } else { 0.0 },
        }))
    })?;
    let mut list: Vec<Value> = rows.collect::<rusqlite::Result<Vec<_>>>()?;
    super::night::counts(&conn, &mut list)?;
    Ok(Json(json!({ "banks": list })))
}

/// POST /api/banks
pub async fn create(State(st): State<AppState>, Json(input): Json<BankInput>) -> Result<Json<Value>, ApiError> {
    let name = input.name.trim().to_string();
    if name.is_empty() {
        return Err(ApiError::bad("题库名称不能为空"));
    }
    if name.chars().count() > 40 {
        return Err(ApiError::bad("题库名称不要超过 40 个字"));
    }
    let conn = st.db.lock().unwrap();
    conn.execute(
        "INSERT INTO banks (name, description, color, source, created_at, updated_at)
         VALUES (?1, ?2, ?3, 'manual', datetime('now','localtime'), datetime('now','localtime'))",
        params![name, input.description.trim(), input.color.unwrap_or_else(|| "blue".into())],
    )?;
    let id = conn.last_insert_rowid();
    Ok(Json(json!({ "id": id, "name": name })))
}

/// GET /api/banks/{id}
pub async fn detail(State(st): State<AppState>, Path(id): Path<i64>) -> Result<Json<Value>, ApiError> {
    let conn = st.db.lock().unwrap();
    let bank = conn
        .query_row(
            "SELECT id, name, description, color, source, share_code, created_at, updated_at FROM available_banks WHERE id = ?1",
            params![id],
            |r| {
                Ok(json!({
                    "id": r.get::<_, i64>(0)?,
                    "name": r.get::<_, String>(1)?,
                    "description": r.get::<_, String>(2)?,
                    "color": r.get::<_, String>(3)?,
                    "source": r.get::<_, String>(4)?,
                    "share_code": r.get::<_, Option<String>>(5)?,
                    "created_at": r.get::<_, String>(6)?,
                    "updated_at": r.get::<_, String>(7)?,
                }))
            },
        )
        .optional()?
        .ok_or_else(|| ApiError::not_found("题库不存在"))?;

    // 每题只读一次统计字段。按题号先聚合作答，不加载材料、选项和长笔记。
    let mut rows = conn.prepare_cached(
        "SELECT q.qtype,q.chapter,q.knowledge,w.status,coalesce(a.n,0),coalesce(a.ok,0)
         FROM available_questions q LEFT JOIN wrong_questions w ON w.question_id=q.id
         LEFT JOIN (SELECT question_id,count(*) n,sum(is_correct) ok FROM learning_answers
                    WHERE bank_id=?1 GROUP BY question_id) a ON a.question_id=q.id
         WHERE q.bank_id=?1 ORDER BY q.sort_index,q.id")?;
    let mut iter = rows.query([id])?;
    let (mut total,mut done,mut attempts,mut corrects)=(0i64,0i64,0i64,0i64);
    let (mut wrong_active,mut wrong_mastered)=(0i64,0i64);
    let mut groups = HashMap::new();
    let mut kinds = HashMap::new();
    let mut topics = HashMap::new();
    while let Some(r)=iter.next()? {
        let (n,ok):(i64,i64)=(r.get(4)?,r.get(5)?);
        let status:Option<String>=r.get(3)?;
        let wrong = i64::from(status.as_deref()==Some("active"));
        total+=1;
        done+=i64::from(n>0);
        attempts+=n;
        corrects+=ok;
        wrong_active+=wrong;
        wrong_mastered+=i64::from(status.as_deref()==Some("mastered"));
        let chapter:String=r.get(1)?;
        if !chapter.is_empty() { groups.entry(chapter).or_insert((total,0)).1+=1; }
        kinds.entry(r.get::<_,String>(0)?).or_insert((total,0)).1+=1;
        for name in split_knowledge(&r.get::<_,String>(2)?) {
            let counts=topics.entry(name).or_insert((total,0,0,0,0));
            counts.1+=1;
            counts.2+=wrong;
            counts.3+=n;
            counts.4+=ok;
        }
    }
    let ordered=|map:HashMap<String,(i64,i64)>|{
        let mut entries:Vec<_>=map.into_iter().collect();
        entries.sort_unstable_by_key(|(_,v)|v.0);
        entries.into_iter().map(|(key,(_,n))|(key,n))
    };
    let types:Vec<Value>=ordered(kinds).map(|(key,n)|
        json!({"qtype":key,"label":crate::models::type_label(&key),"count":n})).collect();
    let chapters:Vec<Value>=ordered(groups).map(|(key,n)|json!({"name":key,"total":n})).collect();
    let mut by_topic:Vec<_>=topics.into_iter().collect();
    by_topic.sort_by_key(|(_,v)|v.0);
    let mut knowledge:Vec<Value>=by_topic.into_iter().map(|(name,(_,total,wrong,n,ok))|
        json!({"name":name,"total":total,"wrong":wrong,"attempts":n,"accuracy":pct(ok,n)})).collect();
    knowledge.sort_by(|a, b| {
        let (aa, ba) = (a["attempts"].as_i64().unwrap_or(0), b["attempts"].as_i64().unwrap_or(0));
        match (aa > 0, ba > 0) {
            (true, true) => a["accuracy"]
                .as_f64()
                .unwrap_or(0.0)
                .partial_cmp(&b["accuracy"].as_f64().unwrap_or(0.0))
                .unwrap_or(std::cmp::Ordering::Equal)
                .then(b["wrong"].as_i64().unwrap_or(0).cmp(&a["wrong"].as_i64().unwrap_or(0))),
            (true, false) => std::cmp::Ordering::Less,
            (false, true) => std::cmp::Ordering::Greater,
            _ => b["total"].as_i64().unwrap_or(0).cmp(&a["total"].as_i64().unwrap_or(0)),
        }
    });

    Ok(Json(json!({
        "bank": bank,
        "stats": {
            "total": total,
            "done": done,
            "attempts": attempts,
            "accuracy": pct(corrects, attempts),
            "wrong_active": wrong_active,
            "wrong_mastered": wrong_mastered,
        },
        "types": types,
        "chapters": chapters,
        "knowledge": knowledge,
    })))
}

/// PATCH /api/banks/{id}
pub async fn update(
    State(st): State<AppState>,
    Path(id): Path<i64>,
    Json(input): Json<BankInput>,
) -> Result<Json<Value>, ApiError> {
    let name = input.name.trim().to_string();
    if name.is_empty() {
        return Err(ApiError::bad("题库名称不能为空"));
    }
    let conn = st.db.lock().unwrap();
    if !bank_exists(&conn, id)? {
        return Err(ApiError::not_found("题库不存在"));
    }
    if let Some(color) = input.color {
        conn.execute(
            "UPDATE banks SET name = ?1, description = ?2, color = ?3, updated_at = datetime('now','localtime') WHERE id = ?4",
            params![name, input.description.trim(), color, id],
        )?;
    } else {
        conn.execute(
            "UPDATE banks SET name = ?1, description = ?2, updated_at = datetime('now','localtime') WHERE id = ?3",
            params![name, input.description.trim(), id],
        )?;
    }
    Ok(Json(json!({ "ok": true })))
}

#[derive(Deserialize)]
pub struct QListQuery {
    pub status: Option<String>,
    pub knowledge: Option<String>,
    pub chapter: Option<String>,
    pub qtype: Option<String>,
    pub q: Option<String>,
    pub limit: Option<usize>,
    pub offset: Option<usize>,
}

/// GET /api/banks/{id}/questions?status=all|wrong|mastered|bookmarked|unanswered|noted
pub async fn questions(
    State(st): State<AppState>,
    Path(id): Path<i64>,
    Query(query): Query<QListQuery>,
) -> Result<Json<Value>, ApiError> {
    let conn = st.db.lock().unwrap();
    if !bank_exists(&conn, id)? {
        return Err(ApiError::not_found("题库不存在"));
    }
    let filter=match query.status.as_deref(){
        Some("wrong") => " AND w.status='active'",
        Some("mastered") => " AND w.status='mastered'",
        Some("bookmarked") => " AND q.bookmarked<>0",
        Some("unanswered") => " AND NOT EXISTS(SELECT 1 FROM learning_answers a WHERE a.question_id=q.id)",
        Some("noted") => " AND TRIM(q.note)<>''",
        _ => "",
    };
    let kw=query.q.unwrap_or_default().trim().to_lowercase();
    let knowledge=query.knowledge.unwrap_or_default();
    let chapter=query.chapter.unwrap_or_default();
    let kind=query.qtype.unwrap_or_default();
    let offset=query.offset.unwrap_or(0).min(i64::MAX as usize) as i64;
    let limit=query.limit.unwrap_or(100).min(500);
    let scope=format!(" WHERE q.bank_id=?1 AND (?2='' OR q.chapter=?2) AND (?3='' OR q.qtype=?3){filter}");
    let sql=format!("{Q_SELECT}{scope} ORDER BY q.sort_index,q.id");
    let mut items=Vec::new();
    let mut total=0i64;
    if kw.is_empty() && knowledge.is_empty(){
        total=conn.prepare_cached(&format!("SELECT count(*) FROM available_questions q LEFT JOIN wrong_questions w ON w.question_id=q.id{scope}"))?
            .query_row(params![id,chapter,kind],|r|r.get(0))?;
        let mut stmt=conn.prepare_cached(&format!("{sql} LIMIT ?4 OFFSET ?5"))?;
        for row in stmt.query_map(params![id,chapter,kind,limit as i64,offset], db::map_q)? {
            items.push(row?.to_full());
        }
    }else{
        // Unicode 搜索与多知识点匹配沿用原规则，流式读取，仅缓存当前页。
        let mut stmt=conn.prepare_cached(&sql)?;
        for row in stmt.query_map(params![id,chapter,kind],db::map_q)? {
            let q=row?;
            if !knowledge.is_empty()&&!split_knowledge(&q.knowledge).contains(&knowledge){continue;}
            if !kw.is_empty() && ![&q.stem,&q.knowledge,&q.chapter,&q.note,&q.explanation,&q.tags,&q.answer]
                    .iter().any(|v|v.to_lowercase().contains(&kw))
                && !q.options.iter().any(|opt|opt.text.to_lowercase().contains(&kw)){continue;}
            if total>=offset && items.len()<limit {items.push(q.to_full());}
            total+=1;
        }
    }
    Ok(Json(json!({ "total": total, "items": items })))
}

#[derive(Deserialize)]
pub struct NewQuestion {
    pub qtype: String,
    pub stem: String,
    #[serde(default,alias="material")]
    pub passage: String,
    #[serde(default)]
    pub options: Vec<OptionItem>,
    #[serde(default)]
    pub answer: String,
    #[serde(default)]
    pub explanation: String,
    #[serde(default)]
    pub chapter: String,
    #[serde(default)]
    pub knowledge: String,
    #[serde(default)]
    pub difficulty: Option<i64>,
}

/// POST /api/banks/{id}/questions —— 手动添加一道题
pub async fn add_question(
    State(st): State<AppState>,
    Path(id): Path<i64>,
    Json(q): Json<NewQuestion>,
) -> Result<Json<Value>, ApiError> {
    let qt = normalize_qtype(&q.qtype).ok_or_else(|| ApiError::bad("题型无法识别，请重新选择。"))?;
    let stem = crate::english::pack(qt,&q.passage,&q.stem);
    if stem.is_empty() {
        return Err(ApiError::bad("题干不能为空"));
    }
    let mut options: Vec<OptionItem> = q
        .options
        .into_iter()
        .filter(|o| !o.text.trim().is_empty())
        .map(|o| OptionItem { key: o.key.trim().to_uppercase(), text: o.text.trim().to_string() })
        .collect();
    options.sort_by(|a, b| a.key.cmp(&b.key));
    if qt == "judge" {
        options.clear();
    }
    if (qt == "single" || qt == "multiple") && options.len() < 2 {
        return Err(ApiError::bad("选择题至少需要 2 个选项"));
    }
    let answer = normalize_answer(qt, &q.answer, &options).map_err(ApiError::bad)?;
    crate::english::validate(qt,&stem,&options,&answer).map_err(ApiError::bad)?;
    let fp = fingerprint(qt, &stem, &options, &answer);
    let diff = q.difficulty.unwrap_or(3).clamp(1, 5);

    let conn = st.db.lock().unwrap();
    if !bank_exists(&conn, id)? {
        return Err(ApiError::not_found("题库不存在"));
    }
    let exists: Option<i64> = conn
        .query_row(
            "SELECT id FROM questions WHERE bank_id = ?1 AND fingerprint = ?2 LIMIT 1",
            params![id, fp],
            |r| r.get(0),
        )
        .optional()?;
    if let Some(qid) = exists {
        if conn.prepare_cached("SELECT 1 FROM visible_question_trash WHERE qid=?1")?.exists([qid])? {
            return Err(ApiError::conflict("这道题已在单题回收站，请在题库设置中恢复。"));
        }
        return Err(ApiError::conflict("题库中已经有相同的题目"));
    }
    let options_json = serde_json::to_string(&options)?;
    conn.execute(
        "INSERT INTO questions (bank_id, qtype, stem, options, answer, explanation, chapter, knowledge, difficulty, tags, source, fingerprint, sort_index, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, '', '手动添加', ?10,
           COALESCE((SELECT MAX(sort_index) + 1 FROM questions WHERE bank_id = ?1), 0), datetime('now','localtime'))",
        params![
            id,
            qt,
            stem,
            options_json,
            answer,
            q.explanation.trim(),
            q.chapter.trim(),
            q.knowledge.trim(),
            diff,
            fp
        ],
    )?;
    let qid = conn.last_insert_rowid();
    conn.execute("UPDATE banks SET updated_at = datetime('now','localtime') WHERE id = ?1", params![id])?;
    let row = db::get_q(&conn, qid)?.ok_or_else(|| ApiError::internal("读取题目失败"))?;
    Ok(Json(json!({ "question": row.to_full() })))
}

/// GET /api/questions/{id} —— 完整题目（含答案与解析）
pub async fn question_detail(State(st): State<AppState>, Path(id): Path<i64>) -> Result<Json<Value>, ApiError> {
    let conn = st.db.lock().unwrap();
    let q = db::get_q(&conn, id)?.ok_or_else(|| ApiError::not_found("题目不存在"))?;
    Ok(Json(json!({ "question": q.to_full() })))
}

#[derive(Deserialize)]
pub struct PatchQuestion {
    pub bookmarked: Option<bool>,
    pub note: Option<String>,
    // ---- 手动修正题目内容（都可选；只改传了的字段）----
    pub qtype: Option<String>,
    pub stem: Option<String>,
    #[serde(default,alias="material")]
    pub passage: Option<String>,
    pub options: Option<Vec<OptionItem>>,
    pub answer: Option<String>,
    pub explanation: Option<String>,
    pub chapter: Option<String>,
    pub knowledge: Option<String>,
    pub difficulty: Option<i64>,
    pub tags: Option<String>,
}

/// PATCH /api/questions/{id} —— 收藏 / 笔记 / 手动修正题目内容
///
/// 传了任一题目内容字段（qtype / stem / options / answer / explanation / chapter / knowledge / difficulty / tags）
/// 就按与「手动添加」相同的规则重新校验、归一化，更新题目和去重指纹；与题库里其它题重复时拒绝。
pub async fn patch_question(
    State(st): State<AppState>,
    Path(id): Path<i64>,
    Json(p): Json<PatchQuestion>,
) -> Result<Json<Value>, ApiError> {
    let conn = st.db.lock().unwrap();
    let q = db::get_q(&conn, id)?.ok_or_else(|| ApiError::not_found("题目不存在"))?;
    let tx=conn.unchecked_transaction()?;
    let note_changed=p.note.is_some();
    if let Some(b) = p.bookmarked {
        conn.execute(
            "UPDATE questions SET bookmarked = ?1 WHERE id = ?2",
            params![if b { 1 } else { 0 }, id],
        )?;
    }
    if let Some(n) = p.note {
        let note = if n.chars().count() > 2000 { n.chars().take(2000).collect::<String>() } else { n };
        conn.execute("UPDATE questions SET note = ?1 WHERE id = ?2", params![note.trim(), id])?;
    }

    let edit_content = p.qtype.is_some()
        || p.stem.is_some() || p.passage.is_some()
        || p.options.is_some()
        || p.answer.is_some()
        || p.explanation.is_some()
        || p.chapter.is_some()
        || p.knowledge.is_some()
        || p.difficulty.is_some()
        || p.tags.is_some();
    if edit_content {
        let qt_raw = p.qtype.clone().unwrap_or_else(|| q.qtype.clone());
        let qt = normalize_qtype(&qt_raw).ok_or_else(|| ApiError::bad("题型无法识别，请重新选择。"))?;
        let (article,original)=crate::english::split(&q.qtype,&q.stem);
        let stem=crate::english::pack(qt,p.passage.as_deref().unwrap_or(article),p.stem.as_deref().unwrap_or(original));
        if stem.is_empty() {
            return Err(ApiError::bad("题干不能为空"));
        }
        let mut options: Vec<OptionItem> = p
            .options
            .clone()
            .unwrap_or_else(|| q.options.clone())
            .into_iter()
            .filter(|o| !o.text.trim().is_empty())
            .map(|o| OptionItem { key: o.key.trim().to_uppercase(), text: o.text.trim().to_string() })
            .collect();
        options.sort_by(|a, b| a.key.cmp(&b.key));
        if matches!(qt,"single"|"multiple"){ options.dedup_by(|a, b| a.key == b.key); }
        if qt == "judge" {
            options.clear();
        }
        if (qt == "single" || qt == "multiple") && options.len() < 2 {
            return Err(ApiError::bad("选择题至少需要 2 个选项"));
        }
        let raw_answer = p.answer.clone().unwrap_or_else(|| q.answer.clone());
        let answer = normalize_answer(qt, &raw_answer, &options).map_err(ApiError::bad)?;
        let explanation = p.explanation.clone().unwrap_or_else(|| q.explanation.clone()).trim().to_string();
        let chapter = p.chapter.clone().unwrap_or_else(|| q.chapter.clone()).trim().to_string();
        let knowledge = p.knowledge.clone().unwrap_or_else(|| q.knowledge.clone()).trim().to_string();
        let tags = p.tags.clone().unwrap_or_else(|| q.tags.clone()).trim().to_string();
        let difficulty = p.difficulty.unwrap_or(q.difficulty).clamp(1, 5);
        crate::english::validate(qt,&stem,&options,&answer).map_err(ApiError::bad)?;
        let fp = fingerprint(qt, &stem, &options, &answer);
        let dup: Option<i64> = conn
            .query_row(
                "SELECT id FROM questions WHERE bank_id = ?1 AND fingerprint = ?2 AND id <> ?3 LIMIT 1",
                params![q.bank_id, fp, id],
                |r| r.get(0),
            )
            .optional()?;
        if dup.is_some() {
            return Err(ApiError::conflict("题库中已经有相同的题目"));
        }
        let options_json = serde_json::to_string(&options)?;
        conn.execute(
            "UPDATE questions SET qtype = ?1, stem = ?2, options = ?3, answer = ?4, explanation = ?5,
               chapter = ?6, knowledge = ?7, difficulty = ?8, tags = ?9, fingerprint = ?10
             WHERE id = ?11",
            params![qt, stem, options_json, answer, explanation, chapter, knowledge, difficulty, tags, fp, id],
        )?;
        conn.execute("UPDATE banks SET updated_at = datetime('now','localtime') WHERE id = ?1", params![q.bank_id])?;
    }
    let row = db::get_q(&conn, id)?.ok_or_else(|| ApiError::not_found("题目不存在"))?;
    super::learning::marks(&tx,id,p.bookmarked,if note_changed{Some(row.note.clone())}else{None})?;
    tx.commit()?;
    Ok(Json(json!({ "question": row.to_full() })))
}

/// DELETE /api/questions/{id} 只隐藏当前学习空间的题目，保留原题、学习记录和云端槽位。
pub async fn delete_question(State(st): State<AppState>, Path(id): Path<i64>) -> Result<Json<Value>, ApiError> {
    let conn = st.db.lock().unwrap();
    let tx = conn.unchecked_transaction()?;
    let bank:i64 = tx.query_row("SELECT bank_id FROM available_questions WHERE id=?1", [id], |r| r.get(0))
        .optional()?.ok_or_else(|| ApiError::not_found("题目不存在"))?;
    if tx.prepare_cached("SELECT 1 FROM exams WHERE bank_id=?1 AND status='ongoing'
        AND datetime(started_at,'+'||duration_sec||' seconds')>datetime('now','localtime')
        AND EXISTS(SELECT 1 FROM json_each(CASE WHEN json_valid(question_ids) THEN question_ids ELSE '[]' END)
                   WHERE value=?2) LIMIT 1")?.exists(params![bank,id])? {
        return Err(ApiError::conflict("这道题正在考试中使用，请交卷后再移入回收站。"));
    }
    tx.execute("INSERT INTO question_trash SELECT uid,?1,datetime('now','localtime') FROM study_current", [id])?;
    tx.commit()?;
    Ok(Json(json!({ "ok": true })))
}
