import { $, $$, actions, api, btn, chips, dismiss, empty, esc, icon, loading, mark, meter, number, refresh, sheet, state, toast, top, types } from './kit.js';
import { haptic } from './motion.js';

const tabs=[['updates','题库更新'],['restore','换机恢复'],['backups','自动备份']];
const path='cloud/bank-updates';
const positive=n=>Number.isSafeInteger(n)&&n>0;
const request=(action,fields={},signal)=>api(path,{action,...fields},'POST',signal);
let account=null,panel=null,booted=false;

// 只在当前登录期间缓存状态。切换设备或账号后，正在等待的旧请求不能再触发后续操作。
function identity(){
  const c=state.cloud;
  return c?.username&&c.has_token&&c.base_url===c.default_url&&positive(c.device_id)&&
    positive(c.account_id)&&state.profile===c.account_id&&!$('#mandatoryUpdate')?`${c.account_id}:${c.device_id}`:'';
}
const live=a=>!!a&&a===account&&a.key===identity();
const showing=p=>!!p&&p===panel&&live(p.account)&&p.ctx.mask.isConnected;
const active=()=>!document.hidden&&navigator.onLine!==false;
function resetAccount(){
  clearTimeout(account?.timer);
  account?.read?.abort();
  if(panel){
    panel.preview?.abort();
    panel.ctx.el.replaceChildren();
    if(top()===panel.ctx)dismiss(undefined,true);
    panel=null;
  }
  account=null;
}
function selectAccount(){
  const key=identity();
  if(key===(account?.key||''))return;
  resetAccount();
  account=key?{key,id:state.profile,checked:0,pendingAt:0,problems:new Map()}:null;
  paintEntries();
  schedule(850);
}

function counts(){
  const status=live(account)?account.data:null;
  return status?[status.updates.length,status.restore.length,status.backups.filter(x=>x.enabled).length]:[0,0,0];
}
const badgeHint=(n,i)=>n?[`${n} 个新版`,`${n} 个待恢复`,`${n} 个已开启`][i]:'';
function entryContent(){
  const values=counts();
  return tabs.map(([tab,label],i)=>{
    const badge=values[i];
    return `<button data-act="openBankUpdates" data-tab="${tab}">
      <span class="bu-symbol">${icon(['refresh','download','cloud'][i],21)}<b aria-hidden="true" ${badge?'':'hidden'}>${badge>99?'99+':badge}</b></span>
      <span>${label}</span><span class="bu-assist">${badgeHint(badge,i)}</span></button>`;
  }).join('');
}
export function bankTools(){
  return `<div class="surface bu-tools" data-bank-tools ${identity()?'':'hidden'}>${entryContent()}</div>`;
}
function noticeText(){
  const d=live(account)?account.data:null;
  if(d?.updates.length)return `${number(d.updates.length)} 个题库有更新`;
  if(d?.matches.length)return `${number(d.matches.length)} 个旧题库可关联`;
  return '';
}
export function bankNotice(){
  const text=noticeText();
  return `<button class="bu-notice" data-act="openBankUpdates" data-tab="updates" data-bank-notice ${text?'':'hidden'}>
    ${icon('refresh',18)}<span>${esc(text)}</span>查看${icon('next',15)}</button>`;
}
function paintEntries(){
  const values=counts();
  for(const el of $$('[data-bank-tools]')){
    el.hidden=!live(account);
    $$('button',el).forEach((button,i)=>{
      const badge=$('b',button),n=values[i];
      badge.hidden=!n;
      badge.textContent=n>99?'99+':String(n);
      $('.bu-assist',button).textContent=badgeHint(n,i);
    });
  }
  for(const el of $$('[data-bank-notice]')){
    const text=noticeText();
    el.hidden=!text;
    $('span',el).textContent=text;
  }
}
export function mountBankTools(){
  selectAccount();
  paintEntries();
  schedule(350,30000);
}

async function check(a,age=0){
  if(!live(a)||a.writing)return;
  if(a.read)return a.read.task;
  if(!a.error&&a.data&&Date.now()-a.checked<age)return;
  const reader=a.read=new AbortController();
  reader.task=(async()=>{
    try{
      const data=await request('status',{},reader.signal);
      if(!live(a)||reader.signal.aborted)return;
      if(data?.account_id!==a.id||!['updates','restore','backups'].every(k=>Array.isArray(data[k])))
        throw Error('未能读取题库信息，请重新检查。');
      a.data={...data,matches:Array.isArray(data.matches)?data.matches:[],retained:Array.isArray(data.retained)?data.retained:[]};
      a.error='';
      a.checked=Date.now();
      paintEntries();
    }catch(e){
      if(live(a)&&!reader.signal.aborted)a.error=e.message;
    }finally{
      if(a.read===reader){
        a.read=null;
        if(panel?.stage==='list')drawList(panel);
      }
    }
  })();
  if(panel?.stage==='list')drawList(panel);
  return reader.task;
}

