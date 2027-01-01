// JS 与 CSS 共用同一套无障碍开关。先读取系统设置，原生层稍后会同步变化。
const motionQuery = matchMedia('(prefers-reduced-motion: reduce)');
const spring='cubic-bezier(.18,.89,.25,1.09)';
const settle='cubic-bezier(.18,.78,.22,1)';
const exit='cubic-bezier(.34,0,.8,.36)';
const clamp=(v,lo,hi)=>Math.min(hi,Math.max(lo,v));
const animations=new Set();
function disabled(key){
  try{return localStorage.getItem('ts_'+key)==='off';}catch{return false;}
}
let motionOff=disabled('motion');
export const reduced=()=>Boolean(window.tssReducedMotion||motionQuery.matches||motionOff);
export function syncMotion(){
  motionOff=disabled('motion');
  const root=document.documentElement;
  // 低内存设备保留高光与颜色层次，只省去重复的实时背景采样。
  const light=!!window.TssUI&&((navigator.deviceMemory||8)<=4||(navigator.hardwareConcurrency||8)<=4);
  root.dataset.glass=light?'lightweight':'normal';
  const off=reduced();
  document.documentElement.dataset.motion=off?'off':'on';
  if(off){
    for(const anim of [...animations])anim.cancel();
    cancelBack(true);
  }
}
if(motionQuery.addEventListener)motionQuery.addEventListener('change',syncMotion);
else motionQuery.addListener(syncMotion);

export function haptic(kind='select'){
  if(!window.TssUI||disabled('haptic'))return;
  try{
    if(typeof window.TssUI.haptic==='function')window.TssUI.haptic(kind);
    else window.TssUI.tick?.();
  }catch{}
}

// 同一元素上的同类动作可被下一次操作接管。结束后不留下 transform 图层。
const running=new WeakMap();
export function stop(el){running.get(el)?.cancel();}
export function animate(el,frames,ms=320,easing=settle,delay=0,done){
  if(!el||!el.animate||reduced()){done?.();return;}
  stop(el);
  let anim;
  try{anim=el.animate(frames,{duration:ms,easing,delay,fill:'backwards'});}
  catch{done?.();return;}
  animations.add(anim);running.set(el,anim);
  const complete=()=>{
    if(!animations.delete(anim))return;
    if(running.get(el)===anim)running.delete(el);
    done?.();
  };
  anim.onfinish=anim.oncancel=complete;
  return anim;
}

export function bindPress(){
  let active;
  const select='.quick-item,.btn.primary,.row[role=switch],.chips button,.segments button,.theme-options button,.color-options button,.bar,.kpi-target';
  document.addEventListener('click',e=>{
    const el=e.target.closest(select);
    if(el&&!el.disabled&&!el.hasAttribute('aria-busy')&&!el.closest('.study,.study-bar,.study-actions,[data-act="haptic"]'))haptic();
  },true);
  function light(e){
    const {el,box,orb}=active;
    const x=clamp(e.clientX-box.left,0,box.width),y=clamp(e.clientY-box.top,0,box.height);
    el.style.setProperty('--px',x+'px');
    el.style.setProperty('--py',y+'px');
    if(orb){
      orb.style.setProperty('--tilt-x',((x/box.width-.5)*13)+'px');
      orb.style.setProperty('--tilt-y',((y/box.height-.5)*10)+'px');
    }
  }
  function lift(e){
    if(!active||e.pointerId!==undefined&&active.id!==e.pointerId)return;
    const {el,orb}=active;
    active=null;
    el.classList.remove('pressed');
    clearTimeout(el._lightTimer);
    el._lightTimer=setTimeout(()=>{if(!el.classList.contains('pressed'))el.classList.remove('lit');},330);
    if(orb){orb.style.removeProperty('--tilt-x');orb.style.removeProperty('--tilt-y');}
  }
  document.addEventListener('pointerdown',e=>{
    if(!e.isPrimary||e.button!==0||reduced())return;
    lift({});
    const el=e.target.closest('.btn,.round,.quick-item,.choice,.kpi-card,.row,.bank-line,.dropzone,.q-line');
    if(!el||el.disabled||el.getAttribute('aria-busy')==='true')return;
    active={el,id:e.pointerId,box:el.getBoundingClientRect(),orb:el.querySelector('.orbit')};
    clearTimeout(el._lightTimer);
    light(e);el.classList.add('lit','pressed');
  },{passive:true});
  document.addEventListener('pointermove',e=>{if(active?.id===e.pointerId)light(e);},{passive:true});
  for(const type of ['pointerup','pointercancel','blur'])window.addEventListener(type,lift,{passive:true});
}

