// node scripts/sync21_test.cjs。真实前端模块，内存模拟本机接口、DOM、定时器，无网络请求。
const assert=require('node:assert/strict');
const tick=()=>new Promise(resolve=>setImmediate(resolve));
const memory=new Map(),timers=new Map(),nodes=new Map(),counts={},unexpected=[];
let overlay,account=11,pending=5,unmatched=2,update,nextSync;
class Element extends EventTarget{
  dataset={};
  classList={add(){},remove(){},contains(){return false;}};
  setAttribute(k,v){this[k]=v;}
  append(el){if(el.id)nodes.set('#'+el.id,el);else overlay=el;}
  querySelector(key){return node(key);}
  querySelectorAll(){return [];}
  focus(){}
  remove(){}
}
function node(key){
  if(!nodes.has(key))nodes.set(key,new Element());
  return nodes.get(key);
}
for(const key of ['sent','pending','unmatched']){
  counts[key]=new Element();
  counts[key].dataset.syncCount=key;
}
Object.assign(globalThis,{
  window:new EventTarget(),location:{hash:''},matchMedia:()=>new EventTarget(),
  document:Object.assign(new Element(),{
    documentElement:new Element(),body:new Element(),createElement:()=>new Element(),
    querySelector:s=>s==='#releaseNotice'?null:node(s),
    querySelectorAll:s=>s==='[data-sync-count]'?Object.values(counts):s.startsWith('[data-sync-')?[node(s)]:[],
  }),
  localStorage:{getItem:k=>memory.get(k)??null,setItem:(k,v)=>memory.set(k,v),removeItem:k=>memory.delete(k)},
  setTimeout:(fn,ms)=>{timers.set(ms,fn);return ms;},clearTimeout:ms=>timers.delete(ms),setInterval:()=>0,
  fetch:async(url,options)=>{
    const status={account_id:account,automatic:true,pending,unmatched,last_sync:1};
    switch(url){
      case '/api/study/status':return Response.json(status);
      case '/api/study/positions':return Response.json({items:[]});
      case '/api/study/sync':return Response.json({...status,...await nextSync(JSON.parse(options.body))});
      case '/api/update':if(!update)throw Error('断网');return Response.json(update);
      case '/api/update/status':return Response.json({current:'2.0.0',code:16,mandatory:false});
      default:unexpected.push(url);throw Error('意外请求');
    }
  },
});
window.tssReducedMotion=true;
const values=()=>Object.values(counts).map(el=>String(el.textContent));
const notice=node('#toast'),error=node('[data-sync-error]'),restore=node('[data-sync-pending]');
async function syncTests({state,top}){
  await import('../static/sync.js');
  state.profile=account;state.cloud={account_id:account,device_id:1,username:'合成甲'};
  const {studySync,syncNow}=state.actions;
  await studySync();
  assert.match(overlay.innerHTML,/data-act="openBankUpdates"[^>]*data-tab="restore"/);
  assert.deepEqual(values(),['—','5','2']);
  const pages=[{sent:3,more:true,pending:2},{sent:2,more:false,pending:0}];
  nextSync=async()=>pages.shift();
  await syncNow();
  assert.deepEqual(values(),['5','0','2']);
  assert.equal(notice.textContent,'已上传 5 条，待上传 0 条，待匹配 2 条');
  assert.equal(restore.hidden,false);
  pending=0;unmatched=0;
  window.dispatchEvent(new CustomEvent('tslearn',{detail:'cloud/download'}));
  await tick();
  assert.equal(restore.hidden,true);
  notice.textContent='';
  let automatic;
  nextSync=async data=>{automatic=data.automatic;return {sent:1};};
  window.dispatchEvent(new Event('online'));
  await timers.get(250)();
  assert.equal(automatic,true);
  assert.equal(notice.textContent,'');
  assert.deepEqual(values(),['5','0','0']);
  let batch=0;pending=3;
  nextSync=async()=>{if(batch++)throw Error('断网');return {sent:1,more:true};};
  await syncNow();
  assert.deepEqual(values(),['1','3','0']);
  assert.equal(error.hidden,false);
  assert.equal(notice.textContent,'');
  await syncNow();
  assert.deepEqual(values(),['0','3','0']);
  assert.equal(notice.textContent,'');
  nextSync=async()=>({pending:0,sent:null});
  await syncNow();
  assert.equal(error.hidden,false);
  assert.equal(notice.textContent,'');
  let finish;
  nextSync=()=>new Promise(resolve=>{finish=resolve;});
  const previous=syncNow();await tick();
  const switchTo=id=>{
    account=id;pending=8;unmatched=0;
    window.dispatchEvent(new CustomEvent('tsidentity',{detail:{path:'cloud/login',data:{account_id:id,device_id:id,username:'合成'+id}}}));
  };
  switchTo(22);await tick();
  switchTo(11);await tick();
  finish({sent:90,pending:0,unmatched:90});await previous;
  assert.equal(error.hidden,true);
  assert.deepEqual(values(),['—','8','0']);
  assert.equal(notice.textContent,'');
  assert.equal(top(),undefined);
}
function release(code,version='2.0.0',min_code=16){
  return {current:'2.0.0',code:16,available:code>16,mandatory:min_code>16,
    android_url:'https://akun.uno/tishuashua/releases/'+code+'/android.apk',
    latest:{code,version,min_code,published:'2026-12-30',notes:['合成更新说明'],android:{bytes:100,sha256:'f'.repeat(64)}}};
}
async function updateTests({state,dismiss}){
  const {bootUpdates,updateLocked}=await import('../static/updates.js');
  await bootUpdates();
  const body=node('.sheet-body'),foot=node('.sheet-foot');
  async function check(data,heading){
    update=data;
    await state.actions.checkUpdate();
    assert.match(body.innerHTML,heading);
    assert.match(body.innerHTML,/当前版本 2\.0\.0 · 构建 16/);
    dismiss();await tick();
  }
  await check(undefined,/暂时无法检查更新/);
  await check(release(16),/已是最新版本/);
  assert.doesNotMatch(foot.innerHTML,/android\.apk/);
  await check(release(17),/可选修订版/);
  assert.match(body.innerHTML,/建议安装此修订版/);
  assert.match(body.innerHTML,/2\.0\.0 · 构建 17/);
  assert.match(foot.innerHTML,/releases\/17\/android\.apk/);
  await check(release(18,'2.1.0'),/发现新版本 2\.1\.0/);
  assert.match(body.innerHTML,/2\.1\.0 · 构建 18/);
  assert.equal(updateLocked(),false);
  window.dispatchEvent(new CustomEvent('tssrequired',{detail:release(17,'2.0.0',17)}));
  assert.equal(updateLocked(),true);
  const lock=node('#mandatoryUpdate').innerHTML;
  assert.match(lock,/更新后继续使用/);
  assert.match(lock,/本次修订为必需更新/);
  assert.match(lock,/当前版本 2\.0\.0 · 构建 16/);
  assert.match(lock,/题刷刷 2\.0\.0 · 构建 17/);
  assert.doesNotMatch(lock,/可选|稍后再说/);
}
(async()=>{
  const kit=await import('../static/kit.js');
  await syncTests(kit);
  await updateTests(kit);
  assert.deepEqual(unexpected,[]);
  console.log('通过学习同步、恢复入口、断网、账号切换、更新弹窗及强更检查。');
})().catch(error=>{console.error(error);process.exitCode=1;});
