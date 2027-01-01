//! AI 题库识别：把 Word / PDF / 排版混乱的文字交给大模型，整理成结构化题目
//!
//! - 支持两种协议：OpenAI 兼容（DeepSeek、通义千问、智谱 GLM、Kimi、OpenAI、Ollama 等）与 Anthropic（Claude）
//! - 长文本按行分块（默认 2500 字/块，尽量切在题目开头）；接口按「段」分批返回（chunk_start / chunk_limit / has_more），
//!   前端并发逐段调用并汇总，所以单次导入可以处理上百段（约百万字）的文档
//! - 准确性/完整性：显式要求足够长的输出（max_tokens，避免被服务商默认的小上限截断漏题）；提示词要求逐题输出不漏题；
//!   某段输出无法解析时（多半是被截断）把该段对半拆开重新识别，最后兜底从截断的输出里捞出完整题目并标注提醒
//! - 对模型输出做容错解析（代码块、前后废话、选项/答案的各种写法）

use crate::import::{finalize_ai_row, ParsedRow};
use crate::models::OptionItem;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::future::Future;
use std::pin::Pin;
use std::sync::OnceLock;
use std::time::Duration;

/// 每段约多少字。段越小，模型一次要输出的题越少：越不容易漏题/答错，也越不容易被输出上限截断
pub const CHUNK_CHARS: usize = 2500;
/// 单次 HTTP 请求最多处理几段（前端逐段请求，这里是兜底上限）
pub const MAX_CHUNKS_PER_REQUEST: usize = 30;
/// 单次导入允许的最大总段数：前端会自动分段并发循环，约 135 万字
pub const MAX_TOTAL_CHUNKS: usize = 540;
/// 单次请求要求模型最多输出的 tokens（不传的话很多服务商默认只有 1k–4k，长段输出会被截断导致漏题）
pub const MAX_OUTPUT_TOKENS: i64 = 8192;
/// 某段输出无法解析时，把这一段对半拆开再试的最大层数（2 层 = 最多拆成 4 小段）
const MAX_SPLIT_DEPTH: usize = 2;

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
pub struct AiConfig {
    #[serde(default)]
    pub protocol: String, // openai | anthropic
    pub base_url: String,
    pub api_key: String,
    pub model: String,
}

impl AiConfig {
    pub fn is_configured(&self) -> bool {
        !self.api_key.trim().is_empty() && !self.base_url.trim().is_empty() && !self.model.trim().is_empty()
    }
    pub fn protocol(&self) -> &str {
        if self.protocol == "anthropic" { "anthropic" } else { "openai" }
    }
}

/// 一道由 AI 整理出的题（同时也是前端 commit-rows 提交的行结构）
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
pub struct AiQuestion {
    #[serde(alias = "type", alias = "题型")]
    pub qtype: String,
    #[serde(alias = "question", alias = "题目")]
    pub stem: String,
    #[serde(default,alias="material",alias="材料",alias="阅读材料",skip_serializing_if="String::is_empty")]
    pub passage:String,
    #[serde(default)]
    pub options: Vec<OptionItem>,
    #[serde(default, alias = "correct_answer", alias = "答案")]
    pub answer: String,
    #[serde(default, alias = "analysis", alias = "解析")]
    pub explanation: String,
    #[serde(default, alias = "章节")]
    pub chapter: String,
    #[serde(default, alias = "knowledge_point", alias = "考点", alias = "知识点")]
    pub knowledge: String,
    #[serde(default)]
    pub difficulty: Option<i64>,
    #[serde(default)]
    pub tags: String,
    #[serde(default)]
    pub source: String,
}

pub struct AiResult {
    pub rows: Vec<ParsedRow>,
    pub model: String,
    /// 本批实际处理的段数
    pub chunks: usize,
    pub prompt_tokens: i64,
    pub completion_tokens: i64,
    pub total_chars: usize,
    /// 全文总段数
    pub total_chunks: usize,
    /// 本批处理的段范围 [chunk_start, chunk_end)
    pub chunk_start: usize,
    pub chunk_end: usize,
}

/// 计算某一批要处理的段范围 [start, end)：start 超出范围时返回空区间，limit 限制在 1..=MAX_CHUNKS_PER_REQUEST
pub fn chunk_range(total: usize, start: usize, limit: usize) -> (usize, usize) {
    let s = start.min(total);
    let l = limit.clamp(1, MAX_CHUNKS_PER_REQUEST);
    (s, (s + l).min(total))
}

pub const SYSTEM_PROMPT: &str = r#"你是一个严谨的题库整理助手。用户会给你一段从 Word / PDF 题库、讲义或试卷中提取出来的文字，请把它整理成结构化的题目。

只输出一个 JSON 对象，不要输出解释、Markdown 代码块或任何多余文字。格式如下：
{"questions":[{"type":"single","stem":"题干","options":[{"key":"A","text":"选项内容"},{"key":"B","text":"选项内容"}],"answer":"B","explanation":"解析","chapter":"章节","knowledge":"知识点","difficulty":3,"tags":""}]}

