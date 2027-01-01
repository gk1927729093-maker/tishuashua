const assert=require('node:assert/strict'),path=require('node:path'),fs=require('node:fs');
const {chromium}=require('playwright');
const [base,bank,shots]=process.argv.slice(2);
assert.match(base,/^http:\/\/127\.0\.0\.1:\d+$/);assert.match(bank,/^\d+$/);
fs.mkdirSync(shots,{recursive:true});
(async()=>{
  const browser=await chromium.launch({headless:true,executablePath:process.env.TSS_BROWSER,args:['--disable-background-networking']});
  const page=await browser.newPage({viewport:{width:390,height:844},isMobile:true,hasTouch:true,locale:'zh-CN',reducedMotion:'reduce'});
  page.setDefaultTimeout(8000);
  const errors=[];
  page.on('pageerror',e=>{errors.push(e.message);console.error(e.message);});
  await page.route('**/*',r=>new URL(r.request().url()).origin===base?r.continue():r.abort());
  const find=q=>page.locator(q),click=q=>find(q).first().click(),act=a=>click('[data-act="'+a+'"]');
  async function choose(id){
    await act('switchSprint');await find('#sprintBank').selectOption(id);await act('saveSprintBank');
    await page.waitForFunction(v=>(localStorage.getItem('ts_season_subject')||'0')===v,id);
  }
  async function verifyQuick(name,id){
    await find(`.season-entry [data-act=sprint][data-bank="${id}"]`).waitFor();
    for(const widget of [false,true]){
      if(widget)await page.evaluate(()=>window.tssInbox('quick',0));
      else await click('.season-entry [data-act=sprint]');
      assert.equal(await find('.sprint-name').innerText(),name);
      assert.equal(await find('[data-act=sprintTime].on').getAttribute('data-value'),'5');
      await act('dismiss');await find('.sprint-name').waitFor({state:'detached'});
    }
  }
  async function visit(route,sel){
    await page.goto(base+'/#/'+route);
    await find(sel).first().waitFor();
  }
  const snap=async name=>{
    await page.screenshot({path:path.join(shots,name+'.png')});
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),name+' 页面横向溢出');
  };
  try{
    await visit('home','.season-entry');await snap('home');
    await choose(bank);await verifyQuick('合成个人备考',bank);await choose('0');
    await visit('wrong/active/'+bank,'.wrong-card');
    assert.equal(await find('.wrong-card').count(),30);await snap('wrong');
    await act('wrongMore');await find('.wrong-card').nth(37).waitFor();
    assert.equal(await find('.wrong-card').count(),38);
    await act('attempts');await find('.tss-timeline li').waitFor();await snap('timeline');
    await act('dismiss');
    await visit('bank/'+bank,'.bank-practice-tools');
    await click('[data-act=quick][data-mode=exam]');
    await click('#runCounts [data-value="0"]');
    assert.match(await find('#paceTip').innerText(),/0\.33/);
    await act('shortExam');assert.match(await find('#runNote').innerText(),/20/);
    await act('dismiss');await act('segments');await find('.part-row').first().waitFor();
    assert.match(await find('#partStats').innerText(),/36 组/);await snap('groups');
    await act('nextPart');await find('#study .exercise').waitFor();
    await act('reading');await act('oneHand');await act('dismiss');
    await find('.hand-bar').waitFor();
    await page.setViewportSize({width:320,height:728});
    await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
    const icons=find('.hand-bar .round svg');
    assert.equal(await icons.count(),3);
    for(const node of await icons.all())assert.ok(await node.isVisible());
    await snap('onehand');
    assert.equal(await find('.hand-bar .review-tools').count(),1);
    await page.setViewportSize({width:390,height:844});
    await act('flagQuestion');await find('[data-act=flagQuestion][aria-pressed=true]').waitFor();
    await click('[data-act=pick][data-key="对"]');await act('grade');
    await click('[data-act=move][data-by="1"]');
    const stem=await find('.stem').innerText();
    await act('leaveStudy');await find('.bank-overview').waitFor();
    await page.reload();await find('.bank-overview').waitFor();await act('resumePractice');
    await find('.stem').waitFor();assert.equal(await find('.stem').innerText(),stem);await snap('resume');
    await act('leaveStudy');await find('.bank-overview').waitFor();
    // 更改题量时不能因标题同为“第 1 组”恢复旧组，取消也不能覆盖原列表。
    await act('segments');await click('[data-act=partSize][data-value="20"]');await act('nextPart');
    await find('.mask.center [data-act=confirm]').waitFor();
    await click('.mask.center .sheet-foot [data-act=dismiss]');await find('.mask.center').waitFor({state:'detached'});
    await act('dismiss');await act('segments');
    await find('[data-act=partSize].on[data-value="50"]').waitFor();
    await act('nextPart');await find('.stem').waitFor();
    assert.equal(await find('.stem').innerText(),stem);
    await act('leaveStudy');await find('.bank-overview').waitFor();
    await visit('season','.season-hero');
    for(const [name,n] of [['合成英语',20],['合成思政',15],['合成代码推演',10]]){
      await act('plan');await find('#planBank').selectOption({label:name});
      if(n===20)await find('#examDate').fill(await page.evaluate(()=>{
        const d=new Date();d.setDate(d.getDate()+1);return d.toLocaleDateString('sv-SE');
      }));
      await find('#planMinutes').fill(String(n));await act('savePlan');
      await find('.plan-card').filter({hasText:name}).first().waitFor();
    }
    await find('.plan-metrics').nth(2).waitFor();await snap('season');
    const elapsed=await page.evaluate(async()=>Object.values((await (await fetch('/api/season/today')).json()).by_bank).reduce((sum,n)=>sum+n,0));
    const assigned=await find('.plan-metrics').evaluateAll(items=>items.reduce((sum,v)=>sum+Number(v.dataset.seconds),0));
    assert.equal(assigned+Math.floor(elapsed/1000),45*60);
    const id=name=>find('.plan-card').filter({hasText:name}).getAttribute('data-id');
    const english=await id('合成英语'),code=await id('合成代码推演');
    await visit('home','.season-entry');await verifyQuick('合成英语',english);
    await choose(code);await verifyQuick('合成代码推演',code);
    await page.reload();await verifyQuick('合成代码推演',code);
    await choose('0');await verifyQuick('合成英语',english);
    await act('budget');await find('#planBudget').fill('50');await act('saveBudget');
    await visit('season','.season-hero');assert.match(await find('.season-hero [data-act=budget]').innerText(),/50/);
    await click('[data-act=setBudget][data-value="15"]');await find('.plan-task').filter({hasText:'已推迟'}).nth(1).waitFor();
    await snap('brief');await act('todayPlan');await find('.exercise').waitFor();
    await act('leaveStudy');await find('.bank-overview').waitFor();
    await visit('data','.recovery-item,.plan-card');await snap('data');await act('feedback');await find('#steps').fill("打开题库，点击收藏后返回");
    const preview=await find('#previewIssue').innerText();assert.ok(preview.includes('点击收藏后返回')&&!preview.includes('合成'));
    await act('dismiss');await visit('me','[data-to=data]');await snap('me');
    await page.emulateMedia({colorScheme:'dark'});
    for(const width of [320,360,412,768]){
      await page.setViewportSize({width,height:812});
      await visit('season','.plan-metrics');await snap('dark'+width);
      await visit('home','.season-entry');await snap('home'+width);
    }
    assert.deepEqual(errors,[]);console.log('首批翻页、作答溯源、整库用时、分段重启、存疑、三科计划、缩时、反馈隐私与多屏宽通过。');
  }catch(e){await snap('failed').catch(()=>{});console.log((await find('body').innerText()).slice(0,450));throw e;}
  finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1});
