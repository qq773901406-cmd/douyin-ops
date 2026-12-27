import { bindFinishedClip, trimFinishedClip, newVideo, newShot, copyVideo, saveVideoEdit, studioDraft, videoPrompt, shotPrompt, shotBoundary, resetChangedCuts, videoQuality, videoStatuses, videoRatios, videoReviewStatuses } from '../workbuddy/connector/lib/video-projects.mjs';
import { fileIssue, uploadLocalVideo, verifyLocalVideo, videoTitle } from './local-video.js';
import { approvedWholeClip, importFinishedVideo, wholeClipDraft } from './studio-import.js';
import { moveToTrash } from '../workbuddy/connector/lib/workspace-actions.mjs';

import { studioFields as fields, studioCache, readStudioCache, studioKey, legacyStudioKey } from './studio-cache.js';
import { videoAttachment, videoLabel, clipFrames, shotRate, selectedDuration, pictureSeconds } from '../shared/local-video.mjs';
import { clipSlots, openClipBatch } from './studio-clips.js';
import { trimShot, secondsAt } from './studio-trim.js';
import { openLengthCheck } from './studio-lengths.js';
import { openShotReview, reviewStart } from './studio-review.js';
import { studioResume } from './studio-resume.js';
import { openAssembly } from './studio-assembly.js';
import { referenceDuration, secondsText } from '../workbuddy/connector/lib/motion-reference.mjs';
import { characterFile } from '../workbuddy/connector/lib/character-image.mjs';
import { prepareFilmNotes, verifyFilmTarget } from './film-notes.js';
import { assemblyIssue } from '../shared/studio-assembly.mjs';

const visualFields = ['subject', 'setting', 'style', 'characterReference', 'visualIdentity', 'ratio'];
const shotVisualFields = ['seconds', 'action', 'camera', 'referenceImage', 'startState', 'endState', 'asset'];
const comparable = (key, value) => key === 'seconds' ? Number(value) : String(value ?? '').replace(/\r\n/gu, '\n').trim();
const totalSeconds = project => Number(project.shots.reduce((sum,shot)=>sum+referenceDuration(shot),0).toFixed(6));
const timeLabel=(shot,start,end)=>shot?.motion ?
  '原片 '+secondsText(shot.motion.startUs)+'–'+secondsText(shot.motion.endUs)+' 秒' : start+'–'+end+' 秒';
const actualSeconds = p => Number.isFinite(p.localVideo?.duration) && p.localVideo.duration > 0 &&
  (!p.localVideo.path || p.localVideo.path === p.asset) ? p.localVideo.duration : 0;
const displaySeconds = p => actualSeconds(p) ? '成片 ' + Number(actualSeconds(p).toFixed(3)) + ' 秒' : '计划 ' + totalSeconds(p) + ' 秒';
const dateValue = project => Date.parse(project.updatedAt || project.createdAt) || 0;
const searchText = value => String(value || '').normalize('NFKC').toLocaleLowerCase().trim();

