// --mock 只从当前源码读取静态页面，所有请求均由内存中的合成数据应答。
// 完整回归通过 device_center_test.py <服务端程序> --ui 启动。
const {chromium}=require('playwright');
const assert=require('node:assert/strict');
const {randomBytes}=require('node:crypto');
const fs=require('node:fs');
const path=require('node:path');
const mock=process.argv[2]==='--mock';
const app=mock?'http://127.0.0.1:24533':process.argv[2];
const cloud=mock?app:process.argv[3];
for(const url of [app,cloud])assert(/^http:\/\/127\.0\.0\.1:\d+$/.test(url));
const account=mock?{username:'合成站主',account_id:7,device_id:1,role:'owner'}:JSON.parse(process.env.TSS_SYNTHETIC);
const endpoint='/api/cloud/account/devices';
const dataRoot=path.resolve(__dirname,'../static');
const rows=['Windows','Android','Android'].map((platform,i)=>({
  device_id:i+1,platform,name:'',current:i===0,issued:Math.floor(Date.now()/1000)-300*i
}));
const counts=()=>({sessions:{total:rows.length,phones:rows.length-1},session_limits:{total:3,phones:2}});

async function mockRequest(route,url){
  if(url.pathname==='/'){
    const code='<script type="module">import {state} from "/static/kit.js";'+
      'import {manageDevices} from "/static/device-center.js";'+
      'state.profile=7;state.cloud='+JSON.stringify(account)+';manageDevices();</script>';
    const html=fs.readFileSync(path.join(dataRoot,'index.html'),'utf8')
      .replace('<script type="module" src="/static/app.js"></script>',code);
    return route.fulfill({contentType:'text/html; charset=utf-8',body:html});
  }
  if(url.pathname===endpoint){
    const {action,device_id,name}=route.request().postDataJSON();
    if(action==='rename')rows.find(row=>row.device_id===device_id).name=name;
    if(action==='revoke'){
      const index=rows.findIndex(row=>row.device_id===device_id);
      if(index<=0)return route.fulfill({status:409,json:{error:'登录状态已变化'}});
      rows.splice(index,1);
    }
    return route.fulfill({json:{devices:rows,...counts()}});
  }
  if(url.pathname==='/api/cloud/profile')return route.fulfill({json:{...account,...counts()}});
  if(/^\/static\/[\w.-]+\.(js|css|webp|svg)$/.test(url.pathname)){
    const file=path.join(dataRoot,path.basename(url.pathname));
    if(fs.existsSync(file))return route.fulfill({path:file});
  }
  return route.fulfill({status:404,body:''});
}

async function loginPhone(){
  const response=await fetch(cloud+'/api/cloud/login',{method:'POST',redirect:'error',
    headers:{'Content-Type':'application/json','X-TSS-Version':'1'},
    body:JSON.stringify({...account,platform:'Android',installation_id:randomBytes(32).toString('hex')})});
  assert.equal(response.status,200);
  return response.json();
}

