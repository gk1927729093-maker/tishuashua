import { $, $$, esc, icon, iconBtn, btn, header, section, metric, row, field, input, select, sheet, top, ask, dismiss, toast, go, actions, pages, state, api, refresh, applyPrefs, pref, save, goal, loading } from './kit.js';

import {widgetEnabled} from './coach-widget.js';
import {diagnosticLabel} from './diagnostics.js';
import './data-care.js';
import './portable.js';
import {installed} from './updates.js';
import {bankTools,mountBankTools} from './bank-updates.js';
import {accountRows,roleName} from './sync.js';
import { reduced, haptic } from './motion.js';
import { accountForm, bindAccount, cloudLists, loadRemote, runOnce } from './cloud-ui.js';

const providers=[
  ['deepseek','DeepSeek','https://api.deepseek.com/v1','deepseek-chat'],
  ['qwen','通义千问','https://dashscope.aliyuncs.com/compatible-mode/v1','qwen-plus'],
  ['zhipu','智谱 GLM','https://open.bigmodel.cn/api/paas/v4','glm-4-flash'],
  ['kimi','Kimi','https://api.moonshot.cn/v1','moonshot-v1-8k'],
  ['openai','OpenAI','https://api.openai.com/v1','gpt-4o-mini'],
  ['anthropic','Claude','https://api.anthropic.com','claude-haiku-5-5'],
  ['custom','自定义','',''],
];
const appearance={system:'跟随系统',light:'浅色',dark:'深色'};
const endVal=t=>`<span class="row-val">${esc(t)}</span>${icon('next',16)}`;
const lines=html=>`<section class="surface lines">${html}</section>`;
const navRow=(name,label,target,info='',tone='blue')=>row('goto',name,label,'',`data-to="${target}"`,tone,endVal(info));
function switchRow(act,ic,label,enabled,tone){
  return row(act,ic,label,'',`role="switch" aria-checked="${enabled}"`,tone,`<span class="switch" aria-checked="${enabled}"></span>`);
}
async function mePage(){
  const [s,b,ai,cloud]=await Promise.all([api('stats'),api('banks'),api('settings/ai'),api('settings/cloud')]);
  const local=['localhost','127.0.0.1','[::1]'].includes(location.hostname);
  const identity=cloud.username||(cloud.device_id?'已配对设备':cloud.configured?'自定义服务器':'登录或注册');
  const detail=cloud.username?'管理账号与云题库':cloud.configured?'管理云题库与连接':'登录后可使用题库广场，注册需要邀请码';
  return header('我的','',iconBtn('findSetting','search','搜索设置')+iconBtn('about','info','关于题刷刷'))+`<div class="split">
    <div><section class="surface account">
      <button type="button" class="account-head account-entry" data-act="goto" data-to="cloud">
        <img src="/static/orbit.webp" width="68" height="68" alt="">
        <span><strong>${esc(identity)}</strong><small>${detail}</small></span>${icon('next',18)}
      </button>
      <div class="spread">${metric(b.banks.length,'我的题库')}${metric(s.done_questions,'已做题目')}${metric(s.streak_days,'连续学习','天')}</div>
      ${cloud.username?'':`<p class="account-local">${local?'未登录的学习记录保存在本机':'学习记录保存在当前服务上'}</p>`}</section>
      ${accountRows(cloud)}
      ${section('练习偏好')}${lines(
        row('goal','target','每日目标','','','blue',endVal(goal()+' 题'))+
        row('reading','text','阅读与答题','','','purple',endVal(pref('font',18)+' px'))+
        row('memoQueue','history','再背清单','查看背题进度，开始无提示复测','','blue')+
        row('pocket','bookmark','口袋复习卡','遮挡回忆、采分点与易混题','','green')+
        navRow('timer','考试记录','history','','green'))}
      ${section('显示与交互')}${lines(
        row('theme','moon','外观','','','purple',endVal(appearance[pref('theme','system')]))+
        switchRow('motion','spark','界面动效',pref('motion')!=='off','blue')+
        (typeof window.TssUI?.studyWidget==='function'?switchRow('widgetInfo','calendar','桌面学习摘要',widgetEnabled(),'blue'):'')+
        (window.TssUI?switchRow('haptic','phone','触感反馈',pref('haptic')!=='off','green'):''))}
    </div><div>
      ${section('题库与数据')}${lines(
        navRow('download','导入题库','import','','blue')+
        row('portable','folder','离线换机','备份与恢复本机学习资料','','blue')+
        navRow('verified','数据检查与回收站','data','','green')+
        navRow('history','导入记录','jobs','','orange')+
        navRow('spark','AI 模型','ai',ai.configured?ai.model:'未配置','purple')+
        navRow('cloud','云题库','cloud',cloud.username?'已登录':cloud.device_id?'已配对':cloud.configured?'已配置':'登录或注册','blue'))}
      ${section('更多')}${lines(row('diagnostics','info','诊断摘要','按需记录，预览后手动发送','','green',endVal(diagnosticLabel()))+
        row('publicNotices','bulletin','公告中心','','','orange','<span class="ann-badge" hidden></span>'+icon('next',18))+row('feedback','note','软件反馈','','','blue')+row('changes','history','更新记录','查看各版本的改动','','blue',endVal('v'+installed))+row('checkUpdate','download','检查更新','','','green',endVal(installed))+row('about','info','关于题刷刷','','','blue',endVal(installed))+row('resetDemo','refresh','重置为示例数据','','','red'))}
    </div></div>`;
}
// 从当前页已经可用的入口生成结果，权限、保存和确认仍由原入口处理。
const settingWords={
  goal:'数量 每天 刷题 计划',reading:'字体 字号 大小 单手 翻页 自动 下一题 底栏 朗读 选项 打乱 隐藏',
  diagnostics:'故障 诊断 隐私 记录 错误 异常 导入失败',widgetInfo:'桌面 组件 摘要 备考 倒计时 时长 背题',theme:'浅色 深色 夜间 黑暗 跟随系统 主题',motion:'动画 过渡 减少动态',haptic:'振动 震动 触觉',
  portable:'迁移 备份 导出 恢复 图片 录音',data:'删除 恢复 找回 撤销 体检',jobs:'撤销 导入历史',
  history:'模拟 成绩 报告 试卷',cloud:'账号 账户 密码 注册 登录 广场 上传 下载 设备',
  studySync:'云端 学习进度 合并',admin:'邀请码 成员 权限 管理员',correctionCenter:'反馈 报错',
  memoQueue:'背题 稍后再背 无提示 复测 进度',pocket:'卡片 遮挡 采分点',publicNotices:'消息 通知',changes:'版本 日志',checkUpdate:'升级 下载 版本'
};
function findSetting(){
  const owner=state.profile;
  const entries=$$('#view .lines .row[data-act]').flatMap(button=>{
    const title=$('.row-text strong',button)?.textContent;
    if(!title||button.disabled||button.closest('[hidden]'))return [];
    const key=button.dataset.to||button.dataset.act;
    const words=(title+' '+(settingWords[key]||'')).toLowerCase();
    return [{button,title,key,words}];
  });
  const context=sheet('搜索设置',`
    <div class="find-control">${icon('search',20)}
      <input type="search" placeholder="试试「字号」「备份」「考试」" aria-label="搜索功能或设置" autocomplete="off" enterkeyhint="search" maxlength="80">
      <button type="button" aria-label="清除搜索" hidden>${icon('close',16)}</button>
    </div>
    <p class="find-caption" role="status"></p>
    <div class="find-scroll"><div class="lines"></div></div>`,{cls:'setting-finder'});
  const root=context.el, field=$('input',root),clear=$('.find-control button',root);
  const caption=$('.find-caption',root),list=$('.lines',root);
  const common=['reading','theme','studySync','portable','history','checkUpdate'];
  function render(){
    const term=field.value.normalize('NFKC').trim().toLowerCase();
    const tokens=term.split(/\s+/);
    const matches=term?entries.filter(e=>tokens.every(w=>e.words.includes(w)))
      .sort((a,b)=>Number(b.title.toLowerCase().includes(term))-Number(a.title.toLowerCase().includes(term))):
      common.map(key=>entries.find(e=>e.key===key)).filter(Boolean);
    clear.hidden=!field.value;
    caption.textContent=!term?'常用功能':matches.length?'找到 '+matches.length+' 项':'没有匹配的设置，换个关键词试试';
    list.textContent='';
    for(const item of matches){
      const btn=document.createElement('button');
      btn.type='button';btn.className='row';
      const badge=$('.badge',item.button);
      if(badge)btn.append(badge.cloneNode(true));
      const name=document.createElement('span');name.className='row-text';name.textContent=item.title;btn.append(name);
      if(item.button.matches('[role=switch]')){
        const value=document.createElement('span');
        value.className='row-val';
        value.textContent=item.button.getAttribute('aria-checked')==='true'?'已开启':'已关闭';
        btn.append(value);
      }
      btn.insertAdjacentHTML('beforeend',icon('next',17));
      btn.onclick=()=>{
        if(top()!==context)return;
        dismiss(undefined,true);
        if(owner!==state.profile||!item.button.isConnected||item.button.disabled||item.button.closest('[hidden]'))return;
        item.button.click();
        if(item.button.matches('[role=switch]'))toast(item.title+(item.button.getAttribute('aria-checked')==='true'?'已开启':'已关闭'));
      };
      list.append(btn);
    }
    list.parentElement.scrollTop=0;
  }
  field.oninput=e=>{if(!e.isComposing)render();};
  field.oncompositionend=render;
  field.onkeydown=e=>{
    if(e.isComposing)return;
    if(e.key==='ArrowDown'||e.key==='Enter'){e.preventDefault();list.firstElementChild?.focus();}
  };
  clear.onclick=()=>{field.value='';render();field.focus({preventScroll:true});};
  render();
  field.focus({preventScroll:true});
}

