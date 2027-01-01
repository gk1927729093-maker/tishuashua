import { $,actions,api,btn,copy,empty,esc,formatAnswer,header,icon,iconBtn,input,link,number,pages,percent,readJson,saveJson,sheet,state,tag,toast,top,types } from './kit.js';
import { alternatives,lastSheet,outline,topicKey } from './revision-core.js';
import './english-lab.js';

export function revisionTools(bank,groups){
  const items=[['history','多组进度',''],['calendar','考前推演','forecast'],['target','考点对照','revision'],['file','考前最后一页','lastpage']];
  if(groups.some(t=>['reading','word_bank','cloze','listening','translation'].includes(t.qtype)))items.push(['text','英语专项','englishlab']);
  return `<div class="surface rev-tools">${items.map(([symbol,label,page])=>`<button type="button" ${page?`data-act="goto" data-to="${page}/${bank}"`:`data-act="studyShelf" data-bank="${bank}"`}>
    ${icon(symbol,20)}<span>${label}</span></button>`).join('')}</div>`;
}

const recordKey=bank=>'practice_transfer_'+bank;
export function recordTransfer(bank,id,ok){
  const results=readJson(recordKey(bank),{});
  results[id]={ok,at:Date.now(),count:(results[id]?.count||0)+1};
  return saveJson(recordKey(bank),results);
}
const short=(s,n=128)=>s.length<=n?s:s.slice(0,n)+'…';
function answer(q){
  const value=formatAnswer(q,q.answer);
  if(!['multiple','single','cloze','listening','reading'].includes(q.qtype))return value;
  const parts=q.options?.filter(o=>q.answer.includes(o.key)).map(o=>o.key+'. '+o.text);
  return parts?.length?parts.join('　'):value;
}
async function full(bank,ids){
  if(!ids.length)return new Map();
  const {questions}=await api('practice/start',{bank_id:bank,question_ids:ids,mode:'memorize'});
  return new Map(questions.map(q=>[q.id,q]));
}
async function load(bank){
  const [data,{banks},{traps}]=await Promise.all([api('banks/'+bank+'/revision'),api('banks'),api('season/insights?traps_only=true&bank_id='+bank)]);
  return {bank,name:banks.find(b=>b.id===bank)?.name||'当前题库',model:outline(data.items),traps:new Map(traps.map(t=>[t.id,t])),
    checks:readJson(recordKey(bank),{}),shown:new Map()};
}
function solution(q,trap){
  const error=trap&&q.options?.find(o=>o.key===trap.key);
  return `<div class="rev-solution"><b>${esc(short(answer(q),240))}</b>
    ${error?`<p class="rev-trap">曾误选 ${esc(error.key)} 共 ${trap.times} 次 · ${esc(short(error.text))}</p>`:''}
    ${q.explanation?`<p>${esc(short(q.explanation,170))}</p>`:''}
    ${q.note?`<small>我的笔记 · ${esc(short(q.note))}</small>`:''}</div>`;
}
const detail=id=>`data-act="detail" data-id="${id}"`;
function tryAnother(data,g,original,from='revision'){
  const revealed=[...data.shown.values()];
  const rows=alternatives(g,original,data.checks,revealed);
  if(!rows.length){
    if(g.distinct&&revealed.length)toast('本页的其他题已看过答案，稍后再来复测');
    else toast('该考点暂时没有题干不同的题目');
    return;
  }
  const ids=rows.slice(0,3).map(r=>r.id);
  const ctx=sheet('同考点换题',`<div class="rev-detail"><h3>${esc(g.name)}</h3>
    <p>换 ${ids.length} 道同考点的其他题。优先选未做过的题，跳过原题和重复题干。</p>
    <small>仅记录本机复测结果，不影响正式成绩、错题本和待背清单。</small></div>`,{footer:btn('transferGo','开始复测','play','primary full')});
  ctx.el.revision=ctx;
  ctx.begin=()=>state.start({bank_id:data.bank,mode:'order',memoRetest:true,label:'同考点换题',question_ids:ids,variant:from});
}
function topicDetail(data,g){
  const {rows}=g;
  let pos=0;
  const ctx=sheet(g.name,`<div class="rev-detail">
    <p>${esc(g.source)} · ${rows.length} 题${g.attempts?' · '+g.correct+'/'+g.attempts+' 次正确':''}</p>
    ${g.topic?'':'<small>这些题只按章节整理，不作为同考点复测依据。</small>'}
    <div class="rev-rows"></div></div>`,{cls:'topic-panel'});
  ctx.el.revision=ctx;
  const list=$('.rev-rows',ctx.el);
  function draw(){
    list.querySelector('[data-act=revMoreRows]')?.remove();
    const batch=rows.slice(pos,pos+16);pos+=batch.length;
    list.insertAdjacentHTML('beforeend',batch.map(q=>{
      const prev=data.checks[q.id];
      return `<article><small>${esc(types[q.kind])} ${q.wrong?' · 错 '+q.wrong+' 次':''}${q.flagged?' · 存疑':''}${prev?' · 上次换题'+(prev.ok?'通过':'需巩固'):''}</small>
        <button class="rev-stem" data-act="revOriginal" data-id="${q.id}">${esc(q.stem)} ${icon('next',15)}</button>
        ${g.distinct?`<div class="rev-row-actions">${btn('revCompare','对照原题','list','plain mini',`data-id="${q.id}"`)}
        ${btn('revTransfer','换题复测','random','soft mini',`data-id="${q.id}"`)}</div>`:''}</article>`;
    }).join('')+(pos<rows.length?btn('revMoreRows','继续展开','down','plain full'):''));
  }
  draw();
  ctx.nextPage=draw;
  ctx.open=el=>{
    const q=data.model.byId.get(+el.dataset.id);
    data.shown.set(q.id,q);
    return state.actions.detail(el);
  };
  ctx.transfer=id=>tryAnother(data,g,data.model.byId.get(id));
  ctx.compare=async id=>{
    const a=data.model.byId.get(id),b=rows.find(v=>v.identity&&v.identity!==a.identity);
    if(!b)return toast('暂无可对照的其他题');
    const pair=[a,b],records=await full(data.bank,pair.map(q=>q.id));
    if(top()!==ctx||state.profile!==data.owner)return;
    if(records.size!==2)return toast('题库已变化，请重新打开');
    for(const q of pair)data.shown.set(q.id,q);
    const parts=pair.map(r=>{
      const q=records.get(r.id);
      return `<article><small>${esc(types[q.qtype])} · ${esc(q.chapter||g.name)}</small>
        <button class="rev-stem" ${detail(q.id)}>${esc(q.stem)} ${icon('next',15)}</button>
        ${solution(q,data.traps.get(q.id))}</article>`;
    });
    sheet('对照原题',`<div class="rev-detail"><h3>${esc(g.name)}</h3><small>对照题干的限定条件与原题参考答案。</small><div class="rev-rows">${parts.join('')}</div></div>`);
  };
}
async function revision(raw){
  const id=+raw,owner=state.profile,data=await load(id);
  if(owner!==state.profile)return;
  data.owner=owner;
  const {groups}=data.model;
  const weak=groups.filter(g=>g.topic&&g.weak).length,distinct=groups.filter(g=>g.distinct).length;
  const html=header('考点对照',data.name,'','bank/'+id)+`<div class="rev-page topic-index">
    <div class="surface rev-head">
      <div class="between"><h2>${number(groups.filter(g=>g.topic).length)} 个考点</h2>${link('考前最后一页','lastpage/'+id)}</div>
      <p>${weak} 个薄弱考点 · ${distinct} 个可换题复测</p>
      ${input('topicSearch','','搜索考点或题干','type="search" aria-label="搜索考点或题干"')}
      <div class="rev-filter">${['全部','薄弱','能换题','存疑'].map((name,i)=>`<button data-act="revFilter" data-i="${i}">${name}</button>`).join('')}</div>
    </div>
    <details class="rev-info"><summary>如何整理这些考点？</summary>
      <p>优先合并题库标签，缺少标签时从题干或解析中提取明确的词组。无法确定的题按章节单列。有效作答至少 2 次且正确率低于 80% 标为薄弱。换题复测只用题库中题干不同的原题。</p></details>
    <div class="rev-results"></div></div>`;
  return {html,mount(view){
    let filter=0,limit=24,found=[];
    const root=$('.topic-index',view),list=$('.rev-results',root),search=$('#topicSearch',root);
    function render(){
      list.innerHTML=found.slice(0,limit).map((g,i)=>{
        const checks=g.rows.filter(q=>data.checks[q.id]);
        return `<button class="surface topic-card" data-act="revOpen" data-i="${i}">
          <div class="between"><span>${esc(g.source)} · ${number(g.rows.length)} 题</span>
            ${g.weak?tag('薄弱','orange'):g.distinct?tag('可换题','blue'):''}</div>
          <h3>${esc(g.name)}</h3><p>${esc(short(g.rows[0].stem,84))}</p>
          <div class="between"><small>${g.attempts?'正确率 '+percent(100*g.correct/g.attempts):'尚未作答'}${g.flagged?' · 存疑 '+g.flagged:''}${checks.length?' · 换题通过 '+checks.filter(q=>data.checks[q.id].ok).length+'/'+checks.length:''}</small>${icon('next',16)}</div></button>`;
      }).join('')+(limit<found.length?btn('revNext','展开更多','down','plain full'):'')||empty('search','没有匹配的考点','试试其他关键词或筛选条件。');
    }
    root.filter=i=>{
      limit=24;filter=i;
      root.querySelectorAll('[data-act=revFilter]').forEach(el=>el.setAttribute('aria-pressed',+el.dataset.i===filter));
      const kw=topicKey(search.value);
      found=groups.filter(g=>(!kw||g.search.includes(kw))&&[true,g.topic&&g.weak,g.distinct,g.flagged][filter]);
      render();
    };
    root.nextPage=()=>{limit+=24;render()};
    root.open=i=>topicDetail(data,found[i]);
    search.oninput=()=>root.filter(filter);root.filter(0);
  }};
}
async function lastpage(raw){
  const id=+raw,owner=state.profile,data=await load(id);
  if(owner!==state.profile)return;
  const items=lastSheet(data.model);
  const head=header('考前最后一页',data.name,items.length?iconBtn('revCopy','copy','复制复习提纲'):'','bank/'+id);
  if(!items.length)return head+empty('verified','暂时没有特别需要巩固的题','错题、存疑题和薄弱考点会自动出现在这里。',btn('goto','看看全部考点','target','soft',`data-to="revision/${id}"`));
  const records=await full(id,items.map(({q})=>q.id));
  if(owner!==state.profile)return;
  const cards=items.map(({q:r,reason,group},i)=>{
    const q=records.get(r.id);
    if(!q)return '';
    data.shown.set(r.id,r);
    return `<article class="surface last-card"><small>${esc(reason)} · ${esc(types[q.qtype])}</small>
      <h3>${esc(group.name)}</h3><button class="rev-stem" ${detail(r.id)}>${esc(short(q.stem,155))} ${icon('next',15)}</button>
      ${solution(q,data.traps.get(r.id))}
      ${group.distinct?btn('lastTransfer','同考点换题','random','plain mini',`data-i="${i}"`):''}</article>`;
  });
  const html=head+`<div class="rev-page last-page">
    <div class="surface last-top"><div><h2>只看这 ${records.size} 题</h2><small>优先反复出错、存疑和薄弱考点，最多 10 题。</small></div>
      ${btn('revHide','遮住答案','','soft mini','aria-pressed="false"')}</div>
    ${cards.join('')}${btn('goto','展开全部考点','target','soft full',`data-to="revision/${id}"`)}</div>`;
  return {html,mount(view){
    const root=$('.last-page',view);
    root.transfer=i=>tryAnother(data,items[i].group,items[i].q,'lastpage');
    $('[data-act=revCopy]',view).run=()=>{
      const hidden=root.classList.contains('conceal');
      const lines=items.flatMap(({q:r,reason,group})=>{
        const q=records.get(r.id);if(!q)return [];
        return [[group.name+'（'+reason+'）',q.stem,hidden?'':[answer(q),q.explanation].filter(Boolean).join('\n')].filter(Boolean).join('\n')];
      });
      return copy([data.name+' · 考前最后一页',...lines].join('\n\n'));
    };
  }};
}
pages({revision,lastpage});
const topics=el=>el.closest('.topic-index'),ctx=el=>el.closest('.sheet').revision;
actions({
  revFilter:el=>topics(el).filter(+el.dataset.i),revNext:el=>topics(el).nextPage(),revOpen:el=>topics(el).open(+el.dataset.i),
  revOriginal:el=>ctx(el).open(el),revMoreRows:el=>ctx(el).nextPage(),revTransfer:el=>ctx(el).transfer(+el.dataset.id),
  revCompare:el=>ctx(el).compare(+el.dataset.id),transferGo:el=>ctx(el).begin(),
  revCopy:el=>el.run(),lastTransfer:el=>el.closest('.last-page').transfer(+el.dataset.i),
  revHide:el=>{
    const hide=el.closest('.last-page').classList.toggle('conceal');
    el.setAttribute('aria-pressed',hide);$('span',el).textContent=hide?'显示答案':'遮住答案';
  }
});
