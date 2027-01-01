// 纯函数。按本地日历排考，跨时区或夏令时不会把一天算成两天。
export function dayKey(date=new Date()){
  return [date.getFullYear(),date.getMonth()+1,date.getDate()].map(v=>String(v).padStart(2,'0')).join('-');
}
export const daysTo=(date,from=dayKey())=>Math.round((Date.parse(date)-Date.parse(from))/86400000);

// 自动跟随最近考试。手动选科与上次练习的题库分别记录，已删除或清空的题库自动跳过。
export function quickSubject(banks,active,chosen,last){
  const available=banks.filter(b=>b.question_count);
  for(const id of [chosen,active[0]?.id,last]){
    const match=available.find(b=>b.id===Number(id));
    if(match)return match;
  }
  return available[0];
}
export function portions(units,limit,done=new Set()){
  const groups=[];
  let part=[];
  for(const unit of units){
    const ids=unit.filter(id=>!done.has(id));
    if(!ids.length)continue;
    if(part.length&&part.length+ids.length>limit){groups.push(part);part=[];}
    part.push(...ids);
  }
  if(part.length)groups.push(part);
  return groups;
}

// 优先保证最近的考试。时间充裕时按个人设定分配，剩余分钟按未完成比例和紧迫度补齐。
export function allocate(courses,budget){
  const sorted=courses.map(c=>({...c,minutes:0})).sort((a,b)=>a.days-b.days||b.risk-a.risk||a.id-b.id);
  if(sorted.some(c=>c.pace)){
    let remaining=budget;
    for(const c of sorted){
      if(c.pace?.off===dayKey())continue;
      c.minutes=Math.min(remaining,c.target||5);
      remaining-=c.minutes;
    }
    // 推演科目以设定的分钟数为上限。其他科目共享余量，休息日不安排题目。
    const extra=sorted.filter(c=>!c.pace);
    for(const [i,c] of extra.entries()){
      const n=Math.ceil(remaining/(extra.length-i));
      c.minutes+=n;remaining-=n;
    }
    return sorted;
  }
  if(budget<=15&&sorted.length){sorted[0].minutes=budget;return sorted;}
  let remain=budget;
  for(const c of sorted){
    c.minutes=Math.min(remain,c.target||5);
    remain-=c.minutes;
  }
  const weight=c=>(1+c.risk)/Math.max(1,c.days);
  let sum=sorted.reduce((n,c)=>n+weight(c),0);
  for(const c of sorted){
    if(!remain)break;
    const extra=Math.min(remain,Math.round(remain*weight(c)/sum));
    c.minutes+=extra;remain-=extra;sum-=weight(c);
  }
  return sorted;
}

// 按整秒分配。已学时间先抵扣对应科目，超出的部分及计划外练习再占用较晚考试的时间。
export function dailyTime(goal,{by_bank={},seconds}={},courses=[]){
  const used=Math.floor(Object.values(by_bank).reduce((sum,n)=>sum+n,0)/1000);
  const left=Math.max(0,goal*60-used);
  const tasks=allocate(courses,goal);
  let available=left;
  for(const c of tasks){
    const own=Math.floor((by_bank[c.id]||0)/1000);
    c.seconds=Math.min(available,Math.max(0,c.minutes*60-own));
    available-=c.seconds;
  }
  return {used,left,capacity:Math.floor(left/(seconds||30)),tasks};
}

export function schedule(q,minutes,days=1,reserve=0,sprint=false){
  const done=new Set(q.done),today=new Set(q.today),due=new Set(q.due),flags=new Set(q.doubt);
  const remaining=q.units.reduce((n,u)=>n+u.length,0)-done.size;
  // 从今天零点的剩余量计算日目标，已做新题只抵扣一次。
  const completed=q.fresh_today||0;
  const target=Math.max(0,Math.ceil((remaining+completed)/Math.max(1,days-reserve))-completed);
  const speed=q.seconds||30, capacity=Math.floor(Math.round(minutes*60)/speed);
  const units=[];
  for(const group of q.units){
    let priority=0,fresh=0;
    for(const id of group){
      if(!done.has(id))fresh++;
      if(!sprint&&today.has(id))continue;
      const misses=q.wrong[id]||0;
      const score=(due.has(id)?80:0)+(flags.has(id)?60:0)+(misses?30+Math.min(misses,10):0);
      priority=Math.max(priority,score?(today.has(id)?score/10:score):!done.has(id)?20:1);
    }
    if(priority)units.push({group,priority,fresh});
  }
  units.sort((a,b)=>b.priority-a.priority);
  const ids=[];
  let added=0,over=false,review=0;
  for(const {group,priority,fresh} of units){
    if(!minutes||ids.length>=capacity&&ids.length)break;
    if(!sprint&&(priority===1||priority===20&&added>=target))continue;
    if(sprint&&priority===1&&ids.length)continue;
    if(group.length+ids.length>capacity){
      if(ids.length)continue;
      over=true;
    }
    ids.push(...group);added+=fresh;review+=group.length-fresh;
  }
  return {ids,capacity,remaining,target,added,review,speed,over,completed};
}
