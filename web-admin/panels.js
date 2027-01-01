// 侧栏与二次确认使用原生 dialog，避免弹窗背后的操作被误触发。
export function createPanels(tools){
  const {$,all,esc,icon,num,role,when,bytes,badge,sym,btn,ibtn,avatar,owner,state,api,toast,passwordField,pager,reportKind,empty,refresh,jump}=tools;
  const panel=$('#panel'),confirmBox=$('#confirm');
  let sequence=0,completion,active=null,writing=false;
  const mini=(title,value)=>`<div><small>${title}</small><strong>${esc(value)}</strong></div>`;
  const line=(k,v)=>`<div class="detail-line"><span>${k}</span><strong>${esc(v)}</strong></div>`;
  const txt=(title,content)=>`<div class="text-block"><small>${title}</small><p>${esc(content||'—')}</p></div>`;
  function finish(value){
    if(confirmBox.open)confirmBox.close();
    confirmBox.replaceChildren();completion?.(value);completion=null;
  }
  function closePanel(force=false){
    if(writing&&!force)return;
    sequence++;active=null;
    if(panel.open)panel.close();
    panel.replaceChildren();
  }
  function closeAll(){finish(null);writing=false;closePanel(true)}
  confirmBox.addEventListener('cancel',e=>{e.preventDefault();if(!writing)finish(null)});
  panel.addEventListener('cancel',e=>{e.preventDefault();closePanel()});
  for(const d of [panel,confirmBox]){
    d.addEventListener('click',e=>{
      if(e.target!==d||writing)return;
      const r=d.getBoundingClientRect();
      if(e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom){
        if(d===panel)closePanel();else finish(null);
      }
    });
  }
  function show(title,body,foot='',wide=false,compact=false){
    panel.className=(wide?'wide ':'')+(compact?'compact':'drawer');
    panel.innerHTML=`<div class="dialog-head"><h2 id="panel-title">${esc(title)}</h2>${ibtn('close-panel','close','关闭')}</div>
      <div class="dialog-scroll">${body}</div>${foot?`<div class="dialog-foot">${foot}</div>`:''}`;
    if(!panel.open)panel.showModal();
    $('.dialog-scroll',panel).scrollTop=0;
  }
  async function open(title,fetch,render,wide=false){
    const id=++sequence;
    active=null;
    show(title,'<div class="loading" role="status">正在加载…</div>','',wide);
    try{
      const data=await fetch();
      if(id!==sequence||!panel.open)return;
      render(data);
    }catch(e){
      if(id!==sequence||!panel.open)return;
      show(title,empty('alert','暂时无法查看',e.message),btn('close-panel','关闭'));
    }
  }
  function confirm({title,desc,submit='确定',danger=false,password=false,preview='',run}){
    if(confirmBox.open||writing)return Promise.resolve(null);
    confirmBox.innerHTML=`<form method="post" id="confirm-form">
      <div class="confirm-content">${sym(danger?'alert':'shield',danger?'red':'blue')}
        <h2 id="confirm-title">${esc(title)}</h2>
        <p>${esc(desc)}</p>${preview}
        ${password?passwordField('password','站主密码','请验证你的登录密码'):''}
        <div role="alert" class="input-error"></div>
      </div>
      <div class="dialog-foot">${btn('cancel-confirm','取消','','btn plain')}
        <button class="btn ${danger?'destructive':'primary'}" type="submit">${esc(submit)}</button>
      </div></form>`;
    confirmBox.showModal();
    if(password)$('input',confirmBox).focus();else $('[data-act=cancel-confirm]',confirmBox).focus();
    return new Promise(resolve=>{
      completion=resolve;
      $('#confirm-form').onsubmit=async e=>{
        e.preventDefault();
        if(writing)return;
        const form=e.currentTarget,field=$('input',form),error=$('.input-error',form);
        const button=$('[type=submit]',form);
        const proof=field?.value??'';
        if(field)field.value='';
        if(!run){finish(proof);return}
        writing=true;button.classList.add('busy');button.disabled=true;error.textContent='';
        try{
          const result=await run(proof);
          if(form.isConnected)finish(result);
        }catch(err){if(form.isConnected){error.textContent=err.message;field?.focus()}}
        finally{writing=false;button.disabled=false;button.classList.remove('busy')}
      };
    });
  }
  function issue(){
    closePanel();
    show('生成邀请码',`<form method="post" id="issue-form">
      <p class="hint">每个码只能成功注册一次。关闭结果页后，无法再次查看完整邀请码。</p>
      <label class="field"><span>生成数量</span><input class="control" name="count" type="number" inputmode="numeric" value="1" min="1" max="20" required></label>
      <div class="choices">${[1,5,10,20].map(x=>btn('amount',x+' 个','','option',`data-value="${x}" aria-pressed="${x===1}"`)).join('')}</div>
      <label class="field"><span>有效期</span><select class="control" name="hours">
        <option value="1">1 小时</option><option value="24" selected>24 小时</option><option value="72">3 天</option><option value="168">7 天</option>
      </select></label>
      <p class="meta">每批最多 20 个，每个账号最多保留 100 个待使用的邀请。</p>
      <div role="alert" class="input-error"></div></form>`,btn('close-panel','取消','','btn plain')+
      '<button class="btn primary" type="submit" form="issue-form">确认生成</button>',false,true);
    const form=$('#issue-form');
    form.elements.count.oninput=()=>all('[data-act=amount]',form).forEach(b=>b.setAttribute('aria-pressed',String(b.dataset.value===form.elements.count.value)));
    form.onsubmit=async e=>{
      e.preventDefault();if(writing)return;
      const button=$('[form=issue-form]',panel);
      writing=true;button.disabled=true;button.classList.add('busy');
      try{
        const data=await api('issue',{count:+form.elements.count.value,hours:+form.elements.hours.value});
        if(!form.isConnected)return;
        codes(data.items,false);void refresh();
      }catch(err){$('.input-error',form).textContent=err.message}
      finally{writing=false;button.disabled=false;button.classList.remove('busy')}
    };
  }
  function codes(items,reset){
    active={items};
    show(reset?'一次性重置码':'已生成 '+items.length+' 个邀请码',`<div class="notice">${icon('clock',18)}
      <span>${when(items[0].expires)} 前有效。请立即复制，关闭后无法再次查看。</span></div>
      ${reset?'<p class="hint">请单独交给对应成员。成员在本页登录框选择“使用重置码”，输入用户名和重置码，自行设置新密码。</p>':''}
      <div class="codes">${items.map((item,i)=>`<div>${reset?'':`<small>#${item.id}</small>`}<code>${esc(item.code)}</code>
        ${ibtn('copy-code','copy',reset?'复制重置码':'复制邀请码',`data-index="${i}"`)}</div>`).join('')}</div>`,
      btn('close-panel','完成','','btn plain')+btn('copy-all',reset?'复制重置码':items.length>1?'全部复制':'复制邀请码','copy','btn primary'),false,true);
  }
  function member(id){
    return open('成员详情',()=>api('member',{id}),m=>{
      active={m};const s=m.study,b=m.banks,i=m.invitations;
      const canManage=m.role!=='owner'&&m.id!==state.me.id;
      const change=(op,label,danger=false)=>btn('manage',label,'','option'+(danger?' danger':''),`data-op="${op}"`);
      const reset=m.reset_until?change('cancel-reset','撤销重置码',true):change('reset','生成重置码');
      const controls=canManage?`<div class="manage-actions">${m.blocked?change('unblock','恢复账号'):
        m.role==='admin'?change('demote','移除管理员',true):change('promote','指定管理员')+reset+change('block','停用账号',true)}</div>`:'';
      const devices=m.devices.map(d=>`<div class="device-row">${sym('device','blue')}<div><strong>${d.web?'网页后台':esc(d.platform)} · #${d.id}</strong>
          <small>${when(d.issued)} 登录</small></div>${canManage?btn('manage','退出','','link danger',`data-op="signout" data-device="${d.id}"`):''}</div>`).join('');
      show('成员详情',`<div class="person">${avatar(m.username,m.id)}<div><h3>${esc(m.username)}</h3>
          <small>ID ${m.id} · ${when(m.created)} 注册</small></div>${badge(m.blocked?'blocked':m.role)}</div>
        ${controls}
        <section class="detail"><h3>学习情况</h3><div class="numbers">
          ${mini('答题次数',num(s.attempts))}${mini('正确率',s.attempts?Number((s.correct/s.attempts*100).toFixed(1))+'%':'—')}
          ${mini('学习天数',num(s.days))}${mini('待复习',num(s.wrong))}${mini('已掌握',num(s.mastered))}${mini('收藏 / 笔记',num(s.stars)+' / '+num(s.notes))}
        </div>${line('最近同步',when(m.synced))}${line('练习 / 背题进度',num(s.resume)+' / '+num(s.memorize)+' 份')}
        ${s.recent.length?`<details><summary>最近作答日期</summary>${s.recent.map(x=>line(esc(x.day),num(x.count)+' 次')).join('')}</details>`:''}</section>
        <section class="detail"><h3>登录设备 · ${num(m.sessions)} / 3</h3>${devices||'<p class="meta">当前没有有效登录。</p>'}</section>
        <section class="detail"><h3>邀请关系</h3>${line('邀请人',m.issuer||(m.invited_by===0?'服务器工具':m.invited_by?'已注销账号':'未记录'))}
          ${line('已使用 / 待使用',num(i.used)+' / '+num(i.pending))}${line('已过期 / 已撤销',num(i.expired)+' / '+num(i.revoked))}
          ${btn('person-invites','查看该成员发出的邀请','invites','link')}</section>
        <section class="detail"><h3>题库与存储</h3>${line('题库总数 / 已公开',num(b.total)+' / '+num(b.published))}
          ${line('题目 / 下载',num(b.questions)+' 道 / '+num(b.downloads)+' 次')}
          ${line('题库文件',bytes(b.bytes))}${line('学习记录',bytes(m.study_bytes))}</section>`);
    });
  }
  async function memberAction(b){
    const {m}=active,op=b.dataset.op,device=Number(b.dataset.device||0);
    const [title,desc,submit,danger]=({
      promote:['指定管理员','该成员可以发放邀请码、撤销自己的邀请、审核纠错并发布修订。','确认指定'],
      demote:['移除管理员','其网页后台会话和未使用的邀请码将立即失效，个人题库和学习记录保留。','移除权限',true],
      block:['停用账号','该成员的所有登录和重置码将失效。已发布题库仍保留在广场，可另行下架。','停用账号',true],
      unblock:['恢复账号','恢复后该成员可以重新登录，原题库和学习记录会保留。','恢复账号'],
      signout:['退出设备 #'+device,'该设备需要重新登录。其他设备及已保存的数据不受影响。','退出设备',true],
      reset:['生成重置码','重置码有效期 20 分钟，仅可使用一次。成员成功改密后，原有设备将全部退出。','生成重置码'],
      'cancel-reset':['撤销重置码','尚未使用的重置码将立即失效。','确认撤销',true]
    })[op];
    const result=await confirm({title,desc:'成员「'+m.username+'」。'+desc,submit,danger,password:true,
      run:password=>api('member-action',{op,id:m.id,role:m.role,device,password})});
    if(result===null)return;
    if(op==='reset')codes([result],true);
    else{await member(m.id);toast('已完成操作')}
    void refresh();
  }

  const kinds={single:'单选',multiple:'多选',multi:'多选',judge:'判断',fill:'填空',blank:'填空',reading:'阅读理解',cloze:'完形填空',word_bank:'选词填空',translation:'翻译',listening:'听力'};
  function qualityPanel(q){
    if(!q)return '';
    const categories={answer:'答案或解析',duplicate:'重复题目',format:'排版或图片',incomplete:'资料缺失',other:'其他'};
    const ratings=q.votes?`${Number(q.average).toFixed(1)} 星 · ${num(q.votes)} 人评分`:'暂无评分';
    const messages=(q.comments||[]).map(x=>`<p><b>${esc(categories[x.category]||'其他')}</b>　${esc(x.message)}</p>`).join('');
    return `<details class="bank-quality"><summary>题库质量 · ${ratings} · ${num(q.feedback)} 条反馈</summary>
      <p class="meta">${num(q.favorites)} 人收藏，${num(q.subscriptions)} 人订阅。${q.feedback>10?'下方仅显示本版最新 10 条反馈。':''}</p>
      ${messages||'<p>本版还没有质量反馈。</p>'}</details>`;
  }
  function questions(id,revision,page=1,query=''){
    const original=state.data?.items?.find(x=>x.id===id);
    return open('查看题库',()=>api('questions',{id,revision,page,query}),d=>{
      active={d,id,original,query};
      const rows=d.items.map(x=>`<article class="question">
         <div class="q-head">${badge('type',kinds[x.qtype]||x.qtype)}<span>第 ${x.position+1} 题</span><small>${esc(x.chapter)}</small></div>
         ${x.passage?`<details><summary>查看材料</summary><p>${esc(x.passage)}</p></details>`:''}
         <h4>${esc(x.stem)}</h4>
         ${x.options?.length?`<ul>${x.options.map(o=>`<li><b>${esc(o.key)}</b>${esc(o.text)}</li>`).join('')}</ul>`:''}
         ${txt('答案',x.answer)}${x.explanation?txt('解析',x.explanation):''}
         </article>`).join('');
      const foot=original&&owner()?btn('feature',original.featured?'取消置顶':'置顶到广场','pin','btn soft')+btn('unpublish','下架题库','','btn plain danger'):
        btn('go-banks','题库广场','banks','btn soft');
      show('查看题库',`<h3 class="bank-title">${esc(d.name)}</h3><div class="meta">第 ${d.revision} 版 · 共 ${num(d.total)} 道${query?'匹配的':''}题</div>
       ${original?.description?`<p class="bank-intro">${esc(original.description)}</p>`:''}
       ${qualityPanel(d.quality)}
       <form id="q-search"><input type="search" class="control" aria-label="搜索题干或章节" name="q" maxlength="64" value="${esc(query)}" placeholder="搜索题干或章节"><button type="submit" class="btn soft">查找</button></form>
       ${rows||empty('search','没有匹配的题目')}${pager(d,'q-page')}`,foot,true);
      $('#q-search').onsubmit=e=>{e.preventDefault();void questions(id,revision,1,e.currentTarget.elements.q.value.trim())};
    },true);
  }
  async function moderate(op){
    const {id,d,original}=active,pin=!original.featured,remove=op==='unpublish';
    const label=remove?'下架题库':pin?'置顶到广场':'取消置顶';
    const result=await confirm({title:label+'？',danger:remove,password:remove,
      desc:'「'+d.name+'」'+(remove?'将从广场撤下，待审核的纠错会失效。发布者的私有题库和其他人已下载的副本保留。':
        pin?'将排在广场列表前列，搜索结果仍优先考虑相关性。':'将按正常顺序显示。'),
      submit:label,run:password=>api(op,{id,revision:d.revision,...(remove?{password}:{featured:pin})})});
    if(result!==null){closePanel();toast('已'+label);void refresh()}
  }
  function report(id){
    return open('审核纠错',()=>api('corrections',{action:'detail',id}),d=>{
      active={d};
      const header=`<div class="review-top">${badge(d.status,d.status==='pending'?'待审核':null)}
       <span>${esc(reportKind[d.category]||'其他')}问题 · 第 ${d.position+1} 题</span></div>
       <h3 class="bank-title">${esc(d.name||'已撤下的题库')}</h3>
       <p class="meta">第 ${d.revision} 版 · ${when(d.created)} 提交</p>
       <div class="feedback">${txt('反馈说明',d.message)}</div>`;
      if(!d.question){
        show('纠错详情',header+txt('题目摘要',d.excerpt)+txt('处理回复',d.reason)+line('处理时间',when(d.reviewed))+
          (d.published_revision?line('已发布','第 '+d.published_revision+' 版'):''));return;
      }
      const q=d.question;
      const field=(name,label,val,max=16000,rows=2,ph='')=>`<label class="field"><span>${esc(label)}</span>
        <textarea class="control" name="${name}" maxlength="${max}" rows="${rows}" placeholder="${esc(ph)}">${esc(val)}</textarea></label>`;
      const fields=`<form id="review-form" method="post">
         ${q.passage?`<details><summary>查看原文材料</summary><p>${esc(q.passage)}</p></details>`:''}
         ${field('stem','题干',q.stem,64000,3)}
         ${(q.options||[]).map((o,i)=>field('o'+i,'选项 '+o.key,o.text,16000,1)).join('')}
         ${field('answer','参考答案',q.answer,16000,2)}
         ${field('explanation','解析',q.explanation,64000,4)}
         ${field('reason','给提交人的回复','',500,3,'不采纳时请说明原因')}
         <p class="input-error" role="alert"></p></form>`;
      show('审核纠错',header+fields,btn('reject','不采纳','','btn plain danger')+btn('approve','核对修订','check','btn primary'),true);
      $('#review-form').onsubmit=e=>{e.preventDefault();void review(true)};
    },true);
  }
  async function review(approve){
    const {d}=active,q=d.question,form=$('#review-form'),v=Object.fromEntries(new FormData(form));
    const changes=[],error=$('.input-error',form);
    const payload={action:approve?'approve':'reject',id:d.id,reason:v.reason.trim()};
    error.textContent='';
    const warn=text=>{error.textContent=text;error.scrollIntoView({block:'nearest'})};
    if(!approve&&!payload.reason){warn('请填写不采纳的理由。');form.elements.reason.focus();return}
    if(approve){
      for(const [k,n] of [['stem','题干'],['answer','答案'],['explanation','解析']]){
        if(v[k]!==q[k]){
          payload[k]=v[k].trim();
          changes.push([n,q[k],payload[k]]);
        }
      }
      const opts=(q.options||[]).map((o,i)=>({key:o.key,text:v['o'+i].trim()}));
      opts.forEach((o,i)=>{
        if(o.text!==q.options[i].text){changes.push(['选项 '+o.key,q.options[i].text,o.text]);payload.options=opts}
      });
      if(!changes.length){warn('内容没有修改，请修正题目后再发布。');return}
    }
    const preview=changes.map(([n,old,next])=>`<div class="diff"><b>${esc(n)}</b>${txt('原值',old)}${txt('修订为',next)}</div>`).join('')+
         (payload.reason?txt('给提交人的回复',payload.reason):'');
    const result=await confirm({title:approve?'确认发布修订？':'不采纳这条纠错？',danger:!approve,preview,
      desc:approve?'广场将发布新版。同一题的其他待审反馈会失效，其他题的反馈保留。':'提交人可以看到下方的回复，题库内容保持原样。',
      submit:approve?'批准并发布':'确认不采纳',run:()=>api('corrections',payload)});
    if(result===null)return;
    closePanel();toast(approve?'已发布第 '+result.revision+' 版':'已回复提交人');await refresh();
  }
  async function action(act,b,copy){
    if(writing)return;
    const id=Number(b.dataset.id);
    switch(act){
      case 'close-panel':closePanel();break;
      case 'cancel-confirm':finish(null);break;
      case 'issue':issue();break;
      case 'amount':{
        const n=$('#issue-form').elements.count;n.value=b.dataset.value;n.oninput();break;
      }
      case 'copy-code':await copy(active.items[Number(b.dataset.index)].code);break;
      case 'copy-all':await copy(active.items.map(i=>i.code).join('\n'));break;
      case 'revoke-invite':{
        const ok=await confirm({title:'撤销邀请 #'+id+'？',desc:'该邀请码将立即失效，之后不能用于注册。',submit:'确认撤销',danger:true,
          run:()=>api('revoke-invite',{id})});
        if(ok!==null){toast('邀请已撤销');await refresh()}break;
      }
      case 'member':await member(id);break;
      case 'manage':await memberAction(b);break;
      case 'person-invites':jump('invites',{id:active.m.id});break;
      case 'open-bank':await questions(id,Number(b.dataset.revision));break;
      case 'go-banks':jump('banks');break;
      case 'q-page':await questions(active.id,active.d.revision,Number(b.dataset.to),active.query);break;
      case 'feature':case 'unpublish':await moderate(act);break;
      case 'report':await report(id);break;
      case 'reject':case 'approve':await review(act==='approve');break;
    }
  }
  return {action,confirm,closeAll};
}
