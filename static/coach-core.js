// 排程只使用题号、整篇分组、学习标记和作答速度。临时预算不改原有考试日历。
export const taskKinds=['night','weak','fresh','recall','spot'];
const shares={
  steady:[2,3,2,1,1],
  mistakes:[2,5,1,1,1],
  coverage:[2,1,5,1,1]
};

export function timeWindow(goal,used,choice,today){
  const normal=Math.max(0,goal*60-used);
  if(choice?.day!==today||!Number.isInteger(choice.cap)||choice.cap<0||choice.cap>43200||
     !Number.isInteger(choice.base)||choice.base<0)return normal;
  return Math.max(0,choice.cap-Math.max(0,used-choice.base));
}

// 同一材料只分到一个任务。隔夜复测只允许提交登记过的题，其他小题留在原题库。
export function composeDay(q,seconds,options={}){
  const {night=[],pending=[],passed=[],traps=[],focus='steady'}=options;
  const speed=Math.min(300,Math.max(3,Math.round(q.seconds||30)));
  const capacity=Math.floor(Math.max(0,seconds)/speed);
  const groups=taskKinds.map((kind,i)=>({kind,units:[],ids:[],limit:0,skipped:0,
    weight:(shares[focus]||shares.steady)[i]}));
  const [check,weak,fresh,recall,spot]=groups;
  const set=a=>new Set(a);
  const done=set(q.done),now=set(q.today),due=set(q.due),flag=set(q.doubt),
    overnight=set(night),again=set(pending),cleared=set(passed),tricky=set(traps);
  const taken=new Set();
  let deferred=0,oversize=0,excluded=0;
  for(const source of q.units){
    const unit=[];
    for(const id of source)if(!taken.has(id)){unit.push(id);taken.add(id)}
    if(!unit.length)continue;
    let group,rank=0,ids=unit;
    if(unit.some(x=>overnight.has(x))){
      group=check;ids=unit.filter(x=>overnight.has(x));
      excluded+=unit.filter(x=>!overnight.has(x)&&!now.has(x)).length;
    }else if(unit.some(x=>again.has(x))){
      group=recall;ids=unit.filter(x=>again.has(x));
      excluded+=unit.filter(x=>!again.has(x)&&!now.has(x)).length;
    }else{
      if(unit.some(x=>now.has(x))){
        // 同一天已作答的题不重复安排，避免把半篇阅读拆开重做。
        excluded+=unit.filter(x=>!now.has(x)&&!done.has(x)).length;
        continue;
      }
      for(const id of unit){
        const errors=q.wrong[id]||0;
        rank=Math.max(rank,(due.has(id)?80:0)+(flag.has(id)?40:0)+
          (errors?20+Math.min(15,errors):0)+(tricky.has(id)?12:0));
      }
      if(rank)group=weak;
      else if(unit.some(x=>!done.has(x)))group=fresh;
      else if(unit.some(x=>!cleared.has(x)))group=spot;
      else continue;
    }
    if(ids.length>capacity){
      group.skipped+=ids.length;
      if(ids.length>1)oversize+=ids.length;
    }else group.units.push({ids,rank});
  }
  weak.units.sort((a,b)=>b.rank-a.rank);
  // 按权重先为各类任务保留位置，再把剩余时间让给能完整练完的材料。
  const weight=groups.reduce((n,g)=>n+(g.units.length?g.weight:0),0)||1;
  let room=capacity;
  function fill(g,n){
    const rest=[];
    for(const u of g.units){
      if(u.ids.length>n){rest.push(u);continue;}
      for(const id of u.ids)g.ids.push(id);
      room-=u.ids.length;n-=u.ids.length;
    }
    g.units=rest;
  }
  const order=focus==='coverage'?[check,fresh,weak,recall,spot]:groups;
  // 仅够做一两题时，先安排到期的隔夜复测，然后遵循用户偏好。
  if(check.units.length)fill(check,Math.max(1,Math.floor(capacity*check.weight/weight)));
  for(const g of order)if(g!==check)fill(g,Math.min(room,Math.floor(capacity*g.weight/weight)));
  for(const g of order){
    fill(g,room);
    for(const u of g.units)g.skipped+=u.ids.length;
    deferred+=g.skipped;
  }
  const tasks=order.filter(g=>g.ids.length).map(g=>({kind:g.kind,ids:g.ids,seconds:g.ids.length*speed}));
  const later=groups.filter(g=>g.skipped).map(g=>({kind:g.kind,count:g.skipped}));
  return {tasks,later,seconds:(capacity-room)*speed,speed,oversize,deferred,excluded};
}
