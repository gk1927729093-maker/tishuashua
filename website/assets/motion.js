// 与客户端 static/motion.js 使用同一组入场、回弹和退出曲线。
const root = document.documentElement;
const osReduce = matchMedia('(prefers-reduced-motion: reduce)');
const osDark = matchMedia('(prefers-color-scheme: dark)');
const small = matchMedia('(max-width: 740px)');
const sheetSize = matchMedia('(max-width: 529px), (max-height: 480px) and (max-width: 740px)');
const clamp = (n, a, b) => Math.max(a, Math.min(n, b));
const $ = (selector, context = document) => context.querySelector(selector);
const all = (selector, context = document) => [...context.querySelectorAll(selector)];
export const ease = 'cubic-bezier(.18,.78,.22,1)';
export const spring = 'cubic-bezier(.18,.89,.25,1.09)';
export const reduced = () => osReduce.matches || root.dataset.quiet === 'true';
const playing = new WeakMap();
const active = new Set();

export function animate(node, frames, duration = 320, easing = ease, delay = 0) {
  if (!node?.animate || reduced() || document.hidden) return;
  playing.get(node)?.cancel();
  const motion = node.animate(frames, {duration, easing, delay, fill:'backwards'});
  active.add(motion);
  playing.set(node, motion);
  motion.oncancel = motion.onfinish = () => {
    active.delete(motion);
    if (playing.get(node) === motion) playing.delete(node);
  };
  return motion;
}

function store(key, value) {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {}
}

function look() {
  const values = root.dataset;
  const toggle = $('#reduce');
  const cards = all('[data-look]', $('#appearance'));
  const system = mode => mode === 'system' ? (osDark.matches ? 'dark' : 'light') : mode;
  let transition;
  function motion() {
    if (reduced()) {
      for (const player of active) player.cancel();
      transition?.skipTransition();
    }
    toggle.setAttribute('aria-checked', String(reduced()));
    toggle.disabled = osReduce.matches;
    $('#motion-info').textContent = osReduce.matches ? '系统已开启减少动态效果。' : '关闭大幅移动和回弹动画。';
  }
  function apply(mode) {
    values.look = mode;
    values.theme = system(mode);
    $('meta[name="theme-color"]').content = values.theme === 'dark' ? '#10141e' : '#edf4ff';
    for (const card of cards) card.setAttribute('aria-pressed', String(card.dataset.look === mode));
    for (const source of all('.screen-image source')) source.media = values.theme === 'dark' ? 'all' : 'not all';
  }
  function choose(button) {
    const mode = button.dataset.look;
    store('tss_web_theme', mode === 'system' ? null : mode);
    const commit = () => {
      apply(mode);
      $('#appearance').close();
    };
    if (!document.startViewTransition || reduced() || system(mode) === values.theme) return commit();
    const r = button.getBoundingClientRect();
    const x = r.left + r.width/2, y = r.top + r.height/2;
    const radius = Math.ceil(Math.hypot(Math.max(x, innerWidth-x), Math.max(y, innerHeight-y)));
    root.style.setProperty('--origin', x + 'px ' + y + 'px');
    root.style.setProperty('--radius-to', radius + 'px');
    root.classList.add('theme-changing');
    const reset = () => {
      root.classList.remove('theme-changing');
      root.style.removeProperty('--origin');
      root.style.removeProperty('--radius-to');
      transition = null;
    };
    try {
      transition = document.startViewTransition(commit);
      transition.finished.then(reset, reset);
    } catch {
      reset();
      commit();
    }
  }
  cards.forEach(card => card.addEventListener('click', () => choose(card)));
  toggle.addEventListener('click', () => {
    if (osReduce.matches) return;
    if (reduced()) delete values.quiet;
    else values.quiet = 'true';
    store('tss_web_motion', reduced() ? 'off' : null);
    motion();
  });
  osReduce.addEventListener('change', motion);
  osDark.addEventListener('change', () => {
    if (values.look === 'system') apply('system');
  });
  apply(values.look || 'system');
  motion();
}

