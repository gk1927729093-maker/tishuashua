import { $, $$, esc, icon, btn, iconBtn, header, section, link, metric, meter, tag, empty, chips, field, input, area, select, row, sheet, top, ask, dismiss, clearSheets, toast, api, actions, pages, state, go, refresh, save, loading, types, mark, fail, copy } from './kit.js';
import { unpack } from './english.js';
import { questionEditor } from './library.js';
import { segmentFrom, animate } from './motion.js';
import { prepareLocal } from './import-progress.js';
import { indexPreview, selection, selectedIndices, pickPanel, mountPick, pickRow, groupHint } from './import-pick.js';
import { qualityNotes, compareLink, compareSource, editorSource } from './import-quality.js';

// 原文件只保留在本次打开的页面中。必须明确选择 AI 识别，才会把文档发给模型。
const blankDraft=()=>({tab:'file',text:'',share:'',fileName:'',aiText:'',marked:'',target:0});
let draft=blankDraft(),incoming;
// 切换学习空间时释放尚未导入的原文、暂存票据、照片和系统分享，普通页面返回仍可继续。
state.clearImport=()=>{
  draft=blankDraft();
  dispose(state.preview);
  state.preview=state.importResult=incoming=null;
  state.jobs=[];
  window.TssUI?.clearShared?.();
};
const tabs=[['file','文件'],['text','粘贴文本'],['ai','AI 识别'],['share','分享码']];
const sources={docx:'Word',pdf:'PDF',xlsx:'Excel',csv:'CSV',text:'文本',share:'分享',ai:'AI',cloud:'云题库',plaza:'题库广场'};
const template=`<a class="btn plain" href="/api/import/template" download="题刷刷导入模板.csv">${icon('download',18)}下载模板</a>`;
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
function titleOf(name){
  const file=name.replace(/\.[^.]+$/,'').trim();
  // 给可编辑的题库名去掉版本说明，导入记录保留原文件名。
  const short=file.replace(/\s*[(（](?:答案随题|附答案|含答案|带答案|含解析|答案解析)版?[）)]$/u,'')
    .replace(/[\s_—-]+(?:分章|分章节)?(?:自测|练习)?题库$/u,'').trim();
  return (short||file).slice(0,40);
}
const previewName=(name,kind)=>kind==='ai'&&!name?'AI 识别的题库':name?titleOf(name):'新题库';
const tabHtml=()=>chips('importTab',tabs,draft.tab,'','segments import-tabs');
function sourceFile(ai=false){
  const formats=ai?'.docx,.txt,.md,.pdf':'.xlsx,.xlsm,.csv,.tsv,.txt,.md,.docx,.pdf';
  return `<label class="dropzone ${ai?'mini-drop':''}" tabindex="0" role="button">
    <input type="file" id="sourceFile" accept="${formats}" hidden>
    <span class="drop-icon">${icon(ai?'file':'upload',ai?23:34)}</span>
    <strong>${ai&&draft.fileName?esc(draft.fileName):'选择文件'}</strong>
    <span>${ai?'Word、PDF 或 TXT':'Excel、CSV、TXT、Word 或 PDF'}</span></label>`;
}
function jobList(jobs){
  if(!jobs.length)return empty('history','还没有导入记录','完成导入后，可在这里查看结果或撤销导入。');
  return `<div class="surface lines">${jobs.map(j=>row('job','file',j.bank_name||j.file_name||'题库',
    `${sources[j.source_type]||'导入'} · ${j.status==='undone'?'已撤销':j.status==='running'?'未完成':'成功 '+j.success+' 题'} · ${j.created_at.slice(5,16)}`,`data-id="${j.id}"`,j.status==='undone'?'orange':'blue')).join('')}</div>`;
}
async function importPage(target='0'){
  draft.target=Number(target)||0;
  const [ai,history]=await Promise.all([api('settings/ai'),api('import/jobs')]);
  state.jobs=history.jobs;state.ai=ai;
  const dest=draft.target?'bank/'+draft.target:'banks';
  const pending=state.preview?`<button class="inline-notice" data-act="goto" data-to="preview">${icon('history',18)}继续上次预检 · ${state.preview.rows.length} 道题 ${icon('next',16)}</button>`:'';
  return {html:header('导入题库','',iconBtn('format','info','格式说明'),dest)+
    `<div class="split import-layout"><div>${pending}${tabHtml()}<div id="importBody"></div></div>
    <div>${section('最近导入',link('全部记录','jobs'))}${history.jobs.length?jobList(history.jobs.slice(0,3)):'<div class="surface intro-hint">导入记录会显示在这里。你可以在预检时修正题目，也可以在导入后撤销新增的题目。</div>'}</div></div>`,
    mount(){paintImport();}};
}
function paintImport(){
  const box=$('#importBody'),ai=state.ai;
  if(draft.tab==='file'){
    box.innerHTML=sourceFile()+
      `<div class="flex-links">${template}${btn('format','格式说明','info','plain')}</div>
      <div class="surface lines">${row('photos','grid','拍照收题','可裁边、排序和标注答案页','','blue')}
      ${row('englishDemo','banks','英语专项示例','阅读理解、选词填空和完形填空','','blue')}
      ${row('importTab','spark','AI 识别','适合排版不规则的试题','data-value="ai"','purple')}
      ${row('goto','cloud','云题库','从已配置的服务器下载','data-to="cloud"','green')}</div>
      <p class="hint-gap">文件在本地解析。Word 和 PDF 需要可复制的文字。扫描件请用「拍照收题」。</p>`;
  }else if(draft.tab==='text'){
    box.innerHTML=`<div class="surface panel">${field('粘贴题目',area('paste',draft.text,'1. 题干内容\nA. 选项一\nB. 选项二\n答案：A\n解析：…',8))}
      <div class="example-links">${btn('sample','文本示例','','plain','data-type="text"')}${btn('sample','英语示例','','plain','data-type="english"')}${btn('sample','CSV 示例','','plain','data-type="csv"')}${template}</div>
      ${btn('recognize','识别并预检','check','primary full')}</div>`;
    $('#paste').oninput=e=>{draft.text=e.target.value;};
  }else if(draft.tab==='ai'){
    box.innerHTML=`<div class="surface panel">
      ${row('goto','spark',ai.configured?ai.model:'设置 AI 模型',ai.configured?'已配置 · 点击修改':'先选择服务商并填写 API Key','data-to="ai"','purple')}
      ${sourceFile(true)}
      ${field('也可以直接粘贴文字',area('aiDraft',draft.aiText,'粘贴材料、题目和答案…',6))}
      <div class="example-links">${btn('sampleAI','填入示例','','plain')}<small id="chars">${draft.aiText.length} 字</small></div>
      ${btn('recognizeAI','开始 AI 识别','spark','primary full')}</div>
      <p class="hint-gap">识别会将文字发送给你配置的模型，可能产生费用。请先移除个人信息，并在导入前核对结果。</p>`;
    $('#aiDraft').oninput=e=>{draft.aiText=e.target.value;draft.marked='';$('#chars').textContent=draft.aiText.length+' 字';};
  }else{
    box.innerHTML=`<div class="surface panel">${field('分享码或分享链接',input('shareCode',draft.share,'输入 6 位分享码或粘贴链接','autocapitalize="characters"'))}
      ${btn('lookup','查询题库','search','primary full')}</div>
      <p class="hint-gap">分享码仅在同一服务中有效。不同手机之间传题，请使用云题库。${btn('demoCode','试用示例码','','plain')}</p><div id="shared"></div>`;
    $('#shareCode').oninput=e=>{draft.share=e.target.value;};
    $('#shareCode').onkeydown=e=>{if(e.key==='Enter')$('[data-act="lookup"]').click();};
  }
  const file=$('#sourceFile');
  if(file){
    const load=f=>{if(f)parseFile(f,draft.tab==='ai').catch(fail);};
    file.onchange=()=>{load(file.files?.[0]);file.value='';};
    const label=file.parentElement;
    label.onkeydown=e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();file.click();}};
    label.ondragover=e=>{e.preventDefault();label.classList.add('over');};
    label.ondragleave=()=>label.classList.remove('over');
    label.ondrop=e=>{e.preventDefault();label.classList.remove('over');load(e.dataTransfer.files?.[0]);};
  }
}
function showFormat(){
  sheet('格式说明',`<div class="text-guide"><h3>表格文件</h3><p>读取第一个工作表，请为题干、选项、答案分别设置列标题。多选可写 AC，判断可填「对」或「错」。</p>${template}
    <h3>文本示例</h3><pre>1. 下列哪项是偶数？\nA. 3\nB. 4\n答案：B\n解析：4 可以被 2 整除。</pre>
    <h3>填空题</h3><p>多个空用分号分隔，同一空的等价写法用竖线分隔，例如「北京|北京市;长江」。</p>
    <h3>阅读理解和完形填空</h3><p>表格每行一道小题，用「材料」列放原文。同一章节、同一题型连续多行可只在首行填写材料。文本先单独写【阅读理解】或【完形填空】，再写原文和带题号的小题。</p>
    <h3>选词填空</h3><p>用 ___ 标空。整篇多空时，在「词库」列用 | 分隔备选词，答案依次写 C;A;B。15 选 10 也可以每空一行，每行保留选项 A 到 O，答案可写 J 或 J. maintain。</p>
    <h3>听力与翻译</h3><p>听力每行一道小题，进入练习后可从本机选择录音。段落翻译的「题干」写待译原文，「答案」写完整参考译文，选项留空，答完后对照自评。</p>
    <h3>英语合订卷</h3><p>表格可写「模块」「教材页码」「题号」「序号」。听力、选词、每一篇阅读和翻译分别使用独立的模块名。备用材料的模块名以「附录」或「备用」开头，模拟正卷不会抽到。</p>
    <h3>文档要求</h3><p>支持 .docx 和带文字层的 PDF。旧版 .doc 请另存为 .docx，扫描件请先转成文字。</p></div>`,{footer:btn('dismiss','知道了')});
}
const noMarks=s=>s.replace(/⟪\/?(?:答案|彩|红|高亮|下划线)⟫/gu,'');
function dispose(p){
  if(p?.ticket)api('import/confirm',{ticket:p.ticket,discard:true}).catch(()=>{});
}
async function localPreview(kind,body,source){
  const name=source.name||'粘贴文本',epoch=state.epoch;
  if(state.parsing)return;
  state.parsing=true;
  try{
    const pv=await prepareLocal(kind,name,body,epoch);
    if(!pv)return;
    if(epoch!==state.epoch){dispose(pv);return;}
    if(pv.extracted&&(!pv.rows.length||(!pv.importable&&state.ai?.configured))){
      dispose(pv);toAiDraft(name,noMarks(pv.extracted),pv.extracted);
      toast('已提取文字，请检查后再识别');return;
    }
    openPreview(pv,{...source,kind:pv.format});
  }finally{state.parsing=false;}
}
async function documentText(file){
  const q=new URLSearchParams({name:file.name,text_only:true});
  const ex=await api('import/extract?'+q,file);
  if(!ex.chars)throw Error(ex.message||'没有提取到文字');
  return ex;
}
async function parseFile(file,aiMode){
  const name=file.name||'',ext=name.split('.').pop().toLowerCase();
  if(file.size>40*1024*1024)return toast('文件大于 40 MB，请拆分后导入','error');
  if(!file.size)return toast('文件为空，请选择其他文件');
  if(!['docx','pdf','txt','md','xlsx','xlsm','csv','tsv'].includes(ext))return toast('暂不支持这种文件，请查看格式说明','error');
  if(['xlsx','xlsm'].includes(ext)){
    if(aiMode)throw Error('请在「文件」页导入 Excel 表格');
    return localPreview('xlsx',file,{name});
  }
  if(['docx','pdf'].includes(ext)){
    if(!aiMode)return localPreview(ext,file,{name,document:file});
    const ctx=sheet('读取文件',loading('正在提取文字…'),{center:true,blocked:true});
    try{
      const ex=await documentText(file);
      if(top()===ctx)toAiDraft(name,ex.text,ex.ai_text);
    }finally{if(top()===ctx)dismiss(null,true);}
    return;
  }
  const owner=draft;
  let text=await file.text();
  if(text.includes('\uFFFD')){
    try{text=new TextDecoder('gb18030',{fatal:true}).decode(await file.arrayBuffer());}catch{}
  }
  if(owner!==draft)return;
  if(aiMode)toAiDraft(name,text,'');else await parseText(text,name);
}
function toAiDraft(name,text,marked){
  Object.assign(draft,{fileName:name,aiText:text,marked:marked||'',tab:'ai'});
  const bar=$('.import-tabs');
  if(bar){bar.outerHTML=tabHtml();paintImport();}
  else go('import/'+(draft.target||''));
}
async function parseText(content,name=''){
  if(!content.trim())return toast('请先输入题目内容');
  return localPreview('text',new Blob([content]),{name,content});
}
function openPreview(pv,source){
  dispose(state.preview);
  state.preview={...source,...pv,filter:'all',chapter:null,query:'',target:draft.target,strategy:'skip',bankName:previewName(source.name,source.kind),edits:new Map(),limit:30};
  indexPreview(state.preview);
  if(top())dismiss(null,true);
  go('preview');
}
function rowData(r){
  return {row:r.row,qtype:r.qtype||r.raw_type||'',stem:r.stem||'',answer:r.answer||r.raw_answer||'',options:r.options||[],
    explanation:r.explanation||'',chapter:r.chapter||'',knowledge:r.knowledge||'',difficulty:r.difficulty||3,tags:r.tags||'',source:r.source||'',
    original_no:r.original_no||undefined,location:r.location||undefined};
}
function sourceRow(p,i){
  const row=rowData(p.rows[i]);
  if(p.originalGroup[i]!==undefined)row.original_group=p.originalGroup[i];
  if(p.scans&&p.kind==='ai'){
    const page=p.scans.source[i];
    row.source=page?`照片第 ${page} 页`:'照片 · 页码待核';
  }
  return row;
}
// 多段文档按原文顺序合并。限流时降低并发，部分失败仍能检查已识别内容。
async function recognizeAI(content,name){
  if(!content.trim())return toast('请先选择文档或粘贴文字');
  const cfg=await api('settings/ai');
  if(!cfg.configured)return go('ai');
  const accepted=await ask('使用 AI 识别？',`将约 ${content.length} 字发送给 ${cfg.model}（${new URL(cfg.base_url).host}）。服务商可能按用量收费，请确认内容中没有敏感信息。`,'开始识别');
  if(!accepted)return;
  const abort=new AbortController(),signal=abort.signal;
  const ctx=sheet('AI 正在识别',`<div id="aiProgress">${loading('正在识别第 1 段…')}</div>`,{blocked:true,footer:btn('cancelAI','取消识别','','subtle')});
  ctx.cancel=()=>abort.abort();
  ctx.done.then(()=>abort.abort());
  let limit=3,success=0,parts=[];
  async function get(index){
    for(let attempt=0;attempt<4;attempt++){
      if(signal.aborted)throw new DOMException('已取消','AbortError');
      try{
        return await api('import/ai',{content:parts[index],file_name:name||'AI 识别',chunk_start:0,chunk_limit:1},'POST',signal);
      }catch(e){
        if(attempt===3||!/429|超时|连接失败|无法连接|HTTP 5\d\d|网络/.test(e.message))throw e;
        if(e.message.includes('429')){limit=Math.max(1,Math.floor(limit/2));success=0;}
        await sleep(850*Math.pow(2,attempt));
      }
    }
  }
  try{
    const split=await api('import/parts',{content},'POST',signal);
    parts=split;
    const first=await get(0),total=parts.length;
    let done=1,cursor=1,count=first.rows.length;
    const results=[first],failed=[];
    const show=()=>{const box=$('#aiProgress',ctx.el);box.innerHTML=`<div class="between"><span>已完成 ${done} / ${total} 段</span><b>${count} 题</b></div>${meter(100*done/total)}<p class="hint-gap">请保持页面打开。${failed.length?'有 '+failed.length+' 段未能识别。':''}</p>`;};
    show();
    const worker=async slot=>{
      while(cursor<total&&!signal.aborted){
        if(slot>=limit){await sleep(230);continue;}
        const i=cursor++;
        try{
          const result=await get(i);results[i]=result;count+=result.rows.length;
          if(++success>=6){limit=Math.min(6,limit+1);success=0;}
        }catch(e){
          if(signal.aborted)throw e;
          if(/HTTP (401|403|404)/.test(e.message))throw e;
          failed.push({n:i+1,reason:e.message});
        }
        done++;show();
      }
    };
    await Promise.all(Array.from({length:Math.min(6,total-1)},(_,i)=>worker(i)));
    if(signal.aborted||top()!==ctx)return;
    const rows=[];
    for(const part of results)for(const r of part?.rows||[]){
      r.row=rows.length+1;
      rows.push(r);
    }
    const tokens=results.reduce((n,x)=>n+(x.prompt_tokens||0)+(x.completion_tokens||0),0);
    const failedNote=failed.length?`第 ${failed.map(f=>f.n).join('、')} 段识别失败。${failed[0].reason} 已保留其余 ${rows.length} 题。`:'';
    openPreview({rows,model:cfg.model,chunks:total,tokens,failedNote},{name,content,kind:'ai'});
  }finally{abort.abort();if(top()===ctx)dismiss(null,true);}
}