必须遵守的规则：
1. type 只能是 single（单选）、multiple（多选）、judge（判断）、fill（填空）、reading（阅读理解）、cloze（完形填空）、word_bank（选词填空）、listening（听力选择）、translation（段落翻译）之一。
阅读、听力和完形每道小题拆成一条记录。原文有共用材料时把它完整复制到每题的 passage，缺少听力材料时仅保留题干和选项。选词填空的表格每行一题，每行保留完整的 A 至 Z 备选词和该行答案字母。整篇多空可作一题，stem 用 ___ 标记各空，answer 按空位顺序用分号分隔字母，不重复使用。翻译题 stem 放待译原文，answer 放整段参考译文，保留标点，不分割，options 用空数组。
2. 一道都不能漏：逐题输出原文中的全部题目，题目数量要与原文一致；不要合并、跳过或总结，不要因为篇幅长而省略后面的题。
3. 忠实于原文：题干、选项、答案、解析都照抄原文，不要改写、不要编造（填空题干按第 9 条把空位统一写成 ____）；原文没有解析就留空字符串；原文没有给出答案时，answer 填 ""，不要猜测。
4. answer 写法：单选用选项字母，如 "B"；多选用英文逗号分隔，如 "A,C"；判断题只能写 "对" 或 "错"——原文写 √ / ×、✓ / ✗、正确 / 错误、T / F、是 / 否 的，一律转成 "对" 或 "错"，不要写 "正确（√）" 这类混合写法；填空直接写答案，多个空用英文分号 ; 分隔，同一个空有多个可接受写法用 | 分隔（如 "北京|北京市"）。
5. 选择题必须给出完整选项（key 为 A、B、C…，按原题顺序，文字照抄原文）；判断题的 options 为空数组；填空题的 options 为空数组。
6. 题干里不要带题号。原表有模块时原样保留到 chapter，正卷和附录分别保留。原题号、教材页码等放入 source，如 "教材页码 23 · 原题号 46"，只填原表提供的字段。阅读、完形、听力、选词填空的共用材料放在 passage，其他题型的案例或表格放在 stem 前面，用换行分隔。每道小题都要单独输出一条。
7. 原文是表格时，每一行就是一道题。
8. 自动划分章节（chapter 必填）：优先用原文里的章节 / 模块标题（如「第一章 言语理解」填「言语理解」，「一、常识判断」填「常识判断」，「第二节 数量关系」填「数量关系」）；原文没有章节标题时，根据题目内容归纳一个 2–8 字的章节名（如 言语理解、数量关系、判断推理、政治常识、法律常识、科技常识）；同一份文档里内容同类的题必须使用完全相同的章节名，让题库可以按章节划分。
9. 填空题：题干里原文有空位就保留——统一写成 ____（四个下划线），原文用括号、带下划线或高亮的空格、横线表示的空位，也改写为 ____，不要省略、不要合并；原文本来没有空位（例如整句默写、名词解释式填空）就照抄题干，不要自己硬加 ____。多个空按先后顺序，answer 用英文分号分隔。
10. 字体颜色与格式标记：文字里可能出现 ⟪红⟫…⟪/红⟫（红色文字）、⟪彩⟫…⟪/彩⟫（其他彩色文字）、⟪高亮⟫…⟪/高亮⟫（高亮或底纹）、⟪下划线⟫…⟪/下划线⟫（带下划线的文字）。红色 / 彩色 / 高亮的文字通常是答案或重点：如果它标出的是选项字母、√ / ×、答案词或结论，请优先把它作为该题的 answer（原文没有单独的答案行时尤其要这样判断）；⟪下划线⟫ 或 ⟪高亮⟫ 的文字如果出现在填空位置（书名号、括号里或句子中明显是答案的词），它就是该空的答案：题干该处写成 ____，answer 填这段文字；其余情况下标记只是强调，照常整理即可。输出的题干、选项、答案里不要出现 ⟪ 或 ⟫。
11. knowledge 填考点或知识点，没有就留空字符串；difficulty 是 1–5 的整数（没有依据就填 3）。
12. 页眉、页脚、页码、目录、考试说明、单纯的答案列表等不是题目的内容，请忽略。
13. 如果这段文字里没有可以整理的题目，返回 {"questions":[]}。
14. 输出必须是完整、合法的 JSON（结尾要有 ]}），不要在中途截断。"#;

/// 把提取出的文本切成适合单次请求的块（按行累积；遇到新题开头优先换块；超长行硬切）
pub fn split_chunks(text: &str) -> Vec<String> {
    let normalized = text.replace("\r\n", "\n").replace('\r', "\n");
    let mut units: Vec<String> = Vec::new();
    for line in normalized.lines() {
        let line = line.trim_end();
        if line.chars().count() <= CHUNK_CHARS {
            units.push(line.to_string());
        } else {
            let chars: Vec<char> = line.chars().collect();
            for w in chars.chunks(CHUNK_CHARS) {
                units.push(w.iter().collect());
            }
        }
    }
    let mut chunks: Vec<String> = Vec::new();
    let mut cur = String::new();
    let mut cur_len = 0usize;
    for u in units {
        let ulen = u.chars().count() + 1;
        let starts_question = crate::import::looks_like_question_start(&u);
        if cur_len > 0 && cur_len + ulen > CHUNK_CHARS && (starts_question || cur_len + ulen > CHUNK_CHARS + 600) {
            let done = std::mem::take(&mut cur);
            if !done.trim().is_empty() {
                chunks.push(done);
            }
            cur_len = 0;
        }
        cur.push_str(&u);
        cur.push('\n');
        cur_len += ulen;
    }
    if !cur.trim().is_empty() {
        chunks.push(cur);
    }
    chunks
}

