import { newProduct, productNumbers, validateProduct } from '../workbuddy/connector/lib/shop-products.mjs';

export const legacyShopKey = 'doufeng.shop-editor.v1';
export const shopEditorKey = account => 'doufeng.shop-editor.v2.' + JSON.stringify(account);

// An unfinished number or supplier URL is allowed here. The saved product
// always goes through validateProduct again with the actual values.
function editorFields(values) {
  if (!values || typeof values !== 'object' || Array.isArray(values)) throw new Error('商品暂存有误。');
  const fields = newProduct();
  for (const name of Object.keys(fields)) {
    if (!Object.hasOwn(values,name)) continue;
    if (typeof fields[name] === 'string' && typeof values[name] !== 'string') throw new Error('商品暂存字段类型有误。');
    fields[name] = values[name];
  }
  const checked = validateProduct({ ...fields, title:'核对暂存', sourceDate:'', supplierUrl:'',
    ...Object.fromEntries(productNumbers.map(key => [key,''])) });
  return { ...fields, cards:checked.cards, images:checked.images, documents:checked.documents };
}

export function shopEditorRecord(account, { id, baseline, values }) {
  return JSON.stringify({ version:2, account, id, baseline, values:editorFields(values) });
}
export function parseShopEditor(raw, account) {
  if (raw == null) return null;
  try {
    const cache = JSON.parse(raw);
    if (cache?.version !== 2 || cache.account !== account || typeof cache.baseline !== 'string'
      || !(cache.id === null || typeof cache.id === 'string' && cache.id)) return null;
    const base = JSON.parse(cache.baseline);
    if (cache.id === null ? base !== null : base?.id !== cache.id) return null;
    const values = editorFields(cache.values);
    return { id:cache.id, baseline:cache.baseline, values };
  } catch { return null; }
}

export function shopCacheStore() {
  const inPage = new Map();
  function get(key) {
    if (inPage.has(key)) return inPage.get(key);
    try { return sessionStorage.getItem(key); } catch { return null; }
  }
  function set(key, raw) {
    try {
      if (raw === null) sessionStorage.removeItem(key);
      else sessionStorage.setItem(key, raw);
      inPage.delete(key); return true;
    } catch { inPage.set(key,raw); return false; }
  }
  return {
    read(account) {
      const key = shopEditorKey(account), raw = get(key);
      const cache = parseShopEditor(raw, account);
      return { cache, invalid:!cache && raw !== null, legacy:get(legacyShopKey) !== null };
    },
    backup(account, legacy) { return get(legacy ? legacyShopKey : shopEditorKey(account)); },
    store(account, record) { return set(shopEditorKey(account),shopEditorRecord(account,record)); },
    clear(account, legacy = false) { return set(legacy ? legacyShopKey : shopEditorKey(account), null); }
  };
}