// 选中底色的位置由真实按钮尺寸决定，字号、横竖屏或文案改变时重新测量。
const controls = new Map();
export function moveLens(group, item) {
  if (!group || !controls.has(group)) return;
  const state = controls.get(group);
  state.item = item;
  if (group.classList.contains('scrubbing')) return;
  const node = state.node;
  if (!item || item.offsetWidth === 0) {
    node.classList.remove('ready');
    return;
  }
  const rect = {x:item.offsetLeft, y:item.offsetTop, w:item.offsetWidth, h:item.offsetHeight};
  node.style.width = rect.w + 'px';
  node.style.height = rect.h + 'px';
  node.style.transform = 'translate3d(' + rect.x + 'px,' + rect.y + 'px,0)';
  node.classList.add('ready');
}

function startLenses() {
  for (const node of all('.lens')) {
    const group = node.parentElement;
    const update = () => moveLens(group, controls.get(group).item);
    controls.set(group, {node, item: $('[aria-current],[aria-pressed="true"]', group)});
    update();
    if (window.ResizeObserver) {
      const observer = new ResizeObserver(update);
      observer.observe(group);
      for (const item of all('button,a', group)) observer.observe(item);
    } else window.addEventListener('resize', update);
  }
}

function navigation() {
  const dock = $('#menu');
  const items = all('a[href^="#"]', dock);
  const sections = items.map(link => $(link.hash));
  const top = $('.top');
  let pan, frame, skipUntil = 0, aiming, aimTimeout;
  function set(link) {
    if (link === controls.get(dock).item) return;
    for (const a of items) {
      if (a === link) a.setAttribute('aria-current', 'location');
      else a.removeAttribute('aria-current');
    }
    moveLens(dock, link);
  }
  function highlight() {
    frame = 0;
    top.classList.toggle('scrolled', scrollY > 30);
    const line = Math.min(245, innerHeight * .32);
    let index = 0;
    sections.forEach((section, i) => { if (section.getBoundingClientRect().top <= line) index = i; });
    if (innerHeight + scrollY >= root.scrollHeight - 3) index = items.length - 1;
    if (!aiming || aiming === items[index]) {
      aiming = null;
      set(items[index]);
    }
  }
  const schedule = () => { if (!frame) frame = requestAnimationFrame(highlight); };
  const finish = () => { aiming = null; clearTimeout(aimTimeout); schedule(); };
  function aim(link) {
    clearTimeout(aimTimeout);
    aiming = link;
    set(link);
    aimTimeout = setTimeout(finish, 1000);
  }
  document.addEventListener('click', e => {
    const link = e.target.closest('a[href^="#"]');
    if (!link || e.defaultPrevented || e.ctrlKey || e.shiftKey || e.metaKey || e.altKey || e.button) return;
    const item = items.find(a => a.hash === link.hash);
    if (item) aim(item);
  });
  window.addEventListener('scroll', schedule, {passive:true});
  window.addEventListener('scrollend', finish);
  window.addEventListener('resize', finish);
  window.addEventListener('load', finish);
  window.addEventListener('wheel', () => { if (aiming) finish(); }, {passive:true});
  highlight();

  // 只在底栏内部接管明确的横划，系统边缘与纵向滚动始终留给浏览器。
  function reset() {
    if (!pan) return;
    pan = null;
    dock.classList.remove('scrubbing');
    for (const item of items) item.classList.remove('aim');
    moveLens(dock, controls.get(dock).item);
  }
  dock.addEventListener('pointerdown', e => {
    if (!e.isPrimary) return reset();
    skipUntil = 0;
    if (!small.matches || e.button || e.clientX < 26 || innerWidth-e.clientX < 26 ||
        e.ctrlKey || e.metaKey || e.shiftKey || e.altKey || !e.target.closest('a')) return;
    const box = items[0].getBoundingClientRect();
    pan = {id:e.pointerId, x:e.clientX, y:e.clientY, start:box.x, width:box.width};
  }, {passive:true});
  dock.addEventListener('pointermove', e => {
    if (pan?.id !== e.pointerId) return;
    const dx = Math.abs(e.clientX-pan.x), dy = Math.abs(e.clientY-pan.y);
    if (!pan.drag) {
      if (dy > 7 && dy >= dx) return reset();
      if (dx < 8 || dx < dy * 1.4) return;
      pan.drag = true;
      dock.setPointerCapture(e.pointerId);
      dock.classList.add('scrubbing');
    }
    const pos = clamp((e.clientX-pan.start) / pan.width - .5, 0, items.length-1);
    pan.index = Math.round(pos);
    const x = items[0].offsetLeft + (reduced() ? pan.index : pos) * pan.width;
    $('.lens', dock).style.transform = 'translate3d(' + x + 'px,' + items[0].offsetTop + 'px,0) scale(1.04)';
    items.forEach((item, i) => item.classList.toggle('aim', i === pan.index));
  }, {passive:true});
  dock.addEventListener('pointerup', e => {
    if (pan?.id !== e.pointerId) return;
    const {drag, index} = pan;
    reset();
    if (drag) {
      skipUntil = performance.now() + 380;
      const r = dock.getBoundingClientRect();
      if (e.clientY > r.top - 30 && e.clientY < r.bottom + 30) items[index].click();
    }
  });
  for (const event of ['pointercancel','lostpointercapture']) {
    dock.addEventListener(event, e => {
      if (event === 'lostpointercapture' && e.target !== dock) return;
      if (pan?.id === e.pointerId) reset();
    });
  }
  window.addEventListener('blur', reset);
  window.addEventListener('resize', reset);
  dock.addEventListener('click', e => {
    if (e.detail > 0 && performance.now() < skipUntil) { e.preventDefault(); e.stopPropagation(); }
  }, true);
  dock.addEventListener('keydown', e => {
    const visible = all('a', dock).filter(link => link.offsetWidth);
    const i = visible.indexOf(e.target);
    if (i < 0 || !['ArrowLeft','ArrowRight','Home','End'].includes(e.key)) return;
    e.preventDefault();
    const n = e.key === 'Home' ? 0 : e.key === 'End' ? visible.length-1 :
      (i + (e.key === 'ArrowRight' ? 1 : -1) + visible.length) % visible.length;
    visible[n].focus({preventScroll:true});
  });
}

