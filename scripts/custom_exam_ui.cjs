// 用合成题库操作实际嵌入的考试面板，不访问用户题库和公网服务。
'use strict';
const {chromium}=require('playwright');
const assert=require('node:assert/strict');
const path=require('node:path'),fs=require('node:fs');
const [base,bank]=process.argv.slice(2);
if(!/^http:\/\/127\.0\.0\.1:\d+$/.test(base))throw Error('只允许访问测试实例');
const dir=process.env.TSS_CAPTURE_DIR;
if(dir)fs.mkdirSync(dir,{recursive:true});
(async()=>{
const browser=await chromium.launch({headless:true,executablePath:process.env.TSS_BROWSER||undefined,
  args:['--no-first-run','--disable-background-networking']});
const page=await browser.newPage({viewport:{width:390,height:844},deviceScaleFactor:2,hasTouch:true,isMobile:true,locale:'zh-CN'});
const errors=[];
page.setDefaultTimeout(6200);
page.on('pageerror',e=>{errors.push(e.message);console.error(e.message)});
await page.route('**/*',r=>{
  const url=r.request().url();
  if(!url.startsWith(base+'/')&&!url.startsWith('data:')&&!url.startsWith('blob:'))return r.abort();
  if(url.startsWith(base+'/api/update'))return r.fulfill({json:{quiet:true,retry:240}});
  if(url.startsWith(base+'/api/announcements'))return r.fulfill({json:{items:[],more:false}});
  if(url.startsWith(base+'/api/cloud/')&&!/\/(profile|status|config)$/.test(url))return r.abort();
  return r.continue();
});
await page.addInitScript(()=>localStorage.setItem('ts_updateAlerts','off'));
const at=s=>page.locator(s).first();
const click=s=>at(s).click();
const wait=s=>at(s).waitFor({state:'visible'});
const act=s=>click('[data-act='+s+']');
const snap=async name=>{if(dir){await page.waitForTimeout(360);await page.screenshot({path:path.join(dir,'custom-'+name+'.png'),animations:'disabled'})}};
const open=async()=>{
  await page.goto(base+'/#/bank/'+bank);
  await wait('.quick-row');
  await click('.quick-row [data-mode=exam]');
  await wait('[data-paper=custom]');
  await click('[data-paper=custom]');
  await wait('#mixTime');
};
const start='[data-act=beginQuick]';
const amount=k=>'[data-amount='+k+']';
try{
  await open();
  if(process.argv.includes('--scale')){
    await click('.mix-chapters summary');
    await click('[data-chapters=none]');
    assert(await at(start).isDisabled());
    await click('[data-chapter="0"]');
    for(let i=0;i<3;i++)await click('[data-page="1"]');
    assert(await at('[data-page="1"]').isDisabled());
    await click('[data-chapter="99"]');
    assert.equal(await at('.mix-chapters summary span').innerText(),'已选 2 / 100 章');
    await click('[data-fill=all]');
    for(const kind of ['single','multiple','judge','fill']){
      assert.equal(await at(amount(kind)).inputValue(),'100');
    }
    for(let i=0;i<3;i++)await click('[data-page="-1"]');
    assert(await at('[data-chapter="0"]').isChecked());
    await click('.mix-chapters summary');
    await click('[data-fill="10"]');
    assert.equal(await at('.mix-summary b').innerText(),'10 题 · 100 分 · 10 分钟');
    const posted=page.waitForResponse(r=>r.url()===base+'/api/exam/start'&&r.request().method()==='POST');
    await act('beginQuick');
    const record=await posted;
    assert.equal(record.status(),200);
    assert.deepEqual(record.request().postDataJSON().custom.chapters,['第 001 章','第 100 章']);
    await wait('body[data-page=exam] .choice');
    assert.deepEqual(errors,[]);
    console.log('100 章跨页多选、翻页保留和实际开考通过。');
    return;
  }
  await snap('open');
  assert.match(await at('.mix-summary').innerText(),/10 题/);
  await click('[data-scope=bookmarked]');
  assert(await at(start).isDisabled());
  await click('[data-fill=all]');
  assert.equal(await at(amount('single')).inputValue(),'2');
  await click('[data-scope=all]');
  await click('.mix-chapters summary');await click('[data-chapters=none]');
  assert(await at(start).isDisabled());
  await click('[data-chapter="1"]');
  await click('[data-fill=all]');
  assert.match(await at('.mix-summary').innerText(),/9 题/);
  assert.equal(await at(amount('single')).inputValue(),'6');
  await snap('chapters');
  await click('.mix-chapters summary');
  await click('[data-fill="0"]');assert(await at(start).isDisabled());
  await click('[data-kind=single] [data-delta="1"]');
  await at(amount('multiple')).fill('2');assert(await at(start).isDisabled());
  await at(amount('multiple')).fill('1');await click('#mixWeighted');
  await at('[data-points=single]').fill('1.2');assert(await at(start).isDisabled());
  await at('[data-points=single]').fill('1.5');await at('[data-points=multiple]').fill('2');
  await at('#mixTime').fill('0');assert(await at(start).isDisabled());
  await at('#mixTime').fill('16');
  assert.equal(await at('.mix-summary b').innerText(),'2 题 · 3.5 分 · 16 分钟');
  await click('[data-paper=quick]');await wait('#runCounts');await click('[data-paper=custom]');
  assert.equal(await at('.mix-summary b').innerText(),'2 题 · 3.5 分 · 16 分钟');
  await at('#mixTime').scrollIntoViewIfNeeded();
  await snap('weighted');
  for(const [width,height] of [[320,568],[360,640],[390,844],[412,915],[740,360],[1280,860]]) {
    await page.setViewportSize({width,height});await page.waitForTimeout(110);
    const issues=await page.evaluate(()=>{
      const els=[...document.querySelectorAll('.exam-planner,.sheet-body,.mix-line,.mix-config,.mix-head,.sheet-foot')];
      const bad=els.filter(e=>e.scrollWidth>e.clientWidth+2).map(e=>e.className);
      const c=document.querySelector('[data-act=beginQuick]').getBoundingClientRect();
      if(c.y<0 || c.bottom>innerHeight+1 || c.height<30)bad.push('开考按钮');
      return bad;
    });
    assert.deepEqual(issues,[],width+'px '+issues);
    if(width===320)await snap('small');
  }
  await page.setViewportSize({width:390,height:844});
  await page.evaluate(()=>document.documentElement.dataset.theme='dark');await snap('dark');
  await page.evaluate(()=>document.documentElement.dataset.theme='light');
  await act('beginQuick');await wait('body[data-page=exam] .choice');
  assert.match(await at('.study-progress').innerText(),/2/);
  assert.match(await at('.item-source').innerText(),/1.5 分/);
  await click('[data-act=pick][data-key=A]');await snap('exercise');
  await click('[data-act=move][data-by="1"]');
  await wait('[data-act=pick][data-key=B]');
  await click('[data-act=pick][data-key=A]');await click('[data-act=pick][data-key=B]');
  await act('turnIn');await act('confirm');await wait('body[data-page=report] .score-ring');
  assert.match(await at('.score-ring').innerText(),/3.5/);
  assert.match(await at('.score-card').innerText(),/已及格/);await snap('report');
  await open();await click('#mixRestore');
  assert.equal(await at('.mix-summary b').innerText(),'2 题 · 3.5 分 · 16 分钟');
  assert.equal(await at('.mix-chapters summary span').innerText(),'已选 1 / 3 章');
  assert.deepEqual(errors,[]);
  console.log('实际客户端的题源切换、章节多选、分值与时长、6 组屏幕、交卷与方案复用通过。');
}catch(e){
  await snap('error');
  console.error((await at('body').innerText()).slice(-360));
  throw e;
}finally{await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
