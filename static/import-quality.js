import { $, $$, api, btn, chips, dismiss, esc, number, sheet, state, top } from './kit.js';
import { unpack } from './english.js';

// 疑点只影响预检显示。每次修正后重新计算，不写进题干、解析或提交的来源信息。
const kinds={gap:'题号跳号',explain:'答案与解析矛盾',option:'选项缺项或重复',missing:'缺答案',conflict:'同题异答',duplicate:'重复题',blocked:'待修整组',invalid:'其他错误'};
const choices=new Set(['single','multiple','reading','cloze','listening','word_bank']);
const normal=s=>String(s||'').normalize('NFKC').trim();
const judge=new Map([['正确','对'],['对','对'],['错误','错'],['错','错'],['√','对'],['×','错']]);
const letters=value=>[...new Set(value.toUpperCase().match(/[A-Z]/g))].sort().join(',');
function conclusion(r){
  if(!r.explanation||!r.answer||r.qtype!=='judge'&&(!choices.has(r.qtype)||r.qtype==='word_bank'))return '';
  if(!/选|答案/.test(r.explanation))return '';
  // 只采信独立且明确的结论。“误选 B”“B 项不正确”和对其他选项的讨论不能据此判为矛盾。
  const re=/(?:^|[。!?;,\n])\s*(?:故|因此|所以|综上所述)?\s*(?:本题)?(?:正确答案|答案|正确选项|(?:应|故|因此|所以|本题)选择?)\s*(?:应为|应是|为|是)?\s*:?\s*(?:选项)?\s*([A-Z](?:[、,和与及 \t]*[A-Z]){0,25}|正确|错误|对|错|√|×)\s*(?:项)?(?=$|[。!?;\n.]|,\s*(?:因为|根据|原因|理由))/gi;
  const text=normal(r.explanation);
  let match,found='';
  while((match=re.exec(text))){
    const value=r.qtype==='judge'?judge.get(match[1]):letters(match[1]);
    if(!value||found&&found!==value)return '';
    if(r.qtype!=='judge'&&(r.qtype!=='multiple'&&value.length!==1||
        value.split(',').some(k=>!r.options.some(o=>o.key===k))))return '';
    found=value;
  }
  return found&&found!==(r.qtype==='judge'?r.answer:letters(r.answer))?found:'';
}
function sequence(n){
  if(!n)return 0;
  const value=normal(n).match(/^(?:第\s*)?\(?(\d{1,8})\)?(?:\s*题)?$/);
  return value?Number(value[1]):0;
}
function optionIssue(r){
  if(!choices.has(r.qtype))return '';
  const seen=new Map(),keys=new Set(),notes=[];
  let last=-1;
  for(const opt of r.options||[]){
    const key=opt.key;
    if(!/^[A-Z]$/.test(key))continue;
    if(keys.has(key))notes.push(key+' 编号重复');
    keys.add(key);
    last=Math.max(last,key.charCodeAt(0)-65);
    const text=normal(opt.text).replace(/\s+/g,' ');
    if(!text)notes.push(key+' 缺少内容');
    else if(seen.has(text))notes.push(seen.get(text)+' 和 '+key+' 内容相同');
    else seen.set(text,key);
  }
  const missing=[];
  for(let i=0;i<=last;i++){
    const k=String.fromCharCode(65+i);
    if(!keys.has(k))missing.push(k);
  }
  if(missing.length)notes.unshift('缺少选项 '+missing.join('、'));
  if(keys.size<2)notes.push('可用选项不足两项');
  if(!r.answer&&r.raw_answer){
    const text=normal(r.raw_answer).toUpperCase();
    if(/^[A-Z](?:[A-Z,;、 ]*[A-Z])?$/.test(text)){
      const absent=letters(text).split(',').filter(k=>!keys.has(k)&&!missing.includes(k));
      if(absent.length)notes.push('找不到答案对应的选项 '+absent.join('、'));
    }
  }
  return notes.slice(0,3).join('。');
}

export function qualityIndex(p){
  const issues={quality:new Set()};
  for(const key of Object.keys(kinds))issues[key]=new Set();
  p.issues=issues;
  p.evidence=new Map();
  p.initialRows??=new Map();
  let previous=0,lastPassage='';
  function note(i,kind,message='',peer){
    issues[kind].add(i);
    issues.quality.add(i);
    if(!p.evidence.has(i))p.evidence.set(i,[]);
    p.evidence.get(i).push({kind,message,peer});
  }
  return {
    scan(r,i,passage){
      const n=sequence(r.original_no),before=p.rows[i-1];
      if(previous&&n>previous+1&&before.chapter===r.chapter&&passage===lastPassage){
        const gap=previous+2===n?String(n-1):(previous+1)+' 至 '+(n-1);
        note(i,'gap','上一题为 '+previous+'，本题为 '+n+'，请核对原题号 '+gap+' 是否遗漏。',i-1);
      }
      previous=n;lastPassage=passage;
      const stated=conclusion(r);
      if(stated)note(i,'explain','答案栏为 '+r.answer+'，解析中明确写的是 '+stated+'。请以原文为准。');
      const problem=optionIssue(r);
      if(problem||r.warnings?.some(w=>w.startsWith('选项编号')&&w.includes('重复')))note(i,'option',problem);
      if(!String(r.answer||r.raw_answer||'').trim())note(i,'missing');
      if(r.status==='error'&&!issues.quality.has(i))note(i,'invalid');
    },
    pair(kind,i,j){
      note(i,kind,'',j);
      if(!issues[kind].has(j))note(j,kind,'',i);
    }
  };
}

