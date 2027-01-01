import { $, $$, pref, state, top, toast } from './kit.js';

// 只处理普通单选和多选。图片、材料或引用顺序的题，宁可保持原样。
export function safeToShuffle(q){
  if(!['single','multiple'].includes(q.qtype)||q.images||q.passage||q.options.length<2)return false;
  if(!q.options.every((o,i)=>o.key===String.fromCharCode(65+i)))return false;
  return [q.stem,...q.options.map(o=>o.text)].every(raw=>{
    if(!raw||/[①-⑳Ⓐ-ⓩ]/.test(raw))return false;
    const t=raw.normalize('NFKC');
    if(/(?:^|[^a-zA-Z])(?:[A-Z]{1,12}|[a-z])(?=[^a-zA-Z]|$)/.test(t))return false;
    if(/以上|以下都|上述|上面|前者|后者|顺序|次序|排序|排列|第\s*[0-9一二三四五六七八九十]+|[前后上下]\s*[一二两三四五六七八九十0-9几]+|[前后上下各]项|全部|均[对错是非不]|都[对错是非不]|选项\s*[0-9]|^\s*[（(]?\d+\s*[）)、.]/.test(t))return false;
    return !/\b(?:above|below|both|neither|all of|none of|previous|first|second|third|fourth|latter|former|order|option\s*\d)\b/i.test(t);
  });
}
export const shuffleSeed=()=>1+Math.floor(Math.random()*2147483646);
export function visibleOptions(q,seed){
  if(!seed||!safeToShuffle(q))return q.options;
  // 断点只保存一次本轮种子。原始键与文本始终成对移动，展示序号不参与作答。
  const list=q.options.slice();
  let n=seed^Math.imul(q.id,0x9e3779b1);
  for(let i=list.length-1;i>0;i--){
    n^=n<<13;n^=n>>>17;n^=n<<5;
    const j=(n>>>0)%(i+1);
    [list[i],list[j]]=[list[j],list[i]];
  }
  if(list.every((v,i)=>v===q.options[i]))list.push(list.shift());
  return list;
}
export function canHide(q){
  return ['single','multiple','reading','cloze','word_bank','listening'].includes(q.qtype)&&q.options?.length>1;
}
const nativeSpeech=()=>typeof window.TssUI?.speakStudy==='function'&&typeof window.TssUI?.stopStudySpeech==='function';
export function aidSettings(memo,review){
  const control=(name,key,label,hint,disabled=false)=>`<div class="between auto-next">
    <span>${label}</span><button class="switch" role="switch" aria-label="${label}" data-act="${name}"
    aria-checked="${pref(key)==='yes'&&!disabled}" ${disabled?'disabled':''}></button></div><small>${hint}</small>`;
  return (memo||review?'':control('shuffleOptions','practice_shuffle','打乱选项','提交前用数字代替字母。涉及顺序或材料的题保留原序。'))+
    (review?'':control('hideOptions','practice_hide_options','先隐藏选项','读完题干，自己回想后再展开选项。'))+
    control('speechAuto','practice_speech_auto','自动朗读',nativeSpeech()?'切题时朗读题目，揭晓后再读答案。':'当前环境暂不支持系统朗读。',!nativeSpeech());
}
export function speechButton(){
  if(!nativeSpeech())return '';
  return `<button class="study-speak" data-act="speakStudy" aria-label="朗读本题" aria-pressed="false">
    <svg class="ic" viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="M4 9h3l5-4v14l-5-4H4z M16 9a4.5 4.5 0 0 1 0 6 M19 6a9 9 0 0 1 0 12"/></svg><span>朗读</span></button>`;
}

// 只取当前可见内容，不将隐藏的参考答案、笔记或解析传给语音引擎。
function speechText(root,solution,answerOnly){
  const parts=[];
  if(!answerOnly){
    const article=$('#articleText:not([hidden])',root);
    if(article)parts.push(article.innerText);
    parts.push($('.stem',root)?.innerText);
    for(const choice of $$('.choice',root)){
      const label=$('.option-letter',choice).textContent.trim();
      parts.push([label,$('.option-text',choice).innerText].filter(Boolean).join('，'));
    }
    for(const item of $$('.word-chip',root))parts.push(item.innerText);
  }
  if(solution)parts.push($('.feedback .answer-row>span',root)?.innerText);
  return parts.filter(Boolean).join('。').replace(/\s+/g,' ').trim();
}
export function mountSpeech(s){
  if(!nativeSpeech()||s.exam)return;
  let active=false,away=false,last=null,shown=false,locked=false;
  const root=$('#study'),owner=state.profile;
  const available=()=>!locked&&owner===state.profile&&state.session===s&&!s.finished&&
    !document.hidden&&!away&&!top()&&document.hasFocus()&&root.isConnected;
  function button(){
    const btn=$('.study-speak',root);
    if(!btn)return;
    btn.setAttribute('aria-pressed',String(active));
    btn.setAttribute('aria-label',active?'停止朗读':'朗读本题');
    $('span',btn).textContent=active?'停止':'朗读';
  }
  function ended(){active=false;button();}
  function stop(){
    if(!active)return;
    try{window.TssUI.stopStudySpeech();}catch{}
    ended();
  }
  function speak(manual=false,answerOnly=false){
    if(!available())return;
    try{
      const text=speechText(root,shown,answerOnly);
      if(!text)return;
      if(window.TssUI.studySpeechAvailable()&&window.TssUI.speakStudy(text)!==false){
        active=true;button();return;
      }
    }catch{}
    if(manual)toast('系统朗读暂不可用，请检查手机语音引擎');
  }
  function painted(q,solution){
    const next=q.id!==last,changed=shown!==solution;
    last=q.id;shown=solution;
    if(next||changed)stop();
    button();
    if((next||changed&&solution)&&pref('practice_speech_auto')==='yes'&&q.qtype!=='listening'){
      speak(false,!next);
    }
  }
  const listeners=[];
  function listen(target,type,fn){
    target.addEventListener(type,fn);listeners.push(()=>target.removeEventListener(type,fn));
  }
  listen(document,'visibilitychange',()=>{if(document.hidden)stop();});
  listen(window,'tssforeground',event=>{away=!event.detail;if(away)stop();});
  listen(window,'tssspeechend',ended);
  listen(window,'tsbeforelock',()=>{locked=true;stop();});
  for(const name of ['blur','pagehide','tsssheet','tssmandatory'])listen(window,name,stop);
  return {painted,toggle:()=>active?stop():speak(true),destroy(){locked=true;stop();for(const off of listeners)off();}};
}
