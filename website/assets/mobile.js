// 手机端的手势只处理明确的单指方向，留出系统返回区和浏览器的双指缩放。
import {animate, dismiss, moveLens, present, reduced, spring} from './motion.js';
const $ = (selector, host = document) => host.querySelector(selector);
const all = (selector, host = document) => [...host.querySelectorAll(selector)];
const portrait = matchMedia('(max-width:740px) and (min-height:531px), (max-width:500px)');
const phone = matchMedia('(max-width:740px)');
const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
const edges = e => e.clientX < 28 || e.clientX > innerWidth-28;
const pinch = () => (window.visualViewport?.scale || 1) > 1.02;
const clearSelection = () => !String(window.getSelection()).trim();

function track(area, axis, start, move, end) {
  let touch, guard = 0;
  function finish(e) {
    if (!touch || (e.pointerId != null && touch.id !== e.pointerId)) return;
    const drag = touch;
    touch = null;
    if (!drag.locked) return;
    guard = performance.now() + 400;
    end(drag,e.type !== 'pointerup' || pinch() || !clearSelection(),e);
  }
  area.addEventListener('pointerdown',e => {
    if (!e.isPrimary || touch) return finish({type:'cancel'});
    guard = 0;
    if (e.button || edges(e) || pinch() || !clearSelection() || e.ctrlKey || e.shiftKey || e.altKey || e.metaKey) return;
    const options = start(e);
    if (!options) return;
    touch = {id:e.pointerId, x:e.clientX, y:e.clientY, prev:0, speed:0, time:e.timeStamp, ...options};
  }, {passive:true});
  area.addEventListener('pointermove',e => {
    if (touch?.id !== e.pointerId) return;
    const dx = e.clientX-touch.x, dy = e.clientY-touch.y;
    const main = axis === 'x' ? dx : dy, cross = axis === 'x' ? dy : dx;
    if (!touch.locked) {
      if (Math.abs(cross)>7 && Math.abs(cross)>=Math.abs(main)) return finish(e);
      if (Math.abs(main)<9 || Math.abs(main)<1.5*Math.abs(cross)) return;
      if (axis === 'y' && main < 0) return finish(e);
      touch.locked = true;
      area.setPointerCapture(e.pointerId);
    }
    const dt = Math.max(8,e.timeStamp-touch.time);
    touch.speed = .35*touch.speed + .65*(main-touch.prev)/dt;
    touch.prev = main;
    touch.time = e.timeStamp;
    move(touch, main, cross);
  }, {passive:true});
  area.addEventListener('lostpointercapture', e => { if (e.target === area) finish(e); });
  area.addEventListener('click',e=>{
    if (e.detail && performance.now()<guard) {e.preventDefault();e.stopImmediatePropagation();}
  },true);
  for (const type of ['pointerup','pointercancel']) area.addEventListener(type, finish);
  for (const type of ['blur','orientationchange','pagehide']) window.addEventListener(type, finish);
  return () => finish({type:'cancel'});
}

