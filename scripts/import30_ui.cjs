// 由 import30_test.py 驱动，调用实际编译进独立客户端的本机接口，不访问模型或外部服务。
const assert=require('node:assert/strict');
const {chromium}=require('playwright');
const [base,file]=process.argv.slice(2);
if(!/^http:\/\/127\.0\.0\.1:\d+$/.test(base))throw Error('仅允许访问独立回环客户端');
const cases=[
  ['1','单选','质检合成一','甲','乙','','A','误选 B 不正确。','甲'],
  ['3','单选','质检合成二','白','黑','','A','故选 B。','甲'],
  ['4','单选','质检合成三','甲','甲','','B','正确答案是 B。','甲'],
  ['5','单选','质检合成四','东','','西','A','请排除 C 项。','甲'],
  ['6','单选','质检合成五','丙','丁','','','待核对','甲'],
  ['7','单选','质检合成一','甲','乙','','A','答案为 A。','甲'],
  ['8','单选','质检合成一','甲','乙','','B','答案为 B。','甲'],
  ['18','单选','质检合成八','甲','乙','','A','正确答案不是 B。','乙'],
  ['19','多选','质检合成九','甲','乙','丙','AB','正确答案为 B、A。','乙'],
  ['20','多选','质检合成十','甲','乙','丙','AB','应选 A、C。','乙'],
  ['21','判断','质检合成十一','','','','错','正确答案是对。','乙'],
  ['22','填空','质检合成十二____','','','','甲','答案为 B。','乙']
];
const csv=['原题号,题型,题干,选项A,选项B,选项C,答案,解析,章节',...cases.map(row=>row.join(','))].join('\r\n');
const errors=[];
async function test(browser){
  const p=await browser.newPage({viewport:{width:320,height:640},isMobile:true,hasTouch:true,locale:'zh-CN',reducedMotion:'reduce'});
  p.setDefaultTimeout(5500);
  let parsed;
  p.on('pageerror',e=>errors.push(e.message));
  await p.route('**/*',r=>{
    const url=new URL(r.request().url());
    if(url.origin!==base||/^\/api\/(ai\/|import\/ai|cloud\/)/.test(url.pathname)){
      errors.push('出现无关请求 '+url.pathname);return r.abort();
    }
    if(/^\/api\/(update|announcements)/.test(url.pathname))return r.fulfill({json:{quiet:true,items:[],retry:60}});
    if(url.pathname==='/api/import/prepare'){
      return r.fetch().then(async response=>{
        parsed=await response.json();
        await r.fulfill({response});
      });
    }
    return r.continue();
  });
  const at=q=>p.locator(q),act=name=>at('[data-act="'+name+'"]').first().click();
  const filter=key=>at('[data-act=previewFilter][data-value="'+key+'"]').click();
  const list=at('#previewList .preview-q'),sheet=at('.quality-sheet'),source=at('.quality-source pre');
  const api=async(path,data)=>{
    const response=await p.request.post(base+'/api/'+path,{data});
    assert(response.ok(),path+' 请求失败 '+response.status());
    return response.json();
  };
  async function prepare(input){
    await p.goto(base+'/#/import');
    await at('#sourceFile').waitFor({state:'attached'});
    parsed=null;
    await at('#sourceFile').setInputFiles(input);
    await list.first().waitFor();
    return parsed;
  }
  async function shape(){
    const issues=await p.evaluate(()=>[document.documentElement,...document.querySelectorAll('.quality-panel,.quality-filters button,.quality-source,.quality-notes,.quality-sheet,.quality-editor')].filter(el=>el.clientWidth>0&&el.scrollWidth>el.clientWidth+1).map(el=>el.className));
    assert.deepEqual(issues,[]);
  }
  try{
    const staged=await prepare({name:'质检合成.csv',mimeType:'text/csv',buffer:Buffer.from(csv)});
    assert.equal(staged.rows.length,12);
    assert.equal(await list.count(),12);
    await shape();
    for(const [key,n] of Object.entries({gap:1,explain:3,option:2,missing:1,conflict:2,duplicate:2})){
      await filter(key);assert.equal(await list.count(),n,key);
      assert.match(await at('#pickedCount').innerText(),/已选 12 题/);
    }
    await filter('conflict');await act('compareSource');
    await sheet.waitFor();
    assert.equal(await sheet.locator('article').count(),2);
    assert.match(await source.first().innerText(),/质检合成一/);
    assert.match(await source.last().innerText(),/答案为 B/);
    await shape();
    await sheet.locator('[data-act=dismiss]').last().click();await sheet.waitFor({state:'detached'});
    await filter('gap');
    assert.match(await list.first().innerText(),/原题号 2 是否遗漏/);
    await act('compareSource');await sheet.locator('.sheet-foot [data-act=reviseSource]').click();
    await at('.quality-editor summary').click();
    await p.waitForFunction(()=>document.querySelector('.quality-editor pre')?.textContent);
    assert.match(await at('.quality-editor pre').innerText(),/质检合成二/);
    await at('#answer').fill('B');await act('editorSave');
    await at('#answer').waitFor({state:'detached'});
    await filter('explain');
    assert.equal(await list.count(),2);
    await filter('gap');
    assert.equal(await list.first().locator('.preview-ans b').innerText(),'B');
    await act('editRow');await at('.quality-editor summary').click();
    await p.waitForFunction(()=>document.querySelector('.quality-editor pre')?.textContent);
    assert.match(await at('.quality-editor pre').innerText(),/,A,故选 B/);
    await p.keyboard.press('Escape');await at('#answer').waitFor({state:'detached'});
    await filter('all');
    await act('chooseTarget');
    assert.match(await at('.pick-confirm').innerText(),/1 道错误题会列入失败明细/);
    const response=p.waitForResponse(r=>r.url().endsWith('/api/import/confirm'));
    await act('commit');
    const res=await response;
    const data=await res.json();
    assert.deepEqual(res.request().postDataJSON().selected_indices,cases.map((_,i)=>i));
    assert.equal(data.failed,1);assert.equal(data.report.failed_rows[0].row,6);assert(data.atomic_undo);
    assert.equal(data.inserted+data.skipped+data.failed+data.updated,12);
    const practice=await api('practice/start',{bank_id:data.bank_id,mode:'memorize'});
    assert.equal(practice.questions.find(q=>q.stem==='质检合成二').answer,'B');
    await api('import/undo/'+data.job_id,{});
    await p.setViewportSize({width:390,height:844});
    await p.emulateMedia({colorScheme:'dark'});
    const doc=await prepare(file);
    assert.equal(doc.rows.length,2);
    assert.equal(doc.rows[1].original_no,'3');
    await filter('gap');await act('compareSource');
    await p.waitForFunction(()=>document.querySelector('.quality-source pre')?.textContent.includes('合成判断乙'));
    assert.match(await source.first().innerText(),/答案：错/);
    assert(!/合成判断甲/.test(await source.first().innerText()));
    assert.match(await source.last().innerText(),/合成判断甲/);
    await shape();
    await sheet.locator('[data-act=dismiss]').last().click();await sheet.waitFor({state:'detached'});
    const discard=p.waitForResponse(r=>r.url().endsWith('/api/import/confirm'));
    await act('abortPreview');await act('confirm');await discard;
    assert.equal((await api('import/original',{ticket:doc.ticket,index:0})).text,null);
    const large=await p.evaluate(async()=>{
      const {indexPreview,selectedIndices,selection}=await import('/static/import-pick.js');
      const options=['甲','乙','丙','丁'].map((text,i)=>({key:'ABCD'[i],text}));
      const rows=Array.from({length:30000},(_,i)=>({row:i+2,original_no:String(i+1),qtype:'single',chapter:'合成',
        stem:'合成第 '+i+' 题',answer:'A',options,explanation:'结合条件即可得出结论。',fingerprint:String(i),status:'ok',warnings:[]}));
      rows[25].explanation='答案为 B，因为这里的前提不同。';
      rows[31].explanation='误选 C。正确答案是选项 A。';
      rows[32].explanation='因此选择 C。';
      rows[37].explanation='答案不是 D。';
      rows[38].explanation='答案应为 B。正确答案是 A。';
      rows[29800].options=[options[0],options[3]];
      rows[29900].original_no='３１０００';
      const x={rows,filter:'quality',query:'',chapter:null};
      const start=performance.now();indexPreview(x);
      const elapsed=Math.round(performance.now()-start);
      const found=selection(x);
      x.picked[10]=0;
      rows[25].answer='B';
      rows[29800].options=options;
      indexPreview(x);
      return {elapsed,found,remaining:selection(x),selected:selectedIndices(x).length};
    });
    assert.deepEqual(large.found,[25,32,29800,29900]);
    assert.deepEqual(large.remaining,[32,29900]);
    assert.equal(large.selected,29999);
    console.log('本轮 30,000 题前端索引耗时 '+large.elapsed+' ms，修正重检仍保留勾选。');
    assert.deepEqual(errors,[]);
    console.log('通过 320 浅色与 390 深色。跳号、明确矛盾、缺项重项、重复、异答、对照修改、坏题明细、真实撤销及原稿释放均正常。');
  }catch(e){console.log((await at('body').innerText()).slice(-600),errors);throw e;}
}
(async()=>{
  const browser=await chromium.launch({headless:true,executablePath:process.env.TSS_BROWSER||undefined,args:['--disable-background-networking']});
  try{await test(browser);}finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
