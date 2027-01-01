#!/usr/bin/env python3
"""本地 mock 大模型服务（仅用于测试「题刷刷」的 AI 导入，不联网）。

同时模拟两种协议：
  POST /v1/chat/completions   OpenAI 兼容（Bearer 鉴权）
  POST /v1/messages           Anthropic（x-api-key + anthropic-version）

环境变量：MOCK_PORT（默认 3901）、MOCK_KEY（默认 mock-key-123456）
"""
import json
import os
import sys
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PORT = int(os.environ.get("MOCK_PORT", "3901"))
VALID_KEY = os.environ.get("MOCK_KEY", "mock-key-123456")
LOG = os.environ.get("MOCK_LOG", "/tmp/mock_llm.log")
# 模拟模型思考耗时（秒）：非「连接测试」的请求会先等这么久，方便截图看到加载态
DELAY = float(os.environ.get("MOCK_DELAY", "0"))
# 测试「中途失败保留已识别部分」：设为段号（如 "2"）时，第 N 段的请求直接返回 HTTP 500
FAIL_CHUNK = os.environ.get("MOCK_FAIL_CHUNK", "")
# 测试「限流重试」：设为段号（如 "3"）时，第 N 段的第一次请求返回 HTTP 429，之后恢复正常
RATE_LIMIT_CHUNK = os.environ.get("MOCK_429_CHUNK", "")
_rate_limited_once = set()

MESSY_QUESTIONS = [
    {
        "type": "single",
        "stem": "【资料一】近年来，随着城市更新行动持续推进，老旧小区改造成为不少城市改善民生的重要抓手。加装电梯、改造管网、增设停车位……一系列举措让老小区焕发新活力。不过，改造过程中也出现了意见难统一、资金难筹措、后续管理难维持等问题。\n老旧小区改造中出现的“三难”不包括（ ）",
        "options": [
            {"key": "A", "text": "意见难统一"},
            {"key": "B", "text": "资金难筹措"},
            {"key": "C", "text": "后续管理难维持"},
            {"key": "D", "text": "审批难通过"},
        ],
        "answer": "D",
        "explanation": "材料中提到的“三难”是意见难统一、资金难筹措、后续管理难维持，不包括审批难通过。",
        "chapter": "城市更新",
        "knowledge": "老旧小区改造",
        "difficulty": 2,
        "tags": "",
    },
    {
        "type": "single",
        "stem": "【资料一】近年来，随着城市更新行动持续推进，老旧小区改造成为不少城市改善民生的重要抓手。加装电梯、改造管网、增设停车位……一系列举措让老小区焕发新活力。不过，改造过程中也出现了意见难统一、资金难筹措、后续管理难维持等问题。专家指出，老旧小区改造不能“一改了之”，要建立长效管理机制，让改造成果真正长久惠及居民。\n专家认为老旧小区改造的关键是（ ）",
        "options": [
            {"key": "A", "text": "加装电梯"},
            {"key": "B", "text": "建立长效管理机制"},
            {"key": "C", "text": "增设停车位"},
            {"key": "D", "text": "改造管网"},
        ],
        "answer": "B",
        "explanation": "专家指出，要建立长效管理机制，让改造成果真正长久惠及居民。",
        "chapter": "城市更新",
        "knowledge": "老旧小区改造",
        "difficulty": 2,
        "tags": "",
    },
    {
        "type": "multiple",
        "stem": "【资料一】根据材料，下列属于老旧小区改造举措的有（ ）",
        "options": [
            {"key": "A", "text": "加装电梯"},
            {"key": "B", "text": "改造管网"},
            {"key": "C", "text": "增设停车位"},
            {"key": "D", "text": "新建学校"},
        ],
        "answer": "A,B,C",
        "explanation": "材料中提到的举措有加装电梯、改造管网、增设停车位；新建学校未提及。",
        "chapter": "城市更新",
        "knowledge": "老旧小区改造",
        "difficulty": 3,
        "tags": "",
    },
    {
        "type": "judge",
        "stem": "老旧小区改造可以“一改了之”。",
        "options": [],
        "answer": "错",
        "explanation": "",
        "chapter": "城市更新",
        "knowledge": "老旧小区改造",
        "difficulty": 2,
        "tags": "",
    },
    {
        "type": "fill",
        "stem": "材料中提到，改造要建立____管理机制，让改造成果长久惠及居民。",
        "options": [],
        "answer": "长效",
        "explanation": "",
        "chapter": "城市更新",
        "knowledge": "老旧小区改造",
        "difficulty": 1,
        "tags": "",
    },
]

