// 公告只按本机标记已读，不传用户、学习数据或已读状态。
import {$,api,actions,icon,esc,sheet,top,state,pref,save,toast} from './kit.js';
import {installed,updateLocked} from './updates.js';

const categories={exam:'考试提醒',maintenance:'服务维护',version:'版本动态',general:'通知'};
const fmt=new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',month:'numeric',day:'numeric',hourCycle:'h23',hour:'2-digit',minute:'2-digit'});
const date=t=>fmt.format(new Date(t*1000));
const key=m=>m.id+'-'+m.revision;
const enabled=()=>pref('inboxAlert','on')!=='off';
const native=()=>!!window.TssUI?.setNoticeJob;
let feed=[],cursor='',loaded=false,timer,running,offset=0,unavailable=false,retry=4,expiry=0,ready=false,openWhenSafe=false;
let seen=new Set();
try{const list=JSON.parse(pref('noticeRead','[]'));if(Array.isArray(list))seen=new Set(list.slice(-180))}catch{}
const now=()=>Math.floor(Date.now()/1000)+offset;
const current=()=>feed.filter(m=>m.ends>now()&&m.starts<=now());
const unread=()=>current().filter(m=>!seen.has(key(m)));
function read(items){
  items.forEach(m=>{seen.add(key(m));window.TssUI?.noticeSeen?.(key(m))});
  if(seen.size>180)seen=new Set([...seen].slice(-180));
  save('noticeRead',JSON.stringify([...seen]));
}
function planExpiry(){
  clearTimeout(expiry);
  const items=current();
  if(items.length)expiry=setTimeout(()=>{draw();planExpiry()},Math.min(86400000,(Math.min(...items.map(m=>m.ends))-now())*1000+150));
}
// 仅给明确属于旧版的安装公告加上时间语境。更新要求由独立的更新清单决定。
function pastVersion(item){
  if(item.kind!=='version'||!/强制更新|覆盖安装|版本发布|正式发布|更新说明/.test(item.title))return '';
  const v=item.title.match(/^(?:题刷刷\s*)?v?(\d{1,4}\.\d{1,4}(?:\.\d{1,4})?)(?=\s|[\u4e00-\u9fff，、。]|$)/i)?.[1];
  if(!v)return '';
  const parts=v.split('.');
  for(const [i,value] of installed.split('.').entries()){
    const step=Number(value)-Number(parts[i]||0);
    if(step)return step>0?v:'';
  }
  return '';
}
function draw(){
  if(updateLocked())return;
  const items=unread(),m=items[0],strip=$('#notice-strip'),badge=$('.ann-badge');
  if(strip&&state.route==='home'){
    const past=m&&pastVersion(m);
    strip.hidden=!m||!enabled();
    strip.innerHTML=strip.hidden?'':`<div class="ann-strip">
      <button data-act="publicNotices" data-notice="${m.id}">${icon('bulletin',17)}<span>${past?`往期更新 · 题刷刷 v${past}`:esc(m.title)}</span>${items.length>1?`<small>${items.length} 条</small>`:''}${icon('next',15)}</button>
      <button data-act="dismissNotice" aria-label="将此公告标为已读" data-notice="${m.id}">${icon('close',15)}</button></div>`;
  }
  if(badge){badge.hidden=!items.length;badge.textContent=items.length?String(items.length):''}
  const list=$('.ann-list');
  if(list){
    const active=$('details[open]',list)?.dataset.key,scroller=list.closest('.sheet-body'),y=scroller?.scrollTop;
    list.innerHTML=listHTML();
    if(active){const d=Array.from(list.querySelectorAll('details')).find(n=>n.dataset.key===active);if(d)d.open=true}
    if(scroller)scroller.scrollTop=y;
  }
  const mark=$('[data-act="readAllNotices"]');if(mark)mark.disabled=!m;
  syncSettings();
}
function listHTML(){
  const items=current();
  if(!items.length)return `<div class="ann-zero">${icon('bulletin',30)}<strong>${unavailable?'暂时无法获取公告':loaded?'暂无新公告':'正在获取公告…'}</strong><small>${unavailable?'检查网络后重试。':loaded?'考试安排和维护提醒会在这里显示。':''}</small></div>`;
  return (unavailable?'<p class="ann-offline">网络暂不可用，显示上次收到的公告。</p>':'')+
    items.map(m=>{
      const past=pastVersion(m);
      return `<details class="ann-item" data-key="${key(m)}" data-id="${m.id}">
      <summary><span class="ann-meta"><i class="ann-kind ${m.kind}">${past?`往期更新 · v${past}`:categories[m.kind]}</i>${m.pinned?'<b>置顶</b>':''}
      <time>${date(m.starts)}</time>${seen.has(key(m))?'':'<em aria-label="未读"></em>'}</span>
      <span class="ann-title">${esc(m.title)}${icon('next',16)}</span></summary>
      ${past?`<p class="ann-version">当前已安装 v${esc(installed)}，无需安装此旧版本。</p>`:''}
      <div class="ann-text">${esc(m.body)}</div><small class="ann-ends">展示至 ${date(m.ends)}（北京时间）</small></details>`;
    }).join('');
}
function syncSettings(){
  const home=$('[data-act=noticeHome]'),background=$('[data-act=noticeBackground]');
  if(home)home.setAttribute('aria-checked',String(enabled()));
  if(background)background.setAttribute('aria-checked',String(!!window.TssUI?.noticeJobEnabled?.()));
}
function toggle(name,title,sub){
  return `<button type="button" class="ann-toggle" data-act="${name}" role="switch" aria-checked="false"><span>${title}<small>${sub}</small></span><i></i></button>`;
}
// 练习结束后仍会保留本轮成绩。以当前页面为准，避免回到首页后打不开公告。
const canOpen=()=>ready&&!document.hidden&&!updateLocked()&&!top()&&['home','me','banks','wrong','stats'].includes(state.route);
function inbox(b){
  if(!canOpen())return;
  const ctx=sheet('公告中心',`<div class="ann-head"><button data-act="readAllNotices">全部已读</button><button data-act="reloadNotices">${icon('refresh',16)} 刷新</button></div>
    <div class="ann-list">${listHTML()}</div>
    <section class="ann-options">${toggle('noticeHome','首页提醒','仅展示未读公告，答题时不弹窗。')}${native()?toggle('noticeBackground','系统通知','由 Android 定期检查，送达时间取决于系统调度。'):''}</section>`);
  const list=$('.ann-list',ctx.el);
  list.addEventListener('toggle',e=>{
    const node=e.target;if(!node.open)return;
    const item=feed.find(x=>key(x)===node.dataset.key);
    if(item&&!seen.has(key(item))){
      read([item]);$('em',node)?.remove();
      const mark=$('[data-act=readAllNotices]',ctx.el);if(mark)mark.disabled=!unread().length;
    }
  },true);
  const chosen=b?.dataset?.notice;
  if(chosen){const e=Array.from(list.querySelectorAll('details')).find(n=>n.dataset.id===chosen);if(e){e.open=true;e.scrollIntoView({block:'nearest'})}}
  $('[data-act=readAllNotices]',ctx.el).disabled=!unread().length;
  syncSettings();ctx.done.then(draw);
  if(!loaded||unavailable)refresh();
}
function launchPending(){
  if(!openWhenSafe||!canOpen())return;
  openWhenSafe=false;inbox();
}
function stop(){clearTimeout(timer);if(running){running.abort();running=null}}
function plan(n){clearTimeout(timer);if(!document.hidden&&!updateLocked()&&ready)timer=setTimeout(fetchNews,n*1000)}
async function fetchNews(){
  if(document.hidden||updateLocked()||running||!ready)return;
  const ctl=new AbortController();running=ctl;
  let delay=2;
  try{
    const data=await api('announcements'+(cursor?'?after='+cursor:''),undefined,'GET',ctl.signal);
    if(ctl!==running||updateLocked())return;
    unavailable=false;retry=4;
    if(data.quiet){delay=data.retry}
    else{
      const changed=cursor!==data.cursor;
      offset=data.server_time-Math.floor(Date.now()/1000);feed=data.items;cursor=data.cursor;loaded=true;
      if(changed){draw();planExpiry()}
    }
  }catch(e){
    if(ctl!==running||e.name==='AbortError')return;
    unavailable=true;delay=retry;retry=Math.min(180,retry*2);draw();
  }finally{if(running===ctl){running=null;plan(delay);launchPending()}}
}
function refresh(){stop();cursor='';retry=4;void fetchNews()}
actions({
  publicNotices:inbox,
  dismissNotice:b=>{const m=current().find(x=>String(x.id)===b.dataset.notice);if(m)read([m]);draw()},
  readAllNotices:()=>{read(current());draw();toast('已全部标为已读')},
  reloadNotices:()=>{refresh();toast('正在刷新公告')},
  noticeHome:()=>{save('inboxAlert',enabled()?'off':'on');syncSettings()},
  noticeBackground:()=>window.TssUI?.setNoticeJob?.(!window.TssUI?.noticeJobEnabled?.())
});
window.tssOpenNotices=()=>{openWhenSafe=true;launchPending()};
window.tssNoticeJobChanged=message=>{syncSettings();if(message)toast(message)};
window.addEventListener('tsview',()=>{draw();launchPending()});
window.addEventListener('tsbeforelock',()=>{ready=false;clearTimeout(expiry);stop()});
document.addEventListener('visibilitychange',()=>{if(document.hidden)stop();else{draw();launchPending();plan(.4)}});
window.addEventListener('online',()=>{if(ready)refresh()});
export function bootNotices(){if(ready||updateLocked())return;ready=true;draw();plan(.35);launchPending()}
