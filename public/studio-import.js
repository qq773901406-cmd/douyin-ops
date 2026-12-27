import { dialog, esc } from './workspace-ui.js';
import { editableClip, pictureInterval, pictureSeconds } from '../shared/local-video.mjs';
import { fileIssue, uploadLocalVideo, videoTitle } from './local-video.js';
import { isDouyinVideoDraft, localVideoHash, workspaceVideoIndex } from '../shared/publish-target.mjs';
import { bindFinishedClip, newShot, newVideo, saveVideoEdit, studioDraft, validateVideo } from '../workbuddy/connector/lib/video-projects.mjs';

export function projectDetails(media) {
  const { videoWidth:width, videoHeight:height, duration } = media;
  if (![width, height].every(n => Number.isInteger(n) && n > 0) ||
    !Number.isFinite(duration) || duration <= 0) throw new Error('暂时无法读取视频尺寸或时长，请核对文件。');
  const ratio = width === height ? '1:1' : Math.abs((width / height) / (9 / 16) - 1) < 0.015 ? '9:16'
    : Math.abs((width / height) / (16 / 9) - 1) < 0.015 ? '16:9' : '';
  return { width, height, duration, ratio, studio:!!ratio && duration <= 120 };
}

// A file imported as a finished video is a single asset for review. Do not
// infer internal cuts or record the user's creative/rights review for them.
export function finishedVideo({ details, title, result, aiGenerated, contentDeclaration, now = new Date().toISOString() }) {
  title = title.trim();
  if (!title || [...title].length > 120) throw new Error('请填写不超过 120 字的视频标题。');
  const { width, height, duration, ratio, studio } = details;
  const localVideo = { width, height, duration, sha256:result.sha256, size:result.size, path:result.path,
    ...pictureInterval(duration,result.timing),
    ...(result.fileName ? { fileName:result.fileName } : {}) };
  const fields = {
    status:'待检查', format:'视频', platform:'douyin', pubTitle:title, caption:'', hashtags:'', cover:'',
    asset:result.path, createdAt:now, updatedAt:now, localVideo,
    ...(aiGenerated || contentDeclaration === 'ai-generated' ? { aiGenerated:true, contentDeclaration:'ai-generated' }
      : contentDeclaration === 'external-source' ? { contentDeclaration } : {})
  };
  if (!studio) return { draft:{ ...fields, id:crypto.randomUUID(), date:new Date(now).toLocaleDateString('zh-CN') } };
  const project = validateVideo({
    ...newVideo(), ...fields, title, ratio, status:'completed', id:crypto.randomUUID(), provider:'本机成片导入',
    notes:`本机成片 · ${width} × ${height} · ${Number(duration.toFixed(3))} 秒。按整片登记，未拆分镜头。`,
    shots:[newShot({ action:title, camera:'按原片保留画面', asset:result.path, seconds:Math.max(1, Math.round(pictureSeconds(localVideo))) })]
  });
  const { draft } = studioDraft(project, { drafts:[] });
  return { project:bindFinishedClip(project), draft:{ ...draft, ...fields } };
}

export function priorVideoImport(state, result) {
  if (!/^[a-f0-9]{64}$/u.test(result?.sha256 || '')) throw new Error('没有收到有效的视频校验结果，请重新核对。');
  const same = row => isDouyinVideoDraft(row) && (!row.account || row.account === state.account) &&
    localVideoHash(row) === result.sha256;
  const drafts = state.drafts.filter(same);
  const recycled = state.trash?.some(e => e.collection === 'drafts' && (!e.account || e.account === state.account) && same(e.item));
  const contentDeclaration = workspaceVideoIndex(state).declarations.get(result.sha256);
  return { drafts, recycled:!!recycled, contentDeclaration };
}

export function approvedWholeClip(project) {
  const shot = project.shots?.[0];
  if (project.shots?.length !== 1 || project.motionReference || project.sourceProductionId || shot?.motion ||
      shot?.cut || shot?.reviewStatus !== 'approved' || project.status === 'blocked') return null;
  const file = editableClip(shot.asset,shot.localVideo);
  if (!file || project.asset && (project.asset !== file.path || localVideoHash(project) !== file.sha256)) return null;
  return file;
}

