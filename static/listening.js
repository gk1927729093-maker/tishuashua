import { $, icon, time, readJson, saveJson, toast } from './kit.js';

// 音频独立于每题重建的 DOM，也不写入练习草稿、考试答案或题库。
let player = null;

export function listeningView(q,s){
  if(q.qtype!=='listening')return '';
  return `<section class="listening-player" aria-label="本地听力录音">
    <div class="listening-head">
      <svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true">
        <path d="M3 10v4m4.5-8v12M12 3v18m4.5-14v10M21 10v4"/>
      </svg>
      <bdi class="listening-name">仅在本机播放</bdi>
      <select class="listening-rate" aria-label="播放速度" hidden>
        <option value="0.75">0.75×</option><option value="1" selected>1×</option>
        <option value="1.25">1.25×</option><option value="1.5">1.5×</option><option value="2">2×</option>
      </select>
      <button class="listening-pick" type="button">选择录音</button>
      <input class="listening-file" type="file" accept="audio/*" hidden>
    </div>
    <div class="listening-controls" hidden>
      <button class="listening-play" type="button" aria-label="播放录音">${icon('play',18)}</button>
      <input class="listening-seek" type="range" min="0" max="0" step="0.1" value="0" aria-label="录音进度" disabled>
      <span class="listening-time"></span>
    </div>
    <div class="audio-clip" hidden>
      <button type="button" data-clip="a">标起点</button>
      <button type="button" data-clip="b">标终点</button>
      <button type="button" data-clip="loop" aria-pressed="false">循环</button>
      <button type="button" data-clip="clear">清除</button>
    </div>
    <div class="listening-status" role="status"></div>
  </section>`;
}

function release(track){
  if(!track)return;
  const {audio,url}=track;
  audio.onloadedmetadata=audio.onerror=audio.ontimeupdate=audio.ondurationchange=null;
  audio.onplay=audio.onpause=audio.onended=null;
  audio.pause();
  audio.removeAttribute('src');
  audio.load();
  URL.revokeObjectURL(url);
}

export function stopListening(){
  if(!player)return;
  release(player.pending);
  release(player.track);
  player=null;
}

// 只保存题号、文件属性与区间，录音仍由用户在本机选择。
function loadClip(p){
  const {audio,file}=p.track;
  const saved=readJson('season_clip_'+p.id);
  const previous=p.clip;
  p.clip=saved?.file===file&&saved.a<audio.duration&&saved.b<=audio.duration?saved:{a:0,b:0};
  p.loop=false;
  if(saved?.file===file&&[.75,1,1.25,1.5,2].includes(saved.rate))audio.playbackRate=saved.rate;
  if(p.clip.b){
    audio.currentTime=p.clip.a;
  }else if(previous?.b)audio.pause();
}
function clipUI(p){
  const {a,b}=p.clip, button=k=>$('[data-clip='+k+']',p.root);
  button('a').textContent=a||b?'起 '+time(a):'标起点';
  button('b').textContent=b?'止 '+time(b):'标终点';
  button('loop').disabled=!b;
  button('clear').disabled=!a&&!b;
  button('loop').setAttribute('aria-pressed',String(p.loop));
}
function markClip(p,key){
  if(!p.track||player!==p)return;
  const {audio,file}=p.track,now=audio.currentTime,c=p.clip;
  if(key==='loop'){
    p.loop=!p.loop;
    if(p.loop){
      audio.currentTime=c.a;
      if(audio.paused)$('.listening-play',p.root).click();
    }
  }else{
    if(key==='b'&&now-c.a<0.4)return toast('终点需在起点至少 0.4 秒后');
    if(key==='a'||key==='clear'){c.a=key==='a'?now:0;c.b=0;p.loop=false;}
    if(key==='b'){c.b=now;audio.pause();audio.currentTime=c.a;}
    if(!saveJson('season_clip_'+p.id,{file,a:c.a,b:c.b,rate:audio.playbackRate}))toast('本机空间不足，暂时无法保存区间');
  }
  clipUI(p);
}
function progress(p){
  if(player!==p||!p.track)return;
  const audio=p.track.audio,seek=$('.listening-seek',p.root);
  const duration=Number.isFinite(audio.duration)?audio.duration:0;
  if(p.clip.b&&audio.currentTime>=p.clip.b&&!audio.paused){
    if(p.loop)audio.currentTime=p.clip.a;
    else if(p.only)audio.pause();
  }
  const elapsed=audio.currentTime||0;
  const label=time(elapsed)+' / '+(duration?time(duration):'--:--');
  seek.disabled=!duration;
  seek.max=duration;
  seek.value=elapsed;
  seek.setAttribute('aria-valuetext',label);
  $('.listening-time',p.root).textContent=label;
}

