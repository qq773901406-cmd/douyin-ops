import { dialog, esc, request } from './workspace-ui.js';
import { videoLabel, shotRate, selectedDuration } from '../shared/local-video.mjs';

const endpoint = '/api/operations/assembly';
const action = (key,label,primary=false) => `<button type="button" class="button ${primary?'button-green':'button-light'}" data-assembly="${key}">${label}</button>`;
const seconds = n => Number.isFinite(n) && n > 0 ? Number(n.toFixed(3)) + ' 秒' : '待检测';
const states = { failed:'合成未完成', cancelled:'任务已取消', requires_action:'需要处理', interrupted:'合成中断', unknown:'结果待核对' };

function clips(project) {
  const clipRate=shotRate(project.shots[0]);
  const lengths = project.shots.map(selectedDuration);
  const total = lengths.every(n=>Number.isFinite(n) && n>0) ? lengths.reduce((a,b)=>a+b,0) : null;
  return `<div class="assembly-title"><strong>${esc(project.title)}</strong>
    <span>${project.shots.length} 段 · ${esc(project.ratio)} · ${clipRate} 帧/秒</span></div>
    <details open><summary>${lengths.length===1?'选用片段 · ':'按以下顺序拼接，选段总长'}${seconds(total)}</summary>
    <ol>${project.shots.map((shot,i)=>`<li><span>${esc(videoLabel(shot))}</span><small>${shot.cut ? (shot.cut.startFrame/clipRate).toFixed(3)+'–'+(shot.cut.endFrame/clipRate).toFixed(3)+' 秒 · ' : ''}${seconds(lengths[i])}</small></li>`).join('')}</ol></details>
    <p class="form-hint">保持原速和完整画面，画幅不同时留边。保留原声，无声段保持静音。最多 120 秒，实际时长以成片为准。</p>
    <p class="form-hint">本机免费合成，单独保存成片和抖音草稿。不会覆盖分镜、加入队列或发布。${project.aiGenerated || project.contentDeclaration==='ai-generated'?'草稿将保留 AI 生成声明。':''}</p>`;
}

// Only link a result to the original video and draft. A user may have
// changed the asset or moved one of these records to the trash since then.
function linked(state,receipt) {
  const video = state.videos.find(v=>v.id===receipt.videoId);
  const draft = state.drafts.find(d=>d.id===receipt.draftId);
  const matches = item => item?.sourceMediaTaskId===receipt.taskId && item?.localVideo?.sha256===receipt.sha256 &&
    item.asset && item.localVideo.path===item.asset;
  if (!receipt.taskId || !/^[0-9a-f]{64}$/u.test(receipt.sha256) || !matches(video)) return {};
  return { video, draft:matches(draft) && draft.asset===video.asset && draft.sourceVideoId===video.id ? draft : null };
}

