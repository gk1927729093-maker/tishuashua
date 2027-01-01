// 由 interface251_test.py 创建独立临时库。UI 测试不访问公网。
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {chromium}=require('playwright');
const [base,shots]=process.argv.slice(2);
assert.match(base,/^http:\/\/127\.0\.0\.1:\d+$/);
if(shots)fs.mkdirSync(shots,{recursive:true});
async function api(endpoint,data){
  const response=await fetch(base+'/api/'+endpoint,data&&{
    method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(data)
  });
  assert.ok(response.ok,endpoint+' '+response.status);
  return response.json();
}
async function seed(){
  const {id}=await api('banks',{name:'大学英语 · 阅读与词汇',description:'Vocabulary review'});
  const options=['at','in','on','by'].map((text,i)=>({key:'ABCD'[i],text}));
  for(const [stem,answer,explanation] of [
    ['The museum opens ___ nine every morning.','A','具体时刻前通常用 at。这里的 nine 表示上午九点。'],
    ['The library is closed ___ Mondays.','C','星期几前通常用 on。'],
    ['The book was published ___ 2021.','B','表示年份时用 in。'],
    ['The first train reached the city ___ noon.','A','at noon 表示在正午。']
  ])await api('banks/'+id+'/questions',{qtype:'single',chapter:'第一章 · 时间介词',options,answer,stem,explanation});
  return id;
}
async function open(browser,width=390,height=844,dark=false,reduce=true){
  const errors=[];
  const p=await browser.newPage({viewport:{width,height},isMobile:true,hasTouch:true,locale:'zh-CN',
    colorScheme:dark?'dark':'light',reducedMotion:reduce?'reduce':'no-preference'});
  p.setDefaultTimeout(7000);
  p.on('pageerror',e=>errors.push(String(e)));
  await p.route('**/*',route=>{
    const u=new URL(route.request().url());
    if(u.origin!==base)return route.abort();
    if(u.pathname==='/api/announcements'){
      if(u.search)return route.fulfill({json:{quiet:true,retry:240}});
      const server_time=Math.floor(Date.now()/1000);
      const items=[
        ['version','题刷刷 2.0 强制更新，请直接覆盖安装'],
        ['version','v0.8.3 错题本修复，请直接覆盖安装'],
        ['version','v99.0.1 强制更新'],
        ['general','v1.0 更新说明'],
        ['version','本周题库更新说明']
      ].map(([kind,title],id)=>({id:id+1,revision:1,kind,title,body:'内容仅用于本地验收。',starts:server_time-5,ends:server_time+3600,pinned:false}));
      return route.fulfill({json:{items,cursor:'local',server_time}});
    }
    if(u.pathname==='/api/update')return route.fulfill({json:{quiet:true,retry:240}});
    return route.continue();
  });
  await p.addInitScript(()=>localStorage.setItem('ts_updateAlerts','off'));
  const loc=s=>p.locator(s).first();
  const wait=s=>loc(s).waitFor({state:'visible'});
  const tap=s=>loc(s).tap();
  const gone=s=>loc(s).waitFor({state:'detached'});
  const route=async(to,ready='h1')=>{
    await p.goto(base+'/#/'+to);
    await wait('body[data-page="'+to.split('/')[0]+'"] #view:not([inert]) '+ready);
  };
  const snap=async name=>{
    await p.evaluate(async()=>{await document.fonts.ready;await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));});
    const w=await p.evaluate(()=>[innerWidth,document.documentElement.scrollWidth]);
    assert.equal(w[0],p.viewportSize().width,name);
    assert.ok(w[1]<=w[0]+1,name+' 横向溢出 '+w);
    if(shots)await p.screenshot({path:path.join(shots,name+'.png'),animations:'disabled'});
  };
  const done=async()=>{assert.deepEqual(errors,[]);await p.close();};
  return {p,loc,wait,tap,gone,route,snap,done};
}
async function settings(browser,width,height,dark,reduce){
  const {p,loc,wait,tap,gone,route,snap,done}=await open(browser,width,height,dark,reduce);
  const button='[data-act=findSetting]',input='.setting-finder input',result='.find-scroll button';
  await route('me',button);
  const find=async word=>{
    await tap(button);await wait(input);
    assert(await loc(input).evaluate(el=>document.activeElement===el));
    await loc(input).fill(word);
  };
  await find('');
  assert.ok(await p.locator(result).count()>=4);
  await snap('finder-'+width);
  await loc(input).fill('ＡＩ');assert.match(await loc(result).innerText(),/AI 模型/);
  await loc(input).fill('邀请');
  assert.equal(await p.locator(result).count(),0,'未登录时不能搜出管理员入口');
  await p.keyboard.press('Enter');
  await wait(input);
  await tap('.find-control button');
  assert.equal(await loc(input).inputValue(),'');
  await loc(input).fill('字号');
  assert.equal(await loc(result).innerText(),'阅读与答题');
  await p.keyboard.press('Enter');
  assert(await loc(result).evaluate(el=>document.activeElement===el));
  await p.keyboard.press('Enter');
  await wait('.sheet[aria-label="阅读设置"]');
  await p.keyboard.press('Escape');await gone('.mask');
  await find('夜间');await tap(result);await wait('.theme-options');
  await p.evaluate(()=>window.tssBack());await gone('.mask');
  await find('备份');assert.match(await loc(result).innerText(),/离线换机/);
  await tap(result);await wait('.sheet');await gone('.setting-finder');
  assert.match(await loc('.sheet-head').innerText(),/换机/);
  await p.evaluate(()=>window.tssBack());await gone('.mask');
  await find('考试');await tap(result);await wait('body[data-page=history] h1');
  await tap('[data-tab=me]');await wait(button);
  await find('动效');await tap(result);await gone('.mask');
  assert.equal(await loc('[data-act=motion]').getAttribute('aria-checked'),'false');
  await find('动效');await tap(result);await gone('.mask');
  assert.equal(await loc('[data-act=motion]').getAttribute('aria-checked'),'true');
  await loc(button).focus();await p.keyboard.press('Enter');await wait(input);
  await p.keyboard.press('Escape');await gone('.mask');
  assert(await loc(button).evaluate(el=>document.activeElement===el),'恢复到搜索入口');
  if(width===390){
    await find('字号');assert.equal(await p.locator('#toast.show').count(),0);
    await p.setViewportSize({width:390,height:316});
    // 截图会自动结束动画。无截图运行也要等设置面板完成入场，再测量键盘上方的可见区域。
    await loc('.setting-finder').evaluate(async el=>{
      const opening=el.getAnimations().filter(a=>a.playState==='running');
      await Promise.allSettled(opening.map(a=>a.finished));
    });
    await snap('keyboard');
    const box=await loc(result).boundingBox();
    assert(box.y>=0&&box.y+box.height<=316,'键盘弹出后首项可见');
    await tap(result);await wait('.sheet[aria-label="阅读设置"]');
    await p.keyboard.press('Escape');await gone('.mask');
    await p.setViewportSize({width,height});
  }
  await done();
  console.log(width+'×'+height+' 搜索、清除、权限、回车、返回、焦点恢复和开关通过。');
}
async function gestures(browser){
  const {p,loc,wait,gone,route,done}=await open(browser,390,710,false,false);
  await route('me','.lines');
  const btn=loc('[data-act=findSetting]');
  await btn.click();
  const bar=loc('.sheet-head'),panel=loc('.sheet');
  await wait('.setting-finder input');
  // 手指落在正在弹出的面板上，轻触和短拖都应保留它。
  const head=await bar.boundingBox();
  if(head.y+22<710)await p.mouse.click(head.x+36,head.y+22);
  await panel.evaluate(el=>Promise.allSettled(el.getAnimations().map(a=>a.finished)));
  const r=await bar.boundingBox();
  await p.mouse.move(r.x+95,r.y+28);await p.mouse.down();await p.mouse.move(r.x+96,r.y+37);
  await p.mouse.up();await wait('.setting-finder input');
  const field=await loc('.find-control input').boundingBox();
  await p.mouse.move(field.x+20,field.y+20);await p.mouse.down();await p.mouse.move(50,23,{steps:5});
  await p.mouse.up();await wait('.setting-finder input');
  await p.mouse.click(30,25);await gone('.mask');
  await btn.click();await wait('.setting-finder input');
  await loc('.sheet').evaluate(el=>Promise.allSettled(el.getAnimations().map(a=>a.finished)));
  const pos=await bar.boundingBox();
  await p.mouse.move(pos.x+100,pos.y+22);await p.mouse.down();await p.mouse.move(pos.x+103,pos.y+225,{steps:8});
  await p.mouse.up();await gone('.mask');
  await p.evaluate(()=>scrollTo(0,document.body.scrollHeight));
  await wait('[data-tab=me].back-top');
  assert.match(await loc('[data-tab=me]').getAttribute('aria-label'),/回到顶部/);
  await loc('[data-tab=me]').tap();
  await p.waitForFunction(()=>scrollY===0);
  await done();console.log('弹层短拖、跨遮罩松手、点击遮罩、长拖及当前标签回顶通过。');
}
async function notices(browser){
  const {p,loc,wait,tap,gone,route,snap,done}=await open(browser,320,674,true);
  await route('home','.featured');await wait('#notice-strip .ann-strip');
  assert.equal(await loc('#notice-strip button span').innerText(),'往期更新 · 题刷刷 v2.0');
  await tap('#notice-strip [data-act=publicNotices]');
  await wait('.ann-item[open] .ann-version');
  assert.equal(await p.locator('.ann-item').count(),5);
  assert.match(await loc('.ann-item[open] .ann-title').innerText(),/题刷刷 2.0 强制更新，请直接覆盖安装/);
  assert.equal(await p.locator('.ann-item .ann-version').count(),2);
  assert.equal(await p.locator('.ann-item .ann-meta em').count(),4);
  await snap('notices');
  await p.evaluate(()=>window.tssBack());await gone('.mask');
  await wait('#notice-strip button span:text-is("往期更新 · 题刷刷 v0.8.3")');
  await tap('#notice-strip [data-act=dismissNotice]');
  assert.equal(await loc('#notice-strip button span').innerText(),'v99.0.1 强制更新');
  await done();console.log('往期安装公告仅增加版本说明，未读计数、公告原文、普通通知和未来更新保留。');
}
async function practice(browser,id){
  const {p,loc,wait,tap,gone,route,snap,done}=await open(browser);
  await route('banks','#libraryQuery');
  await loc('#libraryQuery').fill('ｖＯＣＡＢＵＬＡＲＹ');
  await wait('.shelf-go[data-bank="'+id+'"]');
  assert.equal(await p.locator('.shelf-row:visible').count(),1);
  await tap('.shelf-tabs [data-value=wrong]');await wait('.shelf-empty');
  await tap('.shelf-empty button');assert.equal(await loc('#libraryQuery').inputValue(),'');
  await loc('#libraryQuery').fill('大学 英语');
  await tap('.shelf-go[data-bank="'+id+'"]');await wait('.study-progress');
  assert(await loc('[data-act=grade]').isDisabled());
  await tap('.choice[data-key=B]');await wait('.choice.chosen[aria-pressed=true]');
  await snap('study');await tap('[data-act=grade]');await wait('.feedback.incorrect');
  assert.equal(await p.locator('.choice.right').count(),1);
  assert(await p.evaluate(()=>{
    const p=document.querySelector('.analysis p');
    const bottom=document.querySelector('.study .fixed').getBoundingClientRect().top;
    return p.getBoundingClientRect().top+parseFloat(getComputedStyle(p).lineHeight)<=bottom+1;
  }),'判题后解析首行可见');
  await snap('study-response');
  await tap('[data-act=move][data-by="1"]');
  await wait('.study-progress b:text-is("2")');
  await tap('.choice[data-key=C]');
  await tap('[data-act=leaveStudy]');await wait('.bank-overview');
  await tap('[data-tab=home]');await wait('.featured [data-act=resumePractice]');
  await snap('paper-resume');
  await tap('.featured .start-btn');await wait('.study-progress b:text-is("2")');
  await wait('.choice[data-key=C][aria-pressed=true]');
  await tap('[data-act=leaveStudy]');await wait('.bank-overview');
  await tap('[data-tab=banks]');await wait('#libraryQuery');
  await tap('.shelf-tabs [data-value=active]');await wait('.shelf-go[data-bank="'+id+'"]');
  await snap('bank-active');
  await tap('.shelf-tabs [data-value=wrong]');await wait('.shelf-go[data-bank="'+id+'"]');
  await tap('[data-tab=wrong]');await wait('.wrong-card');
  assert.equal(await p.locator('.wrong-tabs button').count(),4);
  await tap('.wrong-card summary');await tap('.wrong-card [data-act=markReason]');
  await wait('.wrong-card [data-act=markReason][aria-pressed=true]');
  await snap('reason-edit');
  await tap('.wrong-card summary');
  await p.reload();await wait('.wrong-card');
  assert.notEqual(await loc('.wrong-card [data-reason-summary]').innerText(),'标记错因');
  assert.equal((await api('banks/'+id)).stats.wrong_active,1);
  const exam=await api('exam/start',{bank_id:id,count:0,duration_min:45,summary_only:true});
  await tap('[data-tab=home]');await wait('.featured[data-to="exam/'+exam.exam_id+'"]');
  const initial=await loc('[data-remaining]').innerText();
  await p.waitForFunction(s=>document.querySelector('[data-remaining]').innerText!==s,initial);
  await tap('.featured');await wait('.timer');
  await tap('.choice[data-key=B]');await wait('#saveStatus:has-text("已保存")');
  await snap('exam-save');
  await tap('[data-act=leaveStudy]');await tap('.sheet-foot [data-act=confirm]');await gone('.mask');
  await wait('.featured [data-remaining]');
  assert.match(await loc('.featured').innerText(),/已答\s*1\s*\/\s*4/);
  await tap('.featured');await wait('.choice[data-key=B][aria-pressed=true]');
  const reopened=await api('exam/'+exam.exam_id);
  assert.equal(reopened.status,'ongoing');assert.deepEqual(Object.values(reopened.answers),['B']);
  await done();console.log('题库搜索与筛选、答题、续练、错因保存、倒计时和未交卷草稿优先恢复通过。');
}
(async()=>{
  const browser=await chromium.launch({executablePath:process.env.TSS_BROWSER,headless:true,args:['--disable-background-networking']});
  try{
    const id=await seed();
    for(const args of [[390,844,false,false],[320,648,true,true],[768,1024,false,true],[812,375,true,false]])
      await settings(browser,...args);
    await gestures(browser);await notices(browser);await practice(browser,id);
  }finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
