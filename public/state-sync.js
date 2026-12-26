import { normalizeState } from '../workbuddy/connector/lib/workspace-model.mjs';
import { matchesWorkspace, reconcileSave } from './workspace-reconcile.js';

const KEY = 'douyinOpsWorkbench.v1';
const PENDING = `${KEY}.pending`;
const RECOVERY = `${KEY}.recovery.`;
const read = (storage, key) => { try { return JSON.parse(storage.getItem(key) || 'null'); } catch { return null; } };

function pendingSnapshot() {
  try {
    const source = sessionStorage.getItem(PENDING);
    const pending = JSON.parse(source);
    if (!pending || !pending.state || typeof pending.state !== 'object' || Array.isArray(pending.state) || (pending.revision !== null && typeof pending.revision !== 'string')) return null;
    return { ...pending, state: normalizeState(pending.state), source };
  } catch { return null; }
}

export function cachedState(fallback) {
  try { return normalizeState(pendingSnapshot()?.state || read(localStorage, KEY) || structuredClone(fallback)); }
  catch { return normalizeState(structuredClone(fallback)); }
}

export function createStateSync({ getState, setState, render, notify, emptyState=normalizeState() }) {
  const restored = pendingSnapshot();
  let revision = restored?.revision ?? null;
  let dirty = !!restored;
  let sequence = 0;
  let refreshSequence = 0;
  let sending = false;
  // A failed response doesn't tell us whether the local service committed
  // the PUT. Keep its snapshot until a read determines the next safe step.
  let unconfirmed = null;
  let needsRead = !!restored;
  let missingWorkspace=false;
  let unreadable='', retainedRecovery=null;
  let cachedSource=false;
  try { cachedSource=!!restored || !!read(localStorage,KEY); } catch {}
  let savedBase = null;
  const saving = new Set();
  let conflict = false;
  let initialized = false;
  let reloading = false;
  const recoveryKey = `${RECOVERY}${crypto.randomUUID()}`;
  let previousKey=typeof restored?.recoveryKey==='string' && restored.recoveryKey.startsWith(RECOVERY) ? restored.recoveryKey : null;
  let previousRaw=previousKey ? restored.source : null;
  let status = '正在读取工作区…';
  let storageError = '';
  let cacheUnavailable=false;

  function cacheSaved(value) {
    try {
      localStorage.setItem(KEY,JSON.stringify(value));
      cacheUnavailable=false;
    } catch {
      // An older profile must not reappear if a larger, newer workspace
      // no longer fits in browser storage. Pending recoveries stay intact.
      cacheUnavailable=true;
      try { localStorage.removeItem(KEY); } catch {}
    }
  }

  async function request(method, body, expected = revision) {
    const response = await fetch('/api/state', {
      method, cache: 'no-store', signal: AbortSignal.timeout(12000),
      headers: { 'Content-Type': 'application/json', ...(method === 'PUT' ? { 'If-Match': expected } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {})
    });
    const data = await response.json();
    if (!response.ok) throw Object.assign(new Error(data.message || '保存失败'), { status: response.status,code:data.code });
    if (data?.ok!==true || typeof data.revision !== 'string' || !data.revision ||
        method==='GET' && (data.revision==='missing' ? data.state!==null : !data.state) ||
        method==='PUT' && data.revision==='missing')
      throw new Error('本地服务未返回完整的工作区版本，请核对后重试。');
    return data;
  }

  // A duplicated tab inherits sessionStorage but shares localStorage. Only
  // retire the exact snapshot this tab restored, never its newly edited copy.
  function retirePrevious() {
    if (!previousKey) return;
    try {
      if (localStorage.getItem(previousKey)===previousRaw) localStorage.removeItem(previousKey);
      previousKey=null; previousRaw=null;
    } catch {}
  }

  function recoveryKeys() {
    try { return Object.keys(localStorage).filter(key => key.startsWith(RECOVERY) && key !== recoveryKey &&
      (key!==previousKey || localStorage.getItem(key)!==previousRaw)); }
    catch { return []; }
  }

  function show() {
    const el = document.querySelector('#sync-status');
    const cacheWarning=cacheUnavailable && !dirty && !missingWorkspace && !needsRead;
    const warning=unreadable || missingWorkspace || conflict || storageError || cacheWarning || initialized && needsRead && !dirty;
    el.className = `sync-status ${warning ? 'sync-warning' : dirty ? 'sync-pending' : ''}`;
    el.querySelector('[data-sync-message]').textContent = [status,storageError,
      cacheWarning?'本机已有保存记录，浏览器没有空间或权限保留离线副本。':''].filter(Boolean).join(' ');
    for (const action of ['restore-cache','start-empty'])
      el.querySelector('[data-sync="'+action+'"]').hidden=!missingWorkspace || sending || reloading;
    el.querySelector('[data-sync="repair"]').hidden = unreadable!=='WORKSPACE_INVALID' || reloading || sending;
    el.querySelector('[data-sync="retry"]').hidden = !!unreadable || missingWorkspace || !dirty || conflict || sending;
    el.querySelector('[data-sync="compare"]').hidden = !!unreadable || missingWorkspace || !conflict || sending || reloading;
    el.querySelector('[data-sync="reload"]').hidden = !initialized || sending;
    el.querySelector('[data-sync="backup"]').hidden = !dirty && !storageError && !missingWorkspace && !cacheWarning && !(unreadable && cachedSource);
    const recoveries = recoveryKeys();
    el.querySelector('[data-sync="recoveries"]').hidden = !recoveries.length || missingWorkspace || !!unreadable;
    el.querySelector('[data-sync="recoveries"]').textContent = `未同步备份（${recoveries.length}）`;
  }

  function persist() {
    const pending = { revision, state: getState(), recoveryKey, savedAt: new Date().toISOString() };
    const failures = [];
    let raw;
    try { raw=JSON.stringify(pending); } catch { failures.push(PENDING); }
    if (raw) {
      try { sessionStorage.setItem(PENDING,raw); } catch { failures.push(PENDING); }
      try { localStorage.setItem(recoveryKey,raw); retirePrevious(); } catch { failures.push(recoveryKey); }
    }
    // The common cache is the last confirmed revision. Unconfirmed edits
    // belong to this tab's recovery record and must not replace it.
    storageError = failures.length ? '浏览器备份写入失败（空间或权限受限），请导出备份并保持本页打开。' : '';
    show();
  }

  function clearPending() {
    for (const [storage, key] of [['sessionStorage', PENDING], ['localStorage', recoveryKey]]) {
      if (key) { try { window[storage].removeItem(key); } catch {} }
    }
    retirePrevious();
    cacheSaved(getState());
  }

  function acknowledge(message) {
    missingWorkspace=false; unreadable='';
    dirty = false; conflict = false; unconfirmed = null; needsRead = false;
    clearPending(); storageError = ''; status = message;
  }

  function holdBrowserCopy() {
    missingWorkspace=true; unreadable=''; needsRead=true; revision=null;
    document.querySelector('#view').inert=true;
    status='当前数据目录没有工作区文件。正在显示「'+getState().account+'」的浏览器副本，请确认后再写入本机。';
  }

  function holdInvalid(error) {
    if (!['WORKSPACE_INVALID','WORKSPACE_NEWER'].includes(error?.code)) return false;
    unreadable=error.code;
    needsRead=true; missingWorkspace=false; conflict=false; revision=null;
    document.querySelector('#view').inert=true;
    status=error.message+(dirty?' 本页未同步修改已保留。':'');
    return true;
  }

  function applyRead(remote) {
    if (remote.state===null && !missingWorkspace && (cachedSource || revision && revision!=='missing')) {
      holdBrowserCopy();
      return 'missing';
    }
    const result = reconcileSave({remote,revision,latest:getState(),attempt:unconfirmed});
    if (result==='conflict') {
      conflict=true;
      throw Object.assign(new Error('本页与最新工作区内容不同。已保留本页修改，可核对差异或导出备份。'), {status:409});
    }
    revision=remote.revision;
    savedBase=remote.state;
    needsRead=false; unconfirmed=null;
    if (result==='saved') acknowledge('已同步到本地服务，已回读核对');
    else persist();
    return result;
  }

  async function verifySave() {
    status='正在核对本地保存结果…'; show();
    return applyRead(await request('GET'));
  }

  async function flush() {
    if (!initialized || sending || reloading || !dirty || conflict || missingWorkspace || unreadable) return;
    sending = true; status = '正在保存到本地服务…'; show();
    try {
      if ((revision === null || needsRead) && await verifySave()==='missing') return;
      while (dirty) {
        const version = sequence;
        const snapshot = structuredClone(getState());
        try {
          const remote = await request('PUT', snapshot);
          revision = remote.revision;
          savedBase = snapshot;
        } catch (error) {
          if (error.code==='WORKSPACE_INVALID' || error.code==='WORKSPACE_NEWER') throw error;
          if (error.status>=400 && error.status<500 && ![408,409].includes(error.status)) throw error;
          unconfirmed = snapshot; needsRead = true;
          const result = await verifySave();
          if (result==='saved' || result==='missing') break;
          // Only a newer edit may proceed automatically. Never repeat an
          // unacknowledged write merely because the service is reachable.
          if (result==='previous-saved' && version!==sequence) continue;
          needsRead=true;
          throw new Error('尚未确认本次保存');
        }
        dirty = sequence !== version;
        if (dirty) persist();
        else acknowledge('已同步到本地服务');
      }
    } catch (error) {
      if (holdInvalid(error)) { persist(); return; }
      conflict = error.status === 409;
      status = conflict ? error.message : needsRead
        ? '未能确认保存结果。已保留本页修改，重试时会先核对本地数据。'
        : `尚未同步，${error.message}。本页内容已保留，可重试。`;
      persist();
    } finally {
      sending = false;
      for (const resolve of saving) resolve();
      saving.clear();
      show();
    }
  }

  // Join the current write, including additional edits queued behind it.
  // Callers that act on a saved draft must not replay a failed workspace PUT.
  async function savedRevision() {
    if (sending) await new Promise(resolve => saving.add(resolve));
    if (!initialized || reloading || sending || dirty || conflict || revision === null)
      throw new Error('工作区尚未同步，请先处理顶部的同步提示。');
    return revision;
  }

  function save() {
    sequence += 1; dirty = true; persist(); void flush();
  }

  async function initialize() {
    document.querySelector('#view').inert = true;
    try {
      const remote = await request('GET');
      if (remote.state===null && cachedSource) {
        holdBrowserCopy(); render();
      } else if (dirty) {
        applyRead(remote);
        if (dirty) status='正在恢复未同步内容…';
      } else {
        revision = remote.revision;
        if (remote.state) {
          const next=normalizeState(remote.state);
          savedBase=structuredClone(next);
          setState(next, { initial: true });
          cacheSaved(next);
        }
        else { dirty = true; persist(); }
        status = remote.state ? '已载入本地工作区' : '正在创建工作区…';
        render();
      }
    } catch (error) {
      if (holdInvalid(error)) { if (dirty) persist(); }
      else if (conflict) { status=error.message; persist(); }
      else {
        needsRead=true;
        status=dirty?'暂时无法核对工作区。本页内容已保留，请重试同步。':'暂时无法读取工作区。服务恢复后请载入最新数据。';
      }
    }
    finally { initialized = true; document.querySelector('#view').inert = missingWorkspace || !!unreadable; show(); }
    if (!needsRead) await flush();
  }

  function download(value, prefix, raw = false) {
    const url = URL.createObjectURL(new Blob([raw ? value : JSON.stringify(value)], { type: 'application/json' }));
    const a = document.createElement('a'); a.href = url; a.download = `${prefix}-${Date.now()}.json`; a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function showRecoveries() {
    document.querySelector('#recovery-dialog')?.remove();
    const dialog = document.createElement('dialog');
    dialog.id = 'recovery-dialog'; dialog.className = 'recovery-dialog';
    const heading = document.createElement('h2'); heading.textContent = '未同步的工作区备份'; dialog.append(heading);
    const hint = document.createElement('p'); hint.textContent = '这些内容来自其他页面或之前关闭的页面。可先导出 JSON，或载入本页继续处理；载入后仍会检查服务端版本。'; dialog.append(hint);
    for (const key of recoveryKeys()) {
      const raw=localStorage.getItem(key);
      if (!raw) continue;
      let entry;
      try { entry=JSON.parse(raw); } catch {}
      let valid=!!entry?.state && entry.recoveryKey===key && (entry?.revision===null || typeof entry?.revision==='string');
      try { if (valid) normalizeState(structuredClone(entry.state)); } catch { valid=false; }
      const row = document.createElement('section'); row.className = 'kb-item';
      const title = document.createElement('b'); title.textContent = valid ?
        `${entry.state?.account || '工作区'} · ${new Date(entry.savedAt).toLocaleString('zh-CN')}` : '备份不完整，可导出原文留存'; row.append(title);
      const actions = document.createElement('div'); actions.className = 'form-actions';
      for (const label of valid ? ['导出 JSON', '载入本页', '移除备份'] : ['导出原文','移除备份']) {
        const action = document.createElement('button'); action.type = 'button'; action.className = 'button button-light'; action.textContent = label;
        action.addEventListener('click', () => {
          try {
            if (label === '导出 JSON') { download(entry.state, 'doufeng-recovery'); return; }
            if (label==='导出原文') { download(raw,'doufeng-recovery-raw',true); return; }
            if (localStorage.getItem(key)!==raw) { row.textContent='备份已变化，请重新打开列表。'; show(); return; }
            if (label === '移除备份') {
              if (!confirm('移除这份浏览器备份？建议先导出 JSON。')) return;
              if (localStorage.getItem(key)!==raw) { row.textContent='备份已变化，未移除。'; return; }
              localStorage.removeItem(key);
              row.remove(); show(); return;
            }
            if (!confirm('载入备份会重置尚未提交的表单。本页未同步的工作区数据将先下载备份，继续吗？')) return;
            if (sending || reloading || localStorage.getItem(key)!==raw) { row.textContent='状态已变化，请重新打开列表。'; return; }
            const next = normalizeState(entry.state);
            if (dirty) download(getState(), 'doufeng-before-recovery');
            setState(next); revision = entry.revision ?? null; conflict = false;
            unconfirmed=null; needsRead=true; savedBase=null;
            status = '已载入备份，正在检查同步版本…'; render(); save(); dialog.close();
          } catch (error) { notify(error.message); }
        });
        actions.append(action);
      }
      row.append(actions); dialog.append(row);
    }
    const close = document.createElement('button'); close.type = 'button'; close.className = 'button button-dark'; close.style.marginTop = '16px'; close.textContent = '关闭'; close.addEventListener('click', () => dialog.close()); dialog.append(close);
    dialog.addEventListener('close', () => dialog.remove());
    document.body.append(dialog); dialog.showModal();
  }

  async function reviewChanges() {
    if (reloading || sending || !conflict || document.querySelector('.sync-diff')) return;
    const {reviewWorkspaceConflict}=await import('./workspace-conflict.js');
    if (reloading || sending || !conflict || document.querySelector('.sync-diff')) return;
    const local=structuredClone(getState()), edited=sequence, before=revision;
    const stillCurrent=()=>conflict && before===revision && sequence===edited && matchesWorkspace(local,getState());
    await reviewWorkspaceConflict({
      local,
      async load(signal) {
        const remote=await request('GET');
        let base=savedBase;
        if (!base && before && before!=='missing' && local.account===remote.state?.account) {
          const response=await fetch('/api/state/previous',{cache:'no-store',mode:'same-origin',
            headers:{'If-Match':before},signal:AbortSignal.any([signal,AbortSignal.timeout(12000)])});
          if (response.ok) {
            const previous=await response.json();
            if (previous.ok && previous.revision===before) base=previous.state;
          }
        }
        return {base,remote};
      },
      async apply(merged,remote) {
        if (reloading || sending || !stillCurrent()) throw new Error('本页已有新修改，请重新核对。');
        reloading=true; show();
        try {
          let saved;
          const write = !matchesWorkspace(merged,remote.state);
          if (write) {
            try { saved=await request('PUT',merged,remote.revision); }
            catch (error) {
              if (error.status===409) throw new Error('最新工作区又有修改，请重新核对。');
              const actual=await request('GET');
              if (!matchesWorkspace(merged,actual.state)) throw new Error('未能确认合并结果，请重新核对。');
              saved=actual;
            }
          } else {
            saved=await request('GET');
            if (saved.revision!==remote.revision) throw new Error('最新工作区又有修改，请重新核对。');
          }
          if (!stillCurrent()) throw new Error('本页在核对期间有新修改，已保留本页内容，请再次核对。');
          savedBase=structuredClone(merged);
          setState(merged,{initial:true});
          revision=saved.revision;
          acknowledge(write?'已合并并同步到本地服务':'已核对并载入最新工作区');
          render(); notify(status);
        } finally { reloading=false; show(); }
      }
    });
  }

  function keepRepairCopy(state) {
    const key=retainedRecovery?.key;
    try {
      if (key && retainedRecovery.raw===localStorage.getItem(key) && matchesWorkspace(state,retainedRecovery.state)) return;
      const id=RECOVERY+crypto.randomUUID();
      const raw=JSON.stringify({recoveryKey:id,revision:null,state,savedAt:new Date().toISOString()});
      localStorage.setItem(id,raw);
      if (localStorage.getItem(id)!==raw) throw new Error();
      retainedRecovery={key:id,raw,state};
    } catch {
      download(state,'doufeng-before-repair');
      if (!confirm('浏览器空间不足，已请求下载本页备份。请确认文件已保存，再继续恢复。'))
        throw new Error('已取消恢复，本页保留原状。');
    }
  }

  async function repair() {
    const {reviewRepair}=await import('./workspace-repair.js');
    if (!initialized || unreadable!=='WORKSPACE_INVALID' || sending || reloading || document.querySelector('.repair-modal')) return;
    const snapshot=structuredClone(getState()),version=sequence;
    let available=dirty || !!savedBase;
    try {
      const cache=read(localStorage,KEY);
      if (cache && Array.isArray(cache.drafts) && Array.isArray(cache.records) && matchesWorkspace(snapshot,cache))
        available=true;
    } catch {}
    reviewRepair({browserCopy:available?snapshot:null,dirty,async onRestore(expected,operation) {
      const current=()=>unreadable==='WORKSPACE_INVALID' && sequence===version && matchesWorkspace(snapshot,getState());
      if (sending || reloading || !current()) throw new Error('本页数据已变化，请关闭并重新核对。');
      reloading=true; show();
      try {
        if (available && !matchesWorkspace(snapshot,expected)) keepRepairCopy(snapshot);
        let remote;
        try {
          remote=await operation();
          if (!remote.ok || !remote.revision || !remote.retained || !matchesWorkspace(remote.state,expected))
            throw new Error('恢复结果待核实。');
        } catch (error) {
          if (error.status>=400 && error.status<500) throw error;
          const latest=await request('GET').catch(()=>null);
          if (!latest || !matchesWorkspace(latest.state,expected))
            throw new Error('尚未确认恢复结果。未重复写入，请关闭窗口并载入最新数据核对。');
          remote=latest;
        }
        if (!current()) throw new Error('本机已恢复，但本页有新修改。请先导出本页备份，再载入最新数据。');
        const next=normalizeState(remote.state);
        savedBase=structuredClone(next);
        setState(next,{initial:true});
        revision=remote.revision;
        document.querySelector('#view').inert=false;
        acknowledge('工作区已恢复，损坏的文件已单独留档。');
        retainedRecovery=null;
        render(); notify(remote.retained ? '原文件已留档为 '+remote.retained : '已回读核对恢复后的工作区。');
      } finally { reloading=false; show(); }
    }});
  }

  document.addEventListener('click', async event => {
    const button = event.target.closest('[data-sync]');
    if (!button) return;
    if (button.dataset.sync==='repair') {
      try { await repair(); } catch (error) { notify(error.message); }
      return;
    }
    if (unreadable && !['reload','backup'].includes(button.dataset.sync)) return;
    if (['restore-cache','start-empty'].includes(button.dataset.sync)) {
      if (sending || reloading || !missingWorkspace || !initialized) return;
      const blank=button.dataset.sync==='start-empty';
      if (blank) {
        // Keep the cached state as an independent recovery entry even after
        // persisting an empty workspace and clearing this tab's pending write.
        const key=RECOVERY+crypto.randomUUID();
        try {
          localStorage.setItem(key,JSON.stringify({recoveryKey:key,revision:'missing',state:getState(),savedAt:new Date().toISOString()}));
        } catch {
          download(getState(),'doufeng-before-new');
          if (!confirm('浏览器无法保留旧副本，已请求下载。请确认备份已保存，再新建空白工作区。')) return;
        }
        setState(structuredClone(emptyState),{initial:true}); render();
      }
      missingWorkspace=false; cachedSource=false; needsRead=false; revision='missing';
      savedBase=null; conflict=false; unconfirmed=null;
      document.querySelector('#view').inert=false;
      save(); return;
    }
    if (button.dataset.sync==='compare') {
      try { await reviewChanges(); } catch (error) { notify(error.message); }
      return;
    }
    if (button.dataset.sync === 'retry') { await flush(); return; }
    if (button.dataset.sync === 'backup') { download(getState(), 'doufeng-unsynced'); return; }
    if (button.dataset.sync === 'recoveries') {
      if (!sending && !reloading) showRecoveries(); return;
    }
    if (button.dataset.sync === 'reload') {
      if (!missingWorkspace && !unreadable && !confirm('载入最新数据会重置页面中尚未提交的表单。本页未同步的工作区数据将先下载备份，继续吗？')) return;
      if (sending || reloading) return;
      button.disabled = true; reloading = true; document.querySelector('#view').inert = true;
      try {
        const remote = await request('GET');
        if (!remote.state) { holdBrowserCopy(); return; }
        if (dirty) download(getState(), 'doufeng-before-reload');
        const next=normalizeState(remote.state||{});
        savedBase=structuredClone(next);
        setState(next); revision = remote.revision;
        acknowledge('已载入最新数据'); render(); show(); notify('工作区已更新');
      } catch (error) { holdInvalid(error); notify(error.message); }
      finally { button.disabled = false; reloading = false; document.querySelector('#view').inert = missingWorkspace || !!unreadable; show(); }
    }
  });
  window.addEventListener('online', () => { void flush(); });
  window.addEventListener('beforeunload', event => { if (dirty) { event.preventDefault(); event.returnValue = ''; } });
  window.addEventListener('storage', event=>{
    if (!event.key || event.key.startsWith(RECOVERY)) show();
  });
  return {
    save, initialize, savedRevision,
    inspect: () => ({ dirty, sending, reloading, initialized, revision }),
    async refreshSaved() {
      if (!initialized || dirty || sending || reloading || conflict || missingWorkspace || unreadable) return false;
      const version = sequence, baseRevision = revision, refresh = ++refreshSequence;
      let remote;
      try { remote=await request('GET'); }
      catch (error) {
        if (!dirty && !sending && !reloading && sequence===version && refresh===refreshSequence && holdInvalid(error)) show();
        throw error;
      }
      if (dirty || sending || reloading || conflict || sequence !== version || refresh !== refreshSequence || revision !== baseRevision) return false;
      if (remote.revision === revision) return true;
      if (!remote.state) { holdBrowserCopy(); show(); return false; }
      // Keep locally edited forms while refreshing server-generated collections.
      const next = normalizeState(remote.state || {}), switched = next.account !== getState().account;
      savedBase=structuredClone(next);
      setState(next, { initial: true });
      revision = remote.revision; needsRead=false; clearPending();
      if (switched) { render(); notify('已切换工作区，未提交的表单留在原账号。'); }
      status = '已同步后台生成的内容'; show();
      return true;
    },
    async transaction(operation,expected,{append=false}={}) {
      if (!initialized || revision === null || dirty || sending || reloading) throw new Error('请等待当前修改同步完成；有冲突时先处理顶部提示。');
      reloading = true; document.querySelector('.shell').inert = true;
      try {
        let remote;
        try {
          remote=await operation(revision);
          if (!remote?.state || !remote.revision || typeof remote.revision!=='string' ||
              expected && !matchesWorkspace(expected,remote.state))
            throw new Error('恢复结果不完整，请载入最新数据确认。');
        } catch (error) {
          if (!expected || error.status>=400 && error.status<500) throw error;
          remote=await request('GET');
          if (!matchesWorkspace(expected,remote.state) || remote.revision===revision)
            throw new Error('未确认恢复结果，请关闭窗口并载入最新数据核对。');
        }
        const next=normalizeState(remote.state);
        savedBase=structuredClone(next);
        setState(next,{initial:append}); revision = remote.revision;
        acknowledge(append?'所选记录已找回，并已同步到本地服务':'工作区已恢复，并已同步到本地服务'); render(); show();
      } finally { reloading = false; document.querySelector('.shell').inert = false; show(); }
    }
  };
}
