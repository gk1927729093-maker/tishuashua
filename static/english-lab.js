import { $,actions,api,ask,btn,dismiss,empty,esc,field,header,icon,input,pages,readJson,saveJson,sheet,state,toast,top,types } from './kit.js';
import { checkWords,evidence,sentences,wordPattern } from './english-core.js';

const key=id=>'practice_english_'+id;
const read=id=>readJson(key(id),{words:[],marks:{}});
function update(id,change){
  const data=read(id);
  change(data);
  if(!saveJson(key(id),data)){toast('本机空间不足，未能保存','error');return false}
  window.dispatchEvent(new Event('tsswordbook'));
  return true;
}
const wordKey=s=>s.toLowerCase().replaceAll('’',"'");
function editWord(bank,text,context,id){
  const name=wordKey(text),saved=read(bank).words.find(w=>w.name===name);
  const ctx=sheet(saved?'我的生词':'加入生词本',`<div class="eng-word">
    <strong>${esc(text)}</strong><p>${esc(saved?.context||context)}</p>
    ${field('释义或助记（选填）',input('wordNote',saved?.note||'','写下自己的理解','maxlength="200"'))}
    ${saved?btn('engRemoveWord','移除生词','delete','plain mini'):''}</div>`,
    {footer:btn('dismiss','取消','','subtle')+btn('engSaveWord',saved?'保存':'加入生词本','check')});
  ctx.save=()=>{
    if(update(bank,data=>{
      const note=$('#wordNote',ctx.el).value.trim();
      const item=data.words.find(w=>w.name===name);
      if(item)item.note=note;
      else data.words.unshift({name,context,note,id,known:false});
    })){dismiss();toast(saved?'已保存':'已加入生词本')}
  };
  ctx.remove=async()=>{
    if(!await ask('移除这个生词？','本机生词本中的释义和例句也将移除。','移除',true)||top()!==ctx)return;
    if(update(bank,data=>{data.words=data.words.filter(w=>w.name!==name)}))dismiss();
  };
}
function wordbook(bank){
  const ctx=sheet('本题库生词',`<div class="eng-list"><p>生词和笔记仅保存在本机当前学习空间。</p>
    ${input('wordSearch','','搜索单词或释义','type="search" aria-label="搜索生词"')}
    <div class="eng-words"></div></div>`,{cls:'eng-panel'});
  const search=$('#wordSearch',ctx.el),list=$('.eng-words',ctx.el);
  let limit=30;
  const render=()=>{
    const term=wordKey(search.value.trim());
    const words=read(bank).words.filter(w=>!term||w.name.includes(term)||wordKey(w.note).includes(term)).sort((a,b)=>Number(a.known)-Number(b.known));
    list.innerHTML=words.slice(0,limit).map((w,i)=>`<article><button data-act="engEdit" data-i="${i}"><strong>${esc(w.name)}</strong>
      <small>${esc(w.note||'点此添加释义')}</small></button>
      <div>${btn('engWordTest','听写','','soft mini',`data-i="${i}"`)}
      ${btn('engKnown',w.known?'已掌握':'标为掌握','','plain mini',`data-i="${i}" aria-pressed="${w.known}"`)}</div>
      <p>${esc(w.context)}</p></article>`).join('')+(limit<words.length?btn('engMore','更多生词','down','plain full'):'')||
      empty('bookmark',term?'没有匹配的生词':'还没有生词','点按精听原句中的单词就能收藏。');
    ctx.word=i=>words[i];
  };
  ctx.perform=(act,i)=>{
    const w=ctx.word(i);
    if(act==='engMore'){limit+=30;render();return}
    if(!w)return;
    if(act==='engEdit')return editWord(bank,w.name,w.context,w.id);
    if(act==='engWordTest')return lab(bank,{id:w.id,stem:'',passage:w.name},true);
    update(bank,data=>{const item=data.words.find(row=>row.name===w.name);if(item)item.known=!item.known});
  };
  search.oninput=render;
  window.addEventListener('tsswordbook',render);
  ctx.done.then(()=>window.removeEventListener('tsswordbook',render));render();
}
function sentenceHtml(line,known){
  let at=0,result='';
  for(const m of line.matchAll(wordPattern)){
    result+=esc(line.slice(at,m.index))+`<button type="button" class="eng-token${known.has(wordKey(m[0]))?' saved':''}" data-act="engSelect">${esc(m[0])}</button>`;
    at=m.index+m[0].length;
  }
  return result+esc(line.slice(at));
}
function diff(expected,value){
  const result=checkWords(expected,value);
  const edits=(result.edits||[]).map(([label,word,wrote])=>`<span>${wrote?'你写了 '+esc(wrote)+'，':''}${label} ${esc(word)}</span>`).join('');
  const title=result.unsupported?'这段没有可核对的英文或数字':result.ok?'听写正确':result.long?'请对照原句检查':'有 '+result.edits.length+' 处需要核对';
  return `<div class="eng-diff ${result.ok?'ok':''}"><b>${title}</b>${edits}<p>${esc(expected)}</p></div>`;
}
function clipPlayer(root,stop){
  const file=$('.eng-file',root),audio=$('audio',root),panel=$('.eng-clip',root);
  let url='',playing=false,index=0,frame=0;
  const ranges=new Map();
  const interval=()=>ranges.get(index)||[0,audio.duration||0];
  const paint=()=>{
    const range=interval();
    for(const [i,field] of ['.clip-begin','.clip-end'].entries())$(field,panel).value=range[i].toFixed(2);
  };
  const valid=()=>url&&Number.isFinite(audio.duration)&&audio.duration>0;
  function pause(){playing=false;cancelAnimationFrame(frame);if(!audio.paused)audio.pause()}
  function guard(){
    if(!playing)return;
    if(audio.currentTime>=interval()[1]||audio.ended){pause();return}
    frame=requestAnimationFrame(guard);
  }
  function clear(){
    pause();ranges.clear();audio.removeAttribute('src');audio.load();
    if(url)URL.revokeObjectURL(url);url='';panel.hidden=true;
  }
  file.onchange=()=>{
    const f=file.files[0];if(!f)return;
    stop();clear();
    url=URL.createObjectURL(f);audio.src=url;
    $('.eng-file-name',root).textContent=f.name;file.value='';
  };
  audio.onloadedmetadata=()=>{if(valid()){panel.hidden=false;paint()}};
  audio.onerror=()=>{if(url){clear();toast('录音无法播放，请选择手机支持的音频文件')}};
  const change=()=>{
    const a=$('.clip-begin',panel).valueAsNumber,b=$('.clip-end',panel).valueAsNumber;
    if(!(a>=0&&b>a&&b<=audio.duration+0.01)){toast('请检查起止秒数');paint();return}
    ranges.set(index,[a,b]);pause();
  };
  for(const el of panel.querySelectorAll('input'))el.onchange=change;
  return {
    pick(){file.click()},pause,clear,
    index(i){pause();index=i;paint()},
    mark(i){$(i?'.clip-end':'.clip-begin',panel).value=audio.currentTime.toFixed(2);change()},
    async play(){
      stop();
      if(!valid())return toast('请先选择本机录音');
      audio.currentTime=interval()[0];playing=true;guard();
      try{await audio.play()}catch{if(playing){pause();toast('请重新选择可用的录音')}}
    }
  };
}
const clipHtml=`<details class="eng-source"><summary>使用本机录音</summary>
  <p>可为每句标记起止秒数，反复听这段录音。音频不会上传，关闭面板后释放。</p>
  <input class="eng-file" type="file" accept="audio/*" hidden>
  ${btn('engPick','选择录音','folder','soft mini')}<small class="eng-file-name"></small>
  <div class="eng-clip" hidden><audio controls preload="metadata"></audio>
    <div class="form-pair">${field('起点（秒）','<input type="number" class="control clip-begin" min="0" step="0.01" inputmode="decimal">')}
      ${field('终点（秒）','<input type="number" class="control clip-end" min="0" step="0.01" inputmode="decimal">')}</div>
    <div class="between">${btn('engBegin','标为起点','','plain mini')}${btn('engEnd','标为终点','','plain mini')}</div>
    ${btn('engReplay','播放片段','play','soft full')}</div></details>`;
