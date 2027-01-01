import {
  $, $$, esc, icon, iconBtn, btn, header, section, meter, tag, empty, chips, mark, searchBox, select, types, formatAnswer, area,
  sheet, ask, top, dismiss, toast, loading, number, actions, pages, state, api, refresh, save, go,
} from './kit.js';
import { animate, haptic, reduced, stop } from './motion.js';
import { refreshDeviceCounts, sessionLimits } from './sync.js';
import {manageDevices} from './device-center.js';
import {bindQuality,qualityCard,qualityHeader} from './plaza-quality.js';

const lines=html=>`<section class="surface lines">${html}</section>`;
const errorBox=id=>`<p id="${id}" class="message error" role="alert" hidden></p>`;
const submitButton=(id,label,tone='primary')=>`<button type="submit" id="${id}" class="btn ${tone} full">${esc(label)}</button>`;
const messageOf=e=>e?.message||'操作未完成，请重试';

// 同一页面的一次写操作完成后再允许下一次，避免重复创建副本、覆盖正在更新的版本。
export async function runOnce(el,label,job){
  const scope=el.closest('.sheet,.cloud-layout,.plaza-layout');
  if(!scope||scope.dataset.pending)return;
  scope.dataset.pending='true';
  const content=el.innerHTML;
  const buttons=$$('button:enabled:not([data-act=goto])',scope);
  const fields=$$('input:enabled:not([readonly])',scope);
  for(const b of buttons)b.disabled=true;
  for(const field of fields)field.readOnly=true;
  if(label)el.innerHTML=`<i class="spinner" aria-hidden="true"></i><span>${esc(label)}</span>`;
  try{await job();}
  finally{
    delete scope.dataset.pending;
    for(const b of buttons)b.disabled=false;
    for(const field of fields)field.readOnly=false;
    el.innerHTML=content;
  }
}

export {passwordField,bindSecretForm,invalidate,clearSecrets};
function passwordField(id,label,hint,kind='current-password'){
  return `<div class="field">
    <label for="${id}">${esc(label)}</label>
    <div class="password-field">
      <input id="${id}" class="control" type="password" placeholder="${esc(hint)}" data-password
        autocomplete="${kind}" autocapitalize="off" spellcheck="false" autocorrect="off" required>
      <button type="button" data-act="revealPassword" aria-controls="${id}" aria-pressed="false" aria-label="显示${esc(label)}">显示</button>
    </div></div>`;
}
function setVisibility(button,visible){
  const input=$('input',button.parentElement);
  input.type=visible?'text':'password';
  button.textContent=visible?'隐藏':'显示';
  button.setAttribute('aria-pressed',String(visible));
  button.setAttribute('aria-label',button.textContent+$('label',button.closest('.field')).textContent);
}
function clearSecrets(form){
  for(const input of $$('[data-password]',form))input.value='';
  for(const button of $$('[data-act=revealPassword]',form))setVisibility(button,false);
}
function invalidate(form,text,input){
  const error=$('[role=alert]',form);
  error.textContent=text;error.hidden=false;
  if(input){input.setAttribute('aria-invalid','true');input.focus();}
  haptic('reject');
}
function resetErrors(form){
  $('[role=alert]',form).hidden=true;
  for(const input of $$('[aria-invalid]',form))input.removeAttribute('aria-invalid');
}
const minPasswordChars=6,maxPasswordChars=128;
const passwordRange=`${minPasswordChars} 至 ${maxPasswordChars}`;
function validPassword(value){
  const length=Array.from(value).length;
  return !!value.trim()&&length>=minPasswordChars&&length<=maxPasswordChars;
}
const passwordTip=`密码需为 ${passwordRange} 个字符，不能全为空白。`;

// 口令只从当前表单传给本机 API，不写入页面状态。每次请求结束后恢复遮挡并清空。
function bindSecretForm(form,validate,execute,ctx){
  form.oninput=()=>resetErrors(form);
  form.onsubmit=async event=>{
    event.preventDefault();
    const button=$('[type=submit]',form);
    if(button.disabled||ctx?.blocked)return;
    resetErrors(form);
    if(!validate())return;
    if(ctx)ctx.blocked=true;
    try{
      await runOnce(button,'正在提交…',async()=>{
        for(const control of $$('[data-act=revealPassword]',form))setVisibility(control,false);
        try{await execute();}
        finally{clearSecrets(form);}
      });
    }catch(e){
      if(form.isConnected)invalidate(form,messageOf(e));
    }finally{if(ctx)ctx.blocked=false;}
  };
}