DOCX_QUESTIONS = [
    {
        "type": "single",
        "stem": "我国的根本政治制度是（  ）",
        "options": [
            {"key": "A", "text": "人民代表大会制度"},
            {"key": "B", "text": "多党合作和政治协商制度"},
            {"key": "C", "text": "民族自治制度"},
            {"key": "D", "text": "基层群众自治制度"},
        ],
        "answer": "A",
        "explanation": "人民代表大会制度是我国的根本政治制度。",
        "chapter": "政治常识",
        "knowledge": "政治制度",
        "difficulty": 2,
        "tags": "",
    },
    {
        "type": "multiple",
        "stem": "下列属于公民基本权利的有（  ）",
        "options": [
            {"key": "A", "text": "选举权和被选举权"},
            {"key": "B", "text": "言论自由"},
            {"key": "C", "text": "受教育权"},
            {"key": "D", "text": "依法纳税"},
        ],
        "answer": "A,B,C",
        "explanation": "依法纳税是公民的基本义务，不是基本权利。",
        "chapter": "法律常识",
        "knowledge": "公民权利",
        "difficulty": 2,
        "tags": "",
    },
    {
        "type": "judge",
        "stem": "《义勇军进行曲》是中华人民共和国的国歌。",
        "options": [],
        "answer": "对",
        "explanation": "1949 年《义勇军进行曲》被确定为代国歌，2004 年正式写入宪法。",
        "chapter": "文化常识",
        "knowledge": "国歌",
        "difficulty": 1,
        "tags": "",
    },
    {
        "type": "fill",
        "stem": "我国现存最早的一部完整的农书是《____》。",
        "options": [],
        "answer": "齐民要术",
        "explanation": "北魏贾思勰所著《齐民要术》是我国现存最早的一部完整的农书。",
        "chapter": "文史常识",
        "knowledge": "农书",
        "difficulty": 2,
        "tags": "",
    },
]

PDF_QUESTIONS = [
    {
        "type": "single",
        "stem": "下列节气中，属于夏季的是（  ）",
        "options": [{"key": "A", "text": "惊蛰"}, {"key": "B", "text": "小满"}, {"key": "C", "text": "白露"}, {"key": "D", "text": "霜降"}],
        "answer": "B",
        "explanation": "小满是夏季的第二个节气；惊蛰在春季，白露、霜降在秋季。",
        "chapter": "文化常识",
        "knowledge": "节气常识",
        "difficulty": 2,
        "tags": "",
    },
    {
        "type": "single",
        "stem": "某商品先涨价 10%，再降价 10%，现价与原价相比（  ）",
        "options": [{"key": "A", "text": "相等"}, {"key": "B", "text": "上涨 1%"}, {"key": "C", "text": "下降 1%"}, {"key": "D", "text": "下降 10%"}],
        "answer": "C",
        "explanation": "设原价为 1，现价 = 1×1.1×0.9 = 0.99，比原价下降 1%。",
        "chapter": "数量关系",
        "knowledge": "数量关系",
        "difficulty": 3,
        "tags": "",
    },
    {
        "type": "multiple",
        "stem": "下列句子中，使用了比喻修辞手法的有（  ）",
        "options": [
            {"key": "A", "text": "时间是一条无声的河流"},
            {"key": "B", "text": "他的笑声像一阵清脆的铃声"},
            {"key": "C", "text": "他跑得比兔子还快"},
            {"key": "D", "text": "教室里安静得连针掉在地上都能听见"},
        ],
        "answer": "A,B,C",
        "explanation": "A 是暗喻，B、C 是明喻；D 是夸张。",
        "chapter": "言语理解",
        "knowledge": "修辞手法",
        "difficulty": 3,
        "tags": "",
    },
    {
        "type": "judge",
        "stem": "光年是时间单位。",
        "options": [],
        "answer": "错",
        "explanation": "光年是长度单位，指光在真空中一年内传播的距离。",
        "chapter": "科技常识",
        "knowledge": "科技常识",
        "difficulty": 1,
        "tags": "",
    },
    {
        "type": "fill",
        "stem": "一个等差数列的首项为 3，公差为 4，则它的第 10 项是____。",
        "options": [],
        "answer": "39",
        "explanation": "a10 = 3 + (10 − 1) × 4 = 39。",
        "chapter": "数量关系",
        "knowledge": "等差数列",
        "difficulty": 2,
        "tags": "",
    },
]

