// 由 ui_smoke_test.py 启动。所有新增、删除和撤销都只作用于临时数据库。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {chromium} = require('playwright');
const [base, cloud, mock] = process.argv.slice(2);
const token = process.env.TSS_TEST_SESSION;
if (!token || ![base,cloud,mock].every(v => /^http:\/\/127\.0\.0\.1:\d+$/.test(v))) {
  throw Error('请先使用 ui_smoke_test.py 建立隔离环境');
}
async function api(p, body) {
  const r = await fetch(base + '/api/' + p, body ? {
    method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify(body),
  } : {});
  assert.ok(r.ok,p + ' ' + r.status);
  return r.json();
}
const sample = name => path.join(__dirname,'..','samples',name);
async function seed() {
  const csv = '题型,题干,答案,解析,章节,知识点\n'+Array.from({length:125},(_,i)=>
    `判断,第${i+1}个正整数是${i+1}。,对,依次编号。,数列,序号`).join('\n');
  const data=await api('import/commit',{content:csv,format:'csv',bank_name:'题量测试'});
  const bank=await api('banks',{name:'多选和填空测试'});
  const options=['红','蓝','绿'].map((text,i)=>({key:'ABC'[i],text}));
  for(const q of [
    {qtype:'multiple',stem:'选出红和绿。',answer:'A,C',options},
    {qtype:'fill',stem:'第一空填负三，第二空填零点五。',answer:'-3;0.5'},
  ])await api('banks/'+bank.id+'/questions',q);
  return {many:data.bank_id,mix:bank.id};
}
async function main() {
  const winEdge='C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
  const executablePath=process.env.TSS_BROWSER || (fs.existsSync(winEdge) ? winEdge : undefined);
  const browser=await chromium.launch({executablePath,headless:true,args:['--no-first-run','--disable-background-networking']});
  const errors=[];
  const p=await browser.newPage({viewport:{width:390,height:844},isMobile:true,hasTouch:true,locale:'zh-CN',colorScheme:'light'});
  // UI 回归保持完全离线，避免向真实发布站点检查新版本。
  await p.route(/\/api\/update(?:\?|$)/,r=>r.fulfill({json:{quiet:true,retry:240}}));
  // 与版本检查一样，公告轮询只使用本地回包。公告读写由 admin_notices_test.py 单独验证。
  await p.route(/\/api\/announcements(?:\?|$)/,r=>r.fulfill({json:{items:[],quiet:true,retry:240}}));
  await p.addInitScript(()=>localStorage.setItem('ts_updateAlerts','off'));
  p.setDefaultTimeout(6000);
  p.on('pageerror',e=>errors.push(e.message));
  p.on('console',msg=>{if(msg.type()==='error')errors.push(msg.text().slice(0,130));});
  // 居中确认框的标题关闭按钮在 CSS 中隐藏，选择可见的操作按钮。
  const click=selector=>p.locator(selector).filter({visible:true}).first().click();
  const act=name=>click('[data-act="'+name+'"]');
  const wait=selector=>p.locator(selector).first().waitFor({state:'visible'});
  const route=async (to,selector='h1')=>{
    await p.goto(base+'/#/'+to);
    await wait('body[data-page="'+to.split('/')[0]+'"] #view:not([inert]) '+selector);
  };
  const checkWidth=async tag=>{
    // 移动端偶尔会扩大布局视口，以掩盖未正确换行的控件。同步对照实际模拟宽度。
    const dims=await p.evaluate(async()=>{
      await document.fonts.ready;
      await new Promise(resolve=>requestAnimationFrame(resolve));
      return [document.documentElement.scrollWidth,innerWidth,document.documentElement.clientWidth];
    });
    assert.equal(dims[1],p.viewportSize().width,tag+' 页面视口与设定宽度不一致');
    assert.equal(dims[0],dims[2],tag+' 页面横向溢出');
  };
  try {
    await require('./ui_motion.cjs')(browser,base);
    await route('home','.start-btn');
    await act('goal');await click('[data-act=presetGoal][data-value="30"]');await act('saveGoal');
    await wait('.kpi-count:has-text("30")');
    await act('start');await click('[data-key=B]');await act('grade');await wait('.feedback.incorrect');
    await act('studyNote');await p.fill('#noteBody','这是一条复习笔记');await click('.sheet-foot .btn');await wait('.note-preview');
    await act('studyBookmark');await wait('.bookmark.saved');
    await act('sheet');await click('[data-index="2"]');
    await act('leaveStudy');await wait('.bank-overview');
    await route('home','[data-act=resumePractice]');await act('resumePractice');await wait('.study-progress');
    assert.match(await p.innerText('.study-progress [data-act=sheet]'),/3\s*\/\s*18/);
    await act('leaveStudy');await wait('.bank-overview');
    await route('search','#globalQuery');await p.fill('#globalQuery','复习笔记');await wait('#found .q-line');
    await act('detail');assert.equal(await p.inputValue('#questionNote'),'这是一条复习笔记');
    assert.equal(await p.evaluate(()=>window.tssBack()),true);await p.waitForSelector('.mask',{state:'detached'});
    await route('wrong','.wrong-card');await act('master');await wait('.empty');
    await click('[data-act=wrongTab][data-value=mastered]');await wait('.wrong-card');await act('master');
    await wait('.empty');await route('stats','.chart');
    console.log('练习进度、目标、答题卡、收藏、笔记、搜索和错题操作通过');

    await route('me','.account');
    await act('theme');await click('[data-act=useTheme][data-value=dark]');
    await wait('html[data-theme=dark] .account');await p.reload();await wait('html[data-theme=dark] .account');
    await act('reading');await p.locator('#fontRange').fill('23');await click('.sheet-foot .btn');
    assert.equal(await p.evaluate(()=>getComputedStyle(document.documentElement).getPropertyValue('--reading').trim()),'23px');
    await act('motion');await wait('html[data-motion=off] .account');
    await act('theme');await click('[data-act=useTheme][data-value=system]');await wait('html[data-theme=light] .account');
    await p.emulateMedia({colorScheme:'dark'});await wait('html[data-theme=dark] .account');
    await p.emulateMedia({colorScheme:'light'});await wait('html[data-theme=light] .account');
    const beforeReset=await api('banks');
    assert.ok(beforeReset.banks.some(bank=>bank.done_count>0),'取消重置前应有可验证的答题记录');
    await act('resetDemo');await act('confirm');await wait('#verifyReset');
    assert.equal(await p.locator('.mask:last-child [data-act=confirm]').isDisabled(),true);
    await p.fill('#verifyReset','重');assert.equal(await p.locator('.mask:last-child [data-act=confirm]').isDisabled(),true);
    await p.fill('#verifyReset','重置');assert.equal(await p.locator('.mask:last-child [data-act=confirm]').isEnabled(),true);
    await click('.sheet-foot [data-act=dismiss]');await p.waitForSelector('#verifyReset',{state:'detached'});
    assert.deepEqual(await api('banks'),beforeReset,'取消重置应保留全部题库和作答统计');
    console.log('外观持久化、系统深色切换、阅读字号和清空保护通过');

    await route('banks','.library-grid');await act('newBank');await p.fill('#bankName','手动录入');
    await click('.color-options .purple');await act('storeBank');await wait('.bank-overview:has-text("手动录入")');
    await act('addQuestion');await p.selectOption('#editType','judge');await p.fill('#editStem','地球绕太阳公转。');
    await p.selectOption('#answer','对');await act('editorSave');await wait('.q-line');
    await act('detail');await act('editQuestion');await p.fill('#editStem','地球围绕太阳公转。');await act('editorSave');
    await wait('.q-line:has-text("围绕")');
    await act('share');await wait('.share-code');
    const code=(await p.innerText('.share-code')).trim();
    assert.match(code,/^[A-Z0-9]{6}$/);
    await click('.sheet [data-to^="share/"]');await wait('.share-panel');await act('importShare');await wait('.receipt');
    await act('undo');await act('confirm');await wait('#sourceFile+span');
    await route('import');await click('[data-act=importTab][data-value=share]');await p.fill('#shareCode',base+'/s/'+code);
    await act('lookup');await wait('#shared .share-panel');
    await route('banks','.library-grid');await click('.bank-line .bank-text strong:text-is("手动录入")');await act('bankMenu');await act('deleteBank');await act('confirm');
    await wait('body[data-page=banks] .library-grid');
    console.log('题库创建、改题、分享码查询、导入副本和撤销通过');

    await route('import','.import-tabs');await click('[data-act=importTab][data-value=file]');
    await p.locator('#sourceFile').setInputFiles(sample('示例题库.xlsx'));await wait('#previewList .preview-q');
    const n=await p.locator('.preview-q').count();assert(n>0);
    await act('editRow');await p.fill('#editStem','修改后的测试题干');await act('editorSave');
    await wait('#previewList h3:has-text("修改后的测试题干")');
    await click('[data-act=previewFilter][data-value=error]');await click('[data-act=previewFilter][data-value=all]');
    await act('chooseTarget');await p.fill('#newName','预检校对');await act('commit');await wait('.receipt:has-text("导入完成")');
    const custom=(await api('banks')).banks.find(b=>b.name==='预检校对');assert(custom);
    assert.equal((await api('banks/'+custom.id+'/questions')).items[0].stem,'修改后的测试题干');
    await act('undo');await act('confirm');await wait('.import-tabs');
    // 让当前预检被后续的大量预检挤出内存，再提交已修正的行。
    await p.locator('#sourceFile').setInputFiles(sample('示例题库.xlsx'));await wait('#previewList .preview-q');
    await act('editRow');await p.fill('#editStem','离开页面后保留校对');await act('editorSave');
    await wait('#previewList h3:has-text("离开页面后保留校对")');
    let recovery=0;
    p.on('request',r=>{if(r.url()===base+'/api/import/commit-rows')recovery++;});
    for(let i=0;i<5;i++){
      const result=await fetch(base+'/api/import/prepare?kind=text',{method:'POST',body:'判断题\n1. 占位题。【对】'});
      assert.equal((await result.json()).importable,1);
    }
    await act('chooseTarget');await p.fill('#newName','缓存失效测试');await act('commit');await wait('.receipt:has-text("导入完成")');
    const rechecked=(await api('banks')).banks.find(b=>b.name==='缓存失效测试');
    assert.equal(recovery,1);
    assert.equal((await api('banks/'+rechecked.id+'/questions')).items[0].stem,'离开页面后保留校对');
    await act('undo');await act('confirm');await wait('.import-tabs');
    console.log('预检缓存失效后保留校对并自动回退到整批校验通过');
    const bulk=['题型,题干,答案,章节',...Array.from({length:1834},(_,i)=>`判断,第${i+1}题,对,第${1+Math.floor(i/100)}章`),
      '判断,第1题,错,第19章','判断,第1题,对,第19章','判断,漏填答案,,第19章'];
    await p.locator('#sourceFile').setInputFiles({name:'大题库.csv',mimeType:'text/csv',buffer:Buffer.from(bulk.join('\n'))});
    await wait('#batchIndex');
    assert.equal(await p.locator('.preview-q').count(),30);
    await p.selectOption('#batchIndex','1830');
    assert.equal(await p.locator('.preview-q').count(),7);
    assert.match(await p.locator('#previewList').innerText(),/同题异答/);
    assert.match(await p.locator('#previewList').innerText(),/行重复/);
    await click('[data-act=previewFilter][data-value=error]');
    assert.equal(await p.locator('.preview-q').count(),1);
    assert.match(await p.locator('.preview-q').innerText(),/漏填答案/);
    await click('[data-act=previewFilter][data-value=all]');
    await click('details.group summary');await click('[data-act=batchChapter][data-value="第2章"]');
    await p.selectOption('#batchIndex','90');
    assert.equal(await p.locator('.preview-q').count(),10);
    assert.equal(await p.locator('.preview-q h3').first().innerText(),'第191题');
    await act('abortPreview');await act('confirm');await wait('.import-tabs');
    console.log('1837 行预检、跨页重复与同题异答、筛选后原始题号及末页通过');
    for(const file of ['示例题库.docx','示例题库.pdf','示例题库_表格.csv','示例题库_粘贴文本.txt']){
      await p.locator('#sourceFile').setInputFiles(sample(file));await wait('#previewList .preview-q');
      assert((await p.locator('.preview-q').count())>0);
      await act('abortPreview');await act('confirm');await wait('.import-tabs');
    }
    await click('[data-act=importTab][data-value=text]');await click('[data-act=sample][data-type=text]');
    await p.waitForFunction(()=>document.querySelector('#paste')?.value);await act('recognize');await wait('.preview-q');
    await act('abortPreview');await act('confirm');await wait('.import-tabs');
    console.log('Excel、Word、PDF、CSV、TXT 和粘贴导入，预检修正与撤销通过');


    await click('[data-act=importTab][data-value=ai]');await act('sampleAI');
    await click('#importBody [data-to=ai]');await wait('#provider');await p.selectOption('#provider','custom');
    await p.fill('#baseURL',mock+'/v1');await p.fill('#model','mock-chat');await p.fill('#secret',token);
    await click('[data-act=saveAI][data-test]');await wait('#checkMessage .ok');
    await click('[data-act=saveAI]:not([data-test])');await wait('#aiDraft');
    assert((await p.inputValue('#aiDraft')).length>20);
    let requests=0;
    p.on('request',r=>{if(r.url()===base+'/api/import/ai')requests++;});
    await act('recognizeAI');await wait('.mask.center .body-copy');assert.equal(requests,0);
    await click('.sheet-foot [data-act=dismiss]');assert.equal(requests,0);
    // 模拟模型根据内置的颜色标记示例生成结果。只读取本地文件时不应产生识别请求。
    await p.locator('#sourceFile').setInputFiles(sample('示例题库_颜色标记.docx'));
    await p.waitForFunction(()=>document.querySelector('#aiDraft')?.value.includes('光年'));
    await act('recognizeAI');await wait('.mask.center .body-copy');assert.equal(requests,0);
    await act('confirm');await wait('.preview-q');assert(requests>0);
    assert.deepEqual(await p.locator('.preview-q .preview-ans b').allTextContents(),
      ['错','错','对','齐民要术','李白','杜甫','A,B,D','C','C']);
    await act('abortPreview');await act('confirm');await wait('.import-tabs');
    await click('[data-act=importTab][data-value=ai]');await wait('#aiDraft');
    const longText=Array.from({length:12},(_,idx)=>(idx+1)+'. 光年是一种长度单位。'+'本地测试'.repeat(540)).join('\n');
    const given=await api('import/parts',{content:longText});
    assert.equal(given.length,12);
    const sent=[];
    p.on('request',r=>{if(r.url()===base+'/api/import/ai')sent.push(r.postDataJSON().content);});
    await p.fill('#aiDraft',longText);
    await act('recognizeAI');await wait('.mask.center .body-copy');await act('confirm');await wait('.preview-q');
    assert.deepEqual(sent.slice().sort(),given.slice().sort());
    assert.equal(given.join('').trim(),longText);
    assert.equal(sent.map(s=>s.length).reduce((a,b)=>a+b,0),longText.length+1);
    await act('abortPreview');await act('confirm');await wait('.import-tabs');
    console.log('12 段长文逐段识别通过，已确认每次仅传当前段');
    await route('cloud','#cloudAuth');
    await click('.pair-option > summary');await wait('#pairCode');
    assert.equal(await p.inputValue('#cloudURL'),'https://akun.uno/tishuashua');
    assert(await p.locator('[data-act=connectDevice]').isDisabled());
    await click('.remote-details:not(.pair-option) > summary');
    await p.fill('#cloudURL',cloud);await p.fill('#secret',token);
    await click('[data-act=setCloud][data-test]');await wait('#remoteList .empty');
    await click('.cloud-item:has-text("行测") [data-act=sendBank]');await wait('#remoteList .cloud-item');
    await act('getBank');await wait('.bank-overview:has-text("云端")');
    await route('cloud','#remoteList .cloud-item');await act('deleteRemote');await act('confirm');await wait('#remoteList .empty');
    console.log('模拟 AI 确认与取消、云题库上传、下载和删除通过');

    const {many,mix}=await seed();await route('bank/'+many,'.q-line');assert.equal(await p.locator('.q-line').count(),40);
    await p.selectOption('#questionPage','120');await wait('.q-line:has-text("第125个")');
    for(const mode of ['random','exam']){
      await click('[data-act=quick][data-mode="'+mode+'"]');await click('#runCounts [data-value="0"]');
      await act('beginQuick');await wait('.choice');assert.match(await p.innerText('.study-progress [data-act=sheet]'),/125/);
      await route('bank/'+many,'.bank-overview');
    }
    await route('bank/'+mix,'.bank-overview:has-text("多选和填空测试")');
    await click('[data-act=quick][data-mode=exam]');await act('beginQuick');await wait('#countdown');
    for(let i=0;i<2;i++){
      if(await p.locator('.choice').count()){
        await click('[data-key="A"]');await click('[data-key="C"]');assert.equal(await p.locator('.choice.chosen').count(),2);
      }else{
        await p.fill('[data-blank="0"]','-3');await p.fill('[data-blank="1"]','0.5');
      }
      if(i===0)await click('[data-by="1"]');
    }
    await act('leaveStudy');await act('confirm');await wait('.home-grid');
    // 有待交卷和模拟系统栏时，主按钮仍应完整显示在底栏之上。
    for(const [width,height,t,b] of [[320,640,30,24],[360,720,24,24],[360,780,32,24],[375,667,25,16],
                                     [384,832,24,0],[390,844,46,33],[393,851,38,20],[412,915,37,22],[432,932,40,30]]){
      await p.setViewportSize({width,height});
      const gap=await p.evaluate(async ([t,b])=>{
        const root=document.documentElement.style;
        root.setProperty('--native-top',t+'px');root.setProperty('--native-bottom',b+'px');
        await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
        const dock=document.querySelector('#dock'),cta=document.querySelector('.start-btn');
        return dock.getBoundingClientRect().top-cta.getBoundingClientRect().bottom;
      },[t,b]);
      assert(gap>8,width+' × '+height+' 的底栏遮挡练习按钮，间距 '+gap);
    }
    await p.evaluate(()=>{for(const k of ['top','bottom'])document.documentElement.style.removeProperty('--native-'+k);});
    await p.setViewportSize({width:390,height:844});
    const gapAfterHidden=await p.evaluate(()=>{
      const notice=document.querySelector('.home-recent > [data-bank-notice][hidden]');
      if(!notice?.previousElementSibling||!notice.nextElementSibling)return null;
      return notice.nextElementSibling.getBoundingClientRect().top-notice.previousElementSibling.getBoundingClientRect().bottom;
    });
    assert(gapAfterHidden===null||gapAfterHidden>=10,'更新提示收起时，题库卡片仍要留间距');
    console.log('有待交卷时 9 种屏幕尺寸的主按钮和底栏间距通过');
    await click('.resume:has-text("多选和填空测试")');await wait('#countdown');
    await p.reload();await wait('#countdown');
    assert.equal(await p.evaluate(()=>getComputedStyle(document.documentElement).getPropertyValue('--reading').trim()),'23px');
    for(let i=0;i<2;i++){
      if(await p.locator('.blank').count()){
        assert.deepEqual(await p.locator('.blank').evaluateAll(els=>els.map(x=>x.value)),['-3','0.5']);
      }else assert.equal(await p.locator('.choice.chosen').count(),2);
      if(i===0)await click('[data-by="-1"]');
    }
    await act('turnIn');await act('confirm');await wait('.score-card');
    assert.equal(await p.innerText('.score-ring strong'),'100');
    console.log('125 题分页、全部练习、全部模考、多选与多空恢复及判分通过');
    for(const [width,height] of [[320,640],[360,780],[390,844],[432,932],[768,1024],[960,720],[1366,900],[852,393]]){
      await p.setViewportSize({width,height});
      for(const [to,el] of [['home','.home-grid'],['banks','.library-grid'],['bank/1','.q-line'],['wrong','.segments'],['me','.account'],['stats','.chart'],['import','.import-tabs']]){
        await route(to,el);await checkWidth(to+' '+width);
      }
    }
    // 只有临时数据库才能进行最终重置测试，保留用户的界面偏好。
    await p.evaluate(()=>{
      ['ts_practice_deck_1','ts_practice_input_0','ts_exam_7','ts_exam_pending_7','ts_note_draft_1'].forEach(k=>localStorage.setItem(k,'测试'));
      localStorage.setItem('ts_theme','light');
    });
    await route('me','.account');await act('resetDemo');await act('confirm');await wait('#verifyReset');
    await p.fill('#verifyReset','重置');await click('.mask:last-child [data-act=confirm]');await wait('.home-grid');
    const left=await p.evaluate(()=>[localStorage.getItem('ts_theme'),Object.keys(localStorage).filter(k=>/^ts_(practice|exam_|note_draft_)/.test(k))]);
    assert.deepEqual(left,['light',[]]);
    assert.deepEqual(errors,[]);
    console.log('8 组视口的主要页面无横向溢出，浏览器没有报告脚本错误');
  }catch(e){
    const status=await p.evaluate(()=>[location.hash,document.querySelector('#toast')?.textContent,document.querySelector('.sheet-head h2')?.textContent]);
    console.error('出错页面、提示与弹窗',status,errors);
    if (process.env.TSS_TEST_SCREENSHOT) await p.screenshot({path:process.env.TSS_TEST_SCREENSHOT});
    throw e;
  }finally{await browser.close();}
}
main().catch(e=>{console.error(e.message);process.exitCode=1;});
