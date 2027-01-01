import { $, $$, esc, icon, types, field, input, select, api, pref, saveJson, state, sheet, ask, top, dismiss, toast, fail } from './kit.js';
import { animate, haptic } from './motion.js';

// 快速抽题与英语整卷仍用原有计时按钮。自由卷另记输入值，模式来回切换时保留草稿。
const scopes=[['all','全库'],['wrong','错题'],['bookmarked','收藏'],['unanswered','未做']];
const orders=[['by_type','按题型排列'],['mixed','混合出题'],['original','按原题顺序']];
const names=Object.keys(types);
const catalogFor=(bank,recent=0,signal)=>api('exam/catalog?bank_id='+bank+'&whole_material=true&exclude_recent='+recent,undefined,'GET',signal);
const valueAt=(obj,key)=>Object.prototype.hasOwnProperty.call(obj,key)?obj[key]:0;
const sum=list=>list.reduce((a,b)=>a+b,0);
const own=(o,k)=>Object.prototype.hasOwnProperty.call(o,k);
const valid=ok=>{if(!ok)throw Error('组卷方案格式不正确，请检查模板。');};
const whole=(n,min=1,max=Number.MAX_SAFE_INTEGER)=>Number.isSafeInteger(n)&&n>=min&&n<=max;
const score=(n,max)=>typeof n==='number'&&whole(n*2,1,max*2);

// 本机和离线换机共用同一份白名单。期望值只用来核对组卷，不改变服务器的判分方式。
export function layout(value){
  valid(value&&typeof value==='object');
  const {custom:c,duration,target_count,target_score}=value;
  valid(whole(duration,1,300)&&c&&c.counts&&['ratio',...scopes.map(([k])=>k)].includes(c.scope));
  valid(orders.some(([k])=>k===c.order));
  const custom={scope:c.scope,order:c.order,counts:{}},result={custom,duration};
  if(c.scope==='ratio'){
    valid(whole(c.unanswered_percent,0,100));
    custom.unanswered_percent=c.unanswered_percent;
  }
  if(c.exclude_recent!=null){valid(whole(c.exclude_recent,0,20));custom.exclude_recent=c.exclude_recent;}
  if(c.whole_material!=null){valid(c.whole_material===true);custom.whole_material=true;}
  if(c.points!=null){valid(typeof c.points==='object');custom.points={};}
  for(const [key,n] of Object.entries(c.counts)){
    valid(own(types,key)&&whole(n));custom.counts[key]=n;
    if(custom.points){valid(score(c.points[key],100));custom.points[key]=c.points[key];}
  }
  const keys=Object.keys(custom.counts);
  valid(keys.length&&(!custom.points||keys.length===Object.keys(c.points).length));
  if(c.chapters!=null){
    valid(Array.isArray(c.chapters)&&c.chapters.length&&c.chapters.every(s=>typeof s==='string')&&new Set(c.chapters).size===c.chapters.length);
    custom.chapters=c.chapters;
  }
  if(target_count!=null){valid(whole(target_count));result.target_count=target_count;}
  if(target_score!=null){valid(score(target_score,Number.MAX_SAFE_INTEGER));result.target_score=target_score;}
  return result;
}
export function templates(items){
  valid(Array.isArray(items));
  const seen=new Set();
  return items.map(t=>{
    const name=typeof t?.name==='string'&&t.name.trim();
    valid(name&&name.length<=40&&!seen.has(name));seen.add(name);
    return {name,...layout(t)};
  });
}

