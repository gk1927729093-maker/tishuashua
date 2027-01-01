import {switchPractice} from './study-shelf.js';
import {watchStudy} from './study-time.js';
import { readJson, saveJson, $, $$, esc, icon, btn, iconBtn, header, section, link, metric, meter, tag, empty, chips, field, area, select, sheet, top, mark, ask, dismiss, clearSheets, toast, api, actions, pages, state, go, refresh, pref, save, applyPrefs, types, modes, formatAnswer, percent, time, prettyTime, fail } from './kit.js';
import {recordTransfer} from './revision.js';
import {passageView,openPassage,blanks,wordPrompt,usedWords} from './english.js';
import {historyButton,labButton,mountMedia} from './review.js';
import {queuePosition} from './sync.js';
import {listeningView,bindListening,stopListening} from './listening.js';
import {loadPaper,planFor,sourceLine,translationEditor,reviewTranslation,translatedReport} from './paper.js';
import { animate, stop, reduced, haptic } from './motion.js';
import {reasonPicker} from './reasons.js';
import {mountExamFocus} from './exam-focus.js';
import {mountMemoPace,memoPaceTools} from './memo-pace.js';
import {isMemoReview,recordMemoCheck,memoControls,memoStatus,memoSummary,openMemoQueue} from './memo-review.js';
import {aidSettings,canHide,mountSpeech,shuffleSeed,speechButton,visibleOptions} from './study-aids.js';
import {editToolbar,focusButton,mountFocus,neighborCache,studyToolbar,toolbarSettings} from './study-tools.js';
import {dayKey} from './season-core.js';
import {saveSprint,nightSummary,replayOptions} from './night.js';

