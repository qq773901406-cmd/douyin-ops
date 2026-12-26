import { emptyInputs, evaluateEconomics, fields, hundredths } from './amazon-economics.mjs';
import { estimateParcel, normalizeParcel, parcelFields } from './amazon-logistics.mjs';
import { estimatePlacement, normalizePlacement } from './amazon-placement.mjs';
import { estimatePostage } from './amazon-postage.mjs';
import { estimateDelivery, normalizeDelivery } from './amazon-delivery.mjs';
import { normalizeBuyer, estimateBuyer } from './amazon-buyer-value.mjs';
import { estimateStorage, normalizeStorage } from './amazon-storage.mjs';
import { factoryCeiling, normalizeSourcing, sourcingEstimate, sourcingSummary } from './amazon-procurement.mjs';
import { observationLabels, normalizeObservation, priceScope, searchSamples } from './amazon-observations.mjs';
import { estimateAdvertising, normalizeAdvertising } from './amazon-advertising.mjs';
import { estimateLaunch, normalizeLaunch } from './amazon-launch.mjs';
import { estimateAftersales, normalizeAftersales } from './amazon-aftersales.mjs';

export const sources = Object.freeze({
  amazon: 'Amazon.com 当日核价', archive: '亚马逊历史快照',
  tracker: '第三方跟踪', brand: '品牌官网', retail: '其他渠道'
});
export const relations = Object.freeze({ direct: '同规格同单位', adjacent: '相邻规格', reference: '技术或渠道参考' });
export const maxOffers = 80;
export const maxBytes = 512 * 1024;
const headers = { schema: 'amazon-us-competition/v1', market: 'US', currency: 'USD' };

export function emptyOffer() {
  return { name: '', asin: '', parent: '', source: 'amazon', relation: 'adjacent', observed: '', price: '', url: '', evidence: '' };
}

export function newAssessment(asOf, product = {}) {
  const inputs = emptyInputs();
  // A product purchase price is not a delivered inventory cost. Freight and
  // packaging may also refer to different legs. Never infer these or apply FX.
  if (product?.currency === 'USD') {
    try {
      if (hundredths(product.price, fields.price, { positive: true })) inputs.price = String(product.price).trim();
    } catch { /* price with unconfirmed precision must be entered explicitly */ }
  }
  return { ...headers, title: product?.title || '', variant: '', asOf, assumptions: '', inputs, offers: [] };
}

function shape(item, keys, label) {
  if (!item || Array.isArray(item) || typeof item !== 'object') throw new Error(label + '应为对象。');
  if (Object.keys(item).some(k => !Object.hasOwn(keys, k))) throw new Error(label + '含无法识别的字段，请检查模板版本。');
}
function text(raw, limit, label, multiline = false) {
  if (raw == null) return '';
  if (typeof raw !== 'string' || raw.length > limit || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(raw)) {
    throw new Error(label + '应为不超过 ' + limit + ' 字的文字。');
  }
  return multiline ? raw.trim() : raw.trim().replace(/\s+/gu, ' ');
}
function day(value, label) {
  if (!value) return '';
  const date = new Date(value + 'T00:00:00Z');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(date.getTime()) || !date.toISOString().startsWith(value + 'T')) {
    throw new Error(label + '需为真实存在的 YYYY-MM-DD 日期。');
  }
  return value;
}
function urlOf(value) {
  let url;
  try { url = new URL(value); } catch {}
  if (!url || !/^https?:\/\//i.test(value) || !['https:', 'http:'].includes(url.protocol) ||
      !url.hostname || url.username || url.password || /[\\\s<>]/u.test(value)) {
    throw new Error('来源请填完整的 HTTP 或 HTTPS 网址，勿带登录信息。');
  }
  return url;
}
// Preserve a field's location so a failed export can focus the exact control.
// Never derive DOM selectors from arbitrary source text.
function atField(area, field, read) {
  try { return read(); }
  catch (error) { error.area = area; error.field = field; throw error; }
}
export function parseAsin(value) {
  const raw = text(value, 2048, 'ASIN');
  if (!raw) return '';
  if (/^[a-z0-9]{10}$/i.test(raw)) return raw.toUpperCase();
  if (/^https?:\/\//i.test(raw)) {
    const url = urlOf(raw);
    const match = url.pathname.match(/^\/(?:[^/]+\/)?(?:dp|gp\/product|gp\/aw\/d)\/([a-z0-9]{10})(?:\/|$)/i);
    if (!url.port && /^(?:www\.|m\.|smile\.)?amazon\.com$/.test(url.hostname) && match) return match[1].toUpperCase();
  }
  throw new Error('请填 10 位 ASIN 或 Amazon.com 商品网址。');
}
function normalizeOffer(raw, asOf) {
  shape(raw, { ...emptyOffer(), ...observationLabels }, '报价');
  const { source, relation } = raw;
  if (typeof source !== 'string' || !Object.hasOwn(sources, source)) throw new Error('请选择报价来源。');
  if (typeof relation !== 'string' || !Object.hasOwn(relations, relation)) throw new Error('请选择可比程度。');
  const read = (key, fn) => atField('offers', key, fn);
  let asin = read('asin', () => parseAsin(raw.asin));
  const parent = read('parent', () => parseAsin(raw.parent));
  const observed = read('observed', () => {
    const date = day(text(raw.observed, 10, '核价日期'), '核价日期');
    if (date && date > asOf) throw new Error('核价日期晚于分析日期。');
    return date;
  });
  const url = read('url', () => {
    const value = text(raw.url, 2048, '来源网址');
    if (value && source === 'amazon') {
      const linked = parseAsin(value);
      if (asin && linked !== asin) throw new Error('ASIN 与 Amazon.com 来源链接不一致。');
      asin = linked;
    } else if (value) urlOf(value);
    return value;
  });
  const amount = read('price', () => hundredths(raw.price, '报价', { positive: true }));
  return {
    name: read('name', () => text(raw.name, 200, '品牌与型号')), asin, parent, source, relation, observed,
    price: amount == null ? '' : String(raw.price).trim(), url: source === 'amazon' ? '' : url,
    evidence: read('evidence', () => text(raw.evidence, 800, '规格与证据', true)),
    ...normalizeObservation(raw, read, text)
  };
}

