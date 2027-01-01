//! 只索引公开题库的可见元数据。发布和撤回与索引变动共用事务。
use super::ApiError;
use rusqlite::{params, params_from_iter, Connection};
use serde_json::{json, Value};
use std::collections::BTreeSet;
use unicode_normalization::UnicodeNormalization;

fn fold(s: &str) -> String {
    s.nfkc()
        .flat_map(char::to_lowercase)
        .filter(|c| {
            !matches!(
                *c,
                '\u{feff}' | '\u{200b}' | '\u{200c}' | '\u{200d}' | '\u{2060}'
            )
        })
        .collect()
}
fn compact(s: &str) -> String {
    s.chars()
        .filter(|c| !c.is_whitespace() && !"-—–‐.·•，、,：:《》【】[]（）()「」“”‘’/".contains(*c))
        .collect()
}
fn terms(query: &str) -> Vec<String> {
    let q = fold(query);
    let mut terms = BTreeSet::new();
    for word in q.split_whitespace() {
        let term = compact(word);
        if !term.is_empty() {
            terms.insert(term);
        }
    }
    if terms.is_empty() && !q.trim().is_empty() {
        terms.insert(q.trim().into());
    }
    terms.into_iter().collect()
}
fn searchable(input: &str) -> String {
    let raw = fold(input);
    let mut result = raw.clone();
    let flat = compact(&raw);
    result.push('\n');
    result.push_str(&flat);
    // 只补充常用课程别称。保留原文及字面符号，避免把 %、_、C++ 当成通配符。
    for (full, abbr) in [
        ("近现代史", "近代史"),
        ("高等数学", "高数"),
        ("线性代数", "线代"),
        ("马克思主义基本原理", "马原"),
        ("思想道德与法治", "思修"),
        ("概率论与数理统计", "概率论"),
        ("大学英语四级", "cet4英语四级四级英语"),
        ("大学英语六级", "cet6英语六级六级英语"),
        ("英语四级", "cet4四级英语"),
        ("英语六级", "cet6六级英语"),
        ("cet4", "英语四级四级英语"),
        ("cet6", "英语六级六级英语"),
    ] {
        if flat.contains(full) {
            result.push('\n');
            result.push_str(&flat.replace(full, abbr));
        }
    }
    result
}
pub(super) fn init(db: &Connection) -> rusqlite::Result<()> {
    db.execute_batch("CREATE TABLE IF NOT EXISTS plaza_index(
        id INTEGER PRIMARY KEY REFERENCES cloud_banks(id) ON DELETE CASCADE,title TEXT NOT NULL,terms TEXT NOT NULL,kinds TEXT NOT NULL DEFAULT '');
        CREATE TRIGGER IF NOT EXISTS clear_plaza_index AFTER UPDATE OF name,description,payload,published_at ON cloud_banks
        BEGIN DELETE FROM plaza_index WHERE id=NEW.id;END;
        DELETE FROM plaza_index WHERE id NOT IN (SELECT id FROM cloud_banks WHERE account_id>0 AND published_at IS NOT NULL);")?;
    if !db.query_row("SELECT EXISTS(SELECT 1 FROM pragma_table_info('plaza_index') WHERE name='kinds')",[],|r|r.get::<_,bool>(0))? {
        // 调用方在账号库升级事务内执行。仅重建公开元数据索引。
        db.execute_batch("ALTER TABLE plaza_index ADD COLUMN kinds TEXT NOT NULL DEFAULT ''; DELETE FROM plaza_index;")?;
    }
    let mut stmt=db.prepare("SELECT id FROM cloud_banks WHERE published_at IS NOT NULL AND account_id>0 AND id NOT IN (SELECT id FROM plaza_index)")?;
    let missing = stmt
        .query_map([], |r| r.get::<_, i64>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for id in missing {
        index(db, id)?;
    }
    Ok(())
}
pub(super) fn index(db: &Connection, id: i64) -> rusqlite::Result<()> {
    let (name,description,payload):(String,String,String)=db.query_row(
        "SELECT name,description,payload FROM cloud_banks WHERE id=?1 AND account_id>0 AND published_at IS NOT NULL",
        [id],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?)))?;
    let mut fields = BTreeSet::new();
    let mut kinds=BTreeSet::new();
    fields.insert(searchable(&name));
    fields.insert(searchable(&description));
    if let Ok(rows) = serde_json::from_str::<Vec<Value>>(&payload) {
        let mut tags = BTreeSet::new();
        for q in &rows {
            for k in ["chapter", "knowledge", "tags"] {
                if let Some(value) = q
                    .get(k)
                    .and_then(Value::as_str)
                    .filter(|s| !s.trim().is_empty())
                {
                    tags.insert(value);
                }
            }
            if let Some(k)=q["qtype"].as_str() {
                kinds.insert(k.to_owned());
                tags.insert(crate::models::type_label(k));
            }
            match q["qtype"].as_str() {
                Some("reading") => {
                    tags.insert("英语阅读理解 仔细阅读 Reading comprehension");
                }
                Some("word_bank") => {
                    tags.insert("选词填空 Word bank");
                }
                Some("listening") => {
                    tags.insert("英语听力理解 听力短文 Listening");
                }
                Some("translation") => {
                    tags.insert("英语翻译 Translation");
                }
                Some("cloze") => {
                    tags.insert("完形填空 Cloze");
                }
                _ => {}
            }
        }
        for tag in tags {
            fields.insert(searchable(tag));
        }
    }
    let text = fields.into_iter().collect::<Vec<_>>().join("\n");
    db.execute(
        "INSERT OR REPLACE INTO plaza_index(id,title,terms,kinds) VALUES(?1,?2,?3,?4)",
        params![id, compact(&fold(&name)), text,format!("|{}|",kinds.into_iter().collect::<Vec<_>>().join("|"))],
    )?;
    Ok(())
}
#[cfg(any(test,feature="web-admin"))]
pub(super) fn find(db: &Connection, query: &str, page: i64) -> Result<Value, ApiError> {
    filtered(db,query,page,"",0)
}
pub(super) fn filtered(db:&Connection,query:&str,page:i64,kind:&str,days:u16)->Result<Value,ApiError>{
    scoped(db,query,page,kind,days,None)
}
pub(super) fn scoped(db:&Connection,query:&str,page:i64,kind:&str,days:u16,mine:Option<(i64,&str)>)->Result<Value,ApiError>{
    const PAGE: i64 = 20;
    let mut keys = terms(query);
    let mut filter=String::from("FROM cloud_banks b JOIN plaza_index s ON s.id=b.id WHERE b.account_id>0 AND b.published_at IS NOT NULL");
    for i in 1..=keys.len() {
        filter.push_str(&format!(" AND instr(s.terms,?{i})>0"));
    }
    if !kind.is_empty(){
        keys.push(format!("|{kind}|"));
        filter.push_str(&format!(" AND instr(s.kinds,?{})>0",keys.len()));
    }
    if days>0{
        keys.push(format!("-{days} days"));
        filter.push_str(&format!(" AND b.updated_at>=datetime('now','localtime',?{})",keys.len()));
    }
    // 在计数和分页之前应用个人范围，避免只过滤首屏造成漏检。
    if let Some((uid,scope))=mine {
        let condition=match scope {
            "favorites"=>"m.favorite=1",
            "subscriptions"=>"m.seen IS NOT NULL",
            "updates"=>"m.seen<b.revision",
            "all"=>"",
            _=>return Err(ApiError::bad("请选择有效的广场范围。")),
        };
        if !condition.is_empty(){
            keys.push(uid.to_string());
            filter.push_str(&format!(" AND EXISTS(SELECT 1 FROM plaza_marks m WHERE m.bank=b.id AND m.uid=?{} AND {condition})",keys.len()));
        }
    }
    let total: i64 = db.query_row(
        &format!("SELECT count(*) {filter}"),
        params_from_iter(&keys),
        |r| r.get(0),
    )?;
    let mut rank = String::new();
    if !query.trim().is_empty() {
        let all = compact(&fold(query));
        let n = keys.len() + 1;
        rank=format!("CASE WHEN s.title=?{n} THEN 0 WHEN instr(s.title,?{n})=1 THEN 1 WHEN instr(s.title,?{n})>0 THEN 2 ELSE 3 END,");
        keys.push(all);
    }
    // 仅服务端启用，相关性优先。未置顶的题库保持原有时间排序。
    #[cfg(feature = "web-admin")]
    if db.table_exists(None, "web_featured")? {
        rank.push_str("coalesce((SELECT placed FROM web_featured f WHERE f.bank=b.id),0) DESC,");
    }
    let offset = page.saturating_sub(1).saturating_mul(PAGE);
    let mut stmt=db.prepare(&format!("SELECT b.id,b.name,b.description,b.color,b.question_count,b.size,b.published_at,b.downloads,b.updated_at,b.revision
          {filter} ORDER BY {rank}b.published_at DESC,b.id DESC LIMIT {PAGE} OFFSET {offset}"))?;
    let rows=stmt.query_map(params_from_iter(&keys),|r|{
        let id=r.get::<_,i64>(0)?;
        Ok((id,r.get::<_,i64>(9)?,json!({
            "id":id,"name":r.get::<_,String>(1)?, "description":r.get::<_,String>(2)?,
            "color":r.get::<_,String>(3)?, "question_count":r.get::<_,i64>(4)?, "size":r.get::<_,i64>(5)?,
            "published_at":r.get::<_,String>(6)?, "downloads":r.get::<_,i64>(7)?,"updated_at":r.get::<_,String>(8)?
        })))
    })?;
    let mut banks=Vec::new();
    for row in rows{
        let (id,revision,mut bank)=row?;
        if let Some((uid,_))=mine{
            bank["quality"]=super::plaza_quality::entry(db,uid,id,revision)?;
        }
        banks.push(bank);
    }
    let mut data=json!({"banks":banks,"total":total,"page":page,"page_size":PAGE});
    if let Some((uid,scope))=mine{
        data["quality"]=super::plaza_quality::summary(db,uid,scope)?;
    }
    Ok(data)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn searches_aliases_fullwidth_chapters_and_hides_private() {
        let db = crate::db::open(":memory:");
        db.execute_batch(r#"INSERT INTO cloud_banks(name,description,payload,account_id,published_at,created_at,updated_at) VALUES
        ('中国近现代史纲要-1834题-含解析','历史','[{"chapter":"辛亥革命","tags":"总复习","knowledge":"近代中国","answer":"非检索字段"}]',1,'2026','',''),
        ('大学英语 CET-4','基础','[{"qtype":"word_bank"}]',2,'2026','',''),
        ('未发布专题','','[]',2,NULL,'','');"#).unwrap();
        init(&db).unwrap();
        assert_eq!(filtered(&db,"",1,"word_bank",0).unwrap()["total"],1);
        assert_eq!(filtered(&db,"英语",1,"judge",0).unwrap()["total"],0);
        assert_eq!(filtered(&db,"",1,"",7).unwrap()["total"],0);
        for q in [
            "近代史",
            "中国 纲要",
            "１\u{200b}８３４",
            "总复习 辛亥",
            "近代史纲要",
            "近现代史纲要1834题 含解析",
            "CET４",
            "英语四级",
            "选词填空",
        ] {
            assert_eq!(find(&db, q, 1).ok().unwrap()["total"], 1, "{q}");
        }
        for q in ["未发布专题", "非检索字段", "%_", "不存在"] {
            assert_eq!(find(&db, q, 1).ok().unwrap()["total"], 0);
        }
        db.execute("UPDATE cloud_banks SET published_at=NULL WHERE id=1", [])
            .unwrap();
        assert_eq!(find(&db, "近代史", 1).ok().unwrap()["total"], 0);
        assert_eq!(
            db.query_row("SELECT count(*) FROM plaza_index", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            1
        );
    }
}
