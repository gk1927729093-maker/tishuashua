//! 自由组卷只统计可用题目，按章节与题型精确抽取，不在题量不足时换题型补齐。
mod allocation;
use super::{ApiError, AppState};
use crate::{english::shuffled_by_chapter, models::{type_label, type_rank}};
use axum::{
    extract::{Query, State},
    Json,
};
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, HashSet};

#[derive(Deserialize)]
pub(crate) struct Request {
    bank_id: i64,
    #[serde(default)]
    exclude_recent: u8,
    #[serde(default)]
    whole_material: bool,
}

#[derive(Clone, Copy, Default, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum Scope {
    #[default]
    All,
    Wrong,
    Bookmarked,
    Unanswered,
    Ratio,
}

#[derive(Clone, Copy, Default, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum Order {
    #[default]
    ByType,
    Mixed,
    Original,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Plan {
    #[serde(default)]
    scope: Scope,
    #[serde(skip_serializing_if = "Option::is_none")]
    unanswered_percent: Option<u8>,
    #[serde(default, skip_serializing_if = "zero")]
    exclude_recent: u8,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    whole_material: bool,
    #[serde(default)]
    order: Order,
    chapters: Option<Vec<String>>,
    counts: BTreeMap<String, usize>,
    points: Option<BTreeMap<String, f64>>,
}

fn zero(v: &u8) -> bool {
    *v == 0
}

// 历史漏答修复通过 learning_answers 排除未完成的记录。必须确实有过错误作答才计入真错题。
const WRONG:&str="EXISTS(SELECT 1 FROM wrong_questions w WHERE w.question_id=q.id AND w.status='active' AND w.wrong_count>0)
     AND EXISTS(SELECT 1 FROM learning_answers a WHERE a.question_id=q.id AND a.is_correct=0)";
const NEW: &str = "NOT EXISTS(SELECT 1 FROM learning_answers a WHERE a.question_id=q.id)";

fn recent(db: &Connection, bank: i64, n: u8) -> Result<(usize, HashSet<i64>), ApiError> {
    if n > 20 {
        return Err(ApiError::bad("最多可排除最近 20 套已交试卷。"));
    }
    let mut excluded = HashSet::new();
    let mut used = 0;
    if n != 0 {
        let mut stmt = db.prepare_cached(
            "SELECT question_ids FROM exams WHERE bank_id=?1 AND status='submitted'
               ORDER BY submitted_at DESC,id DESC LIMIT ?2",
        )?;
        let mut rows = stmt.query(params![bank, n])?;
        while let Some(row) = rows.next()? {
            excluded.extend(serde_json::from_str::<Vec<i64>>(
                row.get_ref(0)?
                    .as_str()
                    .map_err(|_| ApiError::bad("历史卷题号无法读取。"))?,
            )?);
            used += 1;
        }
    }
    Ok((used, excluded))
}

#[derive(Default)]
struct Counts {
    all: usize,
    wrong: usize,
    fresh: usize,
    bookmarks: usize,
    blocked: bool,
    mix_new: usize,
    mix_wrong: usize,
}
impl Counts {
    fn add_unit(&mut self, unit: &Self) {
        if unit.blocked {
            return;
        }
        let n = unit.all;
        self.all += n;
        if unit.wrong == n {
            self.wrong += n;
        }
        if unit.fresh == n {
            self.fresh += n;
        }
        if unit.bookmarks == n {
            self.bookmarks += n;
        }
        if unit.fresh + unit.wrong == n {
            self.mix_new += unit.fresh;
            self.mix_wrong += unit.wrong;
        }
    }
}

