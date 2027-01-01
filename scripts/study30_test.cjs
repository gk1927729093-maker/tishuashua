// 由 study30_test.py 启动的独立回环服务。所有题目、语音和系统事件均来自本测试。
const {chromium}=require('playwright');
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const [base,shots]=process.argv.slice(2);
assert.match(base,/^http:\/\/127\.0\.0\.1:\d+$/);
if(shots)fs.mkdirSync(shots,{recursive:true});
const source=process.env.TSS_SOURCE==='1',root=path.resolve(__dirname,'../static');
const next='[data-act=move][data-by="1"]',leave='[data-act=leaveStudy]',grade='[data-act=grade]';
const memo='[data-act=quick][data-mode=memorize]',later='[data-act=memoLater]',queue='.memo-actions [data-act=memoQueue]';
const run='.memo-queue [data-act=memoRetest]:enabled',show='[data-act=showOptions]',read='[data-act=reading]';
const speak='[data-act=speakStudy]',timer='[data-act=memoPace]',toggle='[data-act=toggleMemoPace]';
const focus='[data-act=studyFocus]',card='.study-progress [data-act=sheet]';
const choose=k=>`#study .choice[data-key="${k}"]`;
const letters=['A','B','C','D'];
const options=(texts=['水','石英','铁','氧气'])=>texts.map((text,i)=>({text,key:letters[i]}));
const standard=i=>({qtype:'single',chapter:'基础知识',stem:`练习题 ${i+1}，下列物质在常温常压下呈液态的是？`,
  options:options(),answer:'A',explanation:'常温常压下纯水为液体。'});
const ordinary=()=>[standard(0),{...standard(1),qtype:'multiple',stem:'下列属于金属的是？',
  options:options(['铝','玻璃','金','橡胶']),answer:'A,C'},{
  ...standard(2),stem:'水的常见状态有哪些？',options:options(['固态','液态','气态','以上全部']),answer:'D'}];
