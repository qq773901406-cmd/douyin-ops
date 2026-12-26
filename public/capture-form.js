import { captureTarget, captureHints } from '../workbuddy/connector/lib/capture-target.mjs';

const placeholders = {
  currentVideo: 'https://www.douyin.com/video/…',
  creatorMetrics: 'https://creator.douyin.com/creator-micro/content/manage',
  account: 'https://www.douyin.com/user/…'
};

// Preserve a typed URL when switching extractors. Display the mismatch and
// let the operator correct the target without silently changing the plan.
export function attachCaptureForm(form) {
  const url = form?.elements?.namedItem('jobUrl') || form?.elements?.namedItem('url');
  const type = form?.elements?.namedItem('extractor');
  if (!url || !type || !url.id || form.dataset.captureReady) return;
  form.dataset.captureReady = 'true';
  const hint = document.createElement('small');
  hint.id = url.id + '-hint';
  hint.setAttribute('role', 'status');
  hint.style.overflowWrap = 'anywhere';
  url.setAttribute('aria-describedby', hint.id);
  url.after(hint);
  function check() {
    const target = type.value;
    url.placeholder = placeholders[target] || 'https://';
    let problem = '';
    if (url.value.trim()) {
      try { captureTarget(url.value.trim(), target); }
      catch (error) { problem = error.message; }
    }
    url.setCustomValidity(problem);
    if (problem) url.setAttribute('aria-invalid', 'true');
    else url.removeAttribute('aria-invalid');
    hint.className = problem ? 'form-error' : 'form-hint';
    const text = problem || captureHints[target] || '请选择回采类型。';
    if (hint.textContent !== text) hint.textContent = text;
  }
  check();
  type.addEventListener('change', check);
  url.addEventListener('input', check);
  url.addEventListener('change', check);
  form.addEventListener('reset', () => queueMicrotask(check));
}
