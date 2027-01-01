import { $, actions, api, btn, dismiss, esc, fail, icon, pref, readJson, save, saveJson, sheet, state, toast, top, types } from './kit.js';
import { portions } from './season-core.js';

// 每个学习空间按原始题号分块。切题只写所在的 256 题，不复制题干、答案或整份题库。
const pageSize=256,indexKey='practice_memo_pages';
const pageKey=(bank,page)=>`practice_memo_log_${bank}_${page}`;
const kind={s:'seen',p:'pending',r:'pending',v:'passed'};
const labels={seen:'看过',pending:'待背',passed:'复测通过'};
const pending=code=>kind[code]==='pending';
const keyOf=q=>pageKey(q.bank_id,Math.floor(q.id/pageSize));
const read=q=>pref(keyOf(q),'')[q.id%pageSize];
export const memoStatus=q=>kind[read(q)]||'';
export const isMemoReview=s=>s?.opts?.memoRetest===true;

function write(q,code){
  const key=keyOf(q),block=pref(key,''),i=q.id%pageSize;
  if(block[i]===code)return true;
  if(!block){
    const pages=readJson(indexKey,{}),bank=q.bank_id,page=Math.floor(q.id/pageSize);
    const list=pages[bank]??=[];
    if(!list.includes(page)){
      list.push(page);
      if(!saveJson(indexKey,pages))return false;
    }
  }
  return save(key,block.slice(0,i).padEnd(i,'0')+code+block.slice(i+1));
}
function eachMark(bank,visit,visibleBanks){
  const index=readJson(indexKey,{});
  const entries=+bank?[[+bank,index[bank]]]:Object.entries(index);
  for(const [id,pages] of entries){
    if(!Array.isArray(pages)||visibleBanks&&!visibleBanks.has(+id))continue;
    for(const page of pages){
      const block=pref(pageKey(id,page),'');
      for(let i=0;i<block.length;i++)if(kind[block[i]])visit(page*pageSize+i,+id,block[i]);
    }
  }
}
export function memoSummary(bank=0,visibleBanks){
  const count={seen:0,pending:0,passed:0};
  eachMark(bank,(_id,_bank,code)=>count[kind[code]]++,visibleBanks);
  return count;
}
function idsBy(bank,status){
  const ids=[];
  eachMark(bank,(id,_bank,code)=>{if(kind[code]===status)ids.push(id);});
  return ids;
}
export const getMemoPending=(bank=0)=>idsBy(bank,'pending');
export const getMemoPassed=(bank=0)=>idsBy(bank,'passed');
function setMark(q,code){
  if(!write(q,code)){
    toast('本机空间不足，背题记录未变更','error');
    return false;
  }
  const s=state.session,el=$('#study [data-act=memoLater]');
  if(el&&s?.questions[s.index]?.id===q.id){
    const on=pending(code);
    el.setAttribute('aria-pressed',String(on));
    el.setAttribute('aria-label',on?'取消稍后再背':'稍后再背');
    el.innerHTML=icon(on?'check':'add',18)+`<span>${on?'已加入':'稍后再背'}</span>`;
  }
  window.dispatchEvent(new CustomEvent('tssmemochange',{detail:{bank:q.bank_id,id:q.id}}));
  return true;
}
// 从「复测通过」重新加入，撤销后仍保留通过记录。
const toggleCode=old=>({p:'s',r:'v',v:'r'})[old]||'p';
export const recordMemoCheck=(q,correct)=>setMark(q,correct?'v':'p');
export function memoControls(s,q,speech){
  let code=read(q);
  if(!kind[code]){
    if(write(q,'s'))code='s';
    else if(!s.memoStorageNotice){
      s.memoStorageNotice=true;
      toast('本机空间不足，未保存浏览记录','error');
    }
  }
  const on=pending(code);
  return `<div class="memo-actions">
    ${btn('memoLater',on?'已加入':'稍后再背',on?'check':'add','mini',`aria-pressed="${on}" aria-label="${on?'取消稍后再背':'稍后再背'}"`)}
    ${btn('memoQueue','清单','list','mini',`data-bank="${s.bank}" aria-label="背题清单"`)}
    ${btn('memoExtra','+5 秒','','mini','hidden aria-label="本题增加 5 秒"')}
    ${speech}
  </div>`;
}
function markLater(el){
  const s=state.session;
  if(!el.isConnected||!s||s.finished||s.opts?.mode!=='memorize'||s.space!==state.profile||top())return;
  const q=s.questions[s.index],next=toggleCode(read(q));
  if(!setMark(q,next))return;
  const on=pending(next);
  const live=$('#studyAnnouncement');
  if(live)live.textContent=on?'已加入待背清单':'已移出待背清单';
}

// 只有今日备考的主动抽查可指定未标记的题。未答题保持原状态。
export async function startMemoReview(bank=0,ids,{spot=false}={}){
  const marked=new Set(spot?ids:getMemoPending(bank));
  const selected=Array.from(new Set(ids??marked)).filter(id=>Number.isSafeInteger(id)&&id>0&&marked.has(id));
  if(!selected.length)return toast(spot?'暂无可抽查题目':'暂无待背题目');
  return state.start({bank_id:+bank,mode:'order',memoRetest:true,label:spot?'无提示抽查':'无提示复测',question_ids:selected});
}

