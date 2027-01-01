//! 本地文件只解析一次。把预检通过的规范化行短暂留在内存中，确认时只传入改过的题。
//! 不把草稿写入数据库，放弃、导入成功或超时后释放。缺少缓存时前端可用规范化行校验提交。
use super::{ai_api::RecheckRow, import_api::commit_rows, ApiError, AppState};
use crate::{parse_progress as progress, ai, extract, import::{self, ParsedRow}};
use axum::{body::Bytes, extract::{Path, Query, State}, http::{header, HeaderMap}, response::IntoResponse, Extension, Json};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{collections::VecDeque, sync::{Arc, Mutex}, time::{Duration, Instant}};

const MAX_TICKETS: usize = 4;
const MAX_BYTES: usize = 16 * 1024 * 1024;
const TTL: Duration = Duration::from_secs(20 * 60);

#[derive(Clone, Default)]
pub struct Cache(Arc<Mutex<VecDeque<Batch>>>,progress::Jobs);
struct Batch {
    uid:i64,
    ticket: String,
    name: String,
    format: &'static str,
    rows: Vec<ParsedRow>,
    originals: import::Originals,
    added: Instant,
    bytes: usize,
}
impl Cache {
    fn insert(&self, batch: Batch) {
        if batch.bytes > MAX_BYTES {return;}
        let mut q = self.0.lock().unwrap();
        q.retain(|b| b.added.elapsed() < TTL);
        while q.len() >= MAX_TICKETS || q.iter().map(|b|b.bytes).sum::<usize>()+batch.bytes > MAX_BYTES {
            q.pop_front();
        }
        q.push_back(batch);
    }
    fn take_owned(&self, ticket:&str, uid:i64) -> Result<Option<Batch>,ApiError>{
        let mut q=self.0.lock().unwrap();
        q.retain(|b| b.added.elapsed()<TTL);
        let Some(at)=q.iter().position(|b|b.ticket==ticket) else{return Ok(None)};
        if q[at].uid!=uid{return Err(ApiError::conflict("账号已切换，请重新预检。"))}
        Ok(q.remove(at))
    }
    // 查阅不续期、不取走票据。过期、取消和成功导入后不能再读取原文。
    fn original(&self,request:&Original,uid:i64)->Result<Option<String>,ApiError>{
        let mut queue=self.0.lock().unwrap();
        queue.retain(|b|b.added.elapsed()<TTL);
        let Some(batch)=queue.iter().find(|b|b.ticket==request.ticket)else{return Ok(None)};
        if batch.uid!=uid{return Err(ApiError::conflict("学习空间已切换，请重新预检。"))}
        Ok(batch.originals.get(request.index).map(str::to_owned))
    }
    #[cfg(test)]
    fn take(&self,ticket:&str)->Option<Batch>{self.take_owned(ticket,0).ok().flatten()}
}

#[derive(Deserialize)]
pub struct Source {
    kind: String,
    #[serde(default)]
    name: String,
    progress:Option<String>,
}

/// 一整份试题都没有某个可选字段时，只在摘要里提示，不在每一道题上重复警告。
pub(super) fn summarize(rows: &mut [ParsedRow]) -> Vec<&'static str> {
    if rows.len()<2 {return Vec::new();}
    let no_explanation = rows.iter().all(|r|r.explanation.is_empty());
    let no_knowledge = rows.iter().all(|r|r.knowledge.is_empty());
    for r in rows {
        r.warnings.retain(|w| !(no_explanation && w=="解析为空" || no_knowledge && w=="知识点为空"));
        if r.warnings.is_empty() && r.status=="warn" { r.status="ok".into(); }
    }
    let mut omitted=Vec::new();
    if no_explanation {omitted.push("解析");}
    if no_knowledge {omitted.push("知识点");}
    omitted
}

#[derive(Serialize)]
struct Preview<'a> {
    ticket: &'a str,
    format: &'static str,
    omitted: Vec<&'static str>,
    importable: usize,
    rows: &'a [ParsedRow],
    // 没有本地可用结果时，原文保留给用户检查，再决定是否请求 AI。
    #[serde(skip_serializing_if="Option::is_none")]
    extracted: Option<&'a str>,
}

#[cfg(test)]
fn parse(src:Source,body:Bytes,cache:Cache)->Result<Vec<u8>,ApiError>{parse_file(src,body,cache,0)}