// 首屏三张实机画面共用同一条轨道，后方的画面从中心穿过，横划随时可以接管回弹。
export function phoneDeck() {
  const stage = $('.showcase'), home = $('.hero-front'), answer = $('.hero-back');
  const pages = all('.deck-pager button');
  const labels = pages.map(b=>b.getAttribute('aria-label'));
  const cards = [null,home,answer];
  const loop = i => (i%3+3)%3;
  let position = 1, selected = 1, raf = 0;
  function paint(number) {
    position = number;
    cards.forEach((node,i) => {
      const d = loop(i-number+1.5)-1.5, depth = Math.abs(d);
      const side = depth>1 ? Math.sign(d)*(3-depth*2) : d;
      const zoom = 1-depth*.17;
      node.style.setProperty('--deck-pose','translate(-50%,-50%) translate3d('+(side*60)+'%,'+(depth*1.6)+'%,0) rotate('+(side*9.5)+'deg) scale('+zoom+')');
      node.style.setProperty('--deck-order',String(Math.round(100-depth*60)));
      if (!document.documentElement.dataset.glass) node.style.setProperty('--shade-depth',Math.min(.18,depth*.12));
    });
  }
  function settle(target, snap=false) {
    cancelAnimationFrame(raf);
    selected = Math.round(target);
    const index = loop(selected);
    cards.forEach((node,i)=>{
      const button = $('.open-screen',node);
      button.setAttribute('aria-label',(i===index?'放大查看':'切换到')+labels[i]);
      if (i===index) button.setAttribute('aria-haspopup','dialog');
      else button.removeAttribute('aria-haspopup');
      pages[i].setAttribute('aria-pressed',String(i===index));
    });
    if (snap || reduced() || position === selected || document.hidden) return paint(selected);
    const from = position, begin = performance.now();
    function step(now) {
      const t = clamp((now-begin)/440,0,1);
      if (t>=1 || reduced()) return paint(selected);
      const progress = 1-Math.exp(-6.7*t)*(Math.cos(6.5*t)+.57*Math.sin(6.5*t));
      paint(from+(selected-from)*progress);
      raf = requestAnimationFrame(step);
    }
    raf = requestAnimationFrame(step);
  }
  function activate(index) {
    const step = loop(index-selected+1)-1;
    if (step) settle(selected+step);
  }
  const cancel = track(stage,'x',e=>{
    if (!portrait.matches || !e.target.closest('.device')) return;
    return {base:position,step:Math.min(200,stage.clientWidth*.45)};
  },(drag,dx)=>{
    if (!drag.drawing) {
      drag.drawing = true;
      drag.base = position;
      cancelAnimationFrame(raf);
    }
    if (!reduced()) paint(drag.base-clamp(dx/drag.step,-1,1));
  },(drag,aborted,e)=>{
    if (!portrait.matches) return;
    const quick = e.timeStamp-drag.time<100 && Math.abs(drag.speed)>.45 && Math.abs(drag.prev)>22;
    const change = !aborted && (quick || Math.abs(drag.prev)>drag.step*.32);
    settle(change ? selected-Math.sign(drag.prev) : selected);
  });
  pages.forEach((b,i)=>b.addEventListener('click',()=>activate(i)));
  stage.addEventListener('click',e=>{
    if (!portrait.matches) return;
    const i = cards.indexOf(e.target.closest('.device'));
    if (i<0 || i===loop(selected)) return;
    e.preventDefault();
    activate(i);
  },true);
  for (const area of [stage,$('.deck-pager')]) area.addEventListener('keydown',e=>{
    if (!portrait.matches || !['ArrowLeft','ArrowRight'].includes(e.key)) return;
    e.preventDefault();
    settle(selected+(e.key==='ArrowRight' ? 1 : -1));
    const i = loop(selected);
    (area===stage ? $('.open-screen',cards[i]) : pages[i]).focus({preventScroll:true});
  });
  function layout() {
    cancel();
    cancelAnimationFrame(raf);
    if (!portrait.matches) {
      stage.classList.remove('deck');
      cards[0]?.remove();
      for (const [i,node] of cards.entries()) if (node) {
        node.style.removeProperty('--deck-pose');
        node.style.removeProperty('--deck-order');
        node.style.removeProperty('--shade-depth');
        const b = $('.open-screen',node);
        b.setAttribute('aria-label','放大查看'+labels[i]);
        b.setAttribute('aria-haspopup','dialog');
      }
      return;
    }
    const last = home.cloneNode(true);
    last.className = 'device hero-stats';
    const button = $('.open-screen',last);
    button.dataset.zoom = 'stats';
    const img = $('img',last);
    img.fetchPriority = 'low';
    $('source',last).srcset = '/tishuashua/assets/stats-dark.webp';
    img.src = '/tishuashua/assets/stats.webp';
    cards[0] = last;
    stage.prepend(last);
    stage.classList.add('deck');
    settle(1,true);
  }
  portrait.addEventListener('change',layout);
  layout();
}

