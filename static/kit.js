import { icon } from './art.js';
import { syncMotion, openSheet, finishClosing, closeSheet, layerDepth, cancelBack, segmentFrom, segmentTo } from './motion.js';
export { icon };
export const $ = (selector, root=document) => root.querySelector(selector);
export const $$ = (selector, root=document) => Array.from(root.querySelectorAll(selector));
export const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
export const cap = (v,lo,hi) => Math.min(hi, Math.max(lo, Number(v)||0));
export const number = value => Number(value||0).toLocaleString('zh-CN');
export const percent = value => `${Math.round((Number(value)||0)*10)/10}%`;
export const types = {single:'单选题', multiple:'多选题', judge:'判断题', fill:'填空题', reading:'阅读理解', word_bank:'选词填空', cloze:'完形填空', listening:'听力理解', translation:'翻译'};
export const modes = {memorize:'背题模式', order:'顺序练习', random:'随机练习', unanswered:'未做练习', wrong:'错题重练', doubt:'存疑复测', exam:'模拟考试'};
export const time = s => [Math.floor(Math.max(0,s)/60),Math.floor(Math.max(0,s)%60)].map(v=>String(v).padStart(2,'0')).join(':');
export const prettyTime = s => `${s>=60?Math.floor(s/60)+' 分 ':''}${Math.floor(s%60)} 秒`;
export const formatAnswer = (q,a) => q.qtype==='translation'?String(a||'未作答'):q.qtype==='word_bank'?(!a?'未作答':String(a).split(';').map((k,i)=>`${i+1}. ${k?k+' '+(q.options.find(o=>o.key===k)?.text||''):'未填'}`).join('　')):q.qtype==='fill' ? String(a||'').split(';').map(x=>x.split('|').join(' 或 ')||'未填').join('  /  ') : String(a || '未作答').replace(/,/g,'、');
export const today = (d=new Date()) => `${d.getMonth()+1}月${d.getDate()}日  星期${'日一二三四五六'[d.getDay()]}`;
export const state = {route:'',args:[],actions:{},pages:{},session:null,preview:null,skipExit:false};
// 学习草稿与当前账号绑定。主题、字号和动效仍为整台设备共用。
function storageKey(key){
  return (state.profile&&/^(bank$|practice(?:_|$)|note_draft_|exam_|season_)/.test(key)?'ts_user_'+state.profile+'_':'ts_')+key;
}
export const pref = (key,def=null) => {try {return localStorage.getItem(storageKey(key)) ?? def;} catch {return def;}};
export const save = (key,v) => {try {if(v==null) localStorage.removeItem(storageKey(key));else localStorage.setItem(storageKey(key),String(v));return true;} catch {return false;}};
export function readJson(key,fallback=null){
  try{return JSON.parse(pref(key))??fallback;}catch{return fallback;}
}
export const saveJson=(key,value)=>save(key,JSON.stringify(value));
export const goal = () => cap(pref('goal',20),1,9999);
export function applyPrefs(){
  const root=document.documentElement, mode=pref('theme','system');
  const dark=mode==='dark'||(mode==='system' && (window.tssSystemDark ?? matchMedia('(prefers-color-scheme: dark)').matches));
  root.dataset.theme=dark?'dark':'light';
  syncMotion();
  root.style.setProperty('--reading',cap(pref('font',18),16,25)+'px');
  $('meta[name="theme-color"]').content=dark?'#10141e':'#edf4ff';
  window.TssUI?.appearance(dark);
}
export async function api(path,body,method,signal) {
  const options={method:method||(body===undefined?'GET':'POST'),signal,cache:'no-store'};
  if(body!==undefined) {
    const binary=body instanceof Blob || body instanceof ArrayBuffer || ArrayBuffer.isView(body);
    options.body=binary?body:JSON.stringify(body);
    options.headers={'Content-Type':binary?'application/octet-stream':'application/json'};
  }
  const uid=state.profile;
  if(uid!==undefined)options.headers={...options.headers,'X-TSS-Profile':String(uid)};
  let res;
  try {res=await fetch('/api/'+path,options);}
  catch(e){if(e.name==='AbortError')throw e;
    if(uid===state.profile&&path!=='cloud/diagnostics')state.recordDiagnostic?.(5);
    throw Error('无法连接本地服务，请稍后重试');}
  let data;
  try {data=await res.json();} catch {data={};}
  if(res.headers.get('X-TSS-Refresh')==='expired'){
    // 清空此页已加载的试卷。重新登录后仍能从原账号恢复已保存的记录。
    try{sessionStorage.setItem('ts_expired','1');}catch{}
    history.replaceState(null,'',state.route==='plaza'?'#/plaza':'#/cloud');
    location.reload();throw Error('登录已失效，请重新登录');
  }
  if(res.headers.get('X-TSS-Refresh')==='1'){
    location.reload();throw Error('当前账号已改变，正在刷新');
  }
  if(uid!==undefined&&uid!==state.profile)throw Error('本机已切换账号');
  if(!res.ok){
    if(res.status===426 && !/^update(?:[/?]|$)/.test(path)){
      window.dispatchEvent(new Event('tssmandatory'));
    }
    const error=Error(data.error || (res.status===413?'文件太大，请拆分后再导入':`请求未完成（${res.status}）`));
    if(path.startsWith('import/prepare?'))state.recordDiagnostic?.(res.status===413?0:3);
    else if(/^import\/(confirm|commit)/.test(path)&&!body?.discard)state.recordDiagnostic?.(4);
    else if(res.status>=500&&path!=='cloud/diagnostics')
      state.recordDiagnostic?.(path.startsWith('cloud/')?6:5);
    error.status=res.status;
    throw error;
  }
  if(path.startsWith('import/prepare?')&&Array.isArray(data?.rows)){
    if(!data.rows.length)state.recordDiagnostic?.(1);
    else if(data.importable===0)state.recordDiagnostic?.(2);
  }
  if((options.method!=='GET'&&/^(cloud\/(login|register|close-account|unpair|connect)|settings\/cloud)$/.test(path))||path==='cloud/profile'){
    window.dispatchEvent(new CustomEvent('tsidentity',{detail:{path,data}}));
  }
  if(options.method!=='GET'&&!data?.needs_review&&!data?.discarded&&/^(practice\/answer|questions\/\d+|wrong\/\d+\/(master|reset)|exam\/\d+\/(submit|assess)|import\/(commit|confirm)|cloud\/(plaza\/)?download|share\/.*import|recovery\/bank\/)/.test(path)){
    window.dispatchEvent(new CustomEvent('tslearn',{detail:path}));
  }
  if(options.method!=='GET'&&/^(banks(?:\/\d+(?:\/questions)?)?|import\/undo\/\d+|cloud\/(?:upload|publish|remote\/\d+))(?:\?|$)/.test(path)){
    window.dispatchEvent(new CustomEvent('tsbankschanged',{detail:path}));
  }
  return data;
}
let toastTimer;
export function toast(message,kind=''){
  const t=$('#toast'); t.textContent=message; t.className='show '+kind;
  clearTimeout(toastTimer);toastTimer=setTimeout(()=>{t.className='';},kind==='error'?4200:2200);
}
export function fail(e){if(e?.name!=='AbortError')toast(e?.message || '操作失败，请重试','error');}
export function actions(map){Object.assign(state.actions,map);}
export function pages(map){Object.assign(state.pages,map);}
export function go(path,replace=false){
  const href='#/'+path.replace(/^#?\/?/,'');
  if(location.hash===href) return refresh();
  if(replace){history.replaceState(null,'',href);refresh(true);}else location.hash=href;
}
export function refresh(reset=false){window.dispatchEvent(new CustomEvent('tsrender',{detail:reset}));}
export function back(defaultPath='home'){go(defaultPath,true);}
export function iconBtn(act,name,label,attrs='',cls=''){
  return `<button type="button" class="round ${cls}" data-act="${act}" aria-label="${esc(label)}" title="${esc(label)}" ${attrs}>${icon(name)}</button>`;
}
export function btn(act,label,ico='',cls='primary',attrs=''){
  return `<button type="button" data-act="${act}" class="btn ${cls}" ${attrs}>${ico?icon(ico,19):''}<span>${esc(label)}</span></button>`;
}
export function header(title,sub='',right='',backTo=''){
  const b=backTo?iconBtn('goto','back','返回',`data-to="${esc(backTo)}"`,'go-back'):'';
  return `<header class="head ${backTo?'detail-head':''}">${b}<div class="head-text"><h1>${esc(title)}</h1>${sub?`<p>${esc(sub)}</p>`:''}</div><div class="tools">${right}</div></header>`;
}
export const section = (title,side='')=>`<div class="section-title"><h2>${esc(title)}</h2>${side}</div>`;
export const link = (label,to)=>`<button data-act="goto" data-to="${esc(to)}" class="more">${esc(label)}${icon('next',15)}</button>`;
export const meter = (n,cls='') => `<div class="meter ${cls}" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${cap(n,0,100)}"><i style="width:${cap(n,0,100)}%"></i></div>`;
export const metric = (n,label,unit='')=>`<div class="metric"><strong>${esc(n)}${unit?`<small>${esc(unit)}</small>`:''}</strong><span>${esc(label)}</span></div>`;
export const tag = (text,tone='')=>`<span class="tag ${tone}">${esc(text)}</span>`;
export const empty = (name,title,sub='',action='')=>`<div class="empty"><div class="empty-mark">${icon(name,34)}</div><h3>${esc(title)}</h3>${sub?`<p>${esc(sub)}</p>`:''}${action}</div>`;
export const searchBox = (id,placeholder,initial='')=>`<label class="searchbox">${icon('search',20)}<input type="search" id="${id}" aria-label="${esc(placeholder)}" placeholder="${esc(placeholder)}" value="${esc(initial)}" autocomplete="off" enterkeyhint="search"></label>`;
export function chips(act,values,current,extra='',variant='chips'){
  return `<div class="${variant}">${values.map(([v,label])=>`<button class="${String(v)===String(current)?'on':''}" data-act="${act}" data-value="${esc(v)}" aria-pressed="${String(v)===String(current)}" ${extra}>${esc(label)}</button>`).join('')}</div>`;
}
export function mark(el){
  const root=el.closest('.segments')?.parentElement, from=segmentFrom(root);
  for(const b of el.parentElement.querySelectorAll('button')){b.classList.toggle('on',b===el); b.setAttribute('aria-pressed',String(b===el));}
  segmentTo(root,from);
}
export const opts = (map,current)=>map.map(([val,label])=>`<option value="${esc(val)}" ${String(current)===String(val)?'selected':''}>${esc(label)}</option>`).join('');
export const field = (label,control,sub='')=>`<label class="field"><span>${esc(label)}</span>${control}${sub?`<small>${esc(sub)}</small>`:''}</label>`;
export const input = (id,value='',hint='',attr='')=>`<input class="control" id="${id}" value="${esc(value)}" placeholder="${esc(hint)}" autocomplete="off" ${attr}>`;
export const area = (id,value='',hint='',rows=4)=>`<textarea class="control" id="${id}" rows="${rows}" placeholder="${esc(hint)}">${esc(value)}</textarea>`;
export const select = (id,values,val)=>`<select class="control" id="${id}">${opts(values,val)}</select>`;
export const row = (act,name,title,detail='',attrs='',tone='blue',after=icon('next',18))=>`<button class="row" data-act="${act}" ${attrs}><span class="badge ${tone}">${icon(name,20)}</span><span class="row-text"><strong>${esc(title)}</strong>${detail?`<small>${esc(detail)}</small>`:''}</span>${after}</button>`;
export const loading = (label='正在加载')=>`<div class="loading" role="status"><i class="spinner"></i>${esc(label)}</div>`;

// 所有弹层统一处理返回键、焦点恢复、点击遮罩和向下拖动关闭。
const modals=[];
export const top = ()=>modals[modals.length-1];
export function dismiss(value,force=false){
  const current=top(); if(!current || (current.blocked && !force))return false;
  modals.pop();
  if(top()){top().mask.inert=false;layerDepth(top(),false);}else{$('#shell').inert=false;document.body.classList.remove('locked');}
  if(current.origin?.isConnected&&!current.origin.disabled)current.origin.focus({preventScroll:true});
  else if(top())top().el.focus({preventScroll:true});
  closeSheet(current,force);
  if(!top())window.dispatchEvent(new Event("tsssheet"));
  current.resolve(value);return true;
}
export function clearSheets(){finishClosing();while(top())dismiss(undefined,true);}
export function sheet(title,body,options={}){
  cancelBack(true);finishClosing();
  // 新面板出现时收起前一个操作的成功提示，保留仍需阅读的错误信息。
  $('#toast.show:not(.error)')?.classList.remove('show');
  const origin=document.activeElement,mask=document.createElement('div');
  if(top()){top().mask.inert=true;layerDepth(top(),true);}
  mask.className='mask'+(options.center?' center':'');
  mask.innerHTML=`<section class="sheet ${options.cls||''}" role="dialog" aria-label="${esc(title)}" aria-modal="true" tabindex="-1">
    <div class="sheet-head"><span class="handle"></span><h2>${esc(title)}</h2>${options.blocked?'':iconBtn('dismiss','close','关闭')}</div>
    <div class="sheet-body">${body}</div>${options.footer?`<div class="sheet-foot">${options.footer}</div>`:''}</section>`;
  document.body.classList.add('locked');$('#shell').inert=true;
  $('#overlays').append(mask);
  const el=$('.sheet',mask),ctx={mask,el,origin,blocked:options.blocked};
  ctx.done=new Promise(resolve=>{ctx.resolve=resolve;});modals.push(ctx);
  if(modals.length===1)window.dispatchEvent(new Event("tsssheet"));
  el.focus({preventScroll:true});
  // 选中文字、拖动滑杆时松手落在遮罩上，不能误关原面板。
  let outside=false;
  mask.addEventListener('pointerdown',e=>{outside=e.isPrimary&&e.button===0&&e.target===mask;},{passive:true});
  mask.addEventListener('pointercancel',()=>{outside=false;});
  mask.addEventListener('click',e=>{
    if(e.target===mask&&top()===ctx&&(outside||!e.detail))dismiss();
    outside=false;
  });
  const pane=$('.sheet-body',el);
  pane.addEventListener('scroll',()=>el.classList.toggle('sheet-scrolled',pane.scrollTop>2),{passive:true});
  openSheet(ctx,()=>top()===ctx&&dismiss());
  return ctx;
}
export async function ask(title,body,ok='确定',danger=false){
  const modal=sheet(title,`<p class="body-copy">${esc(body)}</p>`,{center:true,footer:btn('dismiss','取消','','subtle')+btn('confirm',ok,'',danger?'danger':'primary')});
  return (await modal.done)===true;
}
export async function copy(value) {
  try {await navigator.clipboard.writeText(value);}
  catch{
    const el=document.createElement('textarea');el.value=value;el.style.position='fixed';el.style.opacity='0';(top()?.el||document.body).append(el);
    el.select();const ok=document.execCommand('copy');el.remove();
    if(!ok)return toast('请长按文字复制','error');
  }
  toast('已复制');
}
actions({dismiss:()=>dismiss(),confirm:()=>dismiss(true),goto:el=>{clearSheets();go(el.dataset.to);},retry:()=>refresh(),mark});
document.addEventListener('click',async e=>{
  if($('#mandatoryUpdate')&&!e.target.closest('#mandatoryUpdate')){e.preventDefault();return;}
  const el=e.target.closest('[data-act]');if(!el||el.disabled||el.hasAttribute('aria-busy'))return;
  const fn=state.actions[el.dataset.act];if(!fn)return;
  e.preventDefault();el.setAttribute('aria-busy','true');
  try {await fn(el,e);}catch(err){fail(err);}finally{el.removeAttribute('aria-busy');}
});
document.addEventListener('keydown',e=>{
  if(!top())return;
  if(e.key==='Escape'){e.preventDefault();dismiss();}
  if(e.key!=='Tab')return;
  const targets=$$('button:not([disabled]),a,input,select,textarea',top().el).filter(x=>x.offsetWidth);
  if(!targets.length)return;
  if(e.shiftKey&&(document.activeElement===targets[0]||document.activeElement===top().el)){e.preventDefault();targets[targets.length-1].focus();}
  else if(!e.shiftKey&&document.activeElement===targets[targets.length-1]){e.preventDefault();targets[0].focus();}
});
