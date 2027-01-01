// 单题回收站页面测试。使用内存中的请求替身，不启动客户端或浏览器。
const assert=require('node:assert/strict');
const toast={};
const memory=new Map();
Object.defineProperty(globalThis,'localStorage',{value:{
  getItem:k=>memory.get(k)??null,setItem:(k,v)=>memory.set(k,v),removeItem:k=>memory.delete(k),
}});
Object.assign(globalThis,{
  window:new EventTarget(),location:{hash:''},matchMedia:()=>new EventTarget(),
  document:Object.assign(new EventTarget(),{querySelector:s=>s==='#toast'?toast:null,querySelectorAll:()=>[]}),
  setTimeout:()=>0,setInterval:()=>0,
});
let refreshed=0,changed=0,restored=false;
window.addEventListener('tsrender',()=>refreshed++);
window.addEventListener('tsbankschanged',()=>changed++);
globalThis.fetch=async (path,options)=>{
  if(path==='/api/practice/start'){
    const body=JSON.parse(options.body);
    assert.equal(body.resume,true);
    assert.deepEqual(body.question_ids,[26,27]);
    if(!restored)return Response.json({error:'已保留断点和草稿。请先从回收站恢复这组练习中的题目或题库。'},{status:409});
    return Response.json({bank_id:7,questions:[{id:26},{id:27}]});
  }
  if(path==='/api/recovery')return Response.json({banks:[],trash:[],versions:[],questions:7,trashed_questions:25});
  if(path==='/api/recovery/questions?bank_id=7&offset=24'){
    return Response.json({items:restored?[]:[{id:27,bank_name:'判断与概念',stem:'合成题目',qtype:'judge',removed:'2026-01-01 08:02:09'}],
      offset:restored?0:24,limit:24,total:restored?0:25});
  }
  assert.equal(path,'/api/recovery/question/27/restore');
  assert.equal(options.method,'POST');
  assert.equal(options.headers['X-TSS-Profile'],'42');
  restored=true;
  return Response.json({ok:true,id:27});
};
async function main(){
  await import('../static/data-care.js');
  const {state,saveJson}=await import('../static/kit.js');
  state.profile=42;
  saveJson('practice',{current:7,slots:{7:{bank:7,label:'顺序练习',index:1,total:2,started:true}}});
  saveJson('practice_deck_7',{ids:[26,27],opts:{bank_id:7,mode:'order'}});
  saveJson('practice_input_7',{id:27,value:'未提交的合成草稿'});
  const resume=()=>state.actions.resumePractice({dataset:{bank:'7'}});
  const before=new Map(memory);
  await assert.rejects(resume(),/已保留断点和草稿/);
  assert.deepEqual(memory,before);
  assert.match(await state.pages.data(),/25 道暂存题/);
  const page=()=>state.pages.data('questions','7','24');
  const html=await page();
  for(const value of ['单题回收站','合成题目','判断与概念','2026-01-01 08:02','2 / 2','data-to="bank/7"','data-to="data/questions/7/0"','data-act="restoreQuestion"']){
    assert.ok(html.includes(value),value);
  }
  await state.actions.restoreQuestion({dataset:{id:'27'},isConnected:true});
  assert.equal(toast.textContent,'已恢复到原题库');
  assert.equal(changed,1);
  assert.equal(refreshed,1);
  assert.match(await page(),/没有暂存的题目/);
  await resume();
  assert.equal(state.session.index,1);
  assert.equal(state.session.answers[27],'未提交的合成草稿');
  console.log('单题回收站入口、分页、恢复、账号标记、刷新通知、空状态与断点草稿保护通过。');
}
main().catch(e=>{console.error(e);process.exitCode=1;});
