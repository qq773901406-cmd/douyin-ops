import { download, localDay } from './workspace-ui.js';

const allowed = new Set(['diagnosis-form', 'research-form', 'ideas-form', 'remix-form',
  'comment-form', 'metrics-form', 'record-form', 'settings-form']);
const METRICS = 'metrics-form';
const prefix = account => 'doufeng.form.v2.' + JSON.stringify(account) + '.';
export const draftKey = (account, id, target = '') => prefix(account) + JSON.stringify([id, target]);
const activeKey = account => prefix(account) + 'metrics.active';
const textControls = new Set(['text', 'url', 'email', 'tel', 'search', 'number', 'date', 'time',
  'datetime-local', 'textarea', 'checkbox', 'select-one']);

function controls(form) {
  return [...form.elements].filter(el => el.name && !el.disabled && !el.readOnly && textControls.has(el.type)
    && !(form.id === METRICS && el.name === 'draftId'));
}
function values(form) {
  return Object.fromEntries(controls(form).map(el => [el.name, el.type === 'checkbox' ? el.checked : el.value]));
}
function setValue(field, value) {
  if (field.type === 'checkbox') { field.checked = value; return; }
  field.value = value;
}

export function formChanges(base, current) {
  return Object.fromEntries(Object.entries(current)
    .filter(([name, value]) => Object.hasOwn(base, name) && base[name] !== value)
    .map(([name, value]) => [name, { from: base[name], to: value }]));
}

// Restore only edits. Unchanged fields keep their newest workspace defaults.
export function readChanges(raw, identity, base) {
  const { account, id, target } = identity;
  const data = JSON.parse(raw);
  if (!data || data.version !== 2 || data.account !== account || data.id !== id || data.target !== target ||
    !data.changes || typeof data.changes !== 'object' || Array.isArray(data.changes)) return null;
  const restored = new Map(), conflicts = new Map();
  for (const [name, edit] of Object.entries(data.changes)) {
    if (!Object.hasOwn(base, name) || !edit || typeof edit.from !== typeof base[name] || typeof edit.to !== typeof base[name])
      return null;
    if (edit.to === base[name]) continue;
    (edit.from === base[name] ? restored : conflicts).set(name, edit.to);
  }
  return { restored, conflicts };
}

function metricFields(state, target) {
  const draft = target && state.drafts.find(item => item.id === target);
  if (target && !draft) return null;
  const date = draft?.publishedAt || draft?.scheduledAt;
  return { mTitle: draft?.pubTitle || draft?.title || '', platform: draft?.platform || '',
    mPublished: date && Number.isFinite(Date.parse(date)) ? localDay(new Date(date)) : '' };
}

function revisionOf(state, id, target) {
  if (id === METRICS) return JSON.stringify(metricFields(state, target));
  if (id === 'settings-form' || id === 'ideas-form' || id === 'diagnosis-form') {
    return JSON.stringify([state.audience, state.pillars, id === 'diagnosis-form' ? state.diagnosis : state.persona]);
  }
  return '';
}

function banner(form, message, actions = {}, warning = false) {
  const box = document.createElement('div');
  box.className = 'form-memory' + (warning ? ' warning' : '');
  box.setAttribute('role', warning ? 'alert' : 'status');
  const text = document.createElement('span'); text.textContent = message; box.append(text);
  for (const [label, action] of Object.entries(actions)) {
    const button = document.createElement('button'); button.type = 'button'; button.className = 'text-link';
    button.textContent = label; button.addEventListener('click', () => action(box)); box.append(button);
  }
  form.prepend(box);
  return box;
}