function renderPreview(){
  const p=state.preview;
  if(!p){go('import',true);return;}
  const n=p.stats;
  const detail=p.scans?`照片题库 · ${p.scans.images.length} 页${p.model?' · '+p.model:''}`:p.kind==='ai'?`${p.model} · ${p.chunks} 段 · 约 ${p.tokens} tokens`:p.name||'粘贴文本';
  const formathint=p.kind==='ai'?'<p class="hint-gap">AI 可能误判答案或漏题，请核对后再导入。</p>':
    (p.content||p.document)?btn('redoAI','使用 AI 重新识别','spark','plain'):'';
  return {html:header('导入预检','',iconBtn('format','info','格式说明'),'import/'+(draft.target||''))+
    `<section class="surface panel preview-summary"><h3>${esc(detail)}</h3>
    <div class="spread">${metric(n.total,'识别题目')}${metric(n.valid,'可导入')}${metric(n.warn,'需留意')}${metric(n.error,'需修正')}</div>
    ${p.omitted?.length?`<p class="hint-gap">原文未附${esc(p.omitted.join('和'))}，不影响答题。</p>`:''}
    ${p.scans?`<p class="hint-gap">共 ${p.scans.images.length} 页。逐题核对来源，确认题号连续、图表完整。${p.keepSource?'新增题目保留所选的来源页，覆盖和跳过不替换原图。':'导入后不保存照片。'}</p>`:''}
    ${formathint}</section>${p.failedNote?`<div class="message warning">${esc(p.failedNote)}</div>`:''}${pickPanel(p)}
    <div id="previewList"></div>
    <div class="fixed"><div class="action-bar">${btn('abortPreview','放弃','','subtle')}${btn('chooseTarget',n.valid?'导入 '+n.valid+' 题':'暂无可导入题目','','primary',n.valid?'':'disabled')}</div></div>`,
    mount:view=>mountPick(p,view,previewRows)};
}
function previewStem(row,p){
  const {stem,passage}=unpack(row);
  const no=row.original_no&&'原题号 '+row.original_no;
  const location=row.location||(row.row&&p.kind!=='ai'?'第 '+row.row+' 行':'');
  const source=p.scans&&p.kind==='ai'?'':row.source;
  const origin=[no&&!source?.includes(no)?no:'',location,source].filter(Boolean).join(' · ');
  return `${origin?`<p class="preview-origin">${esc(origin)}</p>`:''}
    ${passage?`<details class="preview-passage"><summary>查看共用材料</summary><p>${esc(passage)}</p></details>`:''}
    <h3>${esc(stem||'（题干为空）')}</h3>`;
}
function previewRows(){
  const p=state.preview,box=$('#previewList');
  if(!p||!box)return;
  const indices=selection(p),n=indices?.length??p.rows.length;
  p.offset=Math.max(0,Math.min(p.offset||0,Math.floor((n-1)/p.limit)*p.limit));
  const pages=Array.from({length:Math.ceil(n/p.limit)},(_,i)=>[i*p.limit,(i*p.limit+1)+' – '+Math.min(n,(i+1)*p.limit)]);
  const controls=pages.length>1?`<div class="pager preview-pager">${iconBtn('batchPage','back','上一页',`data-page="${p.offset-p.limit}" ${p.offset?'':'disabled'}`)}
    <label>${select('batchIndex',pages,p.offset)}<span class="muted"> / ${n} 题</span></label>
    ${iconBtn('batchPage','next','下一页',`data-page="${p.offset+p.limit}" ${p.offset+p.limit>=n?'disabled':''}`)}</div>`:'';
  const list=Array.from({length:Math.min(n-p.offset,p.limit)},(_,k)=>{
    const i=indices?indices[p.offset+k]:p.offset+k,r=p.rows[i];
    return `<article class="surface preview-q" data-preview-index="${i}">
    <div class="between"><div class="tags">${pickRow(p,i)}${tag(types[r.qtype]||r.raw_type||'待确认','blue')}${tag(({ok:'通过',warn:'提醒',error:'错误'})[r.status],({ok:'green',warn:'orange',error:'red'})[r.status])}</div>
    ${iconBtn('editRow','edit','修正题目',`data-index="${i}"`)}</div>
    ${p.scans?btn('scanSource',p.scans.source[i]?'对照第 '+p.scans.source[i]+' 页':'选择来源页','file','plain mini',`data-index="${i}"`):''}
    ${groupHint(p,i)}${previewStem(r,p)}
    ${r.options?.map(o=>`<p>${esc(o.key)}. ${esc(o.text)}</p>`).join('')||''}
    <div class="preview-ans">答案　<b>${esc(r.answer||r.raw_answer||'未填写')}</b></div>
    ${r.explanation?`<p class="preview-exp">${esc(r.explanation)}</p>`:''}
    ${r.chapter?tag(r.chapter):''}
    ${r.errors?.length?`<div class="message error">${esc(r.errors.join('；'))}</div>`:''}
    ${r.warnings?.length?`<div class="message warning">${esc(r.warnings.join('；'))}</div>`:''}
    ${qualityNotes(p,i)}${compareLink(p,i)}
    </article>`;
  }).join('');
  box.innerHTML=controls+list+(pages.length>1?`<div class="pager">${btn('batchPage','上一页','back','subtle mini',`data-page="${p.offset-p.limit}" ${p.offset?'':'disabled'}`)}
    <small>${p.offset/p.limit+1} / ${pages.length}</small>
    ${btn('batchPage','下一页','next','subtle mini',`data-page="${p.offset+p.limit}" ${p.offset+p.limit>=n?'disabled':''}`)}</div>`:'');
  if(!n)box.innerHTML=p.rows.length?empty('verified','筛选范围内没有题目','试试其他章节或筛选条件。'):
    empty('search','未识别出题目','已保留原文，请检查题目和答案格式后重试。',btn('goto','检查原文','','soft',`data-to="import/${draft.target||''}"`));
  const index=$('#batchIndex');
  if(index){index.setAttribute('aria-label','预检题号范围');index.onchange=()=>goBatch(+index.value);}
}
function goBatch(offset){
  state.preview.offset=offset;previewRows();$('#previewList').scrollIntoView({block:'start'});
}
function editRow(el){
  const p=state.preview,idx=Number(el.dataset.index);
  if(!p?.rows[idx])return;
  questionEditor(p.rows[idx],async (data,ctx)=>{
    const old=p.rows[idx];
    const result=await api('import/recheck',{rows:[{...rowData(old),...data}]});
    if(state.preview!==p||state.route!=='preview'||top()!==ctx||p.rows[idx]!==old)return;
    const current={...result.rows[0],row:old.row,original_no:old.original_no,location:old.location,source:old.source};
    if(!p.initialRows.has(idx))p.initialRows.set(idx,old);
    p.rows[idx]=current;p.edits.set(idx,rowData(current));
    const merged=indexPreview(p);
    if(p.issues[p.filter]&&!p.issues[p.filter].size){
      p.filter='all';p.offset=Math.floor(idx/p.limit)*p.limit;
    }
    dismiss();refresh();
    toast(current.status==='error'?'这道题仍需修正':merged?'已合并共用材料，请重新勾选这一组':p.issues.quality.has(idx)?'已重新校验，这道题仍有疑点':'已保存并重新校验');
  });
  editorSource(p,idx);
}
async function chooseTarget(){
  const p=state.preview,epoch=state.epoch;
  const available=await api('banks');
  if(state.preview!==p||state.epoch!==epoch||top())return;
  const banks=available.banks.filter(b=>b.source!=='plaza'),n=p.stats;
  if(!n.importable)return toast('请至少选择一道可导入的题目');
  if(!banks.some(b=>b.id===p.target))p.target=0;
  const indices=selectedIndices(p),failed=indices.length-n.importable;
  const issue=failed?`其中 ${failed} 道错误题会列入失败明细。`:'';
  const flagged=indices.reduce((sum,i)=>sum+Number(p.issues.quality.has(i)&&p.rows[i].status!=='error'),0);
  const review=flagged?'其中 '+flagged+' 题有疑点，请确认已核对。':'';
  const scope=`选择 ${indices.length} 题，可导入 ${n.importable} 题。${review}${issue}${n.total>indices.length?'未选的 '+(n.total-indices.length)+' 题不会导入。':''}`;
  const c=sheet('导入到题库',
    `<p class="pick-confirm">${scope}</p>`+
    field('目标题库',select('target',[[0,'新建题库'],...banks.map(b=>[b.id,b.name+' · '+b.question_count+' 题'])],p.target))+
    `<div id="nameField">${field('题库名称',input('newName',p.bankName,'输入题库名称','maxlength="40"'))}</div>`+
    field('重复题处理',select('strategy',[['skip','跳过重复题'],['keep','保留为新题'],['overwrite','覆盖已有题目']],p.strategy))+
    `<p class="hint-gap">重复题按所选方式处理，导入后可在「我的 · 导入记录」撤销本批次。</p>
    <p class="message warning" id="overwrite" hidden>撤销时会一起恢复覆盖前的内容。如果题目已被修改或作答，将保留本次导入。</p>`,{footer:btn('commit','确认导入','download')});
  c.indices=indices;
  const update=()=>{
    p.target=Number($('#target',c.el).value);p.strategy=$('#strategy',c.el).value;
    $('#nameField',c.el).hidden=!!p.target;$('#overwrite',c.el).hidden=p.strategy!=='overwrite';
  };
  $('#target',c.el).onchange=update;$('#strategy',c.el).onchange=update;$('#newName',c.el).oninput=e=>{p.bankName=e.target.value;};update();
}
async function commit(){
  const p=state.preview,origin=top(),indices=origin.indices;
  if(!indices?.length||origin.blocked)return;
  if(p.keepSource&&indices.some(i=>p.rows[i].status!=='error'&&!p.scans.source[i])&&!await ask('仍有题目未关联原图','未关联的题目不会保留来源页，可返回预检选择页码。','仍然导入'))return;
  if(!p.target&&!p.bankName.trim())return toast('请输入题库名称');
  if(p.strategy==='overwrite'&&!await ask('确认覆盖重复题？','仅覆盖已勾选的重复题。撤销本批次时会一起恢复覆盖前的内容。','确认覆盖',true))return;
  if(top()!==origin||state.preview!==p)return;
  const opts={selected_indices:indices,strategy:p.strategy,...(p.target?{bank_id:p.target}:{bank_name:p.bankName.trim()})};
  const doc={file_name:p.name||(p.kind==='ai'?'AI 识别':'粘贴文本'),...opts};
  origin.blocked=true;origin.el.inert=true;
  // 短事务直接转到结果页，避免遮罩一闪而过。写入期间仍然拦截重复提交。
  let wait;
  const timer=setTimeout(()=>{
    if(top()===origin)wait=sheet('正在导入',loading('正在写入本机题库…'),{center:true,blocked:true});
  },180);
  try{
    let r;
    if(p.ticket)r=await api('import/confirm',{ticket:p.ticket,edits:[...p.edits].map(([index,row])=>({...row,index})),...opts});
    if(state.preview!==p)return;
    if(!r||r.expired)r=await api('import/commit-rows',{...doc,source_type:p.kind,rows:p.rows.map((_,i)=>sourceRow(p,i)),pages:p.keepSource?p.scans:undefined});
    if(state.preview!==p)return;
    state.importResult=r;state.preview=null;
    Object.assign(draft,{text:'',aiText:'',marked:'',fileName:'',tab:'file',target:0});save('bank',r.bank_id);
    clearSheets();go('result',true);
  }finally{
    clearTimeout(timer);
    if(wait&&top()===wait)dismiss(null,true);
    origin.blocked=false;origin.el.inert=false;
  }
}
function importResult(){
  const r=state.importResult;if(!r){go('banks',true);return;}
  const lines=(r.report?.failed_rows||[]).map(x=>`<p>第 ${x.row} 行 · ${esc(x.stem)}<br>${esc(x.errors.join('；'))}</p>`).join('');
  const warnings=(r.report?.warning_rows||[]).map(x=>`<p>第 ${x.row} 行 · ${esc(x.warnings.join('；'))}</p>`).join('');
  return header('导入结果','','','banks')+`<div class="surface receipt"><img src="/static/orbit.webp" width="120" height="120" alt=""><h2>${r.inserted+r.updated?'导入完成':'没有新增题目'}</h2>
    <p class="hint-gap">${esc(r.bank_name)}</p><div class="spread">${metric(r.inserted,'新增')}${metric(r.updated,'覆盖')}${metric(r.skipped,'跳过')}${metric(r.failed,'失败')}</div></div>
    ${r.unselected?`<p class="hint-gap">预检 ${r.preview_total} 题，已选 ${r.total} 题，未选的 ${r.unselected} 题未写入。</p>`:''}
    ${r.report?.note?`<p class="message warning">${esc(r.report.note)}</p>`:''}
    <div class="result-actions">${btn('start','开始练习','play','primary full',`data-bank="${r.bank_id}" data-mode="order"`)}
    <div class="buttons">${btn('goto','查看题库','','soft',`data-to="bank/${r.bank_id}"`)}${btn('goto','继续导入','','subtle','data-to="import"')}</div></div>
    ${lines?`<details class="surface group issues" open><summary>未导入的题目 ${icon('down',18)}</summary>${lines}</details>`:''}
    ${warnings?`<details class="surface group issues"><summary>导入提醒 ${icon('down',18)}</summary>${warnings}</details>`:''}
    ${r.inserted||r.atomic_undo&&r.updated?btn('undo','撤销本次导入','','plain red full',`data-id="${r.job_id}" data-atomic="${!!r.atomic_undo}"`):''}`;
}
function parseCode(value){
  const s=String(value||'').trim();
  return (s.match(/\/s\/([a-z0-9]{6})(?:[/?#]|$)/i)?.[1]||s).toUpperCase();
}
function sharePanel(d){
  return `<article class="surface panel share-panel"><span class="badge blue">${icon('banks',23)}</span><h2>${esc(d.bank_name)}</h2>
    <p class="hint-gap">共 ${d.question_count} 题 · ${d.knowledge_count} 个知识点 · 已导入 ${d.import_count} 次</p>
    <div class="tags">${d.types.map(t=>tag(t.label+' '+t.count,'blue')).join('')}</div>
    ${d.description?`<p class="hint-gap">${esc(d.description)}</p>`:''}
    <div class="sample-questions">${d.preview.map(q=>`<p>${esc(q.stem)}</p>`).join('')}</div>
    ${btn('importShare','导入为独立副本','download','primary full',`data-code="${esc(d.code)}" ${!d.question_count?'disabled':''}`)}</article>`;
}
async function lookup(code){
  const box=$('#shared');
  if(!/^[A-Z0-9]{6}$/.test(code))return toast('请输入有效的 6 位分享码');
  box.innerHTML=loading('正在查询题库…');
  try{box.innerHTML=sharePanel(await api('share/'+encodeURIComponent(code)));}
  catch(e){box.innerHTML=empty('link','找不到这个分享码',e.message+'。请确认来自同一服务。');}
}
async function createShare(el){
  const id=+el.dataset.id;
  const d=await api(`banks/${id}/share`,{}),link=location.origin+d.path;
  const local=['127.0.0.1','localhost','[::1]'].includes(location.hostname);
  const ctx=sheet('分享题库',
    `<div class="share-code">${esc(d.code)}</div><p class="body-copy">${local?'这个分享码和链接仅能在本机服务中使用。要传给另一部手机，请使用云题库。':'在同一服务中输入分享码，即可预览并导入。'}</p>
    <div class="share-url">${esc(link)}</div>
    <div class="buttons">${btn('copyCode','复制分享码','','soft')}${btn('copyLink','复制链接','','soft')}</div>
    ${btn('goto','预览分享页','','plain full',`data-to="share/${esc(d.code)}"`)}
    ${local?btn('goto','上传至云题库','cloud','primary full',`data-to="cloud/${id}"`):''}${btn('revoke','停止分享','','plain red full',`data-id="${id}"`)}`);
  ctx.code=d.code;ctx.link=link;
}
async function sharePage(code){
  const d=await api('share/'+encodeURIComponent(parseCode(code)));return header('分享题库','','','home')+sharePanel(d);
}
async function jobsPage(){
  const history=await api('import/jobs');state.jobs=history.jobs;
  return header('导入记录','','','me')+jobList(history.jobs);
}
function openJob(el){
  const job=state.jobs.find(j=>j.id===Number(el.dataset.id));
  sheet('导入详情',`<h3>${esc(job.bank_name||job.file_name||'已删除的题库')}</h3>
    <p class="hint-gap">${esc(job.file_name)} · ${esc(job.created_at)}</p><div class="spread">${metric(job.total,'共计')}${metric(job.success,'成功')}${metric(job.skipped,'跳过')}${metric(job.failed,'失败')}</div>
    ${job.status==='done'&&job.bank_name?`<div class="result-actions">${btn('goto','查看题库','','primary full',`data-to="bank/${job.bank_id}"`)}${btn('undo',job.atomic_undo?'撤销本次导入':'撤销新增题目','','plain red full',`data-id="${job.id}" data-atomic="${!!job.atomic_undo}"`)}</div>`:
      `<div class="hint-gap">${job.status==='undone'?'已撤销导入':job.status==='running'?'导入未完成':'题库已删除'}</div>`}`);
}
async function undo(el){
  const atomic=el.dataset.atomic==='true';
  const note=atomic?'将移除本批次新增题目并恢复被覆盖的内容。如果题目已被修改或作答，会保留整个批次。':
    '这批旧记录只撤销新增题目。相关笔记和学习记录会被删除，已覆盖的内容保持现状。';
  if(!await ask('撤销本次导入？',note,atomic?'确认撤销':'撤销新增',true))return;
  const out=await api('import/undo/'+el.dataset.id,{});
  state.importResult=null;clearSheets();toast('已撤销，移除 '+out.removed+' 道题'+(out.restored?'，恢复 '+out.restored+' 道题':''));
  if(state.route==='result')go('import',true);else refresh();
}
pages({import:importPage,preview:renderPreview,result:importResult,share:sharePage,jobs:jobsPage});
actions({
  photos:()=>openPhotos([]),format:showFormat,importTab:el=>{
    if(draft.tab===el.dataset.value)return;
    const from=segmentFrom($('#view'));
    draft.tab=el.dataset.value;
    const next=$('.import-tabs [data-value="'+draft.tab+'"]');
    const dir=next.offsetLeft>=from.x?1:-1;
    mark(next);paintImport();
    animate($('#importBody'),[{opacity:.35,transform:'translateX('+dir*15+'px)'},{opacity:1,transform:'none'}],260);
  },
  englishDemo:async()=>{const d=await api('import/sample');await parseText(d.english,'英语专项练习.csv');},
  sample:async el=>{const d=await api('import/sample');draft.text=d[el.dataset.type];$('#paste').value=draft.text;},
  recognize:()=>parseText(draft.text),sampleAI:()=>toAiDraft('','1、【单选】下列哪种颜色属于三原色？ A. 红色 B. 黑色 答案 A\n2、【判断】地球只有一颗天然卫星。（正确）',''),
  recognizeAI:()=>recognizeAI(draft.marked||draft.aiText,draft.fileName),
  cancelAI:()=>{top().cancel();dismiss(null,true);toast('已停止识别');},
  redoAI:async()=>{
    const p=state.preview;
    const text=p.document?(await documentText(p.document)).ai_text:p.marked||p.content;
    if(state.preview!==p||state.route!=='preview')return;
    if(!state.ai?.configured){toAiDraft(p.name,noMarks(text),text);return;}
    return recognizeAI(text,p.name);
  },
  batchPage:el=>goBatch(+el.dataset.page),
  compareSource:el=>compareSource(state.preview,+el.dataset.index,editRow),
  reviseSource:el=>top()?.revise?.(el),
  editRow,chooseTarget,commit,
  abortPreview:async()=>{
    const p=state.preview;
    if(!await ask('放弃预检？','本次预检中的修正和勾选会丢失。','放弃',true)||state.preview!==p)return;
    dispose(p);state.preview=null;go('import/'+(draft.target||''),true);
  },
  demoCode:()=>{draft.share='DEMO01';$('#shareCode').value=draft.share;return lookup(draft.share);},lookup:()=>lookup(parseCode($('#shareCode').value)),
  share:createShare,copyCode:()=>copy(top().code),copyLink:()=>copy(top().link),
  revoke:async el=>{await api('banks/'+el.dataset.id+'/share',undefined,'DELETE');dismiss();refresh();toast('已停止分享');},
  importShare:async el=>{
    const d=await api('share/'+encodeURIComponent(el.dataset.code)+'/import',{});
    state.importResult={...d,total:d.imported,inserted:d.imported,updated:0,skipped:0,failed:0};
    save('bank',d.bank_id);go('result');
  },job:openJob,undo,
});

// 系统分享与快练入口只在空闲页面展开，不替换正在进行的考试或预检。
async function openPhotos(files){
  if(state.preview&&!await ask('开始新预检？','整理完成后将替换尚未导入的预检。','继续'))return;
  const {collect}=await import('./photos.js');
  return collect(files,openPreview);
}
window.tssInbox=(kind,count)=>{
  if(top()?.accept)dismiss();
  incoming={kind,count};
  showInbox().catch(fail);
};
async function showInbox(){
  if(!incoming)return;
  if(top()||['practice','exam','preview','report','practice-end'].includes(state.route)){
    toast('已保留入口，返回首页后再打开');return;
  }
  const {kind,count}=incoming;incoming=null;
  if(kind==='today')return go('today');
  if(kind==='quick')return state.actions.quickSprint();
  const replacement=kind==='text'&&draft.text?'接收将替换之前粘贴的文字。':kind!=='text'&&state.preview?'新预检会替换当前预检。':'';
  const ctx=sheet('从系统分享导入',`<p class="body-copy">收到${kind==='text'?'一段文字':count+' 个文件'}。先在本机预检，确认后再导入。${replacement}</p>
    <input type="file" multiple id="incoming" hidden>`,
    {footer:btn('dismiss','取消','','subtle')+btn('takeShared','接收并查看')});
  ctx.accept=()=>{
    if(state.route!=='import')draft.target=0;
    if(kind==='text'){
      const value=window.TssUI.sharedText();dismiss();
      Object.assign(draft,{tab:'text',text:value||''});
      if(state.route==='import')refresh();else go('import');
      return;
    }
    const picker=$('#incoming',ctx.el);
    picker.onchange=async()=>{
      const files=Array.from(picker.files||[]);
      if(!files.length||ctx!==top())return;
      dismiss();
      try{
        if(files.every(f=>f.type.startsWith('image/')||/\.(jpe?g|png|webp|heic)$/i.test(f.name)))await openPhotos(files);
        else if(files.length===1)await parseFile(files[0],false);
        else toast('每次请选择一份文档或一组照片');
      }catch(e){fail(e);}
    };
    window.TssUI.acceptFiles();
    picker.click();
  };
  ctx.done.then(()=>{if(!incoming&&!top()?.accept)window.TssUI?.clearShared?.();});
}
actions({takeShared:()=>top()?.accept()});
window.addEventListener('tsview',e=>{if(incoming&&['home','banks','import'].includes(e.detail))showInbox().catch(fail);});