RETRY_QUESTIONS = [
    {
        "type": "judge",
        "stem": "重试之后这道题被正确识别了。",
        "options": [],
        "answer": "对",
        "explanation": "",
        "chapter": "测试",
        "knowledge": "重试",
        "difficulty": 1,
        "tags": "",
    }
]

MARK_OPEN = ("红", "彩", "高亮")

# 判断题答案的各种写法：都应该被归一化成 对 / 错
JUDGE_VARIANT_QUESTIONS = [
    {"type": "judge", "stem": "变体一：正确（√）应归一化成 对", "options": [], "answer": "正确（√）", "explanation": "x", "chapter": "测试", "knowledge": "变体", "difficulty": 1},
    {"type": "judge", "stem": "变体二：不对 应归一化成 错", "options": [], "answer": "不对", "explanation": "x", "chapter": "测试", "knowledge": "变体", "difficulty": 1},
    {"type": "judge", "stem": "变体三：✔ 应归一化成 对", "options": [], "answer": "✔", "explanation": "x", "chapter": "测试", "knowledge": "变体", "difficulty": 1},
    {"type": "judge", "stem": "变体四：错误（×）应归一化成 错", "options": [], "answer": "错误（×）", "explanation": "x", "chapter": "测试", "knowledge": "变体", "difficulty": 1},
    {"type": "judge", "stem": "变体五：A. 正确 应归一化成 对", "options": [], "answer": "A. 正确", "explanation": "x", "chapter": "测试", "knowledge": "变体", "difficulty": 1},
]

# 填空题题干里的空位：有 ____ 的正常；没有空位的应给提醒
FILL_BLANK_QUESTIONS = [
    {"type": "fill", "stem": "带空位的填空题是____。", "options": [], "answer": "A", "explanation": "x", "chapter": "测试", "knowledge": "空位", "difficulty": 1},
    {"type": "fill", "stem": "这道填空题的题干里没有空位。", "options": [], "answer": "B", "explanation": "x", "chapter": "测试", "knowledge": "空位", "difficulty": 1},
]


def color_questions_from(user_text):
    """模拟「看懂了颜色 / 高亮 / 下划线标记」的模型：
    红 / 彩 / 高亮文字当答案（题干括号里的 √ × 当判断题答案），⟪下划线⟫ 文字当填空答案并改写成 ____，
    下划线空格（已被抽取成 ____）配红字答案，第X章 标题当 chapter。
    只有真的收到这些标记时才会产出题目 —— 用来验证颜色信息确实传到了模型。"""
    import re

    out = []
    cur_ch = ""
    blocks = []  # [(chapter, [lines])]
    for raw in user_text.split("\n"):
        line = raw.strip()
        if not line:
            continue
        hm = re.match(r"^第[一二三四五六七八九十0-9]+[章节]\s*(.+)$", line)
        if hm:
            cur_ch = hm.group(1).strip()
            continue
        qm = re.match(r"^(\d+)\s*[.、．]\s*(.*)$", line)
        if qm:
            blocks.append((cur_ch, [qm.group(2).strip()]))
        elif blocks:
            blocks[-1][1].append(line)

    mark = "|".join(MARK_OPEN)
    ans_re = re.compile(r"答案[：:]\s*⟪(?:" + mark + r")⟫(.+?)⟪/(?:" + mark + r")⟫")
    for ch, lines in blocks:
        stem = lines[0]
        opts = []
        ans_marked = None
        for l in lines[1:]:
            am = ans_re.search(l)
            if am:
                ans_marked = am.group(1).strip()
            om = re.match(r"^([A-F])[.、．]\s*(.+)$", l)
            if om:
                opts.append({"key": om.group(1), "text": om.group(2).strip()})
        q = {"explanation": "（mock）根据颜色 / 高亮 / 下划线标记识别出的答案。", "chapter": ch, "knowledge": ch or "颜色识别", "difficulty": 2, "tags": ""}
        jm = re.search(r"⟪(?:" + mark + r")⟫\s*([√✓×✗]|对|错|正确|错误)\s*⟪/(?:" + mark + r")⟫", stem)
        um = re.search(r"⟪(?:下划线|高亮)⟫(.+?)⟪/(?:下划线|高亮)⟫", stem)
        if opts and ans_marked:
            letters = re.findall(r"[A-F]", ans_marked)
            q.update({
                "type": "multiple" if len(letters) > 1 else "single",
                "stem": stem,
                "options": opts,
                "answer": ",".join(letters),
            })
        elif jm:
            s = jm.group(1)
            q.update({"type": "judge", "stem": stem, "options": [], "answer": "错" if s in ("×", "✗", "错", "错误") else "对"})
        elif um:
            # ⟪下划线⟫ 和 ⟪高亮⟫ 的文字在填空位置都是答案 → 题干写成 ____
            q.update({
                "type": "fill",
                "stem": re.sub(r"⟪(?:下划线|高亮)⟫(.+?)⟪/(?:下划线|高亮)⟫", "____", stem),
                "options": [],
                "answer": um.group(1),
            })
        elif "____" in stem and ans_marked:
            q.update({"type": "fill", "stem": stem, "options": [], "answer": ans_marked})
        else:
            continue
        # 去掉题干里标答案的括号（（ ⟪红⟫×⟪/红⟫ ））和「判断：」前缀
        q["stem"] = re.sub(r"[（(]\s*⟪(?:" + mark + r")⟫[^⟪]*⟪/(?:" + mark + r")⟫\s*[）)]", "", q["stem"]).strip()
        q["stem"] = re.sub(r"^判断[：:]\s*", "", q["stem"]).strip()
        out.append(q)
    return out


