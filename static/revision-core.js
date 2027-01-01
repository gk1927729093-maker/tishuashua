// 预测只使用已提交作答、题型与材料分组。保留每篇完整材料，按题型的近期速度计时。
const clampSpeed=s=>Math.min(300,Math.max(3,Math.round(s||30)));
export function workload(q,focus='steady'){
  const done=new Set(q.done),today=new Set(q.today),flags=new Set(q.doubt),due=new Set(q.due);
  const speed=clampSpeed(q.seconds),units=[];
  let count=0,fresh=0,total=0;
  for(const ids of q.units){
    const n=ids.filter(id=>!done.has(id)).length;
    let rank=0,cost=0;
    for(const id of ids){
      cost+=clampSpeed(q.by_type?.[q.kinds?.[id]]||speed);
      if(today.has(id))continue;
      rank=Math.max(rank,(due.has(id)?80:0)+(flags.has(id)?40:0)+(q.wrong[id]?20+Math.min(15,q.wrong[id]):0));
    }
    if(!n&&!rank)continue;
    if(n&&focus==='coverage')rank+=200;
    if(n&&!rank&&focus==='steady')rank=25;
    units.push({ids,n,rank,cost,wait:ids.some(id=>today.has(id))});
    count+=ids.length;fresh+=n;total+=cost;
  }
  units.sort((a,b)=>Number(a.wait)-Number(b.wait)||b.rank-a.rank);
  return {units,count,fresh,total,speed};
}

// 先求按优先顺序整组排入日历的最小整分钟预算，再给今天分配题组。第一天单独扣除已用秒数。
export function project(work,{days,minutes,used=0,offToday=false,skip=0,available=Infinity}){
  const slots=Math.max(0,days-(offToday?1:0)-skip);
  const today=cap=>offToday?0:Math.max(0,Math.min(available,cap-used));
  const after=Math.max(0,slots-(offToday?0:1));
  function pack(budget,details=false){
    const cap=budget*60,plan={count:0,first:[],seconds:0,fresh:0};
    let left=today(cap),daysLeft=after,day=0;
    for(const unit of work.units){
      if(unit.cost>left||(!day&&unit.wait)){
        if(unit.cost>cap||!daysLeft){
          if(!details)return false;
          continue;
        }
        daysLeft--;day++;left=cap;
      }
      left-=unit.cost;
      plan.count+=unit.ids.length;
      if(details&&!day){
        plan.first.push(unit);
        plan.seconds+=unit.cost;plan.fresh+=unit.n;
      }
    }
    return details?plan:true;
  }
  let lo=1,hi=721;
  while(lo<hi){
    const mid=(lo+hi)>>1;
    if(pack(mid))hi=mid;else lo=mid+1;
  }
  const need=work.count?lo:0;
  const possible=pack(minutes,true);
  const pace=need&&need<minutes?pack(need,true):possible;
  const ids=pace.first.flatMap(g=>g.ids);
  return {slots,need,ids,added:pace.fresh,seconds:pace.seconds,review:ids.length-pace.fresh,
    covered:possible.count,shortfall:work.count-possible.count,limit:today(minutes*60),speed:work.speed};
}

// 只归并有文字依据的考点。保留 C++、C#、正负号等有意义的标点。
const clean=s=>String(s||'').normalize('NFKC').trim().replace(/^(?:本题)?(?:知识点|考点|考查|考察)(?:\s*[:：]\s*|\s+)/,'').trim();
export const topicKey=s=>clean(s).toLowerCase().replace(/\s+/g,' ').replace(/([\u3400-\u9fff])\s+(?=[\u3400-\u9fff])/g,'$1').replace(/[。；;]+$/u,'').trim();
const questionKey=s=>topicKey(s).replace(/^(?:第\s*)?\d{1,4}\s*(?:题[、.:]?|[、:]|\.(?!\d))\s*/,'')
  .replace(/[\s?？。!，,()（）“”‘’_]/g,'');
