// 全部请求由 Playwright 在进程内拦截，只读本地静态资源，不需要真实账号或服务器。
const fs=require('node:fs');
const path=require('node:path');
const assert=require('node:assert/strict');
const {chromium}=require('playwright');
const staticDir=path.resolve(__dirname,'../static');
const browserPath=[process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'].find(p=>p&&fs.existsSync(p));
const origin='http://127.0.0.1:40883';
const styles=['style','light','cloud','study-motion','sync','devices','bank-updates','corrections','listening','paper']
  .map(name=>name+'.css').filter(name=>fs.existsSync(path.join(staticDir,name)));
const html=`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
  <meta name="theme-color" content="#ffffff">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  ${styles.map(name=>`<link rel="stylesheet" href="/static/${name}">`).join('')}
  </head><body><main id="shell"><textarea id="private-note">私人笔记，切勿上传</textarea></main>
  <div id="overlays"></div><div id="toast" role="status"></div>
  <script type="module">
    import {state,top,dismiss,applyPrefs} from '/static/kit.js';
    import {reportQuestion,correctionCenter} from '/static/corrections.js';
    applyPrefs();
    state.profile=8;state.cloud={device_id:7,role:'user'};
    window.app={reportQuestion,correctionCenter,state,top,dismiss};
    window.addEventListener('tsbankrevision',event=>window.newBank=event.detail);
  </script></body></html>`;

async function verify(browser,width,height,dark){
  const page=await browser.newPage({viewport:{width,height},serviceWorkers:'block',
    colorScheme:dark?'dark':'light',reducedMotion:dark?'reduce':'no-preference'});
  page.setDefaultTimeout(5500);
  const errors=[], requests=[];
  const context={name:'测试 · 大学英语阅读理解课后自测题库 '+('X'.repeat(100)),position:12,revision:7,
    excerpt:'What is the correct answer? </textarea><img src=x onerror="window.bad=1">'};
  const feedback={...context,category:'answer',created:1766000000,reason:'',reviewed:null,
    message:'根据第三段内容应改为 B。<b>原样显示</b>',status:'pending',id:12,remote_id:31};
  const question={qtype:'reading',passage:'A long passage. '.repeat(200),stem:'What is the correct answer?',
    options:[{key:'A',text:'first'},{key:'B',text:'second'}],answer:'A',explanation:'应核对材料。'};
  let simulateOutage=true, reviewed=false, delayed;
  page.on('pageerror',error=>errors.push(error.message));
  await page.route('**/*',async route=>{
    const req=route.request(),url=new URL(req.url()),name=path.basename(url.pathname);
    const respond=(json,status=200)=>route.fulfill({json,status});
    if(url.origin!==origin){
      errors.push('外部请求 '+url.origin);
      return route.abort();
    }
    if(url.pathname==='/')return route.fulfill({body:html,contentType:'text/html; charset=utf-8'});
    if([...styles,'kit.js','art.js','motion.js','corrections.js'].includes(name)){
      return route.fulfill({path:path.join(staticDir,name),contentType:name.endsWith('.js')?'text/javascript':'text/css'});
    }
    if(url.pathname!=='/api/cloud/corrections')return route.abort();
    const body=req.postDataJSON();
    requests.push(body);
    if(req.headers()['x-tss-profile']!=='8')errors.push('缺少账号隔离标识');
    if(body.action==='context')return respond(context);
    if(body.action==='submit'){
      if(simulateOutage){
        simulateOutage=false;
        return respond({error:'正在重试测试'},503);
      }
      return respond({ok:true,status:'pending',id:12});
    }
    if(body.action==='list'){
      const admin=await page.evaluate(()=>window.app.state.cloud.role==='admin');
      if(body.status==='stale')await new Promise(resolve=>delayed=resolve);
      const rows=[{...feedback,...(body.scope==='mine'?{status:'rejected',
        reason:'未提供完整上下文。',reviewed:1766001234}:{})}];
      return respond({items:reviewed?[]:rows,scope:body.scope,status:body.status,total:reviewed?0:1,
        page:body.page,pages:1,may_review:admin});
    }
    if(body.action==='detail')return respond({ ...feedback,question });
    if(body.action==='approve'){
      if(body.answer==='Z')return respond({error:'选项不存在。'},400);
      reviewed=true;
      return respond({ok:true,status:'approved',remote_id:31,revision:8});
    }
    if(body.action==='reject'){
      reviewed=true;
      return respond({ok:true,status:'rejected',remote_id:31,revision:null});
    }
    errors.push('未知请求');
    return route.abort();
  });
  const sheet=page.locator('.mask:not([inert]) .sheet');
  const act=key=>sheet.locator(`[data-fix="${key}"]`);
  const click=key=>act(key).click();
  const open=()=>page.evaluate(()=>window.app.correctionCenter());
  async function layout(){
    const metrics=await sheet.evaluate(el=>{
      const body=el.querySelector('.sheet-body');
      const rect=el.getBoundingClientRect();
      return [body.scrollWidth-body.clientWidth,el.scrollWidth-el.clientWidth,
        rect.right-innerWidth,rect.bottom-innerHeight,-rect.left,-rect.top];
    });
    assert(Math.max(...metrics)<2,JSON.stringify({width,height,metrics}));
    assert.equal(await page.locator('.correction-sheet img').count(),0);
  }
  try{
    await page.goto(origin);
    await page.waitForFunction(()=>window.app);
    await page.evaluate(()=>window.app.reportQuestion(83));
    await page.waitForFunction(()=>!document.getAnimations().some(a=>a.playState==='running'&&a.effect.getTiming().iterations===1));
    await layout();
    assert(await act('submit').isDisabled());
    await page.locator('#fix-category').selectOption('options');
    await page.locator('#fix-message').fill(feedback.message);
    await click('submit');
    await page.getByText('正在重试测试').waitFor();
    assert.equal(await page.locator('#fix-message').inputValue(),feedback.message);
    await click('submit');
    await page.locator('.correction-sheet').waitFor({state:'detached'});
    assert.deepEqual(requests.at(-1),{action:'submit',question_id:83,expected_revision:7,
      category:'options',message:feedback.message});
    assert(!JSON.stringify(requests).includes('私人笔记'));
    assert.equal(await page.locator('#private-note').inputValue(),'私人笔记，切勿上传');

    await open();
    assert.equal(await act('review').count(),0);
    await click('detail');
    await sheet.locator('.fix-note').first().waitFor();
    assert.equal(await act('approve').count(),0);
    assert.equal(await page.locator('.fix-note b').count(),0);
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    await page.evaluate(()=>window.app.state.cloud.role='admin');
    await open();
    assert.equal(await act('review').getAttribute('aria-pressed'),'true');
    await page.locator('#fix-status').selectOption('stale');
    await page.waitForRequest(req=>req.url().endsWith('corrections')&&req.postDataJSON().scope==='mine',
      {timeout:200}).catch(()=>{});
    await click('mine');
    await sheet.locator('.fix-rejected').waitFor();
    delayed();
    await click('review');
    await sheet.locator('.fix-pending').waitFor();
    await layout();
    await click('detail');
    await sheet.locator('#fix-answer').waitFor();
    await sheet.locator('.fix-passage summary').click();
    await layout();
    await click('reject');
    await page.getByText('请先填写不采纳的原因。').waitFor();
    await sheet.locator('#fix-reason').fill('谢谢反馈。');
    await sheet.locator('#fix-answer').fill('Z');
    await click('approve');
    await sheet.locator('[data-act="confirm"]').click();
    await page.getByText('选项不存在。').waitFor();
    assert.equal(await sheet.locator('#fix-answer').inputValue(),'Z');
    await sheet.locator('#fix-answer').fill('B');
    await sheet.locator('#fix-option-0').fill('first option');
    await click('approve');
    await sheet.locator('.fix-change').first().waitFor();
    assert.equal(await sheet.locator('.fix-change').count(),2);
    await sheet.locator('[data-act="confirm"]').click();
    await sheet.locator('.empty').waitFor();
    assert.deepEqual(await page.evaluate(()=>window.newBank),{remote_id:31,revision:8});
    assert.deepEqual(requests.filter(x=>x.action==='approve').at(-1),{action:'approve',id:12,answer:'B',
      options:[{key:'A',text:'first option'},{key:'B',text:'second'}],reason:'谢谢反馈。'});

    reviewed=false;
    await click('reload');
    await click('detail');
    await sheet.locator('#fix-reason').fill('依据不足。');
    await click('reject');
    await sheet.locator('[data-act="confirm"]').click();
    await sheet.locator('.empty').waitFor();
    assert.deepEqual(requests.find(x=>x.action==='reject'),{action:'reject',id:12,reason:'依据不足。'});
    assert.deepEqual(errors,[]);
    console.log(`离线界面通过 · ${width} × ${height} · ${dark?'暗色':'浅色'}`);
  }finally{await page.close();}
}

(async()=>{
  const browser=await chromium.launch({headless:true,executablePath:browserPath,args:['--disable-background-networking']});
  try{
    await verify(browser,320,568,true);
    await verify(browser,393,852,false);
    await verify(browser,1024,720,true);
  }finally{await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1});