// 只有明显的横向意图才接管底栏。纵向滚动、辅助键和键盘的链接行为保持不变。
export function bindDock(dock,choose){
  const tabs=dock.querySelector('.tabs'), links=[...tabs.querySelectorAll('[data-tab]')];
  let pan=null, suppress=0;
  function restore(){
    tabs.classList.remove('scrubbing');
    tabs.style.removeProperty('--index');
    for(const a of links)a.classList.remove('aim');
    pan=null;
  }
  tabs.addEventListener('pointerdown',e=>{
    const a=e.target.closest('a');
    if(!a||!e.isPrimary||e.button!==0||innerWidth>=960||e.ctrlKey||e.metaKey||e.shiftKey)return;
    const box=links[0].getBoundingClientRect();
    suppress=0;
    pan={id:e.pointerId,a,x:e.clientX,y:e.clientY,left:box.left,w:box.width,start:links.indexOf(a),index:links.indexOf(a)};
  },{passive:true});
  tabs.addEventListener('pointermove',e=>{
    if(pan?.id!==e.pointerId)return;
    const dx=e.clientX-pan.x,dy=e.clientY-pan.y;
    if(!pan.drag){
      if(Math.abs(dy)>Math.abs(dx)&&Math.abs(dy)>7){pan=null;return;}
      if(Math.abs(dx)<7)return;
      pan.drag=true;
      tabs.setPointerCapture(e.pointerId);
      tabs.classList.add('scrubbing');
    }
    const pos=clamp((e.clientX-pan.left)/pan.w-.5,0,links.length-1),i=Math.round(pos);
    if(i!==pan.index){haptic();pan.index=i;}
    tabs.style.setProperty('--index',reduced()?i:pos);
    for(const a of links)a.classList.toggle('aim',a===links[i]);
  },{passive:true});
  tabs.addEventListener('pointerup',e=>{
    if(pan?.id!==e.pointerId)return;
    const {index,drag}=pan;
    restore();
    if(drag){suppress=performance.now()+430;choose(links[index].dataset.tab,true);}
  });
  for(const event of ['pointercancel','lostpointercapture'])tabs.addEventListener(event,e=>{
    // 触屏会把隐式捕获从链接交给导航容器，子元素的失去捕获事件也会冒泡。
    if(event==='lostpointercapture'&&e.target!==tabs)return;
    if(pan?.id===e.pointerId)restore();
  });
  window.addEventListener('blur',restore);
  tabs.addEventListener('click',e=>{
    const a=e.target.closest('a');
    if(!a||e.ctrlKey||e.metaKey||e.shiftKey||e.altKey||e.button)return;
    e.preventDefault();
    if(e.detail>0&&performance.now()<suppress)return;
    haptic();choose(a.dataset.tab,false);
  });
  tabs.addEventListener('keydown',e=>{
    const idx=links.indexOf(e.target),key=e.key;
    if(idx<0||!['ArrowRight','ArrowDown','ArrowLeft','ArrowUp','Home','End'].includes(key))return;
    e.preventDefault();
    const next=key==='Home'?0:key==='End'?links.length-1:(idx+(['ArrowRight','ArrowDown'].includes(key)?1:-1)+links.length)%links.length;
    links[next].focus({preventScroll:true});
  });
}

