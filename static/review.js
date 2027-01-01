import { $, esc, api, actions, btn, toast, sheet, tag, modes, state, refresh, top, dismiss } from './kit.js';

const flagLabel=on=>on?'已存疑':'存疑';
export const flagButton=q=>btn('flagQuestion',flagLabel(q.flagged),'','flag-button',`data-id="${q.id}" aria-pressed="${!!q.flagged}"`);
export const historyButton=q=>btn('attempts','作答记录','history','plain mini',`data-id="${q.id}"`);

export const labButton=q=>btn('subjectLab',q.passage?'精读与复习卡':'专项复习','','soft mini',`data-id="${q.id}"`);
export async function mountMedia(q,root){
  if(!q.images)return;
  const mod=await import('./photos.js');
  if(root.isConnected)await mod.pictures(q,root);
}
const lab=()=>import('./workbench.js');
async function subjectLab(el){
  const id=Number(el.dataset.id),s=state.session,q=s?.questions[s.index];
  if(state.route==='exam'||!id)return;
  clearTimeout(s?.nextTimer);
  const detail=top()?.question;
  const result=q?.id===id?s.results?.[id]:null;
  const item=detail?.id===id?detail:q?.id===id?{...q,answer:result?.correct_answer||q.answer,explanation:result?.explanation||q.explanation}:null;
  if(!item?.answer)return;
  const mod=await lab();
  if(el.isConnected)mod.openLab(item,result?s.answers[id]:'');
}

async function toggle(el){
  const id=Number(el.dataset.id), enabled=el.getAttribute('aria-pressed')!=='true';
  el.disabled=true;
  try{
    const {flagged}=await api('review/'+id,{enabled});
    if(!el.isConnected)return;
    const s=state.session,q=s?.questions[s.index];
    if(q?.id===id)q.flagged=flagged;
    if(top()?.question?.id===id)top().question.flagged=flagged;
    el.setAttribute('aria-pressed',String(flagged));
    el.textContent=flagLabel(flagged);
    if(state.route==='wrong')refresh();
    toast(flagged?'已加入存疑，答对也可复测':'已取消存疑');
  }finally{el.disabled=false;}
}
function record(item,current){
  const {mode,exam,correct,omitted,at,reference,streak,answer}=item;
  const source=exam?'模拟考试 · 第 '+exam+' 场':modes[mode]||'练习';
  const result=omitted?tag('未完成，不计错'):correct?tag('答对','green'):tag('答错','orange');
  const old=reference==null?'当时的参考答案未保存':`当时答案　${esc(reference)}${current!==reference?'（已修订）':''}`;
  return `<li><div class="between"><b>${esc(source)}</b>${result}</div>
    <small>${esc(at||'时间未知')}${!omitted&&streak!=null?' · 当时连对 '+streak+' 次':''}</small>
    <p>我的答案　${esc(answer||'未填写')}</p>${omitted?'':`<p>${old}</p>`}</li>`;
}
async function attempts(el){
  const path='review/'+el.dataset.id;
  const info=await api(path);
  if(!el.isConnected)return;
  const ctx=sheet('作答记录',`<div class="review-facts">答错 ${info.wrong} 次 · 当前连对 ${info.streak} 次
    <p>当前参考答案　${esc(info.reference)}</p></div>
    <ol class="tss-timeline"></ol><div class="more"></div>
    <p class="hint-gap">仅列出已保留的记录。旧版或同步来的记录可能缺少考试场次、当时答案和连对次数。未作答不会生成新记录。</p>`);
  let offset=0;
  const show=data=>{
    $('.tss-timeline',ctx.el).insertAdjacentHTML('beforeend',data.items.map(x=>record(x,info.reference)).join(''));
    offset+=data.items.length;
    const more=$('.more',ctx.el);
    more.innerHTML=data.more?btn('loadAttempts','更早的记录','down','plain full'):offset?'':'暂无作答记录';
  };
  ctx.load=async button=>{
    button.disabled=true;
    try{show(await api(path+'?offset='+offset));}finally{button.disabled=false;}
  };
  show(info);
}
function schedule(el){
  const enabled=el.dataset.spaced==='true';
  sheet('复习节奏',`<p class="body-copy">${enabled?'正在使用跨天复习':'正在使用快速复习'}。快速模式连续答对 3 次即掌握。</p>
    <p class="body-copy">跨天模式会在答错后的第 1、3、7 天安排复测。提前练习也记录作答，只有到期答对才推进，每天最多一次。再次答错从明天重新开始。</p>
    <small>沿用现有掌握进度。这台设备上的当前学习空间单独设置，多台手机请分别开启。</small>`,
    {footer:btn('setSchedule',enabled?'切换到快速复习':'开启跨天复习','','primary full',`data-on="${!enabled}"`)});
}
actions({subjectLab,media:async()=>{const ctx=top(),mod=await import('./photos.js');if(ctx===top())await mod.attach(ctx);},pocket:async el=>{const mod=await lab();if(el.isConnected)await mod.pocket();},flagQuestion:toggle,attempts,loadAttempts:el=>top()?.load(el),schedule,
  setSchedule:async el=>{
    await api('review/schedule',{enabled:el.dataset.on==='true'});
    dismiss();refresh();
  }
});
