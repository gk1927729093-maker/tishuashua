// 通过真实预检 UI 验证提交载荷。所有请求由本地夹具处理，只使用合成题目。
const assert=require('node:assert/strict'),path=require('node:path');
const {chromium}=require('playwright');
const root=path.resolve(__dirname,'../static'),base='http://127.0.0.1:59322';
const range=(n,start=0)=>Array.from({length:n},(_,i)=>i+start);
function question(i,custom={}){
  const r={qtype:'judge',row:i+2,chapter:'第'+(1+Math.floor(i/100))+'章',original_no:'讲义-'+(i+1),
    location:'讲义第 2 页',source:'合成教材',stem:'第'+(i+1)+'题',options:[],answer:'对',...custom};
  return {...r,raw_answer:r.answer,warnings:[],errors:r.answer?[]:['答案为空'],status:r.answer?'ok':'error',
    fingerprint:r.answer?JSON.stringify([r.qtype,r.stem,r.answer]):''};
}
function material(i,kind,group,answer='A'){
  return question(i,{qtype:kind,stem:group+'\n\n【问题】\n小题 '+i,answer,
    options:[{key:'A',text:'one'},{key:'B',text:'two'}]});
}
(async()=>{
  const browser=await chromium.launch({headless:true,executablePath:process.env.TSS_BROWSER,args:['--disable-background-networking']});
  const page=await browser.newPage({viewport:{width:320,height:640},isMobile:true,hasTouch:true,locale:'zh-CN',reducedMotion:'reduce'});
  const errors=[],commits=[],released=[];
  let rows,ticket=0,expired=false,slow=false,cancelled=0;
  page.setDefaultTimeout(6000);page.on('pageerror',e=>errors.push(e.message));
  await page.route('**/*',async route=>{
    const req=route.request(),url=new URL(req.url()),p=url.pathname;
    if(url.origin!==base)return route.abort();
    if(p==='/')return route.fulfill({path:path.join(root,'index.html')});
    if(/^\/static\/[\w.-]+$/.test(p))return route.fulfill({path:path.join(root,path.basename(p))});
    const ok=json=>route.fulfill({json});
    if(p==='/api/banks')return ok({banks:[]});
    if(p==='/api/import/jobs')return ok({jobs:[]});
    if(p.startsWith('/api/import/progress/')){
      if(p.endsWith('/cancel'))cancelled++;
      return ok({stage:'核对来源',parsed:10,total:80,done:10});
    }
    if(p==='/api/import/prepare'){
      const given=++ticket;
      if(slow)await new Promise(r=>setTimeout(r,800));
      return ok({format:'csv',ticket:'test-'+given,rows,importable:rows.length});
    }
    if(p==='/api/import/recheck'){
      const x=req.postDataJSON().rows[0],stem=x.passage?x.passage+'\n\n【问题】\n'+x.stem:x.stem;
      return ok({rows:[question(0,{...x,stem,location:'',original_no:'',source:''})]});
    }
    if(p==='/api/import/confirm'||p==='/api/import/commit-rows'){
      const data=req.postDataJSON();
      if(data.discard){released.push(data.ticket);return ok({discarded:true});}
      commits.push(data);
      if(expired&&data.ticket)return ok({expired:true});
      const total=data.selected_indices.length;
      return ok({atomic_undo:true,job_id:1,bank_id:1,bank_name:'合成检查',total,preview_total:rows.length,
        unselected:rows.length-total,failed:0,skipped:0,inserted:total,updated:0});
    }
    return ok({quiet:true,retry:60,items:[]});
  });
  const find=q=>page.locator(q),click=q=>find(q).first().click(),act=a=>click('[data-act="'+a+'"]');
  const checked=i=>find('[data-pick-row="'+i+'"]');
  const choose=async()=>{
    await page.goto(base+'/#/import');await find('#sourceFile').waitFor({state:'attached'});
    await find('#sourceFile').setInputFiles({name:'合成导入.csv',mimeType:'text/csv',buffer:Buffer.from('题型,题干,答案\n判断,测试,对')});
  };
  const filter=k=>click('[data-act=previewFilter][data-value="'+k+'"]');
  const commit=async()=>{
    await act('chooseTarget');await act('commit');await find('.receipt').waitFor();
  };
  const safe=async()=>{
    const ok=await page.evaluate(()=>{
      const bar=document.querySelector('.action-bar'),last=document.querySelector('#previewList')?.lastElementChild;
      if(!bar||!last)return false;
      window.scrollTo(0,document.documentElement.scrollHeight);
      const b=bar.getBoundingClientRect();
      return !document.querySelector('#dock:not([hidden])')&&b.bottom<=innerHeight-25&&
        last.getBoundingClientRect().bottom+6<=b.top&&document.documentElement.scrollWidth<=innerWidth+1&&
        [...bar.children].every(el=>{
          const rect=el.getBoundingClientRect();
          return el.contains(document.elementFromPoint(rect.x+rect.width/2,rect.y+rect.height/2));
        });
    });
    assert(ok,'底部操作未完整露出');
  };
  try{
    await page.goto(base+'/#/import');await find('#sourceFile').waitFor({state:'attached'});
    await page.evaluate(()=>document.documentElement.style.setProperty('--native-bottom','25px'));
    rows=range(1831).map(i=>question(i)).concat(question(1831,{stem:'第1题',answer:'错'}),
      question(1832,{stem:'第1题'}),question(1833,{stem:'漏填答案',answer:''}));
    await choose();await find('#batchIndex').waitFor();assert.equal(await find('.preview-q').count(),30);
    await safe();await find('#batchIndex').selectOption('1830');
    assert.equal(await find('.preview-q').count(),4);
    assert.match(await find('#previewList').innerText(),/同题异答/);assert.match(await find('#previewList').innerText(),/行重复/);
    await filter('missing');assert.equal(await find('.preview-q').count(),1);
    assert.match(await find('.preview-q').first().innerText(),/漏填答案/);
    await filter('duplicate');assert.equal(await find('.preview-q').count(),2);
    await filter('conflict');assert.equal(await find('.preview-q').count(),2);
    await filter('all');await click('details.group summary');await act('clearChapters');
    assert(await find('[data-act=chooseTarget]').isDisabled());
    await find('[data-pick-chapter="1"]').check();await find('[data-pick-chapter="2"]').check();
    assert.match(await find('#pickedCount').innerText(),/已选 200 题/);
    await click('[data-act=batchChapter][data-value="第2章"]');await act('pickOnly');
    assert.match(await find('#pickedCount').innerText(),/已选 100 题/);
    await find('#batchIndex').selectOption('90');assert.equal(await find('.preview-q').count(),10);
    assert.equal(await find('.preview-q h3').first().innerText(),'第191题');
    await act('editRow');await find('#editStem').fill('校正第191题');await act('editorSave');
    await find('h3').filter({hasText:'校正第191题'}).waitFor();
    assert.match(await find('.preview-origin').first().innerText(),/讲义-191.*讲义第 2 页.*合成教材/);
    expired=true;await act('chooseTarget');assert.match(await find('.pick-confirm').innerText(),/选择 100 题/);
    await act('commit');await find('.receipt').waitFor();
    assert.equal(commits.length,2);
    for(const payload of commits)assert.deepEqual(payload.selected_indices,range(100,100));
    assert.equal(commits[0].edits[0].index,190);assert.equal(commits[0].edits[0].row,192);
    assert.equal(commits[1].rows.length,1834);assert.equal(commits[1].rows[190].stem,'校正第191题');
    assert.equal(commits[1].rows[190].original_no,'讲义-191');
    assert.equal(commits[1].rows[190].location,'讲义第 2 页');
    expired=false;
    rows=range(40).map(i=>question(i));
    for(const [i,kind] of ['reading','word_bank','cloze','listening'].entries()){
      rows[i]=material(i,kind,'材料甲');
      rows[i+30]=material(i+30,kind,'材料甲',i===3?'':'A');
    }
    await choose();await checked(0).waitFor();assert(await checked(3).isDisabled());
    await act('pickNone');await checked(0).check();await checked(1).check();await checked(2).check();
    await find('#batchIndex').selectOption('30');
    for(const i of [30,31,32])assert(await checked(i).isChecked());
    await checked(31).uncheck();assert.match(await find('#pickedCount').innerText(),/已选 4 题/);
    await click('[data-act=editRow][data-index="33"]');await find('#answer').fill('A');
    await find('#editChapter').fill('新章节');await find('#editPassage').fill('修订后的材料');await act('editorSave');
    await find('[data-pick-row="33"]:enabled').waitFor();await checked(33).check();
    await click('details.group summary');await find('[data-pick-chapter="1"]').uncheck();
    assert.match(await find('#pickedCount').innerText(),/已选 4 题/);
    await find('[data-pick-chapter="1"]').check();
    expired=true;
    await commit();assert.deepEqual(commits.at(-1).selected_indices,[0,2,3,30,32,33]);
    assert.equal(commits.at(-1).rows[30].original_group,0);assert.equal(commits.at(-1).rows[33].original_group,3);
    assert(!('original_group' in commits.at(-1).rows[6]));
    expired=false;
    rows=[question(0),question(1,{answer:''}),question(2)];
    await choose();await act('chooseTarget');assert.match(await find('.pick-confirm').innerText(),/1 道错误题会列入失败/);
    await act('commit');await find('.receipt').waitFor();assert.deepEqual(commits.at(-1).selected_indices,[0,1,2]);
    await choose();await checked(0).waitFor();
    await page.evaluate(async()=>{
      const {state}=await import('/static/kit.js');
      Object.assign(state.preview,{kind:'ai',ticket:null,keepSource:true,scans:{images:['first','second'],answers:[false,false],source:[0,0,2]}});
    });
    await find('#previewQuery').fill('讲义-3');await find('#pickRange').filter({hasText:'筛出 1 题'}).waitFor();
    await act('pickOnly');await commit();
    const photo=commits.at(-1);
    assert.deepEqual(photo.selected_indices,[2]);assert.deepEqual(photo.pages.source,[0,0,2]);
    assert.equal(photo.rows[2].source,'照片第 2 页');
    await page.setViewportSize({width:390,height:844});await page.emulateMedia({colorScheme:'dark'});
    rows=range(120).map(i=>question(i,{chapter:'第'+i+'章'}));
    await choose();await find('#batchIndex').waitFor();await safe();await click('details.group summary');
    await find('[data-pick-chapter]').first().waitFor();assert.equal(await find('[data-pick-chapter]').count(),24);
    await find('#chapterQuery').fill('第117章');await click('[data-act=batchChapter][data-value="第117章"]');
    await act('pickOnly');await checked(117).waitFor();assert.equal(await find('.preview-q').count(),1);
    await act('abortPreview');await act('confirm');await find('#sourceFile').waitFor({state:'attached'});
    assert.deepEqual(released,['test-5']);
    slow=true;await choose();await act('cancelParsing');
    await page.waitForTimeout(900);
    assert.equal(cancelled,1);assert.equal(await find('#previewList').count(),0);assert.equal(commits.length,6);
    assert.deepEqual(errors,[]);
    console.log('按章勾选、筛选、四类材料跨页联动、组内错误重验、1834 选 100、票据过期、照片来源映射、回收、取消及底部安全区通过。');
  }catch(e){console.log((await find('body').innerText()).slice(-530),errors);throw e;}
  finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