// ---------------------------------------------------------------------------
// 容错解析模型输出
// ---------------------------------------------------------------------------

fn find_balanced(t: &str, start: usize, open: char, close: char) -> Option<&str> {
    let mut depth = 0i32;
    let mut in_str = false;
    let mut esc = false;
    for (idx, ch) in t[start..].char_indices() {
        if in_str {
            if esc {
                esc = false;
            } else if ch == '\\' {
                esc = true;
            } else if ch == '"' {
                in_str = false;
            }
            continue;
        }
        if ch == '"' {
            in_str = true;
        } else if ch == open {
            depth += 1;
        } else if ch == close {
            depth -= 1;
            if depth == 0 {
                return Some(&t[start..start + idx + ch.len_utf8()]);
            }
        }
    }
    None
}

/// 从模型输出里尽力抠出一个 JSON 值（容忍 ```json 代码块、前后废话）
pub fn extract_json(text: &str) -> Option<Value> {
    let t = text.trim();
    if t.is_empty() {
        return None;
    }
    // 去掉 Markdown 代码块围栏
    let t2 = t
        .trim_start_matches("```json")
        .trim_start_matches("```JSON")
        .trim_start_matches("```")
        .trim_end_matches("```")
        .trim();
    for candidate in [t, t2] {
        if let Ok(v) = serde_json::from_str::<Value>(candidate) {
            return Some(v);
        }
    }
    // 扫描第一个 { 或 [
    let first_obj = t.find('{');
    let first_arr = t.find('[');
    let starts = [first_obj.map(|i| (i, '{', '}')), first_arr.map(|i| (i, '[', ']'))];
    let mut order: Vec<(usize, char, char)> = starts.into_iter().flatten().collect();
    order.sort_by_key(|x| x.0);
    for (idx, open, close) in order {
        if let Some(slice) = find_balanced(t, idx, open, close) {
            if let Ok(v) = serde_json::from_str::<Value>(slice) {
                return Some(v);
            }
        }
    }
    None
}

fn value_to_string(v: &Value) -> String {
    match v {
        Value::String(s) => s.trim().to_string(),
        Value::Number(n) => n.to_string(),
        Value::Bool(b) => if *b { "对".into() } else { "错".into() },
        Value::Array(a) => a.iter().map(value_to_string).filter(|s| !s.is_empty()).collect::<Vec<_>>().join(","),
        _ => String::new(),
    }
}

fn get_any<'a>(obj: &'a serde_json::Map<String, Value>, keys: &[&str]) -> Option<&'a Value> {
    for k in keys {
        if let Some(v) = obj.get(*k) {
            if !v.is_null() {
                return Some(v);
            }
        }
    }
    None
}

fn default_key(i: usize) -> String {
    if i<26 { ((b'A'+i as u8) as char).to_string() } else { (i+1).to_string() }
}

fn parse_options(v: Option<&Value>) -> Vec<OptionItem> {
    match v {
        Some(Value::Array(a)) => {
            let mut out: Vec<OptionItem> = Vec::new();
            for (i, item) in a.iter().enumerate() {
                match item {
                    Value::Object(o) => {
                        let key = get_any(o, &["key", "label", "k", "letter"]).map(value_to_string).unwrap_or_default();
                        let text = get_any(o, &["text", "value", "content", "v", "option"]).map(value_to_string).unwrap_or_default();
                        let key = if key.trim().is_empty() { default_key(i) } else { key.trim().trim_end_matches(['.', '．', '、', ')', '）']).to_uppercase() };
                        out.push(OptionItem { key, text });
                    }
                    Value::String(s) => {
                        let t = s.trim();
                        let mut chars = t.chars();
                        let first = chars.next().unwrap_or(' ');
                        let rest = chars.as_str();
                        if first.is_ascii_alphabetic() && rest.starts_with(['.', '．', '、', ')', '）', ':', '：', ' ']) {
                            let text = rest.trim_start_matches(['.', '．', '、', ')', '）', ':', '：', ' ']).trim().to_string();
                            out.push(OptionItem { key: first.to_ascii_uppercase().to_string(), text });
                        } else {
                            out.push(OptionItem { key: default_key(i), text: t.to_string() });
                        }
                    }
                    _ => {}
                }
            }
            out
        }
        Some(Value::Object(o)) => {
            let mut items: Vec<OptionItem> = o
                .iter()
                .map(|(k, v)| OptionItem {
                    key: k.trim().trim_end_matches(['.', '．', '、', ')', '）']).to_uppercase(),
                    text: value_to_string(v),
                })
                .collect();
            items.sort_by(|a, b| a.key.cmp(&b.key));
            items
        }
        _ => Vec::new(),
    }
}

