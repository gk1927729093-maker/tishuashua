import { $, $$, btn, chips, esc, icon, number, searchBox, toast } from './kit.js';
import { unpack } from './english.js';
import { qualityIndex, qualityPanel } from './import-quality.js';

const normalized=s=>s.trim().replace(/[。？！]+$/u,'').trimEnd().replace(/\s+/gu,' ');
const optionKey=r=>JSON.stringify(r.options.map(o=>[o.key,normalized(o.text)]));
const blocked=(p,i)=>p.issues.blocked.has(i);
const checked=(p,i)=>!!p.picked[i]&&!blocked(p,i);

// 编辑可能把两篇材料并为一篇，也可能把同组题移到不同章节。原组和新组的约束同时生效。
function join(groups,i,first){
  if(!groups.has(first))groups.set(first,[first]);
  let a=groups.get(first),b=groups.get(i);
  if(a===b)return;
  if(!b){a.push(i);groups.set(i,a);return;}
  if(a.length<b.length)[a,b]=[b,a];
  for(const k of b){a.push(k);groups.set(k,a);}
}

// 原始数组下标是唯一选择标识，源行号仅用于核对和单题修正。章节和筛选只改变视图。
export function indexPreview(p){
  const {rows}=p,seen=new Map(),stems=new Map(),materials=new Map(),chapters=new Map();
  const omitted=new Set(p.omitted?.map(k=>k+'为空'));
  const quality=qualityIndex(p),issues=p.issues;
  const stats=p.stats={ok:0,error:0,warn:0,total:rows.length,chapters,blockedGroups:0};
  const initial=!p.originalGroup;
  p.originalGroup??=[];
  p.groups=new Map();
  p.picked??=new Uint8Array(rows.length).fill(1);
  rows.forEach((r,i)=>{
    const chapter=r.chapter||'';
    if(!chapters.has(chapter))chapters.set(chapter,{name:chapter,ids:[],available:0,count:0});
    chapters.get(chapter).ids.push(i);
    const passage=unpack(r).passage;
    quality.scan(r,i,passage);
    if(passage){
      const key=JSON.stringify([r.qtype,chapter,passage]);
      if(!materials.has(key))materials.set(key,i);
      const first=materials.get(key);
      if(initial)p.originalGroup[i]=first;
      join(p.groups,i,first);
    }
    if(!initial&&p.originalGroup[i]!==undefined)join(p.groups,i,p.originalGroup[i]);
    if(r.status!=='error'&&r.fingerprint){
      r.warnings=r.warnings.filter(w=>!w.startsWith('疑似与第')&&!omitted.has(w));
      const prev=seen.get(r.fingerprint);
      if(prev!==undefined){
        quality.pair('duplicate',i,prev);
        r.warnings.push(`疑似与第 ${rows[prev].row} 行重复`);
      }else{
        seen.set(r.fingerprint,i);
        const key=r.qtype+' '+normalized(r.stem);
        let match=stems.get(key);
        if(match===undefined)stems.set(key,i);
        else{
          // 仅在同题干再次出现时比对选项，避免为常规大题库复制全部选项。
          if(typeof match==='number'){
            match=new Map([[optionKey(rows[match]),match]]);
            stems.set(key,match);
          }
          const options=optionKey(r),first=match.get(options);
          if(first===undefined)match.set(options,i);
          else if(rows[first].answer!==r.answer){
            quality.pair('conflict',i,first);
            r.warnings.push(`疑似与第 ${rows[first].row} 行同题异答，请核对原文`);
          }
        }
      }
      r.status=r.warnings.length?'warn':'ok';
    }
  });
  let merged=false;
  for(const unit of new Set(p.groups.values())){
    const invalid=unit.some(i=>rows[i].status==='error');
    if(unit.length<2&&!invalid){p.groups.delete(unit[0]);continue;}
    if(invalid)stats.blockedGroups++;
    // 修正章节或材料时若两组并为一组，不自动夹带原先明确取消的题。
    const keep=unit.every(i=>p.picked[i]);
    for(const i of unit){
      if(invalid){issues.blocked.add(i);issues.quality.add(i);}
      if(!keep&&p.picked[i]){p.picked[i]=0;merged=true;}
    }
  }
  // 整组检查完毕再统计，首次出现的重复题也需要对照。
  rows.forEach((r,i)=>{
    if(r.status!=='error'&&issues.quality.has(i))r.status='warn';
    stats[r.status]++;
  });
  for(const c of chapters.values())c.available=c.ids.reduce((n,i)=>n+Number(!blocked(p,i)),0);
  recount(p);
  if(!chapters.has(p.chapter))p.chapter=null;
  p.selection=null;
  return merged;
}
function recount(p){
  const n=p.stats;
  n.chosen=n.valid=n.importable=0;
  for(const c of n.chapters.values()){
    c.count=0;
    for(const i of c.ids){
      if(blocked(p,i))continue;
      const ok=p.rows[i].status!=='error';
      if(ok)n.valid++;
      if(!p.picked[i])continue;
      c.count++;n.chosen++;
      if(ok)n.importable++;
    }
  }
}
export function selectedIndices(p){
  const result=[];
  for(let i=0;i<p.rows.length;i++)if(checked(p,i))result.push(i);
  return result;
}
function matches(p,r,i){
  const {filter,chapter,query}=p;
  if(chapter!==null&&(r.chapter||'')!==chapter)return false;
  if(filter==='selected'?!checked(p,i):filter!=='all'&&r.status!==filter&&!p.issues[filter]?.has(i))return false;
  return !query||[r.stem,r.original_no,r.source,r.location,r.chapter].some(v=>v&&String(v).toLowerCase().includes(query));
}
// 默认预览直接按下标翻页。有筛选时只缓存命中题目的下标。
export function selection(p){
  if(p.filter==='all'&&p.chapter===null&&!p.query)return null;
  if(!p.selection){
    const indices=[];
    p.rows.forEach((r,i)=>{if(matches(p,r,i))indices.push(i);});
    p.selection=indices;
  }
  return p.selection;
}
export function pickRow(p,i){
  const size=p.groups.get(i)?.length,disabled=blocked(p,i);
  const label=`第 ${i+1} 题`;
  return `<label class="pick-question"><input type="checkbox" data-pick-row="${i}" aria-label="选择${label}${size?'所在的整组':''}"
    ${checked(p,i)?'checked':''} ${disabled?'disabled':''}><span>${label}</span></label>`;
}
export function groupHint(p,i){
  const size=p.groups.get(i)?.length;
  const hints=[];
  if(size)hints.push(blocked(p,i)?'这组材料中有错误，请修正后再选。':'同一材料的 '+size+' 题一起选择。');
  if(p.issues.conflict.has(i))hints.push('同题异答');
  if(p.issues.duplicate.has(i))hints.push('重复题');
  return hints.length?`<small class="pick-hint${blocked(p,i)?' pick-blocked':''}">${hints.join(' · ')}</small>`:'';
}
export function pickPanel(p){
  const n=p.stats;
  const filters=[['all','全部 '+n.total],['ok','通过 '+n.ok],['warn','提醒 '+n.warn],['error','错误 '+n.error],['selected','已选']];
  if(!filters.some(([key])=>p.filter===key)&&!p.issues[p.filter]?.size){p.filter='all';p.selection=null;}
  const chapters=n.chapters.size>1||n.chapters.size===1&&!n.chapters.has('');
  return `<section id="importPick">
    ${qualityPanel(p)}
    ${n.blockedGroups?`<p class="message warning">有 ${n.blockedGroups} 组材料含错误，暂不导入这 ${p.issues.blocked.size} 题。修正后可整组选择。</p>`:''}
    ${chapters?`<details class="surface group"><summary>按章节选题<small></small>${icon('down',18)}</summary>
      <div class="chapter-picks">
        <div class="pick-tools">${btn('batchChapter','查看全部','','plain mini','data-all="1"')}${btn('clearChapters','全部取消','','plain mini')}</div>
        ${n.chapters.size>24?searchBox('chapterQuery','搜索章节'):''}
        <div id="chapterList"></div>
      </div></details>`:''}
    <div class="pick-tools"><h2>核对题目</h2><span role="status" id="pickedCount"></span></div>
    ${searchBox('previewQuery','搜索题干、原题号或来源',p.query)}
    ${chips('previewFilter',filters,p.filter)}
    <div class="pick-tools">${btn('pickAll','全部选择','','plain mini')}${btn('pickNone','全部取消','','plain mini')}${btn('pickOnly','仅选筛选结果','','soft mini')}</div>
    <small class="pick-hint" id="pickRange"></small>
  </section>`;
}