function templateTools(host,bank,inspect,apply,chapters){
  const key='exam_templates_'+bank,last='exam_layout_'+bank,uid=state.profile;
  const active=()=>host.isConnected&&uid===state.profile;
  const read=()=>templates(JSON.parse(pref(key,'[]')));
  const snapshot=draft=>layout({...draft,custom:{chapters,...draft.custom}});
  const current=()=>{
    const draft=inspect();
    if(draft.error)throw Error(draft.error);
    return snapshot(draft);
  };
  const open=$('#mixTemplates',host);
  function caption(){
    const n=read().length;
    open.textContent=n?`我的模板 · ${n}`:'我的模板';open.disabled=!n;
  }
  function edit(index=-1){
    const items=read(),previous=items[index],draft=previous||current(),original=pref(key);
    const ctx=sheet(previous?'管理模板':'保存为模板',
      field('模板名称',input('mixName',previous?.name||'','例如 期末冲刺','maxlength="40"'))+
      `<p class="hint-gap">${sum(Object.values(draft.custom.counts))} 题 · ${draft.duration} 分钟，只保存在本机当前学习空间。</p>`+
      (previous?'<div class="template-options"><button type="button" data-template="update">用当前设置更新</button><button type="button" data-template="delete">删除模板</button></div>':''),
      {footer:`<button type="button" class="btn primary full" data-template="save">${previous?'保存名称':'保存模板'}</button>`});
    ctx.el.onclick=async e=>{
      const action=e.target.closest('[data-template]')?.dataset.template;
      if(!action||!active()||top()!==ctx)return;
      try{
        const name=$('#mixName',ctx.el).value.trim();
        if(action==='delete'){
          if(!await ask('删除这个模板？','不会影响已生成的试卷和学习记录。','删除',true))return;
          items.splice(index,1);
        }else{
          if(!name)return toast('请输入模板名称');
          if(items.some((t,i)=>i!==index&&t.name===name))return toast('已有同名模板，请换个名称');
          const next=action==='update'?current():draft;
          if(action==='update'&&!await ask('更新模板？','将替换这套模板的抽题范围、题量、分值和时长。','更新'))return;
          items[previous?index:items.length]={...next,name};
        }
        if(!active()||top()!==ctx)return;
        if(pref(key)!==original)return toast('模板已变化，请重新打开');
        if(!saveJson(key,templates(items)))return toast('本机空间不足，原模板保持不变');
        dismiss();caption();toast(action==='delete'?'已删除模板':'模板已保存');
      }catch(e){fail(e);}
    };
  }
  open.onclick=()=>{
    try{
      const items=read();
      const ctx=sheet('我的模板',items.map((t,i)=>`<div class="template-row">
        <button type="button" data-load="${i}"><b>${esc(t.name)}</b><small>${sum(Object.values(t.custom.counts))} 题 · ${t.duration} 分钟</small></button>
        <button type="button" data-edit="${i}" aria-label="管理${esc(t.name)}">${icon('edit',19)}</button></div>`).join(''));
      ctx.el.onclick=e=>{
        const el=e.target.closest('[data-load],[data-edit]');
        if(!el||!active()||top()!==ctx)return;
        dismiss();
        try{if(el.hasAttribute('data-load'))apply(items[+el.dataset.load]);else edit(+el.dataset.edit);}
        catch(e){fail(e);}
      };
    }catch(e){fail(e);}
  };
  $('#mixSave',host).onclick=()=>{try{edit();}catch(e){fail(e);}};
  const restore=$('#mixRestore',host);
  restore.hidden=!pref(last);
  restore.onclick=()=>{try{apply(layout(JSON.parse(pref(last))));}catch(e){fail(e);}};
  try{caption();}catch(e){fail(e);}
  return draft=>{if(active()&&!saveJson(last,snapshot(draft)))toast('试卷已生成，上次方案未能保存');};
}

// 各题型配额固定时，未练题数量下限来自错题缺口，上限由实际未练题及该题型配额的较小值决定。
export function ratioPlan(counts,sources,percent){
  let min=0,max=0,total=0;
  for(const [kind,n] of Object.entries(counts)){
    min+=Math.max(0,n-sources[kind].wrong);
    max+=Math.min(n,sources[kind].unanswered);
    total+=n;
  }
  const fresh=Math.round(total*percent/100),wrong=total-fresh;
  const error=fresh<min?`真错题需 ${wrong} 道，按题型只能选 ${total-min} 道，还差 ${min-fresh} 道`:
    fresh>max?`未练题需 ${fresh} 道，按题型只能选 ${max} 道，还差 ${fresh-max} 道`:'';
  return {fresh,wrong,error};
}

