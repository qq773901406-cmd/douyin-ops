import { esc, dialog, localDay } from './workspace-ui.js';
import { bindShopImagePicker, shopImageIssue } from './shop-image-picker.js';
import { inspectProductReports, readReportDocument, reportLimits, reportNames, reportDate, reportKey } from '../workbuddy/connector/lib/shop-products.mjs';

export async function uploadShopImage(file, name = file.name, signal) {
  signal?.throwIfAborted();
  if (!/\.(png|jpe?g|webp)$/i.test(name) || shopImageIssue(file)) throw new Error('请选择非空的 PNG / JPG / WebP 图片，单张不超过 20MB。');
  let bitmap;
  try { bitmap = await createImageBitmap(file); }
  catch { throw new Error('图片无法解码，可能已经损坏，请重新选择图片。'); }
  finally { bitmap?.close(); }
  signal?.throwIfAborted();
  const timeout = AbortSignal.timeout(60000);
  const response = await fetch(`/api/uploads?name=${encodeURIComponent(name)}`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: file, signal:signal ? AbortSignal.any([signal, timeout]) : timeout });
  const result = await response.json(); if (!response.ok) throw new Error(result.message || '图片保存失败');
  signal?.throwIfAborted();
  if (typeof result?.path !== 'string' || !result.path.trim()) throw new Error('未收到图片保存路径，请重新选择。');
  return { name, path: result.path, createdAt: new Date().toISOString() };
}

export async function prepareShopImport(files, signal) {
  signal?.throwIfAborted();
  if (files.length > 5000) throw new Error('一次请选择最多包含 5000 个文件的日报目录。');
  const groups = new Map(); let bytes = 0;
  for (const file of files) {
    signal?.throwIfAborted();
    const relative = file.webkitRelativePath || file.name; const parts = relative.split('/');
    const key = Object.keys(reportNames).find(key => reportNames[key] === parts.at(-1));
    if (!key || parts.length < 2) continue;
    if (file.size > reportLimits.single) throw new Error(`${file.name} 超过 200KB，请先精简报告。`);
    const declared = Number.isSafeInteger(file.size) && file.size > 0 ? file.size : 0;
    bytes += declared;
    if (bytes > reportLimits.total) throw new Error('本次报告总量超过 4MB，请按日期分批导入。');
    const parent = parts.slice(0, -1).join('/');
    if (!groups.has(parent)) groups.set(parent, { title: parts.at(-2), date: reportDate(parts.slice(0,-1)), documents: {}, parent, clipped: false });
    if (groups.size > 50) throw new Error('单次最多导入 50 款商品，请按日期分批选择。');
    const group = groups.get(parent);
    if (group.problem) continue;
    if (Object.hasOwn(group.documents, key)) {
      group.problem = `同一商品目录中重复出现 ${reportNames[key]}，请保留一份后重试。`;
      continue;
    }
    let raw;
    try { raw = typeof file.arrayBuffer === 'function' ? await file.arrayBuffer() : await file.text(); }
    catch { signal?.throwIfAborted(); group.problem = `无法读取 ${reportNames[key]}，请确认文件可用后重新选择。`; continue; }
    signal?.throwIfAborted();
    const length = typeof raw === 'string' ? new TextEncoder().encode(raw).length : raw.byteLength;
    if (length > reportLimits.single) throw new Error(`${file.name} 超过 200KB，请先精简报告。`);
    bytes += Math.max(0, length - declared);
    if (bytes > reportLimits.total) throw new Error('本次报告总量超过 4MB，请按日期分批导入。');
    try {
      const document = readReportDocument(key, raw);
      group.documents[key] = document.content;
      group.clipped ||= document.clipped;
    } catch (error) { group.problem = error.message; }
  }
  if (!groups.size) throw new Error('没有找到选品报告。请选择原项目 output、日期目录或含 01_全链路分析.md 等文件的商品目录。');
  const pictures = new Map();
  for (const file of files) {
    if (!/\.(png|jpe?g|webp)$/i.test(file.name)) continue;
    const path = file.webkitRelativePath || '';
    const marker = '/06_素材/images/';
    const at = path.lastIndexOf(marker);
    // Match the server's non-recursive image directory. Subfolders may hold
    // rejected takes, supplier originals or previous versions of the cover.
    if (at < 0 || path.slice(at + marker.length) !== file.name) continue;
    const parent = path.slice(0, at);
    if (!groups.has(parent)) continue;
    if (!pictures.has(parent)) pictures.set(parent, []);
    pictures.get(parent).push(file);
  }
  return [...groups.values()].map(group => {
    if (!group.problem && !Object.values(group.documents).some(content => content.trim())) group.problem = '商品报告为空，请补齐内容后重新选择。';
    if (group.problem) return { ...group, documents: {}, product: null, pictures: [] };
    const pictureCandidates = (pictures.get(group.parent) || []).sort((a,b) => a.name.localeCompare(b.name));
    try {
      const { product, warnings, review } = inspectProductReports(group.title, group.documents, group.date);
      return { ...group, documents: product.documents, product, warnings, review, pictureCandidates, pictures: pictureCandidates.slice(0, 2) };
    } catch (error) {
      return { ...group, documents: {}, product: null, pictures: [], problem: error.message };
    }
  });
}

