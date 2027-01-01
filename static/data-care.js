import {clearShelf} from './study-shelf.js';
import { $, esc, btn, section, header, area, field, ask, row, sheet, top, save, pref, copy, toast, api, actions, pages, refresh, types, empty, state } from './kit.js';
import { installed } from './updates.js';
import { forgetPractice } from './study.js';

function localBank(item){
  const label=item.source==='plaza'?'广场副本':!item.linked?'本机，未关联私有备份':item.current?'与上次私有备份一致':'本机有改动，需要备份';
  return row('goto','banks',item.name,label,`data-to="bank/${item.id}"`,item.current?'green':'blue');
}
function trashCard(b){
  const info=`${b.count} 题 · 题目正文约 ${Math.ceil(b.bytes/1024)} KB · ${b.expires.slice(0,10)} 起可清理`;
  return `<article class="surface recovery-item"><b>${esc(b.name)}</b><p>${info}</p>
    <small>${esc(b.removed)} 移入 · 编号 ${b.id}</small><div class="buttons">
    ${b.ready?btn('purgeBank','永久清理','','plain red',`data-id="${b.id}"`):''}
    ${btn('restoreBank','恢复题库','refresh','soft',`data-id="${b.id}"`)}</div></article>`;
}
async function questionTrash(id='0',start='0'){
  const bank=Number(id)||0;
  const {items,total,offset,limit}=await api(`recovery/questions?bank_id=${bank}&offset=${Number(start)||0}`);
  const card=q=>`<article class="surface recovery-item recycled-question">
    <small>${esc(q.bank_name)} · ${esc(types[q.qtype]||'题目')}</small>
    <p>${esc(q.stem)}</p>
    <div class="between"><small>${esc(q.removed.slice(0,16))} 移入</small>
      ${btn('restoreQuestion','恢复','refresh','soft mini',`data-id="${q.id}" aria-label="恢复题目 ${esc(q.stem.slice(0,24))}"`)}</div></article>`;
  const page=(label,n,disabled)=>btn('goto',label,'','plain',`data-to="data/questions/${bank}/${n}" ${disabled?'disabled':''}`);
  return header('单题回收站',`${bank?'本题库':'当前学习空间'} · ${total} 题`,'',bank?'bank/'+bank:'data')+
    (total?'<p class="hint-gap">恢复后会回到原题库，保留作答、错因、笔记和收藏。题库中的暂存题全部恢复后即可继续上传。</p>'+
      items.map(card).join('')+
      (total>limit?`<nav class="pager" aria-label="回收站翻页">${page('上一页',offset-limit,!offset)}
        <span>${Math.floor(offset/limit)+1} / ${Math.ceil(total/limit)}</span>${page('下一页',offset+limit,offset+limit>=total)}</nav>`:''):
      empty('verified','没有暂存的题目','整份题库已移入回收站时，请先恢复原题库。',btn('goto',bank?'返回题库':'返回数据检查','','subtle',`data-to="${bank?'bank/'+bank:'data'}"`)));
}
async function restoreQuestion(el){
  const owner=state.profile,path=`recovery/question/${+el.dataset.id}/restore`;
  await api(path,{});
  if(owner!==state.profile)return;
  window.dispatchEvent(new CustomEvent('tsbankschanged',{detail:path}));
  if(el.isConnected){toast('已恢复到原题库');refresh();}
}
async function dataPage(view,bank,start){
  if(view==='questions')return questionTrash(bank,start);
  const d=await api('recovery');
  const lines=x=>`<div class="surface lines">${x}</div>`;
  const backup=section('私有题库备份',btn('goto','管理备份','','plain mini','data-to="cloud"'))+
    (d.banks.length?lines(d.banks.map(localBank).join('')):'暂无本地题库');
  const restore=section('回收站')+
    lines(row('goto','history','单题回收站',`${d.trashed_questions||0} 道暂存题 · 恢复后保留学习记录`,'data-to="data/questions"'))+
    section('已移入回收站的题库 · '+d.trash.length)+
    '<p class="hint-gap">题库在本机至少保留 30 天，之后可手动清理。恢复保留原题号和笔记，已停用的分享码不会重新开启。</p>'+
    d.trash.map(trashCard).join('');
  const versions=d.versions.length?section('覆盖导入前的版本')+lines(d.versions.map(v=>row('restoreVersion','history',v.name,
    `${v.at} · ${v.count} 题`,`data-id="${v.job}"`)).join('')):'';
  return header('数据检查','',btn('feedback','反馈问题','','plain mini'),'me')+
    `<article class="surface plan-card"><b>${d.questions} 题 · ${d.pending} 条学习记录待同步</b>
      <p class="body-copy">本机有 ${d.drafts} 份考试草稿，${d.reports} 份报告。</p>
      <small>考试、计划、分组、存疑和个人复习卡保存在本机。换机或更新前请先检查题库备份和学习同步。覆盖安装即可，请勿卸载或清除数据。</small></article>`+
    backup+'<p class="hint-gap">显示最近一次本机确认的备份状态。云端是否仍保留，请在联网后核对。</p>'+restore+versions;
}
async function handle(el,kind){
  const id=+el.dataset.id;
  const [title,note,path,method]={
    restore:['恢复题库','按原题库编号恢复。同名题库会分别保留。','bank/','POST'],
    purge:['永久清理','本机的这份题库及其作答、笔记、试卷将永久删除。云端备份不会删除。','bank/','DELETE'],
    version:['恢复覆盖前的内容','将还原本次覆盖修改的题目，不动笔记、作答或新增题。若后来又改过题目，将整批取消。','import/','POST']
  }[kind];
  if(!await ask(title+'？',note,title,kind==='purge'))return;
  await api('recovery/'+path+id,undefined,method);
  if(kind==='purge'){
    clearShelf(id);save('practice_english_'+id,null);save('practice_transfer_'+id,null);forgetPractice(id);forgetPractice('m'+id);save('season_groups_'+id,null);
  }
  toast(kind==='purge'?'已清理':'恢复完成');refresh();
}
async function feedback(el){
  const d=await api('recovery');
  if(!el.isConnected)return;
  const head=`题刷刷 Android v${installed} · ${d.banks.length} 个题库 · ${d.questions} 题`;
  const ctx=sheet('软件反馈',field('发生了什么',area('steps',pref('season_feedback',''),'在哪一步遇到了问题？请勿填写账号、密码或题目原文。',4))+
    section('发送前预览')+'<p class="review-facts" id="previewIssue"></p><small>只包含上方内容。复制或分享给管理员，题目错误请用题目详情里的「题目纠错」。</small>',
    {footer:btn('issueCopy','复制','copy','subtle')+(window.TssUI?.shareText?btn('issueShare','选择分享对象','share'):'')});
  const input=$('#steps',ctx.el);input.maxLength=1200;
  input.oninput=()=>{
    ctx.text=head+'\n'+input.value;
    $('#previewIssue',ctx.el).textContent=ctx.text;
    if(!save('season_feedback',input.value||null))toast('无法保存反馈草稿');
  };input.oninput();
}
pages({data:dataPage});
actions({restoreQuestion,restoreBank:el=>handle(el,'restore'),purgeBank:el=>handle(el,'purge'),restoreVersion:el=>handle(el,'version'),
  feedback,issueCopy:()=>copy(top().text),issueShare:()=>window.TssUI.shareText(top().text)});
