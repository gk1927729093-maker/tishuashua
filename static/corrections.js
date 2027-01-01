import { $, $$, actions, api, ask, btn, dismiss, empty, esc, field, icon, loading, number, opts, select, sheet, state, toast, top, types } from './kit.js';

const categories = {answer:'答案', explanation:'解析', stem:'题干', options:'选项', other:'其他'};
const statuses = {all:'全部状态', pending:'待审核', approved:'已修订', rejected:'未采纳', stale:'已失效'};
const handlers = new WeakMap();
const endpoint = 'cloud/corrections';
const reviewRole = () => ['admin','owner'].includes(state.cloud?.role);
const button = (key,label,cls='primary',ico='') => btn('correctionAction',label,ico,cls,`data-fix="${key}"`);
const body = ctx => $('.sheet-body',ctx.el);
const displayDate = seconds => new Date(seconds * 1000).toLocaleString('zh-CN',{
  year:'numeric', month:'numeric', day:'numeric', hour:'2-digit', minute:'2-digit', hour12:false
});
const textArea = (key,value,hint,rows,max) => `<textarea id="fix-${key}" class="control" rows="${rows}" maxlength="${max}" autocomplete="off" placeholder="${esc(hint)}">${esc(value)}</textarea>`;
const valueOf = (ctx,key) => $('#fix-'+key,ctx.el).value.trim();

// 复用全局的强制更新拦截和按钮防连点。每个弹层只处理自己的事件。
actions({
  reportQuestion:el=>reportQuestion(el.dataset.id),
  correctionCenter:el=>correctionCenter(el.dataset.scope),
  correctionAction:el => handlers.get(el.closest('.correction-sheet'))?.(el.dataset.fix,el)
});

function panel(title,click,footer=''){
  const profile=state.profile, device=state.cloud?.device_id;
  const ctx=sheet(title,loading(),{cls:'correction-sheet',footer});
  const controller=new AbortController();
  ctx.current=()=>top()===ctx && profile===state.profile && device===state.cloud?.device_id;
  ctx.request=payload=>api(endpoint,payload,'POST',controller.signal);
  handlers.set(ctx.el,(key,el)=>{
    if(ctx.current()&&!ctx.blocked)return click(key,el);
  });
  ctx.done.then(()=>{
    controller.abort();
    handlers.delete(ctx.el);
  });
  return ctx;
}

function ticketHeading(item){
  return `<div class="fix-source">
    <span>${icon('plaza',16)}${esc(item.name || '题库已下架')}</span>
    <strong>第 ${number(item.position+1)} 题<span>版本 ${number(item.revision)}</span></strong>
    ${item.excerpt?`<p>${esc(item.excerpt)}</p>`:''}
  </div>`;
}

function loadError(ctx,error){
  if(!ctx.current()||error.name==='AbortError')return;
  body(ctx).innerHTML=empty('info','暂时无法加载',error.message,button('retry','重试','subtle mini','refresh'));
}

// 提交时锁住当前弹层。失败保留表单和当前阅读位置，成功后只关闭这一层。
async function send(ctx,payload,complete){
  if(!ctx.current()||ctx.blocked)return;
  ctx.blocked=true;
  const controls=$$('button:not(:disabled),textarea,select',ctx.el);
  controls.forEach(el=>el.disabled=true);
  try{
    const result=await ctx.request(payload);
    if(!ctx.current())return;
    if(!result.ok)throw Error('未能确认提交结果，请刷新列表后再试。');
    dismiss(undefined,true);
    complete(result);
  }catch(error){
    if(ctx.current()){
      if(error.status===403) {
        dismiss(undefined,true);
        if(top()?.reloadFixes)top().reloadFixes(true);
      }
      toast(error.message,'error');
    }
  }finally{
    ctx.blocked=false;
    controls.forEach(el=>el.disabled=false);
  }
}

