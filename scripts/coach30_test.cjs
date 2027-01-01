// 只访问 coach30_test.py 准备的临时回环服务。
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {chromium}=require('playwright');
const [base,shots]=process.argv.slice(2);
assert.match(base,/^http:\/\/127\.0\.0\.1:\d+$/);
if(shots)fs.mkdirSync(shots,{recursive:true});

async function api(endpoint,data){
  const res=await fetch(base+'/api/'+endpoint,data?{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(data),redirect:'error'}:{redirect:'error'});
  assert.ok(res.ok,endpoint+' '+res.status);
  return res.json();
}
async function seed(title,size){
  const rows=Array.from({length:size},(_,i)=>({
    qtype:'single',chapter:title+'基础',stem:`${title} · ${i+1}　选出与示例相符的表达。`,
    options:['第一项','第二项','第三项','第四项'].map((text,k)=>({key:'ABCD'[k],text})),answer:'A',explanation:'第一项符合要求。'
  }));
  const r=await api('import/commit-rows',{source_type:'text',bank_name:title,rows});
  assert.equal(r.inserted,size);
  return {id:r.bank_id,ids:r.report.inserted_ids};
}
async function preview(browser,width,a,b){
  const page=await browser.newPage({viewport:{width,height:width<360?650:850},isMobile:true,hasTouch:true,locale:'zh-CN',
    serviceWorkers:'block',reducedMotion:'reduce',colorScheme:width<360?'dark':'light'});
  page.setDefaultTimeout(6000);
  const errors=[],requests=[];
  page.on('pageerror',e=>errors.push(e.message));
  page.on('console',e=>{if(e.type()==='error')console.warn(e.text().slice(0,200))});
  await page.route('**/*',route=>{
    const url=new URL(route.request().url());
    if(url.origin!==base)return route.abort();
    if(/^\/api\/(announcements|update)(\/|$)/.test(url.pathname))return route.fulfill({json:{quiet:true,retry:240}});
    if(url.pathname.includes('/practice/'))requests.push(url.pathname);
    return route.continue();
  });
  await page.addInitScript(({a,b})=>{
    const day=n=>{const d=new Date();d.setDate(d.getDate()+n);return [d.getFullYear(),d.getMonth()+1,d.getDate()].map(k=>String(k).padStart(2,'0')).join('-')};
    localStorage.setItem('ts_updateAlerts','off');
    localStorage.setItem('ts_season_courses',JSON.stringify([{id:a.id,date:day(1),target:10},{id:b.id,date:day(6),target:10}]));
    localStorage.setItem('ts_season_budget',45);
    localStorage.setItem('ts_practice_memo_pages',JSON.stringify({[a.id]:[0]}));
    localStorage.setItem('ts_practice_memo_log_'+a.id+'_0','0'.repeat(a.ids[2])+'p');
  },{a,b});
  const at=s=>page.locator(s).first(),wait=s=>at(s).waitFor(),tap=s=>at(s).tap();
  async function picture(name){
    const [view,content]=await page.evaluate(()=>[innerWidth,document.documentElement.scrollWidth]);
    assert.ok(content<=view+1,name+' 溢出 '+view+' '+content);
    if(shots){
      await page.locator('#toast.show').waitFor({state:'detached'});
      await page.screenshot({path:path.join(shots,name+'-'+width+'.png'),animations:'disabled'});
    }
  }
  try{
    await page.goto(base+'/#/home');
    await wait('.coach-launch');await wait('#seasonTime b');
    await picture('home');
    if(width===390){
      await page.evaluate(()=>{window.logWidget=[];window.TssUI={studyWidget(...a){window.logWidget.push(a)}}});
      await page.goto(base+'/#/me');await wait('[data-act=widgetInfo][aria-checked=false]');
      await tap('[data-act=widgetInfo]');await tap('[data-act=confirm]');
      await page.waitForFunction(()=>window.logWidget.some(args=>args[0]));
      assert.deepEqual(await page.evaluate(()=>window.logWidget.at(-1)),[true,44,1,0,1,0]);
      await page.evaluate(()=>window.dispatchEvent(new Event('tssprofile')));
      assert.equal(await page.evaluate(()=>window.logWidget.at(-1)[0]),false);
      await tap('[data-act=widgetInfo][aria-checked=true]');
      await wait('[data-act=widgetInfo][aria-checked=false]');
      assert.equal(await page.evaluate(()=>window.logWidget.at(-1)[0]),false);
      await page.evaluate(()=>window.tssInbox('today',0));await wait('.coach-hero');
      await page.goto(base+'/#/home');await wait('.coach-launch');
    }
    await tap('.coach-launch');await wait('.ct-recall');
    await wait('.coach-task.ct-weak');
    assert.match(await at('.coach-page').innerText(),/管理 2 科/);
    await picture('today');
    await tap('[data-act=coachQuick][data-time="10"]');
    await wait('[data-act=coachQuick][aria-pressed=true]');
    assert.equal((await at('.ct-value').innerText()).replace(/\s/g,''),'10分钟');
    assert.match(await at('.ct-later').textContent(),/中国近现代史纲要今天的可用时间不足/);
    await page.goto(base+'/#/home');await wait('#seasonTime b');
    assert.match(await at('#seasonTime').innerText(),/本次剩余 10 分钟/);
    await tap('.coach-launch');await wait('.ct-caps');
    await tap('[data-act=coachFocus][data-value=coverage]');
    await wait('[data-act=coachFocus][data-value=coverage][aria-pressed=true]');
    await tap('[data-act=coachWindow]');
    await at('#todayMinutes').fill('999');
    await tap('[data-act=coachApply]');await wait('#todayMinutes');
    await at('#todayMinutes').fill('8');
    await tap('[data-act=coachApply]');
    await page.waitForFunction(()=>document.querySelector('.ct-value')?.textContent.startsWith('8'));
    await tap('[data-act=coachWindow]');await tap('[data-act=coachNormal]');
    await page.waitForFunction(()=>!localStorage.getItem('ts_season_today_window'));
    assert.equal(await page.evaluate(()=>localStorage.getItem('ts_season_budget')),'45');
    await wait('.coach-task.ct-recall');
    await tap('.coach-task.ct-recall');
    await wait('.exercise');
    assert.equal(await page.locator('.feedback').count(),0);
    await page.getByText('显示选项',{exact:true}).tap();
    await tap('[data-act=pick][data-key=A]');
    await tap('[data-act=grade]');await wait('.feedback');
    assert.ok(requests.includes('/api/practice/check'));
    assert.ok(!requests.includes('/api/practice/answer'));
    await tap('.study-progress [data-act=sheet]');
    await tap('.sheet [data-act=finish]');
    await wait('.coach-hero');
    assert.equal(await page.locator('.coach-task.ct-recall').count(),0);
    await tap('.coach-task.ct-fresh');await wait('.exercise');
    await tap('[data-act=pick][data-key=A]');
    await tap('[data-act=leaveStudy]');
    await wait('.coach-task[data-act=resumePractice]');
    await tap('.coach-task[data-act=resumePractice]');
    await wait('[data-act=pick][data-key=A][aria-pressed=true]');
    await tap('[data-act=leaveStudy]');await wait('.coach-hero');
    await tap('[data-act=coachQuick][data-time="10"]');
    await wait('.coach-restore');
    await tap('.coach-restore');await wait('[data-act=pick][data-key=A][aria-pressed=true]');
    assert.ok(!requests.includes('/api/practice/answer'));
    await tap('[data-act=leaveStudy]');await wait('.coach-hero');
    await page.goto(base+'/#/stats');await wait('.coach-pair');
    assert.match(await at('.coach-pair').innerText(),/50%/);
    await picture('rates');await tap('[data-act=coachTraps]');await wait('.coach-traps');
    assert.match(await at('.coach-traps').innerText(),/误选 B 共 2 次/);
    await tap('[data-act=trapDetail]');await wait('.question-details');
    assert.match(await at('.detail-stem').innerText(),/英语语法/);
    assert.deepEqual(errors,[]);
    assert.equal((await api('season/insights')).first.total,2);
  }catch(e){
    console.error(width,errors,await page.locator('body').innerText().then(t=>t.slice(-500)));
    await picture('failure');throw e;
  }finally{await page.close()}
}
(async()=>{
  const a=await seed('英语语法',120),b=await seed('中国近现代史纲要',100);
  for(const [i,answer] of [[0,'B'],[0,'B'],[1,'A']])
    await api('practice/answer',{question_id:a.ids[i],answer,mode:'order',time_ms:30000});
  await api('review/'+a.ids[3],{enabled:true});
  const browser=await chromium.launch({...(process.env.TSS_BROWSER?{executablePath:process.env.TSS_BROWSER}:{channel:'msedge'}),headless:true,
    args:['--disable-background-networking','--disable-sync','--disable-component-update','--proxy-server=http://127.0.0.1:1','--proxy-bypass-list=127.0.0.1','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
  try{for(const width of [390,320,900])await preview(browser,width,a,b);}
  finally{await browser.close()}
  console.log('今日备考、短时调整、无提示复测、两类统计与误选详情通过 390 / 320 / 900 px');
})().catch(e=>{console.error(e);process.exitCode=1});
