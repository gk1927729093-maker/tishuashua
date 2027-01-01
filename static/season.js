import { pacePlan } from './forecast.js';
import { timeWindow } from './coach-core.js';
import { readJson, saveJson, $, esc, icon, btn, iconBtn, header, section, meter, field, input, select, chips, mark, sheet, top, dismiss, toast, api, actions, pages, state, go, refresh, pref, save, empty, number } from './kit.js';
import { dailyTime, dayKey, daysTo, portions, quickSubject, schedule } from './season-core.js';
import { practiceProgress } from './study.js';
import { nightEntry } from './night.js';

const plansKey='season_courses', groupKey=id=>'season_groups_'+id;
const queue=id=>api(`banks/${id}/queue`);
function store(key,value){
  if(!saveJson(key,value))throw Error('本机空间不足，原计划保持不变。');
}
const plans=()=>readJson(plansKey,[]);
const rows=(banks,all=plans())=>{
  const map=new Map(banks.filter(b=>b.question_count).map(b=>[b.id,b]));
  return all.filter(p=>map.has(p.id)).map(p=>{
    const b=map.get(p.id);
    return {...p,name:b.name,days:daysTo(p.date),risk:(b.wrong_active+b.question_count-b.done_count)/b.question_count};
  }).sort((a,b)=>a.days-b.days);
};
const upcoming=p=>!p.archived&&p.days>=0;
const budget=()=>Number(pref('season_budget',45));
const duration=s=>s%60?(s>=60?Math.floor(s/60)+' 分 ':'')+s%60+' 秒':s/60+' 分钟';
const countdown=p=>p.days?'距考试 '+p.days+' 天':'今天考试';
const subject=(banks,active=rows(banks).filter(upcoming),last=pref('bank'))=>
  quickSubject(banks,active,pref('season_subject'),last);

export const activeSubjects=banks=>rows(banks).filter(upcoming);
export const selectedSubject=banks=>subject(banks);
export const windowKey='season_today_window';
export function remainingPlan(clock){
  const today=dayKey(),goal=budget(),used=dailyTime(goal,clock).used;
  const value=readJson(windowKey);
  const windowPref=value?.day===today&&Number.isInteger(value.cap)&&value.cap>=60&&value.cap<=43200&&
    Number.isInteger(value.base)&&value.base>=0?value:null;
  return {goal,used,windowPref,left:timeWindow(goal,used,windowPref,today)};
}

export function seasonEntry(banks,last,visibleBank){
  const active=rows(banks).filter(upcoming),bank=subject(banks,active,last);
  const exam=active.find(p=>p.id===bank?.id);
  const same=bank&&bank.id===visibleBank;
  const when=exam?.days===1?'明天考试':exam?countdown(exam):'';
  const title=same?when||'我的考试季':bank?.name||'我的考试季';
  const detail=same?(exam?'当前题库 · 查看计划':'快练当前题库 · 安排计划'):
    exam?when+' · '+active.length+' 科备考':bank?'快练科目 · 安排计划':'按考期安排每日练习';
  return `<div class="season-entry surface" data-day="${dayKey()}">
    <button data-act="goto" data-to="season"><span class="season-date">${icon('calendar',21)}</span><span>
      <b>${esc(title)}</b><small>${detail}</small></span></button>
    ${bank?btn('switchSprint','换科','','plain mini')+`<div class="season-quick">
      <button data-act="budget" id="seasonTime" data-bank="${bank.id}" data-count="${bank.question_count}">每日目标 ${budget()} 分钟</button>
      ${btn('sprint','5 分钟快练','','soft mini',`data-bank="${bank.id}" data-name="${esc(bank.name)}" data-time="5"`)}
    </div><button class="coach-launch" data-act="goto" data-to="today">${icon('target',18)}
      <span>今日备考</span><small>按剩余时间安排任务</small>${icon('next',16)}</button>`:icon('next',19)}</div>`+nightEntry(banks);
}

