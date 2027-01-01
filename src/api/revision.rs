//! 复习只读取当前学习空间的题干摘要和学习证据。原题、材料与参考答案在点开时取回。
use super::{profiles, split_knowledge, ApiError, AppState};
use axum::{extract::{Path, State}, Json};
use rusqlite::params;
use serde_json::{json, Value};

pub async fn outline(State(st): State<AppState>, Path(bank): Path<i64>) -> Result<Json<Value>, ApiError> {
    let db = st.db.lock().unwrap();
    let uid = profiles::current(&db)?;
    let mut stmt = db.prepare_cached(
        "SELECT q.id,q.qtype,q.chapter,q.stem,q.knowledge,
            CASE WHEN trim(q.knowledge)='' THEN substr(q.explanation,1,100) ELSE '' END,
            coalesce(w.wrong_count,0),f.qid IS NOT NULL,coalesce(a.n,0),coalesce(a.ok,0)
         FROM available_questions q
         LEFT JOIN wrong_questions w ON w.question_id=q.id AND w.status='active'
         LEFT JOIN review_flags f ON f.qid=q.id AND f.uid=?2
         LEFT JOIN (SELECT question_id,count(*) n,sum(is_correct) ok FROM visible_answers
                    WHERE bank_id=?1 GROUP BY question_id) a ON a.question_id=q.id
         WHERE q.bank_id=?1 ORDER BY q.sort_index,q.id")?;
    let mut rows=stmt.query(params![bank,uid])?;
    let mut items=Vec::new();
    while let Some(r)=rows.next()? {
        let kind:String=r.get(1)?;
        let text:String=r.get(3)?;
        let (article,stem)=crate::english::split(&kind,&text);
        let tags=split_knowledge(&r.get::<_,String>(4)?);
        items.push(json!({
            "id":r.get::<_,i64>(0)?, "kind":kind, "passage":!article.is_empty(),
            "chapter":r.get::<_,String>(2)?.chars().take(80).collect::<String>(),
            "stem":stem.chars().take(200).collect::<String>(), "knowledge":tags, "hint":r.get::<_,String>(5)?,
            "wrong":r.get::<_,i64>(6)?, "flagged":r.get::<_,bool>(7)?,
            "attempts":r.get::<_,i64>(8)?, "correct":r.get::<_,i64>(9)?
        }));
    }
    if items.is_empty(){return Err(ApiError::not_found("题库暂无可复习的题目"));}
    drop(rows);
    drop(stmt);
    drop(db);
    Ok(Json(json!({"items":items})))
}