export function mountPick(p,view,renderRows){
  const root=$('#importPick',view),box=$('#previewList',view),details=$('details.group',root);
  const chapters=[...p.stats.chapters.values()],list=$('#chapterList',root),query=$('#chapterQuery',root);
  const submit=$('[data-act=chooseTarget]',view);
  let page=0,timer;
  function refresh(){
    const n=p.stats,visible=selection(p)?.length??n.total;
    $('#pickedCount',root).textContent=`已选 ${number(n.chosen)} 题 · 可导入 ${number(n.importable)} 题`;
    const label=p.chapter===null?'':(p.chapter||'未分章')+' · ';
    const only=$('[data-act=pickOnly]',root);
    only.disabled=!visible||visible===n.total||p.filter==='selected';
    $('#pickRange',root).textContent=selection(p)?`${label}筛出 ${number(visible)} 题，筛选不改变勾选。`:'勾选同一材料中的一题，会同时选择整组。';
    submit.disabled=!n.importable;
    $('span',submit).textContent=n.importable?'导入 '+number(n.importable)+' 题':'暂无可导入题目';
    if(details){
      $('summary small',details).textContent=p.chapter===null?chapters.length+' 个部分':p.chapter||'未分章';
      for(const el of $$('[data-pick-chapter]',list)){
        const c=chapters[+el.dataset.pickChapter];
        el.checked=c.count>0&&c.count===c.available;
        el.indeterminate=c.count>0&&c.count<c.available;
        $('small',el.parentElement).textContent=c.count+' / '+c.ids.length;
      }
    }
    for(const el of $$('[data-pick-row]',box))el.checked=checked(p,+el.dataset.pickRow);
  }
  function drawChapters(){
    const q=query?.value.trim().toLowerCase(),items=[];
    chapters.forEach((c,i)=>{if(!q||(c.name||'未分章').toLowerCase().includes(q))items.push(i);});
    const start=page*24;
    list.innerHTML=items.slice(start,start+24).map(i=>{
      const c=chapters[i],name=esc(c.name||'未分章');
      return `<div class="pick-section">
        <label><input type="checkbox" data-pick-chapter="${i}" aria-label="选择${name}" ${c.available?'':'disabled'}>
        <span>${name}</span><small></small></label>
        ${btn('batchChapter','查看','','plain mini',`data-value="${esc(c.name)}" aria-label="查看${name}"`)}</div>`;
    }).join('')+(items.length>24?`<div class="pick-tools">
      ${btn('chapterPage','上一页','','plain mini',`data-step="-1" ${page?'':'disabled'}`)}
      <span>${page+1} / ${Math.ceil(items.length/24)}</span>
      ${btn('chapterPage','下一页','','plain mini',`data-step="1" ${start+24<items.length?'':'disabled'}`)}</div>`:'')+
      (items.length?'':'<p class="pick-hint">未找到章节</p>');
    refresh();
  }
  function redraw(){
    p.selection=null;p.offset=0;renderRows();refresh();
  }
  function changed(){
    recount(p);
    if(p.filter==='selected'){p.selection=null;renderRows();}
    refresh();
  }
  function apply(i,on){
    const group=p.groups.get(i);
    if(group)for(const j of group)p.picked[j]=on;
    else p.picked[i]=on;
  }
  if(details)details.ontoggle=()=>{if(details.open)drawChapters();};
  if(query)query.oninput=()=>{page=0;drawChapters();};
  const input=$('#previewQuery',root);
  function search(){
    clearTimeout(timer);
    const value=input.value.trim().toLowerCase();
    if(p.query!==value){p.query=value;redraw();}
  }
  input.oninput=()=>{clearTimeout(timer);timer=setTimeout(search,130);};
  input.onchange=search;
  root.onchange=e=>{
    const el=e.target;
    if(!el.hasAttribute('data-pick-chapter'))return;
    const seen=new Set();
    for(const id of chapters[+el.dataset.pickChapter].ids){
      const group=p.groups.get(id);
      if(group&&seen.has(group))continue;
      if(group)seen.add(group);
      apply(id,el.checked);
    }
    changed();
  };
  box.onchange=e=>{
    const el=e.target;
    if(!el.hasAttribute('data-pick-row'))return;
    const i=+el.dataset.pickRow,group=p.groups.get(i);
    apply(i,el.checked);changed();
    if(group)toast(`同一材料的 ${group.length} 题已${el.checked?'选中':'取消选择'}`);
  };
  root.onclick=e=>{
    const el=e.target.closest('[data-act]');
    if(!el||el.disabled)return;
    const {act,value}=el.dataset;
    if(act==='previewFilter'){
      if(el.closest('.quality-panel')){
        clearTimeout(timer);input.value=p.query='';p.chapter=null;
        if(details)details.open=false;
      }
      for(const item of $$('[data-act=previewFilter]',root)){
        item.classList.toggle('on',item===el);item.setAttribute('aria-pressed',String(item===el));
      }
      p.filter=value;redraw();
      if(el.closest('.quality-panel'))box.scrollIntoView({block:'start'});
    }
    else if(act==='batchChapter'){
      p.chapter=el.dataset.all?null:value;details.open=false;redraw();
    }else if(act==='chapterPage'){page+=Number(el.dataset.step);drawChapters();list.scrollTop=0;}
    else if(act==='pickAll'||act==='pickNone'||act==='clearChapters'){p.picked.fill(act==='pickAll'?1:0);changed();}
    else if(act==='pickOnly'){
      search();
      const indices=selection(p);
      if(!indices?.length)return;
      p.picked.fill(0);
      for(const i of indices)if(!p.picked[i])apply(i,1);
      changed();toast(`已选择 ${number(p.stats.chosen)} 题，共用材料已整组保留`);
    }
  };
  renderRows();refresh();
  return ()=>clearTimeout(timer);
}
