// 复用 impact25_test.py 的临时服务和真实接口。更新由 Python 确认，浏览器只核对界面。
const {chromium}=require('playwright');
const assert=require('node:assert/strict');
const path=require('node:path'),fs=require('node:fs');
const [base,phase]=process.argv.slice(2);
assert(/^http:\/\/127\.0\.0\.1:\d+$/.test(base)&&['preview','retained'].includes(phase));
const data=JSON.parse(process.env.TSS_IMPACT_FIXTURE),out=process.env.TSS_CAPTURE_DIR;
const before=phase==='preview',endpoint=base+'/api/cloud/bank-updates';
const action=before?'impact':'retained';
const edge=[process.env.TSS_BROWSER,...['ProgramFiles(x86)','ProgramFiles','LOCALAPPDATA']
  .map(k=>path.join(process.env[k]||'','Microsoft','Edge','Application','msedge.exe'))]
  .find(s=>s&&/msedge\.exe$/i.test(s)&&fs.existsSync(s));

async function run(browser){
  const ctx=await browser.newContext({viewport:before?{width:390,height:844}:{width:360,height:800},
    locale:'zh-CN',isMobile:true,hasTouch:true,serviceWorkers:'block',deviceScaleFactor:2});
  const errors=[];
  await ctx.route('**/*',route=>{
    const req=route.request();
    if(new URL(req.url()).origin!==base)return route.abort();
    if(req.url()===endpoint&&req.postDataJSON().action==='apply'){
      errors.push('界面核对时意外请求更新');
      return route.abort();
    }
    return route.continue();
  });
  if(ctx.routeWebSocket)await ctx.routeWebSocket('**/*',ws=>ws.close());
  const page=await ctx.newPage();
  page.on('pageerror',e=>errors.push(e.message));
  page.setDefaultTimeout(11000);
  const sheet=page.locator('.bu-sheet').last(),cards=sheet.locator('details.bu-question');
  const op=name=>sheet.locator('[data-op="'+name+'"]');
  const button=filter=>sheet.locator('[data-op=filter][data-value="'+filter+'"]');
  const totals={all:before?data.total:data.retained,mine:before?data.mine:data.related,pending:data.retained};
  async function capture(name){
    await page.evaluate(()=>document.fonts.ready);
    await page.waitForTimeout(320);
    const over=await sheet.evaluate(el=>[el,...el.querySelectorAll('.sheet-body,.bu-review,.bu-pair,.bu-pages,.bu-stats,.bu-question')]
      .filter(n=>n.offsetWidth&&n.scrollWidth>n.clientWidth+2).map(n=>n.className));
    assert.deepEqual(over,[],name+' 横向溢出');
    assert.doesNotMatch(await sheet.textContent(),/只在本机保存的合成笔记|仅本人填写的合成错答/);
    if(out){
      fs.mkdirSync(out,{recursive:true});
      await page.screenshot({path:path.join(out,'impact25-'+name+'.png')});
    }
  }
  async function show(trigger,method,filter='all',offset=0){
    const [res]=await Promise.all([page.waitForResponse(r=>{
      if(r.url()!==endpoint)return false;
      const req=r.request().postDataJSON();
      return req.action===method&&(req.filter||'all')===filter&&(req.offset||0)===offset;
    }),trigger.tap()]);
    assert.equal(res.status(),200,method);
    const result=await res.json(),part=method==='preview'?result.impact:result;
    assert.equal(part.matched,totals[filter]);
    assert.equal(part.offset,offset);
    const range=`${offset+1} 至 ${offset+part.items.length} 题，共 ${part.matched} 题`;
    await sheet.getByText(range,{exact:true}).waitFor();
    assert.equal(await button(filter).getAttribute('aria-pressed'),'true');
    for(const [key,count] of Object.entries(totals))assert.equal(await button(key).locator('small').innerText(),String(count));
    assert.equal(await cards.count(),part.items.length);
    assert.equal(await op('apply').count(),Number(before));
    const titles=part.items.map(x=>(x.after||x.before).stem.split('【问题】').at(-1).trim());
    assert.deepEqual(await cards.locator('summary strong').allTextContents(),titles);
    if(filter==='mine'){
      assert(part.items.every(x=>x.affected));
      assert.equal(await cards.filter({has:page.locator('.bu-marks span')}).count(),part.items.length);
    }
    if(!before||filter==='pending'){
      assert(part.items.every(x=>x.pending&&x.kind==='retained'));
      assert.equal(await cards.locator('.bu-marks b').count(),part.items.length);
    }
    return part;
  }
  async function walk(first,filter){
    const pages=[first],keys=first.items.map(x=>x.qid);
    while(pages.at(-1).next!=null){
      const offset=pages.at(-1).next;
      assert.equal(offset,keys.length);
      const next=await show(op('next'),action,filter,offset);
      assert(next.items.length);
      keys.push(...next.items.map(x=>x.qid));
      pages.push(next);
    }
    assert(pages.length>=2);
    assert.equal(new Set(keys).size,totals[filter]);
    assert.equal(keys.length,totals[filter]);
    assert(await op('next').isDisabled());
    await capture(before?'mine-last':'retained-last');
    for(const prev of pages.slice(0,-1).reverse()){
      const again=await show(op('prev'),action,filter,prev.offset);
      assert.deepEqual(again.items,prev.items);
    }
    assert(await op('prev').isDisabled());
  }
  await page.goto(base+'/#/cloud');
  await page.locator('#view:not([inert]) [data-bank-tools] [data-tab=updates]').tap();
  const row=sheet.locator('.bu-item').filter({hasText:data.title});
  const entry=row.locator(before?'[data-op=preview]':'[data-op=retained]');
  await entry.waitFor();
  if(!before){
    await sheet.getByText('更新后待处理',{exact:true}).waitFor();
    await capture('retained-entry');
  }
  const all=await show(entry,phase);
  await capture(before?'preview':'retained');
  if(!before){
    const kept=cards.filter({hasText:data.kept});
    assert.match(await kept.locator('.bu-kind').innerText(),/原第\s*20\s*题/);
    await walk(all,'all');
  }
  const mine=await show(button('mine'),action,'mine');
  await capture(before?'mine':'retained-mine');
  if(before){
    const card=cards.filter({hasText:data.question});
    await card.locator('summary').tap();
    const answer=card.locator('.bu-field').filter({has:page.locator('h4',{hasText:/^答案$/})});
    await answer.locator('.bu-pair').waitFor();
    assert.deepEqual(await answer.locator('small').allTextContents(),['原来','新版']);
    assert.deepEqual(await answer.locator('mark').allTextContents(),['对','错']);
    assert((await card.innerText()).includes(data.revised));
    assert((await card.locator(':scope > summary').innerText()).includes('错题'));
    await card.evaluate(n=>n.scrollIntoView({block:'center',behavior:'instant'}));
    await capture('answer');
    await walk(mine,'mine');
    await show(button('pending'),action,'pending');
    await capture('pending');
  }else{
    const first=cards.first();
    await first.locator('summary').tap();
    await first.locator('.bu-field').first().waitFor();
    assert.match(await first.innerText(),/保留在本机/);
    await first.evaluate(n=>{
      const body=n.closest('.sheet-body');
      body.scrollTop+=n.getBoundingClientRect().top-body.querySelector('.bu-filters').getBoundingClientRect().bottom-8;
    });
    await capture('retained-detail');
  }
  assert.deepEqual(errors,[]);
  console.log('Edge 回环移动界面验收通过',phase,totals);
}
(async()=>{
  const browser=await chromium.launch({headless:true,...(edge?{executablePath:edge}:{channel:'msedge'}),
    args:['--disable-background-networking','--disable-component-update','--disable-sync','--disable-extensions',
      '--proxy-server=http://127.0.0.1:1','--proxy-bypass-list=127.0.0.1','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
  try{await run(browser);}finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
