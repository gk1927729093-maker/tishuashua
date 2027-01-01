// node scripts/plaza_quality_ui.cjs。所有请求均在浏览器内响应，不连接账号服务。
'use strict';
const assert=require('node:assert/strict'),path=require('node:path'),fs=require('node:fs');
const {chromium}=require('playwright');
const files=path.join(__dirname,'../static');
const base='http://127.0.0.1:18920';
const account={username:'合成账号',account_id:7,device_id:3,default_url:base,base_url:base,configured:true,has_token:true};
const imageDir=process.env.TSS_QUALITY_SHOTS;
const edge='C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';

async function testAdmin(browser){
  const p=await browser.newPage({viewport:{width:1280,height:900},locale:'zh-CN',reducedMotion:'reduce'});
  p.setDefaultTimeout(4200);
  const errors=[],folder=path.join(files,'../web-admin');
  const quality={votes:2,average:4.5,subscriptions:1,favorites:3,feedback:1};
  const bank={id:53,name:'模拟题库',revision:7,author:'合成发布者',question_count:1,downloads:12,size:2048,quality};
  const msg='第二章 <排版示例> 缺少插图。';
  const page={limit:20,total:1,page:1,pages:1};
  p.on('pageerror',e=>errors.push(e.message));
  await p.route('**/*',r=>{
    const u=new URL(r.request().url()),n=u.pathname;
    if(u.origin!==base){errors.push('已拦截外部请求');return r.abort();}
    if(n==='/admin/orbit.webp')return r.fulfill({path:path.join(files,'orbit.webp')});
    if(/^\/admin\/(?:[\w.-]+)?$/.test(n))return r.fulfill({path:path.join(folder,n==='/admin/'?'index.html':path.basename(n))});
    if(n==='/admin/api/session')return r.fulfill({json:{id:1,username:'本地站主',role:'owner',csrf:'synthetic',remaining:600,idle:600}});
    if(n==='/admin/api/banks')return r.fulfill({json:{...page,items:[bank]}});
    if(n==='/admin/api/questions')return r.fulfill({json:{...page,...bank,quality:{...quality,comments:[{category:'format',message:msg}]},items:[{position:0,qtype:'judge',stem:'合成题干',answer:'对'}]}});
    return r.fulfill({json:{items:[],total:0}});
  });
  await p.goto(base+'/admin/#/banks');
  await p.locator('[data-act=open-bank]').first().click();
  await p.locator('.bank-quality summary').click();
  const panel=p.locator('.bank-quality');
  assert.match(await panel.innerText(),/4\.5 星 · 2 人评分 · 1 条反馈/);
  assert.match(await panel.innerText(),/3 人收藏，1 人订阅/);
  assert((await panel.innerText()).includes(msg));
  for(const width of [1280,320]){
    await p.setViewportSize({width,height:width===320?680:900});
    await panel.scrollIntoViewIfNeeded();
    assert(await panel.evaluate(e=>e.scrollWidth<=e.clientWidth+1));
    if(imageDir)await p.screenshot({path:path.join(imageDir,'quality-admin-'+width+'.png')});
  }
  assert.deepEqual(errors,[]);
  await p.close();
}