function presses() {
  let down;
  function shine(e) {
    const {target, bounds} = down;
    target.style.setProperty('--px', clamp(e.clientX - bounds.x, 0, bounds.width) + 'px');
    target.style.setProperty('--py', clamp(e.clientY - bounds.y, 0, bounds.height) + 'px');
  }
  function finish(e) {
    if (!down || (e.pointerId !== undefined && e.pointerId !== down.id)) return;
    down.target.classList.remove('pressed');
    down = null;
  }
  document.addEventListener('pointerdown', e => {
    if (e.button || !e.isPrimary || reduced()) return;
    finish({});
    const target = e.target.closest('.action,.appearance,.bulletin,.mode,.choice,.tour-item,.screen-control,.exit,.expand,.version,.looks button,.focus-open,.study-head button');
    if (!target || target.disabled) return;
    down = {id:e.pointerId, target, bounds:target.getBoundingClientRect()};
    shine(e);
    target.classList.add('pressed');
  }, {passive:true});
  document.addEventListener('pointermove', e => { if (down?.id === e.pointerId) shine(e); }, {passive:true});
  for (const type of ['pointerup','pointercancel','blur']) window.addEventListener(type, finish, {passive:true});
}

function showcase() {
  const scene = $('.showcase');
  const fine = matchMedia('(pointer:fine) and (hover:hover)');
  let id = 0, pos, box;
  function frame() {
    id = 0;
    if (!pos || reduced()) return;
    const x = clamp((pos.x - box.left) / box.width - .5, -.5, .5);
    const y = clamp((pos.y - box.top) / box.height - .5, -.5, .5);
    scene.style.setProperty('--dx', x);
    scene.style.setProperty('--dy', y);
  }
  function stop() {
    pos = box = null;
    scene.style.removeProperty('--dx');
    scene.style.removeProperty('--dy');
  }
  scene.addEventListener('pointermove', e => {
    if (e.pointerType !== 'mouse' || !fine.matches || reduced() || root.dataset.glass) return;
    box ||= scene.getBoundingClientRect();
    pos = {x:e.clientX,y:e.clientY};
    if (!id) id = requestAnimationFrame(frame);
  }, {passive:true});
  scene.addEventListener('pointerleave', stop);
  window.addEventListener('scroll', () => { if (box) stop(); }, {passive:true});
  window.addEventListener('blur', stop);
  window.addEventListener('resize', stop);
  osReduce.addEventListener('change', stop);
}

