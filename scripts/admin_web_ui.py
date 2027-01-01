"""用临时站点和虚构账号做管理站的浏览器验收，不读取生产库。"""
import datetime
from contextlib import closing
import json
import os
import secrets
import sqlite3
import subprocess
import sys
import tempfile
from pathlib import Path
from admin_web_test import service, Web, request


def fixture(p,db,owner):
    w=Web(p)
    w.call("login",owner)
    codes=w.call("issue",{"count":9,"hours":24})["items"]
    staff={"username":"林间自习室","password":secrets.token_hex(10)}
    def register(row,data):
        return request(p,"register",body={**data,"invite":codes[row]["code"],"platform":"Android"})
    a=register(0,staff)
    student=register(1,{"username":"初晴","password":secrets.token_hex(10)})
    w.call("member-action",{"id":a["account_id"],"role":"user","op":"promote","password":owner["password"]})
    w.call("revoke-invite",{"id":codes[-1]["id"]})
    w.call("logout")
    dt=datetime.datetime.now(datetime.timezone(datetime.timedelta(hours=8)))
    titles=["大学英语 · 阅读与选词练习","数据结构 · 期末复习","高等数学 · 基础篇","中国近现代史纲要","计算机网络 · 单元测试"]
    for j,title in enumerate(titles):
        qs=[{"qtype":"judge","stem":f"{i} 的平方是偶数。","answer":"对","chapter":"第 1 章"} for i in range(2,16+j*5)]
        if j==0:
            qs[0]={"qtype":"reading","stem":"When did the new reading room open?",
                 "passage":"The new reading room opened last Monday. It is open every day from 8 a.m. to 9 p.m.",
                 "options":[{"key":"A","text":"On Sunday."},{"key":"B","text":"On Monday."}],
                 "answer":"A","explanation":"开放时间见第一句。","chapter":"Unit 1"}
        if j==1:
            qs[0]={"qtype":"judge","stem":"栈的特点是先进先出。","answer":"对","chapter":"栈与队列",
                   "explanation":"请根据数据结构的定义判断。"}
        v=request(p,"banks",a["token"],{"name":title,"questions":qs,"description":"课堂自测与期末复习。"})
        bank=v["id"]
        rev=next(b for b in request(p,"banks",a["token"])["banks"] if b["id"]==bank)["revision"]
        rev=request(p,f"banks/{bank}/publish",a["token"],{"published":True,"revision":rev})["revision"]
        if j<2:
            message="第一句说明是周一，建议核对答案。" if not j else "栈是后进先出，题目答案应为错。"
            request(p,"corrections",student["token"],{"action":"submit","remote_id":bank,"position":0,
                "revision":rev,"category":"answer","message":message})
        with closing(sqlite3.connect(db)) as c,c:
            c.execute('UPDATE cloud_banks SET downloads=? WHERE id=?',([187,156,103,86,52][j],bank))
    with closing(sqlite3.connect(db)) as c,c:
        c.execute("PRAGMA foreign_keys=ON")
        for i in range(23):
            c.execute("INSERT INTO cloud_accounts(username,name_key,password_hash,created) SELECT ?,?,password_hash,CAST(strftime('%s','now') AS INTEGER)-? FROM cloud_accounts WHERE role='owner'",
                      (f"自习生{i+1:02d}",f"自习生{i+1:02d}",i*53093))
        for day in range(30):
            daystr=(dt-datetime.timedelta(days=29-day)).strftime('%Y-%m-%d')
            n=(12+(day*17)%71) if day<23 else [58,106,73,137,119,174,149][day-23]
            for i in range(n):
                user=2+i%(5+day%12)
                event={'date':daystr+' 12:20:10','correct':i%4!=1}
                c.execute("INSERT INTO cloud_study(account,eid,stamp,ref,kind,data) VALUES(?,?,?,?,?,?)",
                          (user,f"d{day}n{i}",day*500+i,str(i%101),"answer",json.dumps(event)))
        c.execute("INSERT INTO cloud_activity(account,synced) SELECT id,CAST(strftime('%s','now') AS INTEGER)-61*id FROM cloud_accounts WHERE id<=19")
    return staff


def ui(exe):
    with tempfile.TemporaryDirectory(prefix="tss-console-ui-") as folder:
        root=Path(folder)
        with service(exe,root) as (p,db,owner,env):
            staff=fixture(p,db,owner)
            src=Path(__file__).resolve().parents[1]
            params={"base":f"http://127.0.0.1:{p}/admin/","owner":owner,"staff":staff}
            script=src/"scripts/admin_web_ui.cjs"
            subprocess.run(["node",str(script)],input=json.dumps(params).encode(),cwd=root,check=True,timeout=240)
            with closing(sqlite3.connect(db)) as c:
                assert c.execute('pragma quick_check').fetchone()==('ok',)
                assert not c.execute('pragma foreign_key_check').fetchall()


if __name__=="__main__":
    ui(str(Path(sys.argv[1]).resolve(strict=True)))
