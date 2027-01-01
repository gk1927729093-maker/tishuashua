import { $, $$, esc, api, actions, btn, copy, sheet, top, dismiss, ask, toast, state, pref, save, field, area, input, formatAnswer } from './kit.js';
import { sentences, difference, maskWord, lines, traceRows, compareSteps } from './recall.js';

const promptText=q=>[q.stem,...q.options.map(o=>o.key+'. '+o.text)].join('\n');
const answerText=q=>[formatAnswer(q,q.answer),q.explanation].filter(Boolean).join('\n');
const labels={question:'题目',word:'语境填空',points:'采分点',pair:'易混题',note:'笔记'};
const tools={card:'bookmark',note:'note',read:'text',points:'list',trace:'grid',pin:'link',compare:'copy',tutor:'spark'};
const tap=(key,label,style='soft mini',id='')=>btn('work',label,tools[key]||'',style,`data-work="${key}" data-i="${id}"`);
const text=t=>`<p class="lab-copy">${esc(t)}</p>`;
const diff=(a,b)=>difference(a,b).map(d=>d.changed?`<mark>${esc(d.text)}</mark>`:esc(d.text)).join('');
// 每个弹层单独持有当前题目和操作，关闭即释放。
actions({work:el=>top()?.tools?.[el.dataset.work]?.(el,+el.dataset.i)});
function panel(title,body,footer,tools){
  const ctx=sheet(title,body,{cls:'workbench',footer});
  ctx.tools=tools;
  ctx.val=id=>$('#'+id,ctx.el).value.trim();
  return ctx;
}
async function add(card){
  await api('cards',card);
  toast('已存到「我的 · 口袋复习卡」');
}
function edit(card={}){
  const points=card.kind==='points'||!card.kind;
  const ctx=panel(points?'采分点背诵卡':'制作复习卡',
    field('正面',area('front',card.front,'题目或提示语',3))+
    field(points?'背面 · 每行一个采分点':'背面',area('back',card.back,'参考答案',5))+
    field('提示词（选填）',input('hint',card.hint,'回忆时可以单独展开'))+
    '<small>复习卡默认保存在本机，可单独同步。发布题库不会分享复习卡。</small>',
    tap('add','存为复习卡','primary'),{add:async()=>{
      const back=ctx.val('back'),front=ctx.val('front');
      if(!front||!back)return toast('请补全正面与背面');
      if(points&&lines(back).length>100)return toast('请拆成每张不超过 100 个采分点的小卡');
      await add({front,back:points?lines(back).join('\n'):back,hint:ctx.val('hint'),kind:card.kind||'points'});
      if(ctx===top())dismiss(true);
    }});
  return ctx.done;
}
function grade(c){return c.marks?`上次自评 ${c.marks.filter(Boolean).length} / ${c.marks.length}${c.marks.every(Boolean)?'':' · 先回忆漏背点'}`:'';}
function flip(card,refresh){
  const points=card.kind==='points',hint=card.hint?`<details><summary>关键词提示</summary>${text(card.hint)}</details>`:'';
  const missing=card.marks?.map((hit,i)=>hit?'':'第 '+(i+1)+' 点').filter(Boolean).join('、');
  const back=points?lines(card.back).map((p,i)=>`<label class="card-line"><input type="checkbox"><span>${esc(p)}</span></label>`).join(''):text(card.back);
  const ctx=panel(labels[card.kind],text(card.front)+hint+
    (missing?text('上次漏背了'+missing):'')+
    `<details class="flip"><summary>揭开${points?'采分点':'背面'}</summary>${back}
       ${points?tap('grade','保存本次自评'):''}</details>
     <small>仅用于回忆，不改变对错、进度和成绩。${card.peer?'可在 '+esc(card.due)+' 复测第二题。':''}</small>`,
    tap('remove','删除','plain red')+(card.peer&&card.ready?tap('retry','复测第二题','primary'):btn('dismiss','收好')),{
    grade:async()=>{
      const marks=$$('input',ctx.el).map(x=>x.checked);
      await api('cards/'+card.id,marks);
      card.marks=marks;
      if(top()===ctx)dismiss();
      toast(grade(card));return refresh();
    },
    remove:async()=>{
      if(!await ask('删除这张卡？','原题、笔记和作答记录会保留。','删除',true))return;
      await api('cards/'+card.id,undefined,'DELETE');
      if(ctx===top())dismiss();
      return refresh();
    },
    retry:async()=>{
      const {question:q}=await api('questions/'+card.peer);
      if(ctx!==top()||!await ask('开始单题复测？','本次提交会计入作答，原进度保留在「多组进度」。','开始'))return;
      return state.start({bank_id:q.bank_id,question_ids:[q.id],mode:'order',label:'易混题复测'});
    }
  });
}
function exportCards(items){
  if(!items.length)return toast('先勾选要导出的卡片');
  const value=items.map((c,i)=>`${i+1}. ${c.front}\n\n${c.back}`).join('\n\n─────\n\n');
  const note=items.some(c=>c.kind==='note')?'含你勾选的个人笔记，请确认分享范围。':'只包含以下正面与背面。';
  panel(`导出预览 · ${items.length} 张`,`<small>${note}</small>`+text(value),
    tap('copy','复制','subtle')+(window.TssUI?.saveText?tap('file','保存','primary'):'')+
    (window.TssUI?.shareText?tap('share','分享','primary'):''),{
      copy:()=>copy(value),share:()=>window.TssUI.shareText(value),file:()=>window.TssUI.saveText(value)
    });
}
export async function pocket(){
  const selected=new Map();
  let offset=0,rows=[],stamp=0;
  const ctx=panel('口袋复习卡','<small>点开回忆，勾选后可导出。默认保存在本机，可在个人云端选择同步。</small><div class="my-cards"></div>',
    tap('new','新建背诵卡','subtle')+tap('export','导出预览','primary'),{
    new:async()=>{if(await edit())await load(0);},
    flip:(el,i)=>flip(rows[i],()=>{selected.delete(rows[i].id);return load(offset);}),
    page:(el,i)=>load(i),
    export:()=>exportCards([...selected.values()])
  });
  const list=$('.my-cards',ctx.el);
  list.onchange=e=>{
    const c=rows[+e.target.dataset.i];
    if(e.target.checked)selected.set(c.id,c);else selected.delete(c.id);
    if(selected.size>60){selected.delete(c.id);e.target.checked=false;toast('请分批导出，每次最多 60 张');}
    count();
  };
  const count=()=>{$('[data-work=export] span',ctx.el).textContent='导出预览'+(selected.size?' · '+selected.size:'');};
  async function load(start){
    if(!ctx.el.isConnected)return;
    const n=++stamp,data=await api('cards?offset='+start);
    if(stamp!==n||!ctx.el.isConnected)return;
    if(!data.items.length&&start)return load(start-20);
    offset=start;rows=data.items;
    list.innerHTML=(rows.map((c,i)=>`<div class="card-line">
      <input type="checkbox" data-i="${i}" aria-label="导出第 ${offset+i+1} 张" ${selected.has(c.id)?'checked':''}>
      <button data-act="work" data-work="flip" data-i="${i}"><small>${labels[c.kind]}　${grade(c)}${c.ready&&c.peer?' · 今天可复测':''}</small>
      <b class="one-line">${esc(c.front.slice(0,120))}</b></button></div>`).join('')||text('在题目详情或作答后打开「专项复习」，就能把题目、原句和笔记存到这里。'))+
      `<div class="between">${start?tap('page','上一页','plain',start-20):''}${data.more?tap('page','下一页','plain',start+20):''}</div>`;
    count();$('.sheet-body',ctx.el).scrollTop=0;
  }
  await load(0);
}