export function accountForm(art,forPlaza=false){
  return `<section class="surface device-card auth-card">
    <div class="device-banner"><div><h2>题刷刷账号</h2><p>${forPlaza?'登录后将自动返回题库广场':'登录后可同步题库与学习记录'}</p></div>${art}</div>
    <div class="auth-body">
      ${chips('authMode',[['login','登录'],['register','注册']],'login','','segments')}
      <form id="cloudAuth" class="cloud-form" method="post" data-mode="login" novalidate>
        <div class="field"><label for="cloudUsername">用户名</label>
          <input class="control" id="cloudUsername" autocomplete="username" placeholder="输入用户名" autocapitalize="off"
            autocorrect="off" spellcheck="false" enterkeyhint="next" required>
          <small id="cloudNameHint" hidden>2 至 24 位，支持中文、字母、数字、下划线和短横线。字母不区分大小写。</small>
        </div>
        ${passwordField('cloudPassword','密码','输入密码')}
        <div class="field" id="inviteRow" hidden>
          <label for="cloudInvite">邀请码</label>
          <input id="cloudInvite" class="control" placeholder="12 位字母或数字" autocomplete="one-time-code" autocorrect="off"
            autocapitalize="off" spellcheck="false" enterkeyhint="go" aria-describedby="inviteHelp" required disabled>
          <small id="inviteHelp">邀请码 24 小时内有效，限用一次。站主可查看邀请关系和已同步的学习统计，不显示笔记正文。</small>
        </div>
        ${errorBox('cloudAuthError')}
        ${submitButton('authSubmit','登录')}
        <p class="auth-note">最多同时登录 ${sessionLimits.total} 台设备，手机最多 ${sessionLimits.phones} 台。<span id="inviteNote">注册需要邀请码。</span></p>
      </form>
    </div>
  </section>`;
}
function authMode(el){
  const form=$('#cloudAuth'), mode=el.dataset.value;
  if(!form||mode===form.dataset.mode)return;
  const card=form.closest('.auth-card');
  const start=card.getBoundingClientRect().height;
  stop(card);
  mark(el);
  clearSecrets(form);resetErrors(form);
  const register=mode==='register';
  form.dataset.mode=mode;
  $('#cloudNameHint',form).hidden=!register;
  $('#inviteNote',form).hidden=register;
  $('#inviteRow',form).hidden=!register;
  $('#cloudInvite',form).disabled=!register;
  $('#cloudInvite',form).value='';
  const password=$('#cloudPassword',form);
  password.autocomplete=register?'new-password':'current-password';
  password.placeholder=register?`设置 ${passwordRange} 位密码`:'输入密码';
  password.setAttribute('enterkeyhint',register?'next':'go');
  $('#authSubmit',form).textContent=register?'注册并登录':'登录';
  if(!reduced()){
    const end=card.getBoundingClientRect().height;
    animate(card,[{height:start+'px'},{height:end+'px'}],290);
    animate(form,[{transform:'translateX('+(register?10:-10)+'px)',opacity:.66},{transform:'none',opacity:1}],220);
  }
}
export function bindAccount(view){
  const form=$('#cloudAuth',view);if(!form)return;
  const name=$('#cloudUsername',form),pwd=$('#cloudPassword',form),invite=$('#cloudInvite',form);
  const code=()=>invite.value.replace(/[\s-]/g,'');
  bindSecretForm(form,()=>{
    if(!/^[a-zA-Z0-9_\u3400-\u4dbf\u4e00-\u9fff-]{2,24}$/u.test(name.value.trim())){
      return invalidate(form,'用户名需为 2 至 24 位，只能使用中文、字母、数字、下划线和短横线。',name);
    }
    if(!validPassword(pwd.value))return invalidate(form,passwordTip,pwd);
    if(form.dataset.mode==='register'&&!/^[a-zA-Z0-9]{12}$/.test(code())){
      return invalidate(form,'请填写管理员提供的 12 位邀请码，可包含分隔用的空格或短横线。',invite);
    }
    return true;
  },async()=>{
    const register=form.dataset.mode==='register';
    const result=await api(register?'cloud/register':'cloud/login',{
      username:name.value.trim(),password:pwd.value,...(register?{invite:code()}:{}),
    });
    if(!form.isConnected||state.route!=='cloud')return;
    invite.value='';state.cloud=result;
    haptic('confirm');
    if(state.args[0]==='plaza')go('plaza',true);else refresh(true);
    toast(register?'注册成功，已登录':'已登录');
  });
}

function manageAccount(){
  const c=state.cloud;
  sheet('账号管理',`<div class="device-info">${icon('verified',24)}
    <div><strong>${esc(c.username)}</strong><p>本机设备编号 ${Number(c.device_id)}</p></div></div>
    <div class="session-usage" role="status">
      <div>已登录设备<strong data-session-count="total"></strong></div>
      <div>其中手机<strong data-session-count="phones"></strong></div>
    </div>
    <p class="session-rule">平板只计入设备总数。手机超限时，最早登录的手机会退出。仅总数超限时，最早登录的设备会退出。</p>
    <div class="account-settings">
      ${btn('manageDevices','管理登录设备','phone','subtle full')}
      ${btn('changePassword','修改密码','edit','subtle full')}
      ${btn('logout','退出登录','','primary full')}
      ${c.role==='owner'?'':btn('beginCloseAccount','注销账号','','plain red full')}
    </div>`);
  refreshDeviceCounts();
}

