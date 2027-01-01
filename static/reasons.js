import {actions,api,go,icon,refresh,state} from './kit.js';
import {reduced} from './motion.js';

const names=['审题失误','概念不清','记忆混淆','计算错误'];
export const reasonMask=value=>Number.isInteger(+value)&&+value>0&&+value<16?+value:0;

function choices(action,mask){
  return names.map((name,index)=>{
    const bit=1<<index;
    return `<button type="button" data-act="${action}" data-bit="${bit}" aria-pressed="${!!(mask&bit)}">${name}</button>`;
  }).join('');
}
const selectedNames=mask=>names.filter((_,i)=>mask&(1<<i));
const reasonLabel=mask=>mask?selectedNames(mask).join(' · '):'标记错因';

export function reasonPicker(q,caption=true){
  const mask=reasonMask(q.reason_mask);
  const attrs=`class="reason-picker" data-reason-id="${q.id}" data-mask="${mask}" data-owner="${state.profile||0}"`;
  const picker=`<div class="reason-choices">${choices('markReason',mask)}</div>`;
  if(caption)return `<div ${attrs} role="group" aria-label="标记错因，可多选">
    <div class="reason-title">标记错因<span>可多选 · 仅本机</span></div>${picker}</div>`;
  return `<details ${attrs}>
    <summary>${icon('edit',16)}<span data-reason-summary>${reasonLabel(mask)}</span>
      <span class="reason-edit">编辑错因<small>可多选 · 仅本机</small></span>${icon('down',15)}</summary>
    ${picker}
  </details>`;
}
// 展开列表底部的编辑区时，借用页面现有的滚动留白避开导航栏。
document.addEventListener('toggle',({target})=>{
  if(target.open&&target.matches('.wrong-card .reason-picker')){
    target.scrollIntoView({block:'nearest',behavior:reduced()?'auto':'smooth'});
  }
},true);
export function wrongPath(tab,bank,mask=state.args[2]){
  return `wrong/${tab}/${bank}${tab!=='doubt'&&reasonMask(mask)?'/'+Number(mask):''}`;
}
export function reasonFilter(mask,total){
  return `<details class="reason-filter" ${mask?'open':''}>
    <summary>${icon('filter',18)}<span>${mask?`已选 ${selectedNames(mask).length} 个错因`:'按错因筛选'}</span>${icon('down',15)}</summary>
    <div class="reason-title"><span role="status">${mask?`匹配任一项 · ${total} 题`:'可多选，匹配任一项'}</span>
      ${mask?'<button type="button" data-act="filterReasons" aria-label="清除错因筛选">清除</button>':''}</div>
    <div class="reason-choices" role="group" aria-label="按错因筛选">${choices('filterReasons',mask)}</div>
  </details>`;
}
function paint(group,mask){
  group.dataset.mask=mask;
  const summary=group.querySelector?.('[data-reason-summary]');
  if(summary)summary.textContent=reasonLabel(mask);
  for(const button of group.querySelectorAll('[data-bit]')){
    button.setAttribute('aria-pressed',String(!!(mask&+button.dataset.bit)));
  }
}
// 先响应触摸，连续选择合并成最后一次状态。仅改当前卡片，不重画练习或保存答题草稿。
async function markReason(el){
  const group=el.closest('[data-reason-id]'),uid=+group.dataset.owner;
  if(uid!==(state.profile||0))return;
  let saved=+group.dataset.mask;
  paint(group,saved^+el.dataset.bit);
  if(group.getAttribute('aria-busy')==='true')return;
  const id=+group.dataset.reasonId,session=state.session;
  const q=state.route==='practice'&&session?.questions[session.index];
  group.setAttribute('aria-busy','true');
  try{
    while(saved!==+group.dataset.mask){
      const next=+group.dataset.mask;
      const result=await api(`wrong/${id}/reasons`,{uid,reason_mask:next});
      if(uid!==(state.profile||0))return;
      if(result?.reason_mask!==next)throw Error('错因未保存，请重试');
      saved=result.reason_mask;
      if(q?.id===id&&session===state.session)q.reason_mask=saved;
    }
    const filter=reasonMask(state.args[2]);
    if(group.isConnected&&state.route==='wrong'&&filter&&!(saved&filter))refresh();
  }catch(e){
    paint(group,saved);
    throw e;
  }finally{group.removeAttribute('aria-busy');}
}
actions({
  markReason,
  filterReasons:el=>{
    const [tab='active',bank='0',mask]=state.args;
    go(wrongPath(tab,bank,el.dataset.bit?reasonMask(mask)^+el.dataset.bit:0),true);
  }
});
