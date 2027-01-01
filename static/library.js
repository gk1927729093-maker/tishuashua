import {timeSummary} from './study-time.js';
import {revisionTools} from './revision.js';
import { mountAnalysis } from './coach.js';
import { $, $$, esc, icon, btn, iconBtn, header, section, link, metric, meter, tag, empty, searchBox, chips, opts, field, input, area, select, row, sheet, top, ask, dismiss, clearSheets, toast, api, actions, pages, state, go, refresh, pref, save, readJson, goal, today, types, formatAnswer, percent, time, prettyTime, number, mark, fail } from './kit.js';
import {seasonEntry,studyTools} from './season.js';
import {flagButton,historyButton,labButton,mountMedia} from './review.js';
import { glassIcon } from './art.js';
import {bankNotice} from './bank-updates.js';
import { animate } from './motion.js';
import {unpack,passageView} from './english.js';
import { practiceProgress, noteDraft, saveNoteDraft, clearNoteDraft } from './study.js';
import {reasonFilter,reasonMask,reasonPicker,wrongPath} from './reasons.js';

const importButton=()=>btn('goto','导入','add','glass-btn','data-to="import"');
const tones=['blue','purple','green','orange','rose'];
function book(b){
  const color=tones.includes(b.color)?b.color:tones[(b.id-1)%tones.length]||'blue';
  return `<span class="book ${color}" aria-hidden="true"><i></i>${icon('bookmark',14,true)}</span>`;
}
function continueButton(b,done,home=false){
  const paused=practiceProgress(b.id);
  const part=paused?.label?.match(/^分段练习 · (第 \d+ 组)$/);
  const title=paused?(part?'继续'+part[1]:'继续练习')+' · 第 '+(paused.index+1)+' 题':done?'继续练习':'开始练习';
  return btn(paused?'resumePractice':'start',title,'play',home?'primary full start-btn':'primary',`data-bank="${b.id}" data-mode="order" data-brief="${paused||done?'继续':'开始'}"`);
}
function bankLine(b,feature=false){
  return `<article class="surface bank-tile ${feature?'featured':''}">
    <button class="bank-line" data-act="goto" data-to="bank/${b.id}">${book(b)}<span class="bank-text">
    <strong>${esc(b.source==='demo'?b.name.replace(/（示例）$/,''):b.name)}</strong><small>${b.source==='demo'?'示例 · ':b.source==='plaza'?'广场 · ':''}${number(b.question_count)} 题<span class="sep"></span>已做 ${number(b.done_count)} 题${b.wrong_active?`<span class="wrong-meta"><span class="sep"></span>${b.wrong_active} 道错题</span>`:''}</small></span>${icon('next',18)}</button>
    ${feature?continueButton(b,b.done_count,true):
      `<div class="bank-progress">${meter(b.progress)}<span>${percent(b.progress)}</span></div>`}
  </article>`;
}
function quick(bid){
  return `<section class="quick-row" aria-label="练习方式">${[
    ['order','顺序练习','blue'],['random','随机练习','purple'],['memorize','背题模式','pink'],['wrong','错题重练','orange'],['exam','模拟考试','green']
  ].map(([name,label,tone])=>`<button data-act="quick" data-mode="${name}" data-bank="${bid}" class="quick-item">${glassIcon(name,tone)}<span>${label}</span></button>`).join('')}</section>`;
}
function activeExam(e){
  return `<button data-act="goto" data-to="exam/${e.id}" class="resume surface"><span class="badge green">${icon('timer',24)}</span><span class="row-text"><strong>${e.remaining_sec?'继续考试':'查看到时试卷'} · ${esc(e.bank_name)}</strong><small>已答 ${e.answered} / ${e.total} 题 · ${e.remaining_sec?'剩余 '+time(e.remaining_sec):'考试时间已到'}</small></span>${icon('next',18)}</button>`;
}
function weakness(items){
  if(!items?.length)return '';
  return section('薄弱知识点','<span class="muted">点击专练</span>')+`<div class="surface weakness">${items.map(k=>`<button data-act="start" data-mode="random" data-count="10" data-bank="0" data-knowledge="${esc(k.name)}"><span>${esc(k.name)}</span>${meter(k.accuracy)}<small>${k.accuracy}%</small>${icon('next',14)}</button>`).join('')}</div>`;
}
function miniWeek(st){
  return `<div class="weekstrip">${st.last7.map(({date,count},i)=>`<div class="day ${i===6?'today':''} ${count?'trained':''}" title="${date} · ${count} 次练习"><span>${i===6?'今天':'周'+'日一二三四五六'[new Date(date+'T12:00:00').getDay()]}</span><b>${count?icon('check',17):Number(date.slice(-2))}</b></div>`).join('')}</div>`;
}
function daily(s){
  const total=goal(),count=s.today_count,pct=count/total*100;
  return `<section class="kpi-card surface" aria-label="今天的学习进度">
    <div class="kpi-main">
      <button class="kpi-target ${pct>=100?'reached':''}" data-act="goal" aria-label="设置每日目标，当前 ${total} 题">
        <span class="kpi-title">${pct>=100?'今日已达标':'今日练习'} ${icon('next',15)}</span>
        <span class="kpi-count ${count>999?'compact':''}"><b>${number(count)}</b><span>/ ${number(total)} 题</span></span>
        ${meter(pct,'today-meter')}
      </button>
      <img class="orbit" src="/static/orbit.webp" alt="" width="176" height="176" fetchpriority="high">
    </div>
    <div class="kpi-footer">
      <button data-act="goto" data-to="stats">${metric(count?percent(s.today_accuracy):'—','正确率')}</button>
      <button data-act="goto" data-to="stats">${metric(s.streak_days,'连续学习','天')}</button>
      <button data-act="goto" data-to="wrong/due">${metric(s.due_review,'待复习','题')}</button>
    </div>
  </section>`;
}
const noBank = ()=>empty('banks','开始你的第一次练习','导入已有题目，也可以自己创建题库。',btn('goto','导入题库','add','primary','data-to="import"')+btn('newBank','新建题库','','subtle'));
async function home(){
  const first=window.tssHome;delete window.tssHome;
  const [st,{banks},{ongoing=[]}]=(first&&await first)||await Promise.all([api('stats'),api('banks'),api('exams?limit=0&ongoing_limit=1')]);
  const current=banks.find(b=>b.id===Number(pref('bank'))&&b.question_count)||banks.find(b=>b.question_count);
  const recent=banks.filter(b=>b.id!==current?.id).slice(0,2);
  const exam=ongoing[0],last=readJson('practice')?.current;
  // 考试仍在计时，其次优先接着上一次实际练习。普通练习和背题保留各自的入口。
  const cross=!exam&&current&&String(last)==='0'&&practiceProgress(0);
  const memo=!exam&&current&&last==='m'+current.id&&practiceProgress(last);
  const task=exam||cross?resumeTask(exam,cross):current?practiceTask(current,memo):noBank();
  const more=current&&!cross?crossBankProgress():'';
  const previous=current&&(exam||cross||memo&&practiceProgress(current.id))?practiceTask(current,null,true):'';
  const recentPanel=seasonEntry(banks,current?.id,exam?exam.bank_id:cross?0:current?.id)+
    (previous||more||recent.length?section('最近学习',link('全部题库','banks')):'')+
    previous+more+bankNotice()+recent.map(b=>bankLine(b)).join('');
  const html=header('题刷刷',today(),iconBtn('goto','search','搜索题目','data-to="search"')+importButton())+
    `<div class="home-grid"><div class="home-first">
       <div class="home-today surface">${daily(st)}${task}</div>
       <div id="notice-strip" hidden></div>${quick(current?.id||0)}</div>
    <div class="home-recent">${recentPanel}</div>
    <div class="home-insights"><div class="${st.total_count?'':'week-placeholder'}">${section('近 7 天',link('学习统计','stats'))}<div class="surface">${miniWeek(st)}</div></div>${weakness(st.weak_knowledge)}</div></div>`;
  return {html,mount:exam?.remaining_sec?view=>examTimer(view,exam.remaining_sec):undefined};
}

