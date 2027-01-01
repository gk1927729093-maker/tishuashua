import { $, $$, actions, api, ask, btn, dismiss, fail, modes, number, pref, refresh, save, sheet, state, toast, top, types } from './kit.js';
import { savePortable, readPortable, offerAudio } from './portable-file.js';
import { layout, templates } from './composer.js';

const has=(o,k)=>Object.prototype.hasOwnProperty.call(o,k);
const check=ok=>{if(!ok)throw Error('学习设置或草稿格式不正确，请检查备份文件。');};
const object=v=>{check(v&&typeof v==='object'&&!Array.isArray(v));return v;};
const list=v=>{check(Array.isArray(v));return v;};
const text=v=>{check(typeof v==='string');return v;};
const integer=(v,min=1,max=Number.MAX_SAFE_INTEGER)=>{
  check(Number.isSafeInteger(v)&&v>=min&&v<=max);return v;
};
const numericKey=k=>{check(String(+k)===k);return integer(+k);};
const slotBank=k=>{check(/^m?(0|[1-9]\d*)$/.test(k));return integer(+k.replace(/^m/,''),0);};
const pairs=v=>Object.entries(object(v)).map(([k,x])=>[numericKey(k),x]);
const preferences=[['subject','season_subject'],['budget','season_budget'],['bank','bank']];
function read(key,fallback){
  const value=pref(key);
  if(value===null)return fallback;
  try{return JSON.parse(value);}catch{throw Error('本机有无法读取的学习草稿，请先检查。');}
}
function practiceIndex(){
  const practice=read('practice',{slots:{}});
  if(practice.ids)return {current:practice.bank,slots:{[practice.bank]:practice}};
  object(practice.slots);
  return practice;
}

// 按后端给出的可迁移题库及题号读取当前学习空间。不同步凭据、反馈草稿和文件路径。
export function collectPortable(index){
  const plans=read('season_courses',[]),groups={},layouts={},exams={},notes={},practice=practiceIndex(),allowed=new Set(index.banks);
  const data={v:1,plans,groups,layouts,templates:{},exams,notes,practice:{current:practice.current,slots:{}}};
  for(const [field,key] of preferences){
    const value=pref(key);
    if(value!==null)data[field]=Number(value);
  }
  for(const bank of index.banks){
    const group=read('season_groups_'+bank),draft=read('exam_layout_'+bank),saved=read('exam_templates_'+bank);
    if(group)groups[bank]=group;
    if(draft)layouts[bank]=draft;
    if(saved?.length)data.templates[bank]=saved;
  }
  for(const id of Object.keys(index.questions)){
    const note=pref('note_draft_'+id);
    if(note!==null)notes[id]=note;
  }
  for(const id of Object.keys(index.exams)){
    const pos=pref('exam_'+id),edits=read('exam_edits_'+id),pending=read('exam_pending_'+id);
    if(pos!==null||edits||pending)exams[id]={index:Number(pos),edits:edits||[],pending:pending||{}};
  }
  for(const [k,entry] of Object.entries(practice.slots)){
    const bank=slotBank(k);
    if(bank&&!allowed.has(bank))continue;
    const deck=entry.ids?entry:read('practice_deck_'+k),work=entry.ids?entry:read('practice_work_'+k,{});
    if(!deck?.ids?.length)continue;
    data.practice.slots[k]={index:entry.index,label:entry.label,elapsed:entry.elapsed,started:entry.started,
      ids:deck.ids,opts:deck.opts,answers:work.answers||{},results:work.results||{},input:read('practice_input_'+k)};
  }
  return project(data,index,allowed).data;
}

