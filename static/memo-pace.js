import { $, $$, actions, api, btn, dismiss, icon, pref, readJson, saveJson, sheet, state, toast, top } from './kit.js';

const storeKey='practice_memo_pace';
const valid=n=>Number.isInteger(n)&&n>=1&&n<=3600;
const presets=[5,10,15,30,60];
// 句子按汉字和英文单词估算阅读量。建议只填入输入框，经确认才取代当前设置。
export function suggestedTime(q,speed,recall){
  const text=[q.passage,q.stem,...q.options.map(o=>o.text)].join(' ');
  const words=(text.match(/[a-z0-9]+/gi)||[]).length;
  const chars=text.replace(/[\s\x00-\x7f]/g,'').length;
  const reading=Math.max(5,2+chars/6+words/3);
  const estimate=speed?Math.max(reading*.8,(reading+speed)/2):reading;
  return Math.min(3600,Math.ceil(estimate*(recall?1.5:1)));
}
function preference(){
  const saved=readJson(storeKey);
  return {
    enabled:saved?.enabled===true,
    seconds:valid(saved?.seconds)?saved.seconds:0,
    special:saved?.special&&typeof saved.special==='object'&&!Array.isArray(saved.special)?saved.special:{}
  };
}

// 每次只安排一个唤醒。用单调时钟计可见的阅读时间，不按定时器触发次数扣秒。
export function mountMemoPace(s,{advance,reveal,restart,selected,announce}){
  const owner=state.profile,config=preference();
  const current=()=>state.session===s&&state.profile===owner&&state.route==='practice'&&
    !s.exam&&!s.finished&&s.opts?.mode==='memorize';
  const id=()=>s.questions[s.index].id;
  const custom=()=>valid(config.special[id()])?config.special[id()]:0;
  let position=-1,duration=0,left=0,started=null,handle,peeked=false,finished=false,paused=false;
  let pageAway=false,appAway=false,held=false,locked=false,bar=null,lastLabel='';
  const listeners=[],speeds=new Map();
  function listen(target,type,fn){
    target.addEventListener(type,fn,true);
    listeners.push(()=>target.removeEventListener(type,fn,true));
  }
  function stop(){
    clearTimeout(handle);
    if(started!==null)left=Math.max(0,left-(performance.now()-started));
    started=null;
  }
  function update(){
    if(!bar)return;
    const run=duration>0&&!paused&&!finished;
    const label=finished?'已到末题':!duration?'定时':Math.ceil(left/1000)+' 秒';
    const key=label+run;
    if(lastLabel===key)return;
    lastLabel=key;
    const edit=$('[data-act=memoPace]',bar),toggle=$('[data-act=toggleMemoPace]',bar);
    $('#memoCountdown',bar).textContent=label;
    edit.setAttribute('aria-label',duration?'定时背题，'+label+'，点按调整':'定时背题');
    bar.classList.toggle('running',run);
    bar.classList.toggle('active',duration>0);
    toggle.hidden=!duration;
    const extra=$('[data-act=memoExtra]');
    if(extra)extra.hidden=!duration||finished;
    toggle.setAttribute('aria-pressed',String(run));
    toggle.setAttribute('aria-label',finished?'重新计时':run?'暂停自动切题':'继续自动切题');
    if(duration)$('.pace-fill',bar).style.strokeDashoffset=String(100*(1-left/duration));
  }
  function resume(){
    stop();
    if(!current()||locked||!duration||finished||paused||pageAway||appAway||document.hidden||top()||held||selected()){
      update();return;
    }
    // 手动切过答案的题按用户选择显示，不在同一道题上反复揭晓。
    if(!peeked&&left<=duration/3){
      peeked=true;
      if(s.conceal){
        // 主线程遇到长任务时仍留出读答案的时间，不连续跳过几道题。
        left=Math.max(left,Math.min(800,duration/3));
        reveal();resume();
        return;
      }
    }
    if(left<=0){
      if(s.index+1<s.questions.length&&advance())return;
      finished=true;update();
      announce('已到最后一题，定时已停止。');
      return;
    }
    update();
    const nextSecond=left%1000||1000;
    const untilPeek=peeked?Infinity:left-duration/3;
    started=performance.now();
    handle=setTimeout(resume,Math.max(1,Math.ceil(Math.min(nextSecond,untilPeek))));
  }
  function reset(){
    stop();
    position=s.index;
    duration=left=config.enabled?(custom()||config.seconds)*1000:0;
    peeked=!s.conceal;
    finished=false;lastLabel='';
    resume();
  }
  function painted(){
    bar=$('.memo-tools');
    lastLabel='';
    if(position!==s.index)reset();
    else update();
  }
  function toggle(){
    if(!current()||!duration||top())return;
    if(finished){paused=false;restart();reset();return;}
    paused=!paused;
    resume();
    announce(paused?'已暂停自动切题':'已继续自动切题');
  }
  function extend(){
    if(!current()||top()||!duration||finished)return;
    if(duration>3595000)return toast('本题最多计时 3600 秒');
    stop();duration+=5000;left+=5000;
    resume();
    announce('本题增加 5 秒，剩余 '+Math.ceil(left/1000)+' 秒');
  }
  function configure(){
    if(!current()||top())return;
    const q=s.questions[s.index],bank=q.bank_id;
    if(!speeds.has(bank))speeds.set(bank,api('season/today?bank_id='+bank).then(d=>d.seconds).catch(()=>null));
    showSettings(config,custom(),s.index,q,speeds.get(bank),choice=>{
      if(!current())return;
      if(choice===null)config.enabled=false;
      else{
        if(choice.only)config.special[id()]=choice.seconds;
        else{
          config.seconds=choice.seconds;
          delete config.special[id()];
        }
        config.enabled=true;
      }
      if(!saveJson(storeKey,config))toast('本机空间不足，设置仅在本轮生效','error');
      paused=false;
      reset();
    });
  }
  function hide(){pageAway=true;held=false;stop();}
  function show(){pageAway=false;resume();}
  function press(e){
    if(e.isPrimary&&duration&&!top()&&e.target.closest?.('#study')){held=true;stop();}
  }
  function release(){if(held){held=false;resume();}}
  listen(document,'visibilitychange',()=>{if(document.hidden)held=false;resume();});
  listen(window,'pagehide',hide);listen(window,'pageshow',show);
  listen(window,'tssforeground',e=>{
    appAway=!e.detail;
    if(appAway)held=false;
    resume();
  });
  listen(window,'tsbeforelock',()=>{locked=true;stop();});
  listen(window,'tsssheet',resume);
  listen(document,'pointerdown',press);
  listen(document,'pointerup',release);
  listen(document,'pointercancel',release);
  listen(document,'selectionchange',resume);
  return {
    painted,toggle,configure,reset,extend,
    manualReveal(){peeked=true;},
    destroy(){locked=true;stop();for(const remove of listeners)remove();}
  };
}

