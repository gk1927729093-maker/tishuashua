//! 考后短练是当前学习空间的只读推荐。不会写入考试、作答、错题或同步记录。
use super::{normalize_report, paper, split_knowledge, ApiError, AppState};
use crate::{api::profiles, english};
use axum::{
    extract::{Path, State},
    Json,
};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

const TARGET: usize = 5;
type Article = (String, String, String);

struct Pick {
    unit: usize,
    wrong: bool,
    unfinished: bool,
    flagged: bool,
    loss: f64,
    share: f64,
}

struct Selection {
    groups: Vec<usize>,
    count: usize,
    hits: usize,
    loss: f64,
}

impl Selection {
    fn summary(&self, units: &[Vec<i64>]) -> Value {
        let order = self
            .groups
            .iter()
            .flat_map(|&g| units[g].iter().copied())
            .collect::<Vec<_>>();
        json!({"count":self.count,"hits":self.hits,"ids":order})
    }
}

fn ids(value: &Value) -> HashSet<i64> {
    value
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_i64)
        .collect()
}

fn weight(report: &Value, kind: &str) -> f64 {
    if let Some(custom) = report["custom"]["points"].as_object() {
        return custom.get(kind).and_then(Value::as_f64).unwrap_or(1.0);
    }
    if report["paper60"] == true || report["max_score"] == 60 {
        return paper::value(kind);
    }
    100.0 / report["total"].as_u64().unwrap_or(1).max(1) as f64
}

fn article(kind: &str, stem: &str, chapter: &str) -> Option<Article> {
    let text = english::article(kind, stem, chapter);
    (!text.is_empty()).then(|| (kind.to_owned(), chapter.to_owned(), text.to_owned()))
}

// 同一篇材料是一整个练习单元。抽卷曾截取个别小题时，也要回原题库补齐仍然可见的同篇题。
fn expand(
    db: &Connection,
    bank: i64,
    articles: &HashMap<Article, usize>,
    units: &mut [Vec<i64>],
) -> rusqlite::Result<()> {
    if articles.is_empty() {
        return Ok(());
    }
    // 长材料会重复出现在每道小题中，只让相关章节的正文进入排序和分组。
    let chapters: HashSet<_> = articles.keys().map(|k| &k.1).collect();
    let mut s = db.prepare_cached(
        "SELECT id,qtype,stem,chapter FROM available_questions WHERE bank_id=?1
        AND qtype IN ('reading','cloze','listening','word_bank')
        AND chapter IN (SELECT value FROM json_each(?2)) ORDER BY sort_index,id",
    )?;
    let mut rows = s.query(params![bank, json!(chapters).to_string()])?;
    while let Some(r) = rows.next()? {
        let key = article(
            &r.get::<_, String>(1)?,
            &r.get::<_, String>(2)?,
            &r.get::<_, String>(3)?,
        );
        if let Some(index) = key.as_ref().and_then(|k| articles.get(k)) {
            units[*index].push(r.get(0)?);
        }
    }
    Ok(())
}

// 最多选 5 个单元。只有本轮实际选中的目标题参与统计，随材料补入的上下文题不计数、不计分。
fn plan(picks: &[Pick], units: &[Vec<i64>], mut targets: Vec<usize>) -> Selection {
    targets.sort_by(|&a, &b| picks[b].loss.total_cmp(&picks[a].loss));
    let mut selection = Selection {
        groups: Vec::new(),
        count: targets.len(),
        hits: 0,
        loss: 0.0,
    };
    let mut size = 0;
    for i in targets {
        let p = &picks[i];
        if !selection.groups.contains(&p.unit) {
            if size >= TARGET {
                continue;
            }
            selection.groups.push(p.unit);
            size += units[p.unit].len();
        }
        selection.hits += 1;
        selection.loss += p.share;
    }
    selection
}

