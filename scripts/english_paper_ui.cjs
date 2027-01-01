// 验证实际内置网页。仅使用临时本机库，禁用网络更新和第三方请求。
const {chromium}=require('playwright'),fs=require('fs'),path=require('path'),assert=require('node:assert/strict');
const [origin,file,index]=process.argv.slice(2);
if(!/^http:\/\/127\.0\.0\.1:\d+$/.test(origin)) throw Error('非隔离服务');
const folder=process.env.TSS_CAPTURE_DIR;
if(folder)fs.mkdirSync(folder,{recursive:true});
function localTone(){
  const samples=48000,b=Buffer.alloc(44+samples*2);
  b.write('RIFF');b.writeUInt32LE(b.length-8,4);b.write('WAVEfmt ',8);b.writeUInt32LE(16,16);
  b.writeUInt16LE(1,20);b.writeUInt16LE(1,22);b.writeUInt32LE(8000,24);b.writeUInt32LE(16000,28);
  b.writeUInt16LE(2,32);b.writeUInt16LE(16,34);b.write('data',36);b.writeUInt32LE(samples*2,40);
  return b;
}
(async()=>{
const browser=await chromium.launch({headless:true,executablePath:process.env.TSS_BROWSER||undefined,args:['--no-first-run','--disable-background-networking']});
const p=await browser.newPage({viewport:{width:390,height:844},isMobile:true,hasTouch:true,deviceScaleFactor:2,locale:'zh-CN'});
p.setDefaultTimeout(6800);
const errors=[];
p.on('pageerror',e=>errors.push(e.message));
await p.route('**/*',r=>{
  const u=r.request().url();
  if(!u.startsWith(origin+'/')&&!u.startsWith('blob:')&&!u.startsWith('data:')){errors.push('外部请求');return r.abort();}
  if(u.startsWith(origin+'/api/announcements'))return r.fulfill({json:{items:[],more:false}});
  if(/^\/api\/update(?:\?|$)/.test(u.slice(origin.length)))return r.fulfill({json:{quiet:true,retry:240}});
  if(u.startsWith(origin+'/api/cloud/')&&!/\/(profile|status|config)$/.test(u)){errors.push('云端读写');return r.abort();}
  return r.continue();
});
await p.addInitScript(()=>localStorage.setItem('ts_updateAlerts','off'));
const wait=s=>p.locator(s).filter({visible:true}).first().waitFor({state:'visible'});
const click=s=>p.locator(s).filter({visible:true}).first().click();
const act=name=>click('[data-act="'+name+'"]');
const settle=async ()=>{
  await p.evaluate(async ()=>{
    await document.fonts.ready;
    const visible=document.getAnimations().filter(a=>a.playState==='running'&&a.effect?.getComputedTiming().endTime<1500);
    await Promise.all(visible.map(a=>a.finished.catch(()=>{})));
    await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
  });
};
async function snap(name){
  await settle();
  const size=await p.evaluate(()=>[innerWidth,document.documentElement.scrollWidth,document.querySelector('.sheet-body')?.scrollWidth||0]);
  assert(size[0]+1>=size[1]&&size[0]+1>=size[2],name+' 宽度 '+size);
  if(folder)await p.screenshot({path:path.join(folder,`paper-${index}-${name}.png`)});
}
const visit=async(route,sel)=>{await p.goto(origin+'/#/'+route,{waitUntil:'domcontentloaded'});await wait('body[data-page="'+route.split('/')[0]+'"] #view:not([inert]) '+sel)};
async function jump(n){
  await act('sheet');await wait('#studyQuestionNumber');
  await click('.cell[data-index="'+(n-1)+'"]');await p.waitForFunction(n=>document.querySelector('.study-progress b')?.textContent===n,String(n));
  await settle();
}
try{
  await visit('import','.import-tabs');
  await click('[data-act=importTab][data-value=file]');
  await p.setInputFiles('#sourceFile',file);
  await wait('body[data-page=preview] .preview-q');
  assert.equal(await p.locator('.preview-q').count(),30);
  if(+index){
    const card=p.locator('.preview-q').nth(10);
    assert.equal(await card.locator('.preview-passage').count(),1);
    assert(!(await card.locator('h3').innerText()).includes('【问题】'));
    await card.locator('summary').click();
    assert.match(await card.locator('.preview-passage p').innerText(),/26/);
    await card.locator('summary').click();
    await p.evaluate(()=>window.scrollTo(0,0));
  }
  await snap('import');
  await act('chooseTarget');await p.fill('#newName','英语期末模拟卷');await act('commit');
  await wait('.receipt:has-text("导入完成")');
  const target=await p.getAttribute('body[data-page=result] [data-to^="bank/"]','data-to')||'';
  assert(/^bank\/\d+$/.test(target));await click('body[data-page=result] [data-to^="bank/"]');await wait('.quick-row');
  await snap('overview');
  await click('.quick-row [data-mode=order]');
  await wait('.listening-pick');await snap('hearing');
  await p.setInputFiles('.listening-file',{name:'本地练习录音.wav',mimeType:'audio/wav',buffer:localTone()});
  await wait('.listening-play:enabled');await click('.listening-play');await p.waitForTimeout(470);
  await p.waitForSelector('.listening-play[aria-label*="暂停"]');
  await jump(2);await wait('.listening-play[aria-label*="暂停"]');await click('.listening-play');await snap('audio');
  const seek=seconds=>p.locator('.listening-seek').evaluate((s,n)=>{s.value=n;s.dispatchEvent(new Event('input'));},seconds);
  await seek(1);await click('[data-clip=a]');await seek(2.2);await click('[data-clip=b]');
  await p.selectOption('.listening-rate','1.5');await click('[data-clip=loop]');await p.waitForTimeout(1230);
  assert(+await p.inputValue('.listening-seek')<2.6);
  await click('.listening-play');await jump(3);await wait('[data-clip=loop]:disabled');
  await jump(2);await wait('[data-clip=loop]:enabled');assert.equal(await p.inputValue('.listening-rate'),'1.5');
  assert.equal(+await p.inputValue('.listening-seek'),1);
  await click('[data-clip=clear]');await wait('[data-clip=loop]:disabled');await jump(11);
  assert.equal(await p.locator('.word-chip').count(),15);assert.match(await p.innerText('.item-source'),/26/);
  if(+index)assert.match(await p.innerText('.article-body mark'),/26/);
  await click('.word-chip[data-key=J]');await snap('word');
  await jump(12);assert.equal(await p.locator('.word-chip.in-set[data-key=J]').count(),1);
  if(+index){
    await jump(20);
    assert(await p.locator('#articleText mark').evaluate(el=>{
      const a=el.parentElement.getBoundingClientRect(),m=el.getBoundingClientRect();
      return m.top>=a.top-1&&m.bottom<=a.bottom+1;
    }),'当前空应出现在材料可见范围内');
  }
  await jump(21);
  if(+index){
    await wait('.article-view');await snap('reading');await act('fullPassage');await wait('.article-body.complete');await act('dismiss');
  }else await wait('.material-tip');
  await jump(31);
  const sample='My version; I kept the comma, too.\nA second sentence.';
  await p.fill('.draft-translation textarea',sample);await jump(30);await jump(31);
  assert.equal(await p.inputValue('.draft-translation textarea'),sample);
  await snap('translation');await act('grade');await wait('.translation-compare');
  await snap('compare');await act('dismiss');await wait('[data-act=grade]:enabled');await act('grade');await act('reviewYes');
  await wait('.feedback.correct');assert.equal(await p.inputValue('.draft-translation textarea'),sample);
  await act('leaveStudy');await wait('body[data-page=bank] .quick-row');
  console.log('浏览器导入、听力续播、15 词选项、原文与译文草稿、自评通过。');
  await click('.quick-row [data-mode=exam]');await wait('#paperOptions .paper-mode button');
  await click('.paper-mode button:nth-child(2)');await wait('#part_reading');
  assert.equal(await p.locator('#part_reading option').count(),2);
  await p.selectOption('#part_reading',{index:1});await snap('setup');
  const chosen=await p.inputValue('#part_reading');
  await act('beginQuick');await wait('body[data-page=exam] .listening-pick');
  assert.match(await p.innerText('.study-progress'),/26/);
  assert.equal(await p.locator('[data-act=subjectLab],.answer-row,.post-study').count(),0);
  await jump(11);await click('.word-chip[data-key=J]');await jump(12);await click('.word-chip[data-key=J]');
  assert.equal(await p.locator('.word-chip.used').count(),0);
  await click('.word-chip[data-key=N]');
  await jump(21);assert((await p.innerText('.exercise .tags')).includes(chosen));
  await jump(26);await p.fill('.draft-translation textarea',sample);
  await act('turnIn');await act('confirm');
  await wait('body[data-page=report] .translation-result');
  assert.equal(await p.locator('.translation-compare').count(),1);
  assert((await p.innerText('.translation-compare')).includes(sample));
  await snap('pending');await p.selectOption('.translation-result select','12');await act('saveMark');await act('confirm');
  await wait('.translation-result .between>b');assert.equal(await p.innerText('.translation-result .between>b'),'12 / 15');
  await snap('report');
  await visit(target,'.quick-row');await click('.quick-row [data-mode=memorize]');await wait('.reciting');
  await jump(31);
  assert.equal(await p.locator('.draft-translation,.reciting .choice,[data-act=grade]').count(),0);
  await act('recall');assert.equal(await p.locator('.feedback').count(),0);await act('recall');await wait('.feedback');
  await jump(11);
  for(const w of [320,360,412,820]){await p.setViewportSize({width:w,height:w>600?1050:760});await snap('narrow'+w);}
  assert.deepEqual(errors,[]);
  console.log('浏览器正卷选篇、词库去重、交卷和自评、背题及 5 种屏宽通过。');
} catch (e) {
  if(folder)await p.screenshot({path:path.join(folder,'paper-error.png')});
  console.error('页面',await p.evaluate(()=>location.hash),'脚本错误',errors);
  throw e;
} finally {await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