/// 保留已排空的章节及题型。预览与正式抽题使用相同的来源和组内排除规则。
pub(crate) async fn catalog(
    State(st): State<AppState>,
    Query(req): Query<Request>,
) -> Result<Json<Value>, ApiError> {
    let db = st.db.lock().unwrap();
    let (recent_count, prior) = recent(&db, req.bank_id, req.exclude_recent)?;
    let mut stmt=db.prepare_cached(&format!("SELECT q.id,q.chapter,q.qtype,q.bookmarked<>0,({WRONG}),({NEW}),
          CASE WHEN ?2 AND q.qtype IN ('reading','cloze','listening','word_bank') THEN q.stem ELSE '' END
          FROM available_questions q WHERE q.bank_id=?1 ORDER BY q.sort_index,q.id"))?;
    let mut rows = stmt.query(params![req.bank_id, req.whole_material])?;
    let mut excluded = 0;
    let mut groups = Vec::<Counts>::new();
    let mut index = HashMap::new();
    let mut materials = HashMap::<(usize, String), Counts>::new();
    while let Some(r) = rows.next()? {
        let id: i64 = r.get(0)?;
        let chapter: String = r.get(1)?;
        let kind: String = r.get(2)?;
        let text: String = r.get(6)?;
        let article = crate::english::split(&kind, &text).0;
        let i = *index.entry((chapter, kind)).or_insert_with(|| {
            groups.push(Counts::default());
            groups.len() - 1
        });
        let mut single = Counts::default();
        let target = if article.is_empty() {
            &mut single
        } else {
            materials.entry((i, article.to_owned())).or_default()
        };
        if prior.contains(&id) {
            excluded += 1;
            target.blocked = true;
        } else {
            target.all += 1;
            target.bookmarks += usize::from(r.get::<_, bool>(3)?);
            target.wrong += usize::from(r.get::<_, bool>(4)?);
            target.fresh += usize::from(r.get::<_, bool>(5)?);
        }
        if article.is_empty() {
            groups[i].add_unit(&single);
        }
    }
    for ((i, _), unit) in materials {
        groups[i].add_unit(&unit);
    }
    let mut out = vec![Value::Null; groups.len()];
    for ((chapter, kind), i) in index {
        let g = &groups[i];
        let mut entry = json!({"chapter":chapter,"kind":kind,"all":g.all,"wrong":g.wrong,"unanswered":g.fresh,"bookmarked":g.bookmarks});
        if req.whole_material {
            entry["ratio_wrong"] = json!(g.mix_wrong);
            entry["ratio_unanswered"] = json!(g.mix_new);
        }
        out[i] = entry;
    }
    Ok(Json(
        json!({"groups":out,"excluded":excluded,"recent_count":recent_count}),
    ))
}

struct Candidate {
    id: i64,
    kind: String,
    stem: String,
    chapter: String,
    allowed: bool,
    fresh: bool,
}

impl Plan {
    fn validate(&self) -> Result<(), ApiError> {
        if matches!(self.scope, Scope::Ratio) != self.unanswered_percent.is_some()
            || self.unanswered_percent.is_some_and(|v| v > 100)
        {
            return Err(ApiError::bad("混合组卷的未练题比例应为 0 至 100 的整数。"));
        }
        if self.counts.is_empty()
            || self
                .counts
                .iter()
                .any(|(kind, n)| type_rank(kind) >= 9 || *n == 0)
        {
            return Err(ApiError::bad("请为至少一种题型填写有效题量"));
        }
        if let Some(chapters) = &self.chapters {
            if chapters.is_empty()
                || chapters.iter().collect::<HashSet<_>>().len() != chapters.len()
            {
                return Err(ApiError::bad("请选择章节，并去掉重复项"));
            }
        }
        if let Some(points) = &self.points {
            if points.keys().ne(self.counts.keys())
                || points
                    .values()
                    .any(|v| !(0.5..=100.0).contains(v) || (v * 2.0).fract() != 0.0)
            {
                return Err(ApiError::bad(
                    "请为每种已选题型设置单题分值，范围 0.5 至 100 分，以 0.5 分递增",
                ));
            }
        }
        Ok(())
    }
}

pub(super) fn select(db: &Connection, bank: i64, plan: &Plan) -> Result<Vec<i64>, ApiError> {
    plan.validate()?;
    let (_, excluded) = recent(db, bank, plan.exclude_recent)?;
    let is_ratio = matches!(plan.scope, Scope::Ratio);
    let predicate = match plan.scope {
        Scope::All => "1",
        Scope::Bookmarked => "q.bookmarked<>0",
        Scope::Wrong | Scope::Ratio => WRONG,
        Scope::Unanswered => NEW,
    };
    // 整篇组卷必须先看到每组所有成员，再排除有任一题不合条件的组。
    let fresh = if is_ratio { NEW } else { "0" };
    let mut stmt=db.prepare(&format!("SELECT q.id,q.qtype,
        CASE WHEN q.qtype IN ('reading','cloze','listening','word_bank') THEN q.stem ELSE '' END,q.chapter,
        ({predicate}),({fresh}) FROM available_questions q WHERE q.bank_id=?1
        AND (?2 IS NULL OR q.chapter IN (SELECT value FROM json_each(?2)))
        AND q.qtype IN (SELECT key FROM json_each(?3)) ORDER BY q.sort_index,q.id"))?;
    let chapters = plan
        .chapters
        .as_ref()
        .map(serde_json::to_string)
        .transpose()?;
    let choices = stmt
        .query_map(
            params![bank, chapters, serde_json::to_string(&plan.counts)?],
            |r| {
                let id = r.get(0)?;
                let fresh: bool = r.get(5)?;
                Ok(Candidate {
                    id,
                    kind: r.get(1)?,
                    stem: r.get(2)?,
                    chapter: r.get(3)?,
                    allowed: !excluded.contains(&id) && (fresh || r.get::<_, bool>(4)?),
                    fresh,
                })
            },
        )?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut kinds: Vec<_> = plan.counts.iter().collect();
    kinds.sort_by_key(|(k, _)| type_rank(k));
    let row = |i: usize| {
        let c = &choices[i];
        (
            i,
            c.kind.as_str(),
            c.stem.as_str(),
            c.chapter.as_str(),
            bank,
        )
    };
    let mut indices = Vec::new();
    let mut pools = Vec::with_capacity(kinds.len());
    for (kind, &count) in kinds {
        // 旧版方案维持按文章优先的抽取方式，题量不足时允许截取连续的小题。
        if !plan.whole_material && !is_ratio {
            let pool: Vec<usize> = choices
                .iter()
                .enumerate()
                .filter(|(_, q)| q.allowed && q.kind == *kind)
                .map(|(i, _)| i)
                .collect();
            if pool.len() < count {
                return Err(ApiError::bad(format!(
                    "{}需要 {count} 题，可用 {} 题，还缺 {} 题。请调整范围或题量。",
                    type_label(kind),
                    pool.len(),
                    count - pool.len()
                )));
            }
            indices.extend(shuffled_by_chapter(pool.into_iter().map(row), count));
            continue;
        }
        let pool = allocation::Pool::build(&choices, kind, count, plan.whole_material)?;
        pools.push(pool);
    }
    let quotas = allocation::quotas(&pools, plan.unanswered_percent.unwrap_or(0))?;
    for (pool, amount) in pools.into_iter().zip(quotas) {
        let mut part = pool.pick(amount);
        part.sort_unstable();
        if matches!(plan.order, Order::ByType) {
            let n = part.len();
            indices.extend(shuffled_by_chapter(part.into_iter().map(row), n));
        } else {
            indices.extend(part);
        }
    }
    match plan.order {
        Order::ByType => (),
        Order::Original => indices.sort_unstable(),
        Order::Mixed => {
            let n = indices.len();
            indices.sort_unstable();
            indices = shuffled_by_chapter(indices.into_iter().map(row), n);
        }
    }
    Ok(indices.into_iter().map(|i| choices[i].id).collect())
}
