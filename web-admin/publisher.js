export function createPublisher(ctx){
  const {api,esc,icon,when,num,bytes,sym,confirm,refresh,toast}=ctx;
  const CHUNK=1024*1024;
  const names={android:'Android 安装包',proof:'Android 发布凭证'};
  const ext={android:'.apk',proof:'.tssproof'};
  const labels={publish:'全量发布',stage:'开始灰度',adjust:'调整灰度',pause:'暂停灰度',withdraw:'结束灰度',policy:'修改更新策略',offline:'服务端发布'};
  const files=['android'];
  const ranges=[5,10,25,50,75,100];
  const rangeLabel=n=>n===100?'全量发布':`灰度 ${n}%`;
  const percentOptions=skip=>ranges.filter(x=>x!==skip).map(x=>`<option value="${x}">${rangeLabel(x)}</option>`).join('');
  const line=(label,text)=>`<div class="pub-line"><span>${esc(label)}</span><strong>${esc(text)}</strong></div>`;
  const help=(text,warning=false)=>`<p class="pub-help${warning?' pub-alert':''}">${esc(text)}</p>`;
  const action=(key,label,cls='primary',attrs='')=>`<button type="button" class="btn ${cls}" data-pub="${key}" ${attrs}>${esc(label)}</button>`;
  const policyText=v=>v.min_code===v.code?'强制更新':v.min_code?`可选更新 · 最低编号 ${num(v.min_code)}`:'可选更新';
  const strategy=(v,current)=>v.force?'全量时强制更新':current.min_code?`全量时可选 · 最低编号 ${current.min_code}`:'全量时可选更新';
  const error=()=>'<p class="pub-error" role="alert" data-pub-error hidden></p>';
  const notes=(values,editing=false)=>`<label class="pub-notes field"><span>更新说明<small>每行一条，最多 12 条</small></span><textarea required class="control" name="notes" rows="${editing?5:4}" maxlength="4800" placeholder="例如，修复部分试卷材料识别不完整的问题。">${esc((values||[]).join('\n'))}</textarea></label>`;
  const receipt=v=>`<div class="pub-artifacts">${files.map(k=>`<div>${sym('check','green')}<div><strong>${names[k]}</strong><span>${bytes(v[k].bytes)}</span>
      <details><summary>查看 SHA-256</summary><code>${esc(v[k].sha256)}</code></details></div></div>`).join('')}</div>`;
  let active=null;
  function header(d){
    const c=d.current;
    return `<section class="card pub-head">
      <div class="pub-current"><img src="./orbit.webp" alt="" width="66" height="66">
        <div><span class="pub-key">当前正式版</span><h2>题刷刷 v${esc(c.version)}</h2>
        <p>编号 ${num(c.code)}<i></i>${esc(c.published)} 发布</p></div></div>
      <div class="pub-current-meta"><span class="pub-state">${icon('check',16)}${esc(policyText(c))}</span>
        <a href="#/release">查看下载与校验值${icon('right',14)}</a></div>
      ${d.available&&!d.rollout&&!d.draft?action('edit','修改更新策略','soft'):''}</section>`;
  }
  function policy(d){
    const c=d.current;
    const options=[...new Set([c.code,c.min_code||0,0])].map(n=>
      `<option value="${n}" ${n===(c.min_code||0)?'selected':''}>${n===c.code?'强制更新至当前版本':n?`保留最低版本编号 ${n}`:'解除全部强制更新'}</option>`).join('');
    return `<section class="card pub-policy" hidden>
      <form class="pub-policy-form"><div class="pub-heading">${sym('shield','blue')}
        <div><h3>调整 v${esc(c.version)} 的更新策略</h3>${help('会同步修改正式清单，安装包内容与版本编号保持不变。')}</div></div>
        ${notes(c.notes,true)}
        <label class="field"><span>最低版本要求</span><select name="minimum" class="control">${options}</select></label>
        ${help('仅调整 Android 2.0 及以上版本的更新策略。旧通道已要求升级至 2.0.0，电脑版停止服务。',true)}
        ${error()}<div class="pub-actions">${action('cancel-policy','取消','plain')}<button class="btn primary" type="submit">核对修改</button></div>
      </form></section>`;
  }
  function history(d){
    return `<aside class="pub-side">
      <section class="card pub-guide">
        <div class="pub-heading">${sym('shield','green')}<h3>发布前核对</h3></div>
        <ol><li>在构建电脑打开“生成发布凭证”，选择签名后的 APK。</li>
          <li>选中 APK 和生成的 .tssproof 文件。请将私钥留在构建电脑。</li>
          <li>预检通过后核对版本、更新说明与发布范围，再验证站主密码。</li></ol>
        <details><summary>灰度规则</summary>${help('按本次版本与网络出口稳定分组。同一出口的设备可能一起入选，切换网络后分组可能变化。比例是目标范围，不代表实际用户占比。')}
          ${help('灰度期间只推荐升级，不提高正式版原有的最低要求。旧客户端仍按原要求检查更新。已获下载地址的用户仍可直接下载安装包。')}</details>
      </section>
      <section class="card pub-history"><div class="pub-heading">${sym('clock','purple')}<h3>发布记录</h3></div>
        ${d.history?.length?`<div class="pub-events">${d.history.slice(0,12).map(e=>`<div><span><strong>v${esc(e.version)}</strong><small>${when(e.at)}</small></span>
          <span>${esc(labels[e.action]||'发布操作')}${e.percent>0&&e.percent<100?` ${num(e.percent)}%`:''}</span></div>`).join('')}</div>`:
          help('发布助手启用后的操作会显示在这里。')}</section></aside>`;
  }
  function fileArea(draft){
    const ids=draft?files:['proof',...files];
    return `<div class="pub-drops">
      ${ids.map(k=>{
        const done=draft&&draft.uploaded[k]===draft[k].bytes;
        const partial=draft&&draft.uploaded[k]>0&&!done;
        return `<label class="pub-file${done?' is-ready':''}" data-file="${k}">
          <input type="file" name="${k}" accept="${ext[k]}" aria-label="${names[k]}" ${done?'disabled':''}>
          ${sym(done?'check':k==='proof'?'shield':k==='android'?'device':'release',done?'green':k==='proof'?'purple':'blue')}
          <span><strong>${names[k]}</strong><small>${done?'已上传 · '+bytes(draft[k].bytes):partial?`已上传 ${bytes(draft.uploaded[k])}，重选原文件续传`:'选择 '+ext[k]+' 文件'}</small></span>
          ${icon(done?'check':'plus',17)}</label>`;
      }).join('')}
    </div>`;
  }
  function upload(d){
    const v=d.draft,ready=v?.seal,done=v&&files.every(k=>v.uploaded[k]===v[k].bytes);
    const head=`<div class="pub-heading">${sym(ready?'check':'plus',ready?'green':'blue')}
      <div><h3>${ready?'安装包已通过预检':v?'继续上次上传':'新建发布'}</h3>
      ${help(ready?'已核对版本、包名、Android 证书和发布签名。':v?'仅需重选尚未传完的原文件。':'支持一次拖入两份文件，安装包上限 300 MB。')}</div></div>`;
    const summary=v?`<div class="pub-summary">
      ${line('准备发布',`v${v.version} · 编号 ${v.code}`)}${line('更新策略',strategy(v,d.current))}
      ${ready?line('预检时间',when(v.checked)):''}</div>`:'';
    const discard=v?action('discard','丢弃草稿','plain pub-danger'):'';
    if(v&&v.current_tag!==d.current_tag)return `<section class="card pub-compose">${head}${summary}
      ${help('线上版本已经变化，请丢弃过期草稿后重新预检。',true)}${error()}<div class="pub-actions">${discard}</div></section>`;
    return `<section class="card pub-compose">${head}${summary}
      ${ready?`<div class="pub-ready">${receipt(v)}
        <h4>更新说明</h4><ol class="pub-points">${v.notes.map(x=>`<li>${esc(x)}</li>`).join('')}</ol>
        <label class="field"><span>发布范围</span><select class="control" name="coverage">${percentOptions(0)}</select></label>
        <p class="pub-help" data-range-hint></p>
        ${error()}<div class="pub-actions">${discard}${action('edit-draft','修改说明','plain')}${action('apply','核对发布')}</div></div>`:''}
      <form class="pub-upload" ${ready?'hidden':''}>
        ${done?'':fileArea(v)}
        <div class="pub-selected" aria-live="polite" hidden></div>
        ${notes(v?.notes)}
        <label class="field"><span>全量发布后的更新策略</span><select class="control" name="force">
          <option value="yes" ${v?.force===false?'':'selected'}>强制更新到新版本</option>
          <option value="no" ${v?.force===false?'selected':''}>推荐更新${d.current.min_code?`，保留最低编号 ${num(d.current.min_code)}`:''}</option></select>
        </label>
        ${help('灰度阶段保留当前最低要求。只有全量发布时，新策略才生效。')}
        <div class="pub-progress" role="status" hidden><div><strong>正在准备</strong><span></span></div><progress max="100" value="0"></progress></div>
        ${error()}<div class="pub-actions">${ready?action('back','返回','plain'):discard}<button type="submit" class="btn primary">${done?'重新预检':v?'继续上传并预检':'上传并预检'}</button></div>
      </form></section>`;
  }
  function rollout(d){
    const r=d.rollout,v=r.release;
    return `<section class="card pub-compose"><div class="pub-heading">${sym('trending','blue')}<div>
      <h3>v${esc(v.version)} ${r.percent?'正在灰度发布':'已暂停灰度'}</h3>${help('于 '+when(r.created)+' 开始')}</div></div>
      <div class="pub-stage"><b>${num(r.percent)}%</b><span>目标网络分组</span><progress max="100" value="${num(r.percent)}"></progress></div>
      <div class="pub-summary">${line('版本编码',num(v.code))}${line('灰度期间','仅推荐更新')}${line('全量后',policyText(v))}</div>
      ${receipt(v)}<h4>更新说明</h4><ol class="pub-points">${v.notes.map(x=>`<li>${esc(x)}</li>`).join('')}</ol>
      <label class="field"><span>${r.percent?'调整发布范围':'恢复发布'}</span><select class="control" name="coverage">${percentOptions(r.percent)}</select></label>
      <p class="pub-help" data-range-hint></p>${error()}
      <div class="pub-actions">${action('withdraw','结束灰度','plain pub-danger')}${r.percent?action('pause','暂停','plain'):''}${action('advance','核对调整')}</div></section>`;
  }
  function render(d){
    return `<div class="pub-page">${header(d)}
      ${!d.available?`<div class="card pub-offline">${sym('alert','orange')}<div><h3>发布助手暂不可用</h3>${help('线上版本仍可查看。请检查发布助手服务或稍后刷新。')}</div></div>`:
        `${!d.rollout&&!d.draft?policy(d):''}<div class="pub-grid">${d.rollout?rollout(d):upload(d)}${history(d)}</div>`}</div>`;
  }
  function readNotes(field){
    const lines=field.value.split(/\r?\n/).map(s=>s.trim()).filter(Boolean);
    if(!lines.length||lines.length>12||lines.some(x=>[...x].length>180||/[\u0000-\u001f]/.test(x)))
      throw new Error('请填写 1 至 12 条更新说明，每条不超过 180 个字符。');
    return lines;
  }
  async function proofFile(file){
    if(!file||file.size>4096)throw new Error('请选择构建电脑生成的 .tssproof 凭证。');
    let p;
    try{p=JSON.parse(await file.text())}catch{throw new Error('请核对发布凭证的格式。')}
    if(p?.format!=='tishuashua-android-v2'||!Number.isInteger(p.code)||p.code<16||!/^\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(p.version)||
        !files.every(k=>Number.isInteger(p[k]?.bytes)&&p[k].bytes>0&&p[k].bytes<=300*CHUNK&&/^[0-9a-f]{64}$/.test(p[k].sha256)))
      throw new Error('凭证格式有误。请从构建电脑重新生成。');
    return p;
  }
  function asBase64(blob){
    return new Promise((resolve,reject)=>{
      const reader=new FileReader();
      reader.onload=()=>resolve(String(reader.result).split(',')[1]);
      reader.onerror=()=>reject(new Error('无法读取文件，请重选后再试。'));
      reader.readAsDataURL(blob);
    });
  }
  function dispose(){
    active?.abort();
    active=null;
  }
  function bind(d){
    dispose();
    const root=document.querySelector('#view .pub-page');
    if(!root||!d.available)return;
    const guard=active=new AbortController();
    const on=(el,type,fn)=>el?.addEventListener(type,fn,{signal:guard.signal});
    const alive=()=>!guard.signal.aborted&&root.isConnected;
    const check=()=>{if(!alive())throw new Error('已离开发布中心。')};
    const find=q=>root.querySelector(q);
    const compose=find('.pub-compose');
    const uploadForm=find('.pub-upload');
    const policyForm=find('.pub-policy-form');
    const dashboard=find('.pub-ready');
    const coverage=find('[name=coverage]');
    const picked={};
    let busy=false,attempted=false;
    const clearErrors=()=>{for(const el of root.querySelectorAll('[data-pub-error]')){el.hidden=true;el.textContent=''}};
    function fail(e,box){
      if(!alive())return;
      const out=box?.querySelector('[data-pub-error]');
      if(out){out.textContent=e.message||'操作未完成，请刷新确认。';out.hidden=false;out.scrollIntoView({block:'nearest'})}
      else toast(e.message,true);
    }
    const run=async (scope,fn)=>{
      if(busy||!alive())return;
      clearErrors();busy=true;root.setAttribute('aria-busy','true');
      const group=[...root.querySelectorAll('button:not(:disabled),input:not(:disabled),select:not(:disabled),textarea:not(:disabled)')];
      group.forEach(x=>x.disabled=true);
      try{await fn()}catch(e){fail(e,scope)}
      finally{busy=false;group.forEach(x=>x.disabled=false);root.removeAttribute('aria-busy')}
    };
    const complete=async msg=>{
      if(!alive())return;
      toast(msg);await refresh();
    };
    async function deposit(list){
      const accepted={};
      for(const f of list){
        const id=Object.keys(ext).find(k=>f.name.toLowerCase().endsWith(ext[k])&&find(`[data-file="${k}"] input:not(:disabled)`));
        if(!id)throw new Error('请选择页面需要的 APK 或 .tssproof 文件。');
        if(accepted[id])throw new Error('每种格式只能选择一份文件。');
        if(!f.size||f.size>(id==='proof'?4096:300*CHUNK))throw new Error(names[id]+'大小超出范围。');
        accepted[id]=f;
      }
      const proof=accepted.proof?await proofFile(accepted.proof):null;
      if(!alive()||busy)return;
      for(const [key,file] of Object.entries(accepted)){
        picked[key]=file;
        const tile=find(`[data-file="${key}"]`);
        tile.classList.add('is-ready');
        tile.querySelector('small').textContent=file.name+' · '+bytes(file.size);
      }
      if(proof){
        const tag=find('.pub-selected');
        tag.hidden=false;tag.textContent=`已识别 v${proof.version}，版本编号 ${proof.code}。上传前将核对Android 安装包。`;
      }
      clearErrors();
    }
    for(const el of root.querySelectorAll('[data-file] input')){
      on(el,'change',()=>{
        const chosen=[...el.files];
        el.value='';
        if(chosen.length)void deposit(chosen).catch(e=>fail(e,uploadForm));
      });
    }
    if(find('.pub-drops')){
      on(compose,'dragover',e=>{e.preventDefault();compose.classList.add('has-drop')});
      on(compose,'dragleave',()=>compose.classList.remove('has-drop'));
      on(compose,'drop',e=>{
        e.preventDefault();compose.classList.remove('has-drop');
        if(!busy)void deposit([...e.dataTransfer.files]).catch(err=>fail(err,uploadForm));
      });
    }
    const progress=(msg,n)=>{
      const item=find('.pub-progress');item.hidden=false;
      item.querySelector('strong').textContent=msg;
      item.querySelector('span').textContent=n+'%';item.querySelector('progress').value=n;
    };
    on(uploadForm,'submit',e=>{
      e.preventDefault();
      void run(uploadForm,async()=>{
        const entries=readNotes(uploadForm.elements.notes);
        const force=uploadForm.elements.force.value==='yes';
        let pending=d.draft;
        if(attempted){
          const latest=await api('publisher');
          check();pending=latest.draft;
          if(!pending||pending.seal||pending.current_tag!==d.current_tag){await refresh();return}
        }
        const source=pending||await proofFile(picked.proof);
        check();
        if(!pending&&source.code<=d.current.code)throw new Error('新版本编码必须高于当前正式版。');
        for(const k of files){
          if(pending&&pending.uploaded[k]===source[k].bytes)continue;
          const f=picked[k];
          if(!f)throw new Error('请选择'+names[k]+'。');
          if(f.size!==source[k].bytes)throw new Error(names[k]+'大小与凭证不一致。');
          if(f.size<=64*CHUNK&&globalThis.crypto?.subtle){
            const raw=await crypto.subtle.digest('SHA-256',await f.arrayBuffer());check();
            const sha=Array.from(new Uint8Array(raw),b=>b.toString(16).padStart(2,'0')).join('');
            if(sha!==source[k].sha256)throw new Error(names[k]+'与凭证不一致，请重选原始文件。');
          }
        }
        progress('正在核对凭证',0);attempted=true;
        if(!pending)pending=await api('publisher-start',{current_tag:d.current_tag,proof:source,notes:entries,force});
        check();
        const total=files.reduce((n,k)=>n+pending[k].bytes,0);
        let sent=files.reduce((n,k)=>n+pending.uploaded[k],0);
        for(const k of files){
          for(let offset=pending.uploaded[k];offset<pending[k].bytes;){
            check();progress('正在上传'+names[k],Math.floor(100*sent/total));
            const data=await asBase64(picked[k].slice(offset,offset+CHUNK));
            check();
            const reply=await api('publisher-chunk',{id:pending.id,platform:k,offset,data});
            check();
            if(reply.uploaded<=offset||reply.uploaded>pending[k].bytes)throw new Error('上传进度异常，请刷新后继续。');
            sent+=reply.uploaded-offset;offset=reply.uploaded;
          }
        }
        progress('正在校验签名和版本',100);
        await api('publisher-check',{id:pending.id,notes:entries,force});
        await complete('预检通过，请核对发布范围。');
      }).finally(()=>{const node=find('.pub-progress');if(node)node.hidden=true});
    });
    on(policyForm,'submit',e=>{
      e.preventDefault();
      void run(policyForm,async()=>{
        const lines=readNotes(policyForm.elements.notes);
        const minimum=Number(policyForm.elements.minimum.value);
        const ok=await confirm({title:'确认修改正式版？',desc:minimum?`即时生效。Android 2.0 通道内低于编号 ${minimum} 的版本需要升级。`:'将解除 Android 2.0 通道的强制升级限制，旧通道保持不变。',
          password:true,danger:minimum!==d.current.min_code,submit:'保存策略',
          preview:`<ol class="pub-points">${lines.map(x=>`<li>${esc(x)}</li>`).join('')}</ol>`,
          run:password=>api('publisher-policy',{current_tag:d.current_tag,minimum,notes:lines,password})});
        if(ok!==null)await complete('已更新正式版发布策略。');
      });
    });
    function updateRange(){
      if(!coverage)return;
      const n=Number(coverage.value),v=d.rollout?.release||d.draft;
      const force=d.rollout?v.min_code===v.code:v.force;
      find('[data-range-hint]').textContent=n===100?
        `将向 Android 2.0 及以上版本提供新版。${force?'低于本版本的用户需升级。':'保留现有最低版本要求。'}`:
        `向约 ${n}% 的网络分组推荐新版。全量前不提高最低要求。`;
    }
    on(coverage,'change',updateRange);updateRange();
    on(root,'click',e=>{
      const el=e.target.closest('[data-pub]');
      if(!el||busy)return;
      const key=el.dataset.pub;
      clearErrors();
      if(key==='edit'||key==='cancel-policy'){
        const card=find('.pub-policy');card.hidden=key!=='edit';
        if(!card.hidden){card.scrollIntoView({block:'nearest'});policyForm.elements.notes.focus({preventScroll:true})}
        return;
      }
      if(key==='edit-draft'||key==='back'){
        uploadForm.hidden=key==='back';dashboard.hidden=!uploadForm.hidden;
        if(!uploadForm.hidden)uploadForm.elements.notes.focus();
        return;
      }
      void run(compose,async()=>{
        if(key==='discard'){
          const ok=await confirm({title:'丢弃发布草稿？',desc:'将清除暂存的Android 文件。当前正式版不受影响。',danger:true,submit:'丢弃',
            run:()=>api('publisher-discard',{id:d.draft.id})});
          if(ok!==null)await complete('已丢弃发布草稿。');
          return;
        }
        const v=d.rollout?.release||d.draft;
        const n=key==='withdraw'?-1:key==='pause'?0:Number(coverage.value);
        const label=n<0?'结束灰度':n===0?'暂停灰度':rangeLabel(n);
        const desc=n<0?'停止向客户端推荐此版本，已发布的安装文件与已安装的副本不会被删除。':
          n===0?'暂停向客户端推荐此版本。可以稍后恢复。':
          n===100?`将向 Android 2.0 及以上版本的用户提供 v${v.version}。${d.rollout?policyText(v):strategy(v,d.current)}。同一编号的安装文件不能被覆盖。`:
          `将向约 ${n}% 的网络分组推荐 v${v.version}，不提高现有最低版本要求。`;
        const ok=await confirm({title:`确认${label}？`,desc,password:true,danger:n<0||n===100,submit:label,
          preview:`<div class="pub-confirm">v${esc(v.version)} · 编号 ${num(v.code)}<br>Android ${bytes(v.android.bytes)}</div>`,
          run:password=>d.rollout?api('publisher-rollout',{tag:d.rollout.tag,percent:n,password}):
            api('publisher-apply',{id:v.id,seal:v.seal,percent:n,password})});
        if(ok!==null)await complete(label+'已生效。');
      });
    });
  }
  return {load:()=>api('publisher'),render,bind,dispose};
}
