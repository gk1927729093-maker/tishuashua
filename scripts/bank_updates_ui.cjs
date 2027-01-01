// 离线组件回归。所有页面资源、账号和题库 API 均在 Playwright 内提供，不启动服务或读取用户数据。
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {chromium}=require('playwright');
const root=path.resolve(__dirname,'../static');
const styles=['style.css','light.css','cloud.css','sync.css','bank-updates.css'];
const assets=new Set([...styles,'motion.js','kit.js','art.js','bank-updates.js']);
const origin='http://127.0.0.1:29801';
const html=`<!doctype html><html lang="zh-CN" data-theme="light"><meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
${styles.map(name=>`<link rel="stylesheet" href="/static/${name}">`).join('')}
<div id="shell"><main style="padding:16px"><div id="page"></div></main></div>
<div id="overlays"></div><div id="toast"></div>
<script type="module">
  import { state } from '/static/kit.js';
  import { bankTools, mountBankTools, bankNotice, bootBankUpdates, openBankUpdates } from '/static/bank-updates.js';
  window.learn=0;
  window.addEventListener('tslearn',e=>{if(e.detail==='cloud/download')window.learn++});
  window.signIn=(id,dev=200)=>{
    state.profile=id;
    state.cloud={account_id:id,device_id:dev,username:id?'临时账号':'',has_token:!!id,base_url:'local',default_url:'local'};
    window.dispatchEvent(new Event('tsidentity'));
  };
  state.route='cloud';
  window.openUpdates=openBankUpdates;
  window.signIn(7);
  bootBankUpdates();
  document.querySelector('#page').innerHTML=bankTools()+bankNotice();
  mountBankTools();
</script></html>`;
const fixture=()=>({
  account_id:7,
  updates:[{bank_id:12,name:'大学英语期末课内模拟卷（60 分合订版）',source:'plaza',revision:3,latest:4,count:61},
    {bank_id:13,name:'单元练习',source:'cloud',revision:5,latest:8,count:15,blocked:'本机有修改，已暂停更新'}],
  matches:[{bank_id:10,name:'历史复习题',source:'cloud',remote_id:121,revision:11,count:18}],
  restore:Array.from({length:4},(_,i)=>({remote_id:i+42,name:['大学物理','高等数学','国学选读','独立练习'][i],count:50+i,updated_at:1778890222,size:1097152+i,revision:i+1,published:i===1})),
  backups:[{bank_id:8,name:'英语练习册',count:21,enabled:false,dirty:true},
    {bank_id:6,name:'已发布卷',count:15,enabled:false,blocked:'已发布到广场，不能自动覆盖'},
    {bank_id:9,name:'数据结构',count:100,enabled:true,dirty:false,last_backup:1778890222}],
  unavailable:0
});
async function run(browser){
  const page=await browser.newPage({viewport:{width:320,height:615},locale:'zh-CN',hasTouch:true,isMobile:true,reducedMotion:'reduce'});
  page.setDefaultTimeout(4500);
  const errors=[],calls=[];
  let data=fixture(),pending=[],failRestore=43,waitRestore,waitBackup,waitPreview,failedStatus=false,failBackup=false;
  page.on('pageerror',e=>errors.push(e.message));
  await page.route('**/*',async route=>{
    const req=route.request(),url=new URL(req.url());
    const file=url.pathname.slice('/static/'.length);
    if(url.origin!==origin)return route.abort();
    if(url.pathname==='/')return route.fulfill({contentType:'text/html;charset=utf-8',body:html});
    if(url.pathname.startsWith('/static/')&&assets.has(file))return route.fulfill({path:path.join(root,file)});
    if(url.pathname!=='/api/cloud/bank-updates')return route.abort();
    const body=req.postDataJSON(),{action,bank_id,remote_id,revision,account_id}=body;
    calls.push(body);
    assert.equal(req.method(),'POST');
    if(!['status','preview','pending'].includes(action))assert.equal(account_id,Number(req.headers()['x-tss-profile']));
    const failure=error=>route.fulfill({status:409,json:{error}});
    const respond=json=>route.fulfill({json});
    switch(action){
      case 'status':return failedStatus?failure('当前无法读取云端'):respond(data);
      case 'pending':return respond({account_id:data.account_id,pending});
      case 'preview':
        if(waitPreview)await waitPreview;
        return respond({name:'预览',revision,added:2,changed:1,retained:3,unchanged:55,conflicts:bank_id===13?1:0,
          examples:[{index:12,stem:'What will the students do tomorrow?',before:'答案 A',after:'答案 B'}]});
      case 'apply':
        assert.equal(revision,4);
        data.updates=data.updates.filter(x=>x.bank_id!==bank_id);
        return respond({ok:true,bank_id,added:2,changed:1,retained:3,conflicts:0});
      case 'link':
        assert.deepEqual(body,{action:'link',bank_id:10,remote_id:121,revision:11,account_id:7});
        data.matches=[];return respond({ok:true});
      case 'restore':
        if(waitRestore)await waitRestore;
        if(remote_id===failRestore)return failure('此版本已更新，请重试');
        data.restore=data.restore.filter(x=>x.remote_id!==remote_id);
        return respond({ok:true,bank_id:remote_id+100,imported:20,skipped:remote_id===44});
      case 'auto':
        data.backups.find(x=>x.bank_id===bank_id).enabled=body.enabled;
        return respond({ok:true});
      case 'backup':
        if(waitBackup)await waitBackup;
        if(failBackup)return failure('空间不足');
        return respond({ok:true,skipped:false});
      default:throw Error(action);
    }
  });
  const seen=key=>calls.filter(c=>c.action===key);
  const click=selector=>page.locator(selector).first().click();
  const op=(key,index)=>click(`[data-op="${key}"]${index===undefined?'':`[data-index="${index}"]`}`);
  const tab=key=>click(`.bu-sheet [data-value="${key}"]`);
  const wait=selector=>page.locator(selector).first().waitFor({state:'visible'});
  const contains=text=>page.locator('.bu-sheet').getByText(text,{exact:false}).first().waitFor({state:'visible'});
  const ended=()=>page.locator('.bu-sheet').waitFor({state:'detached'});
  const checkFit=async()=>{
    const overflow=await page.evaluate(()=>[...document.querySelectorAll('.bu-tools,.bu-sheet,.bu-line,.bu-group,.bu-item,.bu-example,.bu-page,.sheet-body,.segments')]
      .filter(x=>x.scrollWidth>x.clientWidth+2).map(x=>[x.className,x.scrollWidth,x.clientWidth]));
    assert.deepEqual(overflow,[]);
    assert.ok(await page.locator('.bu-sheet').count()<=1);
  };
  const reported=()=>page.evaluate(()=>window.learn);
  const until=async fn=>{
    for(let i=0;i<100&&!fn();i++)await page.waitForTimeout(35);
    assert.ok(fn(),'等待请求超时');
  };
  await page.goto(origin);
  await wait('[data-bank-notice]');
  assert.deepEqual(calls.map(c=>c.action),['pending','status']);
  await checkFit();
  await click('[data-bank-notice]');
  await contains('关联旧版题库');
  await checkFit();
  await op('preview',1);
  await contains('本机有修改');
  assert.equal(await page.locator('[data-op="apply"]').count(),0);
  await op('list');
  await op('link');
  assert.equal(seen('link').length,0);
  await op('connect');
  await contains('已关联旧版题库');
  await op('list');
  await op('preview',0);
  await contains('答案 B');
  await checkFit();
  assert.equal(seen('apply').length,0);
  await op('apply');
  await contains('题库已更新');
  assert.equal(seen('apply').length,1);
  await op('list');
  await tab('restore');
  await contains('大学物理');
  await checkFit();
  const before=await reported();
  await op('all');
  await contains('1 个恢复失败');
  await contains('已跳过 1 个重复题库');
  assert.deepEqual(seen('restore').map(x=>x.remote_id),[42,43,44,45]);
  assert.equal(await reported(),before+1);
  failRestore=null;
  await op('retry-restore');
  await contains('恢复完成');
  assert.equal(seen('restore').at(-1).remote_id,43);
  await op('list');
  await tab('backups');
  await contains('已发布卷');
  await checkFit();
  assert.ok(await page.locator('[data-op="toggle"][data-index="1"]').isDisabled());
  await op('toggle',0);
  await contains('个人笔记');
  assert.equal(seen('auto').length,0);
  await op('list');
  await op('toggle',0);
  failBackup=true;
  await op('enable');
  await contains('空间不足');
  assert.deepEqual(seen('auto'),[{action:'auto',bank_id:8,enabled:true,account_id:7}]);
  assert.equal(seen('backup').length,1);
  failBackup=false;
  await op('retry-backup');
  await contains('已备份到私有云端');
  await op('list');
  await op('toggle',0);
  await contains('已关闭自动备份');
  assert.equal(seen('auto').at(-1).enabled,false);
  assert.equal(seen('backup').length,2);
  await op('close');await ended();

  // 关闭预览和切换标签不得被迟到的响应覆盖。
  data=fixture();
  await page.evaluate(()=>window.openUpdates('backups',8));
  await contains('当前题库');
  await op('refresh');
  await tab('updates');
  await contains('大学英语期末');
  let release;
  waitPreview=new Promise(resolve=>release=resolve);
  await op('preview',0);
  await contains('正在对比题目');
  await op('list');
  await tab('restore');
  release();
  waitPreview=null;
  await contains('4 个题库待恢复');
  await page.evaluate(()=>document.documentElement.dataset.theme='dark');
  for(const width of [320,390,820]){
    await page.setViewportSize({width,height:width===820?490:680});
    await checkFit();
  }
  await page.setViewportSize({width:390,height:844});
  const start=seen('restore').length;
  waitRestore=new Promise(resolve=>release=resolve);
  await op('all');
  await until(()=>seen('restore').length===start+1);
  await op('stop');
  release();waitRestore=null;
  await contains('已停止恢复');
  assert.equal(seen('restore').length,start+1);
  await op('list');
  await contains('3 个题库待恢复');
  // 换账号时，中止恢复队列，马上清除旧账号弹层、题库和首页提醒。
  const beforeSwitch=await reported();
  waitRestore=new Promise(resolve=>release=resolve);
  await op('all');
  await until(()=>seen('restore').length===start+2);
  await page.evaluate(()=>window.signIn(0));
  await ended();
  release();waitRestore=null;
  assert.ok(await page.locator('[data-bank-notice]').isHidden());
  assert.ok(await page.locator('[data-bank-tools]').isHidden());
  data={...fixture(),account_id:28,updates:[],matches:[],restore:[]};
  pending=[9,9,8];
  const saved=seen('backup').length;
  waitBackup=new Promise(resolve=>release=resolve);
  await page.evaluate(()=>window.signIn(28));
  await until(()=>seen('backup').length>saved);
  assert.equal(seen('restore').length,start+2);
  assert.equal(await reported(),beforeSwitch);
  assert.deepEqual(seen('backup').at(-1),{action:'backup',bank_id:9,account_id:28});
  await page.evaluate(()=>window.signIn(0));
  release();waitBackup=null;pending=[];
  await page.evaluate(()=>window.signIn(28,203));
  await wait('[data-bank-tools]');
  failedStatus=true;
  await click('[data-tab="updates"]');
  await contains('当前无法读取云端');
  failedStatus=false;
  await op('refresh');
  await contains('暂无新版本');
  assert.equal(seen('backup').length,saved+1);
  assert.ok(await page.locator('[data-bank-notice]').isHidden());
  await checkFit();
  assert.deepEqual(errors,[]);
  console.log('题库管理回归通过。覆盖更新预览、旧库关联、恢复失败重试、取消、授权备份、账号隔离、网络异常和移动布局。');
}
(async()=>{
  const browser=await chromium.launch({headless:true,executablePath:process.env.TSS_BROWSER||undefined});
  try{await run(browser);}finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
