import { esc, dialog } from './workspace-ui.js';
import { runTitle } from './daily-records.js';

export function previewAction(plan, when) {
  if (!plan.canResume || plan.status !== 'ready' || typeof plan.resumeKey !== 'string' || !/^[a-f0-9]{64}$/.test(plan.resumeKey)) return '';
  const { completedShots, remainingShots, operation } = plan;
  if (!Number.isInteger(completedShots) || !Number.isInteger(remainingShots) ||
      completedShots < 0 || remainingShots < 0 || completedShots + remainingShots !== 4) return '';
  if (operation === 'project-completed' && !remainingShots) return '原来的四段和成片已通过本地检查。只将这条预览归档到工作区，不再生成镜头。';
  if (!remainingShots) return '';
  if (operation === 'recover') return `取回第 ${completedShots + 1} 段已返回的原片，不重新生成该段。` +
    (remainingShots > 1 ? `取回后，用免费额度生成尚未开始的 ${remainingShots - 1} 段。最后合成有声预览。` : '取回后合成有声预览。');
  if (operation === 'quota-retry' && Number.isFinite(Date.parse(plan.retryNotBefore)))
    return `第 ${completedShots + 1} 段曾因免费额度不足明确失败，记录中的最早续作时间为 ${when(plan.retryNotBefore)}（北京时间）。本次只对该段尝试一次` +
      (remainingShots > 1 ? `，再生成尚未开始的 ${remainingShots - 1} 段。` : '。') + '仅使用免费额度，最后合成有声预览。';
  return '';
}

// This dialog never starts a job by opening. A stale response, a missing
// confirmation or a lost acknowledgement cannot issue a second request.
export async function inspectPreview({ run, revision, request, current, when, submit }) {
  let pending = false, consumed = false;
  const el = dialog('检查原预览断点', `<p><b>${esc(runTitle(run))}</b> · ${esc(when(run.startedAt))}</p>
    <p class="form-hint">核对本机 Wan 生成回执、首帧和原片。检查本身不调用生成服务，也不启用发布。</p>
    <div data-resume-view aria-live="polite"><p role="status">正在核对原任务…</p></div>`, { guard: () => !pending });
  const view = el.querySelector('[data-resume-view]');
  let plan;
  try { plan = await request('/preview-resume-state?id=' + encodeURIComponent(run.id)); }
  catch (error) { view.textContent = '未能检查原预览。' + error.message; return; }
  if (!el.open) return;
  if (!current() || plan?.revision !== revision || plan?.id !== run.id) {
    view.textContent = '原任务或工作区已更新，请关闭后刷新并重新核对。';
    return;
  }
  if (plan.status === 'quota_wait') {
    view.textContent = '免费额度尚未恢复。' + (Number.isFinite(Date.parse(plan.retryNotBefore))
      ? '最早可在 ' + when(plan.retryNotBefore) + '（北京时间）重新检查。' : '') + '本次没有提交生成。';
    return;
  }
  const action = previewAction(plan, when);
  if (!action) { view.textContent = plan.message || '尚无可核实的终态，请保留原记录。'; return; }
  view.innerHTML = `<h3>已核对 ${plan.completedShots} / 4 段</h3>
    <p>${esc(action)}</p><p>本次保留原回执，只续作这一条预览。不会重新采集、公开发布或开启后续计划。</p>
    <form><label class="check-row"><input required name="confirmed" type="checkbox">我已核对这次操作和原任务，同意仅续作这条预览</label>
    <p class="form-error" role="alert"></p><button type="submit" class="button button-green">仅续作原预览</button></form>`;
  const form = view.querySelector('form');
  form.onsubmit = async event => {
    event.preventDefault(); event.stopPropagation();
    if (pending || consumed || !form.elements.confirmed.checked) return;
    const errorLine = view.querySelector('.form-error');
    if (!current()) { errorLine.textContent = '生产状态已变化，请关闭后重新检查。'; return; }
    pending = consumed = true;
    const close = el.querySelector('[data-dialog-close]');
    close.disabled = true;
    for (const input of form.querySelectorAll('button,input')) input.disabled = true;
    errorLine.textContent = '正在确认原预览…';
    try {
      await submit({ id: run.id, confirmed: true, resumeKey: plan.resumeKey });
      el.close();
    } catch (error) {
      errorLine.textContent = error.message + ' 请关闭后核对执行记录，不要重复提交。';
    } finally {
      pending = false;
      close.disabled = false;
    }
  };
}
