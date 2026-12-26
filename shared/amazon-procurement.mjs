import { hundredths, money } from './amazon-economics.mjs';

export const sourcingModes = Object.freeze({ manual: '手填到仓成本', batch: '按工厂报价分摊' });
export const sourcingFields = Object.freeze({
  factoryCny: '含包装出厂价 (¥/件)', fx: '每美元兑人民币', units: '本批可售件数',
  freight: '本批运费与保险 ($)', customs: '本批关税与清关费 ($)',
  inbound: '本批其他入仓费 ($)', other: '其他费用 ($/件)'
});
export const sourcingNote = '一美元折合多少人民币，请用实际结算汇率。混装先分配各款承担的批次费用，已含项目填 0，未知请留空。每单固定费另计。';
export const emptySourcing = () => ({
  mode: 'manual', ...Object.fromEntries(Object.keys(sourcingFields).map(k => [k, '']))
});

function rateMicros(value) {
  if (!/^(?:\d{1,6}(?:\.\d{1,6})?|\.\d{1,6})$/.test(value)) throw new Error('汇率请填正数，最多六位小数。');
  const [whole, fraction = ''] = value.split('.');
  const micros = Number(whole) * 1_000_000 + Number(fraction.padEnd(6, '0'));
  if (!micros || micros > 100_000_000_000) throw new Error('汇率必须大于零且不超过 100000。');
  return micros;
}
function numberOfUnits(value) {
  if (!/^\d{1,9}$/.test(value) || +value < 1 || +value > 100_000_000) {
    throw new Error('本批可售件数应为 1 到 1 亿之间的整数。');
  }
  return +value;
}
function readField(key, raw) {
  const label = sourcingFields[key];
  if (raw == null || (typeof raw === 'string' && !raw.trim())) return null;
  if (typeof raw !== 'string' && typeof raw !== 'number') throw new Error(label + '应为数字。');
  const value = String(raw).trim();
  if (key === 'fx') return rateMicros(value);
  if (key === 'units') return numberOfUnits(value);
  return hundredths(value, label, { currency: key === 'factoryCny' ? 'CNY' : 'USD' });
}

// Store neither a derived dollar cost nor a guessed FX rate in the source data.
// A manual draft can be restored by changing the explicitly selected source.
export function normalizeSourcing(raw) {
  if (raw == null) return undefined;
  const validKeys = emptySourcing();
  if (typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).some(k => !Object.hasOwn(validKeys, k))) {
    throw new Error('采购分摊字段有误，请核对模板。');
  }
  const mode = raw.mode === undefined ? 'manual' : raw.mode;
  if (typeof mode !== 'string' || !Object.hasOwn(sourcingModes, mode)) throw new Error('请指定到仓成本来源。');
  const data = { mode };
  for (const key of Object.keys(sourcingFields)) {
    try { data[key] = readField(key, raw[key]) == null ? '' : String(raw[key]).trim(); }
    catch (error) { error.field = key; error.area = 'sourcing'; throw error; }
  }
  return mode === 'manual' && Object.keys(sourcingFields).every(k => !data[k]) ? undefined : data;
}

// All divisions are exact rational calculations. Round ONCE, after combining
// the CNY quote and every USD component. A negative limit rounds toward -∞.
const micros = 1_000_000n;
const floorDiv = (n, d) => n >= 0n ? n / d : -((-n + d - 1n) / d);
const ceilDiv = (n, d) => -floorDiv(-n, d);
function fractions(data) {
  const keys = Object.keys(sourcingFields);
  const input = Object.fromEntries(keys.map(k => [k, readField(k, data[k])]));
  const missing = keys.filter(k => input[k] == null);
  if (missing.some(k => k !== 'factoryCny')) return { missing };
  const units = BigInt(input.units);
  const rate = BigInt(input.fx);
  const extras = BigInt(input.freight + input.customs + input.inbound) + units * BigInt(input.other);
  return { missing, units, rate, extras, factory: input.factoryCny };
}
export function factoryCeiling(sourcing, ceiling) {
  if (!sourcing || ceiling == null) return null;
  const { units, rate, extras } = fractions(sourcing);
  if (!units) return null;
  const result = floorDiv((BigInt(ceiling) * units - extras) * rate, units * micros);
  const cents = Number(result);
  if (!Number.isSafeInteger(cents)) throw new Error('人民币上限超出计算范围，请核查汇率和费用。');
  return cents;
}
export function sourcingEstimate(sourcing) {
  if (!sourcing) return null;
  const { missing, units, rate, extras, factory } = fractions(sourcing);
  const result = { mode: sourcing.mode, missing, landed: null };
  if (missing.length) return result;
  const total = ceilDiv(BigInt(factory) * micros * units + extras * rate, units * rate);
  if (total > 10_000_000_000n) throw new Error('分摊后单件到仓成本超过一亿美元，请核查汇率、件数与费用。');
  result.landed = Number(total);
  return result;
}
export function sourcingSummary(sourcing, estimate, economics) {
  if (!estimate) return null;
  const combined = economics.scenarios.find(row => row.label === '三项同时发生');
  return {
    ...estimate,
    factoryLimitCny: factoryCeiling(sourcing, economics.base?.ceiling),
    stressedLimitCny: factoryCeiling(sourcing, combined?.ceiling)
  };
}
export const cny = cents => money(cents).replace('$', '¥');
export function sourcingMessage(estimate) {
  if (!estimate) return sourcingNote;
  const active = estimate.mode === 'batch';
  const status = active ? '已选工厂报价分摊，手填到仓成本未参与计算。' : '当前采用手填到仓成本，下方分摊仅供比较。';
  if (estimate.missing.length) {
    return status + '分摊还需填写' + estimate.missing.map(key => sourcingFields[key]).join('、') + '。';
  }
  return status + '分摊后的单件到仓成本为 ' + money(estimate.landed) + '。';
}
