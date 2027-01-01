const by=id=>document.getElementById(id),messages=by('messages'),status=by('status'),filters=by('filters');
const labels={all:'全部',general:'通知',exam:'考试提醒',maintenance:'服务维护',version:'版本动态'};
const fmt=new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',month:'long',day:'numeric',hourCycle:'h23',hour:'2-digit',minute:'2-digit'});
let items=[],filter='all',cursor='',timer,expiry,request,offset=0,loaded=false,errors=0;
const clock=()=>Math.floor(Date.now()/1000)+offset;
function node(tag,text,cls){
  const n=document.createElement(tag);
  if(text!=null)n.textContent=text;
  if(cls)n.className=cls;
  return n;
}
function empty(title,body){
  const card=node('div',null,'empty');
  const img=node('img');img.src='./orbit.webp';img.alt='';img.width=74;img.height=74;
  card.append(img,node('h2',title),node('p',body));messages.replaceChildren(card);
}
function focusNotice(){
  const id=location.hash.slice(1);
  if(!/^n[1-9][0-9]*$/.test(id))return;
  const card=by(id);
  if(card)card.scrollIntoView({block:'start'});
}
function render(){
  clearTimeout(expiry);
  const active=items.filter(m=>m.ends>clock()&&m.starts<=clock());
  const kinds=new Set(active.map(m=>m.kind));
  if(!kinds.has(filter))filter='all';
  filters.hidden=kinds.size<=1;filters.replaceChildren();
  for(const [id,label] of Object.entries(labels)){
    if(id!=='all'&&!kinds.has(id))continue;
    const b=node('button',label);
    b.setAttribute('aria-pressed',String(filter===id));
    b.onclick=()=>{filter=id;render();filters.querySelector('[aria-pressed=true]')?.focus({preventScroll:true})};
    filters.append(b);
  }
  messages.replaceChildren();
  if(!active.length)empty('暂无公告','考试安排、服务维护和版本动态会在这里显示。');
  for(const m of active){
    if(filter!=='all'&&m.kind!==filter)continue;
    const card=node('article'),meta=node('div',null,'meta');
    card.id='n'+m.id;meta.append(node('span',labels[m.kind],m.kind));
    if(m.pinned)meta.append(node('b','置顶'));
    meta.append(node('time',fmt.format(m.starts*1000)));
    card.append(meta,node('h2',m.title),node('p',m.body),node('small','展示至 '+fmt.format(m.ends*1000)+'（北京时间）'));
    messages.append(card);
  }
  if(active.length)expiry=setTimeout(render,Math.min(3600000,(Math.min(...active.map(m=>m.ends))-clock())*1000+130));
}
async function fetchNews(fresh=false){
  clearTimeout(timer);
  if(request)request.abort();
  if(document.hidden)return;
  const ctl=new AbortController();request=ctl;
  let wait=2;
  const timeout=setTimeout(()=>ctl.abort(),40000);
  if(fresh){by('reload').disabled=true;status.textContent='正在刷新…'}
  try{
    const res=await fetch('../api/cloud/notices'+(!fresh&&cursor?'?after='+cursor:''),{credentials:'omit',cache:'no-store',signal:ctl.signal,redirect:'error'});
    if(!res.ok)throw Error();
    const data=await res.json();if(request!==ctl)return;
    if(data.quiet){wait=data.retry}
    else{
      const first=!loaded;loaded=true;items=data.items;cursor=data.cursor;
      offset=data.server_time-Math.floor(Date.now()/1000);render();if(first)focusNotice();
    }
    status.textContent='已同步';errors=0;
  }catch(e){
    if(ctl!==request||document.hidden)return;
    if(!loaded)empty('暂时无法加载','请检查网络连接，稍后再试。');
    status.textContent='等待重连';wait=Math.min(120,4*2**errors++);
  }finally{
    clearTimeout(timeout);
    if(ctl===request){
      by('reload').disabled=false;messages.removeAttribute('aria-busy');request=null;
      if(!document.hidden)timer=setTimeout(()=>fetchNews(),wait*1000);
    }
  }
}
by('reload').onclick=()=>fetchNews(true);
window.addEventListener('hashchange',()=>{filter='all';render();focusNotice()});
document.addEventListener('visibilitychange',()=>{if(document.hidden){clearTimeout(timer);request?.abort()}else fetchNews(true)});
window.addEventListener('online',()=>fetchNews(true));
fetchNews(true);
