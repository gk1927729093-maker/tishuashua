// 仅由 features060_test.py 在隔离服务器上运行。演示账号均为合成数据。
const {chromium}=require('playwright');
const assert=require('node:assert/strict'),path=require('node:path'),fs=require('node:fs');
const [station,first,second,bank,manifest]=process.argv.slice(2);
const bases=[station,first,second];
if(bases.some(url=>!/^http:\/\/127\.0\.0\.1:\d+$/.test(url))||!path.basename(path.dirname(manifest)).startsWith('tss060-'))throw Error('需要隔离环境');
const errors=[];
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function smoke(browser){
  const p=await browser.newPage({viewport:{width:390,height:844},isMobile:true,hasTouch:true,locale:'zh-CN',deviceScaleFactor:2});
  p.setDefaultTimeout(8400);
  p.on('pageerror',e=>errors.push(e.message));
  p.on('request',r=>{if(!bases.includes(new URL(r.url()).origin))errors.push('非测试地址');});
  const click=sel=>p.locator(sel).filter({visible:true}).first().click();
  const act=name=>click(`[data-act="${name}"]`);
  const wait=s=>p.locator(s).first().waitFor({state:'visible'});
  async function view(base,route,el){
    await p.goto(base+'/#/'+route,{waitUntil:'domcontentloaded'});
    await wait('body[data-page="'+route.split('/')[0]+'"] #view:not([inert]) '+el);
  }
  async function shot(name,fullPage=false){
    await p.waitForSelector('#toast.show',{state:'detached'});
    await p.evaluate(()=>document.fonts.ready);
    // 背景构建可能拖慢帧率，等本次转场真正结束后再测布局，不用固定延时猜测。
    await p.evaluate(async()=>{
      await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
      const running=document.getAnimations().filter(a=>a.playState==='running'&&a.effect?.getComputedTiming().endTime<2000);
      await Promise.all(running.map(a=>a.finished.catch(()=>{})));
      await new Promise(r=>requestAnimationFrame(r));
    });
    const dims=await p.evaluate(()=>[innerWidth,document.documentElement.scrollWidth,
      ...Array.from(document.querySelectorAll('.sheet,.quick-row,#view')).map(n=>[n.id||n.className,n.scrollWidth,n.clientWidth])]);
    assert(dims[0]===dims[1] && dims[0]===p.viewportSize().width && dims.slice(2).every(([,w,c])=>w<=c+1),name+' 页面溢出 '+JSON.stringify(dims));
    assert(await p.evaluate(()=>!document.querySelector('.issued-code')&&[...document.querySelectorAll('[data-password],#cloudInvite')].every(x=>!x.value)));
    if(process.env.TSS_CAPTURE_DIR)await p.screenshot({path:path.join(process.env.TSS_CAPTURE_DIR,name+'.png'),animations:'disabled',fullPage});
  }
  async function jump(n){
    await act('sheet');await wait('#studyQuestionNumber');await p.fill('#studyQuestionNumber',String(n));
    await act('studyLocate');await p.waitForFunction(number=>document.querySelector('.study-progress b')?.textContent===number,String(n));
  }
  const bankView=()=>view(first,'bank/'+bank,'[data-mode=memorize]');
  try{
    await view(station,'admin','[data-to=members]');await click('[data-to=members]');
    await wait('.member-row');await shot('members');
    await p.fill('#memberSearch','林间');await p.waitForFunction(()=>document.querySelectorAll('.member-row').length===1);
    await act('memberDetail');await wait('.member-detail');
    assert.match(await p.innerText('.member-detail'),/50%/);
    assert.doesNotMatch(await p.innerText('.member-detail'),/个人备注/);await shot('member-detail');
    await act('issuedBy');await wait('.invite-row');await shot('invitations');
    await p.selectOption('#memberFilter','used');
    await p.waitForFunction(()=>document.querySelectorAll('.invite-row').length===1);
    assert.match(await p.innerText('.invite-row'),/青禾/);
    await view(first,'admin','.admin-help');
    assert.equal(await p.locator('[data-to=members]').count(),0);
    console.log('站主入口、成员详情、邀请人范围和状态过滤、管理员入口隔离通过。');

    await view(first,'import','[data-act=englishDemo]');await act('englishDemo');await wait('body[data-page=preview] .fixed');
    await shot('english-preview');
    await bankView();await shot('english-bank');
    await act('addQuestion');await p.selectOption('#editType','word_bank');await wait('#editWords');
    assert.equal(await p.locator('#editOptions').isVisible(),false);
    await p.selectOption('#editType','reading');await wait('#editPassage');await act('dismiss');
    await click('[data-mode=memorize]');await wait('.reciting');
    assert.equal(await p.locator('[data-act=grade]').count(),0);
    await jump(1);await wait('.article-view .article-body');await wait('.reciting .choice.right');
    await shot('recite');
    await act('recall');assert.equal(await p.locator('.feedback,.choice.right').count(),0);
    assert.equal(await p.locator('.choice:enabled').count(),0);
    await act('recall');await wait('.feedback');
    await act('reading');await act('recallFirst');await act('dismiss');
    await wait('[data-act=recall][aria-expanded=false]');await act('reading');await act('recallFirst');await act('dismiss');await wait('.feedback');
    await act('fullPassage');await wait('.article-body.complete');await act('dismiss');
    await act('foldPassage');assert.equal(await p.locator('#articleText').isVisible(),false);
    await click('[data-act=move][data-by="1"]');
    assert.equal(await p.locator('#articleText').isVisible(),false);
    await act('foldPassage');await wait('#articleText');
    await act('leaveStudy');await wait('body[data-page=bank] .quick-row');
    await click('[data-mode=memorize]');await wait('.reciting');
    assert.equal(await p.innerText('.study-progress b'),'2');
    await act('leaveStudy');await wait('body[data-page=bank] .quick-row');
    await click('.quick-row [data-mode=order]');await wait('.study-progress');
    await jump(1);await wait('.article-view');await shot('reading');
    await jump(4);await wait('.word-hole.next');
    assert(await p.locator('[data-act=grade]').isDisabled());
    const choose=k=>click('.word-chip[data-key='+k+']');
    await choose('A');await choose('A');await choose('D');await choose('B');
    assert.equal(await p.locator('.word-chip.used').count(),2);
    await act('leaveStudy');await wait('[data-act=resumePractice]');await act('resumePractice');await wait('.word-hole.next');
    assert.equal(await p.locator('.word-chip.used').count(),2);
    await shot('word-bank');
    await choose('A');await click('.word-hole[data-index="0"]');await act('eraseGap');await choose('D');await act('grade');await wait('.feedback.correct');
    await jump(6);await wait('.article-body mark');await shot('cloze');
    await act('leaveStudy');await wait('[data-act=scope]');
    await act('scope');await p.selectOption('#scopeMode','memorize');await p.selectOption('#scopeReview','star');await act('startScope');
    await wait('.reciting');assert.match(await p.innerText('.study-progress button:first-child'),/1\s*\/\s*1/);
    await act('leaveStudy');
    await view(first,'wrong','[data-review=wrong]');await click('[data-review=wrong]');await wait('.reciting');
    await act('leaveStudy');
    console.log('英语示例预检、题目编辑、材料折叠、背题遮盖与恢复、选词撤回、草稿恢复、完形定位通过。');

    await view(station,'plaza','.plaza-card');
    await p.locator('#plazaSearch').dispatchEvent('compositionstart');
    await p.fill('#plazaSearch','英');await pause(430);
    await p.locator('#plazaSearch').dispatchEvent('compositionend');
    await p.fill('#plazaSearch','近代史');await pause(40);await p.fill('#plazaSearch','中国 纲要');
    await wait('.plaza-card:has-text("中国近现代史")');
    await p.waitForFunction(()=>document.querySelectorAll('.plaza-card').length===1);
    await shot('search');
    await p.fill('#plazaSearch','１８３４');await click('#plazaSubmit');await wait('.plaza-card');
    await act('clearPlaza');await p.waitForFunction(()=>document.querySelectorAll('.plaza-card').length===2);
    console.log('中文输入法、快速换词、全角数字、清空重搜通过。');

    await view(station,'me','[data-act=checkUpdate]');await act('checkUpdate');await wait('.release-log');
    assert.match(await p.innerText('.release-card'),/最新版本/);await shot('up-to-date');
    await act('toggleUpdates');assert.equal(await p.getAttribute('[data-act=toggleUpdates]','aria-checked'),'false');
    await act('toggleUpdates');await act('dismiss');
    await view(station,'home','.quick-row');await shot('new-home');
    await click('[data-mode=memorize]');await wait('.reciting');
    await shot('recite-regular');
    const release=JSON.parse(fs.readFileSync(manifest,'utf8'));const startVersion=release.version.split('.').map(Number);
    const newer=n=>[startVersion[0],startVersion[1],startVersion[2]+n].join('.');
    release.code++;release.version=newer(1);
    fs.writeFileSync(manifest+'.writing',JSON.stringify(release));fs.renameSync(manifest+'.writing',manifest);
    await pause(7200);assert.equal(await p.locator('#releaseNotice').count(),0);
    await act('leaveStudy');await wait('body[data-page=bank] .quick-row');
    await view(station,'home','.quick-row');await p.waitForSelector('#releaseNotice',{timeout:15000});
    await shot('demo-alert');
    release.code++;release.version=newer(2);
    fs.writeFileSync(manifest+'.writing',JSON.stringify(release));fs.renameSync(manifest+'.writing',manifest);
    await p.waitForSelector(`#releaseNotice[data-code="${release.code}"]`,{timeout:16000});
    assert.ok((await p.innerText('#releaseNotice')).includes(release.version));
    await click('#releaseNotice [data-act=checkUpdate]');await wait('.release-sheet a');
    assert.match(await p.getAttribute('.release-sheet a','href'),new RegExp(`/releases/${release.code}/android[.]apk$`));
    await shot('demo-update');
    await act('dismiss');await pause(300);assert.equal(await p.locator('#releaseNotice').count(),0);
    console.log('手动检查更新、版本提醒开关、刷题中避免打扰、发布新版本后的下载链接与去重通过。');
    for(const [width,height] of [[320,640],[360,780],[412,915],[820,1120]]){
      await p.setViewportSize({width,height});
      await bankView();await shot('quick-'+width);
      await click('.quick-row [data-mode=order]');await wait('.study-progress');await jump(4);await shot('gap-'+width);
      await view(station,'members','.member-row');await shot('owner-'+width);
    }
    await p.setViewportSize({width:390,height:844});
    await p.emulateMedia({colorScheme:'dark'});
    await view(station,'members','.member-row');await shot('member-dark');
    await bankView();await click('.quick-row [data-mode=order]');await wait('.study-progress');await jump(4);
    await choose('D');await choose('B');await shot('word-dark');
    assert.deepEqual(errors,[]);
    console.log('320、360、390、412 和 820 像素视口无横向溢出，无未捕获的脚本错误。');
  }catch(e){
    console.error('失败位置',new URL(p.url()).hash,errors);
    if(process.env.TSS_CAPTURE_DIR&&!(await p.locator('.issued-code,[data-password],#cloudInvite').count()))await p.screenshot({path:path.join(process.env.TSS_CAPTURE_DIR,'features-error.png')});
    throw e;
  }
}
(async()=>{const browser=await chromium.launch({executablePath:process.env.TSS_BROWSER||undefined,headless:true,args:['--disable-background-networking']});
try{await smoke(browser);}finally{await browser.close();}})().catch(e=>{console.error(e.message);process.exitCode=1;});
