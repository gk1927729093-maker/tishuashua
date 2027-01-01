const {chromium}=require('playwright'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const [base,bank,id,peer,folder]=process.argv.slice(2);
assert.match(base,/^http:\/\/127\.0\.0\.1:\d+$/);
fs.mkdirSync(folder,{recursive:true});
(async()=>{
 const browser=await chromium.launch({headless:true,executablePath:process.env.TSS_BROWSER});
 const p=await browser.newPage({viewport:{width:360,height:790},locale:'zh-CN',isMobile:true,hasTouch:true,reducedMotion:'reduce'});
 const errors=[];p.setDefaultTimeout(4800);p.on('pageerror',e=>errors.push(e.message));
 await p.route('**/*',r=>new URL(r.request().url()).origin===base?r.continue():r.abort());
 const find=s=>p.locator(s).last(),click=s=>find(s).click(),work=w=>click('[data-work='+w+']'),act=a=>click('[data-act='+a+']');
 const close=()=>click('.mask:last-child .sheet-head [data-act=dismiss]');
 async function shot(name){
   await p.waitForTimeout(110);
   for(const w of [320,390]){
     await p.setViewportSize({width:w,height:800});
     assert(await find('.sheet-body').evaluate(x=>x.scrollWidth<=x.clientWidth+1),name);
   }
   await p.screenshot({path:path.join(folder,name+'.png')});
 }
 async function lab(i){
   await p.goto(base+'/#/bank/'+bank);
   await click('.q-line[data-id="'+i+'"]');await act('subjectLab');await find('[data-work=read], [data-work=points]').waitFor();
 }
 try{
   await lab(id);await shot('lab');await work('read');
   await click('[data-work=token]:text-is("lake")');await shot('read');await work('word');
   await p.waitForSelector('#toast:has-text("已存到")');await close();
   await work('trace');await work('row');
   const cells=p.locator('tbody input');
   assert.equal(await cells.count(),4);
   for(let i=0;i<4;i++)await cells.nth(i).fill(['1','3','2','5'][i]);
   await work('check');assert.match(await find('.lab-copy').innerText(),/第 2 轮.*count.*4/);await shot('trace');await close();
   await work('tutor');await act('sendTutor');await find('.workbench .review-facts').waitFor();
   assert.match(await find('.review-facts').innerText(),/A calm lake/);
   assert(!/invented words/.test(await find('.workbench').innerText()));await close();
   await work('points');await p.fill('#back','第一点\n第二点');await work('add');await act('pocket');await click('[data-work=flip][data-i="0"]');
   for(let i=0;i<2;i++){
     if(i)await click('[data-work=flip][data-i="0"]');
     await click('details.flip summary');await p.locator('.flip input').first().check();await work('grade');
     await find('.my-cards :text("上次自评 1 / 2")').waitFor();
   }
   await shot('deck');await p.locator('.my-cards input').first().check();await work('export');
   assert.match(await find('.lab-copy').innerText(),/第一点/);assert(!/私有笔记/.test(await find('.lab-copy').innerText()));
   await close();await close();await work('pin');await close();
   await lab(peer);await work('compare');await p.fill('#why','区分单选与多选');await shot('compare');await work('link');
   await p.waitForSelector('[data-work=compare]',{state:'detached'});assert.deepEqual(errors,[]);
 }catch(e){console.log((await p.locator('body').innerText()).slice(-630),errors);throw e;}
 finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