export function createVideoStudio({ getState, save, go, openDraft, notify, esc, savedRevision, refreshWorkspace }) {
  const account = () => getState().account || '';
  let editorAccount, recovery, legacyLoaded = false;
  let editing = newVideo(), changed = false, draftSaved = false;
  let editorStorageError = false;
  let filter = 'all';
  let query = '';
  let sort = 'updated';
  let draftTimer;
  let upload = null;
  let comparison, quickImport, assembly, reference, checkingClip;
  let referencesOpen = true;
  let openShotDetails = new Set();
  const $ = selector => document.querySelector(selector);
  const button = (label, action, extra = '') => `<button type="button" class="button button-light" data-video="${action}" ${extra}>${label}</button>`;
  const field = (label, name, value, multiline = false, attrs = '') => `<div class="field"><label for="video-${name}">${label}</label>${multiline ? `<textarea id="video-${name}" name="${name}" maxlength="5000" ${attrs}>${esc(value)}</textarea>` : `<input id="video-${name}" name="${name}" value="${esc(value)}" ${attrs}>`}</div>`;
  const options = (values, selected) => Object.entries(values).map(([value, label]) => `<option value="${value}" ${value === selected ? 'selected' : ''}>${label}</option>`).join('');
  const select = (label, name, values, value) => `<div class="field"><label for="video-${name}">${label}</label><select id="video-${name}" name="${name}">${options(values, value)}</select></div>`;
  function characterPanel(index) {
    const single=Number.isInteger(index), shot=single && editing.shots[index];
    const own=(single ? shot.referenceImage : editing.characterReference)?.trim();
    const path=own || editing.characterReference?.trim();
    const local=characterFile(path);
    const label=own?'查看或更换参考图':single?'单独选图':'选择角色图';
    const description=local ? (own?'已关联本机图':'沿用全片角色图') : path?'路径与链接仅作记录':'可选本机图片或从其他项目复用。';
    return `<div class="character-panel" data-character-panel="${single?index:'all'}">
      ${local?`<img loading="lazy" alt="参考图预览" src="/api/media?path=${encodeURIComponent(path)}">`:''}
      ${button(label,'character-image',single?'data-index="'+index+'"':'')}
      <span>${description}</span></div>`;
  }
  function updateCharacters() {
    for (const panel of document.querySelectorAll('#video-form [data-character-panel]')) {
      const id=panel.dataset.characterPanel;
      panel.outerHTML=characterPanel(id==='all'?undefined:Number(id));
    }
  }
  const shotField = (label, key, shot, index, multiline = false, placeholder = '') => {
    const id = `shot-${key}-${index}`;
    const attrs = `id="${id}" data-shot-field="${key}" maxlength="${key === 'reviewNotes' ? 5000 : 2000}" placeholder="${esc(placeholder)}"`;
    return `<div class="field"><label for="${id}">${label}</label>${multiline ? `<textarea ${attrs}>${esc(shot[key] || '')}</textarea>` : `<input ${attrs} value="${esc(shot[key] || '')}">`}</div>`;
  };

  function shotStage(shot) {
    if (shot.reviewStatus === 'rejected') return { key: 'rejected', label: '退回', color: 'orange' };
    if (!String(shot.asset || '').trim()) return { key: 'unproduced', label: '待生成', color: '' };
    if (shot.reviewStatus === 'clipChecked') return { key: 'clipChecked', label: '待核衔接', color: 'orange' };
    if (shot.reviewStatus === 'approved') return { key: 'approved', label: '通过', color: 'green' };
    return { key: 'pending', label: '待验收', color: 'blue' };
  }

  function shotMedia(shot,index) {
    const record = videoAttachment(shot.asset,shot.localVideo);
    const label = record ? [record.fileName,record.duration ? Number(pictureSeconds(record).toFixed(3)) + ' 秒' : ''].filter(Boolean).join(' · ') : '';
    return `<div class="shot-media">
      ${button(shot.asset ? '更换视频' : '选择本机视频','attach-shot',`data-index="${index}"`)}
      ${record ? `${clipFrames(record,shotRate(shot))>=2 ? button(shot.cut?'调整截取':'截取片段','trim',`data-index="${index}"`) : ''}
        <small>${shot.cut?'原片预览 · ':''}${esc(label)}</small>
        ${shot.cut ? `<strong data-selected-cut>选用 ${secondsAt(shot.cut.startFrame,shotRate(shot))}–${secondsAt(shot.cut.endFrame,shotRate(shot))} 秒 · 共 ${Number(selectedDuration(shot).toFixed(3))} 秒</strong>` : ''}
        <video controls playsinline preload="none" src="/api/media?path=${encodeURIComponent(shot.asset)}" aria-label="镜头 ${index+1} 视频预览"></video>
        <small data-clip-error role="alert" hidden>此素材无法播放，请重新选择后再验收。</small>` :
        '<small>可直接选文件，保存项目后按分镜顺序拼接。</small>'}
    </div>`;
  }

  function editCut(index) {
    if (quickImport?.open || !editing.shots[index]) return;
    if (upload) throw new Error('请先完成或取消文件复制。');
    if (staleMessage()) throw new Error(staleMessage());
    const project=editing, shot=project.shots[index];
    const separate=project.shots.length===1 && project.status==='completed' && !shot.motion && project.asset===shot.asset;
    if(separate && project.sourceProductionId) throw new Error('请在原生产任务中核对这条成片。');
    document.querySelectorAll('#video-form video').forEach(video=>video.pause());
    quickImport=trimShot({index,shot,separate,reference:project.motionReference,apply(cut) {
      if (editing!==project || shot!==project.shots[index] || editorAccount!==account() || staleMessage())
        throw new Error('当前分镜已变化，请关闭窗口后再核对。');
      if (shot.cut?.startFrame===cut?.startFrame && shot.cut?.endFrame===cut?.endFrame) return;
      if (separate && cut) {
        setEditor(trimFinishedClip(project,cut),true);
        repaint();
        quickImport.addEventListener('close',()=>$('#studio-assembly-bar [data-video="review-shots"]')?.focus(),{once:true});
        notify('剪辑已暂存。请验收选段，原成片与原草稿保留。');
        return;
      }
      const previous=editing.shots.slice();
      const next=editing.shots[index]={...shot,reviewStatus:'pending'};
      if (cut) next.cut=cut;
      else delete next.cut;
      const affected=resetChangedCuts(previous,editing.shots);
      markChanged(true); repaint();
      quickImport.addEventListener('close',()=>$('#shot-reviewStatus-'+index)?.focus(),{once:true});
      notify('已更新选段。请重新验收镜头 '+[index,...affected].map(i=>i+1).join('、')+'。');
    }});
  }

  function matchLengths() {
    if (quickImport?.open || assembly?.open || !editing.motionReference) return;
    if (upload) throw new Error('请先完成或取消文件复制。');
    if (staleMessage()) throw new Error(staleMessage());
    const project=editing,shots=project.shots;
    const isCurrent=()=>project===editing && shots===editing.shots && editorAccount===account() && !staleMessage();
    document.querySelectorAll('#video-form video').forEach(video=>video.pause());
    quickImport=openLengthCheck({project,isCurrent,edit(index) {
      try { editCut(index); } catch(error) { notify(error.message); }
    },apply({project:next,affected}) {
      if(!isCurrent()) throw new Error('当前分镜已改变，请重新打开。');
      editing=next;
      markChanged(true);
      repaint();
      quickImport.addEventListener('close',()=>$('#studio-assembly-bar [data-video="review-shots"]')?.focus(),{once:true});
      notify('已更新选段，原片保留。请验收镜头 '+affected.map(i=>i+1).join('、')+'。');
    }});
  }

  function attachShot(index) {
    if (upload) throw new Error('正在复制成片，请结束后再选择镜头。');
    if (quickImport?.open || !editing.shots[index]) return;
    const project = editing, shot = project.shots[index];
    quickImport = importFinishedVideo({getState,notify,shot:{index,attach({result,details,aiGenerated}) {
      if (project !== editing || shot !== project.shots[index] || editorAccount !== account())
        throw new Error('项目或镜头已变化，请关闭窗口并重新选择。');
      const attached = videoAttachment(result.path,{...result,...details});
      if (!attached) throw new Error('没有收到本机素材记录，请重新核对。');
      if (project.motionReference && (attached.sha256===project.motionReference.sha256 || attached.path===project.motionReference.path))
        throw new Error('不能用原动作参考片代替本镜结果。');
      if (editing.shots.some((row,i)=>i!==index && (row.asset===result.path ||
          videoAttachment(row.asset,row.localVideo)?.sha256===attached.sha256)))
        throw new Error('此视频已绑定到其他镜头，请选择不同素材。');
      const previous = editing.shots.slice();
      const name = videoTitle(attached.fileName);
      if (!editing.title.trim()) editing.title = name;
      editing.shots[index] = { ...shot,asset:result.path,localVideo:attached,reviewStatus:'pending',
        action:shot.action.trim() ? shot.action : name,
        seconds:shot.motion ? shot.seconds : Math.max(1,Math.round(pictureSeconds(attached))) };
      delete editing.shots[index].cut;
      if (aiGenerated) { editing.aiGenerated = true; editing.contentDeclaration = 'ai-generated'; }
      resetChangedCuts(previous,editing.shots);
      openShotDetails.add(shot.id);
      markChanged(true);
      repaint();
      quickImport.addEventListener('close',()=>$('#shot-reviewStatus-' + index)?.focus(),{once:true});
    }}});
  }

  function chooseClips(files,useLibrary=false,rework=false) {
    if (quickImport?.open || assembly?.open) return;
    if (upload) throw new Error('请等当前成片复制结束再选片。');
    if (staleMessage()) throw new Error(staleMessage());
    if (!clipSlots(editing,rework).length) throw new Error(rework ? '请先标记需要返工的原动作镜头。' : '分镜已满，请单独更换素材或移除镜头。');
    const original=editing, originalShots=editing.shots;
    const isCurrent=()=>editorAccount===account() && editing===original && original.shots===originalShots && !staleMessage();
    quickImport=openClipBatch({project:original,files,rework,titles:getState().videos.map(p=>p.title),library:useLibrary?getState:null,isCurrent,adaptRatio:!changed && !original.id,apply(next,slots) {
      if (!isCurrent()) throw new Error('原项目已变化，请核对后再选择。');
      editing=next;
      if (rework && original.id) { openShotDetails.clear(); reference=undefined; }
      for (const index of slots) openShotDetails.add(editing.shots[index].id);
      markChanged(true);
      repaint();
      quickImport.addEventListener('close',()=>{
        const row=$('[data-shot="'+slots[0]+'"]');
        row?.querySelector('.shot-media')?.scrollIntoView({block:'center'});
        row?.querySelector('video')?.focus({preventScroll:true});
      },{once:true});
      notify(rework?'已换入 '+slots.length+' 镜，请重新验收。'+(original.id?'保存时会建立修订版。':'') :
        '已放入 ' + slots.length + ' 段视频。请逐镜验收，保存后可在本机拼接。');
    }});
  }

  function boundaryMarkup(index) {
    const cut = shotBoundary(editing.shots, index);
    if (!cut) return '';
    const label = { match: '文字已衔接，待核对画面', missing: '起止状态待补充', check: '请核对动作衔接' }[cut.status];
    return `<div class="shot-cut" data-status="${cut.status}">
      <div><b>镜头 ${index} 结尾</b><span>${esc(cut.before || '尚未填写')}</span></div>
      <div><b>镜头 ${index + 1} 开场</b><span>${esc(cut.after || '尚未填写')}</span></div>
      <div><span>${label}</span>${cut.before && cut.status !== 'match' ? button('沿用上一镜结尾', 'inherit-pose', `data-index="${index}"`) : ''}</div>
    </div>`;
  }

  function qualityMarkup() {
    const counts = { unproduced: 0, pending: 0, clipChecked:0, approved: 0, rejected: 0 };
    for (const shot of editing.shots) counts[shotStage(shot).key]++;
    const quality = videoQuality(editing);
    return `<div class="chip-list" aria-label="当前项目分镜进度"><span class="pill">待生成 ${counts.unproduced}</span><span class="pill blue">待验收 ${counts.pending}</span>${counts.clipChecked?'<span class="pill orange">待核衔接 '+counts.clipChecked+'</span>':''}<span class="pill green">通过 ${counts.approved}</span><span class="pill orange">退回 ${counts.rejected}</span></div>
      ${editing.motionReference && counts.rejected ? '<div class="form-actions">'+button('导出返工镜头 · '+counts.rejected,'rework-pack')+
        (clipSlots(editing,true).length?button('换入返工结果','rework-clips'):'')+'</div>' : ''}
      <p class="form-hint">${quality.readyForAssembly ? '制作记录已满足合成检查条件。合成前仍需打开实际素材，检查连续性、动作与声音。' : '逐镜生成、逐镜验收，通过后再合成。参考图和素材路径只作记录，填入路径不代表文件已生成或校验。'}</p>
      ${quality.issues.length ? `<details data-quality-issues><summary class="form-hint">查看 ${quality.issues.length} 项制作检查提示</summary><ul class="form-hint">${quality.issues.map(issue => `<li>${esc(issue.message)}</li>`).join('')}</ul></details>` : ''}`;
  }

  function assemblyBar() {
    if (editing.shots.length===1) {
      const shot=editing.shots[0];
      if (reviewStart(editing.shots)<0 || editing.sourceProductionId) return '';
      const trimmed=!!shot.cut, passed=shot.reviewStatus==='approved';
      const eligible=trimmed || !!shot.motion;
      const whole=approvedWholeClip(editing);
      const problem=eligible && passed ? assemblyIssue(editing) : null;
      const label=changed || !editing.id ? '保存并核对剪辑' : '生成或查看短片';
      const hint=problem?.message || (eligible ?
        (passed ? '本镜已通过，可单独生成短片和待检查草稿。' : '请先验收选用的画面和声音。') :
        whole ? '整段可直接用于草稿，保留原画面和声音。已有同片草稿时打开原稿。' :
        (passed ? '整片已通过验收。' : '可直接验收整片。')+'截取后可另存短片，原文件保留。');
      return `<div class="assembly-bar"><span class="form-hint">${esc(hint)}</span>
        ${clipFrames(shot.localVideo,shotRate(shot))>=2 ? button(trimmed?'调整截取':'截取片段','trim-single') : ''}
        ${button(passed?'回看验收':trimmed?'验收选段':'验收整片','review-shots')}
        ${whole ? button(checkingClip?'正在核对文件…':'整段用于草稿','whole-draft',checkingClip?'disabled':'') : ''}
        ${eligible && passed && !problem ? button(label,'assemble') : ''}</div>`;
    }
    const problem = assemblyIssue(editing);
    const hint = problem?.message || '所有分镜已验收。可在本机拼接并生成待检查草稿。';
    const label = problem ? Number.isInteger(problem.index) ? '前往镜头 ' + (problem.index+1) : ''
      : changed || !editing.id ? '保存并核对拼接' : '拼接与查看结果';
    return `<div class="assembly-bar"><span class="form-hint">${esc(hint)}</span>
      ${reviewStart(editing.shots)>=0 ? button('逐镜验收','review-shots') : ''}
      ${label ? button(label,'assemble') : ''}</div>`;
  }

  function reviewShots() {
    if (upload) throw new Error('请先完成或取消文件复制。');
    if (quickImport?.open) return;
    if (staleMessage()) throw new Error(staleMessage());
    const project=editing, rows=editing.shots;
    const isCurrent=()=>project===editing && rows===editing.shots && editorAccount===account() &&
      !staleMessage() && !!$('#video-form');
    document.querySelectorAll('#video-form video').forEach(video=>video.pause());
    quickImport=openShotReview({project,isCurrent,notify,record(index,status,notes) {
      if (!isCurrent() || !rows[index]) throw new Error('本次验收已过期，请重新打开分镜。');
      const field=$('#shot-reviewStatus-'+index), note=$('#shot-reviewNotes-'+index);
      if (!field || !note || !Object.hasOwn(videoReviewStatuses,status) || notes.length>5000)
        throw new Error('无法更新本镜记录，请检查状态和备注。');
      if (rows[index].reviewStatus===status && rows[index].reviewNotes===notes) return;
      rows[index].reviewStatus=field.value=status;
      rows[index].reviewNotes=note.value=notes;
      markChanged(true);
    }});
    quickImport.addEventListener('close',()=>{
      if (isCurrent()) $('#studio-assembly-bar [data-video="assemble"], #studio-assembly-bar [data-video="whole-draft"]')?.focus({preventScroll:true});
    },{once:true});
  }

  async function useWholeClip() {
    if (checkingClip || quickImport?.open || assembly?.open) return;
    if (upload) throw new Error('请先完成或取消文件复制。');
    const file=approvedWholeClip(editing), form=$('#video-form');
    if (!file || !form?.reportValidity()) return;
    if (staleMessage()) throw new Error(staleMessage());
    const project=editing, snapshot=JSON.stringify(project), owner=account();
    const controller=checkingClip=new AbortController();
    updateQuality();
    try {
      await verifyLocalVideo(file,'/api/media?path='+encodeURIComponent(file.path),
        AbortSignal.any([controller.signal,AbortSignal.timeout(120000)]));
      if (!form.isConnected || controller.signal.aborted) return;
      if (editing!==project || account()!==owner || editorAccount!==owner || upload || quickImport?.open ||
          assembly?.open || staleMessage() || JSON.stringify(editing)!==snapshot)
        throw new Error('文件核对过程中项目已变化，请确认后再试。');
      const state=getState();
      const {project:finished,draft,existing}=wholeClipDraft(project,state);
      if (finished) {
        const index=state.videos.findIndex(item=>item.id===finished.id);
        if (index<0) state.videos.push(finished); else state.videos[index]=finished;
        if (!existing) state.drafts.push(draft);
        setEditor(finished,false);
        save(); repaint();
      }
      if (openDraft(draft.id)!==false)
        notify(existing ? '已打开同片草稿，原文案与记录保留。' : '整段已存为待检查草稿，未转码。');
    } catch (error) {
      if (!controller.signal.aborted && form.isConnected)
        throw error.name==='TimeoutError' ? new Error('文件核对超时，请检查本机视频。') : error;
    } finally {
      if (checkingClip===controller) {
        checkingClip=null;
        if ($('#video-form')) updateQuality();
      }
    }
  }

  function prepareAssembly() {
    if (upload) throw new Error('请等待当前视频复制完成，或先取消复制。');
    if (assembly?.open) return;
    const problem = assemblyIssue(editing);
    if (problem) {
      if (Number.isInteger(problem.index)) {
        const row=$('[data-shot="'+problem.index+'"]');
        row.querySelector('details[data-shot-details]').open=true;
        const shot=editing.shots[problem.index];
        const selector = shot.asset && shot.reviewStatus!=='approved' ? '[data-shot-field="reviewStatus"]' : '[data-video="attach-shot"]';
        row.querySelector(selector).focus();
        row.querySelector('.shot-media').scrollIntoView({block:'center'});
      }
      notify(problem.message);
      return;
    }
    if (staleMessage()) throw new Error(staleMessage());
    if (changed || !editing.id) {
      if (!$('#video-form').reportValidity()) return;
      saveProject();
    }
    const project=getState().videos.find(p=>p.id===editing.id);
    if (!project) throw new Error('项目已变化，请先重新打开。');
    assembly=openAssembly({project,getState,savedRevision,refreshWorkspace,refresh:updateProjectList,go,openDraft});
  }

  function updateQuality() {
    const bar = $('#studio-assembly-bar');
    if (bar) {
      const markup=assemblyBar();
      if (bar.innerHTML!==markup) bar.innerHTML=markup;
    }
    const panel = $('#video-quality-summary');
    if (panel) {
      const expanded = !!panel.querySelector('[data-quality-issues]')?.open;
      panel.innerHTML = qualityMarkup();
      if (expanded && panel.querySelector('[data-quality-issues]')) panel.querySelector('[data-quality-issues]').open = true;
    }
    document.querySelectorAll('[data-shot-stage]').forEach((el, index) => {
      if (!editing.shots[index]) return;
      const stage = shotStage(editing.shots[index]);
      el.textContent = stage.label; el.className = `pill ${stage.color}`;
    });
    document.querySelectorAll('[data-shot-boundary]').forEach(el => {
      const markup = boundaryMarkup(Number(el.dataset.shotBoundary));
      if (el.innerHTML !== markup) el.innerHTML = markup;
    });
  }

  function capture() {
    const form = $('#video-form');
    if (!form) return;
    const data = Object.fromEntries(new FormData(form));
    const visualChanged = visualFields.some(key => comparable(key, editing[key]) !== comparable(key, data[key]));
    for (const key of fields) editing[key] = data[key] ?? '';
    referencesOpen = !!form.querySelector('[data-video-references]')?.open;
    openShotDetails = new Set();
    const invalidated = [];
    const oldShots = editing.shots;
    const rows = [...form.querySelectorAll('[data-shot]')];
    editing.shots = rows.map((row, index) => {
      const previous = editing.shots[index];
      const shot = { ...previous, seconds: row.querySelector('[data-shot-seconds]').value, action: row.querySelector('[data-shot-action]').value, camera: row.querySelector('[data-shot-camera]').value };
      for (const input of row.querySelectorAll('[data-shot-field]')) shot[input.dataset.shotField] = input.value;
      if (shot.localVideo && shot.asset.trim() !== shot.localVideo.path) {
        delete shot.localVideo;
        delete shot.cut;
      }
      if (['approved','clipChecked'].includes(previous.reviewStatus) && shot.reviewStatus === previous.reviewStatus && (visualChanged || shotVisualFields.some(key => comparable(key, previous[key]) !== comparable(key, shot[key])))) {
        shot.reviewStatus = 'pending';
        row.querySelector('[data-shot-field="reviewStatus"]').value = 'pending';
        invalidated.push(index + 1);
      }
      if (row.querySelector('[data-shot-details]')?.open) openShotDetails.add(shot.id);
      return shot;
    });
    for (const index of resetChangedCuts(oldShots, editing.shots)) {
      rows[index].querySelector('[data-shot-field="reviewStatus"]').value = 'pending';
      invalidated.push(index + 1);
    }
    if (invalidated.length) notify(`镜头 ${invalidated.sort((a, b) => a - b).join('、')} 的设定、素材或衔接有变化，需重新验收。原备注已保留`);
  }

  function syncAccount() {
    if (account() === editorAccount) return;
    if (changed) persistEditor();
    cancelUpload();
    if (quickImport?.open) quickImport.close();
    if (comparison?.open) comparison.close();
    if (assembly?.open) assembly.close();
    reference=undefined;
    editorAccount = account();
    recovery = null;
    filter = 'all'; query = ''; sort = 'updated';
    legacyLoaded = editorStorageError = false;
    let stored;
    try { stored = readStudioCache(getState(), sessionStorage); } catch { editorStorageError = true; }
    if (stored?.problem) recovery = stored;
    editing = stored?.project ? bindFinishedClip(stored.project) : newVideo();
    legacyLoaded = !!stored?.project && stored.source === legacyStudioKey;
    changed = draftSaved = !!stored?.project;
    referencesOpen = !stored?.project || !editing.characterReference || !editing.visualIdentity;
    openShotDetails = new Set();
  }

  function staleMessage() {
    if (!editing.id) return '';
    const current = getState().videos.find(p => p.id === editing.id);
    if (!current) return '原项目已不存在。可将当前分镜另存为新项目。';
    if (current.updatedAt !== editing.updatedAt) return '原项目已有更新。请重新打开最新项目，或将当前分镜另存为新项目。';
    return '';
  }

  function editorStatus() {
    if (editorStorageError) return '暂存失败，请先保存或导出';
    if (changed) return draftSaved ? '编辑已暂存本标签页' : '正在暂存编辑…';
    return editing.id ? '已保存项目 · 同步见顶部' : '填写后保存';
  }

  function updateEditorStatus() {
    if ($('#video-edit-status')) $('#video-edit-status').textContent = editorStatus();
  }

  function persistEditor() {
    clearTimeout(draftTimer);
    draftTimer = null;
    if (!changed) return;
    try {
      if (recovery?.source === studioKey(editorAccount)) throw new Error('无法覆盖未恢复的暂存。');
      sessionStorage.setItem(studioKey(editorAccount), studioCache(editorAccount, editing));
      if (legacyLoaded) { sessionStorage.removeItem(legacyStudioKey); legacyLoaded = false; }
      draftSaved = true; editorStorageError = false;
    } catch { draftSaved = false; editorStorageError = true; }
    updateEditorStatus();
  }

  function clearEditorDraft() {
    clearTimeout(draftTimer);
    try {
      if (recovery?.source !== studioKey(editorAccount)) sessionStorage.removeItem(studioKey(editorAccount));
      if (legacyLoaded) sessionStorage.removeItem(legacyStudioKey);
      legacyLoaded = editorStorageError = false;
    }
    catch { editorStorageError = true; }
    draftSaved = false;
  }

  function markChanged(immediate = false) {
    changed = true; draftSaved = false;
    clearTimeout(draftTimer);
    if (immediate) persistEditor(); else draftTimer = setTimeout(persistEditor, 350);
    updateEditorStatus();
    if ($('#video-error')) $('#video-error').textContent = '';
    if ($('#video-duration')) $('#video-duration').textContent = `计划 ${totalSeconds(editing)} 秒 · ${editing.shots.length} 个镜头`;
    let elapsed = 0;
    document.querySelectorAll('[data-shot-time]').forEach((el, index) => { const start=elapsed,shot=editing.shots[index]; elapsed=Number((elapsed+referenceDuration(shot)).toFixed(6)); el.textContent=timeLabel(shot,start,elapsed); });
    updateQuality();
  }

  function cancelUpload() {
    if (!upload) return;
    const { controller } = upload; upload = null; controller.abort();
    updateUploadStatus();
  }

  function canReplaceEditor() {
    if ((changed || upload) && !confirm(upload ? '正在上传成片。取消上传并放弃当前未保存的编辑？' : '当前制作表单尚未保存，放弃这些修改？')) return false;
    cancelUpload(); return true;
  }

  function setEditor(project, isChanged, { keepReference = false } = {}) {
    if (comparison?.open) comparison.close();
    if (assembly?.open) assembly.close();
    if (!keepReference && !(project.id && project.id===editing.id)) reference=undefined;
    comparison = null;
    clearEditorDraft(); editing = bindFinishedClip(structuredClone(project)); changed = isChanged;
    editing.shots = editing.shots.map((shot, index) => newShot({ ...shot, id: shot.id || `legacy-shot-${index + 1}` }));
    referencesOpen = !editing.characterReference || !editing.visualIdentity;
    openShotDetails = new Set();
    if (changed) persistEditor();
  }

  function repaint(focusSelector) {
    $('#view').innerHTML = render();
    if (focusSelector) $(focusSelector)?.focus({ preventScroll: true });
  }

  function download(text, name = 'video-plan') {
    const type = 'text/plain;charset=utf-8';
    const url = URL.createObjectURL(new Blob([text], { type }));
    const a = document.createElement('a'); a.href = url; a.download = `${name}-${new Date().toISOString().slice(0, 10)}.txt`; a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function mediaMarkup() {
    const asset = editing.asset.trim();
    const origin = editing.id && getState().videos.find(p => p.id === editing.id);
    const marked = editing.aiGenerated || origin?.aiGenerated || editing.contentDeclaration === 'ai-generated';
    const receipt = origin?.generationReceipt || origin?.sourceMediaTaskId;
    const source = videoAttachment(asset,editing.localVideo);
    const hint = [source ? [source.fileName, actualSeconds(editing) ? displaySeconds(editing) : ''].filter(Boolean).join(' · ') : '', marked ? '已标记 AI 生成，准备发布时保留声明。' : '',
      receipt ? asset === origin.asset ? '已保留原成片的制作记录。' : '成片已更换，原文件的验收结果不适用于新视频。' : ''].filter(Boolean).join(' ');
    let external;
    try { const url = new URL(asset); if (['http:', 'https:'].includes(url.protocol)) external = url.href; } catch {}
    const localVideo = !external && /^(?:[a-z]:[\\/]|\/)/i.test(asset) && /\.(mp4|mov|webm)$/i.test(asset);
    return `${hint ? `<p class="form-hint" data-studio-origin>${esc(hint)}</p>` : ''}<div class="media-toolbar">${button('选择成片并上传', 'choose-media', upload ? 'disabled' : '')}<input type="file" id="video-media-file" accept=".mp4,.webm,.mov" hidden><span class="form-hint">复制到本地工作区，支持 MP4 / WebM / MOV，最大 4GB。</span></div>
      <div class="media-progress" id="video-upload-progress" ${upload ? '' : 'hidden'}><progress max="100" value="${upload?.percent || 0}" aria-label="成片上传进度"></progress><span role="status">${esc(upload?.message || '')}</span>${button('取消上传', 'cancel-upload')}</div>
      ${external ? `<a class="button button-light" href="${esc(external)}" target="_blank" rel="noopener noreferrer">打开成片链接 ↗</a>` : localVideo ? `<video id="video-media-preview" class="media-preview" controls playsinline preload="metadata" src="/api/media?path=${encodeURIComponent(asset)}">当前浏览器不支持视频预览。</video><p id="video-media-error" class="form-hint" hidden>无法预览。请确认素材已上传到工作台；某些 MOV 或视频编码需要先转成兼容的 MP4。原文件路径仍然保留。</p>` : `<p class="form-hint">上传成片后可在这里播放；其他本地路径仅作为制作记录保留。</p>`}`;
  }

  function updateMediaPanel() {
    if ($('#video-media-panel')) $('#video-media-panel').innerHTML = mediaMarkup();
    if ($('#video-asset')) $('#video-asset').readOnly = !!upload;
    if ($('#video-save')) $('#video-save').disabled = !!upload;
  }

  function updateUploadStatus() {
    const progress = $('#video-upload-progress');
    if (progress) {
      progress.hidden = !upload;
      if (upload) { progress.querySelector('progress').value = upload.percent; progress.querySelector('[role="status"]').textContent = upload.message; }
    }
    const choose = $('[data-video="choose-media"]'); if (choose) choose.disabled = !!upload;
    if ($('#video-save')) $('#video-save').disabled = !!upload;
    if ($('#video-asset')) $('#video-asset').readOnly = !!upload;
  }

  async function uploadFile(file) {
    if (!file || upload) return;
    const issue = fileIssue(file);
    if (issue) { notify(issue); return; }
    capture();
    if (editorAccount !== account()) { notify('工作区已变化，请重新选择成片。'); return; }
    const current = { controller: new AbortController(), percent: 0, message: '正在复制 ' + file.name,
      editor:editing, asset:editing.asset, account:editorAccount };
    upload = current; updateUploadStatus();
    try {
      const result = await uploadLocalVideo(file, current.controller.signal, bytes => {
        if (upload !== current) return;
        current.percent = Math.min(100, Math.floor(bytes / file.size * 100));
        current.message = current.percent === 100 ? '正在核对本机副本…' : '正在复制 ' + file.name + ' · ' + current.percent + '%';
        updateUploadStatus();
      });
      if (upload !== current) return;
      if (current.account !== account() || current.editor !== editing || current.asset !== editing.asset)
        throw new Error('项目、工作区或成片已改变，原素材未更改。');
      upload = null;
      editing.asset = result.path;
      editing.localVideo = videoAttachment(editing.asset,result);
      if ($('#video-asset')) $('#video-asset').value = result.path;
      markChanged(true); updateMediaPanel();
      notify(result.warning || '成片已复制到本机并暂存路径，保存项目后归档');
    } catch (error) {
      if (upload !== current) return;
      upload = null; updateUploadStatus(); notify(error.message);
      if ($('#video-error')) $('#video-error').textContent = error.message;
    }
  }

  function filteredProjects() {
    const term = searchText(query);
    return getState().videos.filter(p => (filter === 'all' || p.status === filter) && (!term || searchText([p.title, p.subject, p.setting, p.provider, p.blocker, p.notes, videoLabel(p), ...p.shots.map(videoLabel)].join(' ')).includes(term))).map((project, index) => ({ project, index })).sort((a, b) => {
      const by = sort === 'title' ? a.project.title.localeCompare(b.project.title, 'zh-CN') : sort === 'duration' ? (actualSeconds(a.project) || totalSeconds(a.project)) - (actualSeconds(b.project) || totalSeconds(b.project)) : dateValue(b.project) - dateValue(a.project);
      return by || b.index - a.index;
    }).map(item => item.project);
  }

  function projectList() {
    const visible = filteredProjects();
    return `<p class="project-count" role="status">找到 ${visible.length} 个项目 / 共 ${getState().videos.length} 个</p>${visible.length ? visible.map(p => `<article class="card project-card ${p.id === editing.id ? 'selected' : ''}"><div class="kb-meta"><span class="pill ${p.status === 'completed' ? 'green' : p.status === 'blocked' ? 'orange' : ''}">${esc(videoStatuses[p.status])}</span><span>${esc(p.ratio)} · ${displaySeconds(p)}</span></div><h3>${esc(p.title)}</h3><p class="project-description">${esc(p.subject || (p.localVideo && videoLabel(p)) || '尚未填写主角')}</p>${p.status === 'blocked' ? `<p class="project-blocker">${esc(p.blocker)}</p>` : ''}<small class="muted">${esc(p.provider || '工具待选择')} · ${p.cost === '' ? '费用待核实' : esc(p.cost) + ' 元'}</small>${dateValue(p) ? `<p class="project-updated">更新于 ${esc(new Date(dateValue(p)).toLocaleString('zh-CN'))}</p>` : ''}<div class="form-actions">${button('编辑', 'edit', `data-id="${esc(p.id)}"`)}${button('复制项目', 'duplicate', `data-id="${esc(p.id)}"`)}${p.status === 'completed' ? button('准备发布', 'publish', `data-id="${esc(p.id)}"`) : ''}${button('删除', 'delete', `data-id="${esc(p.id)}"`)}</div></article>`).join('') : `<div class="card empty"><div class="empty-icon">▶</div><b>${getState().videos.length ? '没有找到匹配项目' : '先做第一条视频'}</b><div>${getState().videos.length ? '试试其他关键词或状态。' : '填写左侧信息，或使用“小猫跳舞模板”。'}</div>${query || filter !== 'all' ? button('清除筛选', 'clear-filters') : ''}</div>`}`;
  }

  function updateProjectList() { if ($('#video-project-list')) $('#video-project-list').innerHTML = projectList(); }

  function render() {
    syncAccount();
    const projects = getState().videos;
    let elapsed = 0;
    return `<div class="page-head"><div><p class="eyebrow">VIDEO STUDIO</p><h1>把一个想法，做成一条视频。</h1><p>整理分镜与制作说明，记录进度，成片后接着准备发布。</p></div><div class="page-actions"><button type="button" class="button button-green" data-video="import-finished">导入已有成片</button>${button('＋ 空白项目', 'new')}${button('小猫跳舞模板', 'kitten')}${button('双猫击掌 · 20 秒', 'kitten-duet')}</div></div>
      <div class="studio-summary"><span><b>${projects.length}</b> 个制作项目</span><span><b>${projects.filter(p => p.status === 'producing').length}</b> 制作中</span><span><b>${projects.filter(p => p.status === 'completed').length}</b> 已完成</span><p>制作单交给 Agent 或选用的工具执行，逐镜验收后合成。</p></div>
      <div class="studio-layout"><section class="card studio-editor"><div class="card-title"><h3>${editing.id ? '编辑制作项目' : '新建制作项目'}</h3><span id="video-edit-status" class="pill" role="status">${editorStatus()}</span></div>
      <p class="form-hint">编辑会按工作区暂存于本标签页，刷新后可继续。按 Ctrl / ⌘ + S 保存项目。</p>
      ${recovery ? `<div class="notice orange" role="status">${esc(recovery.problem)}
        ${button('导出暂存','backup-cache')}${button('清除这份暂存','forget-cache')}</div>` : ''}
      ${staleMessage() ? `<div class="notice orange">${esc(staleMessage())}</div>` : ''}
      <form id="video-form"><div class="form-grid">
      <div class="full">${field('视频名称', 'title', editing.title, false, 'required maxlength="120" placeholder="例如：小猫捡到发夹后跳舞"')}</div>
      ${field('主角与外观', 'subject', editing.subject, true)}${field('场景', 'setting', editing.setting, true)}
      ${field('画面风格', 'style', editing.style)}${select('画幅', 'ratio', Object.fromEntries(videoRatios.map(x => [x, x])), editing.ratio)}
      </div><div class="divider"></div>
      <details data-video-references ${referencesOpen ? 'open' : ''}><summary><b>角色参考与视觉约束</b></summary>
      <p class="form-hint">选一次全片角色图，所有镜头都能用。可以在单个镜头中另选一张。</p>
      ${characterPanel()}
      <div class="form-grid">${field('角色参考图路径或链接', 'characterReference', editing.characterReference || '', false, 'maxlength="2000" placeholder="统一使用的角色参考图"')}${field('参考视频 URL', 'referenceVideo', editing.referenceVideo || '', false, 'maxlength="2000" placeholder="用于参考节奏、动作或构图的视频链接"')}
      <div class="full">${field('全片视觉约束', 'visualIdentity', editing.visualIdentity || '', true, 'placeholder="例如：固定毛色、脸型、体型和木地板场景；发夹戴上后持续保留；只出现猫爪"')}</div></div></details>
      <div class="section-row"><h2>分镜脚本与验收</h2><span class="pill" id="video-duration">计划 ${totalSeconds(editing)} 秒 · ${editing.shots.length} 个镜头</span></div>
      <div class="motion-entry">${button(editing.motionReference?'查看原片与切点':'按原片拆镜','motion')}
        ${editing.motionReference?button('核对原动作时长','lengths'):''}
        <span>${editing.motionReference?esc(editing.motionReference.fileName)+' · '+editing.motionReference.frames+' 帧 · 可逐帧标记动作、导出静音片段。':'从本机视频提取切点，按原动作生成角色替换提示词。'}</span>
      </div>
      <div class="clip-batch-entry" data-clip-drop>
        ${button('批量放入分镜','clips')}${button('从本机素材库选','library')}<span>或将视频拖到这里。${editing.motionReference?'按镜头编号补齐替换结果，保留已有素材。':'保留已有素材，优先填空镜头。'}</span>
      </div>
      <div id="video-quality-summary" class="media-panel" role="status" aria-live="polite">${qualityMarkup()}</div>
      <div class="shot-list">${editing.shots.map((shot, index) => {
        const start=elapsed; elapsed=Number((elapsed+referenceDuration(shot)).toFixed(6));
        const stage = shotStage(shot);
        return `<section class="shot" data-shot="${index}"><div class="shot-heading"><b>镜头 ${String(index + 1).padStart(2, '0')} <small data-shot-time>${timeLabel(shot,start,elapsed)}</small></b><span data-shot-stage class="pill ${stage.color}">${stage.label}</span><label>${shot.motion?'平台计划':'时长'} <input type="number" data-shot-seconds min="1" max="120" step="1" required value="${esc(shot.seconds)}" aria-label="镜头 ${index + 1} 时长"> 秒</label></div>
        <div class="field"><label for="shot-action-${index}">画面与动作</label><textarea id="shot-action-${index}" data-shot-action required maxlength="5000" placeholder="每镜优先安排一个清晰动作">${esc(shot.action)}</textarea></div>
        <div class="field"><label for="shot-camera-${index}">镜头与构图</label><textarea id="shot-camera-${index}" data-shot-camera rows="2" maxlength="1000">${esc(shot.camera)}</textarea></div>
        <details data-shot-details ${openShotDetails.has(shot.id) ? 'open' : ''}><summary>本机视频、参考与验收</summary>
        <p class="form-hint">请核对实际画面里的角色、道具和姿态。修改设定、素材或相邻切点后，受影响的镜头会转回待验收。</p>
        ${index ? `<div data-shot-boundary="${index}">${boundaryMarkup(index)}</div>` : ''}
        <div class="form-grid"><div class="full">${characterPanel(index)}${shotField('本镜参考图路径或链接', 'referenceImage', shot, index, false, '留空时沿用全片角色图')}</div>
        ${shotField('起始状态', 'startState', shot, index, true, '例如：小猫站在木地板上，粉色发夹在右前爪旁')}${shotField('结束状态', 'endState', shot, index, true, '例如：同一只小猫低头看发夹，发夹位置不变')}
        <div class="full">${shotField('本镜素材路径或链接', 'asset', shot, index, false, '也可在下方选择本机视频')}${shotMedia(shot,index)}</div>
        <div class="field"><label for="shot-reviewStatus-${index}">验收状态</label><select id="shot-reviewStatus-${index}" data-shot-field="reviewStatus">${options(videoReviewStatuses, shot.reviewStatus || 'pending')}</select></div>
        <div class="full">${shotField('验收问题 / 修改备注', 'reviewNotes', shot, index, true, '例如：第 2 秒发夹消失，退回重做；或记录已核对的动作与衔接')}</div></div></details>
        <div class="shot-actions">${button('单镜提示词', 'shot-prompt', `data-index="${index}" aria-label="镜头 ${index + 1} 单镜提示词"`)}${button('动作对照', 'compare-shot', `data-index="${index}" aria-label="镜头 ${index + 1} 动作对照"`)}${!editing.motionReference ? button('↑ 上移', 'move-up', `data-index="${index}" ${index === 0 ? 'disabled' : ''}`)+button('↓ 下移', 'move-down', `data-index="${index}" ${index === editing.shots.length - 1 ? 'disabled' : ''}`)+button('复制分镜', 'copy-shot', `data-index="${index}" ${editing.shots.length >= 12 ? 'disabled' : ''}`)+button('移除', 'remove-shot', `data-index="${index}" ${editing.shots.length === 1 ? 'disabled' : ''}`):button('导出原动作','motion',`data-index="${index}"`)}</div></section>`;
      }).join('')}</div>
      <div class="form-actions">${editing.motionReference ? '<span class="form-hint">在原片中调整切点。平台计划秒数仅用于预估，提示词与对照均按原片实际时间。</span>' : button('＋ 添加分镜', 'add-shot', editing.shots.length >= 12 ? 'disabled' : '')+'<span class="form-hint">每个镜头 1–120 秒，最多 12 个。</span>'}</div>
      <div id="studio-assembly-bar">${assemblyBar()}</div>
      <div class="divider"></div><div class="form-grid">
      ${select('制作状态', 'status', videoStatuses, editing.status)}${field('计划使用的工具', 'provider', editing.provider, false, 'placeholder="例如：WorkBuddy、Wan、剪辑软件"')}
      ${select('费用策略', 'budget', { free: '仅免费方案', confirm: '付费前确认' }, editing.budget)}${field('预计费用（元，未知留空）', 'cost', editing.cost, false, 'type="number" min="0" step="0.01" placeholder="待核实"')}
      <div class="full">${field('成片文件路径或链接', 'asset', editing.asset, false, `placeholder="上传后自动填写，也可手动记录" ${upload ? 'readonly' : ''}`)}<div id="video-media-panel" class="media-panel">${mediaMarkup()}</div></div>
      ${field('遇到的问题', 'blocker', editing.blocker, true, 'placeholder="例如：额度不足、缺少动作参考"')}${field('补充要求 / 音乐说明', 'notes', editing.notes, true)}
      </div><div class="form-actions studio-save-bar"><button class="button button-green" id="video-save" type="submit" ${upload ? 'disabled' : ''}>保存制作项目</button>${button('预览提示词', 'preview-prompt')}${button('复制提示词', 'copy')}${button('导出制作单', 'export')}${editing.id ? button('另存为新项目', 'save-as-new') : ''}</div>
      <p id="video-error" class="form-error" role="alert"></p></form></section>
      <aside class="studio-projects"><div class="section-row"><h2>我的制作项目</h2></div>
      <div class="project-filters"><div class="field"><label for="video-search">搜索项目</label><input id="video-search" type="search" value="${esc(query)}" placeholder="名称、角色、场景、文件名或工具"></div><div class="project-filter-row"><div class="field"><label for="video-filter">制作状态</label><select id="video-filter">${options({ all: '全部状态', ...videoStatuses }, filter)}</select></div><div class="field"><label for="video-sort">排列方式</label><select id="video-sort">${options({ updated: '最近更新', title: '名称顺序', duration: '时长从短到长' }, sort)}</select></div></div></div>
      <div id="video-project-list">${projectList()}</div>
      <div class="notice green"><span>↗</span><span><b>接着完成制作</b><br>把完整制作单交给 Agent 或选用的工具执行；生成后填回每镜素材、记录验收，再合成并上传成片。这里的参考路径与验收状态均为制作记录。价格和免费额度以工具实际显示为准。</span></div></aside></div>`;
  }

  function showPrompt(text, message = '核对角色参考、分镜起止状态与验收要求后，把制作单交给 Agent 或你选择的生成、剪辑工具执行。', index) {
    $('#video-prompt-dialog')?.remove();
    const dialog = document.createElement('dialog'); dialog.id = 'video-prompt-dialog'; dialog.className = 'recovery-dialog prompt-dialog';
    const title = Number.isInteger(index) ? `镜头 ${index + 1} · 单镜提示词` : '完整制作提示词';
    if (Number.isInteger(index)) dialog.dataset.shotNumber = String(index + 1);
    dialog.setAttribute('aria-labelledby', 'video-prompt-title');
    dialog.innerHTML = `<h2 id="video-prompt-title">${title}</h2><p role="status">${esc(message)}</p><label class="sr-only" for="video-prompt-text">${title}</label><textarea id="video-prompt-text" readonly></textarea><div class="form-actions">${button('复制正文', 'copy-prompt')}${button('选中全部', 'select-prompt')}${button('导出 TXT', 'export-prompt')}${button('关闭', 'close-prompt')}</div>`;
    const body = dialog.querySelector('textarea');
    body.value = text;
    body.setSelectionRange(0, 0);
    dialog.addEventListener('close', () => dialog.remove()); document.body.append(dialog); dialog.showModal();
    body.scrollTop = 0;
  }

  function saveProject(asNew = false) {
    if (upload) throw new Error('请等待成片上传完成，或先取消上传。');
    if (editorAccount !== account()) throw new Error('工作区已变化，请重新打开制作台。');
    if (!asNew && staleMessage()) throw new Error(staleMessage());
    const now = new Date().toISOString();
    // Saving an edit as new preserves its content; duplicating a project starts a fresh production.
    const videos = getState().videos;
    const original = editing.id && videos.find(p => p.id === editing.id);
    const project = saveVideoEdit({ ...editing, id: asNew ? crypto.randomUUID() : editing.id || crypto.randomUUID(),
      createdAt: asNew ? now : editing.createdAt || now, updatedAt: now }, original);
    const uploadRecord = videoAttachment(project.asset,editing.localVideo);
    if (uploadRecord && !project.localVideo && (asNew || original?.asset !== project.asset))
      project.localVideo = uploadRecord;
    const index = videos.findIndex(p => p.id === project.id);
    if (index < 0) videos.push(project); else videos[index] = project;
    setEditor(project, false, { keepReference: !asNew }); save(); repaint(); notify('制作项目已记录，正在同步到本地服务');
  }

  function currentEdits() {
    if (editorAccount===account()) return changed ? editing : null;
    try { return readStudioCache(getState(),sessionStorage)?.project; }
    catch { return null; }
  }

  function pending() {
    return studioResume(getState(),currentEdits());
  }

  function continueStudio(button) {
    syncAccount();
    const row=pending().find(item=>item.id===button.dataset.project && String(item.draft)===button.dataset.studioDraft);
    if (!button.isConnected || !row || row.kind!==button.dataset.studioResume ||
        (row.shotId||'')!==button.dataset.sourceShot) {
      notify('制作进度已有变化，请刷新首页后再试。');return;
    }
    if (!row.draft) {
      const project=getState().videos.find(p=>p.id===row.id && (!p.account || p.account===account()));
      if (!project || !canReplaceEditor()) return;
      setEditor(project,false);
    }
    if (row.shotId) openShotDetails.add(row.shotId);
    go('video');
    const region=Number.isInteger(row.index) ? $('[data-shot="'+row.index+'"]') : $('#video-form');
    const control={
      blocked:'#video-blocker', rework:'[data-shot-field="reviewStatus"]', attach:'[data-video="attach-shot"]',
      assemble:'[data-video="assemble"]', whole:'[data-video="whole-draft"]', check:'[data-video="attach-shot"]',
      conflict:'[data-video="save-as-new"]',review:'[data-shot-field="reviewStatus"]'
    }[row.kind] || '#video-title';
    const target=region?.querySelector(control) || $('#video-title');
    target?.focus({preventScroll:true});
    target?.scrollIntoView({block:'center'});
    if (row.kind==='review') reviewShots();
  }

  async function handleClick(event) {
    const resume=event.target.closest('[data-studio-resume]');
    if (resume) { continueStudio(resume); return true; }
    const target = event.target.closest('[data-video]');
    if (!target) return false;
    if (editorAccount !== account()) { repaint(); notify('工作区已变化，请核对后继续。'); return true; }
    capture();
    const action = target.dataset.video;
    const state = getState();
    const project = state.videos.find(p => p.id === target.dataset.id);
    try {
      if (recovery && action === 'backup-cache') {
        const raw = sessionStorage.getItem(recovery.source);
        if (raw === null) throw new Error('暂存已移除。');
        download(raw,'video-editor-backup');
        return true;
      }
      if (recovery && action === 'forget-cache') {
        if (confirm('清除未恢复的暂存内容？此操作无法撤销，已保存的项目和成片不受影响。')) {
          sessionStorage.removeItem(recovery.source);
          recovery = null;
          if (changed) persistEditor();
          repaint();
        }
        return true;
      }
      if (action === 'import-finished') {
        if (upload) throw new Error('正在复制成片，请等复制完成或先取消。');
        if (!quickImport?.open) quickImport = importFinishedVideo({ getState, save, openDraft, notify, refresh:updateProjectList });
        return true;
      }
      if(action==='character-image') {
        if (quickImport?.open || assembly?.open) return true;
        if(upload) throw new Error('请等当前成片复制完成再选图。');
        const original=editing,shots=original.shots, index=target.dataset.index===undefined?undefined:Number(target.dataset.index);
        const field=$(index===undefined?'#video-characterReference':'#shot-referenceImage-'+index);
        const isCurrent=()=>field?.isConnected && target.isConnected && editorAccount===account() &&
          editing===original && editing.shots===shots && !staleMessage();
        const {openCharacterImage}=await import('./studio-reference.js');
        if(!isCurrent() || quickImport?.open)throw new Error('制作项目已变化，请重新打开。');
        quickImport=openCharacterImage({index,project:editing,isCurrent,getState,apply(path) {
          if(!isCurrent())throw new Error('项目或账号已变化，未关联图片。');
          if(field.value===path)return;
          field.value=path;
          capture();markChanged(true);updateCharacters();
          notify(path?'已关联参考图，请保存项目。':'已取消关联，保留本机文件。');
        }});
        return true;
      }
      if (action === 'rework-pack') {
        if (quickImport?.open || assembly?.open) return true;
        if (upload) throw new Error('请等待成片复制完成。');
        const original=JSON.stringify(editing);
        const isCurrent=()=>$('#video-form')?.isConnected && editorAccount===account() && !staleMessage() &&
          JSON.stringify(editing)===original;
        const {openReworkPack}=await import('./studio-rework.js');
        if (!isCurrent() || quickImport?.open) throw new Error('制作项目已变化，请重新打开。');
        document.querySelectorAll('#video-form video').forEach(video=>video.pause());
        quickImport=openReworkPack({project:editing,isCurrent});
        return true;
      }
      if (action === 'motion') {
        if (quickImport?.open || assembly?.open) return true;
        if (upload) throw new Error('正在复制成片，请等复制完成再选择原片。');
        const original=editing, shots=editing.shots, isCurrent=()=>target.isConnected && editorAccount===account() &&
          editing===original && shots===editing.shots && !staleMessage();
        const {openMotionEditor}=await import('./studio-motion.js');
        if(!isCurrent() || quickImport?.open) throw new Error('制作项目已变化，请重新打开。');
        document.querySelectorAll('#video-form video').forEach(video=>video.pause());
        quickImport=openMotionEditor({project:editing,isCurrent,index:target.dataset.index,apply({project,asNew,preservesBrief}) {
          if (!isCurrent()) throw new Error('账号或制作项目已变化，请重新打开。');
          if (asNew && (!preservesBrief || upload) && !canReplaceEditor()) return false;
          setEditor(project,true);repaint('#video-title');
          notify(asNew?'已建立分镜。核对后保存为新项目。':'已应用标记与角色。受影响的镜头需重新验收。');
          return true;
        }});
        return true;
      }
      if (action === 'trim') { editCut(Number(target.dataset.index)); return true; }
      if (action === 'trim-single') { editCut(0); return true; }
      if (action === 'rework-clips') { chooseClips(undefined,false,true); return true; }
      if (action === 'clips') { chooseClips(); return true; }
      if (action === 'library') { chooseClips(undefined,true); return true; }
      if (action === 'lengths') { matchLengths(); return true; }
      if (action === 'review-shots') { reviewShots(); return true; }
      if (action === 'whole-draft') { await useWholeClip(); return true; }
      if (action === 'assemble') { prepareAssembly(); return true; }
      if (action === 'attach-shot') { attachShot(Number(target.dataset.index)); return true; }
      if (['new', 'kitten', 'kitten-duet', 'edit', 'duplicate'].includes(action)) {
        if (['edit', 'duplicate'].includes(action) && !project) throw new Error('项目已不存在，请刷新列表。');
        if (!canReplaceEditor()) return true;
        setEditor(action === 'edit' ? project : action === 'duplicate' ? copyVideo(project) : newVideo(action === 'new' ? 'blank' : action), !['new', 'edit'].includes(action));
        repaint('#video-title');
        if (action === 'duplicate') notify('副本已载入编辑区，保存后创建新项目；制作状态、成片、逐镜素材与验收、费用已重置');
      } else if (action === 'add-shot' && !editing.motionReference) {
        if (editing.shots.length < 12) { editing.shots.push(newShot()); markChanged(true); repaint(`#shot-action-${editing.shots.length - 1}`); }
      } else if (action === 'inherit-pose') {
        const index = Number(target.dataset.index);
        const cut = shotBoundary(editing.shots, index);
        if (!cut?.before || cut.status === 'match') return true;
        if (cut.after && !confirm(`用镜头 ${index} 的结尾替换镜头 ${index + 1} 当前的起始状态？`)) return true;
        const input = $(`#shot-startState-${index}`);
        input.value = cut.before;
        capture(); markChanged(true); input.focus();
      } else if (['remove-shot', 'move-up', 'move-down', 'copy-shot'].includes(action)) {
        const index = Number(target.dataset.index);
        if (!Number.isInteger(index) || !editing.shots[index]) return true;
        const oldShots = editing.shots.slice();
        let next = index;
        if (action === 'remove-shot' && editing.shots.length > 1) { editing.shots.splice(index, 1); next = Math.min(index, editing.shots.length - 1); }
        if (action === 'copy-shot' && editing.shots.length < 12) {
          editing.shots.splice(index + 1, 0, newShot({ ...structuredClone(editing.shots[index]), id: undefined, asset: '', reviewStatus: 'pending', reviewNotes: '' }));
          next = index + 1;
          notify('分镜设定已复制；副本需重新制作并验收，素材和验收记录已重置');
        }
        if (action.startsWith('move-')) { next = index + (action === 'move-up' ? -1 : 1); if (next < 0 || next >= editing.shots.length) return true; [editing.shots[index], editing.shots[next]] = [editing.shots[next], editing.shots[index]]; }
        const reset = resetChangedCuts(oldShots, editing.shots);
        if (reset.length) notify(`剪辑顺序有调整，镜头 ${reset.map(i => i + 1).join('、')} 需重新检查开场衔接。原备注已保留`);
        markChanged(true); repaint(`#shot-action-${next}`);
      } else if (action === 'choose-media') $('#video-media-file')?.click();
      else if (action === 'cancel-upload') { cancelUpload(); notify('已取消上传，原成片路径保留'); }
      else if (action === 'preview-prompt') showPrompt(videoPrompt(editing));
      else if (action === 'compare-shot') {
        const index = Number(target.dataset.index), shot = editing.shots[index];
        if (!Number.isInteger(index) || !shot || comparison?.open) return true;
        const shotId = shot.id;
        // Older local servers may still be serving the previous asset list.
        // Keep the workbench and unrelated editing tools usable throughout.
        const { openVideoComparison, referenceStart } = await import('./video-compare.js').catch(() => {
          throw new Error('动作对照组件尚未加载，请刷新或重启本地服务后再试。');
        });
        if (comparison?.open || !target.isConnected || editing.shots[index] !== shot) return true;
        document.querySelectorAll('.shot-media video').forEach(video=>video.pause());
        comparison = openVideoComparison({ index, seconds:referenceDuration(shot), ratio:editing.ratio, shot, reference, motionReference:editing.motionReference,
          offset:referenceStart(editing,index), onReference(file) {
            if (editorAccount===account() && editing.shots[index]===shot) reference=file;
          }, onNote(text) {
          const row = editing.shots[index];
          if (!comparison?.open || row?.id !== shotId) throw new Error('分镜已经变化，请重新打开对照。');
          const combined = [row.reviewNotes, text].filter(Boolean).join('\n');
          if (combined.length > 5000) throw new Error('本镜备注合计超过 5000 字，原文已保留。');
          row.reviewNotes = combined;
          const field = $(`#shot-reviewNotes-${index}`);
          if (field) {
            field.value = combined;
            field.closest('[data-shot-details]').open = true;
          }
          openShotDetails.add(row.id);
          markChanged(true);
        } });
      }
      else if (action === 'shot-prompt') {
        const index = Number(target.dataset.index);
        const prompt = shotPrompt(editing, index);
        const ref = editing.shots[index].referenceImage.trim() ? '本镜参考图' : editing.characterReference.trim() ? '全片角色参考图' : '对应的首帧图片';
        const cut = shotBoundary(editing.shots, index);
        const hint = cut && cut.status !== 'match' ? '请先核对上一镜收尾与本镜开场。' : '';
        const guidance=editing.shots[index].motion ? '在视频编辑工具中分别选择本镜导出的原动作片段和角色参考图。文字不会自动绑定素材。' :
          `在生成工具中单独选择${ref}。复制和导出只包含下方文字。`;
        showPrompt(prompt,hint+guidance,index);
      }
      else if (action === 'close-prompt') $('#video-prompt-dialog')?.close();
      else if (action === 'select-prompt') { $('#video-prompt-text')?.focus(); $('#video-prompt-text')?.select(); }
      else if (action === 'copy-prompt' || action === 'export-prompt') {
        const dialog = $('#video-prompt-dialog');
        if (!dialog) return true;
        const prompt = dialog.querySelector('textarea'), status = dialog.querySelector('[role="status"]');
        if (action === 'export-prompt') {
          const shot = dialog.dataset.shotNumber;
          download(prompt.value, shot ? `video-shot-${shot.padStart(2, '0')}` : 'video-plan');
          status.textContent = '已导出下方文字。';
        } else {
          try { await navigator.clipboard.writeText(prompt.value); status.textContent = '已复制下方文字。'; }
          catch { prompt.focus(); prompt.select(); status.textContent = '正文已选中，请按 Ctrl / ⌘ + C 复制。'; }
        }
      }
      else if (action === 'copy') {
        const text = videoPrompt(editing);
        try { await navigator.clipboard.writeText(text); notify('制作提示词已复制'); }
        catch { showPrompt(text, '浏览器未开放剪贴板权限，请选中全部后按 Ctrl / ⌘ + C 复制。'); }
      } else if (action === 'export') { download(videoPrompt(editing)); notify('制作单已导出'); }
      else if (action === 'save-as-new') saveProject(true);
      else if (action === 'clear-filters') { query = ''; filter = 'all'; $('#video-search').value = ''; $('#video-filter').value = 'all'; updateProjectList(); }
      else if (action === 'delete' && project && confirm(`将“${project.title}”移入回收站？当前项目未保存的编辑会放弃，已有发布草稿和素材文件会保留。`)) {
        moveToTrash(state, 'videos', project.id);
        if (editing.id === project.id) { cancelUpload(); setEditor(newVideo(), false); }
        save(); repaint(); notify('项目已移入回收站，可在数据管理中恢复');
      } else if (action === 'publish' && project) {
        const { draft, existing, changed: differentAsset } = studioDraft(project, state);
        if (!canReplaceEditor()) return true;
        if (!existing) {
          state.drafts.push(draft);
          state.records.push({ id: crypto.randomUUID(), type: '发布准备', category: '动作', title: project.title, summary: `来自视频制作台。成片：${project.asset}`, date: new Date().toLocaleDateString('zh-CN') }); save();
        }
        setEditor(project, false);
        if (openDraft(draft.id) !== false) notify(differentAsset ? '项目成片与原稿不同。已打开原稿，请核对素材，未覆盖或重复建稿。'
          : existing ? '已打开关联草稿，原有内容和记录已保留。' : '发布草稿已就绪，请继续检查封面、文案和素材');
      }
    } catch (error) { if ($('#video-error')) $('#video-error').textContent = error.message; notify(error.message); }
    return true;
  }

  function handleSubmit(event) {
    if (event.target.id !== 'video-form') return false;
    event.preventDefault(); capture();
    try { saveProject(); } catch (error) { $('#video-error').textContent = error.message; }
    return true;
  }

  document.addEventListener('input', event => {
    if (event.target.id === 'video-search') { if (!event.isComposing) { query = event.target.value; updateProjectList(); } return; }
    if (!event.target.closest('#video-form') || event.target.type === 'file') return;
    capture(); markChanged();
  });
  for (const type of ['dragover','dragleave','drop']) document.addEventListener(type,event=>{
    const zone=event.target.closest?.('[data-clip-drop]');
    if (!zone || document.querySelector('dialog[open]')) return;
    event.preventDefault();
    zone.classList.toggle('is-dragging',type==='dragover');
    if (type==='drop' && event.dataTransfer?.files?.length) {
      try { capture(); chooseClips([...event.dataTransfer.files]); }
      catch (error) { notify(error.message); }
    }
  });
  document.addEventListener('compositionend', event => { if (event.target.id === 'video-search') { query = event.target.value; updateProjectList(); } });
  document.addEventListener('change', event => {
    if (event.target.id === 'video-filter') { filter = event.target.value; updateProjectList(); }
    if (event.target.id === 'video-sort') { sort = event.target.value; updateProjectList(); }
    if (event.target.closest('#video-form') && event.target.type !== 'file') { capture(); markChanged(true); }
    if (event.target.id === 'video-asset') updateMediaPanel();
    if (event.target.id === 'video-characterReference' || event.target.dataset.shotField==='referenceImage')updateCharacters();
    if (event.target.dataset.shotField === 'asset') {
      const row = event.target.closest('[data-shot]'), index = Number(row?.dataset.shot);
      if (row && editing.shots[index]) row.querySelector('.shot-media').outerHTML = shotMedia(editing.shots[index],index);
    }
    if (event.target.id === 'video-media-file') { uploadFile(event.target.files?.[0]); event.target.value = ''; }
  });
  document.addEventListener('loadedmetadata', event => {
    const video = event.target;
    if (video.id !== 'video-media-preview' || !video.isConnected || !changed || editorAccount !== account() ||
        video.getAttribute('src') !== '/api/media?path=' + encodeURIComponent(editing.asset) ||
        editing.localVideo?.path !== editing.asset || !video.videoWidth || !video.videoHeight ||
        !Number.isFinite(video.duration) || video.duration <= 0) return;
    Object.assign(editing.localVideo, { width:video.videoWidth, height:video.videoHeight, duration:video.duration });
    persistEditor();
  }, true);
  document.addEventListener('error', event => { if (event.target.id === 'video-media-preview' && $('#video-media-error')) $('#video-media-error').hidden = false; }, true);
  document.addEventListener('error',event=>{
    const note = event.target.closest?.('.shot-media')?.querySelector('[data-clip-error]');
    if (note) note.hidden=false;
  },true);
  document.addEventListener('keydown', event => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's' && $('#video-form') && !document.querySelector('dialog[open]')) { event.preventDefault(); if (upload) notify('请等待上传完成再保存'); else $('#video-form').requestSubmit(); }
  });
  document.addEventListener('visibilitychange', () => { if (document.hidden) persistEditor(); });
  window.addEventListener('pagehide',()=>{reference=undefined; persistEditor();});
  window.addEventListener('beforeunload', event => { persistEditor(); if (changed || upload) { event.preventDefault(); event.returnValue = ''; } });
  return {
    render, handleClick, handleSubmit, pending, currentEdits,
    unmount() {
      checkingClip?.abort(); checkingClip=null;
      reference=undefined;
      if (quickImport?.open) quickImport.close();
      if (comparison?.open) comparison.close();
      if (assembly?.open) assembly.close();
      if (editorAccount !== undefined && editorAccount !== account()) syncAccount();
      else if (changed && draftTimer) persistEditor();
    },
    open(id,shotId,{film,notes}={}) {
      syncAccount();
      const project = getState().videos.find(item => item.id === id && (!item.account || item.account===account()));
      if (!project) { notify('视频项目不存在'); return false; }
      const resume=shotId && editing.id===project.id && changed && !upload;
      const source=resume ? editing : project;
      const index=shotId ? source.shots.findIndex(shot=>shot.id===shotId) : -1;
      if (shotId && (index<0 || resume && staleMessage())) {
        throw new Error('当前制作表单与原分镜不一致，请先到制作台核对未保存的修改。');
      }
      if (film) verifyFilmTarget(film,source,film.segments[index]);
      const updates=notes && prepareFilmNotes(film,source,notes);
      if (!resume) {
        if (!canReplaceEditor()) return false;
        setEditor(project, false);
      }
      if (updates) {
        for (const [i,reviewNotes] of updates) {
          Object.assign(editing.shots[i],{reviewNotes,reviewStatus:'rejected'});
          openShotDetails.add(editing.shots[i].id);
        }
        markChanged(true);
      }
      if (shotId) openShotDetails.add(shotId);
      go('video');
      if (shotId) {
        const row=$('[data-shot="'+index+'"]');
        const target=row?.querySelector(updates ? '[data-shot-field="reviewStatus"]' : '[data-video="trim"], [data-video="compare-shot"]');
        target?.focus({preventScroll:true});
        (updates ? target : row?.querySelector('.shot-media'))?.scrollIntoView({block:'center'});
        if (updates) notify(updates.size+' 镜已在表单标记为需返工。请核对后保存项目。');
        else if (resume) notify('已回到未保存的分镜，原有修改已保留。');
      }
      return true;
    },
    reset({ preserveEditor = false } = {}) {
      if (editorAccount === undefined) return;
      if (editorAccount !== account()) { syncAccount(); return; }
      if (preserveEditor) return;
      if (quickImport?.open) quickImport.close();
      cancelUpload(); setEditor(newVideo(), false);
    },
    fromIdea(idea) {
      syncAccount();
      if (!canReplaceEditor()) return;
      setEditor({ ...newVideo(), title: idea.title, notes: idea.bgm || '', shots: [
        newShot({ seconds: 3, action: idea.hook || '开场展示主题', camera: '近景' }),
        newShot({ seconds: 9, action: idea.script || '展开主题', camera: '中景' }),
        newShot({ seconds: 3, action: idea.cta || '收尾定格', camera: '中景' })
      ] }, true); go('video');
    }
  };
}