function chooseTheme(){
  const mode=pref('theme','system');
  sheet('外观',`<div class="theme-options">${Object.entries(appearance).map(([k,v])=>`<button data-act="useTheme" data-value="${k}" class="${mode===k?'on':''}" aria-pressed="${mode===k}">
    <i class="theme-sample ${k}"><i></i><i></i><i></i></i>${v}${mode===k?icon('verified',19):''}</button>`).join('')}</div>`);
}
// 从点中的外观预览切换到新配色。旧版 WebView 直接更新，不阻塞点击。
function useTheme(el){
  const choice=el.dataset.value, root=document.documentElement, dialog=top();
  const isDark=choice==='dark'||choice==='system'&&(window.tssSystemDark??matchMedia('(prefers-color-scheme: dark)').matches);
  const change=(instant=false)=>{
    save('theme',choice);applyPrefs();
    const value=$('[data-act="theme"] .row-val');
    if(value)value.textContent=appearance[choice];
    if(top()===dialog)dismiss(undefined,instant);
  };
  if((root.dataset.theme==='dark')===isDark||reduced()||!document.startViewTransition){
    change();return;
  }
  const rect=el.getBoundingClientRect();
  const x=rect.left+rect.width/2,y=rect.top+rect.height/2;
  const radius=Math.ceil(Math.hypot(Math.max(innerWidth-x,x),Math.max(innerHeight-y,y)));
  root.style.setProperty('--reveal',`at ${x}px ${y}px`);
  root.style.setProperty('--reveal-radius',radius+'px');
  root.classList.add('changing-theme');
  const end=()=>{
    root.classList.remove('changing-theme');
    root.style.removeProperty('--reveal');root.style.removeProperty('--reveal-radius');
  };
  try{
    const transition=document.startViewTransition(()=>change(true));
    transition.finished.then(end,end);
  }catch{end();change();}
}
function toggle(el,key){
  const enabled=pref(key)==='off';save(key,enabled?'on':'off');
  el.setAttribute('aria-checked',enabled);$('.switch',el).setAttribute('aria-checked',enabled);
  applyPrefs();
  if(enabled&&key==='haptic')haptic();
}
async function resetDemo(){
  if(!await ask('重置为示例数据？','会删除这台设备上的所有题库和本机练习数据，包括其他账号的本机题库。不会清除云端记录。此操作无法撤销。','继续',true))return;
  const ctx=sheet('确认清空',field('输入「重置」后才能继续',input('verifyReset','','重置')),{center:true,footer:btn('dismiss','取消','','subtle')+btn('confirm','清空','','danger','disabled')});
  const text=$('#verifyReset',ctx.el);text.oninput=()=>{$('[data-act=confirm]',ctx.el).disabled=text.value.trim()!=='重置';};
  if(!await ctx.done||text.value.trim()!=='重置')return;
  await api('demo/reset',{});save('practice',null);save('bank',null);
  try{
    for(const key of Object.keys(localStorage)){
      if(/^ts_(?:user_\d+_)?(?:bank$|practice(?:_|$)|note_draft_|exam_|season_)/.test(key))localStorage.removeItem(key);
    }
  }catch{}
  state.session=null;state.clearImport?.();go('home',true);toast('已恢复示例题库');
}
function about(){
  sheet('关于题刷刷',`<div class="about"><img src="/static/orbit.webp" width="92" height="92" alt=""><h2>题刷刷</h2><span>版本 ${installed}</span></div>
  <div class="text-guide">${btn('changes','查看更新记录','history','soft full')}<h3>本地优先</h3><p>练习、模拟考试和普通文件解析都可以离线使用。请保留原始题库文件，清除应用数据后无法恢复本机记录。</p>
  <h3>使用联网功能时</h3><p>AI 识别会将文字发给配置的模型。账号登录后会同步作答、错题、收藏和笔记，可在「学习同步」中关闭自动同步。站主可以查看用户名、注册和同步时间、邀请关系、题库数量和学习统计，管理页不显示笔记内容、作答原文或密码。个人学习记录不会随题库发布。账号上传的题库默认私有，主动发布到广场后仅已登录的用户可以浏览和下载。</p></div>`,{footer:btn('dismiss','完成')});
}
async function aiPage(){
  const c=await api('settings/ai');state.ai=c;
  const provider=providers.find(x=>x[2]&&x[2]===c.base_url)?.[0]||'custom';
  return {html:header('AI 模型','','',state.settingsReturn||'me')+
    `<div class="settings-page"><div class="surface panel">
    ${field('服务商',select('provider',providers.map(([id,title])=>[id,title]),provider))}
    ${field('接口协议',select('protocol',[['openai','OpenAI 兼容'],['anthropic','Anthropic']],c.protocol))}
    ${field('接口地址',input('baseURL',c.base_url,'https://…','type="url" autocapitalize="off" spellcheck="false"'))}
    ${field('模型名称',input('model',c.model,'输入服务商提供的模型名称','autocapitalize="off" spellcheck="false"'))}
    ${field('API Key',input('secret','',c.has_key?'已保存 '+c.api_key_hint+'，留空则保留':'输入 API Key','type="password" spellcheck="false"'))}
    <div class="buttons">${btn('saveAI','保存并测试','','subtle','data-test="1"')}${btn('saveAI','保存设置')}</div>
    <div id="checkMessage" role="status"></div></div>
    <p class="hint-gap">密钥仅保存在当前服务上。切换到其他服务商时，请重新填写密钥。识别前会让你确认发送的文字和目标模型。</p>
    ${c.has_key?btn('clearAI','清除已保存的密钥','','plain red full'):''}${btn('goto','前往导入题库','download','plain full','data-to="import"')}</div>`,
    mount(){
      $('#provider').onchange=e=>{
        const [id,,url,model]=providers.find(a=>a[0]===e.target.value);
        $('#protocol').value=id==='anthropic'?'anthropic':'openai';
        $('#baseURL').value=url;$('#model').value=model;$('#secret').value='';
        $('#secret').placeholder=c.has_key&&url===c.base_url?'留空则保留已保存的密钥':'输入 API Key';
      };
    }};
}
function urlOf(input){
  const u=input.trim().replace(/\/+$/,'');
  if(!u)return '';
  let parsed;
  try{parsed=new URL(u);}catch{throw Error('请填写完整的接口地址');}
  if(!['https:','http:'].includes(parsed.protocol)||parsed.username||parsed.password||parsed.hash||parsed.search)throw Error('请填写不带账号和查询参数的 HTTP 或 HTTPS 地址');
  return u;
}
async function testConnection(kind){
  const msg=$('#checkMessage');msg.innerHTML=loading('正在测试连接…');
  try{
    const t=await api(kind+'/test',{});
    msg.innerHTML=`<p class="message ${t.ok?'ok':'error'}">${esc(t.message)}</p>`;return t.ok;
  }catch(e){msg.innerHTML=`<p class="message error">${esc(e.message)}</p>`;return false;}
}
async function saveAI(el){
  const c=state.ai,base_url=urlOf($('#baseURL').value),api_key=$('#secret').value.trim(),model=$('#model').value.trim();
  if(!base_url||!model||(!c.has_key&&!api_key))return toast('请填写接口地址、模型名称和密钥');
  if(c.has_key&&!api_key&&base_url!==c.base_url)return toast('接口地址已改变，请重新填写密钥');
  const cfg=await api('settings/ai',{base_url,model,protocol:$('#protocol').value,api_key},'PUT');
  state.ai=cfg;$('#secret').value='';$('#secret').placeholder='已保存 '+cfg.api_key_hint+'，留空则保留';
  if(el.dataset.test)return testConnection('ai');
  toast('已保存模型设置');go(state.settingsReturn||'me',true);
}
function cloudArtwork(){
  return `<svg class="cloud-art" viewBox="0 0 122 100" fill="none" aria-hidden="true">
    <defs>
      <linearGradient id="fog" x1=".1" y1="0" x2=".55" y2="1">
        <stop stop-color="#e3fcff"/><stop offset=".42" stop-color="#63cfff"/><stop offset="1" stop-color="#226eff"/>
      </linearGradient>
      <linearGradient id="layer" x1=".2" y1=".25" x2=".72" y2="1">
        <stop stop-color="#fff" stop-opacity=".73"/><stop offset=".78" stop-color="#c9efff" stop-opacity=".22"/>
      </linearGradient>
      <linearGradient id="shine" x1="0" y1="0" x2=".55" y2=".9">
        <stop stop-color="white"/><stop offset=".6" stop-color="white" stop-opacity=".27"/><stop offset="1" stop-color="#fff" stop-opacity=".07"/>
      </linearGradient>
    </defs>
    <path d="M35 75C4 75 4 37 30 33C39 3 81 3 90 34C118 37 117 75 89 75Z" fill="url(#fog)" stroke="url(#shine)" stroke-width="1.6" transform="rotate(-9 60 45)"/>
    <path d="M26 84C.5 84 0 52 21 49C28 23 68 19 76 51C99 53 98 84 76 84Z" fill="url(#layer)" stroke="url(#shine)" stroke-width="1.4"/>
    <path d="M42 61l9 9 17-20" stroke="white" stroke-width="5" stroke-linecap="round" stroke-linejoin="round"/>
    <circle cx="105" cy="23" r="6" fill="url(#fog)" stroke="url(#shine)"/>
  </svg>`;
}
function manualServer(c){
  const custom=c.configured&&!c.device_id;
  return `<details class="surface remote-details" ${custom?'open':''}>
    <summary>${icon('filter',20)}${custom?'服务器设置':'使用其他服务器'}${icon('down',17)}</summary>
    <div class="manual-fields">
      ${field('服务器地址',input('cloudURL',c.base_url,'https://…','type="url" autocapitalize="off" spellcheck="false"'))}
      ${field('访问令牌',input('secret','',c.has_token?'已保存 '+c.token_hint+'，留空则保留':'由服务器管理员提供','type="password" spellcheck="false"'))}
      <div class="buttons">${btn('setCloud','保存并测试','','subtle','data-test="1"')}${btn('setCloud','保存设置')}</div>
      <div id="checkMessage" role="status"></div>
      ${c.has_token?btn('clearCloud','清除已保存的令牌','','plain red full'):''}
      ${custom?btn('disconnectServer','断开服务器并切换至账号','','plain full'):''}
    </div></details>`;
}
function pairingPanel(custom){
  return `<details class="surface remote-details pair-option">
    <summary>${icon('phone',20)}使用设备配对码${icon('down',17)}</summary>
    <div class="pair-fields">
      <label for="pairCode">设备配对码</label>
      <p>在电脑上打开「设备配对.cmd」，输入显示的 10 位数字。配对码 10 分钟内有效。</p>
      ${custom?'<p>配对后会替换本机的服务器设置，原服务器上的题库仍会保留。</p>':''}
      <input class="control" id="pairCode" inputmode="numeric" type="text" pattern="[0-9]{10}" autocomplete="one-time-code" enterkeyhint="go" placeholder="输入配对码" spellcheck="false">
      <div id="pairError" role="alert" hidden></div>
      ${btn('connectDevice','连接这台设备','','primary full','disabled')}
    </div></details>`;
}
function connectedPanel(c){
  return `<section class="surface device-card connected-panel">
    <div class="device-banner"><div>
      <div class="server-state" id="deviceStatus" role="status" data-tone="busy">正在连接</div>
      <h2>${esc(c.username||new URL(c.default_url).hostname)}</h2>
      <p>${c.username?`<span data-cloud-role>${roleName(c.role)}</span> · 个人云题库`:'已配对 · 设备 '+Number(c.device_id)}</p>
    </div>${cloudArtwork()}</div>
    ${c.username?`<div class="account-control">
      ${btn('manageAccount','账号管理','me','plain')}${btn('logout','退出登录','','subtle mini')}
    </div>`:`<button class="device-manage" data-act="manageDevice">${icon('phone',19)}连接管理${icon('next',17)}</button>`}
  </section>`;
}
async function cloudPage(targetId){
  const [c,{banks}]=await Promise.all([api('settings/cloud'),api('banks')]);
  const custom=c.configured&&!c.device_id;
  const discover=btn('goto','题库广场','plaza','glass-btn','data-to="plaza"');
  return {html:header('云题库','',discover,state.settingsReturn||'me')+`<div class="split cloud-layout"><div>
    ${c.device_id?connectedPanel(c):custom?'':accountForm(cloudArtwork(),targetId==='plaza')}
    ${c.username?bankTools():''}
    ${accountRows(c)}
    ${c.device_id?'':manualServer(c)+pairingPanel(custom)}
    ${c.device_id&&!c.username?'<p class="hint-gap">要使用题库广场，请先在「连接管理」中解除配对，再登录账号。</p>':''}
    <p class="hint-gap">${c.username?'站主可查看同步统计，笔记正文和单题作答仅本人可在 App 中查看。上传题库或发布到广场时，不会附带你的笔记和答题情况。':'登录后可同步学习记录。题库需要单独上传，下载会创建本机副本。'}</p>
    </div><div>${cloudLists(c,banks,Number(targetId))}</div></div>`,
    mount(view){
      state.cloud=c;state.localBanks=banks;state.remoteBanks=[];
      bindAccount(view);
      if(c.username)mountBankTools();
      const pin=$('#pairCode',view);
      if(pin){
        const submit=$('[data-act=connectDevice]',view);
        pin.oninput=()=>{
          pin.value=pin.value.replace(/[\s-]/g,'').replace(/\D/g,'').slice(0,10);
          submit.disabled=pin.value.length!==10;$('#pairError',view).hidden=true;
        };
        pin.onkeydown=e=>{if(e.key==='Enter'&&!submit.disabled){e.preventDefault();submit.click();}};
      }
      if(c.configured)loadRemote();
      return ()=>{for(const input of $$('input',view))input.value='';};
    }};
}
async function connectDevice(el){
  const pin=$('#pairCode'),msg=$('#pairError');
  if(!/^\d{10}$/.test(pin.value))return;
  pin.blur();msg.hidden=true;
  await runOnce(el,'正在配对…',async()=>{
    try{
      const c=await api('cloud/connect',{code:pin.value});
      if(!pin.isConnected||state.route!=='cloud')return;
      state.cloud=c;pin.value='';haptic('confirm');refresh(true);toast('已连接个人云题库');
    }catch(e){
      if(!pin.isConnected||state.route!=='cloud')return;
      msg.className='message error';msg.textContent=e.message;msg.hidden=false;
      haptic('reject');
    }
  });
  if(!msg.hidden)el.textContent='重新连接';
}
function manageDevice(){
  const c=state.cloud;
  sheet('连接管理',`<div class="device-info">${icon('verified',24)}<div><strong>设备 ${Number(c.device_id)}</strong><p>${esc(c.base_url)}</p></div></div>
    <p class="body-copy">解除配对会撤销本机访问权限。本机和云端的题库都会保留，其他设备仍然可以连接。</p>`,
    {footer:btn('dismiss','取消','','subtle')+btn('unpair','解除配对','','danger')});
}
async function unpair(){
  const ctx=top();if(!ctx||ctx.blocked)return;
  ctx.blocked=true;
  try{
    await api('cloud/unpair',{});
    if(top()!==ctx)return;
    dismiss(undefined,true);refresh();toast('已解除本机配对');
  }finally{ctx.blocked=false;}
}
async function saveCloud(el){
  const c=state.cloud,base_url=urlOf($('#cloudURL').value),token=$('#secret').value.trim();
  if(base_url===c.default_url)return toast('请登录账号或使用设备配对码连接个人云题库');
  if(!base_url&&el.dataset.test)return toast('请先填写服务器地址');
  const changed=c.has_token&&base_url!==c.base_url&&!token;
  if(changed&&!await ask('更换服务器？','旧的令牌会从本机移除，新的服务器将使用空令牌。','更换'))return;
  await runOnce(el,'正在保存…',async()=>{
    const config=await api('settings/cloud',{base_url,token,clear_token:changed},'PUT');
    if(!el.isConnected||state.route!=='cloud')return;
    state.cloud=config;$('#secret').value='';
    const ok=!el.dataset.test||await testConnection('cloud');
    if(!el.isConnected||state.route!=='cloud')return;
    const message=ok?(el.dataset.test?'连接成功':'服务器设置已保存'):$('#checkMessage').textContent;
    // 测试失败时地址也已落盘，必须重新取列表，防止继续操作旧服务器的题库编号。
    refresh(true);toast(message,ok?'':'error');
  });
}
pages({me:mePage,ai:aiPage,cloud:cloudPage});
actions({
  about,resetDemo,findSetting,theme:chooseTheme,
  useTheme,
  motion:el=>toggle(el,'motion'),haptic:el=>toggle(el,'haptic'),
  saveAI,clearAI:async()=>{
    if(!await ask('清除密钥？','当前服务商的地址和模型名称会保留。','清除',true))return;
    const {base_url,protocol,model}=state.ai;await api('settings/ai',{base_url,protocol,model,clear_key:true},'PUT');refresh();toast('已清除密钥');
  },
  setCloud:saveCloud,connectDevice,manageDevice,unpair,
  disconnectServer:async el=>{
    if(!await ask('断开当前服务器？','本机将清除服务器地址与访问令牌。服务器上的题库和本机副本都会保留。','断开连接'))return;
    await runOnce(el,'正在断开…',async()=>{
      await api('settings/cloud',{base_url:'',clear_token:true},'PUT');
      if(el.isConnected&&state.route==='cloud'){refresh(true);toast('已断开服务器');}
    });
  },
  clearCloud:async el=>{
    if(!await ask('清除令牌？','服务器地址会保留。','清除',true))return;
    await runOnce(el,'正在清除…',async()=>{
      await api('settings/cloud',{base_url:state.cloud.base_url,clear_token:true},'PUT');
      if(el.isConnected&&state.route==='cloud'){refresh();toast('已清除令牌');}
    });
  },
});
