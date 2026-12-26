import { money } from './amazon-economics.mjs';

// US non-dangerous general merchandise. Rates in cents per ft³ per month.
// https://sellercentral.amazon.com/help/hub/reference/external/GVZX6EAEL2KZ3SGA?locale=en-US
export const storageLinks = '[现行仓储费](https://sellercentral.amazon.com/gp/help/external/G3EDYEF6KUCFQTNM) · [统一仓储费与库龄费率](https://sellercentral.amazon.com/help/hub/reference/external/GVZX6EAEL2KZ3SGA?locale=en-US)';
export const storageFields = Object.freeze({
  start: '首个计费日', age: '首日库龄（天）', days: '连续在库天数', units: '在库件数'
});
export const emptyStorage = () => ({ start: '', age: '', days: '', units: '' });
const firstDate = '2026-10-15', unified = '2027-02-01';
const dayMs = 86400000;
const ft3 = 30480n ** 3n; // thousandths of one cm, cubed
const rules = [
  { label: '0–180 天', limit: 180, extra: 0 },
  { label: '181–270 天', limit: 270, extra: 200 },
  { label: '271–365 天', limit: 365, extra: 590 },
  { label: '366–455 天', limit: 455, extra: 690, minimum: 30 },
  { label: '456 天起', limit: Infinity, extra: 790, minimum: 35 }
];
const rounded = (amount, denominator) => Number((amount * 2n + denominator) / (2n * denominator));
const iso = date => date.toISOString().slice(0, 10);
const fail = (field, message) => { throw Object.assign(new Error(message), { area: 'storage', field }); };
function normalizeField(key, value) {
  if (value === undefined || value === null || (typeof value === 'string' && !value.trim())) return '';
  if (key === 'start') {
    const raw = typeof value === 'string' ? value.trim() : '';
    const date = new Date(raw + 'T00:00:00Z');
    if (!/^\d{4}-\d\d-\d\d$/.test(raw) || !Number.isFinite(date.getTime()) || iso(date) !== raw ||
        raw < firstDate || raw > '2099-12-31') {
      fail(key, '首个计费日请填 2026-10-15 至 2099-12-31 内的有效日期。');
    }
    return raw;
  }
  const min = key === 'age' ? 0 : 1, max = { days: 730, units: 100000, age: 36500 }[key];
  if (!['number', 'string'].includes(typeof value) || !/^\d{1,8}$/.test(String(value).trim()) || +value < min || +value > max) {
    fail(key, storageFields[key] + '应为 ' + min + ' 至 ' + max + ' 之间的整数。');
  }
  return String(+value);
}

export function normalizeStorage(raw) {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).some(k => !Object.hasOwn(storageFields, k))) {
    fail('start', '仓储试算字段不正确。');
  }
  const fields = Object.fromEntries(Object.keys(storageFields).map(key => [key, normalizeField(key, raw[key])]));
  return Object.values(fields).some(Boolean) ? fields : undefined;
}

function ratesFor(logistics) {
  const { parcel: p, storageBand } = logistics;
  const cube = [p.length, p.width, p.height].reduce((v, n) => v * BigInt(Math.round(Number(n) * 1000)), 1n);
  const [base, peak] = storageBand === 'standard' ? [78, 162] : [56, 84];
  // Only the age surcharge has a per-unit minimum. The peak component
  // is added after that comparison. Never round an intermediate unit rate.
  const rates = rules.map(({ label, extra, minimum = 0 }) => {
    const byVolume = BigInt(base + extra) * cube;
    const byMinimum = BigInt(base) * cube + BigInt(minimum) * ft3;
    const normal = byVolume < byMinimum ? byMinimum : byVolume;
    return { label, normal, peak: normal + BigInt(peak) * cube, minimumApplied: byVolume < byMinimum };
  });
  return { cube, rates };
}

function project(input, rates) {
  const start = Date.parse(input.start + 'T00:00:00Z');
  const age = Number(input.age), days = Number(input.days), units = Number(input.units);
  const months = [];
  for (let i = 0; i < days; i++) {
    const date = new Date(start + i * dayMs), day = iso(date), month = day.slice(0, 7);
    const currentAge = age + i;
    if (day < unified && currentAge > 180) {
      return { issue: '2027-02-01 前包含库龄超过 180 天的库存。旧制库龄附加费需按当月盘点核对，不估算整段合计。' };
    }
    const tier = rules.findIndex(r => currentAge <= r.limit);
    let row = months.at(-1);
    if (!row || row.month !== month) {
      const daysInMonth = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
      row = { month, daysInMonth, firstAge: currentAge, peak: date.getUTCMonth() >= 9, tierDays: rules.map(() => 0) };
      months.push(row);
    }
    row.tierDays[tier]++;
    row.lastAge = currentAge;
  }
  let total = 0;
  for (const row of months) {
    const amount = row.tierDays.reduce((sum, n, i) => sum + BigInt(n) * (row.peak ? rates[i].peak : rates[i].normal), 0n);
    row.cost = rounded(amount * BigInt(units), ft3 * BigInt(row.daysInMonth));
    total += row.cost;
  }
  return { months, total, units, perUnit: Math.ceil(total / units), last: iso(new Date(start + (days - 1) * dayMs)) };
}

