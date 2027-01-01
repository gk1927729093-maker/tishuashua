// 由 memo_timer_test.py 启动隔离客户端。只访问这个临时回环地址。
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {chromium}=require('playwright');
const [base,shots]=process.argv.slice(2);
assert.match(base,/^http:\/\/127\.0\.0\.1:\d+$/);
if(shots)fs.mkdirSync(shots,{recursive:true});

async function api(endpoint,data){
  const opts=data?{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(data)}:{};
  const res=await fetch(base+'/api/'+endpoint,{...opts,redirect:'error'});
  assert.ok(res.ok,endpoint+' '+res.status);
  return res.json();
}
async function seed(title,size){
  const rows=Array.from({length:size},(_,i)=>({
    qtype:'single',chapter:'第一章 · 时间介词',stem:`词汇练习 ${i+1}　The museum opens ___ nine.`,
    options:['at','in','on','by'].map((text,k)=>({key:'ABCD'[k],text})),
    answer:'A',explanation:'具体钟点前用 at。'
  }));
  const imported=await api('import/commit-rows',{source_type:'text',bank_name:title,rows});
  assert.equal(imported.inserted,size);
  assert.equal(imported.report.inserted_ids.length,size);
  return {id:imported.bank_id,ids:imported.report.inserted_ids};
}
async function scores({id,ids}){
  const {stats}=await api('banks/'+id);
  const history=await Promise.all(ids.map(q=>api('review/'+q)));
  return {stats,history};
}

const setup='[data-act=memoPace]',toggle='[data-act=toggleMemoPace]',save='[data-act=saveMemoPace]';
const sheet='.memo-pace-sheet',next='[data-act=move][data-by="1"]';
async function open(browser,bank,{small=false,virtual=false}={}){
  const p=await browser.newPage({
    viewport:small?{width:320,height:648}:{width:390,height:844},
    isMobile:true,hasTouch:true,locale:'zh-CN',serviceWorkers:'block',
    colorScheme:small?'dark':'light',reducedMotion:'reduce'
  });
  if(virtual)await p.clock.install();
  p.setDefaultTimeout(6000);
  const errors=[],writes=[];
  p.on('pageerror',e=>errors.push(e.message));
  await p.route('**/*',route=>{
    const url=new URL(route.request().url());
    if(url.origin!==base)return route.abort();
    if(/^\/api\/(announcements|update)(\/|$)/.test(url.pathname))
      return route.fulfill({json:{quiet:true,retry:240}});
    if(/^\/api\/(practice\/answer|exam\/\d+\/(answer|submit))$/.test(url.pathname))writes.push(url.pathname);
    return route.continue();
  });
  await p.addInitScript(()=>localStorage.setItem('ts_updateAlerts','off'));
  const loc=s=>p.locator(s).first(),tap=s=>loc(s).tap(),wait=s=>loc(s).waitFor();
  const gone=s=>loc(s).waitFor({state:'detached'});
  const number=async n=>assert.equal(await loc('.study-progress b').innerText(),String(n),'题号不符合预期');
  const playing=async yes=>assert.equal(await loc(toggle).getAttribute('aria-pressed'),String(yes));
  const seconds=async n=>assert.equal((await loc('#memoCountdown').innerText()).replace(/\s/g,''),n+'秒');
  const answer=async visible=>{
    assert.equal(await loc('.top-recall').getAttribute('aria-expanded'),String(visible));
    assert.equal(await p.locator('#study .feedback').count(),Number(visible));
    assert.equal(await p.locator('#study .choice.right').count(),Number(visible));
  };
  async function snap(name,controls){
    const width=await p.evaluate(()=>[innerWidth,document.documentElement.scrollWidth]);
    assert.equal(width[0],p.viewportSize().width);
    assert.ok(width[1]<=width[0]+1,name+' 横向溢出 '+width);
    for(const selector of controls){
      const ok=await loc(selector).evaluate(el=>{
        const r=el.getBoundingClientRect();
        return r.width>0&&r.height>0&&r.left>=-1&&r.right<=innerWidth+1&&
          el.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));
      });
      assert.ok(ok,name+' 控件被遮挡或越界 '+selector);
    }
    if(shots)await p.screenshot({path:path.join(shots,name+'.png'),animations:'disabled'});
  }
  async function settings(){
    await tap(setup);await wait(sheet);await wait('#memoSeconds');
  }
  async function pace(n,only=false){
    await settings();
    await loc('#memoSeconds').fill(String(n));
    await loc('#memoOnlyThis').setChecked(only);
    const start=Date.now();
    await tap(save);await gone(sheet);
    return start;
  }
  async function jump(n){
    await tap('.study-progress [data-act=sheet]');await wait('.study-sheet');
    await tap(`[data-act=jump][data-index="${n-1}"]`);await gone('.study-sheet');await number(n);
  }
  const initial=await scores(bank);
  await p.goto(base+'/#/bank/'+bank.id);
  await tap('[data-act=quick][data-mode=memorize]');await wait('.exercise.reciting');await wait(setup);
  await number(1);
  assert.equal(await p.locator(toggle+'[aria-pressed=true]').count(),0,'首次进入不能自动播放');
  async function done(){
    assert.deepEqual(writes,[],'背题不得写入作答或自动交卷');
    assert.deepEqual(await scores(bank),initial,'背题不得改变答题统计、历史和错题');
    assert.deepEqual(errors,[]);
    await p.close();
  }
  return {p,loc,tap,wait,gone,number,playing,seconds,answer,snap,settings,pace,jump,done};
}