function reading(q,user){
  const listening=q.qtype==='listening',source=sentences(q.passage||q.explanation?.match(/【听力原文】\s*([\s\S]*?)(?=\n【|$)/)?.[1]);
  if(!source.length)return toast('本题没有附原文，无法定位依据句');
  const option=a=>[...String(a||'').split(/[,;]/)].map(key=>q.options.find(o=>o.key===key)?.text||key).join('、');
  let i=0;
  const ctx=panel(listening?'逐句听写':'定位依据句',
    text(q.stem)+(user?text('我的作答　'+option(user)):'')+text('题库答案　'+option(q.answer))+
    `<small>${listening?'可在题目中设定录音区间再听写。':'选出支持答案的原句，点击单词制作语境填空。'}</small>
     <div class="between">${tap('prev','上句','plain')}<b id="sentenceNo"></b>${tap('next','下句','plain')}</div>
     ${listening?field('听写',area('heard','','写下听到的句子',3))+tap('check','对照原文'):''}
     <div id="evidence"></div>`,
    tap('word','存语境填空','primary'),{
      prev:()=>show(i-1),next:()=>show(i+1),check:()=>show(i,true),
      token:el=>{$('#word',ctx.el).value=el.textContent;},
      word:async()=>{
        const word=ctx.val('word'),front=maskWord(source[i],word);
        if(front)await add({kind:'word',front,back:word+'\n'+source[i]});
        else toast('请先从原句中选一个英文单词');
      }
    });
  function show(index,reveal=false){
    i=index;
    const at=s=>$('[data-work='+s+']',ctx.el);
    at('prev').disabled=!i;at('next').disabled=i===source.length-1;
    at('word').disabled=listening&&!reveal;
    $('#sentenceNo',ctx.el).textContent=`${i+1} / ${source.length}`;
    const node=$('#evidence',ctx.el);
    if(listening&&!reveal){$('#heard',ctx.el).value='';node.replaceChildren();return;}
    const line=source[i];
    const check=reveal?`<p class="lab-copy">${diff(ctx.val('heard'),line)}</p>`:'';
    node.innerHTML=check+`<p class="sentence" lang="en">${line.split(/([a-z]+(?:['’-][a-z]+)*)/gi).map((t,j)=>j%2?`<button data-act="work" data-work="token">${esc(t)}</button>`:esc(t)).join('')}</p>`+
      field('原句中的单词',input('word','','点选或输入原词'));
  }
  show(0);
}

