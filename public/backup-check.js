import { dialog, download, esc } from './workspace-ui.js';

const bytes = n => {
  const size = Number(n) || 0;
  const unit = size < 1 ? 0 : Math.min(4, Math.floor(Math.log(size) / Math.log(1024)));
  return (size / 1024 ** unit).toLocaleString('zh-CN', { maximumFractionDigits: 1 }) + ' ' + ['B','KiB','MiB','GiB','TiB'][unit];
};
const when = date => date && Number.isFinite(Date.parse(date))
  ? new Date(date).toLocaleString('zh-CN', { timeZone:'Asia/Shanghai', hour12:false }) : '时间未知';

function label(run) {
  if (run.status === 'completed' && run.output?.stable === true) return '已备份';
  if (run.status === 'running') return '备份中';
  return '需要检查';
}

function summary(run) {
  const result = run.output;
  if (!result?.directory) return `<p>${esc(run.error || '此记录还没有完整备份回执。')}</p>`;
  const bound = /^[\da-f]{64}$/.test(result.manifestSha256);
  const ready = bound && ['completed','requires_action'].includes(run.status);
  return `<div class="backup-facts">
    <div><span>文件数量</span><strong>${esc(result.fileCount)} 个</strong></div>
    <div><span>副本大小</span><strong>${esc(bytes(result.totalBytes))}</strong></div>
    <div><span>备份时状态</span><strong>${label(run)}</strong></div>
  </div>
  <details class="backup-location"><summary>查看副本位置与摘要</summary>
    <code>${esc(result.directory)}</code>${bound ? `<p>清单 SHA-256</p><code>${esc(result.manifestSha256)}</code>` : ''}
  </details>
  ${run.status === 'completed' && result.stable === true ? '' : '<p class="backup-alert">原备份存在未完成的项目或变化。即使文件逐一吻合，这份备份仍需检查。</p>'}
  ${ready ? `<p>按原清单逐个核对副本，不改动文件，也不与当前工作区比较。</p>
    <div class="backup-actions"><button class="button button-green" data-check>重新核对副本</button>
    <button class="button button-light" data-stop hidden>停止核对</button></div>
    <div class="backup-reading" hidden><progress max="100" aria-label="核对进度"></progress><span></span></div>
    <div data-result role="status" aria-live="polite"></div>` :
    '<p class="backup-alert">这条回执没有可核对的清单摘要，请保留原副本。</p>'}`;
}

async function readReport(run, signal, progress) {
  const response = await fetch('/api/operations/backup-check?run=' + encodeURIComponent(run.id), {
    signal, cache:'no-store', headers:{ 'X-Doufeng-Backup-Check':'1', 'If-Match':run.output.manifestSha256 },
  });
  if (!response.ok) {
    const payload = await response.json().catch(() => null);
    throw new Error(payload?.message || '无法读取备份回执。');
  }
  const invalid = () => new Error('核对报告不完整，请重新核对。');
  if (!response.body || !response.headers.get('content-type')?.startsWith('application/x-ndjson')) throw invalid();
  const stream = response.body.pipeThrough(new TextDecoderStream('utf-8', { fatal:true })).getReader();
  let buffer = '', report;
  try {
    for (;;) {
      const { done, value } = await stream.read();
      if (done) break;
      buffer += value;
      let end;
      while ((end = buffer.indexOf('\n')) >= 0) {
        const row = JSON.parse(buffer.slice(0, end)); buffer = buffer.slice(end + 1);
        if (report) throw invalid();
        if (row.type === 'progress') progress(row);
        else if (row.type === 'error') throw new Error(row.message);
        else if (row.type === 'result') report = row.result;
        else throw invalid();
      }
    }
    const { backupId, manifestSha256, fileCount, totalBytes } = run.output;
    if (buffer || report?.runId !== run.id || report?.backupId !== backupId || report?.manifestSha256 !== manifestSha256
        || report?.fileCount !== fileCount || report.checkedFiles !== fileCount || report.totalBytes !== totalBytes
        || !Array.isArray(report.issues) || !['verified','requires_action'].includes(report.status)
        || (report.status === 'verified' && (report.verifiedFiles !== fileCount || report.originalStable !== true
            || report.issueCount !== 0 || report.issues.length || report.bytesRead !== totalBytes))) throw invalid();
    return report;
  } finally {
    await stream.cancel().catch(() => {});
    stream.releaseLock();
  }
}

