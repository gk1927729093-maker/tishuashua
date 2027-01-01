import {$,esc,api,btn,top,dismiss,sheet,state,toast} from './kit.js';

function draw(ctx,progress){
  const {stage,parsed=0,total=0,done=0,samples=[]}=progress;
  const label=$('.parse-phase',ctx.el),bar=$('progress',ctx.el);
  label.textContent=stage||'正在读取文件';
  $('.parse-count',ctx.el).textContent=parsed?parsed.toLocaleString('zh-CN')+' 道':'';
  if(total>0){
    bar.max=total;bar.value=Math.min(total,Math.max(0,done));
  }else bar.removeAttribute('value');
  const area=$('.parse-samples',ctx.el);
  if(!samples.length||ctx.lastSample===samples[samples.length-1].index)return;
  ctx.lastSample=samples[samples.length-1].index;
  area.innerHTML=samples.slice(-3).map(s=>{
    const meta=[s.chapter,s.original_no?'原题 '+s.original_no:'',s.location||('第 '+s.row+' 行')].filter(Boolean).join(' · ');
    return '<li><small>'+esc(meta)+(s.invalid?' · 待核对':'')+'</small><span>'+esc(s.stem||'未识别到题干')+'</span></li>';
  }).join('');
}

export async function prepareLocal(kind,name,body,epoch){
  // 用户马上重选文件时，上一轮的取消通知不应挡住新预览。
  const notice=$('#toast');
  if(notice?.textContent==='已取消识别，没有导入题目')notice.classList.remove('show');
  const id=Array.from(crypto.getRandomValues(new Uint8Array(16)),n=>n.toString(16).padStart(2,'0')).join('');
  const endpoint='import/progress/'+id;
  const controller=new AbortController();
  let ctx,timer,closed=false,cancelled=false;
  const cancel=()=>{
    if(closed||cancelled)return;
    cancelled=true;
    controller.abort();
    // 文件预检无数据库写入。即使响应先于取消到达，也要让服务端丢弃缓存。
    api(endpoint+'/cancel',{}).catch(()=>{});
    if(ctx&&top()===ctx)dismiss(null,true);
  };
  const current=()=>!closed&&!cancelled&&epoch===state.epoch;
  const poll=async()=>{
    if(!current())return cancel();
    try{
      const data=await api(endpoint);
      if(!current())return cancel();
      if(data.cancelled)return cancel();
      draw(ctx,data);
    }catch{/* 进度请求失败时仍以文件预检返回的完整结果为准。 */}
    if(current())timer=setTimeout(poll,175);
  };
  const delay=setTimeout(()=>{
    if(!current())return cancel();
    ctx=sheet('正在识别', '<div class="parse-status" role="status"><span class="parse-phase">正在读取文件</span><b class="parse-count"></b></div>'+
      '<progress aria-label="当前阶段"></progress><ol class="parse-samples"></ol><p class="parse-help">先看看识别到的题目。完成后再选章节、检查答案，确认前不会写入题库。</p>',
      {cls:'parse-live',blocked:true,footer:btn('cancelParsing','取消识别','','subtle full')});
    $('[data-act=cancelParsing]',ctx.el).onclick=e=>{
      e.stopPropagation();cancel();toast('已取消识别，没有导入题目');
    };
    ctx.done.then(cancel);
    poll();
  },120);
  try{
    const pv=await api('import/prepare?'+new URLSearchParams({kind,name,progress:id}),body,'POST',controller.signal);
    if(!current()){cancel();return null;}
    return pv;
  }catch(err){
    if(cancelled||err?.name==='AbortError')return null;
    throw err;
  }finally{
    closed=true;clearTimeout(delay);clearTimeout(timer);
    if(ctx&&top()===ctx)dismiss(null,true);
  }
}