// 分组仅取题号。临时删除的题保持本机标记，恢复后自动回到原来的题库。
async function groupsFor(log,alive){
  const groups=[],order=new Map();
  for(const id of new Set(Array.from(log.values(),v=>v.bank))){
    if(!alive())break;
    let units;
    try{({units}=await api(`banks/${id}/queue`));}
    catch(e){if(e.status===404)continue;throw e;}
    let n=0;
    for(const unit of units){
      const chosen=[];
      for(const qid of unit){
        n++;
        if(log.get(qid)?.bank===id){chosen.push(qid);order.set(qid,n);}
      }
      if(chosen.length)groups.push(chosen);
    }
  }
  return {groups,order};
}
export async function openMemoQueue(bank=0){
  const profile=state.profile,log=new Map();
  eachMark(bank,(id,bank,code)=>log.set(id,{bank,code}));
  const ctx=sheet('背题记录',`<div class="memo-tabs"></div>
    <div class="memo-pages"><select class="control" aria-label="题组"></select></div>
    <div class="memo-undo" role="status"></div>
    <div class="memo-rows" aria-live="polite">正在读取清单…</div>`,{
    cls:'memo-queue',footer:btn('memoRetest','无提示复测','play','primary full','disabled')
  });
  const alive=()=>ctx.el.isConnected&&top()===ctx&&state.profile===profile;
  const tabs=$('.memo-tabs',ctx.el),rows=$('.memo-rows',ctx.el),undo=$('.memo-undo',ctx.el);
  const pages=$('select',ctx.el),launch=$('[data-act=memoRetest]',ctx.el);
  let chosen='pending',index=0,sequence=0;
  let scope;
  try{scope=await groupsFor(log,alive);}
  catch(e){if(alive())rows.textContent=e.message;return;}
  if(!alive())return;
  const {groups,order}=scope;
  function edit(q,code){
    if(!alive()||!setMark(q,code))return false;
    log.get(q.id).code=code;
    return true;
  }
  async function draw(){
    if(!alive())return;
    const stamp=++sequence;
    const counts={pending:0,seen:0,passed:0};
    for(const id of order.keys())counts[kind[log.get(id).code]]++;
    tabs.innerHTML=Object.entries(counts).map(([k,n])=>`<button data-memo-tab="${k}" aria-pressed="${chosen===k}">${labels[k]}<b>${n}</b></button>`).join('');
    const selected=groups.map(group=>group.filter(id=>kind[log.get(id).code]===chosen));
    const parts=portions(selected,30);
    index=Math.max(0,Math.min(index,parts.length-1));
    pages.parentElement.hidden=parts.length<=1;
    pages.replaceChildren(...parts.map((part,i)=>new Option(`第 ${i+1} 组 · ${part.length} 题`,''+i)));
    pages.value=String(index);
    launch.hidden=chosen!=='pending';
    launch.disabled=true;
    if(!parts.length){rows.textContent=chosen==='pending'?'还没有待背题，背题时点「稍后再背」即可加入。':'这里还没有记录。';return;}
    rows.textContent='正在读取原题…';
    let data;
    try{data=await api('practice/start',{bank_id:+bank,mode:'order',question_ids:parts[index]});}
    catch(e){if(alive()&&stamp===sequence)rows.textContent=e.message;return;}
    if(!alive()||stamp!==sequence)return;
    const lookup=new Map(data.questions.map(q=>[q.id,q]));
    const ids=parts[index].filter(id=>lookup.has(id));
    if(!ids.length){rows.textContent='本组题目已变更，请重新打开清单。';return;}
    rows.innerHTML=ids.map(id=>{
      const q=lookup.get(id),source=q.original_no?'原题 '+q.original_no:'第 '+order.get(id)+' 题';
      return `<div class="memo-line"><div><small>${esc([source,types[q.qtype],bank?q.chapter:q.bank_name].filter(Boolean).join(' · '))}</small>
        <p>${esc(q.stem)}</p></div>
        <button data-memo-id="${q.id}">${chosen==='pending'?'移出':'再背'}</button></div>`;
    }).join('');
    rows.onclick=e=>{
      const q=lookup.get(Number(e.target.closest('[data-memo-id]')?.dataset.memoId));
      if(!q||stamp!==sequence)return;
      const old=read(q);
      if(!edit(q,toggleCode(old)))return;
      undo.innerHTML=`<span>${pending(old)?'已移出待背清单':'已加入待背清单'}</span><button>撤销</button>`;
      $('button',undo).onclick=()=>{if(edit(q,old)){undo.replaceChildren();draw().catch(fail);}};
      draw().catch(fail);
    };
    launch.disabled=false;
    $('span',launch).textContent=`${parts.length>1?'复测本组':'无提示复测'} · ${ids.length} 题`;
    ctx.memoLaunch=()=>startMemoReview(bank,ids);
  }
  tabs.onclick=e=>{
    const key=e.target.closest('[data-memo-tab]')?.dataset.memoTab;
    if(!key||key===chosen)return;
    chosen=key;index=0;draw().catch(fail);
  };
  pages.onchange=()=>{index=Number(pages.value);draw().catch(fail);};
  await draw();
}
actions({
  memoLater:markLater,
  memoQueue:el=>{
    if(el.closest('.study-sheet'))dismiss();
    return openMemoQueue(Number(el.dataset.bank)||0);
  },
  memoRetest:el=>top()?.memoLaunch?top().memoLaunch():startMemoReview(Number(el.dataset.bank)||0)
});