function setup(ctx,host,catalog,bank,onChange) {
  let {groups}=catalog;
  const chapters=[...new Set(groups.map(row=>row.chapter))];
  const kinds=names.filter(k=>groups.some(row=>row.kind===k));
  const countLine=(k)=>`<div class="mix-line" data-kind="${k}">
    <div class="mix-name"><b>${types[k]}</b><small></small></div>
    <div class="mix-adjust"><button type="button" data-delta="-1" aria-label="减少${types[k]}">−</button>
    <input type="number" min="0" step="1" inputmode="numeric" data-amount="${k}" aria-label="${types[k]}题量" value="0">
    <button type="button" data-delta="1" aria-label="增加${types[k]}">+</button></div>
    <label class="mix-points" hidden><input data-points="${k}" aria-label="${types[k]}每题分值" type="number" step="0.5" min="0.5" max="100" inputmode="decimal" value="${k==='translation'?15:k==='multiple'?2:1}">分</label>
  </div>`;
  host.innerHTML=`<div class="mix-head mix-templates">
      <button type="button" id="mixTemplates">我的模板</button>
      <button type="button" id="mixSave">保存模板</button>
      <button type="button" id="mixRestore" hidden>用上次方案</button></div>
    <div class="mix-missing" role="alert" hidden></div>
    <div class="mix-scopes" role="group" aria-label="抽题范围">${scopes.map(([k,label])=>`<button type="button" data-scope="${k}" aria-pressed="${k==='all'}">${label}<small></small></button>`).join('')}
      <button type="button" data-scope="ratio" aria-pressed="false">按比例混合<small></small></button>
      <label class="mix-exclude">${select('mixRecent',Array.from({length:21},(_,i)=>[i,i?'排除近 '+i+' 卷':'不排除近卷']),0)}</label>
    </div>
    <div id="mixBalance" hidden>
      <div><label>未练 <input type="number" id="mixRatio" min="0" max="100" step="1" inputmode="numeric" value="70"> %</label><span id="mixWrongRatio"></span></div>
      <input type="range" id="mixSlider" aria-label="未练题占比" min="0" max="100" step="1" value="70">
      <small id="mixProjection"></small>
    </div>
    <div id="mixRecentNote" role="status" hidden></div>
    <details class="mix-chapters" ${chapters.length<=1?'hidden':''}><summary>章节选择<span></span>${icon('down',16)}</summary>
      <div class="mix-tools"><button type="button" data-chapters="all">全选</button><button type="button" data-chapters="none">清空</button></div>
      <div class="mix-grid"></div>
    </details>
    <div class="mix-head"><b>各题型题量</b><div><button type="button" data-fill="10">配 10 题</button><button type="button" data-fill="all">全部</button><button type="button" data-fill="0">清空</button></div></div>
    <div class="mix-lines">${kinds.map(countLine).join('')}</div>
    <label class="mix-check"><span>自定义每题分值<small>默认满分 100 分</small></span><input type="checkbox" id="mixWeighted" role="switch"></label>
    <details class="mix-goals"><summary>核对题量和满分<span>选填</span>${icon('down',16)}</summary>
      <div class="mix-config">${field('期望题量',input('mixTargetCount','','不限','type="number" min="1" step="1" inputmode="numeric"'))}
      ${field('期望满分',input('mixTargetScore','','不限','type="number" min="0.5" step="0.5" inputmode="decimal"'))}</div>
    </details>
    <div class="mix-config">${field('试题排列',select('mixOrder',orders,'by_type'))}
       ${field('考试时长（分钟）','<input id="mixTime" type="number" inputmode="numeric" min="1" max="300" step="1" value="10" class="control">')}</div>
    <p class="mix-explain"></p>`;
  const chaptersBox=$('.mix-chapters',host), grid=$('.mix-grid',host);
  const scopeBtns=$$('[data-scope]',host);
  const amounts=$$('[data-amount]',host), lines=$$('.mix-line',host);
  const weighted=$('#mixWeighted',host), minutes=$('#mixTime',host), order=$('#mixOrder',host);
  const recent=$('#mixRecent',host),notice=$('#mixRecentNote',host),missing=$('.mix-missing',host);
  const ratio=$('#mixRatio',host),slider=$('#mixSlider',host),balance=$('#mixBalance',host);
  const goalCount=$('#mixTargetCount',host),goalScore=$('#mixTargetScore',host);
  recent.setAttribute('aria-label','排除最近已交试卷');
  const chapterNumbers=new Map(chapters.map((name,i)=>[name,i]));
  const selected=new Set(chapters);
  let scope='all',limits={},sources={}, chapterCounts=[],page=0,pending=false,problem='',controller;
  const pageSize=30;
  function displayChapters(){
    if(!chaptersBox.open)return;
    const start=page*pageSize;
    grid.innerHTML=chapters.slice(start,start+pageSize).map((name,n)=>{
      const i=n+start;
      return `<label><input type="checkbox" data-chapter="${i}" ${selected.has(name)?'checked':''}>
        <span>${esc(name||'未分章')}</span><small>${chapterCounts[i]} 题</small></label>`;
    }).join('')+(chapters.length>pageSize ? `<div class="mix-pages"><button type="button" data-page="-1" ${start?'':'disabled'}>上一页</button><span>${page+1} / ${Math.ceil(chapters.length/pageSize)}</span><button type="button" data-page="1" ${start+pageSize>=chapters.length?'disabled':''}>下一页</button></div>`:'');
  }
  function available(){
    limits=Object.fromEntries(kinds.map(k=>[k,0]));
    sources=Object.fromEntries(kinds.map(k=>[k,{wrong:0,unanswered:0}]));
    const bySource={all:0,wrong:0,bookmarked:0,unanswered:0,ratio:0};
    chapterCounts=chapters.map(()=>0);
    for(const g of groups) {
      const fresh=g.ratio_unanswered??g.unanswered,wrong=g.ratio_wrong??g.wrong;
      const n=scope==='ratio'?fresh+wrong:g[scope];
      chapterCounts[chapterNumbers.get(g.chapter)]+=n;
      if(!selected.has(g.chapter))continue;
      for(const [key] of scopes)bySource[key]+=g[key];
      bySource.ratio+=fresh+wrong;
      if(kinds.includes(g.kind)){
        limits[g.kind]+=n;
        sources[g.kind].wrong+=wrong;
        sources[g.kind].unanswered+=fresh;
      }
    }
    balance.hidden=scope!=='ratio';
    for(const btn of scopeBtns) {
      btn.setAttribute('aria-pressed',String(btn.dataset.scope===scope));
      $('small',btn).textContent=bySource[btn.dataset.scope];
    }
    $('summary span',chaptersBox).textContent=selected.size===chapters.length?'全部章节':`已选 ${selected.size} / ${chapters.length} 章`;
    lines.forEach((line,i)=>{
      const k=line.dataset.kind;
      amounts[i].max=limits[k];
      $('small',line).textContent=scope==='ratio'?`未练 ${sources[k].unanswered} · 错 ${sources[k].wrong}`:`可选 ${limits[k]} 题`;
    });
    const ten=$('[data-fill="10"]',host);
    ten.hidden=bySource[scope]<=10;
  }
  function distribute(limit){
    const cap=sum(Object.values(limits));
    const total=Math.min(limit,cap);
    const units=amounts.map((input,i)=>{
      const raw=cap ? total*limits[kinds[i]]/cap : 0;
      input.value=Math.floor(raw);
      return {input,part:raw-Math.floor(raw)};
    });
    let extra=total-sum(amounts.map(el=>+el.value));
    for (const {input} of units.sort((a,b)=>b.part-a.part)) {
      if (!extra)break;
      if (+input.value < +input.max) {input.value=Number(input.value)+1;extra--;}
    }
  }
  async function recount(){
    controller?.abort();
    const task=controller=new AbortController(),n=Number(recent.value);
    const current=()=>task===controller&&host.isConnected&&!task.signal.aborted;
    pending=true;problem='';notice.hidden=false;notice.textContent='正在重新统计题量…';onChange();
    try{
      const next=n?await catalogFor(bank,n,task.signal):catalog;
      if(!current())return;
      if(!next.groups?.length||next.groups.some(g=>!chapterNumbers.has(g.chapter)||!kinds.includes(g.kind)))throw Error('题库已变化，请重新打开组卷面板。');
      groups=next.groups;
      notice.hidden=!n;
      notice.textContent=next.recent_count?`已排除本题库最近 ${Math.min(n,next.recent_count)} 套已交试卷中的 ${next.excluded} 题。`:'本题库暂无已交试卷。';
      available();displayChapters();
    }catch(e){
      if(!current())return;
      problem='可用题量尚未确认';
      notice.innerHTML=esc(e.message)+' <button type="button" class="tiny-link">重新统计</button>';
      $('button',notice).onclick=recount;
    }finally{if(current()){pending=false;onChange();}}
  }
  ctx.done.then(()=>controller?.abort());

  function inspect(){
    const counts={}, points={};
    let total=0, full=0;
    let error=pending?'正在统计可用题量…':problem||(!missing.hidden?'模板范围已变化，请先核对':!selected.size?'请至少选择一个章节':'');
    lines.forEach((line,i)=>{
      const k=line.dataset.kind, amount=amounts[i], n=Number(amount.value);
      const item=$('[data-points]',line), score=Number(item.value);
      const badAmount=amount.validity.badInput||!Number.isInteger(n)||n<0||n>limits[k];
      const badValue=weighted.checked&&n>0&&(!Number.isFinite(score)||score<.5||score>100||!Number.isInteger(score*2));
      amount.setAttribute('aria-invalid',String(badAmount));
      item.setAttribute('aria-invalid',String(badValue));
      $('.mix-points',line).hidden=!weighted.checked;
      item.disabled=!n;
      $('[data-delta="-1"]',line).disabled=n<=0;
      $('[data-delta="1"]',line).disabled=n>=limits[k];
      if(badAmount)error ||= n>limits[k]?`${types[k]}可用 ${limits[k]} 题，还差 ${n-limits[k]} 题`:`请为${types[k]}填写非负整数`;
      if(badValue)error ||= '每题 0.5 至 100 分，按 0.5 分递增';
      if(n>0 && !badAmount){
        counts[k]=n;total+=n;
        if(weighted.checked&&!badValue){points[k]=score;full+=score*n;}
      }
    });
    if(!total)error ||= sum(Object.values(limits))?'请至少选一道题':'当前范围没有题目，请调整范围或章节';
    const duration=Number(minutes.value),badTime=!Number.isInteger(duration)||duration<1||duration>300;
    if(badTime)error ||= '考试时长为 1 至 300 分钟，请填写整数';
    minutes.setAttribute('aria-invalid',String(badTime));
    const tip=weighted.checked?'每题可设 0.5 至 100 分。':'各题等分，满分 100 分。';
    $('.mix-check small',host).textContent=weighted.checked?'按各题分值合计':'默认满分 100 分';
    $('.mix-explain',host).textContent=tip+(counts.translation?'翻译交卷后按 15 分制自评，再折算得分。':'')+
      '材料题整组抽取，实际组合以开考时校验为准。';
    const custom={scope,order:order.value,counts,whole_material:true,exclude_recent:Number(recent.value)};
    if(scope==='ratio'){
      const percent=ratio.valueAsNumber,ok=whole(percent,0,100);
      ratio.setAttribute('aria-invalid',String(!ok));
      $('#mixWrongRatio',host).textContent=ok?'真错 '+(100-percent)+' %':'请输入整数';
      const split=ok?ratioPlan(counts,sources,percent):null;
      $('#mixProjection',host).textContent=split?`本卷未练 ${split.fresh} 题，真错 ${split.wrong} 题。仅选未掌握的错题，未答不算错。`:'未练占比限 0 至 100 的整数。';
      error ||= split?split.error:'请填写 0 至 100 的整数比例';
      custom.unanswered_percent=percent;
    }
    if(selected.size!==chapters.length)custom.chapters=chapters.filter(name=>selected.has(name));
    if(weighted.checked)custom.points=points;
    const max=weighted.checked?full:100,result={custom,duration,total,max};
    const delta=[];
    for(const [el,key,actual,unit] of [[goalCount,'target_count',total,'题'],[goalScore,'target_score',max,'分']]){
      const set=el.value!==''||el.validity.badInput,v=el.valueAsNumber;
      const bad=set&&!(unit==='题'?whole(v):score(v,Number.MAX_SAFE_INTEGER));
      el.setAttribute('aria-invalid',String(bad));
      if(bad)error ||= unit==='题'?'期望题量须为正整数':'期望满分从 0.5 分起，以 0.5 分递增';
      else if(set){
        result[key]=v;
        if(v!==actual)delta.push((actual<v?'少 ':'多 ')+Math.abs(actual-v)+' '+unit);
      }
    }
    $('.mix-goals summary span',host).textContent=delta.join(' · ')||(result.target_count||result.target_score?'符合预期':'选填');
    if(delta.length)error ||= `当前 ${total} 题 · ${max} 分，${delta.join('，')}`;
    return {...result,error};
  }
  function reload(prior){
    const stored=prior.custom;
    const absent=[...(stored.chapters||[]).filter(n=>!chapterNumbers.has(n)).map(n=>n||'未分章'),
      ...Object.keys(stored.counts).filter(k=>!kinds.includes(k)).map(k=>types[k])];
    missing.hidden=!absent.length;
    if(absent.length){
      missing.innerHTML=`缺少${esc(absent.slice(0,3).join('、'))}${absent.length>3?'等 '+absent.length+' 项':''}。未载入模板，已保留当前设置。
        <button type="button" class="tiny-link">继续用当前设置</button>`;
      $('button',missing).onclick=()=>{missing.hidden=true;onChange();};
      missing.scrollIntoView({block:'nearest'});onChange();return;
    }
    scope=stored.scope;
    selected.clear();
    for(const name of stored.chapters||chapters)selected.add(name);
    order.value=stored.order;minutes.value=prior.duration;
    goalCount.value=prior.target_count??'';goalScore.value=prior.target_score??'';
    ratio.value=slider.value=stored.unanswered_percent??70;
    const exclude=stored.exclude_recent||0,changed=exclude!==Number(recent.value);
    recent.value=exclude;
    weighted.checked=Boolean(stored.points);
    for(const input of amounts)input.value=valueAt(stored.counts,input.dataset.amount);
    for(const input of $$('[data-points]',host))input.value=stored.points?.[input.dataset.points]??input.defaultValue;
    available();displayChapters();
    if(changed||problem)recount();else onChange();
    toast('方案已载入，请核对题量和分值');
  }
  host.addEventListener('input',e=>{
    if(e.target===recent)return;
    if(e.target===slider)ratio.value=slider.value;
    if(e.target===ratio&&ratio.validity.valid)slider.value=ratio.value;
    if(e.target.matches('[data-chapter]')){
      const name=chapters[+e.target.dataset.chapter];
      if(e.target.checked)selected.add(name);else selected.delete(name);
      available();
    }
    onChange();
  });
  recent.onchange=recount;
  chaptersBox.addEventListener('toggle',displayChapters);
  host.addEventListener('click',e=>{
    const b=e.target.closest('button');
    if(!b||b.disabled)return;
    const d=b.dataset;
    if(d.delta){
      const input=$('[data-amount]',b.closest('.mix-line'));
      const now=Number(input.value);
      input.value=Math.max(0,Math.trunc(now)+Number(d.delta));
      animate(input,[{transform:'scale(.88)'},{transform:'scale(1.06)',offset:.5},{transform:'none'}],220);
    }else if(d.fill)distribute(d.fill==='all'?Infinity:Number(d.fill));
    else if(d.scope){
      if(scope===d.scope)return;
      scope=d.scope;
      available();displayChapters();
      // 题源变化时标出超量项，避免把用户手填的配比悄悄改成别的试卷。
    }else if(d.chapters){
      selected.clear();
      if(d.chapters==='all')for(const name of chapters)selected.add(name);
      available();displayChapters();
    }else if(d.page){
      page+=Number(d.page);displayChapters();
      $('summary',chaptersBox).scrollIntoView({block:'nearest'});
    }else return;
    haptic('select');onChange();
  });
  available();distribute(10);
  return {inspect,remember:templateTools(host,bank,inspect,reload,chapters)};
}

export async function activate(ctx,bank,onChange){
  const host=$('.custom-setup',ctx.el);
  if(ctx.composer || ctx.loadingMix)return;
  const key=ctx.ticket;
  ctx.loadingMix=true;
  host.innerHTML='<p class="hint-gap" role="status">正在统计各题型题量…</p>';
  onChange();
  try{
    const catalog=await catalogFor(bank);
    if(ctx.ticket!==key||!ctx.el.isConnected)return;
    if(!catalog.groups?.length)throw new Error('这个题库还没有题目');
    ctx.composer=setup(ctx,host,catalog,bank,onChange);
  }catch(e){
    if(ctx.ticket!==key||!ctx.el.isConnected)return;
    host.innerHTML='<p class="hint-gap">无法获取题量。<button type="button" class="tiny-link">重新统计</button></p>';
    $('button',host).onclick=()=>activate(ctx,bank,onChange);
    fail(e);
  }finally{
    if(ctx.ticket===key){ctx.loadingMix=false;onChange();}
  }
}
