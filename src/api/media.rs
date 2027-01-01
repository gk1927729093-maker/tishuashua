//! 图片只在当前学习空间可见。来源页可以关联多道新题，不随题库上传或出现在试卷里。
use super::{profiles, ApiError, AppState};
use axum::{extract::{Path, Query, State}, Json};
use base64::{engine::general_purpose::STANDARD, Engine};
use rusqlite::{params, Connection};
use serde::Deserialize;
use serde_json::{json, Value};

pub(super) fn init(db: &Connection) -> rusqlite::Result<()> {
    db.execute_batch("
        CREATE TABLE IF NOT EXISTS study_photos(id INTEGER PRIMARY KEY, jpeg BLOB NOT NULL);
        CREATE TABLE IF NOT EXISTS study_media(
            qid INTEGER NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
            uid INTEGER NOT NULL, slot TEXT NOT NULL,
            photo INTEGER NOT NULL REFERENCES study_photos(id), PRIMARY KEY(qid,uid,slot));
        CREATE INDEX IF NOT EXISTS media_photo ON study_media(photo);
        CREATE TRIGGER IF NOT EXISTS release_photo AFTER DELETE ON study_media BEGIN
            DELETE FROM study_photos WHERE id=OLD.photo AND NOT EXISTS(
                SELECT 1 FROM study_media WHERE photo=OLD.photo);
        END;")
}

const PREFIX: &str = "data:image/jpeg;base64,";
pub(super) fn jpeg(value: &str) -> Result<Vec<u8>, ApiError> {
    let bytes=value.strip_prefix(PREFIX).filter(|s| s.len()<=2_800_000)
        .and_then(|s|STANDARD.decode(s).ok()).filter(|b|b.starts_with(&[255,216,255]) && b.ends_with(&[255,217]));
    bytes.ok_or_else(||ApiError::bad("图片无效或过大，请重新裁剪。"))
}

fn allowed(c:&Connection,id:i64)->Result<i64,ApiError>{
    if !c.query_row("SELECT EXISTS(SELECT 1 FROM available_questions WHERE id=?1)",[id],|r|r.get::<_,bool>(0))?{
        return Err(ApiError::not_found("找不到这道题。"));
    }
    Ok(profiles::current(c)?)
}

#[derive(Deserialize)]
pub struct View { #[serde(default)] source:bool }

pub async fn get(State(st):State<AppState>,Path(id):Path<i64>,Query(view):Query<View>)->Result<Json<Value>,ApiError>{
    let images={
        let c=st.db.lock().unwrap();
        let uid=allowed(&c,id)?;
        let mut stmt=c.prepare_cached("SELECT m.slot,p.jpeg FROM study_media m JOIN study_photos p ON p.id=m.photo
            WHERE m.qid=?1 AND m.uid=?2 AND (m.slot='source')=?3 ORDER BY m.slot")?;
        let rows=stmt.query_map(params![id,uid,view.source],|r|Ok((r.get::<_,String>(0)?,r.get::<_,Vec<u8>>(1)?)))?;
        rows.collect::<rusqlite::Result<Vec<_>>>()?
    };
    let mut result=json!({});
    for (slot,bytes) in images {result[slot]=json!(format!("{}{}",PREFIX,STANDARD.encode(bytes)));}
    Ok(Json(result))
}

#[derive(Deserialize)]
pub struct Attachment {slot:String, data:Option<String>}

pub async fn set(State(st):State<AppState>,Path(id):Path<i64>,Json(req):Json<Attachment>)->Result<Json<Value>,ApiError>{
    let slot=req.slot.as_str();
    let image=req.data.as_deref().map(jpeg).transpose()?;
    if slot!="stem" && !(slot=="source"&&image.is_none()) && !(slot.len()==1 && slot.as_bytes()[0].is_ascii_uppercase()){
        return Err(ApiError::bad("请选择题干或选项。"));
    }
    let mut c=st.db.lock().unwrap();
    let tx=c.transaction()?;
    let uid=allowed(&tx,id)?;
    tx.execute("DELETE FROM study_media WHERE qid=?1 AND uid=?2 AND slot=?3", params![id,uid,slot])?;
    if let Some(bytes)=image{
        let size:i64=tx.query_row("SELECT COALESCE(sum(length(jpeg)),0) FROM study_media m JOIN study_photos p ON p.id=m.photo
            WHERE m.qid=?1 AND m.uid=?2 AND m.slot!='source'",params![id,uid],|r|r.get(0))?;
        if size + bytes.len() as i64 > 6*1024*1024 {return Err(ApiError::bad("单题配图已超过 6 MB，请先裁剪。"));}
        let photo=tx.prepare_cached("INSERT INTO study_photos(jpeg) VALUES(?1)")?.insert([bytes])?;
        tx.execute("INSERT INTO study_media VALUES(?1,?2,?3,?4)",params![id,uid,slot,photo])?;
    }
    tx.commit()?;
    Ok(Json(json!({"ok":true})))
}

#[derive(Deserialize)]
pub struct Pages {
    pub images:Vec<String>,
    pub source:Vec<usize>,
    #[serde(skip)]
    ids:Vec<i64>,
}
impl Pages {
    // 在导入事务内按需存储。跳过的重复题、坏行和没有引用的页都不写入。
    pub fn link(&mut self,c:&Connection,index:usize,qid:i64)->Result<(),ApiError>{
        let page=*self.source.get(index).ok_or_else(||ApiError::bad("缺少题目对应的页号。"))?;
        if page==0 {return Ok(());}
        if page>self.images.len() || self.images.len()>12 {return Err(ApiError::bad("来源页与题目不匹配。"));}
        if self.ids.is_empty(){self.ids.resize(self.images.len(),0);}
        let id=&mut self.ids[page-1];
        if *id==0 {
            *id=c.prepare_cached("INSERT INTO study_photos(jpeg) VALUES(?1)")?
                .insert([jpeg(&self.images[page-1])?])?;
        }
        c.prepare_cached("INSERT INTO study_media(qid,uid,slot,photo) SELECT ?1,uid,'source',?2 FROM study_current")?
            .execute(params![qid,*id])?;
        Ok(())
    }
}