const sNow=()=>state.session;
const memorizing=s=>s?.opts?.mode==='memorize';
const blank=q=>Array(q.blanks||1).fill('');
function selections(q,value){
  if(q.qtype==='word_bank')return blanks(q,value);
  if(q.qtype==='multiple')return String(value||'').split(',').filter(Boolean);
  if(q.qtype==='fill'){
    const a=String(value||'').split(';');
    return blank(q).map((_,i)=>a[i]||'');
  }
  return value||'';
}
// 按原始输入统计非空项，额外分隔符交给判分接口处理。显示用的数组会补齐或截断。
function fillParts(q,value){
  if(q.qtype!=='fill'&&q.qtype!=='word_bank')return null;
  return String(value||'').split(q.qtype==='word_bank'?/[;；,，]/:/[;；]/);
}
function answered(q,value){
  const parts=fillParts(q,value);
  if(!parts)return Boolean(String(value||'').trim());
  const count=q.blanks||q.answer?.split(';').length||1;
  return parts.filter(v=>v.trim()).length>=count;
}
const partialAnswer=(q,value)=>!answered(q,value)&&fillParts(q,value)?.some(v=>v.trim());
function progress(s){
  return s.completed??=(s.exam?s.questions.filter(q=>answered(q,s.answers[q.id])).length:Object.keys(s.results).length);
}
function sessionName(s){
  if(memorizing(s))return '背题模式';
  if(s.exam)return s.paper60?'英语 60 分卷':s.custom?'自由组卷':'模拟考试';
  if(s.opts.label)return s.opts.label;
  if(s.opts.reason_mask)return '错因专项练习';
  if(s.opts.due_only)return '到期复习';
  if(s.opts.question_ids)return s.opts.review==='unfinished'?'补练未完成题目':'错题回顾';
  return modes[s.opts.mode];
}
function storageNotice(s){
  if(!s.memoryNotice){s.memoryNotice=true;toast('本机空间不足，请保留当前页面，等到保存完成');}
}
// 题号顺序只在开练时写一次。每个题库保留独立进度，0 代表跨题库练习。
function practiceIndex(){
  const record=readJson('practice');
  if(record?.slots)return record;
  // 兼容曾用一条记录保存全部题库进度的测试版本。
  if(record?.ids?.length)return {current:record.bank,slots:{[record.bank]:record}};
  return {current:null,slots:{}};
}
export function practiceProgress(bank){
  const r=practiceIndex().slots[bank];
  if(!r)return null;
  const total=r.total||r.ids?.length||0;
  const started=r.mode!=='order'||r.index>0||r.started||pref('practice_input_'+bank)||
      Object.keys(r.results||{}).length||Object.keys(r.answers||{}).length;
  return total&&started?{...r,total}:null;
}
export function forgetPractice(bank){
  const idx=practiceIndex();
  if(idx.slots[bank])queuePosition(bank,true);
  delete idx.slots[bank];
  if(String(idx.current)===String(bank))idx.current=null;
  save('practice',Object.keys(idx.slots).length?JSON.stringify(idx):null);
  for(const key of ['practice_deck_','practice_work_','practice_input_'])save(key+bank,null);
}
function remember(s,switching=false,selected=null){
  if(s.finished||isMemoReview(s))return;
  if(s.exam){save('exam_'+s.id,s.index);return;}
  if(!memorizing(s)&&!s.opts.shuffleSeed&&pref('practice_shuffle')==='yes'){
    s.opts.shuffleSeed=shuffleSeed();s.deckSaved=false;
  }
  const bank=memorizing(s)?'m'+s.bank:s.bank,index=practiceIndex();
  const previous=index.slots[bank];
  index.current=bank;
  index.slots[bank]={bank,mode:s.opts.mode,label:sessionName(s),index:s.index,total:s.questions.length,
    started:!!s.started,elapsed:Date.now()-s.start,...(s.todayOrigin?{todayOrigin:s.todayOrigin}:{})};
  if(switching){
    const held=switchPractice(bank,previous,selected,{ids:s.questions.map(q=>q.id),opts:s.opts},
      {answers:s.answers,results:s.results},index);
    s.deckSaved=true;s.workChanged=false;
    queuePosition(bank);
    if(held&&!selected)toast('原题组已保留在「多组进度」');
    return;
  }
  if(!s.deckSaved){
    const deck={ids:s.questions.map(q=>q.id),opts:s.opts};
    if(!saveJson('practice_deck_'+bank,deck))return storageNotice(s);
    s.deckSaved=true;s.workChanged=true;
  }
  if(s.workChanged){
    if(!saveJson('practice_work_'+bank,{answers:s.answers,results:s.results}))return storageNotice(s);
    s.workChanged=false;
    save('practice_input_'+bank,null);
  }
  if(!saveJson('practice',index))storageNotice(s);
  else if(s.started||s.index||s.opts.mode!=='order')queuePosition(bank);
}
async function restore(bank,selected=null){
  const index=practiceIndex();
  bank=bank??index.current;
  const entry=selected||index.slots[bank];
  if(!entry){toast('没有未完成的练习');return null;}
  const record=entry.ids?entry:{...entry,...readJson('practice_deck_'+bank),...readJson('practice_work_'+bank)};
  if(!record.ids?.length||!record.opts){if(!selected)forgetPractice(bank);toast('没有未完成的练习');return null;}
  const epoch=state.epoch,owner=state.profile;
  const stale=()=>epoch!==state.epoch||owner!==state.profile;
  state.loadingStudy=true;
  try{
    const opts={...record.opts},memo=opts.mode==='memorize';
    const d=await api('practice/start',{bank_id:Number(String(bank).replace(/^m/,'')),mode:memo?'memorize':'order',question_ids:record.ids,resume:true});
    if(stale())throw new DOMException('页面或账号已切换','AbortError');
    const current=new Map(d.questions.map(q=>[q.id,q]));
    const input=selected?selected.input:readJson('practice_input_'+bank);
    const review=opts.mode==='order'&&opts.review!=='unfinished'&&
      (record.label==='错题回顾'||(!record.label&&Array.isArray(opts.question_ids)));
    const questions=[],results={},answers={};
    let cursor=0,removed=0;
    for(const [i,id] of record.ids.entries()){
      const q=current.get(id);
      if(!q)continue;
      const result=record.results?.[id],saved=record.answers?.[id];
      const value=input?.id===id&&!result?input.value:saved;
      // 只剔除本机能确认的旧漏答。已答、已掌握和未提交的输入都保留。
      if((opts.mode==='wrong'||review)&&q.repaired_omission===true&&q.wrong_status===null&&
         !result&&!saved&&!value){removed++;continue;}
      if(i<record.index)cursor++;
      questions.push(q);
      if(result)results[id]=result;
      if(value)answers[id]=value;
    }
    if(!questions.length){
      if(!removed)throw Error('已找不到上次的题目');
      if(!selected)forgetPractice(bank);
      toast('已移除误计的未完成题目，这组没有需要重练的错题了');
      return null;
    }
    // 保留原题位置。当前题被剔除时优先落到下一题，末题被剔除则回到最后一题。
    if(review||Array.isArray(opts.question_ids))opts.question_ids=questions.map(q=>q.id);
    const restored={bank:d.bank_id,bankName:d.bank_name,opts,index:Math.min(cursor,questions.length-1),answers,questions,results,
      started:true,start:Date.now()-(record.elapsed||0),qStart:Date.now()};
    if(record.todayOrigin===dayKey())restored.todayOrigin=record.todayOrigin;
    if(memo)restored.conceal=pref('recallFirst')==='yes';
    remember(restored,!!selected,selected);return restored;
  }catch(e){if(!selected&&!stale()&&/不存|找不到/.test(e.message))forgetPractice(bank);throw e;}
  finally{state.loadingStudy=false;}
}
async function start(opts,beforeSave){
  if(state.loadingStudy)return;
  const epoch=state.epoch,owner=state.profile,origin=top(),review=opts.memoRetest===true;
  const todayOrigin=state.route==='today'?dayKey():null;
  state.loadingStudy=true;
  try{
    const data=await api('practice/start',review?{bank_id:opts.bank_id,mode:'order',question_ids:opts.question_ids}:opts);
    if(epoch!==state.epoch||owner!==state.profile||review&&origin!==top())return;
    if(!data.questions.length){
      if(opts.mode==='wrong'&&!opts.bank_id&&!opts.due_only&&!opts.reason_mask){clearSheets();go('wrong');}
      else toast(opts.mode==='unanswered'?'这个范围的题都练过了':opts.mode==='wrong'?'当前范围没有需要重练的错题':'当前范围暂无题目');
      return;
    }
    if(opts.label&&opts.question_ids){
      const byId=new Map(data.questions.map(q=>[q.id,q]));
      data.questions=opts.question_ids.map(id=>byId.get(id)).filter(Boolean);
      if(opts.label==='考后短练'&&data.questions.length!==opts.question_ids.length){
        toast('题目已变化，请重新打开考试报告');
        return;
      }
    }
    const old=sNow();
    if(review&&old&&state.route==='practice')remember(old);
    if(memorizing(old)&&opts.mode==='memorize'&&old.bank===data.bank_id)old.finished=true;
    // 报告和小结选定了完整题组。重复练这组题时，从第一题开始，避免跳过已有练习记录的题。
    let index=opts.question_ids?0:data.start_index||0;
    if(opts.mode==='memorize'&&(opts.review||opts.due_only)){
      const key='m'+data.bank_id,entry=practiceProgress(key),deck=readJson('practice_deck_'+key);
      if(entry&&deck?.ids)index=Math.max(0,data.questions.findIndex(q=>q.id===deck.ids[entry.index]));
    }
    const s={bank:data.bank_id,bankName:data.bank_name,opts,todayOrigin,questions:data.questions,index,conceal:opts.mode==='memorize'&&pref('recallFirst')==='yes',answers:{},results:{},start:Date.now(),qStart:Date.now()};
    remember(s,true);state.session=s;
    if(s.bank&&!review)save('bank',s.bank);
    beforeSave?.();clearSheets();go('practice');
  }finally{state.loadingStudy=false;}
}
state.start=start;
state.restoreGroup=restore;
async function chooseQuick(el) {
  if(state.loadingStudy)return;
  const mode=el.dataset.mode, bank=Number(el.dataset.bank);
  if(mode==='wrong')return start({mode:'wrong',bank_id:state.route==='home'?0:bank});
  if(!bank)return go('import');
  if(mode==='memorize'){
    if(practiceProgress('m'+bank)){
      state.session=await restore('m'+bank);
      if(state.session)return go('practice');
    }
    return start({bank_id:bank,mode});
  }
  if(mode==='order')return start({bank_id:bank,mode});
  const exam=mode==='exam';
  const [{banks},history]=await Promise.all([api('banks'),exam?api('exams?limit=0'):Promise.resolve({ongoing:[]})]);
  const list=banks.filter(b=>b.question_count);
  if(!list.length)return toast('请先导入或添加题目');
  const picked=list.find(b=>b.id===bank)||list[0];
  const ctx=sheet(modes[mode],'<div id="ongoingExam"></div>'+field('选择题库',select('runBank',list.map(b=>[b.id,`${b.name}（${b.question_count} 题）`]),picked.id))+
    (exam?'<div id="paperOptions"></div>':'')+
    `<div class="field"><span>${exam?'考试题量':'练习题量'}</span><div id="runCounts"></div></div>`+
    (exam?`<div class="field"><span>考试时长（分钟）</span>${chips('selectAmount',[5,10,15,30,60].map(d=>[d,d]),10,'','chips duration')}</div>`:'')+
    '<p class="hint-gap" id="runNote"></p><div id="paceTip" hidden></div>',{cls:exam?'exam-planner':'',footer:(exam?'<div class="mix-summary" role="status" hidden><b></b><small></small></div>':'')+btn('beginQuick',exam?'开始考试':'开始练习','play','primary',`data-mode="${mode}"`)});
  const update=()=>{
    const selected=list.find(b=>b.id===Number($('#runBank').value)),total=selected.question_count;
    const active=history.ongoing.find(e=>e.bank_id===selected.id);
    $('#ongoingExam').innerHTML=active?`<button class="inline-notice" data-act="goto" data-to="exam/${active.id}">${icon('history',20)}${active.remaining_sec?'继续上次考试':'查看到时试卷'} · 已答 ${active.answered} / ${active.total} 题 ${icon('next',16)}</button>`:'';
    const counts=(exam?[5,10,20,50]:[10,20,30,50]).filter(n=>n<total);
    $('#runCounts').innerHTML=chips('selectAmount',[...counts.map(n=>[n,n+' 题']),[0,'全部']],counts[0]||0);
    if(exam)loadPaper(ctx,selected.id,updateNote);
    ctx.total=total;updateNote();
  };
  $('#runBank').onchange=update;update();
}
function updateNote(ctx=top()){
  if(!ctx?.el?.isConnected)return;
  const root=ctx.el;
  const start=$('[data-act=beginQuick]',root);
  const note=$('#runNote',root), summary=$('.mix-summary',root);
  if(!start||!note)return;
  const pace=$('#paceTip',root);
  pace.hidden=true;
  const hint=(n,minutes,standard=false)=>{
    const per=60*minutes/n;
    if(!minutes||!n||per>=5)return;
    const bank=Number($('#runBank',root).value);
    pace.hidden=false;
    pace.innerHTML=`<b>平均每题只有 ${per.toFixed(2)} 秒</b><p>可以保留整卷，也可以先选一个短练习。</p>
      <div>${standard&&n>20?btn('shortExam','改为 20 题','','soft mini'):''}
      ${btn('start','顺序练习','','plain mini',`data-bank="${bank}"`)}
      ${btn('segments','分段续刷','','plain mini',`data-bank="${bank}"`)}</div>`;
  };
  if(summary)summary.hidden=!ctx.custom;
  note.hidden=!!ctx.custom;
  if(ctx.custom){
    const result=ctx.composer?.inspect();
    const error=result?.error||(!result?(ctx.loadingMix?'正在统计可用题量…':'请先获取可用题量'):'');
    start.disabled=!!error||ctx.starting===true;
    summary.classList.toggle('warning',!!error);
    if(!error)hint(result.total,result.duration);
    $('b',summary).textContent=error||`${result.total} 题 · ${result.max} 分 · ${result.duration} 分钟`;
    $('small',summary).textContent=error?'请调整组卷设置后再开始':'开考后离开页面仍会计时';
    return;
  }
  start.disabled=ctx.starting===true;
  const n=ctx.paper?26:Number($('#runCounts .on',root).dataset.value)||ctx.total;
  hint(n,Number($('.duration .on',root)?.dataset.value),!ctx.paper);
  note.textContent=`本次共 ${n} 道题。`+($('.duration',root)?'计时开始后，退出页面也会继续计时。':'先随机抽题，再按题型分组。同类题保持随机顺序。');
}
async function beginQuick(el){
  const ctx=top(),root=ctx.el;
  const bank_id=Number($('#runBank',root).value),count=Number($('#runCounts .on',root).dataset.value);
  if(el.dataset.mode!=='exam')return start({bank_id,count,mode:'random'});
  if(ctx.starting)return;
  const mix=ctx.custom?ctx.composer?.inspect():null;
  if(ctx.custom&&(!mix||mix.error)){updateNote(ctx);return toast(mix?.error||'请等待题型加载');}
  const body=mix?{custom:mix.custom,duration_min:mix.duration}:
    {count,duration_min:Number($('.duration .on',root).dataset.value),paper:planFor(ctx)};
  ctx.starting=true;el.disabled=true;
  const ticket=ctx.ticket;
  const composer=ctx.composer;
  try{
    const d=await api('exam/start',{bank_id,summary_only:true,...body});
    if(mix)composer.remember(mix);
    if(top()!==ctx || ctx.ticket!==ticket){
      toast('试卷已生成，可在首页继续考试');return;
    }
    save('bank',bank_id);clearSheets();go('exam/'+d.exam_id);
  }finally{ctx.starting=false;if(root.isConnected)updateNote(ctx);}
}
const hasTime=s=>Math.max(0, Math.ceil((s.deadline-Date.now())/1000));
// 未确认写入的答案保留为小草稿。到期仍只采用服务端在截止前收到的内容。
function syncExamDraft(s){
  const pending=Object.keys(s.pending).length?JSON.stringify(s.pending):null;
  if(!save('exam_pending_'+s.id,pending))storageNotice(s);
}
function forgetExam(id){
  for(const prefix of ['exam_','exam_pending_','exam_edits_'])save(prefix+id,null);
}
async function examPage(id){
  const d=await api('exam/'+Number(id));
  if(d.status==='submitted'){forgetExam(d.id);go('report/'+d.id,true);return;}
  if(!d.questions.length)return empty('error','这场考试的题目已被删除','请回到题库重新组卷。',btn('goto','回到首页','','primary','data-to="home"'));
  const s={exam:true,paper60:d.paper60,custom:d.custom,id:d.id,bank:d.bank_id,bankName:d.bank_name,questions:d.questions,answers:d.answers||{},index:Math.min(d.questions.length-1,Math.max(0,Number(pref('exam_'+d.id,0))||0)),
    results:{},deadline:Date.now()+d.remaining_sec*1000,queue:Promise.resolve(),dirty:{},pending:{},duration:d.duration_sec};
  s.edits=new Set(readJson('exam_edits_'+d.id,[]));
  const draft=readJson('exam_pending_'+d.id);
  if(draft&&d.remaining_sec>0){
    for(const q of s.questions){
      const entry=draft[q.id];
      if(typeof entry?.value!=='string'||entry.value===(s.answers[q.id]||''))continue;
      s.dirty[q.id]=s.pending[q.id]=entry;
      if(entry.value)s.answers[q.id]=entry.value;else delete s.answers[q.id];
    }
  }
  syncExamDraft(s);
  return studyPage(s);
}
async function practicePage(){
  let s=sNow();
  if(!s||s.exam||s.finished)s=await restore();
  if(!s){go('home',true);return;}
  return studyPage(s);
}
// 只扣除当前练习题在后台的时段，切题时重置起点，考试始终用绝对截止时间。
function pauseQuestion(s,hidden){
  if(s.exam||memorizing(s)||s.finished)return;
  if(hidden){
    if(!s.results[s.questions[s.index].id])s.hiddenAt??=Date.now();
  }else if(s.hiddenAt!=null){
    s.qStart+=Math.max(0,Date.now()-Math.max(s.hiddenAt,s.qStart));
    s.hiddenAt=null;
  }
}
function studyPage(s){
  return {html:'<div class="study" id="study"></div><p id="studyAnnouncement" class="study-sr-only" role="status" aria-live="polite" aria-atomic="true"></p>',mount(){
    state.session=s;s.space=state.profile;pauseQuestion(s,document.hidden);
    s.speech=mountSpeech(s);
    s.focus=mountFocus(s);
    s.nearby=neighborCache(s,(q,seed)=>({
      source:sourceLine(q,s),passage:passageView(q,s),stem:esc(q.stem),
      choices:['single','multiple','reading','cloze','listening','judge'].includes(q.qtype)?
        optionHtml(q,'',null,memorizing(s),seed):''
    }));
    if(memorizing(s))s.pace=mountMemoPace(s,{
      advance:()=>jump(s,s.index+1,false),
      reveal:()=>showRecall(s,false,true),
      restart:()=>showRecall(s,pref('recallFirst')==='yes'),
      selected:textSelected,
      announce:announceStudy
    });
    paint(s);
    const stopTiming=watchStudy(s);
    const releaseSwipe=bindStudySwipe(s,$('#study'));
    const tick=()=>{
      if(!s.exam||s.submitting||s!==sNow())return;
      const t=hasTime(s),label=$('#countdown');
      if(label){label.textContent=time(t);label.classList.toggle('low',t<=60);}
      if(t<=0&&!s.pausedRetry){clearSheets();submitExam(s,true).catch(fail);}
    };
    const change=e=>{
      if(s!==sNow())return;
      const hidden=document.hidden||e.type==='pagehide';
      pauseQuestion(s,hidden);
      if(hidden){remember(s);if(s.exam)flushPending(s);}else tick();
    };
    const handle= s.exam?setInterval(tick,400):null;
    document.addEventListener('visibilitychange',change);
    window.addEventListener('pagehide',change);
    window.addEventListener('pageshow',change);
    if(s.exam){if(hasTime(s))flushPending(s);tick();}
    return ()=>{
      clearInterval(handle);clearTimeout(s.nextTimer);clearTimeout(s.saveTimer);
      s.pace?.destroy();delete s.pace;
      s.speech?.destroy();delete s.speech;
      s.focus?.destroy();delete s.focus;
      s.nearby?.destroy();delete s.nearby;
      stopTiming();releaseSwipe();s.passageResize?.disconnect();stopListening();
      document.removeEventListener('visibilitychange',change);window.removeEventListener('pagehide',change);
      window.removeEventListener('pageshow',change);
      if(s===sNow()&&!s.finished){if(s.exam){syncExamDraft(s);flushPending(s);}remember(s);}
    };
  }};
}
function optionHtml(q,raw,r,readonly=false,seed=0){
  const selected=selections(q,raw);
  if(q.qtype==='translation')return translationEditor(raw,!!r,readonly);
  if(readonly&&q.qtype==='fill')return '';
  if(q.qtype==='fill')return `<div class="blanks">${selected.map((x,i)=>`<label><span>第 ${i+1} 空</span><input class="control blank" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="填写答案" data-blank="${i}" value="${esc(x)}" ${r?'readonly':''}></label>`).join('')}</div>`;
  const judge=q.qtype==='judge', multi=q.qtype==='multiple';
  const options=judge?[{key:'对',text:'正确'},{key:'错',text:'错误'}]:visibleOptions(q,seed);
  const shuffled=!judge&&options!==q.options;
  const hint=shuffled?`<p class="shuffle-note">${r?'核对时显示原题字母':'已打乱选项，核对时显示原题字母'}</p>`:'';
  return hint+`<div class="choices ${judge?'judge':''}">${options.map(({key,text},i)=>{
    const display=shuffled&&!r?String(i+1):key;
    const checked=multi?selected.includes(key):selected===key;
    const correct=r?.correct_answer.split(',').includes(key);
    const mode=r?(correct?'right':checked?'incorrect':''):checked?'chosen':'';
    const missed=correct&&multi&&!checked&&!readonly;
    const cue=!r?'':missed?'漏选':correct?(checked?'选对':'答案'):checked?'误选':'';
    const detail=correct?['正确答案',checked?'已选择':missed?'漏选':'']:r&&checked?['所选答案','错误']:[];
    const label=[judge?'':display,text,...detail].filter(Boolean).join('，');
    return `<button class="choice ${mode}" data-act="pick" data-key="${esc(key)}" aria-label="${esc(label)}" aria-pressed="${checked}" ${r||readonly?'disabled':''}>
      <span class="option-letter ${multi?'multi':''}">${judge?icon(key==='对'?'check':'close',19):esc(display)}</span><span class="option-text">${esc(text)}</span>
      <span class="choice-cue" aria-hidden="true">${cue}</span></button>`;
  }).join('')}</div>`;
}
function feedback(q,s,r,repaint=false){
  const written=['translation','word_bank','fill'].includes(q.qtype);
  const reward=isMemoReview(s)?(r.memoUnsaved?'记录未保存':r.is_correct?'复测通过':s.opts.variant?'还需巩固':'留在待背清单'):
    r.mastered_now?'连续答对 3 次，已掌握':r.wrong_status==='active'?(r.is_correct?`已连续答对 ${r.correct_streak} 次`:'已加入错题本，明天复习'):'';
  return `<div class="feedback surface ${r.is_correct?'correct':'incorrect'}${repaint?' study-repaint':''}" tabindex="-1">
    ${memorizing(s)?'':`<div class="verdict">${icon(r.is_correct?'verified':'error',23)}<h3>${q.qtype==='translation'?(r.is_correct?'自评基本正确':'自评需要复习'):r.is_correct?'回答正确':'回答错误'}</h3><span>${esc(reward)}</span></div>`}
    <div class="answer-row${written?' answer-copy':''}"><span>${q.qtype==='translation'?'参考译文':'正确答案'} <b>${esc(formatAnswer(q,r.correct_answer))}</b></span>${!r.is_correct&&q.qtype!=='translation'?`<span>你的答案 <b>${esc(formatAnswer(q,s.answers[q.id]))}</b></span>`:''}</div>
    ${!s.exam&&!memorizing(s)&&!isMemoReview(s)&&r.is_correct===false&&q.wrong_count>0&&answered(q,s.answers[q.id])?reasonPicker(q):''}
    <div class="analysis"><div class="between"><h3>解析</h3>${memorizing(s)?'':btn('studyNote',q.note?'查看笔记':'记笔记','note','plain')}</div><p>${esc(r.explanation||'这道题还没有解析。')}</p>
    ${q.knowledge?`<div class="tags">${q.knowledge.split(/[,，;；|]/).filter(Boolean).map(k=>tag(k.trim())).join('')}</div>`:''}</div>
    ${!s.exam&&q.passage?btn('studyEnglish','定位证据句与精听','text','soft full'):''}
    ${q.can_report?btn('reportQuestion','题目纠错','error','plain mini',`data-id="${q.id}"`):''}
    ${q.note?`<button class="note-preview" data-act="studyNote">${icon('note',17)}<span>${esc(q.note)}</span></button>`:''}
  </div>`;
}
function footer(s,q,r,oneHand,tools,hidden){
  const last=s.index===s.questions.length-1,memo=memorizing(s),review=isMemoReview(s);
  const menu=memo?'题目列表':'答题卡';
  function main(act,label,short,attrs='',ico=''){
    if(!tools.full||!short)return btn(act,label,ico,'primary',attrs);
    return `<button type="button" data-act="${act}" class="btn primary" aria-label="${label}" ${attrs}>
      <span>${label}</span><span class="compact-label">${short}</span></button>`;
  }
  let primary;
  if(s.exam&&last)primary=btn('turnIn','交卷','check');
  else if(memo||s.exam||r){
    const finish=memo?'完成背题':review?'完成复测':'完成练习';
    primary=main('move',last?finish:'下一题',last?'完成':'','data-by="1"',last?'check':'next');
  }else if(hidden)primary=main('showOptions','显示选项','选项');
  else{
    const label=q.qtype==='translation'?'核对译文':review?'核对答案':'提交答案';
    primary=main('grade',label,label.slice(0,2),answered(q,s.answers[q.id])?'':'disabled');
  }
  return `<div class="fixed"><div class="action-bar${oneHand?' hand-bar':''}${tools.full?' hand-full':''}">${iconBtn('move','back','上一题',`data-by="-1" ${s.index===0?'disabled':''}`)}
    ${oneHand?iconBtn('sheet','grid',menu)+tools.below:btn('sheet',menu,'grid','subtle')}${primary}</div></div>`;
}
function refreshPassage(article){
  const track=$('.article-track');if(!track)return;
  const length=article.scrollHeight-article.clientHeight;
  track.hidden=article.hidden||length<3;
  if(!track.hidden){
    const ratio=article.clientHeight/article.scrollHeight;
    const line=$('i',track);
    line.style.width=ratio*100+'%';
    line.style.transform='translateX('+100*article.scrollTop/article.clientHeight+'%)';
  }
}
function keepReading(s){
  const article=$('#articleText');
  if(article&&!article.hidden&&s.reading)s.reading.top=article.scrollTop;
}
// 同题重绘保留手动阅读位置。换空时只滚动材料内部，不移动答题页或抢夺键盘焦点。
function positionPassage(s,q,body){
  if(body.hidden)return;
  body.scrollTop=s.reading.top;
  if(s.reading.question!==q.id){
    const mark=$('mark',body);
    if(mark){
      const frame=body.getBoundingClientRect(),line=mark.getBoundingClientRect();
      if(line.top<frame.top+6||line.bottom>frame.bottom-6){
        body.scrollTop+=line.top-frame.top-(body.clientHeight-line.height)/2;
      }
    }
    s.reading.question=q.id;
  }
  s.reading.top=body.scrollTop;
}
function paint(s,scroll=false){
  const view=$('#study');if(!view||sNow()!==s||!s.nearby||s.space!==state.profile)return;
  const repaint=!!$('.exercise',view);keepReading(s);
  const q=s.questions[s.index],memo=memorizing(s),total=s.questions.length;
  const review=isMemoReview(s),oneHand=!review&&pref('oneHand')==='yes';
  const tools=studyToolbar(q,s.exam,oneHand,review);
  const r=memo?(s.conceal?null:{correct_answer:q.answer,explanation:q.explanation,is_correct:true}):s.results[q.id];
  const count=memo?'':`<span id="answeredCount">已答 ${progress(s)}</span>`;
  if(q.passage && s.reading?.text!==q.passage)s.reading={text:q.passage,top:0,folded:false};
  const word=q.qtype==='word_bank';
  if(word && (s.gap==null||s.gap>=q.blanks))s.gap=Math.max(0,blanks(q,s.answers[q.id]).findIndex(x=>!x));
  const hidden=!s.exam&&!r&&!s.answers[q.id]&&s.shownId!==q.id&&canHide(q)&&(review||pref('practice_hide_options')==='yes');
  const seed=!memo&&!s.exam&&!review&&pref('practice_shuffle')==='yes'?s.opts.shuffleSeed:0;
  const voice=s.speech?speechButton():'';
  const layout=s.nearby.get(seed);
  const prompt=hidden?`${word?`<h2 class="stem word-stem" tabindex="-1">${layout.stem}</h2>`:''}
    ${memo?`<button class="unfold-options" data-act="showOptions">${icon('down',18)}<span>显示选项</span></button>`:'<p class="unfold-hint">先回想答案，再点下方「显示选项」。</p>'}`:
    word?wordPrompt(s,q,s.answers[q.id],r,memo):!s.answers[q.id]&&!r&&layout.choices?layout.choices:optionHtml(q,s.answers[q.id],r,memo,seed);
  view.innerHTML=`<div class="study-bar${memo?' focus-memo':s.exam?' focus-exam':''}">
    <div class="study-header">${iconBtn('leaveStudy','back',s.exam?'离开考试':'退出练习')}
      <div><h1>${esc(sessionName(s))}</h1><span class="one-line">${esc(s.bankName)}</span></div>
      ${memo?memoPaceTools():''}${s.exam?`<button data-act="turnIn" class="timer" aria-label="交卷" aria-describedby="countdown">${icon('timer',17)}<b id="countdown">${time(hasTime(s))}</b><span>交卷</span></button>`:iconBtn('reading','text','阅读设置')}</div>
    <div class="study-progress"><button data-act="sheet" aria-label="打开${memo?'题目列表':'答题卡'}，当前第 ${s.index+1} 题，共 ${total} 题"><b>${s.index+1}</b> / ${total}</button>${meter(100*(s.index+1)/total)}
    ${memo?`<button class="top-recall" data-act="recall" aria-expanded="${!!r}">${r?'隐藏答案':'查看答案'}</button>`:
      s.exam?`<span class="exam-state">${count}<span class="autosave" id="saveStatus" role="status" aria-live="polite"></span></span>`:count}${focusButton(s.focus.active)}</div>
      ${memo?memoControls(s,q,voice):''}</div>
    <article class="exercise${memo?' reciting':''}${repaint?' study-repaint':''}"><div class="between tags">
      <div class="question-meta">${tag(types[q.qtype],'blue')}${review?'<span class="difficulty">复测不计成绩</span>':`<span class="difficulty">难度 ${q.difficulty}</span>`}</div>
      ${memo?'':voice}${tools.above}
      ${q.chapter&&q.chapter!==types[q.qtype]?`<p class="study-chapter">${esc(q.chapter)}</p>`:''}
    </div>
    ${layout.source}${listeningView(q,s)}
    ${layout.passage}
    ${word?'':`<h2 class="stem" tabindex="-1">${layout.stem}</h2>`}
    ${q.qtype==='multiple'&&!r&&!memo&&!hidden?`<p class="multi-hint">请选择所有符合条件的选项<span id="multiCount" aria-live="polite">已选 ${selections(q,s.answers[q.id]).length} 项</span></p>`:''}
    <div id="answerBox">${prompt}</div>
    ${memo?`<div class="between recall-tools"><small>背题不计入成绩</small>${btn('studyNote',q.note?'查看笔记':'记笔记','note','plain')}${!r?btn('recall','查看答案','','soft'):''}</div>`:''}</article>
    ${r?feedback(q,s,r,repaint)+(review?'':`<div class="review-tools post-study">${historyButton(q)}${labButton(q)}</div>`):''}
    ${footer(s,q,r,oneHand,tools,hidden)}`;
  bindListening(q,s,view);
  if(q.images)mountMedia(q,$('.exercise',view)).catch(fail);
  const article=$('#articleText',view);
  s.passageResize?.disconnect();
  if(article){
    positionPassage(s,q,article);refreshPassage(article);
    article.onscroll=()=>refreshPassage(article);
    if(window.ResizeObserver){s.passageResize=new ResizeObserver(()=>refreshPassage(article));s.passageResize.observe(article);}
  }
  const bookmark=$('.bookmark',view);
  if(bookmark)bookmark.innerHTML=icon('bookmark',22,q.bookmarked);
  for(const el of $$('.blank',view))el.addEventListener('input',()=>{
    if(s.sending||s.submitting||s.finished||s.exam&&!hasTime(s)){
      el.value=q.qtype==='translation'?s.answers[q.id]||'':selections(q,s.answers[q.id])[+el.dataset.blank]||'';return;
    }
    const values=$$('.blank',view).map(x=>x.value.trim());
    record(s,q,values.some(Boolean)?values.join(';'):'',true);
    const grade=$('[data-act="grade"]',view);if(grade)grade.disabled=!answered(q,s.answers[q.id]);
  });
  if(scroll)window.scrollTo(0,0);
  s.pace?.painted();
  s.speech?.painted(q,!!r);
}
function saveStatus(message,retry=false){
  const status=$('#saveStatus');if(!status)return;
  status.classList.toggle('retry',retry);
  status.textContent=message;
}
function record(s,q,value,editing=false){
  if(s.exam){
    const prev=s.answers[q.id]||'';
    if(prev===value)return;
    const wasDone=answered(q,prev);
    s.completed=progress(s)+Number(answered(q,value))-Number(wasDone);
    if(wasDone&&!s.edits.has(q.id)&&(!editing||s.editingId!==q.id)){
      s.edits.add(q.id);
      if(!saveJson('exam_edits_'+s.id,[...s.edits]))storageNotice(s);
    }
    s.editingId=editing?q.id:null;
  }
  if(value)s.answers[q.id]=value;else delete s.answers[q.id];
  if(isMemoReview(s))return;
  if(s.exam){
    s.dirty[q.id]=s.pending[q.id]={value};syncExamDraft(s);
    clearTimeout(s.saveTimer);
    saveStatus('正在保存…');
    if(editing&&hasTime(s)>1)s.saveTimer=setTimeout(()=>flushPending(s),160);else flushPending(s);
    $('#answeredCount').textContent='已答 '+progress(s);
  }else{
    s.workChanged=true;s.started=true;
    // 快速键入时只写眼前这一题，换题、交卷或退后台再合并为完整进度。
    if(!saveJson('practice_input_'+s.bank,{id:q.id,value}))storageNotice(s);
    else queuePosition(s.bank);
  }
}
// 单队列串行保存。切题、退后台和交卷前，将正在输入的填空一起保存。
function flushPending(s){
  clearTimeout(s.saveTimer);
  const entries=Object.entries(s.dirty);s.dirty={};
  if(!entries.length)return s.queue;
  s.queue=s.queue.then(async()=>{
    for(const [id,entry] of entries){
      if(s.pending[id]!==entry||s.finished||!hasTime(s))continue;
      try{
        await api(`exam/${s.id}/answer`,{question_id:Number(id),answer:entry.value});
        if(s.pending[id]!==entry)continue;
        delete s.pending[id];
        if(sNow()===s){
          syncExamDraft(s);
          if(!Object.keys(s.pending).length)saveStatus('答案已保存');
        }
      }catch(e){
        if(s.pending[id]!==entry)continue;
        s.dirty[id]=entry;
        if(sNow()===s)saveStatus('暂未保存，将在切题时重试',true);
      }
    }
  });
  return s.queue;
}

