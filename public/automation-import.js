import { dialog, esc } from './workspace-ui.js';
import { fileIssue, postLocalVideo } from './local-video.js';
export { fileIssue };
import { activeQueueCount, activeQueueLimit } from '../shared/automation-model.mjs';

export const videoIntake = () => `<div class="auto-intake" data-video-drop>
  <input id="auto-video-files" type="file" accept=".mp4,.mov,.webm" multiple hidden>
  <button class="button button-green" type="button" data-auto="pick-files">选择视频</button>
  <div><b>或拖入本机视频</b><small>MP4 / MOV / WebM · 每个最多 4 GB · 仅复制到本机待审批</small></div>
</div>`;

function size(bytes) {
  return bytes >= 1024 ** 3 ? (bytes / 1024 ** 3).toFixed(2) + ' GB' :
    bytes >= 1024 ** 2 ? (bytes / 1024 ** 2).toFixed(1) + ' MB' : Math.ceil(bytes / 1024) + ' KB';
}

// XHR is used for upload progress. The machine's browser sends exactly one
// local POST per file, regardless of transport errors or acknowledgement loss.
export function sendVideo(file, requestId, revision, signal, progress) {
  return postLocalVideo(file, '/api/automation/import-video', {
    'If-Match': revision, 'X-Doufeng-Import-Id': requestId, 'X-Doufeng-Import-Receipt': '1'
  }, signal, progress);
}

export function importedRow(response, requestId, file) {
  if (!response?.revision || !Array.isArray(response.items)) return null;
  const rows = response.items.filter(row => row.localImport?.requestId === requestId ||
    row.localImport?.repairs?.some(repair => repair.requestId === requestId));
  const row = rows[0];
  const originalName = row?.localImport?.requestId === requestId ? row.fileName :
    row?.localImport?.repairs?.find(repair => repair.requestId === requestId)?.fileName;
  return rows.length === 1 && row.sourceSize === file.size && originalName === file.name &&
    /^[a-f0-9-]{36}$/.test(row.id) && /^[a-f0-9]{64}$/.test(row.localImport.sha256) ? row : null;
}

export async function transferVideos(files, initial, { signal, send = sendVideo, read, report }) {
  let snapshot = initial, problem = '', refresh = false;
  const added = [], repaired = [], duplicates = [];
  const started = new Set();
  for (const [index, file] of files.entries()) {
    if (signal.aborted) break;
    if (fileIssue(file)) continue;
    if (activeQueueCount(snapshot.items) >= activeQueueLimit) {
      problem = '队列已满，请先归档部分记录。'; break;
    }
    const requestId = crypto.randomUUID();
    started.add(index);
    const progress = loaded => report(index, loaded < file.size ?
      '复制中 ' + Math.floor(100 * loaded / file.size) + '%' : '正在核对副本…', loaded);
    progress(0);
    let row;
    try {
      let response = await send(file, requestId, snapshot.revision, signal, progress);
      const { result } = response;
      if (response.receiptOnly === true) {
        if (!/^[a-f0-9]{64}$/.test(response.revision) ||
            (result?.added && snapshot.items.some(item => item.id === result.id))) throw new Error('导入回执无效');
        refresh = true;
        if (result?.repaired && (!response.item || response.item.id !== result.id ||
            !snapshot.items.some(prev => prev.id === result.id && prev.localImport?.sha256 === response.item.localImport?.sha256)))
          throw new Error('视频副本恢复记录无效');
        const items = result?.repaired ? snapshot.items.map(r => r.id === result.id ? response.item : r) :
          result?.added && response.item ? [...snapshot.items, response.item] : snapshot.items;
        response = { ...snapshot, revision: response.revision, items };
      }
      if (result?.added === false && !result.repaired && /^[a-f0-9-]{36}$/.test(result.id) &&
          response.revision && response.items?.some(item => item.id === result.id)) {
        snapshot = response;
        duplicates.push(result.id);
        report(index, result.archived ? '已归档，未重复复制' : '队列已有，未重复复制', file.size, result.id);
        continue;
      }
      row = importedRow(response, requestId, file);
      if (!row || row.id !== result?.id ||
          (row.localImport.requestId === requestId ? result?.added !== true : result?.repaired !== true))
        throw new Error('本机回复不完整');
      snapshot = response;
    } catch (error) {
      if ([400, 413].includes(error.status)) {
        report(index, error.message, file.size);
        continue;
      }
      if (error.status >= 400 && error.status < 500) {
        problem = error.message;
        refresh = true;
        report(index, '未导入，请刷新后核对', file.size);
        break;
      }
      report(index, '正在核对原导入记录…', file.size);
      refresh = false;
      row = null;
      try {
        const latest = await read();
        row = importedRow(latest, requestId, file);
        if (latest?.revision && Array.isArray(latest.items)) snapshot = latest;
      } catch { /* A failed read is not evidence that the write failed. */ }
      if (!row) {
        problem = '未能确认最后一次导入。请刷新队列核对原记录，未自动重试。';
        report(index, '结果待核对', file.size);
        break;
      }
      // A fresh read can reflect unrelated account, folder or queue edits.
      // Recover the receipt but do not silently import the rest against it.
      if (index < files.length - 1) problem = '已核对本次记录。连接曾中断，请重新选择剩余视频。';
    }
    if (row.localImport.requestId === requestId) {
      added.push(row.id);
      report(index, '已导入，待审批', file.size, row.id);
    } else {
      repaired.push(row.id);
      report(index, '原记录已恢复副本，保留原文案', file.size, row.id);
    }
    if (problem) break;
  }
  for (const [i, file] of files.entries()) {
    if (!started.has(i) && !fileIssue(file)) report(i, '未开始，未复制', 0);
  }
  if (refresh) {
    try {
      const latest = await read();
      if (!latest?.revision || !Array.isArray(latest.items) ||
          ![...added, ...repaired].every(id => latest.items.some(item => item.id === id))) throw new Error('队列未同步');
      snapshot = latest;
    } catch {
      // Keep the confirmed revisions visible. A nonempty problem causes the
      // workbench to fetch the full queue on the next poll.
      problem = problem || '本机已返回导入结果，完整列表暂未同步。请刷新核对。';
    }
  }
  return { snapshot, added, repaired, duplicates, problem };
}

