// 广场的评价与订阅只属于当前登录会话。旧服务不返回 quality 时沿用原搜索和试做。
import { $, $$, actions, api, ask, btn, dismiss, esc, icon, number, select, sheet, state, toast, top } from './kit.js';

const scopes={all:'全部',favorites:'已收藏',subscriptions:'已订阅',updates:'订阅更新'};
const categories=[['answer','答案或解析'],['duplicate','重复题目'],['format','排版或图片'],['incomplete','资料缺失'],['other','其他问题']];
const handlers=new WeakMap();
const control=(op,text,attrs='')=>`<button type="button" data-act="plazaQuality" data-op="${op}" ${attrs}>${text}</button>`;
const star=`<svg class="pq-star" viewBox="0 0 24 24" aria-hidden="true"><path d="m12 2 3.05 6.18 6.82 1-4.94 4.8 1.17 6.8L12 17.56l-6.1 3.22 1.17-6.8-4.94-4.8 6.82-1z"/></svg>`;
const average=q=>q.votes?Number(q.average).toFixed(1):'';

function filters(summary,scope){
  const updates=summary.updates>0||scope==='updates';
  const tabs=['all','favorites','subscriptions'].map(value=>{
    const text=scopes[value]+(value==='all'?'':' '+number(summary[value]));
    return control('scope',text,`data-scope="${value}" aria-pressed="${scope===value||(scope==='updates'&&value==='subscriptions')}"`);
  }).join('');
  return `<div class="pq-filters" role="group" aria-label="广场范围">${tabs}</div>
    ${updates?control('scope',`${icon('refresh',17)}<span>${summary.updates?number(summary.updates)+' 份订阅有新修订':'已查看所有新修订'}</span>${scope==='updates'?'返回订阅':'查看'}${icon('next',15)}`,`class="pq-updates" data-scope="${scope==='updates'?'subscriptions':'updates'}"`):''}
    ${summary.unavailable?`<div class="pq-hidden"><span>${number(summary.unavailable)} 份收藏或订阅暂未公开</span>${control('clear_unavailable','清理')}</div>`:''}`;
}
export const qualityHeader=data=>data.quality?`<div id="pqHeader">${filters(data.quality,data.quality.scope)}</div>`:'';

const reviewLabel=q=>star+(q.votes?`${average(q)} · 评分反馈`:'评分与反馈');
const reviewHint=q=>q.votes?`${average(q)} 星，${number(q.votes)} 人评分，查看评分及质量反馈`:'评分与质量反馈';
function controls(bank){
  const q=bank.quality;
  const edit=q.updated?`<div class="pq-revision"><span>已修订至第 ${number(q.revision)} 版</span>
    ${bank.update_bank?btn('openBankUpdates','对比更新','','plain mini',`data-tab="updates" data-bank-id="${Number(bank.update_bank)}"`):''}
    ${control('seen','标为已读','aria-label="标为已读，不改变本机题库"')}</div>`:'';
  return `${edit}<div class="pq-controls">
    ${control('review',reviewLabel(q),`aria-label="${reviewHint(q)}" aria-haspopup="dialog"`)}
    ${control('favorite',icon('bookmark',16,q.favorite)+(q.favorite?'已收藏':'收藏'),`aria-pressed="${!!q.favorite}"`)}
    ${control('subscribe',icon('refresh',16)+(q.subscribed?'已订阅':'订阅'),`aria-pressed="${!!q.subscribed}" aria-label="${q.subscribed?'取消订阅':'订阅题库修订'}"`)}
  </div>`;
}
export const qualityCard=bank=>bank.quality?.revision?`<div class="pq-card" data-remote="${Number(bank.id)}">${controls(bank)}</div>`:'';

