import { esc, dialog, request, dateTime, download, localDay } from './workspace-ui.js';
import { workspaceSummary, formatWorkspaceSize, maxWorkspaceBytes, readBackupFile } from '../shared/workspace-backup.mjs';
import { normalizeState, collections } from '../workbuddy/connector/lib/workspace-model.mjs';
import { restoreTrash, collectionLabels } from '../workbuddy/connector/lib/workspace-actions.mjs';
import { createHistory } from './data-history.js';

export function createDataCenter({ getState, getSync, save, render, notify }) {
  let backups = [], system = null, error = '', loading = false, loadedAt = 0, loadVersion=0;
  const history = createHistory('backup',()=>backups);
  const bin = createHistory('trash',()=>[...(getState().trash || [])].reverse());
  let owner=getState().account, creating=false;
  const counts = state => collections.map(key => `<span>${collectionLabels[key]} <b>${state[key].length}</b></span>`).join('');
  function historyMessage() {
    if (loading) return '<div class="empty" role="status">正在读取本机备份…</div>';
    return error ? `<div class="notice orange">${esc(error)}</div>` : '';
  }
  function systemMarkup() {
    return system ? `<dl class="system-details"><dt>版本</dt><dd>${esc(system.version)} · 本地个人版</dd><dt>数据目录</dt><dd>${esc(system.dataDir)}</dd><dt>运行环境</dt><dd>Node ${esc(system.node)}</dd><dt>服务进程</dt><dd>${esc(system.pid)}</dd><dt>本次运行</dt><dd>${Math.floor(system.uptime / 60)} 分钟</dd></dl>` : '<p class="muted">等待本地服务信息</p>';
  }
  function storageOverview() {
    const {bytes,largest,ratio}=workspaceSummary(getState());
    const name=largest.key==='trash'?'回收站':collectionLabels[largest.key];
    const notice=ratio>1?'工作区已超过保存上限。请先导出本页副本，再精简内容。':
      ratio>=.8?'已接近保存上限，建议导出备份后整理较大的记录。':'';
    return '<div class="data-usage'+(notice?' near-limit':'')+'">'+
      '<div><b>工作区数据 '+formatWorkspaceSize(bytes)+' / 8 MB</b>'+
      (largest.bytes>2?'<span>占用最多 · '+esc(name)+' '+formatWorkspaceSize(largest.bytes)+'</span>':'')+
      '</div><meter min="0" max="'+maxWorkspaceBytes+'" value="'+Math.min(bytes,maxWorkspaceBytes)+
      '" aria-label="本页工作区已用容量"></meter>'+
      (notice?'<p role="alert">'+notice+'</p>':'')+'</div>';
  }
  function view() {
    if (owner!==getState().account) {
      owner=getState().account; history.reset(); bin.reset();
    }
    const trash = getState().trash || [];
    return `<div class="page-head"><div><p class="eyebrow">DATA & RECOVERY</p><h1>数据管理</h1><p>查看备份、恢复误删内容，并了解数据保存在哪里。</p></div><button class="button button-light" data-backup="refresh">刷新</button></div>
      <div class="card data-overview"><div class="card-title"><h3>当前工作区：${esc(getState().account)}</h3><span class="pill green">本地保存</span></div><div class="data-counts">${counts(getState())}</div>${storageOverview()}<div class="form-actions"><input class="manual-backup-label" type="text" maxlength="100" aria-label="手动备份名称" placeholder="备份名称（选填）" data-manual-name>
        <button class="button button-green" data-backup="create" ${creating?'disabled':''}>创建手动备份</button><button class="button button-light" data-backup="export-current">导出当前工作区</button><label class="button button-light">导入 JSON<input id="workspace-import" type="file" accept=".json,application/json" hidden></label></div><p class="form-hint">导出包含本页未同步记录、账号设置和回收站。图片、视频及授权文件需单独保管。</p></div>
      <div class="grid grid-2 data-columns"><section class="card"><div class="card-title"><h3>备份历史</h3><span class="pill">最近 30 个自动快照</span></div><p class="form-hint">手动备份和恢复前保护保留在本机。恢复前会自动备份当前工作区。</p>${history.render()}</section><div><section class="card"><div class="card-title"><h3>本机环境</h3></div><div id="system-details">${systemMarkup()}</div><p class="form-hint">双击项目目录的 start.cmd 可启动或重新打开工作台。运行日志位于数据目录的 logs 文件夹。</p></section><section class="card" style="margin-top:16px"><div class="card-title"><h3>回收站</h3><span class="pill">${trash.length} 条</span></div>${bin.render()}</section></div></div>`;
  }
  async function load(force = false) {
    if (!force && (loading || Date.now() - loadedAt < 15000)) return;
    const version=++loadVersion;
    loading = true; error = ''; update();
    try {
      const results=await Promise.allSettled([request('/api/backups'),request('/api/system')]);
      if (version !== loadVersion) return;
      system=results[1].status==='fulfilled' ? results[1].value : null;
      if (results[0].status==='rejected') throw results[0].reason;
      backups=results[0].value.backups;loadedAt=Date.now();
    } catch (problem) {
      if (version===loadVersion) { backups=[];loadedAt=0;error=problem.message; }
    } finally {
      if (version===loadVersion) { loading=false;update(); }
    }
  }
  function update() {
    history.update(historyMessage());
    const details = document.querySelector('#system-details');
    if (details) details.innerHTML = systemMarkup();
  }
  function preview(state, source, id, backupRevision) {
    if (id && !/^[a-f0-9]{64}$/.test(backupRevision||'')) throw new Error('不能确认备份版本，请重启本机服务。');
    const version=getSync().inspect();
    if (!version.initialized || version.dirty || version.sending || version.reloading || version.revision===null)
      throw new Error('请先处理顶部同步提示，再预览恢复。');
    const incoming = normalizeState(state), current = getState();
    const el = dialog('检查恢复内容', `<p>来源：${esc(source)}</p><div class="notice orange">恢复会替换当前工作区。当前数据会先保存为“恢复前保护”；页面中的未提交表单会重置。</div><div class="table-wrap"><table class="data-table"><thead><tr><th>内容</th><th>当前</th><th>恢复后</th></tr></thead><tbody><tr><td>账号名称</td><td>${esc(current.account)}</td><td>${esc(incoming.account)}</td></tr>${collections.map(key => `<tr><td>${collectionLabels[key]}</td><td>${current[key].length}</td><td>${incoming[key].length}</td></tr>`).join('')}<tr><td>回收站</td><td>${current.trash?.length || 0}</td><td>${incoming.trash.length}</td></tr></tbody></table></div><p class="form-error" role="alert"></p><div class="form-actions"><button class="button button-green" data-confirm-restore>确认恢复这些数据</button></div>`, { wide: true });
    let busy=false;
    el.addEventListener('cancel',event=>{if (busy) event.preventDefault();});
    el.querySelector('[data-confirm-restore]').onclick = async event => {
      if (busy) return;
      busy=true; el.querySelector('[data-dialog-close]').disabled=true;
      const button = event.currentTarget; button.disabled = true;
      try {
        if (getSync().inspect().revision!==version.revision) throw new Error('工作区在预览后已变化，请关闭并重新核对。');
        await getSync().transaction(revision => request('/api/backups/restore', { method: 'POST',
          headers: { 'If-Match': revision }, body: JSON.stringify(id ? { id,backupRevision } : { state: incoming }) }),incoming);
        el.close(); loadedAt = 0; await load(true); notify('工作区已恢复，恢复前数据已另存备份');
      } catch (problem) { el.querySelector('.form-error').textContent = problem.message; }
      finally { busy=false; el.querySelector('[data-dialog-close]').disabled=false; button.textContent='请关闭后重新核对'; }
    };
  }
  document.addEventListener('click', async event => {
    const button = event.target.closest('[data-backup], [data-trash]'); if (!button || button.disabled) return;
    button.disabled = true;
    try {
      const action = button.dataset.backup;
      if (action === 'refresh') await load(true);
      if (action === 'export-current') download(JSON.stringify(getState()), `doufeng-${localDay()}.json`);
      if (action === 'create') {
        const sync = getSync().inspect(); if (!sync.initialized || sync.dirty || sync.sending || sync.reloading || sync.revision === null) throw new Error('请先等待当前工作区同步完成；也可导出当前工作区保留未同步内容。');
        if(creating) return;
        creating=true;
        const field=document.querySelector('[data-manual-name]'),label=field?.value.trim() || '手动备份';
        if(field) field.disabled=true;
        try {
          await request('/api/backups', { method: 'POST', headers:{'If-Match':sync.revision}, body:JSON.stringify({label}) });
          if (field) field.value='';
          history.reset();await load(true);notify('手动备份已创建');
        } finally {
          creating=false;
          if(field) field.disabled=false;
          const current=document.querySelector('[data-backup="create"]');
          if (current) current.disabled=false;
        }
      }
      if (['download','preview','find'].includes(action)) {
        const id=button.dataset.id, sync=getSync(), before=sync.inspect();
        const [data,module]=await Promise.all([
          request('/api/backups/'+encodeURIComponent(id)),
          action==='find' ? import('./record-recovery.js') : null,
        ]);
        if (!button.isConnected) return;
        if (action==='download') download(JSON.stringify(data.backup), 'doufeng-'+id);
        else {
          const now=sync.inspect();
          if (!now.initialized || now.dirty || now.sending || now.reloading || !now.revision || now.revision!==before.revision)
            throw new Error('请等待当前页面同步完成，再重新打开备份。');
          if (action==='preview') preview(data.backup.state,dateTime(data.backup.createdAt),id,data.backupRevision);
          else module.openRecordRecovery({current:getState(),sync,revision:now.revision,id,...data,
            onSaved:count=>{ loadedAt=0;void load(true);notify('已找回 '+count+' 条记录，原工作区已备份'); }});
        }
      }
      if (button.dataset.trash === 'restore') { restoreTrash(getState(), button.dataset.id); save(); render(); notify('记录已恢复，正在同步'); }
      if (button.dataset.trash === 'purge' && confirm('永久删除这条回收站记录？以后只能从历史备份找回。')) { getState().trash = getState().trash.filter(entry => entry.id !== button.dataset.id); save(); render(); notify('已从回收站移除，正在同步'); }
    } catch (problem) { notify(problem.message); }
    finally { button.disabled = false; }
  });
  document.addEventListener('change', async event => {
    if (event.target.id !== 'workspace-import') return;
    const file = event.target.files?.[0]; event.target.value = ''; if (!file) return;
    try {
      const state=await readBackupFile(file);
      if (!event.target.isConnected) return;
      preview(state,file.name);
    } catch (problem) { notify(problem.message); }
  });
  return { render: view, mount: () => { if (loading || error) update(); void load(); } };
}