def marks_of(user_text):
    return ",".join(f"{k}{user_text.count('⟪' + k + '⟫')}" for k in ("红", "彩", "高亮", "下划线"))


def log(line):
    try:
        with open(LOG, "a", encoding="utf-8") as f:
            f.write(line + "\n")
    except OSError:
        pass


def pick_reply(user_text):
    if "请只回复两个字" in user_text:
        return "正常"
    if "抢救测试" in user_text:
        # 模拟输出被截断：第一道题完整，第二道题写了一半
        return '{"questions":[{"type":"single","stem":"抢救出来的题","options":[{"key":"A","text":"甲"},{"key":"B","text":"乙"}],"answer":"A"},{"type":"single","stem":"写了一半被截断的题'
    if "截断测试" in user_text:
        if len(user_text) > 1600:
            # 整段太长 → 输出被截断（非法 JSON）；拆成半段后（< 1600 字）就能正常输出
            return '{"questions":[{"type":"single","stem":"截断前已输出的一道题","options":[{"key":"A","text":"甲"},{"key":"B","text":"乙"}],"answer":"A"},{"type":"single","stem":"写到一半被截断的题'
        return json.dumps({"questions": [{
            "type": "judge", "stem": "拆分后识别出的题", "options": [], "answer": "对",
            "explanation": "", "chapter": "", "knowledge": "截断测试", "difficulty": 2, "tags": "",
        }]}, ensure_ascii=False)
    if "触发重试" in user_text:
        if "上一次的输出不是合法 JSON" in user_text:
            return json.dumps({"questions": RETRY_QUESTIONS}, ensure_ascii=False)
        return "抱歉，这段文字我暂时看不懂。"
    if "判断题变体测试" in user_text:
        return json.dumps({"questions": JUDGE_VARIANT_QUESTIONS}, ensure_ascii=False)
    if "填空空位测试" in user_text:
        return json.dumps({"questions": FILL_BLANK_QUESTIONS}, ensure_ascii=False)
    if "⟪红⟫" in user_text or "⟪下划线⟫" in user_text or "⟪高亮⟫" in user_text or "⟪彩⟫" in user_text:
        qs = color_questions_from(user_text)
        if qs:
            return json.dumps({"questions": qs}, ensure_ascii=False)
    if "老旧小区" in user_text:
        return json.dumps({"questions": MESSY_QUESTIONS}, ensure_ascii=False)
    if "根本政治制度" in user_text or "义勇军进行曲" in user_text:
        return json.dumps({"questions": DOCX_QUESTIONS}, ensure_ascii=False)
    if "节气" in user_text or "光年" in user_text:
        return json.dumps({"questions": PDF_QUESTIONS}, ensure_ascii=False)
    return json.dumps({"questions": []}, ensure_ascii=False)


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):  # noqa: A003
        log("[http] " + (fmt % args))

    def _send(self, code, obj):
        data = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_POST(self):  # noqa: N802
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length) if length else b"{}"
        try:
            body = json.loads(raw.decode("utf-8") or "{}")
        except ValueError:
            return self._send(400, {"error": {"message": "invalid json"}})

        path = self.path.split("?")[0]
        if path in ("/v1/chat/completions", "/chat/completions"):
            auth = self.headers.get("Authorization", "")
            if auth != f"Bearer {VALID_KEY}":
                log(f"[openai] 401 bad key: {auth!r}")
                return self._send(401, {"error": {"message": "Incorrect API key provided.", "type": "invalid_request_error"}})
            model = body.get("model", "")
            if model == "small-ctx" and isinstance(body.get("max_tokens"), int) and body["max_tokens"] > 4096:
                log("[openai] 400 max_tokens too large")
                return self._send(400, {"error": {"message": "max_tokens is too large: maximum is 4096", "type": "invalid_request_error"}})
            if model == "no-json-mode" and "response_format" in body:
                log("[openai] 400 response_format unsupported")
                return self._send(400, {"error": {"message": "response_format is not supported by this model", "type": "invalid_request_error"}})
            user_text = ""
            for m in body.get("messages", []):
                if m.get("role") == "user":
                    user_text = m.get("content", "")
            if FAIL_CHUNK and f"（第 {FAIL_CHUNK}/" in user_text:
                log(f"[openai] injected failure at chunk {FAIL_CHUNK}")
                return self._send(500, {"error": {"message": "mock injected failure"}})
            if RATE_LIMIT_CHUNK and f"（第 {RATE_LIMIT_CHUNK}/" in user_text and RATE_LIMIT_CHUNK not in _rate_limited_once:
                _rate_limited_once.add(RATE_LIMIT_CHUNK)
                log(f"[openai] injected 429 at chunk {RATE_LIMIT_CHUNK}")
                return self._send(429, {"error": {"message": "Rate limit reached for requests"}})
            if DELAY and "请只回复两个字" not in user_text:
                time.sleep(DELAY)
            reply = pick_reply(user_text)
            if "请只回复两个字" in user_text:
                # 连接测试：把收到的 max_tokens / response_format 回显出来，方便测试断言
                reply = f"正常 max_tokens={body.get('max_tokens')} rf={'response_format' in body}"
            log(f"[openai] model={model} user_chars={len(user_text)} reply_chars={len(reply)} marks={marks_of(user_text)}")
            return self._send(200, {
                "id": "chatcmpl-mock",
                "object": "chat.completion",
                "model": model,
                "choices": [{"index": 0, "message": {"role": "assistant", "content": reply}, "finish_reason": "stop"}],
                "usage": {"prompt_tokens": max(1, len(user_text) // 2), "completion_tokens": max(1, len(reply) // 2), "total_tokens": 0},
            })

        if path in ("/v1/messages", "/messages"):
            if self.headers.get("x-api-key") != VALID_KEY:
                log("[anthropic] 401 bad key")
                return self._send(401, {"type": "error", "error": {"type": "authentication_error", "message": "invalid x-api-key"}})
            if not self.headers.get("anthropic-version"):
                return self._send(400, {"type": "error", "error": {"type": "invalid_request_error", "message": "anthropic-version header is required"}})
            user_text = ""
            for m in body.get("messages", []):
                if m.get("role") == "user":
                    c = m.get("content", "")
                    user_text = c if isinstance(c, str) else json.dumps(c, ensure_ascii=False)
            if DELAY and "请只回复两个字" not in user_text:
                time.sleep(DELAY)
            reply = pick_reply(user_text)
            if "请只回复两个字" in user_text:
                reply = f"正常 max_tokens={body.get('max_tokens')}"
            log(f"[anthropic] model={body.get('model')} user_chars={len(user_text)} reply_chars={len(reply)}")
            return self._send(200, {
                "id": "msg_mock",
                "type": "message",
                "role": "assistant",
                "model": body.get("model", ""),
                "content": [{"type": "text", "text": reply}],
                "stop_reason": "end_turn",
                "usage": {"input_tokens": max(1, len(user_text) // 2), "output_tokens": max(1, len(reply) // 2)},
            })

        self._send(404, {"error": {"message": f"unknown path {path}"}})

    def do_GET(self):  # noqa: N802
        if self.path == "/health":
            return self._send(200, {"ok": True})
        self._send(404, {"error": {"message": "not found"}})


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else PORT
    srv = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    print(f"mock llm listening on http://127.0.0.1:{port} key={VALID_KEY}", flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
