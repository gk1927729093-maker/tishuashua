//! 按题型精确组卷。散题只统计数量，整篇材料才参与组合。
//! 每个可行区间表示满足当前题型总数时能选多少道未练题。
use super::{type_label, ApiError, Candidate};
use rand::seq::{IteratorRandom, SliceRandom};
use std::collections::{HashMap, HashSet};

type Band = (usize, usize);
struct Block {
    members: Vec<usize>,
    fresh: usize,
}
#[derive(Clone, Copy, Default)]
struct Choice {
    size: usize,
    fresh: usize,
    via: Option<(usize, usize)>,
}

pub(super) struct Pool {
    n: usize,
    // ratio 时 other 为真错题，其他模式下为所有符合条件的散题。
    fresh: Vec<usize>,
    other: Vec<usize>,
    blocks: Vec<Block>,
    states: Vec<Choice>,
    feasible: Vec<(Band, usize)>,
}

impl Pool {
    pub(super) fn build(
        rows: &[Candidate],
        kind: &str,
        n: usize,
        whole: bool,
    ) -> Result<Self, ApiError> {
        let mut pool = Self {
            n,
            fresh: vec![],
            other: vec![],
            blocks: vec![],
            states: vec![Choice::default()],
            feasible: vec![],
        };
        let mut materials: HashMap<(&str, &str), Vec<usize>> = HashMap::new();
        for (i, q) in rows.iter().enumerate().filter(|(_, q)| q.kind == kind) {
            let article = if whole {
                crate::english::split(kind, &q.stem).0
            } else {
                ""
            };
            if !article.is_empty() {
                materials.entry((&q.chapter, article)).or_default().push(i);
            } else if q.allowed {
                pool.single(i, q.fresh);
            }
        }
        // 同一章节内的材料需全部符合范围、题源、近卷排除三项限制。
        let mut by_size: HashMap<(usize, usize), Vec<Vec<usize>>> = HashMap::new();
        let mut partial = false;
        let mut available = pool.fresh.len() + pool.other.len();
        for group in materials.into_values() {
            if group.iter().any(|&i| !rows[i].allowed) {
                partial |= group.iter().any(|&i| rows[i].allowed);
                continue;
            }
            available += group.len();
            if group.len() == 1 {
                pool.single(group[0], rows[group[0]].fresh);
            } else if group.len() <= n {
                let fresh = group.iter().filter(|&&i| rows[i].fresh).count();
                by_size.entry((group.len(), fresh)).or_default().push(group);
            }
        }
        if available < n {
            let reason = if partial {
                "部分材料不符合整组选入条件，"
            } else {
                ""
            };
            return Err(ApiError::bad(format!(
                "{reason}{}需要 {n} 题，可用 {available} 题，还缺 {} 题。请调整范围或题量。",
                type_label(kind),
                n - available
            )));
        }

        // 相同大小与题源构成的材料可互换。随机排列后按 1、2、4… 篇合并，
        // 几千份同结构阅读也只需检查少量批次。
        let mut rng = rand::thread_rng();
        for ((_, fresh), mut groups) in by_size {
            groups.shuffle(&mut rng);
            let mut batch = 1;
            while !groups.is_empty() {
                let take = batch.min(groups.len());
                let members = groups.drain(groups.len() - take..).flatten().collect();
                pool.blocks.push(Block {
                    members,
                    fresh: fresh * take,
                });
                batch *= 2;
            }
        }
        pool.blocks.shuffle(&mut rng);
        // 如果必须接近全选，只保留还能达到题量的组合。全选每一步都只有一个候选。
        let mut remaining = pool.fresh.len()
            + pool.other.len()
            + pool.blocks.iter().map(|b| b.members.len()).sum::<usize>();
        let mut live = vec![0usize];
        let mut seen = HashSet::from([(0, 0)]);
        for (b, block) in pool.blocks.iter().enumerate() {
            remaining -= block.members.len();
            for ix in 0..live.len() {
                let pos = live[ix];
                let prev = pool.states[pos];
                let size = prev.size + block.members.len();
                let fresh = prev.fresh + block.fresh;
                if size <= n && size + remaining >= n && seen.insert((size, fresh)) {
                    if pool.states.len() >= 240_000 {
                        return Err(ApiError::bad(
                            "不同篇幅和题源的材料组合过多，请减少本卷章节或题量。",
                        ));
                    }
                    live.push(pool.states.len());
                    pool.states.push(Choice {
                        size,
                        fresh,
                        via: Some((pos, b)),
                    });
                }
            }
            live.retain(|&i| pool.states[i].size + remaining >= n);
        }
        for (pos, s) in pool.states.iter().enumerate() {
            let slots = n - s.size;
            if slots <= pool.fresh.len() + pool.other.len() {
                pool.feasible.push((
                    (
                        s.fresh + slots.saturating_sub(pool.other.len()),
                        s.fresh + slots.min(pool.fresh.len()),
                    ),
                    pos,
                ));
            }
        }
        if pool.feasible.is_empty() {
            let smaller = pool
                .states
                .iter()
                .map(|s| s.size + pool.fresh.len() + pool.other.len())
                .filter(|k| *k < n)
                .max()
                .unwrap_or(0);
            let hint = if smaller > 0 {
                format!("可改为 {smaller} 题，或扩大范围。")
            } else {
                "请增加题量或更换章节。".to_owned()
            };
            return Err(ApiError::bad(format!(
                "{}无法按整篇材料组成 {n} 题。{hint}",
                type_label(kind)
            )));
        }
        Ok(pool)
    }
    fn single(&mut self, i: usize, fresh: bool) {
        if fresh {
            self.fresh.push(i)
        } else {
            self.other.push(i)
        }
    }
    fn bands(&self) -> Vec<Band> {
        merge(self.feasible.iter().map(|x| x.0).collect())
    }
    pub(super) fn pick(mut self, want: usize) -> Vec<usize> {
        let mut rng = rand::thread_rng();
        let &(_, mut index) = self
            .feasible
            .iter()
            .filter(|((lo, hi), _)| (*lo..=*hi).contains(&want))
            .choose(&mut rng)
            .expect("配额来自可行区间");
        let choice = self.states[index];
        let new = want - choice.fresh;
        self.fresh.shuffle(&mut rng);
        self.other.shuffle(&mut rng);
        let mut out = Vec::with_capacity(self.n);
        out.extend_from_slice(&self.fresh[..new]);
        out.extend_from_slice(&self.other[..self.n - choice.size - new]);
        while let Some((prev, block)) = self.states[index].via {
            out.extend_from_slice(&self.blocks[block].members);
            index = prev;
        }
        out
    }
}

