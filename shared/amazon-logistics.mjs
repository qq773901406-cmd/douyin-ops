import { money } from './amazon-economics.mjs';

// Amazon US regular non-apparel, non-hazardous single units. Prices are USD
// cents. Snapshot dated 2026-12-26. No automatic selection for a later year.
// https://sellercentral.amazon.com/help/hub/reference/external/GABBX6GZPA8MSZGW
// https://sellercentral.amazon.com/help/hub/reference/external/GG5KW835AHDJCH8W
// https://sellercentral.amazon.com/help/hub/reference/external/GFGVB6C7ZF38285W
export const parcelFields = Object.freeze({ length: '外箱长 (cm)', width: '外箱宽 (cm)', height: '外箱高 (cm)', weight: '含包装毛重 (kg)' });
export const parcelBasis = Object.freeze({ estimate: '假设装箱', measured: '实测装箱' });
export const emptyParcel = () => ({ length: '', width: '', height: '', weight: '', basis: 'estimate' });
const labels = ['小号标准', '大号标准', '小型大件', '中型大件', '大型大件', '超大型大件'];
const packagingFees = [151, 168, 197, 260, 292, 347, 360, 378, 380, 404];
// Each triplet is <$10, $10 through $50, >$50. The last large-standard
// triplet is a base for weights above 3 lb, plus 8 cents per extra 4 oz.
const cards = [
  {
    key: 'peak26', from: '2026-10-15', until: '2027-01-14',
    small: [[262,351,377], [268,361,387], [276,365,391], [286,374,400], [298,389,415], [303,399,425], [314,413,439], [317,418,444]],
    standard: [[315,397,423], [339,421,447], [366,448,474], [407,489,515], [452,534,560], [491,573,599], [507,589,615], [533,615,641], [547,629,655], [567,649,675], [584,666,692], [626,708,734], [669,751,777]],
    bulky: [[2, [37, 28, 20], 782, 859], [4, [59, 33, 33], 962, 1039]], perPound: 38
  },
  {
    key: 'regular27', from: '2027-01-15', until: '2027-10-14',
    small: [[264,375,431], [272,378,434], [280,392,447], [283,397,453], [287,406,462], [292,416,473], [296,430,485], [299,432,488]],
    standard: [[291,379,435], [313,401,457], [338,426,483], [378,467,523], [422,519,575], [460,557,614], [475,572,629], [500,598,654], [510,608,664], [528,626,683], [544,642,699], [585,685,741], [615,716,773]],
    bulky: [[2, [28, 24, 20], 673, 751], [3, [37, 28, 20], 688, 766],
      [4, [52, 28, 28], 909, 988], [5, [59, 33, 33], 931, 1009]], perPound: 39
  }
];

function quantity(raw, label) {
  if (raw == null || (typeof raw === 'string' && !raw.trim())) return '';
  if (!['number', 'string'].includes(typeof raw) || !/^(?:\d{1,4}(?:\.\d{1,3})?|\.\d{1,3})$/.test(String(raw).trim())
      || !(Number(raw) > 0) || Number(raw) > 1000) {
    throw new Error(label + '请输入大于 0 且不超过 1000 的数字，最多三位小数。');
  }
  return String(raw).trim();
}
export function normalizeParcel(raw) {
  if (raw === undefined) return emptyParcel();
  const parcel = emptyParcel();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).some(key => !Object.hasOwn(parcel, key))) {
    throw new Error('包装字段不正确。尺寸使用厘米，重量使用千克。');
  }
  for (const [key, label] of Object.entries(parcelFields)) {
    try { parcel[key] = quantity(raw[key], label); }
    catch (error) { error.area = 'parcel'; error.field = key; throw error; }
  }
  if (raw.basis !== undefined) {
    if (typeof raw.basis !== 'string' || !Object.hasOwn(parcelBasis, raw.basis)) throw new Error('请标记包装数据为假设或实测。');
    parcel.basis = raw.basis;
  }
  return parcel;
}

const inch = 2540; // dimensions in thousandths of a centimetre
const fits = (sides, limits) => sides.every((side, index) => side <= limits[index] * inch);
const dimensional = ([l, w, h], min = 0) => l * Math.max(w, min) * Math.max(h, min) / (inch ** 3 * 139);
function classify(card, sides, pounds) {
  if (pounds <= 1 && fits(sides, [15, 12, 0.75])) {
    return { tier: 0, dim: dimensional(sides), charge: pounds };
  }
  const normal = dimensional(sides);
  if (Math.max(normal, pounds) <= 20 && fits(sides, [18, 14, 8])) {
    return { tier: 1, dim: normal, charge: Math.max(normal, pounds) };
  }
  const dim = dimensional(sides, inch * 2), charge = Math.max(dim, pounds);
  const girth = sides[0] + 2 * (sides[1] + sides[2]);
  const tier = charge <= 50 && girth <= 130 * inch ? card.bulky.find(([, limits]) => fits(sides, limits)) : null;
  return { tier: tier?.[0] ?? null, dim, charge, bulky: tier };
}