// 把同一份试题移入全屏，不复制会话、计时器、草稿或判分逻辑。
const study = $('#study');
export const studyOpen = () => study.open;
export function updateStudy(mode, reveal=false, refocus=false) {
  if (!study.open) return;
  const host = $('.study-surface',study);
  host.dataset.mode = mode;
  $('#study-title').textContent = $('#demo-title').textContent;
  const paper = $('.paper',study);
  if (refocus) $('#question').focus({preventScroll:true});
  const current = paper.scrollTop;
  const bottom = $('#feedback').getBoundingClientRect().bottom-paper.getBoundingClientRect().bottom;
  const offset = reveal ? Math.max(0,current+bottom+10) : 0;
  paper.scrollTo({top:offset,behavior:reveal && !reduced() ? 'smooth' : 'instant'});
}

export function initStudy() {
  const area = $('#features'), row = $('.mode-row',area), sheet = $('.sheet',area);
  const stage = $('.study-surface',study);
  const size = $('#study-size');
  const modePlace = document.createComment('练习方式'), sheetPlace = document.createComment('试题');
  const align = () => moveLens(row,$('[aria-pressed=true]',row));
  let source, scroll;
  function restore() {
    if (!source) return;
    modePlace.replaceWith(row);
    sheetPlace.replaceWith(sheet);
    area.style.removeProperty('height');
    delete stage.dataset.mode;
    const paper = $('.paper',area);
    paper.scrollTop = 0;
    paper.removeAttribute('tabindex');
    $('#question',area).removeAttribute('aria-level');
    align();
    source.focus({preventScroll:true});
    if (scroll?.width===innerWidth) scrollTo({top:scroll.y,behavior:'instant'});
    scroll = null;
    source = null;
  }
  study.addEventListener('close',restore);
  size.addEventListener('click',()=>{
    const bigger = study.classList.toggle('large');
    size.setAttribute('aria-pressed',String(bigger));
    animate(size.firstElementChild,[{transform:'scale(.83)'},{transform:'none'}],330,spring);
  });
  all('.launch').forEach(button=>button.addEventListener('click',()=>{
    if (source || !study.showModal) return;
    source = button;
    scroll = {y:scrollY,width:innerWidth};
    area.style.height = area.offsetHeight+'px';
    row.replaceWith(modePlace);
    sheet.replaceWith(sheetPlace);
    stage.append(row,sheet);
    $('.paper',stage).tabIndex = 0;
    $('#question',stage).setAttribute('aria-level','3');
    try {
      present(study,button);
      align();
      updateStudy(area.dataset.mode);
    } catch (error) {
      if (study.open) study.close();
      restore();
      throw error;
    }
  }));
  if (study.showModal) document.documentElement.classList.add('can-study');
}

// 截图向下拖动时背景同时变淡。短拉回弹，长拉回到出发位置。
export function galleryPull(zoom,clip) {
  function clean() {
    clip.style.removeProperty('transform');
    zoom.style.removeProperty('--pull');
    zoom.classList.remove('pulling');
  }
  const cancel = track(zoom,'y',e=>{
    if (!phone.matches || !zoom.open || zoom.classList.contains('leaving') || !clip.contains(e.target)) return;
    return {height:clip.clientHeight};
  },(drag,dy,dx)=>{
    if (reduced()) return;
    const progress = clamp(dy/drag.height,0,1);
    zoom.classList.add('pulling');
    zoom.style.setProperty('--pull',Math.min(1,progress*2.45));
    clip.style.transform = 'translate3d('+(dx*.45)+'px,'+Math.max(0,dy)+'px,0) scale('+(1-progress*.32)+')';
  },(drag,cancelled,e)=>{
    const fling = drag.prev>36 && drag.speed>.59 && e.timeStamp-drag.time<90;
    if (!cancelled && (drag.prev>Math.min(110,drag.height*.19) || fling)) return dismiss(zoom);
    const from = clip.style.transform;
    clean();
    if (from) animate(clip,[{transform:from},{transform:'none'}],360,spring);
  });
  zoom.addEventListener('close',()=>{cancel();clean();});
}
