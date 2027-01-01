// node scripts/wrong_resume_test.cjs。加载前端模块，以内存代替本机存储和请求，不启动客户端。
const assert = require('node:assert/strict');
const memory = new Map(), toast = {};
Object.defineProperty(globalThis, 'localStorage', {value:{
  getItem:k=>memory.get(k)??null, setItem:(k,v)=>memory.set(k,v), removeItem:k=>memory.delete(k),
}});
Object.assign(globalThis,{
  window:new EventTarget(), location:{hash:''}, matchMedia:()=>new EventTarget(),
  document:Object.assign(new EventTarget(),{querySelector:s=>s==='#toast'?toast:null, querySelectorAll:()=>[]}),
  setTimeout:()=>0, setInterval:()=>0,
});
let duringRequest, lastStart;
globalThis.fetch = async (url, options) => {
  if (url === '/api/stats') return Response.json({
    total_count:5, total_correct:3, accuracy:60, last7:[
      {date:'2025-01-01',count:0,correct:0}, {date:'2025-01-02',count:5,correct:3},
    ],
  });
  if (url === '/api/banks') return Response.json({banks:[]});
  if (url === '/api/exams?limit=3&ongoing_limit=1') return Response.json({exams:[],ongoing:[]});
  assert.equal(url, '/api/practice/start');
  const body = lastStart = JSON.parse(options.body);
  const questions = [...body.question_ids].sort((a,b)=>a-b).map(id=>({
    id, repaired_omission:id===8?undefined:true,
    wrong_status:id===6?'active':id===7?'mastered':id===9?undefined:null,
  }));
  duringRequest?.();
  return Response.json({bank_id:body.bank_id,bank_name:'合成',questions,start_index:3});
};

async function main(){
  await import('../static/library.js');
  const {state,save,pref} = await import('../static/kit.js');
  state.profile = 11;
  const read = key=>JSON.parse(pref(key));
  const set = (key,value)=>save(key,JSON.stringify(value));
  function seed(bank, ids, index, label='错题回顾', work={}, input=null){
    const mode = label==='错题重练'?'wrong':'order';
    const opts = {bank_id:bank,mode};
    if (label==='错题回顾'||label==='补练未完成题目') opts.question_ids=ids;
    if (label==='补练未完成题目') opts.review='unfinished';
    const progress = read('practice') || {slots:{}};
    progress.current = bank;
    progress.slots[bank] = {bank, mode, label, index, total:ids.length, started:true};
    set('practice', progress);
    set('practice_deck_'+bank, {opts,ids});
    set('practice_work_'+bank, work);
    set('practice_input_'+bank, input);
  }
  const resume = bank=>state.actions.resumePractice({dataset:{bank:String(bank)}});
  const ids = ()=>state.session.questions.map(q=>q.id);
  seed(2, [6,1,7,2,5,3,4,8,9,10], 1, '错题回顾', {
    answers:{2:'A',4:'草稿',5:'旧输入'}, results:{2:{is_correct:true},3:{is_correct:false}},
  }, {id:5,value:'最新输入'});
  await resume(2);
  const kept=[6,7,2,5,3,4,8,9];
  assert.deepEqual(ids(),kept);
  assert.equal(state.session.index,1);
  assert.deepEqual(state.session.answers,{2:'A',4:'草稿',5:'最新输入'});
  assert.deepEqual(state.session.results,{2:{is_correct:true},3:{is_correct:false}});
  assert.deepEqual(read('practice_deck_2').opts.question_ids,kept);
  assert.deepEqual(read('practice_deck_2').ids,kept);
  // 和 finishPractice 一样完成结算并释放断点，再由小结页重开本组。
  state.session.finished=true;
  (await import('../static/study.js')).forgetPractice(2);
  await state.actions.again();
  assert.deepEqual(lastStart.question_ids,kept);
  assert.equal(state.session.index,0);
  seed(2,[1,6,7,10],3,'错题重练');
  await resume(2);
  assert.deepEqual(ids(),[6,7]);
  assert.equal(state.session.index,1);
  seed(2,[1,6,7,10],2,'错题重练');
  await resume(2);
  assert.equal(ids()[state.session.index],7);
  console.log('误计题剔除、草稿及已答保护、原题定位、末题回退和重复练习通过。');

  for(const label of ['补练未完成题目','顺序练习']){
    seed(2,[1,10],1,label);
    await resume(2);
    assert.deepEqual(ids(),[1,10]);
    assert.equal(state.session.index,1);
  }
  const retained=state.session, before=pref('practice_deck_2');
  seed(0,[1,10],0,'错题重练');
  await resume(0);
  assert.match(toast.textContent,/没有需要重练的错题/);
  assert.equal(pref('practice_deck_0'),null);
  assert.equal(read('practice').slots[0],undefined);
  assert.equal(read('practice_pending')[0].clear,true);
  assert.equal(pref('practice_deck_2'),before);
  assert.equal(state.session,retained);
  seed(0,[1,10],1,'错题回顾');
  const accountOne=pref('practice');
  state.profile=22;
  seed(0,[6,7],1,'错题重练');
  const accountTwo=pref('practice');
  state.profile=11;
  duringRequest=()=>{state.profile=22;};
  await assert.rejects(resume(0),/切换账号/);
  assert.equal(pref('practice'),accountTwo);
  state.profile=11;
  assert.equal(pref('practice'),accountOne);
  duringRequest=()=>{state.epoch=42;};
  await assert.rejects(resume(0),{name:'AbortError'});
  assert.equal(pref('practice'),accountOne);
  assert.equal(state.loadingStudy,false);
  console.log('补练、普通顺序练习、其他题库、其他账号和过期页面的断点保护通过。');
  const {html}=await state.pages.stats();
  assert.match(html,/<strong>0<\/strong><i style="height:0px">/);
  assert.match(html,/<strong>5<\/strong><i style="height:92px"><em style="height:60%">/);
  console.log('无作答日期零柱高和有作答日期正确率通过。');
}
main().catch(e=>{console.error(e);process.exitCode=1;});