const sources = new WeakMap();
function zoomTarget(clip, origin) {
  if (!origin?.isConnected) return null;
  const from = origin.getBoundingClientRect();
  if (!from.width || from.top > innerHeight || from.bottom < 0 || !clip.offsetWidth) return null;
  // 避开下拉手势造成的偏移，始终以大图未变换时的中心为原点。
  const parent = clip.offsetParent.getBoundingClientRect();
  const dx = from.left + from.width / 2 - parent.left - clip.offsetLeft - clip.offsetWidth / 2;
  const dy = from.top + from.height / 2 - parent.top - clip.offsetTop - clip.offsetHeight / 2;
  const ratio = clamp(from.width / clip.offsetWidth, .16, 1);
  return 'translate3d(' + dx + 'px,' + dy + 'px,0) scale(' + ratio + ')';
}

export function present(box, origin) {
  if (box.open) return;
  if (origin) sources.set(box, origin);
  if (box.id === 'study') {
    const anchor = origin.getBoundingClientRect();
    box.style.transformOrigin = (anchor.left + anchor.width / 2) + 'px ' + (anchor.top + anchor.height / 2) + 'px';
  }
  box.showModal();
  box.scrollTop = 0;
  const panel = $('.panel', box);
  if (panel) panel.scrollTop = 0;
  if (box.id === 'viewer') {
    const clip = $('#zoom-clip');
    const target = zoomTarget(clip, origin);
    if (target) animate(clip,[{transform:target,opacity:.8},{transform:'none',opacity:1}],375,ease);
    return;
  }
  if (box.id === 'study') {
    animate(box, [{transform:'translateY(22px) scale(.82)',opacity:.1,borderRadius:'48px'},
      {opacity:1,offset:.36},{transform:'none',opacity:1,borderRadius:'0px'}],390,ease);
    return;
  }
  const mobile = sheetSize.matches;
  animate(box, [{transform:mobile ? 'translateY(104%)' : 'translateY(12px) scale(.938)',opacity:mobile ? 1 : .6},
    {transform:'none',opacity:1}], mobile ? 375 : 295, mobile ? 'cubic-bezier(.16,.86,.23,1)' : spring);
}

