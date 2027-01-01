const assert=require('node:assert/strict'),{chromium}=require('playwright');
const [base,mode,bank]=process.argv.slice(2);
assert.match(base,/^http:\/\/127\.0\.0\.1:\d+$/);
(async()=>{
 const browser=await chromium.launch({executablePath:process.env.TSS_BROWSER,headless:true});
 const page=await browser.newPage({isMobile:true,hasTouch:true,viewport:{width:375,height:784},reducedMotion:'reduce'});
 const errors=[];
 page.on('pageerror',e=>errors.push(e.message));
 page.setDefaultTimeout(4300);
 await page.route('**/*',r=>new URL(r.request().url()).origin===base?r.continue():r.abort());
 const el=q=>page.locator(q),act=name=>el('[data-act="'+name+'"]').first().click();
 try{
  await page.addInitScript(()=>{localStorage.setItem('ts_auto','no')});
  await page.goto(base+'/#/home');
  if(mode==='before'){
   await el('.season-entry [data-act=sprint]').click();
   await act('startSprint');
  }else{
   await el('.night-entry').click();
   assert.match(await el('.night-row').innerText(),/重合 2 道/);
   await act('nightStart');
  }
  for(let i=0;i<(mode==='before'?8:2);i++){
   await el('.exercise').waitFor();
   assert.equal(await el('.feedback').count(),0);
   if(mode==='before'&&i>=4){
    await act('flagQuestion');
    await el('[data-act=flagQuestion][aria-pressed=true]').waitFor();
   }
   const wrong=mode==='before'?i<6:i===1;
   await el('[data-act=pick][data-key="'+(wrong?'错':'对')+'"]').click();
   await act('grade');
   await el('.feedback').waitFor();
   if(i<(mode==='before'?7:1)){
    await el('[data-act=move][data-by="1"]').click();
    await el('.feedback').waitFor({state:'detached'});
   }
  }
  await el('.study-progress [data-act=sheet]').click();
  await el('.sheet [data-act=finish]').click();
  if(mode==='after')await el('.sheet [data-act=confirm]').click();
  await el('.night-summary').waitFor();
  assert.match(await el('.night-summary').innerText(),mode==='before'?/8 道/:/6 道/);
  await act('nightQueue');
  await el('.night-row').waitFor();
  assert.equal(await el('.night-row [data-act=nightStart]').count(),mode==='before'?0:1);
  assert.deepEqual(errors,[]);
 }catch(e){
  console.error((await el('body').innerText()).slice(-490),errors);throw e;
 }finally{await browser.close()}
})().catch(e=>{console.error(e.message);process.exitCode=1});
