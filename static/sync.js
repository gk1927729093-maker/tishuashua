import { readJson, saveJson, $, $$, api, actions, ask, btn, dismiss, esc, icon, pref, refresh, row, save, sheet, state, toast, top } from './kit.js';
import {commitLocal,preservePosition} from './study-shelf.js';
import { haptic } from './motion.js';

let info={},timer,slotTimer,syncing,writing,profileTask,latestProfile=0,needsRestore=false,lastError='',dirty=0;
export const sessionLimits=Object.freeze({total:3,phones:2});
let deviceCounts=null,epoch=0,uploaded=null,syncSheet;
const read=(key,fallback={})=>readJson(key,fallback);
const guest=(key,fallback={})=>{try{return JSON.parse(localStorage.getItem('ts_'+key))??fallback;}catch{return fallback;}};
const uid=()=>state.profile||0;
// 同一账号退出后再次登录，也不能接收上一次会话的异步结果。
const active=(id,space)=>id===uid()&&space===epoch;
export const roleName=role=>role==='owner'?'站主':role==='admin'?'管理员':'个人账号';
const canInvite=role=>role==='owner'||role==='admin';
const pad=n=>String(n).padStart(2,'0');
function lastTime(n){
  if(!n)return '还没有同步';
  const d=new Date(n),today=d.toDateString()===new Date().toDateString();
  return '上次同步 '+(today?'今天 ':d.getMonth()+1+' 月 '+d.getDate()+' 日 ')+pad(d.getHours())+':'+pad(d.getMinutes());
}
function headline(){
  if(syncing)return '正在同步';
  if(lastError)return info.pending?'有 '+info.pending+' 条待同步':'同步未完成';
  if(info.pending)return info.pending+' 条待同步';
  if(info.unmatched)return '等待匹配题库';
  if(info.automatic===false)return '自动同步已关闭';
  if(info.last_sync)return '已同步';
  return '等待同步';
}
const hasGuest=()=>!!info.guest||Object.keys(guest('practice').slots||{}).some(b=>!read('practice').slots?.[b]);
function paint(){
  for(const el of $$('[data-sync-caption]'))el.textContent=headline();
  for(const el of $$('[data-sync-time]'))el.textContent=lastTime(info.last_sync);
  for(const el of $$('[data-sync-error]')){el.hidden=!lastError;el.textContent=lastError;}
  for(const el of $$('[data-sync-count]')){
    const key=el.dataset.syncCount;
    el.textContent=(key==='sent'?uploaded:info[key])??'—';
  }
  for(const el of $$('[data-sync-pending]'))el.hidden=!info.unmatched;
  for(const el of $$('[data-sync-now]')){
    el.disabled=!!syncing;
    $('span',el).textContent=syncing?'正在同步…':'立即同步';
  }
  for(const el of $$('[data-sync-badge]'))el.dataset.state=syncing?'busy':lastError?'error':info.automatic===false?'paused':'ok';
  for(const el of $$('[data-act=autoSync], [data-act=autoSync] .switch'))el.setAttribute('aria-checked',String(info.automatic!==false));
  for(const el of $$('[data-merge-entry]'))el.hidden=!hasGuest();
  for(const el of $$('[data-permission]'))el.hidden=!canInvite(state.cloud?.role);
  for(const el of $$('[data-cloud-role]'))el.textContent=roleName(state.cloud?.role);
}
export function accountRows(c){
  if(!c.username)return '';
  return `<section class="surface lines study-links">
    <button class="row" data-act="studySync"><span class="badge blue" data-sync-badge>${icon('refresh',20)}</span>
      <span class="row-text"><strong>学习同步</strong><small data-merge-entry ${hasGuest()?'':'hidden'}>可合并本机记录</small></span><span class="row-val" data-sync-caption>${esc(headline())}</span>${icon('next',16)}</button>
    <button class="row" data-act="correctionCenter" data-scope="mine">
      <span class="badge green">${icon('edit',20)}</span><span class="row-text"><strong>我的纠错</strong></span>${icon('next',16)}</button>
    <button class="row" data-act="goto" data-to="admin" data-permission ${canInvite(c.role)?'':'hidden'}>
      <span class="badge purple">${icon('members',20)}</span><span class="row-text"><strong>邀请与管理</strong></span>
      <span class="row-val" data-cloud-role>${roleName(c.role)}</span>${icon('next',16)}</button>
    </section>`;
}

