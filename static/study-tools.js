import { $, actions, btn, dismiss, icon, iconBtn, pref, readJson, save, saveJson, sheet, state, toast, top } from './kit.js';
import {flagButton} from './review.js';

const key='practice_toolbar',defaults=['flag','bookmark'];
const labels={flag:'存疑',bookmark:'收藏',studyNote:'笔记'};
const all=Object.keys(labels);
function configured(){
  const list=readJson(key);
  if(!Array.isArray(list))return defaults.slice();
  return Array.from(new Set(list.filter(id=>all.includes(id))));
}
function buttons(keys,q){
  if(!keys.length)return '';
  return '<div class="review-tools">'+keys.map(k=>{
    if(k==='flag')return flagButton(q);
    if(k==='studyNote')return iconBtn('studyNote','note',q.note?'查看笔记':'记笔记');
    return iconBtn('studyBookmark','bookmark',q.bookmarked?'取消收藏':'收藏题目',`aria-pressed="${!!q.bookmarked}"`,'bookmark '+(q.bookmarked?'saved':''));
  }).join('')+'</div>';
}
export function studyToolbar(q,exam,oneHand,review){
  if(review)return {above:'',below:''};
  // 考试绝不显示笔记。关闭底栏的收藏和存疑仍可从题干上方点击。
  const items=oneHand?configured().filter(k=>!exam||k!=='studyNote'):[];
  return {above:buttons(defaults.filter(k=>!items.includes(k)),q),below:buttons(items,q),
    full:items.length===3};
}
function itemNames(){
  return configured().map(k=>labels[k]).join('、')||'只显示翻题和答题卡';
}
export function toolbarSettings(){
  return `<div class="between auto-next"><span>单手模式</span><button role="switch" aria-label="单手模式" aria-checked="${pref('oneHand')==='yes'}" class="switch" data-act="oneHand"></button></div>
    <button class="toolbar-edit" data-act="editStudyToolbar"><span>自定义底栏</span><small>${itemNames()}</small>${icon('next',16)}</button>`;
}
export function editToolbar(repaint){
  const s=state.route==='practice'?state.session:null,owner=state.profile,origin=top();
  if(!origin||s?.finished)return;
  const selected=new Set(configured());
  let items=[...selected,...all.filter(k=>!selected.has(k))];
  const ctx=sheet('自定义底栏',`<p class="toolbar-hint">选择常用操作，用上下箭头调整从左到右的顺序。考试中不显示笔记。</p>
    <div class="toolbar-preview" aria-live="polite"></div><div class="toolbar-items"></div>`,
    {cls:'toolbar-editor',footer:btn('toolbarReset','恢复默认','','subtle')+btn('toolbarSave','保存并启用')});
  const box=$('.toolbar-items',ctx.el);
  function draw(){
    $('.toolbar-preview',ctx.el).innerHTML=items.filter(k=>selected.has(k)).map(k=>`<span>${labels[k]}</span>`).join('')||'只显示翻题和答题卡';
    box.innerHTML=items.map((k,i)=>`<div class="toolbar-item" data-tool="${k}">
      <button role="switch" aria-checked="${selected.has(k)}" aria-label="底栏显示${labels[k]}" class="switch"></button>
      <span>${labels[k]}</span>
      <button data-step="-1" aria-label="上移${labels[k]}" ${!i?'disabled':''}>${icon('down',18)}</button>
      <button data-step="1" aria-label="下移${labels[k]}" ${i===items.length-1?'disabled':''}>${icon('down',18)}</button>
    </div>`).join('');
  }
  box.onclick=e=>{
    const el=e.target.closest('button');
    if(!el||el.disabled||top()!==ctx)return;
    const k=el.closest('[data-tool]').dataset.tool,step=Number(el.dataset.step);
    if(step){
      const i=items.indexOf(k);
      [items[i],items[i+step]]=[items[i+step],items[i]];
    }else if(selected.has(k))selected.delete(k);
    else selected.add(k);
    draw();
    const row=$(`[data-tool="${k}"]`,box);
    ($(`[data-step="${step}"]:enabled`,row)||$('.switch',row)).focus({preventScroll:true});
  };
  draw();
  ctx.reset=()=>{items=all.slice();selected.clear();defaults.forEach(k=>selected.add(k));draw();};
  ctx.commit=()=>{
    if(s&&(state.session!==s||s.finished)||owner!==state.profile||top()!==ctx)return;
    if(!saveJson(key,items.filter(k=>selected.has(k)))||!save('oneHand','yes'))return toast('本机空间不足，未能保存底栏','error');
    dismiss();
    $('.toolbar-edit small',origin.el).textContent=itemNames();
    $('[data-act=oneHand]',origin.el).setAttribute('aria-checked','true');
    if(s)repaint(s);
  };
}

