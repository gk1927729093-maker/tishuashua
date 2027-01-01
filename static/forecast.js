import { $,actions,api,ask,btn,esc,field,go,header,input,link,meter,number,pages,pref,readJson,state,toast,types } from './kit.js';
import { dayKey,daysTo } from './season-core.js';
import { workload,project } from './revision-core.js';
import { commitLocal } from './study-shelf.js';

const todayPlus=n=>{const d=new Date();d.setDate(d.getDate()+n);return dayKey(d)};
const usedBy=(clock,id)=>Math.floor((clock.by_bank[id]||0)/1000);
export function pacePlan(q,p,clock,available=Infinity,focus='steady'){
  const work=workload(q,focus),off=p.pace?.off,days=daysTo(p.date)+1;
  const result=project(work,{days,minutes:p.target,used:usedBy(clock,p.id),available,
    skip:off>dayKey()&&off<=p.date?1:0,offToday:off===dayKey()});
  return {...result,work};
}
function report(r,minutes){
  const {work,need,shortfall,slots,covered,ids}=r;
  const pct=work.count?100*covered/work.count:100;
  const info=shortfall?'预计还差 '+number(shortfall)+' 题':!work.count?'本轮已经完成':'预计能按时练完';
  const advice=need>720?'整篇材料或已练过的部分今天排不下，试试延后日期或多留一天。':
    need>minutes?'每天多留 '+(need-minutes)+' 分钟，按当前速度可排完。':
    need?'按当前题序，每天约需 '+need+' 分钟。':'当前没有需要安排的新题或复习题。';
  return `<article class="surface pace-result ${shortfall?'behind':''}">
    <small>${slots} 个学习日 · ${shortfall?'时间偏紧':'当前计划'}</small>
    <h2>${info}</h2>
    <div><b>${number(covered)}</b> / ${number(work.count)} 题</div>${meter(pct)}
    <p>${advice}</p>${need>minutes&&need<=720?btn('paceSuggest','调整为每天 '+need+' 分钟','timer','soft full'):''}
    <div class="pace-today"><strong>今天还需练 ${number(ids.length)} 题</strong>
    <small>${r.added} 道新题 · ${r.review} 道复习或同篇题 · 约 ${Math.ceil(r.seconds/60)} 分钟</small></div></article>`;
}
async function forecast(raw){
  const id=Number(raw),today=dayKey(),epoch=state.epoch;
  const [{banks},q,clock]=await Promise.all([api('banks'),api('banks/'+id+'/queue?timing=true'),api('season/today')]);
  const bank=banks.find(b=>b.id===id);
  if(!bank||state.epoch!==epoch)return;
  const courses=readJson('season_courses',[]),old=courses.find(p=>p.id===id&&!p.archived&&p.date>=today);
  const date=old?.date||todayPlus(6),off=old?.pace?.off>=today?old.pace.off:'';
  const minutes=old?.target||Math.min(720,Math.max(1,+pref('season_budget',45)));
  const measured=Object.entries(q.by_type||{}).map(([k,n])=>esc(types[k]||k)+' '+n+' 秒');
  const todayUsed=usedBy(clock,id);
  const head=header('考前推演',bank.name,'','bank/'+id);
  const html=`<div class="rev-page pace-page"><div class="surface pace-form">
    ${field('考试日期',input('paceDate',date,'',`type="date" min="${today}" max="${todayPlus(3650)}"`),'从今天算到考试当天。')}
    ${field('本科每天可用几分钟',input('paceMinutes',minutes,'1 至 720','type="number" inputmode="numeric" min="1" max="720"'))}
    <div class="pace-steps">${[10,20,30,45,60].map(n=>`<button data-act="paceSet" data-n="${n}">${n} 分</button>`).join('')}</div>
    ${field('休息日（选填）',input('paceOff',off,'',`type="date" min="${today}" max="${date}"`))}
    <div class="between">${btn('paceRest','空出明天','','plain mini')}${btn('paceClear','取消休息日','','plain mini')}</div>
    </div><div><div class="pace-output" aria-live="polite"></div>
    <div class="pace-apply">${btn('paceSave','应用到今日备考','calendar','primary full')}
    ${old?.pace?btn('paceReset','恢复普通排程','','plain full'):''}</div>
    <details class="rev-info"><summary>这些数字是怎么算的？</summary>
    <p>按未练新题、仍在错题本和标为存疑的题计算。同篇小题一起计时。今天已练过的整组不重复安排，做了一部分的材料次日再排。本科今天已练 ${Math.floor(todayUsed/60)} 分 ${todayUsed%60} 秒。</p>
    <p>${measured.length?'近期各题型每题用时中位数为 '+measured.join('、')+'。':''}不足 3 次时${q.seconds?'按本题库中位数 '+q.seconds+' 秒':'暂按每题 30 秒'}。预测不含后续新错题、休息和背题时间。</p>
    <p>计划只保存在本机，打开今日备考时根据进度重新排题。其他科目占用时间或临时调整时长后，当天能练的题数可能减少。</p></details>
    <div class="between">${link('我的考试季','season')}${link('考前最后一页','lastpage/'+id)}</div></div></div>`;
  return {html:head+html,mount(view){
    const root=$('.pace-page',view),date=$('#paceDate',root),minutes=$('#paceMinutes',root),off=$('#paceOff',root),
      output=$('.pace-output',root),apply=$('[data-act=paceSave]',root);
    let current;
    function update(){
      const n=minutes.valueAsNumber;
      off.max=date.value;
      const invalid=!date.value||!date.validity.valid||!Number.isInteger(n)||!minutes.validity.valid||!off.validity.valid;
      apply.disabled=invalid;
      root.querySelectorAll('[data-act=paceSet]').forEach(b=>b.setAttribute('aria-pressed',n===+b.dataset.n));
      if(invalid){
        current=null;
        output.innerHTML='<p class="pace-warning">请设定今天或之后的考试日期、1 至 720 的整数分钟，并检查休息日是否在计划内。</p>';
        return;
      }
      const plan={id,date:date.value,target:n,archived:false,reserve:0,pace:{off:off.value}};
      current=pacePlan(q,plan,clock,Infinity,pref('season_intent','steady'));
      current.plan=plan;
      output.innerHTML=report(current,n);
    }
    root.oninput=update;
    root.change=(action,n)=>{
      if(action==='paceClear')off.value='';
      else if(action==='paceRest'){
        if(date.value<=today)return toast('考试在今天，不能空出明天');
        off.value=todayPlus(1);
      }else minutes.value=n||current?.need||'';
      update();
    };
    root.apply=async reset=>{
      if(!reset&&!current)return;
      if(dayKey()!==today)return go('forecast/'+id,true);
      const plan=reset?{...old}:current.plan;
      if(reset)delete plan.pace;
      const others=courses.filter(p=>p.id!==id);
      const sum=others.filter(p=>!p.archived&&p.date>=today&&banks.some(b=>b.id===p.id&&b.question_count))
        .reduce((a,b)=>a+b.target,plan.target);
      const before=Number(pref('season_budget',45)),after=reset?before:Math.max(before,Math.min(720,sum));
      const note=reset?'保留考试日期和每日分钟数，取消休息日和自动推演。':
        '本科每天安排 '+plan.target+' 分钟，考试日期为 '+plan.date+'。'+(plan.pace.off?plan.pace.off+' 休息。':'')+
        (before!==after?'全部科目每日总目标从 '+before+' 分钟调到 '+after+' 分钟。':'每日总目标保持 '+before+' 分钟。')+
        (sum>720?'各科合计超过 720 分钟，优先临近考试的科目。':'')+
        (old?.reserve?'原来的考前预留天数将由推演计划替代。':'')+'今天的临时时长设置会重置。';
      if(!await ask(reset?'恢复普通排程？':'应用到今日备考？',note,reset?'恢复':'应用')||epoch!==state.epoch||!root.isConnected)return;
      commitLocal([['season_courses',JSON.stringify([...others,plan])],['season_budget',String(after)],['season_today_window',null]]);
      go('today',true);
    };
    update();
  }};
}
pages({forecast});
const root=el=>el.closest('.pace-page');
for(const act of ['paceClear','paceRest','paceSuggest','paceSet'])actions({[act]:el=>root(el).change(act,+el.dataset.n)});
actions({paceSave:el=>root(el).apply(false),paceReset:el=>root(el).apply(true)});