export function normalizeAssessment(raw) {
  shape(raw, { ...newAssessment(''), parcel: null, delivery: null, buyer: null, placement: null, storage: null, sourcing: null, advertising: null, launch: null, aftersales: null }, '分析文件');
  if (raw.schema !== headers.schema || raw.market !== headers.market || raw.currency !== headers.currency) {
    throw new Error('请选择当前版本的美国站 USD 竞争力分析 JSON。');
  }
  const asOf = atField('meta', 'asOf', () => {
    const date = day(text(raw.asOf, 10, '分析日期'), '分析日期');
    if (!date) throw new Error('请填写分析日期。');
    const now = new Date();
    const today = [now.getFullYear(), String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0')].join('-');
    if (date > today) throw new Error('分析日期不能晚于今天。');
    return date;
  });
  shape(raw.inputs, fields, '成本参数');
  evaluateEconomics(raw.inputs);
  const inputs = Object.fromEntries(Object.keys(fields).map(k => [k, String(raw.inputs[k] ?? '').trim()]));
  if (!Array.isArray(raw.offers) || raw.offers.length > maxOffers) throw new Error('报价列表最多 ' + maxOffers + ' 条。');
  const offers = raw.offers.map((row, index) => {
    try { return normalizeOffer(row, asOf); }
    catch (error) {
      error.message = '第 ' + (index + 1) + ' 条报价有误。' + error.message;
      error.area = 'offers';
      error.offerIndex = index;
      throw error;
    }
  });
  const data = {
    ...headers, title: text(raw.title, 160, '商品名称'), variant: text(raw.variant, 300, '目标规格'),
    asOf, assumptions: text(raw.assumptions, 4000, '假设与待验证项', true), inputs, offers
  };
  const parcel = normalizeParcel(raw.parcel);
  if (Object.keys(parcelFields).some(key => parcel[key])) data.parcel = parcel;
  const delivery = normalizeDelivery(raw.delivery);
  if (delivery) data.delivery = delivery;
  const buyer = normalizeBuyer(raw.buyer);
  if (buyer) data.buyer = buyer;
  const placement = normalizePlacement(raw.placement);
  if (placement) data.placement = placement;
  const storage = normalizeStorage(raw.storage);
  if (storage) data.storage = storage;
  const sourcing = normalizeSourcing(raw.sourcing);
  if (sourcing) {
    sourcingEstimate(sourcing);
    data.sourcing = sourcing;
  }
  const advertising = normalizeAdvertising(raw.advertising);
  if (advertising) data.advertising = advertising;
  const launch = normalizeLaunch(raw.launch);
  if (launch) data.launch = launch;
  const aftersales = normalizeAftersales(raw.aftersales, asOf);
  if (aftersales) data.aftersales = aftersales;
  if (new TextEncoder().encode(JSON.stringify(data, null, 2)).length > maxBytes) throw new Error('分析文件超过 512 KB，请精简报价备注或拆分文件。');
  return data;
}
// JSON.parse checks syntax but silently replaces earlier members with the same
// key and rounds numbers before our money validators see them. Scan the valid
// source once, skipping string bodies, to reject those ambiguous cases.
function checkJsonSource(json, providerRatios, maxObjectDepth) {
  const objects = [];
  let member = '';
  for (let i = 0; i < json.length;) {
    const ch = json[i++];
    if (ch === '{') {
      if (objects.length >= maxObjectDepth) throw new Error('分析文件的 JSON 嵌套过深，请核对模板。');
      objects.push(new Set());
    } else if (ch === '}') objects.pop();
    else if (ch === '"') {
      const start = i - 1;
      let escaped = false;
      while (json[i] !== '"') {
        if (json[i] === '\\') { escaped = true; i += 2; }
        else i++;
      }
      const end = ++i;
      while (i < json.length && /\s/.test(json[i])) i++;
      if (json[i] !== ':') continue;
      const key = escaped ? JSON.parse(json.slice(start, end)) : json.slice(start + 1, end - 1);
      member = key;
      const keys = objects.at(-1);
      if (keys.has(key)) throw new Error('同一个 JSON 对象中有重复字段，请核对并保留一个值。');
      keys.add(key);
    } else if (ch === '-' || (ch >= '0' && ch <= '9')) {
      const start = i - 1;
      while (i < json.length && /[0-9.eE+\-]/.test(json[i])) i++;
      const token = json.slice(start, i);
      // SP-API rates and shares can use scientific notation. Do not silently
      // turn a nonzero fraction into zero or a nearly-one fraction into 100%.
      if (providerRatios && (member.endsWith('Rate') || member.endsWith('Share'))) {
        const value = Number(token);
        if (value === 0 || value === 1) {
          const digits = token.split(/[eE]/, 1)[0].replace('.', '');
          if (!(value ? /^0*10*$/.test(digits) : /^-?0+$/.test(digits))) {
            throw new Error('报告中的比例无法精确读取，请检查原始小数。');
          }
        }
        if (Number.isFinite(value)) continue;
      }
      if (/[eE]/.test(token)) throw new Error('分析文件的数值请用普通小数或整数填写，不能用科学计数法。');
      let end = i;
      if (token.includes('.')) {
        while (json[end - 1] === '0') end--;
        if (json[end - 1] === '.') end--;
      }
      const decimal = json.slice(start, end);
      if (String(Number(token)) !== decimal) throw new Error('分析文件的数值无法精确读取，请核对金额、件数与小数位。');
    }
  }
}

export function decodeAssessmentFile(bytes) {
  if (bytes.byteLength > maxBytes) throw new Error('请选择不超过 512 KB 的文件。');
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { throw new Error('无法读取文件，请确认使用 UTF-8 编码保存。'); }
}
export function parseAssessment(json) {
  if (typeof json !== 'string' || new TextEncoder().encode(json).length > maxBytes) throw new Error('请导入 512 KB 以内的分析文件。');
  return normalizeAssessment(parseCheckedJson(json));
}
export function parseCheckedJson(json, { providerRatios = false, maxObjectDepth = 9 } = {}) {
  const source = json.replace(/^\uFEFF/, '');
  let raw;
  try { raw = JSON.parse(source); }
  catch { throw new Error('无法解析 JSON。请检查文件是否完整。'); }
  checkJsonSource(source, providerRatios, maxObjectDepth);
  return raw;
}

function excludeReason(row, data) {
  if (row.source !== 'amazon') return sources[row.source];
  if (row.relation !== 'direct') return relations[row.relation];
  if (!data.variant) return '缺目标规格';
  if (!row.asin) return '缺 ASIN';
  if (!row.name || !row.evidence) return '缺型号或同规格依据';
  if (!row.observed) return '缺核价日期';
  if (row.observed !== data.asOf) return '非分析当日';
  if (!row.price) return '缺报价';
  if (row.availability === 'conditional') return '有条件的优惠价';
  if (row.availability === 'unavailable') return '不可购买';
  if (row.availability !== 'regular') return '购买条件待核实';
  if (!row.zip || !row.round) return '缺邮编或采样批次';
  return '';
}

// A coupon may tell us which family an ASIN belongs to, even though its price
// is ineligible. Recover identities within this one date / ZIP / round first.
function classify(rows) {
  const byAsin = new Map();
  const parentIds = new Set();
  for (const row of rows) {
    if (row.parent) parentIds.add(row.parent);
    if (!row.asin) continue;
    if (!byAsin.has(row.asin)) byAsin.set(row.asin, []);
    byAsin.get(row.asin).push(row);
  }
  const groups = new Map();
  for (const [asin, observations] of byAsin) {
    const eligible = observations.filter(row => !row.reason);
    if (!eligible.length) continue;
    const parents = new Set(observations.map(row => row.parent).filter(Boolean));
    let conflict = '';
    if (parentIds.has(asin)) conflict = '同批父体不能作为可售子 ASIN';
    else if (parents.size > 1) conflict = '同 ASIN 父体信息冲突';
    else if (observations.some(row => row.availability === 'unavailable')) conflict = '同 ASIN 购买状态冲突';
    if (conflict) {
      for (const row of eligible) row.reason = conflict;
      continue;
    }
    const key = parents.values().next().value || asin;
    if (!groups.has(key)) groups.set(key, { candidates: [], disputed: false });
    const family = groups.get(key);
    // Incomplete evidence cannot add a price, but a second explicit ordinary
    // price is a contradiction. Do not let a cheaper sibling win by default.
    const prices = new Set(observations.filter(row => row.availability === 'regular'
      && row.relation === 'direct' && row.cents != null).map(row => row.cents));
    if (prices.size > 1) {
      for (const row of eligible) row.reason = '同 ASIN 普通价格冲突';
      family.disputed = true;
      continue;
    }
    const [first, ...duplicates] = eligible;
    for (const row of duplicates) row.reason = '同 ASIN 重复';
    family.candidates.push(first);
  }
  const representatives = [];
  for (const [family, { candidates, disputed }] of groups) {
    if (disputed || candidates.some(row => row.cents !== candidates[0].cents)) {
      for (const row of candidates) row.reason = disputed
        ? '同父体内有子 ASIN 价格冲突' : '同父体有多个价格，请指定代表款';
      continue;
    }
    // Keep all independently verified children for a later like-for-like
    // comparison. A different input order may select another representative.
    for (const row of candidates) row.priceFamily = family;
    representatives.push(candidates[0].cents);
    for (const row of candidates.slice(1)) row.reason = '同父体重复';
  }
  return representatives.sort((a, b) => a - b);
}

function compare(prices, price) {
  const count = prices.length;
  const mid = Math.floor(count / 2);
  const median = count ? (prices[mid] + prices[count % 2 ? mid : mid - 1]) / 2 : null;
  return {
    count, min: prices[0] ?? null, max: prices.at(-1) ?? null, median,
    delta: price && median ? Math.round((price - median) * 10_000 / median) : null
  };
}

function priceSamples(rows, price, asOf) {
  const byScope = new Map();
  for (const row of rows) {
    if (row.source !== 'amazon' || row.observed !== asOf || !row.zip || !row.round || (!row.asin && !row.parent)) continue;
    const key = priceScope(row);
    if (!byScope.has(key)) byScope.set(key, []);
    byScope.get(key).push(row);
  }
  const groups = [];
  for (const group of byScope.values()) {
    if (group.every(row => row.reason)) continue;
    const { zip, round } = group[0];
    groups.push({ zip, round, comparison: compare(classify(group), price) });
  }
  return groups;
}

// The caller supplies already-normalized offers for a single target. Rebuild
// the exclusions when a sampling round spans more than one assessment file.
export function marketObservations(data, price = null) {
  const rows = data.offers.map(offer => ({
    ...offer, cents: hundredths(offer.price, '报价'), reason: excludeReason(offer, data)
  }));
  const searches = searchSamples(rows, data.asOf);
  const priceGroups = priceSamples(rows, price, data.asOf);
  return { rows, searches, priceGroups };
}

export function analyzeAssessment(raw) {
  const data = normalizeAssessment(raw);
  const estimate = sourcingEstimate(data.sourcing);
  const inputs = estimate?.mode === 'batch'
    ? { ...data.inputs, landed: estimate.landed == null ? '' : (estimate.landed / 100).toFixed(2) }
    : data.inputs;
  const economics = evaluateEconomics(inputs);
  const advertising = estimateAdvertising(data.advertising, economics.amounts);
  const launch = estimateLaunch(data, economics, advertising);
  const aftersales = estimateAftersales(data.aftersales, inputs, economics);
  const sourcing = sourcingSummary(data.sourcing, estimate, economics);
  const { rows, searches, priceGroups } = marketObservations(data, economics.amounts.price);
  for (const row of rows) {
    row.ceiling = row.cents == null ? null : evaluateEconomics({ ...inputs, price: row.price }).base?.ceiling ?? null;
    row.factoryLimitCny = factoryCeiling(data.sourcing, row.ceiling);
  }
  // Do not report a blended median for different delivery or login conditions.
  const comparison = priceGroups.length === 1 ? priceGroups[0].comparison : compare([], null);
  if (priceGroups.length > 1) comparison.split = true;
  const logistics = estimateParcel(data.parcel, economics.amounts.price);
  const postage = estimatePostage(logistics, economics.amounts.fulfillment, data.asOf);
  return {
    data, economics, rows, sourcing, logistics, placement: estimatePlacement(logistics, data.placement),
    postage, delivery: estimateDelivery(postage, data.delivery, inputs),
    buyer: estimateBuyer(data.buyer, economics),
    storage: estimateStorage(logistics, data.storage, economics.amounts.fulfillment),
    comparison, priceGroups, searches, advertising, launch, aftersales
  };
}
