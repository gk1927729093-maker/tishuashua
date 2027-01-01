// 只允许 admin_publish_test.py 创建的回环服务。临时凭据走标准输入，禁止保存含密码的截图。
const {chromium}=require('playwright');
const assert=require('node:assert/strict');
const {createHash}=require('node:crypto');
const fs=require('node:fs'),path=require('node:path');
const {base,owner,files,version,code}=JSON.parse(fs.readFileSync(0,'utf8'));
assert(/^http:\/\/127\.0\.0\.1:\d+\/admin\/$/.test(base));
const out=process.env.TSS_CAPTURE_DIR;
if(out)fs.mkdirSync(out,{recursive:true});
(async()=>{
  const browser=await chromium.launch({executablePath:process.env.TSS_BROWSER||undefined,
    headless:true,args:['--disable-background-networking']});
  const view=await browser.newContext({viewport:{width:1440,height:980},locale:'zh-CN',
    reducedMotion:'reduce',colorScheme:'light'});
  const p=await view.newPage(),errors=[];
  p.setDefaultTimeout(18000);
  p.on('pageerror',e=>errors.push(e.message.slice(0,140)));
  p.on('console',m=>{if(m.type()==='error'&&!m.text().startsWith('Failed to load resource'))errors.push(m.text().slice(0,120))});
  const chunks=[];
  await p.route('**/*',route=>{
    const request=route.request();
    if(!request.url().startsWith(base)){errors.push('unexpected request');return route.abort()}
    if(request.url()===base+'api/publisher-chunk'&&chunks.length<3){
      const {platform,offset}=request.postDataJSON();
      chunks.push({platform,offset});
      // 第一块已落盘，第二块模拟网络中断。刷新后需要沿用原有草稿并重传第二块。
      if(chunks.length===2)return route.abort('connectionreset');
    }
    return route.continue();
  });
  const select=x=>p.locator(x).first(),click=x=>select(x).click(),wait=x=>select(x).waitFor({state:'visible'});
  const shot=async name=>{
    if(!out||await p.locator('input[type=password]').evaluateAll(nodes=>nodes.some(n=>!!n.value)))return;
    await p.screenshot({path:path.join(out,'publish-'+name+'.png'),fullPage:true,animations:'disabled'});
  };
  const check=async tag=>{
    const bad=await p.evaluate(()=>{
      const elements=document.querySelectorAll('.pub-head,.pub-guide,.pub-history,.pub-compose,.pub-artifacts,.pub-confirm,.pub-line,.pub-stage,.pub-current,.pub-policy,.pub-file,.pub-offline,.pub-actions');
      const failures=Array.from(elements).filter(el=>el.clientWidth&&el.scrollWidth>el.clientWidth+2)
        .map(x=>x.className+' '+x.scrollWidth+'/'+x.clientWidth);
      if(document.documentElement.scrollWidth>window.innerWidth+1)failures.push('document');
      return failures;
    });
    assert.deepEqual(bad,[],tag+' layout '+bad.join(','));
    assert.deepEqual(errors,[]);
  };
  const size=async (w,dark=false)=>{
    await p.setViewportSize({width:w,height:w<=390?844:960});
    await p.emulateMedia({colorScheme:dark?'dark':'light'});
    await p.waitForTimeout(120);
  };
  const yes=async()=>{
    await wait('#confirm[open]');
    await select('#confirm input').fill(owner.password);await click('#confirm [type=submit]');
    await select('#confirm').waitFor({state:'hidden'});
  };
  try{
    await p.goto(base);await wait('#sign-in');
    await select('#sign-in [name=username]').fill(owner.username);
    await select('#sign-in [name=password]').fill(owner.password);
    await click('#sign-in [type=submit]');await wait('.kpi');
    await click('[data-route=publisher]');await wait('.pub-upload');
    await wait('.pub-compose .pub-heading h3');
    assert.equal(await select('.pub-compose .pub-heading h3').innerText(),'新建发布');
    for(const w of [320,390,640,768,900,1060,1260,1440]){
      await size(w,w===390||w===900);await check('upload '+w);
      if(w===390||w===1440)await shot('start-'+w);
    }
    await click('[data-pub=edit]');await wait('.pub-policy');
    await check('policy');await click('[data-pub=cancel-policy]');
    const pick=async(k,index)=>{
      await select('[data-file='+k+'] input').setInputFiles(files[index]);
      await wait('[data-file='+k+'].is-ready');
    };
    await pick('proof',1);await pick('android',0);
    const notes='支持网页管理后台发布新版。\n改进部分试卷的材料识别。';
    await select('.pub-upload [name=notes]').fill(notes);
    await check('files selected');await shot('selected');
    await click('.pub-upload [type=submit]');await wait('.pub-upload [data-pub-error]');
    assert.equal(chunks.length,2);
    await p.reload();await wait('.pub-upload');
    assert.equal(await select('.pub-compose .pub-heading h3').innerText(),'继续上次上传');
    assert.equal(await select('.pub-upload [name=notes]').inputValue(),notes);
    assert.equal(await p.locator('[data-file=proof]').count(),0);
    await check('resume');await shot('resume');
    for(const [platform,index] of [['android',0]]){
      if(await select('[data-file='+platform+'] input').isEnabled())await pick(platform,index);
    }
    await click('.pub-upload [type=submit]');await wait('.pub-ready');
    assert.deepEqual(chunks[2],chunks[1]);
    assert.match(await select('.pub-summary').innerText(),new RegExp(version));
    await click('[data-pub=edit-draft]');
    await select('.pub-upload [name=notes]').fill('支持网页管理后台发布新版。\n优化阅读材料显示。');
    await click('.pub-upload [type=submit]');await wait('.pub-ready');
    await select('[name=coverage]').selectOption('25');
    await size(320,true);await check('small preflight');
    await click('.pub-ready summary');await check('small hash');
    await click('[data-pub=apply]');await wait('#confirm[open]');await check('small confirm');
    await click('[data-act=cancel-confirm]');await wait('[data-pub=apply]:enabled');
    await size(1440);await shot('ready');
    await click('[data-pub=apply]');await yes();await wait('.pub-stage');
    assert.match(await select('.pub-stage b').innerText(),/25%/);
    await check('rollout');await shot('rollout');
    await size(390,true);await check('mobile rollout');
    await click('[data-pub=pause]');await yes();await wait('.pub-stage b:text-is("0%")');
    await select('[name=coverage]').selectOption('75');
    await click('[data-pub=advance]');await yes();await wait('.pub-stage b:text-is("75%")');
    await click('[data-pub=withdraw]');await yes();await wait('.pub-upload');
    assert.ok(!(await select('.pub-head h2').innerText()).endsWith(version));
    // API 已单独覆盖灰度转正。这里核对结束灰度后的原包复用与直接强制全量。
    await pick('proof',1);await pick('android',0);
    await select('.pub-upload [name=notes]').fill(notes);
    assert.equal(await select('.pub-upload [name=force]').inputValue(),'yes');
    await click('.pub-upload [type=submit]');await wait('.pub-ready');
    await select('[name=coverage]').selectOption('100');
    await click('[data-pub=apply]');await yes();await wait('.pub-upload');
    assert.ok((await select('.pub-head h2').innerText()).endsWith(version));
    await wait('.pub-state:text("强制更新")');
    await click('.pub-head a[href="#/release"]');await wait('.version .file-grid');
    assert.equal(await select('.version h2').innerText(),'题刷刷 v'+version);
    for(const [index,file] of ['android.apk'].entries()){
      const article=p.locator('.version .file-grid article').nth(index);
      const digest=createHash('sha256').update(fs.readFileSync(files[index])).digest('hex');
      assert.equal(await article.locator('code').innerText(),digest);
      assert.equal(await article.locator('a[download]').getAttribute('href'),'../releases/'+code+'/'+file);
    }
    await p.goBack();await wait('.pub-upload');
    await click('[data-pub=edit]');await check('mobile policy');
    await select('.pub-policy [name=minimum]').selectOption('0');
    await click('.pub-policy [type=submit]');await yes();await wait('.pub-state:text("可选更新")');
    await size(1440);await check('history');await shot('complete');
    assert.deepEqual(errors,[]);
    console.log('浏览器验收通过。已核对 8 组宽度、明暗外观、Android 上传、断线刷新续传、预检、复核、灰度暂停恢复与结束、全量强制、下载链接、安装包摘要及升级策略。');
  }catch(e){
    console.error(e.message.slice(0,500),errors,await p.locator('[data-pub-error]:visible,#confirm .input-error:visible,.fail .empty').allTextContents());
    await shot('failed');process.exitCode=1;
  }finally{await browser.close()}
})().catch(e=>{console.error(e.message.slice(0,360));process.exitCode=1});
