import { $, esc, icon, api, btn, header, actions, pages, sheet, ask, top, dismiss, toast, refresh, empty, copy, state } from './kit.js';
import { bindSecretForm, clearSecrets, invalidate, passwordField } from './cloud-ui.js';
import './members.js';
import { haptic } from './motion.js';
import { roleName, updatePermissions } from './sync.js';

function people(){
  return `<svg class="member-art" viewBox="0 0 134 112" aria-hidden="true">
    <defs>
      <linearGradient id="pearl" x1=".18" y1="0" x2=".9" y2=".98">
        <stop stop-color="#b2ecff"/><stop offset=".44" stop-color="#65acff"/><stop offset="1" stop-color="#3967fa"/>
      </linearGradient>
      <linearGradient id="ice" x1="0" y1=".16" x2=".9" y2=".8">
        <stop stop-color="#c8caff"/><stop offset="1" stop-color="#8778f6"/>
      </linearGradient>
      <linearGradient id="join" x1=".12" y1="0" x2=".75" y2="1">
        <stop stop-color="#bcfae9"/><stop offset=".7" stop-color="#37caba"/><stop offset="1" stop-color="#22b2aa"/>
      </linearGradient>
    </defs>
    <g transform="rotate(9 92 52)" fill="url(#ice)" opacity=".88">
      <circle cx="86" cy="34" r="15.5"/><path d="M59 79C57 47 110 42 113 74Q114 83 101 84L69 87Q60 88 59 79"/>
    </g>
    <g fill="url(#pearl)" stroke="white" stroke-opacity=".54" stroke-width="1">
      <circle cx="52" cy="31" r="21"/><path d="M15 86C12 51 84 39 91 78Q94 91 79 93L34 99Q16 101 15 86"/>
    </g>
    <g transform="translate(96,78)"><circle r="22" fill="url(#join)" stroke="white" stroke-opacity=".65"/>
    <path d="M0 -9V9 M-9 0H9" fill="none" stroke="#fff" stroke-width="4.8" stroke-linecap="round"/></g>
  </svg>`;
}
function invitations(profile){
  return `<div>
    <section class="surface invite-pod">
      <div class="invite-intro"><div>
        <span class="role-chip">${icon('verified',15)}${roleName(profile.role)}</span>
        <h2>邀请新成员</h2><p>每个邀请码限用一次<br>生成后 24 小时内有效</p>
      </div>${people()}</div>
      ${btn('issueInvite','生成邀请码','add','primary full')}
    </section>
    <section class="surface lines owner-entry"><button class="row" data-act="correctionCenter" data-scope="review">
      <span class="badge green">${icon('edit',21)}</span><span class="row-text"><strong>题库纠错审核</strong><small>核对反馈，修订并发布广场题目</small></span>${icon('next',17)}</button></section>
    <section class="surface open-invites">
      <div><strong>待使用的邀请码</strong><small>仅统计你在 App 内生成的邀请</small></div>
      <b data-active-codes>${Number(profile.active_invites)||0}</b>
      ${btn('revokeInvites','全部撤销','','plain red mini',profile.active_invites?'':'hidden')}
    </section>
  </div>`;
}
function admins(profile){
  if(profile.role!=='owner')return `<div class="admin-right"><section class="surface admin-help">
      <h2>管理员权限</h2><p>你可以审核题目纠错、发放邀请码，也可以撤销自己生成的未用邀请码。管理员由站主指定。只有站主可以查看成员统计和邀请关系。</p>
    </section></div>`;
  const entry=(name,owner=false)=>`<div class="person">
    <span class="badge ${owner?'blue':'purple'}">${icon('me',20)}</span>
    <span class="row-text"><strong>${esc(name)}</strong><small>${owner?'站主 · 我':'管理员'}</small></span>
    ${owner?'':btn('demote','移除','','subtle mini',`data-name="${esc(name)}" aria-label="移除管理员 ${esc(name)}"`)}
  </div>`;
  return `<div class="admin-right">
    <section class="surface lines owner-entry"><button class="row" data-act="goto" data-to="members">
      <span class="badge blue">${icon('members',21)}</span><span class="row-text"><strong>成员与邀请</strong><small>学习统计、云题库和邀请记录</small></span>${icon('next',17)}</button></section>
    <section class="surface admin-members">
      <div class="admin-title"><h2>管理员</h2>${btn('promote','指定管理员','add','soft mini')}</div>
      ${entry(profile.username,true)}${profile.admins.map(n=>entry(n)).join('')}
    </section>
    <p class="hint-gap">管理员可以生成邀请码。只有站主可以更改管理员名单。管理员看不到其他人的学习记录。</p>
  </div>`;
}
async function page(){
  const title=header('邀请与管理','','','me');
  let profile;
  try{profile=await api('cloud/profile');}
  catch(e){return title+empty('cloud','暂时无法获取账号权限',e.message,btn('retry','重新连接','refresh'));}
  if(!['owner','admin'].includes(profile.role))return title+empty('me','当前账号没有管理权限','可以联系站主指定管理员。',btn('goto','回到我的','','primary','data-to="me"'));
  return title+`<div class="split member-layout">${invitations(profile)}${admins(profile)}</div>`;
}
function updateOutstanding(count){
  const total=$('[data-active-codes]');
  if(!total)return;
  total.textContent=String(count);
  $('[data-act=revokeInvites]').hidden=!count;
}
let pending=false;
async function issueInvite(el){
  if(pending)return;
  pending=true;
  const old=el.innerHTML;
  const who=state.profile;
  el.innerHTML='<i class="spinner"></i><span>正在生成</span>';
  try{
    const d=await api('cloud/admin/invite',{});
    if(who!==state.profile)return;
    updateOutstanding(d.active_invites);
    const code=d.code.match(/.{4}/g).join(' ');
    const expires=new Date(d.expires*1000),pad=x=>String(x).padStart(2,'0');
    const ctx=sheet('邀请码已生成',`<div class="code-body">
      <p>请发给你要邀请的人</p>
      <div class="issued-code" dir="ltr">${esc(code)}</div>
      <p>有效至 ${expires.getMonth()+1} 月 ${expires.getDate()} 日 ${pad(expires.getHours())}:${pad(expires.getMinutes())}</p>
      <small>仅显示这一次，关闭前请先复制。</small></div>`,
      {footer:btn('dismiss','完成','','subtle')+btn('copyInvite','复制邀请码','copy','primary')});
    haptic('confirm');
    ctx.done.then(()=>{const box=$('.issued-code',ctx.el);if(box)box.textContent='';});
  }catch(e){updatePermissions(true);throw e;}
  finally{pending=false;el.innerHTML=old;}
}
async function revokeInvites(){
  if(pending||!await ask('撤销全部待用邀请？','只撤销你在 App 内生成、尚未使用的邀请码。已注册的账号不受影响。','确认撤销',true))return;
  try{
    pending=true;
    const d=await api('cloud/admin/invite',{revoke:true});
    updateOutstanding(d.active_invites);haptic('confirm');toast('已撤销 '+d.revoked+' 个邀请码');
  }finally{pending=false;}
}
function changeRole(name='',prefill=''){
  const add=!name;
  const ctx=sheet(add?'指定管理员':'移除管理员',`<form class="cloud-form admin-form" method="post" novalidate>
    ${add?`<div class="field"><label for="adminName">对方的用户名</label>
      <input class="control" id="adminName" value="${esc(prefill)}" autocomplete="off" autocapitalize="off" spellcheck="false" maxlength="24" placeholder="输入已注册的用户名" required></div>`:''}
    <p class="body-copy">${add?'对方可以生成邀请码，不能指定其他管理员。':'「'+esc(name)+'」将恢复为普通用户。该账号发出的未用邀请码同时失效，个人题库和记录保留。'}</p>
    ${passwordField('ownerPass','站主密码','输入你的密码以确认')}
    <p class="message error" role="alert" hidden></p>
    <button type="submit" class="btn ${add?'primary':'danger'} full">${add?'确认指定':'确认移除'}</button>
  </form>`);
  const form=$('form',ctx.el),password=$('#ownerPass',form),user=$('#adminName',form);
  ctx.done.then(()=>clearSecrets(form));
  bindSecretForm(form,()=>{
    if(add&&!user.value.trim())return invalidate(form,'请填写对方已注册的用户名。',user);
    if(!password.value)return invalidate(form,'请输入站主密码。',password);
    return true;
  },async()=>{
    const d=await api('cloud/admin/role',{username:add?user.value.trim():name,admin:add,password:password.value});
    if(top()===ctx){
      dismiss(undefined,true);refresh(false);haptic('confirm');
      toast(add?'已将「'+d.username+'」设为管理员':'已移除管理员权限');
    }
  },ctx);
}
actions({issueInvite,revokeInvites,promote:el=>changeRole('',el?.dataset.name||''),demote:el=>changeRole(el.dataset.name),
  copyInvite:()=>copy($('.issued-code',top().el).textContent.replace(/\s/g,''))});
pages({admin:page});
