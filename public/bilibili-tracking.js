import { esc, request } from './workspace-ui.js';

const endpoint = '/api/bilibili-tracking';
const statuses = { submitted: '已提交', pending: '审核中', rejected: '审核未通过', published: '已发布' };
const metrics = { plays: '播放', likes: '点赞', coins: '投币', saves: '收藏', danmaku: '弹幕', mComments: '评论', shares: '分享' };
const beijing = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit',
  day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const pageSize = 6;
const order = entry => entry.issue ? 0 : entry.pending ? 1 : !entry.observedAt ? 2 : 3;
const timestamp = value => Number.isFinite(Date.parse(value)) ? beijing.format(new Date(value)) : '';
function workRow(row, disabled) {
  const url = /^BV[A-Za-z0-9]{10}$/.test(row.bvid) ? 'https://www.bilibili.com/video/' + row.bvid + '/' : '';
  const time = timestamp(row.observedAt);
  const visible = !row.issue && !!time;
  const label = !visible ? '尚未核实' : statuses[row.reviewState] || '需要核实';
  const link = url && url === row.url && !row.issue
    ? `<a href="${url}" target="_blank" rel="noopener noreferrer">${esc(row.bvid)}</a>` : esc(row.bvid);
  return `<li>
    <div class="bili-identity"><strong>${esc(row.title)}</strong>
      <p>${esc(row.accountName)} · ${link}</p></div>
    <div class="bili-observation"><span>原投稿 · ${esc(statuses[row.submission] || '待核实')}</span>
      <b>最近观察 · ${esc(label)}</b>
      ${visible ? `<p>北京时间 ${time}</p>` : ''}</div>
    <div class="bili-controls">${row.issue ? '' : row.pending
      ? `<button type="button" class="button button-light" data-bili-action="sync" data-bili-job="${esc(row.jobId)}" ${disabled}>同步本地回执</button>`
      : `<button type="button" class="button button-light" data-operation-kind="bilibili.track" data-bilibili-job="${esc(row.jobId)}" ${disabled}>设置回采任务</button>`}</div>
    ${visible && Object.keys(row.metrics || {}).length ? `<dl>${Object.entries(metrics).map(([key, name]) => {
      const value = row.metrics[key];
      return `<div><dt>${name}</dt><dd>${Number.isSafeInteger(value) && value >= 0 ? value : '—'}</dd></div>`;
    }).join('')}</dl>` : ''}
    ${row.issue || row.pending ? `<p class="bili-warning">${esc(row.issue || row.projectionError || '尚未写回工作区。同步只使用本地记录，不打开浏览器。')}</p>` : ''}
  </li>`;
}

export function bilibiliPanel(data, { busy = false, index = 0, error = '' } = {}) {
  const entries = [...(data?.entries || [])].sort((a, b) => order(a) - order(b));
  if (data && !entries.length && !data.detachedCount && !error) return '';
  const pages = Math.max(1, Math.ceil(entries.length / pageSize));
  const page = Math.max(0, Math.min(index, pages - 1));
  const disabled = busy ? 'disabled' : '';
  return `<section class="card"><div class="card-title"><h3>B 站审核与效果</h3>
    <button type="button" class="button button-light" data-bili-action="refresh" ${disabled}>刷新本地记录</button></div>
    <p>这里只显示已保存的回执。设置回采任务后，在任务中心选择执行时间。执行时共用一个窗口，不会投稿。</p>
    ${error ? `<p class="bili-warning" role="alert">${esc(error)}</p>` : ''}
    ${busy ? '<p role="status">正在核对本地记录…</p>' : ''}
    ${data?.detachedCount ? `<p class="bili-warning">另有 ${esc(data.detachedCount)} 条记录找不到对应投稿，已保留原回执。</p>` : ''}
    ${entries.length ? `<ul>${entries.slice(page * pageSize, (page + 1) * pageSize).map(row => workRow(row, disabled)).join('')}</ul>
    <footer><span>共 ${entries.length} 条 · “—”表示未取得精确读数</span>
      ${pages > 1 ? `<div><button type="button" class="button button-light" data-bili-action="prev" ${page ? disabled : 'disabled'}>上一页</button>
        <span>${page + 1} / ${pages}</span>
        <button type="button" class="button button-light" data-bili-action="next" ${page + 1 < pages ? disabled : 'disabled'}>下一页</button></div>` : ''}</footer>` : ''}
  </section>`;
}

export function createBilibiliTracking({ notify, refreshWorkspace }) {
  let data, index = 0, busy = false, error = '';
  const root = () => document.getElementById('bilibili-tracking-root');
  const render = () => bilibiliPanel(data, { busy, error, index });
  function paint() {
    const el = root();
    if (el) el.innerHTML = render();
  }
  async function load(jobId) {
    if (busy) return;
    busy = true; error = ''; paint();
    try {
      const result = jobId ? await request(endpoint + '/sync-saved', { method: 'POST',
        headers: { 'If-Match': data.revision }, body: JSON.stringify({ jobId }) }) : await request(endpoint);
      data = result;
      index = Math.max(0, Math.min(index, Math.ceil(result.entries.length / pageSize) - 1));
      if (jobId) {
        const synced = result.entries.find(entry => entry.jobId === jobId);
        if (!synced || synced.pending || synced.issue) throw new Error('记录有变化，请刷新后核对同步结果。');
        await refreshWorkspace();
        notify('已同步这条 B 站回执');
      }
    } catch (problem) {
      error = problem.message;
      if (jobId) notify(error);
    } finally { busy = false; paint(); }
  }
  function handleClick(event) {
    const button = event.target.closest('[data-bili-action]');
    if (!button || busy || button.disabled) return;
    const { biliAction: action, biliJob: jobId } = button.dataset;
    if (action === 'refresh') return load();
    if (action === 'sync' && jobId && data?.entries.some(entry => entry.pending && !entry.issue && entry.jobId === jobId))
      return load(jobId);
    if (action === 'next' || action === 'prev') { index += action === 'next' ? 1 : -1; paint(); }
  }
  return { render, mount() {
    const element = root();
    if (!element) return;
    element.onclick = handleClick;
    if (!busy) return load();
    paint();
  } };
}