// 非必要动效不影响数据状态，也不推迟切题或判分。
function studyMotion(el,frames,duration=220){
  animate(el,frames,duration,'cubic-bezier(.2,.76,.22,1)');
}
function announceStudy(message){
  const live=$('#studyAnnouncement');if(live)live.textContent=message;
}
function keyboardFocused(el){
  if(!el||el!==document.activeElement)return false;
  try{return el.matches(':focus-visible');}catch{return false;}
}
function textSelected(){
  const selection=window.getSelection?.();
  return !!selection&&!selection.isCollapsed&&!!selection.toString();
}

// 只在题干的非交互区域识别明确的横向手势。监听保持 passive，交还滚动和系统返回。
function bindStudySwipe(s,view){
  if(!view)return ()=>{};
  let gesture=null;
  const point=(list,id)=>Array.from(list||[]).find(t=>t.identifier===id);
  function eligible(target){
    const el=target?.nodeType===3?target.parentElement:target;
    if(!el?.closest||!el.closest('.exercise')||el.closest('.article-view,.word-tray,.listening-player'))return false;
    if(el.closest('button,a,input,textarea,select,label,form,summary,[role="button"],[role="slider"],[contenteditable]:not([contenteditable="false"])'))return false;
    if(document.activeElement?.closest?.('input,textarea,select,[contenteditable]:not([contenteditable="false"])'))return false;
    // 保留嵌套横向滚动区域的原生手势。
    for(let node=el;node&&node!==view;node=node.parentElement){
      const overflow=getComputedStyle(node).overflowX;
      if(/^(auto|scroll|overlay)$/.test(overflow)&&node.scrollWidth>node.clientWidth+2)return false;
    }
    return true;
  }
  function blocked(){
    return sNow()!==s||!['practice','exam'].includes(state.route)||s.finished||s.sending||s.submitting||
      !!top()||document.hidden||s.exam&&!hasTime(s)||textSelected();
  }
  function start(e){
    cancel();
    if(e.touches.length!==1||blocked()||!eligible(e.target))return;
    const touch=e.touches[0],edge=36;
    if(touch.clientX<edge||touch.clientX>window.innerWidth-edge)return;
    gesture={id:touch.identifier,x:touch.clientX,y:touch.clientY,scroll:window.scrollY,
      started:Date.now(),index:s.index,question:s.questions[s.index],page:$('.exercise',view)};
  }
  function cancel(){
    const g=gesture;gesture=null;
    if(!g?.drag||!g.page?.isConnected)return;
    const el=g.page,from={transform:el.style.transform,opacity:el.style.opacity};
    el.style.transform='';el.style.opacity='';
    animate(el,[from,{transform:'none',opacity:1}],285,'cubic-bezier(.17,.86,.23,1.1)');
  }
  function move(e){
    if(!gesture)return;
    if(e.touches.length!==1)return cancel();
    const touch=point(e.touches,gesture.id);if(!touch)return cancel();
    const dx=touch.clientX-gesture.x,dy=touch.clientY-gesture.y;
    if(Math.abs(window.scrollY-gesture.scroll)>3||Math.abs(dy)>16&&Math.abs(dy)>=Math.abs(dx))return cancel();
    if(reduced()||!gesture.page||Math.abs(dx)<8&&!gesture.drag)return;
    if(!gesture.drag){
      if(Math.abs(dx)<Math.abs(dy)*1.6||blocked())return;
      gesture.drag=true;stop(gesture.page);
    }
    const boundary=dx>0?s.index===0:s.index===s.questions.length-1;
    // 边界提供较小的阻力反馈，避免暗示末题还能滑动提交。
    const shift=Math.sign(dx)*Math.min(boundary?13:60,Math.abs(dx)*(boundary ? .10 : .31));
    gesture.page.style.transform=`translate3d(${shift}px,0,0)`;
    gesture.page.style.opacity=String(1-Math.abs(shift)/370);
  }
  function end(e){
    const start=gesture;
    if(!start||e.touches.length||blocked()||s.index!==start.index||s.questions[s.index]!==start.question)return cancel();
    const touch=point(e.changedTouches,start.id);if(!touch)return cancel();
    const dx=touch.clientX-start.x,dy=touch.clientY-start.y;
    const minimum=Math.max(64,Math.min(82,window.innerWidth*.19));
    if(Date.now()-start.started>1200||Math.abs(window.scrollY-start.scroll)>3||
      Math.abs(dx)<minimum||Math.abs(dx)<Math.abs(dy)*1.6)return cancel();
    const index=s.index+(dx<0?1:-1);
    if(index<0||index>=s.questions.length||!jump(s,index))return cancel();
    gesture=null;
  }
  view.addEventListener('touchstart',start,{passive:true});
  window.addEventListener('touchmove',move,{passive:true});
  window.addEventListener('touchend',end,{passive:true});
  window.addEventListener('touchcancel',cancel,{passive:true});
  return ()=>{
    cancel();view.removeEventListener('touchstart',start);
    window.removeEventListener('touchmove',move);window.removeEventListener('touchend',end);
    window.removeEventListener('touchcancel',cancel);
  };
}

