//! 在线导入：题库分享码 / 链接 / 二维码

use super::{split_knowledge, ApiError, AppState};
use crate::db::{self, Q_SELECT};
use crate::models::{OptionItem, QRow};
use axum::extract::{Path, State};
use axum::Json;
use rand::seq::SliceRandom;
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use std::collections::HashSet;

const ALPHABET: &[u8] = b"ABCDEFGHJKMNPQRSTUVWXYZ23456789";

fn gen_code(conn: &Connection) -> Result<String, ApiError> {
    let mut rng = rand::thread_rng();
    for _ in 0..30 {
        let code: String = (0..6).map(|_| *ALPHABET.choose(&mut rng).unwrap() as char).collect();
        let exists: Option<i64> = conn
            .query_row("SELECT 1 FROM shares WHERE code = ?1", params![code], |r| r.get(0))
            .optional()?;
        if exists.is_none() {
            return Ok(code);
        }
    }
    Err(ApiError::internal("生成分享码失败，请重试"))
}

/// POST /api/banks/{id}/share —— 生成（或返回已有的）分享码
pub async fn create(State(st): State<AppState>, Path(bank_id): Path<i64>) -> Result<Json<Value>, ApiError> {
    let conn = st.db.lock().unwrap();
    let (existing, source): (Option<String>, String) = conn
        .query_row("SELECT share_code, source FROM available_banks WHERE id = ?1", params![bank_id], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })
        .optional()?
        .ok_or_else(|| ApiError::not_found("题库不存在"))?;
    super::banks::check_redistribution(&source)?;
    if let Some(code) = existing {
        let row: Option<(i64, i64)> = conn
            .query_row("SELECT active, import_count FROM shares WHERE code = ?1", params![code], |r| {
                Ok((r.get(0)?, r.get(1)?))
            })
            .optional()?;
        if let Some((active, cnt)) = row {
            if active == 1 {
                return Ok(Json(json!({ "code": code, "path": format!("/s/{}", code), "import_count": cnt })));
            }
        }
    }
    let code = gen_code(&conn)?;
    conn.execute(
        "INSERT INTO shares (code, bank_id, created_at, import_count, active) VALUES (?1, ?2, datetime('now','localtime'), 0, 1)",
        params![code, bank_id],
    )?;
    conn.execute("UPDATE banks SET share_code = ?1 WHERE id = ?2", params![code, bank_id])?;
    Ok(Json(json!({ "code": code, "path": format!("/s/{}", code), "import_count": 0 })))
}

/// DELETE /api/banks/{id}/share —— 停止分享（旧分享码失效）
pub async fn revoke(State(st): State<AppState>, Path(bank_id): Path<i64>) -> Result<Json<Value>, ApiError> {
    let conn = st.db.lock().unwrap();
    let existing: Option<String> = conn
        .query_row("SELECT share_code FROM available_banks WHERE id = ?1", params![bank_id], |r| r.get(0))
        .optional()?
        .ok_or_else(|| ApiError::not_found("题库不存在"))?;
    if let Some(code) = existing {
        conn.execute("UPDATE shares SET active = 0 WHERE code = ?1", params![code])?;
    }
    conn.execute("UPDATE banks SET share_code = NULL WHERE id = ?1", params![bank_id])?;
    Ok(Json(json!({ "ok": true })))
}

fn normalize_code(code: &str) -> String {
    code.trim().trim_end_matches('/').rsplit('/').next().unwrap_or("").trim().to_uppercase()
}