function knownReportKeys(state) {
  const records = new Map();
  for (const e of state.trash || []) {
    if (e.collection === 'products' && e.item?.sourceKey) records.set(e.item.sourceKey, '回收站中');
  }
  for (const p of state.products) if (p.sourceKey) records.set(p.sourceKey, '已存在');
  return records;
}

export function planShopImport(entries, state) {
  const known = knownReportKeys(state), counts = new Map();
  for (const entry of entries) {
    const key = entry.product?.sourceKey || (entry.title && reportKey(entry.title, entry.date));
    if (key) counts.set(key, (counts.get(key) || 0) + 1);
  }
  return entries.map(entry => {
    const key = entry.product?.sourceKey;
    if (!key) return { entry, label: '需修正', message: entry.problem, disabled: true };
    if (known.has(key)) return { entry, label: known.get(key), disabled: true };
    const notes = entry.warnings?.join(' ');
    if (counts.get(key) > 1) return { entry, label: '同名待选', message: ['请选择其中一个目录。', entry.parent, notes].filter(Boolean).join(' '), selected: false };
    const label = !notes ? '待导入' : entry.review === '价格' ? '需核价' : '核对' + (entry.review || '资料');
    return { entry, label, message: notes, selected: true };
  });
}

export function newShopProducts(staged, state) {
  const known = knownReportKeys(state);
  return staged.filter(product => {
    if (!product.sourceKey || known.has(product.sourceKey)) return false;
    known.set(product.sourceKey, '已选中');
    return true;
  });
}

function importQuote({ price, cost, currency }) {
  const value = amount => amount ? esc(currency + ' ' + amount) : '待核';
  return `<small class="shop-import-quote"><span>售价 ${value(price)}</span> <span>采购成本 ${value(cost)}</span></small>`;
}

