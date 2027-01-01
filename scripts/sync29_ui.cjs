// 由 sync29_test.py --ui 启动。仅测试本机临时客户端，使用已有合成登录态。
const assert=require('node:assert/strict');
const {chromium}=require('playwright');
const [base,user,bank,question]=process.argv.slice(2);
if(!/^http:\/\/127\.0\.0\.1:\d+$/.test(base)||![user,bank,question].every(n=>Number.isSafeInteger(+n)&&+n>0))throw Error('需要隔离的回环客户端');
const prefix='ts_user_'+user+'_';
async function run(browser){
  const p=await browser.newPage({viewport:{width:320,height:640},locale:'zh-CN',hasTouch:true,isMobile:true,reducedMotion:'reduce',colorScheme:'dark'});
  p.setDefaultTimeout(8000);
  const errors=[],calls=[];
  p.on('pageerror',e=>errors.push(e.message));
  await p.route('**/*',r=>{
    if(!r.request().url().startsWith(base+'/')){errors.push('意外访问外部网络');return r.abort();}
    if(r.request().url()===base+'/api/cloud/study-options')calls.push(r.request().postDataJSON());
    return r.continue();
  });
  await p.goto(base+'/#/me');
  const act=name=>p.locator('[data-act="'+name+'"]').last().click();
  const action=name=>p.locator('[data-option="'+name+'"]').last();
  const checkbox=(name,group='topic')=>p.locator('input[name="'+group+'"][value="'+name+'"]').last();
  const panel=p.locator('.sheet.sync-options').last();
  const layout=async()=>{
    const issues=await panel.evaluate(el=>[el,...el.querySelectorAll('.sheet-body,article,.sheet-foot,label,button')].filter(item=>{
      // 原生关闭按钮的命中区域向外延伸 4px，连同这段区域检查是否在屏内。
      const extra=item.matches('.sheet-head .round')?4:0,box=item.getBoundingClientRect();
      return item.clientWidth>0&&(item.scrollWidth>item.clientWidth+extra+2||box.left-extra<-.5||box.right+extra>innerWidth+.5);
    }).map(item=>item.className));
    assert.deepEqual(issues,[]);
    assert(await panel.locator('.sheet-foot').evaluate(el=>el.getBoundingClientRect().bottom<=innerHeight+1));
  };
  await p.locator('#view [data-act=studySync]').waitFor();
  await p.evaluate(prefix=>{
    localStorage.setItem(prefix+'season_budget','88');
    localStorage.setItem(prefix+'practice_memo_pace',JSON.stringify({enabled:false,seconds:8,special:{}}));
    localStorage.setItem('ts_season_budget','55');
    localStorage.setItem('ts_user_9999_season_budget','65');
    localStorage.setItem(prefix+'practice_work_0','{"synthetic":"do-not-upload"}');
  },prefix);
  await act('studySync');
  await act('studyOptions');
  await action('restore').waitFor();
  assert(await action('restore').isDisabled()&&await action('upload').isDisabled());
  assert.equal(calls.length,0);
  await layout();
  await checkbox('flags').check();
  await action('upload').click();
  await action('apply').waitFor();
  assert.deepEqual(calls[0].local,{});
  assert.deepEqual(calls[0].selected,['flags']);
  assert(await action('apply').isDisabled());
  await action('back').click();
  await action('apply').waitFor({state:'detached'});
  for(const k of ['plans','pace','cards'])await checkbox(k).check();
  await action('restore').click();
  await action('apply').waitFor();
  assert.equal(await p.locator('input[name=replace]:checked').count(),0);
  assert.equal(await p.locator('input[name=replace]').count(),2);
  await layout();
  // 模拟另一窗口刚刚调整每日目标。旧预览必须作废，不能提交任何一类。
  await p.evaluate(prefix=>localStorage.setItem(prefix+'season_budget','94'),prefix);
  await action('apply').click();
  await panel.locator('[role=alert]').waitFor();
  assert.equal(calls.length,2);
  await action('back').click();
  await action('apply').waitFor({state:'detached'});
  await p.setViewportSize({width:390,height:844});
  await p.emulateMedia({colorScheme:'light'});
  await action('restore').click();
  await action('apply').waitFor();
  await layout();
  await checkbox('pace','replace').check();
  await action('apply').click();
  await act('confirm');
  await action('apply').waitFor({state:'detached'});
  assert.equal(calls.length,4);
  assert.deepEqual(calls.at(-1).replace,['pace']);
  assert(!JSON.stringify(calls).includes('do-not-upload'));
  const result=await p.evaluate(prefix=>({
    plans:JSON.parse(localStorage.getItem(prefix+'season_courses')),
    budget:localStorage.getItem(prefix+'season_budget'),
    subject:localStorage.getItem(prefix+'season_subject'),
    pace:JSON.parse(localStorage.getItem(prefix+'practice_memo_pace')),
    guest:localStorage.getItem('ts_season_budget'),other:localStorage.getItem('ts_user_9999_season_budget')
  }),prefix);
  assert.equal(result.budget,'94');assert.equal(result.guest,'55');assert.equal(result.other,'65');
  assert.equal(result.plans[0].id,+bank);assert.equal(result.subject,bank);
  assert.deepEqual(result.pace,{enabled:true,seconds:15,special:{[question]:49}});
  assert.deepEqual(errors,[]);
  console.log('通过手机 320 深色、390 浅色下分类选择、空选拦截、旧预览保护与跨设备真实恢复。');
}
(async()=>{
  const browser=await chromium.launch({headless:true,executablePath:process.env.TSS_BROWSER||undefined,args:['--disable-background-networking']});
  try{await run(browser);}finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
