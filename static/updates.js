import { $,api,actions,btn,icon,esc,loading,sheet,top,pref,save,state,toast,copy } from './kit.js';

export const installed='3.6.0';
const device=!!window.TssUI;
function markSeen(code){if(!Number.isSafeInteger(code)||code<=Number(pref('releaseSeen',0)))return;save('releaseSeen',code);window.TssUI?.releaseSeen?.(code);}
let newest,active,controller,timer,nextAfter=0,delay=15,fromNotification=false,localBuild;
// 同一版本名可能有多个构建。只区分提示文案，可用性与最低版本仍由本机服务判断。
const buildLabel=(version,code)=>version+(Number.isSafeInteger(code)?' · 构建 '+code:'');
const currentBuild=d=>esc(d?buildLabel(d.current||installed,d.code):localBuild||installed);
const revision=d=>d?.latest&&d.latest.version===(d.current||installed)&&d.latest.code>d.code;
let started=false,lockPanel,required,checkingPolicy;
export const updateLocked=()=>!!lockPanel;
const enabled=()=>pref('updateAlerts','on')!=='off';
const canAlert=()=>!updateLocked()&&!document.hidden&&!top()&&['home','me','banks','stats','wrong'].includes(state.route);

// 强制更新在普通弹窗栈之外。旧弹窗的关闭动画、路由恢复及提醒开关不能解除限制。
function lockApplication(){
  if(lockPanel)return;
  window.dispatchEvent(new CustomEvent('tsbeforelock'));
  $('#releaseNotice')?.remove();
  lockPanel=document.createElement('section');
  lockPanel.id='mandatoryUpdate';
  lockPanel.setAttribute('role','alertdialog');
  lockPanel.setAttribute('aria-modal','true');
  lockPanel.setAttribute('aria-labelledby','requiredTitle');
  lockPanel.setAttribute('aria-describedby','requiredHint');
  lockPanel.tabIndex=-1;
  document.body.append(lockPanel);
  document.documentElement.classList.add('update-required');
  for(const id of ['#shell','#overlays','#toast']){
    const el=$(id);
    if(el)el.inert=true;
  }
  document.title='请更新题刷刷';
  document.addEventListener('keydown',e=>{
    if(e.key==='Escape'){e.preventDefault();e.stopImmediatePropagation();}
    if(e.key!=='Tab')return;
    const targets=Array.from(lockPanel.querySelectorAll('a[href],button:enabled')).filter(el=>el.offsetWidth);
    const first=targets[0],last=targets[targets.length-1];
    if(!first||!targets.includes(document.activeElement)||document.activeElement===(e.shiftKey?first:last)){
      e.preventDefault();(e.shiftKey?last:first)?.focus();
    }
    e.stopImmediatePropagation();
  },true);
}
function requiredMessage(text){
  const status=$('#mandatoryUpdate .required-status');
  if(status)status.textContent=text;
}
function busy(on){
  const retry=$('#mandatoryUpdate .required-retry');
  if(!retry)return;
  retry.disabled=on;
  retry.setAttribute('aria-busy',String(on));
  retry.textContent=on?'检查中…':'重新检查';
}
async function copyRequiredDigest(){
  const field=$('.required-digest',lockPanel);
  if(!field)return;
  const value=field.textContent;
  try{
    await navigator.clipboard.writeText(value);
  }catch{
    field.hidden=false;
    const range=document.createRange();range.selectNodeContents(field);
    const selection=window.getSelection();
    selection.removeAllRanges();selection.addRange(range);
    let copied=false;
    try{copied=document.execCommand('copy');}catch{}
    if(!copied){field.scrollIntoView({block:'nearest'});requiredMessage('已选中校验值，请手动复制。');return;}
    selection.removeAllRanges();field.hidden=true;
  }
  requiredMessage('已复制安装包 SHA-256 校验值。');
}
function downloadFor(d){
  // 下载地址只取本机服务按版本生成的固定路径，不从偏好、通知或查询参数中读取。
  const target=d?.android_url,release=d?.latest;
  if(!target||!Number.isSafeInteger(release?.code))return '';
  const path=`/releases/${release.code}/android.apk`;
  if(target==='https://akun.uno/tishuashua'+path)return target;
  if(/^http:\/\/127\.0\.0\.1:\d+$/.test(target.slice(0,-path.length))&&target.endsWith(path))return target;
  return '';
}
function showRequired(d){
  const r=d?.latest,href=downloadFor(d),file=r?.android;
  const usable=href&&file&&Number.isSafeInteger(file.bytes)&&file.bytes>0&&/^[a-f0-9]{64}$/i.test(file.sha256)&&Array.isArray(r.notes);
  if(required&&(!usable||r.code<required.latest.code))return;
  if(required&&JSON.stringify(r)===JSON.stringify(required.latest))return;
  lockApplication();
  if(usable)required=d;
  lockPanel.dataset.code=usable?String(r.code):'';
  lockPanel.innerHTML=`<div class="required-body">
    <div class="required-intro">
      <div class="required-orbit"><img src="/static/orbit.webp" alt="" width="80" height="80"></div>
      <p class="required-version">题刷刷${usable?' '+esc(buildLabel(r.version,r.code)):''}</p>
      <h1 id="requiredTitle">更新后继续使用</h1>
      <p id="requiredHint">${revision(d)?'本次修订为必需更新。':''}请直接覆盖安装，保留本机题库和学习记录。</p>
    </div>
    ${usable?`<section class="required-notes"><h2>更新内容<small>${esc(r.published)}</small></h2>
      <ul>${r.notes.map(n=>`<li>${esc(n)}</li>`).join('')}</ul>
      <button type="button" class="required-copy">复制安装包 SHA-256 ${icon('copy',16)}</button>
      <code class="required-digest" hidden>${esc(file.sha256)}</code></section>`:''}
    <p class="required-current">当前版本 ${currentBuild(d)} · Android</p>
    </div><div class="required-foot">
      <p class="required-status" role="status" aria-live="polite"></p>
      <div class="required-actions">
        ${usable?`<a class="btn primary full required-download" href="${esc(href)}" rel="noreferrer" referrerpolicy="no-referrer">${icon('download',20)}下载安装包 · ${(file.bytes/1048576).toFixed(1)} MB</a>`:''}
        <button type="button" class="required-retry btn ${usable?'plain':'primary full'}">重新检查</button>
      </div>
    </div>`;
  $('.required-retry',lockPanel).onclick=()=>checkNow();
  $('.required-copy',lockPanel)?.addEventListener('click',copyRequiredDigest);
  if(!usable)requiredMessage('正在获取最新安装包…');
  lockPanel.focus({preventScroll:true});
  if(!window.tssContentReady){window.tssContentReady=true;window.TssUI?.contentReady?.();}
}