async function logout(el){
  if(top())dismiss(undefined,true);
  if(!await ask('退出登录？','退出后会显示访客记录，并隐藏新版下载的广场副本。重新登录后可以继续练习和同步。','退出登录'))return;
  const button=el.isConnected?el:$('.account-control [data-act=logout]');
  if(!button)return;
  await runOnce(button,'退出中',async()=>{
    await api('cloud/unpair',{});
    if(button.isConnected){refresh(true);toast('已退出登录');}
  });
}
function changePassword(){
  dismiss(undefined,true);
  const ctx=sheet('修改密码',`<form class="cloud-form" id="passwordForm" method="post" novalidate>
    <p class="body-copy">修改成功后，其他设备会退出登录，本机保持登录。</p>
    ${passwordField('currentPassword','当前密码','输入当前密码')}
    ${passwordField('newPassword','新密码',`设置 ${passwordRange} 位新密码`,'new-password')}
    ${errorBox('passwordError')}${submitButton('changePasswordSubmit','确认修改')}</form>`);
  const form=$('form',ctx.el),current=$('#currentPassword',form),next=$('#newPassword',form);
  ctx.done.then(()=>clearSecrets(form));
  bindSecretForm(form,()=>{
    if(!current.value)return invalidate(form,'请输入当前密码。',current);
    if(!validPassword(next.value))return invalidate(form,passwordTip,next);
    if(current.value===next.value)return invalidate(form,'新密码不能与当前密码相同。',next);
    return true;
  },async()=>{
    await api('cloud/password',{current_password:current.value,new_password:next.value});
    if(top()===ctx){dismiss(undefined,true);haptic('confirm');toast('密码已修改，其他设备已退出登录');}
  },ctx);
}
async function beginCloseAccount(){
  dismiss(undefined,true);
  const warning='此账号的云端题库、广场发布内容和学习记录将永久删除。本机题库保留，本机的账号学习记录会清除。其他设备的登录失效，已下载的题库副本无法收回。';
  if(!await ask('确定要注销账号？',warning,'继续注销',true))return;
  const ctx=sheet('确认注销账号',`<form class="cloud-form" id="closeAccountForm" method="post" novalidate>
    <p class="body-copy">即将永久注销账号「${esc(state.cloud.username)}」。${warning}</p>
    ${passwordField('closePassword','账号密码','重新输入当前密码')}
    <div class="field"><label for="closeConfirm">请输入“注销”二字确认</label>
      <input id="closeConfirm" class="control" autocomplete="off" placeholder="注销" spellcheck="false" required>
    </div>
    ${errorBox('closeAccountError')}${submitButton('closeAccountSubmit','永久注销账号','danger')}</form>`);
  const form=$('form',ctx.el),password=$('#closePassword',form),confirm=$('#closeConfirm',form);
  ctx.done.then(()=>clearSecrets(form));
  bindSecretForm(form,()=>{
    if(!password.value)return invalidate(form,'请重新输入当前密码。',password);
    if(confirm.value!=='注销')return invalidate(form,'请准确输入“注销”二字。',confirm);
    return true;
  },async()=>{
    await api('cloud/close-account',{password:password.value,confirm:confirm.value});
    if(top()===ctx){dismiss(undefined,true);refresh(true);toast('账号已注销，本机题库保留');}
  },ctx);
}

