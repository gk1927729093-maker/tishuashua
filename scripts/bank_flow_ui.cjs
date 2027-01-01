// 与 bank_updates_test.py 配套，使用临时服务和合成账号验证完整页面交互。
const {chromium}=require('playwright');
const assert=require('node:assert/strict');
const path=require('node:path');
const fs=require('node:fs');
const urls=process.argv.slice(2);
assert.equal(urls.length,5);
assert(urls.every(x=>/^http:\/\/127\.0\.0\.1:\d+$/.test(x)));
const fixture=JSON.parse(process.env.TSS_BANK_FIXTURE);
const dir=process.env.TSS_CAPTURE_DIR;
const errors=[];
const shots=[];
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function screen(browser,base,width,height,dark=false){
  const p=await browser.newPage({viewport:{width,height},isMobile:true,hasTouch:true,locale:'zh-CN',
    colorScheme:dark?'dark':'light',reducedMotion:'no-preference'});
  p.setDefaultTimeout(11000);
  p.on('pageerror',e=>errors.push(e.message));
  await p.route('**/*',route=>new URL(route.request().url()).origin===base?route.continue():route.abort());
  async function goto(route,selector){
    await p.goto(base+'/#/'+route);
    await p.locator('#view:not([inert]) '+selector).first().waitFor();
    await p.evaluate(()=>document.fonts.ready);
  }
  async function shot(name){
    await p.waitForTimeout(460);
    const fit=await p.evaluate(()=>({
      width:document.documentElement.scrollWidth,inner:innerWidth,
      over:[...document.querySelectorAll('.sheet-body,.sheet-foot,.fix-source,.bu-item,.bu-stats,.bu-tools,.bu-notice')]
        .filter(el=>el.offsetWidth&&el.scrollWidth>el.clientWidth+2).map(el=>el.className)
    }));
    assert.equal(fit.width,fit.inner,name);
    assert.deepEqual(fit.over,[],name+' 容器溢出');
    if(dir){
      fs.mkdirSync(dir,{recursive:true});
      await p.screenshot({path:path.join(dir,'flow-'+name+'.png')});
    }
    shots.push(name);
  }
  return {p,goto,shot,click:s=>p.locator(s).last().click(),
    wait:s=>p.locator(s).last().waitFor(),text:s=>p.getByText(s,{exact:true}).last().waitFor()};
}
async function api(base,endpoint,body,method='POST'){
  const r=await fetch(base+'/api/'+endpoint,{method:body?method:'GET',
    headers:{'content-type':'application/json'},body:body?JSON.stringify(body):undefined});
  assert(r.ok,endpoint+' 请求失败 '+r.status);
  return await r.json();
}
async function run(browser){
  const [owner,other,student]=urls;
  const c=await screen(browser,student,390,844);
  const a=await screen(browser,owner,360,800,true);
  await c.goto('bank/'+fixture.bank,'[data-act=detail]');
  await c.click(`[data-act=detail][data-id="${fixture.qid}"]`);
  await c.click('[data-act=reportQuestion]');
  await c.p.locator('#fix-category').selectOption('explanation');
  await c.p.locator('#fix-message').fill('建议补充余数，用除法说明这是奇数。');
  await c.shot('report');
  await c.click('[data-fix=submit]');
  await c.p.locator('#fix-message').waitFor({state:'detached'});
  await a.goto('cloud','[data-bank-tools]');
  await a.click('[data-act=manageAccount]');
  await a.click('[data-act=manageDevices]');
  await a.wait('.dc-device');
  await a.shot('devices');
  await a.p.reload();
  await a.goto('admin','[data-act=correctionCenter]');
  await a.click('[data-act=correctionCenter][data-scope=review]');
  await a.wait('.fix-ticket');
  await a.shot('inbox');
  await a.click('.fix-ticket');
  const explanation='3 除以 2，商 1 余 1，所以 3 是奇数。';
  await a.p.locator('#fix-explanation').fill(explanation);
  await a.p.locator('#fix-reason').fill('已补充计算过程。');
  await a.click('[data-fix=approve]');
  await a.wait('.correction-sheet [data-act=confirm]');
  await a.shot('approve');
  await a.click('.correction-sheet [data-act=confirm]');
  await a.p.locator('#fix-explanation').waitFor({state:'detached'});
  await c.p.reload();
  await c.p.setViewportSize({width:320,height:640});
  await c.goto('home','[data-bank-notice]:not([hidden])');
  await c.p.evaluate(async()=>{
    const r=document.documentElement.style;
    r.setProperty('--native-top','30px');r.setProperty('--native-bottom','24px');
    await new Promise(ok=>requestAnimationFrame(()=>requestAnimationFrame(ok)));
  });
  assert(await c.p.evaluate(()=>document.querySelector('#dock').getBoundingClientRect().top-
    document.querySelector('.start-btn').getBoundingClientRect().bottom>8),'更新通知不能挤压开始按钮');
  await c.p.evaluate(()=>{for(const side of ['top','bottom'])document.documentElement.style.removeProperty('--native-'+side);});
  await c.p.setViewportSize({width:390,height:844});
  await c.goto('banks','[data-bank-notice]');
  await c.shot('notice');
  await c.click('[data-bank-notice]');
  const bankRequest=(req,action)=>req.url().endsWith('/api/cloud/bank-updates')&&req.method()==='POST'&&req.postDataJSON().action===action;
  const preview=c.p.waitForResponse(r=>bankRequest(r.request(),'preview'));
  await c.click('[data-op=preview]');
  await c.wait('[data-op=apply]');
  const {impact}=await (await preview).json();
  if(impact){
    assert(impact.impact_id);
    const i=impact.items.findIndex(item=>item.qid===fixture.qid);
    assert(i>=0&&impact.items[i].affected&&impact.items[i].bookmarked);
    const row=c.p.locator(`.bu-question[data-row="${i}"]`);
    await row.locator('summary').click();
    const pair=row.locator('.bu-field').filter({has:c.p.getByRole('heading',{name:'解析',exact:true})}).locator('.bu-pair');
    await pair.waitFor({state:'visible'});
    await pair.scrollIntoViewIfNeeded();
    const next=await pair.locator('p').last().textContent();
    assert(next.includes('商 1 余 1')&&next.includes(explanation));
    assert(!(await row.innerText()).includes('仅自己可见的学习笔记'));
  }else{
    assert((await c.p.locator('.bu-example').innerText()).includes('商 1 余 1'));
  }
  await c.shot('diff');
  const applying=c.p.waitForRequest(req=>bankRequest(req,'apply'));
  await c.click('[data-op=apply]');
  assert.equal((await applying).postDataJSON().impact_id,impact?.impact_id);
  await c.text('题库已更新');
  assert.equal((await api(student,'questions/'+fixture.qid)).question.explanation,explanation);
  assert((await api(student,'questions/'+fixture.qid)).question.bookmarked);
  await c.click('[data-op=close]');
  await c.goto('cloud','[data-bank-tools]');
  await c.shot('cloud');
  await c.click('[data-act=correctionCenter]');
  await c.wait('.fix-ticket');
  await c.p.locator('.fix-ticket').filter({hasText:'建议补充余数'}).click();
  await c.text('已补充计算过程。');
  await c.shot('reply');
  const title='地理 · 期末复习';
  const bank=(await api(owner,'banks',{name:title})).id;
  const one=(await api(owner,'banks/'+bank+'/questions',{qtype:'judge',stem:'经线连接南北两极。',answer:'对'})).question.id;
  await a.p.reload();
  await a.goto('cloud','[data-bank-tools]');
  await a.click('[data-bank-tools] [data-tab=backups]');
  await a.wait('[data-op=toggle]');
  await a.shot('backups');
  const row=a.p.locator('.bu-item').filter({hasText:title}).first();
  await row.locator('[data-op=toggle]').click();
  await a.click('[data-op=enable]');
  await a.text('已备份到私有云端');
  await a.click('[data-op=close]');
  await a.p.locator('.bu-sheet').waitFor({state:'detached'});
  await a.p.evaluate(async id=>{
    const {api}=await import('/static/kit.js');
    await api('questions/'+id,{explanation:'经线连接两极。'},'PATCH');
  },one);
  const start=Date.now();
  let saved=false;
  while(Date.now()-start<14000){
    if((await api(owner,'cloud/remote')).banks.some(x=>x.name===title&&x.revision>1&&!x.published)){
      saved=true;break;
    }
    await sleep(360);
  }
  assert(saved,'页面前台修改题目后应自动备份');
  const b=await screen(browser,other,320,680);
  await b.goto('cloud','[data-bank-tools]');
  await b.click('[data-bank-tools] [data-tab=restore]');
  await b.wait('[data-op=restore]');
  await b.shot('restore');
  await b.p.locator('.bu-item').filter({hasText:title}).locator('[data-op=restore]').click();
  await b.text('恢复完成');
  const restored=(await api(other,'banks')).banks.find(x=>x.name===title);
  assert.equal(restored.question_count,1);
  const newId=(await api(other,'banks/'+restored.id+'/questions')).items[0].id;
  assert.equal((await api(other,'questions/'+newId)).question.explanation,'经线连接两极。');
  assert.deepEqual(errors,[]);
  console.log('纠错、核定发布、原地更新、反馈回复、自动备份和换机恢复交互通过。检查界面数',shots.length);
}
(async()=>{
  const browser=await chromium.launch({headless:true,executablePath:process.env.TSS_BROWSER||undefined});
  try{await run(browser)}finally{await browser.close()}
})().catch(e=>{console.error('已验证界面',shots);console.error(e);process.exitCode=1;});
