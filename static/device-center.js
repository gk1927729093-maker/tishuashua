import { $, $$, api, ask, btn, dismiss, esc, field, icon, input, loading, sheet, state, toast, top } from './kit.js';
import { animate, haptic } from './motion.js';
import { updatePermissions } from './sync.js';

const endpoint='cloud/account/devices';
const labels=new Map([['Android','Android 手机'],['Android Tablet','Android 平板'],['Windows','Windows 电脑'],['Linux','Linux 电脑']]);
const deviceType=d=>labels.get(d.platform)||'其他设备';
const nameOf=d=>d.name||deviceType(d);
const pad=v=>String(v).padStart(2,'0');
function timeOf(seconds){
  const date=new Date(seconds*1000);
  return `${date.getFullYear()}/${pad(date.getMonth()+1)}/${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
function glyph(platform){
  if(platform==='Android')return icon('phone',24);
  if(platform==='其他设备')return icon('link',23);
  const path=platform==='Android Tablet'
    ?'<rect x="4.5" y="2" width="15" height="20" rx="2.8"/><path d="M11 18.6h2"/>'
    :'<rect x="2.5" y="4" width="19" height="13" rx="2.5"/><path d="M12 17v3m-4 0h8"/>';
  return `<svg class="ic" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true">${path}</svg>`;
}
function item(d){
  const title=esc(nameOf(d)),identifier=esc(deviceType(d))+' · 编号 '+d.device_id;
  return `<li data-device-row="${d.device_id}" class="dc-device${d.current?' dc-current':''}">
    <span class="dc-glyph">${glyph(d.platform)}</span>
    <div class="dc-details">
      <div class="dc-title"><bdi>${title}</bdi>${d.current?'<span>本机</span>':''}</div>
      <p>${d.name?identifier:'登录编号 '+d.device_id}</p>
      <p>登录 ${timeOf(d.issued)}</p>
    </div>
    <div class="dc-actions">
      <button type="button" data-device-op="rename" aria-label="为${title}修改名称">改名</button>
      ${d.current?'':`<button type="button" data-device-op="revoke" aria-label="让${title}退出登录">退出</button>`}
    </div>
  </li>`;
}
function summary(data){
  const {devices,sessions:s,session_limits:max}=data;
  return `<div class="dc-bar">
      <span>设备 <b>${s.total} / ${max.total}</b></span>
      <span>其中手机 <b>${s.phones} / ${max.phones}</b></span>
      <button type="button" data-device-op="list" aria-label="刷新设备列表">${icon('refresh',18)}</button>
    </div>
    <ul class="dc-list">${devices.map(item).join('')}</ul>
    <p class="dc-hint">退出其他设备后，该设备需重新登录。本机记录和云端数据都会保留。</p>`;
}
function valid(data,local){
  const {devices:rows,session_limits:limits,sessions}=data||{};
  return Array.isArray(rows)&&rows.length>0&&rows.length===sessions?.total&&
    Number.isSafeInteger(limits?.total)&&Number.isSafeInteger(limits?.phones)&&
    Number.isSafeInteger(sessions.phones)&&sessions.phones>=0&&sessions.phones<=limits.phones&&
    rows.length<=limits.total&&rows.filter(d=>d?.current).length===1&&
    new Set(rows.map(d=>d?.device_id)).size===rows.length&&
    rows.every(d=>d&&Number.isSafeInteger(d.device_id)&&d.device_id>0&&
      d.current===(d.device_id===local)&&typeof d.platform==='string'&&
      typeof d.name==='string'&&Number.isSafeInteger(d.issued)&&d.issued>0&&d.issued<=8640000000000);
}

