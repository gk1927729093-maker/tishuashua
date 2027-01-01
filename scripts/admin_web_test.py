"""管理后台端到端验收。只使用临时数据库、生成的账号和回环地址。
python -B scripts/admin_web_test.py <启用 web-admin 的服务端> [--ui]
"""
import datetime
import hashlib
import json
import os
import secrets
import socket
import sqlite3
import subprocess
import sys
import tempfile
import time
from contextlib import closing, contextmanager
from http.client import HTTPConnection
from pathlib import Path
from build_version import CODE, VERSION
from session_policy_test import environment, request, running, HOST


def free_port():
    with socket.socket() as s:
        s.bind((HOST, 0))
        return s.getsockname()[1]


class Web:
    def __init__(self, port, agent="Windows NT 10.0"):
        self.port, self.agent = port, agent
        self.origin = f"http://{HOST}:{port}"
        self.cookie, self.csrf = "", ""

    def call(self, op, data=None, status=200, extra=None, *, path=None):
        headers={"Origin": self.origin, "Content-Type":"application/json", "X-TSS-Admin":"1",
                 "Cookie":self.cookie, "X-CSRF-Token":self.csrf, "User-Agent":self.agent}
        headers.update(extra or {})
        body = json.dumps(data or {}).encode() if not path else None
        with closing(HTTPConnection(HOST, self.port, timeout=18)) as client:
            client.request("GET" if path else "POST", path or "/admin/api/"+op, body, headers)
            with client.getresponse() as r:
                assert r.status==status,(path or op, r.status,status)
                if path and status != 200:
                    return
                assert "no-store" in r.getheader("Cache-Control","")
                assert "frame-ancestors 'none'" in r.getheader("Content-Security-Policy","")
                if path:
                    return r.read()
                result=json.loads(r.read())
                assert "password_hash" not in result and "token" not in result
                if status!=200:
                    assert set(result)=={"error"}
                if status==200 and op=="login":
                    value=r.getheader("set-cookie")
                    assert all(s in value for s in ["HttpOnly","SameSite=Strict","Max-Age=28800"])
                    if self.origin=="https://akun.uno":
                        assert value.startswith("__Secure-tss_admin=")
                        assert "Secure; Path=/tishuashua/admin/" in value and "Domain=" not in value
                    else:
                        assert value.startswith("tss_preview=") and "Path=/admin/" in value
                    self.cookie=value.split(";")[0]
                    self.csrf=result["csrf"]
                return result


@contextmanager
def service(exe,root,*,preview=True):
    port=free_port()
    db=root/"cloud.db"
    env=environment(root,db)
    # 独立 Android 通道使用本地合成摘要，旧清单继续留给旧版客户端。
    release=json.loads(Path(env["TISHUA_RELEASE_FILE"]).read_bytes())
    release.pop("windows")
    release.update(json.loads((Path(__file__).resolve().parents[1]/f"deploy/release-{VERSION}.json").read_bytes()))
    (root/"android.json").write_text(json.dumps(release), encoding="utf-8")
    env["TISHUA_ANDROID_RELEASE_FILE"]=str(root/"android.json")
    env.pop("TISHUA_ADMIN_LOCAL_PORT",None)
    if preview:
        env["TISHUA_ADMIN_LOCAL_PORT"]=str(port)
    owner={"username":"星河同学","password":secrets.token_hex(11)}
    subprocess.run([exe,"provision-owner"],input=json.dumps(owner).encode(),cwd=root,env=env,
                   stdout=subprocess.DEVNULL,check=True,timeout=25)
    with running(exe,root,env,port):
        yield port,db,owner,env


def verify_production_origin(exe,root):
    # 连接仍然走回环地址，覆盖正式配置下的来源检查和 Cookie 属性。
    with service(exe,root,preview=False) as (p,db,owner,env):
        w=Web(p)
        w.call("login",owner,403)
        w.origin="https://akun.uno"
        w.call("login",owner)
        assert w.call("session")["role"]=="owner"
        assert w.call("overview")["site"]
        w.call("session",status=401,extra={"Cookie":w.cookie+"; "+w.cookie})
        w.call("logout")
        w.call("session",status=401)
        print("正式来源和 Cookie 路径、重复 Cookie 拒绝与退出通过。",flush=True)


