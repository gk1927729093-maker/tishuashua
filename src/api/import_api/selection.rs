//! 选择范围使用预检原始下标。行号只用于报告，原图的下标也始终按完整预检计算。
use super::{ApiError, ParsedRow};
use crate::api::{profiles, recovery};
use rusqlite::{params, Connection};
use serde::{Deserialize,Serialize};
use sha2::{Digest,Sha256};
use std::collections::HashMap;

// 省略表示兼容旧客户端。显式 null 不能当成全选。
pub(crate) fn selected_indices<'de, D: serde::Deserializer<'de>>(d: D)
    -> Result<Option<Vec<usize>>, D::Error> {
    Vec::<usize>::deserialize(d).map(Some)
}

// 只在新批次保存一份摘要和导入前的作答序号，不复制新增题正文、用户笔记或作答。
#[derive(Deserialize,Serialize)]
pub(super) struct UndoGuard {
    owner:i64,
    last_answer:i64,
    previous:i64,
    first:i64,
    last:i64,
    pub(super) inserted:usize,
    digest:String,
}

fn digest(db:&Connection,bank:i64,job:i64,first:i64,last:i64)->Result<String,ApiError> {
    if first==0 { return Ok(String::new()); }
    // 事务内新增题号连续增长。按主键读取这一小段，避免追加几道题还得扫描整库。
    let mut stmt=db.prepare_cached(&format!(
        "SELECT json_array(id,sort_index,{}) FROM questions
         WHERE id BETWEEN ?1 AND ?2 AND +bank_id=?3 AND +import_batch_id=?4 ORDER BY id",recovery::FIELDS))?;
    let mut rows=stmt.query(params![first,last,bank,job])?;
    let mut hash=Sha256::new();
    while let Some(row)=rows.next()? {
        hash.update(row.get::<_,String>(0)?.as_bytes());
    }
    Ok(format!("{:x}",hash.finalize()))
}

impl UndoGuard {
    pub(super) fn capture(db:&Connection,bank:i64,job:i64,ids:&[i64])->Result<Self,ApiError>{
        let owner=profiles::current(db)?;
        let (last_answer,previous)=db.query_row("SELECT
            COALESCE((SELECT seq FROM sqlite_sequence WHERE name='answer_records'),0),
            (SELECT count(*) FROM import_previous WHERE job=?1 AND uid=?2)",
            params![job,owner],|r|Ok((r.get(0)?,r.get(1)?)))?;
        let first=ids.first().copied().unwrap_or(0);
        let last=ids.last().copied().unwrap_or(0);
        Ok(Self{owner,last_answer,previous,first,last,inserted:ids.len(),digest:digest(db,bank,job,first,last)?})
    }

    pub(super) fn restore(&self,db:&Connection,bank:i64,job:i64)->Result<usize,ApiError>{
        if self.owner!=profiles::current(db)? {
            return Err(ApiError::conflict("请在导入时的学习空间中撤销。"));
        }
        if self.digest!=digest(db,bank,job,self.first,self.last)? {
            return Err(ApiError::conflict("新增的题目已修改或已移除，已取消整批撤销。"));
        }
        // 导入前已经存在的答题记录、收藏和笔记不影响还原。导入后使用过的题不可直接撤销。
        let used=db.prepare_cached("WITH affected(id,added) AS (
            SELECT id,1 FROM questions WHERE bank_id=?1 AND import_batch_id=?2
            UNION ALL SELECT qid,0 FROM import_previous WHERE job=?2 AND uid=?3
        ) SELECT EXISTS(SELECT 1 FROM affected t WHERE
            EXISTS(SELECT 1 FROM answer_records WHERE question_id=t.id AND id>?4 AND omitted=0) OR
            EXISTS(SELECT 1 FROM study_saved_answer_records WHERE question_id=t.id AND id>?4 AND omitted=0) OR
            EXISTS(SELECT 1 FROM question_trash WHERE uid=?3 AND qid=t.id) OR
            (t.added AND (
                EXISTS(SELECT 1 FROM questions WHERE id=t.id AND (bookmarked OR note<>'')) OR
                EXISTS(SELECT 1 FROM wrong_questions WHERE question_id=t.id) OR
                EXISTS(SELECT 1 FROM review_flags WHERE qid=t.id AND uid=?3) OR
                EXISTS(SELECT 1 FROM study_media WHERE qid=t.id AND uid=?3 AND slot<>'source') OR
                EXISTS(SELECT 1 FROM study_cards WHERE peer=t.id AND uid=?3)
            ))
        ) OR EXISTS(SELECT 1 FROM exams WHERE bank_id=?1 AND status='ongoing' AND
            EXISTS(SELECT 1 FROM json_each(question_ids) WHERE value IN (SELECT id FROM affected)))")?
            .query_row(params![bank,job,self.owner,self.last_answer], |r|r.get::<_,bool>(0))?;
        if used {
            return Err(ApiError::conflict("这批题已有新的学习记录、移入回收站或正在考试中使用，已取消整批撤销。"));
        }
        if self.previous==0 {return Ok(0);}
        recovery::restore_fields(db,job,Some(self.previous))
    }
}

pub(crate) struct Selection<'a> {
    pub(super) rows: &'a [ParsedRow],
    pub(super) count: usize,
    picked: Option<Vec<bool>>,
    notices: HashMap<usize, String>,
}

impl<'a> Selection<'a> {
    pub(crate) fn all(rows: &'a [ParsedRow]) -> Self {
        Self { rows, count:rows.len(), picked:None, notices:HashMap::new() }
    }

    pub(crate) fn new(rows: &'a [ParsedRow], indices: Option<&[usize]>) -> Result<Self, ApiError> {
        let Some(indices) = indices else { return Ok(Self::all(rows)) };
        if indices.is_empty() { return Err(ApiError::bad("请至少选择一道题。")); }
        let mut picked = vec![false; rows.len()];
        for &index in indices {
            let slot = picked.get_mut(index).ok_or_else(||ApiError::bad("题号超出当前预检范围，请重新选择。"))?;
            if *slot { return Err(ApiError::bad("选择中有重复题号，请重新选择。")); }
            *slot = true;
        }
        let mut selection=Self{rows,count:indices.len(),picked:Some(picked),notices:HashMap::new()};
        selection.verify_groups(Self::groups(rows))?;
        let mut exact = HashMap::new();
        let mut prompts = HashMap::new();
        let mut valid = false;
        for (index,row) in rows.iter().enumerate() {
            if !selection.includes(index) || !row.is_importable() { continue; }
            valid = true;
            // 未选中的行不能让第一道入选题变成重复题。不同答案保留为独立题并提示核查。
            if let Some(first) = exact.get(row.fingerprint.as_str()) {
                selection.notices.insert(index,format!("疑似与第 {first} 行重复"));
            } else {
                exact.insert(row.fingerprint.as_str(),row.row);
                let key=crate::question::fingerprint(&row.qtype,&row.stem,&row.options,"");
                let first=prompts.entry(key).or_insert(row);
                if first.answer!=row.answer {
                    selection.notices.insert(index,format!("疑似与第 {} 行同题异答，请核对原文",first.row));
                }
            }
        }
        if !valid {return Err(ApiError::bad("所选题目都需要修正，尚未写入题库。"));}
        Ok(selection)
    }

    pub(crate) fn groups(rows:&'a [ParsedRow])->impl Iterator<Item=Option<usize>>+'a {
        let mut first=HashMap::new();
        rows.iter().enumerate().map(move |(index,row)|{
            let passage=crate::english::split(&row.qtype,&row.stem).0;
            if passage.is_empty(){return None;}
            let key=(row.qtype.as_str(),row.chapter.as_str(),passage);
            Some(*first.entry(key).or_insert(index))
        })
    }

    // 修正时同时核对预检原组和修正后分组，避免改章节或材料后原组被部分导入。
    pub(crate) fn verify_groups(&self,groups:impl IntoIterator<Item=Option<usize>>)->Result<(),ApiError> {
        let Some(picked)=&self.picked else {return Ok(())};
        for (index,first) in groups.into_iter().enumerate() {
            let Some(first)=first else {continue};
            if first>index || picked[first]!=picked[index] {
                return Err(ApiError::bad(format!("第 {} 题与其他题目共用材料，请整组选择。",index+1)));
            }
            if picked[index] && !self.rows[index].is_importable() {
                return Err(ApiError::bad(format!("共用材料的第 {} 题有错误，请修正或取消整组选择。",index+1)));
            }
        }
        Ok(())
    }

    pub(super) fn explicit(&self) -> bool { self.picked.is_some() }
    pub(super) fn includes(&self, index:usize) -> bool {
        self.picked.as_ref().is_none_or(|p|p[index])
    }
    pub(super) fn warnings(&self,index:usize) -> Vec<&str> {
        self.rows[index].warnings.iter()
            .filter(|w|!self.explicit() || !w.starts_with("疑似与第"))
            .chain(self.notices.get(&index)).map(String::as_str).collect()
    }
}