// Saving an approved, uncut take as a film is an identity operation. Preserve
// an existing draft and never transfer an old receipt to a different file.
export function wholeClipDraft(input,state,now = new Date().toISOString()) {
  const file = approvedWholeClip(input);
  if (!file) throw new Error('请核对整段素材和验收状态。');
  const original = input.id && state.videos.find(v=>v.id===input.id);
  if (input.id && (!original || original.updatedAt !== input.updatedAt || original.sourceProductionId ||
      original.asset && (original.asset !== file.path || localVideoHash(original) !== file.sha256)))
    throw new Error('项目或成片已有变化，请打开原项目核对。');
  const {drafts,recycled,contentDeclaration} = priorVideoImport(state,file);
  if (drafts.length>1) throw new Error('相同视频已有多份抖音草稿，请在发布计划中核对原稿。');
  if (!drafts.length && recycled) throw new Error('相同视频的草稿已在回收站，请先恢复原稿。');
  const project = saveVideoEdit({...input,asset:file.path,status:'completed',
    id:input.id || crypto.randomUUID(),createdAt:original?.createdAt || now,updatedAt:now},original);
  project.localVideo = file;
  if (contentDeclaration==='ai-generated') {
    project.aiGenerated=true; project.contentDeclaration=contentDeclaration;
  } else if (contentDeclaration && !project.contentDeclaration) project.contentDeclaration=contentDeclaration;
  const result = studioDraft(project,state);
  if (result.existing && (result.changed || localVideoHash(result.draft)!==file.sha256))
    throw new Error('关联草稿的素材不同，请先核对原稿。');
  if (drafts.length && !result.existing) return {draft:drafts[0],existing:true};
  if (!result.existing) Object.assign(result.draft,{createdAt:now,updatedAt:now,status:'待检查'});
  return {project, draft:result.draft, existing:result.existing};
}

