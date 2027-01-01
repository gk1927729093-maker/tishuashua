//! 导入相关接口：预检、提交入库、撤销、导入记录、模板与示例

use super::{ApiError, AppState};
use crate::import::{self, ParsedRow};
use axum::body::Bytes;
use axum::extract::{Path, Query, State};
use axum::http::{header, HeaderMap};
use axum::response::IntoResponse;
use axum::Json;
use rusqlite::{params, Connection, OptionalExtension};
use serde::Deserialize;
use serde_json::{json, Value};
use std::borrow::Cow;
use std::collections::HashMap;
mod selection;
pub(crate) use selection::{selected_indices, Selection};

#[derive(Deserialize)]
pub struct PreviewReq {
    pub content: String,
    pub format: Option<String>,
    pub file_name: Option<String>,
}

pub(crate) fn preview_json(rows: &[ParsedRow], format: &str, file_name: &str) -> Value {
    let total = rows.len();
    let (mut error,mut warn)=(0usize,0usize);
    for row in rows {
        match row.status.as_str() {
            "warn" => warn+=1, "error" => error+=1, _ => {}
        }
    }
    let importable=total-error;
    let ok=importable-warn;
    let hint = file_name
        .rsplit_once('.')
        .map(|(n, _)| n.to_string())
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "导入的题库".to_string());
    json!({
        "format": format,
        "total": total,
        "ok": ok,
        "warn": warn,
        "error": error,
        "importable": importable,
        "rows": rows,
        "bank_name_hint": hint,
    })
}

/// POST /api/import/preview —— 粘贴文字 / CSV 文本预检
pub async fn preview(
    State(_st): State<AppState>,
    Json(req): Json<PreviewReq>,
) -> Result<Json<Value>, ApiError> {
    let rows = import::parse_content(&req.content, req.format.as_deref()).map_err(ApiError::bad)?;
    let fmt = match req.format.as_deref() {
        Some("csv") => "csv",
        Some("text") => "text",
        _ => import::detect_format(&req.content),
    };
    Ok(Json(preview_json(&rows, fmt, req.file_name.as_deref().unwrap_or(""))))
}

/// POST /api/import/preview-xlsx?name=xxx —— Excel 预检（请求体为文件字节）
pub async fn preview_xlsx(
    State(_st): State<AppState>,
    Query(q): Query<HashMap<String, String>>,
    body: Bytes,
) -> Result<Json<Value>, ApiError> {
    if body.is_empty() {
        return Err(ApiError::bad("文件内容为空"));
    }
    let rows = import::parse_xlsx(&body).map_err(ApiError::bad)?;
    let name = q.get("name").cloned().unwrap_or_default();
    Ok(Json(preview_json(&rows, "xlsx", &name)))
}

#[derive(Deserialize)]
pub struct CommitReq {
    pub content: String,
    pub format: Option<String>,
    pub file_name: Option<String>,
    pub bank_id: Option<i64>,
    pub bank_name: Option<String>,
    #[serde(default)]
    pub strategy: String,
    #[serde(default,deserialize_with="selected_indices")]
    pub selected_indices: Option<Vec<usize>>,
}

/// POST /api/import/commit —— 确认导入（服务端重新解析 + 校验 + 去重 + 入库）
pub async fn commit(State(st): State<AppState>, Json(req): Json<CommitReq>) -> Result<Json<Value>, ApiError> {
    let rows = import::parse_content(&req.content, req.format.as_deref()).map_err(ApiError::bad)?;
    let fmt = match req.format.as_deref() {
        Some("csv") => "csv",
        Some("text") => "text",
        _ => import::detect_format(&req.content),
    };
    let selection = Selection::new(&rows,req.selected_indices.as_deref())?;
    let conn = st.db.lock().unwrap();
    let out = commit_rows(
        &conn,
        selection,
        (fmt, req.file_name.as_deref().unwrap_or("")),
        None,
        req.bank_id,
        req.bank_name.as_deref(),
        &req.strategy,
    )?;
    Ok(Json(out))
}