/// GET /api/share/{code} —— 分享预览（不泄露答案）
pub async fn preview(State(st): State<AppState>, Path(code): Path<String>) -> Result<Json<Value>, ApiError> {
    let code = normalize_code(&code);
    if code.is_empty() {
        return Err(ApiError::bad("分享码不能为空"));
    }
    let conn = st.db.lock().unwrap();
    let row = conn
        .query_row(
            "SELECT s.code, s.bank_id, s.import_count, s.created_at, b.name, b.description, b.color, b.updated_at
             FROM shares s JOIN available_banks b ON b.id = s.bank_id
             WHERE s.code = ?1 AND s.active = 1 AND b.source <> 'plaza'",
            params![code],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, i64>(1)?,
                    r.get::<_, i64>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, String>(4)?,
                    r.get::<_, String>(5)?,
                    r.get::<_, String>(6)?,
                    r.get::<_, String>(7)?,
                ))
            },
        )
        .optional()?
        .ok_or_else(|| ApiError::not_found("分享码不存在或已失效"))?;
    let (code, bank_id, import_count, shared_at, bank_name, description, color, updated_at) = row;

    let mut stmt = conn.prepare(&format!("{} WHERE q.bank_id = ?1 ORDER BY q.sort_index, q.id", Q_SELECT))?;
    let qs: Vec<QRow> = stmt.query_map(params![bank_id], db::map_q)?.collect::<rusqlite::Result<Vec<_>>>()?;
    drop(stmt);

    let mut types: Vec<(String, i64)> = Vec::new();
    let mut knowledge: HashSet<String> = HashSet::new();
    for q in &qs {
        if let Some(t) = types.iter_mut().find(|(n, _)| *n == q.qtype) {
            t.1 += 1;
        } else {
            types.push((q.qtype.clone(), 1));
        }
        for k in split_knowledge(&q.knowledge) {
            knowledge.insert(k);
        }
    }
    let types: Vec<Value> = types
        .iter()
        .map(|(n, c)| json!({"qtype": n, "label": crate::models::type_label(n), "count": c}))
        .collect();
    let preview_qs: Vec<Value> = qs.iter().take(3).map(|q| json!({
        "qtype": q.qtype, "type_label": crate::models::type_label(&q.qtype),
        "stem": q.stem, "options": q.options, "chapter": q.chapter,
    })).collect();

    Ok(Json(json!({
        "code": code,
        "bank_name": bank_name,
        "description": description,
        "color": color,
        "question_count": qs.len(),
        "types": types,
        "knowledge_count": knowledge.len(),
        "updated_at": updated_at,
        "shared_at": shared_at,
        "import_count": import_count,
        "preview": preview_qs,
    })))
}