/// 解析模型输出的 JSON → 题目数组（做字段名、选项格式、答案写法的容错）
pub fn parse_ai_questions(content: &str) -> Result<Vec<AiQuestion>, String> {
    let v = extract_json(content).ok_or_else(|| "没有找到合法的 JSON".to_string())?;
    let arr: Vec<&Value> = match &v {
        Value::Array(a) => a.iter().collect(),
        Value::Object(o) => {
            if let Some(a) = get_any(o, &["questions", "items", "data", "list", "题目"]).and_then(|x| x.as_array()) {
                a.iter().collect()
            } else if o.contains_key("stem") || o.contains_key("题干") || o.contains_key("question") {
                vec![&v]
            } else {
                return Ok(Vec::new());
            }
        }
        _ => return Ok(Vec::new()),
    };

    let mut out: Vec<AiQuestion> = Vec::new();
    for item in arr {
        let Some(o) = item.as_object() else { continue };
        let qtype = get_any(o, &["type", "qtype", "题型", "question_type"]).map(value_to_string).unwrap_or_default();
        let stem = get_any(o, &["stem", "question", "题干", "题目", "content"]).map(value_to_string).unwrap_or_default();
        if stem.trim().is_empty() {
            continue;
        }
        let passage=get_any(o,&["passage","material","阅读材料","材料"]).map(value_to_string).unwrap_or_default();
        let options = parse_options(get_any(o, &["options", "选项", "choices","词库"]));
        let answer = get_any(o, &["answer", "correct_answer", "答案", "correct"]).map(value_to_string).unwrap_or_default();
        let explanation = get_any(o, &["explanation", "analysis", "解析", "analyze"]).map(value_to_string).unwrap_or_default();
        let chapter = get_any(o, &["chapter", "章节", "模块", "section"]).map(value_to_string).unwrap_or_default();
        let knowledge = get_any(o, &["knowledge", "knowledge_point", "知识点", "考点", "kp"]).map(value_to_string).unwrap_or_default();
        let tags = get_any(o, &["tags", "标签"]).map(value_to_string).unwrap_or_default();
        let source = get_any(o, &["source", "来源"]).map(value_to_string).unwrap_or_default();
        let difficulty = get_any(o, &["difficulty", "难度", "level"]).and_then(|d| match d {
            Value::Number(n) => n.as_i64().or_else(|| n.as_f64().map(|f| f.round() as i64)),
            Value::String(s) => s.trim().parse::<f64>().ok().map(|f| f.round() as i64),
            _ => None,
        }).map(|d| d.clamp(1, 5));
        out.push(AiQuestion { qtype, stem, passage, options, answer, explanation, chapter, knowledge, difficulty, tags, source });
    }
    Ok(out)
}

/// 从（可能被截断的）模型输出里，尽力捞出已经完整的题目对象。
/// 典型场景：模型输出到一半达到 max_tokens 上限，JSON 没闭合；前面的题目对象是完整的。
pub fn salvage_questions(content: &str) -> Vec<AiQuestion> {
    let Some(start) = content.find('[') else { return Vec::new() };
    let bytes = content.as_bytes();
    let mut i = start + 1;
    let mut out: Vec<AiQuestion> = Vec::new();
    loop {
        while i < bytes.len() && matches!(bytes[i], b' ' | b'\n' | b'\r' | b'\t' | b',') {
            i += 1;
        }
        if i >= bytes.len() || bytes[i] != b'{' {
            break;
        }
        let Some(slice) = find_balanced(content, i, '{', '}') else { break };
        match parse_ai_questions(slice) {
            Ok(mut qs) if !qs.is_empty() => {
                out.append(&mut qs);
                i += slice.len();
            }
            _ => break,
        }
    }
    out
}

/// 把一段文本对半拆成两片：优先切在题目开头（且落在中间 30%–70%），否则切在离中点最近的非空行行首。
/// 文本太短或只有一行时返回 None。
pub fn split_in_half(text: &str) -> Option<(&str, &str)> {
    if text.chars().count() < 300 {
        return None;
    }
    let total = text.len();
    let mid = total / 2;
    let mut best_q: Option<(usize, usize)> = None;
    let mut best_any: Option<(usize, usize)> = None;
    let mut off = 0usize;
    for (i, raw) in text.split_inclusive('\n').enumerate() {
        let line = raw.trim_end_matches(['\r', '\n']);
        if i > 0 && !line.trim().is_empty() {
            let dist = off.abs_diff(mid);
            if best_any.map_or(true, |(_, d)| dist < d) {
                best_any = Some((off, dist));
            }
            if crate::import::looks_like_question_start(line) && best_q.map_or(true, |(_, d)| dist < d) {
                best_q = Some((off, dist));
            }
        }
        off += raw.len();
    }
    let pick = match best_q {
        Some((o, _)) if o * 10 >= total * 3 && o * 10 <= total * 7 => o,
        _ => best_any?.0,
    };
    if pick == 0 || pick >= total {
        return None;
    }
    Some((&text[..pick], &text[pick..]))
}

// ---------------------------------------------------------------------------
// HTTP 调用
// ---------------------------------------------------------------------------

fn friendly_req_err(e: &reqwest::Error) -> String {
    if e.is_timeout() {
        "请求超时（超过 180 秒），可能是文档太长或网络较慢，请稍后重试".to_string()
    } else if e.is_connect() {
        format!("连接失败，请检查网络或接口地址（{}）", e)
    } else {
        format!("{}", e)
    }
}

fn http_err(code: u16, body: &str) -> String {
    let detail: String = body.chars().take(200).collect();
    let detail = detail.replace('\n', " ");
    match code {
        401 | 403 => format!("AI 服务拒绝访问（HTTP {}）：API Key 无效或没有权限。{}", code, detail),
        404 => format!("接口地址不存在（HTTP 404）：请检查 Base URL 是否填写正确。{}", detail),
        429 => format!("AI 服务限流或余额不足（HTTP 429），请稍后再试。{}", detail),
        400 => format!("AI 服务返回错误（HTTP 400）：{}", detail),
        _ => format!("AI 服务返回错误（HTTP {}）：{}", code, detail),
    }
}

