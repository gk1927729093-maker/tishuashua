import { $, $$, api, ask, dismiss, esc, pref, save, sheet, state, toast, top } from './kit.js';

const topics={
  plans:['备考计划','各科日期、每日目标和快练科目'],
  cards:['复习卡','含卡片正文和自评，排除能识别的广场材料'],
  flags:['存疑','按题库和题目内容匹配'],
  pace:['背题定时','开关、默认时长和单题时长']
};
const path='cloud/study-options';
const changed='本机资料或账号已变化，请重新预览。';
const ensure=ok=>{if(!ok)throw Error('可选同步的数据格式有误，请检查本机设置。');};
const validId=id=>Number.isSafeInteger(id)&&id>0;
const positive=n=>Number.isInteger(n)&&n>=1;
const json=value=>JSON.stringify(value);

// 只采集勾选项对应的四个本机键。未登录、其他账号、答题草稿和模型配置均不参与。
function snapshot(selected,active){
  const local={},prior=new Map(),order=[];
  function read(key){
    const raw=pref(key);
    prior.set(key,raw);
    try{return JSON.parse(raw);}catch{throw Error('本机设置格式异常，请重新保存后再试。');}
  }
  if(selected.includes('plans')){
    const list=read('season_courses')??[],courses={};
    ensure(Array.isArray(list));
    for(const p of list){
      ensure(validId(p?.id)&&!courses[p.id]);
      order.push(p.id);
      courses[p.id]={date:p.date,target:p.target,reserve:p.reserve,archived:p.archived===true};
    }
    local.plans={courses,subject:read('season_subject'),budget:read('season_budget')};
  }
  if(selected.includes('pace')){
    const clock=read('practice_memo_pace');
    if(clock!=null){
      ensure(typeof clock.enabled==='boolean'&&Number.isInteger(clock.seconds)&&clock.special&&typeof clock.special==='object'&&!Array.isArray(clock.special));
      local.pace={enabled:clock.enabled,seconds:clock.seconds,special:clock.special};
    }
  }
  function verify(){
    if(!active())throw Error(changed);
    for(const [key,raw] of prior)if(pref(key)!==raw)throw Error(changed);
  }
  function prepare(data){
    verify();
    const edits=new Map();
    function set(key,value){
      ensure(prior.has(key));
      const text=json(value);
      if(text!==prior.get(key))edits.set(key,text);
    }
    if(data.plans){
      const {courses,subject,budget}=data.plans;
      ensure(selected.includes('plans')&&courses&&typeof courses==='object');
      if(subject!=null){ensure(validId(subject));set('season_subject',subject);}
      if(budget!=null){ensure(positive(budget)&&budget<=720);set('season_budget',budget);}
      const ids=new Set([...order,...Object.keys(courses).map(Number)]);
      if(ids.size){
        const plans=Array.from(ids,id=>{
          const p=courses[id];
          ensure(validId(id)&&p&&/^\d{4}-\d\d-\d\d$/.test(p.date)&&positive(p.target)&&p.target<=720&&
            Number.isInteger(p.reserve)&&p.reserve>=0&&p.reserve<=60&&typeof p.archived==='boolean');
          return {id,date:p.date,target:p.target,reserve:p.reserve,archived:p.archived};
        });
        set('season_courses',plans);
      }
    }
    if(data.pace){
      const {enabled,seconds,special}=data.pace;
      ensure(selected.includes('pace')&&typeof enabled==='boolean'&&Number.isInteger(seconds)&&seconds>=0&&seconds<=3600&&
        special&&typeof special==='object'&&!Array.isArray(special)&&Object.entries(special).every(([q,n])=>validId(+q)&&positive(n)&&n<=3600));
      set('practice_memo_pace',{enabled,seconds,special});
    }
    if(edits.size){
      let size=0;
      for(const [k,value] of edits)size+=Math.max(0,value.length-(prior.get(k)?.length||0))+k.length+36;
      const probe='season_sync_check_'+Date.now();
      if(pref(probe)!==null||!save(probe,' '.repeat(size)))throw Error('本机空间不足，请释放空间再恢复。');
      save(probe,null);
    }
    return ()=>{
      verify();
      const done=[];
      for(const [k,value] of edits){
        if(!save(k,value)){
          for(const key of done.reverse())save(key,prior.get(key));
          throw Error('本机设置未写入，请释放空间后重新预览。');
        }
        done.push(k);
      }
    };
  }
  return {local,verify,prepare};
}

const checks=(ctx,group)=>$$('input[name="'+group+'"]:checked',ctx.el).map(el=>el.value);
const button=(name,label,style='primary')=>'<button type="button" class="btn '+style+'" data-option="'+name+'">'+label+'</button>';
function lock(ctx,text=''){
  ctx.blocked=!!text;
  for(const el of $$('input,button',ctx.el))el.disabled=!!text;
  $('[role=status]',ctx.el).textContent=text;
}
function warning(ctx,error){
  const el=$('[role=alert]',ctx.el);
  el.hidden=!error;
  el.textContent=error?.message||'';
  if(error)el.scrollIntoView({block:'nearest'});
}
const notice='<p class="sync-warning" role="alert" hidden></p><p class="sync-explain" role="status"></p>';
const opt=(key,name,hint,group='topic')=>'<label><span><strong>'+esc(name)+'</strong><small>'+esc(hint)+'</small></span><input type="checkbox" name="'+group+'" value="'+key+'"></label>';