function storageSize(value){
  const bytes=Math.max(0,Number(value)||0);
  if(bytes<1024)return number(bytes)+' B';
  const unit=bytes<1048576?1024:1048576;
  return Number((bytes/unit).toFixed(1))+(unit===1024?' KiB':' MiB');
}
function quotaPanel(data){
  const {used_bytes,quota_bytes,max_banks,banks}=data;
  if(!quota_bytes||used_bytes==null)return '';
  const count=max_banks?`${number(banks.length)} / ${number(max_banks)} 个题库`:`${number(banks.length)} 个题库`;
  return `<div class="surface quota-panel"><div class="between"><small>${count}</small>
    <small>${storageSize(used_bytes)} / ${storageSize(quota_bytes)}</small></div>
    ${meter(Math.round(100*used_bytes/quota_bytes))}</div>`;
}
function localRow(b,c){
  if(b.source==='plaza')return `<div class="row cloud-item"><span class="row-text"><strong>${esc(b.name)}</strong><small>广场副本 · ${number(b.question_count)} 题</small></span>${btn('goto','练习','play','soft mini',`data-to="bank/${Number(b.id)}"`)}</div>`;
  const limit=c.device_id&&b.question_count>20000;
  const label=number(b.question_count)+' 题'+(!b.question_count?' · 暂无题目':limit?' · 超过 20,000 题上限':!c.configured?' · 连接后可上传':'');
  return `<div class="row cloud-item"><span class="row-text"><strong>${esc(b.name)}</strong><small>${label}</small></span>
    ${btn('sendBank','上传','upload','soft mini',`data-id="${Number(b.id)}" ${b.question_count&&!limit?'data-uploadable':''} disabled`)}</div>`;
}
function remoteRow(b){
  const id=Number(b.id),attr=`data-id="${id}"`;
  const account=!!state.cloud.username;
  const detail=[number(b.question_count)+' 题',storageSize(b.size),String(b.updated_at||'').slice(0,10)].filter(Boolean);
  const visible=account&&b.published;
  const badge=account?tag(visible?'已发布':'私有',visible?'green':''):'';
  return `<article class="cloud-item remote-bank">
    <div class="between"><h3>${esc(b.name)}</h3>${badge}</div>
    <small>${esc(detail.join(' · '))}${visible?' · '+number(b.downloads)+' 次下载':''}</small>
    <div class="remote-actions">
      ${btn('getBank','下载','download','soft mini',attr)}
      ${account?btn('publishBank',visible?'撤回发布':'发布到广场','','subtle mini',attr):''}
      ${iconBtn('deleteRemote','delete','删除云端题库「'+b.name+'」',attr,'red')}
    </div>
  </article>`;
}
export function cloudLists(c,banks,targetId){
  const chosen=banks.find(b=>b.id===targetId);
  const selected=chosen?section('已选择的本机题库')+lines(localRow(chosen,c)):'';
  if(chosen)banks=banks.filter(b=>b!==chosen);
  const remote=c.configured?section('云端题库',btn('reloadCloud','刷新','refresh','plain'))+
    (c.username?'<p class="hint-gap cloud-private">上传默认仅自己可见。发布到广场后，已登录的用户可以下载。</p>':'')+
    '<div id="remoteList"></div>':'';
  const local=banks.length?lines(banks.map(b=>localRow(b,c)).join('')):
    empty('banks','本机还没有题库','先导入题库，或去广场下载一份。',btn('goto','导入题库','download','soft','data-to="import"'));
  if(chosen&&!banks.length)return selected+remote;
  return selected+remote+section(chosen?'其他本机题库':'本机题库',`<small>${number(banks.length)} 个</small>`)+`<div id="localList">${local}</div>`;
}
function syncUploads(){
  const ready=$('#remoteList')?.dataset.ready==='true';
  for(const button of $$('.cloud-layout [data-uploadable]'))button.disabled=!ready;
}