/// 复用一个带连接池的 HTTP 客户端：前端会连续/并发地多次调用，复用 TLS 连接能省不少时间
pub(crate) fn http_client() -> Result<&'static reqwest::Client, String> {
    static CLIENT: OnceLock<Result<reqwest::Client, String>> = OnceLock::new();
    CLIENT
        .get_or_init(|| {
            reqwest::Client::builder()
                .timeout(Duration::from_secs(180))
                .connect_timeout(Duration::from_secs(20))
                .pool_idle_timeout(Duration::from_secs(120))
                .pool_max_idle_per_host(16)
                .build()
                .map_err(|e| format!("初始化 HTTP 客户端失败：{}", e))
        })
        .as_ref()
        .map_err(|e| e.clone())
}

/// 400 错误里是否在抱怨 max_tokens / 上下文长度（各家措辞不一样，中英文关键词都看一下）
fn complains_about_tokens(text: &str) -> bool {
    let lower = text.to_lowercase();
    ["max_tokens", "max_output_tokens", "max_completion_tokens", "context", "maximum", "token"]
        .iter()
        .any(|k| lower.contains(k))
        || ["上下文", "长度", "最大", "超出"].iter().any(|k| text.contains(k))
}

async fn chat(cfg: &AiConfig, system: &str, user: &str) -> Result<(String, i64, i64), String> {
    chat_content(cfg,system,json!(user)).await
}

pub(crate) async fn chat_content(cfg: &AiConfig, system: &str, user: Value) -> Result<(String, i64, i64), String> {
    let client = http_client()?;
    let base = cfg.base_url.trim().trim_end_matches('/');
    let key = cfg.api_key.trim();

    if cfg.protocol() == "anthropic" {
        let url = if base.ends_with("/messages") {
            base.to_string()
        } else if base.ends_with("/v1") {
            format!("{}/messages", base)
        } else {
            format!("{}/v1/messages", base)
        };
        // 先要 8192 输出；个别模型上限更低时按 400 提示逐次减半
        let mut max_tokens: i64 = MAX_OUTPUT_TOKENS;
        let mut last_status = 0u16;
        let mut last_text = String::new();
        for _ in 0..4 {
            let body = json!({
                "model": cfg.model.trim(),
                "max_tokens": max_tokens,
                "temperature": 0.1,
                "system": system,
                "messages": [{"role": "user", "content": user}],
            });
            let resp = client
                .post(&url)
                .header("x-api-key", key)
                .header("anthropic-version", "2023-06-01")
                .header("content-type", "application/json")
                .json(&body)
                .send()
                .await
                .map_err(|e| format!("无法连接 AI 服务：{}", friendly_req_err(&e)))?;
            let status = resp.status();
            let text = resp.text().await.unwrap_or_default();
            if status.is_success() {
                let v: Value = serde_json::from_str(&text).map_err(|_| "AI 服务返回的不是 JSON".to_string())?;
                let content = v
                    .get("content")
                    .and_then(|c| c.as_array())
                    .map(|arr| {
                        arr.iter()
                            .filter(|b| b.get("type").and_then(|t| t.as_str()) == Some("text"))
                            .filter_map(|b| b.get("text").and_then(|t| t.as_str()))
                            .collect::<Vec<_>>()
                            .join("")
                    })
                    .unwrap_or_default();
                let pt = v.pointer("/usage/input_tokens").and_then(|x| x.as_i64()).unwrap_or(0);
                let ct = v.pointer("/usage/output_tokens").and_then(|x| x.as_i64()).unwrap_or(0);
                return Ok((content, pt, ct));
            }
            last_status = status.as_u16();
            last_text = text;
            if last_status == 400 && max_tokens > 1024 && complains_about_tokens(&last_text) {
                max_tokens /= 2;
                continue;
            }
            break;
        }
        return Err(http_err(last_status, &last_text));
    }

    // OpenAI 兼容协议
    let url = if base.ends_with("/chat/completions") {
        base.to_string()
    } else {
        format!("{}/chat/completions", base)
    };
    let mut max_tokens: Option<i64> = Some(MAX_OUTPUT_TOKENS);
    let mut json_mode = true; // response_format: json_object
    let mut last_status = 0u16;
    let mut last_text = String::new();
    for _ in 0..6 {
        let mut body = json!({
            "model": cfg.model.trim(),
            "temperature": 0.1,
            "stream": false,
            "messages": [{"role": "system", "content": system}, {"role": "user", "content": user}],
        });
        if json_mode {
            body["response_format"] = json!({"type": "json_object"});
        }
        if let Some(m) = max_tokens {
            body["max_tokens"] = json!(m);
        }
        let resp = client
            .post(&url)
            .header("Authorization", format!("Bearer {}", key))
            .header("content-type", "application/json")
            .json(&body)
            .send()
            .await
            .map_err(|e| format!("无法连接 AI 服务：{}", friendly_req_err(&e)))?;
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        if status.is_success() {
            let v: Value = serde_json::from_str(&text).map_err(|_| "AI 服务返回的不是 JSON".to_string())?;
            let content = v
                .pointer("/choices/0/message/content")
                .and_then(|c| c.as_str())
                .unwrap_or("")
                .to_string();
            let pt = v.pointer("/usage/prompt_tokens").and_then(|x| x.as_i64()).unwrap_or(0);
            let ct = v.pointer("/usage/completion_tokens").and_then(|x| x.as_i64()).unwrap_or(0);
            return Ok((content, pt, ct));
        }
        last_status = status.as_u16();
        last_text = text;
        if last_status == 400 {
            let lower = last_text.to_lowercase();
            // 1) 有些服务商 / 旧模型不支持 response_format：去掉该参数重试
            if json_mode && lower.contains("response_format") {
                json_mode = false;
                continue;
            }
            // 2) max_tokens 超出服务商允许的范围（小上下文 / 旧模型）：减半重试，最后干脆不传
            if max_tokens.is_some() && complains_about_tokens(&last_text) {
                max_tokens = match max_tokens {
                    Some(m) if m > 1024 => Some(m / 2),
                    _ => None,
                };
                continue;
            }
        }
        break;
    }
    Err(http_err(last_status, &last_text))
}

