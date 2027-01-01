import { actions,api,ask,btn,dismiss,esc,pref,readJson,refresh,save,saveJson,sheet,state,toast,top } from './kit.js';
import { installed } from './updates.js';

// 只累计固定分类。原始异常、网址、文件信息和实际题目均不进入摘要。
const categories=['文件超过限制','未识别到题目','预检没有可导入题目','文件读取或预检失败',
  '入库失败','本机服务暂不可用','在线服务异常','界面异常'];
const enabledKey='practice_diagnostic_opt';
const bucket='practice_diagnostic_counts_'+installed;
const zero=()=>categories.map(()=>0);
const enabled=()=>pref(enabledKey)==='on';
const issueCounts=data=>Array.isArray(data)&&data.length===categories.length&&data.every(n=>Number.isInteger(n)&&n>=0&&n<=999);
function load(){
  const cache=readJson(bucket,{});
  const counts=issueCounts(cache?.counts)?cache.counts:zero(),last=cache?.pending;
  const pending=issueCounts(last?.counts)&&/^[a-f0-9]{32}$/.test(last?.ticket)?{counts:last.counts,ticket:last.ticket}:null;
  return {counts,pending};
}
function record(kind){
  if(!enabled()||state.profile===undefined)return;
  const data=load();
  if(data.counts[kind]<999){data.counts[kind]++;saveJson(bucket,data)}
}
state.recordDiagnostic=record;
window.addEventListener('error',e=>{if(e instanceof ErrorEvent)record(7)});
window.addEventListener('unhandledrejection',e=>{if(e.reason?.name!=='AbortError')record(7)});

const text='只在本机累计八类异常次数，每类最多 999 次。不会记录题目、答案、文件名、笔记或报错原文。只有登录后点「发送这份摘要」并确认，当前摘要才会发送给个人服务器。';
const help='服务器验证登录状态，按收件日期和 App 构建号汇总。随机回执仅供去重，汇总表不写账号或设备标识。';
export const diagnosticLabel=()=>enabled()?'仅本机记录':'已关闭';
function openSummary(){
  const on=enabled(),{counts,pending}=load(),values=pending?.counts||counts,has=values.some(Boolean);
  const rows=values.map((n,i)=>n?`<div><span>${categories[i]}</span><b>${n} 次</b></div>`:'').join('');
  const message=pending?'上次未确认收到，重试只发送下列内容。新增记录将在下次单独展示。':has?'待发送的分类与次数':'尚未记录异常';
  const intro=`<p class="body-copy">${text}</p><p class="coach-tip">${help}</p>`;
  const footer=on?btn('diagnosticDisable','关闭并清除','','subtle')+(
    has?btn('diagnosticSend',state.profile?'发送这份摘要':'登录后可发送','','primary',state.profile?'':'disabled'):''
  ):btn('diagnosticEnable','仅在本机记录','','primary full');
  const ctx=sheet('诊断摘要',intro+(on?`<h3>${message}</h3><div class="diagnostic-counts">${rows}</div>
    <p class="coach-tip">当前版本 v${esc(installed)} · 关闭时会清除本机摘要，已发送的汇总保留。</p>`:''),
    {footer,cls:'diagnostic-sheet'});
  ctx.values=values;
  ctx.owner=state.profile;
}
function change(on){
  const ctx=top();if(!ctx||ctx.owner!==state.profile)return;
  if(!save(enabledKey,on?'on':null))return toast('本机空间不足，设置未改变');
  if(!on)save(bucket,null);
  dismiss();refresh();toast(on?'已开启本机记录，发送前会再确认':'已关闭并清除当前版本的诊断摘要');
}
function ticket(){
  return Array.from(crypto.getRandomValues(new Uint8Array(16)),n=>n.toString(16).padStart(2,'0')).join('');
}
async function send(){
  const ctx=top();
  if(!ctx?.owner||ctx.owner!==state.profile||ctx.sending||!enabled())return;
  if(!await ask('发送预览中的次数？','将向个人服务器提交上面列出的异常次数、版本和随机回执。新产生的异常留在本机。','确认发送'))return;
  if(ctx!==top()||ctx.owner!==state.profile||!enabled())return;
  const data=load();
  if(!data.pending){
    if(ctx.values.some((v,i)=>v>data.counts[i]))return toast('摘要已变化，请重新查看');
    data.pending={ticket:ticket(),counts:ctx.values};
    data.counts=data.counts.map((n,i)=>n-ctx.values[i]);
    if(!saveJson(bucket,data))return toast('本机存储不足，未发送');
  }
  ctx.sending=true;
  try{
    await api('cloud/diagnostics',data.pending);
    if(ctx.owner!==state.profile||!enabled())return;
    const now=load();
    if(now.pending?.ticket===data.pending.ticket){
      now.pending=null;
      saveJson(bucket,now);
    }
    if(ctx===top())dismiss();
    toast('诊断摘要已发送');
  }finally{ctx.sending=false}
}
actions({diagnostics:openSummary,diagnosticEnable:()=>change(true),diagnosticDisable:()=>change(false),diagnosticSend:send});
