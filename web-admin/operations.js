// 站主数据与运维页面。图表仅使用汇总值，不在浏览器缓存成员或备份信息。
const roleText = v => ({owner:'站主',admin:'管理员',user:'成员'}[v] || '历史账号');
const dateOnly = unix => new Date((Number(unix)+28800)*1000).toISOString().slice(0,10);
const monthDay = unix => dateOnly(unix).slice(5).replace('-','/');
const ratio = (a,b) => b > 0 ? Math.min(100,Math.max(0,100*a/b)) : null;
const percent = n => Number.isFinite(n) ? Number(n.toFixed(1))+'%' : '—';
const flatDate = date => date.slice(5).replace('-','/');
function waitLabel(seconds){
  if(!Number.isFinite(seconds))return '—';
  if(seconds<60)return '不到 1 分钟';
  if(seconds<3600)return Math.floor(seconds/60)+' 分钟';
  if(seconds<86400)return Number((seconds/3600).toFixed(1))+' 小时';
  return Number((seconds/86400).toFixed(1))+' 天';
}
const marker = (label,key,selected) => `<button type="button" data-metric="${key}" aria-pressed="${selected===key}">${label}</button>`;
function paging(data,kind,ctx) {
  if(data.pages<=1)return '';
  return `<nav class="o2-pager" aria-label="${kind==='branch'?'邀请关系':'邀请贡献'}分页">
    <span>共 ${ctx.num(data.total)} 条</span>
    <button type="button" class="icon-btn" data-${kind}-page="${data.page-1}" aria-label="上一页" ${data.page<=1?'disabled':''}>${ctx.icon('left',17)}</button>
    <b>${ctx.num(data.page)} / ${ctx.num(data.pages)}</b>
    <button type="button" class="icon-btn" data-${kind}-page="${data.page+1}" aria-label="下一页" ${data.page>=data.pages?'disabled':''}>${ctx.icon('right',17)}</button>
  </nav>`;
}
function bar(a,b,tone='blue'){
  const n=ratio(a,b)||0;
  return `<svg class="o2-bar o2-${tone}" width="100%" height="7" viewBox="0 0 100 7" preserveAspectRatio="none" aria-hidden="true"><rect x="0" y="0" width="${n}" height="7" fill="currentColor"/></svg>`;
}