// 弹层出场先释放焦点和业务状态。新弹层进入时立即清理上一次未播完的退出动作。
let leaving=null;
export function finishClosing(){
  if(!leaving)return;
  const {mask,el}=leaving;
  leaving=null;stop(el);stop(mask);mask.remove();
}
function floating(ctx){
  return ctx.mask.classList.contains('center')||matchMedia('(min-width:530px) and (min-height:481px)').matches;
}
export function layerDepth(ctx,behind){
  if(!ctx)return;
  const el=ctx.el, from=getComputedStyle(el).transform;
  el.classList.toggle('recessed',behind);
  animate(el,[{transform:from},{transform:behind?'translateY(-6px) scale(.976)':'none'}],behind?230:320,behind?settle:spring);
}
export function closeSheet(ctx,immediate){
  if(backMotion?.el===ctx.el)backMotion=null;
  finishClosing();
  const {mask,el}=ctx;
  if(immediate||reduced()||!el.animate){mask.remove();return;}
  const center=floating(ctx), box=el.getBoundingClientRect();
  const from=getComputedStyle(el).transform, opacity=getComputedStyle(mask).opacity;
  const end=center?'translateY(8px) scale(.947)':`translateY(${box.height+30}px)`;
  const ms=center?154:clamp(195-(ctx.speed||0)*38,124,195);
  mask.inert=true;mask.setAttribute('aria-hidden','true');mask.classList.add('retiring');
  mask.querySelectorAll('[id],[data-act]').forEach(n=>{n.removeAttribute('id');n.removeAttribute('data-act');});
  leaving=ctx;
  animate(el,[{transform:from},{transform:end}],ms,center?settle:exit);
  animate(mask,[{opacity},{opacity:0}],ms,'ease-in',0,()=>{mask.remove();if(leaving===ctx)leaving=null;});
}
export function openSheet(ctx,dismiss){
  const {mask,el}=ctx, bar=el.querySelector('.sheet-head'), center=floating(ctx);
  animate(mask,[{opacity:0},{opacity:1}],185,settle);
  animate(el,[
    {transform:center?'translateY(12px) scale(.938)':'translateY(100%)'},
    {transform:'none'}
  ],center?295:375,center?spring:'cubic-bezier(.16,.86,.23,1)');
  if(ctx.blocked||mask.classList.contains('center'))return;
  let drag=null;
  bar.addEventListener('pointerdown',e=>{
    if(ctx.blocked||!e.isPrimary||e.button!==0||e.target.closest('button')||floating(ctx))return;
    const rect=el.getBoundingClientRect();
    // 中断打开动画时沿用手指触碰位置，避免突然跳到终点。
    const offset=Math.max(0,rect.bottom-mask.getBoundingClientRect().bottom);
    stop(el);stop(mask);
    el.style.transform=`translateY(${offset}px)`;
    el.classList.add('held');
    drag={id:e.pointerId,start:e.clientY,offset,last:e.clientY,height:rect.height,time:e.timeStamp,v:0};
    bar.setPointerCapture(e.pointerId);
  });
  bar.addEventListener('pointermove',e=>{
    if(drag?.id!==e.pointerId)return;
    const dy=e.clientY-drag.start+drag.offset, dt=e.timeStamp-drag.time;
    if(dt>0){
      drag.v=(dt>90?0:drag.v*.3)+.7*(e.clientY-drag.last)/dt;
      drag.last=e.clientY;drag.time=e.timeStamp;
    }
    if(reduced())return;
    const y=dy<0?-Math.min(14,Math.log1p(-dy)*3.3):dy;
    el.style.transform=`translateY(${y}px)`;
    mask.style.opacity=String(1-clamp(y/drag.height,0,1)*.6);
  },{passive:true});
  function end(e){
    if(drag?.id!==e.pointerId)return;
    const {v,time,start,height}=drag;drag=null;
    // 关闭只看实际拖动距离，面板进场时的偏移不算下拉手势。
    const dy=e.clientY-start,velocity=e.timeStamp-time<85?v:0;
    el.classList.remove('held');
    if(e.type==='pointerup'&&!ctx.blocked&&(dy>clamp(height*.28,64,154)||(dy>22&&velocity>.55))){
      ctx.speed=Math.max(0,velocity);
      if(dismiss())return;
    }
    const from=el.style.transform||'none',opacity=mask.style.opacity||'1';
    el.style.transform='';mask.style.opacity='';
    animate(el,[{transform:from},{transform:'none'}],360,spring);
    animate(mask,[{opacity},{opacity:1}],230);
  }
  for(const event of ['pointerup','pointercancel','lostpointercapture'])bar.addEventListener(event,end);
}

