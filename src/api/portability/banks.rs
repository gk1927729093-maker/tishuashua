use super::*;
use crate::{models::OptionItem, question};
use sha2::{Digest, Sha256};
use std::hash::Hash;

// 名称只用于区分同内容的多个副本。广场和其他不可随迁的题库只保留不可直接阅读的匹配信息。
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Bank {
    id: i64,
    key: String,
    label: String,
    plaza: bool,
    questions: Vec<Reference>,
    #[serde(skip_serializing_if = "Option::is_none")]
    content: Option<Content>,
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Reference {
    id: i64,
    key: String,
    variant: String,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Content {
    name: String,
    description: String,
    color: String,
    source: String,
    rows: Vec<Question>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Question {
    qtype: String,
    stem: String,
    options: Vec<OptionItem>,
    answer: String,
    explanation: String,
    chapter: String,
    knowledge: String,
    difficulty: i64,
    tags: String,
    source: String,
}

fn digest(bytes: impl AsRef<[u8]>) -> String {
    format!("{:x}", Sha256::digest(bytes))
}
fn hex(s: &str, len: usize) -> bool {
    s.len() == len && s.bytes().all(|c| c.is_ascii_hexdigit())
}
fn valid_id(id: i64) -> bool {
    (1..=9_007_199_254_740_991).contains(&id)
}
fn local(source: &str) -> bool {
    matches!(source, "manual" | "import")
}

impl Question {
    fn reference(&self, id: i64) -> Result<Reference> {
        let key = question::fingerprint(&self.qtype, &self.stem, &self.options, &self.answer);
        // 主指纹相同的题也可能来自不同章节，带有不同解析。来源文件名可变，不参与区分。
        let variant = digest(serde_json::to_vec(&(
            &self.qtype,
            &self.stem,
            &self.options,
            &self.answer,
            &self.explanation,
            &self.chapter,
            &self.knowledge,
            self.difficulty,
            &self.tags,
        ))?);
        Ok(Reference { id, key, variant })
    }
    fn validate(&self, reference: &Reference) -> Result<()> {
        let mut keys = HashSet::new();
        check(
            question::normalize_qtype(&self.qtype) == Some(self.qtype.as_str())
                && !self.stem.trim().is_empty()
                && (1..=5).contains(&self.difficulty)
                && [
                    &self.stem,
                    &self.answer,
                    &self.explanation,
                    &self.chapter,
                    &self.knowledge,
                    &self.tags,
                    &self.source,
                ]
                .iter()
                .all(|s| s.len() <= 1_048_576 && !s.contains('\0'))
                && self.options.len() <= 26
                && self.options.iter().all(|o| {
                    o.key.len() == 1
                        && o.key.as_bytes()[0].is_ascii_uppercase()
                        && keys.insert(&o.key)
                        && !o.text.trim().is_empty()
                        && o.text.len() <= 131_072
                        && !o.text.contains('\0')
                })
                && (!matches!(self.qtype.as_str(), "single" | "multiple")
                    || self.options.len() >= 2)
                && question::normalize_answer(&self.qtype, &self.answer, &self.options).as_deref()
                    == Ok(self.answer.as_str())
                && crate::english::validate(&self.qtype, &self.stem, &self.options, &self.answer)
                    .is_ok(),
        )?;
        let actual = self.reference(reference.id)?;
        check(actual.key == reference.key && actual.variant == reference.variant)
    }
}

// 与学习同步的初始 scope 相同，按指纹排序，保留每个重复项，不依赖设备上的自增编号。
fn key(questions: &[Reference]) -> String {
    let mut keys = questions.iter().map(|r| r.key.as_str()).collect::<Vec<_>>();
    keys.sort_unstable();
    let mut hash = Sha256::new();
    hash.update(b"study-bank-v1:");
    for fp in keys {
        hash.update(fp.as_bytes());
        hash.update([0]);
    }
    format!("{:x}", hash.finalize())
}

pub(super) fn catalog(db: &Connection, uid: i64, include_banks: bool) -> Result<Vec<Bank>> {
    let mut banks = db.prepare_cached(
        "SELECT b.id,b.name,b.description,b.color,b.source,
        b.source='plaza' OR COALESCE(l.source='plaza',0) OR b.id IN
            (SELECT bank_id FROM import_jobs WHERE source_type='plaza' AND bank_id IS NOT NULL)
        FROM available_banks b LEFT JOIN bank_links l ON l.bank_id=b.id
        WHERE l.source IS NULL OR l.source='plaza' OR l.uid=?1 ORDER BY b.id",
    )?;
    let mut rows = banks.query([uid])?;
    let mut items = db.prepare_cached(
        "SELECT id,qtype,stem,options,answer,explanation,chapter,knowledge,difficulty,tags,source
        FROM available_questions WHERE bank_id=?1 ORDER BY sort_index,id",
    )?;
    let mut out = Vec::new();
    while let Some(row) = rows.next()? {
        let id: i64 = row.get(0)?;
        let name: String = row.get(1)?;
        let source: String = row.get(4)?;
        let plaza: bool = row.get(5)?;
        if plaza && uid == 0 {
            continue;
        }
        let label = digest(name.trim());
        let mut content = if include_banks && !plaza && local(&source) {
            Some(Content {
                name,
                description: row.get(2)?,
                color: row.get(3)?,
                source,
                rows: Vec::new(),
            })
        } else {
            None
        };
        let mut questions = Vec::new();
        let mut data = items.query([id])?;
        while let Some(r) = data.next()? {
            let q = Question {
                qtype: r.get(1)?,
                stem: r.get(2)?,
                options: serde_json::from_str(&r.get::<_, String>(3)?)
                    .map_err(|_| ApiError::bad("有题目的选项格式错误，请先核对本机题库。"))?,
                answer: r.get(4)?,
                explanation: r.get(5)?,
                chapter: r.get(6)?,
                knowledge: r.get(7)?,
                difficulty: r.get(8)?,
                tags: r.get(9)?,
                source: r.get(10)?,
            };
            questions.push(q.reference(r.get(0)?)?);
            if let Some(c) = &mut content {
                c.rows.push(q);
            }
        }
        out.push(Bank {
            id,
            key: key(&questions),
            label,
            plaza,
            questions,
            content,
        });
    }
    Ok(out)
}

pub(super) fn index(banks: &[Bank]) -> Result<HashMap<i64, bool>> {
    let mut ids = HashSet::new();
    let mut refs = HashMap::new();
    for b in banks {
        check(
            valid_id(b.id) && ids.insert(b.id) && hex(&b.label, 64) && b.key == key(&b.questions),
        )?;
        for q in &b.questions {
            check(
                valid_id(q.id)
                    && refs.insert(q.id, b.plaza).is_none()
                    && hex(&q.key, 16)
                    && hex(&q.variant, 64),
            )?;
        }
        if let Some(c) = &b.content {
            check(
                !b.plaza
                    && local(&c.source)
                    && !c.name.trim().is_empty()
                    && digest(c.name.trim()) == b.label
                    && c.name.len() <= 1024
                    && !c.name.contains('\0')
                    && c.description.len() <= 65536
                    && !c.description.contains('\0')
                    && c.color.len() <= 32
                    && c.color
                        .bytes()
                        .all(|v| v.is_ascii_alphanumeric() || v == b'-')
                    && c.rows.len() == b.questions.len(),
            )?;
            for (q, r) in c.rows.iter().zip(&b.questions) {
                q.validate(r)?;
            }
        }
    }
    Ok(refs)
}

// 先消耗精确对应的副本，再处理改名和题目顺序变化。模糊匹配只能一对一，绝不覆盖已匹配项。
fn pair<'a, T, K: Hash + Eq>(
    old: &'a [T],
    new: &'a [T],
    mapping: &mut [Option<usize>],
    exact: bool,
    by: impl Fn(&'a T) -> K,
) {
    let taken = mapping.iter().flatten().copied().collect::<HashSet<_>>();
    let mut groups: HashMap<K, (Vec<usize>, Vec<usize>)> = HashMap::new();
    for (i, o) in old.iter().enumerate() {
        if mapping[i].is_none() {
            groups.entry(by(o)).or_default().0.push(i);
        }
    }
    for (i, n) in new.iter().enumerate() {
        if !taken.contains(&i) {
            if let Some(group) = groups.get_mut(&by(n)) {
                group.1.push(i);
            }
        }
    }
    for (src, dst) in groups.into_values() {
        if (exact && src.len() >= dst.len()) || (src.len() == 1 && dst.len() == 1) {
            for (a, b) in src.into_iter().zip(dst) {
                mapping[a] = Some(b);
            }
        }
    }
}

fn create(db: &Connection, b: &Bank, c: &Content, out: &mut Report) -> Result<i64> {
    let id = db
        .prepare_cached(
            "INSERT INTO banks(name,description,color,source,created_at,updated_at)
          VALUES(?1,?2,?3,?4,datetime('now','localtime'),datetime('now','localtime'))",
        )?
        .insert(params![c.name, c.description, c.color, c.source])?;
    let mut insert = db.prepare_cached(
        "INSERT INTO questions(bank_id,qtype,stem,options,answer,explanation,chapter,
          knowledge,difficulty,tags,source,fingerprint,sort_index,created_at)
          VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,datetime('now','localtime'))",
    )?;
    for (i, (q, r)) in c.rows.iter().zip(&b.questions).enumerate() {
        let qid = insert.insert(params![
            id,
            q.qtype,
            q.stem,
            serde_json::to_string(&q.options)?,
            q.answer,
            q.explanation,
            q.chapter,
            q.knowledge,
            q.difficulty,
            q.tags,
            q.source,
            r.key,
            i as i64
        ])?;
        out.questions.insert(r.id, qid);
    }
    out.added_banks += 1;
    Ok(id)
}

// 空题库缺乏可核对的题目，不能凭同一个空摘要认作原题库。
fn fallback(bank: &Bank) -> (bool, &str, Option<&str>) {
    (
        bank.plaza,
        &bank.key,
        bank.questions.is_empty().then_some(bank.label.as_str()),
    )
}

pub(super) fn restore(db: &Connection, uid: i64, old: &[Bank], out: &mut Report) -> Result<()> {
    let target = catalog(db, uid, false)?;
    let mut mapping = vec![None; old.len()];
    pair(old, &target, &mut mapping, true, |b| {
        let mut variants = b
            .questions
            .iter()
            .map(|q| q.variant.as_str())
            .collect::<Vec<_>>();
        variants.sort_unstable();
        (b.plaza, &b.key, &b.label, variants)
    });
    pair(old, &target, &mut mapping, false, |b| {
        (b.plaza, &b.key, &b.label)
    });
    pair(old, &target, &mut mapping, false, fallback);
    let taken = mapping.iter().flatten().copied().collect::<HashSet<_>>();
    let unused = target
        .iter()
        .enumerate()
        .filter(|(i, _)| !taken.contains(i))
        .map(|(_, b)| fallback(b))
        .collect::<HashSet<_>>();
    let mut total = 0;
    for (b, matched) in old.iter().zip(mapping) {
        total += b.questions.len();
        if let Some(i) = matched {
            let bank = &target[i];
            out.banks.insert(b.id, bank.id);
            let mut qs = vec![None; b.questions.len()];
            pair(&b.questions, &bank.questions, &mut qs, true, |q| {
                (&q.key, &q.variant)
            });
            pair(&b.questions, &bank.questions, &mut qs, false, |q| &q.key);
            for (r, j) in b.questions.iter().zip(qs) {
                if let Some(j) = j {
                    out.questions.insert(r.id, bank.questions[j].id);
                } else {
                    out.conflicts += 1;
                }
            }
            continue;
        }
        if unused.contains(&fallback(b)) {
            out.conflicts += 1;
        } else if let Some(c) = &b.content {
            let id = create(db, b, c, out)?;
            out.banks.insert(b.id, id);
            continue;
        }
        out.missing_banks += 1;
        if b.plaza {
            out.missing_plaza += 1;
        }
    }
    out.matched = out.questions.len();
    out.skipped = total - out.matched;
    Ok(())
}
