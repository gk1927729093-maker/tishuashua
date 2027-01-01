// 仅在回环测试服务使用，凭据从标准输入接收，日志和截图不保存密码、邀请码。
const {chromium}=require('playwright'),assert=require('node:assert/strict'),fs=require('fs'),path=require('path');
const {base,owner,staff}=JSON.parse(fs.readFileSync(0,'utf8'));
assert(/^http:\/\/127\.0\.0\.1:\d+\/admin\/$/.test(base));
const out=process.env.TSS_CAPTURE_DIR;
if(out)fs.mkdirSync(out,{recursive:true});
const mode=process.env.TSS_WEB_CHECK;
async function test(browser){
  const context=await browser.newContext({viewport:{width:1440,height:960},locale:'zh-CN',colorScheme:'light',reducedMotion:'reduce'});
  const p=await context.newPage(),issues=[];
  p.setDefaultTimeout(10000);
  p.on('pageerror',e=>issues.push(e.message.slice(0,125)));
  p.on('console',m=>{if(m.type()==='error'&&!m.text().startsWith('Failed to load resource'))issues.push(m.text().slice(0,140))});
  p.on('request',r=>{if(!r.url().startsWith(base))issues.push('unexpected request')});
  const $=s=>p.locator(s).first(),click=async s=>$(s).click(),wait=async s=>$(s).waitFor({state:'visible'}),fill=async(s,t)=>$(s).fill(t);
  const shot=async(name,fullPage=false)=>{
    if(!out)return;
    if(await p.locator('.codes').count()||await p.locator('input[name="password"]').evaluateAll(nodes=>nodes.some(x=>!!x.value)))return;
    await p.screenshot({path:path.join(out,name+'.png'),fullPage,animations:'disabled'});
  };
  const viewport=async(w,h=860)=>{await p.setViewportSize({width:w,height:h});await p.waitForTimeout(155)};
  const nav=async view=>{
    if(p.viewportSize().width<=1050)await click('[data-act=menu]');
    await click('[data-route='+view+']');
    // 列表页共用 .listing。等 hashchange 切到目标路由，再检查该页的加载状态。
    await p.locator('#rail [aria-current="page"][data-route="'+view+'"]').waitFor({state:'attached'});
    await wait('#view:not([aria-busy]) '+(view==='overview'?'.trend':view==='release'?'.file-grid':'.listing'));
    assert.equal(await $('#rail [aria-current]').getAttribute('data-route'),view);
  };
  const login=async user=>{
    await wait('#sign-in');
    await fill('#sign-in [name=username]',user.username);
    await fill('#sign-in [name=password]',user.password);
    await click('#sign-in [type=submit]');
    await wait('.kpi');
  };
  const close=async()=>{await click('[data-act=close-panel]');await p.locator('#panel').waitFor({state:'hidden'})};
  const yes=async(password='')=>{
    if(password)await fill('#confirm input',password);
    await click('#confirm [type=submit]');
    await p.locator('#confirm').waitFor({state:'hidden'});
  };
  const check=async(label)=>{
    const bugs=await p.evaluate(()=>{
      const w=window.innerWidth;
      const sel=['.plot','.table-wrap','.dialog-scroll','.dialog-foot','.card','.login-box','.filters','.actions','.kpi','.heading','.cell-main'];
      const bad=Array.from(document.querySelectorAll(sel.join(','))).filter(e=>e.clientWidth>0&&e.scrollWidth>e.clientWidth+3).map(e=>e.className+' '+e.clientWidth+'/'+e.scrollWidth);
      if(document.documentElement.scrollWidth>w+1)bad.push('page '+w);
      return bad;
    });
    assert.deepEqual(bugs,[],label+' layout '+bugs.join(','));
    assert.deepEqual(issues,[]);
  };
  try{
    await p.goto(base);
    await wait('#sign-in');
    await check('login');await shot('login');
    await viewport(390,844);await shot('login-mobile');await check('mobile login');
    await viewport(1440,960);await login(owner);
    await check('dashboard');await shot('overview',true);
    assert.equal(await $('.kpi:nth-child(2)>strong').textContent(),'149');
    await click('[data-days="30"]');await click('[data-series=active]');
    assert.equal(await $('.plot').getAttribute('aria-valuemax'),'30');
    await $('.plot').focus();await p.keyboard.press('ArrowLeft');
    assert.equal(await $('.plot').getAttribute('aria-valuenow'),'29');
    await p.reload();await wait('.trend');
    await viewport(390,844);await shot('overview-mobile',true);await check('mobile overview');
    await click('[data-act=menu]');await shot('nav-mobile');await p.keyboard.press('Escape');
    await viewport(1366,900);
    await nav('members');await check('members');await shot('members');
    await fill('#search input','初晴');await p.keyboard.press('Enter');await wait('.data-table tbody tr:only-child');
    await click('[data-act=member]');await wait('.numbers');await shot('member');
    await check('member');
    await click('[data-op=promote]');await wait('#confirm[open]');
    await fill('#confirm input','bad-pass-test');await click('#confirm [type=submit]');await wait('#confirm .input-error:not(:empty)');
    await yes(owner.password);await wait('[data-op=demote]');
    await click('[data-op=demote]');await yes(owner.password);await wait('[data-op=promote]');
    await click('[data-act=person-invites]');await wait('.pill');await click('[data-act=clear-filter]');await wait('.data-table.invites');
    await shot('invites');
    await click('[data-act=issue]');await wait('#issue-form');await click('[data-value="5"]');
    await $('#issue-form select').selectOption('72');await shot('issue');
    await click('[form=issue-form]');await wait('.codes');
    assert.equal(await p.locator('.codes code').count(),5);
    await close();await wait('#view:not([aria-busy]) .data-table.invites');
    await click('[data-act=revoke-invite]');await yes();await wait('.data-table .badge.revoked');
    console.log('登录、设备名额、图表、成员搜索和授权、批量邀请与单个撤销通过。');
    await nav('banks');await check('banks');await shot('banks');
    await fill('#search input','数据结构');await p.keyboard.press('Enter');await wait('.banks tbody tr:only-child');
    await click('[data-act=open-bank]');await wait('.question');await shot('questions');await check('bank detail');
    await fill('#q-search input','平方');await click('#q-search button');await wait('.question');
    await click('[data-act=feature]');await yes();await wait('.banks .cell-main small:text("已置顶")');
    await nav('corrections');await check('corrections');await shot('corrections');
    await click('[data-act=report]');await wait('#review-form');await shot('review');
    await fill('#review-form [name=answer]','错');
    await fill('#review-form [name=reason]','已核实栈的特点为后进先出。');
    await click('[data-act=approve]');await wait('.diff');await shot('diff');await yes();
    await wait('.corrections tbody tr:only-child');
    await nav('release');await check('release');await shot('release');
    await nav('audit');await check('audit');await shot('audit');
    console.log('题库搜索、查看原题、置顶、审批发布、版本信息和日志通过。');
    for(const [w,h] of [[320,650],[390,844],[768,1024],[900,840],[1080,800],[1536,960]]){
      await viewport(w,h);
      await p.emulateMedia({colorScheme:[390,900,1536].includes(w)?'dark':'light'});
      for(const view of ['overview','members','invites','banks','corrections','release','audit']){
        await nav(view);await check(view+' '+w);
        if(w===390||w===1536||w===320&&view==='overview')await shot(view+'-'+w,view==='overview');
        if(view==='members'&&w<=390){
          await click('[data-act=member]');await wait('.numbers');await check('detail '+w);await close();
        }
        if(view==='corrections'&&w<=390){
          await click('[data-act=report]');await wait('#review-form');await check('review '+w);await shot('review-'+w);await close();
        }
      }
    }
    console.log('浅色、深色和 320、390、768、900、1080、1536 六组宽度下七个页面布局通过。');
    await viewport(1320,896);await p.emulateMedia({colorScheme:'light'});
    await nav('members');
    await fill('#search input','初晴');await p.keyboard.press('Enter');await wait('.data-table tbody tr:only-child');
    await click('[data-act=member]');await wait('[data-op=block]');
    await click('[data-op=block]');await yes(owner.password);await wait('[data-op=unblock]');
    assert.equal(await p.locator('[data-op=signout]').count(),0);
    await click('[data-op=unblock]');await yes(owner.password);await wait('[data-op=reset]');
    await click('[data-op=reset]');await yes(owner.password);await wait('.codes code');
    const code=await $('.codes code').textContent();
    assert.equal(code.length,20);
    await close();
    const recovery=await browser.newContext({viewport:{width:390,height:844},locale:'zh-CN',reducedMotion:'reduce'});
    try{
      const r=await recovery.newPage();
      r.setDefaultTimeout(9000);
      const pass=String(require('node:crypto').randomInt(100000,1000000));
      for(let n=0;n<2;n++){
        await r.goto(base+'#/recover');
        await r.locator('[name=username]').fill('初晴');
        await r.locator('[name=code]').fill(code);
        await r.locator('[name=password]').fill(pass);
        await r.locator('[name=repeat]').fill(pass);
        const done=r.waitForResponse(x=>x.url()===base+'api/recover');
        await r.locator('#sign-in [type=submit]').click();
        assert.equal((await done).status(),n?400:200);
        await r.locator(n?'#login-error:not(:empty)':'[href="#/recover"]').waitFor();
      }
    }finally{await recovery.close()}
    console.log('停用及恢复、手机端一次性重置码、6 位数字密码和重复使用拒绝通过。');
    await click('[data-act=logout]');await yes();await wait('#sign-in');await login(staff);
    assert.equal(await p.locator('[data-route=members]').count(),0);
    await shot('staff',true);await nav('banks');await click('[data-act=open-bank]');await wait('.question');
    assert.equal(await p.locator('[data-act=unpublish]').count(),0);await close();
    await nav('corrections');await click('[data-act=report]');await wait('#review-form');
    await click('[data-act=reject]');await wait('#review-form .input-error:not(:empty)');
    await fill('#review-form [name=reason]','已收到，请附上核对依据。');await click('[data-act=reject]');await yes();
    await wait('.listing .empty');await check('admin view');
    await click('[data-act=logout]');await yes();await wait('#sign-in');
    assert.deepEqual(issues,[]);
    console.log('普通管理员入口隔离、拒绝反馈必填、登出与会话恢复通过。');
  }catch(e){
    console.error('失败位置',new URL(p.url()).hash,issues);
    await shot('error');throw e;
  }finally{await context.close()}
}
(async()=>{
  const b=await chromium.launch({executablePath:process.env.TSS_BROWSER||undefined,headless:true,args:['--disable-background-networking']});
  try{await test(b)}finally{await b.close()}
})().catch(e=>{console.error(e.message.slice(0,750));process.exitCode=1});