function scoreText(q){
  return (q.votes?`${average(q)} 星 · ${number(q.votes)} 人评分`:'还没有评分')+
    (q.rating?` · 我评了 ${number(q.rating)} 星`:'');
}
function reviewSheet(bank,write){
  const q=bank.quality,feedback=q.feedback;
  const stars=[1,2,3,4,5].map(n=>control('rate',star,`data-rating="${n}" aria-label="${n} 星"`)).join('');
  const ctx=sheet('评分与反馈',`<h3>${esc(bank.name)}</h3>
    <p id="pqRating" role="status"></p>
    <div class="pq-stars" role="group" aria-label="选择星级后立即保存，可以修改">${stars}</div>
    <p>点星星立即评分，每个账号一票，重新选择可修改。</p>
    <h3 class="pq-subhead">质量反馈 · 第 ${number(q.revision)} 版</h3>
    <p>只发给管理员，不公开账号。请勿填写个人信息。单道题有误，可在本机题目详情中纠错。</p>
    <label for="pqCategory">问题类型</label>${select('pqCategory',categories,feedback?.category||'answer')}
    <label for="pqMessage">问题说明</label>
    <textarea id="pqMessage" class="control" rows="3" maxlength="300" placeholder="请简述问题及所在章节，最多 300 字">${esc(feedback?.message||'')}</textarea>
    <p role="alert" id="pqError" hidden></p>`,{
      cls:'pq-sheet',footer:btn('plazaQuality',feedback?'更新反馈':'提交反馈','','primary full','data-op="feedback"'),
    });
  const root=ctx.el;
  const paint=()=>{
    $('#pqRating',root).textContent=scoreText(bank.quality);
    for(const b of $$('.pq-stars button',root)){
      b.classList.toggle('filled',+b.dataset.rating<=bank.quality.rating);
      b.setAttribute('aria-pressed',String(+b.dataset.rating===bank.quality.rating));
    }
  };
  paint();
  handlers.set(root,async el=>{
    const error=$('#pqError',root);
    error.hidden=true;
    const rate=el.dataset.op==='rate',message=$('#pqMessage',root);
    if(!rate&&!message.value.trim()){
      error.textContent='请填写问题说明。';error.hidden=false;message.focus();return;
    }
    const payload=rate?{rating:+el.dataset.rating}:{category:$('#pqCategory',root).value,message:message.value.trim()};
    try{
      if(!await write(el,bank,payload)||top()!==ctx)return;
      if(rate)paint();else{dismiss();toast('质量反馈已提交');}
    }catch(e){
      if(top()===ctx){error.textContent=e.message;error.hidden=false;}
    }
  });
}

export function bindQuality(box,data,{scope,change,reload,login}){
  const header=$('#pqHeader',box);
  if(!header)return;
  const profile=state.profile,device=state.cloud?.device_id;
  const current=()=>header.isConnected&&state.route==='plaza'&&profile===state.profile&&device===state.cloud?.device_id;
  let saving=false;
  async function write(el,bank,payload={}){
    if(saving||!current())return false;
    const action=el.dataset.op,request={action,...payload};
    if(bank)Object.assign(request,{remote_id:bank.id,revision:bank.quality.revision});
    const region=el.closest('.pq-sheet,.pq-card,#pqHeader');
    const fields=$$('button:enabled:not([data-act=dismiss]),textarea:enabled,select:enabled',region);
    saving=true;
    for(const field of fields)field.disabled=true;
    try{
      const response=await api('cloud/plaza/quality',request);
      if(!current())return false;
      if(!response.ok||bank&&!response.quality)throw Error('广场版本已变化，请刷新后再试。');
      if(!bank){
        toast('已清理暂未公开的收藏和订阅');return reload();
      }
      const q=bank.quality=response.quality;
      if(scope==='favorites'&&!q.favorite||scope==='subscriptions'&&!q.subscribed||scope==='updates'&&!q.updated){
        if(region.classList.contains('pq-sheet')&&top()?.el===region)dismiss();
        await reload();return true;
      }
      if(response.summary&&action!=='rate'&&action!=='feedback')header.innerHTML=filters(response.summary,scope);
      const card=$('[data-remote="'+Number(bank.id)+'"]',box);
      if(card&&action==='rate'){
        const button=$('[data-op=review]',card);
        button.innerHTML=reviewLabel(q);
        button.setAttribute('aria-label',reviewHint(q));
      }else if(card&&action!=='feedback'){
        card.innerHTML=controls(bank);
        if(region===card)($('[data-op="'+action+'"]',card)||$('[data-op=review]',card)).focus({preventScroll:true});
      }
      return true;
    }catch(e){
      if(!current())return false;
      if([401,409].includes(e.status)){
        if(top()?.el===region)dismiss();
        if(!login(e)){toast(e.message,'error');await reload();}
        return false;
      }
      throw e;
    }finally{
      saving=false;
      for(const field of fields)field.disabled=false;
    }
  }
  handlers.set(box,async el=>{
    if(!current()||saving)return;
    const op=el.dataset.op;
    if(op==='scope')return change(el.dataset.scope);
    if(op==='clear_unavailable'){
      if(await ask('清理暂未公开的题库？','仅移除已撤回题库的收藏和订阅。本机副本不受影响，重新发布后需自行订阅。','确认清理'))await write(el);
      return;
    }
    const id=+el.closest('.pq-card').dataset.remote;
    const bank=data.banks.find(b=>b.id===id);
    if(!bank)return;
    if(op==='review')return reviewSheet(bank,write);
    const flag=op==='subscribe'?'subscribed':'favorite';
    const payload=op==='seen'?{}:{enabled:!bank.quality[flag]};
    if(await write(el,bank,payload)){
      toast(op==='seen'?'修订提醒已读，本机题库未更改':op==='favorite'?
        (payload.enabled?'已收藏题库':'已取消收藏'):(payload.enabled?'已订阅，修订后会在广场提醒':'已取消订阅'));
    }
  });
}
actions({plazaQuality:el=>handlers.get(el.closest('#plazaList,.pq-sheet'))?.(el)});
