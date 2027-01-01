// 仅由 ui_smoke_test.cjs 在临时数据库运行。模拟 Android 桥和 Chromium 的真实触摸事件。
const assert=require('node:assert/strict');
module.exports=async function verifyMotion(browser,base){
  const page=await browser.newPage({viewport:{width:390,height:844},isMobile:true,hasTouch:true,locale:'zh-CN',colorScheme:'light'});
  page.setDefaultTimeout(5000);
  const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  page.on('response',r=>{if(r.status()>=400)errors.push(r.url());});
  await page.route(/\/api\/update(?:\?|$)/,r=>r.fulfill({json:{quiet:true,retry:240}}));
  await page.route(/\/api\/announcements(?:\?|$)/,r=>r.fulfill({json:{items:[],quiet:true,retry:240}}));
  await page.addInitScript(()=>{
    // 动效测试只连临时库，版本通知由 features060_test 单独覆盖。
    localStorage.setItem('ts_updateAlerts','off');
    window.feedback=[];
    window.TssUI={
      appearance(){},contentReady(){},tick(){feedback.push('tick');},haptic(effect){feedback.push(effect);}
    };
  });
  const cdp=await page.context().newCDPSession(page);
  const touch=(type,x,y)=>cdp.send('Input.dispatchTouchEvent',{
    type,touchPoints:x==null?[]:[{x,y,id:1,radiusX:2,radiusY:2}]
  });
  async function drag([x,y],[toX,toY],cancel=false,check=null){
    await touch('touchStart',x,y);
    for(let i=1;i<=6;i++)await touch('touchMove',x+(toX-x)*i/6,y+(toY-y)*i/6);
    if(check)await check();
    await touch(cancel?'touchCancel':'touchEnd');
  }
  const at=async selector=>{
    const r=await page.locator(selector).first().boundingBox();
    assert(r,'未找到 '+selector);
    return [r.x+r.width/2,r.y+r.height/2];
  };
  const click=s=>page.locator(s).first().click();
  const wait=s=>page.locator(s).first().waitFor({state:'visible'});
  const route=key=>wait('body[data-page="'+key+'"] #view:not([inert]) h1');
  const tab=async name=>{await click('[data-tab="'+name+'"]');await route(name);};
  const back=async()=>assert.equal(await page.evaluate(()=>window.tssBack()),true);
  const number=()=>page.locator('.study-progress b').innerText();
  const pause=ms=>page.waitForTimeout(ms);
  try{
    await page.goto(base+'/#/home');
    await wait('.featured .start-btn');await pause(400);
    assert.equal(await page.evaluate(()=>window.tssBack()),false);
    await drag(await at('[data-tab=home]'),await at('[data-tab=stats]'),false,
      ()=>wait('.scrubbing [data-tab=stats].aim'));
    await route('stats');await pause(360);
    await drag(await at('.bar:last-child'),await at('.bar:nth-child(2)'));
    await wait('.bar:nth-child(2)[aria-pressed=true]');
    await page.evaluate(()=>window.scrollTo(0,180));await wait('.head.folded');
    const title=await page.locator('.head h1').boundingBox();
    assert(title.y>=9&&title.y<=25,'小标题应处于顶栏中');
    await tab('me');await tab('stats');await pause(400);
    assert(Math.abs(await page.evaluate(()=>window.scrollY)-180)<3);
    await tab('stats');await page.waitForFunction(()=>scrollY===0);
    await tab('me');await click('[data-act=goal]');await wait('.sheet');await pause(435);
    const handle=await at('.sheet-head h2');
    await drag(handle,[handle[0],handle[1]+100],true);await pause(420);
    assert(Math.abs((await at('.sheet-head h2'))[1]-handle[1])<2,'中断拖动后弹层应回到原位置');
    await page.evaluate(()=>window.tssBackProgress(.6,1));await wait('.sheet.predicting');
    await page.evaluate(()=>window.tssBackCancel());await pause(395);
    assert.equal(await page.locator('.sheet').evaluate(el=>getComputedStyle(el).transform),'none');
    await drag(handle,[handle[0],handle[1]+148]);
    await page.waitForSelector('.mask',{state:'detached'});
    assert.equal(await page.locator('#shell').evaluate(el=>el.inert),false);
    for(const dest of ['import','jobs','history']){
      await click('[data-to="'+dest+'"]');await route(dest);
      if(dest==='import'){
        await click('.import-tabs [data-value=text]');await page.fill('#paste','保留草稿');
        await click('.import-tabs [data-value=file]');await click('.import-tabs [data-value=text]');
        assert.equal(await page.inputValue('#paste'),'保留草稿');
      }
      await back();await route('me');
    }
    await tab('home');await click('.featured .start-btn');await wait('.exercise');await pause(480);
    const y=(await at('.stem'))[1];
    await drag([305,y],[83,y],true,()=>assertMoving());
    async function assertMoving(){assert.match(await page.locator('.exercise').evaluate(el=>el.style.transform),/translate3d/);}
    await pause(350);
    assert.equal(await number(),'1');
    await drag([300,y],[84,y]);await pause(340);assert.equal(await number(),'2');
    await drag([91,(await at('.stem'))[1]],[300,(await at('.stem'))[1]]);await pause(340);
    assert.equal(await number(),'1');
    await click('[data-act=sheet]');await wait('#studyQuestionNumber');await pause(400);
    await page.fill('#studyQuestionNumber','99999');await click('[data-act=studyLocate]');
    assert((await page.innerText('#studyLocateStatus')).length>0);
    await page.fill('#studyQuestionNumber','18');await page.press('#studyQuestionNumber','Enter');await pause(410);
    assert.equal(await number(),'18');
    const last=(await at('.stem'))[1];await drag([308,last],[65,last]);await pause(370);
    assert.equal(await number(),'18','末题横滑不能结束练习');
    await back();await wait('.bank-overview');await pause(380);
    await drag([5,350],[140,349],true);await pause(360);
    assert.equal(await page.locator('.predicting').count(),0);
    await page.evaluate(()=>{window.tssReducedMotion=true;window.tssRefreshTheme();});
    assert.equal(await page.getAttribute('html','data-motion'),'off');
    await page.evaluate(()=>window.tssBackProgress(.87,0));
    assert.equal(await page.locator('.predicting').count(),0);
    await page.evaluate(()=>{window.tssReducedMotion=false;window.tssRefreshTheme();});
    await page.emulateMedia({reducedMotion:'reduce'});await wait('html[data-motion=off] .bank-overview');
    await page.emulateMedia({reducedMotion:'no-preference'});await wait('html[data-motion=on] .bank-overview');
    await tab('me');await click('[data-act=haptic]');
    const count=await page.evaluate(()=>feedback.length);assert(count>0);
    await tab('stats');assert.equal(await page.evaluate(()=>feedback.length),count);
    assert.deepEqual(errors,[]);
    console.log('拖动导航、图表、弹层回弹、滚动还原、切题手势、题号跳转、减少动画及关闭触感通过');
  }finally{await page.close();}
};
