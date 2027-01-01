//! 复习卡是本机快照。查看和自评都不会写学习事件，也不会随着题库公开。
use super::{profiles, review::Offset, ApiError, AppState};
use axum::{extract::{Path, Query, State}, Json};
use rusqlite::{params, Connection};
use serde::Deserialize;
use serde_json::{json, Value};

pub(super) fn init(c:&Connection)->rusqlite::Result<()> {
    c.execute_batch("
        CREATE TABLE IF NOT EXISTS study_cards(
          id INTEGER PRIMARY KEY AUTOINCREMENT, uid INTEGER NOT NULL,
          kind TEXT NOT NULL, front TEXT NOT NULL, back TEXT NOT NULL,
          hint TEXT NOT NULL, marks TEXT NOT NULL DEFAULT 'null',
          peer INTEGER REFERENCES questions(id) ON DELETE SET NULL, due TEXT);
        CREATE INDEX IF NOT EXISTS cards_owner ON study_cards(uid,id);
        CREATE INDEX IF NOT EXISTS cards_peer ON study_cards(peer) WHERE peer IS NOT NULL;")
}

#[derive(Deserialize)]
pub struct Card {
    kind:String, front:String, back:String,
    #[serde(default)] hint:String, peer:Option<i64>,
}

pub async fn save(State(st):State<AppState>, Json(card):Json<Card>)->Result<Json<Value>,ApiError> {
    let Card{kind,front,back,hint,peer}=card;
    if !matches!(kind.as_str(),"question"|"word"|"points"|"pair"|"note")
        || front.trim().is_empty() || back.trim().is_empty() || front.len()+back.len()+hint.len()>64000 {
        return Err(ApiError::bad("请写下正面与背面，每张卡合计不超过 64 KB。"));
    }
    let c=st.db.lock().unwrap();
    let uid=profiles::current(&c)?;
    if let Some(id)=peer {
        if kind!="pair" || !c.query_row("SELECT EXISTS(SELECT 1 FROM available_questions WHERE id=?1)",[id],|r|r.get::<_,bool>(0))? {
            return Err(ApiError::bad("请重新选择对照题。"));
        }
    }
    let id=c.prepare_cached("INSERT INTO study_cards(uid,kind,front,back,hint,peer,due)
        VALUES(?1,?2,?3,?4,?5,?6,CASE WHEN ?6 IS NOT NULL THEN date('now','localtime','+1 day') END)")?
        .insert(params![uid,kind,front.trim(),back.trim(),hint.trim(),peer])?;
    Ok(Json(json!({"id":id})))
}

pub async fn list(State(st):State<AppState>, Query(page):Query<Offset>)->Result<Json<Value>,ApiError> {
    let c=st.db.lock().unwrap();
    let uid=profiles::current(&c)?;
    let mut stmt=c.prepare_cached("SELECT id,kind,front,back,hint,marks,peer,due,due<=date('now','localtime')
           FROM study_cards WHERE uid=?1 ORDER BY id DESC LIMIT 21 OFFSET ?2")?;
    let mut items=stmt.query_map(params![uid,page.offset],|r|{
        let string=|i:usize| r.get::<_,String>(i);
        Ok(json!({"id":r.get::<_,i64>(0)?,"kind":string(1)?,"front":string(2)?,"back":string(3)?,"hint":string(4)?,
            "marks":serde_json::from_str::<Value>(&string(5)?).unwrap_or_default(),
            "peer":r.get::<_,Option<i64>>(6)?,"due":r.get::<_,Option<String>>(7)?,"ready":r.get::<_,Option<bool>>(8)?}))
    })?.collect::<rusqlite::Result<Vec<_>>>()?;
    let more=items.len()>20;
    items.truncate(20);
    Ok(Json(json!({"items":items,"more":more})))
}

pub async fn mark(State(st):State<AppState>,Path(id):Path<i64>,Json(marks):Json<Vec<bool>>)->Result<Json<Value>,ApiError> {
    let db=st.db.lock().unwrap();
    let changed=db.execute("UPDATE study_cards SET marks=?1 WHERE uid=?2 AND id=?3 AND kind='points'
        AND length(back)-length(replace(back,char(10),''))+1=?4",
        params![json!(marks).to_string(),profiles::current(&db)?,id,marks.len() as i64])?;
    if changed==0 {return Err(ApiError::bad("请重新核对采分点。"))}
    Ok(Json(json!({"ok":true})))
}

pub async fn remove(State(st):State<AppState>,Path(id):Path<i64>)->Result<Json<Value>,ApiError> {
    let db=st.db.lock().unwrap();
    let n=db.execute("DELETE FROM study_cards WHERE uid=?1 AND id=?2",params![profiles::current(&db)?,id])?;
    if n==0 {return Err(ApiError::not_found("找不到复习卡。"))}
    Ok(Json(json!({"ok":true})))
}