export function createFormMemory(getState, notify = () => {}) {
  const owners = new WeakMap();
  const volatile = new Map();
  let warned = false;
  function warn() {
    if (warned) return;
    warned = true; notify('浏览器暂存不可用。已在本页保留输入，刷新或关闭前请先保存。');
  }
  function get(key) {
    if (volatile.has(key)) return volatile.get(key);
    try { return sessionStorage.getItem(key); } catch { warn(); return null; }
  }
  function put(key, value) {
    try {
      if (value === null) sessionStorage.removeItem(key);
      else sessionStorage.setItem(key, value);
      volatile.delete(key);
    } catch { volatile.set(key, value); warn(); }
  }
  function resetFields(form, item) {
    for (const field of controls(form)) if (Object.hasOwn(item.base, field.name)) setValue(field, item.base[field.name]);
  }
  function capture(form) {
    const item = owners.get(form);
    if (!item || item.account !== getState().account || item.invalid) return;
    const changes = formChanges(item.base, values(form));
    for (const [name, value] of item.conflicts) changes[name] = { from:item.original[name].from, to:value };
    const { account, id, target } = item;
    put(item.key, Object.keys(changes).length ? JSON.stringify({ version:2, account, id, target, changes }) : null);
    if (!Object.keys(changes).length) item.notice?.remove();
  }
  function offerExport(form, key, raw, message, afterRemove) {
    banner(form, message, {
      '导出核对': () => download(raw, form.id + '-backup.json'),
      '移除暂存': box => {
        if (get(key) !== raw || !confirm('移除这份未载入的暂存？')) return;
        put(key, null); box.remove(); afterRemove?.();
      }
    }, true);
  }
  function attach(form, target = '') {
    const state = getState(), account = state.account, id = form.id;
    form.querySelectorAll('.form-memory').forEach(node => node.remove());
    const previous = owners.get(form);
    if (previous) resetFields(form, previous);
    if (id === METRICS) {
      const defaults = metricFields(state, target);
      if (!defaults) return;
      form.elements.namedItem('draftId').value = target;
      for (const [name, value] of Object.entries(defaults)) {
        const field = form.elements.namedItem(name);
        if (field) setValue(field, value);
      }
      put(activeKey(account), target || null);
    }
    previous?.listeners.abort();
    const key = draftKey(account, id, target);
    const item = { account, id, target, key, listeners:new AbortController(), base: values(form), revision:revisionOf(state, id, target), conflicts:new Map() };
    owners.set(form, item);
    const legacyKey = 'doufeng.form.' + id, legacy = get(legacyKey);
    if (legacy !== null) offerExport(form, legacyKey, legacy, '旧版暂存未标明账号，未自动填入。');
    const raw = get(key);
    if (raw === null) return;
    let saved;
    try {
      saved = readChanges(raw, item, item.base);
      if (saved) {
        const fields = controls(form);
        for (const [name, value] of [...saved.restored, ...saved.conflicts]) {
          const field = fields.find(el => el.name === name);
          const probe = field.cloneNode(true); setValue(probe, value);
          if ((probe.type === 'checkbox' ? probe.checked : probe.value) !== value) { saved = null; break; }
        }
      }
    } catch { saved = null; }
    if (!saved) {
      item.invalid = true;
      offerExport(form, key, raw, '暂存格式已变化，未自动填入。', () => { item.invalid = false; capture(form); });
      return;
    }
    item.original = JSON.parse(raw).changes;
    const fields = controls(form);
    for (const [name, value] of saved.restored) setValue(fields.find(el => el.name === name), value);
    item.conflicts = saved.conflicts;
    for (const [name, value] of item.conflicts) {
      const field = fields.find(el => el.name === name);
      const label = field.closest('.field')?.querySelector('label')?.textContent || name;
      const resolve = useInput => {
        if (!item.conflicts.delete(name)) return;
        if (useInput) setValue(field, value);
        box.remove(); capture(form);
      };
      const box = banner(form, label + '已更新，暂存内容为「' + String(value === '' ? '空' : value) + '」。', {
        '用暂存内容': () => resolve(true), '保留当前值': () => resolve(false)
      }, true);
      field.addEventListener('input', () => resolve(false), { once:true, signal:item.listeners.signal });
    }
    if (saved.restored.size) {
      item.notice = banner(form, '已恢复本页暂存的输入。', {
        '还原表单': () => {
          if (!confirm('放弃这份表单的未保存输入并还原？')) return;
          put(key, null); attach(form, item.target);
        }
      });
    } else if (!item.conflicts.size) put(key, null);
  }
  function selectMetric(form, target) {
    const previous = owners.get(form);
    if (!previous || previous.account !== getState().account) return;
    if (target === previous.target) return;
    if (previous.invalid || !metricFields(getState(), target)) {
      form.elements.namedItem('draftId').value = previous.target;
      notify(previous.invalid ? '请先处理当前暂存。' : '作品已变更，请重新打开效果追踪。');
      return;
    }
    capture(form); attach(form, target);
  }
  function onEdit(event) {
    const form = event.target.closest('form');
    if (!owners.has(form)) return;
    if (form.id === METRICS && event.target.name === 'draftId') selectMetric(form, event.target.value);
    else capture(form);
  }
  document.addEventListener('input', onEdit);
  document.addEventListener('change', onEdit);
  return {
    restore() {
      for (const form of document.querySelectorAll('form')) {
        if (!allowed.has(form.id) || owners.has(form)) continue;
        const state = getState();
        const target = form.id === METRICS && get(activeKey(state.account)) || '';
        attach(form, target && metricFields(state, target) ? target : '');
      }
    },
    selectMetric,
    current(form) {
      const item = owners.get(form), state = getState();
      return !!item && item.account === state.account && item.revision === revisionOf(state, item.id, item.target)
        && (form.id !== METRICS || item.target === form.elements.namedItem('draftId').value);
    },
    validate(form) {
      const item = owners.get(form);
      if (item?.conflicts.size || item?.invalid) {
        const prompt = form.querySelector('.form-memory.warning');
        prompt?.scrollIntoView({ block:'center' });
        prompt?.querySelector('button')?.focus({preventScroll:true});
      }
      if (item?.conflicts.size) throw new Error('请先选择要保留的表单内容。');
      if (item?.invalid) throw new Error('请先处理无法载入的暂存。');
    },
    clear(form) {
      const item = owners.get(form);
      if (!item) return;
      put(item.key, null);
      if (item.id === METRICS) put(activeKey(item.account), null);
      item.listeners.abort(); owners.delete(form);
    },
    reset(account) {
      const keys = new Set(volatile.keys());
      try { for (const key of Object.keys(sessionStorage)) keys.add(key); } catch { warn(); }
      for (const key of keys) if (key.startsWith(prefix(account))) put(key, null);
    }
  };
}