// 先保存本机断点。快速滑题只提交最后一次位置，进程关闭后仍可处理尚未写入的断点。
const slotNumber=key=>Number(String(key).replace(/^m/,''));
export function queuePosition(bank,clear=false){
  if(!uid()||!Number.isSafeInteger(slotNumber(bank))||slotNumber(bank)<0)return;
  const queue=read('practice_pending');
  queue[bank]={clear,rev:Date.now()+'_'+(++dirty)};
  saveJson('practice_pending',queue);
  clearTimeout(slotTimer);
  slotTimer=setTimeout(()=>watch(flushPositions()),clear?0:200);
  schedule(850);
}
function payload(bank,entry){
  const meta=read('practice').slots?.[bank],deck=read('practice_deck_'+bank),work=read('practice_work_'+bank),input=read('practice_input_'+bank);
  if(entry.clear)return {bank:slotNumber(bank),clear:true,mode:String(bank).startsWith('m')?'memorize':'order'};
  if(!meta||!deck?.ids?.length)return null;
  const answers={...work.answers};
  if(input?.id&&!work.results?.[input.id]){
    if(input.value)answers[input.id]=String(input.value);else delete answers[input.id];
  }
  return {bank:slotNumber(bank),mode:meta.mode||'order',index:meta.index||0,elapsed:Math.max(0,meta.elapsed||0),
    label:meta.label||'',started:!!meta.started||Object.keys(answers).length>0,ids:deck.ids,answers,graded:Object.keys(work.results||{}).map(Number)};
}
async function persist(id,space){
  while(id&&active(id,space)){
    const list=read('practice_pending'),key=Object.keys(list)[0];
    if(key===undefined)return;
    const item=list[key],pos=payload(key,item);
    if(pos){
      try{
        const result=await api('study/position',{account_id:id,...pos});
        if(!active(id,space))return;
        save('practice_version_'+key,result.version);
      }catch(e){
        if(!/题库已变更/.test(e.message))throw e;
      }
    }
    if(!active(id,space))return;
    const next=read('practice_pending');
    if(next[key]?.rev===item.rev){
      delete next[key];
      if(!save('practice_pending',Object.keys(next).length?JSON.stringify(next):null))throw Error('本机空间不足，请释放空间。');
    }
  }
}
function flushPositions(){
  if(!writing){
    const task=persist(uid(),epoch).finally(()=>{if(writing===task)writing=null;});
    writing=task;
  }
  return writing;
}
const studyBusy=()=>state.loadingStudy||(state.session&&!state.session.finished);
async function restorePositions(id){
  if(!id||id!==uid())return false;
  if(studyBusy()){needsRestore=true;return false;}
  const space=epoch,result=await api('study/positions');
  if(!active(id,space))return false;
  if(studyBusy()){needsRestore=true;return false;}
  const idx=read('practice',{current:null,slots:{}});
  if(!idx.slots)idx.slots={};
  let changed=false;
  const changes=[],pending=read('practice_pending');
  for(const item of result.items){
    const b=item.mode==='memorize'?'m'+item.bank:item.bank;
    if(pending[b]||pref('practice_version_'+b)===item.version)continue;
    preservePosition(b,idx.slots[b],item);
    if(item.clear){
      delete idx.slots[b];if(idx.current===b)idx.current=null;
      for(const k of ['practice_deck_','practice_work_','practice_input_'])changes.push([k+b,null]);
    }else{
      const opts={mode:item.mode||'order',bank_id:item.bank};
      if(item.label==='到期复习')opts.due_only=true;
      if(/^(考后短练|易混题复测|分段练习 · 第 \d+ 组|第 \d+ 组错题|(?:今日计划|考前推演|易错专练|补齐新题) · [\d-]+|\d+ 分钟冲刺)$/.test(item.label)){
        opts.label=item.label;opts.question_ids=item.ids;
      }
      if(item.label==='隔夜复测'){opts.label=item.label;opts.question_ids=item.ids;opts.review='night';}
      if(item.label==='错题回顾')opts.question_ids=item.ids;
      if(item.label==='补练未完成题目'){opts.question_ids=item.ids;opts.review='unfinished';}
      changes.push(['practice_deck_'+b,JSON.stringify({ids:item.ids,opts})],
        ['practice_work_'+b,JSON.stringify({answers:item.answers,results:item.results})],['practice_input_'+b,null]);
      idx.current=b;
      idx.slots[b]={bank:b,mode:opts.mode,label:item.label,index:item.index,total:item.ids.length,elapsed:item.elapsed,started:item.started};
      if(item.bank>0)changes.push(['bank',String(item.bank)]);
    }
    changes.push(['practice_version_'+b,item.version]);
    changed=true;
  }
  if(changed)commitLocal([...changes,['practice',JSON.stringify(idx)]]);
  needsRestore=false;
  return changed;
}