export function createAnalytics(ctx){
  const {api,esc,icon,when,num,sym,toast,jump}=ctx;
  let span=30, series='active',report=null,branch=null,index=0,sequence=0;
  const measures={active:'刷题人数',signups:'新增成员',answers:'答题次数'};
  const label=(key,value)=>num(value)+(key==='answers'?' 次':' 人');
  const sample= (title,n,note,ic,tone) => `<section class="kpi"><div class="kpi-head">${sym(ic,tone)}${title}</div><strong>${num(n)}</strong><small>${note}</small></section>`;
  function diagnostics(data){
    if(!data)return '';
    const names=['文件超过限制','未识别到题目','预检没有可导入题目','文件读取或预检失败','入库失败','本机服务暂不可用','在线服务异常','界面异常'];
    const total=data.builds.reduce((s,v)=>s+v.devices,0);
    const version=code=>({27:'3.6.0',26:'3.0.1',25:'3.0.0',24:'2.5.2',23:'2.5.1',22:'2.5.0',21:'2.4.0',20:'2.3.0',19:'2.2.0',18:'2.1.0',17:'2.0.0'}[code]);
    const buildLabel=code=>version(code)?'v'+version(code)+' · 构建 '+Number(code):'构建 '+Number(code);
    const builds=data.builds.map(r=>`<div class="o3-row"><span>${buildLabel(r.code)}</span>
      <b>${num(r.devices)} 台 · ${percent(ratio(r.devices,total))}</b>${bar(r.devices,total)}</div>`).join('');
    const errors=data.records.map(r=>`<div class="o3-row"><span>${names[r.kind]||'其他'}<small>${buildLabel(r.code)}</small></span><b>${num(r.count)} 次</b></div>`).join('');
    return `<section class="card o3-builds"><div class="card-head"><h2>Android 版本分布</h2><small class="meta">${num(total)} 台</small></div>
      <p class="meta">近 ${span} 天读取过账号资料、仍有效的 Android 登录设备。按每台设备最后一次请求的构建号统计。</p>
      ${builds||'<p class="o2-quiet">暂无设备版本记录</p>'}</section>
      <section class="card o3-diagnostics"><div class="card-head"><h2>自愿诊断摘要</h2><small class="meta">近 ${span} 天</small></div>
        <p class="meta">按服务器收到摘要的日期合计。只含用户主动发送的分类次数，无法据此推算全体用户的故障率。</p>
        ${errors||'<p class="o2-quiet">尚未收到诊断摘要</p>'}</section>`;
  }
  const contribution = data => `<div class="o2-leaders">
    ${data.items.length?data.items.map(a=>`<div class="o2-leader">
      <div class="o2-label"><strong>${esc(a.id===0?'服务器签发':a.name||'已注销账号')}</strong>
      ${a.name?`<small>${roleText(a.role)}</small>`:''}</div>
      <div class="o2-conversion"><span>${num(a.used)} / ${num(a.issued)} 已使用</span><b>${percent(ratio(a.used,a.issued))}</b>${bar(a.used,a.issued,'green')}</div>
      ${a.id>0&&a.name?`<button type="button" class="link" data-descendants="${a.id}">查看关系${icon('right',14)}</button>`:`<small>${num(a.pending)} 待使用</small>`}
    </div>`).join(''):`<p class="o2-quiet">这段时间还没有发出邀请。</p>`}
    ${paging(data,'leader',ctx)}</div>`;
  function branches(d){
    const path=d.path.map(a=>`<span>${icon('right',14)}
      <button class="link" type="button" data-branch="${a.id}">${esc(a.name)}</button></span>`).join('');
    return `<div class="o2-tree-top">
      <div class="o2-path"><button type="button" class="link" data-branch="0">起始层</button>${d.short?' … ':''}${path}
        ${d.query?`<span>${icon('right',14)}搜索结果</span>`:''}</div>
      ${d.id?`<button type="button" class="link" data-invitations="${d.id}">查看发出的邀请${icon('right',15)}</button>`:''}
    </div>
    <div class="o2-tree-note">${d.query?'匹配成员':d.id?'直接邀请的成员':'未关联邀请人的成员'} · ${num(d.total)} 人</div>
    <div class="o2-children">${d.items.length?d.items.map(m=>`<button type="button" data-branch="${m.id}" class="o2-child">
      <span class="avatar tint-${m.id%5}">${esc([...m.name][0])}</span>
      <span class="o2-person"><strong>${esc(m.name)}</strong><small>${esc(m.parent?'来自 '+m.parent:m.issuer===0?'服务器签发':m.issuer?'邀请人已注销':roleText(m.role))} · ${monthDay(m.created)} 注册</small></span>
      <span class="o2-next">${num(m.children)} 人${icon('right',14)}</span>
    </button>`).join(''):`<p class="o2-quiet">${d.query?'没有匹配成员，可尝试用户名的一部分。':'该层还没有成员。'}</p>`}</div>
    ${paging(d,'branch',ctx)}`;
  }

  function plot(){
    const days=report.trend;
    const values=days.map(x=>x[series]);
    const high=Math.max(...values,1);
    const tick=10**Math.max(0,Math.floor(Math.log10(high))-1);
    const max=Math.ceil(high/tick)*tick;
    const x=i=>1000*i/Math.max(1,days.length-1);
    const y=v=>150-(v/max)*140;
    const line=values.map((v,i)=>`${i?'L':'M'}${x(i).toFixed(1)} ${y(v).toFixed(1)}`).join(' ');
    const pos=days.length===7?[0,2,4,6]:[0,10,19,29];
    return `<div class="o2-plot" role="slider" tabindex="0" aria-label="${measures[series]}，使用方向键查看日期"
      aria-valuemin="1" aria-valuemax="${days.length}" aria-valuenow="${index+1}">
      <div class="o2-scale"><span>${num(max)}</span><span>0</span></div>
      <div class="o2-axis">
        <svg viewBox="0 0 1000 156" width="100%" height="174" preserveAspectRatio="none" aria-hidden="true">
          <defs><linearGradient id="o2-fill" x1="0" y1="0" x2="0" y2="1"><stop stop-color="currentColor" stop-opacity=".22"/><stop offset="100%" stop-color="currentColor" stop-opacity=".015"/></linearGradient></defs>
          ${[10,45,80,115,150].map(v=>`<path d="M0 ${v}h1000" stroke="var(--line)" stroke-dasharray="5 5"/>`).join('')}
          <path d="${line} L1000 150 H0Z" fill="url(#o2-fill)"/>
          <path d="${line}" stroke="currentColor" stroke-width="2.5" stroke-linejoin="round" vector-effect="non-scaling-stroke" fill="none"/>
          <line data-o2-cursor x1="${x(index)}" x2="${x(index)}" y1="5" y2="151" stroke="currentColor" opacity=".55" stroke-dasharray="4 3" vector-effect="non-scaling-stroke"/>
          <ellipse data-o2-point cx="${x(index)}" cy="${y(values[index])}" rx="7" ry="4.5" fill="currentColor" stroke="var(--surface)" stroke-width="2" vector-effect="non-scaling-stroke"/>
        </svg>
        <div class="o2-ticks">${pos.map(i=>`<span>${flatDate(days[i].date)}</span>`).join('')}</div>
      </div></div>
      <div class="o2-day" data-o2-current></div>`;
  }
  function connectPlot(view){
    const graph=view.querySelector('.o2-plot'),axis=graph.querySelector('.o2-axis');
    const values=report.trend.map(x=>x[series]),high=Math.max(...values,1);
    const tick=10**Math.max(0,Math.floor(Math.log10(high))-1);
    const max=Math.ceil(high/tick)*tick;
    const line=graph.querySelector('[data-o2-cursor]'),point=graph.querySelector('[data-o2-point]');
    function show(i){
      index=Math.min(values.length-1,Math.max(0,i));
      const day=report.trend[index],x=1000*index/(values.length-1);
      line.setAttribute('x1',x);line.setAttribute('x2',x);
      point.setAttribute('cx',x);point.setAttribute('cy',150-values[index]/max*140);
      graph.setAttribute('aria-valuenow',index+1);
      graph.setAttribute('aria-valuetext',day.date+' '+measures[series]+' '+label(series,values[index]));
      view.querySelector('[data-o2-current]').innerHTML=`<span>${flatDate(day.date)}</span>
        ${Object.keys(measures).map(k=>`<span>${measures[k]} <b>${num(day[k])}</b></span>`).join('')}`;
    }
    const select=e=>{const box=axis.getBoundingClientRect();if(box.width)show(Math.round((e.clientX-box.left)*(values.length-1)/box.width))};
    axis.onpointermove=select;axis.onpointerdown=select;
    graph.onkeydown=e=>{
      const next={ArrowLeft:index-1,ArrowRight:index+1,Home:0,End:values.length-1}[e.key];
      if(Number.isFinite(next)){e.preventDefault();show(next)}
    };
    show(index);
  }

  function render(d){
    report=d; span=d.span; branch=d.tree; index=d.trend.length-1;
    const invites=d.invites, daily=d.trend.at(-1);
    const signups=d.trend.reduce((sum,row)=>sum+row.signups,0);
    return `<div class="o2-data">
      <div class="o2-range">
        <span>${icon('calendar',16)}${dateOnly(d.start).replaceAll('-','/')} 至 ${monthDay(d.sampled)}</span>
        <div class="switches">${[7,30].map(n=>`<button type="button" data-duration="${n}" aria-pressed="${n===span}">近 ${n} 天</button>`).join('')}</div>
      </div>
      <div class="stats">
        ${sample('今日活跃',d.active.day,'今日答题 '+num(daily.answers)+' 次','trending','blue')}
        ${sample('近 7 天活跃',d.active.week,'按刷题账号去重','members','green')}
        ${sample('近 30 天活跃',d.active.month,'按刷题账号去重','calendar','purple')}
        ${sample('近 '+span+' 天新增',signups,'今天注册 '+num(daily.signups)+' 人','user','orange')}
      </div>
      <div class="o2-grid">
        <section class="card o2-trend">
          <div class="card-head"><h2>成员趋势</h2>
            <div class="switches">${Object.entries(measures).map(([k,v])=>marker(v,k,series)).join('')}</div>
          </div>
          <div data-o2-plot>${plot()}</div>
          <p class="meta">按已同步的作答日期统计。每天至少答过一题的账号计为活跃，今日数据仍在更新。</p>
        </section>
        <section class="card o2-cohort">
          <h2>新成员留存</h2>
          <p class="meta">观察最近 ${span} 个完整自然日，以注册后指定日期是否答题计算。</p>
          ${d.retention.map(r=>`<div class="o2-kept">
            <h3>${r.offset===1?'次日':'第 7 日'}留存 <strong>${percent(ratio(r.kept,r.eligible))}</strong></h3>
            ${bar(r.kept,r.eligible,r.offset===1?'blue':'purple')}
            <small>${monthDay(r.start)} 至 ${monthDay(r.end)} 注册 · ${r.eligible?num(r.kept)+' / '+num(r.eligible)+' 人':'暂无样本'}</small></div>`).join('')}
        </section>
        ${diagnostics(d.diagnostics)}
        <section class="card">
          <div class="card-head"><h2>邀请贡献</h2><small class="meta">近 ${span} 天 · 按已使用数量排列</small></div>
          <div class="o2-contribution-summary">
            <div><small>发码来源</small><b>${num(d.contributors.total)} 个</b></div>
            <div><small>平均注册用时</small><b>${waitLabel(d.contributors.mean_seconds)}</b></div>
            <div><small>注册后刷题</small><b>${percent(ratio(invites.practiced,invites.used))}</b></div>
          </div>
          <div data-o2-leaders>${contribution(d.contributors)}</div>
        </section>
        <section class="card">
          <div class="card-head"><h2>邀请转化</h2><a href="#/invites">管理邀请${icon('right',15)}</a></div>
          <small class="meta">发放后完成注册</small>
          <strong class="o2-ratio">${percent(ratio(invites.used,invites.issued))}</strong>
          ${[['发出邀请',invites.issued,'blue'],['完成注册',invites.used,'purple'],['开始刷题',invites.practiced,'green']].map(([name,n,color])=>`<div class="o2-stage"><span>${name}</span>${bar(n,invites.issued,color)}<b>${num(n)}</b></div>`).join('')}
          <div class="o2-totals"><span>待使用 ${num(invites.pending)}</span><span>已过期 ${num(invites.expired)}</span><span>已撤销 ${num(invites.revoked)}</span></div>
          <p class="meta">按近 ${span} 天发出的邀请统计。注册当天及以后有已同步作答，就计入开始刷题人数。</p>
        </section>
      </div>
      <section class="card o2-tree">
        <div class="card-head"><h2>邀请关系</h2><form data-o2-search role="search">
          <input aria-label="搜索用户名或成员编号" type="search" name="member" autocomplete="off" placeholder="搜索用户名或成员编号" maxlength="48">
          <button class="icon-btn" aria-label="搜索成员" type="submit">${icon('search',17)}</button>
        </form></div>
        <p class="meta">显示全部时间的注册关系。点成员可逐层查看直接邀请的人，点路径可返回上一级。</p>
        <div data-o2-branch>${branches(branch)}</div>
      </section></div>`;
  }

  async function load(){
    sequence++;
    return api('analytics',{days:span});
  }
  function bind(d){
    const view=document.querySelector('#view .o2-data');
    if(!view)return;
    const plotBox=view.querySelector('[data-o2-plot]'),form=view.querySelector('[data-o2-search]');
    const tree=view.querySelector('[data-o2-branch]'),leaders=view.querySelector('[data-o2-leaders]');
    connectPlot(view);
    async function run(action,after){
      const token=++sequence;
      view.setAttribute('aria-busy','true');
      try{
        const reply=await action();
        if(token===sequence&&view.isConnected)after(reply);
      }catch(e){if(token===sequence&&view.isConnected)toast(e.message,true)}
      finally{if(token===sequence)view.removeAttribute('aria-busy')}
    }
    function relatives(id,query='',page=1,reveal=false){
      return run(()=>api('ops-tree',{id,query,page}),next=>{
        branch=next;tree.innerHTML=branches(next);form.elements.member.value=next.query;
        if(reveal)view.querySelector('.o2-tree').scrollIntoView({block:'nearest'});
        else if(!next.query&&next.id)Array.from(tree.querySelectorAll('.o2-path button')).at(-1)?.focus({preventScroll:true});
      });
    }
    form.onsubmit=e=>{e.preventDefault();void relatives(0,form.elements.member.value.trim())};
    form.elements.member.oninput=()=>{if(!form.elements.member.value&&branch.query)void relatives(0)};
    view.onclick=e=>{
      const b=e.target.closest('button');if(!b||b.disabled)return;
      const s=b.dataset;
      if(s.metric){
        series=s.metric;
        for(const item of view.querySelectorAll('[data-metric]'))item.setAttribute('aria-pressed',String(item===b));
        plotBox.innerHTML=plot();connectPlot(view);
      }else if(s.duration&&+s.duration!==span){
        void run(()=>api('analytics',{days:+s.duration}),next=>{
          const old=branch;
          view.outerHTML=render({...next,tree:old});
          bind(next);
          const input=document.querySelector('#view .o2-data [name=member]');if(input)input.value=old.query;
        });
      }else if(s.leaderPage){
        void run(()=>api('analytics',{days:span,page:+s.leaderPage}),next=>{
          leaders.innerHTML=contribution(next.contributors);
        });
      }else if(s.descendants){void relatives(+s.descendants,'',1,true)}
      else if(s.invitations){jump('invites',{id:+s.invitations})}
      else if(s.branch!==undefined){void relatives(+s.branch)}
      else if(s.branchPage){void relatives(branch.id,branch.query,+s.branchPage)}
    };
  }
  return {load,render,bind,dispose(){sequence++;span=30;series='active';report=null;branch=null}};
}

