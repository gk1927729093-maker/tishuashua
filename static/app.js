import { $, $$, state, go, refresh, icon, today, btn, esc, loading, empty, clearSheets, top, dismiss, applyPrefs, toast } from './kit.js';
import { bindDock, bindPress, bindHeading, bindEdge, enterPage, segmentFrom, segmentTo, reduced, previewBack, cancelBack } from './motion.js';
import './library.js';
import './study.js';
import './coach.js';
import {bootUpdates,updateLocked} from './updates.js';
import {bootNotices} from './announcements.js';
import './transfer.js';
import './settings.js';
import {bootStudy} from './sync.js';
import {bootBankUpdates} from './bank-updates.js';
import './corrections.js';
import './admin.js';

const tabs=[
  ['home','首页'],['banks','题库'],['wrong','错题'],['stats','统计'],['me','我的'],
];
const groups={revision:'banks',lastpage:'banks',englishlab:'banks',forecast:'home',today:'home',data:'me',season:'home',plaza:'banks',bank:'banks',search:'banks',import:'banks',history:'stats',cloud:'me',admin:'me',members:'me',ai:'me',jobs:'me'};
const immersive=['practice','practice-end','exam','report','result','preview','share'];
const view=$('#view'), dock=$('#dock');
let activeRoot;
dock.innerHTML=`<div class="rail-brand"><img src="/static/orbit.webp" width="42" height="42" alt="">题刷刷</div>
  <div class="tabs"><i class="active-lens" aria-hidden="true"></i>${tabs.map(([name,label])=>`<a data-tab="${name}" href="#/${name}"><i class="dock-icon" aria-hidden="true">${icon(name,24)}${icon('up',21)}</i><span>${label}</span></a>`).join('')}</div>
  <div class="rail-info">${today()}</div>`;