function result(r){
  object(r);check(typeof r.is_correct==='boolean');
  const out={is_correct:r.is_correct,correct_answer:text(r.correct_answer),mastered_now:r.mastered_now===true};
  if(['active','mastered'].includes(r.wrong_status))out.wrong_status=r.wrong_status;
  for(const k of ['wrong_count','correct_streak','mastery'])if(r[k]!=null)out[k]=integer(r[k],0);
  return out;
}
function position(entry,bank,question){
  const raw=list(object(entry).ids),ids=raw.map(question),opts=object(entry.opts);
  check(ids.length&&ids.length===new Set(ids).size);
  check(has(modes,text(opts.mode))&&opts.mode!=='exam');
  const settings={mode:opts.mode,bank_id:bank};
  for(const k of ['label','chapter','knowledge'])if(opts[k])settings[k]=text(opts[k]);
  if(opts.qtype){check(has(types,text(opts.qtype)));settings.qtype=opts.qtype;}
  if(opts.review){
    check(['mastered','star','wrong','doubt','night','unfinished'].includes(opts.review));
    settings.review=opts.review;
  }
  if(opts.reason_mask)settings.reason_mask=integer(opts.reason_mask,1,15);
  if(opts.due_only===true)settings.due_only=true;
  if(opts.count)settings.count=integer(opts.count);
  if(Array.isArray(opts.question_ids))settings.question_ids=ids;
  if(entry.label==='考后短练'||entry.label==='隔夜复测'){
    settings.label=entry.label;settings.question_ids=ids;
    if(entry.label==='隔夜复测')settings.review='night';
  }
  const answers={},results={},values=object(entry.answers),graded=object(entry.results);
  for(let i=0;i<ids.length;i++){
    const a=values[raw[i]],r=graded[raw[i]];
    if(a!=null)answers[ids[i]]=text(a);
    if(r!=null)results[ids[i]]=result(r);
  }
  const slot={ids,opts:settings,label:text(entry.label||opts.label||modes[opts.mode]),
    started:entry.started===true,index:integer(entry.index,0,ids.length-1),elapsed:integer(entry.elapsed||0,0),answers,results};
  if(entry.input){
    check(raw.includes(entry.input.id));
    slot.input={id:question(entry.input.id),value:text(entry.input.value)};
  }
  return slot;
}

// 序列化和恢复共用字段白名单。源机只能带出自己的题库，新机只接受后端匹配成功的编号。
function project(src,index,allowed){
  const missing=Symbol();
  let skipped=0;
  const mapped=(kind,id,bank)=>{
    integer(id);
    const target=allowed&&kind==='banks'?allowed.has(id):index[kind][id];
    if(!target||allowed&&bank&&target!==bank)throw missing;
    return allowed?id:integer(target);
  };
  const bank=id=>mapped('banks',id),question=id=>mapped('questions',id);
  const include=fn=>{try{fn();}catch(e){if(e!==missing)throw e;skipped++;}};
  const data={v:1,plans:[],groups:{},layouts:{},templates:{},exams:{},notes:{},practice:{current:null,slots:{}}};
  check(object(src).v===1);
  check(Object.keys(src).every(k=>has(data,k)||['subject','bank','budget'].includes(k)));
  for(const k of ['subject','bank'])if(src[k])include(()=>{data[k]=bank(src[k]);});
  if(src.budget!=null)data.budget=integer(src.budget,1,720);
  for(const p of list(src.plans??[]))include(()=>{
    const id=bank(object(p).id),date=text(p.date);
    check(/^\d{4}-\d\d-\d\d$/.test(date)&&Number.isFinite(Date.parse(date))&&new Date(date).toISOString().slice(0,10)===date);
    data.plans.push({id,date,target:integer(p.target,1,720),reserve:integer(p.reserve,0,60),archived:p.archived===true});
  });
  for(const [id,g] of pairs(src.groups??{}))include(()=>{
    const b=bank(id),q=x=>mapped('questions',x,id);
    const groups=list(object(g).groups).map(group=>list(group).filter(x=>!allowed||index.questions[x]===id).map(q));
    data.groups[b]={size:integer(g.size,1,500),groups};
  });
  for(const [id,value] of pairs(src.layouts??{}))include(()=>{data.layouts[bank(id)]=layout(value);});
  for(const [id,value] of pairs(src.templates??{}))include(()=>{data.templates[bank(id)]=templates(value);});
  for(const [id,note] of pairs(src.notes??{}))include(()=>{data.notes[question(id)]=text(note);});
  for(const [id,item] of pairs(src.exams??{}))include(()=>{
    const exam=mapped('exams',id),q=x=>mapped('questions',x,index.exams[id]);
    const pending={};
    for(const [qid,draft] of pairs(object(item).pending))pending[q(qid)]={value:text(object(draft).value)};
    data.exams[exam]={index:integer(item.index,0),edits:list(item.edits).map(q),pending};
  });
  const practice=object(src.practice??{slots:{}});
  for(const [key,item] of Object.entries(object(practice.slots)))include(()=>{
    const old=slotBank(key),b=old?bank(old):0,memo=key.startsWith('m'),dest=memo?'m'+b:b;
    const slot=position(item,b,x=>mapped('questions',x,old));
    check(memo===(slot.opts.mode==='memorize'));
    data.practice.slots[dest]=slot;
    if(key===String(practice.current))data.practice.current=dest;
  });
  return {data,skipped};
}