export async function importShopFolder(files, { getState, save, render, notify, signal }) {
  const account = getState().account;
  const active = () => !signal?.aborted && getState().account === account;
  let entries;
  try { entries = await prepareShopImport(files, signal); }
  catch (error) { if (!active()) return; throw error; }
  if (!active()) return;
  const preview = planShopImport(entries, getState());
  const hasPictures = preview.some(({entry,disabled}) => !disabled && entry.pictures.length);
  const list = preview.map(({ entry, disabled, selected, label, message }, index) =>
    `<label class="shop-import-row">
      <input type="checkbox" data-import-index="${index}" ${disabled ? 'disabled' : selected ? 'checked' : ''}>
      <span><b>${esc(entry.title)}</b><small>${esc(entry.date || '未识别日期')} · ${Object.keys(entry.documents).length} / 5 份报告 · ${entry.pictureCandidates?.length || 0} 张图片${entry.clipped ? ' · 长报告已截取' : ''}</small>
      ${entry.product && !disabled ? importQuote(entry.product) : ''}
      ${message ? `<small>${esc(message)}</small>` : ''}</span>
      <span class="pill">${esc(label)}</span></label>
      ${disabled || !entry.pictures.length ? '' : `<details class="shop-picture-group" data-picture-group="${index}" hidden>
        <summary></summary><p>按勾选顺序导入，最多 2 张。替换前先取消勾选。预览仅在本机打开。</p>
        <div data-picture-list></div></details>`}`).join('');
  const el = dialog('导入选品日报', `<p class="muted">找到 ${entries.length} 个商品目录，跳过已有和已回收的同日记录。每份保留前 12000 字，每款最多导入 2 张图。</p>
    <div class="shop-import-pictures" ${hasPictures ? '' : 'hidden'}>
      <label><input type="checkbox" data-import-text-only> 只导入报告</label>
      <span data-import-picture-count role="status"></span>
    </div>
    <div class="shop-import-list">${list}</div>
    <p class="form-hint">请核对原价和币种。未能复制的图片可以稍后补传。</p>
    <p class="form-error" role="alert"></p><div class="form-actions"><button class="button button-green" data-confirm-import>导入所选商品</button>
    <button type="button" class="text-link" data-import-skip-images hidden>跳过剩余图片，继续导入</button>
    <span data-import-progress role="status"></span></div>`, { wide: true });
  el.classList.add('shop-import-dialog');
  const cancel = () => { if (el.open) el.close(); };
  signal?.addEventListener('abort',cancel,{once:true});
  el.addEventListener('close',()=>signal?.removeEventListener('abort',cancel),{once:true});
  const choices = [...el.querySelectorAll('[data-import-index]:enabled')];
  const pictures = bindShopImagePicker(el, preview);
  const skip = el.querySelector('[data-import-skip-images]');
  const button = el.querySelector('[data-confirm-import]'), close = el.querySelector('[data-dialog-close]');
  const selection = () => choices.filter(input => input.checked);
  let busy = false, uploads;
  el.addEventListener('close', () => uploads?.abort(), {once:true});
  skip.onclick = () => {
    if (!busy || !uploads) return;
    uploads.abort();
    skip.hidden = true;
    el.querySelector('[data-import-progress]').textContent = '已停止上传，正在保留所选报告和已完成的图片。';
  };
  function refresh() {
    const count = selection().length;
    button.textContent = busy ? '正在导入…' : `导入所选（${count}）`;
    button.disabled = busy || !count;
    for (const input of choices) input.disabled = busy;
    close.disabled = busy;
    const imageCount = pictures.refresh(busy);
    skip.hidden = !busy || !imageCount || uploads?.signal.aborted;
  }
  refresh();
  el.addEventListener('cancel', event => { if (busy) event.preventDefault(); });
  el.addEventListener('change', () => {
    el.querySelector('.form-error').textContent = '';
    refresh();
  });
  button.onclick = async () => {
    if (busy || !active() || !el.open) return;
    const chosen = selection().map(input => {
      const index = Number(input.dataset.importIndex);
      return { ...entries[index], pictures:pictures.selected(index) };
    });
    if (!chosen.length) { el.querySelector('.form-error').textContent = '请至少选择一款新商品。'; return; }
    const known = knownReportKeys(getState());
    const chosenKeys = new Set();
    for (const entry of chosen) {
      const key = entry?.product?.sourceKey;
      if (!key || known.has(key)) { el.querySelector('.form-error').textContent = '商品状态已变化，请重新打开导入预览。'; return; }
      if (chosenKeys.has(key)) { el.querySelector('.form-error').textContent = '同一天的同名商品只能选一个目录。'; return; }
      chosenKeys.add(key);
    }
    busy = true;
    uploads = new AbortController();
    const uploadSignal = signal ? AbortSignal.any([signal, uploads.signal]) : uploads.signal;
    refresh();
    const warnings = []; const staged = [];
    let skippedImages = 0;
    el.querySelector('.form-error').textContent = '';
    try {
      for (const [index, entry] of chosen.entries()) {
        el.querySelector('[data-import-progress]').textContent = `正在准备 ${index + 1} / ${chosen.length}：${entry.title}`;
        const product = structuredClone(entry.product); product.images = [];
        for (const [slot,picture] of entry.pictures.entries()) {
          if (!active() || !el.open) return;
          if (uploads.signal.aborted) { skippedImages += entry.pictures.length - slot; break; }
          el.querySelector('[data-import-progress]').textContent = `商品 ${index + 1} / ${chosen.length} · 图片 ${slot+1} / ${entry.pictures.length} · ${picture.name}`;
          try { product.images.push(await uploadShopImage(picture,picture.name,uploadSignal)); }
          catch (error) {
            if (!active() || !el.open) return;
            if (uploads.signal.aborted) { skippedImages += entry.pictures.length - slot; break; }
            warnings.push(entry.title + ' · ' + picture.name + ' · ' + error.message);
          }
        }
        const now = new Date().toISOString(); staged.push({ ...product, id: crypto.randomUUID(), createdAt: now, updatedAt: now, date: entry.date || localDay() });
      }
      // Recheck after asynchronous image uploads, then apply the batch once.
      if (!active() || !el.open) return;
      const current = getState(), pending = newShopProducts(staged, current);
      if (pending.length) { current.products.push(...pending); save(); }
      el.close();
      render();
      notify(pending.length
        ? `已导入 ${pending.length} 款商品，正在同步。${skippedImages ? `已跳过 ${skippedImages} 张图片。` : ''}${warnings.length ? `${warnings.length} 张图片需补传。` : ''}`
        : '选中的商品已经存在，本次未新增。');
      if (warnings.length) dialog('图片导入提示', `<p>商品报告已保留，可在商品编辑中补传图片。</p><div class="output-card">${esc(warnings.join('\n'))}</div>`);
    } catch (error) { el.querySelector('.form-error').textContent = error.message; }
    finally { busy = false; uploads = null; el.querySelector('[data-import-progress]').textContent = ''; refresh(); }
  };
}
