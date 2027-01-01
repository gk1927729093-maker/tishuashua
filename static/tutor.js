import { $, api, ask, btn, sheet, field, area, esc, top, dismiss, actions, go, toast } from './kit.js';

export async function destination(){
  const ctx=top(),cfg=await api('settings/ai');
  if(top()!==ctx)return;
  if(!cfg.configured){
    if(await ask('尚未配置 AI 模型','使用自己的模型服务，可能产生费用。你可以继续离线学习。','前往设置'))go('ai');
    return;
  }
  return {base_url:cfg.base_url,model:cfg.model};
}
export const charges=target=>`<p class="lab-copy">经你确认后，以下内容将发送给 ${esc(target.model)}（${esc(new URL(target.base_url).host)}）。服务商可能按量收费，请先移除个人信息。</p>`;
export async function tutor(q,user,question){
  const target=await destination();
  if(!target)return;
  const prompt=[question,'题库答案　'+q.answer,user?'我的作答　'+user:'',user&&user!==q.answer?'我的答案为什么不对？':'请讲解判断依据与常见误区。'].filter(Boolean).join('\n');
  const ctx=sheet('AI 讲题 · 发送前预览',charges(target)+
    field('题目与问题',area('prompt',prompt,'请输入问题',5))+
    field('参考材料',area('material',[q.passage,q.explanation].filter(Boolean).join('\n'),'可粘贴你确认能使用的材料',5),'不会附带笔记、账号或作答历史。'),
    {cls:'workbench',footer:btn('dismiss','取消','','subtle')+btn('sendTutor','确认发送')});
  ctx.target=target;
}
actions({sendTutor:async()=>{
  const ctx=top(),prompt=$('#prompt',ctx.el).value,material=$('#material',ctx.el).value;
  if(!prompt.trim())return toast('请填写问题');
  const data=await api('ai/tutor',{...ctx.target,prompt,material});
  if(ctx!==top())return;
  dismiss();
  const evidence=data.quotes.map(q=>`<p class="review-facts">第 ${material.slice(0,material.indexOf(q)).split('\n').length} 段　${esc(q)}</p>`).join('');
  sheet('AI 讲解',`<small>${evidence?'已找到原文，引文能否支持结论请自行判断。':'未找到可核对的原文，以下内容待核实。'}不会修改题库与成绩。</small>
    <p class="lab-copy">${esc(data.explanation)}</p>${evidence}${data.tokens?`<small>服务商报告用量 ${data.tokens} tokens</small>`:''}`,
    {cls:'workbench',footer:btn('dismiss','回到复习')});
}});