// 只合并计划列表与断点索引。一个断点的题序、判分和输入必须一起保留或一起恢复。
export function preparePortable(local,stats){
  const owner=state.profile,{data,skipped}=project(local,stats),changes=new Map();
  let conflicts=0,count=0;
  const occupied=k=>pref(k)!==null||changes.has(k);
  const stage=(key,value)=>{
    const before=pref(key),after=typeof value==='string'?value:JSON.stringify(value);
    changes.set(key,{before,after});
  };
  const add=(key,value)=>{
    if(occupied(key)){conflicts++;return;}
    stage(key,value);count++;
  };
  for(const [field,key] of preferences){
    if(data[field]!=null)add(key,data[field]);
  }
  for(const [id,g] of pairs(data.groups))add('season_groups_'+id,g);
  for(const [id,g] of pairs(data.layouts))add('exam_layout_'+id,g);
  for(const [id,items] of pairs(data.templates)){
    const key='exam_templates_'+id,local=read(key,[]),names=new Set(templates(local).map(t=>t.name));
    const incoming=items.filter(t=>!names.has(t.name));
    conflicts+=items.length-incoming.length;
    if(incoming.length){stage(key,[...local,...incoming]);count+=incoming.length;}
  }
  for(const [id,note] of pairs(data.notes))add('note_draft_'+id,note);
  const plans=list(read('season_courses',[])),original=plans.length,existing=new Set(plans.map(p=>p.id));
  for(const p of data.plans){
    if(existing.has(p.id)){conflicts++;continue;}
    existing.add(p.id);plans.push(p);count++;
  }
  if(plans.length!==original)stage('season_courses',plans);
  const fresh=new Set(stats.fresh_exams);
  for(const [id,item] of pairs(data.exams)){
    if(!fresh.has(id)||['exam_','exam_pending_','exam_edits_'].some(p=>occupied(p+id))){conflicts++;continue;}
    stage('exam_'+id,item.index);
    if(item.edits.length)stage('exam_edits_'+id,item.edits);
    if(Object.keys(item.pending).length)stage('exam_pending_'+id,item.pending);
    count++;
  }
  const practice=practiceIndex(),pending=read('practice_pending',{});
  let changed=false;
  for(const [k,slot] of Object.entries(data.practice.slots)){
    if(practice.slots[k]||pending[k]||['practice_deck_','practice_work_','practice_input_'].some(p=>occupied(p+k))){
      conflicts++;continue;
    }
    const {ids,opts,answers,results,input,label,index,started,elapsed}=slot;
    const bank=k.startsWith('m')?k:Number(k);
    stage('practice_deck_'+k,{ids,opts});
    stage('practice_work_'+k,{answers,results});
    if(input)stage('practice_input_'+k,input);
    practice.slots[k]={bank,mode:opts.mode,label,index,total:ids.length,started,elapsed};
    if(practice.current==null&&bank===data.practice.current)practice.current=bank;
    changed=true;count++;
  }
  if(changed)stage('practice',practice);

  function verify(){
    if(state.profile!==owner)throw Error('学习空间已切换，请重新选择备份。');
    for(const [key,{before}] of changes)if(pref(key)!==before)throw Error('本机记录已变化，请重新选择备份。');
  }
  function preflight(){
    verify();
    if(!changes.size)return;
    let size=0;
    for(const [key,{before,after}] of changes)size+=Math.max(0,after.length-(before?.length||0))+(before===null?key.length+32:0);
    // 只试写等量空白，文件中的内容要等本机数据库事务成功后才会写入。
    const probe='season_portable_check_'+Date.now();
    if(occupied(probe))throw Error('正在检查本机空间，请稍后再试。');
    if(!save(probe,' '.repeat(size)))throw Error('本机剩余空间不足，尚未恢复。请释放空间后重试。');
    save(probe,null);
  }
  function commit(){
    verify();
    const written=[];
    for(const [key,{after}] of changes){
      if(!save(key,after)){
        for(const k of written.reverse())save(k,changes.get(k).before);
        throw Error('本机空间不足，学习设置和草稿未能写入。');
      }
      written.push(key);
    }
  }
  return {count,conflicts,skipped,preflight,commit};
}

