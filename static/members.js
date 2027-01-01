import { $,esc,icon,iconBtn,btn,tag,metric,header,pages,actions,api,searchBox,empty,loading,number,mark,chips,section,select,sheet,dismiss,top,state } from './kit.js';
import {roleName} from './sync.js';

const filters={
  members:[['','全部身份'],['admin','管理员'],['user','普通用户'],['owner','站主']],
  invites:[['','全部状态'],['used','已使用'],['pending','待使用'],['expired','已过期'],['revoked','已撤销']]
};
const status=Object.fromEntries(filters.invites);
const request=(body,signal)=>api('cloud/admin/members',body,'POST',signal);
const date=(stamp,short=false)=>stamp?new Date(stamp*1000).toLocaleString('zh-CN',{hour12:false,year:'numeric',month:'2-digit',day:'2-digit',...short?{}:{hour:'2-digit',minute:'2-digit'}}):'暂无记录';
const bytes=n=>n<1024?n+' B':n<1048576?(n/1024).toFixed(1)+' KB':(n/1048576).toFixed(2)+' MB';
const label=role=>role==='user'?'普通用户':roleName(role);
const roleTag=role=>role==='owner'?tag('站主','blue'):role==='admin'?tag('管理员','purple'):'';
const row=(k,v)=>`<div class="between member-line"><span>${esc(k)}</span><b>${esc(v)}</b></div>`;
const stats=items=>`<div class="member-numbers">${items.map(([v,k])=>metric(typeof v==='number'?number(v):v,k)).join('')}</div>`;
function member(m){
  return `<button data-act="memberDetail" data-id="${m.id}" class="row member-row">
    <span class="member-avatar ${m.role}">${esc(Array.from(m.username)[0])}</span>
    <span class="row-text"><strong>${esc(m.username)} ${roleTag(m.role)}</strong>
    <small>作答 ${number(m.attempts)} 次 · 云题库 ${m.banks} 个${m.used||m.pending?' · 邀请成功 '+m.used+' 人':''}</small>
    <small>${m.synced?'最近同步 '+date(m.synced):date(m.created,true)+' 注册'}</small></span>${icon('next',16)}</button>`;
}
function invitation(i){
  const name=i.server?'服务器工具':i.issuer||'已注销账号';
  return `<div class="row member-row invite-row"><span class="row-text">
    <strong>${esc(name)}${i.status==='used'?' 邀请了 '+esc(i.recipient||'已注销账号'):''}</strong>
    <small>${i.issued?date(i.issued)+' 发出':'旧版邀请 · 发出时间未记录'}</small>
    <small>${i.status==='used'?date(i.changed)+' 注册':i.status==='revoked'?date(i.changed)+' 撤销':date(i.expires)+' 到期'}</small>
    </span>${tag(status[i.status],({used:'green',pending:'blue'})[i.status]||'')}</div>`;
}
let current;
function controls(c){
  const invited=c.view==='invites';
  return `<div class="member-search">${searchBox('memberSearch',invited?'邀请人或被邀请人':'搜索用户名',c.query)}${select('memberFilter',filters[c.view],c.filter)}</div>
    ${c.id?`<button class="member-clear" data-act="allInvitations">${esc(c.name)} 发出的邀请 ${icon('close',15)}</button>`:''}`;
}
function bindSearch(c){
  const container=$('#memberTools');
  container.innerHTML=controls(c);
  const input=$('#memberSearch');
  input.maxLength=60;$('#memberFilter').setAttribute('aria-label',c.view==='invites'?'邀请状态':'成员身份');
  let composing=false;
  const change=()=>{
    clearTimeout(c.timer);c.controller?.abort();
    if(!composing)c.timer=setTimeout(run,260);
  };
  const run=()=>{c.query=input.value.trim();load(c,0);};
  input.oncompositionstart=()=>{composing=true;clearTimeout(c.timer);};
  input.oninput=change;input.oncompositionend=()=>{composing=false;change();};
  input.onkeydown=e=>{if(e.key==='Enter'&&!composing){e.preventDefault();input.blur();run();}};
  $('#memberFilter').onchange=e=>{c.filter=e.target.value;run();};
}
async function load(c,offset=0,scroll=false){
  if(!c||c!==current)return;
  clearTimeout(c.timer);c.controller?.abort();
  const ctl=c.controller=new AbortController(),box=$('#memberList');
  box.setAttribute('aria-busy','true');c.offset=offset;
  const {view,query,filter,id}=c;
  try{
    const d=await request({view,query,filter,id,offset},ctl.signal);
    if(c!==current||ctl.signal.aborted)return;
    const t=d.summary;
    $('#memberTotals').innerHTML=stats([[t.members,'成员总数'],[t.recent,'近七天同步'],[t.used,'邀请成功'],[t.pending,'待使用']]);
    if(!d.items.length&&offset)return load(c,Math.max(0,offset-d.limit));
    box.innerHTML=section(view==='members'?'全部成员':'邀请记录',`<small>共 ${d.total} 条</small>`)+
      (d.items.length?`<div class="surface lines">${d.items.map(view==='members'?member:invitation).join('')}</div>`:empty('search',query||filter?'没有匹配记录':'暂无记录'))+
      (d.total>d.limit?`<div class="between member-pages">${btn('memberPage','上一页','','soft',`data-offset="${offset-d.limit}" ${offset?'':'disabled'}`)}<small>${Math.floor(offset/d.limit)+1} / ${Math.ceil(d.total/d.limit)}</small>${btn('memberPage','下一页','','soft',`data-offset="${offset+d.limit}" ${offset+d.limit>=d.total?'disabled':''}`)}</div>`:'')+
      `<p class="hint-gap">仅站主可查看。统计来自已同步的数据，近七天同步人数从本次升级开始记录。旧版已使用或撤销的邀请没有历史记录。</p>`;
    if(scroll)window.scrollTo(0,0);
  }catch(e){
    if(c!==current||ctl.signal.aborted)return;
    $('#memberTotals').innerHTML='';
    box.innerHTML=empty('cloud','暂时无法查看',e.message,btn('reloadMembers','重试','refresh'));
  }finally{if(!ctl.signal.aborted)box.setAttribute('aria-busy','false');}
}
function switchTo(el,id=0,name=''){
  const c=current;if(!c)return;
  mark(el);Object.assign(c,{view:el.dataset.value,query:'',filter:'',id,name});
  bindSearch(c);load(c);
}
function page(){
  return {html:header('成员与邀请','',iconBtn('reloadMembers','refresh','刷新记录'),'admin')+
    `<div id="membersArea"><div class="surface" id="memberTotals"></div>
    ${chips('switchMembers',[['members','成员'],['invites','邀请记录']],'members','','segments')}
    <div id="memberTools"></div><div id="memberList" aria-live="polite">${loading('正在读取成员…')}</div></div>`,
    mount(){
      const c=current={view:'members',query:'',filter:'',id:0};bindSearch(c);load(c);
      return ()=>{clearTimeout(c.timer);c.controller?.abort();current=null;};
    }};
}
function detail(m){
  const a=m.study,b=m.banks,i=m.invitations;
  const source=m.invited_by===0?'服务器工具':m.invited_by===null?(m.role==='owner'?'服务器初始化':'旧版未记录'):m.issuer||'已注销账号';
  const best=Math.max(1,...a.recent.map(r=>r.count));
  const ratio=a.attempts?Math.round(1000*a.correct/a.attempts)/10+'%':'—';
  return `<div class="member-detail"><div class="between"><h2>${esc(m.username)}</h2>${tag(label(m.role),'blue')}</div>
    <small>${date(m.created)} 注册</small>
    ${stats([[a.attempts,'作答次数'],[a.questions,'做过的题'],[ratio,'正确率'],[a.days,'学习天数']])}
    ${row('活跃错题 / 已掌握',a.wrong+' / '+a.mastered)}${row('收藏 / 笔记',a.stars+' / '+a.notes)}
    ${row('练习 / 背题进度',a.resume+' / '+a.memorize+' 份')}
    ${row('最近同步',date(m.synced))}${row('有效会话',m.sessions+' 个')}${row('最近有效登录',date(m.login))}
    ${a.recent.length?section('最近有作答的日期')+`<div class="member-days">${a.recent.map(r=>`<div><small>${esc(r.day)}</small><span><i style="width:${Math.round(r.count/best*100)}%"></i></span><b>${r.count}</b></div>`).join('')}</div>`:''}
    ${section('云题库与存储')+row('私有 / 已公开',(b.total-b.published)+' / '+b.published+' 个')+row('题目总数 / 公开下载',number(b.questions)+' 题 / '+b.downloads+' 次')+row('题库 / 同步记录',bytes(b.bytes)+' / '+bytes(m.study_bytes))}
    ${section('邀请情况',i.total?btn('issuedBy','查看记录','','plain',`data-id="${m.id}" data-name="${esc(m.username)}"`):'')}
    ${row('邀请人',source)}${row('累计发出',i.total+' 个')+row('已使用 / 待使用',i.used+' / '+i.pending)+row('已撤销 / 已过期',i.revoked+' / '+i.expired)}
    <p class="hint-gap">仅统计已同步的记录。未上传的本机数据不在统计内。</p></div>`;
}
async function memberDetail(el){
  const viewer=current;
  if(!viewer)return;
  const ctx=sheet('成员详情',loading('正在读取统计…'));
  try{
    const m=await request({view:'detail',id:Number(el.dataset.id)});
    if(ctx!==top()||viewer!==current)return;
    $('.sheet-body',ctx.el).innerHTML=detail(m)+(m.role==='owner'?'':btn('memberRole',m.role==='admin'?'移除管理员权限':'指定为管理员','','soft full'));
    ctx.member=m;
  }catch(e){if(ctx===top()){$('.sheet-body',ctx.el).innerHTML=empty('cloud','无法读取成员',e.message);}}
}
actions({memberDetail,switchMembers:el=>switchTo(el),reloadMembers:()=>load(current,current?.offset||0),
  memberPage:el=>load(current,+el.dataset.offset,true),
  issuedBy:el=>{dismiss();switchTo($('[data-act=switchMembers][data-value=invites]'),+el.dataset.id,el.dataset.name);},
  allInvitations:()=>switchTo($('[data-act=switchMembers][data-value=invites]')),
  memberRole:()=>{const m=top()?.member;if(!m)return;dismiss(undefined,true);
    state.actions[m.role==='admin'?'demote':'promote']({dataset:{name:m.username}});}});
pages({members:page});
