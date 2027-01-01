"""云题库（服务器存储）端到端测试。

需要同一个二进制起两个实例：
  - 服务器实例（带访问令牌）：TISHUA_CLOUD_TOKEN=cloud-secret-123 PORT=3122 TISHUA_DB=/tmp/cloud_server.db
  - 客户端实例（全新数据库，模拟手机 App）：PORT=3111 TISHUA_DB=/tmp/cloud_client.db

用法：python3 cloud_smoke_test.py [CLIENT] [SERVER] [TOKEN]
默认 CLIENT=http://127.0.0.1:3111  SERVER=http://127.0.0.1:3122  TOKEN=cloud-secret-123
"""
import json
import os
import sys
import urllib.error
import urllib.request

CLIENT = sys.argv[1] if len(sys.argv) > 1 else os.environ.get("CLIENT", "http://127.0.0.1:3111")
SERVER = sys.argv[2] if len(sys.argv) > 2 else os.environ.get("SERVER", "http://127.0.0.1:3122")
TOKEN = sys.argv[3] if len(sys.argv) > 3 else os.environ.get("TOKEN", "cloud-secret-123")


def call(base, method, path, body=None, headers=None, expect=200):
    data = None
    h = dict(headers or {})
    if body is not None:
        data = json.dumps(body).encode()
        h["Content-Type"] = "application/json"
    req = urllib.request.Request(base + path, data=data, headers=h, method=method)
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            code = r.status
            text = r.read().decode()
    except urllib.error.HTTPError as e:
        code = e.code
        text = e.read().decode()
    if code != expect:
        print("FAIL", method, base + path, "expected", expect, "got", code, text[:600])
        sys.exit(1)
    if text and text.strip().startswith(("{", "[")):
        return json.loads(text)
    return text


def ok(*msg):
    print("  ok -", *msg)


AUTH = {"X-Token": TOKEN}

# ---------------------------------------------------------------- 1. 客户端未配置
r = call(CLIENT, "GET", "/api/settings/cloud")
assert r["configured"] is False and r["has_token"] is False, r
r = call(CLIENT, "GET", "/api/cloud/remote", expect=400)
assert "还没有配置云题库服务器" in r["error"], r
r = call(CLIENT, "POST", "/api/cloud/upload", {"bank_id": 1}, expect=400)
assert "还没有配置云题库服务器" in r["error"], r
r = call(CLIENT, "PUT", "/api/settings/cloud", {"base_url": "ftp://x"}, expect=400)
assert "http://" in r["error"], r
ok("未配置时：/api/cloud/remote、upload 给出友好提示；服务器地址校验生效")

# ---------------------------------------------------------------- 2. 服务器端：令牌校验
r = call(SERVER, "GET", "/api/cloud/info", expect=401)
assert "令牌" in r["error"], r
r = call(SERVER, "GET", "/api/cloud/banks", headers={"X-Token": "wrong"}, expect=401)
assert "令牌" in r["error"], r
info = call(SERVER, "GET", "/api/cloud/info", headers=AUTH)
assert info["ok"] is True and info["token_required"] is True and info["bank_count"] == 0, info
info2 = call(SERVER, "GET", "/api/cloud/info", headers={"Authorization": "Bearer " + TOKEN})
assert info2["ok"] is True, info2
r = call(SERVER, "GET", "/api/cloud/banks", expect=401)
ok("服务器端：没带令牌 / 令牌错误 → 401；X-Token 与 Authorization: Bearer 都能用")

# 上传校验：不合法的题整份拒绝
bad = {"name": "坏题库", "questions": [{"qtype": "single", "stem": "答案不在选项", "options": [{"key": "A", "text": "1"}, {"key": "B", "text": "2"}], "answer": "D"}]}
r = call(SERVER, "POST", "/api/cloud/banks", bad, headers=AUTH, expect=400)
assert "第 1 题" in r["error"] and "不在选项中" in r["error"], r
r = call(SERVER, "POST", "/api/cloud/banks", {"name": "空题库", "questions": []}, headers=AUTH, expect=400)
assert "没有题目" in r["error"], r
ok("服务器端上传校验：题目不合法 / 空题库整份拒绝")

# ---------------------------------------------------------------- 3. 客户端配置 + 测试连接
r = call(CLIENT, "PUT", "/api/settings/cloud", {"base_url": SERVER, "token": "wrong-token"})
assert r["configured"] is True and r["has_token"] is True and "wrong-token" not in json.dumps(r), r
t = call(CLIENT, "POST", "/api/cloud/test")
assert t["ok"] is False and "令牌" in t["message"], t
ok("客户端：令牌错误时测试连接失败并提示令牌问题:", t["message"][:40])