const scopeNotice='访客的作答、错题、收藏和笔记随文件迁移。已登录请先同步，再在新机登录同一账号恢复这些资料。';
const examNotice='非广场题库的试卷记录和未交卷草稿随迁，考试仍按原开考时间计时。';
const limit=local=>{
  if(new TextEncoder().encode(JSON.stringify(local)).byteLength>4*1024*1024)
    throw Error('学习设置和草稿超过 4 MB，请先完成部分未结束的练习。');
};
const active=ctx=>ctx.owner===state.profile&&ctx===top()&&ctx.el.isConnected;
function busy(ctx,message=''){
  ctx.blocked=!!message;
  for(const el of $$('button,input',ctx.el))el.disabled=!!message;
  $('[role=status]',ctx.el).textContent=message;
}
function portable(){
  const ctx=sheet('离线换机',`<div class="portable">
    <p class="portable-private">备份含个人数据、草稿和计划，请私下保管。不会导出广场材料、登录凭据和密钥。</p>
    <p>${scopeNotice}</p><p>${examNotice}</p>
    <label><span>携带个人题库<small>包括自己创建和导入的题库。关闭后，新机需先有对应题库。</small></span>
      <input id="portableBanks" type="checkbox" checked></label>
    <label><span>携带本机配图<small>包含图片时，备份文件会更大。</small></span>
      <input id="portableMedia" type="checkbox"></label>
    <p>导出时可附上原录音，也可跳过。新机选择备份文件后，先核对再恢复。</p>
    <input id="portableFile" type="file" accept=".tssbackup,.json,application/json" hidden>
    <div role="status"></div></div>`,
    {footer:btn('portablePick','选择文件','folder','subtle')+btn('portableExport','导出备份','upload')});
  ctx.owner=state.profile;
  $('#portableFile',ctx.el).onchange=e=>{
    const file=e.target.files[0];e.target.value='';
    if(file&&active(ctx))preview(ctx,file).catch(fail);
  };
}
async function portableExport(){
  const ctx=top();
  if(!active(ctx)||ctx.blocked)return;
  const media=$('#portableMedia',ctx.el).checked,include_banks=$('#portableBanks',ctx.el).checked;
  busy(ctx,'正在整理当前学习空间…');
  try{
    const index=await api('portable/index');
    if(!active(ctx))return;
    const local=collectPortable(index);limit(local);
    const {bundle,summary}=await api('portable/export',{local,media,include_banks});
    if(!active(ctx))return;
    busy(ctx,'请选择保存位置');
    await savePortable(bundle);
    if(active(ctx))toast(`备份已保存，包含 ${number(summary.banks)} 套题库的资料`);
  }finally{busy(ctx);}
}
async function preview(origin,file){
  busy(origin,'正在核对题库和草稿…');
  try{
    const bundle=await readPortable(file);
    if(!active(origin))return;
    const {stats,local,token}=await api('portable/preview',{bundle});
    if(!active(origin))return;
    limit(local);
    const plan=preparePortable(local,stats);
    const rows=[['新增题库',stats.added_banks],['匹配题目',stats.matched],['跳过题目',stats.skipped],
      ['保留本机',stats.conflicts+plan.conflicts],['作答记录',stats.records],['试卷',Object.keys(stats.exams).length],
      ['卡片',stats.cards],['存疑题',stats.flags],['隔夜复测',stats.night],['配图',stats.images],
      ['设置与草稿',plan.count],['未匹配项',plan.skipped],['已存在',stats.duplicates],
      ['缺失广场题库',stats.missing_plaza],['跳过卡片',stats.excluded_cards]]
      .filter(([,n],i)=>i<4||n);
    const warning=[
      stats.missing_plaza&&'请先登录原账号，重新下载缺少的广场题库，再选择同一份迁移文件恢复。',
      (stats.missing_banks>stats.missing_plaza||!stats.missing_plaza&&(stats.missing_banks||stats.skipped||plan.skipped))&&
        '部分资料无法匹配，请先恢复对应题库，再重新选择备份文件。',
      stats.excluded_cards&&'涉及受限材料或关联题目缺失的卡片会跳过。'
    ].filter(Boolean).map(t=>`<p class="portable-warn">${t}</p>`).join('');
    const ctx=sheet('核对迁移内容',`<div class="portable">
      <p>将恢复到${state.profile?'当前登录账号的':'本机访客'}学习空间。遇到冲突保留本机已有内容。</p>
      ${warning}<div class="portable-stats">${rows.map(([name,n])=>`<div><span>${name}</span><b>${number(n)}</b></div>`).join('')}</div>
      <p>${scopeNotice}</p><p>${examNotice}</p><div role="status"></div></div>`,
      {footer:btn('dismiss','取消','','subtle')+btn('portableRestore','保留本机并恢复')});
    ctx.owner=origin.owner;
    ctx.restore=async()=>{
      if(!active(ctx)||ctx.blocked)return;
      if(!await ask('确认恢复？','只补充可匹配的资料，保留本机已有内容。请确认当前学习空间无误。','确认恢复')||!active(ctx))return;
      plan.preflight();
      busy(ctx,'正在恢复，请留在此页…');
      try{
        await api('portable/restore',{bundle,token});
        try{plan.commit();}
        catch(e){throw Error('题库资料已恢复。'+e.message+'请核对本机进度，保留原备份。');}
        if(!active(ctx))return;
        dismiss(undefined,true);dismiss();refresh();
        toast('已恢复可匹配的资料，原有数据保留');
        await offerAudio();
      }finally{busy(ctx);}
    };
  }finally{busy(origin);}
}
actions({portable,portableExport,portablePick:()=>$('#portableFile',top().el).click(),portableRestore:()=>top().restore()});
