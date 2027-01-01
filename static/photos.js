import { $, $$, api, actions, ask, esc, btn, sheet, dismiss, top, area, field, select, toast, fail, state, loading } from './kit.js';

const tap=(key,title,style='soft mini',i=0)=>btn('photo',title,'',style,`data-photo="${key}" data-i="${i}"`);
const photo=(data,alt,cls='source-page')=>`<img class="${cls}" src="${esc(data)}" alt="${esc(alt)}" decoding="async">`;
const picker=`<input type="file" accept="image/*" capture="environment" class="shoot" hidden>
  <input type="file" accept="image/*" class="album" multiple hidden>`;
actions({photo:el=>top()?.photo?.(el.dataset.photo,+el.dataset.i),scanSource:el=>matchPage(+el.dataset.index)});
function bind(ctx,onFiles,multiple=true){
  for(const control of $$('.shoot,.album',ctx.el)){
    if(!multiple)control.multiple=false;
    control.onchange=async()=>{
      const files=Array.from(control.files);control.value='';
      if(files.length)try{await onFiles(files);}catch(e){fail(e);}
    };
  }
}
async function encode(source,crop=[0,0,0,0]){
  if(source.size>24*1024*1024)throw Error('单张原图不能超过 24 MB');
  const image=new Image(),uri=typeof source==='string'?source:URL.createObjectURL(source);
  try{
    image.src=uri;
    await image.decode().catch(()=>{throw Error('图片读取失败，请使用 JPG、PNG 或 WebP');});
    const canvas=document.createElement('canvas'),w=image.naturalWidth,h=image.naturalHeight;
    const [top,right,bottom,left]=crop,sw=w*(100-left-right)/100,sh=h*(100-top-bottom)/100;
    const scale=Math.min(1,1800/Math.max(sw,sh));
    canvas.width=Math.round(sw*scale);canvas.height=Math.round(sh*scale);
    const g=canvas.getContext('2d',{alpha:false});
    g.fillStyle='#fff';g.fillRect(0,0,canvas.width,canvas.height);
    g.drawImage(image,w*left/100,h*top/100,sw,sh,0,0,canvas.width,canvas.height);
    const jpg=await new Promise(resolve=>canvas.toBlob(resolve,'image/jpeg',.87));
    canvas.width=canvas.height=0;
    if(!jpg||jpg.size>2097152)throw Error('压缩后图片仍然过大，请先截取题目部分');
    return await new Promise((resolve,reject)=>{
      const reader=new FileReader();reader.onload=()=>resolve(reader.result);
      reader.onerror=()=>reject(Error('图片转换失败'));reader.readAsDataURL(jpg);
    });
  }finally{image.removeAttribute('src');if(typeof source!=='string')URL.revokeObjectURL(uri);}
}
function cropPage(data){
  const ctx=sheet('裁剪图片',photo(data,'裁剪预览')+`<div class="crop-grid">${['上','右','下','左'].map(edge=>`<label>${edge}<input type="range" min="0" max="85" value="0" aria-label="裁去${edge}边"><output>0%</output></label>`).join('')}</div>`,
    {footer:btn('dismiss','取消','','subtle')+tap('done','保留选区','primary')});
  const controls=$$('input',ctx.el),values=()=>controls.map(el=>Number(el.value));
  controls.forEach((el,i)=>el.oninput=()=>{
    el.value=Math.min(+el.value,94-Number(controls[(i+2)%4].value));
    el.nextElementSibling.textContent=el.value+'%';
    $('img',ctx.el).style.clipPath='inset('+values().map(v=>v+'%').join(' ')+')';
  });
  ctx.photo=async()=>{
    const jpg=await encode(data,values());
    if(ctx===top())dismiss(jpg);
  };
  return ctx.done;
}
function enlarge(data){
  sheet('查看图片',photo(data,'原图','large-page'),{cls:'image-zoom',footer:btn('dismiss','返回')});
}
function matchPage(index){
  const p=state.preview,scans=p.scans;
  const options=scans.images.map((img,i)=>[i+1,'第 '+(i+1)+' 页'+(scans.answers[i]?' · 答案页':'')]);
  const ctx=sheet('对照原图',field('题目起始页',select('sheetNo',[[0,'不关联来源页'],...options],scans.source[index]))+
     '<div class="page-box"></div>'+`<p class="lab-copy">${esc(p.rows[index].stem)}</p>`,
     {cls:'workbench',footer:btn('dismiss','取消','','subtle')+tap('set','确认页码','primary')});
  const pick=$('#sheetNo',ctx.el);
  pick.onchange=()=>{
    const data=scans.images[+pick.value-1];
    $('.page-box',ctx.el).innerHTML=data?photo(data,'来源页')+tap('zoom','放大查看'):'';
  };pick.onchange();
  ctx.photo=key=>{
    if(key==='zoom')return enlarge(scans.images[+pick.value-1]);
    if(scans.answers[+pick.value-1])return toast('请选择题目所在页');
    scans.source[index]=+pick.value;
    const b= document.querySelector('[data-act=scanSource][data-index="'+index+'"] span');
    if(b)b.textContent=+pick.value?'对照第 '+pick.value+' 页':'选择来源页';
    dismiss();
  };
}