const useful=s=>s&&s.length<=80&&!/^(?:其他|无|未分类|未知|综合|基础知识|默认|暂无|未命名|选项|答案|下列.+|第?\d+[章节题]?|[一二三四五六七八九十]+|单选题?|多选题?|判断题?|阅读理解|填空题?|听力|完形填空|翻译|true|false|null|none|n\/a)$/i.test(s);
function topics(q){
  const tags=(q.knowledge||[]).map(clean).filter(useful);
  if(tags.length)return [tags,'题库标注'];
  const stem=(q.stem||'').replace(/^\s*(第?\d+[题.、:：]\s*)/,'');
  for(const [s,rule] of [
    [q.hint||'',/(?:本题(?:主要)?考[查察]|考点|知识点)\s*[:：]?\s*(?:了|的是)?\s*([^。:：、，,；;！!\n]{2,30})/],
    [stem,/《([^》\n]{2,36})》/],
    [stem,/[“「『]([^”」』\n]{2,24})[”」』]/],
    [stem,/(?:关于|有关|根据|对于)([^。:：、，,；;！!？?\n]{2,22}?)(?=的(?:下列|表述|说法|叙述|描述|理解|特点|原理)|[，,。？?]|下列|说法|正确|错误)/],
    [stem,/^(?:简述|请简述|试述|什么是|何谓|试说明|如何理解|请说明|解释一下)([^。:：、，,；;！!？?\n]{2,22})/],
    [stem,/^([\u3400-\u9fffA-Za-z0-9·]{2,16}?)(?:是指|指的是|的(?:主要|基本|核心|本质|根本)?(?:含义|特征|特点|内容|作用|目的|原则|意义|任务|性质|标准|定义|原因|条件|要求|区别))/]
  ]){
    const match=s.match(rule),label=match&&clean(match[1]);
    if(useful(label))return [[label],'原文提取'];
  }
  return [[q.chapter?.trim()||'未标注考点'],'按章节'];
}
const risk=q=>Math.min(20,q.wrong)*5+(q.flagged?9:0)+(q.attempts?1-q.correct/q.attempts:0);
export function outline(items){
  const map=new Map(),byId=new Map();
  for(const q of items){
    const [labels,source]=topics(q);
    const item={...q,identity:questionKey(q.stem),groups:[],risk:risk(q)};
    byId.set(q.id,item);
    for(const name of labels){
      const key=(source==='按章节'?'c':'k')+':'+topicKey(name);
      if(item.groups.includes(key))continue;
      item.groups.push(key);
      let group=map.get(key);
      if(!group){
        group={name,key,source,rows:[],attempts:0,correct:0,wrong:0,flagged:0,risk:0};
        map.set(key,group);
      }
      if(group.source!==source)group.source='标注与原文';
      group.rows.push(item);
      group.attempts+=q.attempts;group.correct+=q.correct;group.wrong+=Number(q.wrong>0);group.flagged+=Number(q.flagged);
      group.risk+=item.risk;
    }
  }
  const groups=[...map.values()];
  for(const g of groups){
    g.rows.sort((a,b)=>b.risk-a.risk);
    g.weak=g.attempts>=2&&g.correct/g.attempts<0.8;
    g.topic=g.source!=='按章节';
    g.distinct=g.topic&&new Set(g.rows.map(q=>q.identity).filter(Boolean)).size>1;
    g.search=topicKey(g.name)+' '+g.rows.map(q=>topicKey(q.stem)).join(' ');
  }
  groups.sort((a,b)=>Number(b.topic)-Number(a.topic)||Number(b.weak)-Number(a.weak)||b.risk-a.risk||
    Number(b.distinct)-Number(a.distinct)||b.rows.length-a.rows.length);
  return {groups,map,byId};
}

// 已看过对照答案的题不进入本轮复测。优先没见过的题，随后重试前次没通过的题。
export function alternatives(group,original,seen={},revealed=[]){
  if(!group?.topic||!original?.identity)return [];
  const exclude=new Set([original.identity,...revealed.map(r=>r.identity)]);
  const rows=group.rows.filter(q=>q.identity&&!exclude.has(q.identity));
  const tier=q=>!seen[q.id]&&!q.attempts?0:!seen[q.id]?.ok?1:2;
  rows.sort((a,b)=>tier(a)-tier(b)||(seen[a.id]?.at||0)-(seen[b.id]?.at||0)||b.risk-a.risk);
  return rows.filter(q=>{
    if(exclude.has(q.identity))return false;
    exclude.add(q.identity);return true;
  });
}
export function lastSheet(model){
  const all=[...model.byId.values()],used=new Set(),out=[];
  function push(q,reason,group){
    if(!q||used.has(q.id))return false;
    used.add(q.id);
    const topic=group||q.groups.map(k=>model.map.get(k)).find(g=>g?.distinct)||model.map.get(q.groups[0]);
    out.push({q,reason,group:topic});return true;
  }
  const errors=all.filter(q=>q.wrong>0).sort((a,b)=>b.wrong-a.wrong||b.risk-a.risk);
  const doubts=all.filter(q=>q.flagged).sort((a,b)=>b.risk-a.risk);
  for(const q of errors.slice(0,4))push(q,'错 '+q.wrong+' 次'+(q.flagged?' · 存疑':''));
  let n=0;
  for(const q of doubts)if(push(q,'仍然存疑')&&++n===3)break;
  n=0;
  for(const g of model.groups){
    if(!g.topic||!g.weak)continue;
    const q=g.rows.find(x=>x.attempts>x.correct&&!used.has(x.id));
    if(push(q,'薄弱考点 · 答对 '+g.correct+'/'+g.attempts+' 次',g)&&++n===3)break;
  }
  return out;
}