async function verify(browser){
  const p=await browser.newPage({viewport:{width:320,height:650},hasTouch:true,isMobile:true,locale:'zh-CN'});
  p.setDefaultTimeout(12000);
  const errors=[],operations=[];
  let rejectNext=0;
  p.on('pageerror',err=>errors.push(err.message));
  await p.route('**/*',route=>{
    const req=route.request(),url=new URL(req.url());
    if(url.origin!==app)return route.abort();
    if(url.pathname===endpoint){
      assert.equal(req.method(),'POST');
      operations.push(req.postDataJSON().action);
      if(rejectNext){
        const code=rejectNext;rejectNext=0;
        if(code===-1)return route.abort('internetdisconnected');
        return route.fulfill({status:code,json:{error:'该设备的登录状态已变化，请刷新设备列表。'}});
      }
    }
    return mock?mockRequest(route,url):route.continue();
  });
  const click=selector=>p.locator(selector).first().click();
  const wait=selector=>p.locator(selector).first().waitFor({state:'visible'});
  const active='.mask:not([inert]) .sheet ';
  const row=id=>'[data-device-row="'+id+'"] ';
  const op=action=>'[data-device-op="'+action+'"]';
  const waitRows=count=>p.waitForFunction(n=>document.querySelectorAll('[data-device-row]').length===n,count);
  async function fits(label){
    const clipped=await p.evaluate(()=>{
      const sel='.mask:not([inert]) :is(.sheet,.sheet-head,.sheet-body,.sheet-foot,.dc-bar,.dc-device,.dc-details,.dc-title,.dc-actions,.dc-editor,.body-copy)';
      return [...document.querySelectorAll(sel)].filter(el=>el.clientWidth&&el.scrollWidth>el.clientWidth+1)
        .map(el=>[el.className,el.clientWidth,el.scrollWidth]);
    });
    assert.deepEqual(clipped,[],label+': '+JSON.stringify(clipped));
  }
  await p.goto(app+'/#/cloud');
  let one={device_id:2},two={device_id:3};
  if(!mock){
    await wait('#cloudAuth');
    await p.fill('#cloudUsername',account.username);
    await p.fill('#cloudPassword',account.password);
    await click('#authSubmit');await wait('[data-act=manageAccount]');
    one=await loginPhone();two=await loginPhone();
    await click('[data-act=manageAccount]');await click('[data-act=manageDevices]');
  }
  await waitRows(3);
  assert.equal(await p.locator('.dc-current').count(),1);
  assert.equal(await p.locator('.dc-current '+op('revoke')).count(),0);
  assert.equal(await p.locator(op('revoke')).count(),2);
  assert.match(await p.innerText('.dc-bar'),/3 \/ 3[\s\S]+2 \/ 2/);
  const primary=row(one.device_id),secondary=row(two.device_id);
  const longName='W'.repeat(24),unsafe='<img src=x onerror=0>';
  async function save(target,name,expected){
    await click(target+op('rename'));
    await p.fill('#deviceNickname',name);
    await fits('修改设备名');
    await click('[data-device-save]');
    await p.waitForFunction(([selector,value])=>document.querySelector(selector)?.textContent===value,
      [target+'.dc-title bdi',expected]);
  }
  await click(primary+op('rename'));
  await p.fill('#deviceNickname','甲'.repeat(25));await click('[data-device-save]');
  await wait('[data-device-error]:not([hidden])');
  assert.equal(operations.filter(x=>x==='rename').length,0);
  await click('.dc-editor [data-act=dismiss]');
  await save(primary,'  '+longName+'  ',longName);
  await save(secondary,unsafe,unsafe);
  assert.equal(await p.locator('.dc-list img').count(),0);

  for(const width of [320,360,390,760]){
    await p.setViewportSize({width,height:width===320?650:800});
    for(const theme of ['light','dark']){
      await p.evaluate(t=>{document.documentElement.dataset.theme=t;},theme);
      await p.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
      await fits(width+'px '+theme);
      assert.equal(await p.evaluate(()=>document.documentElement.scrollWidth),width);
      if(process.env.TSS_CAPTURE_DIR&&width===320){
        await p.locator('#toast.show').waitFor({state:'detached'});
        await p.screenshot({path:path.join(process.env.TSS_CAPTURE_DIR,'device-center-'+theme+'.png'),animations:'disabled'});
      }
    }
  }
  await p.setViewportSize({width:320,height:650});
  await click(primary+op('revoke'));await wait(active+'[data-act=confirm]');
  await fits('退出确认');
  assert((await p.innerText(active+'.body-copy')).includes(longName));
  await click(active+'.sheet-foot [data-act=dismiss]');
  assert.equal(operations.filter(x=>x==='revoke').length,0);
  await save(secondary,'','Android 手机');
  rejectNext=-1;
  await click(op('list'));await wait('.dc-error [role=alert]');
  assert.equal(await p.locator('#cloudAuth').count(),0);
  await click('.dc-error '+op('list'));await waitRows(3);
  rejectNext=409;
  await click(primary+op('revoke'));await click(active+'[data-act=confirm]');
  await wait('.dc-error [role=alert]');await click('.dc-error '+op('list'));await waitRows(3);
  await click(primary+op('revoke'));await click(active+'[data-act=confirm]');
  await waitRows(2);
  assert.equal(await p.locator(primary.trim()).count(),0);
  assert.match(await p.innerText('.dc-bar'),/2 \/ 3[\s\S]+1 \/ 2/);
  if(!mock){
    for(const [actor,status] of [[one,401],[two,200]]){
      const response=await fetch(cloud+'/api/cloud/profile',{redirect:'error',
        headers:{'X-Token':actor.token,'X-TSS-Version':'1'}});
      assert.equal(response.status,status);
    }
    await click('.device-center .sheet-head [data-act=dismiss]');
    await p.waitForFunction(()=>document.querySelector('[data-session-count=total]')?.textContent==='2 / 3');
    await wait('[data-act=logout]');
  }
  assert.deepEqual(errors,[]);
  console.log('设备中心'+(mock?'合成页面':'本机联调')+'通过，覆盖 320、360、390、760px 深浅色、改名、转义、取消、冲突、断网和退出。');
}
(async()=>{
  const browser=await chromium.launch({headless:true,executablePath:process.env.TSS_BROWSER||undefined,
    args:['--no-first-run','--disable-background-networking']});
  try{await verify(browser);}finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