async function main(){
  const browser=await chromium.launch({executablePath:process.env.TSS_BROWSER||(fs.existsSync(edge)?edge:undefined),headless:true,args:['--no-first-run','--disable-background-networking']});
  try{
    const p=await browser.newPage({viewport:{width:390,height:844},locale:'zh-CN',reducedMotion:'reduce',isMobile:true,hasTouch:true});
    p.setDefaultTimeout(3800);
    const errors=[],writes=[];
    let legacy=false,denied=false,missing=0;
    const q={revision:6,average:4.5,votes:2,rating:0,favorite:false,subscribed:false,updated:false};
    const summary=scope=>({scope,favorites:+q.favorite,subscriptions:+q.subscribed,updates:+q.updated,unavailable:missing});
    p.on('pageerror',e=>errors.push(e.message));
    await p.addInitScript(()=>localStorage.setItem('ts_updateAlerts','off'));
    await p.route('**/*',r=>{
      const req=r.request(),url=new URL(req.url()),n=url.pathname;
      if(url.origin!==base){errors.push('已拦截外部请求');return r.abort();}
      if(n==='/'||n==='/favicon.svg'||/^\/static\/[\w.-]+$/.test(n))return r.fulfill({path:path.join(files,n==='/'?'index.html':path.basename(n))});
      if(n==='/api/settings/cloud'||n==='/api/cloud/profile')return r.fulfill({json:account});
      if(n==='/api/cloud/plaza'){
        const scope=url.searchParams.get('scope'),show=legacy||scope==='all'||summary(scope)[scope];
        const bank={id:53,name:'中国近现代史纲要 · 期末复习',description:'按章节整理，含答案和解析。',size:218001,question_count:184,downloads:36,updated_at:'2026-12-29',color:'blue'};
        if(!legacy)Object.assign(bank,{quality:q,update_bank:q.updated?12:null});
        return r.fulfill({json:{banks:show?[bank]:[],total:show?1:0,page_size:20,page:1,quality:legacy?undefined:summary(scope)}});
      }
      if(n==='/api/cloud/plaza/quality'){
        const data=req.postDataJSON();
        writes.push(data);
        if(denied)return r.fulfill({status:401,json:{error:'登录失效'}});
        switch(data.action){
          case 'favorite':q.favorite=data.enabled;break;
          case 'subscribe':q.subscribed=data.enabled;if(!q.subscribed)q.updated=false;break;
          case 'rate':q.votes=3;q.rating=data.rating;q.average=Math.round((9+q.rating)*10/3)/10;break;
          case 'feedback':q.feedback={category:data.category,message:data.message};break;
          case 'seen':q.updated=false;break;
          case 'clear_unavailable':missing=0;break;
          default:errors.push('未知操作 '+data.action);
        }
        return r.fulfill({json:{ok:true,quality:q,summary:summary('all')}});
      }
      if(n==='/api/update')return r.fulfill({json:{quiet:true,retry:240}});
      if(n==='/api/cloud/bank-updates')return r.fulfill({json:{updates:[],backups:[],candidates:[],restore:[]}});
      if(n.startsWith('/api/'))return r.fulfill({json:{automatic:false,items:[]}});
      return r.abort();
    });
    const loc=sel=>p.locator(sel).first(),wait=sel=>loc(sel).waitFor(),click=sel=>loc(sel).click();
    const op=tag=>click('[data-act=plazaQuality][data-op='+tag+']');
    const snap=async name=>{
      const sizes=await p.evaluate(()=>[document.documentElement.scrollWidth,innerWidth]);
      assert.equal(sizes[0],p.viewportSize().width,name+' 页面溢出');
      assert.equal(sizes[1],p.viewportSize().width,name+' 视口宽度');
      if(imageDir){fs.mkdirSync(imageDir,{recursive:true});await p.screenshot({path:path.join(imageDir,name+'.png'),animations:'disabled'});}
    };
    await p.goto(base+'/#/plaza');await wait('.pq-card');await snap('plaza-390');
    await op('favorite');await wait('[data-op=favorite][aria-pressed=true]');
    await click('[data-scope=favorites]');await wait('[data-scope=favorites][aria-pressed=true]');
    assert.equal(await p.locator('.plaza-card').count(),1);
    await op('subscribe');await wait('[data-op=subscribe][aria-pressed=true]');
    await op('review');await wait('.pq-sheet');await click('[data-rating="2"]');
    await wait('[data-rating="2"][aria-pressed=true]');
    await click('[data-rating="5"]');await wait('[data-rating="5"][aria-pressed=true]');
    assert.match(await loc('#pqRating').innerText(),/3 人评分.*5 星/);
    await op('feedback');await wait('#pqError');
    await p.fill('#pqMessage','第三章的材料重复了。');await p.selectOption('#pqCategory','duplicate');
    await op('feedback');await loc('.pq-sheet').waitFor({state:'detached'});
    assert.equal(q.feedback.message,'第三章的材料重复了。');
    await op('review');assert.equal(await p.inputValue('#pqMessage'),q.feedback.message);
    await p.setViewportSize({width:320,height:640});await p.emulateMedia({colorScheme:'dark'});await snap('feedback-320');
    await p.keyboard.press('Escape');await loc('.pq-sheet').waitFor({state:'detached'});
    q.revision++;q.updated=true;
    await click('[data-act=reloadPlaza]');await wait('.pq-updates');
    await click('[data-scope=updates]');await wait('[data-op=seen]');
    assert.equal(await loc('.pq-revision [data-act=openBankUpdates]').getAttribute('data-bank-id'),'12');
    await snap('revision-320');
    await op('seen');await wait('#plazaList .empty');
    await click('.pq-updates');await wait('[data-op=subscribe][aria-pressed=true]');
    await op('subscribe');await wait('#plazaList .empty');
    missing=1;await click('[data-act=reloadPlaza]');await wait('.pq-hidden');await op('clear_unavailable');
    await click('[data-act=confirm]');await loc('.pq-hidden').waitFor({state:'detached'});
    assert(writes.every(x=>x.action==='clear_unavailable'||x.remote_id===53&&x.revision>=6));
    assert(!JSON.stringify(writes).match(/account_id|username|question_id|note|user_answer/));
    legacy=true;await p.reload();await wait('.plaza-card');
    assert.equal(await p.locator('.pq-card,#pqHeader').count(),0);
    assert(await loc('[data-act=plazaTrial]').isVisible());
    assert(await loc('[data-act=getPlazaBank]').isVisible());
    legacy=false;denied=true;await p.reload();await wait('.pq-card');await op('favorite');await wait('#plazaLogin');
    assert.equal(await p.locator('#plazaList,.pq-card').count(),0);
    assert.deepEqual(errors,[]);
    await testAdmin(browser);
    console.log('后台匿名反馈、评分修改、收藏筛选、订阅修订、反馈编辑、已读和撤回清理、旧服务降级与会话失效均通过。');
  }finally{await browser.close();}
}
main().catch(error=>{console.error(error);process.exitCode=1;});