fn merge(mut bands: Vec<Band>) -> Vec<Band> {
    bands.sort_unstable();
    let mut out = Vec::<Band>::new();
    for (a, b) in bands {
        if let Some(top) = out.last_mut() {
            if a <= top.1 + 1 {
                top.1 = top.1.max(b);
                continue;
            }
        }
        out.push((a, b));
    }
    out
}

// 先按整卷做一次四舍五入，再反推每个题型的可行额度，避免逐题型舍入导致总数偏差。
pub(super) fn quotas(pools: &[Pool], percent: u8) -> Result<Vec<usize>, ApiError> {
    let target = |n: usize| (n * usize::from(percent) + 50) / 100;
    let total = pools.iter().map(|p| p.n).sum::<usize>();
    let mut need = target(total);
    let mut prefixes = vec![vec![(0usize, 0usize)]];
    // 题型的展示顺序固定，舍入余量不应永远分给同一种题。
    let mut order = (0..pools.len()).collect::<Vec<_>>();
    order.shuffle(&mut rand::thread_rng());
    let all = order.iter().map(|&i| pools[i].bands()).collect::<Vec<_>>();
    for current in &all {
        let mut next = Vec::new();
        for &(l, r) in prefixes.last().unwrap() {
            if next.len() + current.len() > 1_000_000 {
                return Err(ApiError::bad(
                    "整篇材料组合过多，请减少本次组卷的题型或题量。",
                ));
            }
            next.extend(current.iter().map(|(lo, hi)| (l + lo, r + hi)));
        }
        prefixes.push(merge(next));
    }
    let possible = prefixes.last().unwrap();
    if !possible.iter().any(|&(a, b)| (a..=b).contains(&need)) {
        let nearest = possible
            .iter()
            .map(|&(a, b)| need.clamp(a, b))
            .min_by_key(|n| n.abs_diff(need))
            .unwrap();
        let source = if nearest < need {
            "未练题"
        } else {
            "真错题"
        };
        return Err(ApiError::bad(format!("按所选题型和材料，{source}还缺 {} 题。可组成未练 {nearest} 题、真错 {} 题，请调整比例或范围。",nearest.abs_diff(need),total-nearest)));
    }
    let mut amounts = vec![0; pools.len()];
    for i in (0..pools.len()).rev() {
        let ideal = target(pools[order[i]].n);
        let mut best = None;
        for &(lo, hi) in &all[i] {
            for &(l, r) in &prefixes[i] {
                if l + lo > need || r + hi < need {
                    continue;
                }
                let value = ideal.clamp(lo.max(need.saturating_sub(r)), hi.min(need - l));
                if best.is_none_or(|old: usize| old.abs_diff(ideal) > value.abs_diff(ideal)) {
                    best = Some(value);
                }
            }
        }
        let pick = best.ok_or_else(|| ApiError::bad("无法按照当前比例组卷，请重新选择题量。"))?;
        amounts[order[i]] = pick;
        need -= pick;
    }
    Ok(amounts)
}