export function manageDevices(){
  const account=state.profile,local=state.cloud?.device_id;
  if(!account||!local)return toast('登录后可以管理设备。');
  const panel=sheet('登录设备',loading('正在获取设备列表'),{cls:'device-center'});
  const content=$('.sheet-body',panel.el);
  const active=()=>account===state.profile&&local===state.cloud?.device_id;
  let rows=[],pending=false,closed=false;
  const controller=new AbortController();
  panel.done.then(()=>{closed=true;controller.abort();});

  // 列表读取可取消。写入已经发送后，即使弹层关闭也要刷新账号页的名额。
  async function run(body,editor){
    if(closed||pending||!active()||top()!==(editor||panel))return;
    const listing=body.action==='list';
    pending=true;
    const disabled=$$('button:enabled',content);
    for(const b of disabled)b.disabled=true;
    content.setAttribute('aria-busy','true');
    const submit=editor&&$('[data-device-save]',editor.el),name=editor&&$('#deviceNickname',editor.el);
    if(submit){submit.disabled=true;submit.textContent='保存中';name.readOnly=true;}
    try{
      const data=await api(endpoint,body,undefined,listing?controller.signal:undefined);
      if(!active())return;
      if(!valid(data,local))throw Error('设备信息不完整，请刷新后重试。');
      if(closed)return;
      if(editor&&top()===editor)dismiss();
      rows=data.devices;
      content.innerHTML=summary(data);
      if(top()===panel){
        animate($('.dc-list',content),[{opacity:.55,transform:'translateY(4px)'},{opacity:1,transform:'none'}],190);
        if(!listing){
          haptic('confirm');
          toast(editor?'设备名已保存':'已让该设备退出登录');
        }
      }
    }catch(error){
      if(closed||!active()||error?.name==='AbortError')return;
      const message=error?.message||'暂时无法获取设备信息，请稍后重试。';
      if(editor&&top()===editor&&error?.status!==409){
        const alert=$('[data-device-error]',editor.el);
        alert.textContent=message;alert.hidden=false;
        return;
      }
      if(editor&&top()===editor)dismiss();
      rows=[];
      content.innerHTML=`<div class="dc-error"><p role="alert">${esc(message)}</p>
        <button type="button" data-device-op="list" class="btn subtle">${icon('refresh',17)}重新获取</button></div>`;
    }finally{
      pending=false;
      content.removeAttribute('aria-busy');
      for(const b of disabled)b.disabled=false;
      if(submit&&top()===editor){submit.disabled=false;submit.textContent='保存';name.readOnly=false;}
      if(!listing&&active())updatePermissions(true);
    }
  }
  function edit(d){
    const editor=sheet('修改设备名',`<form class="dc-editor">
      ${field(deviceType(d)+' · 编号 '+d.device_id,input('deviceNickname',d.name,deviceType(d),'maxlength="48" enterkeyhint="done"'),'仅本账号可见，最多 24 个字符。留空可恢复默认名称。')}
      <p data-device-error role="alert" hidden></p>
      <div>${btn('dismiss','取消','','subtle')}<button type="submit" data-device-save class="btn primary">保存</button></div>
    </form>`,{center:true});
    const form=$('form',editor.el),text=$('#deviceNickname',editor.el),alert=$('[data-device-error]',form);
    form.addEventListener('submit',event=>{
      event.preventDefault();
      if(pending||top()!==editor)return;
      const name=text.value.trim().normalize('NFC');
      if([...name].length>24){alert.textContent='设备名最多 24 个字符。';alert.hidden=false;text.focus();return;}
      if(name===d.name){dismiss();return;}
      alert.hidden=true;
      run({action:'rename',device_id:d.device_id,name},editor);
    });
    text.focus();text.select();
  }
  content.addEventListener('click',async event=>{
    const button=event.target.closest('[data-device-op]');
    if(!button||button.disabled||pending||top()!==panel||!active())return;
    const op=button.dataset.deviceOp;
    if(op==='list')return run({action:'list'});
    const target=Number(button.closest('[data-device-row]')?.dataset.deviceRow);
    const device=rows.find(d=>d.device_id===target);
    if(!device)return;
    if(op==='rename')return edit(device);
    if(op!=='revoke'||device.current)return;
    const detail=`「${nameOf(device)}」于 ${timeOf(device.issued)} 登录，登录编号 ${target}。退出后，这台设备需重新登录才能访问云端。其他设备不受影响。`;
    if(await ask('退出该设备？',detail,'退出该设备',true))run({action:'revoke',device_id:target});
  });
  return run({action:'list'});
}