function practiceTask(b,memo,secondary=false){
  const paused=memo||practiceProgress(b.id),name=b.source==='demo'?b.name.replace(/（示例）$/,''):b.name;
  const source=b.source==='demo'?'示例 · ':b.source==='plaza'?'广场 · ':'';
  const progress=paused?`${esc(paused.label||'上次练习')} · <span>第 ${number(paused.index+1)} / ${number(paused.total)} 题</span>`:
    `${source}${number(b.question_count)} 题 · 已做 ${number(b.done_count)} 题${b.wrong_active?' · 错 '+number(b.wrong_active)+' 题':''}`;
  const mode=memo?'背题':'练习',label=(paused||b.done_count?'继续':'开始')+(secondary?'':mode);
  return `<article class="${secondary?'past-task surface':'home-task featured'}">
    <button class="bank-line" data-act="goto" data-to="bank/${b.id}">${book(b)}
      <span class="bank-text"><strong>${esc(name)}</strong><small>${progress}</small></span>${secondary?'':icon('next',17)}</button>
    ${btn(memo?'quick':paused?'resumePractice':'start',label,secondary?'':'play',secondary?'soft mini':'primary full start-btn',
       `data-bank="${b.id}" data-mode="${memo?'memorize':'order'}" aria-label="${label}，${esc(name)}"`)}
  </article>`;
}
function resumeTask(exam,cross){
  const label=exam?(exam.remaining_sec?'继续考试':'查看到时试卷'):'继续练习';
  const attr=exam?`data-act="goto" data-to="exam/${exam.id}"`:'data-act="resumePractice" data-bank="0"';
  const status=exam?`已答 ${number(exam.answered)} / ${number(exam.total)} 题 · <span data-remaining>${exam.remaining_sec?'剩余 '+time(exam.remaining_sec):'考试时间已到'}</span>`:
    `跨题库 · 第 ${number(cross.index+1)} / ${number(cross.total)} 题`;
  return `<button class="resume home-task featured" ${attr}>
    <span class="bank-line"><span class="badge ${exam?'green':'blue'}">${icon(exam?'timer':'history',22)}</span>
      <span class="bank-text"><strong>${esc(exam?exam.bank_name:cross.label||'跨题库练习')}</strong><small>${status}</small></span>
    </span>
    <span class="btn primary full start-btn">${icon('play',18)}<span>${label}</span></span>
  </button>`;
}
// 这里只更新提示。进入试卷时仍由考试服务确认剩余时间，不在首页自动交卷。
function examTimer(view,remaining){
  const status=$('[data-remaining]',view),cta=$('.featured .start-btn span',view);
  const deadline=Date.now()+remaining*1000;
  let timer;
  function update(){
    clearTimeout(timer);
    if(document.hidden)return;
    const left=Math.ceil((deadline-Date.now())/1000);
    status.textContent=left>0?'剩余 '+time(left):'考试时间已到';
    if(left>0)timer=setTimeout(update,1000);
    else cta.textContent='查看到时试卷';
  }
  update();
  document.addEventListener('visibilitychange',update);
  return ()=>{clearTimeout(timer);document.removeEventListener('visibilitychange',update);};
}
function crossBankProgress(onlyWrong=false){
  const r=practiceProgress(0);
  if(!r||(onlyWrong&&r.mode!=='wrong'&&r.label!=='错题回顾'))return '';
  const title=`继续${r.label||'练习'} · 第 ${r.index+1} / ${r.total} 题`;
  return `<button data-act="resumePractice" data-bank="0" class="${onlyWrong?'inline-notice':'resume surface'}"><span class="badge blue">${icon('history',20)}</span><span class="row-text"><strong>${esc(title)}</strong></span>${icon('next',18)}</button>`;
}
function changeGoal(){
  const g=goal();
  const ctx=sheet('每日练习目标',`<p class="body-copy">每天计划完成多少道题？</p>
    <div class="goal-input">${iconBtn('step','minus','减少 5 题','data-by="-5"')}<input id="daily" value="${g}" inputmode="numeric" type="number" min="1" max="9999" aria-label="每日题数">${iconBtn('step','add','增加 5 题','data-by="5"')}</div>
    ${chips('presetGoal',[10,20,30,50,100].map(n=>[n,n+' 题']),g)}`,{footer:btn('saveGoal','完成')});
  $('#daily',ctx.el).addEventListener('keydown',e=>{if(e.key==='Enter')storeGoal();});
}
function storeGoal(){
  const n=Number($('#daily').value);if(!Number.isInteger(n)||n<1||n>9999)return toast('请填写 1 到 9999 之间的整数');
  save('goal',n);dismiss();refresh();toast('每日目标已更新');
}
function editBank(b){
  const ctx=sheet(b?'编辑题库':'新建题库',field('名称',input('bankName',b?.name,'输入题库名称','maxlength="40"'))+
    field('说明',area('bankDesc',b?.description,'选填',3))+
    field('颜色',`<span class="color-options">${tones.map((c,i)=>`<button class="${c} ${c===(tones.includes(b?.color)?b.color:'blue')?'on':''}" aria-label="${['蓝色','紫色','绿色','橙色','粉色'][i]}" data-act="mark" data-value="${c}">${icon('check',17)}</button>`).join('')}</span>`),
    {footer:btn('storeBank',b?'保存':'创建题库','','primary',`data-id="${b?.id||''}"`)});
  $('#bankName',ctx.el).focus();
}
function librarySearch(id,hint,value,action){
  return `<div class="searchbox library-search">${icon('search',20)}
    <input type="search" id="${id}" value="${esc(value)}" aria-label="${hint}" placeholder="${hint}" autocomplete="off" enterkeyhint="search">
    <button type="button" class="clear-query" aria-label="清空搜索" ${value?'':'hidden'}>${icon('close',17)}</button>${action}</div>`;
}
function bindLibrarySearch(id,onInput,onEnter){
  const input=$(id),clear=$('.clear-query',input.parentElement);
  const change=()=>{clear.hidden=!input.value;onInput(input.value);};
  input.oninput=e=>{if(!e.isComposing)change();};
  input.oncompositionend=change;
  input.onkeydown=e=>{if(e.key==='Enter'&&!e.isComposing){e.preventDefault();onEnter();}};
  clear.onclick=()=>{input.value='';change();input.focus({preventScroll:true});};
}
const libraryKey=s=>s.normalize('NFKC').replace(/\s+/g,'').toLowerCase();
function shelfRow({bank:b,paused}){
  const count=b.question_count,done=b.done_count;
  const title=b.source==='demo'?b.name.replace(/（示例）$/,''):b.name;
  const from=b.source==='plaza'?'广场 · ':b.source==='demo'?'示例 · ':'';
  const label=!count?'导入':paused||done&&done<count?'继续':done?'再练':'开始';
  const action=!count?'goto':paused?'resumePractice':'start';
  const attrs=count?`data-bank="${b.id}" data-mode="order"`:`data-to="import/${b.id}"`;
  const desc=paused?`继续${paused.label||'练习'}，第 ${paused.index+1} 题`:label;
  const progress=done?`已练 ${number(done)} / ${number(count)} 题`:count?`${number(count)} 题`:'暂无题目';
  return `<article class="bank-tile shelf-row">
    <button class="bank-line" data-act="goto" data-to="bank/${b.id}">${book(b)}
      <span class="bank-text"><strong>${esc(title)}</strong>
        <small>${from}${progress}${b.wrong_active?`<span class="wrong-meta"> · 错 ${number(b.wrong_active)} 题</span>`:''}</small>
        ${done?`<span class="shelf-track" aria-hidden="true"><i style="width:${Math.min(100,100*done/count)}%"></i></span>`:''}
      </span>
    </button>
    ${btn(action,label,'',`shelf-go ${paused?'primary':'soft'}`,`${attrs} aria-label="${esc(desc+'，'+b.name)}"`)}
  </article>`;
}
let shelf,forwardSearch;
async function banksPage(){
  const {banks}=await api('banks');
  const owner=state.profile;
  if(!state.returning||shelf?.owner!==owner)shelf={owner,q:'',scope:'all'};
  const entries=banks.map(bank=>({bank,paused:bank.question_count&&practiceProgress(bank.id),
    key:libraryKey(bank.name+' '+(bank.description||''))}));
  const current=Number(pref('bank'));
  const recent=entries.findIndex(({bank,paused})=>bank.id===current&&paused);
  if(recent>0)entries.unshift(...entries.splice(recent,1));
  const groups=[['all','全部'],['active','进行中'],['wrong','有错题'],['new','未开始']];
  return {html:header('我的题库',`${banks.length} 个题库 · ${number(banks.reduce((sum,b)=>sum+b.question_count,0))} 道题`,iconBtn('newBank','add','新建题库')+btn('goto','导入','download','glass-btn','data-to="import"'))+
    `${bankNotice()}${librarySearch('libraryQuery','搜索题库名称或说明',shelf.q,
      btn('goto','搜题','','plain','data-to="search" aria-label="跨题库搜索题目和笔记"'))}
    <div class="library-portals">
      <button data-act="goto" data-to="cloud" class="btn"><i>${icon('cloud',20)}</i>云题库${icon('next',15)}</button>
      <button data-act="goto" data-to="plaza" class="btn"><i>${icon('plaza',20)}</i>题库广场${icon('next',15)}</button>
    </div>
    ${banks.length?chips('filterShelf',groups,shelf.scope,'','segments shelf-tabs'):''}
    <div class="library-grid ${banks.length?'surface shelf-list':''}">${banks.length?entries.map(shelfRow).join(''):noBank()}</div>
    <div class="shelf-empty" hidden>${empty('search','没有匹配的题库','换个关键词，或点「搜题」查找题目和笔记。',btn('resetShelf','清除筛选','','soft'))}</div>
    <div class="flex-links">${btn('goto','导入记录','history','plain','data-to="jobs"')}</div>`,
    mount(root){
      const list=$('.library-grid',root),rows=$$('.shelf-row',list),search=$('.library-search [data-to=search]',root);
      const input=$('#libraryQuery',root),tabs=$('.shelf-tabs',root);
      function filter(){
        const q=libraryKey(shelf.q);
        let visible=0;
        entries.forEach(({bank:b,paused,key},i)=>{
          const active=!!(paused||b.done_count&&b.done_count<b.question_count);
          const match=shelf.scope==='active'?active:shelf.scope==='wrong'?b.wrong_active>0:
            shelf.scope==='new'?b.question_count&&!b.done_count&&!paused:true;
          rows[i].hidden=!(match&&key.includes(q));
          if(!rows[i].hidden)visible++;
        });
        list.hidden=!!rows.length&&!visible;
        $('.shelf-empty',root).hidden=!list.hidden;
      }
      search.onclick=()=>{forwardSearch={owner,q:input.value.trim()};};
      bindLibrarySearch('#libraryQuery',value=>{shelf.q=value;filter();},()=>search.click());
      if(tabs)tabs.onclick=e=>{
        const item=e.target.closest('[data-value]');
        if(item){shelf.scope=item.dataset.value;mark(item);filter();}
      };
      $('.shelf-empty button',root).onclick=()=>{
        shelf.q=input.value='';$('.clear-query',root).hidden=true;
        if(tabs)tabs.querySelector('[data-value=all]').click();else filter();
      };
      filter();
    }};
}
function questionLine(q,i) {
  return `<button class="q-line" data-act="detail" data-id="${q.id}"><span class="q-no">${i}</span><span class="q-copy"><strong>${esc(q.stem)}</strong>
   <span>${esc(types[q.qtype])}${q.chapter?' · '+esc(q.chapter):''}${q.note?icon('note',15):''}${q.bookmarked?icon('bookmark',15,true):''}${q.wrong_status==='active'?tag('错 '+q.wrong_count+' 次','orange'):''}</span></span>${icon('next',15)}</button>`;
}
const filters=[['all','全部'],['unanswered','未做'],['wrong','错题'],['bookmarked','收藏'],['noted','有笔记'],['mastered','已掌握']];
let listState,bankDetail,queryController,queryTimer;
function bankFields(d,prefix){
  return field('题型',select(prefix+'Type',[['','全部题型'],...d.types.map(t=>[t.qtype,(types[t.qtype]||t.label)+`（${number(t.count)}）`])],listState.qtype))+
    field('章节',select(prefix+'Chapter',[['','全部章节'],...d.chapters.map(c=>[c.name,c.name])],listState.chapter))+
    field('知识点',select(prefix+'Knowledge',[['','全部知识点'],...d.knowledge.map(k=>[k.name,k.name])],listState.knowledge));
}
function chooseBankRange(){
  const ctx=sheet('筛选题目',bankFields(bankDetail,'range')+
    '<p class="hint-gap">专项练习会沿用这里选择的范围。</p>',{footer:
    btn('dismiss','取消','','subtle')+btn('applyBankRange','查看题目')});
  ctx.apply=()=>{
    Object.assign(listState,{qtype:$('#rangeType',ctx.el).value,chapter:$('#rangeChapter',ctx.el).value,
      knowledge:$('#rangeKnowledge',ctx.el).value,offset:0});
    dismiss();listQuestions();
  };
}
function practiceGroup(el){
  const key=el.dataset.group,chapter=key==='chapter',d=bankDetail;
  const entries=chapter?d.chapters:d.knowledge;
  const ctx=sheet(chapter?'按章节练习':'按知识点练习',
    (entries.length>8?searchBox('groupKeyword',chapter?'查找章节':'查找知识点'):'')+'<div class="lines" id="bankGroups"></div>');
  const box=$('#bankGroups',ctx.el),input=$('#groupKeyword',ctx.el);
  function draw(){
    const q=libraryKey(input?.value||'');
    box.innerHTML=entries.filter(k=>libraryKey(k.name).includes(q)).map(k=>
      `<button class="row" data-act="start" data-bank="${d.bank.id}" data-mode="order" data-${key}="${esc(k.name)}">
      <span class="row-text"><strong>${esc(k.name)}</strong><small>${number(k.total)} 题${k.attempts?' · 正确率 '+percent(k.accuracy):''}</small></span>${icon('play',18)}</button>`
    ).join('')||empty('search','没有匹配结果','换个关键词试试。');
  }
  if(input)input.oninput=draw;
  draw();
}
function stopQuestions(){
  clearTimeout(queryTimer);
  queryController?.abort();
  queryController=null;
}
function focusBankSearch(){
  const input=$('#bankQuery');
  if(!input)return;
  input.focus({preventScroll:true});
  $('.bank-questions').scrollIntoView({block:'start'});
}
async function bankPage(id){
  id=Number(id);
  const epoch=state.epoch,d=await api('banks/'+id),b=d.bank,s=d.stats;
  if(epoch!==state.epoch)return;
  if(!s.total||listState?.id!==id||listState.owner!==state.profile)listState={owner:state.profile,id,status:'all',q:'',offset:0};
  bankDetail=d;
  const size='共 '+number(s.total)+' 道题';
  const info=b.source==='plaza'?'<small>广场副本 · 登录后可练习</small>':
    b.description?.length>56?`<details><summary>${size} · 查看说明</summary><small>${esc(b.description)}</small></details>`:`<small>${esc(b.description||size)}</small>`;
  const detail=`<article class="surface bank-overview">
    <div class="bank-line">${book(b)}<div class="bank-text"><strong>${esc(b.name)}</strong>${info}</div></div>
    ${s.total?`<div class="spread">${metric(number(s.done),'已练习')}${metric(number(s.total-s.done),'未练习')}${metric(s.attempts?percent(s.accuracy):'—','正确率')}${metric(number(s.wrong_active),'错题')}</div>
      ${meter(100*s.done/s.total)}
      <div class="buttons">${continueButton(b,s.done)}${btn('scope','专项练习','filter','soft')}</div>`:
      btn('goto','导入此题库','download','primary full',`data-to="import/${id}"`)}</article>`;
  const tools=(s.total?iconBtn('bankFind','search','在本题库中搜索'):'')+
    (b.source==='plaza'?'':iconBtn('share','share','分享题库',`data-id="${id}"`))+iconBtn('bankMenu','more','题库设置');
  const group=(key,label)=>btn('practiceGroup',label,'','plain',`data-group="${key}"`);
  const browse=`<div class="bank-browse">${d.chapters.length?group('chapter','章节练习'):''}${d.knowledge.length?group('knowledge','知识点练习'):''}${btn('addQuestion','添加','add','plain')}</div>`;
  return {html:header('题库详情','',tools,'banks')+
    `<div class="split bank-layout"><div>${detail}${s.total?quick(id)+studyTools(id)+revisionTools(id,d.types):''}</div>
    <section class="bank-questions">${section('题目',browse)}
    ${s.total?librarySearch('bankQuery','搜索题目、解析或笔记',listState.q,
      btn('bankRange','筛选','filter','plain','aria-label="按题型、章节或知识点筛选"'))+
      '<div id="bankRangeSummary" hidden></div>'+chips('filterQuestions',filters,listState.status):''}
    <div id="qList"></div></section></div>`,
    mount(){
      if(s.total)bindLibrarySearch('#bankQuery',value=>{
        listState.q=value;listState.offset=0;stopQuestions();
        $('#qList').inert=true;
        queryTimer=setTimeout(listQuestions,180);
      },()=>{ $('#bankQuery').blur();listQuestions(true); });
      listQuestions();return stopQuestions;
    }};
}
function resetQuestions(){
  const {id,owner}=listState;
  listState={id,owner,status:'all',q:'',offset:0};
  $('#bankQuery').value='';
  $('.clear-query').hidden=true;
  mark($('[data-act=filterQuestions][data-value=all]'));
  return listQuestions();
}
async function listQuestions(scroll=false){
  const box=$('#qList');
  if(!box||listState.owner!==state.profile)return;
  stopQuestions();
  const controller=queryController=new AbortController();
  const {id,status,q,offset,qtype='',chapter='',knowledge=''}=listState,size=40;
  const parts=[types[qtype],chapter,knowledge].filter(Boolean);
  const summary=$('#bankRangeSummary');
  if(summary){
    summary.hidden=!parts.length;
    summary.innerHTML=parts.length?`<span>${esc(parts.join(' · '))}</span>${btn('clearBankRange','清除范围','','plain')}`:'';
    $('[data-act=bankRange]').classList.toggle('active',!!parts.length);
  }
  const params=new URLSearchParams({q,status,offset,limit:size});
  for(const [key,value] of Object.entries({qtype,chapter,knowledge}))if(value)params.set(key,value);
  box.inert=true;box.setAttribute('aria-busy','true');
  try {
    const {items,total}=await api(`banks/${id}/questions?`+params,undefined,undefined,controller.signal);
    if(!box.isConnected||controller.signal.aborted)return;
    if(total>0&&offset>=total){listState.offset=Math.floor((total-1)/size)*size;return listQuestions(scroll);}
    const n=Math.ceil(total/size),page=1+Math.floor(offset/size);
    const filtered=q.trim()||status!=='all'||parts.length;
    box.innerHTML=items.length?`<div class="list-meta" role="status"><span>共 ${number(total)} 题</span>${n>1?`<span>第 ${page} / ${n} 页</span>`:''}</div><div class="surface lines">${items.map((item,i)=>questionLine(item,i+1+offset)).join('')}</div>
      ${n>1?`<div class="pager">${iconBtn('qPage','back','上一页',`data-offset="${offset-size}" ${!offset?'disabled':''}`)}
        <select class="control" id="questionPage" aria-label="跳转到题目页">${opts(Array.from({length:n},(_,i)=>[i*size,`第 ${i+1} 页`]),offset)}</select>
        ${iconBtn('qPage','next','下一页',`data-offset="${offset+size}" ${page>=n?'disabled':''}`)}</div>`:''}`:
      filtered?empty('search','没有匹配的题目','换个关键词，或放宽筛选条件。',btn('resetQuestions','清除全部筛选','','soft')):
      empty('banks','这里还没有题目','导入文件，或点「添加」录题。');
    if($('#questionPage'))$('#questionPage').onchange=e=>{listState.offset=Number(e.target.value);listQuestions(true);};
    if(scroll)$('.bank-questions').scrollIntoView({block:'start'});
  }catch(e){if(box.isConnected&&!controller.signal.aborted)box.innerHTML=empty('error',e.message,'',btn('retry','重新加载'));}
  finally{if(queryController===controller){queryController=null;box.inert=false;box.removeAttribute('aria-busy');}}
}
let searchDraft='',searchOwner;
async function globalSearch(){
  if(!state.returning||searchOwner!==state.profile)searchDraft=forwardSearch&&forwardSearch.owner===state.profile?forwardSearch.q:'';
  forwardSearch=null;
  searchOwner=state.profile;
  const {banks}=await api('banks');
  return {html:header('搜索','', '', 'banks')+searchBox('globalQuery','搜索题库、题目、知识点或笔记',searchDraft)+'<div id="found"></div>',
    mount(){
      const f=$('#globalQuery'), box=$('#found');let timer,idx=0;
      async function search(){
        const q=f.value.trim(),ticket=++idx;
        const matching=banks.filter(b=>b.name.toLowerCase().includes(q.toLowerCase()));
        const html=matching.length?section('题库')+`<div class="library-grid">${matching.map(b=>bankLine(b)).join('')}</div>`:'';
        box.innerHTML=html;
        if(!q)return;
        const chunks=[];
        for(const bank of banks){
          if(ticket!==idx||!box.isConnected)return;
          const d=await api(`banks/${bank.id}/questions?limit=12&q=${encodeURIComponent(q)}`);
          if(!d.total)continue;
          chunks.push(section(bank.name,btn('openSearchBank',`查看 ${d.total} 题`,'next','plain',`data-id="${bank.id}"`))+`<div class="surface lines">${d.items.map((x,i)=>questionLine(x,i+1)).join('')}</div>`);
        }
        if(box.isConnected&&ticket===idx)box.innerHTML=html+chunks.join('')||empty('search','没有找到结果','换个关键词试试。');
      }
      f.oninput=()=>{searchDraft=f.value;idx++;clearTimeout(timer);timer=setTimeout(()=>search().catch(fail),220);};if(!state.returning)f.focus();search().catch(fail);return ()=>{clearTimeout(timer);idx++;};
    }};
}

