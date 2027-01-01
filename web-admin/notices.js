// 公告全文只显示纯文本。所有可见时间统一为北京时间，避免站主设备时区改变排期。
const types={general:'通知',exam:'考试提醒',maintenance:'服务维护',version:'版本动态'};
const states={live:'展示中',scheduled:'已定时',draft:'草稿',withdrawn:'已撤回',expired:'已到期',archived:'已归档'};
const format=t=>new Date((Number(t)+28800)*1000).toISOString().slice(0,16);
const seconds=value=>Math.floor(Date.parse(value+':00+08:00')/1000);
const link=new URL('../notices/',location.href).href;
export function createNotices(ctx){
  const {api,esc,icon,when,toast,confirm,copy,num,empty,refresh}=ctx;
  let page=1,filter='',query='',data,active=null,stage=null,dirty=false,working=false,clockOffset=0,view,seq=0;
  const now=()=>Math.floor(Date.now()/1000)+clockOffset;
  const btn=(act,title,cls='plain',ic='',extra='')=>`<button type="button" class="btn ${cls}" data-n-action="${act}" ${extra}>${ic?icon(ic,17):''}${esc(title)}</button>`;
  const chip=(status,title=states[status])=>`<span class="nc-label ${status}">${esc(title)}</span>`;
  const options=(values,which)=>Object.entries(values).map(([v,k])=>`<option value="${v}" ${which===v?'selected':''}>${k}</option>`).join('');
  const canLeave=()=>!working&&(!dirty||window.confirm('当前还有未保存的公告内容，确定放弃修改？'));
  const beforeLeave=e=>{if(dirty||working){e.preventDefault();e.returnValue=''}};
  const load=()=>api('notices',{page,filter,query});
  function heading(){
    return `<div class="nc-title"><div><h2>站内公告</h2><p>在 App 和公开公告页同步展示，时间均为北京时间。</p></div>
      <div class="nc-actions"><a class="btn soft" href="${esc(link)}" target="_blank" rel="noopener noreferrer">查看公告页 ${icon('right',16)}</a>${btn('new','新建公告','primary','plus')}</div></div>`;
  }
  function preview(m,full=false){
    return `<article class="nc-preview"><div class="nc-meta">${chip(m.kind,types[m.kind])}${m.pinned?'<b>置顶</b>':''}</div>
      <h3>${esc(m.title||'公告标题')}</h3><p>${esc(m.body||'公告正文会在这里显示。')}</p>
      <small>${m.starts?when(m.starts):'发布后立即展示'} 至 ${m.ends?when(m.ends):'待设置'}</small>
      ${full?`<small>公告 #${m.id} · 修订 ${m.revision}</small>`:''}</article>`;
  }
  function card(m){
    const live=['live','scheduled'].includes(m.status);
    return `<article class="nc-item" data-n-id="${m.id}">
      <div class="nc-info"><div class="nc-meta">${chip(m.status)}<span>${types[m.kind]}</span>${m.pinned?'<b>置顶</b>':''}
      <span class="nc-time">${m.status==='draft'?'修改于 '+when(m.updated):m.status==='scheduled'?'开始于 '+when(m.starts):'截止 '+when(m.ends)}</span></div>
      <button type="button" class="nc-item-title" data-n-action="view">${esc(m.title)}</button><p>${esc(m.body)}</p></div>
      <div class="nc-actions">
        ${m.status==='draft'?btn('edit','编辑')+btn('publish','发布','soft'):''}
        ${live?(m.status==='live'?btn('share','复制链接'):'')+btn('withdraw',m.status==='live'?'撤回':'取消定时','danger'):''}
        ${['archived','withdrawn','expired'].includes(m.status)?btn('restore','恢复草稿','soft'):''}
        ${!live&&m.status!=='archived'?btn('archive','归档'):''}
        ${btn('view','详情')}</div></article>`;
  }
  function render(d){
    data=d;clockOffset=d.server_time-Math.floor(Date.now()/1000);
    page=d.page;
    return `<div class="nc-page"><section class="card nc-head">${heading()}
      <div class="nc-totals">${[['live',d.live],['scheduled',d.scheduled],['draft',d.drafts]].map(([k,v])=>`<button data-n-action="scope" data-n-scope="${k}" aria-pressed="${filter===k}">${states[k]}<strong>${num(v)}</strong></button>`).join('')}</div>
      </section><section class="card nc-browser">
      <form class="nc-search" role="search"><label>${icon('search',18)}<input type="search" name="q" placeholder="搜索标题或正文" aria-label="搜索公告" maxlength="80" value="${esc(query)}"></label>
      <select name="status" aria-label="公告状态">${options({'':'未归档',...states},filter)}</select>
      <button type="submit" class="btn soft">查询</button></form>
      ${d.items.length?d.items.map(card).join(''):empty('notices',query||filter?'暂无符合条件的公告':'暂时没有公告',query||filter?'可换个关键词或状态再试。':'新建草稿，预览后选择立即或定时发布。')}
      ${d.pages>1?`<div class="nc-pager">${btn('prev','上一页','plain','',page<=1?'disabled':'')}<span>${page} / ${d.pages}</span>${btn('next','下一页','plain','',page>=d.pages?'disabled':'')}</div>`:''}
      </section></div>`;
  }
  function editor(m){
    const isTimed=m.starts>now();
    return `<section class="card nc-editor"><div class="nc-title"><h2>${m.id?'编辑草稿':'新建公告'}</h2>${btn('back','返回列表','plain','left')}</div>
      <div class="nc-split">
      <form id="nc-form" autocomplete="off">
       <div class="nc-pair"><label>分类<select class="control" name="kind">${options(types,m.kind)}</select></label>
        <label class="nc-pin"><input name="pinned" type="checkbox" ${m.pinned?'checked':''}>置顶显示</label></div>
       <label>标题<input class="control" name="title" type="text" required maxlength="60" placeholder="例如，大学英语分章练习已更新" value="${esc(m.title)}"></label>
       <label>正文<textarea class="control" name="body" required maxlength="2000" rows="7" placeholder="请填写需要公开的内容，不要包含个人信息或邀请码。">${esc(m.body)}</textarea><small id="nc-len"></small></label>
       <div class="nc-pair"><label>展示方式<select class="control" name="mode"><option value="now">立即展示</option><option value="later" ${isTimed?'selected':''}>定时发布</option></select></label>
       <label>到期时间<input class="control" type="datetime-local" name="ends" required value="${format(m.ends)}"></label></div>
       <label id="nc-start" ${isTimed?'':'hidden'}>开始时间<input class="control" type="datetime-local" name="starts" value="${format(m.starts||now()+3600)}"></label>
       <p class="nc-tip">时间按北京时间计算。保存草稿后才可发布，发布前将核对内容和站主密码。</p>
       <div class="input-error" role="alert"></div>
       <div class="nc-actions">${btn('back','取消')}<button type="submit" class="btn primary">保存草稿</button></div>
      </form>
      <aside class="nc-sample"><strong>实时预览</strong><div id="nc-preview"></div><p class="nc-tip">所有人都可打开公开公告页。App 前台联网时会同步，用户可以自行关闭提醒。</p></aside>
      </div></section>`;
  }
  function formData(){
    const f=new FormData(view.querySelector('#nc-form'));
    return {id:active.id,revision:active.revision,title:f.get('title').trim(),body:f.get('body').trim(),kind:f.get('kind'),
       pinned:f.has('pinned'),starts:f.get('mode')==='later'?seconds(f.get('starts')):0,ends:seconds(f.get('ends'))};
  }
  function updatePreview(){
    const input=formData(),timed=view.querySelector('[name=mode]').value==='later';
    view.querySelector('#nc-start').hidden=!timed;
    view.querySelector('[name=starts]').required=timed;
    view.querySelector('#nc-preview').innerHTML=preview(input);
    view.querySelector('#nc-len').textContent=input.body.length+' / 2000';
  }
  function bind(d){
    data=d;active=null;dirty=false;stage='list';view=document.querySelector('#view .nc-page');
    window.addEventListener('beforeunload',beforeLeave);
    view.onclick=async e=>{
      const b=e.target.closest('[data-n-action]');if(!b||b.disabled||working)return;
      const act=b.dataset.nAction;
      const m=d.items.find(row=>row.id===Number(b.closest('[data-n-id]')?.dataset.nId));
      try{
        if(act==='new'||act==='edit'){
          active=m||{id:0,revision:0,title:'',body:'',kind:'general',pinned:false,starts:0,ends:now()+7*86400};
          stage='edit';dirty=false;
          view.innerHTML=editor(active);window.scrollTo(0,0);
          const form=view.querySelector('#nc-form');
          updatePreview();form.oninput=()=>{dirty=true;updatePreview()};
          form.onsubmit=async ev=>{
            ev.preventDefault();if(working)return;
            const msg=form.querySelector('.input-error'),input=formData();
            if(!input.title||!input.body){msg.textContent='请输入标题和正文。';return}
            if(!(input.ends>Math.max(input.starts,now()))){msg.textContent='截止时间需要晚于开始时间和当前时间。';return}
            if(form.elements.mode.value==='later'&&!(input.starts>now())){msg.textContent='定时发布需要选择一个未来的时间。';return}
            msg.textContent='';working=true;
            const submit=form.querySelector('[type=submit]');submit.disabled=true;submit.classList.add('busy');
            try{
              await api('notice-save',input);
              dirty=false;filter='draft';query='';page=1;toast('已保存草稿');await refresh();
              window.scrollTo(0,0);
            }catch(err){if(form.isConnected)msg.textContent=err.message}
            finally{working=false;submit.disabled=false;submit.classList.remove('busy')}
          };
          return;
        }
        if(act==='back'){if(canLeave()){dirty=false;view.outerHTML=render(d);bind(d)}return}
        if(act==='scope'){filter=b.dataset.nScope===filter?'':b.dataset.nScope;page=1;query='';await refresh();return}
        if(act==='prev'||act==='next'){page=Math.min(d.pages,Math.max(1,page+(act==='prev'?-1:1)));await refresh();window.scrollTo(0,0);return}
        if(!m)return;
        if(act==='share'){await copy(link+'#n'+m.id);return}
        if(act==='view'){
          const ok=await confirm({title:states[m.status]+' · 公告详情',desc:'时间按北京时间显示。',preview:preview(m,true),submit:'复制为草稿'});
          if(ok!==null){
            const {title,body,kind,pinned}=m;
            await api('notice-save',{title,body,kind,pinned,starts:0,ends:now()+7*86400});
            filter='draft';query='';page=1;toast('已复制为新草稿');await refresh();
          }
          return;
        }
        const config={
          publish:[m.starts>now()?'确认定时发布？':'确认立即发布？','内容将在公告页和 App 公开展示。请确认不包含隐私、密码和邀请码。','确认发布'],
          withdraw:['撤回这条公告？','联网后公告将停止展示。已读消息或系统已显示的通知无法收回。','撤回'],
          archive:['将公告归档？','稍后仍能在“已归档”列表中恢复。','归档'],
          restore:['恢复为草稿？','恢复后可编辑，需重新确认才会对外发布。','恢复草稿']
        }[act];
        if(!config)return;
        if(act==='publish'&&m.ends<=now()){toast('已超过截止时间，请先编辑草稿。',true);return}
        const sensitive=act==='publish'||act==='withdraw';
        working=true;
        try{
          const ok=await confirm({title:config[0],desc:config[1],submit:config[2],preview:preview(m),password:sensitive,danger:act==='withdraw',
              run:password=>api('notice-'+act,{id:m.id,revision:m.revision,...(sensitive?{password}:{})})});
          if(ok===null)return;
          toast(ok.status==='scheduled'?'已安排定时发布':'公告状态已更新');
          page=1;filter=ok.status;query='';await refresh();
        }finally{working=false}
      }catch(err){if(view?.isConnected)toast(err.message,true)}
    };
    const form=view.querySelector('form.nc-search');
    form.onsubmit=e=>{e.preventDefault();query=form.elements.q.value.trim();filter=form.elements.status.value;page=1;void refresh()};
    form.elements.status.onchange=()=>form.requestSubmit();
    form.elements.q.oninput=e=>{if(!e.target.value&&query&&!e.isComposing)form.requestSubmit()};
  }
  return {load,render,bind,canLeave,dispose(){
    window.removeEventListener('beforeunload',beforeLeave);seq++;view=null;data=null;active=null;dirty=false;stage=null;
  }};
}
