// node scripts/exam_focus24_test.cjs。只用合成报告、内存存储和模拟请求。
const assert=require('node:assert/strict');
const memory=new Map(),toast={};
Object.defineProperty(globalThis,'localStorage',{value:{
  getItem:k=>memory.get(k)??null,setItem:(k,v)=>memory.set(k,v),removeItem:k=>memory.delete(k),
}});
Object.assign(globalThis,{
  window:new EventTarget(),location:{hash:''},matchMedia:()=>new EventTarget(),
  document:Object.assign(new EventTarget(),{querySelector:s=>s==='#toast'?toast:null,querySelectorAll:()=>[]}),
  setTimeout:()=>0,setInterval:()=>0,
});
const tick=()=>new Promise(resolve=>setImmediate(resolve));
const plan=(ids,hits=ids.length,count=hits)=>({ids,hits,count});
const group=[7,6,5,4,3,2,1];
const exam={id:12,bank_id:4,bank_name:'合成卷',status:'submitted',report:{
  total:3,correct_count:1,score:33.3,accuracy:50,wrong_ids:[2],wrong_list:[],unanswered_ids:[1],
  incomplete_ids:[1],by_type:[],by_knowledge:[],translations:[],duration_sec:25,
}};
const focus={exam_id:12,bank_id:4,partial:1,overlap:1,wrong:plan([2]),unfinished:plan([1]),flagged:plan([2,3]),
  topics:[{...plan(group,2,8),name:'阅读 <合成> & 判断',loss:5.5}]};
let answer=()=>Response.json(focus),duringLoad,missing=false;
const starts=[];
globalThis.fetch=async(url,opts)=>{
  if(url==='/api/exam/12')return Response.json(exam);
  if(url==='/api/exam/12/focus'){
    assert.equal(opts.method,'GET');
    assert.equal(opts.headers['X-TSS-Profile'],'11');
    duringLoad?.(opts);
    return answer();
  }
  assert.equal(url,'/api/practice/start');
  const data=JSON.parse(opts.body);
  starts.push(data);
  const ids=[...data.question_ids].sort((a,b)=>a-b);
  if(missing)ids.pop();
  return Response.json({bank_id:4,bank_name:'合成卷',questions:ids.map(id=>({id})),start_index:4});
};

async function main(){
  await import('../static/study.js');
  const {state,pref}=await import('../static/kit.js');
  Object.assign(state,{route:'report',epoch:7,profile:11});
  const page=await state.pages.report('12');
  assert.match(page.html,/data-exam-focus/);
  assert.match(page.html,/data-act="retryWrong"/);
  assert.match(page.html,/data-act="retryUnanswered"/);
  function mount(){
    const launch={},desc={};
    const picks=Array.from({length:4},(_,i)=>({dataset:{pick:String(i)},setAttribute(k,v){this[k]=v;}}));
    const host={isConnected:true,querySelector:s=>s==='[data-focus-start]'?launch:desc,querySelectorAll:()=>picks};
    const off=page.mount({querySelector:s=>s==='[data-exam-focus]'?host:null});
    const click=i=>host.onclick({target:{closest:s=>s==='[data-pick]'?picks[i]:launch}});
    return {host,launch,desc,picks,click,off};
  }
  const m=mount();await tick();
  assert.match(m.host.innerHTML,/阅读 &lt;合成&gt; &amp; 判断/);
  assert.match(m.host.innerHTML,/未答 0 题，部分作答 1 题/);
  assert.match(m.host.innerHTML,/只统计本轮答错或自评扣分的题/);
  assert.match(m.host.innerHTML,/2 题 · 失 5.5 分/);
  assert.match(m.host.innerHTML,/未完成的题只补练/);
  assert.match(m.desc.textContent,/补齐同篇 5 题.*不计本组失分.*不会自动记错/);
  assert.match(m.desc.textContent,/1 道存疑题/);
  assert.equal(m.picks[3]['aria-pressed'],'true');
  assert.equal(m.launch.textContent,'开始短练 · 7 题');
  await Promise.all([m.click(),m.click()]);
  assert.equal(starts.length,1);
  assert.deepEqual(starts[0],{bank_id:4,mode:'order',label:'考后短练',question_ids:group});
  assert.equal(state.session.index,0);
  assert.deepEqual(state.session.questions.map(q=>q.id),group);
  assert.deepEqual(JSON.parse(pref('practice_deck_4')).ids,group);
  assert.equal(JSON.parse(pref('practice')).slots[4].label,'考后短练');
  await m.click(1);
  assert.equal(m.launch.textContent,'开始补练 · 1 题');
  assert.equal(m.picks[3]['aria-pressed'],'false');
  await m.click();
  assert.deepEqual(starts.at(-1).question_ids,[1]);
  assert.equal(starts.at(-1).review,'unfinished');
  const previous=pref('practice_deck_4');
  missing=true;
  await m.click(2);await m.click();
  assert.match(toast.textContent,/题目已变化/);
  assert.equal(pref('practice_deck_4'),previous);
  const count=starts.length;
  state.profile=12;await m.click();
  state.profile=11;state.epoch++;await m.click();
  assert.equal(starts.length,count);
  m.off();
  assert.equal(m.host.onclick,null);
  duringLoad=()=>{state.profile=12;};
  const stale=mount();await tick();
  assert.equal(stale.host.innerHTML,'');
  stale.off();state.profile=11;
  let signal;
  duringLoad=o=>{signal=o.signal;};
  const cancelled=mount();cancelled.off();await tick();
  assert(signal.aborted);
  assert.equal(cancelled.host.innerHTML,'');
  answer=()=>Response.json({...focus,topics:[],wrong:plan([]),unfinished:plan([]),flagged:plan([])});
  const correct=mount();await tick();
  assert.equal(correct.host.innerHTML,'');
  correct.off();
  answer=()=>Response.json({},{status:500});
  const retry=mount();await tick();
  assert.match(retry.host.innerHTML,/重新加载/);
  answer=()=>Response.json(focus);
  retry.host.onclick();await tick();
  assert.match(retry.host.innerHTML,/考后短练/);
  retry.off();
  console.log('考后短练通过。已验证分组、同篇顺序、草稿保护、重复点击、切换账号、离开页面和加载失败重试。');
}
main().catch(e=>{console.error(e);process.exitCode=1;});