export function estimateStorage(logistics, raw, fixed = null) {
  const input = normalizeStorage(raw);
  if (!logistics?.storageBand) {
    if (!input) return null;
    return { input, issue: logistics?.quotes?.length
      ? '包装超过本工具定档范围，需先向平台确认仓储档位。' : '请先在配送费试算中补齐包装三边和毛重。' };
  }
  const { cube, rates } = ratesFor(logistics);
  const result = {
    band: logistics.storageBand, cubicFeet: Number(cube) / Number(ft3),
    tiers: rates.map(r => ({ label: r.label, normal: rounded(r.normal, ft3), peak: rounded(r.peak, ft3), minimumApplied: r.minimumApplied }))
  };
  if (!input) return result;
  result.input = input;
  const missing = Object.keys(input).filter(key => !input[key]);
  if (missing.length) {
    result.issue = '还需填写' + missing.map(key => storageFields[key]).join('、') + '。首日库龄为零时请填 0。';
    return result;
  }
  const plan = project(input, rates);
  if (plan.issue) return { ...result, issue: plan.issue };
  // A hypothetical one-time shipment on the last observed day. Do not
  // extrapolate the outbound rate cards or modify any saved expense inputs.
  const card = logistics.quotes.find(q => q.from <= plan.last && plan.last <= q.until);
  if (card?.shipping != null) {
    plan.withDelivery = card.shipping + plan.perUnit;
    plan.withPackaging = card.packaging == null ? null : plan.withDelivery + card.packaging;
    plan.gap = fixed == null ? null : fixed - (plan.withPackaging ?? plan.withDelivery);
  }
  result.plan = plan;
  return result;
}

export const storageNote = '美国站普通非危险品，排除服装、鞋、包、珠宝及手表。统一仓储费自 2027-02-01 起生效。整月表按单件每天处于该档估算，10–12 月另加旺季费。未核优惠和其他费用，结果不会自动扣入利润。';
export const storageMethod = '在库件数保持不变，首日计入，库龄每日增加 1 天。按自然月分摊各档在库天数，合计按月取到美分，每件预算向上取到美分。2027-02-01 前只估基础费，不计利用率附加费。此后按已公布费率作静态试算，未来变化需另核。';
export const storageHeaders = ['库龄', '1–9 月 / 件', '10–12 月 / 件', '按件最低附加额'];
export const storageRows = result => result.tiers.map((r, i) => [
  r.label, money(r.normal), money(r.peak), rules[i].minimum ? (r.minimumApplied ? '采用 ' : '未触发 ') + money(rules[i].minimum) : '不适用'
]);
export const monthHeaders = ['计费月份', '在库 / 全月', '库龄区间', '各档天数', '整批仓储费'];
export const monthRows = plan => plan.months.map(m => [
  m.month, (m.lastAge - m.firstAge + 1) + ' / ' + m.daysInMonth + ' 天', m.firstAge + '–' + m.lastAge + ' 天',
  m.tierDays.map((n, i) => n ? rules[i].label + '档计 ' + n + ' 天' : '').filter(Boolean).join('，'), money(m.cost)
]);
export function storageSummary(result) {
  if (!result?.band) return result?.issue || '填写单件销售包装的三边与毛重后可查看仓储费。';
  const { input, plan } = result;
  const prefix = (result.band === 'standard' ? '标准件' : '大件') + ' · 每件 ' + result.cubicFeet.toFixed(4) + ' ft³。';
  if (!plan) return prefix + (result.issue || '下表是各库龄档位的单件整月估计。');
  return prefix + input.start + ' 至 ' + plan.last + '，共 ' + input.days + ' 天，' + input.units + ' 件仓储费合计 '
    + money(plan.total) + '，单件预算 ' + money(plan.perUnit) + '。';
}
export function storageBudget(plan) {
  if (!plan) return '';
  if (plan.withDelivery == null) return '末日超出配送费表范围或未填售价，仓储费与末日配送费尚未合计。';
  return '若最后一天每件各发一单，仓储与配送合计每单 ' + money(plan.withDelivery)
    + (plan.withPackaging == null ? '' : '，若另收包装费则合计 ' + money(plan.withPackaging))
    + '。' + (plan.gap == null ? '' : '按较高金额，' + (plan.gap < 0 ? '超出每单固定费 ' + money(-plan.gap) : '每单固定费还剩 ' + money(plan.gap)) + '。')
    + '还需核实其余支出，已包含的仓储费勿重复扣算。';
}