def verify(exe,root):
    with service(exe,root) as (p,db,owner,env):
        w=Web(p)
        assert "题刷刷" in w.call("",path="/admin/").decode()
        for asset in ["app.js","panels.js","icons.js","console.css","orbit.webp"]:
            assert w.call("",path="/admin/"+asset)
        w.call("",path="/admin/api/session",status=405)
        w.call("",path="/admin/not-an-asset",status=404)
        w.call("session",status=401)
        w.call("login",owner,status=403,extra={"Origin":"https://example.invalid"})
        w.call("login",owner,status=403,extra={"X-TSS-Admin":""})
        w.call("login",owner,status=403,extra={"Sec-Fetch-Site":"cross-site"})
        w.call("login",dict(owner,password=secrets.token_hex(7)),401)
        first=w.call("login",owner)
        assert first["role"]=="owner" and first["sessions"]=={"phones":0,"total":1}
        assert w.call("session")["id"]==first["id"]
        w.call("issue",{"count":1,"hours":1},403,{"X-CSRF-Token":""})
        request(p,"profile",token=w.cookie.split("=")[1],status=401)
        assert len(w.call("overview")["trend"])==30
        published=w.call("release")
        assert published["version"]==VERSION and published["code"]==CODE and "windows" not in published
        if VERSION=="2.0.0":
            assert published["min_code"]==16
        print("网页鉴权、来源限制、独立 Cookie、App 令牌隔离和无数据概览通过。",flush=True)
        w.call("issue",{"hours":24,"count":21},400)
        issued=w.call("issue",{"hours":72,"count":5})["items"]
        assert len({i["code"] for i in issued})==5 and all(len(i["code"])==12 for i in issued)
        assert 259165<issued[0]["expires"]-time.time()<259205
        w.call("revoke-invite",{"id":issued[4]["id"]})
        w.call("revoke-invite",{"id":issued[4]["id"]},404)
        student={"username":"青禾同学","password":secrets.token_hex(10)}
        staff={"username":"青松自习室","password":secrets.token_hex(11)}
        st=request(p,"register",body={**student,"invite":issued[0]["code"],"platform":"Windows"})
        access=request(p,"register",body={**staff,"invite":issued[1]["code"],"platform":"Android"})
        aid=access["account_id"]
        uid=st["account_id"]
        request(p,"register",body={**staff,"invite":issued[0]["code"]},status=400)
        assert w.call("members",{"filter":"user"})["total"]==2
        assert w.call("member",{"id":uid})["issuer"]==owner["username"]
        assert w.call("invites",{"filter":"used"})["total"]==2
        assert w.call("invites",{"query":"青禾"})["total"]==1
        assert all(row["code"] not in json.dumps(w.call("invites")) for row in issued)
        a=Web(p)
        a.call("login",student,401)
        def member(id,op,role="user",status=200,**kw):
            return w.call("member-action",dict({"id":id,"role":role,"op":op,"password":owner["password"]},**kw),status)
        member(aid,"promote",status=400,password=secrets.token_hex(8))
        member(first["id"],"block","owner",400)
        member(aid,"promote")
        assert a.call("login",staff)["role"]=="admin"
        a.call("members",status=403)
        a.call("member",{"id":uid},403)
        a.call("member-action",{},403)
        assert "site" not in a.call("overview")
        assert a.call("invites",{"id":first["id"]})["total"]==0
        a.call("revoke-invite",{"id":issued[2]["id"]},404)
        ticket=a.call("issue",{"count":1,"hours":1})["items"][0]
        assert a.call("invites")["total"]==1
        print("批量发码、失效、一次注册、账号搜索、二次验证与管理员数据隔离通过。",flush=True)
        def bank(name,pub=True):
            qs=[{"qtype":"judge","stem":f"{i} 的平方是偶数。","answer":"对","chapter":"平方数"} for i in range(1,13)]
            id=request(p,"banks",st["token"],{"name":name,"questions":qs})["id"]
            v=next(b for b in request(p,"banks",st["token"])["banks"] if b["id"]==id)["revision"]
            if pub:
                v=request(p,f"banks/{id}/publish",st["token"],{"published":True,"revision":v})["revision"]
            return {"id":id,"revision":v}
        own=bank("私有数学",False)
        src=bank("高等数学")
        second=bank("集合与运算")
        assert w.call("banks",{"query":"私有"})["total"]==0
        w.call("questions",own,409)
        assert len(w.call("questions",{**src,"page":2})["items"])==4
        assert w.call("questions",{**src,"query":"12 的"})["total"]==1
        assert w.call("banks")["items"][0]["downloads"]==0
        assert a.call("banks")["items"][0]["author"] is None
        a.call("unpublish",second,403)
        a.call("feature",{**src,"featured":True},403)
        w.call("feature",{**src,"featured":True})
        assert request(p,"public",st["token"])["banks"][0]["id"]==src["id"]
        w.call("feature",{**src,"featured":False})
        def report(n):
            return request(p,"corrections",access["token"],{"action":"submit","remote_id":src["id"],
                "revision":src["revision"],"position":n,"category":"answer","message":"请核对奇偶性。"})["id"]
        one,two=report(0),report(1)
        assert a.call("corrections",{"action":"list","scope":"review"})["total"]==2
        assert a.call("corrections",{"action":"detail","id":one})["question"]["answer"]=="对"
        a.call("corrections",{"action":"approve","id":one,"answer":"错","reason":"已修订"})
        a.call("corrections",{"action":"reject","id":one,"reason":"重复审核"},409)
        a.call("corrections",{"action":"reject","id":two,"reason":"题目表述正确"})
        w.call("unpublish",{**src,"password":owner["password"]},409)
        src["revision"]+=1
        assert w.call("questions",src)["items"][0]["answer"]=="错"
        w.call("feature",{**src,"featured":True})
        w.call("unpublish",{**src,"password":owner["password"]})
        assert request(p,"public",st["token"])["total"]==1
        assert len(request(p,"banks",st["token"])["banks"])==3
        w.call("questions",src,409)
        print("公开题库检查不增加下载量，私有库隔离、置顶、纠错发布、并发版本保护和撤下保留通过。",flush=True)
        member(aid,"demote","admin")
        a.call("session",status=401)
        request(p,"register",body={"username":"新用户","invite":ticket["code"],"password":secrets.token_hex(5)},status=400)
        member(uid,"block")
        assert w.call("members",{"filter":"blocked"})["total"]==1
        request(p,"profile",st["token"],status=401)
        request(p,"login",body=student,status=403)
        member(uid,"unblock")
        new=request(p,"login",body={**student,"platform":"Windows"})
        reset=member(uid,"reset")
        pw=secrets.token_hex(9)
        w.call("recover",{"username":student["username"],"code":reset["code"],"password":pw})
        w.call("recover",{"username":student["username"],"code":reset["code"],"password":pw},400)
        request(p,"profile",new["token"],status=401)
        request(p,"login",body=student,status=401)
        other=request(p,"login",body={**student,"password":pw})
        member(uid,"signout",device=other["device_id"])
        request(p,"profile",other["token"],status=401)
        log=w.call("audit")
        assert log["total"]>=10 and not any(x in json.dumps(log) for x in [pw,reset["code"],owner["password"],ticket["code"]])
        print("降权即时失效、停用与恢复、一次性重置、强制退出和操作记录脱敏通过。",flush=True)
        w.call("logout")
        w.call("session",status=401)
        with closing(sqlite3.connect(db)) as c:
            assert c.execute("PRAGMA quick_check").fetchone()==("ok",)
            assert not c.execute("PRAGMA foreign_key_check").fetchall()
            assert c.execute("SELECT count(*) FROM web_featured").fetchone()[0]==0
            assert c.execute("SELECT count(*) FROM web_sessions").fetchone()[0]==0
    with running(exe,root,env,p):
        w=Web(p,"Android Mobile")
        x=request(p,"login",body={**owner,"platform":"Windows"})
        y=request(p,"login",body={**owner,"platform":"Android"})
        z=request(p,"login",body={**owner,"platform":"Android"})
        w.call("login",owner,status=409)
        request(p,"profile",y["token"])
        assert w.call("login",{**owner,"replace":True})["sessions"]=={"total":3,"phones":2}
        request(p,"profile",y["token"],status=401)
        request(p,"profile",x["token"])
        request(p,"profile",z["token"])
        request(p,"account/devices",x["token"],{"action":"revoke","device_id":w.call("session")["device_id"]})
        w.call("session",status=401)
        w.call("login",owner)
        with closing(sqlite3.connect(db)) as c,c:
            c.execute("UPDATE web_sessions SET seen=?",(int(time.time())-1801,))
        w.call("overview",status=401)
        w.call("login",owner)
        with closing(sqlite3.connect(db)) as c,c:
            c.execute("UPDATE web_sessions SET expires=?",(int(time.time())-1,))
        w.call("session",status=401)
        print("网页名额、取消替换、手机优先替换、App 远程退出、空闲与绝对超时通过。",flush=True)


if __name__=="__main__":
    binary=str(Path(sys.argv[1]).resolve(strict=True))
    with tempfile.TemporaryDirectory(prefix="tss-web-qa-") as directory:
        verify(binary,Path(directory))
    with tempfile.TemporaryDirectory(prefix="tss-web-origin-") as directory:
        verify_production_origin(binary,Path(directory))
    if "--ui" in sys.argv:
        from admin_web_ui import ui
        ui(binary)
