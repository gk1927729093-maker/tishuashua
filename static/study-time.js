import {actions,btn,readJson,saveJson,sheet,state,top} from './kit.js';
import {dayKey} from './season-core.js';

const measures=['练习','背题','复测','模考'],key='practice_screen_time';
const empty=()=>[0,0,0,0];
const duration=ms=>{
  const sec=Math.floor(ms/1000);
  return sec>=3600?Math.floor(sec/3600)+' 小时 '+Math.floor(sec%3600/60)+' 分':
    sec>=60?Math.floor(sec/60)+' 分 '+sec%60+' 秒':sec+' 秒';
};
function record(start,end,type){
  if(end<=start||end-start>30000)return;
  const clock=readJson(key,{});
  while(start<end){
    const day=new Date(start),id=dayKey(day);
    day.setHours(24,0,0,0);
    const stop=Math.min(end,day.getTime());
    if(stop<=start)break;
    const list=clock[id]??=empty();
    list[type]+=stop-start;
    start=stop;
  }
  const keys=Object.keys(clock);
  if(keys.length>90)for(const d of keys.sort().slice(0,-90))delete clock[d];
  saveJson(key,clock);
}
// 仅按页面在前台的时间统计，不改考试截止时间、单题判分用时和同步数据。
export function watchStudy(s){
  const type=s.exam?3:s.opts?.memoRetest?2:s.opts?.mode==='memorize'?1:0;
  const owner=state.profile;
  let since=null,hidden=false,away=false;
  function tick(event){
    const now=Date.now();
    if(since!==null&&owner===state.profile)record(since,now,type);
    if(['pagehide','tsbeforelock','end'].includes(event?.type))hidden=true;
    if(event?.type==='pageshow')hidden=false;
    if(event?.type==='tssforeground')away=!event.detail;
    since=hidden||away||top()||document.hidden||owner!==state.profile?null:now;
  }
  tick();
  const events=['pageshow','pagehide','tssforeground','tsssheet','tsbeforelock','tssprofile'];
  for(const name of events)window.addEventListener(name,tick);
  document.addEventListener('visibilitychange',tick);
  const timer=setInterval(tick,5000);
  return ()=>{
    tick({type:'end'});clearInterval(timer);
    for(const name of events)window.removeEventListener(name,tick);
    document.removeEventListener('visibilitychange',tick);
  };
}
export function timeSummary(){
  const values=readJson(key,{})[dayKey()]||empty();
  return `<section class="surface time-summary">
    <div class="between"><h2>今天的学习用时</h2>${btn('studyTimes','近 7 天','history','plain mini')}</div>
    <div>${measures.map((name,i)=>`<div><small>${name}</small><b>${duration(values[i])}</b></div>`).join('')}</div>
    <small>本机前台用时。背题和复测不计入成绩。</small></section>`;
}
actions({studyTimes(){
  const clock=readJson(key,{}),sum=empty();
  const rows=Array.from({length:7},(_,i)=>{
    const d=new Date();d.setDate(d.getDate()-i);
    const values=clock[dayKey(d)]||empty();
    values.forEach((n,j)=>sum[j]+=n);
    return `<div><b>${i?d.getMonth()+1+' 月 '+d.getDate()+' 日':'今天'}</b><span>${duration(values.reduce((a,b)=>a+b,0))}</span>
      <small>${values.map((n,j)=>n?measures[j]+' '+duration(n):'').filter(Boolean).join('　')||'暂无记录'}</small></div>`;
  });
  sheet('近 7 天学习用时',`<p class="body-copy">${measures.map((name,i)=>name+' '+duration(sum[i])).join('　')}</p>
    <div class="time-list">${rows.join('')}</div>
    <p class="hint-gap">从 v3.6 开始分别统计本机题目页的前台时间，退出页面、打开面板或退到后台暂停。备考计划仍按已提交的有效作答扣减。</p>`);
}});
