// 原句始终取自题库。句子分段、定位和听写核对均在设备上完成。
export const wordPattern=/[A-Za-z]+(?:[’'-][A-Za-z]+)*/g;
const tokens=s=>(s.normalize('NFKC').toLowerCase().replaceAll('’',"'").match(/[a-z]+(?:'[a-z]+)*|[0-9]+(?:[.,][0-9]+)*/g)||[]);
const ignored=new Set('a an the this these that those is are it its but and or so than for to of we you he she in be at on as they i his him her me our by my your with do did does would could should can about which what who why when where how according passage writer author text following most true false choose question answer correct from has have as was were had will may there their not all some'.split(' '));
export function sentences(text){
  let parser;
  try{parser=new Intl.Segmenter('en',{granularity:'sentence'})}catch{}
  const result=[];
  for(const line of text.split(/\r?\n+/)){
    if(!line.trim())continue;
    const segments=parser?Array.from(parser.segment(line),s=>s.segment):line.split(/(?<=[.?!。？！])\s+/);
    for(const segment of segments){
      const part=segment.trim();
      if(!part)continue;
      // 保留常见英文称呼和缩写，避免把人名拆开。
      if(result.length&&/\b(?:Prof|Mrs|Ms|Mr|Dr|St|e\.g|i\.e)\.$/i.test(result[result.length-1]))result[result.length-1]+=' '+part;
      else result.push(part);
    }
  }
  return result;
}
export function evidence(q,lines){
  const normalize=s=>tokens(s).join(' ');
  const explanation=normalize(q.explanation||'');
  const option=(q.options||[]).filter(o=>String(q.answer||'').includes(o.key)).map(o=>o.text).join(' ');
  const keep=s=>new Set(tokens(s).filter(w=>!ignored.has(w)&&w.length>1));
  const answer=keep(option),stem=keep(q.stem||''),frequency=new Map();
  const terms=lines.map(keep);
  for(const row of terms)for(const token of row)frequency.set(token,(frequency.get(token)||0)+1);
  const scores=lines.map((line,i)=>{
    const phrase=normalize(line);
    const quoted=phrase.length>=16&&phrase.split(' ').length>=4&&(' '+explanation+' ').includes(' '+phrase+' ');
    const matches=[...terms[i]].filter(t=>answer.has(t)||stem.has(t));
    const score=matches.reduce((n,t)=>n+((answer.has(t)?2:0)+(stem.has(t)?1:0))*
      (1+Math.log((lines.length+1)/(frequency.get(t)+1))),0);
    return {i,quoted,matches,score:quoted?10000+score:score};
  }).sort((a,b)=>b.score-a.score);
  const best=scores[0];
  if(!best||!best.quoted&&(best.matches.length<2||best.score<=scores[1]?.score))return null;
  return best;
}

// 用最短编辑序列标出漏词、多写和拼写错误。单词本身只忽略大小写与标点。
export function checkWords(expected,actual){
  const a=tokens(expected),b=tokens(actual);
  if(!a.length)return {unsupported:true};
  if(a.length>240||b.length>320)return {long:true,ok:a.join(' ')===b.join(' ')};
  const d=Array.from({length:a.length+1},()=>new Uint16Array(b.length+1));
  for(let i=0;i<=a.length;i++)d[i][0]=i;
  for(let j=0;j<=b.length;j++)d[0][j]=j;
  for(let i=1;i<=a.length;i++)for(let j=1;j<=b.length;j++){
    d[i][j]=a[i-1]===b[j-1]?d[i-1][j-1]:1+Math.min(d[i-1][j-1],d[i-1][j],d[i][j-1]);
  }
  const edits=[];
  let i=a.length,j=b.length;
  while(i||j){
    if(i&&j&&a[i-1]===b[j-1]){i--;j--;continue}
    if(j&&d[i][j]===1+d[i][j-1])edits.push(['多写',b[--j]]);
    else if(i&&d[i][j]===1+d[i-1][j])edits.push(['漏写',a[--i]]);
    else edits.push(['应为',a[--i],b[--j]]);
  }
  return {ok:!edits.length,edits:edits.reverse()};
}
