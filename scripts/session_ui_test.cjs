// 只测试本机临时实例，不向公网发送任何账号请求。
const {chromium}=require('playwright');
const assert=require('node:assert/strict');
const {randomBytes}=require('node:crypto');
const path=require('node:path');
const [app,cloud]=process.argv.slice(2);
for(const url of [app,cloud])assert(/^http:\/\/127\.0\.0\.1:\d+$/.test(url));
const owner=JSON.parse(process.env.TSS_SYNTHETIC);
const note='把题干读完整，再检查关键词。';
async function loginOther(platform){
  const response=await fetch(cloud+'/api/cloud/login',{method:'POST',redirect:'error',
    headers:{'Content-Type':'application/json','X-TSS-Version':'11'},
    body:JSON.stringify({...owner,platform,installation_id:randomBytes(32).toString('hex')})});
  assert.equal(response.status,200);
  return (await response.json()).token;
}
async function verify(browser){
  const p=await browser.newPage({viewport:{width:390,height:844},hasTouch:true,isMobile:true,locale:'zh-CN',deviceScaleFactor:2});
  p.setDefaultTimeout(12500);
  const errors=[];
  p.on('pageerror',e=>errors.push(e.message));
  await p.route('**/*', r=>new URL(r.request().url()).origin===app?r.continue():r.abort());
  const wait=sel=>p.locator(sel).first().waitFor({state:'visible'});
  const click=sel=>p.locator(sel).filter({visible:true}).first().click();
  const act=action=>click('[data-act="'+action+'"]');
  const view=async(name,selector)=>{
    await p.goto(app+'/#/'+name);
    await wait('body[data-page="'+name+'"] #view:not([inert]) '+selector);
  };
  async function login(){
    await wait('#cloudAuth');
    assert.match(await p.innerText('.auth-note'),/3 台设备.*2 台/);
    await p.fill('#cloudUsername',owner.username);
    await p.fill('#cloudPassword',owner.password);
    await click('#authSubmit');await wait('.connected-panel');await wait('[data-act=studySync]');
  }
  async function counts(t,m){
    await act('manageAccount');
    for(const [key,expected] of [['total',t+' / 3'],['phones',m+' / 2']]){
      await p.waitForFunction(([k,value])=>document.querySelector('[data-session-count="'+k+'"]')?.textContent===value,[key,expected]);
    }
    assert.equal(await p.evaluate(()=>document.documentElement.scrollWidth),390);
  }
  await view('cloud','#cloudAuth');await login();
  await counts(1,0);
  await click('.sheet-head [data-act=dismiss]');
  await act('studySync');await wait('[data-act=autoSync][aria-checked=true]');
  await act('autoSync');await wait('[data-act=autoSync][aria-checked=false]');
  await click('.sheet-head [data-act=dismiss]');
  // 同一页面主动退出不会重载 WebView。确认离开预检后能续看，退出后访客看不到正文。
  const pasted='题型,题干,答案\n判断,仅当前账号可见的合成预检,对';
  const textTab='[data-act=importTab][data-value=text]';
  await view('import','.import-tabs');await click(textTab);
  await p.fill('#paste',pasted);await act('recognize');
  await wait('.preview-q:has-text("仅当前账号可见的合成预检")');
  await view('import','[data-to=preview]');
  assert.equal(await p.inputValue('#paste'),pasted);
  await view('cloud','.connected-panel');await act('logout');await act('confirm');await wait('#cloudAuth');
  await view('import','.import-tabs');await click(textTab);
  assert.equal(await p.locator('#view [data-to=preview]').count(),0);
  assert.equal(await p.inputValue('#paste'),'');
  await view('cloud','#cloudAuth');await login();
  console.log('主动退出后，访客无法继续上个账号的预检，粘贴内容已清空。');
  const first=await loginOther('Android');
  await loginOther('Android');
  await p.reload();await wait('[data-act=manageAccount]');await counts(3,2);
  if(process.env.TSS_CAPTURE_DIR){
    await p.waitForTimeout(470);
    assert.equal(await p.locator('input[type=password]').count(),0);
    await p.screenshot({path:path.join(process.env.TSS_CAPTURE_DIR,'devices.png'),animations:'disabled'});
  }
  await loginOther('Android');
  const denied=await fetch(cloud+'/api/cloud/profile',{headers:{'X-Token':first,'X-TSS-Version':'11'}});
  assert.equal(denied.status,401);
  await click('.sheet-head [data-act=dismiss]');
  await view('home','.start-btn');
  await act('start');await click('[data-key=B]');await act('grade');await wait('.feedback.incorrect');
  await act('studyNote');await p.fill('#noteBody',note);await click('.sheet-foot .btn');
  await wait('.note-preview');
  // 平板这次只触发总上限，最早的桌面客户端失效。暂停学习同步仍须及时发现。
  await loginOther('Android Tablet');
  const revoke=p.waitForResponse(r=>r.url()===app+'/api/cloud/profile'&&r.headers()['x-tss-refresh']==='expired');
  await p.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));
  await revoke;
  await wait('body[data-page=cloud] #cloudAuth');
  const current=await (await fetch(app+'/api/settings/cloud')).json();
  assert(!current.configured&&!current.account_id);
  const guest=(await (await fetch(app+'/api/questions/1')).json()).question;
  assert(!guest.note);
  assert(!(await p.innerText('body')).includes(note));
  await login();
  await view('home','[data-act=resumePractice]');
  await act('resumePractice');await wait('.feedback.incorrect');
  await wait('.note-preview:has-text("关键词")');
  assert.equal(await p.evaluate(pw=>JSON.stringify(localStorage).includes(pw),owner.password),false);
  assert.deepEqual(errors,[]);
  console.log('暂停同步时设备替换可见，退出隐藏旧笔记，复登恢复错题、笔记和练习位置。');
}
(async()=>{
  const browser=await chromium.launch({executablePath:process.env.TSS_BROWSER||undefined,headless:true,args:['--no-first-run','--disable-background-networking']});
  try{await verify(browser);}finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
