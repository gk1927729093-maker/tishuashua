// 工作台只保留当前打开的内容。原始材料不放进 localStorage，草稿和正式版本分别保存。
export function createStudio(ctx){
  const {api,esc,icon,when,num,bytes,sym,toast,confirm}=ctx;
  const one=(s,node=root)=>node?.querySelector(s);
  const all=(s,node=root)=>Array.from(node?.querySelectorAll(s)||[]);
  const action=(key,label,style='btn plain',ic='',attrs='')=>`<button type="button" class="${style}" data-st="${key}" ${attrs}>${ic?icon(ic,17):''}${esc(label)}</button>`;
  const label=(text,body,cls='')=>`<label class="st-field ${cls}"><span>${esc(text)}</span>${body}</label>`;
  const text=(key,s,placeholder='',max=120,extra='')=>`<input data-st-field="${key}" class="control" type="text" maxlength="${max}" value="${esc(s)}" placeholder="${esc(placeholder)}" ${extra}>`;
  const area=(key,s,placeholder='',rows=3,max=65535)=>`<textarea data-st-field="${key}" class="control" maxlength="${max}" placeholder="${esc(placeholder)}" rows="${rows}">${esc(s)}</textarea>`;
  const select=(key,pairs,v,attrs='')=>`<select class="control" data-st-field="${key}" ${attrs}>${pairs.map(([value,title])=>`<option value="${esc(value)}"${String(value)===String(v)?' selected':''}>${esc(title)}</option>`).join('')}</select>`;
  const badge=(s,cls='type')=>`<span class="badge ${cls}">${esc(s)}</span>`;
  const tag=n=>`data-row="${n}"`;
  const idOf=id=>`data-st-id="${id}"`;
  const types={single:'单选题',multiple:'多选题',judge:'判断题',fill:'填空题',reading:'阅读理解',cloze:'完形填空',word_bank:'选词填空',listening:'听力题',translation:'翻译题'};
  const hasOptions=k=>!['fill','judge','translation'].includes(k);
  const hasStory=k=>['reading','cloze','word_bank','listening'].includes(k);
  const difficulty=[1,2,3,4,5].map(n=>[n,['很容易','较容易','适中','较难','很难'][n-1]+' · '+n+' 星']);
  const typesList=Object.entries(types);
  const reset=()=>({errors:0,warnings:0,duplicates:0,no_explanation:0,no_knowledge:0,issues:[]});
  const newQ=()=>({qtype:'single',stem:'',passage:'',options:[{key:'A',text:''},{key:'B',text:''}],answer:'',explanation:'',chapter:'',knowledge:'',difficulty:3,tags:'',source:''});
  const emptyDoc=()=>({id:0,version:0,bank:0,revision:0,name:'',description:'',color:'blue',sheet:{questions:[],slots:[],lines:[]},report:reset()});
  const firstIssue=v=>v?.errors?.length?'error':v?.warnings?.length?'warn':'';
  const blank=(title,hint,el='banks')=>`<div class="st-blank">${sym(el,'blue')}<strong>${esc(title)}</strong><p>${esc(hint)}</p></div>`;
  const pageSize=50;
  let root,modal,request=0,listing,tab='drafts',query='',doc=null,editing=false,dirty=false,outdated=false,locked=false;
  let index=0,page=0,mode='edit',chapter='',filter='all',needle='',selected=new Set(),issues=new Map(),history=null;
  let status='',filterTimer,notifyTimer,showOptions=false,openedMeta=false,batch=false,mobileList=true;
  const qs=()=>doc.sheet.questions;
  const item=()=>qs()[index];
  const timeText=(row)=>row.removed?'回收于 '+when(row.removed):'更新于 '+when(row.updated);
  function landing(data){
    const used=data.drafts.reduce((n,x)=>n+x.bytes,0);
    return `<div class="st-root">
      <section class="card st-start">
        <div class="st-copy"><div class="st-caption">${icon('lock',15)} 仅站主可见</div>
          <h2>整理一份题库</h2><p>先检查题目，保存为私有草稿。确认发布后，登录用户才能在广场看到。</p>
          <div class="st-actions">${action('new','新建题库','btn soft','plus')}${action('paste','粘贴题目','btn plain','copy')}</div>
        </div>
        <button type="button" class="st-drop" data-st="file">
          <span class="st-upload">${icon('download',24)}</span>
          <b>选择文件 <span>或拖到这里</span></b><small>Word · Excel · CSV · 文字版 PDF · TXT</small>
          <small>文档限 40 MiB，纯文本限 8 MiB</small>
        </button>
        <input type="file" data-st-file hidden accept=".docx,.xlsx,.xlsm,.csv,.tsv,.txt,.md,.markdown,.pdf">
      </section>
      <section class="card st-catalog">
        <div class="st-top"><div class="st-tabs" role="group" aria-label="题库范围"></div>
          <label class="st-search">${icon('search',18)}<input type="search" autocomplete="off" placeholder="搜索题库名称" aria-label="搜索题库名称" value="${esc(query)}" data-st-search></label>
        </div>
        <div class="st-caption st-usage">草稿和回收站已使用 ${bytes(used)}，共 ${bytes(data.quota)}。</div>
        <div data-st-catalog></div>
      </section>
      <dialog class="st-modal" aria-labelledby="st-title"></dialog>
      <div class="st-progress" role="status" hidden>${icon('reload')}<span></span></div>
    </div>`;
  }
  function tabs(){
    const draft=listing.drafts.filter(x=>!x.removed),removed=listing.drafts.filter(x=>x.removed);
    const rows=tab==='banks'?listing.banks:tab==='removed'?removed:draft;
    one('.st-tabs').innerHTML=[['drafts','草稿箱',draft.length],['banks','我的云题库',listing.banks.length],['removed','回收站',removed.length]].map(([id,name,count])=>action('tab',name+' '+count,'st-tab','',`data-to="${id}" aria-pressed="${id===tab}"`)).join('');
    const quota=listing.drafts.reduce((s,d)=>s+d.bytes,0);
    one('.st-usage').textContent=tab==='banks'?'可将自己名下的云题库打开为草稿。修订时保留原题与学习记录的关联。':
      tab==='removed'?'回收站保留草稿 30 天。恢复或删除草稿都不会改变广场上的题库。':
      '草稿和回收站已使用 '+bytes(quota)+'，共 '+bytes(listing.quota)+'。';
    const shown=rows.filter(x=>x.name.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
    const catalog=one('[data-st-catalog]');
    if(!shown.length){
      catalog.innerHTML=query.trim()?blank('没有匹配的题库','请尝试其他名称。','search'):
        tab==='removed'?blank('回收站为空','移入这里的草稿可在 30 天内恢复。','clock'):
        tab==='banks'?blank('还没有云题库','发布首份草稿，或在 App 中上传题库。'):
        blank('还没有保存的草稿','选择文件、粘贴题目，或打开自己的云题库开始编辑。');
      return;
    }
    catalog.innerHTML=shown.map(row=>{
      const bank=tab==='banks',gone=tab==='removed',stale=!bank&&row.revision>0&&row.revision!==row.current;
      let badges=bank?badge(row.published?'已发布':'私有',row.published?'approved':'type'):
        gone?badge('已回收','revoked'):stale?badge('原库已变更','pending'):
        row.errors?badge(row.errors+' 题待修正','rejected'):row.warnings?badge(row.warnings+' 题待核对','pending'):badge('草稿','type');
      let links=bank?action('edit-bank','编辑草稿','btn soft','',idOf(row.id))+
          (row.history?action('history','历史版本','btn plain','',idOf(row.id)):'')+
          (row.published?action('withdraw','撤下','link danger','',idOf(row.id)):''):
        gone?action('restore','恢复','btn soft','',idOf(row.id))+action('purge','永久删除','link danger','',idOf(row.id)):
        action('open','继续编辑','btn soft','',idOf(row.id))+action('trash','移入回收站','link','',idOf(row.id));
      return `<article class="st-catalog-row">${sym(bank?'banks':gone?'clock':'corrections',bank?'purple':gone?'orange':'blue')}
        <div class="st-info"><div><h3>${esc(row.name)}</h3>${badges}</div>
          <p>${num(row.count)} 题 · ${bank?'第 '+row.revision+' 版 · ':''}${timeText(row)}</p></div>
        <div class="st-actions">${links}</div></article>`;
    }).join('');
  }
  function openDialog(cls,html){
    modal.className='st-modal '+cls;
    modal.innerHTML=html;
    if(!modal.open)modal.showModal();
  }
  function dialogHead(title){
    return `<div class="dialog-head"><h2 id="st-title">${esc(title)}</h2>${action('close','','icon-btn','close','aria-label="关闭"')}</div>`;
  }
  function paste(){
    openDialog('st-small',dialogHead('粘贴题目')+`<div class="dialog-scroll st-paste"><p>支持带表头的 CSV 和带题号的文字。先预检，不会直接发布。</p>
      <textarea class="control" id="st-paste" rows="11" placeholder="1. 栈的特点是后进先出。&#10;答案：对&#10;解析：后入栈的元素先出栈。" aria-label="题目文本"></textarea>
      <p class="st-feedback" role="status"></p></div><div class="dialog-foot">${action('close','取消')}${action('parse','识别题目','btn primary','check')}</div>`);
    one('#st-paste').focus();
  }
  function raise(message,bad=false){
    const el=modal?.open?one('.st-feedback',modal):null;
    if(el){
      clearTimeout(notifyTimer);el.textContent=message;el.classList.toggle('bad',bad);
      if(!bad)notifyTimer=setTimeout(()=>{if(el.isConnected)el.textContent=''},5500);
    }else if(root?.isConnected)toast(message,bad);
  }
  async function busy(title,perform){
    if(locked)return;
    const key=++request;
    locked=true;
    const progress=one('.st-progress');
    one('span',progress).textContent=title;
    if(modal.open)modal.append(progress);
    progress.hidden=false;
    const content=modal.open?modal:root;
    content.setAttribute('aria-busy','true');
    try{return await perform(()=>key===request&&!!root?.isConnected)}
    catch(e){if(key===request)raise(e.message||'操作未完成，请稍后重试。',true)}
    finally{
      content.removeAttribute('aria-busy');
      if(key===request){
        locked=false;progress.hidden=true;root.append(progress);
      }
    }
  }
  function report(data){
    doc.report=data;
    issues=new Map(data.issues.map(issue=>[issue.at,issue]));
    outdated=false;
  }
  function imports(kind,content,name){
    return busy('正在识别题目和材料…',async live=>{
      const result=await api('studio-import',{kind,content});
      if(!live())return;
      begin({...emptyDoc(),name:name.slice(0,60),...result},true);
      const extra=kind==='xlsx'||kind==='xlsm'?'仅检测首张工作表。':'';
      raise('已识别 '+num(qs().length)+' 题。'+extra+'请核对题数和材料后保存。');
    });
  }
  async function upload(file){
    if(!file||locked)return;
    const kind=file.name.split('.').pop().toLowerCase();
    if(!['docx','xlsx','xlsm','csv','tsv','txt','md','markdown','pdf'].includes(kind))throw Error('请选择 DOCX、XLSX、CSV、TXT、Markdown 或文字版 PDF。');
    const limit=['docx','xlsx','xlsm','pdf'].includes(kind)?40:8;
    if(!file.size||file.size>limit*1048576)throw Error('请检查文件，文件须有内容且不超过 '+limit+' MiB。');
    const seq=request;
    const encoded=await new Promise((resolve,reject)=>{
      const rd=new FileReader();
      rd.onload=()=>resolve(String(rd.result).split(',')[1]);rd.onerror=()=>reject(Error('读取文件失败，请重试。'));rd.readAsDataURL(file);
    });
    if(seq!==request||!root?.isConnected||modal.open)return;
    return imports(kind,encoded,file.name.replace(/\.[^.]+$/,'').trim()||'导入的题库');
  }
  function begin(source,isNew=false){
    doc=source;editing=true;dirty=isNew;index=0;page=0;batch=false;mode=doc.previous?'preview':'edit';
    mobileList=false;filter='all';needle='';chapter='';openedMeta=false;showOptions=false;selected.clear();
    report(doc.report||reset());
    if(!qs().length&&!doc.previous){
      qs().push(newQ());doc.sheet.lines.push(null);doc.sheet.slots.push(null);dirty=true;outdated=true;
    }
    renderEditor();
    if(doc.id&&doc.revision&&listing.drafts.find(x=>x.id===doc.id)?.current!==doc.revision){
      raise('原题库已更新或移除，请另存为新草稿，或回到云题库重新编辑。',true);
    }
  }
  function hitIndices(){
    const word=needle.trim().toLowerCase();
    const found=[];
    qs().forEach((q,i)=>{
      if(chapter&&chapter!=='#'+(q.chapter||''))return;
      const issue=issues.get(i);
      if(filter==='error'&&!issue?.errors.length||filter==='warn'&&!issue?.warnings.length||filter==='dup'&&!issue?.duplicate||filter==='picked'&&!selected.has(i))return;
      if(word&&![q.stem,q.knowledge,q.chapter,q.source,q.passage].some(s=>s?.toLowerCase().includes(word)))return;
      found.push(i);
    });
    return found;
  }
  function dirtyMark(){
    dirty=true;
    outdated=true;
    updateStatus();
  }
  function updateStatus(){
    const el=one('[data-st-status]');
    if(el){
      el.textContent=doc.previous?'历史预览':dirty?'更改未保存':'草稿已保存';
      el.classList.toggle('st-warn',dirty);
    }
    const check=one('[data-st-recheck]');
    if(check)check.hidden=!outdated;
  }
  function renderEditor(){
    const lockedDoc=!!doc.previous;
    const report=doc.report;
    const chapters=[...new Set(qs().map(q=>q.chapter||''))].map(v=>['#'+v,v||'未分章']);
    if(!chapters.some(([id])=>id===chapter))chapter='';
    const buttons=lockedDoc?action('back-history','版本列表','btn plain','left')+action('revert','恢复此版','btn primary','reload'):
      action('check','检查','btn plain','check')+action('save','保存草稿','btn soft','')+action('publish','发布','btn primary','arrow');
    openDialog('st-edit',`<header class="st-editor-head">
        <div class="st-brand">${sym('corrections','blue')}<div><h2 id="st-title">${lockedDoc?'第 '+doc.previous+' 版':'编辑题库'}</h2><small data-st-status></small></div></div>
        <div class="st-actions">${buttons}${action('close','','icon-btn','close','aria-label="关闭编辑器"')}</div>
      </header>
      <div class="st-editor-meta">
        ${lockedDoc?`<h3>${esc(doc.name)}</h3>`:text('name',doc.name,'请输入题库名称',60,'aria-label="题库名称"')}
        ${action('details',openedMeta?'收起详情':'题库详情','link','down')}
        ${!lockedDoc&&doc.bank?action('fork','另存为新草稿','link','copy'):''}
      </div>
      <div class="st-description" ${openedMeta?'':'hidden'}>${lockedDoc?esc(doc.description||'未填写简介'):area('description',doc.description,'添加题库简介，方便同学搜索。',2,500)}
        <p>${doc.bank?'关联原题库 #'+doc.bank+' · 第 '+doc.revision+' 版。':'新题库。'}${lockedDoc?'历史内容只供核对，恢复时会产生新的版本。':'保存草稿不会更改广场内容。'}</p>
      </div>
      <div class="st-summary" aria-label="题库质量">
        ${[['all','全部',qs().length],['error','待修正',report.errors],['warn','待核对',report.warnings],['dup','疑似重复',report.duplicates]].map(([k,title,n])=>action('filter',title+' '+num(n),'st-chip st-'+k,'',`data-key="${k}" aria-pressed="${filter===k}"`)).join('')}
        <small data-st-recheck ${outdated?'':'hidden'}>已修改，请重新检查</small>
        ${!outdated&&report.no_explanation?`<small>${num(report.no_explanation)} 题没有解析</small>`:''}
      </div>
      <div class="st-layout ${mobileList?'show-index':''}">
        <aside class="st-rail">
          <div class="st-headline"><strong>题目目录</strong>${!lockedDoc?action('add','加题','link','plus'):''}${action('hide-index','返回','link st-mobile','right')}</div>
          <div class="st-find">${select('chapterFilter',[['','所有章节'],...chapters],chapter,'aria-label="按章节筛选"')}
            ${text('needle',needle,'搜索题目',80,'aria-label="搜索题目"')}</div>
          <div data-st-pick></div>
          <div class="st-questions"></div><div class="st-pages"></div>
        </aside>
        <div class="st-content">
          <div class="st-quick">${action('show-index','题目目录','link st-mobile','menu')}<strong data-st-at></strong>
            <div class="st-actions">
              ${!lockedDoc?action('preview',mode==='edit'?'预览':'编辑','link',mode==='edit'?'eye':'corrections'):''}
              ${!lockedDoc?action('add','加题','link st-mobile','plus'):''}
              ${!lockedDoc?action('remove','删除','link danger'):''}
            </div>
          </div>
          <div class="st-current"></div>
        </div>
      </div>
      <footer class="st-editor-foot"><p class="st-feedback" role="status"></p>
        <div class="st-actions">${action('prev','上一题','btn plain','left')}${action('next','下一题','btn soft','right')}</div></footer>`);
    updateStatus();renderIndex();renderQuestion();
  }
  function renderIndex(focus=false){
    if(!doc)return;
    const indexes=hitIndices(),pages=Math.max(1,Math.ceil(indexes.length/pageSize));
    if(focus&&indexes.includes(index))page=Math.floor(indexes.indexOf(index)/pageSize);
    page=Math.max(0,Math.min(page,pages-1));
    const picked=!!indexes.length&&indexes.every(i=>selected.has(i));
    one('[data-st-pick]').innerHTML=doc.previous?'':`<div class="st-pick"><label><input type="checkbox" data-st-mark="all" ${picked?'checked':''}> 全选 ${num(indexes.length)} 题</label>
      ${action('batch','批量修改'+(selected.size?' ('+num(selected.size)+')':''),'link','',selected.size?'':'disabled')}</div>`;
    const host=one('.st-questions');
    host.innerHTML=indexes.slice(page*pageSize,(page+1)*pageSize).map(i=>{
      const q=qs()[i],is=issues.get(i),which=firstIssue(is);
      return `<div class="st-q-line ${i===index?'current':''}">
        ${doc.previous?'':`<input type="checkbox" data-st-mark="${i}" aria-label="选中第 ${i+1} 题" ${selected.has(i)?'checked':''}>`}
        <button type="button" data-st="choose" ${tag(i)} ${i===index?'aria-current="true"':''}>
          <span><b>${i+1}</b>${esc(types[q.qtype]||'题型待核对')}${which?`<em class="st-${which}">${which==='error'?'待修正':'待核对'}</em>`:''}</span>
          <strong>${esc((q.stem||'未填写题干').slice(0,110))}</strong>
        </button></div>`;
    }).join('')||'<p class="st-empty-inline">没有匹配的题目，请调整筛选。</p>';
    one('.st-pages').innerHTML=pages>1?`${action('page-prev','','icon-btn','left','aria-label="上一页"'+(page?'':' disabled'))}<span>${page+1} / ${pages}</span>${action('page-next','','icon-btn','right','aria-label="下一页"'+(page+1<pages?'':' disabled'))}`:'';
    if(focus)one('.st-q-line.current')?.scrollIntoView({block:'nearest'});
  }
  function questionForm(q){
    const optionRows=hasOptions(q.qtype)||q.options.length?`<section class="st-field st-option-set">
      <div class="st-headline"><b>选项</b>${action('add-option','添加选项','link','plus',q.options.length<26?'':'disabled')}</div>
      ${q.options.map((v,i)=>`<div class="st-option-line">
        ${text('optKey',v.key,'A',1,tag(i)+' aria-label="选项编号 '+(i+1)+'"')}
        ${text('optText',v.text,'选项内容',30000,tag(i)+' aria-label="选项内容 '+(i+1)+'"')}
        ${action('remove-option','','icon-btn','close',tag(i)+' aria-label="移除选项 '+(i+1)+'"')}
      </div>`).join('')}
    </section>`:'';
    const answerHint=({multiple:'例如 A,C',word_bank:'按空的顺序填写选项字母',fill:'多空用英文分号分隔，同一空的等价答案用 | 分隔',judge:'对 或 错',translation:'输入参考译文'})[q.qtype]||'例如 A';
    const title=q.qtype==='translation'?'参考译文':'答案';
    const choices=Object.hasOwn(types,q.qtype)?typesList:[['','请选择题型'],...typesList];
    return `<div class="st-meta-pair">${label('题型',select('qtype',choices,q.qtype))}${label('章节',text('chapter',q.chapter,'例如 第一章',350))}</div>
      ${hasStory(q.qtype)||q.passage?label('原文材料',area('passage',q.passage,'阅读或听力原文、完形填空材料',5,250000)):''}
      ${label('题干',area('stem',q.stem,'请输入题目内容',3,120000))}
      ${optionRows}
      ${label(title,area('answer',q.answer,answerHint,q.qtype==='translation'?4:2,32000))}
      ${label('解析',area('explanation',q.explanation,'可填入解题思路或核对依据',3,120000))}
      <details class="st-more" ${showOptions?'open':''}><summary>知识点、难度与来源</summary>
        <div class="st-meta-pair">${label('知识点',text('knowledge',q.knowledge,'知识点',500))}${label('难度',select('difficulty',difficulty,q.difficulty||3))}</div>
        ${label('标签',text('tags',q.tags,'多个标签可用逗号分隔',500))}
        ${label('来源',text('source',q.source,'例如 教材页码、原题编号。请勿写入个人隐私信息。',1000))}
      </details>`;
  }
  function preview(q){
    const section=(name,value)=>value?`<section><small>${esc(name)}</small><p>${esc(value)}</p></section>`:'';
    return `<article class="st-preview">
      <header>${badge(types[q.qtype]||'题型待核对')}<span>${esc(q.chapter)}</span></header>
      ${section('材料',q.passage)}<h3>${esc(q.stem||'未填写题干')}</h3>
      ${q.options.map(o=>`<div><b>${esc(o.key)}</b><p>${esc(o.text)}</p></div>`).join('')}
      ${section('答案',q.answer||'未填写答案')}${section('解析',q.explanation)}
      ${section('知识点',q.knowledge)}${section('标签',q.tags)}${section('来源',q.source)}
    </article>`;
  }
  function renderQuestion(){
    const q=item(),issue=issues.get(index),line=doc.sheet.lines[index];
    const indexes=hitIndices(),pos=indexes.indexOf(index);
    one('[data-st-at]').textContent=q?'第 '+(index+1)+' 题'+(line?' · 源行 '+line:''):'还没有题目';
    one('[data-st=prev]').disabled=pos<=0;
    one('[data-st=next]').disabled=!indexes.length||pos>=indexes.length-1;
    const host=one('.st-current');
    const note=issue?`<div class="st-messages">${issue.errors.map(s=>`<p class="st-error">${icon('alert',16)}${esc(s)}</p>`).join('')}${issue.warnings.map(s=>`<p class="st-warn">${icon('alert',16)}${esc(s)}</p>`).join('')}</div>`:'';
    host.innerHTML=q?note+(mode==='preview'?preview(q):questionForm(q)):blank('从一道题开始','使用「加题」添加第一道题。');
    host.scrollTop=0;
  }
  function choose(i){
    if(i<0||i>=qs().length)return;
    index=i;showOptions=false;
    if(batch){closeBatch();batch=false}
    one('.st-layout').classList.remove('show-index');mobileList=false;
    renderIndex(true);renderQuestion();
  }
  function showBatch(){
    if(!selected.size||doc.previous)return;
    batch=true;
    const options=[['chapter','章节'],['knowledge','知识点'],['difficulty','难度'],['tags','标签'],['source','来源']];
    const d=document.createElement('dialog');
    d.className='st-modal st-small';d.setAttribute('aria-label','批量修改');
    d.innerHTML=`<div class="dialog-head"><h2>批量修改 ${num(selected.size)} 题</h2>${action('close-batch','','icon-btn','close','aria-label="关闭批量修改"')}</div>
      <div class="dialog-scroll st-paste"><p>仅修改勾选的题目，保存草稿后生效。可同时处理不同页的题目。</p>
      ${label('更改字段',select('bulkKey',options,'chapter'))}
      <div data-st-bulk>${label('新内容',text('bulkValue','','请输入新的章节名',350))}</div>
      <p class="st-feedback" role="status"></p></div>
      <div class="dialog-foot">${action('bulk-remove','删除所选','link danger')}${action('close-batch','取消')}${action('bulk-apply','应用修改','btn primary')}</div>`;
    modal.append(d);d.showModal();d.oncancel=e=>{e.preventDefault();closeBatch()};
  }
  function closeBatch(){
    const d=one('dialog',modal);if(d){d.close();d.remove()}
    batch=false;
  }
  async function remove(indices){
    const count=indices.size;
    if(count===0||doc.previous)return;
    const ok=await confirm({title:'移除 '+num(count)+' 道题？',desc:'只会从当前草稿移除。再次发布前，广场上的版本不会变化。',submit:'移除',danger:true});
    if(ok===null||!doc)return;
    for(const key of ['questions','slots','lines'])doc.sheet[key]=doc.sheet[key].filter((_,i)=>!indices.has(i));
    index=Math.max(0,Math.min(qs().length-1,index));
    mode='edit';page=0;chapter=needle='';filter='all';mobileList=false;
    selected.clear();closeBatch();report(reset());dirty=true;outdated=true;renderEditor();
    raise('已从当前编辑内容移除 '+count+' 题。');
  }
  function applyBatch(){
    const key=one('[data-st-field=bulkKey]').value,value=one('[data-st-field=bulkValue]').value.trim();
    if(!value){one('dialog .st-feedback',modal).textContent='请填写新内容。';return}
    if(!['chapter','knowledge','tags','difficulty','source'].includes(key))return;
    const count=selected.size;
    selected.forEach(i=>qs()[i][key]=key==='difficulty'?Number(value):value);
    closeBatch();selected.clear();chapter=needle='';filter='all';dirty=true;outdated=true;mobileList=false;
    renderEditor();raise('已修改 '+num(count)+' 题，保存草稿后生效。');
  }
  async function collect(){
    const key=request;
    const data=await api('studio');
    if(key!==request||!root?.isConnected)return;
    listing=data;tabs();
  }
  async function close(force=false){
    if(!force&&unsaved()){
      const ok=await confirm({title:'放弃未保存的修改？',desc:'关闭后，本次未保存的编辑内容将丢失。已保存的草稿和已发布版本保留。',submit:'放弃修改',danger:true});
      if(ok===null||!modal?.isConnected)return;
    }
    const update=editing||!!history;
    closeBatch();
    modal.close();modal.replaceChildren();doc=null;history=null;editing=dirty=outdated=false;
    issues.clear();selected.clear();clearTimeout(filterTimer);
    if(update)await collect();
  }
  function saveOrCheck(key='save'){
    return busy(key==='save'?'正在保存草稿…':'正在检查题目…',async live=>{
      if(key==='save'&&!doc.name.trim()){one('[data-st-field=name]').focus();throw Error('请先填写题库名称。')}
      const {id,version,bank,revision,name,description,color,sheet}=doc;
      const data=key==='save'?await api('studio-save',{id,version,bank,revision,name,description,color,sheet}):
        await api('studio-check',sheet);
      if(!live())return;
      if(key==='save'){
        doc.id=data.id;doc.version=data.version;dirty=false;doc.name=name.trim();doc.description=description.trim();
      }
      report(data.report);renderEditor();
      raise((key==='save'?'草稿已保存。':'检查完成。')+(data.report.errors?'有 '+data.report.errors+' 题需要修正。':'未发现阻止发布的问题。'));
      return true;
    });
  }
  async function publish(){
    if(!qs().length)throw Error('请先添加题目。');
    if((dirty||!doc.id||outdated)&&!(await saveOrCheck('save')))return;
    const {report:rep,id,version,name}=doc;
    if(rep.errors){
      const i=rep.issues.find(x=>x.errors.length).at;
      filter='error';chapter=needle='';index=i;page=0;mobileList=false;mode='edit';
      renderEditor();raise('仍有 '+rep.errors+' 题需要修正，已定位第一题。',true);return;
    }
    const count=qs().length;
    const result=await confirm({
      title:doc.bank?'发布题库修订？':'发布到题库广场？',
      desc:'「'+name+'」共 '+num(count)+' 题。登录用户将能看到题干、材料、选项、答案、解析和来源。'+(doc.bank?'原版本会归档，旧版未处理的纠错会失效。':''),
      preview:`<div class="st-confirm-info"><strong>${rep.warnings?'请确认已核对 '+num(rep.warnings)+' 题的提示。':'检查通过'}</strong>
        <p>疑似重复 ${num(rep.duplicates)} 题 · 缺少解析 ${num(rep.no_explanation)} 题</p></div>`,
      submit:'确认发布',password:true,
      run:password=>api('studio-publish',{id,version,password,acknowledge:true})
    });
    if(result===null||!modal?.isConnected)return;
    tab='banks';query='';one('[data-st-search]').value='';dirty=false;
    await close(true);toast('已发布第 '+result.revision+' 版，共 '+num(result.count)+' 题。');
  }
  async function fork(){
    const ok=await confirm({title:'另存为新草稿？',desc:'复制当前编辑内容并解除与原库的关联。原草稿和广场版本都会保留。',submit:'另存草稿'});
    if(ok===null||!doc)return;
    doc={...doc,id:0,bank:0,version:0,revision:0,published:false,name:[...doc.name].slice(0,54).join('')+' · 副本'};
    doc.sheet.slots=qs().map(()=>null);dirty=true;
    renderEditor();await saveOrCheck('save');
  }
  function showHistory(){
    const {row,items}=history;
    openDialog('st-small',dialogHead('历史版本')+`<div class="dialog-scroll st-paste">
      <h3>${esc(row.name)}</h3>
      <p>当前为第 ${row.revision} 版。每库保留最近 5 次内容修订的原版，所有历史合计 100 MiB，超出时移除最早的记录。恢复会创建一个新版本。</p>
      ${items.map(x=>`<div class="st-history"><div><strong>第 ${x.revision} 版 · ${num(x.count)} 题</strong><p>${esc(x.name)}</p>
        <small>${when(x.saved)} 归档 · ${x.published?'公开':'私有'}</small></div>
        ${action('revision','预览','btn soft','eye',idOf(x.revision))}</div>`).join('')||'<p>暂无可恢复的历史版本。</p>'}
      <p class="st-feedback" role="status"></p></div>`);
  }
  async function revert(){
    if(!history||!doc.previous)return;
    const {row,published}=history,previous=doc.previous;
    const ok=await confirm({
      title:'使用第 '+previous+' 版恢复？',desc:'当前版本将先归档。'+(published?'此题库已公开，恢复的题目、答案和来源会对登录用户可见，旧反馈将失效。':'恢复后仍是私有题库。')+'旧草稿不会自动改写。',
      submit:'恢复为第 '+(row.revision+1)+' 版',password:true,
      run:password=>api('studio-revert',{id:row.id,revision:row.revision,previous,password})
    });
    if(ok!==null&&root?.isConnected){await close(true);toast('已恢复，当前为第 '+ok.revision+' 版。')}
  }
  async function handleRow(k,id){
    const bank=['edit-bank','history','withdraw'].includes(k);
    const row=(bank?listing.banks:listing.drafts).find(x=>x.id===id);
    if(!row)return;
    if(['open','edit-bank','history'].includes(k)){
      return busy('正在读取题库…',async live=>{
        const result=await api('studio-'+(k==='edit-bank'?'bank':k),bank?{id,revision:row.revision}:{id,version:row.version});
        if(!live())return;
        if(k==='history'){history={row,...result};showHistory();return}
        begin(result);
      });
    }
    const [title,desc,submit,danger,mod]={
      trash:['移入回收站？','草稿保留 30 天。已发布题库不受影响。','移入回收站',true,false],
      restore:['恢复草稿？','恢复到草稿箱后可继续编辑。','恢复草稿',false,false],
      purge:['永久删除草稿？','删除后将无法从回收站恢复，已发布的题库会保留。','永久删除',true,true],
      withdraw:['从广场撤下题库？','你的云端题库将转为私有，已下载的副本会保留。旧版反馈会失效。','撤下题库',true,true]
    }[k];
    const ok=await confirm({title,desc:'「'+row.name+'」'+desc,submit,danger,password:mod,
      run:password=>api('studio-'+k,{id,...(bank?{revision:row.revision}:{version:row.version}),...(mod?{password}:{})})});
    if(ok!==null&&root?.isConnected){await collect();toast('已'+submit)}
  }
  async function clicked(b){
    const {st:k,stId:id,row,to,key}=b.dataset;
    if(locked||!k||b.disabled)return;
    if(id&&k!=='revision')return handleRow(k,+id);
    switch(k){
      case 'tab':tab=to;query='';one('[data-st-search]').value='';tabs();return;
      case 'new':begin(emptyDoc(),true);one('[data-st-field=name]').focus();return;
      case 'file':one('[data-st-file]').click();return;
      case 'paste':paste();return;
      case 'parse':{
        const raw=one('#st-paste').value;
        if(!raw.trim())throw Error('请先粘贴题目。');
        if(new Blob([raw]).size>8*1048576)throw Error('粘贴文本不能超过 8 MiB。');
        return imports('paste',raw,'粘贴的题库');
      }
      case 'revision':return busy('正在读取历史快照…',async live=>{
        const {row}=history;
        const old=await api('studio-revision',{id:row.id,revision:row.revision,previous:+id});
        if(live())begin(old);
      });
      case 'back-history':doc=null;showHistory();return;
      case 'revert':return revert();
      case 'close':return close();
      case 'check':return saveOrCheck('check');
      case 'save':return saveOrCheck('save');
      case 'publish':return publish();
      case 'fork':return fork();
      case 'details':openedMeta=!openedMeta;one('.st-description').hidden=!openedMeta;b.innerHTML=icon('down',17)+(openedMeta?'收起详情':'题库详情');return;
      case 'filter':
        filter=key;page=0;needle=chapter='';
        index=hitIndices()[0]??index;mobileList=true;renderEditor();return;
      case 'page-prev':case 'page-next':
        page+=k==='page-prev'?-1:1;renderIndex();one('.st-questions').scrollTop=0;return;
      case 'show-index':case 'hide-index':
        mobileList=k==='show-index';one('.st-layout').classList.toggle('show-index',mobileList);return;
      case 'choose':choose(+row);return;
      case 'prev':case 'next':{
        const found=hitIndices();choose(found[found.indexOf(index)+(k==='next'?1:-1)]??-1);return;
      }
      case 'preview':
        mode=mode==='edit'?'preview':'edit';
        b.innerHTML=icon(mode==='edit'?'eye':'corrections',17)+(mode==='edit'?'预览':'编辑');renderQuestion();return;
      case 'add':{
        if(qs().length>=20000)throw Error('每份题库最多 2 万题，请分库编辑。');
        const q=newQ();q.chapter=item()?.chapter||'';
        qs().push(q);doc.sheet.lines.push(null);doc.sheet.slots.push(null);index=qs().length-1;
        dirty=true;outdated=true;chapter=needle='';filter='all';mode='edit';mobileList=false;
        page=Math.floor(index/pageSize);renderEditor();renderIndex(true);one('[data-st-field=stem]').focus();return;
      }
      case 'remove':if(item())return remove(new Set([index]));return;
      case 'add-option':{
        const list=item().options;
        const next=[...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'].find(letter=>!list.some(o=>o.key.toUpperCase()===letter));
        if(!next||list.length>=26)return;
        list.push({key:next,text:''});dirtyMark();renderQuestion();
        all('[data-st-field=optText]').at(-1)?.focus();return;
      }
      case 'remove-option':item().options.splice(+row,1);dirtyMark();renderQuestion();return;
      case 'batch':return showBatch();
      case 'close-batch':closeBatch();return;
      case 'bulk-apply':applyBatch();return;
      case 'bulk-remove':return remove(new Set(selected));
    }
  }
  function edited(el){
    const field=el.dataset.stField,pos=+el.dataset.row;
    if(!doc||!field||locked)return;
    if(field==='needle'||field==='chapterFilter'){
      if(field==='needle')needle=el.value;else chapter=el.value;
      page=0;clearTimeout(filterTimer);
      filterTimer=setTimeout(()=>{
        if(!doc||!modal?.open)return;
        renderIndex();one('.st-questions').scrollTop=0;
        const hits=hitIndices();
        if(hits.length&&!hits.includes(index)){index=hits[0];renderIndex();renderQuestion()}
        else if(hits.length)renderQuestion();
      },110);
      return;
    }
    if(doc.previous)return;
    if(field==='bulkKey'){
      one('[data-st-bulk]').innerHTML=label('新内容',el.value==='difficulty'?select('bulkValue',difficulty,3):
        text('bulkValue','','请输入新内容',el.value==='chapter'?350:500));return;
    }
    if(field==='bulkValue')return;
    if(field==='name'||field==='description'){doc[field]=el.value;dirtyMark();return}
    const q=item();
    if(!q)return;
    if(field==='optKey'){q.options[pos].key=el.value.toUpperCase();el.value=q.options[pos].key}
    else if(field==='optText')q.options[pos].text=el.value;
    else if(field==='qtype'){
      q.qtype=el.value;
      if(!q.options.length&&hasOptions(q.qtype))q.options=newQ().options;
      if(['judge','fill','translation'].includes(q.qtype)&&q.options.every(v=>!v.text.trim()))q.options=[];
      renderQuestion();renderIndex();
    }else if(field==='difficulty')q.difficulty=Number(el.value);
    else if(['chapter','knowledge','tags','source','stem','passage','answer','explanation'].includes(field))q[field]=el.value;
    else return;
    dirtyMark();
    if(field==='stem'||field==='chapter'){
      const line=one('.st-q-line.current strong');if(line)line.textContent=(q.stem||'未填写题干').slice(0,110);
    }
  }
  const unsaved=()=>dirty||!!one('#st-paste')?.value.trim();
  function beforeUnload(e){if(unsaved()){e.preventDefault();e.returnValue=''}}
  function bind(data){
    listing=data;root=document.querySelector('#view .st-root');if(!root)return;
    modal=one('.st-modal');tabs();
    window.addEventListener('beforeunload',beforeUnload);
    const warn=e=>raise(e?.message||'操作未完成，请检查后再试。',true);
    modal.oncancel=e=>{e.preventDefault();if(!locked)close().catch(warn)};
    root.addEventListener('click',e=>{
      const b=e.target.closest('[data-st]');
      if(!b)return;
      e.preventDefault();clicked(b).catch(warn);
    });
    root.addEventListener('input',e=>{
      const el=e.target;
      if(el.matches('[data-st-search]')){query=el.value;tabs();return}
      if(el.tagName!=='SELECT')edited(el);
    });
    root.addEventListener('change',e=>{
      const el=e.target;
      if(el.tagName==='SELECT'){edited(el);return}
      if(el.hasAttribute('data-st-file')){
        const file=el.files?.[0];el.value='';upload(file).catch(warn);return;
      }
      if(el.dataset.stMark!==undefined){
        const list=el.dataset.stMark==='all'?hitIndices():[+el.dataset.stMark];
        for(const i of list){if(el.checked)selected.add(i);else selected.delete(i)}
        renderIndex();
      }
    });
    root.addEventListener('toggle',e=>{if(e.target.matches('.st-more'))showOptions=e.target.open},true);
    root.addEventListener('keydown',e=>{
      if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='s'&&doc&&!doc.previous&&!batch){
        e.preventDefault();if(!locked)saveOrCheck('save').catch(warn);
      }
    });
    const drop=one('.st-drop');
    for(const type of ['dragenter','dragover','dragleave','drop']){
      drop.addEventListener(type,e=>{
        e.preventDefault();
        drop.classList.toggle('drag',type==='dragover'||type==='dragenter');
        if(type==='drop'){
          if(e.dataTransfer.files.length!==1){raise('请每次导入一份题库。',true);return}
          upload(e.dataTransfer.files[0]).catch(warn);
        }
      });
    }
  }
  function dispose(){
    request++;clearTimeout(filterTimer);clearTimeout(notifyTimer);
    window.removeEventListener('beforeunload',beforeUnload);
    if(modal?.open)modal.close();
    if(modal)modal.replaceChildren();
    root=modal=listing=doc=history=null;
    dirty=outdated=editing=locked=batch=false;selected.clear();issues.clear();
    chapter=needle=query='';tab='drafts';filter='all';
  }
  return {load:()=>api('studio',{}),render:landing,bind,dispose,
    canLeave:()=>!unsaved()||window.confirm('当前工作台还有未保存的编辑内容。确认离开并放弃这些修改？')};
}