// 只有在线核验得到的同版或更高版本清单才能撤回强制要求。离线、静默和旧响应均不解锁。
function consume(d,online=false){
  if(Number.isSafeInteger(d?.code))localBuild=buildLabel(d.current||installed,d.code);
  if(d?.mandatory===true||d?.latest?.min_code>d?.code){
    showRequired(d);
    return;
  }
  if(updateLocked()){
    if(online&&d?.mandatory===false&&Number.isSafeInteger(d.latest?.min_code)
        &&Number.isSafeInteger(d.latest.code)&&d.latest.code>=(required?.latest.code||d.code)){
      location.reload();
    }
    return;
  }
  if(d?.latest){
    newest=d;
    nextAfter=d.latest.notify?Math.max(d.latest.code,d.code):d.code;
  }
}
function jobEnabled(){
  try{return !!window.TssUI?.updateJobEnabled?.();}catch{return false;}
}
function syncOptions(){
  for(const el of document.querySelectorAll('[data-act=toggleUpdates]'))el.setAttribute('aria-checked',enabled());
  for(const el of document.querySelectorAll('[data-act=backgroundUpdates]'))el.setAttribute('aria-checked',jobEnabled());
  for(const el of document.querySelectorAll('.release-choice'))$('.switch',el)?.setAttribute('aria-checked',el.getAttribute('aria-checked'));
  const row=$('[data-act=backgroundUpdates]');if(row)row.disabled=!enabled();
}
function preferences(){
  const toggle=(act,title,description,on)=>`<button class="release-choice" data-act="${act}" role="switch" aria-checked="${on}"><span><b>${title}</b><small>${description}</small></span><i class="switch" aria-hidden="true" aria-checked="${on}"></i></button>`;
  return `<div class="release-options">${toggle('toggleUpdates','接收更新提醒','普通提醒会等到练习结束后再显示。关闭后仍会检查必需更新。',enabled())}
    ${device?toggle('backgroundUpdates','后台通知','允许系统定期检查更新。提醒时间由系统安排。',jobEnabled()):''}</div>`;
}
function showResult(ctx,d){
  const r=d.latest,file=r.android;
  const available=d.available,download=downloadFor(d),revised=available&&revision(d);
  if(available&&!download)throw Error('安装包地址不可用，请稍后重试。');
  $('.sheet-body',ctx.el).innerHTML=`<div class="release-card">
    <img src="/static/orbit.webp" width="72" height="72" alt="">
    <h2>${!available?'已是最新版本':revised?'发现可选修订版':'发现新版本 '+esc(r.version)}</h2>
    <p>当前版本 ${currentBuild(d)}</p>
    ${available?`<p>可选更新 ${esc(buildLabel(r.version,r.code))}</p>`:''}</div>
    <div class="release-log"><h3>${esc(r.version)} 更新内容 <small>${esc(r.published)}</small></h3>
    <ul>${r.notes.map(n=>`<li>${esc(n)}</li>`).join('')}</ul>
    ${available?`<p class="hint-gap">${revised?'当前版本仍可使用，建议安装此修订版。':''}请用浏览器下载安装包，按系统提示覆盖安装。</p>
      <button class="more" data-act="copyDigest">复制安装包 SHA-256 ${icon('copy',15)}</button>`:''}</div>${btn('changes','全部更新记录','history','plain full')}${preferences()}`;
  $('.sheet-foot',ctx.el).innerHTML=available?
    `<a class="btn primary full" href="${esc(download)}" rel="noreferrer" referrerpolicy="no-referrer">${icon('download',20)}下载安装包 · ${(file.bytes/1048576).toFixed(1)} MB</a>`:
    btn('dismiss','完成','','primary full');
  ctx.digest=file.sha256;
  syncOptions();
}
async function changes(){
  const {default:records}=await import('./changes.js');
  const [latest,...older]=records;
  const items=v=>`<ul>${v.notes.map(note=>`<li>${esc(note)}</li>`).join('')}</ul>`;
  sheet('更新记录',`<article class="release-log change-log">
    <small>Android · v${esc(buildLabel(latest.version,latest.code))} · ${esc(latest.published)}</small><h3>${esc(latest.title)}</h3>${items(latest)}
    <h3>历史版本</h3>${older.map(v=>`<details><summary><b>v${esc(v.version)}</b>${esc(v.title)}</summary>${items(v)}</details>`).join('')}</article>`,
    {cls:'release-sheet',footer:btn('dismiss','知道了','','primary full')});
}
actions({changes});
async function manual(){
  if(updateLocked())return checkNow();
  if(active&&top()===active)return;
  const ctx=active=sheet('应用更新',loading('正在检查新版本…'),{footer:btn('dismiss','取消','','subtle full'),cls:'release-sheet'});
  ctx.done.then(()=>{if(ctx===active){active=null;offer();}});
  $('#releaseNotice')?.remove();pause();
  try{
    const d=await api('update');
    // 旧的普通检查可能晚于强制通知返回。锁定后只能从全屏页重新核验版本。
    if(updateLocked())return;
    consume(d,true);
    if(updateLocked()||top()!==ctx)return;
    if(d.available)markSeen(d.latest.code);
    showResult(ctx,d);label();
  }catch(e){
    if(updateLocked()||top()!==ctx)return;
    $('.sheet-body',ctx.el).innerHTML=`<div class="release-card">${icon('cloud',44)}<h2>暂时无法检查更新</h2><p>当前版本 ${currentBuild()}</p></div>
      <p class="body-copy">${esc(e.message)} 仍可离线刷题。</p>${preferences()}`;
    $('.sheet-foot',ctx.el).innerHTML=btn('checkAgain','重新检查','refresh','primary full');
    syncOptions();
  }finally{if(!controller)plan(updateLocked()||!enabled()?180000:3000);}
}
function label(){
  const row=$('[data-act=checkUpdate] .row-val');
  if(row)row.textContent=!newest?.available?installed:revision(newest)?'修订版 · 构建 '+newest.latest.code:'新版本 '+newest.latest.version;
}
function offer(){
  if(updateLocked())return;
  label();
  if(!canAlert()){$('#releaseNotice')?.remove();return;}
  if(fromNotification){fromNotification=false;manual();return;}
  const notice=$('#releaseNotice');
  if(!enabled()||!newest?.available||!newest.latest.notify||+pref('releaseSeen',0)>=newest.latest.code){
    notice?.remove();return;
  }
  if(notice&&Number(notice.dataset.code)!==newest.latest.code)notice.remove();
  const host=$('#shell');if(!host||$('#releaseNotice'))return;
  const el=document.createElement('div');
  el.id='releaseNotice';el.dataset.code=String(newest.latest.code);el.setAttribute('role','status');
  el.innerHTML=`<button data-act="checkUpdate">${icon('download',21)}<span>题刷刷 ${esc(newest.latest.version)}${revision(newest)?' 有可选修订版':' 已发布'}</span><b>查看</b></button>
    <button data-act="ignoreUpdate" aria-label="稍后再说">${icon('close',17)}</button>`;
  host.append(el);
}
function pause(){
  clearTimeout(timer);timer=null;
  controller?.abort();controller=null;busy(false);
}
function plan(ms,fresh=false){
  pause();
  if(!started||document.hidden||navigator.onLine===false)return;
  timer=setTimeout(()=>checkNow(fresh),ms);
}
async function checkNow(fresh=true){
  pause();
  const ctl=controller=new AbortController();
  const after=!fresh&&enabled()&&!updateLocked()&&nextAfter;
  let next=5000;
  busy(true);
  try{
    const data=await api(after?'update?after='+nextAfter:'update',undefined,undefined,ctl.signal);
    if(ctl.signal.aborted)return;
    delay=15;
    if(data.quiet){next=(data.retry||5)*1000;return;}
    consume(data,true);
    if(updateLocked())requiredMessage(required?'':'安装包信息不完整，请重新检查。');
    else offer();
    if(updateLocked()||!enabled())next=180000;
  }catch{
    if(ctl.signal.aborted)return;
    if(updateLocked())requiredMessage('暂时无法检查更新，请确认网络连接后重试。');
    next=delay*1000;delay=Math.min(900,2*delay);
  }finally{
    if(controller===ctl)plan(next);
  }
}

