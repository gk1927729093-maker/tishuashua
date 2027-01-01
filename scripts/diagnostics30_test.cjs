const {chromium}=require('playwright'),fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const {base,admin,owner,code,shots}=JSON.parse(fs.readFileSync(0,'utf8'));
for(const url of [base,admin])assert.match(url,/^http:\/\/127\.0\.0\.1:\d+(?:\/admin\/)?$/);
if(shots)fs.mkdirSync(shots,{recursive:true});

async function view(browser,width,root){
  const page=await browser.newPage({viewport:{width,height:width<480?730:940},hasTouch:true,
    isMobile:width<480,locale:'zh-CN',reducedMotion:'reduce',serviceWorkers:'block'});
  page.setDefaultTimeout(7500);
  await page.route('**/*',route=>{
    const u=new URL(route.request().url());
    if(u.origin!==new URL(root).origin)return route.abort();
    if(u.pathname.startsWith('/api/update')||u.pathname.startsWith('/api/announcements'))
      return route.fulfill({json:{quiet:true,retry:120}});
    return route.continue();
  });
  return page;
}
async function shot(page,name){
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
  if(shots)await page.screenshot({path:path.join(shots,name+'.png'),animations:'disabled'});
}
async function phone(browser){
  const p=await view(browser,320,base);
  const q=s=>p.locator(s).first(),tap=s=>q(s).tap(),a=name=>'[data-act="'+name+'"]';
  let calls=[];
  await p.route(base+'/api/import/prepare?*',route=>route.fulfill({status:413,json:{error:'模拟文件限制'}}));
  await p.route(base+'/api/cloud/diagnostics',async route=>{
    calls.push(route.request().postDataJSON());
    const response=await route.fetch({maxRedirects:0});
    assert.equal(response.status(),200);
    // 模拟服务器已处理但手机没有收到第一次响应。
    if(calls.length===1)return route.abort();
    return route.fulfill({response});
  });
  await p.goto(base+'/#/me');await q(a('diagnostics')).waitFor();
  const signal=()=>p.evaluate(()=>window.dispatchEvent(new ErrorEvent('error',{message:'合成原文不可记录'})));
  await signal();await tap(a('diagnostics'));
  assert.equal(await p.locator('.diagnostic-counts').count(),0);
  await tap(a('diagnosticEnable'));
  await p.waitForFunction(()=>document.querySelector('[data-act=diagnostics]')?.textContent.includes('仅本机记录'));
  await signal();
  await p.evaluate(async()=>{
    const {api}=await import('/static/kit.js');
    await api('import/prepare?kind=text&name=synthetic.txt','模拟内容').catch(()=>{});
  });
  await tap(a('diagnostics'));await q('.diagnostic-counts').waitFor();
  assert.match(await q('.diagnostic-counts').innerText(),/文件超过限制/);
  assert.match(await q('.diagnostic-counts').innerText(),/界面异常/);
  assert.equal(calls.length,0);
  await shot(p,'diagnostic-preview');
  await tap(a('diagnosticSend'));await tap(a('dismiss')+':has-text("取消")');
  assert.equal(calls.length,0);
  await tap(a('diagnosticSend'));await tap(a('confirm'));
  await p.waitForFunction(()=>document.querySelector('#toast')?.textContent.includes('无法连接本地服务'));
  await tap(a('diagnosticSend'));await tap(a('confirm'));
  await q('.diagnostic-sheet').waitFor({state:'detached'});
  assert.equal(calls.length,2);assert.deepEqual(calls[0],calls[1]);
  assert.deepEqual(Object.keys(calls[0]).sort(),['counts','ticket']);
  assert.match(calls[0].ticket,/^[0-9a-f]{32}$/);
  assert.deepEqual(calls[0].counts,[1,0,0,0,0,0,0,1]);
  await tap(a('diagnostics'));await tap(a('diagnosticDisable'));
  await q('.diagnostic-sheet').waitFor({state:'detached'});
  assert.ok(await p.evaluate(()=>!Object.keys(localStorage).some(k=>k.includes('practice_diagnostic'))));
  await p.close();
}
async function consoleView(browser){
  const p=await view(browser,1360,admin);
  await p.goto(admin);
  await p.locator('#sign-in [name=username]').fill(owner.username);
  await p.locator('#sign-in [name=password]').fill(owner.password);
  await p.locator('#sign-in [type=submit]').click();
  await p.locator('#view:not([aria-busy]) .kpi').first().waitFor();
  await p.goto(admin+'#/analytics');
  await p.locator('.o3-diagnostics').waitFor();
  assert.match(await p.locator('.o3-diagnostics').innerText(),/文件超过限制/);
  assert.match(await p.locator('.o3-builds').innerText(),new RegExp('构建 '+code));
  await p.locator('.o3-diagnostics').scrollIntoViewIfNeeded();await shot(p,'owner-diagnostics');
  await p.setViewportSize({width:390,height:810});
  await p.locator('.o3-diagnostics').scrollIntoViewIfNeeded();await shot(p,'owner-diagnostics-mobile');
  await p.close();
}
(async()=>{
  const browser=await chromium.launch({...(process.env.TSS_BROWSER?{executablePath:process.env.TSS_BROWSER}:{channel:'msedge'}),headless:true,args:['--disable-component-update','--disable-background-networking','--proxy-server=http://127.0.0.1:1','--proxy-bypass-list=127.0.0.1','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
  try{await phone(browser);await consoleView(browser)}finally{await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});