import {animate, spring, reduced, setup, moveLens, present, dismiss} from './motion.js';
import {phoneDeck, initStudy, updateStudy, studyOpen, galleryPull} from './mobile.js';

(() => {
  const $ = (name, root = document) => root.querySelector(name);
  const all = (name, root = document) => [...root.querySelectorAll(name)];
  const mobile = window.matchMedia('(max-width:740px)');
  const setText = (selector, text) => all(selector).forEach(node => { node.textContent = text; });
  const create = (tag, text = '') => {
    const node = document.createElement(tag);
    node.textContent = text;
    return node;
  };
  const select = (list, current) => list.forEach(item => item.setAttribute('aria-pressed', String(item === current)));

  function dialogs() {
    all('[data-popup]').forEach(button => button.addEventListener('click', () => {
      const popup = document.getElementById(button.dataset.popup);
      const status = $('.copy-state', popup);
      if (status) status.textContent = '';
      present(popup, button);
    }));
    all('[data-copy]').forEach(button => button.addEventListener('click', async () => {
      const value = document.getElementById(button.dataset.copy);
      const status = $('.copy-state', button.closest('dialog, .browser-tip'));
      try {
        await navigator.clipboard.writeText(value.textContent);
        status.textContent = button.dataset.copy.endsWith('address') ? '下载页链接已复制。' : '校验值已复制。';
      } catch {
        value.hidden = false;
        const range = document.createRange();
        range.selectNodeContents(value);
        const selection = window.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        status.textContent = '内容已选中，请手动复制。';
      }
    }));
  }

  // 无客户端版本头时服务端只返回正式发布。下载始终走本站的固定路径。
  function validRelease(data) {
    const apk=data?.android;
    return data && !data.windows && Number.isSafeInteger(data.code) && data.code >= 16 && data.code < 2100000000 &&
      typeof data.version === 'string' && /^\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(data.version) &&
      typeof data.published === 'string' && /^\d{4}-\d\d-\d\d$/.test(data.published) &&
      Array.isArray(data.notes) && data.notes.length > 0 && data.notes.length <= 12 &&
      data.notes.every(note => typeof note === 'string' && note.trim() && [...note].length <= 180) &&
      apk && Number.isSafeInteger(apk.bytes) && apk.bytes > 0 && apk.bytes <= 300 * 1024 * 1024 &&
      typeof apk.sha256 === 'string' && /^[a-f0-9]{64}$/i.test(apk.sha256);
  }
  // 同版修订包可以提高编码，原地更新说明。版本号或编码都不能回退。
  function updateHistory(data) {
    const list = $('#changes .version-list');
    let entry = list.firstElementChild;
    const code = Number($('[data-system="android"]').pathname.match(/\/(\d+)\/android\.apk$/)[1]);
    const version = 'v' + data.version, latest = $('summary span', entry).textContent;
    const changed = version !== latest;
    if (data.code < code || (changed && (data.code === code || version.localeCompare(latest, 'en', {numeric:true}) <= 0))) {
      throw new Error('更新清单已过期');
    }
    if (changed) {
      entry = create('details');
      entry.className = 'history-entry';
      const summary = create('summary');
      summary.append(create('span', version), data.published + ' 发布');
      entry.append(summary, create('ul'));
      list.prepend(entry);
    }
    for (const target of [$('#notes'), $('ul', entry)]) {
      target.replaceChildren(...data.notes.map(note => create('li', note)));
    }
  }
  function releaseCopy(data) {
    // 离线时沿用静态页面已核实的说明。仅通过校验且未回退的清单可更新这里。
    setText('#prep-badge', '备考体验 · 示例数据');
    setText('#release-overview', $('#notes li').textContent);
    if (data) setText('[data-policy]', data.min_code === data.code ? '为强制更新。' : '更新要求以 App 提示为准。');
  }
  let checkedAt = 0;
  async function refreshVersion() {
    const refresh = $('#refresh');
    if (refresh.disabled) return;
    refresh.disabled = true;
    const controller = new AbortController();
    const cutoff = setTimeout(() => controller.abort(), 6500);
    try {
      const response = await fetch('/tishuashua/api/cloud/update?platform=android', {
        cache: 'no-store', credentials: 'omit', redirect: 'error', signal: controller.signal
      });
      if (!response.ok) throw new Error('更新服务暂时不可用');
      const data = await response.json();
      if (!validRelease(data)) throw new Error('版本清单不完整');
      updateHistory(data);
      setText('[data-version]', 'v' + data.version);
      releaseCopy(data);
      setText('#published', data.published);
      setText('[data-size="android"]', (data.android.bytes / 1048576).toFixed(2) + ' MB');
      setText('#hash-android', data.android.sha256.toLowerCase());
      all('[data-system="android"]').forEach(link => {
        link.href = '/tishuashua/releases/' + data.code + '/android.apk';
      });
      $('#version-warning').hidden = true;
      checkedAt = Date.now();
    } catch {
      $('#version-warning').hidden = false;
    } finally {
      clearTimeout(cutoff);
      refresh.disabled = false;
    }
  }

  // 示例只改变页面内的预览，不读写账号、练习记录或考试状态。
  function prep() {
    const title = $('#prep-title'), desc = $('#prep-description');
    const copy = {
      'prep-plan': [title.textContent, desc.textContent],
      'prep-day': ['今天还能学多久？', '试着给三门课分配时间。根据考试日期、已练时间和答题速度调整，明天仍按原计划。'],
      'prep-review': ['哪一项总是选错？', '分开看首次和重复正确率，找出反复误选的选项。存疑题连续答对两次，隔日再抽查。'],
      'prep-tools': ['按自己的节奏练', '难题留到「稍后再背」，再做无提示复测。复测单独记录，原成绩、错题和进度都保留。']
    };
    function choices(selector, change) {
      const group = $(selector), items = all('button', group);
      for (const item of items) item.addEventListener('click', () => {
        if (item.getAttribute('aria-pressed') === 'true') return;
        select(items, item);
        moveLens(group, item);
        change(item);
      });
    }
    choices('.prep-tabs', button => {
      const id = button.getAttribute('aria-controls');
      [title.textContent, desc.textContent] = copy[id];
      for (const pane of all('.prep-panel>div')) pane.hidden = pane.id !== id;
      animate(document.getElementById(id), [{opacity:.5, transform:'translateY(6px)'}, {opacity:1, transform:'none'}], 240);
    });
    const amount = $('#prep-amount'), days = $('#prep-days'), minutes = $('#prep-minutes');
    const off = $('#prep-off'), fit = $('#prep-fit'), plan = $('#prep-plan');
    let needed;
    function estimate() {
      const total = Number(amount.value), remaining = Number(days.value), time = Number(minutes.value);
      off.disabled = remaining === 1;
      if (off.disabled) off.setAttribute('aria-pressed', 'false');
      const free = off.getAttribute('aria-pressed') === 'true';
      const count = remaining - Number(free), covered = Math.min(total, time * 2 * count);
      needed = Math.ceil(total / (count * 2));
      for (const [el, unit] of [[amount, '题'], [days, '天'], [minutes, '分钟']]) {
        el.previousElementSibling.textContent = el.value + ' ' + unit;
        el.setAttribute('aria-valuetext', el.value + ' ' + unit);
      }
      setText('.trial-summary h3', covered < total ? '预计还差 ' + (total - covered) + ' 题' : '预计可以练完');
      setText('.trial-score b', covered);
      setText('.trial-score span', total);
      setText('.trial-days', count + ' 个学习日');
      $('.trial-line i').style.transform = 'scaleX(' + (covered / total) + ')';
      plan.classList.toggle('on-track', covered === total);
      off.textContent = free ? '取消休息日' : '空出一天';
      const over = needed > Number(minutes.max);
      fit.textContent = over ? '增加学习天数' : needed === time ? '已按建议调整' : '调至每天 ' + needed + ' 分钟';
      fit.disabled = needed === time;
      setText('#prep-plan .prep-hint', over ? '在每天 180 分钟以内练完，需要增加学习天数。' :
        needed > time ? '每天多留 ' + (needed - time) + ' 分钟，预计可以练完。' :
        '平均每天练 ' + Math.ceil(total / count) + ' 题，约需 ' + needed + ' 分钟。');
    }
    for (const el of [amount, days, minutes]) el.addEventListener('input', estimate);
    off.addEventListener('click', () => {
      off.setAttribute('aria-pressed', off.getAttribute('aria-pressed') !== 'true');
      estimate();
    });
    fit.addEventListener('click', () => {
      if (needed > Number(minutes.max)) {
        days.value = Math.min(Number(days.max), Math.ceil(Number(amount.value) / 360) + Number(off.getAttribute('aria-pressed') === 'true'));
        estimate();
      }
      minutes.value = needed;
      estimate();
    });
    estimate();
    // 三门示例科目的预设来自 App 的 allocate。距考试 1、2、5 天，各科目标为 10、5、5 分钟。
    const subjects = all('.prep-subjects li'), bars = all('.prep-bar i');
    function distribute(button) {
      const minutes = button.dataset.split.split(',').map(Number);
      let total = 0;
      subjects.forEach((row, i) => {
        const m = minutes[i], count = m * 60 / Number(row.dataset.seconds);
        total += count;
        bars[i].style.flexGrow = m;
        row.classList.toggle('deferred', !m);
        $('b', row).textContent = m ? m + ' 分钟 · ' + count + ' 题' : '本次不排';
      });
      setText('#prep-day .prep-hint', (minutes[1] ? '按考试先后安排' : '先练明天要考的英语') + '，预计可练 ' + total + ' 题。');
    }
    choices('.prep-caps', distribute);
    distribute($('.prep-caps [aria-pressed=true]'));
    choices('.prep-answers', button => {
      const correct = button.hasAttribute('data-right');
      setText('.prep-trap', '数据结构 · 这道题曾 3 次误选「栈」');
      setText('#prep-review .prep-hint', (correct ? '答对了。' : '答案是队列。') + '队列先进先出，栈后进先出。');
    });
  }

  function gallery() {
    const frames = {
      home: ['学习首页', '首页展示今日练习、正确率和最近学习的题库。'],
      import: ['导入题库', '从文件、粘贴文本、AI 识别或分享码导入。'],
      banks: ['我的题库', '各科题量、错题和学习进度。'],
      answer: ['顺序练习', '提交后查看正确答案、解析和笔记。'],
      stats: ['学习统计', '总正确率和最近七天的练习趋势。']
    };
    const list = Object.keys(frames);
    const buttons = all('[data-shot]');
    const screen = $('#screen');
    const device = $('.preview-phone');
    const windowed = $('.glass', device);
    const zoom = $('#viewer');
    const clip = $('#zoom-clip');
    const dots = $('.pips', zoom);
    const clamp = (n, size) => (n + size) % size;
    let index = 0, enlarged = 0, fromPreview = false;
    const current = host => $('picture:not(.retiring):not(.sliding):not([hidden])', host);

    function makeFrame(key) {
      const next = document.createElement('picture');
      next.className = 'screen-image';
      next.dataset.frame = key;
      const dark = document.createElement('source');
      const base = '/tishuashua/assets/' + key;
      dark.media = document.documentElement.dataset.theme === 'dark' ? 'all' : 'not all';
      dark.srcset = base + '-dark.webp';
      const image = new Image(975, 2000);
      image.alt = frames[key][1];
      image.decoding = 'async';
      next.append(dark, image);
      image.src = base + '.webp';
      return next;
    }
    function showImage(host, key, direction = 1, start = 0) {
      const before = current(host);
      const held = $('.sliding', host);
      const useDrag = held && !held.hidden && held.dataset.frame === key;
      if (held && !useDrag) held.remove();
      const next = useDrag ? held : makeFrame(key);
      const image = $('img',next);
      if (useDrag) {
        next.classList.remove('sliding','frozen');
        next.removeAttribute('aria-hidden');
        next.style.removeProperty('transform');
      } else start = 0;
      // 新图解码完成后再换画面，快速跳过中间几张时也保留当前可见页。
      $('picture[hidden]', host)?.remove();
      if (before) {
        next.hidden = true;
        before.after(next);
      } else {
        host.append(next);
        return;
      }
      const swap = () => {
        if (!next.isConnected || next.parentElement !== host) return;
        $('.retiring', host)?.remove();
        before.classList.add('retiring');
        before.setAttribute('aria-hidden','true');
        if (!reduced() && before.isConnected && before.getBoundingClientRect().width) {
          const width = host.clientWidth;
          next.hidden = false;
          before.classList.add('frozen');
          const left = animate(before, [
            {transform:'translateX(' + start + 'px)', opacity:1},
            {transform:'translateX(' + (-direction * width) + 'px)',opacity:.5}
          ], 310);
          animate(next, [{transform:'translateX(' + (direction * width + start) + 'px)'}, {transform:'none'}], 310);
          if (left) {
            left.finished.then(() => before.remove(), () => before.remove());
            return;
          }
        }
        next.hidden = false;
        before.remove();
      };
      function ready() {
        if (!next.isConnected) return;
        if (image.naturalWidth) return swap();
        if (!image.complete) {
          image.addEventListener('load', swap, {once:true});
          image.addEventListener('error', ready, {once:true});
          return;
        }
        next.remove();
        const output = host === clip ? $('#zoom-title') : $('.tour-note');
        output.textContent = '图片加载失败，请切换后重试。';
      }
      if (useDrag && image.naturalWidth) swap();
      else image.decode().then(ready, ready);
    }
    function show(next, step, start = 0) {
      const target = clamp(next, buttons.length);
      const direction = step ?? Math.sign(target - index);
      const changed = target !== index;
      index = target;
      const button = buttons[index];
      const key = button.dataset.shot;
      select(buttons, button);
      moveLens($('.tour'), button);
      screen.dataset.active = key;
      const desc = $('.tour-note');
      desc.textContent = $('.summary', button).textContent;
      if (changed) {
        showImage(windowed, key, direction, start);
        animate(desc, [{opacity:.35,transform:'translateY(5px)'},{opacity:1,transform:'none'}], 260);
        setText('#shot-name', (index + 1) + ' / ' + buttons.length + '，' + frames[key][1]);
      }
    }
    function enlarge(next, direction = 1, start = 0) {
      enlarged = clamp(next, list.length);
      const key = list[enlarged];
      showImage(clip, key, direction, start);
      setText('#zoom-title', frames[key][0] + '　' + (enlarged + 1) + ' / ' + list.length);
      select([...dots.children], dots.children[enlarged]);
    }
    function open(key, node) {
      fromPreview = key === 'active';
      const which = fromPreview ? screen.dataset.active : key;
      clip.replaceChildren();
      enlarge(list.indexOf(which));
      present(zoom, node);
    }
    for (const [i, key] of list.entries()) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.setAttribute('aria-label', frames[key][0]);
      btn.addEventListener('click', () => { if (i !== enlarged) enlarge(i, Math.sign(i-enlarged)); });
      dots.append(btn);
    }
    zoom.addEventListener('close', () => {
      if (fromPreview && enlarged > 0) show(enlarged - 1);
      clip.replaceChildren();
    });
    buttons.forEach((button, n) => button.addEventListener('click', () => show(n)));
    phoneDeck();
    document.addEventListener('click', e => {
      const btn = e.target.closest('[data-zoom]');
      if (btn && !e.defaultPrevented) open(btn.dataset.zoom, btn.closest('.device'));
    });
    $('.expand', screen).addEventListener('click', () => open('active', device));
    for (const container of [screen, zoom]) {
      const full = container === zoom;
      const shift = (direction, offset) => {
        if (full) enlarge(enlarged + direction, direction, offset);
        else show(index + direction, direction, offset);
      };
      $('.prev', container).addEventListener('click', () => shift(-1));
      $('.next', container).addEventListener('click', () => shift(1));
      (full ? zoom : $('.preview-in')).addEventListener('keydown', event => {
        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
        event.preventDefault();
        shift(event.key === 'ArrowRight' ? 1 : -1);
        if (buttons.includes(event.target)) buttons[index].focus({preventScroll:true});
        if (event.target.parentElement === dots) dots.children[enlarged].focus({preventScroll:true});
      });
      const neighbor = step=>full ? list[clamp(enlarged+step, list.length)] :
        buttons[clamp(index+step,buttons.length)].dataset.shot;
      swipe(container, full ? clip : windowed, shift, neighbor);
    }
    galleryPull(zoom, clip);

    function swipe(area, host, shift, neighbor) {
      let touch, until = 0;
      // 相邻画面仅在横向意图明确后加载。解码前不平移当前图片，避免慢网露出空白。
      function follow(t) {
        if (touch!==t || !t.page || t.page.hidden || !t.img.isConnected) return;
        t.dx = t.target;
        t.img.style.transform='translateX('+t.dx+'px)';
        t.page.style.transform='translateX('+(t.dx+t.side*(t.width-.5))+'px)';
      }
      function prepare(t,side) {
        t.page?.remove();
        t.img.style.removeProperty('transform');
        t.dx = 0;
        t.side = side;
        const page = t.page = makeFrame(neighbor(side));
        page.classList.add('sliding','frozen');
        page.setAttribute('aria-hidden','true');
        page.hidden = true;
        t.img.after(page);
        const pic = $('img',page);
        const ready = () => {
          if (touch!==t || page!==t.page || !page.isConnected || !pic.naturalWidth) return;
          page.hidden=false;
          follow(t);
        };
        pic.decode().then(ready, ready);
      }
      const reset = () => {
        if (!touch) return;
        const {img, dx, page, side, width} = touch;
        touch = null;
        img.style.removeProperty('transform');
        if (dx) animate(img, [{transform:'translateX(' + dx + 'px)'},{transform:'none'}], 340, spring);
        if (page) {
          page.classList.replace('sliding','retiring');
          const back = dx && animate(page,[{transform:page.style.transform},{transform:'translateX('+side*width+'px)'}],340,spring);
          if (back) back.finished.then(()=>page.remove(),()=>page.remove());
          else page.remove();
        }
      };
      area.addEventListener('pointerdown', e => {
        if (!e.isPrimary) return reset();
        until = 0;
        const img = current(host);
        if (!img || img.hidden || e.button || window.visualViewport?.scale>1.02 || e.clientX < 28 || innerWidth - e.clientX < 28 ||
            e.target.closest('button:not(.open-screen),a,input,textarea') || String(getSelection()).trim()) return;
        touch = {id:e.pointerId,x:e.clientX,y:e.clientY,img,dx:0,width:host.clientWidth};
      }, {passive:true});
      area.addEventListener('pointermove', e => {
        if (touch?.id !== e.pointerId) return;
        const dx = e.clientX-touch.x, dy = e.clientY-touch.y;
        if (!touch.drag) {
          if (Math.abs(dy) > 7 && Math.abs(dy) > Math.abs(dx)) return reset();
          if (Math.abs(dx) < 9 || Math.abs(dx) < 1.8 * Math.abs(dy)) return;
          area.setPointerCapture(e.pointerId);
          touch.drag = true;
        }
        if (reduced()) return;
        const limit = touch.width * .92;
        const side = dx < 0 ? 1 : -1;
        touch.target = Math.max(-limit,Math.min(limit,dx*.94));
        if (touch.side!==side) prepare(touch,side);
        follow(touch);
      }, {passive:true});
      area.addEventListener('pointerup', e => {
        if (touch?.id !== e.pointerId) return;
        const {drag, x, y, dx, width, img} = touch;
        if (!drag) return reset();
        until = performance.now() + 400;
        const diff = e.clientX - x;
        if (Math.abs(diff) < Math.min(56, width * .18) || Math.abs(diff) < Math.abs(e.clientY-y)*1.6 ||
            window.visualViewport?.scale>1.02 || String(getSelection()).trim()) return reset();
        touch = null;
        img.style.removeProperty('transform');
        shift(diff < 0 ? 1 : -1, dx);
      });
      area.addEventListener('pointercancel', reset);
      area.addEventListener('lostpointercapture', e => { if (e.target === area) reset(); });
      area.addEventListener('click', e => {
        if (e.detail && performance.now() < until) { e.preventDefault();e.stopPropagation(); }
      }, true);
      window.addEventListener('blur', reset);
      window.addEventListener('orientationchange',reset);
      if(area===zoom) zoom.addEventListener('close',reset);
    }
    show(0);
  }

  // 公开演示只读取以下示例，不请求用户题库。所有练习状态随页面退出而释放。
  const sample = [
    {
      topic: '数据结构', question: '下列哪种数据结构遵循“先进先出”的原则？',
      options: ['栈', '队列', '二叉树', '图'], answer: 1,
      reason: '队列中，先进入的元素先被取出，就像排队买票一样。栈则遵循“后进先出”的原则。'
    },
    {
      topic: '英语语法', question: 'I have lived in this city ____ 2020.',
      options: ['for', 'in', 'since', 'during'], answer: 2,
      reason: 'since 后接起始时间点，如 since 2020。for 后面接一段时间，如 for three years。'
    },
    {
      topic: '概率', question: '连续抛两次均匀的硬币，恰好出现一次正面的概率是多少？',
      options: ['1/2', '1/4', '3/4', '1/3'], answer: 0,
      reason: '正正、正反、反正、反反这四种结果等可能。其中正反和反正符合条件，概率为 2/4，即 1/2。'
    },
    {
      topic: '进制转换', question: '十六进制数 A 对应的十进制数是多少？',
      options: ['8', '9', '10', '11'], answer: 2,
      reason: '十六进制中，0 到 9 之后依次用 A 到 F 表示十进制的 10 到 15。'
    },
    {
      topic: '英语词汇', question: 'Which word is closest in meaning to “brief”?',
      options: ['Short', 'Heavy', 'Slow', 'Bright'], answer: 0,
      reason: 'brief 作形容词时表示短暂的、简短的，与 short 词义相近。'
    },
    {
      topic: '等差数列', question: '等差数列 3、7、11、15 的下一项是多少？',
      options: ['16', '17', '18', '19'], answer: 3,
      reason: '相邻两项相差 4，所以在 15 上再加 4，得到 19。'
    }
  ];
  // 考试增加多选与判断，其他练习的首组题目保持稳定。
  const kindOf = item => item.kind || '单选题';
  const multiple = item => Array.isArray(item.answer);
  const matches = (item,answer) => multiple(item)
    ? Array.isArray(answer) && answer.length === item.answer.length && answer.every(i=>item.answer.includes(i))
    : item.answer === answer;
  const letters = value => [].concat(value).map(i=>'ABCD'[i]).join('、');
  const examTypes = [
    ['单选题',sample],
    ['多选题',[
      {topic:'质数',question:'下列哪些数是质数？',options:['2','3','4','9'],answer:[0,1],reason:'2 和 3 只有 1 和它本身两个正因数。4 和 9 分别可以被 2 和 3 整除。'},
      {topic:'数据结构',question:'哪些操作可以向栈中添加新元素？',options:['入栈（push）','出栈（pop）','压栈','查看栈顶（peek）'],answer:[0,2],reason:'入栈和压栈都是 push 操作。出栈会移除元素，查看栈顶只读取元素。'},
      {topic:'英语词汇',question:'下面哪些英文单词表示颜色？',options:['blue','table','green','white'],answer:[0,2,3],reason:'blue、green、white 分别表示蓝色、绿色和白色。'}
    ]],
    ['判断题',[
      {topic:'等差数列',question:'等差数列的相邻两项之差恒定。',answer:0,reason:'每一项与它的前一项的差都是同一个常数，称为公差。'},
      {topic:'进制转换',question:'二进制数 101 表示十进制数 6。',answer:1,reason:'按位权展开为 1 × 4 + 0 × 2 + 1 × 1，结果是 5。'},
      {topic:'英语语法',question:'英文单词 “children” 是 “child” 的复数形式。',answer:0,reason:'child 的复数是不规则变化，写作 children。'}
    ]]
  ];
  for (const [kind,items] of examTypes) for (const item of items) {
    item.kind = kind;
    item.options ||= ['正确','错误'];
  }
  const shuffled = values => {
    const copy = [...values];
    for (let n=copy.length-1;n>0;n--) {
      const i = Math.floor(Math.random()*(n+1));
      [copy[i],copy[n]] = [copy[n],copy[i]];
    }
    return copy;
  };
  function examBuilder(onReady) {
    const panel = $('#exam-setup'), time = $('#exam-time'), mix = $('#mix');
    const counts = [3,0,0];
    examTypes.forEach(([kind,items],i)=>{
      const row = create('div','');
      const info = create('span',kind);
      info.append(create('small','可抽 '+items.length+' 题'));
      const down = create('button','−'), up = create('button','+'), number = create('b',counts[i]);
      for (const [b,step] of [[down,-1],[up,1]]) {
        b.type = 'button';
        b.setAttribute('aria-label',(step>0?'增加':'减少')+kind);
        b.addEventListener('click',()=>{
          counts[i] = Math.max(0,Math.min(items.length,counts[i]+step));
          draw();
          animate(number,[{transform:'translateY('+(step*5)+'px)',opacity:.5},{transform:'none',opacity:1}],230,spring);
          update();
        });
      }
      function draw() {
        number.textContent = String(counts[i]);
        down.disabled = counts[i]===0;
        up.disabled = counts[i]===items.length;
      }
      row.append(info,down,number,up);
      $('.exam-options',panel).append(row);
      draw();
    });
    const minutes = all('[data-minutes]',panel);
    let preset = 2;
    const readTime = () => preset || Number(time.value);
    function update() {
      const total = counts.reduce((a,b)=>a+b,0), duration = readTime();
      const error = !total ? '至少选一道题才能开始。' : !Number.isInteger(duration) || duration<1 || duration>300
        ? '考试时长请填写 1 至 300 的整数。' : '';
      minutes.forEach(b=>b.setAttribute('aria-pressed',String(Number(b.dataset.minutes)===preset)));
      time.parentElement.classList.toggle('custom-time',!preset);
      $('.exam-hint',panel).textContent = error || '开始后即使切换模式或退出全屏，倒计时也会继续。';
      panel.classList.toggle('invalid',!!error);
      onReady(total,duration,error);
      return !error;
    }
    minutes.forEach(b=>b.addEventListener('click',()=>{time.value='';preset=Number(b.dataset.minutes);update();}));
    time.addEventListener('input',()=>{preset=0;update();});
    mix.addEventListener('click',()=>mix.setAttribute('aria-checked',String(mix.getAttribute('aria-checked')!=='true')));
    return {update, draw:()=>{
      const items = examTypes.flatMap(([,pool],i)=>shuffled(pool).slice(0,counts[i]));
      return {items:mix.getAttribute('aria-checked')==='true' ? shuffled(items) : items, minutes:readTime()};
    }};
  }
  // 背题与考试独立计时。只在当前题安排下一个显示节点，暂停时保留毫秒余量。
  function memoPace(current, redraw) {
    const box = $('#memo-dialog'), input = $('#memo-interval'), cover = $('#memo-cover');
    const open = $('#memo-open'), toggle = $('#memo-pause'), clock = $('#memo-clock');
    const presets = all('[data-seconds]', box), sheet = $('.sheet');
    const dial = $('#memo-ring'), count = $('span', clock), last = $('#memo-last');
    let duration = 10000, hide = true, armed = false, index = -1;
    let remaining = 0, until = 0, job = 0;
    const inMemo = () => current()?.mode === 'memorize' && current().phase !== 'end';
    const blocked = () => document.hidden || $('dialog[open]:not(#study), #study.leaving');
    function countdown() {
      const n = Math.ceil(remaining / 1000);
      const text = String(Math.floor(n / 60)).padStart(2,'0') + ':' + String(n % 60).padStart(2,'0');
      if (count.textContent !== text) count.textContent = text;
      dial.style.strokeDashoffset = String(100 * (1 - remaining / duration));
    }
    function display() {
      const active = inMemo(), done = armed && remaining === 0;
      if (!active && open.hidden && last.hidden) return;
      open.hidden = !active || done;
      toggle.hidden = !active || !armed || done;
      last.hidden = !active || !done;
      $('#memo-label').hidden = armed;
      $('svg.line', open).toggleAttribute('hidden', armed);
      clock.hidden = !armed;
      const label = until ? '暂停' : '继续';
      if (toggle.textContent !== label) toggle.textContent = label;
      if (armed) countdown();
      else count.textContent = '';
    }
    function pause() {
      if (!until) return;
      remaining = Math.max(1, until - performance.now());
      clearTimeout(job);
      until = 0;
      display();
    }
    function tick() {
      if (!until) return;
      if (!inMemo() || blocked()) return pause();
      const s = current();
      remaining = Math.max(0, until - performance.now());
      if (s.phase === 'choose' && remaining <= duration / 3) {
        // 页面忙时也给本题留出看答案的时间，不能一次跳过两步。
        remaining = Math.max(remaining, Math.min(800, duration / 3));
        until = performance.now() + remaining;
        s.phase = 'reveal';
        redraw(true);
      }
      if (!remaining) {
        if (s.index + 1 === s.items.length) {
          until = 0;
          display();
          return;
        }
        s.index++;
        s.phase = 'choose';
        return redraw();
      }
      countdown();
      const revealIn = s.phase === 'choose' ? remaining - duration / 3 : Infinity;
      job = setTimeout(tick, Math.ceil(Math.min(remaining % 1000 || 1000, revealIn)));
    }
    function resume() {
      if (until || !inMemo() || !armed || !remaining || blocked()) return;
      until = performance.now() + remaining;
      display();
      tick();
    }
    function sync() {
      const s = current();
      if (!inMemo()) {
        pause();
        if (s.mode === 'memorize') armed = false;
      } else if (armed && index !== s.index) {
        const running = !!until;
        pause();
        index = s.index;
        remaining = duration;
        if (!hide) s.phase = 'reveal';
        if (running) resume();
      }
      display();
    }
    function preview() {
      const n = input.valueAsNumber;
      const valid = /^\d+$/.test(input.value) && input.validity.valid;
      const masked = cover.getAttribute('aria-checked') === 'true';
      for (const button of presets) button.setAttribute('aria-pressed', String(valid && +button.dataset.seconds === n));
      input.setAttribute('aria-invalid', String(!valid));
      $('#memo-limit').textContent = valid ? '可输入 1 至 3600 之间的整数。' : '请输入 1 至 3600 之间的整数。';
      $('#memo-start').disabled = !valid;
      $('#memo-cover-tip').textContent = !masked ? '翻到新题时直接显示答案。' : valid && n % 3 === 0
        ? `先回想 ${n * 2 / 3} 秒，最后 ${n / 3} 秒看答案。` : '最后三分之一的时间显示答案。';
      return valid;
    }
    open.addEventListener('click', () => {
      pause();
      input.value = duration / 1000;
      cover.setAttribute('aria-checked', String(hide));
      $('#memo-stop').hidden = !armed;
      $('#memo-start').textContent = armed ? '按新设置重新计时' : '开始定时';
      preview();
      present(box, open);
    });
    input.addEventListener('focus', () => input.select());
    input.addEventListener('input', preview);
    for (const button of presets) button.addEventListener('click', () => {
      input.value = button.dataset.seconds;
      preview();
    });
    cover.addEventListener('click', () => {
      cover.setAttribute('aria-checked', String(cover.getAttribute('aria-checked') !== 'true'));
      preview();
    });
    $('#memo-form').addEventListener('submit', event => {
      event.preventDefault();
      if (!box.open || !preview() || !inMemo() || box.classList.contains('leaving')) return;
      duration = input.valueAsNumber * 1000;
      hide = cover.getAttribute('aria-checked') === 'true';
      box.addEventListener('close', () => {
        if (!inMemo()) return;
        armed = true;
        index = -1;
        redraw();
        resume();
      }, {once:true});
      dismiss(box);
    });
    $('#memo-stop').addEventListener('click', () => {
      armed = false;
      display();
      dismiss(box);
    });
    toggle.addEventListener('click', () => until ? pause() : resume());
    document.addEventListener('visibilitychange', () => { if (document.hidden) pause(); });
    window.addEventListener('pagehide', pause);
    window.addEventListener('blur', pause);
    const dialogs = new MutationObserver(records => {
      if (records.some(r => r.attributeName === 'open' || r.target.classList.contains('leaving'))) pause();
    });
    for (const dialog of all('dialog')) dialogs.observe(dialog, {attributes:true, attributeFilter:['open','class']});
    if ('IntersectionObserver' in window) new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) pause();
    }).observe(sheet);
    return sync;
  }
  function tryout() {
    const buttons = all('.mode');
    const choices = $('#choices');
    const feedback = $('#feedback');
    const submit = $('#submit');
    const previous = $('#previous');
    const leaveBlank = $('#leave-blank');
    const timer = $('#timer');
    const heading = $('#question');
    const mistakes = new Set();
    const sessions = new Map();
    const descriptions = {
      order: '逐题作答，提交后查看答案和解析。',
      random: '随机抽取三道题，试试打乱顺序后还能不能答对。',
      memorize: '默认手动查看答案。点「定时背题」设置每题时长，随时暂停或继续。背题不计分。',
      wrong: '本页答错的题会收在这里。重新答对后，这道题就会从错题里移除。',
      exam: '设好题量和时长，交卷后可以按失分点短练。未答的题单独补练。'
    };
    let session;
    const syncMemo = memoPace(() => session, (reveal = false) => {
      render(false, reveal);
      if (!studyOpen()) {
        const target = reveal ? submit : heading;
        target.scrollIntoView({block:'nearest', behavior:reduced() ? 'instant' : 'smooth'});
      }
    });
    const builder = examBuilder((count,minutes,error)=>{
      if (session?.phase!=='ready') return;
      setText('#counter','共 '+count+' 题'+(error?'':' · '+minutes+' 分钟'));
      submit.disabled = !!error;
    });
    let clock = 0;
    let shown;
    function feedbackMotion(s, reveal) {
      const progress = s.phase === 'end' ? 1 : s.phase === 'ready' ? 0 : (s.index + 1) / s.items.length;
      $('#progress').style.transform = 'scaleX(' + progress + ')';
      $('.sheet').dataset.phase = s.phase;
      if (shown) {
        if (reveal && s === shown.session && shown.phase === 'choose') {
          const answer = $('.correct b', choices);
          animate(answer, [{transform:'scale(.84)'},{transform:'scale(1.1)',offset:.58},{transform:'none'}],280);
          animate(feedback, [{opacity:.3,transform:'translateY(9px)'},{opacity:1,transform:'none'}],295);
        } else if (s !== shown.session || s.index !== shown.index || s.phase !== shown.phase) {
          const direction = s === shown.session && s.index < shown.index ? -1 : 1;
          const shift = direction * (s === shown.session ? 26 : 14);
          animate($('.paper'), [{opacity:.35,transform:'translateX(' + shift + 'px)'},{opacity:1,transform:'none'}],265);
        }
      }
      shown = {session:s,index:s.index,phase:s.phase};
    }
    function createSession(mode) {
      let items = sample.slice(0, 3);
      if (mode === 'random') {
        const bag = [...sample];
        items = Array.from({length: 3}, () => bag.splice(Math.floor(Math.random() * bag.length), 1)[0]);
      }
      const example = mode === 'wrong' && !mistakes.size;
      if (mode === 'wrong') items = example ? [sample[2]] : [...mistakes];
      return {mode, items, example, index: 0, answers: [], phase: mode === 'exam' ? 'ready' : 'choose'};
    }
    function mark(item, correct) {
      if (correct) mistakes.delete(item);
      else mistakes.add(item);
    }
    function score(s) {
      return s.items.filter((item, n) => matches(item,s.answers[n])).length;
    }
    function explain(item) {
      return '正确答案为 ' + letters(item.answer) + '（' + [].concat(item.answer).map(i=>item.options[i]).join('、') + '）。' + item.reason;
    }
    function examReport(s, count) {
      const topics = new Map(), blank = [], review = document.createDocumentFragment();
      s.items.forEach((item,i)=>{
        const answer = s.answers[i], ok = matches(item,answer);
        if (answer==null) blank.push(item);
        else if (!ok) {
          if (!topics.has(item.topic)) topics.set(item.topic,[]);
          topics.get(item.topic).push(item);
        }
        const label = ok ? '答对' : answer==null ? '未答' : '答错';
        const line = create('details');
        line.append(create('summary',`第 ${i+1} 题 · ${label}　${item.question}`),
          create('p',(answer==null ? '' : '你选择了 '+letters(answer)+'。') + explain(item)));
        review.append(line);
      });
      const answered = s.items.length-blank.length;
      heading.textContent = '卷面得分 '+Math.round(1000*count/s.items.length)/10+' 分';
      const basis = answered ? '已答正确率 '+Math.round(100*count/answered)+'%' : '尚未作答';
      feedback.append(create('p',`答对 ${count} 题 · 答错 ${answered-count} 题 · 未答 ${blank.length} 题`),
        create('p',basis+(blank.length?' · 未答不进错题':'')));

      // 短练单独保存答案。它不启动计时，也不改原卷的成绩。
      const box = create('div');
      box.className = 'exam-focus';
      const practice = (title,items,makeup=false)=>{
        const button = create('button');
        button.type = 'button';
        button.dataset.practice = makeup ? 'blank' : 'topic';
        const batch = items.slice(0,5);
        const label = makeup ? title : title+' · 失 '+Math.round(10000*batch.length/s.items.length)/100+' 分';
        button.append(create('span',label),create('span',(makeup?'补练':'短练')+' '+batch.length+' 题'));
        button.addEventListener('click',()=>{
          s.focus = {mode:'focus', index:0, items:batch, answers:[], phase:'choose',
            title:makeup?'未答补练':'考后短练', topic:title};
          change($('.mode[data-mode=exam]'));
        });
        box.append(button);
      };
      // 演示卷每题同分，答错按知识点失分排序，未答只进补练。
      const ranked = [...topics].sort((a,b)=>b[1].length-a[1].length);
      if (ranked.length) feedback.append(create('p','失分只统计本轮短练的答错题。'));
      for (const [topic,items] of ranked.slice(0,3)) practice(topic,items);
      if (blank.length) practice('本场未答',blank,true);
      if (box.childElementCount) feedback.append(box);
      feedback.append(review);
    }
    function renderEnd(s) {
      const exam = s.mode === 'exam', count = score(s);
      setText('#question-kind', exam ? (s.timeout ? '时间到，已交卷' : '已交卷') : '本组完成');
      setText('#counter', '共 ' + s.items.length + ' 题');
      if (exam) {
        examReport(s,count);
      } else if (s.mode === 'memorize') {
        heading.textContent = '已背完本组题目';
        feedback.textContent = '切换到顺序练习，试试凭记忆能答对几道。';
      } else {
        const wrong = s.items.length-count;
        heading.textContent = '答对 ' + count + ' 题，正确率 ' + Math.round(100 * count / s.items.length) + '%';
        feedback.textContent = s.mode==='focus' ? '本轮已完成，原卷成绩保留。'
          : wrong ? '还有 ' + wrong + ' 道题需要巩固，可以切换到「错题重练」。' : '全部答对了！试试其他练习方式吧。';
      }
      submit.textContent = s.mode==='focus' ? '返回报告' : exam ? '重新组卷' : s.mode === 'random' ? '换一组' : '再来一次';
    }
    function render(refocus = false, reveal = true) {
      syncMemo();
      const s = session;
      const exam = s.mode === 'exam';
      const memo = s.mode === 'memorize';
      const show = s.phase === 'reveal';
      const item = s.items[s.index];
      const chosen = s.answers[s.index];
      feedback.replaceChildren();
      choices.replaceChildren();
      submit.disabled = false;
      previous.hidden = s.mode==='focus' ? s.phase==='end' : !(exam && s.phase==='choose' && s.index>0);
      previous.textContent = s.mode==='focus'?'返回报告':'上一题';
      leaveBlank.hidden = !exam || s.phase!=='choose';
      const blankAction = s.index===s.items.length-1?'留空交卷':'跳过本题';
      leaveBlank.textContent = chosen!=null?'清除选择':blankAction;
      timer.hidden = !(exam && s.phase === 'choose');
      $('#exam-setup').hidden = s.phase !== 'ready';
      if (s.phase === 'ready') {
        setText('#question-kind', '自由组卷');
        heading.textContent = '这次想练哪些题？';
        builder.update();
        submit.textContent = '开始考试';
      } else if (s.phase === 'end') {
        renderEnd(s);
      } else {
        setText('#question-kind', kindOf(item));
        setText('#counter', '第 ' + (s.index + 1) + ' / ' + s.items.length + ' 题');
        heading.textContent = item.question;
        item.options.forEach((text, n) => {
          const option = document.createElement('button');
          option.type = 'button';
          option.className = 'choice';
          option.append(create('b', 'ABCD'[n]), create('span', text));
          const selected = [].concat(chosen).includes(n);
          option.setAttribute('aria-pressed', String(selected));
          option.disabled = memo || show;
          if (show && [].concat(item.answer).includes(n)) option.classList.add('correct');
          else if (show && selected) option.classList.add('incorrect');
          option.addEventListener('click', () => {
            if (exam && expire()) return;
            if (multiple(item)) {
              const set = new Set(s.answers[s.index]);
              if (set.has(n)) set.delete(n);
              else set.add(n);
              s.answers[s.index] = set.size ? [...set].sort() : undefined;
              option.setAttribute('aria-pressed',String(set.has(n)));
            } else {
              s.answers[s.index] = n;
              select([...choices.children], option);
            }
            animate($('b',option), [{transform:'scale(.86)'},{transform:'scale(1.14)',offset:.55},{transform:'none'}],230,spring);
            submit.disabled = s.answers[s.index] == null;
            if(exam)leaveBlank.textContent = submit.disabled?blankAction:'清除选择';
          });
          choices.append(option);
        });
        const last = s.index === s.items.length - 1;
        if (show) {
          const correct = matches(item,chosen);
          const verdict = create('strong', memo ? '答案与解析' : (correct ? (s.mode === 'wrong' ? '回答正确，已移出错题' : '回答正确') : '回答错误，已加入错题'));
          verdict.className = memo || correct ? 'right' : 'miss';
          feedback.append(verdict, create('p', explain(item)));
          submit.textContent = last ? '查看结果' : '下一题';
        } else {
          submit.disabled = !memo && chosen == null;
          submit.textContent = memo ? '查看答案' : exam ? (last ? '交卷' : '下一题') : '提交答案';
        }
      }
      feedbackMotion(s, show);
      if (studyOpen()) {
        updateStudy(s.mode==='focus'?'exam':s.mode, show && (!memo || (reveal && !refocus)), refocus);
      } else if (refocus) {
        heading.focus({preventScroll:true});
        if (heading.getBoundingClientRect().top < (mobile.matches ? 12 : $('.top').offsetHeight + 10) || heading.getBoundingClientRect().bottom > innerHeight - (mobile.matches ? 104 : 30)) {
          $('.sheet').scrollIntoView({block:'start', behavior:reduced() ? 'instant' : 'smooth'});
        }
      }
    }
    function finishExam(s, timeout) {
      if(s.phase!=='choose')return;
      clearInterval(clock);
      s.phase = 'end';
      s.timeout = timeout;
      s.items.forEach((item,n)=>{
        if (s.answers[n]!=null) mark(item,matches(item,s.answers[n]));
      });
      if (session === s) render(!timeout);
    }
    function expire() {
      const s = sessions.get('exam');
      if (!s || s.phase !== 'choose') return false;
      const seconds = Math.ceil((s.until - Date.now()) / 1000);
      if (seconds <= 0) {
        finishExam(s, true);
        return true;
      }
      const text = String(Math.floor(seconds / 60)).padStart(2, '0') + ':' + String(seconds % 60).padStart(2, '0');
      if (timer.textContent !== text) timer.textContent = text;
      return false;
    }
    function change(button, restart = false) {
      expire();
      const mode = button.dataset.mode;
      const fromFocus = session?.mode==='focus';
      const switched = session && mode !== session.mode;
      const freshWrong = mode === 'wrong' && session?.mode !== 'wrong';
      if (!sessions.has(mode) || restart || freshWrong) sessions.set(mode, createSession(mode));
      session = sessions.get(mode).focus || sessions.get(mode);
      select(buttons, button);
      moveLens($('.mode-row'), button);
      $('#features').dataset.mode = mode;
      const badge = $('.demo-badge img');
      badge.src = $('img', button).src;
      if (switched) {
        animate(badge,[{opacity:.55, transform:'translate(4px,6px) rotate(-6deg) scale(.75)'},{opacity:1, transform:'none'}],405,spring);
        animate($('#demo-title'),[{opacity:.6,transform:'translateY(6px)'},{opacity:1,transform:'none'}],270);
      }
      setText('#demo-title', session.title || $('strong', button).textContent);
      setText('#demo-intro', session.topic ? session.topic+' · 不限时。随时可返回原报告，练习结果不改变考试成绩。' : session.example ? '现在还没有错题。先用这道示例题，试试重新作答和查看解析。' : descriptions[mode]);
      render(restart || session.mode==='focus' || fromFocus);
    }
    function backToReport() {
      delete sessions.get('exam').focus;
      change($('.mode[data-mode=exam]'));
    }
    leaveBlank.addEventListener('click',()=>{
      const s = session;
      if(s.mode!=='exam'||s.phase!=='choose'||expire())return;
      if(s.answers[s.index]!=null) {
        s.answers[s.index]=undefined;
        return render(true);
      }
      if(s.index===s.items.length-1)return finishExam(s,false);
      s.index++;
      render(true);
    });
    previous.addEventListener('click', () => {
      if(session.mode==='focus')return backToReport();
      if (expire() || session.index === 0) return;
      session.index--;
      render(true);
    });
    submit.addEventListener('click', () => {
      const s = session;
      if (s.phase === 'end') return s.mode==='focus' ? backToReport() : change($('.mode[aria-pressed=true]'), true);
      if (s.phase === 'ready') {
        if (!builder.update()) return;
        const {items,minutes} = builder.draw();
        s.items = items;
        s.phase = 'choose';
        s.until = Date.now() + minutes*60000;
        expire();
        clock = setInterval(expire, 300);
      } else if (s.mode === 'exam' || s.phase === 'reveal') {
        if (s.mode === 'exam' && expire()) return;
        if (s.index === s.items.length - 1) {
          if (s.mode === 'exam') return finishExam(s, false);
          s.phase = 'end';
        } else {
          s.index++;
          s.phase = 'choose';
        }
      } else {
        s.phase = 'reveal';
        const item = s.items[s.index];
        if (s.mode !== 'memorize') mark(item, matches(item,s.answers[s.index]));
        render();
        if (!studyOpen()) {
          const edge = mobile.matches ? $('#menu').getBoundingClientRect().top : innerHeight;
          const distance = submit.getBoundingClientRect().bottom + 20 - edge;
          if (distance > 0) scrollBy({top:distance,behavior:reduced() ? 'instant' : 'smooth'});
        }
        return;
      }
      render(true);
    });
    buttons.forEach(button => button.addEventListener('click', () => {
      change(button);
      const region = $('#features');
      if (!studyOpen() && region.getBoundingClientRect().top > innerHeight * .22) region.scrollIntoView();
    }));
    document.addEventListener('visibilitychange', expire);
    change(buttons[0]);
  }

  document.documentElement.classList.add('enhanced');
  setup();
  dialogs();
  // 旧客户端的下载入口也会直接定位到这条说明。
  function showWindowsNotice() {
    if (location.hash === '#windows') $('#windows').open = true;
  }
  showWindowsNotice();
  window.addEventListener('hashchange', showWindowsNotice);
  releaseCopy();
  prep();
  gallery();
  tryout();
  initStudy();
  if (/MicroMessenger|\bQQ\/|Weibo/i.test(navigator.userAgent)) {
    $('#browser-help').hidden = false;
    $('.browser-tip').hidden = false;
  }
  $('#refresh').addEventListener('click', refreshVersion);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && Date.now() - checkedAt > 300000) refreshVersion();
  });
  refreshVersion();
})();