let remoteSeq=0;
export async function loadRemote(){
  const box=$('#remoteList');if(!box)return;
  const seq=++remoteSeq,status=$('#deviceStatus');
  const current=()=>box.isConnected&&seq===remoteSeq&&state.route==='cloud';
  const setStatus=(value,tone)=>{if(status){status.textContent=value;status.dataset.tone=tone;}};
  setStatus('正在连接','busy');
  state.remoteBanks=[];box.dataset.ready='false';syncUploads();
  box.innerHTML=loading('正在读取云端题库…');
  try{
    const data=await api('cloud/remote');
    if(!current())return;
    if(!Array.isArray(data.banks))throw Error('未能读取云端列表，请重试。');
    state.remoteBanks=data.banks;
    box.innerHTML=quotaPanel(data)+(data.banks.length?lines(data.banks.map(remoteRow).join('')):
      empty('cloud','云端还没有题库','选择本机题库并上传。'));
    setStatus('已连接','online');
    box.dataset.ready='true';syncUploads();
  }catch(e){
    if(!current())return;
    setStatus('未连接','offline');
    const recover=state.cloud.username?btn('logout','退出登录','','plain'):
      state.cloud.device_id?btn('manageDevice','连接管理','','plain'):'';
    box.innerHTML=`<div class="surface cloud-error">
      <p role="alert">${esc(messageOf(e))}</p>
      <div class="flex-links">${btn('reloadCloud','重试','refresh','soft mini')}${recover}</div>
    </div>`;
  }
}
const findRemote=el=>state.remoteBanks.find(b=>Number(b.id)===Number(el.dataset.id));
async function updateRemote(el,label,request){
  if(!el.isConnected||$('#remoteList')?.dataset.ready!=='true')return;
  await runOnce(el,label,async()=>{
    try{
      const message=await request();
      if(!el.isConnected||state.route!=='cloud')return;
      toast(message);haptic('confirm');
    }catch(e){
      if(!el.isConnected||state.route!=='cloud')return;
      toast(messageOf(e),'error');haptic('reject');
    }
    // 冲突时同样重新获取最新版本，下一次确认必须以刷新后的数据为准。
    await loadRemote();
  });
  if(state.route==='cloud')syncUploads();
}
async function sendBank(el){
  const bank=state.localBanks.find(b=>b.id===Number(el.dataset.id));
  if(!bank?.question_count)return;
  const other=state.remoteBanks.find(b=>b.name===bank.name);
  if(other){
    const body=`本机的 ${number(bank.question_count)} 题将覆盖云端「${bank.name}」的 ${number(other.question_count)} 题，原内容无法恢复。`+
      (other.published?'覆盖后会自动从广场撤下，需重新确认才能发布。':'');
    if(!await ask('覆盖云端同名题库？',body,'覆盖上传',true))return;
  }
  await updateRemote(el,'上传中',async()=>{
    const d=await api('cloud/upload',{bank_id:bank.id,replace_remote_id:other?.id,expected_revision:other?.revision});
    return '已上传 '+number(d.question_count)+' 题'+(other?.published?'，已从广场撤下':'');
  });
}
async function publishBank(el){
  const b=findRemote(el);
  if(!b||!state.cloud.username)return;
  if(!Number.isSafeInteger(b.revision))return toast('题库版本信息缺失，请刷新后重试。','error');
  const publish=!b.published;
  const body=publish?
    `请确认你有权分享「${b.name}」。已登录的用户可以下载整份题库，包括题目、答案、解析和来源等。广场不展示账号名。覆盖上传会自动撤下发布，已下载的副本无法收回。`:
    `撤回后，其他人无法再从广场下载「${b.name}」。你的云端题库和已下载的副本都会保留。`;
  if(!await ask(publish?'发布到题库广场？':'撤回发布？',body,publish?'确认发布':'确认撤回'))return;
  await updateRemote(el,publish?'发布中':'撤回中',async()=>{
    await api('cloud/publish',{remote_id:Number(b.id),published:publish,revision:b.revision});
    return publish?'已发布到题库广场':'已撤回发布，题库转为私有';
  });
}
async function deleteRemote(el){
  const b=findRemote(el);if(!b)return;
  const body=`将永久删除云端的「${b.name}」。${b.published?'广场中的这份题库也会下架。':''}已下载的本机副本会保留。`;
  if(!await ask('删除云端题库？',body,'删除',true))return;
  await updateRemote(el,'',async()=>{
    const suffix=Number.isSafeInteger(b.revision)?'?revision='+b.revision:'';
    await api('cloud/remote/'+Number(b.id)+suffix,undefined,'DELETE');
    return '已删除云端题库';
  });
}
async function downloadBank(el,publicBank=false){
  const path=publicBank?'cloud/plaza/download':'cloud/download';
  const current=()=>el.isConnected&&state.route===(publicBank?'plaza':'cloud');
  await runOnce(el,'下载中',async()=>{
    try{
      const d=await api(path,{remote_id:Number(el.dataset.id)});
      if(!current())return;
      save('bank',d.bank_id);go('bank/'+d.bank_id);haptic('confirm');
      toast('已下载 '+number(d.imported)+' 题，已创建本机副本');
    }catch(e){
      if(!current())return;
      if(publicBank){
        if(plazaLoginRequired(e))return;
        const error=$('[role=alert]',el.closest('.plaza-card'));
        error.hidden=false;error.textContent=messageOf(e);
      }else{
        toast(messageOf(e),'error');
        await loadRemote();
      }
    }
  });
  if(!publicBank&&state.route==='cloud')syncUploads();
}

