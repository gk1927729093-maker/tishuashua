// 仅运行本机前端。题库、服务响应和系统文件选择均为合成输入，没有真实账号或网络访问。
const assert=require('node:assert/strict'),path=require('node:path');
const {chromium}=require('playwright');
const root=path.resolve(__dirname,'../static'),base='http://127.0.0.1:59321';
const index={banks:[1,2],questions:{11:1,12:1,13:1,21:2},exams:{4:1}};
const stats={banks:{1:101,2:102},questions:{11:111,12:112,13:113,21:121},exams:{4:104},fresh_exams:[104],
  added_banks:2,missing_banks:0,matched:4,skipped:0,cards:2,flags:1,images:0,conflicts:1,records:0};
const fixture={
  bank:1,season_subject:2,season_budget:45,season_feedback:'排除反馈',season_clip_1:{file:'排除音频路径'},
  season_courses:[1,2,9].map(id=>({id,date:'2030-01-10',target:15,reserve:1,archived:false,token:'排除计划字段'})),
  season_groups_1:{size:20,groups:[[11,12],[13]]},season_groups_9:{size:20,groups:[[99]]},
  note_draft_11:'草稿',note_draft_13:'旧草稿',note_draft_99:'排除广场笔记',
  exam_4:1,exam_pending_4:{12:{value:'答题中',extra:'排除附带字段'}},exam_edits_4:[11,12],
  exam_44:1,exam_pending_44:{99:{value:'排除其他试卷'}},
  exam_layout_1:{duration:25,custom:{scope:'all',order:'by_type',counts:{single:2},points:{single:1},chapters:['复习']}},
  practice:{current:1,slots:{1:{index:1,started:true,label:'分段练习 · 第 1 组',elapsed:8000},
    m2:{index:0,label:'背题模式'},9:{index:0},0:{index:0}}},
  practice_deck_1:{ids:[11,12,13],opts:{bank_id:1,mode:'order',label:'分段练习 · 第 1 组',question_ids:[11,12,13],secret:'排除密钥'}},
  practice_work_1:{answers:{11:'A',99:'排除广场答案'},results:{11:{is_correct:true,correct_answer:'A',explanation:'排除原文'}}},
  practice_input_1:{id:12,value:'未提交的练习'},
  practice_deck_m2:{ids:[21],opts:{mode:'memorize',review:'wrong',reason_mask:8}},
  practice_deck_9:{ids:[99],opts:{mode:'order',label:'排除广场题库'}},
  practice_deck_0:{ids:[11,99],opts:{mode:'wrong'}},practice_work_0:{answers:{99:'排除混合广场'}},
  practice_pending:{1:{rev:'排除同步队列'}},practice_version_1:'排除同步版本',access_token:'排除账号信息'
};
(async()=>{
  const browser=await chromium.launch({headless:true,executablePath:process.env.TSS_BROWSER,args:['--disable-background-networking']});
  const page=await browser.newPage({viewport:{width:320,height:640},isMobile:true,hasTouch:true,locale:'zh-CN',reducedMotion:'reduce'});
  const errors=[],requests=[];
  let exported,failRestore=false,restores=0;
  const pack=local=>({body:JSON.stringify({local}),sha256:'test-body'});
  page.setDefaultTimeout(5000);
  page.on('pageerror',e=>errors.push(e.message));
  await page.route('**/*',route=>{
    const req=route.request(),url=new URL(req.url()),p=url.pathname;
    if(url.origin!==base)return route.abort();
    if(p==='/')return route.fulfill({path:path.join(root,'index.html')});
    if(/^\/static\/[\w.-]+$/.test(p))return route.fulfill({path:path.join(root,path.basename(p))});
    const ok=json=>route.fulfill({json});
    if(p==='/api/banks')return ok({banks:[]});
    if(p==='/api/stats')return ok({done_questions:0,streak_days:0,last7:[]});
    if(p.startsWith('/api/portable/'))requests.push(req.headers()['x-tss-profile']);
    if(p==='/api/portable/index')return ok(index);
    if(p==='/api/portable/export'){
      exported=req.postDataJSON();
      return ok({bundle:pack(exported.local),summary:{banks:2}});
    }
    if(p==='/api/portable/preview')return ok({stats,local:JSON.parse(req.postDataJSON().bundle.body).local,token:'test-token'});
    if(p==='/api/portable/restore'){
      restores++;
      if(req.postDataJSON().token!=='test-token')errors.push('未携带预览凭据');
      if(failRestore)return route.fulfill({status:409,json:{error:'数据已变化，请重新核对'}});
      return ok({stats});
    }
    return ok({quiet:true,retry:30,items:[]});
  });
  const find=s=>page.locator(s),act=name=>find('[data-act="'+name+'"]').first().click();
  const contents=()=>page.evaluate(()=>({...localStorage}));
  const choose=async local=>find('#portableFile').setInputFiles(Buffer.isBuffer(local)?
    {name:'演示.tssbackup',mimeType:'application/octet-stream',buffer:local}:
    {name:'演示.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(pack(local)))});
  const submit=async()=>{await act('portableRestore');await act('confirm');};
  const closed=async()=>find('.mask.center').waitFor({state:'detached'});
  try{
    await page.goto(base+'/#/me');await find('[data-act=portable]').waitFor();
    await page.evaluate(async data=>{
      const {state,save}=await import('/static/kit.js');
      state.profile=42;
      for(const [k,v] of Object.entries(data))save(k,typeof v==='string'?v:JSON.stringify(v));
      localStorage.setItem('ts_user_55_note_draft_11','排除其他账号');
      localStorage.setItem('ts_note_draft_11','排除访客记录');
      window.saved=[];
      window.TssUI={
        appearance(){},beginArchive(name,size){this.current={name,size,parts:[]};return true;},
        appendArchive(part){this.current.parts.push(part);return true;},
        saveArchive(){if(!window.cancelSave)window.saved.push(this.current);window.tssArchiveDone(window.cancelSave?0:1);return true;},
        cancelArchive(){this.current=null;}
      };
    },fixture);
    await act('portable');assert(await find('#portableBanks').isChecked());assert(!await find('#portableMedia').isChecked());
    await act('portableExport');await find('#takeAudio').waitFor({state:'attached'});
    await find('.mask:last-child [data-act=dismiss]').click();await find('#portableBanks:enabled').waitFor();
    await page.evaluate(()=>{window.cancelSave=true;});
    await act('portableExport');await act('audioReady');await find('#portableBanks:enabled').waitFor();
    assert.equal(await page.evaluate(()=>window.saved.length),0);
    await page.evaluate(()=>{window.cancelSave=false;});
    const wav=Buffer.alloc(256044);
    wav.write('RIFF');wav.writeUInt32LE(wav.length-8,4);wav.write('WAVEfmt ',8);wav.writeUInt32LE(16,16);
    wav.writeUInt16LE(1,20);wav.writeUInt16LE(1,22);wav.writeUInt32LE(16000,24);wav.writeUInt32LE(32000,28);
    wav.writeUInt16LE(2,32);wav.writeUInt16LE(16,34);wav.write('data',36);wav.writeUInt32LE(wav.length-44,40);
    const saved=async n=>{
      const f=await page.evaluate(i=>window.saved[i],n),bytes=Buffer.concat(f.parts.map(p=>Buffer.from(p,'base64')));
      assert.equal(f.size,bytes.length);return bytes;
    };
    await act('portableExport');
    await find('#takeAudio').setInputFiles({name:'试听.wav',mimeType:'audio/wav',buffer:wav});
    await act('audioReady');await page.waitForFunction(()=>window.saved.length===1);
    const archive=await saved(0);assert.equal(archive.subarray(0,4).toString(),'TSS2');
    assert(exported.include_banks&&!exported.media);
    const data=exported.local;
    assert(!JSON.stringify(data).includes('排除'));
    assert.deepEqual(Object.keys(data.practice.slots),['1','m2']);
    assert.deepEqual(Object.keys(data.notes),['11','13']);assert.deepEqual(Object.keys(data.exams),['4']);
    assert.equal(data.plans.length,2);
    await find('#portableBanks').uncheck();await find('#portableMedia').check();await act('portableExport');await act('audioReady');
    await find('#portableBanks:enabled').waitFor();assert(!exported.include_banks&&exported.media);
    await page.evaluate(()=>{
      for(const k of Object.keys(localStorage))if(k.startsWith('ts_user_42_'))localStorage.removeItem(k);
      localStorage.setItem('ts_user_42_season_budget','60');
      localStorage.setItem('ts_user_42_note_draft_113','新机草稿');
    });
    const original=await contents();
    await choose({...data,access_token:'不允许'});await find('#toast').filter({hasText:'格式'}).waitFor();
    assert.deepEqual(await contents(),original);assert.equal(restores,0);
    const invalid=await page.evaluate(async({data,stats})=>{
      const {preparePortable}=await import('/static/portable.js');
      return [{...data,notes:{constructor:'x'}},{...data,budget:-1},{...data,groups:JSON.parse('{"__proto__":{}}')},
        {...data,practice:{slots:{'1_demo':{}}}}].map(local=>{
          try{preparePortable(local,stats);return false;}catch{return true;}
        });
    },{data,stats});
    assert(invalid.every(Boolean));
    const broken=Buffer.from(archive);broken[broken.length-1]^=1;
    await choose(broken);await find('#toast').filter({hasText:'文件不完整'}).waitFor();assert.deepEqual(await contents(),original);
    await choose(archive);await find('.portable-stats').waitFor();
    assert.deepEqual(await contents(),original);
    await act('portableRestore');await find('.mask.center .sheet-foot [data-act=dismiss]').click();await closed();
    assert.equal(restores,0);assert.deepEqual(await contents(),original);
    await page.evaluate(()=>{
      const put=Storage.prototype.setItem;
      Storage.prototype.setItem=function(k,v){
        if(window.block&&k.includes(window.block))throw new DOMException('合成的空间不足','QuotaExceededError');
        return put.call(this,k,v);
      };
      window.block='season_portable_check_';
    });
    await submit();await find('#toast').filter({hasText:'尚未恢复'}).waitFor();
    assert.equal(restores,0);assert.deepEqual(await contents(),original);
    await page.evaluate(()=>{window.block='';});failRestore=true;
    await submit();await find('#toast').filter({hasText:'重新核对'}).waitFor();
    assert.equal(restores,1);assert.deepEqual(await contents(),original);
    failRestore=false;await page.evaluate(()=>{window.block='practice_work_101';});
    await submit();await find('#toast').filter({hasText:'未能写入'}).waitFor();
    assert.deepEqual(await contents(),original);
    await page.evaluate(()=>{window.block='';});await submit();await act('audioSave');
    await page.waitForFunction(()=>window.saved.length===3);assert.deepEqual(await saved(2),wav);
    await act('dismiss');await find('.mask').waitFor({state:'detached'});
    const after=await contents(),get=k=>JSON.parse(after['ts_user_42_'+k]);
    assert.equal(get('season_subject'),102);assert.equal(get('season_budget'),60);
    assert.equal(after.ts_user_42_note_draft_111,'草稿');assert.equal(after.ts_user_42_note_draft_113,'新机草稿');
    assert.equal(after.ts_note_draft_11,original.ts_note_draft_11);assert.equal(after.ts_user_55_note_draft_11,original.ts_user_55_note_draft_11);
    assert.deepEqual(get('season_groups_101').groups,[[111,112],[113]]);
    assert.deepEqual(get('exam_layout_101'),fixture.exam_layout_1);
    assert.deepEqual(get('exam_edits_104'),[111,112]);assert.equal(get('exam_pending_104')[112].value,'答题中');
    assert.equal(get('practice').current,101);assert.equal(get('practice').slots.m102.mode,'memorize');
    assert.deepEqual(get('practice_deck_101').opts.question_ids,[111,112,113]);
    assert.equal(get('practice_work_101').results[111].is_correct,true);
    assert.deepEqual(get('practice_input_101'),{id:112,value:'未提交的练习'});
    await page.emulateMedia({colorScheme:'dark'});await page.setViewportSize({width:412,height:843});
    Object.assign(stats,{missing_plaza:1,missing_banks:1,excluded_cards:2,fresh_exams:[]});
    await act('portable');await choose(data);await find('.portable-stats').waitFor();
    assert.match(await find('.portable-stats').innerText(),/缺失广场题库\s*1/);
    assert.match(await find('.portable-stats').innerText(),/跳过卡片\s*2/);
    assert.match(await find('.portable-warn').first().innerText(),/先登录原账号.*重新下载.*同一份迁移文件恢复/);
    assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    await submit();await find('.mask').first().waitFor({state:'detached'});
    assert.deepEqual(await contents(),after);
    await act('portable');await choose(data);await find('.portable-stats').waitFor();
    await page.evaluate(async()=>{(await import('/static/kit.js')).state.profile=55;});
    const before=restores;
    await act('portableRestore');assert.equal(restores,before);assert.deepEqual(await contents(),after);
    assert(requests.length&&requests.every(uid=>uid==='42'));
    assert.deepEqual(errors,[]);
    console.log('离线换机前端通过。覆盖来源隔离、题号重映射、未交卷与练习草稿、真实归档格式、录音分片与校验、拒绝异常字段、两种取消、空间不足、事务失败、回滚、重复恢复与切换账号。');
  }catch(e){console.log((await find('body').innerText()).slice(-500),errors);throw e;}
  finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