const closing = new WeakSet();
export function dismiss(box, instant = false) {
  if (!box.open || closing.has(box)) return;
  const mobile = sheetSize.matches && box.id !== 'viewer' && box.id !== 'study';
  const complete = () => {
    closing.delete(box);
    if (box.open) box.close();
    box.style.removeProperty('transform');
    box.classList.remove('leaving');
    sources.delete(box);
  };
  if (instant || reduced()) return complete();
  closing.add(box);
  box.classList.add('leaving');
  if (box.id === 'viewer' && small.matches) {
    const clip = $('#zoom-clip');
    const target = zoomTarget(clip, sources.get(box));
    const exit = animate(clip,[{transform:getComputedStyle(clip).transform,opacity:1},
      {transform:target || 'scale(.84)',opacity:.1}],target ? 275 : 160,ease);
    if (exit) exit.finished.then(complete, complete);
    else complete();
    return;
  }
  const start = getComputedStyle(box).transform;
  if (box.id === 'study') {
    const exit = animate(box,[{transform:start,borderRadius:'0',opacity:1},
      {transform:'translateY(15px) scale(.89)',borderRadius:'38px',opacity:0}],225,ease);
    if (exit) exit.finished.then(complete, complete);
    else complete();
    return;
  }
  const player = animate(box, [{transform:start,opacity:1},
    {transform:mobile ? 'translateY(105%)' : 'translateY(8px) scale(.955)',opacity:mobile ? 1 : 0}],
    mobile ? 220 : 155, mobile ? 'cubic-bezier(.34,0,.8,.36)' : ease);
  if (player) player.finished.then(complete, complete);
  else complete();
}

function sheets() {
  all('dialog').forEach(box => {
    box.addEventListener('cancel', event => { event.preventDefault(); dismiss(box); });
    box.addEventListener('click', event => {
      const close = event.target.closest('[data-close]');
      if (event.target === box || close) dismiss(box, !!close?.hash);
    });
    const grip = $('.grip', box);
    if (!grip) return;
    let drag;
    function finish(e) {
      if (!drag || drag.id !== e.pointerId) return;
      const {offset, height, speed, last} = drag;
      drag = null;
      const fling = e.timeStamp - last < 100 && speed > .65 && offset > 32;
      if (e.type === 'pointerup' && (offset > Math.min(145, height * .25) || fling)) {
        dismiss(box);
      } else {
        box.style.removeProperty('transform');
        animate(box, [{transform:'translateY(' + offset + 'px)'},{transform:'none'}],360,spring);
      }
    }
    grip.addEventListener('pointerdown', e => {
      if (!e.isPrimary || e.button || !sheetSize.matches || closing.has(box)) return;
      const r = box.getBoundingClientRect();
      const offset = Math.max(0, r.bottom-innerHeight);
      playing.get(box)?.cancel();
      drag = {id:e.pointerId, start:e.clientY-offset, offset, last:e.timeStamp, height:r.height, speed:0};
      grip.setPointerCapture(e.pointerId);
    });
    grip.addEventListener('pointermove', e => {
      if (drag?.id !== e.pointerId) return;
      const y = Math.max(0, e.clientY-drag.start);
      drag.speed = (y-drag.offset) / Math.max(1, e.timeStamp-drag.last);
      drag.last = e.timeStamp;
      drag.offset = y;
      if (!reduced()) box.style.transform = 'translateY(' + y + 'px)';
    });
    for (const event of ['pointerup','pointercancel','lostpointercapture']) grip.addEventListener(event, finish);
    box.addEventListener('close', () => { drag = null; box.style.removeProperty('transform'); });
  });
}

// 下方内容首次进入视口时轻推入场。导航或回滚不会重复触发。
function enterContent() {
  if (!window.IntersectionObserver || reduced()) return;
  const observer = new IntersectionObserver(entries => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      const el = entry.target;
      observer.unobserve(el);
      if (entry.boundingClientRect.top < 90 || el.matches(':focus-within')) continue;
      if (el.matches('.download-logo')) {
        animate(el, [{opacity:.6,transform:'translate(8px,10px) rotate(-6deg) scale(.89)'},{opacity:1,transform:'none'}],575,spring);
      } else {
        animate(el,[{opacity:.68,transform:'translateY(13px)'},{opacity:1,transform:'none'}],345);
      }
    }
  }, {threshold:.04});
  all('#demo-title,.preview-copy,.preview-phone,.faq-list,.download-logo').forEach(el=>observer.observe(el));
}

export function setup() {
  look();
  startLenses();
  navigation();
  presses();
  showcase();
  sheets();
  enterContent();
}
