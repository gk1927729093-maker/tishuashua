import { actions,api,ask,pref,refresh,save,state,toast } from './kit.js';
import { dayKey } from './season-core.js';
import { activeSubjects,remainingPlan } from './season.js';
import { memoSummary } from './memo-review.js';

const key='season_widget';
const native=()=>typeof window.TssUI?.studyWidget==='function';
export const widgetEnabled=()=>pref(key)==='on';
let token=0,delay,previous='',dirty=false;

// 启用后只向 Android 传当前空间的汇总数字。切换空间时先清除上次桌面内容。
function clearWidget(){
  ++token;clearTimeout(delay);previous='';dirty=false;
  try{window.TssUI?.studyWidget?.(false,0,-1,0,0,0)}catch{}
}
async function update(){
  const current=++token,profile=state.profile;
  try{
    const [{banks},clock]=await Promise.all([api('banks'),api('season/today')]);
    if(token!==current||profile!==state.profile||!widgetEnabled())return;
    const courses=activeSubjects(banks),{left}=remainingPlan(clock);
    const {seen,pending,passed}=memoSummary(0,new Set(banks.map(b=>b.id)));
    const values=[Math.ceil(left/60),courses[0]?.days??-1,seen,pending,passed];
    const stamp=dayKey()+' '+values.join(',');
    if(stamp===previous)return;
    window.TssUI.studyWidget(true,...values);
    previous=stamp;dirty=false;
  }catch{if(token===current)clearWidget()}
}
function schedule(){
  if(!native())return;
  if(!widgetEnabled()){if(previous)clearWidget();return}
  clearTimeout(delay);
  delay=setTimeout(update,180);
}
window.addEventListener('tssprofile',()=>{if(native()){clearWidget();schedule()}});
window.addEventListener('tsview',e=>{
  if(!['practice','exam','preview'].includes(e.detail))schedule();
});
window.addEventListener('tssmemochange',()=>{dirty=true});
document.addEventListener('visibilitychange',()=>{
  if(!native()||!widgetEnabled())return;
  if(document.hidden){
    if(dirty||state.route==='practice'){clearTimeout(delay);update()}
  }else schedule();
});
actions({
  async widgetInfo(el){
    const enabled=!widgetEnabled(),profile=state.profile;
    if(enabled&&!await ask('在桌面显示学习摘要？','添加「题刷刷今日备考」小组件后，将显示剩余时长、最近考试倒计时与背题数量。只在本机更新，不显示题库名称、题目或账号。关闭后只保留快捷入口。','开启摘要'))return;
    if(!el.isConnected||state.profile!==profile)return;
    if(!save(key,enabled?'on':null))return toast('本机空间不足，设置未改变');
    if(enabled)schedule();else clearWidget();
    refresh();toast(enabled?'已开启，可从桌面小组件列表添加':'桌面摘要已清除');
  }
});