export function qualityPanel(p){
  const issue=p.issues,amount=issue.quality.size;
  const filters=Object.entries(kinds).filter(([k])=>issue[k].size).map(([k,v])=>[k,v+' '+number(issue[k].size)]);
  if(!amount&&!filters.length)return p.rows.length?'<p class="quality-clean">导入质量报告 · 未发现明显疑点，仍请抽查原文。</p>':'';
  const all=amount?[['quality','全部疑点 '+number(amount)]]:[];
  return '<section class="quality-panel surface"><h2>导入质量报告</h2>'+
    '<p>按分类核对全卷。疑点仅作提醒，不会改题或改变勾选。同一题可能有多项提醒。</p>'+
    chips('previewFilter',[...all,...filters],p.filter,'','quality-filters')+'</section>';
}
export function qualityNotes(p,index){
  const messages=(p.evidence.get(index)||[]).filter(v=>v.message);
  return messages.length?'<div class="quality-notes">'+messages.map(v=>'<p><strong>'+kinds[v.kind]+'</strong> '+esc(v.message)+'</p>').join('')+'</div>':'';
}
function peers(p,i){
  const peers=(p.evidence.get(i)||[]).filter(v=>Number.isInteger(v.peer));
  const focused=peers.filter(v=>v.kind===p.filter);
  return [...new Set((focused.length?focused:peers).map(v=>v.peer))];
}
export function compareLink(p,i){
  const related=peers(p,i);
  const label=related.length?'对照第 '+(related[0]+1)+' 题'+(related.length>1?'等':''):
    p.edits.has(i)||p.kind==='ai'?'查看初次识别':'对照原文';
  return btn('compareSource',label,'file','plain mini quality-link','data-index="'+i+'"');
}
const original=(p,i)=>p.initialRows.get(i)||p.rows[i];
function recognized(r){
  const {stem,passage}=unpack(r);
  return [r.raw_type,passage,stem,...(r.options||[]).map(o=>o.key+'. '+o.text),
    '答案　'+(r.raw_answer||r.answer||'未填写'),r.explanation&&'解析　'+r.explanation].filter(Boolean).join('\n');
}
function excerpt(p,i){
  // 大文本首次对照时只索引题目起始位置，不为全部题目复制源文本。
  if(!p.offsets){
    const offsets=p.offsets=new Uint32Array(p.rows.length+1);
    const sep=p.kind==='csv'?/\r\n?|\n/g:/\n/g;
    let line=1;
    for(let k=0;k<p.rows.length;k++){
      while(line<p.rows[k].row){
        if(!sep.exec(p.content)){sep.lastIndex=p.content.length;line=p.rows[k].row;break;}
        line++;
      }
      offsets[k]=sep.lastIndex;
    }
    offsets[p.rows.length]=p.content.length;
  }
  const start=p.offsets[i],end=p.offsets[i+1];
  return p.content.slice(start,Math.min(end,start+12000)).trim()+(end-start>12000?'…（节选）':'');
}

async function load(p,index,root){
  const r=original(p,index);
  let text='';
  if(p.kind!=='ai'){
    if(p.content)text=excerpt(p,index);
    else if(p.ticket)try{text=(await api('import/original',{ticket:p.ticket,index})).text||'';}catch{}
  }
  if(!root.isConnected||state.preview!==p)return;
  $('small',root).textContent=text?(p.kind==='xlsx'?'原表格中的题目列':'原文节选'):
    p.kind==='ai'?'初次识别的内容':'原文暂不可用，以下是初次识别的内容';
  $('pre',root).textContent=text||recognized(r);
}
function position(row,i){
  return ['第 '+(i+1)+' 题',row.original_no&&'原题号 '+row.original_no,row.location||'第 '+row.row+' 行'].filter(Boolean).join(' · ');
}
const panel=i=>'<div class="quality-source" data-original="'+i+'"><small>正在读取原文…</small><pre></pre></div>';
export function compareSource(p,i,edit){
  const ids=[i,...peers(p,i)];
  const parts=ids.map(id=>{
    const r=p.rows[id];
    return '<article><strong>'+esc(position(r,id))+'</strong><p>当前答案　'+esc(r.answer||r.raw_answer||'未填写')+'</p>'+
      qualityNotes(p,id)+panel(id)+(id!==i?btn('reviseSource','修正第 '+(id+1)+' 题','edit','plain mini','data-index="'+id+'"'):'')+'</article>';
  }).join('');
  const ctx=sheet('核对题目',parts,{cls:'quality-sheet',footer:btn('dismiss','返回','','subtle')+btn('reviseSource','修正本题','','primary','data-index="'+i+'"')});
  for(const root of $$('[data-original]',ctx.el))load(p,+root.dataset.original,root);
  ctx.revise=el=>{
    if(p!==state.preview||top()!==ctx)return;
    dismiss();
    edit(el);
  };
}
export function editorSource(p,i){
  const body=$('.sheet-body',top().el);
  body.insertAdjacentHTML('afterbegin','<details class="quality-editor"><summary>对照原文 · '+esc(position(p.rows[i],i))+'</summary>'+qualityNotes(p,i)+panel(i)+'</details>');
  const details=$('.quality-editor',body);
  details.ontoggle=()=>{
    if(!details.open)return;
    details.ontoggle=null;
    load(p,i,$('[data-original]',details));
  };
}