// 真实时钟校验最短时长，首次只设置一题不应开启全局自动切换。
async function oneShot(browser){
  const bank=await seed('单题定时 · 小屏',3);
  // 先留下合成错答，与后面完全未练的题库一起覆盖两种记录基线。
  const old=await api('practice/answer',{question_id:bank.ids[0],answer:'B',mode:'order',time_ms:1200});
  assert.equal(old.is_correct,false);
  assert.equal((await api('banks/'+bank.id)).stats.wrong_active,1);
  const {p,loc,tap,wait,gone,number,playing,snap,pace,done}=await open(browser,bank,{small:true});
  await snap('memo-idle-320',[setup,next]);
  const start=await pace(1,true);
  await wait('.study-progress b:text-is("2")');
  const elapsed=Date.now()-start;
  assert.ok(elapsed>=850&&elapsed<2600,'1 秒切题实测 '+elapsed+' 毫秒');
  await p.waitForTimeout(1450);await number(2);
  assert.equal(await p.locator(toggle+'[aria-pressed=true]').count(),0);
  await tap(setup);await wait(sheet);
  await loc('#memoSeconds').fill('3600');
  await loc('#memoOnlyThis').setChecked(false);
  await snap('memo-settings-320',['#memoSeconds',save]);
  await tap(save);await gone(sheet);await playing(true);
  await snap('memo-active-320',[setup,toggle,next]);
  await tap(toggle);await playing(false);
  await snap('memo-paused-320',[setup,toggle,next]);
  await done();
  console.log('320px 单题 1 秒实时时钟、下一题恢复手动、原错答保留和弹层布局通过。');
}