r = call(CLIENT, "PUT", "/api/settings/cloud", {"base_url": SERVER + "/", "token": TOKEN})
assert r["configured"] is True and r["base_url"] == SERVER, r
assert TOKEN not in json.dumps(r), "GET/PUT 设置不能返回明文令牌"
# 令牌留空 = 保持原令牌
r = call(CLIENT, "PUT", "/api/settings/cloud", {"base_url": SERVER})
assert r["has_token"] is True, r
t = call(CLIENT, "POST", "/api/cloud/test")
assert t["ok"] is True and "连接成功" in t["message"] and "已启用访问令牌" in t["message"], t
ok("客户端：保存服务器地址 + 令牌（只回掩码），测试连接:", t["message"])

# 连不上的地址：给出中文提示
call(CLIENT, "PUT", "/api/settings/cloud", {"base_url": "http://127.0.0.1:3199"})
t = call(CLIENT, "POST", "/api/cloud/test")
assert t["ok"] is False and ("连不上服务器" in t["message"] or "连接服务器超时" in t["message"] or "请求服务器失败" in t["message"]), t
ok("客户端：服务器连不上时提示:", t["message"][:50])
call(CLIENT, "PUT", "/api/settings/cloud", {"base_url": SERVER})

# ---------------------------------------------------------------- 4. 上传（导入到服务器）
remote = call(CLIENT, "GET", "/api/cloud/remote")
assert remote["banks"] == [], remote
banks = call(CLIENT, "GET", "/api/banks")["banks"]
seed = [b for b in banks if b["name"] == "行测 · 言语理解与表达（示例）"][0]
assert seed["question_count"] == 18, seed
up = call(CLIENT, "POST", "/api/cloud/upload", {"bank_id": seed["id"]})
assert up["ok"] is True and up["action"] == "created" and up["question_count"] == 18 and up["name"] == seed["name"], up
remote = call(CLIENT, "GET", "/api/cloud/remote")["banks"]
assert len(remote) == 1 and remote[0]["question_count"] == 18 and remote[0]["size"] > 1000, remote
ok(f"上传本机题库 → 服务器（{remote[0]['question_count']} 题，{remote[0]['size']} 字节）")

# 同名再传（不带 replace）→ 409
r = call(CLIENT, "POST", "/api/cloud/upload", {"bank_id": seed["id"]}, expect=409)
assert "同名题库" in r["error"], r
# 带 replace_remote_id → 覆盖
up2 = call(CLIENT, "POST", "/api/cloud/upload", {"bank_id": seed["id"], "replace_remote_id": up["id"]})
assert up2["ok"] is True and up2["action"] == "updated" and up2["id"] == up["id"], up2
ok("同名题库再传 → 409「已有同名题库」；带 replace_remote_id → 覆盖更新")

# 再建一个本机题库并上传（2 道手动题）
nb = call(CLIENT, "POST", "/api/banks", {"name": "云同步测试题库"})
bid = nb["id"]
call(CLIENT, "POST", f"/api/banks/{bid}/questions", {"qtype": "judge", "stem": "云题库可以上传和下载。", "answer": "对", "explanation": "测试", "knowledge": "云题库", "chapter": "测试"})
call(CLIENT, "POST", f"/api/banks/{bid}/questions", {"qtype": "fill", "stem": "我国的首都是____。", "answer": "北京", "explanation": "常识", "knowledge": "地理", "chapter": "测试"})
up3 = call(CLIENT, "POST", "/api/cloud/upload", {"bank_id": bid})
assert up3["action"] == "created" and up3["question_count"] == 2, up3
remote = call(CLIENT, "GET", "/api/cloud/remote")["banks"]
assert len(remote) == 2, remote
ok("上传第二个题库（2 题）→ 服务器上共 2 个题库")

# ---------------------------------------------------------------- 5. 下载（从服务器导入到本机）
dl = call(CLIENT, "POST", "/api/cloud/download", {"remote_id": up["id"]})
assert dl["ok"] is True and dl["imported"] == 18 and dl["bank_name"] == "行测 · 言语理解与表达（示例）（云端）", dl
qb = call(CLIENT, "GET", f"/api/banks/{dl['bank_id']}/questions")
assert qb["total"] == 18, qb["total"]
src_qs = call(CLIENT, "GET", f"/api/banks/{seed['id']}/questions")["items"]
dl_qs = qb["items"]
assert [q["answer"] for q in dl_qs] == [q["answer"] for q in src_qs], "下载回来的答案要和原题库一致"
assert [q["stem"] for q in dl_qs] == [q["stem"] for q in src_qs], "下载回来的题干要和原题库一致"
ok("下载服务器题库 → 本机新题库「…（云端）」，18 题题干 / 答案与原题库一致")