/// 测试连接：发一条极短的消息，确认地址 / Key / 模型可用
pub async fn test_connection(cfg: &AiConfig) -> Result<String, String> {
    if !cfg.is_configured() {
        return Err("请先填写并保存 Base URL、模型和 API Key".into());
    }
    let (content, _, _) = chat(cfg, "你是一个连接测试助手。", "请只回复两个字：正常").await?;
    let reply: String = content.trim().chars().take(40).collect();
    if reply.is_empty() {
        return Err("AI 服务返回了空内容，请检查模型名称是否正确".into());
    }
    Ok(reply)
}

fn to_rows(items: Vec<AiQuestion>) -> Vec<ParsedRow> {
    items.iter().enumerate().map(|(i, q)| finalize_ai_row(i + 1, q)).collect()
}

fn warn_first(rows: &mut [ParsedRow], msg: String) {
    if let Some(first) = rows.first_mut() {
        first.warnings.push(msg);
        if first.status == "ok" {
            first.status = "warn".into();
        }
    }
}

/// 识别一小段文字（一段，或拆分后的半段）：
/// 请求 → 解析；解析失败带严格提示重试一次；还不行就把它对半拆开分别识别（最多 MAX_SPLIT_DEPTH 层）；
/// 实在不行，从（可能被截断的）输出里捞出完整的题目并标注提醒。label 形如「第 3/33 段」，单段文档时为空。
/// （递归的 async fn 需要把 Future 装箱）
fn process_piece<'a>(
    cfg: &'a AiConfig,
    piece: String,
    label: String,
    depth: usize,
    prompt_tokens: &'a mut i64,
    completion_tokens: &'a mut i64,
) -> Pin<Box<dyn Future<Output = Result<Vec<ParsedRow>, String>> + Send + 'a>> {
    Box::pin(async move {
    let head = if label.is_empty() {
        "请整理下面这段文字中的全部题目，逐题输出、一道都不要漏：".to_string()
    } else {
        format!("请整理下面这段文字（{}）中的全部题目，逐题输出、一道都不要漏：", label)
    };
    let user = format!("{}\n<text>\n{}\n</text>", head, piece);
    let map_err = |e: String| if label.is_empty() { e } else { format!("{}识别失败：{}", label, e) };
    let (content, p, c) = chat(cfg, SYSTEM_PROMPT, &user).await.map_err(map_err)?;
    *prompt_tokens += p;
    *completion_tokens += c;
    let mut last_content = content;
    let mut parsed = parse_ai_questions(&last_content);
    if parsed.is_err() {
        // 模型偶尔会输出不合法 JSON（多半是被输出上限截断）：带上更严格的提示重试一次
        let retry_user = format!(
            "{}\n\n注意：上一次的输出不是合法 JSON（可能被截断了）。请只输出一个 JSON 对象（{{\"questions\":[...]}}），包含原文中的全部题目，不要包含任何其他文字或代码块。",
            user
        );
        let (content2, p2, c2) = chat(cfg, SYSTEM_PROMPT, &retry_user)
            .await
            .map_err(|e| if label.is_empty() { e } else { format!("{}重试失败：{}", label, e) })?;
        *prompt_tokens += p2;
        *completion_tokens += c2;
        last_content = content2;
        parsed = parse_ai_questions(&last_content);
    }
    match parsed {
        Ok(items) => Ok(to_rows(items)),
        Err(e) => {
            // 1) 把这一段对半拆开分别识别（两半都成功才算整体成功；只有一半成功时保留它并标注）
            if depth < MAX_SPLIT_DEPTH {
                if let Some((a, b)) = split_in_half(&piece) {
                    let la = if label.is_empty() { "上半段".to_string() } else { format!("{}（上半）", label) };
                    let lb = if label.is_empty() { "下半段".to_string() } else { format!("{}（下半）", label) };
                    let (a, b) = (a.to_string(), b.to_string());
                    let ra = process_piece(cfg, a, la, depth + 1, &mut *prompt_tokens, &mut *completion_tokens).await;
                    let rb = process_piece(cfg, b, lb, depth + 1, &mut *prompt_tokens, &mut *completion_tokens).await;
                    return match (ra, rb) {
                        (Ok(mut x), Ok(mut y)) => {
                            x.append(&mut y);
                            Ok(x)
                        }
                        (Ok(mut x), Err(eb)) => {
                            warn_first(&mut x, format!("本段后半部分识别失败：{}", eb));
                            Ok(x)
                        }
                        (Err(ea), Ok(mut y)) => {
                            warn_first(&mut y, format!("本段前半部分识别失败：{}", ea));
                            Ok(y)
                        }
                        (Err(ea), Err(_)) => Err(ea),
                    };
                }
            }
            // 2) 兜底：从被截断的输出里捞出已经完整的题目，并逐题标注「可能不完整」
            let salvaged = salvage_questions(&last_content);
            if !salvaged.is_empty() {
                let mut rows = to_rows(salvaged);
                for r in rows.iter_mut() {
                    r.warnings.push("AI 输出不完整（可能被截断），本段只识别出部分题目，请核对是否漏题".into());
                    if r.status == "ok" {
                        r.status = "warn".into();
                    }
                }
                return Ok(rows);
            }
            Err(if label.is_empty() {
                format!("AI 输出无法解析为题目 JSON：{}", e)
            } else {
                format!("{}的 AI 输出无法解析为题目 JSON：{}", label, e)
            })
        }
    }
    })
}

