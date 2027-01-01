// 真实组卷页面，题库、近卷记录和换机映射均为合成夹具，不访问服务器。
const assert=require('node:assert/strict'),path=require('node:path');
const {chromium}=require('playwright');
const root=path.resolve(__dirname,'../static'),base='http://127.0.0.1:59324';
(async()=>{
  const browser=await chromium.launch({headless:true,executablePath:process.env.TSS_BROWSER,args:['--disable-background-networking']});
  const page=await browser.newPage({viewport:{width:320,height:640},isMobile:true,hasTouch:true,locale:'zh-CN',reducedMotion:'reduce'});
  const errors=[],requests=[];
  let removed=false,offline=false;
  page.setDefaultTimeout(5400);page.on('pageerror',e=>errors.push(e.message));
  await page.route('**/*',async route=>{
    const req=route.request(),url=new URL(req.url()),p=url.pathname;
    if(url.origin!==base)return route.abort();
    if(p==='/')return route.fulfill({path:path.join(root,'index.html')});
    if(/^\/static\/[\w.-]+$/.test(p))return route.fulfill({path:path.join(root,path.basename(p))});
    const ok=json=>route.fulfill({json});
    if(p==='/api/stats')return ok({today_count:0,last7:[],total_count:0,streak_days:0,due_review:0});
    if(p==='/api/banks')return ok({banks:[{id:1,name:'合成课程',question_count:20,done_count:0,wrong_active:0,progress:0}]});
    if(p==='/api/exams')return ok({ongoing:[],exams:[]});
    if(p==='/api/exam/options')return ok({enabled:false});
    if(p==='/api/exam/catalog'){
      if(url.searchParams.get('whole_material')!=='true')errors.push('缺少整组材料计数');
      const n=Number(url.searchParams.get('exclude_recent')),few=n>=2;
      if(offline)return route.fulfill({status:503,json:{error:'请稍后重试'}});
      return ok({recent_count:n,excluded:few?15:n?2:0,groups:[
        {kind:'single',chapter:'第一章',all:few?2:n?9:10,unanswered:few?1:n?6:4,wrong:few?1:n?3:1,bookmarked:1,
          ...(!n&&{ratio_unanswered:7,ratio_wrong:3})},
        {kind:'multiple',chapter:removed?'替换章节':'第二章',all:few?3:n?9:10,unanswered:few?1:3,wrong:few?2:n?6:7,bookmarked:2}
      ]});
    }
    if(p==='/api/exam/start'){
      requests.push(req.postDataJSON());
      return route.fulfill({status:409,json:{error:'合成材料题无法按整组凑齐'}});
    }
    return ok({quiet:true,retry:240,items:[],jobs:[]});
  });
  const at=s=>page.locator(s).first(),click=s=>at(s).click(),fill=(s,v)=>at(s).fill(String(v));
  const start='[data-act=beginQuick]',summary='.mix-summary b';
  const blocked=async pattern=>{assert(await at(start).isDisabled());assert.match(await at(summary).innerText(),pattern);};
  const open=async()=>{
    await page.goto(base+'/#/home');
    await click('.quick-row [data-mode=exam]');await click('[data-paper=custom]');await at('#mixTime').waitFor();
  };
  const save=async name=>{await click('#mixSave');await fill('#mixName',name);await click('[data-template=save]');};
  const stored=()=>page.evaluate(async()=>JSON.parse((await import('/static/kit.js')).pref('exam_templates_1')));
  const verifySize=async(width,height)=>{
    await page.setViewportSize({width,height});
    const overflow=await page.evaluate(()=>{
      const nodes=document.querySelectorAll('.exam-planner,.exam-planner .sheet-body,.mix-config,.mix-head,.mix-scopes,.mix-line,.exam-planner .sheet-foot');
      return [...nodes].filter(n=>n.clientWidth+1<n.scrollWidth).map(n=>n.className);
    });
    assert.deepEqual(overflow,[]);
    const box=await at(start).boundingBox();assert(box.height>=36&&box.y+box.height<=height+1);
  };
  try{
    await open();await click('[data-scope=ratio]');
    assert.equal(await at('[data-scope=ratio] small').innerText(),'20');
    assert.equal(await at('[data-scope=wrong] small').innerText(),'8');
    assert.equal(await at('[data-scope=unanswered] small').innerText(),'7');
    assert.match(await at('#mixProjection').innerText(),/未练 7 题，真错 3 题/);
    await fill('#mixRatio',100);await blocked(/未练.*还差 2 道/);
    await fill('#mixRatio',0);await blocked(/真错.*还差 2 道/);
    await fill('#mixRatio',50.5);await blocked(/整数比例/);
    await fill('#mixRatio',50);await fill('[data-amount=single]',4);
    assert.match(await at('#mixProjection').innerText(),/未练 5 题，真错 4 题/);
    await fill('[data-amount=single]',5);
    await at('#mixRecent').selectOption('2');await at('#mixRecentNote').getByText(/15 题/).waitFor();
    await blocked(/还差 3 题/);
    offline=true;await at('#mixRecent').selectOption('1');await at('#mixRecentNote button').waitFor();
    await blocked(/尚未确认/);offline=false;await click('#mixRecentNote button');
    await page.waitForFunction(()=>document.querySelector('#mixRecentNote').innerText.includes('2 题'));
    await click('#mixWeighted');await fill('[data-points=single]',1.2);await blocked(/0.5 分递增/);
    await fill('[data-points=single]',1.5);await click('.mix-goals summary');
    await fill('#mixTargetCount',11);await fill('#mixTargetScore',16);await blocked(/少 1 题，多 1.5 分/);
    await fill('#mixTargetCount',10);await fill('#mixTargetScore',17.5);
    assert.equal(await at(summary).innerText(),'10 题 · 17.5 分 · 10 分钟');
    for(const size of [[320,568],[390,844],[740,360]])await verifySize(...size);
    await verifySize(320,640);
    await save('期末冲刺');await fill('#mixTime',20);await save('模拟卷');
    assert.deepEqual((await stored()).map(t=>t.name),['期末冲刺','模拟卷']);
    await click('#mixTemplates');await click('[data-edit="1"]');await fill('#mixName','模拟二');await click('[data-template=save]');
    await fill('#mixTime',30);await click('#mixTemplates');await click('[data-edit="1"]');
    await click('[data-template=update]');await click('[data-act=confirm]');
    const saved=await stored();
    assert.equal(saved[1].duration,30);assert.equal(saved[1].name,'模拟二');
    assert.deepEqual(saved[0].custom.chapters,['第一章','第二章']);
    assert.equal(saved[0].target_score,17.5);
    await click('[data-scope=all]');await at('#mixRecent').selectOption('0');
    await click('#mixTemplates');await click('[data-load="0"]');
    assert.equal(await at('#mixTime').inputValue(),'10');await click(start);
    await page.waitForFunction(()=>!document.querySelector('[data-act=beginQuick]').disabled);
    assert.equal(requests.length,1);
    assert.deepEqual(requests[0].custom,{scope:'ratio',counts:{single:5,multiple:5},points:{single:1.5,multiple:2},order:'by_type',whole_material:true,unanswered_percent:50,exclude_recent:1});
    const transfer=await page.evaluate(async()=>{
      const {saveJson,readJson}=await import('/static/kit.js');
      const {collectPortable,preparePortable}=await import('/static/portable.js');
      const make=(id,label)=>({index:0,ids:[id],answers:{},results:{},opts:{mode:'order'},label});
      saveJson('practice',{current:1,slots:{1:make(11,'考后短练'),2:make(22,'隔夜复测')}});
      const local=collectPortable({banks:[1,2],questions:{11:1,22:2},exams:{}});
      const stats={banks:{1:101,2:102},questions:{11:111,22:122},exams:{},fresh_exams:[]};
      saveJson('exam_templates_101',[{...local.templates[1][0],duration:80}]);
      const plan=preparePortable(local,stats);
      plan.preflight();plan.commit();
      return {merged:readJson('exam_templates_101'),after:readJson('practice_deck_101'),night:readJson('practice_deck_102'),again:preparePortable(local,stats).count};
    });
    assert.equal(transfer.merged[0].duration,80);assert.deepEqual(transfer.merged[1],saved[1]);assert.equal(transfer.again,0);
    assert.equal(transfer.after.opts.label,'考后短练');assert.deepEqual(transfer.after.opts.question_ids,[111]);
    assert.equal(transfer.night.opts.review,'night');assert.deepEqual(transfer.night.opts.question_ids,[122]);
    await click('#mixTemplates');await click('[data-edit="1"]');await click('[data-template=delete]');await click('[data-act=confirm]');
    assert.equal((await stored()).length,1);
    removed=true;await page.emulateMedia({colorScheme:'dark'});await page.reload();await open();
    await click('#mixTemplates');await click('[data-load="0"]');await blocked(/模板范围已变化/);
    assert.match(await at('.mix-missing').innerText(),/第二章/);await verifySize(320,568);
    await click('.mix-missing button');assert(await at(start).isEnabled());assert.equal(await at('[data-scope=all]').getAttribute('aria-pressed'),'true');
    assert.deepEqual(errors,[]);
    console.log('组卷 2.4 通过，含比例缺口、题量分值、近卷重试、模板增改删、换机合并、断点标签及缺章保护。');
  }catch(e){
    console.error(errors,await page.locator('body').innerText().catch(()=>''));throw e;
  }finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
