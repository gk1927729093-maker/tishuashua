import { $,actions,api,btn,chips,dismiss,empty,esc,field,header,icon,iconBtn,input,link,number,pages,percent,pref,readJson,refresh,save,saveJson,section,sheet,state,toast,top } from './kit.js';
import { allocate,dailyTime,dayKey } from './season-core.js';
import { pacePlan } from './forecast.js';
import { composeDay } from './coach-core.js';
import { activeSubjects,selectedSubject,remainingPlan,sameSet,windowKey } from './season.js';
import { getMemoPassed,getMemoPending,startMemoReview } from './memo-review.js';

const taskInfo={
  pace:['考前推演','calendar','按剩余学习日和各题型用时调整，优先安排新题和需巩固的题组'],
  night:['隔夜复测','history','昨天留下的错题与存疑题，先检验一次'],
  weak:['易错专练','target','优先到期、反复误选和仍有疑问的题'],
  fresh:['补齐新题','banks','按原题序往前练，保留整篇材料'],
  recall:['稍后再背','bookmark','只核对记忆，不改变成绩'],
  spot:['无提示抽查','verified','回想以前答过的题，不计入正式作答']
};
const focuses=[['steady','均衡安排'],['mistakes','主攻易错'],['coverage','优先新题']];
const fmt=s=>s<60?s+' 秒':Math.floor(s/60)+' 分钟'+(s%60?' '+s%60+' 秒':'');
const focusMode=()=>focuses.find(([k])=>k===pref('season_intent'))?.[0]||'steady';

function analysisHtml(data){
  const metric=(name,v)=>`<div><span>${name}</span>
    <b>${v.total?percent(v.correct*100/v.total):'—'}</b><small>${v.total?'答对 '+number(v.correct)+' / '+number(v.total)+' 次':'暂无记录'}</small></div>`;
  return `<div class="coach-pair">${metric('首次正确率',data.first)}${metric('重复正确率',data.repeat)}</div>
    <small>每题首条有效作答计入首次。后续每次提交计入重复，未答和背题不计入。</small>
    ${data.traps.length?`<button data-act="coachTraps">${icon('target',18)}<b>反复误选的选项</b><span>查看${data.traps.length===20?'前 20':data.traps.length}题</span>${icon('next',16)}</button>`:''}`;
}
export async function mountAnalysis(el){
  if(!el)return;
  try{
    const data=await api('season/insights');
    if(!el.isConnected)return;
    el.innerHTML=analysisHtml(data);
    const button=$('[data-act=coachTraps]',el);
    if(button)button.open=()=>showTraps(data.traps);
  }catch{if(el.isConnected)el.innerHTML=btn('reloadCoach','重新读取作答统计','refresh','plain full')}
}
function showTraps(items){
  const ctx=sheet('反复误选的选项',`<p class="coach-tip">同一道题至少两次选中同一个错误选项。只使用留有当时参考答案、且答案仍一致的本机记录。</p>
    <div class="coach-traps">${items.map((t,i)=>`<button data-act="trapDetail" data-at="${i}"><small>${esc(t.name)} · 误选 ${esc(t.key)} 共 ${number(t.times)} 次</small><span>${esc(t.stem)}</span>${icon('next',17)}</button>`).join('')}</div>`,
    {footer:btn('trapSet','重练这 '+items.length+' 题','play','primary full')});
  ctx.ids=items.map(t=>t.id);
  ctx.run=()=>state.start({bank_id:items.every(t=>t.bank===items[0].bank)?items[0].bank:0,
    mode:'order',question_ids:ctx.ids,label:'易混选项专练'});
}
function chooseTime(){
  const ctx=sheet('今天还能学多久？',
    field('可用分钟',input('todayMinutes','','例如 40','type="number" inputmode="numeric" min="1" max="720" step="1"'),
      '仅调整今天接下来的时间。明天继续使用原来的每日目标。'),
    {footer:btn('coachNormal','按原计划','','subtle')+btn('coachApply','重新安排')});
  const box=$('#todayMinutes',ctx.el);
  ctx.commit=()=>setTime(Number(box.value));
  box.onkeydown=e=>{if(e.key==='Enter'){e.preventDefault();ctx.commit().catch(()=>toast('暂时无法读取用时'))}};
}
async function setTime(value){
  const ctx=top(),token=state.epoch;
  if(value===null){
    if(!save(windowKey,null))return toast('本机空间不足');
  }else{
    if(!Number.isInteger(value)||value<1||value>720)return toast('请填写 1 至 720 的整数分钟');
    const clock=await api('season/today');
    if(token!==state.epoch||ctx!==top())return;
    if(!saveJson(windowKey,{day:dayKey(),base:remainingPlan(clock).used,cap:value*60}))return toast('未能保存本次时长');
  }
  if(ctx)dismiss();
  refresh();
}

