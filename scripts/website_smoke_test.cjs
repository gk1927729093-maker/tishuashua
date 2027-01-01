// 介绍页回归检查。只操作示例题和公开信息，不请求账号接口，不启动安装包。
'use strict';
const {chromium} = require('playwright');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const site = path.resolve(__dirname, '../website');
const base = (process.argv[2] || 'http://127.0.0.1:18888/tishuashua').replace(/\/$/, '');
const fixture = !process.argv[2];
const origin = new URL(base).origin;
const current = require('../docs/website/release-example.json');
const executablePath = process.env.TSS_BROWSER ||
  (process.platform === 'win32' ? 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe' : undefined);
const logged = [];
const save = async (p, name) => {
  if (process.env.TSS_WEB_SHOTS) {
    fs.mkdirSync(process.env.TSS_WEB_SHOTS,{recursive:true});
    await p.screenshot({path:path.join(process.env.TSS_WEB_SHOTS,name+'.png'),animations:'disabled'});
  }
};

// 根域首页和站点地图由另一个项目发布。仅对正式站检查，保留本地离线测试。
async function checkDiscovery(request, official, guide) {
  const get=async (url, status=200)=>{
    const response=await request.get(url,{maxRedirects:0,timeout:15000});
    assert.equal(response.status(),status,url);
    assert.doesNotMatch(response.headers()['x-robots-tag'] || '',/\b(?:noindex|none)\b/i,url);
    return response;
  };
  const [home,robots,map]=await Promise.all(['/', '/robots.txt', '/sitemap.xml'].map(s=>get(origin+s)));
  assert.match(await home.text(),/<a\b[^>]*\bhref=["'](?:https:\/\/akun\.uno)?\/tishuashua["']/i);
  const rules=await robots.text();
  assert.match(rules,/^Sitemap:\s*https:\/\/akun\.uno\/sitemap\.xml\s*$/im);
  assert.doesNotMatch(rules,/^Disallow:[ \t]*\/(?:tishuashua\/?|\*)?[ \t]*(?:#.*)?$/im);
  const entries=(await map.text()).match(/<url>[\s\S]*?<\/url>/g) || [];
  for(const url of [official,official+guide]){
    const matches=entries.filter(v=>v.includes('<loc>'+url+'</loc>'));
    assert.equal(matches.length,1,url);
    const stamp=matches[0].match(/<lastmod>([^<]+)<\/lastmod>/)?.[1];
    assert.ok(stamp && Date.parse(stamp)<=Date.now(),url+' 缺少有效的页面更新时间');
  }
  for(const alias of ['/','/index.html']){
    const query='?source=smoke&lang=zh';
    const redirect=await get(official+alias+query,308);
    assert.equal(redirect.headers().location,official+query);
  }
  console.log('公网主站入口、robots.txt、站点地图和带参数的规范网址跳转通过');
}

async function run() {
  const browser = await chromium.launch({executablePath,headless:true,args:['--no-first-run','--disable-background-networking']});
  async function page(width=1440,height=920,opts={}) {
    const p = await browser.newPage({locale:'zh-CN',reducedMotion:'reduce',viewport:{width,height},...opts});
    p.setDefaultTimeout(5500);
    p.on('pageerror',error=>logged.push(error.message));
    p.on('console',m=>{if(m.type()==='error' && m.text().includes('Content Security Policy'))logged.push(m.text())});
    await p.route('**/*',route=>{
      const req=route.request(), url=new URL(req.url()), pathname=url.pathname;
      if (url.origin!==origin || req.method()!=='GET' || !/^\/tishuashua(?:\/?|\/import-guide\.html|\/assets\/[\w.-]+|\/api\/cloud\/update)$/.test(pathname)) {
        logged.push('意料外的请求 '+pathname);
        return route.abort();
      }
      if(!fixture) return route.continue();
      if(pathname.endsWith('/update'))return route.fulfill({json:current});
      const file=pathname.replace(/^\/tishuashua\/?/,'') || 'index.html';
      return route.fulfill({path:path.join(site,file)});
    });
    return p;
  }
  async function checkImages(p) {
    const bad=await p.evaluate(async()=>{
      const targets=[...document.images].filter(i=>i.loading!=='lazy'||i.getBoundingClientRect().height>0);
      return (await Promise.all(targets.map(async i=>{
        i.loading='eager';
        try{await i.decode();return ''}catch{return i.getAttribute('src')}
      }))).filter(Boolean);
    });
    assert.deepEqual(bad,[]);
  }
  try {
    const p = await page();
    await p.clock.install();
    const check = p.waitForResponse(r=>r.url().endsWith('/api/cloud/update?platform=android'));
    await p.goto(base);
    const update=await (await check).json();
    await p.waitForFunction(v=>document.querySelector('.version [data-version]').textContent==='v'+v,update.version);
    await checkImages(p);
    assert.equal(await p.locator('.mode').count(),5);
    assert.equal(await p.locator('main h1').count(),1);
    assert.equal(await p.locator('.faq details').count(),7);
    assert.match(await p.locator('.intro p').textContent(),/导入.*每天.*同一考点.*考前最后一页.*存疑/);
    assert(!update.windows&&update.code>=16);
    const href='/tishuashua/releases/'+update.code+'/android.apk';
    assert.deepEqual(await p.locator('[data-system]').evaluateAll(a=>a.map(v=>v.getAttribute('href'))),[href,href]);
    assert.equal(await p.locator('#hash-android').textContent(),update.android.sha256);
    const history=p.locator('#changes .history-entry');
    assert(await history.count()>=9);
    assert.deepEqual(await history.first().locator('li').allTextContents(),update.notes);
    await history.first().locator('summary').click();
    assert(await history.first().locator('li').last().isVisible());
    await history.first().locator('summary').click();
    await p.evaluate(()=>window.scrollTo({top:0,behavior:'instant'}));
    await save(p,'desktop');
    assert.match(await p.locator('.trial-summary h3').innerText(),/还差 60 题/);
    await p.locator('#prep-off').click();
    assert.match(await p.locator('.trial-summary h3').innerText(),/还差 120 题/);
    await p.locator('#prep-fit').click();
    assert.equal(await p.locator('#prep-minutes').inputValue(),'40');
    assert.match(await p.locator('.trial-summary h3').innerText(),/预计可以练完/);
    await p.locator('#prep-days').fill('1');
    assert(await p.locator('#prep-off').isDisabled());
    await p.locator('#prep-fit').click();
    assert.equal(await p.locator('#prep-days').inputValue(),'2');
    await p.locator('[aria-controls=prep-day]').click();assert(await p.locator('#prep-day').isVisible());
    await p.locator('[aria-controls=prep-review]').click();await p.locator('.prep-answers [data-right]').click();
    assert.match(await p.locator('#prep-review .prep-hint').innerText(),/答对了/);
    await p.locator('[aria-controls=prep-tools]').click();assert.match(await p.locator('#prep-tools').innerText(),/英语专项/);
    await p.locator('[aria-controls=prep-plan]').click();
    await p.evaluate(()=>window.scrollTo({top:0,behavior:'instant'}));
    await p.locator('.version').click();
    await p.locator('.hashes summary').click();
    assert.deepEqual(await p.locator('#notes li').allTextContents(),update.notes);
    assert(await p.locator('#hash-android').isVisible());
    await save(p,'release');
    await p.keyboard.press('Escape');
    assert(!await p.locator('#release').isVisible());
    await p.locator('.hero .qr-trigger').click();
    await p.locator('#scan img').evaluate(img=>img.decode());
    assert.equal(await p.locator('#address').textContent(),'https://akun.uno/tishuashua#download');
    if(process.env.TSS_WEB_SHOTS)await p.locator('#scan img').screenshot({path:path.join(process.env.TSS_WEB_SHOTS,'qr.png')});
    await save(p,'scan');
    await p.locator('#scan [data-close]').click();
    console.log('版本、直链、摘要、弹窗和扫码入口通过');

    const mode=name=>p.locator('[data-mode='+name+']').click();
    const choose=n=>p.locator('.choice').nth(n).click();
    const send=()=>p.locator('#submit').click();
    const label=()=>p.locator('#submit').innerText();
    const question=()=>p.locator('#question').innerText();
    const result=()=>p.locator('#feedback').innerText();
    await p.locator('.intro .launch').click();
    await p.locator('#study').waitFor();
    await p.locator('.study-back').click();
    await p.locator('#study').waitFor({state:'hidden'});
    await p.locator('nav [href="#features"]').click();
    assert(await p.locator('#submit').isDisabled());
    const first=await question();
    await choose(0);await send();
    assert.match(await result(),/回答错误/);
    await mode('wrong');
    assert.equal(await question(),first);
    assert(!/示例题/.test(await p.locator('#demo-intro').innerText()));
    await choose(1);await send();
    assert.match(await result(),/回答正确/);
    await send();assert.match(await question(),/100%/);
    await mode('order');assert.match(await result(),/回答错误/);
    await send();await choose(2);await send();await send();await choose(0);await send();await send();
    assert.match(await question(),/67%/);
    await mode('wrong');assert.match(await p.locator('#demo-intro').innerText(),/示例题/);
    await mode('memorize');assert.equal(await label(),'查看答案');
    assert(await p.locator('.choice').first().isDisabled());
    await send();assert.match(await result(),/答案与解析/);
    await send();
    const card = await question(), pause = p.locator('#memo-pause'), seconds = p.locator('#memo-interval');
    await p.locator('#memo-open').click();
    for (const invalid of ['0','1.5','3601']) {
      await seconds.fill(invalid);
      assert(await p.locator('#memo-start').isDisabled());
    }
    await seconds.fill('6');
    assert.match(await p.locator('#memo-cover-tip').innerText(),/回想 4 秒.*2 秒看答案/);
    await p.locator('#memo-start').click();
    await pause.waitFor();
    await pause.click();
    assert.equal(await pause.innerText(),'继续');
    await p.clock.runFor(7100);
    assert.equal(await question(),card);
    assert.equal(await label(),'查看答案');
    await pause.click();
    await p.clock.runFor(4200);
    assert.equal(await question(),card);
    assert.match(await result(),/答案与解析/);
    await p.clock.runFor(2100);
    assert.notEqual(await question(),card);
    assert.equal(await label(),'查看答案');
    const lastCard=await question();
    await p.clock.runFor(8000);
    assert(await p.locator('#memo-last').isVisible());
    assert.equal(await question(),lastCard);
    assert.match(await result(),/答案与解析/);
    console.log('定时背题输入限制、暂停继续、先背后看、自动切题和末题停留通过');
    await mode('random');
    assert(await p.locator('#memo-last').isHidden());
    const random=new Set();
    for(let i=0;i<3;i++){
      random.add(await question());
      await choose(i);await send();await send();
    }
    assert.equal(random.size,3);
    await mode('exam');await send();
    assert.equal(await p.locator('#timer').textContent(),'02:00');
    const test=await question();
    await choose(1);await send();await p.locator('#previous').click();
    assert.equal(await question(),test);
    assert.equal(await p.locator('.choice').nth(1).getAttribute('aria-pressed'),'true');
    await choose(0);await send();
    await mode('random');await p.clock.fastForward(122000);await mode('exam');
    assert.match(await p.locator('#question-kind').innerText(),/时间到/);
    assert.equal(await p.locator('#feedback details').count(),3);
    assert.equal(await p.locator('#feedback summary').filter({hasText:'未答'}).count(),2);
    assert.match(await result(),/未答 2 题[\s\S]*未答不进错题/);
    const unchanged=await question(), full=await result();
    await p.locator('[data-practice=blank]').click();
    assert.equal(await p.locator('#demo-title').innerText(),'未答补练');
    assert.equal(await p.locator('#counter').innerText(),'第 1 / 2 题');
    assert(await p.locator('#timer').isHidden());
    await p.locator('#previous').click();
    assert.equal(await result(),full);
    assert.equal(await question(),unchanged);
    assert.equal(await p.locator('[data-practice=topic]').count(),await p.locator('#feedback summary').filter({hasText:'答错'}).count());
    await send();await send();
    // 六道示例单选题里只有两道选 A。随机抽三道、全部选 A，必有失分点。
    for(let i=0;i<3;i++){await choose(0);await send()}
    assert.equal(await p.locator('#question-kind').innerText(),'已交卷');
    const secondScore=await question(),secondReport=await result();
    assert.match(secondReport,/失分只统计本轮短练的答错题/);
    assert.match(await p.locator('[data-practice=topic]').first().innerText(),/失 33.33 分/);
    await p.locator('[data-practice=topic]').first().click();
    assert.equal(await p.locator('#demo-title').innerText(),'考后短练');
    await choose(0);await send();await send();
    assert.equal(await label(),'返回报告');
    await send();
    assert.equal(await question(),secondScore);
    assert.equal(await result(),secondReport);
    await p.locator('#feedback summary').first().click();
    assert.match(await result(),/正确答案/);
    assert.deepEqual(await p.evaluate(()=>[localStorage.length,sessionStorage.length]),[0,0]);
    console.log('五种练习、纠错移除、改选、手动和超时交卷通过');

    await p.locator('nav [href="#preview"]').click();
    for(const name of ['stats','answer','banks','import']){
      await p.locator('#screen .prev').click();
      assert.equal(await p.locator('.viewer').getAttribute('data-active'),name);
      await p.locator('#screen picture:not(.retiring):not([hidden]) img').evaluate(i=>i.decode());
    }
    await p.locator('[data-shot=answer]').click();await p.keyboard.press('ArrowRight');
    assert.equal(await p.locator('.viewer').getAttribute('data-active'),'stats');
    await p.locator('nav [href="#faq"]').click();
    for(const summary of await p.locator('.faq summary').all()){
      await summary.click();
      assert(await summary.evaluate(el=>el.parentElement.open));
      await summary.click();
    }
    await p.locator('.compact').click();
    assert.equal(new URL(p.url()).hash,'#download');
    assert.match(await p.locator('.requires').textContent(),/v0\.8\.3.*下载安装包.*覆盖安装.*清除应用数据/);
    assert.doesNotMatch(await p.locator('.requires').textContent(),/强制更新/);
    await p.locator('.requires [href="#windows"]').click();
    await p.locator('#windows[open] p').waitFor();
    assert.match(await p.locator('#windows p').textContent(),/没有电脑安装包.*原账号.*已备份.*已同步.*无法从云端恢复/);
    assert.equal(await p.locator('a[href$=".exe"]').count(),0);
    await p.close();
    console.log('界面预览、键盘切换、常见问题和锚点通过');

    const m=await page(390,844,{hasTouch:true,isMobile:true});
    await m.goto(base+'/');
    await checkImages(m);
    await save(m,'mobile');
    await m.locator('.intro .launch').click();
    await m.locator('#study .mode[data-mode=exam]').click();
    await m.locator('#submit').click();
    await m.locator('#study .choice').first().click();
    assert.equal(await m.locator('#leave-blank').innerText(),'清除选择');
    await m.locator('#leave-blank').click();
    assert(await m.locator('#submit').isDisabled());
    for(let n=0;n<3;n++)await m.locator('#leave-blank').click();
    assert.match(await m.locator('#feedback').innerText(),/答对 0 题 · 答错 0 题 · 未答 3 题/);
    assert.equal(await m.locator('[data-practice=topic]').count(),0);
    assert.match(await m.locator('[data-practice=blank]').innerText(),/补练 3 题/);
    await m.locator('#study .mode[data-mode=wrong]').click();
    assert.match(await m.locator('#demo-intro').textContent(),/示例题/);
    await m.locator('.study-back').click();
    await m.locator('#study').waitFor({state:'hidden'});
    console.log('考后短练、返回原报告和手机端空卷不进错题通过');
    const widths=[320,360,375,390,414,430,576,700,740,741,768,855,856,900,990,991,1024,1160,1161,1280,1366,1440,1920];
    for(const width of widths){
      await m.setViewportSize({width,height:844});
      const issues=await m.evaluate(()=>{
        const rect=e=>e.getBoundingClientRect();
        const errors=[];
        if(document.documentElement.scrollWidth>innerWidth+1) errors.push('水平溢出');
        const actions=Array.from(document.querySelectorAll('.intro .actions>*')).filter(e=>rect(e).width);
        if(actions.some(a=>Math.abs(rect(a).y-rect(actions[0]).y)>2))errors.push('按钮换行');
        if(rect(actions.at(-1)).right>rect(document.querySelector('.hero-front')).x && innerWidth>740)errors.push('按钮与手机相交');
        if(innerWidth<=740&&rect(document.querySelector('.tour-note')).bottom>=rect(document.querySelector('.viewer')).top)errors.push('预览重叠');
        for(const e of document.querySelectorAll('.mode,.action,.choice,.sheet,.faq summary,.compact')) if(rect(e).width && (rect(e).x<0||rect(e).right>innerWidth+1))errors.push(e.className);
        return errors;
      });
      assert.deepEqual(issues,[],width+'px '+issues.join('，'));
    }
    for(const [width,height] of [[320,568],[320,640],[360,640],[375,667],[390,844],[412,915],[430,932],[568,320],[667,375],[740,412],[844,390],[932,430]]) {
      await m.setViewportSize({width,height});
      await m.evaluate(async()=>{scrollTo(0,0);await new Promise(ok=>requestAnimationFrame(()=>requestAnimationFrame(ok)));});
      const verdict=await m.evaluate(()=>{
        const bounds=selector=>document.querySelector(selector).getBoundingClientRect();
        const limit=innerWidth<=740?bounds('#menu').top:innerHeight;
        const front=bounds('.hero-front');
        const back=bounds('.hero-back');
        const landscape=matchMedia('(pointer:coarse) and (max-width:990px) and (max-height:530px)').matches;
        const button=bounds(innerWidth<=740||landscape?'.hero .launch':'.hero [data-system=android]');
        return {
          gap:Math.floor(limit-Math.max(front.bottom,back.bottom)),
          button:button.width>0 && button.bottom<=limit && button.right<=innerWidth,
          overflow:document.documentElement.scrollWidth>innerWidth+1
        };
      });
      assert(verdict.gap>=0 && verdict.button && !verdict.overflow,
        width+'x'+height+' '+JSON.stringify(verdict));
    }
    console.log('12 组短屏、竖屏和横屏首屏避让通过');
    await m.setViewportSize({width:390,height:844});
    await m.locator('nav [href="#preview"]').click();
    assert(await m.locator('nav').isVisible());
    assert.equal(new URL(m.url()).hash,'#preview');
    await m.locator('[data-shot=banks]').click();
    await m.locator('#screen picture:not(.retiring):not([hidden]) img').evaluate(i=>i.decode());
    await save(m,'mobile-preview');
    await m.locator('nav [href="#home"]').focus();
    await m.keyboard.press('Tab');
    assert(await m.locator('nav [href="#features"]').evaluate(a=>document.activeElement===a));
    await m.keyboard.press('ArrowRight');
    assert(await m.locator('nav [href="#preview"]').evaluate(a=>document.activeElement===a));
    await m.keyboard.press('End');
    assert(await m.locator('nav [href="#download"]').evaluate(a=>document.activeElement===a));
    await m.keyboard.press('Enter');
    assert.equal(new URL(m.url()).hash,'#download');
    await m.locator('nav [href="#home"]').click();
    await m.locator('.appearance').click();
    assert(await m.locator('#appearance').isVisible());
    await m.keyboard.press('Escape');
    assert(await m.locator('.appearance').evaluate(a=>document.activeElement===a));
    await m.goto(base+'#windows');
    await m.reload();
    await m.locator('#windows[open] p').waitFor();
    assert(await m.locator('#windows').evaluate(e=>e.getBoundingClientRect().top>=0 && e.getBoundingClientRect().bottom<innerHeight));
    await m.goto(base+'#download');
    await m.locator('#download .blue').waitFor();
    assert(await m.locator('#download .blue').evaluate(e=>e.getBoundingClientRect().bottom<innerHeight));
    await m.close();
    console.log(widths.length+' 种宽度、悬浮导航、扫码落点通过');

    for(const token of ['MicroMessenger/8.0', 'QQ/9.1.0']) {
      const embedded=await page(375,812,{userAgent:'Mozilla/5.0 (Linux; Android 14) '+token});
      // 验证复制功能时使用内存桩，避免改变运行测试的电脑剪贴板。
      await embedded.addInitScript(()=>{
        Object.defineProperty(navigator,'clipboard',{value:{writeText:async text=>{window.clipped=text}}});
      });
      await embedded.goto(base);
      const tip=embedded.locator('.browser-tip');
      assert(await tip.isVisible());
      await tip.locator('button').click();
      assert.equal(await embedded.evaluate(()=>window.clipped),'https://akun.uno/tishuashua#download');
      assert(await embedded.locator('#browser-help').isVisible());
      await embedded.close();
    }
    console.log('内置浏览器下载提示和复制链接通过');
    const fallback=await page(390,844,{javaScriptEnabled:false});
    const landing=await fallback.goto(base);
    assert(await fallback.locator('.hero [data-system=android]').isVisible());
    assert.equal(await fallback.locator('[data-system=windows]').count(),0);
    const offline='/tishuashua/releases/'+current.code+'/android.apk';
    assert.deepEqual(await fallback.locator('[data-system]').evaluateAll(list=>list.map(a=>a.getAttribute('href'))),[offline,offline]);
    assert.equal(await fallback.locator('#hash-android').textContent(),current.android.sha256);
    assert.equal(await fallback.locator('.download [data-size=android]').textContent(),(current.android.bytes/1048576).toFixed(2)+' MB');
    assert.deepEqual(await fallback.locator('#notes li').allTextContents(),current.notes);
    const archived=fallback.locator('#changes .history-entry');
    const versions=await archived.locator('summary span').allTextContents();
    assert.deepEqual(await archived.first().locator('li').allTextContents(),current.notes);
    assert.equal(await fallback.locator('#published').textContent(),current.published);
    assert((await fallback.locator('[data-version]').allTextContents()).every(v=>v==='v'+current.version));
    assert(!await fallback.locator('#demo').isVisible());
    assert(!await fallback.locator('.version').isVisible());
    // 搜索引擎不执行脚本时，也应能从官网进入教程，找到示例及返回入口。
    const official='https://akun.uno/tishuashua';
    const guide='/import-guide.html';
    const metadata=async (suffix,response)=>{
      assert.equal(response.status(),200);
      assert.doesNotMatch(response.headers()['x-robots-tag'] || '',/\b(?:noindex|none)\b/i);
      assert.equal(await fallback.locator('link[rel=canonical]').getAttribute('href'),official+suffix);
      assert.equal(await fallback.locator('meta[property="og:url"]').getAttribute('content'),official+suffix);
      assert.match(await fallback.locator('meta[name=robots]').getAttribute('content'),/^index,follow/);
      assert.match(await fallback.title(),/题刷刷/);
      assert.equal(await fallback.locator('meta[property="og:title"]').getAttribute('content'),await fallback.title());
      return JSON.parse(await fallback.locator('script[type="application/ld+json"]').textContent());
    };
    const intro=await metadata('',landing);
    assert.equal(intro.url,official);
    assert.equal(intro.mainEntity['@type'],'MobileApplication');
    assert.equal(intro.mainEntity.name,'题刷刷');
    assert.match(await fallback.locator('main h1').textContent(),/题刷刷/);
    assert.equal(intro.mainEntity.installUrl,official+'#download');
    assert.equal(await fallback.locator('#download a[data-system=android]').count(),1);
    assert.equal(await fallback.locator('.faq a[href="/tishuashua/import-guide.html#examples"]').count(),1);
    const [tutorial]=await Promise.all([
      fallback.waitForResponse(base+guide),
      fallback.locator('footer a[href="/tishuashua/import-guide.html"]').click()
    ]);
    await fallback.waitForLoadState('load');
    assert.equal(fallback.url(),base+guide);
    const trail=(await metadata(guide,tutorial)).itemListElement;
    assert.deepEqual(trail.map(x=>x.item),[official,official+guide]);
    assert.equal(await fallback.locator('main h1').count(),1);
    assert.match(await fallback.locator('main').innerText(),/选词填空/);
    assert.match(await fallback.locator('#examples').innerText(),/ACD[\s\S]*判断[\s\S]*填空/);
    for(const section of ['.lead','#examples']){
      assert.equal(await fallback.locator(section+' a[download]').getAttribute('href'),'/tishuashua/assets/tishuashua-sample.csv');
    }
    for(const width of [320,390,768,1440]){
      await fallback.setViewportSize({width,height:844});
      assert(await fallback.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),width+'px 导入教程横向溢出');
    }
    assert.equal(await fallback.locator('footer a[href="/tishuashua"]').count(),1);
    console.log('无脚本官网、规范网址、搜索元数据、导入教程与示例入口通过');
    if(base===official) await checkDiscovery(fallback.request,official,guide);
    await fallback.close();
    // 只在浏览器内替换示例反馈，验证异常响应和下一版元数据的处理。不会修改服务器。
    const f=await page(1024,900);
    const nextVersion=current.version.replace(/\d+$/,n=>String(Number(n)+1));
    let variant={...current,code:current.code+1,version:nextVersion,notes:['示例 <b>原文</b>'],android:{bytes:5242880,sha256:'1'.repeat(64)}};
    await f.route('**/api/cloud/update*',r=>variant?r.fulfill({json:variant}):r.abort());
    await f.goto(base);
    await f.waitForFunction(v=>document.querySelector('[data-version]').textContent==='v'+v,nextVersion);
    assert.equal(await f.locator('#notes b').count(),0);
    assert.match(await f.locator('#notes').textContent(),/<b>原文/);
    assert.equal(await f.locator('.hero [data-system=android]').getAttribute('href'),'/tishuashua/releases/'+variant.code+'/android.apk');
    assert.equal(await f.locator('.download [data-size=android]').textContent(),'5.00 MB');
    const entries=f.locator('#changes .history-entry'), latest=entries.first();
    const checkHistory=async notes=>{
      assert.deepEqual(await entries.locator('summary span').allTextContents(),['v'+nextVersion,...versions]);
      assert.deepEqual(await latest.locator('li').allTextContents(),notes);
      assert.deepEqual(await f.locator('#notes li').allTextContents(),notes);
      assert.deepEqual(await entries.nth(1).locator('li').allTextContents(),current.notes);
      assert.equal(await latest.locator('li b').count(),0);
    };
    await checkHistory(variant.notes);
    await latest.locator('summary').click();
    const retry=async()=>{
      await f.locator('#refresh').evaluate(button=>button.click());
      await f.waitForFunction(()=>!document.querySelector('#refresh').disabled);
    };
    const revised=['同版修订 <b>按原文显示</b>'];
    const earlier=variant;
    variant={...variant,code:variant.code+1,notes:revised,android:{bytes:6291456,sha256:'2'.repeat(64)}};
    await retry();
    await checkHistory(revised);
    assert(await latest.locator('li').isVisible());
    const revisedPath='/tishuashua/releases/'+variant.code+'/android.apk';
    assert.deepEqual(await f.locator('[data-system=android]').evaluateAll(links=>links.map(a=>a.getAttribute('href'))),[revisedPath,revisedPath]);
    assert.equal(await f.locator('#hash-android').textContent(),variant.android.sha256);
    assert.equal(await f.locator('.download [data-size=android]').textContent(),'6.00 MB');
    for (variant of [earlier,current,{...current,code:variant.code+1},null]) {
      await retry();
      assert(await f.locator('#version-warning').isVisible());
      await checkHistory(revised);
      assert.equal(await f.locator('.hero [data-system=android]').getAttribute('href'),revisedPath);
    }
    await f.reload();
    await f.locator('#version-warning').waitFor();
    assert.deepEqual(await entries.locator('summary span').allTextContents(),versions);
    assert.deepEqual(await latest.locator('li').allTextContents(),current.notes);
    variant={code:0};
    await f.reload();
    await f.locator('#version-warning').waitFor();
    assert.equal(await f.locator('.hero [data-system=android]').getAttribute('href'),'/tishuashua/releases/'+current.code+'/android.apk');
    variant=current;
    await f.locator('#refresh').click();
    await f.locator('#version-warning').waitFor({state:'hidden'});
    await f.close();
    assert.deepEqual(logged,[]);
    console.log('无脚本下载、历史记录追加与同版修订、过期清单防回退、断网与重试通过');
  }finally{
    await browser.close();
  }
}
run().catch(error=>{console.error(error);process.exitCode=1});