/// POST /api/import/commit-xlsx?name=&bank_id=&bank_name=&strategy=
pub async fn commit_xlsx(
    State(st): State<AppState>,
    Query(q): Query<HashMap<String, String>>,
    body: Bytes,
) -> Result<Json<Value>, ApiError> {
    let rows = import::parse_xlsx(&body).map_err(ApiError::bad)?;
    let name = q.get("name").cloned().unwrap_or_default();
    let bank_id = q.get("bank_id").and_then(|s| s.parse::<i64>().ok());
    let bank_name = q.get("bank_name").cloned();
    let strategy = q.get("strategy").cloned().unwrap_or_else(|| "skip".into());
    let indices=q.get("selected_indices").map(|s|serde_json::from_str::<Vec<usize>>(s)
        .map_err(|_|ApiError::bad("请选择有效的预检题号。"))).transpose()?;
    let selection=Selection::new(&rows,indices.as_deref())?;
    let conn = st.db.lock().unwrap();
    let out = commit_rows(&conn, selection, ("xlsx", &name), None, bank_id, bank_name.as_deref(), &strategy)?;
    Ok(Json(out))
}

pub(crate) fn commit_rows(
    conn: &Connection,
    selected: Selection<'_>,
    (source_type, file_name): (&str, &str),
    mut pages: Option<super::media::Pages>,
    bank_id: Option<i64>,
    bank_name: Option<&str>,
    strategy: &str,
) -> Result<Value, ApiError> {
    let strategy = match strategy {
        "overwrite" => "overwrite",
        "keep" => "keep",
        _ => "skip",
    };

    let tx = conn.unchecked_transaction()?;
    // 1) 确定目标题库（新建或已有）
    let (bank_id, bank_name, created_bank) = match bank_id {
        Some(id) => {
            let name: String = conn
                .query_row("SELECT name FROM available_banks WHERE id = ?1", params![id], |r| r.get(0))
                .optional()?
                .ok_or_else(|| ApiError::not_found("目标题库不存在"))?;
            (id, name, false)
        }
        None => {
            let name = bank_name
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "导入的题库".to_string());
            conn.execute(
                "INSERT INTO banks (name, description, color, source, created_at, updated_at)
                 VALUES (?1, '', 'blue', 'import', datetime('now','localtime'), datetime('now','localtime'))",
                params![name],
            )?;
            (conn.last_insert_rowid(), name, true)
        }
    };

    // 2) 创建导入记录（占位）
    let (job_id, created_at): (i64, String) = tx.query_row(
        "INSERT INTO import_jobs (bank_id, source_type, file_name, status, created_at)
         VALUES (?1, ?2, ?3, 'running', datetime('now','localtime')) RETURNING id, created_at",
        params![bank_id, source_type, file_name],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;

    // 3) SQL 只编译一次。新题库仅在批内判重，已有题库按索引点查，不读入整库。
    let mut insert_stmt = conn.prepare(
        "INSERT INTO questions (bank_id, qtype, stem, options, answer, explanation, chapter,
            knowledge, difficulty, tags, source, fingerprint, import_batch_id, sort_index, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)",
    )?;
    let mut lookup = conn.prepare(
        "SELECT id FROM questions WHERE bank_id = ?1 AND fingerprint = ?2 ORDER BY id LIMIT 1",
    )?;
    // 指纹相同才能命中，故覆盖时不改索引列、首次导入批次、收藏、笔记或练习记录。
    let mut replace = conn.prepare(
        "UPDATE questions SET qtype = ?1, stem = ?2, options = ?3, answer = ?4, explanation = ?5,
            chapter = ?6, knowledge = ?7, difficulty = ?8, tags = ?9, source = ?10 WHERE id = ?11",
    )?;
    let mut first_ids = HashMap::with_capacity(if created_bank && strategy != "keep" { selected.count } else { 0 });
    let mut inserted_ids: Vec<i64> = Vec::with_capacity(selected.count);
    let mut updated = 0i64;
    let mut skipped = 0i64;
    let mut failed = 0i64;
    let mut warning_rows: Vec<Value> = Vec::new();
    let mut failed_rows: Vec<Value> = Vec::new();
    let mut next_sort = created_bank.then_some(0i64);

    for (index,r) in selected.rows.iter().enumerate() {
        if !selected.includes(index) {continue;}
        if r.status == "error" {
            failed += 1;
            failed_rows.push(json!({"row":r.row,"index":index,"original_no":r.original_no,
                "location":r.location,"errors":r.errors,"stem":r.stem}));
            continue;
        }
        // 所有入口在服务端归一化时都已计算指纹，避免再次遍历长题干和选项。
        let fp = if r.fingerprint.is_empty() {
            Cow::Owned(crate::question::fingerprint(&r.qtype, &r.stem, &r.options, &r.answer))
        } else {
            Cow::Borrowed(r.fingerprint.as_str())
        };
        let existing: Option<i64> = if strategy == "keep" {
            None
        } else if created_bank {
            first_ids.get(&fp).copied()
        } else {
            lookup.query_row(params![bank_id, fp.as_ref()], |row| row.get(0)).optional()?
        };
        if existing.is_some() && strategy == "skip" {
            skipped += 1;
            continue;
        }
        let options = serde_json::to_string(&r.options)?;
        if let Some(eid) = existing {
            if selected.explicit() && !created_bank &&
                conn.prepare_cached("SELECT 1 FROM question_trash WHERE uid=(SELECT uid FROM study_current) AND qid=?1")?.exists([eid])? {
                return Err(ApiError::conflict(format!("第 {} 行对应的题目暂存在回收站，请先恢复或取消这道题。",r.row)));
            }
            if !created_bank {super::recovery::snapshot(&tx,job_id,eid)?;}
            let source = if r.source.is_empty() { file_name } else { r.source.as_str() };
            replace.execute(params![
                r.qtype, r.stem, options, r.answer, r.explanation, r.chapter,
                r.knowledge, r.difficulty, r.tags, source, eid
            ])?;
            updated += 1;
        } else {
            // 首次新增时才查询排序位置。全部跳过或覆盖时避免扫描整个目标题库。
            let sort = match next_sort {
                Some(sort) => sort,
                None => conn.query_row(
                    "SELECT COALESCE(MAX(sort_index) + 1, 0) FROM questions WHERE bank_id = ?1",
                    params![bank_id], |r| r.get(0),
                )?,
            };
            let id = insert_stmt.insert(params![
                bank_id, r.qtype, r.stem, options, r.answer, r.explanation, r.chapter, r.knowledge,
                r.difficulty, r.tags, r.source, fp.as_ref(), job_id, sort, created_at
            ])?;
            if created_bank && strategy != "keep" {
                first_ids.insert(fp, id);
            }
            next_sort = Some(sort + 1);
            if let Some(images)=pages.as_mut(){images.link(&tx,index,id)?;}
            inserted_ids.push(id);
        }
        let warnings=selected.warnings(index);
        if !warnings.is_empty() {
            warning_rows.push(json!({"row":r.row,"index":index,"original_no":r.original_no,
                "location":r.location,"warnings":warnings,"stem":r.stem}));
        }
    }

    if updated>0 && !created_bank {super::recovery::finish(&tx,job_id)?;}
    // 4) 更新导入记录与报告
    let total = selected.count as i64;
    let inserted = inserted_ids.len() as i64;
    let warnings_count = warning_rows.len() as i64;
    let mut report = json!({
        "inserted_ids": inserted_ids,
        "inserted": inserted,
        "updated": updated,
        "skipped": skipped,
        "failed": failed,
        "note": if updated > 0 { "撤销仅移除新增题，覆盖前的内容可在「我的 · 数据检查」恢复。" } else { "" },
    });
    report["failed_rows"] = Value::Array(failed_rows);
    report["warning_rows"] = Value::Array(warning_rows);
    if selected.explicit() {
        report["atomic_undo"]=json!(true);
        report["undo_guard"]=serde_json::to_value(selection::UndoGuard::capture(&tx,bank_id,job_id,&inserted_ids)?)?;
        report["note"]=json!("撤销会一并移除新增题、还原覆盖内容。已有新作答或题目被修改时会保留整批。");
    }
    conn.execute(
        "UPDATE import_jobs SET status = 'done', total = ?1, success = ?2, skipped = ?3, failed = ?4, warnings = ?5, report = ?6 WHERE id = ?7",
        params![total, inserted + updated, skipped, failed, warnings_count, report.to_string(), job_id],
    )?;
    conn.execute(
        "UPDATE banks SET updated_at = datetime('now','localtime') WHERE id = ?1",
        params![bank_id],
    )?;

    tx.commit()?;
    if let Some(map)=report.as_object_mut(){map.remove("undo_guard");}
    let mut result = json!({
        "job_id": job_id,
        "bank_id": bank_id,
        "bank_name": bank_name,
        "created_bank": created_bank,
        "total": total,
        "inserted": inserted,
        "updated": updated,
        "skipped": skipped,
        "failed": failed,
        "warnings": warnings_count,
    });
    if selected.explicit() {
        result["atomic_undo"]=json!(true);
        result["preview_total"]=json!(selected.rows.len());
        result["unselected"]=json!(selected.rows.len()-selected.count);
    }
    result["report"] = report;
    Ok(result)
}

