import { $, $$, api, btn, esc, actions, field, select, sheet, top, mark, dismiss, ask, refresh, toast, state, fail, section } from './kit.js';

import {activate} from './composer.js';
import {animate,haptic} from './motion.js';

const parts={listening:'听力',word_bank:'选词',reading:'阅读',translation:'翻译'};
const worth={listening:2,word_bank:1.5,reading:2,translation:15};

export async function loadPaper(ctx,id,updateNote){
  const slot=$('#paperOptions',ctx.el);
  if(!slot)return;
  const ticket=ctx.ticket={};
  if(ctx.paper && ctx.minutes)mark($('.duration [data-value="'+ctx.minutes+'"]',ctx.el));
  Object.assign(ctx,{paper:false,custom:false,sections:null,composer:null,loadingMix:false});
  const run=$('#runCounts',ctx.el).parentElement,duration=$('.duration',ctx.el).closest('.field');
  run.hidden=duration.hidden=false;
  slot.innerHTML=`<div class="paper-mode" role="group" aria-label="组卷方式">
    <button type="button" data-paper="quick" aria-pressed="true">快速组卷</button>
    <button type="button" data-paper="english" aria-pressed="false" hidden>英语 60 分卷</button>
    <button type="button" data-paper="custom" aria-pressed="false">自由组卷</button>
    </div><div class="paper-setup" hidden></div><div class="custom-setup" hidden></div>`;
  const buttons=$$('.paper-mode button',slot);
  const english=$('.paper-setup',slot),free=$('.custom-setup',slot);
  const redraw=()=>{if(ctx.el.isConnected && ctx.ticket===ticket)updateNote(ctx);};
  buttons.forEach(button=>button.onclick=()=>{
    if(button.getAttribute('aria-pressed')==='true'||ctx.starting)return;
    const mode=button.dataset.paper;
    if(ctx.paper && ctx.minutes)mark($('.duration [data-value="'+ctx.minutes+'"]',ctx.el));
    ctx.paper=mode==='english';
    ctx.custom=mode==='custom';
    buttons.forEach(b=>b.setAttribute('aria-pressed',String(b===button)));
    english.hidden=!ctx.paper;
    free.hidden=!ctx.custom;
    run.hidden=ctx.paper||ctx.custom;
    duration.hidden=ctx.custom;
    if(ctx.paper){
      ctx.minutes=$('.duration .on',ctx.el)?.dataset.value;
      mark($('.duration [data-value="60"]',ctx.el));
    }
    if(ctx.custom)activate(ctx,id,redraw);
    animate(ctx.custom?free:ctx.paper?english:run,[{opacity:.5,transform:'translateY(7px)'},{opacity:1,transform:'none'}],260);
    haptic('select');
    redraw();
  });
  try{
    const d=await api('exam/options?bank_id='+id);
    if(ctx.ticket!==ticket||!ctx.el.isConnected||!d.enabled)return;
    ctx.sections=d.sections;
    const picks=Object.entries(parts).map(([kind,title])=>{
      const choices=d.sections[kind];
      if(choices.length===1)return '';
      return field('选择'+title,select('part_'+kind,choices.map(n=>[n,n.replace(/^正卷[·、\s]*(?:仔细阅读[·、\s]*)?/,'')||n||'未命名模块']),choices[0]));
    }).join('');
    english.innerHTML=`${picks}<div class="paper-parts">${Object.entries(parts).map(([k,title],i)=>`<div><b>${[20,15,10,15][i]}<small> 分</small></b><span>${title}</span></div>`).join('')}</div><p>听力 10 题，选词 10 题，阅读 5 题，翻译 1 题。只取正卷，翻译在交卷后自评。</p>`;
    $('.paper-mode',slot).classList.add('english-available');
    $('[data-paper=english]',slot).hidden=false;
  }catch(e){if(ctx.ticket===ticket&&ctx.el.isConnected)fail(e);}
}
export function planFor(ctx){
  if(!ctx.paper)return undefined;
  return Object.fromEntries(Object.keys(parts).map(k=>[k,$('#part_'+k,ctx.el)?.value??ctx.sections[k][0]]));
}