export function importFinishedVideo({ getState, save, openDraft, notify, refresh, shot }) {
  const state = getState(), account = state.account;
  let file, blob, details, transfer, previewTimer, autoTitle = '';
  const heading = shot ? '选择镜头 ' + (shot.index + 1) + ' 的素材' : '导入已有成片';
  const confirmLabel = shot ? '用作本镜素材' : '保存并打开草稿';
  const modal = dialog(heading, `<form id="finished-video-form">
    <div class="finished-pick">
      <input id="finished-file" type="file" accept=".mp4,.mov,.webm" hidden>
      <button type="button" class="button button-light" data-pick>选择本机视频</button>
      <span>MP4、MOV 或 WebM · 最大 ${shot ? 1 : 4} GB</span>
    </div>
    <video controls playsinline preload="auto" aria-label="本机成片预览" hidden></video>
    <p class="form-hint" data-file-info role="status">可拖放一个视频到这里。保存前只在当前页面预览。</p>
    <div class="field" ${shot ? 'hidden' : ''}><label for="finished-title">作品标题</label>
      <input type="text" id="finished-title" ${shot ? '' : 'required'} maxlength="120" placeholder="选择后从文件名提取" autocomplete="off"></div>
    <label class="check-row"><input id="finished-ai" type="checkbox"><span>这条视频包含 AI 生成内容</span></label>
    <p class="form-hint" data-import-mode>${shot ? '仅更新当前分镜，保存项目前可继续编辑。' : '保存到本机并打开草稿，待你确认内容和排期。'}</p>
    <p class="form-error" role="alert"></p>
    <div data-copy hidden><progress max="100" value="0" aria-label="复制进度"></progress>
      <span role="status"></span> <button type="button" class="text-link" data-cancel>取消复制</button></div>
    <div class="form-actions"><button class="button button-green" type="submit" disabled>${confirmLabel}</button></div>
  </form>`, { guard:() => !transfer || confirm('正在复制成片，停止复制并关闭？') });
  modal.classList.add('finished-dialog');
  modal.setAttribute('aria-label',heading);
  const $ = sel => modal.querySelector(sel);
  const video = $('video'), title = $('#finished-title'), choose = $('[data-pick]'), input = $('#finished-file');
  const info = $('[data-file-info]'), warning = $('.form-error'), send = $('[type=submit]'), status = $('[data-copy]');
  const mode = $('[data-import-mode]'), declaration = $('#finished-ai');
  const active = () => modal.open && state === getState() && account === getState().account;
  const cleanup = () => {
    clearTimeout(previewTimer);
    video.onloadeddata = video.onerror = null;
    video.pause();
    if (transfer) transfer.abort();
    transfer = null;
    file = details = null;
    if (blob) { URL.revokeObjectURL(blob); blob = ''; }
    video.removeAttribute('src');
    video.load();
  };
  modal.addEventListener('close',cleanup,{once:true});
  function busy(copying) {
    status.hidden = !copying;
    choose.disabled = input.disabled = title.disabled = declaration.disabled = copying;
    send.disabled = copying || !details;
    send.textContent = copying ? '正在复制…' : confirmLabel;
  }
  function clearSelection(message = '') {
    cleanup();
    if (title.value === autoTitle) title.value = '';
    autoTitle = '';
    video.hidden = true;
    declaration.checked = false;
    info.textContent = '请选择一条可正常播放的视频。';
    mode.textContent = '保存前只在当前页面预览。';
    warning.textContent = message;
    busy(false);
  }
  function select(picked) {
    if (!picked || transfer) return;
    const message = fileIssue(picked) || (shot && picked.size > 1024 ** 3 ? '单个镜头不能超过 1 GB。' : '');
    clearSelection(message);
    if (message) return;
    file = picked;
    video.hidden = false;
    if (!title.value.trim()) title.value = autoTitle = videoTitle(file.name);
    info.textContent = '正在读取 ' + file.name;
    mode.textContent = '确认视频可以正常播放后再保存。';
    const current = blob = URL.createObjectURL(file);
    previewTimer = setTimeout(() => {
      if (current === blob && !details) clearSelection('读取视频超时，请检查文件是否在本机并重新选择。');
    }, 30000);
    video.onloadeddata = () => {
      if (current !== blob || video.currentSrc !== current || video.readyState < 2 || video.error) return;
      clearTimeout(previewTimer);
      try {
        details = projectDetails(video);
        if (shot && details.duration > 120) throw new Error('单个镜头不能超过 120 秒，请先精简。');
        info.textContent = `${details.width} × ${details.height} · ${Number(details.duration.toFixed(3))} 秒 · ${file.name}`;
        mode.textContent = shot ? '按实际时长拼接，保留完整画面。选择后此镜头回到待验收，不会创建草稿。'
          : details.studio
          ? '将整片存为一个待验收的制作项目，同时新建草稿。不会自动投稿。'
          : '此片超出单镜时长或常用画幅范围，仅保留完整成片并新建草稿。不会裁剪或投稿。';
        busy(false);
      } catch (error) { clearSelection(error.message); }
    };
    video.onerror = () => {
      if (blob !== current || video.src !== current || !video.error) return;
      clearSelection('无法预览此视频，请检查文件或改用兼容的 MP4。');
    };
    video.src = current;
  }
  choose.onclick = () => input.click();
  input.onchange = () => { select(input.files?.[0]); input.value = ''; };
  modal.addEventListener('dragover',event => { event.preventDefault(); });
  modal.addEventListener('drop',event => {
    event.preventDefault();
    if (transfer) return;
    if (event.dataTransfer.files.length !== 1) { clearSelection('请一次选择一条视频。'); return; }
    select(event.dataTransfer.files[0]);
  });
  const cancel = () => {
    if (transfer) transfer.abort();
    transfer = null; busy(false);
    info.textContent = shot ? '复制已取消，当前分镜未变。' : '复制已取消，未创建草稿。';
  };
  $('[data-cancel]').onclick = cancel;
  $('form').onsubmit = async event => {
    event.preventDefault();
    if (transfer || !file || !details) return;
    if (!active()) { warning.textContent = '工作区已变更，请关闭后重新打开。'; return; }
    if (!shot && !title.value.trim()) { warning.textContent = '请填写视频标题。'; title.focus(); return; }
    video.pause();
    const options = { details, title:title.value, aiGenerated:declaration.checked };
    const controller = transfer = new AbortController();
    busy(true);
    warning.textContent = '';
    status.querySelector('progress').value = 0;
    status.querySelector('span').textContent = '正在复制到本机…';
    try {
      const result = await uploadLocalVideo(file, controller.signal, bytes => {
        if (controller !== transfer) return;
        const percent = Math.min(Math.floor(bytes / file.size * 100), 100);
        status.querySelector('progress').value = percent;
        status.querySelector('span').textContent = percent === 100 ? '核对本机副本…' : '已复制 ' + percent + '%';
      }, { finishedVideo:true });
      if (!active() || controller !== transfer) {
        if (controller === transfer) throw new Error('工作区已变化，未创建草稿。');
        return;
      }
      if (!details) throw new Error('视频无法播放，请核对成片。');
      if (shot) {
        shot.attach({ ...options,result:{...result,...pictureInterval(details.duration,result.timing)} });
        transfer = null; modal.close();
        notify(result.warning || '视频已放入镜头 ' + (shot.index+1) + '。请核对画面与声音，再记录验收结果。');
        return;
      }
      const { drafts: duplicates, recycled, contentDeclaration } = priorVideoImport(state, result);
      if (duplicates.length) {
        transfer = null; modal.close();
        if (duplicates.length === 1) openDraft(duplicates[0].id);
        notify(duplicates.length > 1 ? '相同视频已有多份抖音草稿，请到发布计划中核对。'
          : options.aiGenerated && !duplicates[0].aiGenerated ? '已有草稿，未更改声明。请在审批时核实 AI 生成声明。'
          : duplicates[0].asset !== result.path ? '相同视频已有草稿，请核对原稿的文件位置。'
          : '相同视频已有草稿，未重复建稿。');
        return;
      }
      if (recycled)
        throw new Error('相同视频已有草稿在回收站中。请到数据管理恢复，未重复建稿。');
      const { project, draft } = finishedVideo({ ...options, result, contentDeclaration });
      if (project) state.videos.push(project);
      state.drafts.push(draft);
      save();
      transfer = null; modal.close();
      if (openDraft(draft.id) === false) refresh();
      notify(result.warning || (project ? '已创建制作项目与待检查草稿，正在同步到本机。' : '已创建待检查草稿，正在同步到本机。'));
    } catch (error) {
      if (controller === transfer) {
        transfer = null; busy(false);
        warning.textContent = error.message;
      }
    }
  };
  return modal;
}