// 首页先显示缓存的科目。只取今日用时与该科测速，不拉取整库题号或材料。
async function homeTime(){
  const el=$('#seasonTime'),token=state.epoch;
  if(!el)return;
  try{
    const clock=await api('season/today?bank_id='+el.dataset.bank);
    if(!el.isConnected||token!==state.epoch)return;
    const {used,left,windowPref}=remainingPlan(clock);
    const capacity=Math.floor(left/(clock.seconds||30));
    if(windowPref)el.dataset.act='coachWindow';
    const estimate=Math.min(capacity,+el.dataset.count);
    const remaining=left<60||left%60===0?duration(left):Math.floor(left/60)+'分'+left%60+'秒';
    el.innerHTML=`<b>${windowPref?(left?'本次剩余 '+remaining:'本次时长已用完'):(left?'今日剩余 '+remaining:'今日已达标')} ${icon('edit',14)}</b>
      <small>${windowPref?'每日目标 '+budget()+' 分钟':'已学 '+duration(used)}${left?(estimate?' · 可练约 '+number(estimate)+' 题':' · 不足一题'):''}</small>`;
  }catch{if(el.isConnected)el.textContent='查看每日时长目标';}
}
// 跨午夜时按新日期重排。先等已打开的弹层收起，保留正在编辑的表单。
let dayTimer;
function checkDay(){
  if(document.hidden||!['home','season','today'].includes(state.route))return;
  const el=$('.season-entry,.season-hero,.coach-hero');
  if(!el||el.dataset.day===dayKey())return;
  if(top())top().done.then(checkDay);else refresh();
}
window.addEventListener('tsview',e=>{
  clearTimeout(dayTimer);
  if(!['home','season','today'].includes(e.detail))return;
  const midnight=new Date();midnight.setHours(24,0,0,0);
  dayTimer=setTimeout(checkDay,midnight-Date.now()+100);
  if(e.detail==='home')homeTime();
});
document.addEventListener('visibilitychange',checkDay);

async function switchSprint(el){
  const {banks}=await api('banks');
  if(!el.isConnected||top())return;
  const active=rows(banks).filter(upcoming),auto=quickSubject(banks,active,0,pref('bank'));
  if(!auto)return go('import');
  const planned=new Set(active.map(p=>p.id));
  const items=[[0,'自动选择 · '+auto.name],...active.map(p=>[p.id,p.name+' · '+countdown(p)]),
    ...banks.filter(b=>b.question_count&&!planned.has(b.id)).map(b=>[b.id,b.name])];
  sheet('快练科目',field('首页快练和未安排考期的备考任务',select('sprintBank',items,pref('season_subject',0)),
    '自动选择最近的考试。没有计划时，跟随上次练习的题库。手动选择会保存在当前设备的学习空间。'),
    {footer:btn('saveSprintBank','确定','','primary full')});
}
function saveSprintBank(){
  const id=Number($('#sprintBank',top().el).value);
  if(!save('season_subject',id||null))return toast('本机空间不足，未更改快练科目');
  dismiss();refresh();
}
export function studyTools(bank){
  return `<div class="bank-practice-tools">${[['segments','分段续刷','history'],['sprint','考前冲刺','timer'],['plan','备考计划','calendar']].map(([act,label,name])=>btn(act,label,name,'plain mini',`data-bank="${bank}"`)).join('')}</div>`;
}
// 同名的分组可能已改过题量。只恢复原题序或剔除已提交题目后的同一组。
export function sameSet(bank,last,ids){
  const previous=last.ids||readJson('practice_deck_'+bank)?.ids;
  if(!previous?.length)return false;
  const matches=list=>list.length===ids.length&&list.every((id,i)=>id===ids[i]);
  if(previous.length<=ids.length)return matches(previous);
  const results=last.results||readJson('practice_work_'+bank)?.results;
  return results&&matches(previous.filter(id=>!results[id]));
}
function practice(bank,ids,label,saveGroup){
  if(!ids?.length)return toast('这个范围已练完');
  const last=practiceProgress(bank);
  if(last?.label===label&&sameSet(bank,last,ids))return state.actions.resumePractice({dataset:{bank}});
  return state.start({bank_id:bank,mode:'order',question_ids:ids,label},saveGroup);
}

