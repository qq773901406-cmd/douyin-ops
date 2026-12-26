import { esc } from './workspace-ui.js';

const imageLimit = 20 * 1024 * 1024;
export const shopImageIssue = file => !Number.isSafeInteger(file.size) || file.size <= 0 ? '文件为空'
  : file.size > imageLimit ? '超过 20 MB' : '';
const size = n => n < 1024 ? n + ' B'
  : n < 1024 * 1024 ? Math.ceil(n / 1024) + ' KB' : (n / (1024 * 1024)).toFixed(1) + ' MB';

// Selection is private to the preview. The first chosen image becomes the
// cover. Never replace an unusable default with an unseen supplier original.
export function shopImageSelection(entry) {
  const files = entry.pictureCandidates || entry.pictures;
  const chosen = new Set();
  for (const file of entry.pictures.slice(0, 2)) {
    const i = files.indexOf(file);
    if (i >= 0 && !shopImageIssue(file)) chosen.add(i);
  }
  return {
    files,
    selected: () => [...chosen].map(i => files[i]),
    order: i => [...chosen].indexOf(i) + 1,
    update(i, value) {
      if (!Number.isInteger(i) || !files[i] || shopImageIssue(files[i])) return false;
      if (value && !chosen.has(i) && chosen.size === 2) return false;
      if (value) chosen.add(i);
      else chosen.delete(i);
      return true;
    }
  };
}

export function bindShopImagePicker(el, preview) {
  const textOnly = el.querySelector('[data-import-text-only]');
  const summary = el.querySelector('[data-import-picture-count]');
  const plans = new Map();
  let current, busy = false;
  function release() {
    if (!current) return;
    current.image.remove();
    URL.revokeObjectURL(current.url);
    current.button.textContent = '预览';
    current.button.setAttribute('aria-expanded', 'false');
    current = null;
  }
  function showImage(details, button, file) {
    const previous = current?.button;
    release();
    if (button === previous) return;
    const image = new Image();
    const url = URL.createObjectURL(file);
    current = { button, details, image, url };
    image.alt = file.name;
    image.className = 'shop-picture-preview';
    image.onerror = () => {
      if (current?.image !== image) return;
      release();
      button.textContent = '无法预览';
      button.disabled = true;
    };
    image.src = url;
    button.textContent = '收起';
    button.setAttribute('aria-expanded', 'true');
    button.parentElement.append(image);
  }
  el.addEventListener('close', release, { once: true });
  function fill(plan) {
    const { details, selection } = plan;
    if (plan.nodes) return;
    const list = details.querySelector('[data-picture-list]');
    list.innerHTML = selection.files.map((file,i) => {
      const issue = shopImageIssue(file);
      return `<div class="shop-picture-row">
        <label><input type="checkbox" data-picture-index="${i}">
          <span><b data-picture-order></b>${esc(file.name)} · ${issue || size(file.size)}</span>
        </label>${issue ? '' : `<button type="button" class="text-link" aria-expanded="false" data-picture-preview="${i}" aria-label="预览 ${esc(file.name)}">预览</button>`}
      </div>`;
    }).join('');
    plan.nodes = [...list.querySelectorAll('[data-picture-index]')];
    list.addEventListener('click', e => {
      const button = e.target.closest('[data-picture-preview]');
      if (!button || busy || details.hidden || !details.open) return;
      showImage(details, button, selection.files[Number(button.dataset.picturePreview)]);
    });
    list.addEventListener('change', e => {
      if (!e.target.matches('[data-picture-index]')) return;
      if (!busy) selection.update(Number(e.target.dataset.pictureIndex), e.target.checked);
    });
  }
  function paint(plan) {
    const { selection, details, enabled } = plan;
    const selected = selection.selected();
    details.hidden = !enabled.checked || textOnly.checked;
    if ((details.hidden || busy) && current?.details === details) release();
    const heading = details.querySelector('summary');
    heading.textContent = '选择图片 ' + selected.length + ' / ' + selection.files.length +
      (selected.length ? ' · 首图 ' + selected[0].name : ' · 暂不导入图片');
    if (!details.open || details.hidden) return;
    fill(plan);
    plan.nodes.forEach((node,i) => {
      const order = selection.order(i);
      node.checked = !!order;
      node.disabled = busy || !!shopImageIssue(selection.files[i]) || (!order && selected.length >= 2);
      node.parentElement.querySelector('[data-picture-order]').textContent = order === 1 ? '首图 · ' : order === 2 ? '第 2 张 · ' : '';
    });
  }
  for (const details of el.querySelectorAll('[data-picture-group]')) {
    const i = Number(details.dataset.pictureGroup);
    const enabled = el.querySelector('[data-import-index="' + i + '"]');
    const selection = shopImageSelection(preview[i].entry);
    const plan = { enabled, selection, details };
    plans.set(i, plan);
    details.addEventListener('toggle', () => {
      if (!details.open && current?.details === details) release();
      paint(plan);
    });
  }
  function selected(i) {
    const plan = plans.get(i);
    return plan?.enabled.checked && !textOnly.checked ? plan.selection.selected() : [];
  }
  function refresh(working) {
    busy = working;
    textOnly.disabled = busy;
    let count = 0, bytes = 0;
    for (const [i,plan] of plans) {
      paint(plan);
      for (const file of selected(i)) {
        count++;
        bytes += file.size;
      }
    }
    summary.textContent = count ? '已选 ' + count + ' 张 · ' + size(bytes) : '本次不上传图片';
    return count;
  }
  return { selected, refresh };
}