export function openSyncOptions(active){
  const account_id=state.profile;
  if(!account_id||!active())throw Error('请先登录当前账号。');
  const ctx=sheet('可选同步','<p class="sync-explain">只处理本次勾选的资料，不随自动同步上传。预览前不会发送本机资料。</p>'+
    '<div class="opt-list">'+Object.entries(topics).map(([key,[name,hint]])=>opt(key,name,hint)).join('')+'</div>'+
    '<p class="sync-explain">先在原设备上传，再在另一台设备登录同一账号恢复。只合并已有和新增资料，不同步删除操作。</p>'+notice,
    {cls:'sync-options',footer:button('restore','预览恢复','subtle')+button('upload','预览上传')});
  const usable=sheet=>active()&&sheet===top()&&sheet.el.isConnected;
  function update(){
    for(const el of $$('[data-option]',ctx.el))el.disabled=!checks(ctx,'topic').length;
  }
  ctx.el.onchange=update;
  update();
  for(const element of $$('[data-option]',ctx.el))element.onclick=async()=>{
    if(!usable(ctx)||ctx.blocked)return;
    const mode=element.dataset.option,selected=checks(ctx,'topic');
    if(!selected.length)return;
    warning(ctx);lock(ctx,'正在核对所选资料…');
    try{
      const source=snapshot(selected,active);
      const request={account_id,mode,selected,local:source.local};
      if(new TextEncoder().encode(json(request)).length>1024*1024-1024)throw Error('本机偏好过大，请分项选择或使用离线换机。');
      const result=await api(path,request);
      if(!usable(ctx))return;
      source.verify();
      ensure(result.account_id===account_id&&result.token&&result.stats);
      preview(request,result,source,usable);
    }catch(e){if(usable(ctx))warning(ctx,e);}
    finally{lock(ctx);update();}
  };
}

function preview(request,result,source,usable){
  const upload=request.mode==='upload',action=upload?'上传':'恢复',destination=upload?'云端':'本机';
  let added=0,skipped=0;
  const rows=request.selected.map(key=>{
    const {added:n,same,skipped:miss,conflicts,examples}=result.stats[key];
    ensure([n,same,miss,conflicts].every(v=>Number.isSafeInteger(v)&&v>=0)&&Array.isArray(examples));
    added+=n;skipped+=miss;
    return '<article><strong>'+topics[key][0]+'</strong><p>新增 '+n+' · 相同 '+same+' · 冲突 '+conflicts+' · 跳过 '+miss+'</p>'+
      (conflicts?'<details><summary>查看差异'+(conflicts>examples.length?'（前 '+examples.length+' 项）':'')+'</summary>'+
        examples.map(t=>'<p>'+esc(t)+'</p>').join('')+'</details>'+opt(key,'改用'+(upload?'本机':'云端')+'内容','替换'+destination+'的 '+conflicts+' 项冲突','replace'):'')+'</article>';
  }).join('');
  const ctx=sheet(action+'预览','<p class="sync-explain">默认保留'+destination+'已有资料。勾选替换后，将按分类处理该类全部冲突。</p>'+
    '<div class="opt-list">'+rows+'</div>'+
    (skipped?'<p class="sync-explain">题库缺失、题目有改动或受保护的卡片会跳过。先在两台设备上恢复同一版本题库，再重新预览。</p>':'')+notice,
    {cls:'sync-options',footer:button('back','返回','subtle')+button('apply','确认'+action)});
  const apply=$('[data-option=apply]',ctx.el);
  $('[data-option=back]',ctx.el).onclick=()=>dismiss();
  const update=()=>{
    const changes=added+checks(ctx,'replace').reduce((n,key)=>n+result.stats[key].conflicts,0);
    apply.disabled=!changes;
    apply.textContent=changes?'确认'+action+' '+changes+' 项':'没有变更';
  };
  ctx.el.onchange=update;
  update();
  apply.onclick=async()=>{
    if(!usable(ctx)||ctx.blocked||apply.disabled)return;
    const replace=checks(ctx,'replace');
    if(replace.length&&!await ask('替换已有资料？','将替换'+destination+'所选分类中存在差异的记录。请先确认版本，替换后无法撤销。','确认替换',true))return;
    if(!usable(ctx))return;
    warning(ctx);lock(ctx,'正在'+action+'…');
    let committed=false;
    try{
      source.verify();
      const prefs={};
      if(!upload)for(const k of ['plans','pace'])prefs[k]=(replace.includes(k)?result.overwrite:result.local)[k];
      const savePrefs=upload?null:source.prepare(prefs);
      const receipt=await api(path,{...request,token:result.token,replace});
      if(!usable(ctx))return;
      ensure(receipt.account_id===request.account_id&&receipt.token===result.token&&Number.isSafeInteger(receipt.applied));
      committed=true;
      if(!upload){
        ensure(['plans','pace'].every(k=>json(receipt.local[k])===json(prefs[k])));
        savePrefs();
      }
      dismiss(true,true);
      toast('已'+action+' '+receipt.applied+' 项');
    }catch(e){
      if(usable(ctx))warning(ctx,committed?Error('部分资料可能已恢复。'+e.message):e);
    }finally{lock(ctx);update();}
  };
}