// 同时用于系统返回预览和取消。预览期间不改变地址、练习或弹窗栈。
let backMotion=null;
export function previewBack(el,progress,edge,modal){
  if(!el||reduced())return;
  const p=clamp(progress,0,1),sign=Number(edge)===1?-1:1;
  if(backMotion?.el!==el){
    cancelBack(true);stop(el);
    backMotion={el,transform:el.style.transform,opacity:el.style.opacity};
    if(!modal)el.style.setProperty('--pivot',(innerHeight/2-el.getBoundingClientRect().top)+'px');
    el.classList.add('predicting');
  }
  const dx=sign*Math.min(innerWidth*.088,42)*p;
  el.style.transform=modal?
    `translate3d(${dx*.36}px,${p*28}px,0) scale(${1-.047*p})`:
    `translate3d(${dx}px,0,0) scale(${1-.054*p})`;
  el.style.opacity=String(1-(modal ? .09 : .15)*p);
}
export function cancelBack(immediate=false){
  if(!backMotion)return;
  const {el,transform,opacity}=backMotion;
  const start={transform:el.style.transform,opacity:el.style.opacity};
  backMotion=null;
  el.style.transform=transform;el.style.opacity=opacity;
  el.classList.remove('predicting');
  if(!immediate)animate(el,[start,{transform:transform||'none',opacity:opacity||'1'}],315,spring);
}


// 分段控件在 DOM 被重画后也从上一次的选中位置滑出。仅移动底色，文字保持静止。
export function segmentFrom(root){
  const item=root?.querySelector('.segments button.on');
  return item?{x:item.offsetLeft,w:item.offsetWidth,key:item.dataset.act}:null;
}
export function segmentTo(root,from){
  if(!from||reduced())return;
  const item=root?.querySelector('.segments button.on');
  if(!item||from.key!==item.dataset.act||!item.offsetWidth)return;
  const diff=from.x-item.offsetLeft;
  if(Math.abs(diff)<1)return;
  const bg=document.createElement('i');
  bg.className='glider';bg.setAttribute('aria-hidden','true');item.append(bg);
  item.classList.add('gliding');
  animate(bg,[{transform:`translateX(${diff}px) scaleX(${from.w/item.offsetWidth})`},{transform:'none'}],315,spring,0,()=>{bg.remove();item.classList.remove('gliding');});
}

export function enterPage(view,mode,dir=1){
  if(reduced())return;
  const tab=mode==='tab',first=mode==='first', within=mode==='within',pop=mode==='pop';
  const nodes=view.querySelector('.study')?[view.querySelector('.exercise')]:Array.from(view.children);
  const dx=first?0:within?12:tab?dir*17:pop?-22:32;
  const visible=nodes.filter(el=>{
    if(!el||el.classList.contains('fixed')||el.hidden||within&&el.matches('.head,.segments,.source-link'))return false;
    const r=el.getBoundingClientRect();return r.bottom>0&&r.top<innerHeight;
  });
  for(const [i,el] of visible.entries()){
    const head=el.matches('.head');
    const start=head?'translateY(4px)':`translate3d(${dx}px,${first?9:0}px,0)`;
    animate(el,[{opacity:head ? .6 : .36,transform:start},{opacity:1,transform:'none'}],
      head?215:within?230:tab?290:345,settle,head?0:Math.min(i,3)*12);
  }
  const fixed=view.querySelector('.fixed .action-bar');
  if(fixed)animate(fixed,[{opacity:.5,transform:'translateY(13px)'},{opacity:1,transform:'none'}],345,settle,40);
  const meter=view.querySelector('.today-meter i,.bank-overview .meter i');
  if(meter)animate(meter,[{transform:'scaleX(0)'},{transform:'scaleX(1)'}],610,settle,65);
  const orbit=view.querySelector('.kpi-main .orbit,.receipt>img');
  if(orbit)animate(orbit,[{opacity:.55,transform:'translate3d(8px,8px,0) rotate(-6deg) scale(.89)'},{opacity:1,transform:'none'}],575,spring,38);
  view.querySelectorAll('.bars .bar>i').forEach((el,i)=>{
    animate(el,[{transform:'scaleY(.07)'},{transform:'scaleY(1)'}],495,settle,40+i*32);
  });
}

