// 只在原文里找依据，不尝试从选项或解析生成缺失的文本。
export function sentences(text){
  if(!text)return [];
  const s=text.trim();
  const rows=globalThis.Intl?.Segmenter
    ? Array.from(new Intl.Segmenter('en',{granularity:'sentence'}).segment(s),x=>x.segment)
    : s.match(/[^.!?。！？\n]+[.!?。！？]*/g)||[];
  return rows.flatMap(row=>row.split(/\r?\n/)).map(t=>t.trim()).filter(Boolean);
}
const tokens=text=>text.match(/[a-z0-9_]+|[\s]+|[^a-z0-9_\s]/giu)||[];
// 标出条件与用词的差异。按词频相消，不为长文章构造两两比较矩阵。
export function difference(left,right){
  const counts=new Map();
  for(const token of tokens(right))counts.set(token,(counts.get(token)||0)+1);
  const runs=[];
  for(const token of tokens(left)){
    const n=counts.get(token)||0,changed=!n&&!!token.trim();
    if(n)counts.set(token,n-1);
    const tail=runs[runs.length-1];
    if(tail?.changed===changed)tail.text+=token;
    else runs.push({text:token,changed});
  }
  return runs;
}
export function maskWord(line,word){
  const w=word.trim().toLowerCase();
  if(!w)return '';
  let hit=false;
  const masked=line.replace(/[a-z]+(?:['’-][a-z]+)*/gi,token=>{
    if(token.toLowerCase()!==w)return token;
    hit=true;
    return '________';
  });
  return hit?masked:'';
}
export const lines=s=>s.split(/\r?\n/).map(x=>x.trim()).filter(Boolean);
export function traceRows(text){
  const block=text?.match(/(?:^|\n)【推演】\s*([\s\S]*?)(?=\n【|$)/)?.[1];
  const rows=lines(block||'').map(s=>s.split('|').map(x=>x.trim()));
  return rows.length>1&&rows[0].length<=8&&rows.every(r=>r.length===rows[0].length)?rows:[];
}
export function compareSteps(rows,data){
  for(let i=0;i<rows.length;i++){
    for(let j=0;j<rows[i].length;j++){
      if(rows[i][j]!==data[i]?.[j]?.trim())return {i,j,expected:rows[i][j]};
    }
  }
  if(data.length>rows.length)return {i:rows.length,j:0,expected:'已结束'};
  return null;
}