// 每次冷启动先查本机已确认的最低版本；没有强制记录时，不等外网就能进入本机题库。
async function readPolicy(){
  try{consume(await api('update/status'));}
  catch{/* 首次安装或本机服务短暂不可用时，下一步仍会核对在线清单。 */}
}
export async function bootUpdates(){
  if(started)return;
  await readPolicy();
  started=true;
  if(navigator.onLine===false){
    if(updateLocked())requiredMessage('当前网络不可用，请联网后重试。');
  }else plan(0,true);
}
function recheck(){
  if(!started||document.hidden)return;
  readPolicy().then(()=>plan(250,true));
}
window.addEventListener('tssrequired',e=>{
  if(e.detail?.mandatory!==true)return;
  pause();consume(e.detail);plan(180000,true);
});
window.addEventListener('tssmandatory',()=>{
  if(checkingPolicy||updateLocked())return;
  pause();showRequired();
  checkingPolicy=readPolicy().then(()=>checkNow()).finally(()=>{checkingPolicy=null;});
});
function background(on){
  if(device)window.TssUI?.setUpdateJob?.(on);
}
actions({
  checkUpdate:manual,
  checkAgain:()=>{state.actions.dismiss();return manual();},
  ignoreUpdate:el=>{const notice=el.closest('#releaseNotice');if(!notice)return;markSeen(Number(notice.dataset.code));notice.remove();offer();},
  copyDigest:()=>{if(top()?.digest)return copy(top().digest);},
  toggleUpdates:()=>{
    const on=!enabled();save('updateAlerts',on?'on':'off');
    if(!on){background(false);$('#releaseNotice')?.remove();}
    plan(1000);syncOptions();
  },
  backgroundUpdates:()=>{if(enabled())background(!jobEnabled());}
});
window.tssUpdateJobChanged=message=>{syncOptions();if(message)toast(message);};
window.tssOpenUpdates=()=>{
  if(updateLocked())return checkNow();
  if(active&&top()===active)state.actions.dismiss();
  fromNotification=true;offer();
};
window.addEventListener('online',recheck);
window.addEventListener('offline',()=>{
  pause();
  if(updateLocked())requiredMessage('当前网络不可用，请联网后重试。');
});
window.addEventListener('tsview',()=>{offer();if(started&&!timer&&!controller)plan(2400);});
window.addEventListener('pageshow',e=>{if(e.persisted)recheck();});
document.addEventListener('visibilitychange',()=>{
  if(document.hidden){pause();return;}syncOptions();offer();recheck();
});
