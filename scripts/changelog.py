"""将同一组已发布说明写入离线客户端和官网。安装包完成后另行核对下载元数据。"""
import argparse
from datetime import date
import html
import json
from pathlib import Path
import re

from build_version import VERSION, CODE, ROOT

TITLES = {
    8:"背题模式与英语专项", 9:"英语套卷与登录后访问广场",
    10:"英语材料适配与必要更新", 11:"登录设备管理", 12:"换机恢复与题目纠错",
    13:"公告中心与题库修订", 14:"自由组卷", 15:"错题修复与未完成补练",
    17:"个人考试季",
    18:"隔夜复测与错因专项",
    19:"换机迁移与单题恢复",
    20:"按章节导入与过程预览",
    21:"命名组卷与考后专练",
    22:"逐题对照与个人影响",
    24:"定时背题与刷题体验升级",
    25:"今日备考与记忆复测（体验版）",
    26:"随机练习按题型分组（体验版）",
    27:"考前推演、考点复习与英语专项",
}


def load(path):
    return json.loads(path.read_text("utf-8-sig"))


def write(path, text, check):
    if check:
        if not path.exists() or path.read_text("utf8") != text:
            raise SystemExit(f"发布记录需要同步，{path.name}")
    else:
        path.write_bytes(text.encode("utf8"))


def render(root, published, manifest=None, check=False, app_only=False):
    records = []
    for path in (root/"deploy").glob("release-*.json"):
        data = load(path)
        code = data["code"]
        if code > CODE:
            continue
        records.append(dict(version=data["version"], title=TITLES[code], code=code, notes=data["notes"]))
    records.sort(key=lambda x:-x["code"])
    current = records[0]
    if current["version"] != VERSION or current["code"] != CODE or [r["code"] for r in records] != sorted(TITLES, reverse=True):
        raise ValueError("历史版本缺失或与当前版本不匹配")
    current["published"] = date.fromisoformat(published).isoformat()
    script = "// 由 scripts/changelog.py 读取正式更新说明生成。\nexport default "+json.dumps(records,ensure_ascii=False,indent=2)+";\n"
    update_js = root/"static/updates.js"
    if update_js.exists():
        source, count = re.subn(r"export const installed='[\d.]+';", f"export const installed='{VERSION}';", update_js.read_text("utf8"))
        if count != 1:
            raise ValueError("客户端版本标识缺失")
        write(update_js, source, check)
    write(root/"static/changes.js",script,check)
    if app_only:
        print(f"题刷刷 v{VERSION}，已核对 {len(records)} 个版本的客户端记录。官网仍沿用正式版。")
        return
    page=root/"website/index.html"
    text=page.read_text("utf8")
    def replace(start,end,body):
        nonlocal text
        a=text.index(start)+len(start)
        b=text.index(end,a)
        text=text[:a]+body+text[b:]
    def items(r):
        return "\n".join("        <li>"+html.escape(note)+"</li>" for note in r["notes"])
    replace('<ul id="notes">\n','      </ul>',items(current)+"\n")
    replace('id="published">','</time>',current["published"])
    text=re.sub(r'(?<=data-version>)[^<]*','v'+VERSION,text)
    entries=[]
    for r in records:
        version,title=r["version"],r["title"]
        entries.append(f'        <details class="history-entry"><summary><span>v{version}</span>{html.escape(title)}</summary>\n'
                       f'          <ul>\n{items(r)}\n          </ul>\n        </details>')
    replace('<!-- history:start -->','<!-- history:end -->','\n'+'\n'.join(entries)+'\n        ')
    if manifest:
        info=load(manifest)
        if any(info[k]!=current[k] for k in ("version","code","published","notes")) or 'windows' in info:
            raise ValueError("实际发布包与更新记录不一致")
        policy = "为强制更新。" if info.get("min_code")==CODE else "更新要求以 App 提示为准。"
        text = re.sub(r'(?<=data-policy>)[^<]*', policy, text)
        replace('id="release-overview">','</p>',html.escape(current["notes"][0]))
        apk=info["android"]
        if not re.fullmatch(r'[0-9a-f]{64}',apk['sha256']) or not 0<apk["bytes"]<=300*1024**2:
            raise ValueError("APK 校验值或大小不正确")
        replace('id="hash-android">','</code>',apk["sha256"])
        text=re.sub(r'(?<=data-size="android">)[^<]*',f'{apk["bytes"]/1048576:.2f} MB',text)
        text=re.sub(r'/releases/\d+/android\.apk',f'/releases/{CODE}/android.apk',text)
        if text.count(f'/releases/{CODE}/android.apk')<2 or 'windows.exe' in text:
            raise ValueError("请核对官网下载入口")
    write(page,text,check)
    print(f"题刷刷 v{VERSION}，已核对 {len(records)} 个版本、{sum(len(r['notes']) for r in records)} 条更新内容。")


if __name__=="__main__":
    p=argparse.ArgumentParser()
    p.add_argument("--date",required=True)
    destination=p.add_mutually_exclusive_group()
    destination.add_argument("--manifest",type=Path)
    destination.add_argument("--app-only",action="store_true",help="仅处理本地客户端记录，保持官网正式版不变")
    p.add_argument("--check",action="store_true")
    args=p.parse_args()
    render(ROOT,args.date,args.manifest,args.check,args.app_only)