function refresh(p){
  const root=p.root,audio=p.track?.audio;
  $('.listening-name',root).textContent=p.track?.name||'仅在本机播放';
  $('.listening-pick',root).textContent=audio?'更换录音':'选择录音';
  $('.listening-status',root).textContent=p.pending?'正在读取本地录音…':p.error;
  const rate=$('.listening-rate',root);
  $('.audio-clip',root).hidden=rate.hidden=$('.listening-controls',root).hidden=!audio;
  if(!audio)return;
  clipUI(p);
  rate.value=String(audio.playbackRate);
  const play=$('.listening-play',root);
  play.setAttribute('aria-label',audio.paused?'播放录音':'暂停录音');
  play.innerHTML=icon(audio.paused?'play':'pause',18);
  progress(p);
}

// 更换文件时等新录音可读后再释放旧录音，取消选择或选错文件仍可继续听。
function choose(p,file){
  if(player!==p||!file)return;
  release(p.pending);
  p.pending=null;
  const failed='无法播放这段录音，请选择可用的 MP3、M4A 或 WAV 文件。';
  if(!file.size||(file.type&&!file.type.startsWith('audio/')&&file.type!=='application/octet-stream')){
    p.error=failed;refresh(p);return;
  }
  const audio=new Audio();
  const track=p.pending={audio,file:[file.name,file.size,file.lastModified].join('/'),name:file.name,url:URL.createObjectURL(file)};
  p.error='';
  refresh(p);
  audio.onerror=()=>{
    if(player!==p)return;
    if(p.pending===track)p.pending=null;
    else if(p.track===track)p.track=null;
    else return;
    release(track);
    p.error=failed;
    refresh(p);
  };
  audio.onloadedmetadata=()=>{
    if(player!==p||p.pending!==track)return;
    audio.playbackRate=p.track?.audio.playbackRate||1;
    release(p.track);
    p.track=track;p.pending=null;
    loadClip(p);
    audio.ontimeupdate=audio.ondurationchange=()=>progress(p);
    audio.onplay=audio.onpause=audio.onended=()=>refresh(p);
    refresh(p);
  };
  audio.preload='metadata';
  audio.src=track.url;
}

export function bindListening(q,s,view){
  const root=q.qtype==='listening'&&view.querySelector('.listening-player');
  if(!root)return stopListening();
  const chapter=q.chapter||q.book_page||'',bank=q.bank_id??s.bank;
  if(player&&(player.session!==s||player.chapter!==chapter||player.bank!==bank))stopListening();
  const p=player??(player={session:s,chapter,bank,error:''});
  p.root=root;
  if(p.id!==q.id){p.id=q.id;if(p.track)loadClip(p);}
  $('.audio-clip',root).onclick=e=>{if(e.target.dataset.clip)markClip(p,e.target.dataset.clip);};
  // 允许原生拖动与竖向滚动，同时隔离答题页的横滑切题。
  root.addEventListener('touchstart',e=>{if(e.touches.length===1)e.stopPropagation();},{passive:true});
  const input=$('.listening-file',root);
  $('.listening-pick',root).onclick=()=>input.click();
  input.onchange=()=>{
    const file=input.files[0];
    input.value='';
    choose(p,file);
  };
  $('.listening-play',root).onclick=async()=>{
    const audio=p.track?.audio;
    if(!audio||player!==p)return;
    if(!audio.paused){audio.pause();return;}
    p.error='';
    p.only=!!p.clip.b&&audio.currentTime>=p.clip.a&&audio.currentTime<=p.clip.b+.5;
    if(p.only&&audio.currentTime>=p.clip.b)audio.currentTime=p.clip.a;
    try{await audio.play();}
    catch(e){
      if(player!==p||p.track?.audio!==audio||e.name==='AbortError')return;
      p.error='播放失败，请重试或更换录音。';
      refresh(p);
    }
  };
  $('.listening-seek',root).oninput=e=>{
    if(!p.track||player!==p)return;
    p.only=false;
    if(p.loop){p.loop=false;clipUI(p);}
    p.track.audio.currentTime=Number(e.target.value);
    progress(p);
  };
  $('.listening-rate',root).onchange=e=>{
    if(p.track&&player===p){p.track.audio.playbackRate=Number(e.target.value);markClip(p,'rate');}
  };
  refresh(p);
}

window.addEventListener('tsview',e=>{
  if(!['practice','exam'].includes(e.detail))stopListening();
});
window.addEventListener('pagehide',e=>{
  if(!player||!e.persisted)return stopListening();
  // 往返缓存保留现有控件，恢复后可重新选择文件。
  release(player.pending);release(player.track);
  player.pending=player.track=null;
  player.error='';
  refresh(player);
});