const frame=on=>`<svg class="ic" viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" aria-hidden="true">
 <path d="${on?'M3 8h5V3 M16 3v5h5 M3 16h5v5 M16 21v-5h5':'M3 8V4a1 1 0 0 1 1-1h4 M16 3h4a1 1 0 0 1 1 1v4 M3 16v4a1 1 0 0 0 1 1h4 M16 21h4a1 1 0 0 0 1-1v-4'}"/></svg>`;
const focusLabel=on=>on?'退出专注':'专注答题';
export const focusButton=on=>`<button class="study-focus" data-act="studyFocus" aria-pressed="${on}" aria-label="${focusLabel(on)}" title="${focusLabel(on)}">${frame(on)}</button>`;

// 只调整现有节点的布局，保留输入选区、播放、倒计时和长材料中的阅读位置。
export function mountFocus(s){
  const root=$('#study'),owner=state.profile,listeners=[];
  let active=false,away=false,native=false;
  const current=()=>state.session===s&&owner===state.profile&&!s.finished&&root.isConnected;
  function sync(){
    const on=active&&current()&&!document.hidden&&!away&&!top();
    if(native===on)return;
    native=on;
    try{window.TssUI?.studyFocus?.(on);}catch{}
  }
  function set(on){
    if(on&&(!current()||top()))return;
    active=on;
    root.classList.toggle('is-focused',on);
    const button=$('.study-focus',root);
    if(button){
      button.setAttribute('aria-pressed',String(on));
      button.setAttribute('aria-label',focusLabel(on));button.title=focusLabel(on);
      button.innerHTML=frame(on);
    }
    sync();
  }
  function listen(target,type,fn){
    target.addEventListener(type,fn);listeners.push(()=>target.removeEventListener(type,fn));
  }
  listen(document,'visibilitychange',sync);
  listen(window,'tssforeground',e=>{away=!e.detail;sync();});
  listen(window,'tsssheet',sync);
  for(const event of ['pagehide','tssmandatory','tsbeforelock'])listen(window,event,()=>set(false));
  return {get active(){return active;},toggle(){set(!active);},
    destroy(){listeners.forEach(remove=>remove());if(active||native)set(false);}};
}

// 一次空闲只预备相邻的两题，最多保留三题的静态标记。答案、输入和用户标记始终以切换时为准。
export function neighborCache(s,build){
  const cache=new Map(),idle=typeof window.requestIdleCallback==='function'&&typeof window.cancelIdleCallback==='function';
  let handle,index=-1,previousSeed;
  function cancel(){
    if(handle==null)return;
    if(idle)window.cancelIdleCallback(handle);else clearTimeout(handle);
    handle=null;
  }
  function content(i,seed){
    const q=s.questions[i],folded=!!(q.passage&&s.reading?.text===q.passage&&s.reading.folded);
    let entry=cache.get(i);
    if(!entry||entry.folded!==folded||entry.seed!==seed){
      entry={folded,seed,html:build(q,seed)};
      cache.set(i,entry);
    }
    return entry.html;
  }
  function get(seed){
    if(index!==s.index||seed!==previousSeed){
      cancel();index=s.index;previousSeed=seed;
      for(const k of cache.keys())if(Math.abs(index-k)>1)cache.delete(k);
      const prepare=()=>{
        handle=null;
        if(s!==state.session||s.finished||document.hidden||s.index!==index||top())return;
        for(const i of [index+1,index-1])if(s.questions[i])content(i,seed);
      };
      handle=idle?window.requestIdleCallback(prepare):setTimeout(prepare,120);
    }
    return content(index,seed);
  }
  return {get,destroy(){cancel();cache.clear();}};
}
actions({
  studyFocus:el=>{if(el.isConnected)state.session?.focus?.toggle();},
  toolbarReset:()=>top()?.reset?.(),
  toolbarSave:()=>top()?.commit?.()
});