function redraw(){
  if(!top()&&!studyBusy()&&['home','banks','stats','me','wrong','bank'].includes(state.route)&&
    !document.activeElement?.matches('textarea,input,select,[contenteditable]'))refresh(false);
}
function report(e){
  lastError=e?.message||'暂时无法同步，稍后将自动重试。';
  paint();
}
function watch(task){
  const space=epoch;
  return task.catch(e=>{if(space===epoch)report(e);});
}
function schedule(ms=1000){
  clearTimeout(timer);
  if(uid()&&info.automatic!==false)timer=setTimeout(()=>run('auto').catch(()=>{}),ms);
}
async function run(mode){
  if(syncing)return syncing;
  const automatic=mode==='auto',manual=mode==='manual';
  if(!uid()||automatic&&info.automatic===false)return;
  const id=uid(),space=epoch,start=dirty;
  let changed=false;
  if(manual){uploaded=0;lastError='';}
  syncing=(async()=>{
    await flushPositions();
    while(active(id,space)){
      const result=await api('study/sync',{automatic});
      if(!active(id,space))return;
      if(result.account_id!==id)throw Error('同步账号已更改，请重新检查。');
      // 仅累计本次操作中已经成功提交的批次。断网时保留部分回执，重试从零开始。
      if(manual){
        if(![result.sent,result.pending,result.unmatched].every(n=>Number.isSafeInteger(n)&&n>=0))throw Error('尚未确认同步数量，请重试。');
        uploaded+=result.sent;
      }
      info=result;
      changed=changed||!!result.applied;
      needsRestore=needsRestore||!!result.positions;
      if(!result.more||automatic&&info.automatic===false)break;
      if(manual)paint();
    }
    if(!active(id,space))return;
    if(needsRestore)changed=await restorePositions(id)||changed;
    if(!active(id,space))return;
    lastError='';
    if(changed)redraw();
  })();
  paint();
  try{await syncing;}
  catch(e){
    if(!active(id,space))return;
    try{
      const status=await api('study/status');
      if(active(id,space)&&status.account_id===id)info=status;
    }catch{}
    if(!active(id,space))return;
    report(e);
    throw e;
  }finally{
    syncing=null;paint();
    if(start!==dirty&&uid())schedule();
  }
}
async function reloadLocal(id,positions=false){
  if(!id)return;
  const space=epoch;
  await flushPositions();
  if(!active(id,space))return;
  const before=info,data=await api('study/status');
  if(!active(id,space)||data.account_id!==id)return;
  if(before===info){info=data;paint();}
  if(positions)needsRestore=true;
  const changed=needsRestore&&await restorePositions(id);
  if(active(id,space)&&(changed||data.applied))redraw();
}
function paintDeviceCounts(){
  for(const node of $$('[data-session-count]')){
    const key=node.dataset.sessionCount;
    const limit=deviceCounts?.limits?.[key],count=deviceCounts?.sessions?.[key];
    const max=Number.isSafeInteger(limit)&&limit>0?limit:sessionLimits[key];
    const valid=Number.isSafeInteger(count)&&count>=0&&count<=max;
    node.textContent=(valid?count:'—')+' / '+max;
    node.setAttribute('aria-label',(valid?count+' 台':'暂时无法获取数量')+'，最多 '+max+' 台');
  }
}
export function refreshDeviceCounts(){
  paintDeviceCounts();
  updatePermissions(Date.now()-latestProfile>3000);
}
export function updatePermissions(force=false){
  if(!state.cloud?.username)return;
  if(profileTask)return profileTask;
  if(!force&&Date.now()-latestProfile<15000)return;
  // 仅由本机接口明确确认会话失效时重载登录页。网络异常不改变账号和本机草稿。
  const task=api('cloud/profile').catch(()=>{
    if(profileTask!==task)return;
    deviceCounts=null;paintDeviceCounts();
  }).finally(()=>{if(profileTask===task)profileTask=null;});
  profileTask=task;
  return task;
}
function activate(data,init=false){
  const previous=uid(),id=data.account_id||0;
  const switched=init||previous!==id||state.cloud?.device_id!==data.device_id;
  state.cloud=data;
  state.profile=id;
  if(switched)window.dispatchEvent(new CustomEvent('tssprofile'));
  if(!switched){paint();return;}
  const space=++epoch;
  profileTask=null;deviceCounts=null;latestProfile=0;
  uploaded=writing=null;
  if(syncSheet&&top()===syncSheet)dismiss(undefined,true);
  if(init||previous!==id){
    if(!init)state.clearImport?.();
    state.session=null;state.retryIds=null;
  }
  clearTimeout(timer);clearTimeout(slotTimer);
  info={};lastError='';needsRestore=!!id;dirty++;
  paint();
  if(id){
    watch(reloadLocal(id,true).then(()=>{
      if(!active(id,space))return;
      if(info.automatic===false)updatePermissions();
      else schedule(100);
    }));
  }else if(data.username){updatePermissions(true);}
}
export async function bootStudy(){
  try{activate(await api('settings/cloud'),true);}catch{state.profile=0;window.dispatchEvent(new CustomEvent('tssprofile'));}
}
window.addEventListener('tsidentity',({detail:{path,data}})=>{
  if(path==='cloud/profile'){
    if(!state.cloud?.username||state.cloud.username!==data.username||uid()&&uid()!==data.account_id)return;
    const c={...state.cloud,role:data.role,account_id:data.account_id};
    const changed=c.account_id!==uid();
    activate(c);
    latestProfile=Date.now();
    deviceCounts={sessions:data.sessions,limits:data.session_limits};
    paintDeviceCounts();
    if(!canInvite(c.role)&&state.route==='admin'&&$('.member-layout'))refresh(false);
    else if(changed)redraw();
    return;
  }
  if(path==='cloud/close-account'&&uid()){
    try{for(const key of Object.keys(localStorage))if(key.startsWith('ts_user_'+uid()+'_'))localStorage.removeItem(key);}catch{}
  }
  activate(data);
});
window.addEventListener('tslearn',({detail:path})=>{
  if(!uid())return;
  dirty++;
  if(/download|import|recovery/.test(path))watch(reloadLocal(uid(),true));
  else if(info.automatic===false)watch(reloadLocal(uid()));
  schedule();
});
let lastView='';
window.addEventListener('tsview',({detail:name})=>{
  const entering=lastView!==name;
  lastView=name;
  if(name==='me'||name==='cloud'){
    paint();
    if(entering)updatePermissions(true);
  }
});
window.addEventListener('online',()=>{
  if(!document.hidden&&info.automatic===false)updatePermissions(true);
  schedule(250);
});
window.addEventListener('focus',()=>{if(!document.hidden)updatePermissions();});
window.addEventListener('hashchange',()=>{
  if(needsRestore&&uid()&&!location.hash.includes('practice'))setTimeout(()=>watch(reloadLocal(uid())),100);
});
document.addEventListener('visibilitychange',()=>{
  if(!uid())return;
  if(document.hidden){watch(flushPositions());schedule(50);}
  else{updatePermissions(true);schedule(450);}
});
setInterval(()=>{
  if(document.hidden||!state.cloud?.username)return;
  // 正常同步已会校验会话。即使用户暂停同步，也要能及时收到其他设备登录带来的变化。
  if(['me','cloud','admin','members'].includes(state.route)||!uid()||info.automatic===false||lastError)updatePermissions();
  if(uid()&&!syncing)schedule(500);
},45000);

