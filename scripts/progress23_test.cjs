const assert=require('node:assert/strict'),{chromium}=require('playwright'),path=require('node:path'),fs=require('node:fs');
const [base,dir,shots]=process.argv.slice(2);
assert.match(base,/^http:\/\/127\.0\.0\.1:\d+$/);
(async()=>{
  const browser=await chromium.launch({executablePath:process.env.TSS_BROWSER,headless:true});
  const page=await browser.newPage({viewport:{width:390,height:844},isMobile:true,hasTouch:true,reducedMotion:'reduce'});
  page.setDefaultTimeout(6500);
  const errs=[];
  page.on('pageerror',e=>errs.push(e.message));
  await page.route('**/*',r=>new URL(r.request().url()).origin===base?r.continue():r.abort());
  async function shot(n){if(shots){
    if(n!=='parsing')await page.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done))));
    fs.mkdirSync(shots,{recursive:true});await page.screenshot({path:path.join(shots,n+'.png')});}}
  const el=s=>page.locator(s),act=x=>el('[data-act="'+x+'"]').last().click();
  try{
    await page.goto(base+'/#/import');
    await el('#sourceFile').setInputFiles(path.join(dir,'取消.csv'));
    await el('.parse-samples li').first().waitFor();
    await shot('parsing');
    const cancel=page.waitForResponse(r=>r.url().endsWith('/cancel'));
    await act('cancelParsing');
    assert((await cancel).ok());
    await el('.parse-live').waitFor({state:'detached'});
    assert.match(page.url(),/#\/import/);
    await el('#sourceFile').setInputFiles(path.join(dir,'模拟卷.csv'));
    const chapter=el('#importPick details.group');
    await act('pickNone');
    if(!await chapter.evaluate(n=>n.open))await chapter.locator('summary').click();
    await el('[data-pick-chapter="1"]').check();
    assert.match(await el('#pickedCount').innerText(),/已选 100 题/);
    await shot('chapter');
    await chapter.locator('summary').click();
    await el('#previewList').scrollIntoViewIfNeeded();
    await shot('preview');
    await act('chooseTarget');
    await shot('commit');
    const done=page.waitForResponse(r=>r.url().endsWith('/api/import/confirm')&&r.request().postData()?.includes('selected_indices'));
    await act('commit');
    const res=await (await done).json();
    assert.equal(res.total,100);
    assert.equal(res.unselected,1734);
    assert.equal(res.atomic_undo,true);
    await page.waitForURL('**/#/result');
    await shot('result');
    assert.deepEqual(errs,[]);
  }catch(e){
    console.error(errs,(await el('body').innerText()).slice(0,420));
    await shot('failure');throw e;
  }finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
