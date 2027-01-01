import {esc,btn,icon,sheet} from './kit.js';

const divider='\n\n【问题】\n';
export function unpack(q){
  const stem=q.stem||'';
  const i=stem.lastIndexOf(divider);
  if(i<0||!['reading','cloze','word_bank','listening'].includes(q.qtype))return {stem,passage:q.passage||''};
  return {stem:stem.slice(i+divider.length),passage:stem.slice(0,i)};
}
const article=q=>({cloze:'完形材料',word_bank:'选词原文',listening:'听力材料'})[q.qtype]||'阅读原文';

function articleBody(q){
  const text=esc(q.passage);
  if(!['cloze','word_bank'].includes(q.qtype))return text;
  const target=q.qtype==='word_bank'?q.original_no:q.stem.match(/\d+/)?.[0]||q.original_no;
  return text.replace(/(?:[（(](\d{1,3})[)）]\s*[_＿]{2,}|\[(\d{1,3})\])/g,(all,a,b)=>(a||b)===target?`<mark>${all}</mark>`:all);
}
export function passageView(q,s){
  if(!q.passage)return s&&q.qtype==='reading'?'<p class="material-tip">此题未附阅读原文，可对照教材作答。</p>':'';
  const words=q.passage.trim().split(/\s+/).length;
  const same=s?.reading?.text===q.passage;
  return `<section class="article-view surface">
    <div class="between">${s?`<button data-act="foldPassage" aria-controls="articleText" aria-expanded="${!same||!s.reading.folded}">${article(q)}${icon('down',16)}</button>`:`<b>${article(q)}</b>`}
    <span>${words} 词</span>${s?btn('fullPassage','查看全文','','plain'):''}</div>
    <div class="article-body" lang="en" ${s?'id="articleText"':''} ${same&&s.reading.folded?'hidden':''} tabindex="0">${articleBody(q)}</div>
    ${s?'<div class="article-track" hidden><i></i></div>':''}
  </section>`;
}
export function openPassage(q){
  sheet(article(q),`<div class="article-body complete" lang="en">${articleBody(q)}</div><p class="reading-question">${esc(q.stem)}</p>`,{footer:btn('dismiss','回到题目')});
}
export const blanks=(q,v)=>{
  const list=String(v||'').split(';');
  return Array.from({length:q.blanks||1},(_,i)=>list[i]||'');
};
// 一行一空的试卷保留每个题号和解析，用同一份词库提示本轮已经选过的词。
export function usedWords(s,q){
  if(q.blanks!==1||!q.chapter||q.options.length<8)return null;
  if(!s.wordGroups){
    const groups=new Map(),links=new Map();
    for(const item of s.questions){
      if(item.qtype!=='word_bank'||item.blanks!==1||!item.chapter||item.options.length<8)continue;
      const key=JSON.stringify([item.bank_id,item.chapter,item.options]);
      const group=groups.get(key)||[];
      group.push(item);groups.set(key,group);links.set(item.id,group);
    }
    s.wordGroups=links;
  }
  const group=s.wordGroups.get(q.id);
  if(!group||group.length<2||group.length>q.options.length)return null;
  const used=new Map();
  group.forEach((item,i)=>{
    if(item.id!==q.id&&s.answers[item.id])used.set(s.answers[item.id],item.original_no||String(i+1));
  });
  return used;
}
export function wordPrompt(s,q,raw,result,readOnly){
  const usedInGroup=readOnly?null:usedWords(s,q);
  const values=blanks(q,raw),correct=blanks(q,result?.correct_answer);
  const gap=s.gap;
  const re=/[_＿]{2,}/.test(q.stem)?/[_＿]{2,}/g:/\[\d+\]/g;
  let n=0;
  const content=esc(q.stem).replace(re,slot=>{
    const i=n++,choice=result?correct[i]:values[i];
    const text=q.options.find(o=>o.key===choice)?.text;
    const state=result?values[i]!==choice&&!readOnly?'miss':'hit':i===gap?'next':choice?'filled':'';
    return `<button type="button" class="word-hole ${state}" data-act="selectGap" data-index="${i}" aria-label="第 ${i+1} 空，${esc(text||'待填')}" aria-pressed="${i===gap}" ${readOnly||result?'disabled':''}><sup>${slot.startsWith('[')?slot.slice(1,-1):q.blanks===1&&q.original_no?esc(q.original_no):i+1}</sup>${esc(text||'　　')}</button>`;
  });
  const title=result?(readOnly?'参考答案':`答对 ${values.filter((v,i)=>v===correct[i]).length} / ${values.length} 空`):readOnly?'回想每个空的答案':`已填 ${values.filter(Boolean).length} / ${values.length} 空`;
  return `<h2 class="stem word-stem" lang="en" tabindex="-1">${content}</h2>
    <div class="word-actions between"><b>${title}</b>${!result&&!readOnly?btn('eraseGap','清空此空','','plain',values[gap]?'':'disabled'):''}</div>
    ${readOnly&&result?'':`<div class="word-tray">${q.options.map(o=>{
      const pos=values.indexOf(o.key),used=pos>=0,earlier=usedInGroup?.get(o.key);
      return `<button data-act="chooseWord" data-key="${esc(o.key)}" class="word-chip${used?' used':earlier?' in-set':''}" aria-pressed="${used}" ${result||readOnly?'disabled':''}><b>${esc(o.key)}</b><span>${esc(o.text)}</span>${used?`<small>${q.blanks===1&&q.original_no?esc(q.original_no):pos+1}</small>`:earlier?`<small>${esc(earlier)}</small>`:''}</button>`;
    }).join('')}</div>`}
    ${!result&&!readOnly?`<p class="word-hint">${usedInGroup?(s.paper60?'每个词限用一次。数字是已用该词的题号。':'数字表示本组之前选用该词的题号。'):'点空位可改词，再点已选词可撤回。每个词限用一次。'}</p>`:''}`;
}
