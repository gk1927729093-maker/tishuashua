import {actions, api, btn, esc, fail, icon, number, readJson, sheet, state, top} from './kit.js';

const isSprint=s=>s.opts?.label?.endsWith('分钟冲刺')&&s.bank>0;
const isRetest=s=>s.opts?.review==='night';

// 后端用同一事务验证可见题目并合并已有清单，退出、背题和未交卷均不会经过这里。
export async function saveSprint(s){
  if(!isSprint(s))return true;
  if(s.sending||s.finished||state.session!==s)return false;
  const wrong=[],flagged=[];
  for(const q of s.questions){
    if(s.results[q.id]?.is_correct===false)wrong.push(q.id);
    if(q.flagged)flagged.push(q.id);
  }
  if(!wrong.length&&!flagged.length)return true;
  s.sending=true;
  const uid=state.profile;
  try{
    const data=await api('season/night',{bank:s.bank,wrong,flagged});
    if(state.session!==s||uid!==state.profile||state.route!=='practice')return false;
    s.sprintSaved=data.count;
    return true;
  }catch(e){fail(e);return false;}
  finally{s.sending=false;}
}

export function replayOptions(s){
  return isRetest(s)?{...s.opts,review:undefined,label:'再次练习'}:s.opts;
}

export function nightSummary(s){
  if(!isSprint(s)&&!isRetest(s))return '';
  const wrong=s.questions.filter(q=>s.results[q.id]?.is_correct===false);
  const rest=s.questions.length-Object.keys(s.results).length;
  const text=isRetest(s)?`本轮错题 ${wrong.length} 道，明天再练。${rest?'未交的 '+rest+' 道仍在待复测清单。':''}`:
    s.sprintSaved?`已把本轮错题和存疑题合并为 ${s.sprintSaved} 道。新题明天复测，已到期的保留原日期。`:'这轮没有新增的错题或存疑题。';
  const items=isRetest(s)?wrong:s.questions.filter(q=>q.flagged||s.results[q.id]?.is_correct===false);
  return `<div class="surface review-facts night-summary">${isRetest(s)?'隔夜复测':'最后复习清单'}<p>${text}</p>
    ${items.length?`<details><summary>查看本轮题目 · ${items.length} 道</summary>${items.slice(0,20).map(q=>`<p>${esc(q.stem.slice(0,88))}</p>`).join('')}${items.length>20?'<small>这里仅展示前 20 道。</small>':''}</details>`:''}
    ${items.length||isRetest(s)?btn('nightQueue','查看隔夜复测','history','subtle full'):''}</div>`;
}

export function nightEntry(banks){
  let due=0,total=0;
  for(const b of banks)if(b.night){due+=b.night.due;total+=b.night.total;}
  if(!total)return '';
  return `<button class="surface night-entry" data-act="nightQueue">${icon('history',19)}<b>隔夜复测</b>
    <span>${due?'待复测 '+number(due)+' 道':'明天 '+number(total)+' 道'}</span>${icon('next',17)}</button>`;
}
function resume(bank){
  const entry=readJson('practice')?.slots?.[bank];
  return entry&&(entry.opts||readJson('practice_deck_'+bank)?.opts)?.review==='night';
}
async function nightQueue(){
  const epoch=state.epoch;
  const {items}=await api('season/night');
  if(epoch!==state.epoch)return;
  const rows=items.map(x=>{
    const due=x.ids.length,n=due+x.later,overlap=x.wrong+x.flagged-n;
    const counts=n?`<p>错题 ${x.wrong} 道 · 存疑 ${x.flagged} 道${overlap?' · 重合 '+overlap+' 道':''}</p>`:'';
    return `<section class="night-row"><b>${esc(x.name)}</b>${counts}
      ${x.attempted?`<p>今天首答正确 ${x.correct} / ${x.attempted}</p>`:''}
      ${x.later?`<p>明天复测 ${x.later} 道</p>`:''}
      ${due?btn('nightStart',(resume(x.bank)?'继续复测':'无提示复测')+' · '+due+' 道','play','primary full',`data-bank="${x.bank}"`):''}</section>`;
  });
  const ctx=sheet('隔夜复测',`<p class="body-copy">冲刺中的错题和标记存疑的题，次日合并复测。答前不展示解析，跳过不计错，答错明天再练。</p>${rows.join('')||'<p class="hint-gap">还没有清单。完成一轮考前冲刺或 5 分钟快练后，符合条件的题会出现在这里。标记存疑的题连对两次，也会安排一次次日抽查。</p>'}`);
  ctx.startNight=bank=>{
    const item=items.find(x=>x.bank===bank);
    if(!item?.ids.length)return;
    if(resume(bank))return state.actions.resumePractice({dataset:{bank}});
    return state.start({bank_id:bank,mode:'order',question_ids:item.ids,review:'night',label:'隔夜复测'});
  };
}
actions({nightQueue,nightStart:el=>top()?.startNight?.(Number(el.dataset.bank))});