fn build(db: &Connection, id: i64) -> Result<Value, ApiError> {
    let uid = profiles::current(db)?;
    let (bank,order,data):(i64,String,String)=db.query_row("SELECT e.bank_id,e.question_ids,e.report
        FROM exams e JOIN available_banks b ON b.id=e.bank_id LEFT JOIN bank_links l ON l.bank_id=b.id
        WHERE e.id=?1 AND e.status='submitted' AND (l.source IS NULL OR
          (l.source='cloud' AND l.uid=?2) OR (l.source='plaza' AND ?2>0))
        AND (?2>0 OR NOT EXISTS(SELECT 1 FROM import_jobs WHERE bank_id=b.id AND source_type='plaza'))",
        params![id,uid],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).optional()?
        .ok_or_else(||ApiError::not_found("当前学习空间没有这份已交卷的报告。"))?;
    let mut report: Value =
        serde_json::from_str(&data).map_err(|_| ApiError::bad("暂时无法读取这份报告。"))?;
    normalize_report(&mut report);
    let mut wrong = ids(&report["wrong_ids"]);
    let partial = ids(&report["incomplete_ids"]);
    let mut unfinished = ids(&report["unanswered_ids"]);
    unfinished.extend(&partial);
    let mut snapshot = HashMap::new();
    for q in report["wrong_list"].as_array().into_iter().flatten() {
        if let Some(qid) = q["id"].as_i64() {
            wrong.insert(qid);
            snapshot.insert(qid, q);
        }
    }
    let mut translation = HashMap::new();
    for q in report["translations"].as_array().into_iter().flatten() {
        if let Some(qid) = q["id"].as_i64() {
            translation.insert(qid, q["points"].as_u64().filter(|v| *v <= 15));
            snapshot.insert(qid, q);
        }
    }

    let mut picks = Vec::new();
    let mut topics: HashMap<String, Vec<usize>> = HashMap::new();
    let mut units = Vec::new();
    let mut articles = HashMap::new();
    let mut seen = HashSet::new();
    let (mut incomplete, mut pending, mut overlap) = (0usize, 0usize, 0usize);
    // 存疑按当前账号实时取值，错题与漏答则只认这一场报告，不能套用错题本后来的状态。
    let mut query = db.prepare_cached(
        "SELECT q.id,q.qtype,q.knowledge,q.chapter,q.fingerprint,
        CASE WHEN q.qtype IN ('reading','cloze','listening','word_bank') THEN q.stem ELSE '' END,
        EXISTS(SELECT 1 FROM review_flags f WHERE f.uid=?3 AND f.qid=q.id)
        FROM json_each(?1) item CROSS JOIN available_questions q ON q.id=item.value
        WHERE q.bank_id=?2 AND item.type='integer' ORDER BY item.key",
    )?;
    let mut rows = query.query(params![order, bank, uid])?;
    while let Some(r) = rows.next()? {
        let qid: i64 = r.get(0)?;
        if !seen.insert(qid) {
            continue;
        }
        let missing = unfinished.contains(&qid);
        let flagged = !missing && r.get::<_, bool>(6)?;
        let grade = translation.get(&qid);
        if !missing && grade == Some(&None) {
            pending += 1;
            continue;
        }
        let missed = !missing
            && match grade {
                Some(Some(points)) => *points < 9,
                _ => wrong.contains(&qid),
            };
        if !missing && !missed && !flagged && grade.is_none() {
            continue;
        }
        let saved = snapshot.get(&qid).copied();
        let fp: String = r.get(4)?;
        if saved
            .and_then(|v| v["fingerprint"].as_str())
            .is_some_and(|s| !s.is_empty() && s != fp)
        {
            continue;
        }
        let kind: String = r.get(1)?;
        // 未答和未完成只进补练。旧版空译文曾获自评分，也不参与知识点短练的失分计算。
        let ratio = if missing {
            0.0
        } else if let Some(Some(points)) = grade {
            (15 - *points) as f64 / 15.0
        } else if missed {
            1.0
        } else {
            0.0
        };
        let loss = ratio * weight(&report, &kind);
        if !missing && !missed && !flagged && loss <= 0.0 {
            continue;
        }
        if missing && partial.contains(&qid) {
            incomplete += 1;
        }
        if flagged && missed {
            overlap += 1;
        }
        let unit =
            if let Some(key) = article(&kind, &r.get::<_, String>(5)?, &r.get::<_, String>(3)?) {
                *articles.entry(key).or_insert_with(|| {
                    units.push(Vec::new());
                    units.len() - 1
                })
            } else {
                units.push(vec![qid]);
                units.len() - 1
            };
        let mut share = 0.0;
        if loss > 0.0 {
            let local: String = r.get(2)?;
            let knowledge = saved
                .and_then(|v| v["knowledge"].as_str())
                .filter(|s| !s.trim().is_empty())
                .unwrap_or(&local);
            let mut names = split_knowledge(knowledge);
            if names.is_empty() {
                names.push("未标注知识点".into());
            }
            // 每道题只分摊一次实际失分，避免多知识点反复加总。
            share = loss / names.len() as f64;
            for name in names {
                topics.entry(name).or_default().push(picks.len());
            }
        }
        picks.push(Pick {
            share,
            unit,
            wrong: missed,
            unfinished: missing,
            flagged,
            loss,
        });
    }
    drop(rows);
    expand(db, bank, &articles, &mut units)?;
    let group = |predicate: fn(&Pick) -> bool| {
        let targets = picks
            .iter()
            .enumerate()
            .filter_map(|(i, p)| predicate(p).then_some(i))
            .collect();
        plan(&picks, &units, targets).summary(&units)
    };
    let mut topics = topics
        .into_iter()
        .map(|(name, targets)| (name, plan(&picks, &units, targets)))
        .collect::<Vec<_>>();
    topics.sort_by(|a, b| b.1.loss.total_cmp(&a.1.loss).then_with(|| a.0.cmp(&b.0)));
    let top = topics
        .into_iter()
        .take(3)
        .map(|(name, t)| {
            let mut entry = t.summary(&units);
            entry["name"] = json!(name);
            entry["loss"] = json!((t.loss * 100.0).round() / 100.0);
            entry
        })
        .collect::<Vec<_>>();
    Ok(json!({"exam_id":id,"bank_id":bank,"topics":top,
        "wrong":group(|p|p.wrong),"unfinished":group(|p|p.unfinished),"flagged":group(|p|p.flagged),
        "partial":incomplete,"pending":pending,"overlap":overlap}))
}