function updateDock(route){
  dock.hidden=immersive.includes(route);
  document.body.classList.toggle('focus-mode',dock.hidden);
  const active=groups[route]||route;
  activeRoot=null;
  const idx=tabs.findIndex(x=>x[0]===active);
  dock.style.setProperty('--index',Math.max(0,idx));
  for(const el of $$('[data-tab]',dock)){
    const on=el.dataset.tab===active;
    if(el.dataset.tab===route)activeRoot=el;
    else{el.classList.remove('back-top');el.removeAttribute('aria-label');}
    el.classList.toggle('selected',on);
    if(on) el.setAttribute('aria-current','page');else el.removeAttribute('aria-current');
  }
}
function readRoute(){
  const path=location.hash.slice(1).replace(/^\/+/,'') || (location.pathname.startsWith('/s/')?'share/'+location.pathname.slice(3):'home');
  const [key,...args]=path.split('/').map(p=>{try{return decodeURIComponent(p);}catch{return '';}});
  const alias={'exam-result':'report','import-result':'result','import-preview':'preview'}[key]||key;
  return [Object.prototype.hasOwnProperty.call(state.pages,alias)?alias:'home',args];
}
let seq=0,cleanup=null,pending,shown=null,tabJump='',returning='';
const positions=new Map(),parents=new Map();
const tabIndex=key=>tabs.findIndex(([name])=>name===key);
const validParents={
  today:['home','season','stats'],season:['home','bank','today'],bank:['home','banks','search','stats','wrong','plaza','cloud'],import:['home','bank','banks','me'],
  revision:['bank','today','stats'],lastpage:['revision','bank','today'],englishlab:['bank','revision'],forecast:['today','bank','season'],
  search:['home','banks'],jobs:['me','import','banks'],history:['me','stats'],
  admin:['me','cloud'],members:['admin'],plaza:['banks','cloud','me'],cloud:['import','me','banks','plaza','bank'],ai:['import','me','banks'],
};
if('scrollRestoration' in history)history.scrollRestoration='manual';
function rememberPosition(path,y){
  positions.delete(path);positions.set(path,y);
  if(positions.size>45)positions.delete(positions.keys().next().value);
}
function chooseTab(name,drag){
  if(updateLocked())return;
  if(state.route===name){
    if(!drag)window.scrollTo({top:0,behavior:reduced()?'auto':'smooth'});
    return;
  }
  tabJump=name;go(name);
}
function routeInfo(name,args){
  const path=[name,...args.map(encodeURIComponent)].join('/').replace(/\/+$/,'');
  const key=path!==shown?.path, from=shown?.name;
  const tab=tabIndex(name),oldTab=tabIndex(from);
  const pop=returning===path||!!shown&&(parents.get(shown.path)===path||shown.back===path);
  const mode=!shown?'first':name===from?'within':pop?'pop':
    (tab!==-1&&oldTab!==-1)||tabJump===name?'tab':'push';
  const dir=tab>=tabIndex(groups[from]||from)?1:-1;
  const restore=pop||tabJump===name;
  tabJump=returning='';
  return {name,path,key,from,mode,dir,restore,pop};
}
async function render(reset=true) {
  if(updateLocked())return;
  const [name,args]=readRoute(),id=++seq,info=routeInfo(name,args);
  const {path,key:changed,mode,dir,pop,restore}=info;
  const oldY=window.scrollY;
  const from=mode==='within'?segmentFrom(view):null;
  clearTimeout(pending);cancelBack(true);
  if(cleanup){cleanup();cleanup=null;}
  clearSheets();
  if((name==='ai'||name==='cloud')&&name!==state.route){
    state.settingsReturn=state.route==='import'?'import'+(state.args[0]?'/'+state.args[0]:''):state.route==='banks'?'banks':'me';
  }
  state.route=name;state.args=args;state.epoch=id;
  state.returning=pop;
  updateDock(name);
  if(changed){
    view.inert=true;
    pending=setTimeout(()=>{if(id===seq)view.innerHTML=loading();},200);
  }
  try{
    const page=await state.pages[name](...args);
    if(id!==seq||!page)return;
    clearTimeout(pending);
    if(changed&&shown){
      rememberPosition(shown.path,oldY);
      if(!pop&&validParents[name]?.includes(shown.name))parents.set(path,shown.path);
      else if(!pop&&name==='history'&&shown.name==='history'&&parents.has(shown.path))parents.set(path,parents.get(shown.path));
      else if(!pop)parents.delete(path);
      if(parents.size>45)parents.delete(parents.keys().next().value);
    }
    document.body.dataset.page=name;
    view.inert=false;
    view.innerHTML=typeof page==='string'?page:page.html;
    const back=$('.go-back',view);
    if(back&&parents.has(path))back.dataset.to=parents.get(path);
    shown={name,path,back:back?.dataset.to?.replace(/\/+$/,'')};
    if(changed)view.focus({preventScroll:true});
    const y=changed?(restore?positions.get(path)||0:0):(reset?0:oldY);
    const teardown=page.mount?.(view);
    window.dispatchEvent(new CustomEvent('tsview',{detail:name}));
    window.scrollTo(0,y);
    // 搜索结果和题目列表会分批到达。只补齐被短页面截断的位置，用户主动滚动后立即让出。
    const initialY=window.scrollY;
    let restoreObserver,timer;
    function stopRestore(){clearTimeout(timer);restoreObserver?.disconnect();}
    if(y-initialY>2&&['search','bank','plaza','cloud'].includes(name)&&window.ResizeObserver){
      restoreObserver=new ResizeObserver(()=>{
        if(id!==seq||Math.abs(window.scrollY-initialY)>2){stopRestore();return;}
        if(document.documentElement.scrollHeight>=y+innerHeight){
          window.scrollTo(0,y);stopRestore();
        }
      });
      restoreObserver.observe(view);
      timer=setTimeout(stopRestore,2500);
    }
    document.title=($('h1',view)?.textContent?.trim()||'题刷刷').slice(0,42);
    const detach=bindHeading(view);
    cleanup=()=>{stopRestore();detach?.();if(typeof teardown==='function')teardown();};
    updateScroll();
    if(changed){enterPage(view,mode,dir);segmentTo(view,from);}
  }catch(err){
    if(id!==seq)return;
    clearTimeout(pending);view.inert=false;
    view.innerHTML=empty('error','暂时无法打开',err.message,btn('retry','重试','refresh')+btn('goto','回到首页','','subtle','data-to="home"'));
    console.error(err);
  }finally{
    if(id===seq&&!view.inert&&!window.tssContentReady){
      window.tssContentReady=true;
      window.TssUI?.contentReady?.();
    }
  }
}
function updateScroll(){
  const y=window.scrollY;
  document.body.classList.toggle('scrolled',y>18);
  // 子页面轻点对应标签仍会返回主页面。只有在主页面内，轻点当前标签才表示回到顶部。
  if(!activeRoot)return;
  const up=y>Math.max(200,innerHeight*.42);
  if(activeRoot.classList.contains('back-top')===up)return;
  activeRoot.classList.toggle('back-top',up);
  if(up)activeRoot.setAttribute('aria-label',activeRoot.textContent+'，轻点回到顶部');
  else activeRoot.removeAttribute('aria-label');
}
window.addEventListener('scroll',updateScroll,{passive:true});
window.addEventListener('hashchange',()=>render());
window.addEventListener('tsrender',e=>render(e.detail));
window.addEventListener('pageshow',e=>{if(e.persisted)refresh();});
view.addEventListener('click',e=>{
  const back=e.target.closest('.go-back[data-to]');
  if(!back)return;
  e.preventDefault();e.stopPropagation();
  returning=back.dataset.to.replace(/\/+$/,'');
  go(back.dataset.to,true);
});
function preview(progress,edge){
  if(updateLocked())return;
  const ctx=top();
  if(ctx?.blocked||(!ctx&&state.route==='home')||view.inert&&!ctx)return;
  const target=ctx?.el||$('.exercise',view)||($('.fixed',view)?$('.surface',view):view);
  previewBack(target,progress,edge,!!ctx);
};
const nativeTakeover=bindEdge(
  ()=>!updateLocked()&&(top()?!top().blocked:!view.inert&&state.route!=='home'),
  preview,
  ()=>window.tssBack()
);
window.tssBackProgress=(progress,edge)=>{nativeTakeover();preview(progress,edge);};
window.tssBackCancel=()=>{nativeTakeover();cancelBack();};
window.tssBack=()=>{
  nativeTakeover();
  if(updateLocked()){cancelBack();return true;}
  if(top()){if(top().blocked)cancelBack();else dismiss();return true;}
  if(state.route==='exam'||state.route==='practice'){cancelBack();state.actions.leaveStudy?.();return true;}
  if(state.route==='home'){cancelBack();return false;}
  const back=$('.go-back',view);
  if(back){back.click();return true;}
  returning='home';go('home',true);return true;
};
window.tssRefreshTheme=applyPrefs;
const system=matchMedia('(prefers-color-scheme: dark)');
if(system.addEventListener)system.addEventListener('change',applyPrefs);else system.addListener(applyPrefs);
applyPrefs();
bindPress();bindDock(dock,chooseTab);
// 先保留当前页的练习、未提交的答案和笔记，再停止该页的计时回调与本地音频。
window.addEventListener('tsbeforelock',()=>{
  ++seq;clearTimeout(pending);cancelBack(true);
  if(cleanup){cleanup();cleanup=null;}
  clearSheets();
  view.inert=true;
});
bootUpdates().then(async()=>{
  if(updateLocked())return;
  await bootStudy();
  if(updateLocked())return;
  bootBankUpdates();
  await render();
  bootNotices();
  try{
    if(sessionStorage.getItem('ts_expired')){
      sessionStorage.removeItem('ts_expired');
      toast('登录已失效，请重新登录。已保存的学习记录仍在本机。');
    }
  }catch{}
});
