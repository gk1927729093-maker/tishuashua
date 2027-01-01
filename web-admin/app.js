import {icon} from './icons.js';
import {createPanels} from './panels.js';

const $=(q,el=document)=>el.querySelector(q);
const all=(q,el=document)=>[...el.querySelectorAll(q)];
const esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const num=n=>Number(n||0).toLocaleString('zh-CN');
const fmtDate=new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit',hourCycle:'h23',hour:'2-digit',minute:'2-digit'});
const when=(n,short=false)=>{
  if(!n)return '—';
  if(typeof n==='string')return esc(n.slice(short?5:0,16).replaceAll('-','/'));
  const x=fmtDate.format(n*1000);
  return short?x.slice(5):x;
};
const bytes=n=>n>=1048576?((n/1048576).toFixed(1)+' MB'):n>1023?((n/1024).toFixed(1)+' KB'):num(n)+' B';
const role=v=>({owner:'站主',admin:'管理员',user:'普通成员'})[v]||'成员';
const statusLabels={pending:'待使用',used:'已使用',expired:'已过期',revoked:'已撤销',approved:'已修订',rejected:'未采纳',stale:'已失效',user:'普通成员',admin:'管理员',owner:'站主',blocked:'已停用'};
const badge=(k,label)=>`<span class="badge ${esc(k)}">${esc(label||statusLabels[k]||k)}</span>`;
const sym=(name,tone='blue')=>`<span class="symbol ${tone}">${icon(name,21)}</span>`;
const btn=(action,label,ic='',cls='btn',extra='')=>`<button type="button" class="${cls}" data-act="${action}" ${extra}>${ic?icon(ic,17):''}${esc(label)}</button>`;
const ibtn=(action,ic,label,extra='')=>`<button type="button" class="icon-btn" data-act="${action}" title="${esc(label)}" aria-label="${esc(label)}" ${extra}>${icon(ic)}</button>`;
const avatar=(name,id=0)=>`<span class="avatar tint-${Number(id)%5}">${esc([...String(name||'访')][0])}</span>`;
const sections={analytics:'数据分析',operations:'服务器运维',publisher:'发布中心',notices:'公告管理',studio:'题库工作台',overview:'数据概览',members:'成员管理',invites:'邀请管理',banks:'题库广场',corrections:'纠错审核',audit:'操作日志',release:'应用版本'};
const auditLabels={'studio-save':'保存题库草稿','studio-publish':'发布题库','studio-trash':'移入题库回收站','studio-restore':'恢复题库草稿','studio-purge':'清除已回收草稿','studio-revert':'恢复题库修订','studio-withdraw':'撤回题库','notice-save':'保存公告草稿','notice-publish':'发布公告','notice-withdraw':'撤回公告','notice-archive':'归档公告','notice-restore':'恢复公告草稿',publisher:'发布管理',publisher_attempt:'提交发布请求',backup:'创建备份','verify-backup':'校验备份',login:'登录后台',logout:'退出后台',issue:'生成邀请码',revoke:'撤销邀请',block:'停用账号',unblock:'恢复账号',promote:'指定管理员',demote:'移除管理员',reset:'生成重置码','cancel-reset':'撤销重置码',recovered:'通过重置码改密',signout:'退出设备',approve:'修订题目并发布',reject:'未采纳纠错',feature:'置顶题库',unfeature:'取消置顶',unpublish:'下架题库'};
const reportKind={answer:'答案',stem:'题干',options:'选项',explanation:'解析',other:'其他'};
const state={me:null,view:'overview',page:1,filter:'',query:'',id:0,data:null,span:7,series:'value'};
const owner=()=>state.me?.role==='owner';
const wall=$('#stage');
const brand=`<span class="brand"><img src="./orbit.webp" height="42" width="42" alt=""><span>题刷刷<small>管理后台 <span class="desk-version">2.0</span></small></span></span>`;
let theme='auto',requestID=0,loginID=0,idleTimer,sessionChecking=false,alertsTimer;
try{theme=localStorage.getItem('tss.admin.theme')||'auto'}catch{}
const themes=['auto','light','dark'],themeName={auto:'跟随系统',light:'浅色',dark:'深色'};
function applyTheme(){
  if(!themes.includes(theme))theme='auto';
  document.documentElement.dataset.theme=theme==='auto'?(matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light'):theme;
  all('[data-act="theme"]').forEach(el=>{
    el.innerHTML=icon(({auto:'auto',light:'sun',dark:'moon'})[theme]);
    el.title='外观 · '+themeName[theme]+'，切换至'+themeName[themes[(themes.indexOf(theme)+1)%3]];
    el.setAttribute('aria-label',el.title);
  });
}
applyTheme();
matchMedia('(prefers-color-scheme: dark)').addEventListener('change',applyTheme);
function toast(message,error=false){
  const place=$('#confirm[open]')||$('#panel[open]')||$('#toasts');
  all('.toast').forEach(x=>x.remove());
  const t=document.createElement('div');t.className='toast'+(error?' failure':'');
  t.role='status';t.innerHTML=icon(error?'alert':'check',18)+`<span>${esc(message)}</span>`;
  place.append(t);clearTimeout(alertsTimer);alertsTimer=setTimeout(()=>t.remove(),3500);
}
function resetTimer(seconds=1800){
  clearTimeout(idleTimer);
  if(state.me)idleTimer=setTimeout(()=>signedOut('长时间未操作，请重新登录。'),Math.max(1,seconds)*1000);
}
async function api(kind,data={}){
  const me=state.me,headers={'Content-Type':'application/json','X-TSS-Admin':'1'};
  if(me?.csrf)headers['X-CSRF-Token']=me.csrf;
  const control=new AbortController(),timeout=setTimeout(()=>control.abort(),kind.startsWith("studio-")?145000:kind.startsWith("publisher-")?125000:35000);
  let response,reply;
  try{
    response=await fetch('./api/'+kind,{method:'POST',headers,credentials:'same-origin',cache:'no-store',redirect:'error',body:JSON.stringify(data),signal:control.signal});
    try{reply=await response.json()}catch{reply={error:response.status===413?'文件超过网关上限，请拆分后重试。':'网关暂时无法响应，请刷新后检查操作结果。'};if(response.ok)throw new Error()}
  }catch{
    throw new Error('暂时无法连接，请检查网络后刷新。若刚刚提交操作，请先核对结果。');
  }finally{clearTimeout(timeout)}
  if(kind!=='login'&&kind!=='recover'&&me!==state.me)throw new Error('页面登录已变化。');
  if(!response.ok){
    const error=Object.assign(new Error(reply.error||'暂时无法处理请求。'),{status:response.status});
    if(me && response.status===401)signedOut(error.message);
    if(me && response.status===403 && kind!=='session')void checkSession();
    throw error;
  }
  if(me&&kind!=='logout'&&kind!=='session')resetTimer(me.idle);
  return reply;
}
const passwordField=(name,label,placeholder,auto='current-password')=>`<label class="field"><span>${label}</span><span class="entry">${icon('lock',19)}<input required type="password" name="${name}" placeholder="${placeholder}" autocomplete="${auto}" minlength="6" maxlength="128">${ibtn('reveal','eye','显示密码')}</span></label>`;
const pager=(d,action='page')=>d.pages>1?`<div class="pager"><span>共 ${num(d.total)} 条</span><div>${ibtn(action,'left','上一页',`data-to="${d.page-1}" ${d.page<=1?'disabled':''}`)}<strong>${num(d.page)}<i>/</i>${num(d.pages)}</strong>${ibtn(action,'right','下一页',`data-to="${d.page+1}" ${d.page>=d.pages?'disabled':''}`)}</div></div>`:'';
const empty=(name,label,info='')=>`<div class="empty">${sym(name)}<strong>${esc(label)}</strong>${info?`<p>${esc(info)}</p>`:''}</div>`;
const panels=createPanels({$,all,esc,icon,num,role,when,bytes,badge,sym,btn,ibtn,avatar,owner,state,api,toast,passwordField,pager,reportKind,empty,refresh:()=>loadView(true),jump});
// 管理页面按需加载，权限由服务器独立检查。切换账号后销毁所有未提交的界面状态。
const extraViews={
  studio:()=>import('./studio.js').then(m=>m.createStudio),
  notices:()=>import('./notices.js').then(m=>m.createNotices),
  analytics:()=>import('./operations.js').then(m=>m.createAnalytics),
  operations:()=>import('./operations.js').then(m=>m.createOperations),
  publisher:()=>import('./publisher.js').then(m=>m.createPublisher)
};
let pageController=null;
function disposePage(){
  const old=pageController;pageController=null;
  if(old?.dispose)old.dispose();
}
function mayLeave(){return pageController?.canLeave?.()!==false}
function moduleContext(view){
  const me=state.me;
  const current=()=>me===state.me&&state.view===view;
  const guarded=async(...args)=>{
    if(!current())throw Error('当前页面已关闭。');
    const result=await api(...args);
    if(!current())throw Error('页面已切换。请刷新后查看操作结果。');
    return result;
  };
  return {$,all,esc,icon,num,role,when,bytes,badge,sym,btn,ibtn,avatar,owner,state,api:guarded,
    toast,confirm:panels.confirm,passwordField,pager,empty,copy,jump,refresh:()=>current()?loadView(true):undefined};
}
function signedOut(message=''){
  loginID++;requestID++;clearTimeout(idleTimer);disposePage();
  panels.closeAll();document.body.classList.remove('show-nav');
  Object.assign(state,{me:null,data:null,id:0,query:'',filter:'',view:'overview',page:1,series:'value'});
  chartData=null;
  if(location.hash!=='#/recover')history.replaceState(null,'',location.pathname);
  loginScreen(message);
}
function loginScreen(message=''){
  const reset=location.hash==='#/recover';
  document.title=(reset?'重置密码':'管理后台')+' · 题刷刷';
  wall.innerHTML=`<main class="login-screen">
    <header class="welcome-head">${brand}${ibtn('theme','auto','切换外观')}</header>
    <div class="login-center">
      <div class="art" aria-hidden="true">
        <span class="ring ring-b"></span><span class="ring ring-a"></span><span class="planet p1"></span><span class="planet p2"></span>
        <img width="320" height="320" src="./orbit.webp" alt=""><span class="planet p3"></span>
      </div>
      <form id="sign-in" class="login-box" method="post">
        <img class="small-mark" src="./orbit.webp" width="62" height="62" alt="">
        <h1>${reset?'重置密码':'登录管理后台'}</h1>
        <p>${reset?'请使用站主提供的一次性重置码。':'使用题刷刷站主或管理员账号登录。'}</p>
        <label class="field"><span>用户名</span><span class="entry">${icon('user',19)}<input required name="username" placeholder="请输入用户名" autocomplete="username" minlength="2" maxlength="24" autocapitalize="none" spellcheck="false"></span></label>
        ${reset?`<label class="field"><span>重置码</span><span class="entry">${icon('key',19)}<input required name="code" placeholder="请输入 20 位重置码" autocomplete="one-time-code" maxlength="32" spellcheck="false"></span></label>`:''}
        ${passwordField('password',reset?'新密码':'密码',reset?'至少 6 个字符':'请输入密码',reset?'new-password':'current-password')}
        ${reset?passwordField('repeat','确认新密码','再次输入新密码','new-password'):''}
        <div id="login-error" class="input-error" role="alert">${esc(message)}</div>
        <button class="btn primary full" type="submit">${reset?'确认重置':'登录'}${icon('arrow',19)}</button>
        <div class="login-foot">${reset?'<a href="#/login">返回管理员登录</a>':'<span>仅限授权账号</span><a href="#/recover">使用重置码</a>'}</div>
      </form>
    </div>
    <footer class="welcome-foot">${icon('shield',16)}<span>登录将计入账号的设备名额</span></footer>
  </main>`;
  applyTheme();
  $('#sign-in').onsubmit=async ev=>{
    ev.preventDefault();
    const form=ev.currentTarget,submit=$('[type=submit]',form),error=$('#login-error'),values=Object.fromEntries(new FormData(form));
    if(submit.disabled)return;
    if(reset&&values.password!==values.repeat){error.textContent='两次输入的密码不一致。';return}
    delete values.repeat;values.username=values.username.trim();
    error.textContent='';submit.disabled=true;submit.classList.add('busy');
    const seq=++loginID;
    try{
      if(reset){
        await api('recover',values);
        if(seq!==loginID||!form.isConnected)return;
        history.replaceState(null,'',location.pathname);
        loginScreen();toast('密码已重置，请在题刷刷 App 重新登录。');return;
      }
      let me;
      try{me=await api('login',values)}
      catch(e){
        if(e.status!==409)throw e;
        const ok=await panels.confirm({title:'登录名额已满',desc:e.message,submit:'继续登录'});
        if(ok===null||seq!==loginID||!form.isConnected)return;
        me=await api('login',{...values,replace:true});
      }
      if(seq===loginID&&form.isConnected)mount(me);
    }catch(e){error.textContent=e.message}
    finally{values.password='';submit.disabled=false;submit.classList.remove('busy')}
  };
}
function mount(me){
  disposePage();state.me=me;resetTimer(me.remaining);
  const groups=owner()?[
    ['总览',['overview','analytics']],['内容',['studio','banks','corrections','notices']],
    ['账号',['members','invites']],['系统',['publisher','release','operations','audit']]
  ]:[['工作台',['overview','corrections','banks']],['账号与邀请',['invites']],['系统',['audit','release']]];
  wall.innerHTML=`<div class="shell"><button class="nav-underlay" aria-label="关闭导航" data-act="hide-menu"></button>
    <aside id="rail"><div class="rail-head"><a href="#/overview">${brand}</a>${ibtn('hide-menu','close','关闭菜单')}</div>
    <nav aria-label="主要功能">${groups.map(([group,keys])=>`<p>${group}</p>${keys.map(k=>`<a data-route="${k}" href="#/${k}">${icon(k)}<span>${sections[k]}</span>${k==='corrections'?'<em id="pending-count" hidden></em>':''}</a>`).join('')}`).join('')}</nav>
    <div class="identity">${avatar(me.username,me.id)}<div><strong>${esc(me.username)}</strong><small>${role(me.role)}</small></div>${ibtn('logout','logout','退出登录')}</div></aside>
    <main id="content"><header class="top">
      <div class="heading">${ibtn('menu','menu','打开菜单','aria-controls="rail" aria-expanded="false"')}<h1 id="view-title"></h1></div>
      <div class="actions">${ibtn('reload','reload','刷新数据')}${ibtn('theme','auto','切换外观')}${btn('issue','生成邀请码','plus','btn primary')}</div>
    </header>
    <div id="view" tabindex="-1"></div></main></div>`;
  applyTheme();viewFromHash();
}
function jump(view,opts={}){
  const hash='#/'+view;
  if(location.hash!==hash)history.pushState(null,'',hash);
  viewFromHash(opts);
}
function viewFromHash(opts={}){
  if(!state.me){loginID++;panels.closeAll();loginScreen();return}
  let view=location.hash.slice(2);
  if(view!==state.view&&!mayLeave()){
    history.replaceState(null,'','#/'+state.view);menu(false);return;
  }
  menu(false);panels.closeAll();
  if(!Object.hasOwn(sections,view)||(!owner()&&(view==='members'||Object.hasOwn(extraViews,view)))){
    view='overview';history.replaceState(null,'','#/overview');
  }
  if(view!==state.view)disposePage();
  $('#content').dataset.section=view;
  Object.assign(state,{view,query:'',filter:view==='corrections'?'pending':'',page:1,id:0,data:null,...opts});
  all('[data-route]').forEach(link=>link.dataset.route===view?link.setAttribute('aria-current','page'):link.removeAttribute('aria-current'));
  $('#view-title').textContent=sections[view];document.title=sections[view]+' · 题刷刷';
  window.scrollTo(0,0);
  void loadView();
}
async function checkSession(){
  if(!state.me||sessionChecking)return;
  sessionChecking=true;
  const before=state.me;
  try{
    const me=await api('session');
    if(before!==state.me)return;
    if(before.csrf!==me.csrf||before.role!==me.role){
      panels.closeAll();mount(me);toast('账号已变化，页面已刷新。');return;
    }
    resetTimer(me.remaining);
  }catch(e){if(e.status===401&&state.me)signedOut(e.message)}
  finally{sessionChecking=false}
}

const eventName=e=>auditLabels[e.action]||'管理操作';
function target(e){
  if(!e.target)return '—';
  if(e.action.startsWith('notice-'))return '公告 #'+num(e.target);
  if(e.action.startsWith('publisher'))return '版本 #'+num(e.target);
  if(e.action.startsWith('studio-'))return (['studio-save','studio-trash','studio-restore','studio-purge'].includes(e.action)?'草稿 #':'题库 #')+num(e.target);
  const kind=({approve:'纠错',reject:'纠错',unpublish:'题库',feature:'题库',unfeature:'题库',login:'登录',logout:'登录',revoke:'邀请'})[e.action]||'成员';
  return kind+' #'+num(e.target);
}
function kpi(label,value,name,tone,note,route=''){
  const tag=route?'a':'div';
  return `<${tag} class="kpi" ${route?`href="#/${route}"`:''}><div class="kpi-head">${sym(name,tone)}<span>${label}</span>${route?icon('right',14):''}</div>
   <strong>${num(value)}</strong><small>${note}</small></${tag}>`;
}
const shortcut=(ic,tone,title,value,view,filter='')=>`<button class="shortcut" data-go="${view}" data-filter="${filter}">${sym(ic,tone)}<span>${title}</span><b>${num(value)}</b>${icon('right',15)}</button>`;
const cardTitle=(title,link,text='查看全部')=>`<div class="card-head"><h2>${title}</h2>${link?`<a href="#/${link}">${text}${icon('right',14)}</a>`:''}</div>`;
const rankRow=(item,i)=>`<button class="rank-row" data-act="open-bank" data-id="${item.id}" data-revision="${item.revision}"><em>${String(i+1).padStart(2,'0')}</em><span>${esc(item.name)}<small>${num(item.count)} 题</small></span><strong>${icon('download',15)}${num(item.downloads)}</strong></button>`;
function deskLinks(){
  const routes=[['studio','编辑题库','导入和发布','blue'],['notices','管理公告','安排展示时间','orange'],
    ['analytics','学习分析','留存与邀请','purple'],['operations','服务状态','监控与备份','green']];
  return '<section class="desk-links" aria-label="常用操作">'+routes.map(([k,title,sub,tone])=>
    `<a href="#/${k}">${sym(k,tone)}<span><strong>${title}</strong><small>${sub}</small></span>${icon('right',15)}</a>`
  ).join('')+'</section>';
}
function overview(d){
  const s=d.site,today=d.trend.at(-1),day=today.date.split('-');
  const stats=owner()?[
    kpi('全部成员',s.members,'members','blue',`今日新增 <b>${num(s.new)}</b> 人`,'members'),
    kpi('今日答题',today.value,'chart','green',`今日刷题 <b>${num(today.active)}</b> 人`),
    kpi('广场题库',d.public,'banks','purple',`共 <b>${num(d.questions)}</b> 道题`,'banks'),
    kpi('待审纠错',d.pending,'corrections','orange',`我已审核 <b>${num(d.reviewed)}</b> 条`,'corrections')
  ]:[
    kpi('待审纠错',d.pending,'corrections','orange','广场待处理反馈','corrections'),
    kpi('我的审核',d.reviewed,'chart','green',`今日处理 <b>${num(today.value)}</b> 条`,'corrections'),
    kpi('广场题库',d.public,'banks','purple',`共 <b>${num(d.questions)}</b> 道题`,'banks'),
    kpi('我的邀请',d.invites,'invites','blue',`已使用 <b>${num(d.used)}</b> 个`,'invites')
  ];
  return `<div class="summary-line"><span>${icon('calendar',16)}${day[0]} 年 ${Number(day[1])} 月 ${Number(day[2])} 日</span><i></i><span>${owner()?'按成员同步的作答统计':'仅显示你的管理数据'}</span></div>
    <section class="stats" aria-label="关键数据">${stats.join('')}</section>
    ${s?deskLinks():''}
    <div class="overview-grid">
      <section class="card trend">
        <div class="card-head"><h2>${owner()?'学习趋势':'我的审核趋势'}</h2>
        <div class="switches" aria-label="统计范围">${[7,30].map(n=>`<button type="button" data-days="${n}" aria-pressed="${n===state.span}">近 ${n} 天</button>`).join('')}</div></div>
        <div id="chart"></div>
      </section>
      <section class="card quick">${cardTitle('快捷管理')}
        ${shortcut('corrections','orange','待审核纠错',d.pending,'corrections','pending')}
        ${shortcut('invites','blue',owner()?'待使用邀请':'我的待用邀请',d.invites,'invites','pending')}
        ${owner()?shortcut('members','green','已停用账号',s.blocked,'members','blocked'):shortcut('invites','green','已使用邀请',d.used,'invites','used')}
        ${shortcut('banks','purple','广场题库',d.public,'banks')}
      </section>
      <section class="card ranking">${cardTitle('题库下载排行','banks')}
        ${d.popular.length?d.popular.map(rankRow).join(''):empty('banks','暂无公开题库','发布到广场后，题库将出现在这里。')}
      </section>
      <section class="card recent">${cardTitle('最近操作','audit')}
        ${d.activity.length?d.activity.map(e=>`<div class="activity">${avatar(e.actor,e.id)}<span><strong>${esc(eventName(e))}</strong><small>${esc(e.actor||'已注销账号')}</small></span><time>${when(e.created,true)}</time></div>`).join(''):empty('audit','暂无操作记录')}
      </section>
    </div>
    ${s?`<div class="card disk">${sym('storage','blue')}<span>云端存储</span><div>题库文件 <b>${bytes(s.bank_bytes)}</b></div><div>学习记录 <b>${bytes(s.study_bytes)}</b></div><div>有效登录 <b>${num(s.sessions)}</b></div><small>${num(s.banks)} 个云题库 · 累计 ${num(s.answers)} 次作答</small></div>`:''}`;
}

let chartData=null;
function makeChart(){
  const host=$('#chart');
  if(!host||state.view!=='overview'||!state.data?.trend)return;
  const points=state.data.trend.slice(-state.span),key=owner()?state.series:'value';
  const name=key==='active'?'刷题人数':owner()?'答题次数':'审核次数',unit=key==='active'?'人':owner()?'次':'条';
  const values=points.map(p=>p[key]),sum=values.reduce((a,b)=>a+b,0);
  const width=Math.max(220,host.clientWidth),height=202,base=height-26,top=14;
  const peak=Math.max(4,...values),pow=Math.pow(10,Math.floor(Math.log10(peak/4)));
  const step=[1,1.5,2,2.5,3,4,5,6,8,10].map(x=>Math.ceil(x*pow)).find(x=>x*4>=peak);
  const label=n=>n>=1000000?(n/10000).toFixed(0)+'万':n>=10000?Number((n/10000).toFixed(2))+'万':num(n);
  const left=Math.max(22,label(step*4).length*7.5+10),right=width-19;
  const xy=values.map((v,i)=>[left+i*(right-left)/(values.length-1),base-v/(step*4)*(base-top)]);
  const path=xy.map(([x,y],i)=>{if(!i)return `M${x} ${y}`;const [prev,a]=xy[i-1],b=(prev+x)/2;return `C${b} ${a} ${b} ${y} ${x} ${y}`}).join(' ');
  const indexes=new Set([...Array(width<415?4:7)].map((_,i,a)=>Math.round(i*(values.length-1)/(a.length-1))));
  const grid=[0,1,2,3,4].map(i=>{
    const y=base-(base-top)*i/4;
    return `<path class="gridline" d="M${left} ${y}H${right}"/><text x="${left-10}" y="${y+4}" text-anchor="end">${label(step*i)}</text>`;
  }).join('');
  const legend=owner()?`<div class="legend"><button data-series="value" aria-pressed="${key==='value'}">答题次数</button><button data-series="active" aria-pressed="${key==='active'}">刷题人数</button></div>`:`<div class="legend"><span>审核次数</span></div>`;
  host.innerHTML=`<div class="chart-summary">${legend}<span>${key==='active'?'日均':'合计'} <strong>${key==='active'?Number((sum/points.length).toFixed(1)):num(sum)}</strong> ${unit}</span></div>
    <div class="plot" role="slider" tabindex="0" aria-label="${name}，左右键查看每天数据" aria-valuemin="1" aria-valuemax="${points.length}" aria-valuenow="${points.length}">
      <svg width="100%" height="${height}" viewBox="0 0 ${width} ${height}" aria-hidden="true">
        <defs><linearGradient id="fill" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="currentColor" stop-opacity=".24"/><stop offset="1" stop-color="currentColor" stop-opacity=".01"/></linearGradient></defs>
        ${grid}
        <path fill="url(#fill)" d="${path}L${right} ${base}H${left}Z"/>
        <path d="${path}" stroke="currentColor" stroke-width="2.7" stroke-linejoin="round" stroke-linecap="round" fill="none"/>
        ${xy.map(([x,y],i)=>`${indexes.has(i)?`<text x="${x}" y="${height-4}" text-anchor="middle">${esc(points[i].date.slice(5).replace('-','/'))}</text>`:''}${values.length===7?`<circle cx="${x}" cy="${y}" r="3.2"/>`:''}`).join('')}
        <g id="cursor" visibility="hidden"><line stroke="currentColor" stroke-dasharray="4 3" y1="${top}" y2="${base}"/><circle r="4.7"/></g>
      </svg><div class="tip" hidden></div>${sum===0?'<span class="no-chart">这段时间暂无记录</span>':''}
    </div>`;
  chartData={i:values.length-1};
  const plot=$('.plot',host),cursor=$('#cursor',host),tip=$('.tip',host);
  function show(i,visible=true){
    i=Math.max(0,Math.min(values.length-1,i));chartData.i=i;
    const [x,y]=xy[i],label=points[i].date.slice(5).replace('-','/')+' · '+num(values[i])+' '+unit;
    plot.setAttribute('aria-valuenow',i+1);plot.setAttribute('aria-valuetext',label);
    cursor.setAttribute('visibility',visible?'visible':'hidden');
    cursor.setAttribute('transform',`translate(${x},0)`);$('circle',cursor).setAttribute('cy',y);
    tip.hidden=!visible;tip.textContent=label;
    tip.style.left=Math.max(0,Math.min(width-tip.offsetWidth,x-tip.offsetWidth/2))+'px';
    tip.style.top=(y>56?y-46:y+13)+'px';
  }
  show(values.length-1,false);
  plot.onpointermove=plot.onpointerdown=e=>show(Math.round((e.clientX-plot.getBoundingClientRect().left-left)*(values.length-1)/(right-left)));
  plot.onpointerleave=plot.onblur=()=>show(chartData.i,false);
  plot.onfocus=()=>show(chartData.i);
  plot.onkeydown=e=>{if(['ArrowRight','ArrowLeft','Home','End'].includes(e.key)){
    e.preventDefault();show(({ArrowRight:chartData.i+1,ArrowLeft:chartData.i-1,Home:0,End:values.length-1})[e.key]);
  }};
}

const lists={
  members:{title:'成员列表',search:'搜索用户名',empty:'暂无成员',options:[['','全部身份'],['user','普通成员'],['admin','管理员'],['owner','站主'],['blocked','已停用']]},
  invites:{title:'邀请记录',search:'邀请编号、邀请人或受邀人',empty:'暂无邀请记录',options:[['','全部状态'],['pending','待使用'],['used','已使用'],['revoked','已撤销'],['expired','已过期']]},
  banks:{title:'已发布的题库',search:'题库名、章节、题型或知识点',empty:'暂无公开题库'},
  corrections:{title:'广场反馈',empty:'暂无纠错记录',options:[['pending','待审核'],['approved','已修订'],['rejected','未采纳'],['stale','已失效'],['all','全部状态']]},
  audit:{title:'网页操作记录',search:'操作人或对象编号',empty:'暂无操作记录'}
};
function rowAction(item,act,name,style='link',more=''){
  return btn(act,name,'',style,`data-id="${item.id}" ${more}`);
}
const cellMain=(title,sub,lead='')=>`<div class="cell-main">${lead}<span><strong>${esc(title)}</strong>${sub?`<small>${esc(sub)}</small>`:''}</span></div>`;
function bankQuality(q){
  if(!q)return '';
  const score=q.votes?Number(q.average).toFixed(1)+' 星 · '+num(q.votes)+' 人评分':'暂无评分';
  return `<div class="meta">${score} · ${num(q.feedback)} 条反馈</div>`;
}
function tableFields(name){
  switch(name){
    case 'members':return [['账号','身份','答题次数','题库数','登录设备','最近同步','操作'],x=>[
      cellMain(x.username,'ID '+x.id,avatar(x.username,x.id)),badge(x.blocked?'blocked':x.role),num(x.answers),num(x.banks),num(x.sessions)+' / 3',when(x.synced,true),rowAction(x,'member','查看详情')
    ]];
    case 'invites':return [['邀请编号','邀请人','状态',...(owner()?['受邀人']:[]),'生成时间','到期时间','操作'],x=>[
      cellMain('邀请 #'+x.id,''),esc(x.issuer||(x.issuer_id===0?'服务器工具':'已注销账号')),badge(x.status),...(owner()?[esc(x.recipient||(x.status==='used'?'已注销账号':'—'))]:[]),
      when(x.issued,true),when(x.expires,true),x.status==='pending'?rowAction(x,'revoke-invite','撤销','link danger'):'—'
    ]];
    case 'banks':return [['题库名称',...(owner()?['发布者']:[]),'题目','下载','待审','发布时间','管理'],x=>[
      cellMain(x.name,(x.featured?'已置顶 · ':'')+'第 '+x.revision+' 版 · '+bytes(x.size),sym(x.featured?'pin':'banks',x.featured?'orange':'blue'))+bankQuality(x.quality),
      ...(owner()?[esc(x.author||'已注销账号')]:[]),num(x.question_count),num(x.downloads),x.pending?badge('pending',num(x.pending)):'0',when(x.published_at,true),
      rowAction(x,'open-bank',owner()?'管理':'查看','link',`data-revision="${x.revision}"`)
    ]];
    case 'corrections':return [['反馈题目','问题类型','反馈说明','状态','提交时间','操作'],x=>[
      cellMain(x.name||'题库已撤下','第 '+(x.position+1)+' 题 · 第 '+x.revision+' 版'),
      esc(reportKind[x.category]||'其他'),`<span class="excerpt">${esc(x.message)}</span>`,
      badge(x.status,x.status==='pending'?'待审核':null),when(x.created,true),rowAction(x,'report',x.status==='pending'?'审核':'详情')
    ]];
    case 'audit':return [['操作内容','操作人','关联对象','详情','操作时间'],x=>[
      cellMain(eventName(x),'',sym(({login:'shield',issue:'invites',approve:'corrections',reset:'key',revoke:'invites',unpublish:'banks'})[x.action]||'audit','blue')),
      esc(x.actor||'已注销账号'),esc(target(x)),esc(x.summary||'—'),when(x.created)
    ]];
  }
}
function listing(d){
  const {view,query,filter}=state,config=lists[view],ops=config.options;
  const hint=view==='invites'&&!owner()?'搜索邀请编号':config.search;
  const [labels,cells]=tableFields(view);
  const filterMenu=ops?`<label class="select"><select id="filter" aria-label="筛选${config.title}">${ops.map(([v,n])=>`<option value="${v}" ${filter===v?'selected':''}>${n}</option>`).join('')}</select>${icon('down',14)}</label>`:'';
  const search=hint?`<form id="search" role="search"><button type="submit" class="search-go" aria-label="搜索">${icon('search',18)}</button><input name="q" type="search" aria-label="${hint}" placeholder="${hint}" value="${esc(query)}" maxlength="80" autocomplete="off"></form>`:'';
  const noMatch=!!(query||state.id||(filter&&filter!=='all'&&filter!=='pending'));
  let info='';
  if(view==='invites')info=`<p class="subcopy">你有 ${num(d.own_invites)} 个待使用的邀请。邀请码只在生成时完整显示一次。</p>`;
  if(view==='audit')info=`<p class="subcopy">${owner()?'记录后台登录和管理操作，以及重置码的使用。':'这里仅显示你在网页后台的操作。'}</p>`;
  if(view==='banks'){
    const stats=d.items.reduce((a,{quality:q})=>{
      if(q){a.votes+=q.votes;a.feedback+=q.feedback;a.favorites+=q.favorites;a.subscriptions+=q.subscriptions;}
      return a;
    },{votes:0,feedback:0,favorites:0,subscriptions:0});
    const summary=d.items.some(x=>x.quality)?`本页共 ${num(stats.votes)} 份评分、${num(stats.favorites)} 次收藏、${num(stats.subscriptions)} 份订阅，当前版本收到 ${num(stats.feedback)} 条质量反馈。`:'';
    info=`<p class="subcopy">${summary}仅展示广场公开题库。查看题目不计入下载次数。</p>`;
  }
  if(view==='corrections')info='<p class="subcopy">审核通过后，广场会发布新版本。已下载的用户可以在 App 查看改动。</p>';
  const clear=state.id?btn('clear-filter','仅查看成员 #'+state.id+' 发出的邀请','close','pill'):'';
  let content=empty(view,noMatch?'未找到匹配结果':view==='corrections'&&filter==='pending'?'暂无待审核反馈':config.empty,noMatch?'可以更换关键词或筛选条件。':'');
  if(d.items.length){
    const body=d.items.map(x=>`<tr>${cells(x).map((c,i)=>`<td data-label="${labels[i]}">${c}</td>`).join('')}</tr>`).join('');
    content=`<div class="table-wrap"><table class="data-table ${view}"><thead><tr>${labels.map(n=>`<th scope="col">${n}</th>`).join('')}</tr></thead><tbody>${body}</tbody></table></div>`;
  }
  return `<section class="card listing"><div class="list-top"><div class="list-title"><h2>${config.title}</h2><span>${num(d.total)}</span></div><div class="filters">${search}${filterMenu}</div></div>${info}${clear}${content}${pager(d)}</section>`;
}
function release(d){
  return `<section class="card version">
    <header><img src="./orbit.webp" alt="" width="86" height="86"><div><h2>题刷刷 v${esc(d.version)}</h2><p>${esc(d.published)} 发布 · 版本编码 ${num(d.code)}</p></div>${badge('approved',d.min_code===d.code?'强制更新已开启':d.min_code?'最低版本编码 '+d.min_code:'可选更新')}</header>
    <div class="version-notes"><h3>更新说明</h3><ul>${d.notes.map(line=>`<li>${esc(line)}</li>`).join('')}</ul></div>
    <div class="file-grid"><article>
      <h3>Android 安装包</h3><p>${bytes(d.android.bytes)} · android.apk</p>
      <strong>SHA-256</strong><code>${esc(d.android.sha256)}</code>
      <div class="actions"><a class="btn soft" href="../releases/${d.code}/android.apk" download>${icon('download',17)}下载</a>${btn('copy-url','复制链接','copy','btn plain','data-file="android.apk"')}</div>
    </article></div>
    <p class="subcopy">此页读取线上发布清单。客户端更新提醒${d.notify?'已开启':'已关闭'}，新安装包仍由服务端校验后发布。</p>
  </section>`;
}
function setPending(n){
  const el=$('#pending-count');
  if(el){el.hidden=!n;el.textContent=n>99?'99+':String(n||0)}
}
async function loadView(quiet=false){
  if(!state.me)return;
  const seq=++requestID,{view,page,filter,query,id}=state;
  const target=$('#view'),spinner=$('[data-act=reload]');
  if(!target)return;
  spinner.classList.add('spinning');target.setAttribute('aria-busy','true');
  if(!quiet||!state.data)target.innerHTML=`<div class="card loading" role="status">正在加载…</div>`;
  const args=view==='corrections'?{action:'list',scope:'review',status:filter||'pending',page}:
    view==='overview'||view==='release'?{}:{page,query,filter,id};
  try{
    let mod=null;
    if(Object.hasOwn(extraViews,view)){
      if(!pageController){
        const create=await extraViews[view]();
        if(seq!==requestID||!target.isConnected||!owner())return;
        pageController=create(moduleContext(view));
      }
      mod=pageController;
    }
    const d=mod?await mod.load():await api(view,args);
    if(seq!==requestID||!target.isConnected)return;
    if(!mod&&d.pages && page>d.pages){state.page=d.pages;return loadView(quiet)}
    state.data=d;
    target.innerHTML=mod?mod.render(d):(view==='overview'?overview(d):view==='release'?release(d):listing(d));
    if(mod?.bind)mod.bind(d);
    if(view==='overview'){makeChart();setPending(d.pending)}
    else if(view==='corrections'&&filter==='pending')setPending(d.total);
    else if(!$('#pending-count')?.textContent){
      api('corrections',{action:'list',scope:'review',status:'pending',page:1}).then(r=>{if(requestID===seq)setPending(r.total)}).catch(()=>{});
    }
  }catch(e){
    if(seq!==requestID||!target.isConnected)return;
    target.innerHTML=`<div class="card fail">${empty('alert','加载失败',e.message)}${btn('reload','重新加载','reload','btn soft')}</div>`;
  }finally{if(seq===requestID){spinner.classList.remove('spinning');target.removeAttribute('aria-busy')}}
}
async function copy(text){
  if(!navigator.clipboard?.writeText)throw new Error('当前浏览器不支持自动复制，请长按内容选择复制。');
  await navigator.clipboard.writeText(text);toast('已复制到剪贴板');
}
function menu(show){
  document.body.classList.toggle('show-nav',show);
  $('[data-act=menu]')?.setAttribute('aria-expanded',String(show));
  if(show)$('#rail [aria-current]')?.focus();
}
let findTimer;
document.addEventListener('submit',e=>{
  if(e.target.id!=='search')return;
  e.preventDefault();clearTimeout(findTimer);
  state.query=e.target.elements.q.value.trim();state.page=1;void loadView(true);
});
document.addEventListener('input',e=>{
  if(e.target.form?.id==='search'&&e.target.value===''&&state.query&&!e.isComposing){
    clearTimeout(findTimer);const input=e.target;
    findTimer=setTimeout(()=>{if(input.isConnected&&!input.value)input.form.requestSubmit()},220);
  }
});
document.addEventListener('change',e=>{
  if(e.target.id==='filter'){
    state.filter=e.target.value;state.page=1;state.query=$('#search input')?.value.trim()||'';
    void loadView(true);
  }
});
document.addEventListener('keydown',e=>{
  if(e.key==='Escape'&&document.body.classList.contains('show-nav'))menu(false);
});
document.addEventListener('click',async e=>{
  const b=e.target.closest('button,a');
  if(!b||b.disabled)return;
  const {act,days,series,go,filter,route}=b.dataset;
  if(route){menu(false);if(location.hash==='#/'+route&&!pageController)viewFromHash();return}
  if(go){jump(go,filter?{filter}:{});return}
  if(days){state.span=+days;all('[data-days]').forEach(n=>n.setAttribute('aria-pressed',String(n===b)));makeChart();return}
  if(series){state.series=series;makeChart();return}
  try{
    switch(act){
      case 'theme':
        theme=themes[(themes.indexOf(theme)+1)%3];applyTheme();
        try{localStorage.setItem('tss.admin.theme',theme)}catch{}
        toast('外观已切换为'+themeName[theme]);break;
      case 'reveal':{
        const input=$('input',b.parentElement),show=input.type==='password';
        input.type=show?'text':'password';b.innerHTML=icon(show?'hide':'eye');
        b.title=show?'隐藏密码':'显示密码';b.setAttribute('aria-label',b.title);input.focus();break;
      }
      case 'menu':menu(true);break;
      case 'hide-menu':menu(false);break;
      case 'reload':if(mayLeave()){disposePage();await loadView(true)}break;
      case 'page':state.page=Number(b.dataset.to);window.scrollTo(0,0);await loadView(true);break;
      case 'clear-filter':state.id=0;state.page=1;await loadView(true);break;
      case 'copy-url':await copy(new URL(`../releases/${state.data.code}/${b.dataset.file}`,location.href).href);break;
      case 'logout':{
        if(!mayLeave())return;
        const ok=await panels.confirm({title:'退出管理后台？',desc:'本次网页登录将结束，其他设备不受影响。',submit:'退出登录'});
        if(ok!==null){await api('logout');signedOut()}
        break;
      }
      default:if(act)await panels.action(act,b,copy);
    }
  }catch(err){if(state.me)toast(err.message,true)}
});
window.addEventListener('hashchange',()=>viewFromHash());
let redraw;
window.addEventListener('resize',()=>{clearTimeout(redraw);redraw=setTimeout(makeChart,80)});
window.addEventListener('pageshow',e=>{if(e.persisted)void checkSession()});
document.addEventListener('visibilitychange',()=>{if(!document.hidden)void checkSession()});
setInterval(()=>{if(!document.hidden)void checkSession()},60000);
(async()=>{
  if(location.hash==='#/recover'){loginScreen();return}
  try{mount(await api('session'))}
  catch(e){loginScreen(e.status===401?'':e.message)}
})();
