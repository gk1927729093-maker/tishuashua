"""隔离数据库测试。适用于 Windows/Linux 的独立服务端，不连接任何生产接口。"""
import hashlib
import http.client
import json
import os
import secrets
import sqlite3
import subprocess
import sys
import tempfile
import time
from contextlib import closing
from pathlib import Path

from account_cloud_test import running


def verify(exe, folder):
    db=folder/"test.db"
    env={**os.environ,"TISHUA_CLOUD_ONLY":"1","TISHUA_DB":str(db),"TISHUA_CLOUD_TOKEN":""}
    owner=dict(username="站主验收",password=secrets.token_hex(8))
    user=dict(username="学习同学",password=secrets.token_hex(3))
    # 在单独的空库生成格式正确的邀请码。旧版样本从空文件直接创建，避免残留新版触发器和索引。
    invite_env={**env,"TISHUA_DB":str(folder/"issue.db")}
    invite=subprocess.check_output([exe,"invite-code"],env=invite_env,cwd=folder).decode().strip()
    # 模拟从旧版账号库升级，保留未使用邀请及既有用户。旧密码不参与本次登录测试。
    with closing(sqlite3.connect(db)) as con,con:
        con.executescript("""
          CREATE TABLE cloud_accounts(id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL,
            name_key TEXT NOT NULL UNIQUE,password_hash TEXT NOT NULL,created INTEGER NOT NULL);
          INSERT INTO cloud_accounts VALUES (67,'旧用户','旧用户','old',1);
          CREATE TABLE cloud_invites(code_hash BLOB PRIMARY KEY NOT NULL,expires INTEGER NOT NULL);
        """)
        con.execute("INSERT INTO cloud_invites VALUES (?,?)",
                    (hashlib.sha256(invite.encode()).digest(),int(time.time())+86400))
    def setup(data,ok):
        p=subprocess.run([exe,"provision-owner"],env=env,input=json.dumps(data).encode(),capture_output=True,cwd=folder,timeout=30)
        assert (p.returncode==0)==ok
        assert data["password"].encode() not in p.stdout+p.stderr
        if ok:assert b"OWNER_CREATED" in p.stdout
    setup({**owner,"username":"旧用户"},False)
    setup(owner,True)
    setup({**owner,"username":"新站主"},False)
    with closing(sqlite3.connect(db)) as con:
        assert con.execute("SELECT role FROM cloud_accounts WHERE id=67").fetchone()==("user",)
        assert con.execute("SELECT count(*) FROM cloud_accounts WHERE role='owner'").fetchone()==(1,)
        assert con.execute("SELECT password_hash FROM cloud_accounts WHERE role='owner'").fetchone()[0].startswith("$argon2id$")
        assert con.execute("SELECT code_hash FROM cloud_invites").fetchone()[0]==hashlib.sha256(invite.encode()).digest()
    pair=subprocess.check_output([exe,"pair-code"],env=env,cwd=folder).decode().strip()
    stamp=int(time.time()*1000)-30000
    key=secrets.token_hex(32)
    with running(exe,folder,env) as port:
        def api(path,body=None,token=None,reject=False):
            with closing(http.client.HTTPConnection("127.0.0.1",port,timeout=30)) as client:
                headers={"content-type":"application/json"}
                if token:headers["X-Token"]=token
                method="POST" if body is not None else "GET"
                raw=json.dumps(body,ensure_ascii=False).encode() if body is not None else None
                client.request(method,"/api/cloud/"+path,raw,headers)
                res=client.getresponse()
                msg=res.read()
                if reject:
                    assert res.status in [400,401,403,404,409,413,422],(path,res.status)
                    return res.status
                assert res.status==200,(path,res.status)
                return json.loads(msg)
        frame={"after":0,"events":[]}
        legacy=api("pair",{"code":pair,"platform":"Android"})["token"]
        a=api("login",owner)
        b=api("register",{**user,"invite":invite})
        t=a["token"]
        assert a["account_id"]!=67 and a["role"]=="owner" and b["role"]=="user"
        assert api("study",frame,reject=True)==401
        assert api("study",frame,legacy,True)==403
        assert api("profile",None,legacy,True)==403
        assert api("admin/invite",{},b["token"],True)==403
        api("admin/role",{"username":user["username"],"password":owner["password"],"admin":True},t)
        assert api("profile",None,b["token"])["role"]=="admin"
        assert api("admin/invite",{},b["token"])["active_invites"]==1
        assert api("admin/role",{"username":user["username"],"password":user["password"],"admin":True},b["token"],True)==403
        api("admin/role",{"username":user["username"],"password":owner["password"],"admin":False},t)
        assert api("admin/invite",{},b["token"],True)==403
        api("study",{**frame,"account_id":b["account_id"]},t,True)
        def item(offset,**data):
            return {"id":secrets.token_hex(16),"at":stamp+offset,"key":key,"data":data}
        note=item(1,kind="note",text="个人学习笔记")
        star=item(2,kind="star",value=True)
        record={"kind":"answer","mode":"order","date":"2026-12-01 13:02:01","answer":"B","correct":False,"ms":5200}
        first=item(3,**record)
        def send(items,after=0,reject=False):
            return api("study",{"after":after,"events":items},t,reject)
        assert send([note,star,first])["accepted"]==3
        assert send([note,star,first])["accepted"]==0
        stale=item(0,kind="note",text="旧笔记")
        assert send([stale])["accepted"]==0
        assert api("study",frame,b["token"])["events"]==[]
        assert send([item(4,kind="note",text=""),item(6,kind="star",value=False)])["accepted"]==2
        assert send([item(8,**record),item(9,kind="note",text="超"*2001)],reject=True)==400
        send([item(8,**record),{**note,"key":"invalid"}],reject=True)
        send([item(i,**record) for i in range(257)],reject=True)
        send([item(1,kind="note",text="123",unknown=1)],reject=True)
        send([item(1,kind="resume",order=[0,0],index=0,elapsed=1,mode="order",label="顺序",started=True,work=[])],reject=True)
        assert len(send([])["events"])==3
        rows=send([item(i+10,**record) for i in range(256)])
        assert len(rows["events"])==256 and rows["more"]
        last=send([],rows["after"])
        assert len(last["events"])==3 and not last["more"]
        assert not send([],last["after"])["events"]
        assert api("public",reject=True)==401
        assert api("public",token=legacy,reject=True)==403
        assert api("public",token=t)["total"]==0
        assert api("public",token=b["token"])["total"]==0
        assert api("admin/invite",{},t)["active_invites"]==1
        assert api("admin/invite",{"revoke":True},t)["revoked"]==1
        api("admin/provision-owner",owner,t,True)
        api("close-account",{"confirm":"注销","password":owner["password"]},t,True)
        api("disconnect",{},t)
        assert api("study",frame,t,True)==401
        assert api("public",token=t,reject=True)==401
    with closing(sqlite3.connect(db)) as con:
        assert con.execute("SELECT count(*) FROM cloud_invites").fetchone()==(0,)
        assert con.execute("SELECT count(*) FROM cloud_study").fetchone()==(259,)
        assert con.execute("SELECT count(*) FROM cloud_study WHERE data LIKE '%个人学习笔记%'").fetchone()==(0,)
        total=con.execute("SELECT sum(length(CAST(data AS BLOB))+256) FROM cloud_study").fetchone()[0]
        assert con.execute("SELECT bytes FROM cloud_study_size").fetchone()[0]==total
        assert con.execute("PRAGMA quick_check").fetchone()[0]=="ok" and not con.execute("PRAGMA foreign_key_check").fetchall()
    print("站主唯一性、旧库升级、权限与邀请隔离、拒绝不完整批次、清空、幂等和翻页通过。")


if __name__=="__main__":
    if not __debug__ or len(sys.argv)!=2:
        raise SystemExit("请启用断言并传入已编译的服务端程序。")
    with tempfile.TemporaryDirectory(prefix="study-cloud-") as folder:
        verify(str(Path(sys.argv[1]).resolve(strict=True)),Path(folder))