export function sourceLine(q,s){
  const info=[];
  if(q.original_no)info.push(/^\d+$/.test(q.original_no)?'原题 '+q.original_no:q.original_no);
  if(q.book_page)info.push('教材第 '+q.book_page+' 页');
  if(s?.paper60)info.push(worth[q.qtype]+' 分');
  else if(s?.custom?.points?.[q.qtype])info.push(s.custom.points[q.qtype]+' 分');
  return info.length?`<p class="item-source">${info.map(esc).join('<i></i>')}</p>`:'';
}

export function translationEditor(value,reviewed,memo){
  if(memo)return '';
  return `<label class="draft-translation"><span>我的译文</span><textarea class="control blank" maxlength="12000" rows="6" spellcheck="false" data-blank="0" placeholder="写下你的译文，保留自己的表达" ${reviewed?'readonly':''}>${esc(value)}</textarea></label>`;
}
export function comparison(q,raw,reference,explanation){
  return `<div class="translation-compare">
    <h3>原文</h3><p>${esc(q.stem)}</p><h3>我的译文</h3><p>${esc(raw||'未填写')}</p>
    <h3>参考译文</h3><p class="sample-text">${esc(reference)}</p>
    ${explanation?`<h3>解析</h3><p>${esc(explanation)}</p>`:''}</div>`;
}
export async function reviewTranslation(q,value,reference){
  const ctx=sheet('对照译文',`<p class="paper-subtitle">译法可以不同。请检查意思是否完整、语法是否准确、表达是否自然。</p>`+
    comparison(q,value,reference.correct_answer,reference.explanation),
    {footer:`<div class="action-bar">${btn('reviewNo','需要复习','','subtle')}${btn('reviewYes','基本正确')}</div>`});
  return ctx.done;
}

export function translatedReport(r,id){
  if(!r.translations?.length)return '';
  const cards=r.translations.map((q,i)=>{
    const done=q.points!=null,blank=!q.user_answer?.trim();
    if(blank&&!done)return '';
    return `<section class="surface translation-result" data-id="${q.id}">
      <div class="between"><h3>${esc(q.chapter||'翻译 '+(i+1))}</h3>${done?`<b>${q.points} / 15</b>`:''}</div>
      <details ${done?'':'open'}><summary>对照参考译文</summary>${comparison(q,q.user_answer,q.answer,q.explanation)}</details>
      ${done?`<p class="paper-subtitle">${blank?'这道题未填写译文。保留原自评分，不计入已作答正确率。':'已计入成绩'}</p>`:`<p class="paper-subtitle">按原意、语法和表达给自己的译文打分。低于 9 分会标记为需要复习。${r.custom?.points?'按 15 分制折算为本题的 '+r.custom.points.translation+' 分。':r.max_score===60?'':'按 15 分制折算为一道题的得分。'}</p>
      <div class="actions-score">${select('mark_'+q.id,[['','选择分数'],...Array.from({length:16},(_,i)=>[15-i,(15-i)+' 分'])],'').replace('<select ','<select aria-label="翻译自评分" ')}
      ${btn('saveMark','计入成绩','','primary',`data-exam="${id}"`)}</div>`}
    </section>`;
  }).join('');
  return cards?section('翻译自评',r.pending?`<small>还有 ${r.pending} 题</small>`:'')+cards:'';
}

actions({
  reviewNo:()=>dismiss(false),reviewYes:()=>dismiss(true),
  saveMark:async el=>{
    const box=el.closest('.translation-result');
    const pick=$('select',box);
    if(!pick.value){toast('请先选择 0 至 15 分');pick.focus();return;}
    const points=Number(pick.value),id=Number(box.dataset.id);
    if(!await ask('计入 '+points+' 分？','本次自评会写入成绩和学习记录，确认后不能修改。','确认计分'))return;
    if(!box.isConnected||state.route!=='report')return;
    await api('exam/'+Number(el.dataset.exam)+'/assess',{question_id:id,points});
    refresh(true);toast('已保存翻译自评');
  }
});