export async function collect(files,preview){
  const pages=[];
  const ctx=sheet('拍照收题',picker+`<small>逐页拍摄或从相册添加。先裁掉姓名等隐私信息，再决定是否使用云端识别。</small>
    <div class="photo-pages"></div><div class="between">${tap('shoot','继续拍照')}${tap('album','相册多选')}</div>
    <label class="card-line"><input type="checkbox" id="keepPages">本机保留新增题目的来源页</label>
    <details><summary>手动整理 · 离线可用</summary>${field('对照图片输入题目',area('typed','','1. 水在标准大气压下 100℃ 沸腾。\n答案：对',6))}${tap('text','本地预检')}</details>`,
    {cls:'workbench',footer:tap('ai','预览 AI 识别范围','primary')});
  const list=$('.photo-pages',ctx.el);
  let busy=false;
  function paint(){
    list.innerHTML=pages.map(({image,answer},i)=>`<article><button class="thumb" data-act="photo" data-photo="zoom" data-i="${i}">${photo(image,'第 '+(i+1)+' 页','')}</button>
       <div><b>第 ${i+1} 页</b>${tap('role',answer?'答案页':'题目页',answer?'soft mini':'plain mini',i)}<div>
       ${tap('crop','裁边','plain mini',i)}${i?tap('up','上移','plain mini',i):''}${tap('remove','移除','plain mini red',i)}</div></div></article>`).join('')||
       '<div class="review-facts">还没有照片。每次最多整理 12 张。</div>';
    $('[data-photo=ai]',ctx.el).disabled=!pages.length||busy;
    $('[data-photo=shoot] span',ctx.el).textContent=pages.length?'继续拍照':'拍摄试卷';
  }
  async function append(files){
    if(busy)return;
    if(files.length+pages.length>12)return toast('一次最多 12 张，请分批选择');
    busy=true;
    const batch=[];
    try{
      for(const file of files){
        if(!ctx.el.isConnected)return;
        batch.push({image:await encode(file),answer:false});
      }
      pages.push(...batch);
    }finally{busy=false;paint();}
  }
  bind(ctx,append);
  ctx.photo=async(key,i)=>{
    if(busy)return toast('正在处理，请稍候');
    if(key==='shoot'||key==='album')return $('.'+key,ctx.el).click();
    if(key==='zoom')return enlarge(pages[i].image);
    if(key==='crop'){
      const image=await cropPage(pages[i].image);
      if(image)pages[i].image=image;
    }else if(key==='role')pages[i].answer=!pages[i].answer;
    else if(key==='up'&&i)[pages[i-1],pages[i]]=[pages[i],pages[i-1]];
    else if(key==='remove')pages.splice(i,1);
    else{
      const images=pages.map(p=>p.image),answers=pages.map(p=>p.answer),manual=key==='text';
      if(!pages.some(p=>!p.answer))return toast('请至少保留一张题目页');
      if(images.reduce((sum,p)=>sum+p.length,0)>15*1024*1024)return toast('这批照片过大，请分批整理');
      let payload,route;
      if(manual){
        const content=$('#typed',ctx.el).value.trim();
        if(!content)return toast('请先填写题目');
        route='import/preview';payload={content,format:'text'};
      }else{
        const {destination,charges}=await import('./tutor.js');
        if(top()!==ctx)return;
        const target=await destination();if(!target)return;
        const confirm=sheet('发送前预览',charges(target)+'<small>只发以下裁剪后的图片及页序、题目或答案页标记。模型需要支持图片输入。请逐页核对，识别可能遗漏题目。</small>'+
          pages.map((p,i)=>`<h3>第 ${i+1} 页 · ${p.answer?'答案':'题目'}</h3>${photo(p.image,'将发送的页面')}`).join(''),
          {cls:'workbench',footer:btn('dismiss','取消','','subtle')+btn('confirm','发送并识别')});
        if(!await confirm.done||top()!==ctx)return;
        route='import/photos';payload={...target,images,answers};
      }
      const wait=sheet(manual?'本地预检':'识别试卷',loading('正在整理题目…'),{footer:btn('dismiss','停止等待','','subtle')});
      const controller=new AbortController();
      wait.done.then(()=>controller.abort());
      try{
        const pv=await api(route,payload,'POST',controller.signal);
        if(wait!==top())return;
        if(!pv.rows?.length)return toast('没有识别到题目，请检查文字和照片');
        const source=pv.source_pages||pv.rows.map(()=>pages.filter(p=>!p.answer).length===1?answers.indexOf(false)+1:0);
        const missing=pages.map((p,i)=>!p.answer&&!source.includes(i+1)?i+1:0).filter(Boolean);
        if(missing.length)pv.failedNote='第 '+missing.join('、')+' 页未匹配到题目，请对照原图核对是否漏题。';
        dismiss();
        preview(pv,{kind:manual?'text':'ai',name:'照片题库',scans:{images,answers,source},keepSource:$('#keepPages',ctx.el).checked});
      }finally{if(wait===top())dismiss();}
      return;
    }
    paint();
  };
  paint();
  if(files.length)await append(files);
}

