// 只用合成题库和 Playwright 本地响应，不读用户数据，不连接真实服务。
const assert=require('node:assert/strict'),path=require('node:path');
const {chromium}=require('playwright');
const origin='http://127.0.0.1:59325',root=path.resolve(__dirname,'../static');
const html=`<!doctype html><html lang="zh-CN" data-theme="light"><meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
${['style','light','cloud','sync','bank-updates'].map(n=>`<link rel="stylesheet" href="/static/${n}.css">`).join('')}
<div id="shell"><div id="page"></div></div><div id="overlays"></div><div id="toast"></div>
<script type="module">
import {state} from '/static/kit.js';
import {bankTools,openBankUpdates,bootBankUpdates} from '/static/bank-updates.js';
window.sign=id=>{
  state.profile=id;
  state.cloud={username:id?'合成用户':'',account_id:id,device_id:77,base_url:'local',default_url:'local',has_token:!!id};
  dispatchEvent(new Event('tsidentity'));
};
window.showUpdates=openBankUpdates;
window.sign(7);bootBankUpdates();
document.querySelector('#page').innerHTML=bankTools();
</script></html>`;
const bank={bank_id:12,name:'大学英语综合模拟卷',source:'plaza',revision:3,latest:4,count:28};
const q=(stem,answer)=>({qtype:'reading',stem,answer,chapter:'第一章',difficulty:1,knowledge:'综合阅读',source:'模拟讲义',
  options:[{key:'A',text:'red'},{key:'B',text:'blue'}],explanation:'用上下文判断。',tags:'复习'});
const before=q('原文里的旧内容。\n【问题】\n选出最恰当的说法。','A');
const after={...q('原文里的新内容。\n【问题】\n选出最恰当的说法。','B'),chapter:'第一章修订',tags:'重点',difficulty:2,
  knowledge:'理解',options:[{key:'A',text:'red'},{key:'B',text:'orange'}],explanation:'根据上下文判断。',source:'<img src=x onerror=alert(1)>'};