function changeWord(el,action){
  const s=sNow(),q=s.questions[s.index];
  if(q.qtype!=='word_bank'||memorizing(s)||s.sending||s.results[q.id]||s.submitting||s.finished||s.exam&&!hasTime(s))return;
  const values=blanks(q,s.answers[q.id]),key=el.dataset.key;
  if(s.paper60&&key){
    const used=usedWords(s,q)?.get(key);
    if(used)return toast('第 '+used+' 题已选此词，请先在该题改选或撤回');
  }
  if(action==='select')s.gap=Number(el.dataset.index);
  else{
    if(action==='erase')values[s.gap]='';
    else if(values.includes(key)){s.gap=values.indexOf(key);values[s.gap]='';}
    else{
      values[s.gap]=key;
      const next=values.findIndex((v,i)=>i>s.gap&&!v),empty=values.indexOf('');
      if(empty>=0)s.gap=next>=0?next:empty;
    }
    record(s,q,values.some(Boolean)?values.join(';'):'',true);
  }
  const focus=keyboardFocused(el);
  $('#answerBox').innerHTML=wordPrompt(s,q,s.answers[q.id],null,false);
  const grade=$('[data-act="grade"]');if(grade)grade.disabled=!answered(q,s.answers[q.id]);
  const current=$('.word-hole.next');
  if(focus)$(action==='select'?'.word-hole.next':action==='erase'?'.word-hole.next':`.word-chip[data-key="${key}"]`)?.focus({preventScroll:true});
  if(action==='select'&&current)announceStudy(`当前第 ${s.gap+1} 空`);
  else announceStudy(`已填 ${values.filter(Boolean).length} 空，共 ${q.blanks} 空`);
}
function pick(el){
  const s=sNow(),q=s.questions[s.index];
  if(memorizing(s)||s.results[q.id]||s.sending||s.submitting||s.exam&&!hasTime(s))return;
  const key=el.dataset.key;
  let val=key;
  if(q.qtype==='multiple'){
    const arr=selections(q,s.answers[q.id]);
    val=(arr.includes(key)?arr.filter(k=>k!==key):arr.concat(key)).sort().join(',');
  }
  record(s,q,val);
  const keys=val?val.split(','):[];
  for(const option of $$('.choice')){
    const selected=keys.includes(option.dataset.key);
    option.classList.toggle('chosen',selected);option.setAttribute('aria-pressed',selected);
  }
  const count=$('#multiCount');if(count)count.textContent=`已选 ${keys.length} 项`;
  const grade=$('[data-act="grade"]');if(grade)grade.disabled=!answered(q,val);
  haptic('select');
  const on=keys.includes(key);
  studyMotion($('.option-letter',el),[
    {transform:'scale(.91)'},{transform:'scale(1.10)',offset:.55},{transform:`scale(${on?1.045:1})`}
  ],200);
}
async function grade(el){
  const s=sNow(),q=s.questions[s.index];
  if(s.finished||memorizing(s)||!answered(q,s.answers[q.id])||s.results[q.id]||s.sending)return;
  const focusResult=keyboardFocused(el),review=isMemoReview(s);
  const current=()=>s===sNow()&&s.space===state.profile;
  const visible=()=>current()&&s.nearby&&state.route==='practice'&&s.questions[s.index]===q;
  s.sending=true;el.disabled=true;
  try{
    const payload={question_id:q.id,answer:s.answers[q.id],mode:s.opts.review==='night'?'night':s.opts.mode,time_ms:Math.max(0,(s.hiddenAt??Date.now())-s.qStart)};
    let r;
    if(review){
      const check=await api('practice/check',{question_id:q.id,answer:payload.answer});
      if(!visible())return;
      r={correct_answer:check.answer,is_correct:check.is_correct,explanation:check.explanation};
    }else r=await api('practice/answer',payload);
    if(r.needs_review||review&&q.qtype==='translation'){
      if(!visible())return;
      const checked=await reviewTranslation(q,payload.answer,r);
      if(typeof checked!=='boolean'||!visible())return;
      if(review)r.is_correct=checked;
      else r=await api('practice/answer',{...payload,self_check:checked});
    }
    if(!current())return;
    s.completed=progress(s)+1;
    if(review){
      r.memoUnsaved=!(s.opts.variant?recordTransfer(s.bank,q.id,r.is_correct):recordMemoCheck(q,r.is_correct));
    }else q.wrong_count=r.wrong_count;
    s.results[q.id]=r;s.workChanged=true;s.started=true;remember(s);
    if(!visible())return;
    paint(s);
    const fb=$('.feedback');
    announceStudy(`第 ${s.index+1} 题，${r.is_correct?'回答正确':'回答错误'}。`);
    haptic(r.is_correct?'confirm':'reject');
    studyMotion(fb,[{opacity:.7,transform:'translateY(8px)'},{opacity:1,transform:'translateY(0)'}],220);
    for(const option of $$('.choice.right, .choice.incorrect'))studyMotion(option,[
      {opacity:.82,transform:'translateY(3px)'},{opacity:1,transform:'translateY(0)'}
    ],180);
    if(focusResult)fb?.focus({preventScroll:true});
    // 尽量同时露出判定和解析首行。遇到长答案时优先从判定区开头读起。
    const footer=$('.study .fixed'),bar=$('.study-bar'),analysis=fb&&$('.analysis p',fb);
    if(footer&&bar&&analysis){
      const bottom=footer.getBoundingClientRect().top;
      const header=Math.max(0,bar.getBoundingClientRect().bottom);
      const line=parseFloat(getComputedStyle(analysis).lineHeight)||28;
      const shift=Math.min(analysis.getBoundingClientRect().top+line+8-bottom,fb.getBoundingClientRect().top-header-10);
      if(shift>0)window.scrollBy({top:shift,behavior:reduced()?'auto':'smooth'});
    }
    if(!review&&q.qtype!=='translation'&&r.is_correct&&pref('auto')==='yes'&&s.index<s.questions.length-1){
      s.nextTimer=setTimeout(()=>{if(!top()&&sNow()===s&&state.route==='practice'&&!document.hidden)jump(s,s.index+1,false);},1400);
    }
  }finally{s.sending=false;el.disabled=false;}
}