export async function reportQuestion(questionId){
  const question_id=Number(questionId);
  if(!Number.isSafeInteger(question_id)||question_id<=0)return toast('请先打开一道广场题目。','error');
  const ctx=panel('题目纠错',key=>key==='retry'?load():submit(),button('submit','提交纠错'));
  const submitButton=$('[data-fix="submit"]',ctx.el);
  let source;
  async function load(){
    submitButton.disabled=true;
    body(ctx).innerHTML=loading('正在核对题目来源');
    try{
      source=await ctx.request({action:'context',question_id});
      if(!ctx.current())return;
      body(ctx).innerHTML=`${ticketHeading(source)}
        ${field('哪里有问题？',select('fix-category',Object.entries(categories),'answer'))}
        ${field('纠错说明',textArea('message','','请说明问题，也可以写下建议答案和依据。',5,800))}
        <div class="fix-info"><p>仅提交题目编号、问题类型和说明。管理员可见，个人笔记和作答记录不会上传。</p>
          <span id="fix-count">0 / 800</span></div>`;
      const message=$('#fix-message',ctx.el);
      message.addEventListener('input',()=>{
        submitButton.disabled=!message.value.trim();
        $('#fix-count',ctx.el).textContent=message.value.length+' / 800';
      });
    }catch(error){loadError(ctx,error);}
  }
  function submit(){
    const message=valueOf(ctx,'message');
    if(!message)return toast('请写下纠错说明。','error');
    return send(ctx,{action:'submit',question_id,expected_revision:source.revision,
      category:valueOf(ctx,'category'),message},()=>toast('纠错已提交，可在「我的纠错」查看进度。'));
  }
  return load();
}

function statusTag(status){
  return `<span class="fix-status fix-${esc(status)}">${esc(statuses[status])}</span>`;
}

function ticket(item){
  return `<button type="button" class="fix-ticket" data-act="correctionAction" data-fix="detail" data-id="${Number(item.id)}">
    <span class="fix-line"><strong>${esc(item.name || '题库已下架')}</strong>${statusTag(item.status)}</span>
    <span class="fix-snippet">${esc(item.message)}</span>
    <span class="fix-meta"><span>第 ${number(item.position+1)} 题 · ${esc(categories[item.category])}</span>
      <time>${esc(displayDate(item.created))}</time>${icon('next',14)}</span>
  </button>`;
}

export async function correctionCenter(initialScope){
  let mayReview=reviewRole(), scope=mayReview&&initialScope!=='mine'?'review':'mine';
  let status=scope==='review'?'pending':'all', page=1, version=0;
  const ctx=panel('广场纠错',(key,el)=>{
    if(key==='detail')return detail(ctx,Number(el.dataset.id),scope==='review');
    if(key==='mine'||key==='review'){
      if(key===scope)return;
      scope=key;
      status=scope==='review'?'pending':'all';
      page=1;
    }
    if(key==='next')page++;
    if(key==='prev')page=Math.max(1,page-1);
    return load();
  });
  ctx.reloadFixes=(lostPermission=false)=>{
    if(lostPermission){
      mayReview=false;
      scope='mine';
      status='all';
      page=1;
    }
    return load();
  };
  body(ctx).addEventListener('change',event=>{
    if(event.target.id!=='fix-status'||!ctx.current())return;
    status=event.target.value;
    page=1;
    load();
  });
  function toolbar(){
    const tabs=mayReview?`<div class="fix-tabs" role="group" aria-label="纠错列表">
      ${[['review','审核纠错'],['mine','我的纠错']].map(([key,title])=>
        `<button type="button" data-act="correctionAction" data-fix="${key}" aria-pressed="${scope===key}">${title}</button>`).join('')}
    </div>`:'';
    return `${tabs}<div class="fix-toolbar">
      <strong>${scope==='review'?'广场反馈':'我的纠错'}<span id="fix-total"></span></strong>
      <select id="fix-status" aria-label="筛选纠错状态">${opts(Object.entries(statuses),status)}</select>
      <button type="button" class="round" aria-label="刷新列表" data-act="correctionAction" data-fix="reload">${icon('refresh',18)}</button>
    </div>`;
  }
  async function load(){
    const stamp=++version;
    body(ctx).innerHTML=toolbar()+loading('正在获取纠错记录');
    body(ctx).scrollTop=0;
    try{
      const data=await ctx.request({action:'list',scope,status,page});
      if(!ctx.current()||version!==stamp)return;
      mayReview=data.may_review;
      page=data.page;
      const nav=data.pages>1?`<div class="fix-pager">
        ${page>1?button('prev','上一页','subtle mini'):''}
        <span>${number(page)} / ${number(data.pages)}</span>
        ${page<data.pages?button('next','下一页','subtle mini'):''}
      </div>`:'';
      const list=data.items.length?`<div class="fix-list">${data.items.map(ticket).join('')}</div>${nav}`:
        empty(scope==='mine'?'edit':'verified',status==='pending'?'暂无待审核的纠错':'暂无相关记录',
          scope==='mine'?'在广场题库的题目详情或答题解析中，点「纠错」提交。':'可切换状态查看其他记录。');
      body(ctx).innerHTML=toolbar()+list;
      $('#fix-total',ctx.el).textContent=number(data.total);
    }catch(error){
      if(!ctx.current()||version!==stamp)return;
      if(scope==='review'&&error.status===403)return ctx.reloadFixes(true);
      loadError(ctx,error);
    }
  }
  return load();
}

