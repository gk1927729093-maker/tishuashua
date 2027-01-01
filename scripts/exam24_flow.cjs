const {chromium}=require('playwright'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const [base,bank,dir]=process.argv.slice(2);
assert.match(base,/^http:\/\/127\.0\.0\.1:\d+$/);
(async()=>{
 const browser=await chromium.launch({headless:true,executablePath:process.env.TSS_BROWSER});
 const ctx=await browser.newContext({viewport:{width:390,height:844},reducedMotion:'reduce',hasTouch:true,isMobile:true});
 await ctx.route('**/*',r=>new URL(r.request().url()).origin===base?r.continue():r.abort());
 const page=await ctx.newPage(),errors=[];page.setDefaultTimeout(6200);
 page.on('pageerror',e=>errors.push(e.message));
 const at=s=>page.locator(s).first(),click=s=>at(s).click(),fill=(s,n)=>at(s).fill(String(n));
 const shot=async name=>{if(dir){fs.mkdirSync(dir,{recursive:true});await page.waitForTimeout(250);await page.screenshot({path:path.join(dir,name+'.png')});}};
 const get=async (route,body)=>{
   const r=await ctx.request.fetch(base+'/api/'+route,{method:body?'POST':'GET',data:body});
   assert(r.ok(),route+' '+r.status());return r.json();
 };
 try{
   await page.goto(base+'/#/bank/'+bank);
   await click('.quick-row [data-mode=exam]');await click('[data-paper=custom]');await click('[data-scope=ratio]');
   await fill('[data-amount=judge]',5);await fill('#mixRatio',60);await fill('#mixTime',25);
   assert.match(await at('#mixProjection').innerText(),/未练 3 题，真错 2 题/);
   const save=async name=>{await click('#mixSave');await fill('#mixName',name);await click('[data-template=save]');};
   await shot('compose');await save('五题热身');await fill('#mixTime',60);await save('考前模拟');
   await click('#mixTemplates');await shot('templates');
   await click('[data-load="0"]');assert.equal(await at('#mixTime').inputValue(),'25');
   const prepared=page.waitForResponse(r=>r.url().endsWith('/api/exam/start'));
   await click('[data-act=beginQuick]');
   const start=await (await prepared).json();
   assert.equal(start.total,5);assert.equal(start.duration_sec,1500);
   const uri='exam/'+start.exam_id;
   const detail=await get(uri),selected=detail.questions.map(q=>q.id);
   assert.equal(detail.custom.scope,'ratio');assert.equal(detail.custom.unanswered_percent,60);
   await page.goto('about:blank');
   await get('review/'+selected[0],{enabled:true});
   const report=await get(uri+'/submit',{answers:{[selected[0]]:'错',[selected[1]]:'对'}});
   assert.equal(report.wrong_ids.length,1);assert.equal(report.unanswered_ids.length,3);
   const focus=await get(uri+'/focus');
   assert.equal(focus.topics[0].name,'基本概念');
   assert.deepEqual(focus.topics[0].ids,[selected[0]]);
   assert.equal(focus.topics[0].loss,20);
   assert.deepEqual(new Set(focus.unfinished.ids),new Set(report.unanswered_ids));
   for(const mode of ['topic','missing']){
     await page.goto(base+'/#/report/'+start.exam_id);
     await at('.exam-focus').waitFor();
     assert.deepEqual(await page.locator('.focus-groups strong').allTextContents(),['1','3','1']);
     await click(mode==='topic'?'.focus-topic':'.focus-groups [data-pick="1"]');
     await at('[data-focus-start]').scrollIntoViewIfNeeded();await shot('report-'+mode);
     const practice=page.waitForResponse(r=>r.url().endsWith('/api/practice/start'));
     await click('[data-focus-start]');
     const planned=(await (await practice).json()).questions;
     // 接口批量取题可能使用原题库顺序。使用者看到的顺序以学习会话为准。
     const expected=mode==='missing'?focus.unfinished.ids:focus.topics[0].ids;
     assert.deepEqual(new Set(planned.map(q=>q.id)),new Set(expected));
     await at('.exercise').waitFor();
     const displayed=await page.evaluate(async()=>(await import('/static/kit.js')).state.session.questions.map(q=>q.id));
     assert.deepEqual(displayed,expected);
     await page.goto('about:blank');
     // 两个独立路径均从同一份已交卷的报告开始。
     await page.goto(base+'/#/home');await page.evaluate(()=>localStorage.clear());await page.goto('about:blank');
   }
   assert.deepEqual((await get(uri)).report,report);
   assert.deepEqual(errors,[]);
 }catch(e){console.error(errors,(await page.locator('body').innerText()).slice(-450));await shot('err');throw e;}
 finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1});