async function write(a,action,fields){
  if(!live(a))throw Error('当前账号已切换');
  const data=await request(action,{...fields,account_id:a.id});
  if(data?.ok!==true)throw Error('操作未完成，请重新检查题库。');
  return data;
}

// 本机接口只返回用户逐库授权、且当前需要备份的 ID。自动任务不打开任何提示或弹窗。
async function backupPending(a){
  if(!live(a)||a.writing||a.pending||panel||!active()||state.session||Date.now()-a.pendingAt<60000)return;
  a.pending=true;
  a.pendingAt=Date.now();
  try{
    const data=await request('pending');
    if(data?.account_id!==a.id||!Array.isArray(data.pending))return;
    for(const id of new Set(data.pending.filter(positive))){
      if(!live(a)||panel||a.writing||!active()||state.session)break;
      a.read?.abort();a.read=null;
      a.writing=true;
      try{
        await write(a,'backup',{bank_id:id});
        a.problems.delete(id);
      }catch(e){
        a.problems.set(id,e.message);
      }finally{
        a.writing=false;
        a.checked=0;
      }
    }
  }catch{/* 本机服务尚未就绪时，等下一次前台事件再试。 */}
  finally{a.pending=false;}
}
function schedule(delay=600,age=300000){
  const a=account;
  if(!live(a)||!active())return;
  a.age=Math.min(a.age??age,age);
  clearTimeout(a.timer);
  a.timer=setTimeout(async()=>{
    const maxAge=a.age;
    a.age=null;
    if(!live(a)||!active()||a.writing)return;
    await backupPending(a);
    if(live(a)&&active())check(a,maxAge);
  },delay);
}
export function bootBankUpdates(){
  if(booted)return;
  booted=true;
  window.addEventListener('tsidentity',()=>queueMicrotask(selectAccount));
  window.addEventListener('tsbeforelock',()=>{resetAccount();paintEntries();});
  window.addEventListener('online',()=>schedule(500,30000));
  window.addEventListener('focus',()=>schedule());
  document.addEventListener('visibilitychange',()=>document.hidden?clearTimeout(account?.timer):schedule());
  window.addEventListener('tsview',({detail})=>{selectAccount();if(['me','cloud','home','banks'].includes(detail))schedule(400,60000);});
  const changed=({detail}={})=>{
    if(!live(account))return;
    account.checked=0;
    if(!String(detail||'').startsWith('cloud/'))account.pendingAt=0;
    schedule(1300,15000);
  };
  window.addEventListener('tslearn',event=>{
    // 答题期间收藏和笔记也会通知学习同步，无需因此重新查询云端题库。
    if(event.detail?.startsWith('questions/')&&!state.session){
      if(account)account.pendingAt=0;
      schedule(1500);
    }else if(/^(import\/|share\/.*import|cloud\/(plaza\/)?download)/.test(event.detail))changed(event);
  });
  window.addEventListener('tsbankschanged',changed);
  window.addEventListener('tsbankrevision',()=>changed({detail:'cloud/revision'}));
  selectAccount();
}