function feedback(item){
  const stale=item.status==='stale'?
    '<p class="fix-help">题库已更新或下架，旧版本的反馈已失效。问题仍存在时，可在最新版中重新提交。</p>':'';
  return `${ticketHeading(item)}
    <section class="fix-note">
      <div class="fix-line"><strong>${esc(categories[item.category])}问题</strong>${statusTag(item.status)}</div>
      <p dir="auto">${esc(item.message)}</p>
      <small>提交于 ${esc(displayDate(item.created))}</small>
    </section>
    ${item.reviewed?`<section class="fix-note">
      <strong>${item.published_revision?'已发布版本 '+number(item.published_revision):esc(statuses[item.status])}</strong>
      ${item.reason?`<p dir="auto">${esc(item.reason)}</p>`:''}
      ${item.published_revision?'<p class="fix-help">更新本机题库后即可使用修订内容。</p>':stale}
      <small>${esc(displayDate(item.reviewed))}</small>
    </section>`:''}`;
}

function editor(q){
  const hint={
    judge:'请选择正确的判断。', translation:'保留完整译文，供答题后自评。',
    multiple:'填写多个选项字母，如 A,C。', fill:'多空用英文分号隔开，同一空的不同答案用 | 隔开。',
    word_bank:'依次填入各空的选项字母，如 C;A;D。'
  }[q.qtype] || '填写选项字母，如 B。';
  const answer=q.qtype==='judge'?select('fix-answer',[['对','正确'],['错','错误']],q.answer):
    textArea('answer',q.answer,'请填写正确答案',q.qtype==='translation'?5:2,24000);
  return `<div class="fix-line fix-section"><h3>修订题目</h3><span>${esc(types[q.qtype] || q.qtype)}</span></div>
    ${q.passage?`<details class="fix-passage"><summary>查看共用材料</summary><p dir="auto">${esc(q.passage)}</p></details>`:''}
    ${field('题干',textArea('stem',q.stem,'请填写题干',4,64000))}
    ${q.options.map((o,i)=>field('选项 '+o.key,textArea('option-'+i,o.text,'请填写选项内容',o.text.length>50?3:1,16000))).join('')}
    ${field(q.qtype==='translation'?'参考译文':'正确答案',answer,hint)}
    ${field('解析',textArea('explanation',q.explanation,'可补充解题过程或依据。',4,48000))}`;
}