const rows=[
  {kind:'changed',index:2,old_index:4,before,after,affected:true,note:true,bookmarked:true,wrong:true,flagged:true,practiced:true,
    private_note:'隐私笔记正文',my_answer:'个人答案正文'},
  {kind:'retained',old_index:18,pending:true,before:q('新版已移除的旧题','B'),reason:'本机保留原题和练习记录。'},
  {kind:'added',index:21,after:q('测试材料'.repeat(1500)+'【问题】第三行变动','C')},
  {kind:'added',index:22,after:q('末行新增题','D')}
];
const id='synthetic-impact';
function impact({filter='all',offset=0,action,bank_id}){
  const kept=action==='retained',conflict=bank_id===13;
  const all=kept?[rows[1]]:conflict?[{...rows[0],kind:'conflict',pending:true,reason:'已有本机改动。'}]:rows;
  const selected=all.filter(t=>filter==='all'||(filter==='mine'?t.affected:t.pending));
  const items=selected.slice(offset,offset+(offset?1:2));
  const next=offset+items.length;
  return {impact_id:kept?null:id,total:all.length,affected:all.filter(t=>t.affected).length,pending:all.filter(t=>t.pending).length,
    matched:selected.length,offset,next:next<selected.length?next:null,items};
}
(async()=>{
  const browser=await chromium.launch({headless:true,executablePath:process.env.TSS_BROWSER,args:['--disable-background-networking']});
  const page=await browser.newPage({viewport:{width:320,height:568},locale:'zh-CN',hasTouch:true,isMobile:true,reducedMotion:'reduce'});
  page.setDefaultTimeout(5000);
  const errors=[],calls=[];
  let applied=false,slow=null,stale=false;
  page.on('pageerror',e=>errors.push(e.message));
  await page.route('**/*',async route=>{
    const req=route.request(),url=new URL(req.url()),p=url.pathname;
    if(url.origin!==origin)return route.abort();
    if(p==='/')return route.fulfill({contentType:'text/html;charset=utf-8',body:html});
    if(/^\/static\/[\w.-]+$/.test(p))return route.fulfill({path:path.join(root,path.basename(p))});
    if(p!=='/api/cloud/bank-updates')return route.abort();
    const body=req.postDataJSON(),{action,account_id,bank_id}=body;
    calls.push(body);
    const ok=json=>route.fulfill({json});
    if(action==='status')return ok({account_id:7,updates:applied?[]:[bank,{...bank,name:'存在冲突的题库',bank_id:13}],
      retained:applied?[{...bank,retained_count:1}]:[],backups:[],restore:[],matches:[]});
    if(action==='pending')return ok({account_id:7,pending:[]});
    if(account_id!==7||req.headers()['x-tss-profile']!=='7')errors.push('账号不一致');
    if(action==='preview')return ok({revision:4,added:2,changed:1,retained:1,unchanged:26,conflicts:bank_id===13?1:0,examples:[],impact:impact(body)});
    if(action==='impact'){
      if(body.revision!==4||body.impact_id!==id)errors.push('清单校验缺失');
      if(slow&&body.filter==='mine')await slow;
      return ok({...impact(body),impact_id:stale?'不同版本':id});
    }
    if(action==='retained')return ok(impact(body));
    if(action==='apply'){applied=true;return ok({ok:true,retained:1,added:2,changed:1});}
    errors.push(action);return route.abort();
  });
  const at=s=>page.locator(s).first(),click=s=>at(s).click(),op=n=>click('[data-op='+n+']');
  const filter=n=>click('[data-op=filter][data-value='+n+']');
  const text=s=>page.locator('.bu-sheet').getByText(s,{exact:false}).first().waitFor({state:'visible'});
  const seen=n=>calls.filter(c=>c.action===n);
  const fit=async(width,height)=>{
    await page.setViewportSize({width,height});
    const overflow=await page.evaluate(()=>[...document.querySelectorAll('.bu-sheet,.sheet-body,.bu-page,.bu-review,.bu-filters,.bu-question,.bu-pair,.bu-field,.bu-marks,.sheet-foot')]
      .filter(x=>x.scrollWidth>x.clientWidth+1).map(x=>x.className));
    assert.deepEqual(overflow,[]);
    const b=await at('.sheet-foot button').boundingBox();
    assert.ok(b.y>=0&&b.height>=38&&b.y+b.height<=height+1);
  };
  try{
    await page.goto(origin);await click('[data-tab=updates]');
    await click('[data-op=preview][data-index="1"]');await text('存在冲突');
    assert.equal(await page.locator('[data-op=apply]').count(),0);
    await click('.bu-question summary');await text('已有本机改动。');await op('list');
    await op('preview');await text('原第 4 题');
    assert.equal(await page.locator('.bu-field').count(),0);
    await click('.bu-question summary');await text('orange');
    assert.deepEqual(await at('.bu-field').locator('mark').allTextContents(),['A','B']);
    assert.deepEqual(await page.locator('.bu-field').nth(1).locator('mark').allTextContents(),['旧','新']);
    assert.equal(await page.locator('.bu-field img').count(),0);
    const body=await at('.bu-review').innerText();
    for(const s of ['有笔记','已收藏','错题','存疑','已练','第一章修订','知识点','难度','标签','<img src=x'])assert.ok(body.includes(s),s);
    assert.doesNotMatch(body,/隐私笔记正文|个人答案正文/);
    await click('.bu-same summary');await text('阅读理解');await fit(320,568);
    await page.evaluate(()=>{document.documentElement.style.setProperty('--reading','25px');document.documentElement.dataset.theme='dark';});
    for(const size of [[320,568],[390,844],[740,360]])await fit(...size);
    await fit(320,568);
    await op('next');await text('第三行变动');await click('.bu-question summary');await text('测试材料');await fit(320,568);
    await op('next');await text('末行新增题');await op('prev');await text('第三行变动');await op('prev');await text('原第 4 题');
    assert.deepEqual(seen('impact').map(c=>c.offset),[2,3,2,0]);
    stale=true;await filter('mine');await text('清单已变化');assert.ok(await at('[data-op=apply]').isDisabled());
    stale=false;await op('retry-page');await text('原第 4 题');assert.equal(await page.locator('.bu-question').count(),1);
    await filter('all');await text('原第 18 题');
    let release;
    slow=new Promise(resolve=>release=resolve);
    const waiting=page.waitForRequest(req=>req.postDataJSON()?.filter==='mine');
    await filter('mine');await waiting;await filter('pending');await text('新版已移除的旧题');
    release();slow=null;await click('.bu-question summary');await text('本机保留原题');
    assert.equal(await page.locator('.bu-question').count(),1);assert.equal(seen('apply').length,0);
    await op('apply');await text('题库已更新');
    assert.deepEqual(seen('apply'),[{action:'apply',account_id:7,bank_id:12,revision:4,impact_id:id}]);
    await op('view-retained');await text('新版已移除的旧题');await filter('mine');await text('没有影响你的题目');
    await op('list');await text('更新后待处理');await op('retained');await text('原第 18 题');
    assert.deepEqual(seen('retained').slice(-1)[0],{action:'retained',account_id:7,bank_id:12,filter:'all',offset:0});
    await page.evaluate(()=>window.sign(0));await at('.bu-sheet').waitFor({state:'detached'});
    await page.evaluate(()=>window.showUpdates());assert.equal(await page.locator('.bu-sheet').count(),0);
    assert.equal(seen('apply').length,1);assert.deepEqual(errors,[]);
    console.log('2.5 逐题对照通过，覆盖改动和未改字段、隐私、变长分页、筛选竞态、版本失效、冲突阻断、手动更新、保留题与登录隔离。');
  }catch(e){console.error(errors,(await at('body').innerText()).slice(-550));throw e;}
  finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