/// POST /api/share/{code}/import —— 一键导入到我的题库（复制为独立副本）
pub async fn import_bank(State(st): State<AppState>, Path(code): Path<String>) -> Result<Json<Value>, ApiError> {
    let code = normalize_code(&code);
    let mut conn = st.db.lock().unwrap();
    let tx = conn.transaction()?;
    let (src_bank_id, name, desc, color): (i64, String, String, String) = tx
        .query_row(
            "SELECT b.id, b.name, b.description, b.color FROM shares s
             JOIN available_banks b ON b.id = s.bank_id
             WHERE s.code = ?1 AND s.active = 1 AND b.source <> 'plaza'",
            params![code],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .optional()?
        .ok_or_else(|| ApiError::not_found("分享码不存在或已失效"))?;
    struct SharedQuestion {
        qtype: String,
        stem: String,
        options_json: String,
        answer: String,
        explanation: String,
        chapter: String,
        knowledge: String,
        difficulty: i64,
        tags: String,
        fingerprint: String,
    }
    let qs = {
        let mut stmt = tx.prepare(
            "SELECT qtype, stem, options, answer, explanation, chapter, knowledge, difficulty, tags, fingerprint
             FROM available_questions WHERE bank_id = ?1 ORDER BY sort_index, id",
        )?;
        let mut rows = stmt.query(params![src_bank_id])?;
        let mut qs = Vec::new();
        while let Some(row) = rows.next()? {
            let options_json: String = row.get(2)?;
            let options = serde_json::from_str::<Vec<OptionItem>>(&options_json).map_err(|_| {
                ApiError::bad(format!("第 {} 题的选项格式无效，无法导入", qs.len() + 1))
            })?;
            qs.push(SharedQuestion {
                qtype: row.get(0)?,
                stem: row.get(1)?,
                options_json: serde_json::to_string(&options)?,
                answer: row.get(3)?,
                explanation: row.get(4)?,
                chapter: row.get(5)?,
                knowledge: row.get(6)?,
                difficulty: row.get(7)?,
                tags: row.get(8)?,
                fingerprint: row.get(9)?,
            });
        }
        qs
    };
    if qs.is_empty() {
        return Err(ApiError::bad("这个题库里还没有题目"));
    }

    // 新题库命名：原名被占用时加“（来自分享）”，再冲突则加序号
    let mut new_name = name.clone();
    let taken = |n: &str| -> Result<bool, ApiError> {
        let e: Option<i64> = tx
            .query_row("SELECT 1 FROM available_banks WHERE name = ?1", params![n], |r| r.get(0))
            .optional()?;
        Ok(e.is_some())
    };
    if taken(&new_name)? {
        new_name = format!("{}（来自分享）", name);
        let mut i = 2;
        while taken(&new_name)? {
            new_name = format!("{}（来自分享 {}）", name, i);
            i += 1;
        }
    }

    let changed = tx.execute(
        "INSERT INTO banks (name, description, color, source, created_at, updated_at)
         VALUES (?1, ?2, ?3, 'share', datetime('now','localtime'), datetime('now','localtime'))",
        params![new_name, desc, color],
    )?;
    if changed != 1 {
        return Err(ApiError::internal("创建分享副本失败"));
    }
    let new_id = tx.last_insert_rowid();

    let changed = tx.execute(
        "INSERT INTO import_jobs (bank_id, source_type, file_name, status, created_at)
         VALUES (?1, 'share', ?2, 'running', datetime('now','localtime'))",
        params![new_id, format!("分享码 {}", code)],
    )?;
    if changed != 1 {
        return Err(ApiError::internal("创建分享导入记录失败"));
    }
    let job_id = tx.last_insert_rowid();

    let mut inserted_ids = Vec::with_capacity(qs.len());
    {
        let mut insert = tx.prepare(
            "INSERT INTO questions (bank_id, qtype, stem, options, answer, explanation, chapter, knowledge, difficulty, tags, source, fingerprint, import_batch_id, sort_index, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, datetime('now','localtime'))",
        )?;
        let source = format!("分享自 {}", code);
        for (i, q) in qs.iter().enumerate() {
            let changed = insert.execute(params![
                new_id,
                q.qtype,
                q.stem,
                q.options_json,
                q.answer,
                q.explanation,
                q.chapter,
                q.knowledge,
                q.difficulty,
                q.tags,
                source,
                q.fingerprint,
                job_id,
                i as i64
            ])?;
            if changed != 1 {
                return Err(ApiError::internal(format!("第 {} 题写入失败", i + 1)));
            }
            inserted_ids.push(tx.last_insert_rowid());
        }
    }

    let n = qs.len() as i64;
    let report = json!({
        "inserted_ids": inserted_ids,
        "inserted": n, "updated": 0, "skipped": 0, "failed": 0,
        "failed_rows": [], "warning_rows": [], "note": "",
    });
    let changed = tx.execute(
        "UPDATE import_jobs SET status = 'done', total = ?1, success = ?1, report = ?2 WHERE id = ?3",
        params![n, report.to_string(), job_id],
    )?;
    if changed != 1 {
        return Err(ApiError::internal("更新分享导入记录失败"));
    }
    let changed = tx.execute("UPDATE shares SET import_count = import_count + 1 WHERE code = ?1", params![code])?;
    if changed != 1 {
        return Err(ApiError::internal("更新分享导入次数失败"));
    }
    tx.commit()?;

    Ok(Json(json!({
        "ok": true,
        "bank_id": new_id,
        "bank_name": new_name,
        "imported": n,
        "job_id": job_id,
    })))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::StatusCode;
    use std::sync::{Arc, Mutex};

    fn state_with_share() -> AppState {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch("PRAGMA foreign_keys = ON;").unwrap();
        db::init_schema(&conn);
        conn.execute(
            "INSERT INTO banks (id, name, description, color, share_code, created_at, updated_at)
             VALUES (1, '测试题库', '测试说明', 'blue', 'ABC234', '测试', '测试')",
            [],
        ).unwrap();
        conn.execute(
            "INSERT INTO shares (code, bank_id, created_at, import_count, active) VALUES ('ABC234', 1, '测试', 2, 1)",
            [],
        ).unwrap();
        conn.execute(
            "INSERT INTO questions (bank_id, qtype, stem, options, answer, fingerprint, bookmarked, note, sort_index, created_at)
             VALUES (1, 'judge', '排在后面的测试题', '[]', '对', 'fp1', 1, '私人笔记', 20, '测试')",
            [],
        ).unwrap();
        conn.execute(
            "INSERT INTO questions (bank_id, qtype, stem, options, answer, fingerprint, sort_index, created_at)
             VALUES (1, 'single', '排在前面的测试题', ?1, 'B', 'fp2', 10, '测试')",
            params![r#"[{"key":"A","text":"一","private":"不复制"},{"key":"B","text":"二"}]"#],
        ).unwrap();
        conn.execute(
            "INSERT INTO wrong_questions (question_id, bank_id, last_wrong_at) VALUES (1, 1, '测试')",
            [],
        ).unwrap();
        AppState { db: Arc::new(Mutex::new(conn)), cloud_token: None }
    }

    fn assert_original_only(st: &AppState) {
        let conn = st.db.lock().unwrap();
        for (table, expected) in [("banks", 1), ("questions", 2), ("import_jobs", 0)] {
            let count: i64 = conn.query_row(&format!("SELECT COUNT(*) FROM {}", table), [], |r| r.get(0)).unwrap();
            assert_eq!(count, expected, "{}", table);
        }
        let count: i64 = conn.query_row("SELECT import_count FROM shares WHERE code = 'ABC234'", [], |r| r.get(0)).unwrap();
        assert_eq!(count, 2);
    }

    #[tokio::test]
    async fn copy_keeps_order_privacy_report_revoke_and_undo() {
        let st = state_with_share();
        let Json(preview) = preview(State(st.clone()), Path("abc234".into())).await
            .unwrap_or_else(|e| panic!("预览失败：{}", e.message));
        assert!(preview["preview"][0].get("answer").is_none());
        assert!(preview["preview"][0].get("note").is_none());

        let Json(result) = import_bank(State(st.clone()), Path("/s/abc234/".into())).await
            .unwrap_or_else(|e| panic!("导入失败：{}", e.message));
        assert_eq!(result["bank_name"], "测试题库（来自分享）");
        assert_eq!(result["imported"], 2);
        let bank_id = result["bank_id"].as_i64().unwrap();
        let job_id = result["job_id"].as_i64().unwrap();
        {
            let conn = st.db.lock().unwrap();
            let mut stmt = conn.prepare(
                "SELECT id, stem, options, source, bookmarked, note, import_batch_id, sort_index
                 FROM questions WHERE bank_id = ?1 ORDER BY sort_index",
            ).unwrap();
            let copied: Vec<(i64, String, String, String, i64, String, i64, i64)> = stmt.query_map(params![bank_id], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?, r.get(7)?))
            }).unwrap().collect::<rusqlite::Result<_>>().unwrap();
            assert_eq!(copied.len(), 2);
            assert_eq!((&copied[0].1, copied[0].7), (&"排在前面的测试题".to_string(), 0));
            assert_eq!((&copied[1].1, copied[1].7), (&"排在后面的测试题".to_string(), 1));
            assert!(!copied[0].2.contains("private"));
            assert!(copied.iter().all(|q| q.3 == "分享自 ABC234" && q.4 == 0 && q.5.is_empty() && q.6 == job_id));
            let wrong_count: i64 = conn.query_row("SELECT COUNT(*) FROM wrong_questions WHERE bank_id = ?1", params![bank_id], |r| r.get(0)).unwrap();
            assert_eq!(wrong_count, 0);
            let (status, report): (String, String) = conn.query_row(
                "SELECT status, report FROM import_jobs WHERE id = ?1", params![job_id], |r| Ok((r.get(0)?, r.get(1)?)),
            ).unwrap();
            assert_eq!(status, "done");
            let report: Value = serde_json::from_str(&report).unwrap();
            assert_eq!(report["inserted_ids"], json!([copied[0].0, copied[1].0]));
            let count: i64 = conn.query_row("SELECT import_count FROM shares WHERE code = 'ABC234'", [], |r| r.get(0)).unwrap();
            assert_eq!(count, 3);
        }

        let _ = revoke(State(st.clone()), Path(1)).await.unwrap_or_else(|e| panic!("停止分享失败：{}", e.message));
        let err = import_bank(State(st.clone()), Path("ABC234".into())).await.err().expect("失效分享码应被拒绝");
        assert_eq!(err.status, StatusCode::NOT_FOUND);
        let Json(undone) = crate::api::import_api::undo(State(st.clone()), Path(job_id)).await
            .unwrap_or_else(|e| panic!("撤销失败：{}", e.message));
        assert_eq!(undone["removed"], 2);
        assert_eq!(undone["removed_bank"], true);
        let conn = st.db.lock().unwrap();
        let original: i64 = conn.query_row("SELECT COUNT(*) FROM questions WHERE bank_id = 1", [], |r| r.get(0)).unwrap();
        assert_eq!(original, 2);
    }

    #[tokio::test]
    async fn plaza_copies_cannot_be_redistributed_even_with_a_stale_code() {
        let st = state_with_share();
        st.db.lock().unwrap().execute("UPDATE banks SET source='plaza' WHERE id=1", []).unwrap();
        for (uid, status) in [(0, StatusCode::NOT_FOUND), (7, StatusCode::FORBIDDEN)] {
            crate::api::profiles::switch(&st.db.lock().unwrap(), uid).unwrap();
            let err = create(State(st.clone()), Path(1)).await.err().unwrap();
            assert_eq!(err.status, status);
            let upload = crate::api::cloud::CloudUploadReq { bank_id: 1, replace_remote_id: None, expected_revision: None };
            let err = crate::api::cloud::cloud_upload_local(State(st.clone()), Json(upload)).await.err().unwrap();
            assert_eq!(err.status, status);
            let err = preview(State(st.clone()), Path("ABC234".into())).await.err().unwrap();
            assert_eq!(err.status, StatusCode::NOT_FOUND);
            let err = import_bank(State(st.clone()), Path("ABC234".into())).await.err().unwrap();
            assert_eq!(err.status, StatusCode::NOT_FOUND);
            assert_original_only(&st);
        }
    }

    #[tokio::test]
    async fn bad_options_are_reported_without_changes() {
        let st = state_with_share();
        st.db.lock().unwrap().execute("UPDATE questions SET options = '无效' WHERE stem = '排在后面的测试题'", []).unwrap();
        let err = import_bank(State(st.clone()), Path("ABC234".into())).await.err().expect("错误选项应被拒绝");
        assert_eq!(err.status, StatusCode::BAD_REQUEST);
        assert!(err.message.contains("第 2 题"));
        assert_original_only(&st);
    }

    #[tokio::test]
    async fn insert_and_final_update_failures_roll_back_everything() {
        for trigger in [
            "CREATE TRIGGER fail_insert BEFORE INSERT ON questions WHEN NEW.bank_id <> 1 AND NEW.sort_index = 1 BEGIN SELECT RAISE(ABORT, '测试失败'); END",
            "CREATE TRIGGER skip_insert BEFORE INSERT ON questions WHEN NEW.bank_id <> 1 AND NEW.sort_index = 1 BEGIN SELECT RAISE(IGNORE); END",
            "CREATE TRIGGER skip_job BEFORE UPDATE OF status ON import_jobs BEGIN SELECT RAISE(IGNORE); END",
            "CREATE TRIGGER skip_count BEFORE UPDATE OF import_count ON shares BEGIN SELECT RAISE(IGNORE); END",
            "CREATE TRIGGER fail_count BEFORE UPDATE OF import_count ON shares BEGIN SELECT RAISE(ABORT, '测试失败'); END",
        ] {
            let st = state_with_share();
            st.db.lock().unwrap().execute_batch(trigger).unwrap();
            assert!(import_bank(State(st.clone()), Path("ABC234".into())).await.is_err());
            assert_original_only(&st);
        }
    }
}