function jump(s,index,manual=true){
  if(index<0||index>=s.questions.length||s.submitting||s.sending)return false;
  s.editingId=null;
  const previous=s.index,direction=Math.sign(index-s.index),active=document.activeElement;
  const restoreFocus=keyboardFocused(active)&&!!active.closest?.('#study');
  clearTimeout(s.nextTimer);
  if(s.exam)flushPending(s);
  if(direction)s.shownId=null;
  s.index=index;s.gap=null;s.conceal=memorizing(s)&&pref('recallFirst')==='yes';s.qStart=Date.now();
  s.hiddenAt=null;pauseQuestion(s,document.hidden);remember(s);paint(s,true);
  if(direction){
    if(manual)haptic('page');
    const ratio=(previous+1)/(index+1);
    studyMotion($('.study-progress .meter i'),[{transform:`scaleX(${ratio})`},{transform:'scaleX(1)'}],245);
    const frames=[{opacity:.8,transform:`translate3d(${direction*16}px,0,0)`},{opacity:1,transform:'translate3d(0,0,0)'}];
    studyMotion($('.exercise'),frames,190);
    studyMotion($('.feedback'),frames,190);
  }
  announceStudy(`第 ${s.index+1} 题，共 ${s.questions.length} 题，${types[s.questions[s.index].qtype]||'题目'}。`);
  if(restoreFocus)$('.stem')?.focus({preventScroll:true});
  return true;
}
// 可跨页显示同组题号。旧版随机断点若仍为混排，原样显示并保持草稿位置。
function randomRanges(questions){
  const ranges=new Map();
  for(let i=0;i<questions.length;i++){
    const type=questions[i].qtype;
    if(i&&questions[i-1].qtype===type)continue;
    if(ranges.has(type))return null;
    ranges.set(type,{first:i,last:questions.length-1});
    if(i)ranges.get(questions[i-1].qtype).last=i-1;
  }
  return ranges.size>1?ranges:null;
}
function cells(s,first,ids,ranges){
  const indexes=ids||Array.from({length:Math.min(s.questions.length-first,100)},(_,i)=>first+i);
  return indexes.map(index=>{
    const q=s.questions[index],r=s.results[q.id];
    const status=memorizing(s)?memoStatus(q):'';
    const kind=status?'memo-'+status:s.exam?(answered(q,s.answers[q.id])?'answered':''):r?(r.is_correct?'right':'incorrect'):s.answers[q.id]?'draft':'';
    const current=index===s.index;
    const label=memorizing(s)?({seen:'看过',pending:'待背',passed:'复测通过'})[status]||'未看':({right:'答对',incorrect:'答错',answered:'已答',draft:'已有答案，未提交'})[kind]||'未答';
    const group=ranges?.get(q.qtype);
    let heading='';
    if(group&&(index===first||index===group.first)){
      const span=group.first===group.last?group.last+1:`${group.first+1} 至 ${group.last+1}`;
      heading=`<div class="random-section" role="heading" aria-level="3"><b>${esc(types[q.qtype]||'其他题型')}${index>group.first?'（续）':''}</b><span>第 ${span} 题</span></div>`;
    }
    return heading+`<button class="cell ${kind} ${current?'current':''}" data-act="jump" data-index="${index}" ${current?'aria-current="step"':''} aria-label="第 ${index+1} 题，${label}${current?'，当前题':''}">${index+1}</button>`;
  }).join('');
}
function answerSheet(filter='all'){
  if(typeof filter!=='string')filter='all';
  const s=sNow();
  if(!s||s.finished||s.submitting)return;
  if(s.sending)return toast('正在判分，请稍候');
  clearTimeout(s.nextTimer);
  const n=s.questions.length,from=Math.floor(s.index/100)*100;
  const summary=memorizing(s)?memoSummary(s.bank):null;
  const checks={empty:[],partial:[],flagged:[],edited:[]};
  if(s.exam)s.questions.forEach((q,i)=>{
    const answer=s.answers[q.id];
    if(!answered(q,answer))checks[partialAnswer(q,answer)?'partial':'empty'].push(i);
    if(q.flagged)checks.flagged.push(i);
    if(s.edits.has(q.id))checks.edited.push(i);
  });
  const labels={empty:'未答',partial:'部分作答',flagged:'存疑',edited:'改过'};
  const filters=s.exam?chips('checkFilter',[['all','全部'],...Object.entries(checks).map(([k,v])=>[k,labels[k]+' '+v.length])],filter,'','check-filters'):'';
  const ctx=sheet(memorizing(s)?'题目列表':'答题卡',`${memorizing(s)?`<div class="between study-sheet-summary"><b>第 ${s.index+1} / ${n} 题</b>${s.bank?btn('reciteAll','从头背全库','','soft'):btn('jump','回到第一题','','soft','data-index="0"')}</div>`:`<div class="between study-sheet-summary"><b>已答 ${progress(s)} / ${n}</b>
    <span class="map-legend">${s.exam?'<i class="answered"></i>已答':'<i class="right"></i>答对<i class="incorrect"></i>答错<i class="draft"></i>待提交'}<i></i>未答</span></div>`}
    ${summary?`<button class="memo-map" data-act="memoQueue" data-bank="${s.bank}"><span>看过 ${summary.seen}</span><span>待背 ${summary.pending}</span><span>复测通过 ${summary.passed}</span>${icon('next',16)}</button>`:''}
    <div class="study-locate"><label for="studyQuestionNumber">跳至题号</label><input class="control" type="number" inputmode="numeric" id="studyQuestionNumber" min="1" max="${n}" step="1" value="${s.index+1}" aria-describedby="studyLocateStatus">${btn('studyLocate','跳转','','soft')}</div>
    <p class="study-locate-status" id="studyLocateStatus" role="status" aria-live="polite"></p>
    ${filters}
    ${n>100?field('题号范围',select('range',[],from)):''}
    <div class="cells" role="group" aria-label="题目列表"></div>`,{cls:'study-sheet',footer:btn(s.exam?'turnIn':'finish',s.exam?'交卷':memorizing(s)?'结束本轮背题':isMemoReview(s)?'结束复测':'结束本轮练习')});
  const range=$('#range',ctx.el);
  const ranges=s.opts?.mode==='random'&&!s.exam?randomRanges(s.questions):null;
  const draw=(key,initial=false)=>{
    const ids=checks[key], page=initial&&ids?.includes(s.index)?Math.floor(ids.indexOf(s.index)/100):0;
    const count=ids?ids.length:n;
    if(range){
      range.closest('.field').hidden=count<=100;
      range.replaceChildren(...Array.from({length:Math.ceil(count/100)},(_,i)=>new Option(`第 ${i*100+1} 至 ${Math.min(count,i*100+100)} 项`,String(i*100))));
      range.value=String(ids?page*100:initial?from:0);
    }
    const paintCells=()=>{
      const start=Number(range?.value)||0;
      $('.cells',ctx.el).innerHTML=count?cells(s,start,ids?.slice(start,start+100),ranges):'<p class="check-empty">没有符合条件的题目</p>';
    };
    if(range)range.onchange=paintCells;
    paintCells();
  };
  ctx.filter=el=>{mark(el);draw(el.dataset.value);};
  draw(filter,true);
  const input=$('#studyQuestionNumber',ctx.el);
  input.addEventListener('input',()=>{input.removeAttribute('aria-invalid');$('#studyLocateStatus',ctx.el).textContent='';});
  input.addEventListener('keydown',e=>{if(e.key==='Enter'&&!e.isComposing){e.preventDefault();locateQuestion();}});
  $('.current',ctx.el)?.scrollIntoView({block:'nearest'});
}
function locateQuestion(){
  const s=sNow(),ctx=top();
  if(!s||!ctx?.el?.classList.contains('study-sheet'))return;
  const input=$('#studyQuestionNumber',ctx.el),value=Number(input.value);
  if(!Number.isInteger(value)||value<1||value>s.questions.length){
    input.setAttribute('aria-invalid','true');
    $('#studyLocateStatus',ctx.el).textContent=`请输入 1 至 ${s.questions.length} 之间的整数题号。`;
    input.focus();return;
  }
  dismiss();jump(s,value-1);
}
async function leaveStudy(el){
  const s=sNow();if(!s||s.submitting||s.sending)return;
  if(!el&&s.focus?.active){s.focus.toggle();return;}
  clearTimeout(s.nextTimer);
  if(s.exam){
    if(!await ask('暂时离开考场？','倒计时会继续。可在首页或考试记录中继续作答。','离开'))return;
    await flushPending(s);
    if(Object.keys(s.dirty).length&&hasTime(s)){toast('答案尚未保存，请重试','error');return;}
  }
  remember(s);state.session=null;
  go(s.opts?.variant?s.opts.variant+'/'+s.bank:s.todayOrigin?'today':s.exam?'home':s.bank?'bank/'+s.bank:isMemoReview(s)?'home':'wrong',true);
}
async function finishPractice(){
  const s=sNow();
  if(!s||s.exam||s.finished)return;
  if(s.sending)return toast('正在判分，请稍候');
  clearTimeout(s.nextTimer);
  if(memorizing(s)||isMemoReview(s)){
    const review=isMemoReview(s);
    if(!review&&s.index+1<s.questions.length&&!await ask('结束本轮背题？','结束将清除本轮背题位置。点左上角返回可保留进度。','结束背题'))return;
    if(s!==sNow()||s.space!==state.profile)return;
    s.finished=true;haptic('finish');
    if(!review)forgetPractice('m'+s.bank);
    state.session=null;clearSheets();
    const to=s.opts.variant?s.opts.variant+'/'+s.bank:s.todayOrigin?'today':s.bank?'bank/'+s.bank:review?'home':'wrong';
    if(!s.opts.variant&&!s.todayOrigin&&memoSummary(s.bank).pending){
      window.addEventListener('tsview',e=>{
        if(s.space===state.profile&&e.detail===to.split('/')[0])openMemoQueue(s.bank).catch(fail);
      },{once:true});
    }
    go(to,true);
    toast(review?`本轮复测通过 ${Object.values(s.results).filter(r=>r.is_correct).length} 题`:'本轮背题已完成');
    return;
  }
  const n=progress(s),total=s.questions.length;
  if(n<total){
    const drafts=s.questions.filter(q=>!s.results[q.id]&&s.answers[q.id]).length;
    const note=drafts?`其中 ${drafts} 题已填写答案，结束后将丢弃这些草稿。`:'';
    if(!await ask('结束本轮练习？',`本轮已答 ${n} 题，还有 ${total-n} 题未提交。${note}本轮正确率仅统计已提交的题目。`,'结束练习'))return;
    if(s!==sNow()||s.finished||s.sending)return;
  }
  if(!await saveSprint(s))return;
  s.finished=true;s.elapsed=Math.round((Date.now()-s.start)/1000);forgetPractice(s.bank);clearSheets();
  haptic('finish');go('practice-end',true);
}
async function submitExam(s,auto=false){
  if(s.submitting||s.finished)return;
  s.submitting=true;s.pausedRetry=false;clearSheets();
  try{
    await flushPending(s);
    const answers=Object.fromEntries(s.questions.map(q=>[q.id,s.answers[q.id]||'']));
    s.report=await api(`exam/${s.id}/submit`,{answers});
    s.finished=true;forgetExam(s.id);
    if(auto)toast('时间到，已自动交卷');
    if(s===sNow()&&state.route==='exam'){if(!auto)haptic('finish');go('report/'+s.id,true);}
  }catch(err){
    s.pausedRetry=auto;
    const status=await api('exam/'+s.id).catch(()=>null);
    if(status?.status==='submitted'){s.report=status.report;s.finished=true;forgetExam(s.id);go('report/'+s.id,true);return;}
    if(auto)sheet('交卷未完成',`<p class="body-copy">${esc(err.message)}。已保留作答记录，请重试。</p>`,{blocked:true,footer:btn('retrySubmit','重新交卷')});
    else fail(err);
  }finally{s.submitting=false;}
}
async function turnIn(){
  const s=sNow(),n=progress(s),total=s.questions.length;
  if(!s.exam||s.submitting)return;
  const hasTranslation=s.questions.some(q=>q.qtype==='translation'&&answered(q,s.answers[q.id]));
  const partial=s.questions.filter(q=>partialAnswer(q,s.answers[q.id])).length;
  const left=total===n?'全部完成。':`还有 ${total-n} 题未完成。${partial?'其中 '+partial+' 题只填了一部分。':''}未完成的题目得 0 分，不加入错题本，交卷后可补练。`;
  const flagged=s.questions.filter(q=>q.flagged).length;
  const text=`已答 ${n} 题，${left}${flagged?'存疑 '+flagged+' 题。':''}交卷后不能修改答案。${hasTranslation?'已作答的翻译题请在成绩页自评。':''}`;
  const ctx=sheet('确认交卷？',`<p class="body-copy">${esc(text)}</p>${btn('checkBeforeSubmit','打开答题卡检查','search','plain full')}`,
    {center:true,footer:btn('dismiss','取消','','subtle')+btn('confirm','交卷')});
  const result=await ctx.done;
  if(sNow()!==s||s.finished||s.submitting)return;
  if(result==='check'){
    clearSheets();
    return answerSheet(partial?'partial':n<total?'empty':flagged?'flagged':s.edits.size?'edited':'all');
  }
  if(result===true)return submitExam(s);
}
export function noteDraft(q){
  return pref('note_draft_'+q.id,q.note||'');
}
export function saveNoteDraft(q,value){
  return save('note_draft_'+q.id,value===q.note?null:value);
}
export function clearNoteDraft(id,value){
  if(pref('note_draft_'+id)===value)save('note_draft_'+id,null);
}
async function note(){
  const s=sNow(),q=s.questions[s.index];clearTimeout(s.nextTimer);
  const initial=noteDraft(q);
  const ctx=sheet('我的笔记',area('noteBody',initial,'写下思路或易错点…',6)+'<div class="note-status" role="status">自动保存</div>',{footer:btn('dismiss','完成')});
  const text=$('#noteBody',ctx.el),label=$('.note-status',ctx.el);text.maxLength=2000;text.focus();
  let timer,writes=Promise.resolve(),edited=initial!==q.note;
  if(edited)label.textContent='已恢复本机草稿';
  function store(){
    if(!edited)return;edited=false;
    const value=text.value;
    writes=writes.then(async()=>{
      try{
        const r=await api('questions/'+q.id,{note:value},'PATCH');
        q.note=r.question.note;clearNoteDraft(q.id,value);
        if(text.value===value)label.textContent='已保存';
      }catch(e){edited=true;label.textContent='未能保存，稍后重试';fail(e);}
    });
  }
  text.oninput=()=>{
    edited=true;label.textContent='正在保存…';
    if(!save('note_draft_'+q.id,text.value))storageNotice(s);
    clearTimeout(timer);timer=setTimeout(store,360);
  };
  const onHide=()=>{if(document.hidden)store();};
  document.addEventListener('visibilitychange',onHide);
  window.addEventListener('pagehide',store);
  window.addEventListener('tsbeforelock',store);
  await ctx.done;clearTimeout(timer);
  document.removeEventListener('visibilitychange',onHide);
  window.removeEventListener('pagehide',store);
  window.removeEventListener('tsbeforelock',store);
  store();await writes;
  if(s===sNow()&&s.questions[s.index]===q)paint(s);
}
function switchPref(el,name){
  const yes=pref(name)!=='yes';
  if(save(name,yes?'yes':'no'))el.setAttribute('aria-checked',yes);
  else toast('本机空间不足，未能更新设置');
  return pref(name)==='yes';
}
function showRecall(s,conceal,automatic=false){
  s.conceal=conceal;
  paint(s);
  announceStudy(conceal?'已隐藏答案':'正确答案 '+s.questions[s.index].answer);
  if(automatic){
    // 长材料、翻译和填空的答案可能在屏幕下方。只在确实被遮住时移动到答案处。
    const target=$('.exercise .choice.right')||$('.feedback');
    const bounds=target?.getBoundingClientRect(),bar=$('.study-bar'),foot=$('.study .fixed');
    if(bounds&&bar&&foot){
      const start=Math.max(0,bar.getBoundingClientRect().bottom)+10;
      const end=foot.getBoundingClientRect().top-10;
      const shift=bounds.top<start?bounds.top-start:Math.min(bounds.top-start,Math.max(0,bounds.bottom-end));
      if(Math.abs(shift)>1)window.scrollBy({top:shift,behavior:reduced()?'auto':'smooth'});
    }
  }
}
function reading(){
  const s=sNow(),review=isMemoReview(s);
  const ctx=sheet('阅读设置',
    `<div class="between"><b>题目字号</b><span id="fontVal">${pref('font',18)} px</span></div>
    <div class="range-box"><span>小</span><input type="range" id="fontRange" min="16" max="25" step="1" aria-label="题目字号" value="${esc(pref('font',18))}"><span>大</span></div>
    <div class="reading-demo">阅读以下材料，选出最恰当的一项。</div>
    ${review?'':toolbarSettings()}
    ${review?'':memorizing(s)?`<div class="between auto-next"><span>先背后看</span><button role="switch" aria-label="先背后看" aria-checked="${pref('recallFirst')==='yes'}" class="switch" data-act="recallFirst"></button></div>
    <small>先回想再查看。开启定时后，最后三分之一的时间自动显示答案。</small>`:`<div class="between auto-next"><span>答对后自动下一题</span><button role="switch" aria-label="答对后自动下一题" aria-checked="${pref('auto')==='yes'}" class="switch" data-act="autoNext"></button></div>
    <small>答对后停留 1.4 秒，再进入下一题。</small>`}
    ${aidSettings(memorizing(s),review)}`,{footer:btn('dismiss','完成')});
  $('#fontRange',ctx.el).oninput=e=>{save('font',e.target.value);$('#fontVal',ctx.el).textContent=e.target.value+' px';applyPrefs();};
}
function ring(value,label,total=100){
  const arc=value>0?`<circle cx="77" cy="77" r="68" pathLength="100" stroke-dasharray="${100*value/total} 100"/>`:'';
  return `<div class="score-ring"><svg viewBox="0 0 154 154" aria-hidden="true"><circle cx="77" cy="77" r="68"/>${arc}</svg>
  <div>${value==null?'<strong class="no-grade">暂无成绩</strong>':'<strong>'+Number(value)+'</strong>'}<span>${label}</span></div></div>`;
}
function practiceEnd(){
  const s=sNow();
  if(!s?.finished || s.exam){go('home',true);return;}
  const n=progress(s),right=Object.values(s.results).filter(v=>v.is_correct).length,pct=n?Math.round(right/n*1000)/10:null;
  const wrongIds=s.questions.filter(q=>s.results[q.id]&&!s.results[q.id].is_correct).map(q=>q.id);
  state.retryIds={bank:s.bank,ids:wrongIds};
  return header('练习小结','','','home')+`<section class="surface score-card">
    ${ring(pct,n?'正确率 %':'本轮未提交答案')}<h2>${esc(s.bankName)}</h2><p>${esc(sessionName(s))}</p>
    <div class="spread">${metric(n,'已答')}${metric(right,'答对')}${metric(time(s.elapsed),'用时')}</div></section>
    <div class="result-actions">${btn('again',s.opts.question_ids?'再练这组题':'再练一组','refresh','primary full')}
    ${s.opts.label?.startsWith('分段练习')?btn('segments','查看分组进度','history','soft full',`data-bank="${s.bank}"`):''}
    ${nightSummary(s)}
    ${s.todayOrigin?btn('goto','回到今日备考','calendar','soft full','data-to="today"'):''}
    ${wrongIds.length?btn('retryWrong',`重练本轮错题 · ${wrongIds.length} 题`,'wrong','soft full'):''}
    ${btn('goto','返回首页','','plain full','data-to="home"')}</div>`;
}
function breakdown(list){
  return `<div class="surface breakdown">${list.map(t=>`<div><span>${esc(t.name)}</span>${meter(t.correct*100/t.total)}<b>${t.correct} / ${t.total}</b></div>`).join('')}</div>`;
}
function errorBatch(list,offset=0){
  const next=offset+30;
  return list.slice(offset,next).map(q=>`<details class="surface review-detail"><summary>${esc(q.stem)}${icon('down',17)}</summary>
    ${passageView(q)}${(q.options||[]).map(o=>`<p>${esc(o.key)}. ${esc(o.text)}</p>`).join('')}
    <div class="answer-row"><span>你的答案 <b>${esc(formatAnswer(q,q.user_answer))}</b></span><span>正确答案 <b>${esc(formatAnswer(q,q.answer))}</b></span></div>
    <p>${esc(q.explanation||'暂无解析')}</p></details>`).join('')+
    (list.length>next?btn('moreErrors','再看 '+Math.min(30,list.length-next)+' 道错题','','subtle full',`data-offset="${next}"`):'');
}
async function report(id,from,page){
  const returnTo=from==='history'?'history/'+(Number(page)||1):'home';
  const epoch=state.epoch;
  // 刚交卷时直接复用同一份报告。重开历史卷再读本机数据库，旧版格式由服务统一归一化。
  const s=sNow();
  const d=s?.finished&&s.exam&&s.id===Number(id)&&s.report?
    {id:s.id,bank_id:s.bank,bank_name:s.bankName,report:s.report}:await api('exam/'+Number(id));
  if(epoch!==state.epoch)return;
  if(s===sNow()&&s?.exam&&s.id===d.id)state.session=null;
  if(d.status==='ongoing'){go('exam/'+d.id,true);return;}
  forgetExam(d.id);
  const r=d.report;
  const max=r.max_score||100,pending=r.pending||0;
  const missing=r.unanswered_ids.length,partial=r.incomplete_ids?.length||0;
  const graded=r.graded_count??(r.total-missing-pending),correct=r.graded_correct??r.correct_count;
  const errors=graded-correct;
  const status=pending?'还有 '+pending+' 道翻译待自评':!r.custom&&max===60?'客观题 '+r.objective_points+' 分 · 翻译 '+(r.score-r.objective_points)+' 分':r.score>=max*.6?'已及格':'未及格';
  state.retryIds={bank:d.bank_id,ids:r.wrong_ids,unanswered:r.unanswered_ids,errors:r.wrong_list};
  const canRetry=d.bank_name&&r.wrong_ids?.length;
  const makeup=missing&&d.bank_name?btn('retryUnanswered','补练未完成题目','',canRetry?'soft full':'primary'):'';
  const details=partial?`未答 ${missing-partial} 题，部分作答 ${partial} 题。`:'';
  const wrongs=errorBatch(r.wrong_list||[]);
  const review=wrongs||(graded>0&&correct===r.total?empty('verified','全部答对了','可以换个题库再试试。'):
    empty('text',errors?'暂无错题详情':'暂无错题',errors?'本场答错 '+errors+' 题。':graded?'已判分的题目均已答对。':'本场还没有已判分的题目。'));
  const basis=graded?`正确率只统计已判分的 ${graded} 题。`:'尚无已判分的题目。';
  const html=header('考试报告','',iconBtn('goto','history','考试记录','data-to="history"'),returnTo)+
    `<div class="split"><div><section class="surface score-card exam-score">${ring(r.score,(pending?'已得 / ':'分 / ')+max,max)}<h2>${esc(d.bank_name||'已删除的题库')}</h2>
    <p>${status} · ${esc((r.submitted_at||d.submitted_at||'').slice(0,16))}</p>
    <div class="spread">${metric(correct,'答对')}${metric(errors,'答错')}${metric(missing,'未完成')}</div>
    <div class="spread">${metric(graded?percent(r.accuracy):'—','已作答正确率')}${metric(time(r.duration_sec),'用时')}</div>
    <p class="score-note">总分按全卷 ${r.total} 题计算。${basis}${details}${missing?'未完成的题目不加入错题本。':''}</p>
    ${canRetry?makeup:''}</section>
    ${translatedReport(r,d.id)}${d.bank_name?'<div data-exam-focus></div>':''}
    ${r.by_type?.length?section('题型分析')+breakdown(r.by_type):''}</div>
    <div>${r.by_knowledge?.length?section('知识点分析')+breakdown(r.by_knowledge):''}
    ${section(`错题回顾（${errors}）`)}${review}</div></div>
    <div class="fixed"><div class="action-bar">${btn('goto','首页','','subtle','data-to="home"')}${canRetry?btn('retryWrong','重练本场错题'):makeup||btn('goto','查看题库','','primary','data-to="banks"')}</div></div>`;
  return {html,mount:root=>mountExamFocus(root,d.id,d.bank_id)};
}
window.addEventListener('tsview',e=>{if(!['report','practice-end'].includes(e.detail))state.retryIds=null;});
pages({practice:practicePage, 'practice-end':practiceEnd, exam:examPage, report});
actions({
  start:el=>{const d=el.dataset;return start({bank_id:+d.bank,mode:d.mode||'order',count:d.count?+d.count:undefined,chapter:d.chapter,knowledge:d.knowledge,review:d.review,due_only:d.due==='true',reason_mask:+d.reasonMask||undefined});},
  resumePractice:async el=>{
    if(state.loadingStudy)return;
    const restored=await restore(+el.dataset.bank);
    if(!restored)return refresh(false);
    state.session=restored;clearSheets();go('practice');
  },
  checkBeforeSubmit:()=>dismiss("check"),checkFilter:el=>top()?.filter(el),
  shortExam:()=>{$('#runCounts [data-value="20"]',top().el)?.click();},
  quick:chooseQuick,beginQuick,selectAmount:el=>{mark(el);updateNote();},pick,grade,sheet:answerSheet,
  selectGap:el=>changeWord(el,'select'),eraseGap:el=>changeWord(el,'erase'),chooseWord:el=>changeWord(el,'choose'),
  fullPassage:()=>{const s=sNow();clearTimeout(s.nextTimer);openPassage(s.questions[s.index]);},
  foldPassage:el=>{const s=sNow(),body=$('#articleText');if(!s.reading||!body)return;
    if(!body.hidden)keepReading(s);body.hidden=s.reading.folded=!body.hidden;el.setAttribute('aria-expanded',!body.hidden);
    positionPassage(s,s.questions[s.index],body);refreshPassage(body);
  },
  recallFirst:el=>{const yes=switchPref(el,'recallFirst'),s=sNow();if(memorizing(s)){s.conceal=yes;paint(s);s.pace?.reset();}},
  recall:()=>{const s=sNow();if(!memorizing(s))return;s.pace?.manualReveal();showRecall(s,!s.conceal);},
  speakStudy:()=>sNow()?.speech?.toggle(),
  speechAuto:el=>switchPref(el,'practice_speech_auto'),
  showOptions:el=>{
    const s=sNow();if(!s||s.exam||!el.isConnected)return;
    const focus=keyboardFocused(el);
    s.shownId=s.questions[s.index].id;paint(s);
    if(focus)($('#answerBox button:not(:disabled)')||$('.stem'))?.focus({preventScroll:true});
  },
  hideOptions:el=>{
    switchPref(el,'practice_hide_options');
    const s=sNow();
    if(state.route==='practice'&&s&&!isMemoReview(s)){s.shownId=null;paint(s);}
  },
  shuffleOptions:el=>{
    const on=switchPref(el,'practice_shuffle'),s=sNow();
    if(state.route!=='practice'||!s||memorizing(s)||isMemoReview(s))return;
    if(on){s.opts.shuffleSeed=shuffleSeed();s.deckSaved=false;remember(s);}
    paint(s);
  },
  reciteAll:()=>start({mode:'memorize',bank_id:sNow().bank}),
  studyLocate:locateQuestion,
  jump:el=>{dismiss();jump(sNow(),+el.dataset.index);},
  move:el=>{const s=sNow(),index=s.index+Number(el.dataset.by);return index===s.questions.length?finishPractice():jump(s,index);},
  leaveStudy,turnIn,retrySubmit:()=>submitExam(sNow(),true),finish:finishPractice,
  studyBookmark:async el=>{
    const s=sNow();clearTimeout(s.nextTimer);const q=s.questions[s.index];
    const r=await api('questions/'+q.id,{bookmarked:!q.bookmarked},'PATCH');
    q.bookmarked=r.question.bookmarked;el.innerHTML=icon('bookmark',22,q.bookmarked);
    el.classList.toggle('saved',q.bookmarked);el.setAttribute('aria-pressed',q.bookmarked);el.setAttribute('aria-label',q.bookmarked?'取消收藏':'收藏题目');
    toast(q.bookmarked?'已收藏':'已取消收藏');
  },
  studyNote:note,reading,editStudyToolbar:()=>editToolbar(paint),autoNext:el=>switchPref(el,'auto'),oneHand:el=>{
    switchPref(el,'oneHand');if(state.route==='practice'&&sNow())paint(sNow());
  },
  again:()=>sNow()?.finished&&start(replayOptions(sNow())),
  moreErrors:el=>{el.outerHTML=errorBatch(state.retryIds.errors,+el.dataset.offset);},
  retryWrong:()=>state.retryIds?.ids?.length&&start({bank_id:state.retryIds.bank,mode:'order',question_ids:state.retryIds.ids}),
  retryUnanswered:()=>state.retryIds?.unanswered?.length&&start({bank_id:state.retryIds.bank,mode:'order',question_ids:state.retryIds.unanswered,review:'unfinished'}),
});