/// POST /api/import/undo/{job_id} —— 选择性导入整批撤销，旧批次沿用只移除新增题的约定。
pub async fn undo(State(st): State<AppState>, Path(job_id): Path<i64>) -> Result<Json<Value>, ApiError> {
    let conn = st.db.lock().unwrap();
    undo_job(&conn, job_id).map(Json)
}

fn undo_job(conn: &Connection, job_id: i64) -> Result<Value, ApiError> {
    let tx = conn.unchecked_transaction()?;
    let row: Option<(String, i64, Option<i64>, Option<String>)> = tx
        .query_row(
            "SELECT status, COALESCE(json_extract(report, '$.updated'), 0), bank_id,
                CASE WHEN json_extract(report,'$.atomic_undo')=1 THEN COALESCE(json_extract(report,'$.undo_guard'),'{}') END
             FROM available_import_jobs WHERE id = ?1",
            params![job_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .optional()?;
    let (status, updated, bank_id, guard) = row.ok_or_else(|| ApiError::not_found("导入记录不存在"))?;
    if status == "undone" {
        return Err(ApiError::bad("这次导入已经撤销过了"));
    }
    if status != "done" {
        return Err(ApiError::bad("只有已完成的导入记录可以撤销"));
    }
    // 同一批次一次删除。覆盖保留了旧题的批次标记，不会误删用户原先的题目。
    if let Some(bank)=bank_id {
        super::recovery::ensure_exclusive(&tx,bank,super::recovery::Removal::Batch(job_id))?;
    }
    let guard=guard.as_deref().map(serde_json::from_str::<selection::UndoGuard>).transpose()
        .map_err(|_|ApiError::conflict("缺少完整的撤销记录，已保留这批题。"))?;
    let restored=match &guard {
        Some(g)=>g.restore(&tx,bank_id.ok_or_else(||ApiError::not_found("目标题库不存在"))?,job_id)?,
        None=>0,
    };
    let removed = tx.execute(
        "DELETE FROM questions WHERE bank_id = ?1 AND import_batch_id = ?2",
        params![bank_id, job_id],
    )?;
    if guard.as_ref().is_some_and(|g|g.inserted!=removed) {
        return Err(ApiError::conflict("新增题数已发生变化，已取消整批撤销。"));
    }
    tx.execute("UPDATE import_jobs SET status = 'undone' WHERE id = ?1", params![job_id])?;
    // 撤销来自云端的首次导入后，如果原库已空，就解除关联并停止自动备份。
    // 下次换机恢复可以重新取回完整版本，同时保留其他批次追加的题目。
    if removed>0 {
        tx.execute("DELETE FROM bank_auto WHERE bank_id=?1 AND NOT EXISTS(SELECT 1 FROM questions WHERE bank_id=?1)",params![bank_id])?;
        tx.execute("DELETE FROM bank_links WHERE bank_id=?1 AND NOT EXISTS(SELECT 1 FROM questions WHERE bank_id=?1)",params![bank_id])?;
    }
    // 兼容旧报告。仅首次建库的那一批可以移除题库，不能因撤销追加而删掉已有题库。
    let removed_bank = tx.execute(
        "DELETE FROM banks WHERE id = ?1 AND source IN ('import','share')
           AND NOT EXISTS (SELECT 1 FROM questions WHERE bank_id = ?1)
           AND ?2 = (SELECT MIN(id) FROM import_jobs WHERE bank_id = ?1)",
        params![bank_id, job_id],
    )? > 0;
    if removed_bank {
        tx.execute("DELETE FROM shares WHERE bank_id = ?1", params![bank_id])?;
    }
    tx.commit()?;
    Ok(json!({
        "ok": true,
        "removed": removed,
        "restored": restored,
        "removed_bank": removed_bank,
        "note": if updated > 0 && guard.is_none() { "被覆盖更新的题目未回滚" } else { "" },
    }))
}

/// GET /api/import/jobs —— 最近导入记录
pub async fn jobs(State(st): State<AppState>) -> Result<Json<Value>, ApiError> {
    let conn = st.db.lock().unwrap();
    let mut stmt = conn.prepare(
        "SELECT j.id, j.bank_id, j.bank_name, j.source_type, j.file_name, j.status, j.total, j.success,
                j.skipped, j.failed, j.warnings, j.created_at,
                COALESCE(json_extract(j.report,'$.atomic_undo'),0)
         FROM available_import_jobs j
         WHERE (j.source_type != 'share' OR j.status = 'done')
           AND COALESCE(json_extract(j.report,'$.undo_guard.owner')=(SELECT uid FROM study_current),1)
         ORDER BY j.id DESC LIMIT 12",
    )?;
    let items = stmt.query_map([], |r| {
        Ok(json!({
            "id": r.get::<_, i64>(0)?,
            "bank_id": r.get::<_, Option<i64>>(1)?,
            "bank_name": r.get::<_, String>(2)?,
            "source_type": r.get::<_, String>(3)?,
            "file_name": r.get::<_, String>(4)?,
            "status": r.get::<_, String>(5)?,
            "total": r.get::<_, i64>(6)?,
            "success": r.get::<_, i64>(7)?,
            "skipped": r.get::<_, i64>(8)?,
            "failed": r.get::<_, i64>(9)?,
            "warnings": r.get::<_, i64>(10)?,
            "created_at": r.get::<_, String>(11)?,
            "atomic_undo":r.get::<_,bool>(12)?,
        }))
    })?;
    let list: Vec<Value> = items.collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(Json(json!({ "jobs": list })))
}

/// GET /api/import/template —— 下载 CSV 模板（带 BOM，Excel 直接打开不乱码）
pub async fn template() -> impl IntoResponse {
    let mut headers = HeaderMap::new();
    headers.insert(header::CONTENT_TYPE, "text/csv; charset=utf-8".parse().unwrap());
    headers.insert(
        header::CONTENT_DISPOSITION,
        "attachment; filename=\"tishuashua-template.csv\"".parse().unwrap(),
    );
    (headers, import::TEMPLATE_CSV)
}

/// GET /api/import/sample —— 示例文本与示例 CSV（“填入示例”按钮用）
pub async fn sample() -> Json<Value> {
    Json(json!({ "text": import::SAMPLE_TEXT, "csv": import::SAMPLE_CSV, "english": include_str!("../../samples/英语专项练习.csv") }))
}

#[cfg(test)]
mod import_write_tests {
    use super::*;

    fn batch(conn: &Connection, rows: &[ParsedRow], bank_id: Option<i64>, strategy: &str) -> Value {
        commit_rows(conn, Selection::all(rows), ("csv", "本地测试.csv"), None, bank_id, Some("自测"), strategy)
            .unwrap_or_else(|e| panic!("{}", e.message))
    }

    fn csv_rows(body: &str) -> Vec<ParsedRow> {
        let input = format!("题型,题干,答案,解析,章节\n{body}");
        import::parse_content(&input, Some("csv")).unwrap()
    }

    #[test]
    fn scan_failure_is_atomic_and_shared_page_is_cleaned_on_undo() {
        let c = crate::db::open(":memory:");
        let rows=csv_rows("判断,第一题,对,一,一\n判断,第二题,错,二,二\n");
        let run=|pages:Vec<usize>|{
            let scans=serde_json::from_value(json!({"images":["data:image/jpeg;base64,/9j/2Q=="],"source":pages})).unwrap();
            commit_rows(&c,Selection::all(&rows),("ai","拍照"),Some(scans),None,None,"keep")
        };
        let counts=|| c.query_row("SELECT (SELECT COUNT(*) FROM banks),(SELECT COUNT(*) FROM study_media),
                  (SELECT COUNT(*) FROM study_photos)",[],|r|Ok((r.get::<_,i64>(0)?,r.get::<_,i64>(1)?,r.get::<_,i64>(2)?))).unwrap();
        assert!(run(vec![1,2]).is_err());
        assert_eq!(counts(),(0,0,0));
        let ok=run(vec![1,1]).unwrap_or_else(|e|panic!("{}",e.message));
        assert_eq!(counts(),(1,2,1));
        undo_batch(&c,&ok);
        assert_eq!(counts().1,0);
        assert_eq!(counts().2,0);
    }

    fn undo_batch(conn: &Connection, result: &Value) -> Value {
        undo_job(conn, result["job_id"].as_i64().unwrap()).unwrap_or_else(|e| panic!("{}", e.message))
    }

    fn total(conn: &Connection, table: &str) -> i64 {
        conn.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r.get(0)).unwrap()
    }

    #[test]
    fn selected_indices_are_original_and_groups_survive_edits() {
        let mut rows=csv_rows("判断,甲,对,一,一\n判断,乙,对,二,二\n判断,甲,对,三,三\n判断,甲,错,四,四");
        for bad in [vec![],vec![1,1],vec![4]] {assert!(Selection::new(&rows,Some(&bad)).is_err());}
        let selected=Selection::new(&rows,Some(&[3,2])).unwrap();
        assert!(!selected.warnings(2).iter().any(|w|w.contains("重复")));
        assert!(selected.warnings(3).iter().any(|w|w.contains("同题异答")));
        for kind in ["reading","word_bank","listening","cloze"] {
            for i in [0,2] {
                rows[i].chapter="第一章".into();
                rows[i].qtype=kind.into();
                rows[i].stem=crate::english::pack(kind,"共用材料","子题");
                rows[i].status="ok".into();
            }
            assert!(Selection::new(&rows,Some(&[0,1])).is_err());
            assert!(Selection::new(&rows,Some(&[2,0])).is_ok());
            let groups=Selection::groups(&rows).collect::<Vec<_>>();
            rows[2].status="error".into();
            assert!(Selection::new(&rows,Some(&[0,2])).is_err());
            rows[2].stem="已删材料".into();
            assert!(Selection::new(&rows,Some(&[0])).unwrap().verify_groups(groups).is_err());
        }
    }

    #[test]
    fn selected_undo_is_atomic_and_keeps_older_answers() {
        let db=crate::db::open(":memory:");
        let old=batch(&db,&csv_rows("判断,原题,对,旧解析,一"),None,"skip");
        let bank=old["bank_id"].as_i64().unwrap();
        let old_id=old["report"]["inserted_ids"][0].as_i64().unwrap();
        db.execute("UPDATE questions SET bookmarked=1,note='旧笔记' WHERE id=?1",[old_id]).unwrap();
        db.execute("INSERT INTO answer_records(question_id,bank_id,user_answer,answered_at)
            VALUES(?1,?2,'错','')",params![old_id,bank]).unwrap();
        let rows=csv_rows("判断,原题,对,新解析,一\n判断,未选,对,二,二\n判断,新增,错,三,三");
        let result=commit_rows(&db,Selection::new(&rows,Some(&[2,0])).unwrap(),
            ("csv","选择.csv"),None,Some(bank),None,"overwrite").unwrap();
        let job=result["job_id"].as_i64().unwrap();
        let new_id=result["report"]["inserted_ids"][0].as_i64().unwrap();
        assert_eq!((result["total"].as_i64(),result["unselected"].as_i64()),(Some(2),Some(1)));
        assert!(result["report"].get("undo_guard").is_none());
        assert_eq!(total(&db,"questions"),2);
        db.execute("UPDATE questions SET explanation='后改' WHERE id=?1",[new_id]).unwrap();
        assert_eq!(undo_job(&db,job).unwrap_err().status,409);
        db.execute("UPDATE questions SET explanation='三' WHERE id=?1",[new_id]).unwrap();
        db.execute("INSERT INTO answer_records(question_id,bank_id,user_answer,answered_at)
            VALUES(?1,?2,'错','')",params![old_id,bank]).unwrap();
        assert_eq!(undo_job(&db,job).unwrap_err().status,409);
        assert_eq!(total(&db,"questions"),2);
        assert_eq!(crate::db::get_q(&db,old_id).unwrap().unwrap().explanation,"新解析");
        db.execute("DELETE FROM answer_records WHERE id=2",[]).unwrap();
        // 在旧题恢复之后模拟新增题删除失败，不能只恢复一半。
        db.execute_batch("CREATE TRIGGER stop_undo BEFORE DELETE ON questions BEGIN SELECT RAISE(IGNORE); END;").unwrap();
        assert_eq!(undo_job(&db,job).unwrap_err().status,409);
        assert_eq!(crate::db::get_q(&db,old_id).unwrap().unwrap().explanation,"新解析");
        db.execute_batch("DROP TRIGGER stop_undo").unwrap();
        let undo=undo_job(&db,job).unwrap();
        assert_eq!(undo["removed"],1);
        assert_eq!(undo["restored"],1);
        let restored=crate::db::get_q(&db,old_id).unwrap().unwrap();
        assert!(restored.bookmarked);
        assert_eq!(restored.note,"旧笔记");
        assert_eq!(restored.explanation,"旧解析");
        assert_eq!(total(&db,"answer_records"),1);
        assert_eq!(total(&db,"questions"),1);
        assert!(undo_job(&db,job).is_err());
    }

    #[test]
    fn duplicates_within_a_file_and_repeated_imports() {
        let rows = csv_rows("判断,甲,对,第一条,一\n判断,甲,对,第二条,一\n判断,乙,错,第三条,一");
        for (strategy, added, skipped, updated, text) in [
            ("skip", 2, 1, 0, "第一条"),
            ("keep", 3, 0, 0, "第一条"),
            ("overwrite", 2, 0, 1, "第二条"),
        ] {
            let conn = crate::db::open(":memory:");
            let first = batch(&conn, &rows, None, strategy);
            assert_eq!(first["inserted"], added);
            assert_eq!(first["skipped"], skipped);
            assert_eq!(first["updated"], updated);
            let first_text: String = conn.query_row(
                "SELECT explanation FROM questions ORDER BY id LIMIT 1", [], |r| r.get(0),
            ).unwrap();
            assert_eq!(first_text, text);
            let repeated = batch(&conn, &rows, first["bank_id"].as_i64(), strategy);
            assert_eq!(repeated["inserted"], if strategy == "keep" { 3 } else { 0 });
            assert_eq!(repeated["skipped"], if strategy == "skip" { 3 } else { 0 });
            assert_eq!(repeated["updated"], if strategy == "overwrite" { 3 } else { 0 });
            assert_eq!(undo_batch(&conn, &repeated)["removed"], repeated["inserted"]);
            assert_eq!(total(&conn, "questions"), added);
            assert_eq!(undo_batch(&conn, &first)["removed_bank"], true);
            assert_eq!(total(&conn, "banks"), 0);
            assert!(undo_job(&conn, first["job_id"].as_i64().unwrap()).is_err());
        }
    }

    #[test]
    fn undo_mixed_batch_preserves_original_records_and_updated_text() {
        let conn = crate::db::open(":memory:");
        let initial = batch(&conn, &csv_rows("判断,甲,对,原解析,一"), None, "skip");
        let bank = initial["bank_id"].as_i64();
        let qid = initial["report"]["inserted_ids"][0].as_i64().unwrap();
        conn.execute("UPDATE questions SET note = '笔记', bookmarked = 1 WHERE id = ?1", [qid]).unwrap();
        conn.execute(
            "INSERT INTO answer_records (question_id, bank_id, is_correct, answered_at)
             VALUES (?1, ?2, 1, datetime('now'))", params![qid, bank],
        ).unwrap();
        let rows = csv_rows("判断,甲,对,新解析,一\n判断,乙,对,解析,二\n判断,丙,,缺答案,三");
        let mixed = batch(&conn, &rows, bank, "overwrite");
        assert_eq!(mixed["inserted"], 1);
        assert_eq!(mixed["updated"], 1);
        assert_eq!(mixed["failed"], 1);
        assert_eq!(mixed["report"]["failed_rows"][0]["stem"], "丙");
        let undo = undo_batch(&conn, &mixed);
        assert_eq!(undo["removed"], 1);
        assert_eq!(undo["removed_bank"], false);
        assert!(!undo["note"].as_str().unwrap().is_empty());
        assert_eq!(total(&conn, "questions"), 1);
        assert_eq!(total(&conn, "answer_records"), 1);
        let q = crate::db::get_q(&conn, qid).unwrap().unwrap();
        assert_eq!(q.import_batch_id, initial["job_id"].as_i64());
        assert_eq!(q.explanation, "新解析");
        assert_eq!(q.note, "笔记");
        assert!(q.bookmarked);
    }

    #[test]
    fn guest_cannot_append_to_or_undo_an_import_inside_a_plaza_bank() {
        let conn = crate::db::open(":memory:");
        conn.execute(
            "INSERT INTO banks(id,name,source,created_at,updated_at) VALUES(1,'测试广场','plaza','x','x')", [],
        ).unwrap();
        let rows = csv_rows("判断,甲,对,解析,一");
        crate::api::profiles::switch(&conn, 7).unwrap();
        let added = batch(&conn, &rows, Some(1), "keep");
        crate::api::profiles::switch(&conn, 0).unwrap();
        assert_eq!(total(&conn, "available_import_jobs"), 0);
        let denied = commit_rows(&conn, Selection::all(&rows), ("csv", ""), None, Some(1), None, "keep").err().unwrap();
        assert_eq!(denied.status, axum::http::StatusCode::NOT_FOUND);
        let denied = undo_job(&conn, added["job_id"].as_i64().unwrap()).err().unwrap();
        assert_eq!(denied.status, axum::http::StatusCode::NOT_FOUND);
        assert_eq!(total(&conn, "questions"), 1);
        assert_eq!(total(&conn, "import_jobs"), 1);
        crate::api::profiles::switch(&conn, 7).unwrap();
        assert_eq!(undo_batch(&conn, &added)["removed"], 1);
        assert_eq!(total(&conn, "banks"), 1);
    }

    #[test]
    fn undo_append_keeps_an_existing_empty_bank() {
        let conn = crate::db::open(":memory:");
        let rows = csv_rows("判断,甲,对,解析,一");
        let initial = batch(&conn, &rows, None, "skip");
        conn.execute("DELETE FROM questions", []).unwrap();
        let addition = batch(&conn, &rows, initial["bank_id"].as_i64(), "skip");
        assert_eq!(undo_batch(&conn, &addition)["removed_bank"], false);
        assert_eq!(total(&conn, "questions"), 0);
        assert_eq!(total(&conn, "banks"), 1);
    }

    #[test]
    fn failure_rolls_back_the_whole_job() {
        let conn = crate::db::open(":memory:");
        conn.execute_batch(
            "CREATE TRIGGER reject_second BEFORE INSERT ON questions WHEN NEW.sort_index = 1
             BEGIN SELECT RAISE(ABORT, '测试中断'); END;"
        ).unwrap();
        let rows = csv_rows("判断,甲,对,解析,一\n判断,乙,错,解析,二");
        let out = commit_rows(&conn, Selection::all(&rows), ("csv", ""), None, None, Some("回滚"), "keep");
        assert!(out.is_err());
        for table in ["questions", "banks", "import_jobs"] {
            assert_eq!(total(&conn, table), 0);
        }
    }

    /// 手动运行，不为不同设备设定固定速度门槛。排除文件解析与网络耗时。
    #[test]
    #[ignore]
    fn measure_batch_writes() {
        use std::fmt::Write;
        use std::time::Instant;
        let mut csv = String::new();
        for i in 1..=5000 {
            writeln!(&mut csv, "判断,这是第{i}道测试题。,对,用于测试读写速度,第一章").unwrap();
        }
        let rows = csv_rows(&csv);
        for _ in 0..5 {
            let conn = crate::db::open(":memory:");
            let begin = Instant::now();
            let fresh = batch(&conn, &rows, None, "skip");
            let added = begin.elapsed();
            let bank = fresh["bank_id"].as_i64();
            assert_eq!(fresh["inserted"], 5000);
            let begin = Instant::now();
            let skipped = batch(&conn, &rows, bank, "skip");
            let repeated = begin.elapsed();
            assert_eq!(skipped["skipped"], 5000);
            let begin = Instant::now();
            let renewed = batch(&conn, &rows, bank, "overwrite");
            let replaced = begin.elapsed();
            assert_eq!(renewed["updated"], 5000);
            println!("5000 题。新建 {added:?}，重复跳过 {repeated:?}，覆盖 {replaced:?}");
        }
    }
}