async function segments(el){
  const bank=Number(el.dataset.bank),q=await queue(bank);
  if(!el.isConnected)return;
  const previous=readJson(groupKey(bank),null),done=new Set(q.done);
  const ctx=sheet('分段续刷',`<div class="segment-options">
    ${chips('partSize',[20,30,50,'自定义'].map(n=>[n,n==='自定义'?n:n+' 题']),previous?.size&&![20,30,50].includes(previous.size)?'自定义':previous?.size||50)}
    <label class="field" id="customSize" hidden>每组题数${input('partCount',previous?.size||50,'','type="number" min="1" max="500" inputmode="numeric"')}</label>
    <p class="hint-gap">只安排未做的题，阅读和完形按材料成组。完成记录随作答更新，分组保存在本机。</p>
    <div id="partStats"></div></div><div class="parts"></div>`,
    {footer:btn('nextPart','开始练习','play','primary full')});
  const list=$('.parts',ctx.el), all=new Set(q.units.flat());
  function draw(reset){
    const choice=$('.chips .on',ctx.el).dataset.value;
    $('#customSize',ctx.el).hidden=choice!=='自定义';
    const size=Number(choice==='自定义'?$('#partCount',ctx.el).value:choice);
    const next=$('[data-act=nextPart]',ctx.el),stats=$('#partStats',ctx.el);
    if(!Number.isInteger(size)||size<1||size>500){
      list.replaceChildren();stats.textContent='每组题数请填写 1 至 500 的整数。';next.disabled=true;return;
    }
    const keep=!reset&&previous?.size===size;
    const groups=keep?previous.groups.map(g=>g.filter(i=>all.has(i))):portions(q.units,size,done);
    const added=keep?portions(q.units,size,new Set([...groups.flat(),...done])):[];
    const original=groups.length;
    groups.push(...added);
    const left=groups.map(g=>g.filter(i=>!done.has(i)));
    const first=left.findIndex(g=>g.length), n=left.reduce((sum,g)=>sum+g.length,0);
    stats.textContent=`剩余 ${number(n)} 题 · 共 ${groups.length} 组`+(added.length?' · 新增 '+added.length+' 组':'');
    next.disabled=first<0;next.querySelector('span').textContent=first<0?'已全部完成':'继续第 '+(first+1)+' 组';
    ctx.start=async (index=first)=>{
      if(!left[index]?.length)return;
      return practice(bank,left[index],`分段练习 · 第 ${index+1} 组`,()=>store(groupKey(bank),{size,groups}));
    };
    ctx.redraw=(offset=0)=>{
      const row=(group,i)=>{
        const remaining=left[i].length, wrong=group.filter(id=>q.wrong[id]);
        return `<div class="part-row"><button data-act="runPart" data-index="${i}" ${remaining?'':'disabled'}>
          <span>${i>=original?'新增 · ':''}第 ${i+1} 组</span><small>${group.length?`${group.length-remaining} / ${group.length} 题`:'题目已移除'}</small>
          ${meter(group.length?(1-remaining/group.length)*100:0)}</button>
          ${wrong.length?btn('partMistakes','错 '+wrong.length+' 题','','plain mini',`data-index="${i}"`):icon(remaining?'next':'check',18)}</div>`;
      };
      const more=(n,text)=>btn('partPage',text,'','plain full',`data-offset="${n}"`);
      list.innerHTML=(offset?more(offset-30,'前 30 组'):'')+groups.slice(offset,offset+30).map((g,i)=>row(g,offset+i)).join('')+(offset+30<groups.length?more(offset+30,'后面的分组'):'');
    };
    ctx.wrong=i=>practice(bank,groups[i].filter(id=>q.wrong[id]),`第 ${i+1} 组错题`);
    ctx.redraw(Math.max(0,Math.floor(first/30)*30));
  }
  ctx.pick=()=>draw(true);
  $('#partCount',ctx.el).oninput=ctx.pick;draw(false);
}