# 再下载一次 → （云端 2）
dl2 = call(CLIENT, "POST", "/api/cloud/download", {"remote_id": up["id"]})
assert dl2["bank_name"] == "行测 · 言语理解与表达（示例）（云端 2）", dl2
ok("重复下载 → 名称自动加序号:", dl2["bank_name"])

# 下载 2 题的小题库
dl3 = call(CLIENT, "POST", "/api/cloud/download", {"remote_id": up3["id"]})
assert dl3["imported"] == 2 and dl3["bank_name"] == "云同步测试题库（云端）", dl3
q3 = call(CLIENT, "GET", f"/api/banks/{dl3['bank_id']}/questions")["items"]
assert [q["qtype"] for q in q3] == ["judge", "fill"] and [q["answer"] for q in q3] == ["对", "北京"], q3
assert all(q.get("source") for q in q3), [q.get("source") for q in q3]
ok("下载 2 题的小题库：判断题 / 填空题类型、答案正确，来源字段保留")

# 下载不存在的题库 → 404
r = call(CLIENT, "POST", "/api/cloud/download", {"remote_id": 99999}, expect=404)
assert "没有这个题库" in r["error"], r
ok("下载服务器上不存在的题库 → 404 友好提示")

# ---------------------------------------------------------------- 6. 删除服务器上的题库
call(CLIENT, "DELETE", f"/api/cloud/remote/{up3['id']}")
remote = call(CLIENT, "GET", "/api/cloud/remote")["banks"]
assert len(remote) == 1 and remote[0]["id"] == up["id"], remote
r = call(CLIENT, "POST", "/api/cloud/download", {"remote_id": up3["id"]}, expect=404)
ok("删除服务器上的题库 → 列表少一个，再下载 404")

# ---------------------------------------------------------------- 7. 导入记录 & 本机数据
jobs = call(CLIENT, "GET", "/api/import/jobs")["jobs"]
cloud_jobs = [j for j in jobs if j["source_type"] == "cloud"]
assert len(cloud_jobs) == 3 and cloud_jobs[0]["status"] == "done", cloud_jobs
assert cloud_jobs[0]["file_name"] == "云题库：云同步测试题库", cloud_jobs[0]
banks = call(CLIENT, "GET", "/api/banks")["banks"]
assert len(banks) == 5, [b["name"] for b in banks]  # 示例 + 云同步测试题库 + 3 个（云端）
ok("导入记录里 source_type=cloud（3 条）；本机题库 5 个")

# ---------------------------------------------------------------- 8. 服务器端：直接 PUT 覆盖 / 删除
v = call(SERVER, "GET", f"/api/cloud/banks/{up['id']}", headers=AUTH)["bank"]
assert v["question_count"] == 18 and len(v["questions"]) == 18, v["question_count"]
assert v["questions"][0]["qtype"] in ("single", "multiple", "judge", "fill"), v["questions"][0]
# 直接 PUT：改题库名 + 只留 1 题
one = {"name": "改过名的云端题库", "questions": [v["questions"][0]]}
pv = call(SERVER, "PUT", f"/api/cloud/banks/{up['id']}", one, headers=AUTH)
assert pv["action"] == "updated" and pv["question_count"] == 1 and pv["name"] == "改过名的云端题库", pv
remote = call(CLIENT, "GET", "/api/cloud/remote")["banks"]
assert remote[0]["name"] == "改过名的云端题库" and remote[0]["question_count"] == 1, remote
call(SERVER, "DELETE", f"/api/cloud/banks/{up['id']}", headers=AUTH)
assert call(SERVER, "GET", "/api/cloud/banks", headers=AUTH)["banks"] == []
ok("服务器端 PUT 覆盖（改名 / 改题数）与 DELETE 生效")

# 清掉客户端云题库配置
r = call(CLIENT, "PUT", "/api/settings/cloud", {"base_url": "", "clear_token": True})
assert r["configured"] is False and r["has_token"] is False, r
ok("清空云题库配置（地址 + 令牌）")

print("\nALL CLOUD SMOKE TESTS PASSED")