// 其余断言由页面时钟推进，切题前后各检查一次，避免依赖宿主机的性能。
async function timed(browser){
  const bank=await seed('定时背题 · 课堂词汇',8);
  const {p,loc,tap,wait,gone,number,playing,seconds,answer,snap,settings,pace,jump,done}=await open(browser,bank,{virtual:true});
  await p.clock.pauseAt(new Date(Date.now()+1200));
  const step=ms=>p.clock.runFor(ms);
  const dismiss=async()=>{await tap('.sheet [data-act=dismiss]');await gone('.mask');};
  await step(12000);await number(1);await answer(true);
  await settings();
  await tap('[data-seconds="15"]');await tap('[data-step="-1"]');
  assert.equal(await loc('#memoSeconds').inputValue(),'14');
  await tap('[data-step="1"]');
  assert.equal(await loc('[data-seconds="15"]').getAttribute('aria-pressed'),'true');
  await loc('#memoSeconds').fill('１');
  assert.ok(await loc('[data-step="-1"]').isDisabled());
  assert.ok(await loc(save).isEnabled());
  await loc('#memoSeconds').fill('3600');
  assert.ok(await loc('[data-step="1"]').isDisabled());
  for(const invalid of ['','0','-1','1.5','3601']){
    await loc('#memoSeconds').fill(invalid);
    assert.ok(await loc(save).isDisabled());
    assert.equal(await loc('#memoSeconds').getAttribute('aria-invalid'),'true');
    await p.keyboard.press('Enter');
    assert.ok(await loc(sheet).isVisible(),'错误时长被接受 '+invalid);
  }
  await dismiss();
  await pace(3600);await playing(true);await seconds(3600);
  await step(1400);await seconds(3599);await number(1);
  await settings();await tap('[data-act=stopMemoPace]');await gone(sheet);
  assert.equal(await p.locator(toggle+'[aria-pressed=true]').count(),0);
  await tap('[data-act=reading]');await tap('[data-act=recallFirst]');
  await tap('[data-act=oneHand]');await loc('#fontRange').fill('25');await dismiss();
  await answer(false);
  await pace(6);await playing(true);await seconds(6);
  await snap('memo-running',[setup,toggle,next]);
  await step(3600);await number(1);await answer(false);
  await step(850);await number(1);await answer(true);
  await snap('memo-revealed',[setup,toggle]);
  await step(1200);await number(1);
  await step(750);await number(2);await answer(false);
  await pace(3,true);await seconds(3);
  await step(1650);await answer(false);
  await step(750);await number(2);await answer(true);
  await step(1000);await number(3);await answer(false);await seconds(6);
  console.log('时长校验、默认关闭、先背后看、总时长和单题覆盖通过。');

  await step(2900);await number(3);await answer(false);
  await tap('.study-progress [data-act=sheet]');await wait('.study-sheet');
  await step(7600);await number(3);await answer(false);await dismiss();
  await step(1300);await number(3);await answer(true);
  await jump(5);await seconds(6);
  await step(3200);await number(5);await answer(false);
  // 无头浏览器切换标签页不一定触发 visibilitychange，在页面上重放切后台事件。
  const hidden=value=>p.evaluate(state=>{
    for(const [key,v] of [['hidden',true],['visibilityState','hidden']]){
      if(state)Object.defineProperty(document,key,{configurable:true,value:v});
      else delete document[key];
    }
    document.dispatchEvent(new Event('visibilitychange'));
  },value);
  await hidden(true);await step(13000);await number(5);await answer(false);
  await hidden(false);await step(1250);await number(5);await answer(true);
  await step(1900);await number(6);await answer(false);
  await step(1150);await tap('[data-act=studyNote]');await wait('#noteBody');
  await loc('#noteBody').fill('定时背题测试笔记');await step(7900);
  await wait('.note-status:has-text("已保存")');await number(6);await answer(false);
  await dismiss();await step(3200);await number(6);await answer(true);
  await step(1900);await number(7);
  console.log('题卡、手动跳题重置、前后台暂停和写笔记保持剩余时间通过。');

  await tap(toggle);await playing(false);
  await jump(2);await playing(false);await seconds(3);
  await settings();assert.ok(await loc('#memoOnlyThis').isChecked());
  await loc('#memoOnlyThis').uncheck();assert.equal(await loc('#memoSeconds').inputValue(),'6');
  await p.keyboard.press('Escape');await gone('.mask');
  await step(4400);await number(2);await playing(false);await seconds(3);
  await jump(3);await seconds(6);
  await step(8200);await number(3);await playing(false);await answer(false);
  await tap(toggle);await playing(true);await step(1550);await tap(toggle);await playing(false);
  await step(8500);await number(3);await seconds(5);
  await tap(toggle);await step(4850);await number(4);
  // 长按阅读、主动查看再隐藏答案时，不能强行翻页或重复揭晓。
  const stem=await loc('.stem').boundingBox();
  await p.mouse.move(stem.x+20,stem.y+15);await p.mouse.down();await step(8200);
  await number(4);await answer(false);await p.mouse.up();
  await tap('.top-recall');await answer(true);await tap('.top-recall');await answer(false);
  await step(4300);await number(4);await answer(false);
  await jump(8);await step(8500);await number(8);await playing(false);await answer(true);
  assert.match(await loc('#memoCountdown').innerText(),/已到末题/);
  await snap('memo-last',[toggle,next]);
  await tap(toggle);await playing(true);await seconds(6);
  await settings();await tap('[data-act=stopMemoPace]');await gone(sheet);
  await jump(1);await step(9000);await number(1);
  await jump(8);await pace(2);await tap(next);await wait('.bank-overview');
  await step(4500);await wait('.bank-overview');

  await tap('[data-act=quick][data-mode=order]');await wait('#study .choice');
  const absent=async()=>assert.equal(await p.locator(setup+','+toggle+',#memoCountdown').count(),0);
  await absent();await tap('.choice[data-key=B]');await step(5100);
  await number(1);await wait('.choice.chosen[data-key=B]');await wait('[data-act=grade]');
  await tap('[data-act=leaveStudy]');await wait('.bank-overview');
  const exam=await api('exam/start',{bank_id:bank.id,count:0,duration_min:10,summary_only:true});
  await p.goto(base+'/#/exam/'+exam.exam_id);await wait('#countdown');await absent();
  const time=await loc('#countdown').innerText();
  await step(4600);await number(1);assert.notEqual(await loc('#countdown').innerText(),time);
  const reopened=await api('exam/'+exam.exam_id);
  assert.equal(reopened.status,'ongoing');assert.deepEqual(reopened.answers,{});
  await done();
  console.log('手动暂停恢复、末题停留与重播、关闭与结束、普通练习及考试隔离和零成绩写入通过。');
}

(async()=>{
  const edge=process.env.TSS_BROWSER?{executablePath:process.env.TSS_BROWSER}:{channel:'msedge'};
  const browser=await chromium.launch({...edge,headless:true,args:[
    '--disable-background-networking','--disable-sync','--disable-component-update',
    '--proxy-server=http://127.0.0.1:1','--proxy-bypass-list=127.0.0.1',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'
  ]});
  try{await oneShot(browser);await timed(browser);}finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