// 只上传编辑过的字段，原题其他内容、题型和共用材料留在服务器。
function edits(ctx,item){
  const q=item.question, diff=[], patch={};
  function collect(key,title,before,required=true){
    const after=valueOf(ctx,key);
    if(required&&!after){
      $('#fix-'+key,ctx.el).focus();
      throw Error('请填写'+title+'。');
    }
    if(String(before).replace(/\r\n?/g,'\n').trim()!==after){
      diff.push(`<div class="fix-change"><strong>${esc(title)}</strong>
        <div><small>原值</small><p dir="auto">${esc(before || '未填写')}</p></div>
        <div><small>修订为</small><p dir="auto">${esc(after || '清空')}</p></div></div>`);
      if(!key.startsWith('option-'))patch[key]=after;
    }
    return after;
  }
  collect('stem','题干',q.stem);
  const count=diff.length;
  const options=q.options.map((o,i)=>({key:o.key,text:collect('option-'+i,'选项 '+o.key,o.text)}));
  if(count!==diff.length)patch.options=options;
  collect('answer','答案',q.answer);
  collect('explanation','解析',q.explanation,false);
  if(!diff.length)throw Error('请先修正题目内容，再发布新版本。');
  return {patch,diff};
}

async function confirmChanges(ctx,item,reason){
  const {patch,diff}=edits(ctx,item);
  const check=sheet('核对修订',`<p class="fix-help">${esc(item.name)} · 第 ${number(item.position+1)} 题</p>
    ${diff.join('')}
    ${reason?`<div class="fix-note"><strong>给提交人的回复</strong><p dir="auto">${esc(reason)}</p></div>`:''}
    <p class="fix-warning">发布后，广场将提供新版。本题的其他待审反馈会失效，其他题目的反馈继续保留。</p>`,
    {cls:'correction-sheet',footer:btn('dismiss','继续编辑','','subtle')+btn('confirm','批准并发布')});
  if(await check.done)return {action:'approve',id:item.id,reason,...patch};
}

async function detail(parent,id,review){
  let item;
  const ctx=panel(review?'审核纠错':'纠错详情',async key=>{
    if(key==='retry')return load();
    if(!review||!item.question)return;
    const reason=valueOf(ctx,'reason');
    let payload;
    if(key==='reject'){
      if(!reason){
        $('#fix-reason',ctx.el).focus();
        return toast('请先填写不采纳的原因。','error');
      }
      if(await ask('不采纳这条纠错？','提交人将看到这条回复。\n'+reason,'不采纳',true))
        payload={action:'reject',id,reason};
    }else if(key==='approve'){
      payload=await confirmChanges(ctx,item,reason);
    }
    if(!payload)return;
    return send(ctx,payload,result=>{
      if(parent.current())parent.reloadFixes();
      if(result.status==='approved'){
        window.dispatchEvent(new CustomEvent('tsbankrevision',{detail:{remote_id:result.remote_id,revision:result.revision}}));
        toast('已发布修订版本 '+number(result.revision));
      }else toast('已回复提交人。');
    });
  });
  async function load(){
    body(ctx).innerHTML=loading('正在读取详情');
    try{
      item=await ctx.request({action:'detail',id});
      if(!ctx.current())return;
      const canEdit=review&&item.status==='pending'&&item.question;
      body(ctx).innerHTML=feedback(item)+(canEdit?`
        ${field('给提交人的回复',textArea('reason','','不采纳时请说明原因，批准时可选填。',3,500))}
        ${editor(item.question)}`:'');
      if(canEdit){
        ctx.el.insertAdjacentHTML('beforeend',`<div class="sheet-foot">
          ${button('reject','不采纳','subtle')+button('approve','核对修订','primary','check')}
        </div>`);
      }
    }catch(error){
      if(ctx.current()&&review&&[403,404].includes(error.status)){
        dismiss();
        parent.reloadFixes(error.status===403);
        toast('这条反馈已不可查看，列表已刷新。','error');
      }else loadError(ctx,error);
    }
  }
  return load();
}
