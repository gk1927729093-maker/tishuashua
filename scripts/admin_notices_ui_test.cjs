// 仅使用本机临时服务，三个隔离页面分别验证站主、公开网页和客户端，不将临时账号信息存盘。
const {chromium}=require('playwright'),assert=require('node:assert/strict'),fs=require('fs'),path=require('path');
const {base,owner,app}=JSON.parse(fs.readFileSync(0,'utf8'));
for(const u of [app,base])assert(/^http:\/\/127\.0\.0\.1:\d+$/.test(u));
const out=process.env.TSS_CAPTURE_DIR;
if(out)fs.mkdirSync(out,{recursive:true});
const issues=[];
async function page(browser,width){
  const p=await browser.newPage({viewport:{width,height:870},locale:'zh-CN',colorScheme:'light',reducedMotion:'reduce'});
  p.setDefaultTimeout(13000);
  p.on('pageerror',e=>issues.push(e.message.slice(0,125)));
  p.on('request',r=>{
    if(/^https?:/.test(r.url())&&![base,app].includes(new URL(r.url()).origin))issues.push('发现非回环请求');
  });
  return p;
}
async function layout(p,w,dark=false){
  await p.emulateMedia({colorScheme:dark?'dark':'light'});
  await p.setViewportSize({width:w,height:w>=1024?920:860});
  await p.waitForTimeout(170);
  const bad=await p.evaluate(()=>[document.documentElement,...document.querySelectorAll('.nc-split,.nc-item,.nc-editor,.nc-actions,.nc-head,.nc-browser,.nc-search,#messages article,.ann-strip,.ann-item,.ann-text,.ann-options,.ann-list')]
    .filter(n=>n.clientWidth&&n.scrollWidth>n.clientWidth+2)
    .map(n=>n.className+' '+n.scrollWidth+'/'+n.clientWidth));
  assert.deepEqual(bad,[],p.url()+' @ '+w+' '+bad.join());
}
async function shot(p,name){
  if(out&&!await p.locator('input[type=password]').evaluateAll(nodes=>nodes.some(n=>!!n.value)))
    await p.screenshot({path:path.join(out,name+'.png'),animations:'disabled',fullPage:true});
}
async function run(b){
  const web=await page(b,1440),pub=await page(b,390),client=await page(b,390);
  const action=op=>web.locator('[data-n-action="'+op+'"]').first();
  const act=op=>client.locator('[data-act="'+op+'"]').first();
  const confirm=async op=>{
    await action(op).click();
    await web.fill('#confirm input',owner.password);
    await web.click('#confirm [type=submit]');
    await web.locator('#confirm').waitFor({state:'hidden'});
  };
  const title='大学英语模拟卷已更新',copy='阅读理解和选词填空已补齐解析。\n打开题库广场，搜索「大学英语」，即可下载最新题库。';
  try{
    await web.goto(base+'/admin/');
    await web.fill('#sign-in [name=username]',owner.username);
    await web.fill('#sign-in [name=password]',owner.password);
    await web.click('#sign-in [type=submit]');
    await web.waitForSelector('.kpi');
    await web.click('[data-route=notices]');
    await action('new').click();
    const f=web.locator('#nc-form');
    await f.locator('[name=kind]').selectOption('exam');
    await f.locator('[name=pinned]').check();
    await f.locator('[name=title]').fill(title);
    await f.locator('[name=body]').fill('<b>这是纯文本</b>');
    assert.equal(await web.locator('#nc-preview p b').count(),0);
    assert.equal(await web.locator('#nc-preview p').textContent(),'<b>这是纯文本</b>');
    await f.locator('[name=body]').fill(copy);
    await f.locator('[name=mode]').selectOption('later');
    await web.waitForSelector('#nc-start:not([hidden])');
    for(const w of [320,390,768,1080,1440])await layout(web,w,w===390);
    await f.locator('[name=mode]').selectOption('now');
    await shot(web,'081-notice-editor');
    await f.locator('[type=submit]').click();
    await action('publish').waitFor();
    await Promise.all([pub.goto(base+'/notices/'),client.goto(app+'/')]);
    await pub.waitForSelector('#messages .empty');
    await client.waitForSelector('#notice-strip',{state:'attached'});
    assert.equal(await client.locator('#notice-strip').isHidden(),true);
    await confirm('publish');
    await action('withdraw').waitFor();
    await pub.waitForSelector('#messages article');
    await client.waitForSelector('#notice-strip:not([hidden])');
    assert.equal(await pub.locator('#messages article p').textContent(),copy);
    assert.equal(await client.locator('#notice-strip [data-act=publicNotices] span').textContent(),title);
    for(const w of [320,390,768,1080,1440]){
      await layout(web,w,w===390);
      await layout(pub,w,w===768);
    }
    await layout(pub,390);
    await shot(pub,'081-notice-public');await shot(web,'081-notices');
    await layout(client,390);
    await shot(client,'081-notice-home');
    await act('publicNotices').click();
    await client.waitForSelector('details[open] .ann-text');
    assert.equal(await client.locator('.ann-text').textContent(),copy);
    for(const w of [320,360,412,820,390])await layout(client,w,w===412);
    await shot(client,'081-notice-app');
    await client.waitForSelector('[data-act=readAllNotices]:disabled',{state:'attached'});
    await act('dismiss').click();
    await client.waitForSelector('#notice-strip[hidden]',{state:'attached'});
    await client.reload();
    await client.click('[data-tab=me]');
    await client.click('#view [data-act=publicNotices]');
    await client.waitForSelector('.ann-item');
    assert.equal(await client.locator('.ann-item em').count(),0);
    await act('noticeHome').click();
    assert.equal(await act('noticeHome').getAttribute('aria-checked'),'false');
    await act('noticeHome').click();
    await act('dismiss').click();
    console.log('站主预览、草稿保密、两端实时展示、持久已读、首页开关及 320 至 1440 像素适配通过。');
    await client.click('[data-tab=home]');
    await client.click('[data-act=quick][data-mode=order]');
    await client.waitForSelector('.study-header, [data-act=beginQuick]');
    if(await act('beginQuick').isVisible())await act('beginQuick').click();
    await client.waitForSelector('.study-header');
    await client.evaluate(()=>window.tssOpenNotices());
    assert.equal(await client.locator('.ann-list').count(),0);
    await act('sheet').click();
    await act('finish').click();
    await act('confirm').click();
    await client.click('[data-act=goto][data-to=home]');
    await client.waitForSelector('.ann-list');
    await act('dismiss').click();
    await client.click('[data-tab=me]');
    await client.click('#view [data-act=publicNotices]');
    await client.waitForSelector('.ann-item');
    await confirm('withdraw');
    await pub.waitForSelector('#messages .empty');
    await client.waitForSelector('.ann-zero');
    assert.equal(await client.locator('.ann-item').count(),0);
    assert.deepEqual(issues,[]);
    console.log('答题中不弹窗、结束后安全打开、再次进入公告中心和两端实时撤回通过。');
  }catch(e){
    console.error('界面状态',new URL(web.url()).hash,new URL(client.url()).hash,issues);
    await Promise.all([shot(web,'081-admin-error'),shot(pub,'081-public-error'),shot(client,'081-app-error')]);
    throw e;
  }
}
(async()=>{
  const b=await chromium.launch({executablePath:process.env.TSS_BROWSER||undefined,headless:true,args:['--disable-background-networking']});
  try{await run(b)}finally{await b.close()}
})().catch(e=>{console.error(e.stack.slice(0,850));process.exitCode=1});