export function memoPaceTools(){
  return `<section class="memo-tools" aria-label="定时背题">
    <button type="button" data-act="memoPace" aria-label="定时背题" aria-haspopup="dialog">
      ${icon('timer',18)}
      <svg class="pace-dial" viewBox="0 0 24 24" aria-hidden="true">
        <circle cx="12" cy="12" r="9.5"/><circle class="pace-fill" pathLength="100" cx="12" cy="12" r="9.5"/>
      </svg><strong id="memoCountdown">定时</strong>
    </button>
    <button type="button" data-act="toggleMemoPace" aria-label="暂停自动切题" aria-pressed="false" hidden>${icon('pause',18)}${icon('play',17)}</button>
  </section>`;
}
actions({
  memoPace:()=>state.session?.pace?.configure(),
  memoExtra:el=>{if(el.isConnected)state.session?.pace?.extend();},
  toggleMemoPace:()=>state.session?.pace?.toggle()
});

// 面板仅编辑副本。确认之前，返回、下拉和触碰遮罩都不会改动原来的节奏。
function showSettings(config,special,index,q,speed,apply){
  const onlyThis=config.enabled&&!!special;
  const initial=onlyThis?special:config.seconds||10;
  const context=sheet('定时背题',`
    <p class="pace-intro">到时间自动切到下一题，末题停留。</p>
    <div class="pace-number">
      <button type="button" data-step="-1" aria-label="减少一秒">−</button>
      <label><input type="text" id="memoSeconds" inputmode="numeric" enterkeyhint="done" autocomplete="off" aria-label="每题秒数" aria-describedby="memoPaceHint" value="${initial}">秒</label>
      <button type="button" data-step="1" aria-label="增加一秒">+</button>
    </div>
    <div class="pace-presets" role="group" aria-label="常用时长">
     ${presets.map(n=>`<button type="button" data-seconds="${n}">${n} 秒</button>`).join('')}
    </div>
    <button class="pace-suggestion" type="button" id="memoSuggested"><span>按本题长度估算</span><b></b></button>
    <label class="pace-scope">
      <input type="checkbox" id="memoOnlyThis" ${onlyThis?'checked':''}>
      <span>仅本题使用<span>第 ${index+1} 题</span></span>
      <i aria-hidden="true"></i>
    </label>
    <p id="memoPaceHint" role="status"></p>`,
    {cls:'memo-pace-sheet',footer:(config.enabled?btn('stopMemoPace','关闭定时','','subtle'):'')+btn('saveMemoPace',config.enabled?'保存并计时':'开始计时')});
  const el=context.el,input=$('#memoSeconds',el),only=$('#memoOnlyThis',el);
  const choices=$$('[data-seconds]',el),steps=$$('[data-step]',el);
  const hint=$('#memoPaceHint',el),commit=$('[data-act=saveMemoPace]',el),off=$('[data-act=stopMemoPace]',el);
  const seconds=()=>{
    const raw=input.value.trim().normalize('NFKC');
    return /^\d{1,4}$/.test(raw)?Number(raw):0;
  };
  function render(){
    const n=seconds(),ok=valid(n);
    input.setAttribute('aria-invalid',String(!ok));
    commit.disabled=!ok;
    steps[0].disabled=!ok||n===1;steps[1].disabled=!ok||n===3600;
    for(const item of choices)item.setAttribute('aria-pressed',String(Number(item.dataset.seconds)===n));
    const after=config.seconds?'其余题默认 '+config.seconds+' 秒。':'其余题默认手动切换。';
    const schedule=pref('recallFirst')==='yes'?'最后三分之一的时间显示答案。':'记笔记或切到后台会暂停。';
    hint.classList.toggle('invalid',!ok);
    hint.textContent=!ok?'请输入 1 至 3600 之间的整数秒。':(only.checked?after:'设为默认时长，保留其他题的单独设置。')+schedule;
  }
  function set(n){input.value=String(n);render();}
  const suggest=$('#memoSuggested',el);
  function recommend(seconds){
    if(!el.isConnected)return;
    const n=suggestedTime(q,seconds,pref('recallFirst')==='yes');
    $('b',suggest).textContent='建议 '+n+' 秒';
    if(seconds)$('span',suggest).textContent=`结合题长和近期每题 ${seconds} 秒`;
    suggest.onclick=()=>set(n);
  }
  recommend(null);speed.then(recommend);
  input.oninput=render;
  input.onfocus=()=>input.select();
  input.onkeydown=e=>{if(e.key==='Enter'&&!e.isComposing){e.preventDefault();commit.click();}};
  for(const item of choices)item.onclick=()=>set(Number(item.dataset.seconds));
  for(const item of steps)item.onclick=()=>set(seconds()+Number(item.dataset.step));
  only.onchange=()=>{
    if(!only.checked&&onlyThis&&config.seconds)set(config.seconds);
    else render();
  };
  function finish(choice){
    if(context!==top())return;
    apply(choice);dismiss();
  }
  commit.onclick=()=>{const n=seconds();if(valid(n))finish({only:only.checked,seconds:n});};
  if(off)off.onclick=()=>finish(null);
  render();
}
