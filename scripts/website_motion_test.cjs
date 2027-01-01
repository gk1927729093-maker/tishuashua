// 使用真实浏览器的指针事件验证触摸行为。只读取介绍页并操作内置示例。
'use strict';
const {chromium} = require('playwright');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const base = (process.argv[2] || 'https://akun.uno/tishuashua').replace(/\/$/,'');
const executablePath = process.env.TSS_BROWSER ||
  (process.platform === 'win32' ? 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe' : undefined);

async function test() {
  const b=await chromium.launch({executablePath, headless:true, args:['--no-first-run','--disable-background-networking']});
  const errors=[];
  try {
    const p=await b.newPage({viewport:{width:390,height:844}, isMobile:true,hasTouch:true,
      locale:'zh-CN', colorScheme:'light', reducedMotion:'no-preference'});
    const cdp=await p.context().newCDPSession(p);
    p.setDefaultTimeout(5600);
    p.on('pageerror',e=>errors.push(e.message));
    p.on('console',m=>{if(m.type()==='error')errors.push(m.text().slice(0,170))});
    p.on('response',r=>{if(r.status()>=400)errors.push(r.url()+' '+r.status())});
    const q=s=>p.locator(s);
    const tap=s=>q(s).tap();
    const at=async s=>{
      const r=await q(s).boundingBox();
      assert(r,s);
      return [Math.round(r.x+r.width/2),Math.round(r.y+r.height/2)];
    };
    async function drag([x,y],[endX,endY],cancel=false,inspect=null) {
      const touch=(type,points)=>cdp.send('Input.dispatchTouchEvent',{type,touchPoints:points});
      await touch('touchStart',[{x,y,id:8}]);
      for(let i=1;i<=9;i++) {
        await touch('touchMove',[{x:x+(endX-x)*i/9,y:y+(endY-y)*i/9,id:8}]);
        await p.waitForTimeout(13);
      }
      if(inspect) await inspect();
      await touch(cancel?'touchCancel':'touchEnd',[]);
      await p.waitForTimeout(75);
    }
    const save=async name=>{
      if(!process.env.TSS_WEB_SHOTS)return;
      fs.mkdirSync(process.env.TSS_WEB_SHOTS,{recursive:true});
      await p.screenshot({path:path.join(process.env.TSS_WEB_SHOTS,name+'.png')});
    };
    const wait=ms=>p.waitForTimeout(ms);
    const closed=id=>q(id).waitFor({state:'hidden'});
    const theme=val=>p.waitForFunction(v=>document.documentElement.dataset.theme===v &&
      !document.documentElement.classList.contains('theme-changing'),val);
    const settle=async hash=>{await p.waitForFunction(h=>location.hash===h,hash);await wait(1080)};
    const validateAssets=async dark=>{
      await p.waitForFunction(expected=>[...document.querySelectorAll('.hero picture img')].every(i=>
        i.complete && i.naturalWidth>0 && i.currentSrc.includes('-dark.webp')===expected),dark);
      await p.evaluate(()=>Promise.all([...document.querySelectorAll('.hero picture img')].map(i=>i.decode())));
    };
    await p.goto(base,{waitUntil:'networkidle'});
    await wait(800);
    await validateAssets(false);
    assert.equal(await p.evaluate(()=>localStorage.length),0);
    await tap('.appearance');await wait(440);
    await save('settings');
    const grip=await at('#appearance .grip');
    await drag(grip,[grip[0],grip[1]+16]);
    await wait(380);
    assert(await q('#appearance').isVisible());
    await drag(grip,[grip[0],grip[1]+141]);
    await closed('#appearance');
    assert(await q('.appearance').evaluate(e=>e===document.activeElement));
    await wait(240);await tap('.appearance');await tap('#appearance [data-look=dark]');
    await theme('dark');await closed('#appearance');await validateAssets(true);
    await save('mobile-dark');
    await p.reload({waitUntil:'networkidle'});await theme('dark');await validateAssets(true);
    await tap('.appearance');await tap('#appearance [data-look=system]');
    await theme('light');await validateAssets(false);
    await p.emulateMedia({colorScheme:'dark'});await theme('dark');await validateAssets(true);
    await p.emulateMedia({colorScheme:'light'});await theme('light');await validateAssets(false);
    console.log('弹层短拉回弹、下拉关闭、主题保存和系统主题联动通过');

    const activeDeck = () => q('.deck-pager [aria-pressed=true]').getAttribute('aria-label');
    const [cx,cy] = await at('.hero-front .open-screen');
    await drag([cx+36,cy],[cx-91,cy+4],true);await wait(490);
    assert.equal(await activeDeck(),'学习首页');
    await drag([cx+36,cy],[cx-91,cy+4]);await wait(490);
    assert.equal(await activeDeck(),'答题反馈');
    await tap('.hero-back .open-screen');await wait(420);
    assert.match(await q('#zoom-title').textContent(),/顺序练习/);
    await drag([178,330],[178,351]);await wait(440);
    assert(await q('#viewer').isVisible());
    await drag([185,366],[197,537]);await closed('#viewer');await wait(160);
    await tap('.deck-pager button:nth-child(2)');await wait(490);
    assert.equal(await activeDeck(),'学习首页');
    console.log('首屏跟手切换、取消和大图回收通过');

    const initialY=await p.evaluate(()=>scrollY);
    await tap('.intro .launch');await wait(450);
    assert(await q('#study').isVisible());
    await tap('#study-size');await q('.choice').nth(2).tap();
    await tap('.study-back');await closed('#study');await wait(80);
    assert.equal(await q('#demo .choice').nth(2).getAttribute('aria-pressed'),'true');
    assert.equal(await p.evaluate(()=>scrollY),initialY);
    await tap('.intro .launch');await wait(450);
    assert.equal(await q('#study .choice').nth(2).getAttribute('aria-pressed'),'true');
    await tap('#study-size');
    await tap('#study [data-mode=exam].mode');await wait(350);
    assert(await q('#exam-setup').isVisible());
    const delta=async (kind,step)=>q('button[aria-label="'+step+kind+'题"]').tap();
    for(let n=0;n<3;n++)await delta('单选','减少');
    assert(await q('#submit').isDisabled());
    await delta('多选','增加');await delta('判断','增加');
    await q('#exam-time').fill('301');
    assert(await q('#submit').isDisabled());
    await q('#exam-time').fill('8');
    assert.match(await q('#counter').innerText(),/2 题 · 8 分钟/);
    await tap('#submit');await wait(360);
    assert.equal(await q('#question-kind').innerText(),'多选题');
    assert.match(await q('#timer').innerText(),/^(08:00|07:59)$/);
    await q('.choice').first().tap();
    await q('.choice').first().tap();
    assert(await q('#submit').isDisabled());
    await q('.choice').first().tap();await q('.choice').nth(2).tap();
    assert.equal(await q('.choice[aria-pressed=true]').count(),2);
    await tap('#submit');await wait(350);
    assert.equal(await q('#question-kind').innerText(),'判断题');
    await tap('#previous');await wait(350);
    assert.equal(await q('.choice[aria-pressed=true]').count(),2);
    await p.keyboard.press('Escape');await closed('#study');await wait(130);
    await tap('nav [href="#features"]');await settle('#features');
    await tap('.focus-open');await wait(470);
    assert.match(await q('#timer').innerText(),/^07:/);
    assert.equal(await q('.choice[aria-pressed=true]').count(),2);
    await tap('#submit');await wait(350);
    await q('.choice').nth(1).tap();await tap('#submit');await wait(340);
    assert.equal(await q('#question-kind').innerText(),'已交卷');
    assert.equal(await q('#feedback details').count(),2);
    await tap('#submit');await wait(300);
    assert.equal(await q('#exam-time').inputValue(),'8');
    await tap('[data-minutes="2"]');
    await tap('#study [data-mode=order].mode');
    await p.keyboard.press('Escape');await closed('#study');await wait(140);
    assert.equal(await q('#demo .choice').count(),4);
    assert(!await q('#study .sheet').count());
    await tap('nav [href="#home"]');await settle('#home');
    console.log('全屏试做、字号、返回保留作答、多选撤回、自由卷改题与计时通过');

    await tap('.hero-front .open-screen');await wait(420);
    await save('zoom');
    assert.match(await q('#zoom-title').textContent(),/学习首页/);
    await drag([292,376],[99,382],false,async()=>{
      await q('#zoom-clip .sliding:visible').waitFor();
      const edges=await p.evaluate(()=>{
        const clip=document.querySelector('#zoom-clip');
        const a=clip.querySelector('picture:not(.sliding)').getBoundingClientRect();
        const b=clip.querySelector('.sliding').getBoundingClientRect();
        return [a.right-b.left,clip.getBoundingClientRect().right-b.left];
      });
      assert(Math.abs(edges[0])<1.5 && edges[1]>95,'相邻画面需跟手衔接 '+edges);
    });await wait(365);
    assert.match(await q('#zoom-title').textContent(),/导入题库/);
    await drag([10,421],[242,420]);await wait(375);
    assert.match(await q('#zoom-title').textContent(),/导入题库/);
    await p.keyboard.press('ArrowRight');await p.keyboard.press('ArrowRight');
    await p.keyboard.press('ArrowRight');await wait(520);
    assert.match(await q('#zoom-title').textContent(),/学习统计/);
    assert.equal(await q('#viewer picture').count(),1);
    assert(await q('#viewer img').isVisible());
    await p.keyboard.press('Escape');await closed('#viewer');
    await drag(await at('nav [href="#home"]'),await at('nav [href="#preview"]'));
    await settle('#preview');
    assert.equal(await q('nav [aria-current]').getAttribute('href'),'#preview');
    const initial=await q('#screen').getAttribute('data-active');
    const [x,y]=await at('.preview-phone');
    await drag([x+57,y],[x-78,y+2],true);await wait(410);
    assert.equal(await q('#screen').getAttribute('data-active'),initial);
    assert.equal(await q('#screen .sliding,#screen .retiring').count(),0);
    await drag([x+70,y],[x-75,y+5]);await wait(415);
    assert.equal(await q('#screen').getAttribute('data-active'),'banks');
    assert(!await q('#viewer').isVisible());
    await tap('.preview-phone .open-screen');await wait(420);
    assert.match(await q('#zoom-title').textContent(),/我的题库/);
    await p.keyboard.press('ArrowRight');await wait(380);
    await tap('#viewer .exit');await closed('#viewer');await wait(430);
    assert.equal(await q('#screen').getAttribute('data-active'),'answer');
    await save('screen-after-swipe');
    console.log('大图连切、边缘保护、悬浮栏横划、取消与横滑查看通过');

    await tap('nav [href="#features"]');await settle('#features');
    for (const id of ['random','memorize','wrong','exam','order']) {
      const control = q('[data-mode="'+id+'"].mode');
      await control.tap();
      assert.equal(await q('#features').getAttribute('data-mode'),id);
    }
    await wait(450);
    const aligns=await p.evaluate(()=>{
      const active=document.querySelector('.mode[aria-pressed=true]').getBoundingClientRect();
      const lens=document.querySelector('.mode-row .lens').getBoundingClientRect();
      return Math.abs(active.x-lens.x)<1.1 && Math.abs(active.width-lens.width)<1.1;
    });
    assert(aligns,'选中底色需要跟随练习方式');
    await q('.choice').nth(1).tap();await wait(190);
    await tap('#submit');await wait(740);
    assert.match(await q('#feedback').textContent(),/回答正确/);
    const below = await q('#menu').evaluate(nav=>{
      const rect=document.querySelector('#submit').getBoundingClientRect();
      return nav.getBoundingClientRect().top-rect.bottom;
    });
    assert(below>=0,'底栏挡住下一题 '+below);
    await save('feedback');
    await tap('#submit');await wait(520);
    assert.match(await q('#counter').textContent(),/2 \/ 3/);
    await tap('nav [href="#home"]');await settle('#home');
    await tap('.appearance');await tap('#reduce');
    assert.equal(await q('#reduce').getAttribute('aria-checked'),'true');
    await p.keyboard.press('Escape');await closed('#appearance');
    await tap('.appearance');await tap('#appearance [data-look=dark]');
    await theme('dark');
    assert.equal(await p.evaluate(()=>document.getAnimations().filter(a=>a.playState==='running').length),0);
    assert.match(await q('#counter').textContent(),/2 \/ 3/);
    await tap('.appearance');await tap('#reduce');await p.keyboard.press('Escape');await closed('#appearance');
    await p.emulateMedia({reducedMotion:'reduce'});
    await tap('.appearance');assert(await q('#reduce').isDisabled());
    await tap('#appearance [data-look=light]');await theme('light');
    assert.equal(await p.evaluate(()=>document.getAnimations().length),0);
    await tap('nav [href="#features"]');await wait(70);
    assert.equal(await q('#features').evaluate(el=>Math.round(el.getBoundingClientRect().top)),14);
    await tap('nav [href="#download"]');await wait(80);
    assert.equal(await q('#menu [aria-current]').getAttribute('href'),'#download');
    assert(await q('#download .blue').evaluate(e=>e.getBoundingClientRect().bottom<document.querySelector('#menu').getBoundingClientRect().top));
    console.log('模式切换、反馈、底栏避让、动效开关和减少动态效果通过');

    await p.emulateMedia({reducedMotion:'no-preference'});
    await p.setViewportSize({width:1366,height:890});
    await p.goto(base,{waitUntil:'networkidle'});
    await wait(650);
    await q('.hero-back .open-screen').click();await wait(410);
    assert.match(await q('#zoom-title').textContent(),/顺序练习/);
    await q('#viewer .next').click();await wait(350);
    assert.match(await q('#zoom-title').textContent(),/学习统计/);
    await p.keyboard.press('Escape');await closed('#viewer');
    await q('#menu [href="#faq"]').click();await settle('#faq');
    await q('.faq summary').first().click();await wait(420);
    assert(await q('.faq p').first().isVisible());
    await q('.faq summary').first().click();await wait(380);
    assert(!(await q('.faq details').first().evaluate(el=>el.open)));
    const active=await q('#menu [aria-current]').getAttribute('href');
    assert.equal(active,'#faq');
    await q('#menu [href="#home"]').click();await settle('#home');
    await q('.appearance').click();await q('#appearance [data-look=dark]').click();await theme('dark');await validateAssets(true);
    await save('desktop-dark');
    console.log('桌面预览、问答、导航跟随与深色外观通过');

    // 人为让第一次请求晚于第二次，不改变服务器数据。
    await p.route('**/banks-dark.webp',async r=>{await new Promise(resolve=>setTimeout(resolve,1150)); await r.continue()});
    await p.route('**/stats-dark.webp',async r=>{await new Promise(resolve=>setTimeout(resolve,525)); await r.continue()});
    await q('#menu [href="#preview"]').click();await settle('#preview');
    await q('[data-shot=banks]').click();
    await q('[data-shot=stats]').click();
    await wait(110);
    assert.equal(await q('#screen picture:visible').count(),1);
    assert(await q('#screen picture:visible img').evaluate(el=>el.naturalWidth>0));
    await wait(1400);
    assert.equal(await q('#screen picture:visible').count(),1);
    assert(await q('#screen picture:visible img').evaluate(el=>el.currentSrc.endsWith('stats-dark.webp')));
    assert.equal(await q('#screen picture').count(),1);
    console.log('延迟加载、连续切换和错序响应通过');
    assert.deepEqual(errors,[]);
  } finally {await b.close()}
}
test().catch(e=>{console.error(e);process.exitCode=1});