async function quickSprint(){
  const token=state.epoch,{banks}=await api('banks');
  if(token!==state.epoch||top())return;
  const bank=subject(banks);
  if(!bank)return go('import');
  return openSprint(bank.id,5,bank.name);
}
function sprint(el){
  const {bank,time,name}=el.dataset;
  if(time&&el.closest('.season-entry')?.dataset.day!==dayKey())return quickSprint();
  return openSprint(Number(bank||pref('bank')),Number(time)||15,name);
}
async function openSprint(bank,minutes,name){
  const token=state.epoch,origin=top(),[q,clock]=await Promise.all([queue(bank),api('season/today')]);
  if(token!==state.epoch||top()!==origin)return;
  const {left}=dailyTime(budget(),clock),times=[5,15,30,60],short=Math.floor(left/60);
  if(short>0&&short<5)times.unshift(short);
  const ctx=sheet('考前冲刺',`${name?`<b class="sprint-name">${esc(name)}</b>`:''}
    <p class="body-copy">先练到期、反复出错和存疑题，整篇材料一起练。时间仅供参考，随时结束都不记漏答。</p>
    ${chips('sprintTime',times.map(n=>[n,n+' 分钟']),minutes)}
    <div class="review-facts sprint-info"></div>`,{footer:btn('startSprint','开始冲刺','play','primary full')});
  ctx.pick=()=>{
    const minutes=Number($('.chips .on',ctx.el).dataset.value),p=schedule(q,minutes,1,0,true);
    const warning=left<Math.max(minutes*60,p.ids.length*p.speed)?
      (left?'今日剩余 '+duration(left)+'，可缩短时间或继续快练。':'今日目标已完成，可继续加练。'):'';
    $('.sprint-info',ctx.el).innerHTML=`本轮 ${p.ids.length} 题 · 复习 ${p.review} 题<p>${q.seconds?'按近期作答中位用时':'暂无用时，暂按'}每题 ${p.speed} 秒估计。${p.over?'首组题预计超时，已为你保留整组。':''}</p>${warning?`<p class="pace-warning">${warning}</p>`:''}`;
    ctx.start=()=>practice(bank,p.ids,`${minutes} 分钟冲刺`);
  };
  ctx.pick();
}