async function api(url,data){
  const opts=data?{method:'POST',body:JSON.stringify(data),headers:{'content-type':'application/json'}}:{};
  const res=await fetch(base+'/api/'+url,{...opts,redirect:'error'});
  assert.ok(res.ok,url+' '+res.status+' '+(!res.ok?await res.text():''));
  return res.json();
}
async function seed(name,rows=ordinary()){
  const d=await api('import/commit-rows',{source_type:'text',bank_name:name,rows});
  assert.equal(d.inserted,rows.length,JSON.stringify(d).slice(0,300));
  return {id:d.bank_id,ids:d.report.inserted_ids};
}
async function scores(bank){
  const {stats}=await api('banks/'+bank.id);
  return {stats,history:await Promise.all(bank.ids.map(id=>api('review/'+id)))};
}
async function open(browser,bank,width=390,dark=false){
  const p=await browser.newPage({isMobile:true,hasTouch:true,locale:'zh-CN',viewport:{width,height:width===320?648:844},
    serviceWorkers:'block',colorScheme:dark?'dark':'light',reducedMotion:'reduce'});
  p.setDefaultTimeout(5200);
  const events=[],errors=[];
  p.on('pageerror',e=>{console.error(e.stack);errors.push(e.message);});
  await p.route('**/*',route=>{
    const req=route.request(),url=new URL(req.url()),s=url.pathname;
    if(url.origin!==base)return route.abort();
    if(/^\/api\/(announcements|update)(\/|$)/.test(s))return route.fulfill({json:{quiet:true,retry:240}});
    if(/^\/api\/(practice\/(check|start|answer)|exam\/\d+\/(answer|submit))$/.test(s))
      events.push({s,...req.postDataJSON()});
    if(source&&(s==='/'||/^\/static\/[\w-]+\.(js|css)$/.test(s))){
      const file=path.join(root,s==='/'?'index.html':path.basename(s));
      if(fs.existsSync(file))return route.fulfill({path:file});
    }
    return route.continue();
  });
  await p.addInitScript(()=>{
    localStorage.setItem('ts_updateAlerts','off');
    window.bridge={texts:[],stops:0,haptics:[],focus:[]};
    window.TssUI={appearance(){},studySpeechAvailable(){return true;},
      speakStudy(text){window.bridge.texts.push(text);return true;},
      stopStudySpeech(){window.bridge.stops++;},haptic(k){window.bridge.haptics.push(k);},
      studyFocus(v){window.bridge.focus.push(v);}};
  });
  const loc=s=>p.locator(s).first(),tap=s=>loc(s).tap(),wait=s=>loc(s).waitFor();
  const gone=s=>loc(s).waitFor({state:'detached'}),absent=async s=>assert.equal(await p.locator(s).count(),0,s);
  const number=n=>p.waitForFunction(n=>Number(document.querySelector('.study-progress b')?.textContent)===n,n);
  const dismiss=async()=>{await tap('.sheet-head [data-act=dismiss]');await gone('.sheet');};
  const summary=()=>p.evaluate(async id=>(await import('/static/memo-review.js')).memoSummary(id),bank.id);
  const snap=async(name,controls=[])=>{
    const sizes=await p.evaluate(()=>[document.documentElement.scrollWidth,innerWidth]);
    assert.ok(sizes[0]<=sizes[1]+1,name+' 横向溢出 '+sizes);
    for(const sel of controls){
      const shown=await loc(sel).evaluate(el=>{
        const r=el.getBoundingClientRect();
        return r.width>0&&r.height>0&&r.left>=-1&&r.right<=innerWidth+1&&
          el.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));
      });
      assert.ok(shown,name+' 控件被遮挡或越界 '+sel);
    }
    if(shots)await p.screenshot({path:path.join(shots,name+'.png'),animations:'disabled'});
  };
  const done=async()=>{assert.deepEqual(errors,[]);await p.close();};
  await p.goto(base+'/#/bank/'+bank.id);await wait(memo);
  return {p,loc,tap,wait,gone,absent,number,dismiss,summary,snap,done,events};
}
async function retest(browser){
  const bank=await seed('背题复测'),initial=await scores(bank);
  const {p,loc,tap,wait,gone,absent,number,dismiss,summary,snap,done,events}=await open(browser,bank);
  const draft=()=>p.evaluate(()=>Object.fromEntries(Object.entries(localStorage).filter(([k])=>
    /^ts_practice_(input|work|deck)_\d+$/.test(k))));
  await tap('[data-act=start][data-mode=order]');await tap(choose('B'));await tap(leave);await wait(memo);
  const before=await draft();assert.ok(JSON.stringify(before).includes('B'));
  await tap(memo);await wait(later);await number(1);
  assert.deepEqual(await summary(),{seen:1,pending:0,passed:0});
  await tap(queue);await wait('[data-memo-tab=pending]');assert.ok(await loc('[data-act=memoRetest]').isDisabled());await dismiss();
  await tap(later);await tap(later);await tap(later);
  await tap(next);await number(2);await tap(later);
  assert.deepEqual(await summary(),{seen:0,pending:2,passed:0});
  assert.deepEqual(await p.evaluate(async()=>(await import('/static/memo-review.js')).memoSummary(0,new Set())),
    {seen:0,pending:0,passed:0});
  await tap(queue);await wait(run);await snap('queue',[run,'.memo-line button']);
  await tap(`[data-memo-id="${bank.ids[0]}"]`);await wait('.memo-undo button');
  assert.deepEqual(await summary(),{seen:1,pending:1,passed:0});
  await tap('.memo-undo button');await wait(run);await dismiss();await tap(leave);await wait(memo);
  await p.reload();await wait(memo);
  assert.deepEqual(await summary(),{seen:0,pending:2,passed:0});
  const other=await p.evaluate(async()=>{
    const {state}=await import('/static/kit.js'),mod=await import('/static/memo-review.js');
    const old=state.profile;
    try{state.profile=719;return [mod.memoSummary(),mod.getMemoPending(),mod.getMemoPassed()];}
    finally{state.profile=old;}
  });
  assert.deepEqual(other,[{seen:0,pending:0,passed:0},[],[]]);
  await tap(memo);await wait(queue);await tap(queue);await tap(run);await wait(show);await number(1);
  await absent('#study .choice,#study .feedback,[data-act=memoPace]');
  await snap('retest',[show,leave]);
  await tap(show);await tap(choose('A'));await tap(grade);await wait('.feedback.correct');
  assert.deepEqual(await summary(),{seen:0,pending:1,passed:1});
  await tap(next);await number(2);await tap(show);await tap(choose('B'));await tap(grade);
  await wait('.feedback.incorrect');await absent('[data-act=reason]');await tap(next);await wait(run);
  assert.deepEqual(await summary(),{seen:0,pending:1,passed:1});
  await tap('[data-memo-tab=passed]');await wait(`[data-memo-id="${bank.ids[0]}"]`);
  await tap('.memo-line button');await tap('.memo-undo button');
  assert.deepEqual(await summary(),{seen:0,pending:1,passed:1});await dismiss();
  await p.evaluate(async ({id,ids})=>(await import('/static/memo-review.js')).startMemoReview(id,[ids[2],ids[2]],{spot:true}),bank);
  await wait(show);await tap(leave);await wait(memo);
  assert.deepEqual(await summary(),{seen:0,pending:1,passed:1},'跳过抽查不能误记');
  assert.deepEqual(events.filter(e=>e.s.endsWith('/check')).map(e=>e.answer),['A','B']);
  assert.deepEqual(events.filter(e=>e.s.endsWith('/answer')),[]);
  assert.deepEqual(await draft(),before,'复测覆盖了原练习草稿');
  assert.deepEqual(await scores(bank),initial,'背题及复测改动了答题记录');
  await done();console.log('背题记录、隔离、撤销、复测、原草稿及计分通过');
}
async function written(browser){
  const bank=await seed('主观题与填空',[
    {qtype:'translation',stem:'请译成英文。她喜欢读书。',answer:'She likes reading.',options:[]},
    {qtype:'fill',stem:'水在标准气压下的冰点为____摄氏度。',answer:'0',options:[]},
    {qtype:'word_bank',stem:'She ____ to school by bus.',answer:'B',options:options(['go','goes','going','gone'])},
    {qtype:'judge',stem:'水可以结冰。',answer:'对',options:[]}
  ]);
  const before=await scores(bank);
  const {p,loc,tap,wait,gone,absent,number,dismiss,summary,done,events}=await open(browser,bank);
  await tap(memo);await tap(later);await tap(card);await tap('[data-act=jump][data-index="3"]');await number(4);
  await tap('[data-act=move][data-by="-1"]');await number(3);
  assert.deepEqual(await summary(),{pending:1,seen:2,passed:0},'先跳到末尾再回头看不能漏记');
  await tap(later);await tap('[data-act=move][data-by="-1"]');await tap(later);
  await tap(card);await tap('.memo-map');await wait(run);await absent('.study-sheet');await tap(run);
  const text='.draft-translation textarea';
  await wait(text);await absent('.feedback');await loc(text).fill('She likes reading.');await tap(focus);
  assert.equal(await loc(text).inputValue(),'She likes reading.');
  await tap(grade);await wait('.translation-compare');
  assert.equal(await loc('.sample-text').innerText(),'She likes reading.');await dismiss();
  assert.deepEqual(await summary(),{pending:3,seen:1,passed:0},'取消自评时不能标为通过');
  await tap(grade);await tap('[data-act=reviewYes]');await gone('.translation-compare');await wait('.feedback.correct');
  await tap(next);await number(2);await loc('input.blank').fill('0');await tap(grade);await wait('.feedback.correct');
  await tap(next);await number(3);await wait(show);await absent('.word-chip');await tap(show);
  await tap('.word-chip[data-key=B]');await tap(grade);await wait('.feedback.correct');
  await tap(next);await wait(memo);assert.deepEqual(await summary(),{pending:0,seen:1,passed:3});
  await p.evaluate(async({id,ids})=>(await import('/static/memo-review.js')).startMemoReview(id,[ids[0]],{spot:true}),bank);
  await loc(text).fill('wrong');await tap(grade);await tap('[data-act=reviewNo]');await wait('.feedback.incorrect');
  await tap(next);await wait(run);assert.deepEqual(await summary(),{pending:1,seen:1,passed:2});
  assert.deepEqual(events.filter(e=>e.s.endsWith('/answer')),[]);assert.deepEqual(await scores(bank),before);
  await done();console.log('跳题回看、翻译自评与撤回、填空、选词填空及复测失败重新待背通过');
}
async function aids(browser){
  const bank=await seed('先想再看');
  await api('practice/answer',{question_id:bank.ids[2],answer:'A',time_ms:12000,mode:'order'});
  const initial=await scores(bank);
  const {p,tap,wait,number,dismiss,snap,loc,absent,gone,done}=await open(browser,bank,320,true);
  const voice=()=>p.evaluate(()=>window.bridge),emit=event=>p.evaluate(name=>window.dispatchEvent(new Event(name)),event);
  await tap(memo);await tap(read);await tap('[data-act=recallFirst]');await tap('[data-act=hideOptions]');await dismiss();
  await wait(show);await tap(speak);const first=await voice();
  assert.match(first.texts.at(-1),/在常温常压/);assert.doesNotMatch(first.texts.at(-1),/水|正确答案|石英/);
  await emit('blur');assert.equal((await voice()).stops,1);
  await tap(show);await tap(speak);assert.match((await voice()).texts.at(-1),/石英/);
  assert.doesNotMatch((await voice()).texts.at(-1),/正确答案/);
  await tap(queue);await wait('.memo-queue');assert.equal((await voice()).stops,2);await dismiss();
  await tap('.top-recall');await wait('.feedback');await tap(speak);
  assert.match((await voice()).texts.at(-1),/正确答案.*A/);await emit('tssspeechend');
  assert.equal(await loc(speak).getAttribute('aria-pressed'),'false');
  await tap('.top-recall');await absent('.feedback');
  await tap(timer);await wait('#memoSuggested');
  await p.waitForFunction(()=>document.querySelector('#memoSuggested span')?.innerText.includes('12 秒'));
  await tap('#memoSuggested');assert.ok(Number(await loc('#memoSeconds').inputValue())>=10);
  await snap('pace-suggestion',['#memoSuggested','[data-act=saveMemoPace]']);
  await loc('#memoSeconds').fill('10');await tap('[data-act=saveMemoPace]');await gone('.memo-pace-sheet');
  await tap(toggle);
  const seconds=async()=>Number((await loc('#memoCountdown').innerText()).match(/\d+/)[0]);
  const from=await seconds();await tap('[data-act=memoExtra]');assert.equal(await seconds(),from+5);
  assert.equal(await loc(toggle).getAttribute('aria-pressed'),'false');
  await snap('memo-dark-320',[speak,later,queue,timer,toggle,'[data-act=memoExtra]',next]);
  await tap(focus);await snap('memo-focus-320',[focus,read,card,leave,speak,later,queue,timer,toggle,'.top-recall','[data-act=memoExtra]',next]);
  assert.equal((await voice()).focus.at(-1),true);await tap(focus);
  await tap(read);await tap('[data-act=speechAuto]');await dismiss();
  await tap(next);await number(2);assert.equal(await seconds(),10);await wait(show);
  assert.match((await voice()).texts.at(-1),/属于金属/);
  assert.doesNotMatch((await voice()).texts.at(-1),/玻璃|正确答案/);
  await tap('.top-recall');await wait('.feedback');
  assert.match((await voice()).texts.at(-1),/正确答案/);
  const before=await voice();await tap(leave);await wait(memo);
  assert.equal((await voice()).stops,before.stops+1);
  assert.deepEqual(await scores(bank),initial);await done();console.log('320px 深色界面、时长建议、临时加时和模拟系统朗读通过');
}
async function shuffle(browser){
  const bank=await seed('选项映射');
  const {p,loc,tap,wait,number,dismiss,snap,absent,done,events}=await open(browser,bank);
  const keys=()=>p.locator('.choice').evaluateAll(items=>items.map(el=>el.dataset.key));
  const labels=()=>p.locator('.choice .option-letter').allTextContents();
  await tap('[data-act=start][data-mode=order]');await tap(read);
  await tap('[data-act=shuffleOptions]');await tap('[data-act=hideOptions]');await dismiss();
  await wait(show);await absent('.choice');await tap(show);await wait(choose('A'));
  const order=await keys();assert.notDeepEqual(order,letters);
  assert.deepEqual(await labels(),['1','2','3','4']);
  await tap(choose('A'));await snap('shuffle',[grade,choose('A')]);
  await p.reload();await wait('.choice.chosen');
  assert.deepEqual(await keys(),order);assert.equal(await loc('.choice.chosen').getAttribute('data-key'),'A');
  await tap(grade);await wait('.feedback.correct');assert.deepEqual(await labels(),order);
  await tap(next);await number(2);await tap(show);await tap(choose('C'));await tap(choose('A'));
  await tap(grade);await wait('.feedback.correct');assert.equal(await p.locator('.choice.right').count(),2);
  assert.deepEqual(events.filter(e=>e.s.endsWith('/answer')).map(e=>e.answer),['A','A,C']);
  await tap(next);await number(3);await tap(show);assert.deepEqual(await labels(),letters);
  const unsafe=await p.evaluate(async q=>{
    const {safeToShuffle}=await import('/static/study-aids.js');
    return ['以上全部','前两项','A 和 B','上述各项','甲项与乙项均对','ABCD','第 1 项','以上皆非',
      'All of the above','Both A and B','第一、三项','①和③','A项不对','顺序正确的是'].filter(text=>
      safeToShuffle({...q,options:[...q.options.slice(0,3),{text,key:'D'}]}));
  },standard(0));
  assert.deepEqual(unsafe,[]);
  await tap(leave);await wait(memo);
  const exam=await api('exam/start',{bank_id:bank.id,count:0,duration_min:10,summary_only:true});
  await p.goto(base+'/#/exam/'+exam.exam_id);await wait('#countdown');await wait(choose('A'));
  assert.deepEqual(await labels(),letters);await absent([show,speak,later,timer].join(','));
  await tap(choose('A'));await wait('.choice.chosen');
  await done();console.log('选项稳定打乱、原键判分、草稿恢复、顺序依赖与考试隔离通过');
}
async function grouped(browser){
  const passage='The observatory opened last year. '.repeat(120);
  const rows=Array.from({length:514},(_,i)=>i>=29&&i<=31?
    {...standard(i),qtype:'reading',passage,stem:'Which statement describes the observatory? '+(i+1)}:standard(i));
  const bank=await seed('原题跨页与阅读分组',rows);
  const {p,loc,wait,tap,done,events,summary,snap,number}=await open(browser,bank);
  await p.evaluate(async ({id,ids})=>{
    const m=await import('/static/memo-review.js');
    for(const qid of ids)if(!m.recordMemoCheck({id:qid,bank_id:id},false))throw Error('无法设置合成待背题');
    await m.openMemoQueue(id);
  },bank);
  await wait(run);assert.deepEqual(await summary(),{pending:514,seen:0,passed:0});
  assert.equal(await p.locator('.memo-line').count(),29,'第一组不得拆开后三题的整段阅读');
  await loc('.memo-queue select').selectOption('1');
  await wait(`[data-memo-id="${bank.ids[31]}"]`);
  assert.equal(await p.locator('.memo-line').count(),30);
  await tap(run);await wait(show);await wait('#articleText');
  const calls=events.filter(e=>e.s.endsWith('/start')).map(e=>e.question_ids);
  assert.deepEqual(calls.map(v=>v.length),[29,30,30]);assert.deepEqual(calls[2].slice(0,3),bank.ids.slice(29,32));
  assert.equal(new Set(calls[2]).size,30);
  await loc('#articleText').evaluate(el=>el.scrollTop=140);
  await tap(focus);await snap('passage-focus',[focus,leave,card,show]);
  assert.equal(await loc('#articleText').evaluate(el=>el.scrollTop),140);
  await tap(show);await tap(choose('A'));await tap(grade);await wait('.feedback.correct');
  await tap(next);await wait(show);await number(2);
  assert.equal(await loc('#articleText').evaluate(el=>el.scrollTop),140);
  await tap('[data-act=foldPassage]');await tap(show);assert.equal(await loc('#articleText').isVisible(),false);
  await tap(choose('A'));await tap(grade);await wait('.feedback.correct');await tap(next);await number(3);
  assert.equal(await loc('#articleText').isVisible(),false);
  assert.equal(events.filter(e=>e.s.endsWith('/start')).length,3,'相邻题预备不能发起额外请求');
  assert.deepEqual(await p.evaluate(()=>window.bridge.haptics.filter(k=>k==='page')),['page','page']);
  await done();console.log('跨 256 题存储页、分组读取、整篇材料、专注阅读位置与翻题反馈通过');
}
async function focused(browser){
  const bank=await seed('专注练习与考场');
  const {p,tap,wait,number,loc,done,snap,events,absent,gone,dismiss}=await open(browser,bank,320);
  const native=()=>p.evaluate(()=>window.bridge.focus);
  const foreground=value=>p.evaluate(v=>window.dispatchEvent(new CustomEvent('tssforeground',{detail:v})),value);
  const order=()=>p.locator('.hand-bar .review-tools button').evaluateAll(els=>els.map(el=>el.dataset.act));
  const note='.hand-bar [data-act=studyNote]',marks='.hand-bar [data-act=studyBookmark]',flag='.hand-bar [data-act=flagQuestion]';
  const customize='[data-act=editStudyToolbar]',save='[data-act=toolbarSave]',up='[data-tool=studyNote] [data-step="-1"]';
  await tap('[data-act=start][data-mode=order]');await tap(choose('A'));await tap(read);await tap(customize);
  await tap('[data-tool=studyNote] [role=switch]');await tap(up);await tap(up);await snap('toolbar-320',[save,'.toolbar-items button']);
  await tap(save);await gone('.toolbar-editor');await dismiss();
  assert.deepEqual(await order(),['studyNote','flagQuestion','studyBookmark']);await wait('.choice.chosen');
  await tap(focus);assert.deepEqual(await native(),[true]);
  await tap(flag);await wait(flag+'[aria-pressed=true]');await tap(marks);await wait(marks+'[aria-pressed=true]');
  await snap('focus-320',[leave,focus,read,card,note,marks,flag,grade]);
  await tap(note);await wait('#noteBody');assert.equal((await native()).at(-1),false);await dismiss();
  assert.equal((await native()).at(-1),true);
  await foreground(false);await foreground(true);assert.deepEqual((await native()).slice(-2),[false,true]);
  await p.evaluate(()=>window.tssBack());await wait(focus+'[aria-pressed=false]');await wait('.choice.chosen');
  assert.equal((await native()).at(-1),false);
  await p.reload();await wait('.choice.chosen');assert.deepEqual(await order(),['studyNote','flagQuestion','studyBookmark']);
  await tap(read);await tap(customize);await tap('[data-tool=flag] [role=switch]');
  await tap(save);await gone('.toolbar-editor');await dismiss();
  assert.deepEqual(await order(),['studyNote','studyBookmark']);await wait('.exercise [data-act=flagQuestion]');
  await tap(focus);await tap(leave);await wait(memo);assert.equal((await native()).at(-1),false);
  const exam=await api('exam/start',{bank_id:bank.id,count:0,duration_min:10,summary_only:true});
  await p.goto(base+'/#/exam/'+exam.exam_id);await wait('#countdown');await tap(focus);
  await absent('[data-act=studyNote]');await tap(choose('A'));await wait('.choice.chosen');
  const turnIn='.timer[data-act=turnIn]';
  await snap('exam-focus-320',[turnIn,leave,card,focus,marks,next]);
  await tap(next);await number(2);await tap('[data-act=move][data-by="-1"]');await number(1);await wait('.choice.chosen');
  await p.setViewportSize({width:768,height:1024});await snap('exam-focus-768',[turnIn,leave,card,focus,marks,next]);
  await p.setViewportSize({width:812,height:375});await snap('exam-focus-wide',[turnIn,leave,card,focus,marks,next]);
  await tap(turnIn);await wait('[data-act=confirm]');assert.equal((await native()).at(-1),false);
  assert.equal(events.filter(e=>e.s.endsWith('/submit')).length,0);
  await tap('[data-act=confirm]');await wait('body[data-page=report] h1');assert.equal((await native()).at(-1),false);
  assert.equal(events.filter(e=>e.s.endsWith('/submit')).length,1);
  assert.equal(await p.evaluate(()=>window.bridge.haptics.filter(k=>k==='finish').length),1);
  await p.goto(base+'/#/bank/'+bank.id);await tap(memo);await tap(focus);
  await p.evaluate(()=>window.dispatchEvent(new Event('tsbeforelock')));
  assert.equal((await native()).at(-1),false);
  await done();console.log('底栏排序和隐藏、草稿、系统返回、前后台、锁屏、考试和三种屏幕尺寸通过');
}
async function randomSections(browser){
  const rows=Array.from({length:125},(_,i)=>i%8===7?
    {...ordinary()[1],stem:`金属辨别练习 ${i+1}，下列属于金属的是？`}:standard(i));
  const bank=await seed('随机练习分组',rows);
  const full=await open(browser,bank,320,true);
  const {p,tap,wait,number,loc,snap}=full;
  const deck=()=>p.evaluate(id=>JSON.parse(localStorage.getItem('ts_practice_deck_'+id)).ids,bank.id);
  const start='[data-act=quick][data-mode=random]';
  await tap(start);await tap('#runCounts [data-value="0"]');
  assert.match(await loc('#runNote').innerText(),/125 .*按题型分组/);
  await tap('[data-act=beginQuick]');await number(1);
  const ids=await deck(),singles=bank.ids.filter((_,i)=>rows[i].qtype==='single');
  assert.equal(ids.length,125);assert.equal(new Set(ids).size,125);
  assert.deepEqual(new Set(ids.slice(0,110)),new Set(singles));
  await tap(card);await wait('.random-section');
  assert.equal(await p.locator('.cell').count(),100);
  assert.equal(await loc('.random-section span').innerText(),'第 1 至 110 题');
  await loc('#range').selectOption('100');
  assert.deepEqual(await p.locator('.random-section b').allTextContents(),['单选题（续）','多选题']);
  assert.equal(await p.locator('.cell').count(),25);
  await snap('random-sheet-320',['.random-section']);
  await tap('.cell[data-index="110"]');await number(111);
  await tap(choose('A'));await tap(choose('C'));await tap(leave);
  await tap('[data-act=resumePractice]');await number(111);
  assert.deepEqual(await deck(),ids);assert.equal(await p.locator('.choice.chosen').count(),2);
  await tap(grade);await wait('.verdict');assert.match(await loc('.verdict').innerText(),/回答正确/);
  await tap(leave);await wait(memo);
  // 旧版未分组的断点必须保持原先题序，不能为它新增一连串只有一两题的分区。
  await p.evaluate(({id,ids})=>{
    const key='ts_practice_deck_'+id,deck=JSON.parse(localStorage.getItem(key));
    deck.ids=ids;localStorage.setItem(key,JSON.stringify(deck));
  },bank);
  await tap('[data-act=resumePractice]');await number(111);assert.deepEqual(await deck(),bank.ids);
  await tap(card);await wait('.cell');await full.absent('.random-section');await full.done();
  const special=await open(browser,bank,390);
  await special.tap('[data-act=scope]');await special.loc('#scopeMode').selectOption('random');
  await special.wait('#scopeRandom');await special.tap('[data-act=startScope]');await special.number(1);
  await special.tap(card);await special.wait('.cell');assert.equal(await special.p.locator('.cell').count(),20);
  const types=await special.p.evaluate(async()=>(await import('/static/kit.js')).state.session.questions.map(q=>q.qtype));
  assert.deepEqual(types,[...types].sort((a,b)=>Number(a==='multiple')-Number(b==='multiple')));
  await special.done();
  console.log('随机抽题分组、跨页题型、全局题号、多选草稿、判分、旧版混排续练与专项随机通过');
}
async function main(){
  const browser=await chromium.launch({executablePath:process.env.TSS_BROWSER,headless:true,
    args:['--disable-background-networking','--disable-component-update','--disable-sync',
      '--proxy-server=http://127.0.0.1:1','--proxy-bypass-list=127.0.0.1',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
  try{
    await written(browser);
    await retest(browser);
    await aids(browser);
    await shuffle(browser);
    await grouped(browser);
    await focused(browser);
    await randomSections(browser);
  }catch(e){
    for(const context of browser.contexts())for(const p of context.pages()){
      console.error(p.url(),(await p.locator('body').innerText()).slice(0,480));
      if(shots)await p.screenshot({path:path.join(shots,'error.png')});
    }
    throw e;
  }finally{await browser.close();}
}
module.exports={base,shots,seed,open,scores,options,api,choose,grade,memo,leave,show,next};
if(require.main===module)main().catch(e=>{console.error(e);process.exitCode=1;});