// 查询只在同一次账号登录中保留，访客和其他账号都看不到上次的搜索词。
let plazaKind='',plazaDays='0',plazaScope='all',plazaQuery='',plazaNumber=1,plazaDevice=0,plazaRequest,plazaTimer;
function resetPlaza(){
  clearTimeout(plazaTimer);plazaRequest?.abort();
  plazaKind='';plazaDays='0';plazaScope='all';plazaQuery='';plazaNumber=1;plazaDevice=0;
}
function plazaLogin(c){
  const expired=!!c.username,paired=!expired&&!!c.device_id;
  const custom=c.configured&&!c.device_id;
  const hint=expired?'请重新登录后继续浏览和下载。':
    paired?'设备配对仅支持原有云题库。请先在「连接管理」中解除配对，再登录题刷刷账号。':
    custom?'请先在「服务器设置」中断开其他服务器，再登录题刷刷账号。':
    '登录题刷刷账号后，就能浏览、搜索和下载其他用户分享的题库。';
  const label=expired?'重新登录':paired?'管理设备配对':custom?'管理服务器':'登录或注册';
  const action=btn(expired?'reloginPlaza':'goto',label,'me','primary',
    `data-to="cloud/plaza" data-device="${Number(c.device_id)||0}"`);
  return `<section class="surface" id="plazaLogin">${empty('plaza',expired?'登录已失效':'登录后使用题库广场',
    hint+'新版下载的广场副本会保留在本机，登录后可继续练习。',action)}</section>`;
}
function plazaLoginRequired(error){
  if(error.status!==401)return false;
  resetPlaza();
  $('.plaza-layout').innerHTML=plazaLogin(state.cloud);
  window.scrollTo(0,0);
  return true;
}
async function reloginPlaza(el){
  await runOnce(el,'正在切换…',async()=>{
    // 只清理本次已失效的登录，其他窗口重新登录后直接刷新广场。
    const c=await api('settings/cloud');
    if(!el.isConnected||state.route!=='plaza')return;
    if(c.device_id!==Number(el.dataset.device))return refresh(true);
    await api('cloud/unpair',{});
    if(el.isConnected&&state.route==='plaza')go('cloud/plaza');
  });
}
const tones=['blue','purple','green','orange','rose'];
function cover(color){
  return `<span class="book ${tones.includes(color)?color:'blue'}" aria-hidden="true"><i></i>${icon('bookmark',14,true)}</span>`;
}
function plazaIntro(value){
  const description=String(value||'').replace(/\s+/g,' ').trim();
  if(!description)return '';
  const chars=Array.from(description);
  if(chars.length<=76)return `<p class="plaza-description">${esc(description)}</p>`;
  return `<details class="plaza-description"><summary>
    <span class="plaza-excerpt">${esc(chars.slice(0,76).join(''))}… </span>
    <span class="intro-toggle"><span>展开简介</span><span>收起简介</span>${icon('down',15)}</span>
    </summary><p>${esc(description)}</p></details>`;
}
async function trial(el){
  const device=plazaDevice;
  let data;
  try{data=await api('cloud/plaza/'+el.dataset.id+'/trial');}
  catch(e){if(el.isConnected&&!plazaLoginRequired(e))throw e;return;}
  if(!el.isConnected||device!==plazaDevice)return;
  const list=data.questions, ctx=sheet('广场试做','');
  let i=0;
  function draw(){
    const q=list[i];
    const options=q.qtype==='judge'?['对','错'].map(key=>({key,text:key==='对'?'正确':'错误'})):q.options;
    const inline=options.length&&q.qtype!=='word_bank';
    const fields=options.map(o=>`<label><input type="${q.qtype==='multiple'?'checkbox':'radio'}" name="trialPick" value="${esc(o.key)}">${esc(o.key)}　${esc(o.text)}</label>`).join('');
    $('.sheet-body',ctx.el).innerHTML=`<div class="trial"><small>${i+1} / ${list.length} · ${esc(types[q.qtype])} · 不计入学习记录</small>
      ${q.passage?`<p class="trial-passage">${esc(q.passage)}</p>`:''}<h3>${esc(q.stem)}</h3>
      ${inline?fields:`${q.qtype==='word_bank'?`<p>${options.map(o=>esc(o.key)+' '+esc(o.text)).join('　')}</p>`:''}${area('trialAnswer','','写下答案再核对',3)}`}
      <div class="trial-feedback" hidden></div>${btn('trialStep','核对答案','','primary full')}</div>`;
    $('.sheet-body',ctx.el).scrollTop=0;
  }
  ctx.step=button=>{
    const q=list[i],feedback=$('.trial-feedback',ctx.el);
    if(feedback.hidden){
      const chosen=$$('#overlays .trial input:checked').map(e=>e.value).join(',')||$('#trialAnswer',ctx.el)?.value.trim();
      if(!chosen)return toast('请先作答');
      feedback.innerHTML=`<b>参考答案　${esc(formatAnswer(q,q.answer))}</b>${q.explanation?`<p>${esc(q.explanation)}</p>`:''}`;
      feedback.hidden=false;button.textContent=i+1===list.length?'结束试做':'下一题';
      for(const field of $$('input,textarea',ctx.el))field.disabled=true;
      feedback.scrollIntoView({block:'nearest'});
    }else if(++i<list.length)draw();else dismiss();
  };
  draw();
}
function plazaCard(b){
  const id=Number(b.id);
  const date=String(b.updated_at||b.published_at||'').slice(0,10);
  return `<article class="surface plaza-card">
    <div class="plaza-title">${cover(b.color)}
      <div><h3>${esc(b.name)}</h3><small>${number(b.question_count)} 题 · ${storageSize(b.size)}</small></div>
    </div>
    ${plazaIntro(b.description)}
    ${qualityCard(b)}
    <div class="between plaza-footer">
      <small>${date?esc(date)+' 更新<br>':''}${number(b.downloads)} 次下载</small>
      <div class="trial-tools">${btn('plazaTrial','试做','','plain mini',`data-id="${id}"`)}
      ${btn('getPlazaBank','下载到本机','download','soft mini',`data-id="${id}"`)}</div>
    </div>
    ${errorBox('plazaDownloadError'+id)}
  </article>`;
}
function plazaResults(data){
  const total=Number(data.total)||0,pages=Math.max(1,Math.ceil(total/data.page_size));
  const filtered=plazaQuery||plazaKind||plazaDays!=='0';
  const heading=filtered?'搜索结果':({favorites:'我的收藏',subscriptions:'我的订阅',updates:'订阅更新'})[plazaScope]||'最新发布';
  const backAll=filtered?btn('clearPlaza','查看全部','','plain'):'';
  const summary=`<span class="plaza-count"><small>共 ${number(total)} 个</small>${backAll}${iconBtn('reloadPlaza','refresh','刷新公开题库')}</span>`;
  const items=data.banks.length?`<div class="library-grid plaza-grid">${data.banks.map(plazaCard).join('')}</div>`:
    filtered?empty('search','没有匹配的题库','试试更短的关键词，或查看全部公开题库。'):
    plazaScope==='favorites'?empty('bookmark','还没有公开的收藏','点题库下的「收藏」，下次从这里找回。'):
    plazaScope==='subscriptions'?empty('refresh','还没有公开的订阅','订阅后，题库有新修订时会在广场提醒。'):
    plazaScope==='updates'?empty('check','没有未读的修订','新修订会出现在这里，已下载的题库可以先对比再更新。'):
    empty('banks','广场还没有公开题库','在云题库中选择一份题库，即可发布到广场。',btn('goto','前往云题库','cloud','soft','data-to="cloud"'));
  const pager=pages>1?`<nav class="pager plaza-pager" aria-label="广场翻页">
    ${btn('plazaPage','上一页','back','subtle mini',`data-page="${plazaNumber-1}" ${plazaNumber<=1?'disabled':''}`)}
    <span>${number(plazaNumber)} / ${number(pages)}</span>
    ${btn('plazaPage','下一页','next','subtle mini',`data-page="${plazaNumber+1}" ${plazaNumber>=pages?'disabled':''}`)}
  </nav>`:'';
  return qualityHeader(data)+section(heading,summary)+items+pager;
}
async function loadPlaza(query,page,move=false){
  clearTimeout(plazaTimer);
  const box=$('#plazaList');if(!box||state.route!=='plaza')return;
  plazaRequest?.abort();
  const controller=plazaRequest=new AbortController();
  const current=()=>box.isConnected&&!controller.signal.aborted&&state.route==='plaza';
  plazaQuery=query;plazaNumber=page;
  const input=$('#plazaSearch');
  input.value=query;$('#plazaSearchError').hidden=true;input.removeAttribute('aria-invalid');
  box.innerHTML=loading('正在读取公开题库…');
  if(move)window.scrollTo(0,0);
  try{
    const params=new URLSearchParams({q:query,page,scope:plazaScope});
    if(plazaKind)params.set('kind',plazaKind);
    if(plazaDays!=='0')params.set('days',plazaDays);
    const data=await api('cloud/plaza?'+params,undefined,undefined,controller.signal);
    if(!current()||input.value.trim()!==query)return;
    if(!Array.isArray(data.banks)||!(data.page_size>0))throw Error('未能读取题库广场，请重试。');
    if(!data.quality&&plazaScope!=='all'){
      plazaScope='all';toast('当前服务器仅支持浏览，已切换到全部题库。');
    }
    $('#plazaTools').hidden=false;
    const last=Math.max(1,Math.ceil(data.total/data.page_size));
    if(!data.banks.length&&page>last)return loadPlaza(query,last);
    plazaNumber=Number(data.page)||page;
    box.innerHTML=plazaResults(data);
    bindQuality(box,data,{
      scope:plazaScope,login:plazaLoginRequired,reload:()=>loadPlaza(plazaQuery,plazaNumber),
      change:async scope=>{
        if(scope===plazaScope)return;
        plazaScope=scope;
        if(scope==='updates'){
          await clearPlazaFilters(false);
          if(box.isConnected&&state.route==='plaza'&&plazaScope===scope){
            $('#pqHeader',box)?.scrollIntoView({block:'start',behavior:reduced()?'instant':'smooth'});
          }
          return;
        }
        return loadPlaza(input.value.trim(),1);
      },
    });
    for(const [i,card] of $$('.plaza-card',box).slice(0,4).entries()){
      animate(card,[{opacity:.46,transform:'translateY(9px)'},{opacity:1,transform:'none'}],280,undefined,25*i);
    }
  }catch(e){
    if(!current()||plazaLoginRequired(e))return;
    box.innerHTML=empty('error','暂时无法打开广场',messageOf(e),
      btn('reloadPlaza','重试','refresh','soft')+(query?btn('clearPlaza','查看全部','','plain'):''));
  }
}
function clearPlazaFilters(move=true){
  plazaKind=$('#plazaKind').value='';plazaDays=$('#plazaDays').value='0';
  return loadPlaza('',1,move);
}
async function plazaPage(){
  const c=await api('settings/cloud');
  const signedIn=c.username&&c.account_id>0&&c.device_id>0&&c.has_token&&c.base_url===c.default_url;
  const heading=header('题库广场','',btn('goto','云题库','cloud','glass-btn','data-to="cloud"'),'banks');
  if(!signedIn||plazaDevice!==c.device_id)resetPlaza();
  if(!signedIn)return heading+`<div class="plaza-layout">${plazaLogin(c)}</div>`;
  return {
    html:heading+
      `<div class="plaza-layout">
        <section class="surface plaza-hero" id="plazaTools" hidden>
          <div class="between">
            <div><h2>公开题库</h2><p>每次下载会新增本机副本。</p></div>
            <div class="plaza-books" aria-hidden="true">${cover('purple')}${cover('blue')}</div>
          </div>
          <form id="plazaFind" role="search">
            ${searchBox('plazaSearch','题库名、章节或知识点',plazaQuery)}
            ${submitButton('plazaSubmit','搜索')}
          </form>
          <div class="plaza-filter">
            <label>题型${select('plazaKind',[['','全部题型'],...Object.entries(types)],plazaKind)}</label>
            <label>更新时间${select('plazaDays',[[0,'不限时间'],[7,'近 7 天'],[30,'近 30 天'],[90,'近 90 天']],plazaDays)}</label>
          </div>
          ${errorBox('plazaSearchError')}
        </section>
        <div id="plazaList"></div>
      </div>`,
    mount(view){
      state.cloud=c;plazaDevice=c.device_id;
      const form=$('#plazaFind',view),input=$('#plazaSearch',view),error=$('#plazaSearchError',view);
      let composing=false;
      function lookup(manual=false){
        clearTimeout(plazaTimer);
        if(composing||!input.isConnected||$('#plazaSubmit',form).disabled)return;
        const query=input.value.trim();
        if(Array.from(query).length>64){
          error.textContent='搜索关键词最多 64 个字符。';error.hidden=false;
          input.setAttribute('aria-invalid','true');input.focus();return;
        }
        if(manual)input.blur();
        loadPlaza(query,1,manual);
      }
      $('#plazaKind',view).onchange=$('#plazaDays',view).onchange=()=>{
        plazaKind=$('#plazaKind',view).value;plazaDays=$('#plazaDays',view).value;lookup();
      };
      form.onsubmit=e=>{e.preventDefault();lookup(true);};
      const changed=()=>{
        input.removeAttribute('aria-invalid');error.hidden=true;
        clearTimeout(plazaTimer);plazaRequest?.abort();
        if(!composing)plazaTimer=setTimeout(()=>lookup(),input.value.trim()?360:80);
      };
      input.oncompositionstart=()=>{composing=true;clearTimeout(plazaTimer);};
      input.oncompositionend=()=>{composing=false;changed();};
      input.oninput=changed;
      // 其他窗口可能已退出，回到前台时先重新校验，再显示列表。
      const visibility=()=>{
        if(document.hidden){
          clearTimeout(plazaTimer);plazaRequest?.abort();
          $('.plaza-layout',view).hidden=true;
        }else refresh(false);
      };
      document.addEventListener('visibilitychange',visibility);
      loadPlaza(plazaQuery,plazaNumber);
      return ()=>{
        clearTimeout(plazaTimer);plazaRequest?.abort();
        document.removeEventListener('visibilitychange',visibility);
      };
    },
  };
}

pages({plaza:plazaPage});
actions({
  authMode,revealPassword:el=>setVisibility(el,el.getAttribute('aria-pressed')!=='true'),
  manageAccount,manageDevices,changePassword,beginCloseAccount,logout,
  sendBank,getBank:el=>downloadBank(el),publishBank,deleteRemote,reloadCloud:loadRemote,
  reloginPlaza,getPlazaBank:el=>downloadBank(el,true),
  reloadPlaza:()=>loadPlaza(plazaQuery,plazaNumber),
  plazaTrial:trial,trialStep:el=>top().step(el),
  clearPlaza:()=>clearPlazaFilters(),
  plazaPage:el=>loadPlaza(plazaQuery,Number(el.dataset.page),true),
});