function trace(q){
  const [head=['变量值','输出','结束条件'],...steps]=traceRows(q.explanation);
  const ctx=panel('代码推演',`<pre class="lab-code">${esc(q.stem)}</pre><small>${steps.length?'按所附标准步骤核对。':'未附标准步骤，表格供手动推演。只展示题库给出的答案。'}</small>
    <div class="trace-wrap"><table><thead><tr><th>轮次</th>${head.map(s=>`<th>${esc(s)}</th>`).join('')}</tr></thead><tbody></tbody></table></div>
    <div class="between">${tap('row','增加一轮')}${tap('pop','撤回末轮','plain')}</div><p class="lab-copy" role="status"></p>`,
    tap('check',steps.length?'核对推演':'查看参考答案','primary'),{
      row:()=>append(),pop:()=>{if(body.rows.length>1)body.lastElementChild.remove();},
      check:()=>{
        const rows=Array.from(body.rows,r=>$$('input',r).map(v=>v.value));
        const error=compareSteps(steps,rows);
        $('.lab-copy',ctx.el).textContent=!steps.length?answerText(q):!error?'每一步都与所附过程一致。':
          `先看第 ${error.i+1} 轮的「${head[error.j]}」，参考值为 ${error.expected||'空'}。`;
        if(error)body.rows[error.i]?.cells[error.j+1].querySelector('input').focus();
      }
    });
  const body=$('tbody',ctx.el);
  function append(){
    const n=body.rows.length+1;
    if(n>200)return toast('单次推演最多 200 轮');
    body.insertRow().innerHTML=`<th>${n}</th>`+head.map(h=>`<td><input class="control" aria-label="第 ${n} 轮，${esc(h)}"></td>`).join('');
  }
  append();
}
const pin='season_compare';
async function compare(q,id){
  const {question:first}=await api('questions/'+id);
  const a=promptText(first),b=promptText(q);
  const ctx=panel('易混题对照',`<small>高亮两题用词差异，确认后才关联。原题和成绩均会保留。</small>
      <div class="compare-grid"><div>甲题<p class="lab-copy">${diff(a,b)}</p>${text(answerText(first))}</div>
      <div>乙题<p class="lab-copy">${diff(b,a)}</p>${text(answerText(q))}</div></div>`+
      field('我的判断依据',area('why','','注意哪一个条件？',2)),
    tap('link','关联并安排明天复测','primary'),{link:async()=>{
      const reason=ctx.val('why');
      if(!reason)return toast('请先写下一个区别');
      await add({kind:'pair',peer:q.id,front:'甲题　'+a+'\n\n乙题　'+b,back:reason+'\n甲　'+answerText(first)+'\n乙　'+answerText(q)});
      save(pin,null);
      if(ctx===top()){dismiss();dismiss();}
    }});
}
export function openLab(q,user=''){
  const first=Number(pref(pin)),second=first&&first!==q.id;
  const ctx=panel('专项复习',`<p class="one-line">${esc(q.stem)}</p>
    <div class="lab-tools">${tap('card','制作题目卡')}${q.note?tap('note','制作笔记卡'):''}
    ${q.passage||q.qtype==='reading'||q.qtype==='listening'?tap('read',q.qtype==='listening'?'逐句听写':'英语精读'):''}
    ${tap('points','采分点背诵')}${tap('trace','代码推演')}
    ${second?tap('compare','对照已选题目'):''}${tap('pin',first===q.id?'取消待对照':first?'换为这道题':'选为易混题')}
    ${tap('tutor','AI 讲题 · 先预览')}</div><small>选为易混题后，打开另一题的专项复习即可对照。复习工具不改变判分。</small>`,btn('pocket','我的复习卡','bookmark','subtle'),{
    card:()=>edit({kind:'question',front:promptText(q),back:answerText(q)}),
    note:()=>edit({kind:'note',front:q.stem,back:q.note}),
    points:()=>edit({front:q.stem,back:(q.explanation||answerText(q)).replace(/[；;。]\s*/g,'\n').trim(),hint:q.knowledge}),
    trace:()=>trace(q), read:()=>reading(q,user),
    pin:()=>{
      if(!save(pin,first===q.id?null:q.id))return toast('本机空间不足');
      dismiss();toast(first===q.id?'已取消选择':'请打开另一题的专项复习');
    },
    compare:()=>compare(q,first),
    tutor:async()=>{const {tutor}=await import('./tutor.js');if(ctx===top())await tutor(q,user,promptText(q));}
  });
}
