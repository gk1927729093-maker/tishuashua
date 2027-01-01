use super::*;

#[derive(Default, Serialize)]
pub(super) struct Report {
    pub errors: usize,
    pub warnings: usize,
    pub duplicates: usize,
    pub no_explanation: usize,
    pub no_knowledge: usize,
    pub issues: Vec<Value>,
}

pub(super) fn check(qs: &[AiQuestion]) -> Result<Report> {
    if qs.len() > cloud::MAX_CLOUD_QUESTIONS {
        return Err(oversized());
    }
    let mut result = Report::default();
    let mut first = HashMap::new();
    let mut heads = HashMap::new();
    for (i, q) in qs.iter().enumerate() {
        if q.stem.len() > 256 * 1024
            || q.passage.len() > 512 * 1024
            || q.explanation.len() > 256 * 1024
            || q.options.len() > 52
            || q.options
                .iter()
                .any(|o| o.text.len() > 64 * 1024 || o.key.len() > 32)
            || q.qtype.len() > 512
            || q.answer.len() > 64 * 1024
        {
            return Err(ApiError::bad(format!(
                "第 {} 题内容过长，请检查题目拆分与选项数量。",
                i + 1
            )));
        }
        let row = import::finalize_ai_row(i + 1, q);
        let mut errors = row.errors;
        let mut warnings = row.warnings;
        warnings.retain(|v| v != "解析为空" && v != "知识点为空");
        if row.explanation.is_empty() {
            result.no_explanation += 1
        }
        if row.knowledge.is_empty() {
            result.no_knowledge += 1
        }
        if row.qtype.is_empty() || q.qtype.trim().is_empty() {
            errors.push("请指定题型。".into())
        }
        if q.stem.contains('\0')
            || q.answer.contains('\0')
            || q.passage.contains('\0')
            || q.explanation.contains('\0')
        {
            errors.push("请移除题目中的空字符。".into())
        }
        if !q.passage.trim().is_empty()
            && !matches!(
                row.qtype.as_str(),
                "reading" | "cloze" | "word_bank" | "listening"
            )
        {
            errors.push("此题型不使用独立材料，请把材料移入题干或更改题型。".into());
        }
        if matches!(row.qtype.as_str(), "fill" | "translation" | "judge") && !q.options.is_empty() {
            errors.push("该题型不需要选择项，请去除选项或更改题型。".into())
        }
        let mut keys = HashSet::new();
        let mut texts = HashSet::new();
        for opt in &q.options {
            let k = opt.key.trim().to_uppercase();
            if k.len() != 1
                || !k.as_bytes()[0].is_ascii_uppercase()
                || !keys.insert(k)
                || opt.text.trim().is_empty()
            {
                errors.push("选项编号需为不重复的 A 至 Z，选项内容不能为空。".into());
                break;
            }
            if !texts.insert(opt.text.trim()) && !warnings.iter().any(|v| v.contains("相同的选项"))
            {
                warnings.push("存在内容相同的选项。".into());
            }
        }
        let mut duplicate = None;
        if errors.is_empty() {
            let head = crate::question::fingerprint(&row.qtype, &row.stem, &row.options, "");
            if let Some(n) = first.get(&row.fingerprint) {
                warnings.push(format!("与第 {n} 题的题干、选项和答案重复。"));
                result.duplicates += 1;
                duplicate = Some(*n)
            } else {
                first.insert(row.fingerprint, i + 1);
                if let Some(n) = heads.get(&head) {
                    errors.push(format!("与第 {n} 题的题干和选项相同，答案却不同，请核对。"));
                } else {
                    heads.insert(head, i + 1);
                }
            }
        }
        if !errors.is_empty() {
            result.errors += 1
        }
        if !warnings.is_empty() {
            result.warnings += 1
        }
        if !errors.is_empty() || !warnings.is_empty() {
            result
                .issues
                .push(json!({"at":i,"errors":errors,"warnings":warnings,"duplicate":duplicate}));
        }
    }
    Ok(result)
}