export function openAssembly({ project, getState, savedRevision, refreshWorkspace, refresh, go, openDraft }) {
  const account = getState().account;
  const single=project.shots.length===1;
  const modal = dialog(single?'核对剪辑':'分镜合成',`<div class="studio-assembly">${clips(project)}
    <div data-assembly-result></div><p role="status">正在核对项目和历史任务…</p>
    <div class="form-actions"></div></div>`);
  const result = modal.querySelector('[data-assembly-result]');
  const status = modal.querySelector('[role=status]');
  const buttons = modal.querySelector('.form-actions');
  let receipt, timer, revision, issued=false, busy=false;
  const active = () => modal.open && getState().account===account;
  const taskLink = () => receipt?.taskId ? action('task','查看原任务') : '';
  const refreshAction = () => action('refresh','查询进度');
  const query = async () => (await request(endpoint+'?project='+encodeURIComponent(project.id),{cache:'no-store'})).assembly;
  function show(message,actions='') {
    status.textContent = message;
    if (buttons.innerHTML!==actions) buttons.innerHTML = actions;
  }
  function fail(message) {
    if (active()) show(message,taskLink()+refreshAction());
  }
  async function completion() {
    show('合成完成，正在核对成片和草稿…',taskLink());
    await refreshWorkspace();
    if (!active()) return;
    refresh();
    const {video,draft} = linked(getState(),receipt);
    if (!video) return fail('任务已完成，成片记录已变化或尚未同步。请核对原任务和回收站。');
    modal.querySelector('details').open = false;
    modal.querySelector('.studio-assembly').classList.add('is-complete');
    modal.scrollTop = 0;
    result.innerHTML = `<video controls playsinline preload="metadata" aria-label="合成结果预览" src="/api/media?path=${encodeURIComponent(video.asset)}"></video>
      <p><b>${seconds(receipt.seconds)} · ${esc(receipt.frames)} 帧</b> · 画面和音轨已解码检查</p>`;
    result.querySelector('video').addEventListener('error',()=>fail('成片无法播放，请核对本机文件或查看任务。'),{once:true});
    show((receipt.restored?'已从原文件恢复归档，未重新合成。':receipt.oldVersion?'这是相同分镜的原合成结果。':'') +
      (draft ? '草稿已保存。请核对成片和文案。' : '原草稿已变更或移除，请检查草稿和回收站。'),
      taskLink() + (draft ? action('draft','打开关联草稿',true) : ''));
  }
  async function present(next) {
    if (!active()) return;
    if (!next?.status || (next.status!=='ready' && !next.taskId) || receipt?.taskId && receipt.taskId!==next.taskId && next.retryOf!==receipt.taskId)
      return fail('任务记录已发生变化，请核对原任务。');
    receipt=next;
    if (next.status==='completed') return completion();
    if (next.status==='running') {
      show((next.message || '正在本机合成')+'。可关闭窗口，稍后从此项目查看结果。',taskLink());
      timer = setTimeout(()=>void update(),1600);
      return;
    }
    if (['ready','paused'].includes(next.status)) {
      if (issued) return fail('尚未查到已启动的合成任务，请稍后查询。未自动重试。');
      if (next.oldVersion) return fail('原任务对应的项目已修改，请先核对原任务。');
      show(next.taskId?'已找到未启动的合成计划。':single?'请确认选段和画幅。':'请确认素材顺序和画幅。',taskLink()+action('start',single?'生成短片和新草稿':'开始本机合成',true));
      return;
    }
    if (next.action==='restore') {
      show('已有核验完成的本机视频。可恢复成片和待检查草稿，不重新渲染。',taskLink()+action('restore','恢复原片归档',true));
      return;
    }
    const retry = next.action==='retry' && ['requires_action','failed','cancelled'].includes(next.status);
    show([states[next.status] || '请核对原任务',next.message].filter(Boolean).join(' · '),
      taskLink()+refreshAction()+(retry?action('retry','修复后重试拼接',true):''));
  }
  async function update(operation='refresh') {
    if (busy || !active()) return;
    busy=true;
    clearTimeout(timer);
    try {
      if (!revision) {
        const base = await savedRevision();
        await refreshWorkspace();
        if (!active()) return;
        if (base!==await savedRevision() || getState().videos.find(p=>p.id===project.id)?.updatedAt!==project.updatedAt)
          throw new Error('项目有新版本，请关闭窗口并重新打开项目核对。');
        revision=base;
      }
      if (operation==='refresh') return await present(await query());
      const recovery=operation==='retry' || operation==='restore';
      if (recovery) {
        if (receipt?.action!==operation || !receipt.taskId) return;
        if (operation==='retry' && !confirm('修复好原问题后，再运行一次本机拼接？原任务记录会保留。')) return;
      } else if (issued || !['ready','paused'].includes(receipt?.status) || receipt.oldVersion) return;
      show(operation==='restore'?'正在核对原文件并恢复归档…':'正在提交本机任务…');
      if (revision!==await savedRevision()) throw new Error('工作区已更新，请关闭并重新核对。');
      if (!active()) return;
      issued=true;
      let next;
      try {
        next=(await request(endpoint,{method:'POST',headers:{'If-Match':revision},
          body:JSON.stringify({projectId:project.id,account,...(recovery?{action:operation,taskId:receipt.taskId}:{})})})).assembly;
      } catch (error) {
        if (!active()) return;
        if (error.status>=400 && error.status<500) throw error;
        // The server may have durably accepted the operation. Read only.
        show('未收到完整回执，正在查询原任务…');
        next=await query();
      }
      await present(next);
    } catch (error) {
      fail(error.message || '暂时无法读取任务，请检查本地服务。');
    } finally { busy=false; }
  }
  buttons.addEventListener('click',event=>{
    const key = event.target.closest('[data-assembly]')?.dataset.assembly;
    if (!active()) return;
    if (['start','refresh','retry','restore'].includes(key)) void update(key);
    if (key==='task' && receipt?.taskId) { modal.close(); go('operations?record='+encodeURIComponent(receipt.taskId)); }
    if (key==='draft' && receipt?.status==='completed') {
      const {draft}=linked(getState(),receipt);
      if (!draft) return fail('关联草稿已变化，请重新核对。');
      modal.close(); openDraft(draft.id);
    }
  });
  modal.addEventListener('close',()=>{ clearTimeout(timer); result.querySelector('video')?.pause(); },{once:true});
  void update();
  return modal;
}