function quote(card, sides, pounds, price) {
  const { tier, dim, charge, bulky } = classify(card, sides, pounds);
  const result = {
    key: card.key, from: card.from, until: card.until, period: card.from + ' 至 ' + card.until,
    tier: tier == null ? '超出试算范围' : labels[tier],
    dim, charge, billedLb: null, base: null, shipping: null, packaging: null
  };
  if (tier == null) return result;
  const band = price < 1000 ? 0 : price <= 5000 ? 1 : 2;
  let base;
  if (tier === 0) {
    const units = Math.ceil(charge * 8);
    result.billedLb = units / 8;
    base = card.small[units - 1][band];
  } else if (tier === 1) {
    const units = Math.ceil(charge * 4);
    result.billedLb = units / 4;
    base = card.standard[Math.min(units - 1, 12)][band] + Math.max(0, units - 12) * 8;
  } else {
    result.billedLb = Math.ceil(charge);
    base = bulky[band === 0 ? 2 : 3] + card.perPound * (result.billedLb - 1);
    // Optional packaging service uses dimensional, not billed or scale weight.
    result.packaging = packagingFees[Math.min(9, Math.ceil(dim / 5) - 1)];
  }
  if (price != null) {
    result.base = base;
    result.shipping = Math.round(base * 1035 / 1000);
  }
  return result;
}

export function estimateParcel(raw, priceCents) {
  if (priceCents != null && (!Number.isSafeInteger(priceCents) || priceCents <= 0)) throw new Error('包装试算所用售价需为正整数美分。');
  const parcel = normalizeParcel(raw);
  const missing = Object.keys(parcelFields).filter(key => !parcel[key]);
  if (missing.length === 4) return null;
  if (missing.length) return { parcel, missing, quotes: [] };
  const sides = [parcel.length, parcel.width, parcel.height].map(n => Math.round(Number(n) * 1000)).sort((a, b) => b - a);
  const pounds = Math.round(Number(parcel.weight) * 1000) * 100000 / 45359237;
  const { tier } = classify(cards.at(-1), sides, pounds);
  return {
    parcel, missing, pounds, volumeLitres: sides[0] * sides[1] * sides[2] / 1e12,
    storageBand: tier == null ? null : tier < 2 ? 'standard' : 'bulky',
    placementBand: tier == null ? null : ['small', 'standard', 'medium', 'medium', 'large', 'large'][tier],
    quotes: cards.map(card => quote(card, sides, pounds, priceCents))
  };
}
export const parcelNote = '美国站普通非服装、非危险品单件，按表列日期和 3.5% 附加费估算。大件包装服务费仅在未参加 SIPP 且需要额外包装时另计。未计仓储、入仓等费用或优惠，未自动写入固定费。最终以平台账单为准。';
export function parcelDescription(result) {
  if (!result) return '填写单件销售包装的三边和毛重，可比较两个费率期间。';
  if (result.missing.length) return '请补齐' + result.missing.map(k => parcelFields[k]).join('、') + '。';
  const { parcel: p } = result;
  return parcelBasis[p.basis] + ' · ' + [p.length, p.width, p.height].join(' × ') + ' cm · ' + result.volumeLitres.toFixed(2)
    + ' L · 毛重 ' + p.weight + ' kg（' + result.pounds.toFixed(2) + ' lb）';
}

export const parcelHeaders = ['费率期间', '档位', '体积重 (lb)', '计费档上限 (lb)', '配送费估计', '可能另收包装费'];
export function parcelRows(result) {
  return result.quotes.map(row => [
    row.period, row.tier, row.dim.toFixed(2), row.billedLb == null ? '重新核价' : String(row.billedLb),
    row.billedLb == null ? '重新核价' : row.shipping == null ? '缺售价' : money(row.shipping),
    row.billedLb == null ? '重新核价' : row.packaging == null ? '不适用' : money(row.packaging)
  ]);
}
export function parcelWarning(result, fixed) {
  if (!result?.quotes.length) return '';
  if (result.quotes.some(row => row.billedLb == null)) return '计费重超过 50 lb，或尺寸超出本表覆盖范围。请在亚马逊费用计算器重新核价。';
  if (fixed == null) return '';
  const rows = result.quotes.filter(row => row.shipping != null);
  if (rows.some(row => row.shipping > fixed)) return '至少一档配送费已高于填写的每单固定费。使用 FBA 时请补足差额与其他分摊。';
  if (rows.some(row => row.shipping + (row.packaging || 0) > fixed)) return '若另收包装费，至少一个期间的合计费用会高于填写的每单固定费。';
  return '';
}
