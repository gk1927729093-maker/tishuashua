import { $, actions, btn, dismiss, esc, sheet, state, top, toast } from './kit.js';
import {dayKey} from './season-core.js';

// 头部只记录分段长度和校验值。录音直接切片，避免把音频和学习数据一起转为 Base64 常驻内存。
const MB=1024*1024, maxAudio=80*MB, maxBody=38*MB;
const invalid=()=>Error('文件不完整或格式不符，未写入本机资料。');
let pendingAudio=[], audioOwner;
const audioMime={mp3:'audio/mpeg',m4a:'audio/mp4',wav:'audio/wav',ogg:'audio/ogg',opus:'audio/ogg',aac:'audio/aac',flac:'audio/flac',webm:'audio/webm'};
const suffix=name=>String(name).split('.').pop().toLowerCase();
const title=name=>String(name).replace(/[^\p{L}\p{N} ._（）()-]/gu,'_').slice(-100).replace(/^\.+/,'');
const bytes=async b=>new Uint8Array(await b.arrayBuffer());
async function hash(blob){
  if(!window.crypto?.subtle)throw Error('请先更新系统 WebView，再校验迁移文件。');
  const h=await crypto.subtle.digest('SHA-256',await blob.arrayBuffer());
  return Array.from(new Uint8Array(h),x=>x.toString(16).padStart(2,'0')).join('');
}
function chooseAudio(){
  const ctx=sheet('随迁原始录音',`<p class="body-copy">听力原文件由系统保管，可从手机选取要一起带走的录音。最多 12 个文件，合计不超过 80 MB。</p>
    <input hidden id="takeAudio" type="file" multiple accept="audio/*">
    ${btn('pickAudio','选择录音','folder','subtle full')}
    <p id="audioFiles" class="hint-gap" role="status">未选录音，只保存学习资料</p>`,
    {footer:btn('audioReady','继续保存','download','primary full')});
  const input=$('#takeAudio',ctx.el);
  ctx.audio=[];
  input.onchange=()=>{
    const list=[...input.files],size=list.reduce((n,f)=>n+f.size,0);
    const ok=list.length<=12&&size<=maxAudio&&list.every(f=>f.size&&Object.prototype.hasOwnProperty.call(audioMime,suffix(f.name)));
    ctx.audio=ok?list:[];
    $('#audioFiles',ctx.el).textContent=ok?(list.length?`已选 ${list.length} 段，共 ${(size/MB).toFixed(1)} MB`:'未选录音，只保存学习资料'):'录音数量、格式或大小不符合要求，请重新选择。';
    $('[data-act=audioReady]',ctx.el).disabled=!ok;
  };
  return ctx.done;
}
async function writeFile(blob,name,uid){
  if(uid!==state.profile)throw Error('当前学习空间已切换');
  const bridge=window.TssUI;
  if(!bridge){
    const url=URL.createObjectURL(blob),a=document.createElement('a');
    a.href=url;a.download=name;a.click();
    setTimeout(()=>URL.revokeObjectURL(url),60000);return;
  }
  if(!bridge.beginArchive?.(name,blob.size))throw Error('无法准备文件，请检查剩余空间或稍后重试。');
  try{
    for(let i=0;i<blob.size;i+=192*1024){
      const chunk=await bytes(blob.slice(i,i+192*1024));
      let raw='';
      for(let k=0;k<chunk.length;k+=8192)raw+=String.fromCharCode(...chunk.subarray(k,k+8192));
      if(state.profile!==uid||!bridge.appendArchive(btoa(raw)))throw Error('文件未保存，请确认学习空间与剩余空间。');
    }
    await new Promise((resolve,reject)=>{
      window.tssArchiveDone=code=>{
        delete window.tssArchiveDone;
        if(code===1)resolve();
        else reject(Error(code===0?'已取消保存':'未能写入，请重新选择位置。'));
      };
      if(!bridge.saveArchive()){delete window.tssArchiveDone;reject(Error('无法打开文件保存窗口。'));}
    });
  }catch(e){bridge.cancelArchive();throw e;}
}

export async function savePortable(bundle){
  const uid=state.profile,files=await chooseAudio();
  if(!files)throw Error('已取消导出');
  const body=new Blob([JSON.stringify(bundle)]);
  if(body.size>maxBody)throw Error('迁移文件过大，请先取消配图。');
  const parts=[body,...files], manifest=[];
  for(const file of parts){
    manifest.push({n:file===body?'data':title(file.name),size:file.size,sum:await hash(file)});
  }
  const meta=new TextEncoder().encode(JSON.stringify(manifest));
  const header=new Uint8Array([84,83,83,50,0,0,0,0]); // TSS2
  new DataView(header.buffer).setUint32(4,meta.length,true);
  await writeFile(new Blob([header,meta,...parts]),'题刷刷-'+dayKey()+'.tssbackup',uid);
}
export async function readPortable(file){
  pendingAudio=[];audioOwner=state.profile;
  if(!file||file.size<8||file.size>maxBody+maxAudio+16392)throw invalid();
  try{
    const h=new DataView(await file.slice(0,8).arrayBuffer());
    if(h.getUint32(0)!==0x54535332){
      if(file.size>maxBody)throw invalid();
      const raw=JSON.parse(await file.text());
      if(typeof raw.body!=='string'||typeof raw.sha256!=='string')throw invalid();
      return raw;
    }
    let pos=8+h.getUint32(4,true);
    if(pos>16392||pos>file.size)throw invalid();
    const meta=JSON.parse(await file.slice(8,pos).text()),audio=[];
    if(!Array.isArray(meta)||!meta.length||meta.length>13)throw invalid();
    let data,total=0;
    for(const [i,p] of meta.entries()){
      if(!Number.isSafeInteger(p.size)||p.size<1||pos+p.size>file.size||typeof p.n!=='string'||p.n.length>100)throw invalid();
      if(i===0?(p.n!=='data'||p.size>maxBody):(!Object.prototype.hasOwnProperty.call(audioMime,suffix(p.n))||(total+=p.size)>maxAudio))throw invalid();
      const block=file.slice(pos,pos+p.size,i?audioMime[suffix(p.n)]:'application/json');
      if(await hash(block)!==p.sum)throw invalid();
      if(i===0)data=JSON.parse(await block.text());
      else audio.push({blob:block,name:title(p.n)});
      pos+=p.size;
    }
    if(pos!==file.size||typeof data?.body!=='string'||audioOwner!==state.profile)throw invalid();
    pendingAudio=audio;
    return data;
  }catch{throw invalid();}
}
export async function offerAudio(){
  const files=pendingAudio,uid=audioOwner;pendingAudio=[];
  if(!files.length||uid!==state.profile)return;
  const ctx=sheet('保存听力录音',`<p class="body-copy">将需要的录音另存到手机。在听力题中选择对应音频即可继续使用。</p>
    ${files.map(({name},i)=>btn('audioSave',name,'download','soft full',`data-pos="${i}"`)).join('')}`);
  ctx.save=async i=>{
    if(state.profile!==uid||!files[i])return;
    await writeFile(files[i].blob,files[i].name,uid);
    toast('已提交保存');
  };
}
actions({pickAudio:()=>$('#takeAudio',top().el).click(),audioReady:()=>dismiss(top().audio),
  audioSave:el=>top()?.save?.(Number(el.dataset.pos))});
