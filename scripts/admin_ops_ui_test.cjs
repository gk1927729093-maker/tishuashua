// 仅限本机合成账号，在端口受限的测试服务上操作。
const assert = require('node:assert/strict');
const {chromium} = require('playwright');
const fs = require('node:fs');
const path = require('node:path');
const params=JSON.parse(fs.readFileSync(0,'utf8'));
const {base,owner,staff}=params;
assert(/^http:\/\/127\.0\.0\.1:\d+\/admin\/$/.test(base));
const out=process.env.TSS_CAPTURE_DIR;
if(out)fs.mkdirSync(out,{recursive:true});
async function verify(browser){
  const context=await browser.newContext({viewport:{width:1440,height:1024},locale:'zh-CN',reducedMotion:'reduce',colorScheme:'light'});
  const p=await context.newPage(),issues=[];
  p.on('pageerror',err=>issues.push(err.name));
  p.on('console',msg=>{if(msg.type()==='error'&&!msg.text().startsWith('Failed to load resource'))issues.push(msg.text().slice(0,125))});
  await p.route('**/*',route=>{if(!route.request().url().startsWith(base)){issues.push('unexpected URL');return route.abort()}return route.continue()});
  p.setDefaultTimeout(16000);
  const $=s=>p.locator(s).first(), click=s=>$(s).click(),wait=s=>$(s).waitFor();
  const shot=async file=>{
    if(!out||await p.locator('#confirm[open], #sign-in, .codes').count())return;
    await p.locator('.toast').first().waitFor({state:'hidden'});
    await p.screenshot({path:path.join(out,'ops-'+file+'.png'),fullPage:true,animations:'disabled'});
  };
  const login=async user=>{
    await wait('#sign-in');await $('#sign-in [name=username]').fill(user.username);
    await $('#sign-in [name=password]').fill(user.password);await click('#sign-in [type=submit]');
    await wait('#view:not([aria-busy]) .kpi');
  };
  const page=async name=>{
    await p.goto(base+'#/'+name);
    await wait('#view:not([aria-busy]) '+(name==='analytics'?'.o2-data':'.o2-server'));
  };
  const check=async(label)=>{
    assert.deepEqual(issues,[]);
    const bugs=await p.evaluate(()=>{
      const found=[];
      if(document.documentElement.scrollWidth>innerWidth+1)found.push('body');
      for (const e of document.querySelectorAll('#view .card,#view .kpi,.o2-child,.o2-kept,.o2-snap,.o2-event,.o2-resource strong,.o2-backup-stats,.o2-kept h3,.o2-totals,.o2-path,.o2-day,.o2-server,.o2-data,.o2-leader,.o2-identity,.o2-range')){
        if(e.clientWidth>0&&e.scrollWidth>e.clientWidth+3)found.push(e.className+' '+e.scrollWidth+'/'+e.clientWidth);
      }
      return found;
    });
    assert.deepEqual(bugs,[],label+' '+bugs.join(', '));
  };
  try{
    await p.goto(base);await login(owner);
    await click('#rail [data-route=analytics]');await wait('.o2-plot');
    await check('analytics desktop');await shot('analytics');
    await click('[data-duration="7"]');await wait('[data-duration="7"][aria-pressed=true]');
    assert.equal(await $('.o2-plot').getAttribute('aria-valuemax'),'7');
    await click('[data-metric=answers]');await $('.o2-plot').focus();await p.keyboard.press('ArrowLeft');
    assert.equal(await $('.o2-plot').getAttribute('aria-valuenow'),'6');
    await $('.o2-tree [name=member]').fill('初晴');await p.keyboard.press('Enter');await wait('.o2-children .o2-child:only-child');
    await click('.o2-child');await wait('[data-invitations]');
    assert((await $('.o2-path').textContent()).includes('初晴'));
    await click('[data-branch="0"]');await wait('[data-branch-page="2"]');
    await click('[data-branch-page="2"]');await wait('[data-branch-page="3"]');
    await click('[data-descendants]');await wait('.o2-tree [data-invitations]');
    await click('[data-invitations]');await wait('#view:not([aria-busy]) [data-act=clear-filter]');
    await click('#rail [data-route=operations]');await wait('.o2-server');
    await check('operations desktop');
    await wait('[data-o2-backup]:enabled');await click('[data-o2-backup]');
    await wait('#confirm[open]');await $('#confirm input').fill(owner.password);
    await click('#confirm [type=submit]');await wait('.o2-snap:has-text("手动备份")');
    await click('.o2-snap:has-text("手动备份") [data-o2-verify]');
    await wait('#confirm[open]');await $('#confirm input').fill(owner.password);
    await click('#confirm [type=submit]');await wait('.o2-event:has-text("重新校验")');
    await shot('server');
    for(const [width,height] of [[320,660],[390,844],[768,1024],[900,800],[1080,810],[1536,960]]){
      await p.setViewportSize({width,height});await p.emulateMedia({colorScheme:width===390||width===900?'dark':'light'});
      for(const section of ['operations','analytics']){
        await page(section);
        await check(section+' '+width);
        if(width===390||width===320)await shot(section+'-'+width);
      }
    }
    await p.setViewportSize({width:1440,height:900});
    await click('[data-act=logout]');await wait('#confirm[open]');await click('#confirm [type=submit]');
    await login(staff);
    assert.equal(await p.locator('#rail [data-route=operations],#rail [data-route=analytics]').count(),0);
    await p.goto(base+'#/analytics');await p.waitForURL(base+'#/overview');
    assert.equal(await p.locator('.o2-data,.o2-server').count(),0);
    assert.deepEqual(issues,[]);
    console.log('浏览器趋势切换、关系树跨页与查询、手动备份和核验、六种宽度、角色隔离通过。');
  }finally{await context.close()}
}
(async()=>{
  const browser=await chromium.launch({executablePath:process.env.TSS_BROWSER||undefined,headless:true,args:['--disable-background-networking']});
  try{await verify(browser)}finally{await browser.close()}
})().catch(e=>{console.error(e.message.slice(0,820));process.exitCode=1});