function scopeSheet(){
  const d=bankDetail;
  const ctx=sheet('专项练习',
    field('练习方式',select('scopeMode',[['order','顺序练习'],['random','随机练习'],['memorize','背题模式'],['unanswered','只练未做'],['wrong','只练错题']]))+
    '<p class="hint-gap" id="scopeRandom" hidden>随机抽取最多 20 题，按题型分组显示。</p>'+
    `<div id="scopeReviewField" hidden>${field('背题范围',select('scopeReview',[['','全部题目'],['star','只背收藏'],['wrong','只背未掌握的错题'],['mastered','只背已掌握的错题']]))}</div>`+
    bankFields(d,'scope'),
    {footer:btn('startScope','开始练习','play')});
  $('#scopeMode',ctx.el).onchange=e=>{
    const memo=e.target.value==='memorize';
    $('#scopeReviewField',ctx.el).hidden=!memo;
    $('#scopeRandom',ctx.el).hidden=e.target.value!=='random';
    $('[data-act=startScope] span',ctx.el).textContent=memo?'开始背题':'开始练习';
  };
}
export function questionEditor(q={},onSave){
  const kind=q.qtype||'single',{stem,passage}=unpack(q);
  const letters='ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const optionLetters=letters.slice(0,Math.max(6,...(q.options||[]).map(o=>letters.indexOf(o.key)+1)));
  const ctx=sheet(q.row?`修正第 ${q.row} 行`:q.id?'编辑题目':'添加题目',
    `<div class="form-pair">${field('题型',select('editType',Object.entries(types),kind))}${field('难度',select('editDiff',[1,2,3,4,5].map(n=>[n,n+' 级']),q.difficulty||3))}</div>`+
    `<div id="articleEditor">${field('共用材料',area('editPassage',passage,'粘贴阅读、完形、选词或听力材料',6),'同一篇的小题请使用相同的原文。除完形填空外，可留空。')}</div>`+
    field('题干',area('editStem',stem,'输入题目内容',3))+
    `<div id="wordEditor">${field('备选词',area('editWords',kind==='word_bank'?q.options?.map(o=>o.key+'. '+o.text).join('\n'):'','第一个词 | 第二个词 | 第三个词',4),'题干用 ___ 标出空位。词库一行一个或用 | 分隔，按 A 至 Z 编号。')}</div>`+
    `<div id="editOptions">${Array.from(optionLetters).map(k=>`<label class="option-field"><b>${k}</b>${input('opt'+k,q.options?.find(o=>o.key===k)?.text,'选项 '+k+(k>'B'?'（选填）':''))}</label>`).join('')}</div>
     <div id="editAnswer"></div>`+
    field('解析',area('editExplain',q.explanation,'选填',3))+
    field('章节',input('editChapter',q.chapter,'选填'))+
    field('知识点',input('editKnow',q.knowledge,'多个知识点用逗号分隔'))+
    field('标签',input('editTags',q.tags,'选填')),
    {footer:btn('editorSave',q.row?'保存并重新校验':'保存题目','check')});
  const get=id=>$('#'+id,ctx.el);
  const update=(answer='')=>{
    const k=get('editType').value;
    get('editOptions').hidden=!['single','multiple','reading','cloze','listening'].includes(k);
    get('articleEditor').hidden=!['reading','cloze','listening','word_bank'].includes(k);
    get('wordEditor').hidden=k!=='word_bank';
    get('editAnswer').innerHTML=k==='translation'?field('参考译文',area('answer',answer,'请输入完整参考译文',6),'提交后可对照译文自评。'):field('正确答案',k==='judge'?select('answer',[['','请选择'],['对','正确'],['错','错误']],answer):input('answer',answer,{listening:'例如 A',reading:'例如 B',cloze:'例如 C',word_bank:'按空位顺序填写，例如 C;A;D',single:'例如 A',multiple:'例如 AC',fill:'多空用分号分隔'}[k]),k==='fill'?'同一空可接受多种写法，用 | 分隔。':'');
  };
  update(q.answer||q.raw_answer);get('editType').onchange=()=>update();
  ctx.save=async()=>{
    const qtype=get('editType').value;
    const options=qtype==='word_bank'?get('editWords').value.split(/[|｜\n;；]/).map(t=>t.trim()).filter(Boolean).map((t,i)=>{
      const part=t.match(/^([a-z])[.．、)）：:]\s*(.+)$/i);
      return part?{key:part[1].toUpperCase(),text:part[2]}:{key:letters[i]||String(i+1),text:t};
    }):get('editOptions').hidden?[]:Array.from(optionLetters).map(key=>({key,text:get('opt'+key).value.trim()})).filter(x=>x.text);
    if(options.length>26)return toast('备选词最多 26 个');
    const passage=get('articleEditor').hidden?'':get('editPassage').value.trim();
    if(qtype==='cloze'&&!passage)return toast('请补充共用材料');
    const data={qtype,options,passage,source:q.source||'',stem:get('editStem').value.trim(),answer:get('answer').value.trim(),difficulty:+get('editDiff').value,
      explanation:get('editExplain').value.trim(),chapter:get('editChapter').value.trim(),knowledge:get('editKnow').value.trim(),tags:get('editTags').value.trim()};
    if(!data.stem || !data.answer)return toast('请补全题干和正确答案');
    await onSave(data,ctx);
  };
}
async function openQuestion(id){
  const {question:q}=await api('questions/'+id);
  const initialNote=noteDraft(q);
  const ctx=sheet('题目详情',`<div class="tags">${tag(types[q.qtype],'blue')}${q.chapter?tag(q.chapter):''}${tag('难度 '+q.difficulty)}</div>
    ${passageView(q)}<h3 class="detail-stem">${esc(q.stem)}</h3>
    <div class="answers-review">${q.options.map(o=>`<div class="${q.answer.split(/[,;]/).includes(o.key)?'correct':''}"><b>${esc(o.key)}</b><span>${esc(o.text)}</span></div>`).join('')}</div>
    <div class="answer-block"><b>正确答案　${esc(formatAnswer(q,q.answer))}</b><p>${esc(q.explanation||'暂无解析')}</p></div>
    <div class="review-tools">${historyButton(q)}${labButton(q)}${flagButton(q)}</div>
    ${q.can_report?btn('reportQuestion','题目纠错','error','plain mini',`data-id="${q.id}"`):''}
    ${q.knowledge?`<div class="hint-gap">${esc(q.knowledge)}</div>`:''}${field('我的笔记',area('questionNote',initialNote,'写下这道题的思路',3),initialNote!==q.note?'已恢复本机草稿，点击保存笔记后写入题库。':'')}
    ${btn('media','题目配图与来源页','grid','plain mini')}
    <div class="editor-tools">${btn('editQuestion','编辑题目','edit','plain')}${btn('deleteQuestion','移入回收站','delete','plain red')}</div>`,
    {footer:iconBtn('detailBookmark','bookmark','收藏题目','',q.bookmarked?'saved':'')+btn('saveNote','保存笔记'),cls:'question-details'});
  ctx.question=q;
  mountMedia(q,ctx.el).catch(fail);
  const editor=$('#questionNote',ctx.el);editor.maxLength=2000;
  editor.oninput=()=>{if(!saveNoteDraft(q,editor.value))toast('本机空间不足，请及时保存笔记');};
  $('.sheet-foot .round',ctx.el).innerHTML=icon('bookmark',22,q.bookmarked);
}
async function wrongPage(tab='active',id='0',selected){
  const bank=Number(id)||0, doubt=tab==='doubt', mastered=tab==='mastered';
  const mask=doubt?0:reasonMask(selected);
  const load=offset=>api(`wrong?status=${tab}&bank_id=${bank}&limit=30&offset=${offset}${mask?'&reason_mask='+mask:''}`);
  const {items,active,due,total,spaced,...counts}=await load(0);
  const card=q=>`<article class="surface wrong-card"><div class="between">
    <div class="tags">${tag(types[q.qtype],'blue')}<span class="one-line">${esc(q.bank_name)}</span></div>${q.wrong_count?tag('错 '+q.wrong_count+' 次','orange'):tag('存疑')}</div>
    <button class="wrong-stem" data-act="detail" data-id="${q.id}">${esc(q.stem)}</button>
    ${doubt?'':`<div class="mastery${q.can_mark?'':' no-reason'}"><span class="dots">${[1,2,3].map(x=>`<i class="${x<=q.correct_streak?'yes':''}"></i>`).join('')}</span>连对 ${q.correct_streak} / 3
      <span>${mastered?'已掌握':q.next_review_at?'下次复习 '+esc(q.next_review_at.slice(5,10).replace('-','/')):''}</span></div>`}
    ${!doubt&&q.can_mark?reasonPicker(q,false):''}
    <div class="editor-tools">${doubt?flagButton(q):btn('master',mastered?'重新练习':'标为掌握',mastered?'refresh':'check','plain',`data-id="${q.id}" data-type="${mastered?'reset':'master'}"`)}${historyButton(q)}${btn('detail','查看解析','','plain',`data-id="${q.id}"`)}</div></article>`;
  const attrs=`data-bank="${bank}" data-due="${tab==='due'}" data-reason-mask="${mask}"`;
  const retry=btn('start',`${mask?'按错因重练':doubt?'复测存疑':tab==='due'?'复习到期题目':'重练错题'} · ${total} 题`,'play','primary full',`data-mode="${doubt?'doubt':'wrong'}" ${mastered?'data-review="mastered"':''} ${attrs}`);
  const memo=btn('start',doubt?'背存疑题':'背错题','','soft',`data-mode="memorize" data-review="${doubt?'doubt':mastered?'mastered':'wrong'}" ${attrs}`);
  const emptyText={active:'暂时没有错题',due:'今天没有到期的错题',mastered:'还没有已掌握的题目',doubt:'还没有存疑的题目'};
  const more=loaded=>loaded<total?btn('wrongMore','加载更多','down','plain full',`data-offset="${loaded}"`):'';
  state.loadWrong=async el=>{
    const offset=Number(el.dataset.offset);
    el.disabled=true;
    try{
      const page=await load(offset);
      if(!el.isConnected)return;
      if(page.total!==total||!page.items.length)return refresh();
      $('#wrongCards').insertAdjacentHTML('beforeend',page.items.map(card).join(''));
      $('#wrongMore').innerHTML=more(offset+page.items.length);
    }finally{el.disabled=false;}
  };
  let bankName='全部题库';
  if(bank){const {banks}=await api('banks');bankName=banks.find(b=>b.id===bank)?.name||'选择题库';}
  const source=`<button class="btn glass-btn" data-act="wrongBank" aria-label="选择题库，当前为${esc(bankName)}"><span class="one-line">${esc(bankName)}</span>${icon('down',16)}</button>`;
  const tabs=[['active','未掌握',active],['due','待复习',due],['mastered','已掌握',counts.mastered],['doubt','存疑',counts.doubt]];
  return header('错题本','',source)+
    (!bank&&!mastered&&!doubt?crossBankProgress(true):'')+
    (pref('practice_shelf_'+bank)?btn('studyShelf','多组进度','history','plain mini',`data-bank="${bank}"`):'')+
    `<div class="segments wrong-tabs" role="group" aria-label="复习范围">${tabs.map(([value,label,count])=>`<button class="${value===tab?'on':''}" data-act="wrongTab" data-value="${value}" data-bank="${bank}" aria-pressed="${value===tab}"><span>${label}</span> <b>${esc(count)}</b></button>`).join('')}</div>
    <div class="wrong-filters">${doubt?'<span>答对也可标为存疑</span>':reasonFilter(mask,total)}
      ${btn('schedule',spaced?'跨天复习':'快速复习','calendar','plain mini',`data-spaced="${spaced}"`)}</div>`+
    (total?`<div class="review-action review-modes">${mastered&&!mask?'':retry}${memo}</div>
      <div class="library-grid" id="wrongCards">${items.map(card).join('')}</div><div id="wrongMore">${more(items.length)}</div>`:
      mask?empty('filter','没有匹配的错题','试试其他错因，或清除筛选查看全部。',btn('filterReasons','清除筛选','','subtle')):
      empty(tab==='due'?'calendar':'verified',emptyText[tab],doubt?'做题时点「存疑」，答对也可以再练。':tab==='due'?'你可以提前复习未掌握的题目。':'连续答对 3 次，错题就会移到「已掌握」。',btn('goto',tab==='due'?'查看未掌握':'去练习','','subtle',`data-to="${tab==='due'?'wrong/active/'+bank:'banks'}"`)));
}
function accuracyRing(s){
  const accuracy=Math.min(100,Math.max(0,Number(s.accuracy)||0));
  return `<div class="accuracy-ring" aria-hidden="true">
    <svg viewBox="0 0 100 100"><defs><linearGradient id="progressInk" x1="0" y1="1" x2="1" y2="0">
      <stop offset="0%" stop-color="#37d9ca"/><stop offset="50%" stop-color="#45aeff"/><stop offset="100%" stop-color="#2865ff"/>
      </linearGradient></defs>
      <circle cx="50" cy="50" r="42" fill="none" stroke="var(--weak)" stroke-width="10"/>
      ${accuracy?`<circle class="accuracy-arc" cx="50" cy="50" r="42" fill="none" stroke="url(#progressInk)" stroke-width="10"
        pathLength="100" stroke-linecap="round" stroke-dasharray="100" stroke-dashoffset="${100-accuracy}" transform="rotate(-90 50 50)"/>`:''}
    </svg>${icon('check',33)}</div>`;
}
function bars(data){
  const max=Math.max(1,...data.map(d=>d.count)),total=data.reduce((sum,d)=>sum+d.count,0);
  return `<div class="surface chart"><div class="between" aria-live="polite" aria-atomic="true"><span>练习次数</span><small>近 7 天共 ${number(total)} 次</small></div>
    <div class="bars" role="group" aria-label="按天查看练习情况">${data.map((d,i)=>{
      const label=i===6?'今天':d.date.slice(5).replace('-','/');
      return `<button type="button" class="bar ${i===6?'current':''}" aria-pressed="false" aria-label="${d.date}，练习 ${d.count} 次，答对 ${d.correct} 次">
        <strong>${d.count}</strong><i style="height:${d.count?4+88*d.count/max:0}px"><em style="height:${d.count?100*d.correct/d.count:0}%"></em></i>
        <span>${label}</span></button>`;
    }).join('')}</div><div class="legend"><i></i>答对<i></i>答错</div></div>`;
}
function bindTrend(data){
  const chart=$('.chart'),box=$('.bars',chart),buttons=$$('.bar',box),label=$('.between',chart);
  const [title,value]=label.children,base=[title.textContent,value.textContent];
  let selected=-1,pan=null,ignore=0;
  function choose(i){
    if(i===selected)return;
    selected=i;
    buttons.forEach((b,j)=>b.setAttribute('aria-pressed',String(j===i)));
    chart.classList.toggle('chosen',i!==-1);
    const d=data[i];
    title.textContent=d?buttons[i].lastElementChild.textContent:base[0];
    value.textContent=d?d.count?`答对 ${number(d.correct)} 次 · 答错 ${number(d.count-d.correct)} 次`:'当天没有练习':base[1];
    animate(value,[{opacity:.5,transform:'translateY(3px)'},{opacity:1,transform:'none'}],200);
  }
  box.addEventListener('click',e=>{
    const i=buttons.indexOf(e.target.closest('button'));
    if(i===-1||(e.detail>0&&performance.now()<ignore))return;
    choose(selected===i?-1:i);
  });
  box.addEventListener('keydown',e=>{
    if(!['ArrowLeft','ArrowRight'].includes(e.key))return;
    e.preventDefault();const idx=buttons.indexOf(e.target);
    const n=Math.max(0,Math.min(buttons.length-1,idx+(e.key==='ArrowLeft'?-1:1)));
    buttons[n].focus({preventScroll:true});choose(n);
  });
  box.addEventListener('pointerdown',e=>{
    if(e.button!==0||!e.isPrimary)return;
    pan={id:e.pointerId,x:e.clientX,y:e.clientY,box:box.getBoundingClientRect(),original:selected};
    ignore=0;
  });
  box.addEventListener('pointermove',e=>{
    if(pan?.id!==e.pointerId)return;
    const delta=Math.abs(e.clientX-pan.x);
    if(!pan.drag){
      if(Math.abs(e.clientY-pan.y)>Math.max(7,delta)){pan=null;return;}
      if(delta<7)return;
      pan.drag=true;box.setPointerCapture(e.pointerId);
    }
    const i=Math.floor((e.clientX-pan.box.left)*buttons.length/pan.box.width);
    choose(Math.max(0,Math.min(buttons.length-1,i)));
  },{passive:true});
  const end=e=>{
    if(e.pointerId!==pan?.id||e.type==='lostpointercapture'&&e.target!==box)return;
    if(pan.drag){
      ignore=performance.now()+420;
      if(e.type==='pointercancel')choose(pan.original);
    }
    pan=null;
  };
  for(const event of ['pointerup','pointercancel','lostpointercapture'])box.addEventListener(event,end);
}
function historyRows(exams,page=0){
  return `<div class="surface lines">${exams.map(e=>row('goto','timer',e.bank_name||'已删除的题库',(e.submitted_at||'').slice(0,16)+' · '+prettyTime(e.duration_sec),`data-to="report/${e.id}${page?'/history/'+page:''}"`,'green',`<b class="points">${e.pending?'待自评':e.max_score!=null&&e.max_score!==100?e.score+' / '+e.max_score:e.score+' 分'}</b>${icon('next',16)}`)).join('')}</div>`;
}
async function statsPage(){
  const [s,{banks},{exams,ongoing}]=await Promise.all([api('stats'),api('banks'),api('exams?limit=3&ongoing_limit=1')]);
  return {html:header('学习统计',`累计练习 ${number(s.total_count)} 次`,iconBtn('goto','history','考试记录','data-to="history"'))+
    `<div class="split"><div><section class="surface stats-summary"><div class="accuracy-top"><div><div class="overview-title">总正确率</div>
    <div class="big-number">${s.total_count?percent(s.accuracy):'—'}</div>
    <small>${s.total_count?'答对 '+number(s.total_correct)+' 次':'还没有答题记录'}</small></div>${accuracyRing(s)}</div>
    <div class="spread">${metric(number(s.done_questions),'已做题目')}${metric(s.wrong_mastered,'已掌握错题')}${metric(s.streak_days,'连续学习','天')}</div></section>
    <section class="surface coach-analysis" aria-label="首次与重复作答"><small>正在整理作答记录…</small></section>
    ${section('练习趋势')}${bars(s.last7)}
    ${timeSummary()}
    ${weakness(s.weak_knowledge)}</div><div>
    ${section('模拟考试',link('考试记录','history'))}${ongoing.slice(0,1).map(activeExam).join('')}
    ${exams.length?historyRows(exams.slice(0,3)):!ongoing.length?empty('timer','还没有考试记录','限时练习，交卷后查看题型分析。',btn('quick','开始模考','','subtle','data-mode="exam" data-bank="'+(banks.find(x=>x.question_count)?.id||0)+'"')):''}
    ${section('各题库进度')}${banks.map(b=>bankLine(b)).join('')||noBank()}</div></div>`,mount(){bindTrend(s.last7);mountAnalysis($('.coach-analysis'));}};
}
async function historyPage(value='1'){
  const size=10,page=Math.max(1,Math.min(1000000,Math.floor(Number(value))||1));
  const {exams,ongoing,total}=await api(`exams?offset=${(page-1)*size}&limit=${size}${page===1?'':'&ongoing_limit=0'}`);
  const count=Math.max(1,Math.ceil(total/size));
  if(page>count){go('history/'+count,true);return;}
  const pager=count>1?`<div class="pager">${iconBtn('goto','back','上一页',`data-to="history/${page-1}" ${page===1?'disabled':''}`)}
    <select class="control" id="historyPage" aria-label="跳转到考试记录页">${opts(Array.from({length:count},(_,i)=>[i+1,`第 ${i+1} 页`]),page)}</select>
    ${iconBtn('goto','next','下一页',`data-to="history/${page+1}" ${page===count?'disabled':''}`)}</div>`:'';
  return {html:header('考试记录','','','stats')+(ongoing.length?section('未交卷')+ongoing.map(activeExam).join(''):'')+
    (exams.length?section('已交卷',`<span class="muted">共 ${total} 场</span>`)+historyRows(exams,page)+pager:
      empty('timer','还没有交卷记录','完成考试后，成绩报告会出现在这里。')),
    mount(){const select=$('#historyPage');if(select)select.onchange=()=>go('history/'+select.value,true);}};
}
pages({home,banks:banksPage,bank:bankPage,search:globalSearch,wrong:wrongPage,stats:statsPage,history:historyPage});
actions({
  goal:changeGoal,presetGoal:el=>{mark(el);$('#daily').value=el.dataset.value;},
  step:el=>{$('#daily').value=Math.min(9999,Math.max(1,Number($('#daily').value)+Number(el.dataset.by)));$$('.sheet .chips button').forEach(x=>x.classList.toggle('on',x.dataset.value===$('#daily').value));},
  saveGoal:storeGoal,newBank:()=>editBank(null),
  storeBank:async el=>{
    const id=el.dataset.id,name=$('#bankName').value.trim();
    if(!name)return toast('请先输入题库名称');
    const r=await api('banks'+(id?'/'+id:''),{name,description:$('#bankDesc').value,color:$('.color-options .on').dataset.value},id?'PATCH':'POST');
    clearSheets();if(id){refresh();toast('题库已更新');}else{go('bank/'+r.id);toast('已创建题库');}
  },
  bankMenu:()=>sheet('题库设置',`<div class="lines">${row('rename','edit','编辑题库')}${row('scope','filter','专项练习','','','green')}${row('goto','download','向此题库导入','',`data-to="import/${bankDetail.bank.id}"`,'purple')}${bankDetail.bank.source==='plaza'?'':row('goto','cloud','上传到云题库','',`data-to="cloud/${bankDetail.bank.id}"`,'blue')}${state.cloud?.username?row('openBankUpdates',bankDetail.bank.source==='plaza'?'refresh':'cloud',bankDetail.bank.source==='plaza'?'查看题库更新':'自动备份设置','',`data-tab="${bankDetail.bank.source==='plaza'?'updates':'backups'}" data-bank-id="${bankDetail.bank.id}"`,'green'):''}
    ${row('goto','history','单题回收站','恢复本题库中移除的题目',`data-to="data/questions/${bankDetail.bank.id}"`)}
    ${row('deleteBank','delete','删除题库','','','red')}</div>`),
  rename:()=>{dismiss();editBank(bankDetail.bank);},
  deleteBank:async()=>{
    const b=bankDetail.bank;
    if(!await ask('移入回收站？',`「${b.name}」将在当前学习空间隐藏，已有分享码会停用。可在「我的 · 数据检查」恢复。`,'移入回收站',true))return;
    await api('banks/'+b.id,undefined,'DELETE');clearSheets();go('banks',true);toast('题库已移入回收站');
  },
  practiceGroup,bankFind:focusBankSearch,bankRange:chooseBankRange,applyBankRange:()=>top()?.apply?.(),resetQuestions,
  clearBankRange:()=>{Object.assign(listState,{chapter:'',knowledge:'',qtype:'',offset:0});return listQuestions();},
  openSearchBank:el=>{listState={owner:state.profile,id:+el.dataset.id,q:$('#globalQuery').value,status:'all',offset:0};go('bank/'+el.dataset.id);},
  qPage:el=>{listState.offset=Number(el.dataset.offset);return listQuestions(true);},
  filterQuestions:el=>{mark(el);listState.status=el.dataset.value;listState.offset=0;return listQuestions();},
  scope:()=>{clearSheets();scopeSheet();},
  startScope:()=>state.start({bank_id:bankDetail.bank.id,mode:$('#scopeMode').value,review:$('#scopeMode').value==='memorize'?$('#scopeReview').value:undefined,qtype:$('#scopeType').value,chapter:$('#scopeChapter').value,knowledge:$('#scopeKnowledge').value}),
  addQuestion:()=>questionEditor({},async(data)=>{await api('banks/'+bankDetail.bank.id+'/questions',data);dismiss();refresh();toast('已添加题目');}),
  editorSave:()=>top().save(),
  detail:el=>openQuestion(Number(el.dataset.id)),
  detailBookmark:async el=>{
    const q=top().question;
    const r=await api('questions/'+q.id,{bookmarked:!q.bookmarked},'PATCH');q.bookmarked=r.question.bookmarked;
    el.classList.toggle('saved',q.bookmarked);el.innerHTML=icon('bookmark',22,q.bookmarked);
    toast(q.bookmarked?'已收藏':'已取消收藏');
    if($('#qList'))listQuestions();
  },
  saveNote:async()=>{
    const note=$('#questionNote').value;if(note.length>2000)return toast('笔记不能超过 2000 字');
    const ctx=top(),id=ctx.question.id;
    await api('questions/'+id,{note},'PATCH');clearNoteDraft(id,note);
    if(top()===ctx)dismiss();
    toast('笔记已保存');if($('#qList'))listQuestions();
  },
  editQuestion:()=>{
    const q=top().question;
    questionEditor(q,async data=>{await api('questions/'+q.id,data,'PATCH');clearSheets();refresh();toast('题目已更新');});
  },
  deleteQuestion:async()=>{
    const ctx=top(),owner=state.profile;
    if(!await ask('移入单题回收站？','仅在当前学习空间隐藏，保留笔记、收藏和作答记录。这份题库将暂停上传，可在题库设置或「我的 · 数据检查」恢复。','移入回收站',true))return;
    if(owner!==state.profile||top()!==ctx)return;
    await api('questions/'+ctx.question.id,undefined,'DELETE');
    if(owner!==state.profile||top()!==ctx)return;
    clearSheets();refresh();toast('题目已移入回收站');
  },
  wrongMore:el=>state.loadWrong(el),
  wrongTab:el=>go(wrongPath(el.dataset.value,el.dataset.bank),true),
  wrongBank:async()=>sheet('选择题库',`<div class="lines">${[{id:0,name:'全部题库'},...(await api("banks")).banks].map(b=>row('goto','banks',b.name,'',`data-to="${esc(wrongPath(state.args[0]||'active',b.id))}"`)).join('')}</div>`),
  master:async el=>{await api(`wrong/${el.dataset.id}/${el.dataset.type}`,{});refresh();toast(el.dataset.type==='master'?'已移到「已掌握」':'已重新加入复习');},
});
