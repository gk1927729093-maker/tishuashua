import {$,$$,api,esc,fail,state} from './kit.js';

const categories=['wrong','unfinished','flagged'];

function explanation(d,entry){
  const extra=entry.ids.length-entry.hits;
  const info=[];
  if(extra)info.push(`本轮目标 ${entry.hits} 题，按原顺序补齐同篇 ${extra} 题。附带题不计本组失分，不会自动记错。`);
  else if(entry.count>entry.hits)info.push(`本轮从 ${entry.count} 题中选取 ${entry.hits} 题。`);
  if(d.overlap)info.push(`${d.overlap} 道存疑题也是错题。`);
  return info.join('')+'练习不改变原成绩。';
}

// 单独加载，不等待短练推荐即可看成绩、补练和自评。关闭报告后丢弃旧请求与题组。
export function mountExamFocus(root,id,bank){
  const host=$('[data-exam-focus]',root);
  if(!host)return;
  const ctl=new AbortController(),epoch=state.epoch,owner=state.profile;
  const active=()=>!ctl.signal.aborted&&host.isConnected&&state.route==='report'&&epoch===state.epoch&&owner===state.profile;
  let busy=false;
  function show(d){
    if(!active()||d.bank_id!==bank||d.exam_id!==id)return;
    const groups=categories.map(k=>d[k]);
    const options=[...groups,...d.topics];
    const first=d.topics.length?groups.length:groups.findIndex(g=>g.ids.length);
    if(first<0)return;
    const labels=['答错',d.partial?'未完成':'未答','当前存疑'];
    const tiles=groups.map((g,i)=>`<button type="button" data-pick="${i}" ${g.ids.length?'':'disabled'}>
      <strong>${g.count}</strong>${labels[i]}</button>`).join('');
    const topics=d.topics.map((t,i)=>`<button type="button" class="focus-topic" data-pick="${groups.length+i}">
      <span>${esc(t.name)}</span><small>${t.hits} 题 · 失 ${t.loss||'&lt;0.01'} 分</small></button>`).join('');
    const note=(d.partial?`未答 ${d.unfinished.count-d.partial} 题，部分作答 ${d.partial} 题。`:'')+
      (d.unfinished.count?'未完成的题只补练。':'');
    host.innerHTML=`<section class="surface exam-focus" aria-label="考后短练">
      <div class="focus-heading"><h2>考后短练</h2><span>选择本轮练习范围</span></div>
      <div class="focus-groups">${tiles}</div>
      ${note?`<p>${note}</p>`:''}
      ${topics?`<h3>知识点短练</h3><p>只统计本轮答错或自评扣分的题。涉及多个知识点时平分失分。</p>${topics}`:''}
      <p data-focus-explain aria-live="polite"></p>
      <button type="button" class="btn soft full" data-focus-start></button>
    </section>`;
    const picks=$$('[data-pick]',host),launch=$('[data-focus-start]',host),desc=$('[data-focus-explain]',host);
    let chosen;
    function choose(index){
      if(!options[index]?.ids.length)return;
      chosen=index;
      for(const el of picks)el.setAttribute('aria-pressed',String(Number(el.dataset.pick)===chosen));
      desc.textContent=explanation(d,options[chosen]);
      launch.textContent=`${categories[chosen]==='unfinished'?'开始补练':'开始短练'} · ${options[chosen].ids.length} 题`;
    }
    choose(first);
    host.onclick=async e=>{
      if(!active()||busy)return;
      const pick=e.target.closest('[data-pick]');
      if(pick)return choose(Number(pick.dataset.pick));
      if(!e.target.closest('[data-focus-start]'))return;
      busy=true;
      launch.disabled=true;
      try{
        await state.start({bank_id:bank,mode:'order',label:'考后短练',question_ids:[...options[chosen].ids],
          ...(categories[chosen]==='unfinished'?{review:'unfinished'}:{})});
      }catch(err){if(active())fail(err);}
      finally{busy=false;launch.disabled=false;}
    };
  }
  function load(){
    host.onclick=null;
    host.innerHTML='';
    api('exam/'+id+'/focus',undefined,undefined,ctl.signal).then(show).catch(err=>{
      if(!active()||err.status===404)return;
      host.innerHTML='<button type="button" class="btn subtle full" data-focus-retry>重新加载考后短练</button>';
      host.onclick=()=>{if(active())load();};
    });
  }
  load();
  return ()=>{ctl.abort();host.onclick=null;};
}