const taskLabel=kind=>kind==='night'?'隔夜复测':taskInfo[kind][0]+' · '+dayKey();
const formal=kind=>kind!=='recall'&&kind!=='spot';
function taskRow(t,i){
  const [name,glyph]=taskInfo[t.kind];
  return `<button type="button" data-act="${t.resume?'resumePractice':'coachStart'}" data-i="${i}" data-bank="${t.bank}" class="coach-task ct-${t.kind}">
    <span class="ct-symbol">${icon(glyph,21)}</span><span class="ct-detail">
    <strong>${name} <em>${number(t.ids.length)} 题</em></strong><small>${esc(t.name)}</small></span>
    <span class="ct-time">${t.resume?'继续 · 第 '+(t.resume.index+1)+' 题':fmt(t.seconds)}</span>${icon('next',16)}</button>`;
}

async function todayPage(){
  const epoch=state.epoch;
  const [{banks},clock,night,insights]=await Promise.all([api('banks'),api('season/today'),api('season/night'),api('season/insights?traps_only=true')]);
  if(epoch!==state.epoch)return;
  const courses=activeSubjects(banks),single=selectedSubject(banks);
  const head=header('今日备考','',iconBtn('goto','calendar','我的考试季','data-to="season"'),'home');
  if(!single)return head+empty('banks','先选一份题库','导入自己的复习资料，再根据时间安排任务。',btn('goto','导入题库','add','primary','data-to="import"'));
  const {goal,windowPref,used,left}=remainingPlan(clock),focus=focusMode();
  let parts;
  if(!courses.length)parts=[{id:single.id,name:single.name,seconds:left}];
  else if(!windowPref)parts=dailyTime(goal,clock,courses).tasks;
  else{
    let remaining=left;
    parts=allocate(courses,Math.ceil(left/60)).map(c=>{
      const seconds=Math.min(remaining,c.minutes*60);remaining-=seconds;return {...c,seconds};
    });
  }
  const overnight=new Map(night.items.map(v=>[v.bank,v.ids]));
  const traps=insights.traps.map(t=>t.id),later=[],tasks=[],why=[];
  let rest=0;
  for(const part of parts){
    if(epoch!==state.epoch)return;
    if(part.pace?.off===dayKey()){why.push([part.name,'今天按计划休息']);continue}
    const seconds=part.pace?part.seconds:part.seconds+rest;
    if(!seconds){later.push([part.name,'今天的可用时间不足']);continue}
    const q=await api('banks/'+part.id+'/queue'+(part.pace?'?timing=true':''));
    if(part.pace){
      const r=pacePlan(q,part,clock,seconds,focus);
      if(r.ids.length)tasks.push({kind:'pace',ids:r.ids,seconds:r.seconds,bank:part.id,name:part.name});
      if(r.shortfall)later.push([part.name,'按当前时长预计还差 '+number(r.shortfall)+' 题，可调整考前推演']);
      why.push([part.name,'考前推演 · 剩 '+r.slots+' 个学习日 · '+r.added+' 新题 · '+r.review+' 复习']);
      rest+=seconds-r.seconds;
      continue;
    }
    if(epoch!==state.epoch)return;
    const plan=composeDay(q,seconds,{night:overnight.get(part.id),pending:getMemoPending(part.id),passed:getMemoPassed(part.id),traps,focus});
    rest=seconds-plan.seconds;
    for(const t of plan.tasks)tasks.push({...t,bank:part.id,name:part.name});
    const moved=plan.later.map(v=>taskInfo[v.kind][0]+' '+number(v.count)+' 题');
    if(plan.oversize)moved.push('其中有 '+number(plan.oversize)+' 题需整篇练习，预计超时');
    if(plan.excluded)moved.push('同篇材料另有 '+number(plan.excluded)+' 题留在原库');
    if(moved.length)later.push([part.name,moved.join('，')]);
    why.push([part.name,(part.days==null?'当前科目':part.days===0?'今天考试':'距考试 '+part.days+' 天')+' · '+
      (q.seconds?'近期每题中位用时 ':'暂无测速，暂按每题 ')+plan.speed+' 秒']);
  }
  // 原任务题序与未完成部分不变时，原位续练。临时改时长重新组题时，旧草稿仍有独立入口。
  const saved=readJson('practice')?.slots||{},pending=[];
  for(const bank of banks){
    const previous=saved[bank.id];
    if(previous?.todayOrigin!==dayKey()||!(previous.started||previous.index||pref('practice_input_'+bank.id)))continue;
    const match=tasks.find(t=>t.bank===bank.id&&formal(t.kind)&&previous.label===taskLabel(t.kind)&&sameSet(bank.id,previous,t.ids));
    if(match)match.resume=previous;
    else pending.push(`<button class="coach-restore surface" data-act="resumePractice" data-bank="${bank.id}">
      ${icon('history',20)}<span><strong>继续上次任务 · 第 ${number(previous.index+1)} 题</strong><small>${esc(bank.name)} · ${esc(previous.label)}</small></span>${icon('next',16)}</button>`);
  }
  const count=tasks.reduce((n,t)=>n+t.ids.length,0),assigned=tasks.reduce((n,t)=>n+t.seconds,0);
  function lines(items){return items.map(([name,v])=>`<p><strong>${esc(name)}</strong>${esc(v)}</p>`).join('')}
  const bar=tasks.map(t=>`<i class="ct-${t.kind}" style="flex:${t.seconds}"></i>`).join('');
  const hero=`<article class="surface coach-hero" data-day="${dayKey()}"><div class="ct-space"><span>${windowPref?'本次剩余时间':'今日剩余时间'}</span>
    <button data-act="coachWindow">调整时长 ${icon('edit',15)}</button></div>
    <div class="ct-value">${Math.floor(left/60)}<small>分钟${left%60?' '+left%60+' 秒':''}</small></div>
    <p>已记录 ${fmt(used)} · ${count?'可安排 '+number(count)+' 题，约 '+fmt(assigned):left?'可调整时长或换科':'本次时间已用完'}</p>
    ${bar?`<div class="ct-bar" aria-hidden="true">${bar}${left>assigned?`<i style="flex:${left-assigned}"></i>`:''}</div>`:''}
    <div class="ct-caps">${[10,20,40,60].map(minutes=>`<button data-act="coachQuick" data-time="${minutes}" aria-pressed="${windowPref?.cap===minutes*60}">${minutes} 分钟</button>`).join('')}</div></article>`;
  const plan=tasks.length?`<div class="surface coach-list">${tasks.map(taskRow).join('')}</div>`:
    `<div class="surface">${empty('verified',!left?'今天可以收工了':later.length?'当前时长放不下整组题':'本轮已经完成',
      !left?'需要继续时，可以临时加一点时间。':later.length?'延长可用时间，原题组和进度将保留。':'待复测和新题已处理，可以翻翻口袋复习卡。',
      !left||later.length?btn('coachWindow','调整时长','timer','soft'):btn('pocket','口袋复习卡','bookmark','soft'))}</div>`;
  return {html:head+`<div class="coach-page"><div>${hero}
    ${pending.join('')}
    <div class="rev-links">${link('考前推演','forecast/'+single.id)}${link('考前最后一页','lastpage/'+single.id)}</div>
    ${courses.some(c=>c.pace)?`<div class="ct-reason">${courses.filter(c=>c.pace).map(c=>link((c.pace.off===dayKey()?'今日休息 · ':'调整计划 · ')+c.name,'forecast/'+c.id)).join('')}${btn('nightQueue','隔夜复测','history','plain mini')}</div>`:''}
    ${chips('coachFocus',focuses,focus,'','chips coach-intent')}
    <div class="ct-controls">${link(courses.length?'管理 '+courses.length+' 科':'设置考试日期','season')}
      ${courses.length?'':btn('switchSprint','换科','banks','plain mini')}</div>
    </div><div>${section('今天练这些',btn('memoQueue','再背清单','bookmark','plain mini','data-bank="0"'))}${plan}
    <div class="ct-reason"><details><summary>计划依据与学习用时</summary>
      ${lines(why)}<p>优先临近考试的科目。已练时间按有效作答扣除，背题和无提示抽查不计正式成绩及作答时长。每次返回会重新安排。</p>
      ${[...new Set(tasks.map(t=>t.kind))].map(k=>`<p><strong>${taskInfo[k][0]}</strong>${taskInfo[k][2]}</p>`).join('')}</details></div>
    ${later.length?`<details class="surface ct-later"><summary>本轮暂缓 · ${later.length} 科</summary>${lines(later)}</details>`:''}
    </div></div>`,
    mount(view){
      const list=$('.coach-list',view);if(!list)return;
      list.run=async pos=>{
        const task=tasks[pos];
        if(!task||list.starting||state.epoch!==epoch)return;
        if(dayKey()!==$('.coach-hero',view).dataset.day){refresh();return}
        list.starting=true;
        try{
          if(!formal(task.kind))return await startMemoReview(task.bank,task.ids,{spot:task.kind==='spot'});
          const isNight=task.kind==='night';
          await state.start({bank_id:task.bank,mode:'order',question_ids:task.ids,
            review:isNight?'night':undefined,label:taskLabel(task.kind)});
        }finally{list.starting=false}
      };
    }};
}

pages({today:todayPage});
actions({
  coachStart:el=>el.closest('.coach-list').run(+el.dataset.i),
  coachTraps:el=>el.open(),trapSet:()=>top().run(),
  trapDetail:el=>state.actions.detail({dataset:{id:top().ids[+el.dataset.at]}}),
  reloadCoach:el=>mountAnalysis(el.closest('.coach-analysis')),
  coachWindow:chooseTime,coachNormal:()=>setTime(null),
  coachApply:()=>top().commit(),coachQuick:el=>setTime(+el.dataset.time),
  coachFocus:el=>{if(save('season_intent',el.dataset.value))refresh();else toast('未能保存偏好')}
});