// 大标题沿滚动距离折叠。仅在标题、字体或窗口尺寸变化时测量，滚动帧只写变换。
export function bindHeading(view){
  const head=view.querySelector(':scope > .head');
  if(!head)return;
  const title=head.querySelector('h1'),desc=head.querySelector('p'),tools=head.querySelector('.tools'),back=head.querySelector('.go-back');
  let range=0,shift=0,scale=1,frame=0,prev=-1;
  const update=()=>{
    frame=0;
    const p=clamp(window.scrollY/Math.max(1,range),0,1);
    if(prev===p)return;
    prev=p;
    const small=p*p*(3-2*p);
    head.style.setProperty('--fade',String(clamp((p-.06)*1.3,0,1)));
    title.style.transform=p?`translateY(${shift*small}px) scale(${1-(1-scale)*small})`:'';
    if(desc)desc.style.opacity=String(clamp(1-p*1.75,0,1));
    for(const b of [tools,back])if(b)b.style.transform=p?`translateY(${b._compactY*small}px) scale(${1-.085*small})`:'';
    head.classList.toggle('folded',p>.92);
  };
  const measure=()=>{
    const h=head.offsetHeight,end=h-29;
    range=Math.max(0,h-58);
    head.style.setProperty('--fold',range+'px');
    shift=end-title.offsetTop-title.offsetHeight/2;
    scale=Math.min(1,18.5/(parseFloat(getComputedStyle(title).fontSize)||28));
    for(const b of [tools,back])if(b)b._compactY=end-b.offsetTop-b.offsetHeight/2;
    prev=-1;update();
  };
  const schedule=()=>{if(!frame)frame=requestAnimationFrame(update);};
  const observer=window.ResizeObserver?new ResizeObserver(measure):null;
  observer?.observe(head);
  window.addEventListener('scroll',schedule,{passive:true});
  window.addEventListener('resize',measure);
  measure();
  return ()=>{cancelAnimationFrame(frame);observer?.disconnect();window.removeEventListener('scroll',schedule);window.removeEventListener('resize',measure);};
}


// 系统接管边缘手势时 WebView 会收到 touchcancel。只在整段手势都留在应用里时补充返回，
// 兼容使用三键导航和不派发预测返回进度的设备。绝不接管输入框、文字选择或题干中部的横滑。
export function bindEdge(canStart,target,commit){
  let edge=null;
  const stopTracking=(snap=false)=>{
    if(edge?.active)cancelBack(snap);
    edge=null;
  };
  if(!window.TssUI)return ()=>{};
  const opts={passive:true,capture:true};
  document.addEventListener('touchstart',e=>{
    stopTracking();
    if(e.touches.length!==1||!canStart())return;
    const t=e.touches[0];
    if(t.clientX>21&&t.clientX<innerWidth-21)return;
    if(e.target.closest('input,textarea,select,button,a,.tabs,.sheet-head,.chips,.bars,[contenteditable]')||
       document.activeElement?.matches('input,textarea,select')||!window.getSelection()?.isCollapsed)return;
    edge={x:t.clientX,y:t.clientY,id:t.identifier,side:t.clientX<22?0:1,scroll:scrollY,t:e.timeStamp};
  },opts);
  document.addEventListener('touchmove',e=>{
    const t=e.touches[0];
    if(!edge)return;
    if(e.touches.length!==1||t.identifier!==edge.id||Math.abs(scrollY-edge.scroll)>4||!canStart())return stopTracking();
    const x=(t.clientX-edge.x)*(edge.side?-1:1),y=Math.abs(t.clientY-edge.y);
    if(y>Math.max(12,x*.85))return stopTracking();
    if(!edge.active&&x<9)return;
    edge.active=true;
    target(clamp(x/Math.min(innerWidth*.43,170),0,1),edge.side);
  },opts);
  document.addEventListener('touchend',e=>{
    if(!edge)return;
    const t=e.changedTouches[0];
    const x=(t.clientX-edge.x)*(edge.side?-1:1),y=Math.abs(t.clientY-edge.y);
    if(!edge.active||!canStart()||t.identifier!==edge.id||x<Math.max(y*1.55,Math.min(102,innerWidth*.22))||e.timeStamp-edge.t>1400)return stopTracking();
    edge=null;
    haptic();commit();
  },opts);
  document.addEventListener('touchcancel',()=>stopTracking(),opts);
  window.addEventListener('blur',()=>stopTracking(true));
  return ()=>{edge=null;};
}