async function plan(el){
  const {banks}=await api('banks');
  if(!el.isConnected)return;
  const list=banks.filter(b=>b.question_count);
  if(!list.length)return go('import');
  const id=Number(el.dataset.bank)||list[0].id;
  const tomorrow=new Date();tomorrow.setDate(tomorrow.getDate()+10);
  const ctx=sheet('考试计划',field('备考题库',select('planBank',list.map(b=>[b.id,b.name]),id))+
    field('考试日期',input('examDate','','',`type="date" min="${dayKey()}"`))+
    field('每天希望分配的分钟数',input('planMinutes',20,'','type="number" min="1" max="720" inputmode="numeric"'))+
    field('考前留几天复习',input('reserveDays',2,'','type="number" min="0" max="60" inputmode="numeric"'),'计划和分组只保存在当前设备的学习空间。')+
    '<div class="archive-plan"></div>',{footer:btn('savePlan','保存计划','','primary full')});
  const control=id=>$('#'+id,ctx.el);
  const show=()=>{
    const item=plans().find(p=>p.id===Number(control('planBank').value));
    control('examDate').value=item?.date||dayKey(tomorrow);
    control('planMinutes').value=item?.target||20;
    control('reserveDays').value=item?.reserve??2;
    $('.archive-plan',ctx.el).innerHTML=item&&!item.archived?btn('archivePlan','归档这门考试','','plain full'):'';
  };
  control('planBank').onchange=show;show();
  ctx.commit=archive=>{
    const id=Number(control('planBank').value),list=plans(),date=control('examDate').value,
      target=control('planMinutes').valueAsNumber,reserve=control('reserveDays').valueAsNumber;
    if(!archive&&(!date||daysTo(date)<0||!Number.isInteger(target)||target<1||target>720||!Number.isInteger(reserve)||reserve<0||reserve>60))return toast('请检查考试日期、每天时长和复习天数');
    const pacing=list.find(p=>p.id===id&&!p.archived)?.pace;
    const item=archive?{...list.find(p=>p.id===id),archived:true}:{id,date,target,reserve,archived:false};
    if(pacing&&!archive&&!reserve)item.pace={off:pacing.off<=date?pacing.off:''};
    store(plansKey,[...list.filter(p=>p.id!==id),item]);
    dismiss();
    if(state.route==='season')refresh();else go('season');
  };
}
async function seasonPage(){
  const [{banks},clock]=await Promise.all([api('banks'),api('season/today')]),all=rows(banks);
  const active=all.filter(upcoming),rest=all.filter(p=>!upcoming(p)),goal=budget();
  const {used,left,tasks:courses}=dailyTime(goal,clock,active);
  const shortage=active.reduce((n,c)=>n+Math.max(0,c.target*60-Math.floor((clock.by_bank[c.id]||0)/1000)),0)>left;
  const summary=!left?'今日时长已达标，可调整目标或继续加练。':shortage?'剩余时间不足，优先安排临近考试。可调整每日目标。':
    courses.length?'按考试日期和题库进度安排，点击科目可调整。':'添加一门考试，从今天的空闲时间开始。';
  const card=p=>`<article class="surface plan-card" data-id="${p.id}">
    <button data-act="plan" data-bank="${p.id}"><span><small>${p.date} · ${p.archived?'已归档':p.days<0?'考试已结束':p.days===0?'今天考试':'还有 '+p.days+' 天'}</small><b>${esc(p.name)}</b></span>${icon('edit',18)}</button>
    ${!p.archived&&p.days>=0?btn('goto',p.pace?'调整考前推演':'考前推演','calendar','plain mini',`data-to="forecast/${p.id}"`):''}
    <div class="plan-task">${p.pace?.off===dayKey()?'今天是安排好的休息日。':p.seconds===0?(p.minutes&&clock.by_bank[p.id]>=p.minutes*60000?'本科今日时长已完成。':'今天时间有限，已推迟。'):p.seconds?'正在安排…':''}</div></article>`;
  const timeBar=courses.filter(p=>p.seconds).map((c,i)=>`<i style="flex:${c.seconds};background:var(--${['accent','violet','success','warn'][i%4]})"></i>`).join('');
  const actual=remainingPlan(clock);
  const body=`<article class="surface season-hero" data-day="${dayKey()}"><div><span>每日时长目标</span><button data-act="budget">${goal}<small> 分钟</small>${icon('edit',17)}</button></div>
    <div class="season-left">已学 ${duration(used)} · <b>${actual.windowPref?'原计划剩余':'今日剩余'} ${duration(left)}</b></div>
    ${timeBar?`<div class="allocation" aria-hidden="true">${timeBar}</div>`:''}
    ${chips('setBudget',[15,30,45,60].map(v=>[v,v+' 分钟']),goal)}<p class="${shortage&&left?'pace-warning':''}">${summary}</p></article>`;
  const main=courses.length?section('今日安排',btn('plan','新增科目','add','plain mini'))+courses.map(card).join(''):
    empty('calendar','第一门考什么？','选好题库和日期，自动算出每天需要练多少题。',btn('plan',banks.length?'添加考试':'导入题库','add'));
  return {html:header('我的考试季','',iconBtn('plan','add','添加考试'),'home')+body+
    (banks.some(b=>b.question_count)?btn('goto',actual.windowPref?'今日备考 · 本次剩余 '+duration(actual.left):'今日备考','target','soft full coach-route','data-to="today"'):'')+
    btn('nightQueue','隔夜复测','history','subtle full')+main+
    (rest.length?section('已结束与归档')+rest.map(card).join(''):'')+section('考前冲刺')+
    `<div class="surface lines">${banks.filter(b=>b.question_count).map(b=>`<button class="plan-link" data-act="sprint" data-bank="${b.id}"><span>${esc(b.name)}</span>${icon('timer',19)}</button>`).join('')}</div>`,
    mount(view){
      const token=state.epoch;
      (async()=>{
        for(const p of courses){
          if(token!==state.epoch)return;
          if(!p.seconds)continue;
          const box=$('.plan-card[data-id="'+p.id+'"] .plan-task',view);
          if(!box)continue;
          try{
            const q=await api('banks/'+p.id+'/queue'+(p.pace?'?timing=true':''));
            if(p.pace){
              const plan=pacePlan(q,p,clock,p.seconds,pref('season_intent','steady'));
              if(!box.isConnected||token!==state.epoch)return;
              box.innerHTML=`<div class="plan-metrics" data-seconds="${p.seconds}"><b>${duration(plan.seconds)}</b><span>新题 ${plan.added} · 复习 ${plan.review}</span></div>
                <small>考前推演 · 剩 ${plan.slots} 个学习日 · ${plan.shortfall?'预计还差 '+number(plan.shortfall)+' 题':'预计可以练完'}</small>
                ${plan.ids.length?btn('todayPlan','练习 '+plan.ids.length+' 题','play','soft full'):'<p>今天暂时没有可排入的题组。</p>'}`;
              box.run=()=>practice(p.id,plan.ids,'考前推演 · '+dayKey());
              continue;
            }
            const plan=schedule(q,p.seconds/60,p.days,p.reserve);
            if(!box.isConnected||token!==state.epoch)return;
            const {remaining,target,added,review,ids}=plan;
            const warn=target>added?`<p class="pace-warning">按进度今天还需 ${target} 道新题。可增加时间或缩小本轮范围。</p>`:'';
            box.innerHTML=`<div class="plan-metrics" data-seconds="${p.seconds}"><b>${duration(p.seconds)}</b><span>新题 ${added} · 复习 ${review}</span></div>
              ${meter((1-remaining/q.units.reduce((sum,u)=>sum+u.length,0))*100)}<small>今天新做 ${plan.completed} 题 · 剩 ${number(remaining)} 道新题 · ${q.seconds?'近期每题':'暂按每题'} ${plan.speed} 秒</small>
              ${warn}${plan.over?'<p>首组题预计超时，已为你保留整组。</p>':''}
              ${ids.length?btn('todayPlan','练习 '+ids.length+' 题 · 约 '+Math.ceil(ids.length*plan.speed/60)+' 分钟','play','soft full'):'<p>今天的任务已完成</p>'}`;
            box.run=()=>practice(p.id,ids,'今日计划 · '+dayKey());
          }catch{if(box.isConnected)box.textContent='暂时无法读取题库，请稍后再试。';}
        }
      })();
    }};
}
function setBudget(n){
  if(!Number.isInteger(n)||n<1||n>720)return toast('请输入 1 至 720 的整数');
  store('season_budget',n);save(windowKey,null);if(top())dismiss();refresh();
}
pages({season:seasonPage});
const pick=el=>{mark(el);top().pick();};
actions({segments,partSize:pick,runPart:el=>top().start(+el.dataset.index),nextPart:()=>top().start(),
  partMistakes:el=>top().wrong(+el.dataset.index),partPage:el=>top().redraw(+el.dataset.offset),
  sprint,quickSprint,switchSprint,saveSprintBank,sprintTime:pick,startSprint:()=>top().start(),plan,savePlan:()=>top().commit(false),archivePlan:()=>top().commit(true),
  setBudget:el=>setBudget(+el.dataset.value),todayPlan:el=>el.closest('.plan-task').run(),
  budget:()=>sheet('每日时长目标',field('分钟',input('planBudget',budget(),'','type="number" min="1" max="720" inputmode="numeric"'),'每天按这个目标重新安排。只扣除当天已提交且单题用时在 0.8 秒至 5 分钟的练习。'),
    {footer:btn('saveBudget','重新安排')}),saveBudget:()=>setBudget($('#planBudget').valueAsNumber)
});