export function chooseVideos(list, initial, { read, begin, finish, notify }) {
  const files = Array.from(list || []);
  if (!files.length) return;
  if (files.length > 50) { notify('一次最多选择 50 个视频，请分批导入。'); return; }
  if (typeof globalThis.crypto?.randomUUID !== 'function') {
    notify('浏览器无法生成导入编号，请使用新版浏览器打开本机工作台。'); return;
  }
  const valid = files.filter(file => !fileIssue(file));
  let busy = false, complete = false, controller;
  const el = dialog('导入本机视频', `<div class="auto-import">
    <p>原文件会保留。内容相同的待审批视频如缺失副本，会恢复到原记录。导入不会开启排期或发布。</p>
    <p class="form-hint" data-import-summary role="status">${valid.length} 个可导入 · ${size(valid.reduce((sum, file) => sum + file.size, 0))} · 将按顺序逐个处理</p>
    <progress max="1" value="0" aria-label="本机复制进度" hidden></progress>
    <ol>${files.map(file => `<li><b>${esc(file.name)}</b><small>${esc(fileIssue(file) || size(file.size) + ' · 等待导入')}</small></li>`).join('')}</ol>
    <p class="form-error" role="alert"></p>
    <div class="form-actions"><button type="button" class="button button-light" data-stop-import>取消</button>
    <button type="button" class="button button-green" data-start-import ${valid.length ? '' : 'disabled'}>导入待审批</button></div>
  </div>`, { guard: () => !busy });
  const start = el.querySelector('[data-start-import]'), stop = el.querySelector('[data-stop-import]');
  const summary = el.querySelector('[data-import-summary]'), bar = el.querySelector('progress');
  const notes = [...el.querySelectorAll('li small')], completed = files.map(() => 0);
  stop.onclick = () => {
    if (!busy) { el.close(); return; }
    stop.disabled = true;
    summary.textContent = '正在停止，已导入的记录会保留。';
    controller.abort();
  };
  start.onclick = async () => {
    if (busy || complete || !valid.length || !begin()) return;
    busy = true;
    controller = new AbortController();
    start.disabled = true; stop.textContent = '停止导入';
    el.querySelector('[data-dialog-close]').disabled = true;
    bar.hidden = false; bar.max = valid.reduce((sum, file) => sum + file.size, 0);
    const report = (index, message, bytes, id) => {
      completed[index] = bytes;
      bar.value = completed.reduce((sum, n) => sum + n, 0);
      const note = notes[index];
      note.textContent = message;
      if (id) {
        const link = document.createElement('a');
        link.href = '#automation?record=' + id;
        link.target = '_blank'; link.rel = 'noopener noreferrer'; link.textContent = '查看记录 ↗';
        note.append(' · ', link);
      }
    };
    let result;
    try {
      result = await transferVideos(files, initial, { signal: controller.signal, read, report });
      const { added, repaired, duplicates, problem } = result;
      summary.textContent = '新增 ' + added.length + ' 条 · 已有 ' + duplicates.length +
        ' 条' + (repaired.length ? ' · 恢复副本 ' + repaired.length + ' 条' : '') +
        ' · 未导入或待核对 ' + (files.length - added.length - duplicates.length - repaired.length) + ' 条';
      el.querySelector('.form-error').textContent = problem;
    } catch {
      el.querySelector('.form-error').textContent = '本机导入中断，请刷新后核对队列。';
    } finally {
      busy = false; complete = true;
      el.querySelector('[data-dialog-close]').disabled = false;
      stop.disabled = false; stop.textContent = '完成'; start.hidden = true;
      bar.hidden = true;
      finish(result);
    }
  };
}