function reportMarkup(report) {
  const pass = report.status === 'verified';
  return `<section class="${pass ? 'backup-pass' : 'backup-alert'}" data-check-status="${report.status}">
    <strong>${pass ? '副本核对通过' : '副本需要检查'}</strong>
    <p>${esc(report.verifiedFiles)} / ${esc(report.fileCount)} 个文件摘要吻合 · ${esc(when(report.checkedAt))}</p>
    ${report.originalStable ? '' : '<p>原备份未通过完整性检查，请查看原始回执。</p>'}
    ${report.issueCount ? `<p>发现 ${esc(report.issueCount)} 处异常${report.issueCount > report.issues.length ? '，仅列出前 ' + report.issues.length + ' 处' : ''}。</p>
      <ul>${report.issues.map(issue => `<li><b>${esc(issue.path || '副本目录')}</b>　${esc(issue.message)}</li>`).join('')}</ul>` : ''}
    <button class="button button-light" data-check-download>保存本次报告</button>
  </section>`;
}

export function backupDialog(task, runs) {
  const list = [...runs].sort((a,b) => String(b.startedAt).localeCompare(String(a.startedAt)));
  const modal = dialog(task.name, `<section class="backup-review">
    ${list.length ? `<label>备份记录（北京时间）<select data-backup-run>
      ${list.map((run,i) => `<option value="${i}">${esc(when(run.startedAt))} · ${label(run)}</option>`).join('')}
    </select></label><div data-backup-summary></div>` : '<p>还没有执行记录。首次备份完成后，可在这里核对副本。</p>'}
    <footer><details><summary>查看原始参数和回执</summary><pre></pre></details>
    <button class="button button-light" data-export>导出原始回执</button></footer>
  </section>`, { wide:true });
  const $ = query => modal.querySelector(query);
  const select = $('[data-backup-run]');
  let controller;
  modal.addEventListener('close', () => controller?.abort(), { once:true });
  const raw = $('footer details');
  raw.ontoggle = () => { $('footer pre').textContent = raw.open ? JSON.stringify({ task, runs }, null, 2) : ''; };
  $('[data-export]').onclick = () => download({ task, runs }, 'task-' + task.id + '.json');
  if (!select) return modal;
  function render() {
    const run = list[Number(select.value)];
    $('[data-backup-summary]').innerHTML = summary(run);
    const start = $('[data-check]'), stop = $('[data-stop]'), result = $('[data-result]');
    if (!start) return;
    const reading = $('.backup-reading'), bar = $('progress'), text = $('.backup-reading span');
    stop.onclick = () => controller?.abort();
    start.onclick = async () => {
      if (controller) return;
      controller = new AbortController();
      const { signal } = controller;
      select.disabled = start.disabled = true; stop.hidden = reading.hidden = false;
      result.textContent = ''; text.textContent = '正在打开原清单…'; bar.removeAttribute('value');
      try {
        const report = await readReport(run, signal, p => {
          if (p.stage === 'reading') {
            bar.value = p.totalBytes ? 100 * p.bytesRead / p.totalBytes : 100 * p.checkedFiles / Math.max(1,p.fileCount);
            text.textContent = '已检查 ' + p.checkedFiles + ' / ' + p.fileCount + ' 个文件，已读 ' + bytes(p.bytesRead);
          } else text.textContent = p.stage === 'listing' ? '正在检查副本目录…' : '正在检查核对期间的变动…';
        });
        signal.throwIfAborted();
        result.innerHTML = reportMarkup(report);
        $('[data-check-download]').onclick = () => download(report, 'backup-check-' + run.id + '.json');
      } catch (error) {
        result.textContent = signal.aborted ? '核对已停止，未改动副本。' : (error instanceof TypeError || error instanceof SyntaxError)
          ? '核对连接中断，未取得完整报告。' : error.message;
      } finally {
        controller = null; select.disabled = start.disabled = false; stop.hidden = reading.hidden = true;
      }
    };
  }
  select.onchange = render; render();
  return modal;
}
