// 必须由 account_ui_test.py 启动。只使用隔离数据库和本机回环地址。
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const { randomInt } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const [a,b,cloud] = process.argv.slice(2);
const invite = process.env.TSS_INVITE, pair = process.env.TSS_PAIR;
if (!invite || !pair || ![a,b,cloud].every(x=>/^http:\/\/127\.0\.0\.1:\d+$/.test(x)))throw Error('需要本机隔离测试环境');
const name='星河自习室',bank='中国地理 · 山川与河流';
const password='0'+randomInt(10000,100000),next=String(randomInt(100000,1000000));

async function api(base,key,body,fail=false) {
  const r=await fetch(base+'/api/'+key,body?{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)}:{});
  const data=await r.json();
  if(typeof fail==='number')assert.equal(r.status,fail,key);
  else assert.equal(r.ok,!fail,key+' '+r.status);
  for (const secret of [invite,pair,password,next])assert(!JSON.stringify(data).includes(secret),'敏感数据回传');
  assert(!('token'in data));
  return data;
}
async function main(){
  const edge='C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
  const browser=await chromium.launch({executablePath:process.env.TSS_BROWSER||(fs.existsSync(edge)?edge:undefined),headless:true,args:['--no-first-run','--disable-background-networking']});
  const errors=[];
  const viewport={width:390,height:844};
  const p=await browser.newPage({viewport,locale:'zh-CN',isMobile:true,hasTouch:true,colorScheme:'light',deviceScaleFactor:2});
  p.setDefaultTimeout(8000);
  p.on('pageerror',e=>errors.push(e.message));
  p.on('request',r=>{if(![a,b].includes(new URL(r.url()).origin))errors.push('外部访问');});
  const wait=s=>p.locator(s).first().waitFor({state:'visible'});
  const click=s=>p.locator(s).filter({visible:true}).first().click();
  const act=what=>click('[data-act="'+what+'"]');
  const fill=(selector,value)=>p.fill(selector,value);
  const view=async(base,to,selector)=>{
    await p.goto(base+'/#/'+to);
    await wait('body[data-page="'+to+'"] #view:not([inert]) '+selector);
  };
  const width=async label=>{
    await p.evaluate(()=>document.fonts.ready);
    const [w,v]=await p.evaluate(()=>[document.documentElement.scrollWidth,innerWidth]);
    assert.equal(w,v,label+' 横向溢出');
    assert.equal(v,p.viewportSize().width,label+' 视口不匹配');
  };
  const shot=async(label,wide=false)=>{
    await width(label);
    if(!process.env.TSS_CAPTURE_DIR)return;
    await p.evaluate(()=>window.scrollTo(0,0));await p.waitForTimeout(600);
    const safe=await p.evaluate(()=>[...document.querySelectorAll('[data-password],#cloudInvite')].every(el=>!el.value));
    assert(safe,'不允许记录凭据');
    await p.screenshot({path:path.join(process.env.TSS_CAPTURE_DIR,label+'.png'),animations:'disabled',fullPage:wide});
  };
  async function makeBank(title,q,base=a){
    return api(base,'import/commit',{bank_name:title,format:'csv',content:'题型,题干,答案,解析,章节\n'+q.map(row=>'判断,'+row.join(',')).join('\n')});
  }
  async function blockedPlaza(remote_id){
    const before=(await api(b,'banks')).banks.map(row=>row.id);
    for(const [key,body] of [['cloud/plaza'],['cloud/plaza?q='+encodeURIComponent('数据')],['cloud/plaza/download',{remote_id}]]){
      const result=await api(b,key,body,401);
      assert(!['banks','bank','bank_id','questions','total'].some(field=>field in result),'拒绝访问时泄露广场内容');
    }
    assert.deepEqual((await api(b,'banks')).banks.map(row=>row.id),before,'拒绝下载时不应创建副本');
  }
  async function loginGate(gate){
    await view(b,'plaza',gate);
    assert.equal(await p.locator('#plazaSearch,.plaza-card,[data-act=getPlazaBank]').count(),0);
    assert.match(await p.innerText('#plazaLogin'),/登录/);
  }
  async function checkPlazaCopy(imported,remoteId){
    // 先单独验收广场副本，再下载同名私有副本，避免把私有库中的同一道题误判为泄露。
    const bank_id=imported.id;
    const row=id=>'.bank-line[data-to="bank/'+id+'"]';
    assert.equal(imported.source,'plaza');
    const job=(await api(b,'import/jobs')).jobs.find(j=>j.bank_id===bank_id);
    assert.equal(job?.source_type,'plaza');
    const {items}=await api(b,'banks/'+bank_id+'/questions');
    assert.equal(items.length,3);
    const question_id=items[0].id;
    const {exam_id}=await api(b,'exam/start',{bank_id,count:1});
    for(const [key,body] of [['banks/'+bank_id+'/share',{}],['cloud/upload',{bank_id}]]){
      const result=await api(b,key,body,403);
      assert.match(result.error,/广场/);
    }
    const local=await makeBank('本机练习 · 平面图形',[
      ['三角形有三条边。','对','首尾相接的三条线段围成三角形。','几何']
    ],b);
    await view(b,'cloud','#remoteList[data-ready=true] .remote-bank');
    await act('logout');await act('confirm');await wait('#cloudAuth');
    assert.equal((await api(b,'settings/cloud')).configured,false);
    await blockedPlaza(remoteId);
    await view(b,'banks',row(local.bank_id));
    assert.equal(await p.locator(row(bank_id)).count(),0);
    const visible=(await api(b,'banks')).banks;
    assert(visible.some(it=>it.id===local.bank_id));
    assert(!visible.some(it=>it.id===bank_id));
    assert(!(await api(b,'import/jobs')).jobs.some(j=>j.bank_id===bank_id));
    for(const [key,body] of [
      ['banks/'+bank_id],['banks/'+bank_id+'/questions'],['questions/'+question_id],
      ['practice/start',{bank_id,mode:'order'}],['practice/start',{bank_id,mode:'memorize'}],
      ['practice/answer',{question_id,answer:'对'}],['exam/start',{bank_id,count:1}],
      ['exam/'+exam_id],['banks/'+bank_id+'/share',{}]
    ]){
      const result=await api(b,key,body,404);
      assert.deepEqual(Object.keys(result),['error'],key+' 不应返回题库、试题或分享码');
      assert(!JSON.stringify(result).includes(bank)&&!JSON.stringify(result).includes(items[0].stem));
    }
    const own=await api(b,'practice/start',{bank_id:local.bank_id,mode:'order'});
    assert.equal(own.questions[0].stem,'三角形有三条边。');
    const localId=own.questions[0].id;
    for(const mode of ['order','memorize']){
      const mixed=await api(b,'practice/start',{bank_id:0,mode,question_ids:[question_id,localId]});
      assert.deepEqual(mixed.questions.map(q=>q.id),[localId],'跨题库'+mode+'只应返回本机题');
    }
    await view(b,'cloud','#cloudAuth');
    await fill('#cloudUsername',name);await fill('#cloudPassword',password);await click('#authSubmit');
    await wait('#remoteList[data-ready=true] .remote-bank');
    await view(b,'banks',row(bank_id));
    await click(row(bank_id));await wait('.bank-overview:has-text("山川")');
    const restored=await api(b,'practice/start',{bank_id,mode:'memorize'});
    assert.deepEqual(restored.questions.map(q=>[q.id,q.stem,q.answer]),items.map(q=>[q.id,q.stem,q.answer]));
    assert.equal((await api(b,'exam/'+exam_id)).bank_id,bank_id);
    console.log('广场副本禁止转发，退出后隐藏、隔离练习和考试，本机题可用，重新登录恢复原题和考试通过');
  }
  try{
    for(const base of [a,b])assert.equal((await api(base,'settings/cloud')).default_url,cloud);
    const data=await makeBank(bank,[
      ['长江发源于青藏高原。','对','源头位于唐古拉山脉。','河流'],
      ['洞庭湖位于湖南省。','对','洞庭湖位于湖南省北部。','湖泊'],
      ['黄河最终流入东海。','错','黄河流入渤海。','河流']
    ]);
    await view(a,'banks','.library-portals');
    await shot('banks');
    await click('.library-portals [data-to=cloud]');await wait('#cloudAuth');await shot('login');
    await click('[data-act=authMode][data-value=register]');await wait('#cloudInvite');await shot('register');
    for(const [w,h] of [[320,640],[360,740],[412,915],[810,1080],[1290,830]]){
      await p.setViewportSize({width:w,height:h});await width('注册 '+w);
    }
    await p.setViewportSize(viewport);
    assert.equal(await p.getAttribute('#cloudPassword','placeholder'),'设置 6 至 128 位密码');
    await fill('#cloudUsername',name);await fill('#cloudInvite',invite);
    await fill('#cloudPassword',password.slice(0,5));await click('#authSubmit');
    await wait('#cloudAuthError:not([hidden])');
    assert.match(await p.innerText('#cloudAuthError'),/6 至 128/);
    assert.equal(await p.getAttribute('#cloudPassword','aria-invalid'),'true');
    await fill('#cloudPassword',password);await fill('#cloudInvite','000000000000');
    await click('#authSubmit');
    await p.waitForFunction(()=>document.querySelector('#cloudPassword')?.value===''&&!document.querySelector('#cloudAuthError').hidden);
    await fill('#cloudPassword',password);
    await fill('#cloudInvite',invite.slice(0,4)+' '+invite.slice(4,8)+'-'+invite.slice(8));
    await click('#authSubmit');await wait('#remoteList[data-ready=true] .empty');
    const session=await api(a,'settings/cloud');
    assert.equal(session.username,name);assert(!session.token_hint);
    await api(b,'cloud/register',{username:'新用户',password,invite},true);
    const send='#localList [data-act=sendBank][data-id="'+data.bank_id+'"]';
    await click(send);await wait('#remoteList .remote-bank:has-text("私有")');
    assert.equal((await api(a,'cloud/plaza')).total,0);
    const s=await api(a,'cloud/remote');
    assert.equal(s.banks.length,1);assert(s.used_bytes>0);
    await p.waitForSelector('#toast.show',{state:'detached'});await shot('private');
    await act('publishBank');await wait('.sheet [data-act=confirm]');await shot('publish-confirm');
    await act('confirm');await wait('#remoteList .remote-bank:has-text("已发布")');
    const current=(await api(a,'cloud/plaza?q='+encodeURIComponent('山川与河'))).banks[0];
    assert.equal(current.name,bank);assert(!('username'in current));
    console.log('界面注册、表单校验、邀请码单次核销、上传默认私有及确认发布通过');
    const other=await makeBank('计算机基础 · 数据表示',[
      ['一个字节通常为八位。','对','一个字节通常包含八个二进制位。','数据表示'],
      ['十进制的 5 转为二进制是 110。','错','十进制的 5 对应二进制 101。','数据表示']
    ]);
    const newBank=await api(a,'cloud/upload',{bank_id:other.bank_id});
    const meta=(await api(a,'cloud/remote')).banks.find(item=>item.id===newBank.id);
    await api(a,'cloud/publish',{remote_id:meta.id,published:true,revision:meta.revision});
    await api(b,'cloud/connect',{code:pair});
    assert.equal((await api(b,'settings/cloud')).configured,true);
    await blockedPlaza(meta.id);
    await api(b,'cloud/unpair',{});
    assert.equal((await api(b,'settings/cloud')).configured,false);
    await blockedPlaza(meta.id);
    const gate='#plazaLogin [data-to="cloud/plaza"]';
    await loginGate(gate);await shot('plaza-login');
    await click(gate);await wait('#cloudAuth');
    await fill('#cloudUsername',name);await fill('#cloudPassword',password);
    await click('#authSubmit');await wait('body[data-page=plaza] #view:not([inert]) .plaza-card');
    assert.equal(new URL(p.url()).hash,'#/plaza');
    assert.equal(await p.locator('#plazaLogin').count(),0);
    assert.equal(await p.locator('#plazaList .plaza-card').count(),2);
    await shot('plaza');
    await p.emulateMedia({colorScheme:'dark'});await shot('plaza-dark');
    await p.emulateMedia({colorScheme:'light'});
    for(const [w,h] of [[320,640],[360,720],[412,915],[768,1024],[1320,850]]){
      await p.setViewportSize({width:w,height:h});await width('广场 '+w);
    }
    await p.setViewportSize(viewport);
    await fill('#plazaSearch','不匹配');await click('#plazaSubmit');await wait('#plazaList .empty');await act('clearPlaza');
    await wait('#plazaList .plaza-card');await fill('#plazaSearch','山川');await click('#plazaSubmit');
    await wait('#plazaList .plaza-card:has-text("山川")');
    assert.equal(await p.locator('.plaza-card').count(),1);
    await act('getPlazaBank');await wait('.bank-overview:has-text("山川")');
    const imported=(await api(b,'banks')).banks.find(item=>item.name===bank);
    assert.equal(imported.question_count,3);assert.equal((await api(b,'settings/cloud')).username,name);
    await checkPlazaCopy(imported,current.id);
    await view(b,'cloud','#remoteList[data-ready=true] .remote-bank');
    const byName='.remote-bank:has-text("山川")';
    await click(byName+' [data-act=getBank]');await wait('.bank-overview:has-text("云端")');
    const copies=(await api(b,'banks')).banks.filter(it=>it.name.startsWith(bank));
    assert.equal(copies.length,2);assert.notEqual(copies[0].name,copies[1].name);
    const privateCopy=copies.find(it=>it.id!==imported.id);
    assert.equal(privateCopy.source,'cloud');
    console.log('游客与旧配对拦截、登录返回广场、检索下载与同名保留副本通过');
    await view(a,'cloud','#remoteList[data-ready=true] .remote-bank');
    await click(byName+' [data-act=publishBank]');await act('confirm');
    await wait(byName+':has-text("私有")');
    assert.equal((await api(b,'cloud/plaza?q='+encodeURIComponent('山川'))).total,0);
    await act('manageAccount');await act('changePassword');await wait('#currentPassword');
    assert.equal(await p.getAttribute('#newPassword','placeholder'),'设置 6 至 128 位新密码');
    await fill('#currentPassword',password);await fill('#newPassword',next.slice(0,5));
    await click('#changePasswordSubmit');await wait('#passwordError:not([hidden])');
    assert.match(await p.innerText('#passwordError'),/6 至 128/);
    assert.equal(await p.getAttribute('#newPassword','aria-invalid'),'true');
    await fill('#newPassword',next);
    await click('#changePasswordSubmit');await p.waitForSelector('#passwordForm',{state:'detached'});
    await api(b,'cloud/plaza',null,401);
    assert.equal((await api(b,'settings/cloud')).configured,false,'服务端确认登录失效后应立即退出');
    await api(b,'banks/'+imported.id,null,404);
    assert(!(await api(b,'banks')).banks.some(b=>b.id===imported.id));
    await api(b,'practice/start',{bank_id:imported.id,mode:'memorize'},404);
    await blockedPlaza(meta.id);
    await api(b,'cloud/remote',null,true);
    await api(b,'cloud/login',{username:name,password:next});
    assert.equal((await api(b,'practice/start',{bank_id:imported.id,mode:'memorize'})).questions.length,3);
    console.log('旧设备改密后收到 401 即隔离已下载的广场副本，重新登录可恢复。');
    assert.equal((await api(a,'cloud/remote')).banks.length,2);
    await act('logout');await act('confirm');await wait('#cloudAuth');
    await fill('#cloudUsername',name);await fill('#cloudPassword',next);await click('#authSubmit');await wait('#remoteList .remote-bank');
    await act('manageAccount');await act('beginCloseAccount');await act('confirm');await wait('#closeAccountForm');
    await fill('#closePassword',next);await fill('#closeConfirm','错误');await click('#closeAccountSubmit');await wait('#closeAccountError');
    await fill('#closeConfirm','注销');await click('#closeAccountSubmit');await wait('#cloudAuth');
    assert((await api(a,'banks')).banks.some(it=>it.name===bank));
    await loginGate(gate);await click(gate);await wait('#cloudAuth');
    assert.equal(new URL(p.url()).hash,'#/cloud/plaza');
    assert.equal((await api(b,'settings/cloud')).configured,false);
    const remaining=(await api(b,'banks')).banks.filter(it=>it.name.startsWith(bank));
    assert.deepEqual(remaining.map(it=>it.id),[privateCopy.id],'清理失效登录后应仅显示同名私有副本');
    assert.equal((await api(b,'practice/start',{bank_id:privateCopy.id,mode:'memorize'})).questions.length,3);
    assert.deepEqual(errors,[]);
    console.log('撤回发布、5 位拦截、6 位纯数字改密和重登、注销确认、广场清理与本机数据保留通过');
  }finally{await browser.close();}
}
main().catch(e=>{
  let text=String(e.stack||e.message);
  for(const s of [invite,pair,password,next])text=text.replaceAll(s,'[已隐藏]');
  console.error(text.slice(0,900));process.exitCode=1;
});