pub(crate) async fn focus(
    State(st): State<AppState>,
    Path(id): Path<i64>,
) -> Result<Json<Value>, ApiError> {
    let db = st.db.lock().unwrap();
    Ok(Json(build(&db, id)?))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn exam(order: &[i64], data: Value) -> Connection {
        let db = crate::db::open(":memory:");
        db.execute_batch("INSERT INTO banks(id,name,created_at,updated_at) VALUES (1,'模拟卷','',''),(2,'外部题库','','');").unwrap();
        db.execute(
            "INSERT INTO exams(bank_id,status,question_ids,started_at,report)
            VALUES(1,'submitted',?1,'',?2)",
            params![json!(order).to_string(), data.to_string()],
        )
        .unwrap();
        db
    }

    #[test]
    fn old_report_recovers_omissions_without_mutation_and_scopes_flags() {
        let old = json!({"total":3,"score":33.3,"correct_count":1,"wrong_list":[
            {"id":1,"qtype":"fill","user_answer":"甲;","answer":"甲;乙"},
            {"id":2,"qtype":"judge","user_answer":"错","answer":"对","knowledge":"交卷快照"}
        ]});
        let db = exam(&[1, 2, 3, 2], old.clone());
        db.execute_batch(
            "INSERT INTO questions(bank_id,qtype,stem,knowledge,answer,created_at) VALUES
            (1,'fill','填空','填空知识点','甲;乙',''),
            (1,'judge','判断题','修改后的标签','对',''),
            (1,'judge','另一题','其他','错','');
            INSERT INTO review_flags VALUES(0,1,''),(0,2,''),(0,3,''),(7,1,'');",
        )
        .unwrap();
        let d = build(&db, 1).unwrap();
        assert_eq!(d["unfinished"]["ids"], json!([1]));
        assert_eq!(d["partial"], 1);
        assert_eq!(d["wrong"]["ids"], json!([2]));
        assert_eq!(d["flagged"]["ids"], json!([2, 3]));
        assert_eq!(d["overlap"], 1);
        assert_eq!(d["topics"].as_array().unwrap().len(), 1);
        assert_eq!(d["topics"][0]["loss"], 33.33);
        assert!(d.to_string().contains("交卷快照"));
        assert!(!d.to_string().contains("修改后的标签"));
        assert_eq!(d, build(&db, 1).unwrap());
        let after: (String, i64, i64) = db
            .query_row(
                "SELECT report,(SELECT COUNT(*) FROM wrong_questions),
            (SELECT COUNT(*) FROM answer_records) FROM exams WHERE id=1",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert_eq!(after, (old.to_string(), 0, 0));
        profiles::switch(&db, 7).unwrap();
        assert!(build(&db, 1).is_err());
        profiles::switch(&db, 0).unwrap();
        assert_eq!(d, build(&db, 1).unwrap());
    }

    #[test]
    fn article_survives_target_limit_without_hidden_or_other_chapter_questions() {
        let db = exam(
            &[1, 2, 3],
            json!({"max_score":60,"total":3,"wrong_ids":[1,2],"unanswered_ids":[3]}),
        );
        for id in 1..=10 {
            let stem = english::pack("reading", "合成材料", &format!("阅读小题{id}"));
            db.execute("INSERT INTO questions(id,bank_id,qtype,stem,chapter,answer,knowledge,sort_index,created_at)
               VALUES(?1,?2,'reading',?3,?4,'A','推断',?5,'')",params![id,if id==10{2}else{1},stem,if id==9{"B"}else{"A"},10-id]).unwrap();
        }
        db.execute("INSERT INTO question_trash VALUES(0,8,'')", [])
            .unwrap();
        let d = build(&db, 1).unwrap();
        assert_eq!(
            d["wrong"],
            json!({"count":2,"hits":2,"ids":[7,6,5,4,3,2,1]})
        );
        assert_eq!(d["topics"][0]["ids"], d["wrong"]["ids"]);
        assert_eq!(d["topics"][0]["hits"], 2);
        assert_eq!(d["topics"][0]["loss"], 4.0);
        assert_eq!(d["unfinished"]["hits"], 1);
        assert_eq!(d["unfinished"]["ids"], d["wrong"]["ids"]);
        assert!(!d.to_string().contains("合成材料"));
    }

    #[test]
    fn weighted_translation_splits_loss_and_skips_pending_and_replaced_items() {
        let db = exam(
            &[1, 2, 3, 4],
            json!({"custom":{"points":{"translation":30,"single":4}},
            "max_score":60,"total":4,"wrong_ids":[1,4],"unanswered_ids":[],
            "translations":[{"id":2,"points":9,"knowledge":"词义;句式;词义","fingerprint":"abc"},
                {"id":3,"points":null},{"id":4,"points":0,"fingerprint":"previous"}]}),
        );
        db.execute_batch("INSERT INTO questions(bank_id,qtype,stem,answer,knowledge,fingerprint,created_at) VALUES
            (1,'single','选择','B','单选','',''),
            (1,'translation','翻译一','中文','标签','abc',''),
            (1,'translation','翻译二','中文','待自评','',''),
            (1,'translation','翻译三','中文','已替换','new','');").unwrap();
        let d = build(&db, 1).unwrap();
        assert_eq!(d["wrong"]["ids"], json!([1]));
        assert_eq!(d["pending"], 1);
        assert_eq!(d["topics"].as_array().unwrap().len(), 3);
        for i in 0..2 {
            assert_eq!(d["topics"][i]["ids"], json!([2]));
            assert_eq!(d["topics"][i]["loss"], 6.0);
        }
        assert_eq!(d["topics"][2]["loss"], 4.0);
    }

    #[test]
    fn counts_five_selected_targets_only_and_excludes_legacy_blank_translations() {
        let db = exam(
            &[2, 1, 4, 3, 5, 6, 7, 8],
            json!({
            "total":8,"custom":{"points":{"single":1,"judge":2,"translation":15}},
            "wrong_ids":[1,2,3,4,5,6,7],
            "translations":[{"id":8,"points":12,"user_answer":"","knowledge":"翻译"}]}),
        );
        db.execute_batch(
            "WITH RECURSIVE n(i) AS(VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<7)
            INSERT INTO questions(id,bank_id,qtype,stem,knowledge,answer,created_at)
            SELECT i,1,CASE WHEN i>5 THEN 'judge' ELSE 'single' END,'题','相同知识点','A','' FROM n;
            INSERT INTO questions(bank_id,qtype,stem,knowledge,answer,created_at)
            VALUES(1,'translation','翻译题','翻译','例句','');",
        )
        .unwrap();
        let d = build(&db, 1).unwrap();
        assert_eq!(d["wrong"], json!({"count":7,"hits":5,"ids":[6,7,2,1,4]}));
        assert_eq!(d["unfinished"]["ids"], json!([8]));
        assert_eq!(d["topics"].as_array().unwrap().len(), 1);
        assert_eq!(d["topics"][0]["hits"], 5);
        assert_eq!(d["topics"][0]["loss"], 7.0);
    }

    #[test]
    fn unanswered_and_partial_are_makeup_only_even_when_flagged() {
        let db = exam(
            &[1, 2],
            json!({"total":2,"wrong_ids":[1,2],"unanswered_ids":[1,2],"incomplete_ids":[2]}),
        );
        db.execute_batch(
            "INSERT INTO questions(bank_id,qtype,stem,answer,knowledge,created_at)
            VALUES(1,'judge','判断题','对','概念',''),(1,'fill','填空题','甲;乙','概念','');
            INSERT INTO review_flags VALUES(0,1,''),(0,2,'');",
        )
        .unwrap();
        let d = build(&db, 1).unwrap();
        assert_eq!(d["unfinished"]["ids"], json!([1, 2]));
        assert_eq!(d["partial"], 1);
        assert_eq!(d["wrong"]["count"], 0);
        assert_eq!(d["flagged"]["count"], 0);
        assert_eq!(d["overlap"], 0);
        assert_eq!(d["topics"], json!([]));
    }

    #[test]
    fn respects_visible_bank_and_completed_status_before_recommending() {
        let db = exam(&[1], json!({"total":1,"wrong_ids":[1]}));
        db.execute("UPDATE exams SET status='ongoing'", []).unwrap();
        assert!(build(&db, 1).is_err());
        db.execute_batch(
            "UPDATE exams SET status='submitted';UPDATE banks SET source='plaza' WHERE id=1;",
        )
        .unwrap();
        assert!(build(&db, 1).is_err());
        db.execute_batch(
            "UPDATE banks SET source='cloud' WHERE id=1;
          INSERT INTO bank_links VALUES(1,1,'cloud',9,1,'scope',0,0,0,'','','');",
        )
        .unwrap();
        assert!(build(&db, 1).is_err());
        db.execute_batch("DELETE FROM bank_links;INSERT INTO local_trash VALUES(0,1,'');")
            .unwrap();
        assert!(build(&db, 1).is_err());
    }
}