const reason={
  ok:'已通过',busy:'已有任务在运行',space:'磁盘剩余空间不足',source:'数据库状态不符合备份条件',
  failed:'操作未完成',missing:'找不到这份快照',integrity:'数据库完整性检查未通过',changed:'内容与备份记录不一致',
  storage:'无法写入备份目录',timeout:'任务已超时',retention:'新快照已创建，需检查旧文件清理情况',
};
const actionLabel={manual:'手动备份',auto:'自动备份',verify:'重新校验'};
const condition={valid:'已校验',missing:'文件缺失',changed:'文件有变化',failed:'校验未通过'};

function unit(n){
  if(!Number.isFinite(n))return '—';
  const k=Math.max(0,Math.min(4,Math.floor(Math.log(Math.max(1,n))/Math.log(1024))));
  return Number((n/1024**k).toFixed(k>=3?2:1))+' '+['B','KB','MB','GB','TB'][k];
}
function ring(value,color){
  if(value==null)return '';
  return `<svg width="34" height="34" viewBox="0 0 40 40" class="o2-ring o2-${color}" aria-hidden="true">
    <circle cx="20" cy="20" r="16" fill="none" stroke="var(--line)" stroke-width="4.5"/>
    <circle cx="20" cy="20" r="16" fill="none" stroke="currentColor" stroke-width="4.5"
      stroke-linecap="round" transform="rotate(-90 20 20)" pathLength="100" stroke-dasharray="${value} 100"/>
  </svg>`;
}