const action=(op,label,ico='',cls='soft mini',attrs='')=>btn('bankManage',label,ico,cls,`data-op="${op}" ${attrs}`);
const note=(text,tone='')=>text?`<p class="bu-note ${tone}">${esc(text)}</p>`:'';
const group=(label,body)=>body?`<section class="bu-group"><h3>${esc(label)}</h3><div class="bu-card">${body}</div></section>`:'';
const byline=(title,sub)=>`<div class="bu-copy"><strong>${esc(title)}</strong><small>${esc(sub)}</small></div>`;
const source=b=>b.source==='plaza'?'题库广场':'我的云端';
function date(ts){
  if(!ts)return '';
  const d=new Date(ts*1000);
  if(!Number.isFinite(d.getTime()))return '';
  const pad=n=>String(n).padStart(2,'0');
  return `${d.getFullYear()!==new Date().getFullYear()?d.getFullYear()+' 年 ':''}${d.getMonth()+1} 月 ${d.getDate()} 日 ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
function size(bytes){
  if(!bytes)return '';
  return bytes<1048576?`${number(Math.ceil(bytes/1024))} KB`:`${(bytes/1048576).toFixed(1)} MB`;
}
function row(b,parts,control,status=''){
  return `<div class="bu-item"><div class="bu-line">${byline(b.name,parts.filter(Boolean).join(' · '))}${control}</div>${status}</div>`;
}
function updateList(data){
  const updates=data.updates.map((b,i)=>row(b,[source(b),`${number(b.count)} 题`,`第 ${b.revision} 版至第 ${b.latest} 版`],
    action('preview','查看变化','','soft mini',`data-index="${i}"`),note(b.blocked,'warn'))).join('');
  const matches=data.matches.map((b,i)=>row(b,[source(b),`${number(b.count)} 题`,`云端第 ${b.revision} 版`],
    action('link','关联','','subtle mini',`data-index="${i}"`))).join('');
  const retained=data.retained.map((b,i)=>row(b,[`本机保留 ${number(b.retained_count)} 题`],
    action('retained','查看题目','','soft mini',`data-index="${i}"`))).join('');
  return group(`${number(data.updates.length)} 个题库有新版`,updates)+
    group('更新后待处理',retained)+
    (!updates&&!matches&&!retained&&!data.unavailable?empty('verified','暂无新版本','已关联的题库有新版时，会在这里提醒你。'):'')+
    group('关联旧版题库',matches)+
    (matches?note('这些本机题库与已知版本一致。关联后可检查新版，原题和学习记录保留。'):'')+
    (data.unavailable?note(`有 ${number(data.unavailable)} 个题库暂时无法检查。本机副本仍可使用。`,'warn'):'');
}
function restoreList(data){
  const list=data.restore;
  if(!list.length)return empty('download','没有待恢复的题库','云端已有、本机还没有的题库会出现在这里。');
  const total=list.reduce((n,b)=>n+(Number(b.size)||0),0);
  const intro=`<div class="bu-line bu-overview">${byline(`${number(list.length)} 个题库待恢复`,
    [`${number(list.reduce((n,b)=>n+b.count,0))} 题`,size(total)].filter(Boolean).join(' · '))}
    ${list.length>1?action('all','全部恢复','download','primary mini'):''}</div>`;
  return intro+note('只补回这台设备缺少的题库。学习记录按你的同步设置处理。')+
    group('来自我的云端',list.map((b,i)=>row(b,[b.published?'已公开':'私有',`${number(b.count)} 题`,size(b.size),date(b.updated_at)],
      action('restore','恢复','','soft mini',`data-index="${i}"`))).join(''));
}
function backupList(a,target){
  const list=a.data.backups;
  if(!list.length)return empty('cloud','还没有可备份的题库','本机创建、导入或从自己云端恢复的题库可以开启自动备份。');
  const groups=['','',''];
  list.forEach((b,i)=>{
    const fail=b.enabled&&a.problems.get(b.bank_id);
    const hint=b.blocked||fail;
    const label=b.enabled?(hint?'已暂停':b.dirty?'等待备份':'已备份'):b.remote_id?'已关联云端':'仅在本机';
    const recent=b.last_backup?`上次备份于 ${date(b.last_backup)}`:'';
    const toggle=`<button class="switch" role="switch" aria-label="${esc(b.name)} 自动备份" aria-checked="${!!b.enabled}"
      data-act="bankManage" data-op="toggle" data-index="${i}" ${b.blocked&&!b.enabled?'disabled':''}></button>`;
    const retry=b.enabled&&!b.blocked&&(b.dirty||fail)?action('backup',fail?'重试':'立即备份','','plain',`data-index="${i}"`):'';
    const tail=hint||retry?`<div class="bu-line">${note(hint,'warn')}${retry}</div>`:'';
    groups[b.bank_id===target?2:b.enabled?0:1]+=row(b,[`${number(b.count)} 题`,label,recent],toggle,tail);
  });
  return note('仅备份你在这台设备上开启的题库。备份仅自己可见，不会发布到广场。')+
    group('当前题库',groups[2])+group('已开启',groups[0])+group('未开启',groups[1]);
}
function drawList(p){
  if(!showing(p)||p.stage!=='list')return;
  const a=p.account, data=a.data;
  const progress=a.read||a.writing;
  const status=a.writing?'正在备份…':a.read?'正在检查…':a.error?(data?'上次检查未完成':'暂时无法连接'):a.checked?'已检查 · '+date(Math.floor(a.checked/1000)):'';
  const content=data?(p.tab==='restore'?restoreList(data):p.tab==='backups'?backupList(a,p.target):updateList(data)):'';
  const before=document.activeElement;
  const position=p.body.scrollTop;
  p.content.innerHTML=`<div class="bu-line bu-check"><span role="status">${esc(status)}</span>
    ${action('refresh',a.error?'重试':'重新检查','refresh','plain',progress?'disabled':'')}</div>
    ${note(a.error,'warn')}${content||(!a.error?loading('正在读取题库…'):'')}`;
  if(a.writing)for(const b of $$('button',p.content))b.disabled=true;
  p.body.scrollTop=p.position??position;
  p.position=null;
  if(before?.dataset.op&&!before.isConnected)
    $$('button',p.content).find(el=>el.dataset.op===before.dataset.op&&el.dataset.index===before.dataset.index)?.focus({preventScroll:true});
}
function setStage(p,stage){
  if(p.stage===stage)return;
  p.stage=stage;
  const reviewing=stage==='impact';
  const title=reviewing?'逐题对照':'题库管理';
  p.ctx.el.classList.toggle('bu-comparing',reviewing);
  p.ctx.el.setAttribute('aria-label',title);
  const head=$('.sheet-head',p.ctx.el);
  $('h2',head).textContent=title;
  if(reviewing)head.insertAdjacentHTML('afterbegin',`<button class="round bu-list" aria-label="返回题库更新" data-act="bankManage" data-op="list">${icon('back')}</button>`);
  else $('.bu-list',head)?.remove();
}
function listView(p){
  if(!showing(p))return;
  p.footer?.remove();
  p.preview?.abort();
  p.review=null;
  setStage(p,'list');
  p.body.innerHTML=chips('bankManage',tabs,p.tab,'data-op="tab"','segments')+'<div class="bu-content"></div>';
  p.content=$('.bu-content',p.body);
  drawList(p);
}
function detail(p,title,html,options={}){
  if(!showing(p))return;
  if(p.stage==='list')p.position=p.body.scrollTop;
  setStage(p,options.stage||'detail');
  p.body.innerHTML=`${options.busy||p.stage==='impact'?'':action('list',tabs.find(([tab])=>tab===p.tab)[1],'back','plain bu-back')}
    <div class="bu-page"><h3 role="status">${esc(title)}</h3>${html}</div>`;
  // 操作栏留在安全区上方，长题干、对比说明和失败项在上方独立滚动。
  p.footer?.remove();
  const controls=$('.bu-page > .bu-actions, .bu-page > .btn.full',p.body);
  if(controls){
    const foot=p.footer=document.createElement('div');
    foot.className='sheet-foot';
    if(controls.classList.contains('bu-actions')){
      foot.append(...controls.children);
      controls.remove();
    }else foot.append(controls);
    p.ctx.el.append(foot);
  }
  p.body.scrollTop=0;
  p.ctx.el.focus({preventScroll:true});
}
function result(p,title,html,op='',label=''){
  detail(p,title,html+`<div class="bu-actions">${action('list','返回列表','','subtle')}${op?action(op,label,'','primary'):action('close','完成','','primary')}</div>`,{stage:'result',busy:true});
}

function summaryCounts(data){
  const items=[['修改',data.changed],['新增',data.added],['本机保留',data.retained],['未变',data.unchanged]];
  return `<div class="bu-stats">${items.filter(([,v])=>v!=null).map(([label,value])=>
    `<div><strong>${number(value)}</strong><small>${label}</small></div>`).join('')}</div>`;
}

// 限定展示题库内容。学习数据只取标记，不把个人笔记或作答内容放进对照视图。
const fields=[['answer','答案'],['stem','题干与材料'],['passage','原文'],['options','选项'],['explanation','解析'],
  ['qtype','题型'],['chapter','章节'],['knowledge','知识点'],['difficulty','难度'],['tags','标签'],['source','来源']];
const markers=[['note','有笔记'],['bookmarked','已收藏'],['wrong','错题'],['flagged','存疑'],['practiced','已练']];
const filters=[['all','全部','total'],['mine','影响我','affected'],['pending','待处理','pending']];
const kinds={changed:'修改',added:'新增',retained:'本机保留',conflict:'冲突'};
function questionValue(q,key){
  const value=q?.[key];
  if(key==='options')return Array.isArray(value)?value.map(o=>`${o.key}  ${o.text}`).join('\n'):'';
  if(key==='qtype'&&typeof types[value]==='string')return types[value];
  return String(value??'');
}
function differences(item){
  return fields.map(([key,label])=>{
    const before=questionValue(item.before,key),after=questionValue(item.after,key);
    return {label,before,after,changed:before!==after};
  }).filter(f=>f.before||f.after);
}
function highlight(a,b){
  // 线性比较共同前后缀，整篇材料只突出中间改动，不逐字建 DOM。
  let start=0,end=0;
  const n=Math.min(a.length,b.length);
  while(start<n&&a[start]===b[start])start++;
  while(end<n-start&&a[a.length-end-1]===b[b.length-end-1])end++;
  const cut=(s,i)=>i>0&&i<s.length&&/[\uDC00-\uDFFF]/.test(s[i]);
  if(cut(a,start)||cut(b,start))start--;
  if(cut(a,a.length-end)||cut(b,b.length-end))end--;
  const part=s=>{
    if(!s)return '<em>未填写</em>';
    const stop=s.length-end;
    return esc(s.slice(0,start))+(stop>start?`<mark>${esc(s.slice(start,stop))}</mark>`:'')+esc(s.slice(stop));
  };
  return `<div class="bu-pair"><p><small>原来</small>${part(a)}</p><p><small>新版</small>${part(b)}</p></div>`;
}
function compareFields(item,values){
  const paired=item.before&&item.after;
  const same=[],changed=[];
  for(const {label,before,after,changed:diff} of values){
    const content=paired&&diff?highlight(before,after):`<p>${esc(after||before)}</p>`;
    (diff?changed:same).push(`<div class="bu-field"><h4>${label}</h4>${content}</div>`);
  }
  const extra=same.length&&changed.length?`<details class="bu-same"><summary>查看未改动的内容 ${icon('down',16)}</summary>${same.join('')}</details>`:same.join('');
  return note(item.reason,item.pending?'warn':'')+changed.join('')+extra;
}
function changeCard(item,values,i){
  const {index,old_index,kind}=item;
  const q=item.after||item.before||{},stem=String(q.stem||''),at=stem.lastIndexOf('【问题】');
  const title=(at<0?stem:stem.slice(at+4)).trim().slice(0,180);
  const no=positive(index)?`第 ${number(index)} 题`:'';
  const old=positive(old_index)&&old_index!==index?`原第 ${number(old_index)} 题`:'';
  const marks=markers.filter(([k])=>item[k]===true).map(([,label])=>`<span>${label}</span>`).join('');
  const labels=item.before&&item.after?values.filter(f=>f.changed).map(f=>f.label):[];
  const hint=labels.length?labels.slice(0,3).join('、')+(labels.length>3?`等 ${labels.length} 项`:'')+'有变化':questionValue(q,'qtype');
  return `<details class="bu-question" data-row="${i}">
    <summary><span class="bu-kind"><b>${kinds[kind]}</b>${[no,old].filter(Boolean).join(' · ')}${icon('down',17)}</span>
      <strong>${esc(title||q.chapter||'查看题目')}</strong><small>${esc(hint)}</small>
      ${marks||item.pending?`<span class="bu-marks">${item.pending?'<b>待处理</b>':''}${marks}</span>`:''}</summary></details>`;
}
function validPage(data,offset,id){
  return data&&['total','affected','pending','matched'].every(k=>Number.isSafeInteger(data[k])&&data[k]>=0)&&
    data.offset===offset&&Array.isArray(data.items)&&data.items.length<=12&&
    data.items.every(t=>typeof kinds[t?.kind]==='string')&&
    (data.next==null||positive(data.next)&&data.next>offset&&data.next<data.matched)&&
    (!id||data.impact_id===id);
}
function comparePanel(p,{loadingPage=false,error='',first=false}={}){
  const {page,changes,blocked,filter,history}=p.review,b=p.item;
  const title=changes?`${source(b)} · 第 ${b.revision} 版更新至第 ${b.latest} 版`:'更新后待处理';
  const header=changes?summaryCounts(changes)+note('学习记录会保留，移除的题仍可在本机练习。')+note(blocked,'warn'):
    note('以下题目已从新版移除，保留在本机，可以继续练习。');
  const tabs=page?`<div class="bu-filters" role="group" aria-label="筛选题目">${filters.map(([id,label,key])=>
    `<button data-act="bankManage" data-op="filter" data-value="${id}" aria-pressed="${filter===id}">${label}<small>${number(page[key])}</small></button>`).join('')}</div>`:'';
  let body,values;
  if(loadingPage)body=loading('正在读取题目…');
  else if(error)body=note(error,'warn')+action('retry-page','重试','','subtle full');
  else if(!page.items.length)body=note(filter==='mine'?'这次没有影响你的题目。':filter==='pending'?'暂无待处理题目。':'暂无题目变化。');
  else{
    values=page.items.map(differences);
    const range=`${number(page.offset+1)} 至 ${number(page.offset+page.items.length)} 题，共 ${number(page.matched)} 题`;
    body=`<div class="bu-order"><span role="status">${range}</span><small>优先显示有笔记、收藏或答错过的题目</small></div>`+
      page.items.map((item,i)=>changeCard(item,values[i],i)).join('')+
      (history.length||page.next!=null?`<div class="bu-pages">${action('prev','上一页','','subtle',history.length?'':'disabled')}${action('next','下一页','','soft',page.next!=null?'':'disabled')}</div>`:'');
  }
  const controls=changes&&!blocked?action('apply','确认更新','','primary full',error||loadingPage?'disabled':''):'';
  detail(p,b.name,note(title)+header+`<div class="bu-review">${tabs}${body}</div>`+controls,{stage:'impact'});
  const root=$('.bu-review',p.body);
  if(!first)p.body.scrollTop+=root.getBoundingClientRect().top-p.body.getBoundingClientRect().top;
  // 只展开用户正在查看的题目，大段阅读材料无需在列表里反复创建。
  $$('.bu-question',root).forEach((card,i)=>{
    card.ontoggle=()=>{
      if(!card.open)return;
      card.ontoggle=null;
      card.insertAdjacentHTML('beforeend',compareFields(page.items[i],values[i]));
    };
  });
}
async function loadPage(p,filter,offset,history){
  const r=p.review,b=p.item,first=!r.page;
  p.preview?.abort();
  const controller=p.preview=new AbortController();
  const fields={account_id:p.account.id,bank_id:b.bank_id,filter,offset};
  if(r.changes)Object.assign(fields,{revision:b.latest,impact_id:r.id});
  Object.assign(r,{filter,history,offset,busy:true,error:''});
  comparePanel(p,{first,loadingPage:true});
  const current=()=>showing(p)&&p.review===r&&!controller.signal.aborted;
  try{
    const page=await request(r.changes?'impact':'retained',fields,controller.signal);
    if(!current())return;
    if(!validPage(page,offset,r.id))throw Error('题目清单已变化，请返回列表重新检查。');
    r.page=page;
  }catch(e){
    if(!current())return;
    r.error=e.message||'读取失败，请重试。';
  }
  if(current()){r.busy=false;comparePanel(p,{first,error:r.error});}
}
function retained(p,b){
  p.item=b;p.review={};
  return loadPage(p,'all',0,[]);
}
async function preview(p,b){
  p.review=null;
  p.item=b;
  const controller=p.preview=new AbortController();
  detail(p,b.name,loading('正在对比题目…'));
  try{
    const changes=await request('preview',{account_id:p.account.id,bank_id:b.bank_id,revision:b.latest},controller.signal);
    if(!showing(p)||controller.signal.aborted)return;
    if(changes?.revision!==b.latest||(!changes.impact&&!Array.isArray(changes.examples)))throw Error('版本已发生变化，请返回列表重新检查。');
    const reason=changes.blocked||b.blocked;
    const blocked=changes.conflicts?`有 ${number(changes.conflicts)} 道题存在冲突。${reason||'已暂停更新。'}`:reason;
    if(changes.impact){
      const {impact:page,...counts}=changes,id=page.impact_id;
      if(!validPage(page,0)||typeof id!=='string'||!id)throw Error('无法确认本次对照的版本，请返回列表重新检查。');
      p.review={page,changes:counts,id,filter:'all',offset:0,history:[],blocked};
      return comparePanel(p,{first:true});
    }
    const examples=changes.examples.map(x=>`<div class="bu-example">
      <strong>第 ${number(x.index)} 题</strong><p>${esc(x.stem)}</p>
      <p><span>原来</span>${esc(x.before)}</p><p><span>新版</span>${esc(x.after)}</p></div>`).join('');
    detail(p,b.name,note(`${source(b)} · 第 ${b.revision} 版更新至第 ${b.latest} 版`)+summaryCounts(changes)+
      note('保留学习记录，新版移除的题目仍可在本机练习。')+note(blocked,'warn')+group('变化示例',examples)+
      (blocked?action('list','返回列表','','subtle full'):action('apply','确认更新','','primary full')),{stage:blocked?'detail':'apply'});
  }catch(e){
    if(!controller.signal.aborted)result(p,'无法查看变化',note(e.message,'warn'),'retry-preview','重试');
  }
}
function confirm(p,b,link){
  p.item=b;
  const copy=link?
    `已核对本机 ${number(b.count)} 道题的内容与来源。关联「${source(b)}」后可检查新版，本机题目保持不变。`:
    `将这 ${number(b.count)} 道题的题干、选项、答案和解析等题库内容上传到当前账号的私有云端。不含学习记录和个人笔记。`;
  detail(p,b.name,note(copy)+
    (link?'':note('仅在这台设备生效。开启后立即备份，后续有修改时自动备份。已发布或存在版本冲突时暂停，不会直接覆盖。'))+
    `<div class="bu-actions">${action('list','取消','','subtle')}${link?action('connect','确认关联','','primary'):action('enable','开启并备份','','primary')}</div>`,
    {stage:link?'link':'enable'});
}

function reloadPage(p){
  if(live(p.account)&&!top()&&!state.session&&state.route===p.route&&
    !document.activeElement?.matches('textarea,input,select,[contenteditable]'))refresh(false);
}
async function perform(p,title,fn){
  const a=p.account;
  if(!showing(p)||a.writing)return;
  a.writing=true;
  a.read?.abort();a.read=null;
  detail(p,title,loading('正在处理…'),{busy:true,stage:'busy'});
  try{
    await fn(a);
  }catch(e){
    if(showing(p))result(p,'未能完成操作',note(e.message,'warn'));
  }finally{
    a.writing=false;
    if(live(a)){
      a.checked=0;
      if(p.learn){
        p.learn=false;
        window.dispatchEvent(new CustomEvent('tslearn',{detail:'cloud/download'}));
      }
      if(!document.hidden)check(a);
      if(!showing(p)&&p.changed)reloadPage(p);
    }
  }
}
async function apply(p){
  const b=p.item,id=p.review?.id;
  await perform(p,'正在更新题库',async a=>{
    const data=await write(a,'apply',{bank_id:b.bank_id,revision:b.latest,...(id?{impact_id:id}:{})});
    p.changed=p.learn=true;
    if(showing(p)){
      haptic('confirm');
      const kept=id&&data.retained?action('view-retained','查看保留题','','soft'):'';
      result(p,'题库已更新',note(b.name)+summaryCounts(data)+kept);
    }
  });
}
async function link(p){
  const {bank_id,remote_id,revision}=p.item;
  await perform(p,'正在关联题库',async a=>{
    await write(a,'link',{bank_id,remote_id,revision});
    p.changed=p.learn=true;
    if(showing(p))result(p,'已关联旧版题库',note('有新版时会提醒你查看变化。'));
  });
}
async function backup(p,b,op){
  await perform(p,op==='disable'?'正在关闭自动备份':'正在备份题库',async a=>{
    const bank_id=b.bank_id;
    if(op!=='backup'){
      await write(a,'auto',{bank_id,enabled:op==='enable'});
      a.problems.delete(bank_id);
      if(op==='disable'){
        if(showing(p))result(p,'已关闭自动备份',note('已保存的云端题库仍会保留。'));
        return;
      }
    }
    try{
      const data=await write(a,'backup',{bank_id});
      p.changed=true;
      a.problems.delete(bank_id);
      if(showing(p))result(p,data.skipped?'已是最新备份':'已备份到私有云端',note(b.name));
    }catch(e){
      a.problems.set(bank_id,e.message);
      if(showing(p))result(p,op==='enable'?'已开启，首次备份未完成':'备份未完成',note(e.message,'warn'),'retry-backup','重试');
    }
  });
}
async function restore(p,list){
  if(!list.length)return;
  await perform(p,'正在恢复题库',async a=>{
    const errors=[];
    let done=0,skipped=0,count=0;
    p.stop=false;
    for(const [i,b] of list.entries()){
      if(!showing(p)||p.stop||document.hidden)break;
      detail(p,`正在恢复 ${i+1} / ${list.length}`,note(b.name)+meter(i*100/list.length)+
        (i+1<list.length?action('stop','完成当前后停止','','subtle full'):''),
        {busy:true,stage:'busy'});
      try{
        const result=await write(a,'restore',{remote_id:b.remote_id,revision:b.revision});
        if(result.skipped)skipped++;
        else{done++;count+=result.imported||0;p.learn=p.changed=true;}
      }catch(e){errors.push({bank:b,message:e.message});}
    }
    if(!showing(p))return;
    const remain=list.length-done-skipped-errors.length;
    const report=[`已恢复 ${number(done)} 个题库，共 ${number(count)} 题`,skipped?`已跳过 ${number(skipped)} 个重复题库`:'',
      remain?`${number(remain)} 个尚未恢复`:''].filter(Boolean).join('。');
    const failed=errors.map(x=>`<div class="bu-item">${byline(x.bank.name,x.message)}</div>`).join('');
    p.failed=errors.map(x=>x.bank);
    result(p,remain?'已停止恢复':errors.length?'部分题库未恢复':'恢复完成',note(report+'。')+
      group(`${number(errors.length)} 个恢复失败`,failed),errors.length?'retry-restore':'','重试失败项');
  });
}

function manage(el){
  const p=panel;
  if(!showing(p)||!p.ctx.el.contains(el)||top()!==p.ctx)return;
  const {op,value,index}=el.dataset,a=p.account,data=a.data;
  if(op==='stop'){p.stop=true;el.disabled=true;el.textContent='正在完成当前题库…';return;}
  if(op==='list')return listView(p);
  if(op==='close')return dismiss();
  if(op==='tab'){
    if(p.tab===value)return;
    mark(el);
    p.tab=value;p.position=0;p.target=0;
    return drawList(p);
  }
  if(a.writing)return;
  if(op==='refresh')return check(a);
  if(!data)return;
  if(p.stage==='impact'){
    const r=p.review;
    if(op==='filter'&&filters.some(([id])=>id===value)&&value!==r.filter)return loadPage(p,value,0,[]);
    if(r.busy)return;
    if(op==='retry-page')return loadPage(p,r.filter,r.offset,r.history);
    if(r.error||!r.page)return;
    if(op==='prev'&&r.history.length)return loadPage(p,r.filter,r.history[r.history.length-1],r.history.slice(0,-1));
    if(op==='next'&&r.page.next!=null)return loadPage(p,r.filter,r.page.next,[...r.history,r.offset]);
    if(op==='apply'&&r.changes&&!r.blocked)return apply(p);
    return;
  }
  if(p.stage==='apply'&&op==='apply')return apply(p);
  if(p.stage==='link'&&op==='connect')return link(p);
  if(p.stage==='enable'&&op==='enable')return backup(p,p.item,'enable');
  if(p.stage==='result'){
    if(op==='view-retained')return retained(p,p.item);
    if(op==='retry-preview')return preview(p,p.item);
    if(op==='retry-restore')return restore(p,p.failed);
    if(op==='retry-backup')return backup(p,p.item,'backup');
  }
  if(p.stage!=='list')return;
  if(op==='retained')return retained(p,data.retained[index]);
  if(op==='preview')return preview(p,data.updates[index]);
  if(op==='link')return confirm(p,data.matches[index],true);
  if(op==='restore'||op==='all')return restore(p,op==='all'?data.restore:[data.restore[index]]);
  const b=data.backups[index];
  if(op==='toggle'&&b.enabled)return backup(p,b,'disable');
  if(op==='toggle'&&!b.blocked)return confirm(p,b,false);
  if(op==='backup'&&b.enabled&&!b.blocked){p.item=b;return backup(p,b,'backup');}
}
export async function openBankUpdates(tab='updates',bankId=0){
  selectAccount();
  if(!live(account))return toast('请先登录题刷刷账号。');
  if(panel)return;
  if(tab==='backup')tab='backups';
  if(!tabs.some(([key])=>key===tab))tab='updates';
  const ctx=sheet('题库管理','',{cls:'bu-sheet'});
  const p=panel={ctx,body:$('.sheet-body',ctx.el),account,tab,route:state.route,target:Number(bankId)};
  ctx.done.then(()=>{
    p.stop=true;
    p.preview?.abort();
    if(panel===p)panel=null;
    if(p.changed&&!p.account.writing)reloadPage(p);
  });
  listView(p);
  await check(p.account,15000);
  if(!showing(p)||p.stage!=='list'||!p.target||tab!==p.tab)return;
  const b=p.account.data?.updates.find(x=>x.bank_id===p.target);
  if(b&&tab==='updates')return preview(p,b);
}
actions({
  openBankUpdates:el=>{
    const {tab,bankId}=el.dataset;
    if(bankId&&top()?.el.contains(el))dismiss();
    return openBankUpdates(tab,bankId);
  },
  bankManage:manage
});
