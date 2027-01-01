import {actions,ask,btn,clearSheets,dismiss,esc,go,icon,number,pref,readJson,save,sheet,state,toast,top} from './kit.js';

const key=slot=>'practice_shelf_'+Number(String(slot).replace(/^m/,''));
const names=slot=>['practice_deck_','practice_work_','practice_input_'].map(k=>k+slot);
const parse=raw=>raw===null?null:JSON.parse(raw);
function list(slot){
  const records=readJson(key(slot),null);
  if(Array.isArray(records))return records;
  if(pref(key(slot))!==null)throw Error('本机多组进度暂时无法读取，已保留原记录。');
  return [];
}
export function clearShelf(bank){save(key(bank),null)}
// 先保留原值，再批量更新。任何一项超出本机容量都恢复先前的题序、草稿与索引。
export function commitLocal(changes){
  const before=new Map();
  for(const [name,text] of changes){
    if(!before.has(name))before.set(name,pref(name));
    if(!save(name,text)){
      for(const k of before.keys())save(k,null);
      for(const [k,v] of before)save(k,v);
      throw Error('本机剩余空间不足，原进度已保留。可先在「多组进度」移除不再需要的旧练习。');
    }
  }
}
function capture(slot,entry){
  if(!entry)return;
  const [a,b,c]=names(slot);
  const deck=entry.ids?entry:parse(pref(a)),work=(entry.ids?entry:parse(pref(b)))||{},input=parse(pref(c));
  if(!deck?.ids?.length||!deck.opts)return;
  const results=work.results||{},answers=work.answers||{};
  if(!entry.started&&!entry.index&&!input&&!Object.keys(results).length&&!Object.keys(answers).length&&entry.mode==='order'&&!deck.opts.label)return;
  if(Object.keys(results).length>=deck.ids.length&&entry.mode!=='memorize')return;
  return {...entry,slot,ids:deck.ids,opts:deck.opts,answers,results,input,at:Date.now()};
}
function same(a,b){
  return a.slot===b.slot&&a.label===b.label&&a.index===b.index&&a.ids.length===b.ids.length&&
    a.ids.every((id,i)=>id===b.ids[i])&&JSON.stringify(a.answers)===JSON.stringify(b.answers)&&
    JSON.stringify(a.input)===JSON.stringify(b.input)&&JSON.stringify(a.results)===JSON.stringify(b.results);
}
// 普通练习和背题分别保留一个活动断点，额外的题组留在本机当前学习空间。
export function switchPractice(slot,previous,selected,deck,work,index){
  const changes=[];
  const active=capture(slot,previous);
  if(active||selected){
    const records=list(slot);
    if(selected){
      const i=records.findIndex(e=>e.at===selected.at&&same(e,selected));
      if(i<0)throw Error('这组进度已更新，请重新打开。');
      records.splice(i,1);
    }
    if(active&&!records.some(e=>same(active,e)))records.unshift(active);
    changes.push([key(slot),records.length?JSON.stringify(records):null]);
  }
  const [a,b,c]=names(slot);
  changes.push([a,JSON.stringify(deck)],[b,JSON.stringify(work)],[c,null],['practice',JSON.stringify(index)]);
  commitLocal(changes);
  return !!active;
}
// 当同步带回另一套题序或覆盖尚未提交的内容时，先在本地留一份副本。
export function preservePosition(slot,entry,incoming){
  const active=capture(slot,entry);
  if(!active)return;
  const ids=incoming.ids||[];
  const pending=Object.entries(active.answers).filter(([id,v])=>v&&!active.results[id]);
  if(active.input?.value)pending.push([active.input.id,active.input.value]);
  if(!incoming.clear&&Object.keys(active.results).every(id=>incoming.results?.[id])&&ids.length===active.ids.length&&ids.every((id,i)=>id===active.ids[i])&&
    pending.every(([id,v])=>incoming.answers?.[id]===v))return;
  const records=list(slot);
  if(!records.some(e=>same(active,e)))commitLocal([[key(slot),JSON.stringify([active,...records])]]);
}
const label=r=>r.label||'练习';
function show(bank){
  const all=list(bank),index=readJson('practice')?.slots||{};
  const active=[bank,'m'+bank].filter(k=>index[k]).map(k=>({...index[k],slot:k}));
  const row=(item,pos,current)=>{
    const date=item.at?new Date(item.at).toLocaleString('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',hour12:false}):'';
    const total=item.total||item.ids?.length||0;
    const pending=!!item.input?.value||Object.keys(item.answers||{}).some(id=>item.answers[id]&&!item.results?.[id]);
    return `<div class="shelf-entry"><button data-act="shelfOpen" data-i="${pos}" data-live="${current?1:0}">
      <span class="badge ${current?'blue':'purple'}">${icon(current?'play':'history',20)}</span>
      <span><strong>${esc(label(item))}</strong><small>第 ${number(item.index+1)} / ${number(total)} 题${pending?' · 有草稿':''}${date?' · '+esc(date):''}</small></span>
      ${icon('next',16)}</button>${current?'':btn('shelfRemove','移除','','plain mini',`data-i="${pos}"`)}</div>`;
  };
  const ctx=sheet('多组进度',`<p class="body-copy">切换练习会保留原来的题序和未提交的答案。云同步保留当前练习与背题断点，其余题组只在本机保存。</p>
    ${active.length?'<h3>当前进度</h3>'+active.map((r,i)=>row(r,i,true)).join(''):''}
    ${all.length?'<h3>其他题组</h3>'+all.map((r,i)=>row(r,i,false)).join(''):'<p class="hint-gap">开始另一组练习后，可从这里继续之前的题组。</p>'}`,{cls:'shelf-panel'});
  ctx.resume=async(i,current)=>{
    if(state.loadingStudy)return;
    const record=(current?active:all)[i];
    if(!record)return;
    const s=await state.restoreGroup(record.slot,current?null:record);
    if(s){state.session=s;clearSheets();go('practice')}
  };
  ctx.remove=async i=>{
    const record=all[i],owner=state.profile;
    if(!record||!await ask('移除这组进度？',`将移除「${label(record)}」的断点和未提交草稿，已提交成绩、笔记和错题会保留。`,'移除',true)||top()!==ctx||owner!==state.profile)return;
    const latest=list(bank),at=latest.findIndex(e=>e.at===record.at&&same(e,record));
    if(at<0)return toast('进度已变化，请重新打开');
    latest.splice(at,1);
    commitLocal([[key(bank),latest.length?JSON.stringify(latest):null]]);
    dismiss();show(bank);
  };
}
actions({studyShelf:el=>show(+el.dataset.bank),shelfOpen:el=>top().resume(+el.dataset.i,el.dataset.live==='1'),shelfRemove:el=>top().remove(+el.dataset.i)});
