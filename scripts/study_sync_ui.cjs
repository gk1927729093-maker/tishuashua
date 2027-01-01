// 由 study_sync_test.py --ui 驱动。仅连接回环地址，截图中不保存邀请和口令。
const {chromium}=require('playwright');
const assert=require('node:assert/strict');
const path=require('node:path');
const {randomInt}=require('node:crypto');
const bases=process.argv.slice(2);
if(!bases.every(x=>/^http:\/\/127\.0\.0\.1:\d+$/.test(x))||bases.length!==3)throw Error('必须使用独立的临时服务');
const owner=JSON.parse(process.env.TSS_SYNTHETIC);
const secondary={username:'林间自习室',password:String(randomInt(100000,1000000))};
const errors=[];
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function verify(browser){
  const screens=[];
  for(const base of bases){
    const p=await browser.newPage({viewport:{width:390,height:844},hasTouch:true,isMobile:true,locale:'zh-CN',deviceScaleFactor:2});
    p.setDefaultTimeout(8000);
    p.on('pageerror',e=>errors.push(e.message));
    p.on('request',r=>{if(!bases.includes(new URL(r.url()).origin))errors.push('意外的外部访问');});
    const click=s=>p.locator(s).filter({visible:true}).first().click();
    const wait=s=>p.locator(s).first().waitFor({state:'visible'});
    const act=a=>click('[data-act="'+a+'"]');
    async function view(route,el){
      await p.goto(base+'/#/'+route);
      await wait('body[data-page="'+route+'"] #view:not([inert]) '+el);
    }
    async function login(person,code){
      await view('cloud','#cloudAuth');
      if(code){await click('[data-act=authMode][data-value=register]');await p.fill('#cloudInvite',code);}
      await p.fill('#cloudUsername',person.username);
      await p.fill('#cloudPassword',person.password);
      await click('#authSubmit');
      await wait('.connected-panel');await wait('[data-act=studySync]');
    }
    async function screenshot(label){
      await p.evaluate(()=>document.fonts.ready);
      await p.waitForSelector('#toast.show',{state:'detached'});
      await pause(360);
      assert(await p.evaluate(()=>document.documentElement.scrollWidth===innerWidth&&![...document.querySelectorAll('.sheet,.member-layout,.issued-code')].some(n=>n.scrollWidth>n.clientWidth+1)),label+' 出现水平溢出');
      assert(await p.evaluate(()=>!document.querySelector('.issued-code')&&[...document.querySelectorAll('[data-password],#cloudInvite')].every(x=>!x.value)),'不可截取凭据');
      if(process.env.TSS_CAPTURE_DIR)await p.screenshot({path:path.join(process.env.TSS_CAPTURE_DIR,label+'.png'),animations:'disabled'});
    }
    screens.push({base,p,wait,click,act,view,login,screenshot});
  }
  const [a,b,c]=screens;
  await a.login(owner);
  await a.wait('[data-permission]');
  await a.click('[data-permission]');
  await a.wait('.member-layout');
  await a.act('issueInvite');
  await a.wait('.issued-code');
  const code=(await a.p.innerText('.issued-code')).replace(/\s+/g,'');
  assert(/^[A-Z0-9]{12}$/.test(code));
  await a.click('.sheet-foot [data-act=dismiss]');
  await c.login(secondary,code);
  assert.equal(await c.p.locator('[data-permission]:visible').count(),0);
  await a.act('promote');
  await a.p.fill('#adminName',secondary.username);
  await a.screenshot('admin-assign');
  await a.p.fill('#ownerPass',owner.password);
  await a.click('.admin-form [type=submit]');
  await a.wait('[data-act=demote]');
  await a.screenshot('admin');
  await a.p.emulateMedia({colorScheme:'dark',reducedMotion:'reduce'});
  await a.p.setViewportSize({width:320,height:680});
  await a.screenshot('admin-compact');
  await a.p.setViewportSize({width:1250,height:800});
  await a.screenshot('admin-wide');
  await a.p.setViewportSize({width:390,height:844});await a.p.emulateMedia({colorScheme:'light',reducedMotion:'no-preference'});
  await c.view('me','[data-permission]');
  await c.click('[data-permission]');
  await c.wait('.admin-help');
  assert.equal(await c.p.locator('[data-act=promote]').count(),0);
  await c.act('issueInvite');await c.wait('.issued-code');
  await c.click('.sheet-foot [data-act=dismiss]');await c.act('revokeInvites');await c.act('confirm');
  await c.wait('[data-active-codes]:has-text("0")');
  await a.act('demote');await a.p.fill('#ownerPass',owner.password);await a.click('.admin-form [type=submit]');
  await a.p.waitForSelector('[data-act=demote]',{state:'detached'});
  await c.p.reload();await c.wait('[data-act=goto][data-to=me]');
  console.log('三屏管理界面、应用内发码并注册、授予和撤销管理员通过。');
  await a.view('home','.start-btn');
  await a.act('start');await a.click('[data-key=B]');await a.act('grade');await a.wait('.feedback.incorrect');
  await a.act('studyNote');await a.p.fill('#noteBody','先看题干中的关键词。');await a.click('.sheet-foot .btn');await a.wait('.note-preview');
  await a.act('studyBookmark');await a.wait('.bookmark.saved');
  await a.act('sheet');await a.click('[data-index="2"]');
  await a.act('leaveStudy');await a.wait('.bank-overview');
  await a.view('me','[data-act=studySync]');
  await a.wait('[data-sync-caption]:has-text("已同步")');
  await a.screenshot('profile');
  await a.act('studySync');await a.wait('[data-sync-now]');
  await a.act('syncNow');await a.wait('.sheet [data-sync-caption]:has-text("已同步")');
  await a.screenshot('study-sync');
  await a.act('autoSync');await a.wait('[data-act=autoSync][aria-checked=false]');
  await a.act('autoSync');await a.wait('[data-act=autoSync][aria-checked=true]');
  await a.click('.sheet-head [data-act=dismiss]');
  await b.login(owner);
  await b.wait('[data-sync-caption]:has-text("已同步")');
  await b.view('home','[data-act=resumePractice]');
  await b.act('resumePractice');await b.wait('.study-progress');
  assert.match(await b.p.innerText('.study-progress [data-act=sheet]'),/3\s*\/\s*18/);
  await b.act('sheet');await b.click('[data-index="0"]');await b.wait('.bookmark.saved');
  await b.wait('.feedback.incorrect');await b.wait('.note-preview:has-text("关键词")');
  await b.screenshot('restored-study');
  for(const {p} of screens){
    const storage=await p.evaluate(()=>JSON.stringify(localStorage));
    for(const x of [owner.password,secondary.password,code])assert(!storage.includes(x));
  }
  assert.deepEqual(errors,[]);
  console.log('前台自动同步、手动同步、暂停与启用、第二台设备恢复断点及答题反馈通过。');
}
(async()=>{
  const browser=await chromium.launch({executablePath:process.env.TSS_BROWSER||undefined,headless:true,args:['--no-first-run','--disable-background-networking']});
  try{await verify(browser);}finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