fn parse_file(src:Source, body:Bytes, cache:Cache,uid:i64) -> Result<Vec<u8>,ApiError> {
    if body.is_empty() {return Err(ApiError::bad("文件内容为空"));}
    progress::step("正在读取文件",0,0).map_err(ApiError::bad)?;
    let doc=if matches!(src.kind.as_str(),"docx"|"pdf"){
        Some(extract::located(&body,&src.kind).map_err(ApiError::bad)?)
    }else{None};
    let mut originals=import::Originals::default();
    let (mut rows,format)=if src.kind=="xlsx"{
        (import::parse_xlsx_rows(&body,Some(&mut originals)).map_err(ApiError::bad)?,"xlsx")
    }else{
        let text;
        let raw=if let Some(doc)=&doc {
            doc.text.as_str()
        }else if src.kind=="text"{
            text=String::from_utf8_lossy(&body);
            text.as_ref()
        }else{return Err(ApiError::bad("暂不支持这种文件格式"));};
        if raw.trim().is_empty(){return Err(ApiError::bad("没有可提取的文字，扫描件请先转换为文字。"));}
        let format=import::detect_format(raw);
        let parsed=match &doc{
            Some(d)=>import::parse_document(d,Some(format)),
            None=>import::parse_content(raw,Some(format)),
        };
        progress::step("正在核对题目",0,0).map_err(ApiError::bad)?;
        let rows=match parsed{
            Ok(rows)=>rows,
            Err(_) if doc.is_some()=>Vec::new(),
            Err(e)=>return Err(ApiError::bad(e)),
        };
        let source=match src.kind.as_str(){"docx"=>"docx","pdf"=>"pdf",_=>format};
        (rows,source)
    };
    progress::step("正在生成预览",rows.len(),rows.len()).map_err(ApiError::bad)?;
    let omitted = summarize(&mut rows);
    let importable = rows.iter().filter(|r|r.is_importable()).count();
    let ticket = format!("{:032x}",rand::random::<u128>());
    let payload = serde_json::to_vec(&Preview{
        ticket:&ticket, format, omitted, importable, rows:&rows,
        extracted:doc.as_ref().filter(|_|importable==0).map(|d|d.text.as_str()),
    })?;
    let mut bytes = payload.len()+rows.len()*std::mem::size_of::<ParsedRow>();
    if bytes<=MAX_BYTES && !rows.is_empty() {
        if let Some(doc)=&doc {originals.document(&doc.text,&rows);}
        if originals.memory()>MAX_BYTES-bytes {originals=Default::default();}
        bytes+=originals.memory();
        progress::publish(&ticket,||cache.insert(Batch{uid,ticket:ticket.clone(),name:src.name,format,rows,originals,added:Instant::now(),bytes})).map_err(ApiError::bad)?;
        let weak=Arc::downgrade(&cache.0);
        tokio::spawn(async move {
            tokio::time::sleep(TTL).await;
            if let Some(q)=weak.upgrade(){q.lock().unwrap().retain(|b|b.ticket!=ticket);}
        });
    }
    progress::step("正在生成预览",0,0).map_err(ApiError::bad)?;
    Ok(payload)
}