// 经用户确认后迁移本机旧版练习断点。保留当前账号同一题库中更近的断点。
function mergeGuestPositions(){
  const old=guest('practice'),idx=read('practice',{current:null,slots:{}});
  if(!old.slots)return;
  const copied=[];
  for(const [b,slot] of Object.entries(old.slots)){
    if(idx.slots[b])continue;
    const deck=guest('practice_deck_'+b);
    if(!deck.ids?.length)continue;
    for(const k of ['practice_deck_','practice_work_','practice_input_']){
      if(!save(k+b,localStorage.getItem('ts_'+k+b)))throw Error('本机空间不足，旧版练习位置仍在访客空间。');
    }
    idx.slots[b]=slot;copied.push(b);
    if(idx.current==null||String(b)===String(old.current))idx.current=b.startsWith('m')?b:+b;
  }
  if(!copied.length)return;
  if(!saveJson('practice',idx))throw Error('本机空间不足，请释放空间后重试。');
  for(const b of copied){
    delete old.slots[b];
    for(const k of ['practice_deck_','practice_work_','practice_input_'])localStorage.removeItem('ts_'+k+b);
    queuePosition(b);
  }
  if(Object.keys(old.slots).length)localStorage.setItem('ts_practice',JSON.stringify(old));
  else localStorage.removeItem('ts_practice');
}
async function mergeGuest(){
  const id=uid(),space=epoch;
  if(!id||!await ask('合并本机学习记录？','确认这些记录属于你。访客空间的作答、错题、收藏和已保存的笔记会移到「'+state.cloud.username+'」并参与同步。同一题库优先保留账号现有练习位置。','合并记录'))return;
  if(!active(id,space))return;
  if(info.automatic!==false)await run();
  if(!active(id,space))return;
  const result=await api('study/claim',{account_id:id,confirm:'合并'});
  if(!active(id,space))return;
  info=result;
  mergeGuestPositions();paint();
  if(info.automatic!==false)await run();
  if(active(id,space)){haptic('confirm');toast('本机学习记录已合并');}
}
async function studySync(){
  if(!uid())await updatePermissions(true);
  if(!uid())throw Error('请连接网络并使用账号登录。');
  const id=uid(),space=epoch;
  if(!syncing)uploaded=null;
  const ctx=syncSheet=sheet('学习同步',`<div class="sync-overview">
      <div class="sync-symbol" data-sync-badge>${icon('refresh',30)}</div>
      <div><strong aria-live="polite" data-sync-caption></strong><small data-sync-time></small></div>
    </div>
    <p hidden class="sync-warning" role="alert" data-sync-error></p>
    <div class="sync-counts">
      <div><strong data-sync-count="sent"></strong>本次已上传</div>
      <div><strong data-sync-count="pending"></strong>待上传</div>
      <div><strong data-sync-count="unmatched"></strong>待匹配</div>
    </div>
    <div hidden class="sync-recovery" data-sync-pending>
      <p>部分记录还没有对应题库。恢复或导入同一份题库后会自动匹配。</p>
      ${btn('openBankUpdates','去恢复题库','download','soft mini','data-tab="restore"')}
    </div>
    <div class="sync-list lines">
      ${row('autoSync','cloud','自动同步','联网后同步本账号的学习记录','role="switch"','blue','<span class="switch"></span>')}
      ${row('studyOptions','refresh','可选同步','手动同步计划、复习卡、存疑和背题定时','','purple')}
      <div data-merge-entry hidden>${row('mergeGuest','download','合并本机学习记录','将未登录时的记录移入当前账号','','green')}</div>
    </div>
    <p class="sync-explain">同步练习进度、错题、收藏和已保存的笔记。换设备后，下载同一份题库即可继续。未交卷的考试仅保存在本机。</p>
    <p class="sync-who">${icon('me',16)}${esc(state.cloud.username)} · 站主可查看汇总统计</p>`,
    {footer:btn('syncNow','立即同步','','primary full','data-sync-now')});
  paint();
  ctx.done.then(()=>{
    if(syncSheet===ctx)syncSheet=null;
    if(active(id,space))redraw();
  });
  await watch(reloadLocal(id));
}
actions({studySync,mergeGuest,
  studyOptions:async()=>{
    const id=uid(),space=epoch,ctx=top();
    if(!id||ctx!==syncSheet)return;
    const {openSyncOptions}=await import('./sync-options.js');
    if(top()===ctx&&active(id,space))openSyncOptions(()=>active(id,space));
  },
  syncNow:async()=>{
    if(!uid()||syncing)return;
    const id=uid(),space=epoch,ctx=top();
    try{await run('manual');}catch{return;}
    if(!active(id,space)||top()!==ctx||lastError)return;
    haptic('confirm');
    toast('已上传 '+uploaded+' 条，待上传 '+info.pending+' 条，待匹配 '+info.unmatched+' 条');
  },
  autoSync:async()=>{
    const automatic=info.automatic===false,space=epoch;
    const result=await api('study/preferences',{automatic});
    if(space!==epoch)return;
    info=result;
    paint();haptic();
    if(automatic)schedule(50);else{clearTimeout(timer);updatePermissions();}
  }
});