/// 识别文本的第 [chunk_start, chunk_start+chunk_limit) 段：分块请求 → 解析 → 预检归一化。
/// 长文档由前端按段循环调用（每次 chunk_limit=1），每段结果返回后前端立刻更新进度；
/// 单次请求最多处理 MAX_CHUNKS_PER_REQUEST 段，整份文档最多 MAX_TOTAL_CHUNKS 段。
pub async fn recognize(cfg: &AiConfig, text: &str, chunk_start: usize, chunk_limit: usize) -> Result<AiResult, String> {
    if !cfg.is_configured() {
        return Err("还没有配置 AI 模型：请在「我的 → AI 模型设置」里填写服务商、API Key 和模型".into());
    }
    let chunks = split_chunks(text);
    if chunks.is_empty() {
        return Err("没有可识别的文字".into());
    }
    let total_chunks = chunks.len();
    if total_chunks > MAX_TOTAL_CHUNKS {
        return Err(format!(
            "文档太长：约 {} 字，需要分成 {} 段，超过单次导入上限 {} 段（约 {} 万字）。请拆分文件后分次导入。",
            text.chars().count(),
            total_chunks,
            MAX_TOTAL_CHUNKS,
            MAX_TOTAL_CHUNKS * CHUNK_CHARS / 10000
        ));
    }
    let (start, end) = chunk_range(total_chunks, chunk_start, chunk_limit);
    let total = end - start;
    let mut rows: Vec<ParsedRow> = Vec::new();
    let mut prompt_tokens = 0i64;
    let mut completion_tokens = 0i64;

    for (i, chunk) in chunks[start..end].iter().enumerate() {
        let no = start + i + 1; // 全局段号（从 1 开始）
        let label = if total_chunks > 1 { format!("第 {}/{} 段", no, total_chunks) } else { String::new() };
        let mut piece_rows = process_piece(cfg, chunk.clone(), label, 0, &mut prompt_tokens, &mut completion_tokens).await?;
        rows.append(&mut piece_rows);
    }
    for (i, r) in rows.iter_mut().enumerate() {
        r.row = i + 1;
    }

    Ok(AiResult {
        rows,
        model: cfg.model.trim().to_string(),
        chunks: total,
        prompt_tokens,
        completion_tokens,
        total_chars: text.chars().count(),
        total_chunks,
        chunk_start: start,
        chunk_end: end,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn json_extraction_is_tolerant() {
        let a = "好的，以下是整理结果：\n```json\n{\"questions\":[{\"type\":\"single\",\"stem\":\"1+1=?\",\"options\":[\"A. 1\",\"B. 2\"],\"answer\":\"B\"}]}\n```\n希望有帮助！";
        let qs = parse_ai_questions(a).unwrap();
        assert_eq!(qs.len(), 1);
        assert_eq!(qs[0].qtype, "single");
        assert_eq!(qs[0].options.len(), 2);
        assert_eq!(qs[0].options[1].key, "B");
        assert_eq!(qs[0].options[1].text, "2");
        assert_eq!(qs[0].answer, "B");

        // 顶层直接是数组
        let b = r#"[{"type":"判断题","stem":"地球是圆的","answer":true}]"#;
        let qs = parse_ai_questions(b).unwrap();
        assert_eq!(qs[0].answer, "对");
        assert_eq!(qs[0].qtype, "判断题");

        // 选项是对象、答案是数组
        let c = r#"{"questions":[{"type":"multiple","stem":"偶数有","options":{"A":"2","B":"3","C":"4"},"answer":["A","C"],"difficulty":"4"}]}"#;
        let qs = parse_ai_questions(c).unwrap();
        assert_eq!(qs[0].options.len(), 3);
        assert_eq!(qs[0].answer, "A,C");
        assert_eq!(qs[0].difficulty, Some(4));

        assert!(parse_ai_questions("完全不是 JSON").is_err());
        assert_eq!(parse_ai_questions("{\"questions\":[]}").unwrap().len(), 0);
    }

    #[test]
    fn chunk_range_batches() {
        assert_eq!(chunk_range(0, 0, 1), (0, 0));
        assert_eq!(chunk_range(1, 0, 1), (0, 1));
        assert_eq!(chunk_range(45, 0, 1), (0, 1));
        assert_eq!(chunk_range(45, 44, 1), (44, 45));
        assert_eq!(chunk_range(45, 0, 30), (0, 30));
        assert_eq!(chunk_range(45, 30, 30), (30, 45));
        assert_eq!(chunk_range(45, 45, 1), (45, 45)); // 已到末尾：空区间
        assert_eq!(chunk_range(45, 999, 1), (45, 45)); // 越界：空区间
        assert_eq!(chunk_range(10, 5, 0), (5, 6)); // limit 至少 1
        assert_eq!(chunk_range(100, 0, 999), (0, 30)); // limit 最多 MAX_CHUNKS_PER_REQUEST
        // 逐段循环能覆盖全文且不重不漏
        let total = 47;
        let mut seen = Vec::new();
        let mut s = 0;
        loop {
            let (a, b) = chunk_range(total, s, 1);
            if a == b { break; }
            seen.extend(a..b);
            s = b;
        }
        assert_eq!(seen, (0..total).collect::<Vec<_>>());
        // 按 30 段一批循环同样覆盖全文
        let mut seen2 = Vec::new();
        let mut s2 = 0;
        loop {
            let (a, b) = chunk_range(total, s2, 30);
            if a == b { break; }
            seen2.extend(a..b);
            s2 = b;
        }
        assert_eq!(seen2, (0..total).collect::<Vec<_>>());
    }

    #[test]
    fn salvage_recovers_complete_questions_from_truncated_output() {
        // 完整输出：应拿到全部
        let full = r#"{"questions":[{"type":"single","stem":"甲","options":[{"key":"A","text":"1"},{"key":"B","text":"2"}],"answer":"A"},{"type":"judge","stem":"乙","answer":"对"}]}"#;
        assert_eq!(salvage_questions(full).len(), 2);

        // 被截断：第三个对象只写了一半 → 前两个应被救回来
        let cut = r#"{"questions":[{"type":"single","stem":"甲","options":[{"key":"A","text":"1"},{"key":"B","text":"2"}],"answer":"A"},{"type":"judge","stem":"乙","answer":"对"},{"type":"single","stem":"丙","options":[{"key":"A","text":"1""#;
        let qs = salvage_questions(cut);
        assert_eq!(qs.len(), 2, "salvaged = {:?}", qs.iter().map(|q| q.stem.clone()).collect::<Vec<_>>());
        assert_eq!(qs[0].stem, "甲");
        assert_eq!(qs[1].stem, "乙");
        assert!(parse_ai_questions(cut).is_err(), "整段确实不是合法 JSON");

        // 没有数组 / 没有完整对象
        assert!(salvage_questions("完全不是 JSON").is_empty());
        assert!(salvage_questions("{\"questions\":[{\"type\":\"single\",\"stem\":\"只写了一半").is_empty());
        // 顶层直接是数组
        let arr = r#"[{"type":"judge","stem":"甲","answer":"对"},{"type":"judge","stem":"乙""#;
        assert_eq!(salvage_questions(arr).len(), 1);
    }

    #[test]
    fn split_in_half_prefers_question_boundaries() {
        let mut text = String::new();
        for i in 1..=20 {
            text.push_str(&format!("{}. 第{}题的题干，稍微写长一点点凑字数。\nA. 选项甲\nB. 选项乙\n答案：A\n", i, i));
        }
        let (a, b) = split_in_half(&text).expect("should split");
        assert_eq!(format!("{}{}", a, b), text);
        assert!(crate::import::looks_like_question_start(b.lines().next().unwrap()), "后半段应从题目开头开始: {:?}", &b[..b.len().min(24)]);
        assert!(a.len() * 10 >= text.len() * 3 && a.len() * 10 <= text.len() * 7, "切点应在中间 30%–70%: {} / {}", a.len(), text.len());
        // 太短 / 单行：不拆
        assert!(split_in_half("很短").is_none());
        assert!(split_in_half(&"字".repeat(600)).is_none());
    }

    #[test]
    fn chunking_respects_limits_and_question_boundaries() {
        let mut text = String::new();
        for i in 1..=400 {
            text.push_str(&format!("{}. 这是第 {} 道题，题干内容大概二十来个字左右。\nA. 选项甲\nB. 选项乙\n答案：A\n", i, i));
        }
        let chunks = split_chunks(&text);
        assert!(chunks.len() > 1, "should split");
        for c in &chunks {
            assert!(c.chars().count() <= CHUNK_CHARS + 600, "chunk too big: {}", c.chars().count());
            assert!(c.trim_start().chars().next().unwrap().is_ascii_digit() || c.starts_with("A."), "chunk should start at a question boundary: {:?}", &c[..12.min(c.len())]);
        }
        // 没有换行的超长文本也能被切开
        let long = "字".repeat(CHUNK_CHARS * 3 + 10);
        let chunks = split_chunks(&long);
        assert!(chunks.len() >= 3, "chunks = {}", chunks.len());
        for c in &chunks {
            assert!(c.chars().count() <= CHUNK_CHARS + 600);
        }
    }
}