function lab(bank,q,word=false){
  const lines=sentences(q.passage||q.stem||'');
  if(!lines.length)return toast('这道题还没有可用的原文');
  const match=!word&&q.passage?evidence(q,lines):null;
  const mark=read(bank).marks[q.id];
  const marked=mark&&lines[mark.index]===mark.line?mark.index:-1;
  let index=marked>=0?marked:match?.i??0,writing=word,active=false;
  const drafts=new Map(),checks=new Map();
  const ctx=sheet(word?'生词听写':'原文与精听',`<div class="eng-lab">
    <div class="eng-stage"></div>${clipHtml}
    ${word?'':'<div class="eng-source-list"></div>'}
    </div>`,{cls:'eng-panel',footer:word?btn('dismiss','完成','','primary full'):`
      ${btn('engPrev','上一句','','subtle')}${btn('engPlay','朗读本句','play','primary')}${btn('engNext','下一句','','subtle')}`});
  const root=$('.eng-lab',ctx.el),stage=$('.eng-stage',root);
  const clip=clipPlayer(root,stop);
  function saved(){const m=read(bank).marks[q.id];return m&&m.index===index&&m.line===lines[index]}
  function setSpeech(on){
    active=on;
    const button=$('[data-act=engPlay]',ctx.el);
    if(!button)return;
    button.setAttribute('aria-pressed',on);
    $('span',button).textContent=on?'停止':word?'朗读单词':'朗读本句';
  }
  function stop(){
    if(active)try{window.TssUI?.stopStudySpeech()}catch{}
    setSpeech(false);clip.pause();
  }
  function play(){
    if(active)return stop();
    if(top()!==ctx||document.hidden)return;
    clip.pause();
    try{
      if(window.TssUI?.studySpeechAvailable()&&window.TssUI.speakStudy(lines[index])!==false){
        setSpeech(true);return;
      }
    }catch{}
    $('.eng-source',root).open=true;
    toast('未找到系统离线语音，可选择本机录音练习');
  }
  function draw(){
    const line=lines[index],known=new Set(read(bank).words.map(w=>w.name));
    const source=saved()?'你标记的证据句':match?.i===index?match.quoted?'题库解析直接引用':'可能的证据句 · 匹配 '+match.matches.slice(0,4).join('、'):
      match?'参考定位在第 '+(match.i+1)+' 句':q.passage?'没有明确匹配，可手动标记原句':'本题未附独立原文，使用题干练习';
    stage.innerHTML=`<div class="eng-nav"><b>${word?'听写一个单词':'第 '+(index+1)+' / '+lines.length+' 句'}</b>
      ${word?btn('engPlay','朗读单词','play','soft mini'):btn('engMode',writing?'查看原句':'听写本句','edit','soft mini')}</div>
      ${writing?`<p class="eng-muted">${word?'听单词，写出拼写。':'朗读本句或选择下方录音后，写下听到的内容。'}核对时忽略大小写和句末标点。</p>
      <textarea id="engDraft" maxlength="5000" spellcheck="false" autocapitalize="off" autocomplete="off" autocorrect="off" rows="${word?2:4}" aria-label="听写内容" class="control" placeholder="写在这里">${esc(drafts.get(index)||'')}</textarea>
      <div class="eng-check">${checks.get(index)||''}</div><div class="between">
      ${btn('engReset','重写','','plain mini')}${btn('engCheck','核对听写','check','soft mini')}</div>`:
      `<p class="eng-hint">${esc(source)}</p>
        <div class="eng-line" lang="en">${sentenceHtml(line,known)}</div>
        <small>轻点单词加入生词本，高亮词已收藏。</small>
        <div class="eng-nav">${q.passage?btn('engMark',saved()?'取消标记':'标为证据句','bookmark','plain mini'):''}
        ${btn('engBook','生词本','list','plain mini',`data-bank="${bank}"`)}</div>
        ${q.passage?`<details><summary>查看题干</summary><p>${esc(q.stem)}</p></details>`:''}`}`;
    const box=$('#engDraft',root);
    if(box)box.oninput=()=>{drafts.set(index,box.value);checks.delete(index);$('.eng-check',root).textContent=''};
    if(!word){
      $('[data-act=engPrev]',ctx.el).disabled=index===0;
      $('[data-act=engNext]',ctx.el).disabled=index===lines.length-1;
      const current=$('.eng-source-list',root);
      current.hidden=writing;
      if(writing)current.replaceChildren();
      else{
        const start=Math.max(0,index-12),end=Math.min(lines.length,index+13);
        current.innerHTML=`<div class="between"><h3>原文</h3>
          ${match&&match.i!==index?btn('engJump','回到定位句','target','plain mini',`data-i="${match.i}"`):''}</div>
          <label class="eng-nav"><span>跳到第几句</span>${input('engJumpNo',index+1,'',`type="number" min="1" max="${lines.length}" inputmode="numeric"`)}
          ${btn('engGo','跳转','','plain mini')}</label>`+lines.slice(start,end).map((text,i)=>
          `<button type="button" data-act="engJump" data-i="${i+start}" aria-current="${index===i+start}"><span>${i+start+1}</span>${esc(text)}</button>`).join('');
      }
    }
    setSpeech(active);
  }
  function jump(i){
    if(!Number.isInteger(i)||i<0||i>=lines.length)return toast('没有这一句');
    stop();index=i;clip.index(i);draw();$('.sheet-body',ctx.el).scrollTop=0;
  }
  function refreshWords(){
    const known=new Set(read(bank).words.map(w=>w.name));
    if(!writing&&root.isConnected)for(const el of root.querySelectorAll('.eng-token'))el.classList.toggle('saved',known.has(wordKey(el.textContent)));
  }
  ctx.events={stop,
    engNext:()=>jump(index+1),engPrev:()=>jump(index-1),engJump:el=>jump(+el.dataset.i),engGo:()=>jump(+$('#engJumpNo',root).value-1),
    engMode:()=>{stop();writing=!writing;draw()},engPlay:play,
    engMark:()=>{
      const on=saved();
      if(update(bank,data=>{if(on)delete data.marks[q.id];else data.marks[q.id]={index,line:lines[index]}}))draw();
    },
    engSelect:el=>{stop();editWord(bank,el.textContent,lines[index],q.id)},
    engReset:()=>{drafts.delete(index);checks.delete(index);draw();$('#engDraft',root).focus()},
    engCheck:()=>{
      const text=$('#engDraft',root).value.trim();
      if(!text)return toast('先写下听到的内容');
      const html=diff(lines[index],text);
      checks.set(index,html);$('.eng-check',root).innerHTML=html;
    },
    engPick:()=>clip.pick(),engReplay:()=>clip.play(),engBegin:()=>clip.mark(0),engEnd:()=>clip.mark(1)
  };
  const ended=()=>setSpeech(false);
  const events=[['tssspeechend',ended],['tsswordbook',refreshWords],['tsbeforelock',stop],['tssmandatory',stop],
    ['pagehide',stop],['tssforeground',e=>{if(!e.detail)stop()}]];
  for(const [e,fn] of events)window.addEventListener(e,fn);
  document.addEventListener('visibilitychange',stop);
  ctx.done.then(()=>{
    stop();clip.clear();
    for(const [e,fn] of events)window.removeEventListener(e,fn);
    document.removeEventListener('visibilitychange',stop);
  });
  draw();
}
async function englishlab(raw){
  const id=+raw,epoch=state.epoch;
  const [{banks},data]=await Promise.all([api('banks'),api('banks/'+id+'/revision')]);
  if(state.epoch!==epoch)return;
  const rows=data.items.filter(q=>q.passage||['listening','reading','translation','cloze','word_bank'].includes(q.kind)&&/[A-Za-z]{2,}/.test(q.stem));
  const head=header('英语专项',banks.find(b=>b.id===id)?.name,'','bank/'+id);
  const html=head+`<div class="rev-page eng-index">
    <div class="surface rev-head"><div class="between"><h2>逐句精听</h2>${btn('engBook','生词本','bookmark','soft mini',`data-bank="${id}"`)}</div>
      <p>在原文里找证据、记单词、听写。仅使用本机离线朗读或你选择的录音。</p>
      ${input('engSearch','','搜索题干或章节','type="search" aria-label="搜索英语题目"')}</div>
      <div class="eng-results"></div></div>`;
  return {html,mount(view){
    const root=$('.eng-index',view),search=$('#engSearch',root),box=$('.eng-results',root);
    let limit=20;
    function render(){
      const term=search.value.trim().toLowerCase(),marks=read(id).marks;
      const filtered=rows.filter(r=>!term||(r.stem+' '+r.chapter).toLowerCase().includes(term));
      box.innerHTML=filtered.slice(0,limit).map(r=>`<button class="surface topic-card" data-act="engOpen" data-id="${r.id}" data-bank="${id}">
        <div class="between"><span>${esc(types[r.kind])} · ${esc(r.chapter||'未分章')}</span>${icon('next',16)}</div>
        <h3>${esc(r.stem||'打开原文')}</h3><small>${marks[r.id]?'已标记原句':r.passage?'从原文定位':'从题干练习'}</small></button>`).join('')+
        (limit<filtered.length?btn('engNextPage','展开更多','down','plain full'):'')||empty('text',term?'没有匹配的题目':'暂无英语原文','可导入带英文原文的阅读、听力或完形题。');
    }
    root.more=()=>{limit+=20;render()};search.oninput=()=>{limit=20;render()};render();
    window.addEventListener('tsswordbook',render);
    return ()=>window.removeEventListener('tsswordbook',render);
  }};
}
pages({englishlab});
actions({
  engOpen:async el=>{
    const bank=+el.dataset.bank,epoch=state.epoch;
    const {questions}=await api('practice/start',{bank_id:bank,mode:'memorize',question_ids:[+el.dataset.id]});
    if(!el.isConnected||epoch!==state.epoch)return;
    if(!questions.length)return toast('题目已变化，请重新打开');
    lab(bank,questions[0]);
  },
  engNextPage:el=>el.closest('.eng-index').more(),
  engBook:el=>{top()?.events?.stop?.();wordbook(+el.dataset.bank)},
  engSaveWord:()=>top().save(),engRemoveWord:()=>top().remove(),
  studyEnglish:()=>{
    const s=state.session,q=s?.questions[s.index];
    if(!q||s.exam||!q.passage)return;
    clearTimeout(s.nextTimer);
    const result=s.results[q.id];
    lab(q.bank_id||s.bank,{...q,answer:result?.correct_answer||q.answer,explanation:result?.explanation||q.explanation});
  }
});
for(const act of ['engEdit','engKnown','engMore','engWordTest'])actions({[act]:el=>top().perform(act,+el.dataset.i)});
for(const act of ['engNext','engPrev','engJump','engGo','engMode','engPlay','engMark','engSelect','engReset','engCheck','engPick','engReplay','engBegin','engEnd']){
  actions({[act]:el=>top().events[act](el)});
}
