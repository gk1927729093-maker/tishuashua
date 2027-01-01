// node scripts/reasons21_test.cjs。仅使用合成题目、内存存储、模拟时钟和本地请求替身。
const assert=require('node:assert/strict');
const memory=new Map(),calls=[];
const study=Object.assign(new EventTarget(),{
  querySelector:sel=>sel==='.bookmark'?{}:null,querySelectorAll:()=>[],
});
Object.defineProperty(globalThis,'localStorage',{value:{
  setItem:(k,v)=>memory.set(k,v),getItem:k=>memory.get(k)??null,removeItem:k=>memory.delete(k),
}});
Object.assign(globalThis,{
  window:Object.assign(new EventTarget(),{scrollTo:()=>{}}),location:{hash:''},
  history:{replaceState:(_,__,hash)=>location.hash=hash},matchMedia:()=>new EventTarget(),
  document:Object.assign(new EventTarget(),{hidden:false,querySelector:sel=>sel==='#study'?study:null,querySelectorAll:()=>[]}),
  setTimeout:()=>0,setInterval:()=>0,
});
let now=1000;
Date.now=()=>now;
const question=id=>({id,qtype:'judge',stem:'合成练习',bank_name:'合成',wrong_count:1,reason_mask:1,can_mark:true});
globalThis.fetch=async(url,opts)=>{
  const body=opts.body&&JSON.parse(opts.body);
  calls.push({url,body});
  if(url.startsWith('/api/wrong?'))return Response.json({items:[question(7)],active:38,due:1,total:38,doubt:0,mastered:0});
  if(url==='/api/wrong/7/reasons')return Response.json({reason_mask:body.reason_mask});
  if(url==='/api/practice/start')return Response.json({questions:[question(7),question(8)],bank_id:0});
  if(url==='/api/practice/answer')return Response.json({is_correct:body.answer==='对',correct_answer:'对',wrong_count:2});
  throw Error('未预期的模拟请求 '+url);
};
function group(owner=0){
  const attrs=new Map(),box={dataset:{owner,reasonId:7,mask:1},isConnected:true,
    setAttribute:(k,v)=>attrs.set(k,v),getAttribute:k=>attrs.get(k),removeAttribute:k=>attrs.delete(k)};
  const buttons=[1,2,4,8].map(bit=>({dataset:{bit},closest:()=>box,setAttribute:(_,v)=>attrs.set(bit,v)}));
  box.querySelectorAll=()=>buttons;
  return {box,buttons,attrs};
}
function visible(value){
  document.hidden=!value;
  document.dispatchEvent(new Event('visibilitychange'));
}
async function main(){
  await import('../static/library.js');
  const {state}=await import('../static/kit.js');
  Object.assign(state,{route:'wrong',args:['active','0','3'],profile:0});
  const page=await state.pages.wrong(...state.args);
  assert.match(page,/按错因重练 · 38 题/);
  assert.match(page,/data-reason-mask="3"/);
  assert.match(page,/data-act="markReason" data-bit="1" aria-pressed="true"/);
  await state.actions.wrongMore({dataset:{offset:'30'},isConnected:false});
  assert.match(calls.at(-1).url,/offset=30&reason_mask=3/);
  state.actions.filterReasons({dataset:{bit:'2'}});
  assert.equal(location.hash,'#/wrong/active/0/1');
  await state.actions.start({dataset:{bank:'0',mode:'wrong',reasonMask:'3'}});
  assert.equal(calls.at(-1).body.reason_mask,3);
  assert.equal(calls.at(-1).body.question_ids,undefined);
  Object.assign(state,{route:'practice',args:[]});
  const session=state.session,release=(await state.pages.practice()).mount();
  assert.doesNotMatch(study.innerHTML,/markReason/);
  now=4000;visible(false);now=4500;visible(false);now=64000;visible(true);
  now=66000;session.answers[7]='错';
  await state.actions.grade({});
  assert.equal(calls.at(-1).body.time_ms,5000);
  assert.match(study.innerHTML,/标记错因/);
  const {box,buttons,attrs}=group();
  const work=memory.get('ts_practice_work_0');
  await Promise.all([state.actions.markReason(buttons[1]),state.actions.markReason(buttons[2])]);
  assert.deepEqual(calls.at(-1).body,{uid:0,reason_mask:7});
  assert.equal(session.questions[0].reason_mask,7);
  assert.equal(attrs.get(2),'true');
  await state.actions.markReason(buttons[0]);
  assert.equal(+box.dataset.mask,6);
  assert.equal(attrs.get(1),'false');
  assert.equal(memory.get('ts_practice_work_0'),work);
  const before=calls.length;
  await state.actions.markReason(group(42).buttons[0]);
  assert.equal(calls.length,before);
  state.actions.move({dataset:{by:'1'}});
  assert.doesNotMatch(study.innerHTML,/markReason/);
  session.answers[8]='对';now+=3000;
  await state.actions.grade({});
  assert.equal(calls.at(-1).body.time_ms,3000);
  assert.doesNotMatch(study.innerHTML,/markReason/);
  assert.equal(calls.filter(c=>c.url.endsWith('/answer')).length,2);
  release();
  console.log('错因筛选分页、重练、标记与取消、草稿保护、切账号及后台计时通过。');
}
main().catch(e=>{console.error(e);process.exitCode=1;});
