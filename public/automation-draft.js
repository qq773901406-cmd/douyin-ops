// One tab can recover unfinished wording and a proposed label. No checkbox,
// schedule, upload intent or approval is ever read from browser storage.
const plainText = text => String(text ?? '').replace(/\r\n?/g, '\n');

const settingsKey = 'doufeng.automation-settings.v2';
const settingsFields = ['folder', 'dailyTime', 'browserId'];
const settingsBase = config => JSON.stringify([...settingsFields, 'accountId', 'publishChannel', 'openApiAccountKey',
  'openApiWorkspace', 'reviewSince', 'reviewWorkspace'].map(key => config[key] ?? ''));

export function settingsDraft(config, values) {
  const data = { folder: String(values.folder ?? ''), dailyTime: String(values.dailyTime ?? ''),
    browserId: config.publishChannel ? config.browserId : String(values.browserId ?? '') };
  if (!settingsFields.some(key => data[key] !== (config[key] ?? ''))) return null;
  return { base: settingsBase(config), data };
}

export function readSettingsDraft(config) {
  try {
    const parsed = JSON.parse(sessionStorage.getItem(settingsKey) || 'null');
    if (!parsed || parsed.base !== settingsBase(config) ||
        !settingsFields.every(key => typeof parsed.data?.[key] === 'string' && parsed.data[key].length <= 2000)) return null;
    return settingsDraft(config, parsed.data);
  } catch { return null; }
}

export function saveSettingsDraft(draft) {
  try {
    if (draft) sessionStorage.setItem(settingsKey, JSON.stringify(draft));
    else sessionStorage.removeItem(settingsKey);
    return true;
  } catch { return false; }
}

export function settingsImpact(snapshot, draft, stored) {
  if (!draft) return snapshot.config.publishChannel ? '更改文件夹或时间后，已批准的条目需要重新审批。' :
    '更改文件夹、时间或浏览器后，已批准的条目需要重新审批。';
  const count = snapshot.items.filter(item => item.status === 'approved').length;
  return [
    stored ? '有未保存的设置。' : '浏览器无法暂存，请在离开前保存设置。',
    snapshot.config.enabled ? '当前计划仍在运行，保存改动后将暂停。' : '',
    count ? '保存后 ' + count + ' 条已批准的排期需要重新审批。' : '',
    draft.data.browserId !== snapshot.config.browserId ? '更换浏览器需重新识别账号。' : ''
  ].join('');
}

export function reviewDraft(item, config) {
  const key = 'doufeng.review-copy.v1.' + item.id;
  const base = { title: item.title, caption: plainText(item.caption) };
  const proposed = value => !item.contentDeclaration && !item.aiGenerated && ['ai-generated', 'external-source'].includes(value);
  const identity = JSON.stringify([
    item.id, item.createdAt, item.status, item.sourceSize, item.localImport?.sha256 || item.sourceMtime, item.contentDeclaration, item.aiGenerated,
    config.accountId, config.publishChannel, config.openApiAccountKey, config.openApiWorkspace, config.reviewWorkspace,
    config.reviewSince, base.title, base.caption
  ]);

  function changed(copy) {
    return copy.title !== base.title || plainText(copy.caption) !== base.caption || proposed(copy.contentDeclaration);
  }
  function clear() {
    try { sessionStorage.removeItem(key); return true; } catch { return false; }
  }
  function read() {
    try {
      const saved = JSON.parse(sessionStorage.getItem(key) || 'null');
      if (!saved || saved.identity !== identity ||
          typeof saved.title !== 'string' || saved.title.length > 60 || /[\r\n]/.test(saved.title) ||
          saved.contentDeclaration !== undefined && !proposed(saved.contentDeclaration) ||
          typeof saved.caption !== 'string' || saved.caption.length > 2000 || !changed(saved)) return null;
      return { title: saved.title, caption: plainText(saved.caption),
        ...(saved.contentDeclaration ? { contentDeclaration: saved.contentDeclaration } : {}) };
    } catch { return null; }
  }
  function save({ title, caption, contentDeclaration }) {
    if (!changed({ title, caption, contentDeclaration })) return clear();
    try {
      sessionStorage.setItem(key, JSON.stringify({ identity, title, caption: plainText(caption),
        ...(proposed(contentDeclaration) ? { contentDeclaration } : {}) }));
      return true;
    } catch { return false; }
  }
  return { base, read, changed, save, clear };
}