const path=id=>'questions/'+id+'/media';
export async function pictures(q,root){
  const images=await api(path(q.id));
  if(!root.isConnected)return;
  $$('.inline-photo',root).forEach(el=>el.remove());
  for(const [slot,data] of Object.entries(images)){
    const name=slot==='stem'?'题干配图':'选项 '+slot+' 配图';
    const node=document.createElement('button');
    node.className='inline-photo';node.innerHTML=photo(data,name)+`<small>${name} · 点按放大</small>`;
    node.onclick=()=>enlarge(data);
    const where=slot==='stem'?$('.stem,.detail-stem',root):$$('.choice,.answers-review>div',root).find(el=>
      el.dataset.key===slot||$('b',el)?.textContent===slot);
    (where||$('.tags',root))?.after(node);
  }
}

export async function attach(detail){
  const q=detail.question,route=path(q.id);
  const images=await api(route),{source}=await api(route+'?source=true');
  if(detail!==top())return;
  const slots=[['stem','题干'],...q.options.filter(o=>/^[A-Z]$/.test(o.key)).map(o=>[o.key,'选项 '+o.key])];
  if(source){images.source=source;slots.push(['source','导入来源页']);}
  const ctx=sheet('题目配图与来源页',picker+field('位置',select('slot',slots,'stem'))+
    '<div class="page-box"></div><small>题干和选项配图会出现在练习和模考中，请勿附带答案。来源页仅供核对。图片保留在本机，不随题库分享或跨设备恢复。</small>',
    {cls:'workbench',footer:tap('shoot','拍照','subtle')+tap('album','从相册添加','primary')});
  const pick=$('#slot',ctx.el),box=$('.page-box',ctx.el);
  pick.onchange=()=>{
    const slot=pick.value;
    box.innerHTML=images[slot]?photo(images[slot],'当前位置')+`<div class="between">${tap('zoom','放大查看')}${tap('remove','移除配图','plain red')}</div>`:'<p class="hint-gap">该位置尚未配图。</p>';
    $('.sheet-foot',ctx.el).hidden=slot==='source';
  };
  pick.onchange();
  async function set(slot,data){
    if(ctx!==top())return;
    await api(route,{slot,data});
    if(data)images[slot]=data;else delete images[slot];
    q.images=Object.keys(images).some(x=>x!=='source');
    pick.onchange();toast(data?'已保存配图':'已移除');
    if(slot!=='source')await pictures(q,detail.el);
  }
  bind(ctx,async files=>{
    const slot=pick.value;
    const jpeg=await encode(files[0]);
    if(ctx!==top())return;
    const image=await cropPage(jpeg);
    if(image&&(!images[slot]||await ask('替换配图？','该位置原图将被替换。','替换')))await set(slot,image);
  },false);
  ctx.photo=async key=>{
    if(key==='shoot'||key==='album')return $('.'+key,ctx.el).click();
    if(key==='zoom')return enlarge(images[pick.value]);
    if(await ask('移除配图？','题目和作答记录仍会保留。','移除',true))await set(pick.value,null);
  };
}
