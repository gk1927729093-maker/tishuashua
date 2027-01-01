// 仅访问临时回环服务。测试题库、语音桥和录音都来自本测试。
const {chromium}=require('playwright');
const assert=require('node:assert/strict'),path=require('node:path');
const {base,shots,seed,open,scores,options,api,choose,grade,memo,leave,show,next}=require('./study30_test.cjs');
const go=page=>`[data-act=goto][data-to^="${page}/"]`;
const act=name=>'[data-act='+name+']';
const passage='The workshop opened in July. Mira planted roses in the courtyard. Forty students came to visit.';
async function bankFor(width){
  const row=(stem,knowledge='水的状态')=>({qtype:'single',chapter:'第一章',knowledge,stem,options:options(),answer:'A',explanation:'常温下水为液体。'});
  const text=i=>({...row(i===0?'What did Mira plant?':'When did the workshop open?','阅读细节'),qtype:'reading',passage,
    options:options(i===0?['Roses','Tea','Trees','Tulips']:['July','March','August','October']),
    explanation:i===0?'原文提到 “Mira planted roses in the courtyard.”':'The workshop opened in July.'});
  const rows=[row('常温下哪种是液体？'),row('1. 常温下哪种是液体？','水 的 状态'),row('哪一种液体可以结成冰？'),row('在海平面沸点为 100 ℃ 的是？'),
    row('有关水循环的说法正确的是？',''),row('关于水循环的特点，下列哪项正确？',''),text(0),text(1),
    ...Array.from({length:28},(_,i)=>row('编号 '+i+' 选出常温下的液体','拓展训练'))];
  const bank=await seed('期末综合练习 '+width,rows);
  for(const ans of ['B','B','C'])await api('practice/answer',{question_id:bank.ids[0],mode:'order',time_ms:12000,answer:ans});
  await api('review/'+bank.ids[3],{enabled:true});
  return bank;
}
async function plan(browser,width){
  const bank=await bankFor(width),id=bank.id,initial=await scores(bank);
  const queue=await api('banks/'+id+'/queue?timing=true');
  assert.equal(queue.by_type.single,12);assert.ok(queue.units.some(u=>u.length===2));
  const {p,loc,wait,tap,snap,done,gone,summary,events}=await open(browser,bank,width,width<360);
  await wait('.rev-tools');await snap('tools-'+width);
  await tap(go('forecast'));await wait('.pace-result');
  await loc('#paceMinutes').fill('1');await tap(act('paceRest'));
  await wait('.behind');await snap('forecast-'+width);
  await tap(act('paceSuggest'));await gone('.behind');
  await tap(act('paceSave'));await tap(act('confirm'));await wait('.ct-pace.coach-task');
  const config=await p.evaluate(()=>JSON.parse(localStorage.ts_season_courses));
  assert.ok(config[0].pace.off);assert.equal(config[0].id,id);
  await tap('.ct-pace.coach-task');await wait('#study .choice');await tap(leave);await wait('.coach-hero');
  await p.goto(base+'/#/season');await wait('[data-act=todayPlan]');
  await p.goto(base+'/#/revision/'+id);await wait('.topic-card');
  await snap('topics-'+width);
  await loc('#topicSearch').fill('水循环');assert.equal(await p.locator('.topic-card').count(),1);
  assert.match(await loc('.topic-card').innerText(),/原文提取 · 2 题/);
  await loc('#topicSearch').fill('水的状态');assert.equal(await p.locator('.topic-card').count(),1);
  assert.match(await loc('.topic-card').innerText(),/4 题/);
  await tap('.topic-card');await wait('.rev-rows');await tap(act('revCompare'));
  await wait('.rev-solution');assert.equal(await p.locator('.rev-solution').count(),2);
  await snap('compare-'+width);
  await p.keyboard.press('Escape');await gone('.rev-solution');
  await p.keyboard.press('Escape');await gone('.sheet');
  await p.reload();await wait('.topic-card');await loc('#topicSearch').fill('水的状态');
  await tap('.topic-card');await tap(act('revTransfer'));await tap(act('transferGo'));
  await wait(show);
  const assigned=events.filter(r=>r.s.endsWith('/start')).at(-1).question_ids;
  assert.deepEqual(new Set(assigned),new Set(bank.ids.slice(2,4)),'复测排除原题与同干');
  await tap(show);await tap(choose('B'));await tap(grade);await wait('.feedback.incorrect');
  assert.match(await loc('.feedback').innerText(),/还需巩固/);
  await tap(next);await tap(show);await tap(choose('A'));await tap(grade);await wait('.feedback.correct');await tap(next);
  await wait('.topic-card');assert.match(await loc('.topic-card').innerText(),/换题通过 1\/2/);
  assert.deepEqual(await summary(),{seen:0,pending:0,passed:0});
  await tap(go('lastpage'));await wait('.last-card');
  assert.equal(await p.locator('.last-card').count(),2);
  assert.match(await loc('.last-card').innerText(),/错 3 次/);
  assert.match(await loc('.last-card').innerText(),/误选 B 共 2 次/);
  await snap('last-'+width);await tap(act('revHide'));assert.equal(await loc('.rev-solution').isVisible(),false);
  await tap(act('revHide'));await wait('.rev-solution');
  assert.deepEqual(await scores(bank),initial);
  assert.equal(events.filter(r=>r.s.endsWith('/answer')).length,0);
  await done();console.log('推演、考点对照、同干排除、复测与最后一页通过',width);
  return bank;
}
async function shelf(browser){
  const bank=await seed('保留两组进度');
  const {p,tap,wait,loc,snap,done}=await open(browser,bank);
  const order='[data-act=start][data-mode=order]';
  await tap(order);await tap(choose('B'));await wait('.choice.chosen');
  await p.waitForTimeout(1100);
  await tap(leave);await wait(memo);
  await tap('[data-act=quick][data-mode=random]');await tap('[data-act=beginQuick]');await wait('#study .choice');
  await tap(choose('A'));await wait('.choice.chosen');await tap(leave);await wait(memo);
  await p.reload();await tap(act('studyShelf'));await wait('.shelf-entry');
  await snap('shelf');await tap('[data-act=shelfOpen][data-live="0"]');await wait('.choice.chosen');
  assert.equal(await loc('.choice.chosen').getAttribute('data-key'),'B');
  await tap(leave);await wait(memo);await tap(act('studyShelf'));
  await tap('[data-act=shelfOpen][data-live="0"]');await wait('.choice.chosen');
  assert.equal(await loc('.choice.chosen').getAttribute('data-key'),'A');
  await tap(leave);await wait(memo);await tap(memo);await wait('.memo-actions');
  await p.waitForTimeout(1100);await tap(leave);await wait(memo);
  const t=await p.evaluate(()=>Object.values(JSON.parse(localStorage.ts_practice_screen_time)).at(-1));
  assert.ok(t[0]>=1000&&t[1]>=1000&&!t[2]&&!t[3],JSON.stringify(t));
  await p.goto(base+'/#/stats');await wait('.time-summary');await tap(act('studyTimes'));await wait('.time-list');
  await snap('study-times');
  const quota=await p.evaluate(async id=>{
    const {commitLocal}=await import('/static/study-shelf.js'),{pref,state}=await import('/static/kit.js');
    const a='practice_shelf_'+id,b='practice_work_'+id;
    const original=[pref(a),pref(b)],native=Storage.prototype.setItem;
    let blocked=false;
    try{
      Storage.prototype.setItem=function(key,value){
        if(key.endsWith(b)&&!blocked){blocked=true;throw new Error('QuotaExceededError')}
        return native.call(this,key,value);
      };
      commitLocal([[a,'bad'],[b,'bad']]);
    }catch{}finally{Storage.prototype.setItem=native}
    const restored=[pref(a),pref(b)];const owner=state.profile;
    state.profile=781;
    const other=[pref(a),pref(b),pref('practice_screen_time')];state.profile=owner;
    return [blocked,JSON.stringify(original)===JSON.stringify(restored),other];
  },bank.id);
  assert.deepEqual(quota,[true,true,[null,null,null]]);
  await done();console.log('两组未提交草稿、存储失败回滚、学习计时和空间隔离通过');
}
function blankWav(){
  const wav=Buffer.alloc(44+16000);
  wav.write('RIFF');wav.writeUInt32LE(wav.length-8,4);wav.write('WAVEfmt ',8);wav.writeUInt32LE(16,16);
  wav.writeUInt16LE(1,20);wav.writeUInt16LE(1,22);wav.writeUInt32LE(8000,24);wav.writeUInt32LE(16000,28);
  wav.writeUInt16LE(2,32);wav.writeUInt16LE(16,34);wav.write('data',36);wav.writeUInt32LE(16000,40);
  return {name:'silent.wav',mimeType:'audio/wav',buffer:wav};
}
async function english(browser,bank,width){
  const initial=await scores(bank);
  const {p,tap,wait,loc,done,snap,gone}=await open(browser,bank,width,width===320);
  await tap(go('englishlab'));await tap(act('engOpen'));await wait('.eng-line');
  assert.match(await loc('.eng-hint').innerText(),/直接引用/);
  await tap(act('engMark'));await wait('.eng-token');
  await p.locator('.eng-token').filter({hasText:'roses'}).tap();await loc('#wordNote').fill('玫瑰');
  await tap(act('engSaveWord'));await wait('.eng-token.saved');
  await snap('evidence-'+width);await tap(act('engPlay'));
  assert.equal(await p.evaluate(()=>window.bridge.texts[0]),'Mira planted roses in the courtyard.');
  await tap(act('engNext'));assert.ok(await p.evaluate(()=>window.bridge.stops>0));await tap(act('engPrev'));
  await tap(act('engMode'));await gone('.eng-line');
  await loc('#engDraft').fill('Mira planted in the courtyard');await tap(act('engCheck'));
  assert.match(await loc('.eng-diff').innerText(),/漏写 roses/);
  await snap('dictate-'+width);
  await loc('#engDraft').fill('mira planted roses in the COURTYARD');await tap(act('engCheck'));
  await wait('.eng-diff.ok');await tap(act('engMode'));
  await p.evaluate(()=>{window.TssUI.studySpeechAvailable=()=>false});
  await tap(act('engPlay'));await wait('.eng-source[open]');
  await p.locator('input.eng-file').setInputFiles(blankWav());await wait('.eng-clip:not([hidden])');
  await loc('.clip-end').fill('0.42');await loc('.clip-end').blur();await tap(act('engReplay'));
  await p.waitForFunction(()=>{const audio=document.querySelector('.eng-clip audio');return audio.paused&&audio.currentTime>=.40&&audio.currentTime<.85});
  await p.keyboard.press('Escape');await gone('.sheet');
  await tap(act('engBook'));await wait('.eng-words article');
  assert.match(await loc('.eng-words').innerText(),/玫瑰/);await tap(act('engKnown'));await tap(act('engWordTest'));
  await loc('#engDraft').fill('roses');await tap(act('engCheck'));await wait('.eng-diff.ok');
  await p.keyboard.press('Escape');await gone('.eng-stage');await p.keyboard.press('Escape');await gone('.sheet');
  await p.reload();await tap(act('engOpen'));await wait('.eng-hint');
  assert.match(await loc('.eng-hint').innerText(),/你标记/);
  assert.deepEqual(await scores(bank),initial);
  await done();console.log('英语原句、单词、生词听写、漏词、离线语音桥和本地录音区间通过',width);
}
async function main(){
  const browser=await chromium.launch({executablePath:process.env.TSS_BROWSER,headless:true,
    args:['--disable-background-networking','--disable-component-update','--disable-sync',
      '--proxy-server=http://127.0.0.1:1','--proxy-bypass-list=127.0.0.1',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
  try{
    for(const width of [390,320]){
      const bank=await plan(browser,width);
      await english(browser,bank,width);
    }
    await shelf(browser);
  }catch(e){
    for(const c of browser.contexts())for(const p of c.pages()){
      console.error(p.url(),(await p.locator('body').innerText()).slice(-660));
      if(shots)await p.screenshot({path:path.join(shots,'error.png')});
    }
    throw e;
  }finally{await browser.close()}
}
main().catch(e=>{console.error(e);process.exitCode=1});
