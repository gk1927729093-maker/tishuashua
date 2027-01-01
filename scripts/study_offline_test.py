"""复现断网写入、完全退出、恢复网络与旧页面继续提交。仅使用本机临时数据库。"""
import json
import os
from pathlib import Path
import secrets
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from contextlib import ExitStack
from account_cloud_test import running
from account_ui_test import client_for
from study_sync_test import request, provision, sync, counts, HTTP
from ui_smoke_test import instance


def main(exe,folder):
    env={**os.environ,"TISHUA_DB":str(folder/"server.db"),"TISHUA_CLOUD_ONLY":"1","TISHUA_CLOUD_TOKEN":""}
    login={"username":"离线验收","password":secrets.token_hex(6)}
    provision(exe,env,login)
    with running(exe,folder,env) as port:
        address=f"http://127.0.0.1:{port}"
        client=client_for(folder,address)
        with instance(client,folder,"","offline") as first:
            api=request(first)
            identity=api("cloud/login",login)
            uid=identity["account_id"]
            assert not sync(api)["pending"]
    # 此时云端进程已经结束。客户端本机服务与已保存的登录不受影响。
    with instance(client,folder,"","offline") as first:
        api=request(first)
        api("practice/answer",{"question_id":1,"answer":"B"})
        api("questions/1",{"note":"断网时记下的内容","bookmarked":True},"PATCH")
        api("study/position",{"account_id":uid,"bank":1,"ids":[1,2],"index":1,"answers":{"1":"B"},"graded":[1],"started":True})
        assert api("study/sync",{},reject=True)==400
        assert api("study/status")["pending"]==4
    print("离线作答、笔记、收藏、进度写入和同步失败保留通过。")
    service=subprocess.Popen([exe],cwd=folder,env={**env,"PORT":str(port)},stdout=subprocess.DEVNULL)
    try:
        for _ in range(100):
            if service.poll() is not None:raise RuntimeError("重启临时服务失败")
            try:
                assert request(address)("cloud/public",reject=True)==401
                break
            except OSError:
                time.sleep(.06)
        else:
            raise RuntimeError("重启后的临时服务未就绪")
        with ExitStack() as stack:
            first,second=[stack.enter_context(instance(client,folder,"",name)) for name in ("offline","fresh")]
            a,b=request(first),request(second)
            assert a("study/status")["pending"]==4
            b("cloud/login",login)
            assert b("study/status")["pending"]==0
            assert sync(a)["sent"]==4
            assert sync(b)["received"]==4
            q=b("questions/1")["question"]
            assert q["note"]=="断网时记下的内容" and q["bookmarked"] and q["wrong_status"]=="active"
            assert b("study/positions")["items"][0]["index"]==1
            assert counts(folder/"fresh.db")==1
            api=request(first)
            api("cloud/unpair",{})
            stale=urllib.request.Request(first+"/api/questions/1",json.dumps({"note":"过期页面写入"}).encode(),
                  headers={"X-TSS-Profile":str(uid),"Content-Type":"application/json"},method="PATCH")
            try:
                HTTP.open(stale)
            except urllib.error.HTTPError as e:
                assert e.code==409 and e.headers.get("X-TSS-Refresh")=="1"
            else:raise AssertionError("旧页面不应修改另一个空间")
            assert not a("questions/1")["question"]["note"]
            assert a("cloud/login",login)["account_id"]==uid
            assert a("questions/1")["question"]["note"]==q["note"]
            assert not sync(a)["received"] and counts(folder/"offline.db")==1
            print("恢复连接、重启续传、异设备接收、旧页面拦截和复登不重复通过。")
    finally:
        if service.poll() is None:
            service.terminate()
            service.wait(timeout=10)


if __name__=="__main__":
    if not __debug__ or len(sys.argv)!=2:
        raise SystemExit("请启用断言并提供服务端程序路径。")
    with tempfile.TemporaryDirectory(prefix="study-offline-") as folder:
        main(str(Path(sys.argv[1]).resolve(strict=True)),Path(folder))
