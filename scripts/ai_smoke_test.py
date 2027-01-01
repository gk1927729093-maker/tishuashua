"""AI 导入接口端到端测试（需要先启动 mock_llm.py 与题刷刷服务）。

用法：python3 ai_smoke_test.py [BASE] [MOCK_BASE]
默认 BASE=http://127.0.0.1:3111  MOCK_BASE=http://127.0.0.1:3901/v1
"""
import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request

BASE = sys.argv[1] if len(sys.argv) > 1 else os.environ.get("BASE", "http://127.0.0.1:3111")
MOCK = sys.argv[2] if len(sys.argv) > 2 else os.environ.get("MOCK_BASE", "http://127.0.0.1:3901/v1")
SAMPLES = os.environ.get("SAMPLES", os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "samples"))
KEY = "mock-key-123456"


def call(method, path, body=None, raw=None, expect=200):
    data = None
    headers = {}
    if body is not None:
        data = json.dumps(body).encode()
        headers["Content-Type"] = "application/json"
    if raw is not None:
        data = raw
        headers["Content-Type"] = "application/octet-stream"
    req = urllib.request.Request(BASE + path, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            code = r.status
            text = r.read().decode()
    except urllib.error.HTTPError as e:
        code = e.code
        text = e.read().decode()
    if code != expect:
        print("FAIL", method, path, "expected", expect, "got", code, text[:800])
        sys.exit(1)
    if text and text.strip().startswith(("{", "[")):
        return json.loads(text)
    return text


def ok(*msg):
    print("  ok -", *msg)


# ---------------------------------------------------------------- 1. 初始状态
s = call("GET", "/api/settings/ai")
assert s["configured"] is False and s["has_key"] is False
ok("初始未配置 AI")

r = call("POST", "/api/import/ai", {"content": "任意文字"}, expect=400)
assert "还没有配置 AI 模型" in r["error"], r
ok("未配置时调用 /api/import/ai 返回友好提示:", r["error"][:40])

r = call("PUT", "/api/settings/ai", {"protocol": "openai", "base_url": "api.deepseek.com", "model": "x", "api_key": "k"}, expect=400)
assert "http" in r["error"]
ok("Base URL 校验生效:", r["error"])

# ---------------------------------------------------------------- 2. 保存配置
s = call("PUT", "/api/settings/ai", {"protocol": "openai", "base_url": MOCK, "model": "mock-chat", "api_key": KEY})
assert s["configured"] is True and s["has_key"] is True and s["api_key_hint"] == "••••3456", s
assert KEY not in json.dumps(s), "GET/PUT 不能返回明文 Key"
ok("保存 OpenAI 兼容配置，Key 仅返回掩码", s["api_key_hint"])

# 留空 api_key = 保持原 Key
s = call("PUT", "/api/settings/ai", {"protocol": "openai", "base_url": MOCK, "model": "mock-chat"})
assert s["configured"] is True and s["has_key"] is True, s
ok("api_key 留空保持原 Key")

# ---------------------------------------------------------------- 3. 测试连接
t = call("POST", "/api/ai/test", {})
assert t["ok"] is True and "正常" in t["message"], t
# 默认请求应带 max_tokens=8192（避免服务商默认的小上限截断输出）和 response_format
assert "max_tokens=8192" in t["message"] and "rf=True" in t["message"], t
ok("OpenAI 协议测试连接（带 max_tokens=8192 + response_format）:", t["message"])

# 错误的 Key → 401 友好提示
call("PUT", "/api/settings/ai", {"protocol": "openai", "base_url": MOCK, "model": "mock-chat", "api_key": "wrong-key"})
t = call("POST", "/api/ai/test", {})
assert t["ok"] is False and "401" in t["message"] and "API Key" in t["message"], t
ok("错误 Key 提示:", t["message"][:50])

# 不支持 response_format 的服务商：自动去掉该参数重试
call("PUT", "/api/settings/ai", {"protocol": "openai", "base_url": MOCK, "model": "no-json-mode", "api_key": KEY})
t = call("POST", "/api/ai/test", {})
assert t["ok"] is True and "rf=False" in t["message"] and "max_tokens=8192" in t["message"], t
ok("模型不支持 response_format 时自动降级重试成功:", t["message"])

# 服务商 max_tokens 上限更低（如 4096）：自动减半重试
call("PUT", "/api/settings/ai", {"protocol": "openai", "base_url": MOCK, "model": "small-ctx", "api_key": KEY})
t = call("POST", "/api/ai/test", {})
assert t["ok"] is True and "max_tokens=4096" in t["message"], t
ok("服务商 max_tokens 上限更低时自动减半重试:", t["message"])

# Anthropic 协议
s = call("PUT", "/api/settings/ai", {"protocol": "anthropic", "base_url": MOCK.rstrip("/").removesuffix("/v1"), "model": "mock-claude", "api_key": KEY})
assert s["configured"] is True and s["protocol"] == "anthropic", s
t = call("POST", "/api/ai/test", {})
assert t["ok"] is True and "正常" in t["message"] and "max_tokens=8192" in t["message"], t
ok("Anthropic 协议测试连接:", t["message"])

# 换回 OpenAI 兼容
call("PUT", "/api/settings/ai", {"protocol": "openai", "base_url": MOCK, "model": "mock-chat"})

# ---------------------------------------------------------------- 4. 文档抽取
with open(os.path.join(SAMPLES, "示例题库.docx"), "rb") as f:
    docx_bytes = f.read()
ex = call("POST", "/api/import/extract?name=" + urllib.parse.quote("示例题库.docx"), raw=docx_bytes)
assert ex["format"] == "docx" and ex["chars"] > 100 and "根本政治制度" in ex["text"], ex
assert ex["rule_preview"] and ex["rule_preview"]["total"] == 4 and ex["rule_preview"]["importable"] == 4, ex["rule_preview"]
assert ex["ai_configured"] is True and ex["ai_model"] == "mock-chat"
ok(f"docx 抽取 {ex['chars']} 字，本地规则 {ex['rule_preview']['importable']}/{ex['rule_preview']['total']} 可导入")

with open(os.path.join(SAMPLES, "示例题库.pdf"), "rb") as f:
    pdf_bytes = f.read()
ex = call("POST", "/api/import/extract?name=" + urllib.parse.quote("示例题库.pdf"), raw=pdf_bytes)
assert ex["format"] == "pdf" and ex["chars"] > 100 and ex["pages"] >= 1, ex
assert ex["rule_preview"] and ex["rule_preview"]["importable"] == 5, ex["rule_preview"]
ok(f"pdf 抽取 {ex['chars']} 字 / {ex['pages']} 页，本地规则 {ex['rule_preview']['importable']}/{ex['rule_preview']['total']} 可导入")

r = call("POST", "/api/import/extract?name=" + urllib.parse.quote("旧题库.doc"), raw=b"xx", expect=400)
assert ".docx" in r["error"]
ok("旧版 .doc 提示:", r["error"])

r = call("POST", "/api/import/extract?name=foo.png", raw=b"xx", expect=400)
assert "仅支持" in r["error"]
ok("不支持的扩展名提示:", r["error"])

# ---------------------------------------------------------------- 4b. Word 的颜色 / 高亮 / 下划线 → 格式标记
with open(os.path.join(SAMPLES, "示例题库_颜色标记.docx"), "rb") as f:
    color_bytes = f.read()
cex = call("POST", "/api/import/extract?name=" + urllib.parse.quote("示例题库_颜色标记.docx"), raw=color_bytes)
assert cex["format"] == "docx", cex["format"]
# 给界面显示的 text 不带标记；给 AI 的 ai_text 带 ⟪红⟫ / ⟪高亮⟫ / ⟪彩⟫ / ⟪下划线⟫
assert "⟪" not in cex["text"], cex["text"][:400]
at = cex["ai_text"]
assert "（⟪红⟫×⟪/红⟫）" in at, at[:600]
assert "《⟪下划线⟫齐民要术⟪/下划线⟫》" in at, at[:600]
assert "诗人是⟪高亮⟫李白⟪/高亮⟫。" in at, at[:900]
assert "诗人是____。" in at, "高亮 / 下划线涂出来的空格应转成 ____：" + at[:900]
assert "答案：⟪红⟫杜甫⟪/红⟫" in at and "答案：⟪红⟫A、B、D⟪/红⟫" in at, at[:900]
assert "答案：⟪高亮⟫C⟪/高亮⟫" in at and "答案：⟪彩⟫C⟪/彩⟫" in at, at[:900]
assert "红色文字" in cex["marks_note"] and "下划线" in cex["marks_note"] and "高亮" in cex["marks_note"], cex["marks_note"]
ok("docx 颜色/高亮/下划线标记:", cex["marks_note"])
# 括号内的明确判断符号可直接判读。题型不明的高亮和下划线内容留给人工核对。
rp = cex["rule_preview"]
assert rp and rp["total"] == 9 and rp["importable"] == 7, (rp and (rp["total"], rp["importable"]))
assert [(r["qtype"], r["answer"], r["stem"]) for r in rp["rows"][:3]] == [
    ("judge", "错", "光年是时间单位。"),
    ("judge", "错", "地球是太阳系中体积最大的行星。"),
    ("judge", "对", "《义勇军进行曲》是中华人民共和国国歌。"),
]
assert [i for i, r in enumerate(rp["rows"], 1) if r["status"] == "error"] == [4, 5]
assert rp["rows"][0]["chapter"] == "判断与填空" and rp["rows"][6]["chapter"] == "文学常识", [r["chapter"] for r in rp["rows"]]
assert rp["rows"][3]["stem"] == "我国现存最早的一部完整的农书是《齐民要术》。", rp["rows"][3]["stem"]
assert rp["rows"][4]["stem"] == "被称为“诗仙”的唐代诗人是李白。", rp["rows"][4]["stem"]
assert rp["rows"][5]["qtype"] == "fill" and rp["rows"][5]["answer"] == "杜甫" and rp["rows"][5]["stem"].endswith("____。"), rp["rows"][5]
ok("本地规则：章节标题自动划分（判断与填空 / 文史常识 / 文学常识），高亮空格 → ____，标记不会进入题干")

# 把带标记的文本交给 AI：mock 只根据 ⟪红⟫ / ⟪高亮⟫ / ⟪彩⟫ / ⟪下划线⟫ 标记来推答案 ——
# 能识别出 9 道题就证明颜色信息确实传到了模型
cpv = call("POST", "/api/import/ai", {"content": at, "file_name": "示例题库_颜色标记.docx"})
assert cpv["total"] == 9 and cpv["error"] == 0, (cpv["total"], cpv["error"], [(r["stem"], r["errors"]) for r in cpv["rows"]])
assert [r["qtype"] for r in cpv["rows"]] == ["judge", "judge", "judge", "fill", "fill", "fill", "multiple", "single", "single"], [r["qtype"] for r in cpv["rows"]]
assert [r["answer"] for r in cpv["rows"]] == ["错", "错", "对", "齐民要术", "李白", "杜甫", "A,B,D", "C", "C"], [r["answer"] for r in cpv["rows"]]
assert [r["chapter"] for r in cpv["rows"]] == ["判断与填空"] * 3 + ["文史常识"] * 3 + ["文学常识"] * 3, [r["chapter"] for r in cpv["rows"]]
stems = [r["stem"] for r in cpv["rows"]]
assert "⟪" not in "".join(stems) and "⟫" not in "".join(stems), stems
assert stems[0] == "光年是时间单位。", stems[0]
assert stems[3] == "我国现存最早的一部完整的农书是《____》。", stems[3]
assert stems[4] == "被称为“诗仙”的唐代诗人是____。", stems[4]
assert stems[5] == "被称为“诗圣”的唐代诗人是____。", stems[5]
ok("带颜色标记的 docx → AI 识别出 9 题：红字/高亮/彩色答案、下划线/高亮填空、√× 判断、自动章节全部正确")

# 判断题答案的各种写法都能归一化（正确（√）/ 不对 / ✔ / 错误（×）/ A. 正确）
jv = call("POST", "/api/import/ai", {"content": "判断题变体测试：看看判断题答案的各种写法", "file_name": "judge.txt"})
assert jv["error"] == 0 and [r["qtype"] for r in jv["rows"]] == ["judge"] * 5, [(r["qtype"], r["errors"]) for r in jv["rows"]]
assert [r["answer"] for r in jv["rows"]] == ["对", "错", "对", "错", "对"], [r["answer"] for r in jv["rows"]]
ok("判断题答案变体归一化:", [r["answer"] for r in jv["rows"]])

# 填空题：题干带 ____ 的正常；题干里没有空位也可以（不提醒、不算问题）
fb = call("POST", "/api/import/ai", {"content": "填空空位测试：看看填空题题干里的空位", "file_name": "fill.txt"})
assert fb["error"] == 0 and fb["total"] == 2 and fb["ok"] == 2 and fb["warn"] == 0, (fb["total"], fb["ok"], fb["warn"], [r["warnings"] for r in fb["rows"]])
assert fb["rows"][0]["stem"].endswith("____。") and fb["rows"][1]["stem"] == "这道填空题的题干里没有空位。", [r["stem"] for r in fb["rows"]]
assert fb["rows"][1]["warnings"] == [], fb["rows"][1]["warnings"]
ok("填空题：题干没有空位也可以（不提醒）")

# ---------------------------------------------------------------- 5. AI 识别
MESSY = """【资料一】根据以下材料，回答后面的问题。
近年来，随着城市更新行动持续推进，老旧小区改造成为不少城市改善民生的重要抓手。加装电梯、改造管网、增设停车位……一系列举措让老小区焕发新活力。不过，改造过程中也出现了意见难统一、资金难筹措、后续管理难维持等问题。专家指出，老旧小区改造不能“一改了之”，要建立长效管理机制，让改造成果真正长久惠及居民。

1、老旧小区改造中出现的“三难”不包括（ ） A 意见难统一 B 资金难筹措 C 后续管理难维持 D 审批难通过
2、专家认为老旧小区改造的关键是（ ） A 加装电梯 B 建立长效管理机制 C 增设停车位 D 改造管网
3、【多选】下列属于材料中提到的改造举措的有（ ） A. 加装电梯 B. 改造管网 C. 增设停车位 D. 新建学校
4、判断：老旧小区改造可以“一改了之”。（ ）
5、材料中提到，改造要建立____管理机制，让改造成果长久惠及居民。"""

pv = call("POST", "/api/import/ai", {"content": MESSY, "file_name": "老旧小区资料.docx"})
assert pv["total"] == 5 and pv["error"] == 0 and pv["importable"] == 5, pv
assert pv["ai"] is True and pv["model"] == "mock-chat" and pv["chunks"] == 1, pv
assert pv["prompt_tokens"] > 0 and pv["completion_tokens"] > 0, pv
types = [r["qtype"] for r in pv["rows"]]
assert types == ["single", "single", "multiple", "judge", "fill"], types
answers = [r["answer"] for r in pv["rows"]]
assert answers == ["D", "B", "A,B,C", "错", "长效"], answers
assert all(r["source"] == "AI 识别" for r in pv["rows"]), [r["source"] for r in pv["rows"]]
assert pv["ok"] == 3 and pv["warn"] == 2, (pv["ok"], pv["warn"], [r["warnings"] for r in pv["rows"]])
assert any("解析为空" in w for r in pv["rows"] for w in r["warnings"])
ok(f"AI 识别 5 题（单选/单选/多选/判断/填空），ok={pv['ok']} warn={pv['warn']}，tokens={pv['prompt_tokens']}+{pv['completion_tokens']}")

# 模型第一次输出不合法 → 带严格提示重试一次
pv2 = call("POST", "/api/import/ai", {"content": "请触发重试：这是一段需要重试的文字", "file_name": "retry.txt"})
assert pv2["total"] == 1 and "重试之后" in pv2["rows"][0]["stem"], pv2
ok("模型输出非法 JSON 时自动重试一次并成功")

# 没有题目
pv3 = call("POST", "/api/import/ai", {"content": "这是一段和题目无关的散文。", "file_name": "nothing.txt"})
assert pv3["total"] == 0 and pv3["importable"] == 0, pv3
ok("无关文字返回 0 题")

# 空内容
r = call("POST", "/api/import/ai", {"content": "   "}, expect=400)
assert "没有可识别的文字" in r["error"]
ok("空内容提示:", r["error"])

# 单段文档：total_chunks=1、has_more=false
assert pv["total_chunks"] == 1 and pv["has_more"] is False and pv["next_chunk"] is None and pv["chunk_start"] == 0 and pv["chunk_end"] == 1, pv
ok("单段文档：total_chunks=1，has_more=false")

# ---------------------------------------------------------------- 5b. 长文档：分段返回 + 逐段循环（前端就是这样调的）
MESSY_LONG = "\n\n".join([MESSY] * 360)   # 约 16 万字
lpv = call("POST", "/api/import/ai", {"content": MESSY_LONG, "file_name": "长文档.docx", "chunk_limit": 1})
total_chunks = lpv["total_chunks"]
assert total_chunks >= 31, total_chunks
assert lpv["chunk_start"] == 0 and lpv["chunk_end"] == 1 and lpv["chunks"] == 1, lpv
assert lpv["has_more"] is True and lpv["next_chunk"] == 1, lpv
assert lpv["total"] == 5, lpv["total"]
ok(f"长文档（约 {len(MESSY_LONG)} 字）切成 {total_chunks} 段；第 1 段返回 5 题，has_more=true，next_chunk=1")

# 不传 chunk_limit：一批 30 段
lpv30 = call("POST", "/api/import/ai", {"content": MESSY_LONG, "file_name": "长文档.docx"})
assert lpv30["chunks"] == 30 and lpv30["chunk_end"] == 30 and lpv30["total"] == 150, (lpv30["chunks"], lpv30["chunk_end"], lpv30["total"])
assert lpv30["has_more"] is True and lpv30["next_chunk"] == 30, lpv30
ok("不传 chunk_limit 时一批处理 30 段（150 题），next_chunk=30")

# 逐段循环直到 has_more=false
lrows = []
start = 0
calls = 0
while True:
    lr = call("POST", "/api/import/ai", {"content": MESSY_LONG, "file_name": "长文档.docx", "chunk_start": start, "chunk_limit": 1})
    lrows.extend(lr["rows"])
    calls += 1
    if not lr["has_more"]:
        break
    start = lr["next_chunk"]
assert calls == total_chunks and len(lrows) == total_chunks * 5, (calls, len(lrows), total_chunks)
ok(f"逐段循环 {calls} 次覆盖全文，共识别 {len(lrows)} 道题（{total_chunks} 段 × 5）")

# 起始段越界 → 空结果、has_more=false
lr = call("POST", "/api/import/ai", {"content": MESSY_LONG, "chunk_start": total_chunks, "chunk_limit": 1})
assert lr["total"] == 0 and lr["has_more"] is False and lr["chunk_start"] == total_chunks and lr["chunk_end"] == total_chunks, lr
ok("chunk_start 超出末尾：返回空结果且 has_more=false")

# 某段输出被截断（非法 JSON）：重试一次仍不行 → 把这一段对半拆开分别识别
SPLIT_LINE = "截断测试：这是一行需要被整理的题干文字，用来凑够长度。" + "甲乙丙丁戊己庚辛壬癸" * 2
SPLIT_TEXT = "\n".join([SPLIT_LINE] * 40)   # 约 2000 字、40 行 → 1 段；拆开后每半约 1000 字
assert 1700 < len(SPLIT_TEXT) < 2500, len(SPLIT_TEXT)
sp = call("POST", "/api/import/ai", {"content": SPLIT_TEXT, "file_name": "split.txt"})
assert sp["total_chunks"] == 1, sp["total_chunks"]
assert sp["total"] == 2 and sp["error"] == 0, (sp["total"], sp["error"], sp.get("rows"))
assert all(r["stem"] == "拆分后识别出的题" for r in sp["rows"]), [r["stem"] for r in sp["rows"]]
ok("整段输出被截断 → 自动对半拆开分别识别，两半都成功（2 题）")

# 太短 / 单行拆不了：从被截断的输出里捞出完整题目，并标注「可能被截断」
SALVAGE_TEXT = "抢救测试：" + "字" * 400
sv = call("POST", "/api/import/ai", {"content": SALVAGE_TEXT, "file_name": "salvage.txt"})
assert sv["total"] == 1 and sv["rows"][0]["stem"] == "抢救出来的题", sv.get("rows")
assert any("AI 输出不完整" in w for w in sv["rows"][0]["warnings"]), sv["rows"][0]["warnings"]
assert sv["rows"][0]["status"] == "warn", sv["rows"][0]["status"]
ok("无法拆分时从截断的输出里捞出完整题目并标注提醒:", sv["rows"][0]["warnings"])

# 超过单次导入上限（540 段 ≈ 135 万字）才提示文档太长
HUGE = ("字" * 2500 + "\n") * 541
r = call("POST", "/api/import/ai", {"content": HUGE}, expect=400)
assert "文档太长" in r["error"] and "540" in r["error"], r
ok("超过 540 段才提示文档太长:", r["error"])

# ---------------------------------------------------------------- 6. 提交入库
rows = [{k: r.get(k) for k in ("qtype", "stem", "options", "answer", "explanation", "chapter", "knowledge", "difficulty", "tags", "source")} for r in pv["rows"]]
# 故意混入一道坏题（单选只有 1 个选项），验证服务端重新校验
rows.append({"qtype": "single", "stem": "这道题只有 A 一个选项，应被拒绝", "options": [{"key": "A", "text": "唯一选项"}], "answer": "A"})

cm = call("POST", "/api/import/commit-rows", {"rows": rows, "file_name": "老旧小区资料.docx", "bank_name": "AI 识别的题库", "strategy": "skip"})
assert cm["inserted"] == 5 and cm["failed"] == 1 and cm["created_bank"] is True, cm
assert cm["bank_name"] == "AI 识别的题库"
ok(f"commit-rows：新增 {cm['inserted']}，失败 {cm['failed']}（服务端重新校验生效）")

# 再次提交同一批（带 error 行的会被忽略）→ 全部跳过
rows_ok = rows[:-1]
cm2 = call("POST", "/api/import/commit-rows", {"rows": rows_ok, "bank_id": cm["bank_id"], "strategy": "skip"})
assert cm2["inserted"] == 0 and cm2["skipped"] == 5 and cm2["failed"] == 0, cm2
ok("重复提交同一批题 → 跳过 5")

# 题库里确实有 5 道题，来源为 AI 识别，类型正确
bk = call("GET", f"/api/banks/{cm['bank_id']}/questions")
qs = bk["items"]
assert bk["total"] == 5 and len(qs) == 5, len(qs)
assert [q["qtype"] for q in qs] == ["single", "single", "multiple", "judge", "fill"]
assert [q["answer"] for q in qs] == ["D", "B", "A,B,C", "错", "长效"], [q["answer"] for q in qs]
assert all(q.get("source") == "AI 识别" for q in qs), [q.get("source") for q in qs]
ok("题库详情：5 道题，答案归一化正确，source=AI 识别")

# 导入记录里有 ai 来源
jobs = call("GET", "/api/import/jobs")["jobs"]
assert jobs[0]["source_type"] == "ai" and jobs[0]["status"] == "done", jobs[0]
ok("导入记录 source_type=ai，file_name =", jobs[0].get("file_name"))

# 撤销
u = call("POST", f"/api/import/undo/{cm['job_id']}", {})
assert u["removed"] == 5, u
ok("撤销 AI 导入 → 删除 5 道题")

# ---------------------------------------------------------------- 6b. 手动修正：recheck（重新校验）+ 带 source_type 提交 + 题库内改题
fix_rows = [
    {"row": 1, "qtype": "judge", "stem": "手动修正后的判断题", "options": [], "answer": "√", "explanation": "x", "chapter": "测试", "knowledge": "k", "difficulty": 2, "tags": "", "source": ""},
    {"row": 2, "qtype": "single", "stem": "答案写错的单选题", "options": [{"key": "A", "text": "甲"}, {"key": "B", "text": "乙"}], "answer": "D", "explanation": "x", "chapter": "测试", "knowledge": "k", "difficulty": 2, "tags": "", "source": ""},
    {"row": 3, "qtype": "judge", "stem": "手动修正后的判断题", "options": [], "answer": "√", "explanation": "x", "chapter": "测试", "knowledge": "k", "difficulty": 2, "tags": "", "source": ""},
]
rr = call("POST", "/api/import/recheck", {"rows": fix_rows})
assert rr["total"] == 3 and rr["ok"] == 1 and rr["warn"] == 1 and rr["error"] == 1, (rr["ok"], rr["warn"], rr["error"], rr["rows"])
assert [r["row"] for r in rr["rows"]] == [1, 2, 3], [r["row"] for r in rr["rows"]]
assert rr["rows"][0]["answer"] == "对" and rr["rows"][0]["source"] == "", rr["rows"][0]
assert any("不在选项中" in e for e in rr["rows"][1]["errors"]), rr["rows"][1]["errors"]
assert rr["rows"][2]["answer"] == "对" and any("重复" in w for w in rr["rows"][2]["warnings"]) and rr["rows"][2]["status"] == "warn", rr["rows"][2]["warnings"]
ok("recheck：√ → 对 归一化、答案不在选项报错、改后重复重新标记，行号保留")

# 手动修正过的行按原来源（text）提交入库
fixed_ok = dict(fix_rows[0])
fixed_ok.pop("row")
cr = call("POST", "/api/import/commit-rows", {"rows": [fixed_ok], "file_name": "修正后.txt", "bank_name": "手动修正题库", "strategy": "skip", "source_type": "text"})
assert cr["inserted"] == 1 and cr["created_bank"] is True and cr["bank_name"] == "手动修正题库", cr
jobs2 = call("GET", "/api/import/jobs")["jobs"]
assert jobs2[0]["source_type"] == "text" and jobs2[0]["file_name"] == "修正后.txt", jobs2[0]
qs2 = call("GET", f"/api/banks/{cr['bank_id']}/questions")["items"]
qid = qs2[0]["id"]
assert qs2[0]["answer"] == "对" and qs2[0].get("source", "") == "", qs2[0]
ok("手动修正后的行按原来源 text 提交：新增 1 题，source_type=text，source 不被标成 AI 识别")

# 题库内改题：PATCH /api/questions/{id}
pq = call("PATCH", f"/api/questions/{qid}", {"answer": "错", "stem": "题库里手动修正后的判断题", "explanation": "改过了", "knowledge": "k", "chapter": "测试", "difficulty": 4})
assert pq["question"]["answer"] == "错" and pq["question"]["stem"] == "题库里手动修正后的判断题", pq["question"]
assert pq["question"]["explanation"] == "改过了" and pq["question"]["difficulty"] == 4, pq["question"]
bad = call("PATCH", f"/api/questions/{qid}", {"answer": "也许"}, expect=400)
assert "判断题答案" in bad["error"], bad
nq = call("POST", f"/api/banks/{cr['bank_id']}/questions", {"qtype": "judge", "stem": "另一道判断题", "answer": "对"})
dup = call("PATCH", f"/api/questions/{nq['question']['id']}", {"stem": "题库里手动修正后的判断题", "answer": "错"}, expect=409)
assert "相同" in dup["error"], dup
ok("PATCH 改题：答案 / 题干 / 解析 / 难度更新成功；不合法答案 400；与其它题重复 409")

# ---------------------------------------------------------------- 7. 清除 Key
s = call("PUT", "/api/settings/ai", {"protocol": "openai", "base_url": MOCK, "model": "mock-chat", "clear_key": True})
assert s["configured"] is False and s["has_key"] is False and s["api_key_hint"] == "", s
ok("清除 API Key 后 configured=false")

print("\nALL AI SMOKE TESTS PASSED")