export function createOperations(ctx){
  const {api,esc,icon,num,when,sym,confirm,toast,refresh}=ctx;
  let task=null,timer=0,seq=0;
  const host=(name,value,note,hue,rate)=>`<section class="kpi o2-resource">
      <div class="kpi-head">${name}${ring(rate,hue)}</div>
      <strong>${value}</strong><small>${note}</small></section>`;

  function snapshot(item,locked){
    const good=item.state==='valid';
    return `<div class="o2-snap">
      <div class="o2-identity">${sym(item.mode==='auto'?'calendar':'storage',item.mode==='auto'?'blue':'purple')}
        <div><strong>${when(item.created)}:${String(item.created%60).padStart(2,'0')}</strong><small>${actionLabel[item.mode]} · ${unit(item.bytes)}</small></div>
      </div>
      <div class="o2-verified">
        <span class="o2-status ${good?'o2-green':'o2-red'}">${icon(good?'check':'alert',15)}${condition[item.state]||'待核验'}</span>
        <small>${item.state==='missing'?'请核实服务器文件':'上次校验 '+when(item.checked,true)}</small>
      </div>
      <button type="button" class="btn plain" data-o2-verify="${esc(item.id)}" ${locked||item.state==='missing'?'disabled':''}>重新校验</button>
    </div>`;
  }

  function event(item){
    const ok=item.result==='ok';
    return `<div class="o2-event">
      ${sym(ok?'check':'alert',ok?'green':'red')}
      <div class="o2-event-main"><strong>${actionLabel[item.mode]}</strong>
        <small>${when(item.at,true)} · ${(item.duration/1000).toFixed(2)} 秒</small>
        ${item.mode==='auto'?'':`<small>任务 ${esc(item.ticket.slice(0,8))}</small>`}
      </div><span class="o2-status ${ok?'o2-green':'o2-red'}">${reason[item.result]||'未完成'}</span>
    </div>`;
  }

  function render(d){
    if(!d.available){
      return `<section class="card o2-offline">
        ${sym('storage','orange')}<h2>暂时无法读取运维信息</h2>
        <p class="hint">${d.reason==='unconfigured'?'服务端尚未配置运维助手。配置完成后可查看主机指标和数据库备份。':'请检查助手的运行权限与备份目录，然后重试。'}</p>
        <button type="button" class="btn soft" data-act="reload">重新检查</button></section>`;
    }
    const completed=task&&(d.events.find(e=>e.ticket===task.ticket)||(d.last?.ticket===task.ticket&&d.last));
    if(completed){
      task=null;
      toast(reason[completed.result]||'操作未完成',completed.result!=='ok');
    }
    const locked=!!(d.running||task);
    const mem=ratio(d.memory-d.available_memory,d.memory),disk=ratio(d.disk-d.free,d.disk);
    const valid=d.snapshots.filter(row=>row.state==='valid');
    const danger=d.snapshots.length>valid.length;
    const auto=valid.find(row=>row.mode==='auto');
    const tight=d.free<d.reserve+d.db+d.wal;
    const progress=task?.verify?'正在重新校验快照':'正在处理备份任务';
    const events=d.events.slice(0,8);
    const interrupted=d.last&&d.last.result!=='ok'&&d.last.ticket!==events[0]?.ticket;
    return `<div class="o2-server">
      <div class="o2-range"><span>${icon('clock',16)}主机采样于 ${when(d.sampled)}</span>
        <span class="meta">北京时间 · 点击右上角刷新</span></div>
      <div class="stats">
        ${host('CPU 使用率',percent(d.cpu),d.cpu==null?'当前主机未提供指标':'主机各核心合计','blue',d.cpu)}
        ${host('内存使用率',percent(mem),mem==null?'当前主机未提供指标':'可用 '+unit(d.available_memory)+' / '+unit(d.memory),'purple',mem)}
        ${host('磁盘使用率',percent(disk),'可用 '+unit(d.free)+' / '+unit(d.disk),disk>=90?'red':'orange',disk)}
        ${host('数据库占用',unit(d.db+d.wal),'含写入日志 '+unit(d.wal),'green',null)}
      </div>
      <section class="card o2-backup">
        <div class="o2-shield">${sym('shield',danger||tight?'orange':'blue')}</div>
        <div>
          <h2>数据库备份</h2>
          <p class="hint">每日 03:15 起检查，通常在 15 分钟内执行。保留最近 ${num(d.keep.auto)} 份自动备份、${num(d.keep.manual)} 份手动备份。</p>
          <p class="meta">快照存放在同一台服务器。每份新快照通过完整性和外键检查后才清理旧副本。</p>
        </div>
        <button type="button" class="btn primary" data-o2-backup ${locked?'disabled':''}>${icon('plus',18)}立即备份</button>
        <div class="o2-backup-stats">
          <div><small>最近自动备份</small><strong>${auto?when(auto.created):'暂无可用快照'}</strong></div>
          <div><small>下次自动备份</small><strong>${d.next>d.sampled?when(d.next):'等待下一次检查'}</strong></div>
          <div><small>已校验快照</small><strong>${num(valid.length)} 份</strong></div>
          <div><small>快照占用</small><strong>${unit(d.stored)}</strong></div>
        </div>
        ${locked?`<div class="o2-message" role="status">${icon('clock',17)}${progress}，完成后会自动刷新。</div>`:''}
        ${tight?`<div class="o2-message is-warn" role="alert">${icon('alert',17)}磁盘空间偏低。创建新快照还需预留 ${unit(d.reserve)}，请检查可用空间。</div>`:''}
        ${danger?`<div class="o2-message is-warn" role="alert">${icon('alert',17)}部分文件缺失或状态异常，请在快照列表中核对。</div>`:''}
        ${interrupted?`<div class="o2-message is-warn" role="alert">${icon('alert',17)}${reason[d.last.result]||'上一次任务未完成'}，请检查服务端状态。</div>`:''}
      </section>
      <div class="o2-grid">
        <section class="card">
          <div class="card-head"><h2>备份快照</h2><span class="meta">${num(d.snapshots.length)} 份</span></div>
          <p class="meta">重新校验时比对 SHA-256 并检查数据库完整性。恢复操作需在服务器上完成。</p>
          ${d.snapshots.length?d.snapshots.map(item=>snapshot(item,locked)).join(''):`<p class="o2-quiet">首份备份完成后会出现在这里。</p>`}
        </section>
        <section class="card">
          <div class="card-head"><h2>最近任务</h2><span class="meta">最近 8 次</span></div>
          ${events.length?events.map(event).join(''):`<p class="o2-quiet">还没有任务记录。</p>`}
        </section>
      </div>
    </div>`;
  }

  function bind(data){
    const view=document.querySelector('#view .o2-server');
    clearTimeout(timer);
    const rev=++seq;
    if(!view||!data.available)return;
    const attached=()=>rev===seq&&view.isConnected;
    if(task&&Date.now()-task.start>215000){
      task=null;toast('等待超时，请刷新核对任务记录。',true);
      if(!data.running)for(const b of view.querySelectorAll('[data-o2-backup],[data-o2-verify]'))b.disabled=false;
    }else if(task||data.running){
      timer=setTimeout(()=>{if(attached())void refresh()},2300);
    }
    view.onclick=async e=>{
      const b=e.target.closest('[data-o2-backup],[data-o2-verify]');
      if(!b||b.disabled||task)return;
      const id=b.dataset.o2Verify;
      const row=id?data.snapshots.find(it=>it.id===id):null;
      if(id&&!row)return;
      try{
        const response=await confirm({
          title:id?'重新校验这份备份？':'创建手动备份？',
          desc:id?'将重新读取 '+when(row.created)+':'+String(row.created%60).padStart(2,'0')+' 的快照并核对摘要、数据完整性和外键。线上数据保持不变。':
            '将使用在线数据库生成一份独立快照。验证成功后保留最近 '+num(data.keep.manual)+' 份手动备份，自动备份单独保留。',
          password:true,submit:id?'确认校验':'创建备份',
          run:password=>api(id?'ops-verify':'ops-backup',id?{id,password}:{password})
        });
        if(!attached()||!response?.queued)return;
        task={ticket:response.ticket,verify:!!id,start:Date.now()};
        for(const button of view.querySelectorAll('[data-o2-backup],[data-o2-verify]'))button.disabled=true;
        await refresh();
      }catch(err){if(attached())toast(err.message,true)}
    };
  }
  return {load:()=>api('operations'),render,bind,dispose(){clearTimeout(timer);task=null;seq++}};
}