pub async fn prepare(
    State(st): State<AppState>, Extension(cache): Extension<Cache>, Query(src): Query<Source>,
    headers:HeaderMap, body:Bytes,
) -> Result<impl IntoResponse,ApiError>{
    let uid=super::profiles::current(&st.db.lock().unwrap())?;
    if headers.get("x-tss-profile").is_some_and(|p|p.to_str().ok().and_then(|s|s.parse::<i64>().ok())!=Some(uid)){
        return Err(ApiError::conflict("账号已切换，请重新预检。"));
    }
    let job=src.progress.as_ref().map(|id|cache.1.start(uid,id)).transpose().map_err(ApiError::bad)?;
    let data=tokio::task::spawn_blocking(move||{
        let run=||parse_file(src,body,cache,uid);
        if let Some(job)=job{job.run(run)}else{run()}
    }).await.map_err(|_|ApiError::bad("文件无法解析，请检查文件格式"))??;
    if super::profiles::current(&st.db.lock().unwrap())?!=uid{return Err(ApiError::conflict("账号已切换，请重新预检。"))}
    Ok(([(header::CONTENT_TYPE,"application/json"),(header::CACHE_CONTROL,"no-store")],data))
}
pub async fn status(State(st):State<AppState>,Extension(cache):Extension<Cache>,Path(id):Path<String>)->Result<Json<Value>,ApiError>{
    let uid=super::profiles::current(&st.db.lock().unwrap())?;
    Ok(Json(cache.1.status(uid,&id).map_err(ApiError::bad)?))
}
pub async fn cancel(State(st):State<AppState>,Extension(cache):Extension<Cache>,Path(id):Path<String>)->Result<Json<Value>,ApiError>{
    let uid=super::profiles::current(&st.db.lock().unwrap())?;
    if let Some(ticket)=cache.1.cancel(uid,id).map_err(ApiError::bad)?{cache.take_owned(&ticket,uid)?;}
    Ok(Json(json!({"cancelled":true})))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Original{ticket:String,index:usize}
pub async fn original(
    State(st):State<AppState>,Extension(cache):Extension<Cache>,headers:HeaderMap,Json(input):Json<Original>,
)->Result<Json<Value>,ApiError>{
    let db=st.db.lock().unwrap();
    let uid=super::profiles::current(&db)?;
    if headers.get("x-tss-profile").is_some_and(|v|v.to_str().ok().and_then(|s|s.parse::<i64>().ok())!=Some(uid)){
        return Err(ApiError::conflict("学习空间已切换，请重新预检。"));
    }
    Ok(Json(json!({"text":cache.original(&input,uid)?})))
}

#[derive(Deserialize)]
pub struct Confirm {
    ticket: String,
    #[serde(default,deserialize_with="super::import_api::selected_indices")]
    selected_indices: Option<Vec<usize>>,
    bank_name: Option<String>,
    bank_id: Option<i64>,
    #[serde(default)]
    strategy: String,
    #[serde(default)]
    edits: Vec<RecheckRow>,
    #[serde(default)]
    discard: bool,
}

pub async fn confirm(
    State(st): State<AppState>, Extension(cache): Extension<Cache>, Json(req): Json<Confirm>,
) -> Result<Json<Value>, ApiError> {
    let uid=super::profiles::current(&st.db.lock().unwrap())?;
    let Some(mut batch) = cache.take_owned(&req.ticket,uid)? else {return Ok(Json(json!({"expired":true})));};
    if req.discard {return Ok(Json(json!({"discarded":true})));}
    tokio::task::spawn_blocking(move || {
        let mut previous=Vec::with_capacity(req.edits.len());
        let result = (|| {
            let original=(req.selected_indices.is_some() && !req.edits.is_empty())
                .then(||super::import_api::Selection::groups(&batch.rows).collect::<Vec<_>>());
            if !req.edits.is_empty() {
                // 原行号不一定连续，同一行也可能解析出多题。新版按原下标定位，旧版仅接受唯一行号。
                let mut by_row=std::collections::HashMap::new();
                if req.edits.iter().any(|edit|edit.index.is_none()) {
                    for (i,r) in batch.rows.iter().enumerate() {
                        by_row.entry(r.row).and_modify(|v|*v=None).or_insert(Some(i));
                    }
                }
                let mut seen=std::collections::HashSet::new();
                for edit in req.edits {
                    let mismatch=||ApiError::bad("修正记录与当前预检不匹配，请重新选择题目。");
                    let index=edit.index.or_else(||by_row.get(&edit.row?).copied().flatten()).ok_or_else(mismatch)?;
                    let target=batch.rows.get_mut(index).ok_or_else(mismatch)?;
                    if !seen.insert(index)||edit.row.is_some_and(|n|n!=target.row){return Err(mismatch());}
                    let mut next=import::finalize_ai_row(target.row,&edit.q);
                    if edit.q.source.is_empty(){next.source.clone_from(&target.source);}
                    next.original_no.clone_from(&target.original_no);
                    next.location.clone_from(&target.location);
                    previous.push((index,std::mem::replace(target,next)));
                }
                if req.selected_indices.is_none() {
                    for r in &mut batch.rows {
                        r.warnings.retain(|w|!w.starts_with("疑似与第"));
                        if r.warnings.is_empty() && r.status=="warn"{r.status="ok".into();}
                    }
                    import::mark_duplicates(&mut batch.rows);
                }
                summarize(&mut batch.rows);
            }
            let selection=super::import_api::Selection::new(&batch.rows,req.selected_indices.as_deref())?;
            if let Some(groups)=original {selection.verify_groups(groups)?;}
            let conn = st.db.lock().unwrap();
            if uid!=super::profiles::current(&conn)? {return Err(ApiError::conflict("已切换账号，请重新预检。"));}
            commit_rows(&conn,selection,(batch.format,&batch.name),None,req.bank_id,req.bank_name.as_deref(),&req.strategy)
        })();
        if result.is_err(){
            for (index,row) in previous {batch.rows[index]=row;}
            cache.insert(batch);
        }
        result.map(Json)
    }).await.map_err(|_|ApiError::internal("写入未完成，请检查题库与导入记录"))?
}

#[derive(Deserialize)]
pub struct AiText {content:String}

/// 仅做本地切分。AI 每次接收当前段，无需随每次请求重复上传并重新切分整篇文档。
pub async fn parts(Json(src):Json<AiText>) -> Result<Json<Vec<String>>,ApiError> {
    let chunks=ai::split_chunks(src.content.trim());
    if chunks.is_empty(){return Err(ApiError::bad("请先选择文件或粘贴文字"));}
    if chunks.len()>ai::MAX_TOTAL_CHUNKS {
        return Err(ApiError::bad(format!("文档分为 {} 段，超过单次上限 {} 段，请按章节拆分。",chunks.len(),ai::MAX_TOTAL_CHUNKS)));
    }
    Ok(Json(chunks))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db;

    fn batch(name: &str, bytes: usize) -> Batch {
        Batch {uid:0,ticket:name.into(),name:name.into(),format:"text",rows:Vec::new(),originals:Default::default(),added:Instant::now(),bytes}
    }

    #[tokio::test]
    async fn original_is_scoped_bounded_and_released_with_the_ticket(){
        let cache=Cache::default();
        let file=crate::extract::tests::make_docx("<w:p/><w:p><w:r><w:t>第12题 （判断）合成原文。</w:t></w:r></w:p><w:p><w:r><w:t>答案：错</w:t></w:r></w:p>");
        let src=Source{kind:"docx".into(),name:"合成.docx".into(),progress:None};
        let data=parse_file(src,file.into(),cache.clone(),7).unwrap();
        let pv:Value=serde_json::from_slice(&data).unwrap();
        let mut q=Original{ticket:pv["ticket"].as_str().unwrap().to_owned(),index:0};
        assert!(cache.original(&q,0).is_err());
        assert!(cache.original(&q,8).is_err());
        assert!(cache.original(&q,7).unwrap().unwrap().contains("合成原文"));
        q.index=1;
        assert!(cache.original(&q,7).unwrap().is_none());
        q.index=0;
        assert!(cache.take_owned(&q.ticket,7).unwrap().is_some());
        assert!(cache.original(&q,7).unwrap().is_none());
        let mut old=batch("expired",12);
        old.added-=TTL;
        cache.insert(old);
        assert!(cache.original(&Original{ticket:"expired".into(),index:0},0).unwrap().is_none());
        assert!(cache.0.lock().unwrap().is_empty());
    }

    #[test]
    fn tickets_are_bounded_expire_and_can_be_used_only_once() {
        let cache = Cache::default();
        cache.insert(batch("too-big", MAX_BYTES+1));
        assert!(cache.take("too-big").is_none());
        for n in 0..=MAX_TICKETS {cache.insert(batch(&n.to_string(), 100));}
        assert!(cache.take("0").is_none());
        assert!(cache.take("1").is_some());
        assert!(cache.take("1").is_none());
        cache.insert(batch("full", MAX_BYTES));
        assert!(cache.take("2").is_none());
        assert!(cache.take("full").is_some());
        let mut old = batch("old", 10);
        old.added -= TTL;
        cache.insert(old);
        assert!(cache.take("old").is_none());
    }

    #[tokio::test]
    async fn edit_original_line_rechecks_duplicates_and_discard_never_writes() {
        let cache = Cache::default();
        let state = AppState{db:Arc::new(Mutex::new(db::open(":memory:"))),cloud_token:None};
        let create = || {
            let src = Source {kind:"text".into(),name:"测试.txt".into(),progress:None};
            let data = parse(src, Bytes::from("判断题\n1. 甲成立。【对】\n\n2. 乙成立。【错】"), cache.clone()).unwrap_or_else(|e|panic!("{}",e.message));
            serde_json::from_slice::<Value>(&data).unwrap()
        };
        let send = |params: Value| confirm(State(state.clone()), Extension(cache.clone()), Json(serde_json::from_value(params).unwrap()));
        let abandoned = create();
        let cancelled = send(json!({"ticket":abandoned["ticket"],"discard":true})).await.unwrap_or_else(|e|panic!("{}",e.message));
        assert_eq!(cancelled["discarded"], true);
        assert_eq!(state.db.lock().unwrap().query_row("SELECT COUNT(*) FROM banks",[],|r|r.get::<_,i64>(0)).unwrap(), 0);
        let pv = create();
        assert_eq!(pv["importable"],2, "{pv}");
        assert_eq!(pv["rows"][1]["row"],4);
        let commit = json!({"ticket":pv["ticket"], "bank_name":"计数", "edits":[
            {"row":4, "qtype":"judge","stem":pv["rows"][0]["stem"], "answer":"对"}
        ]});
        let res = send(commit.clone()).await.unwrap_or_else(|e|panic!("{}",e.message));
        assert_eq!(res["inserted"], 1, "{res:?}");
        assert_eq!(res["skipped"], 1);
        let again = send(commit).await.unwrap_or_else(|e|panic!("{}",e.message));
        assert_eq!(again["expired"],true);
        assert_eq!(state.db.lock().unwrap().query_row("SELECT COUNT(*) FROM questions",[],|r|r.get::<_,i64>(0)).unwrap(), 1);
    }
}
