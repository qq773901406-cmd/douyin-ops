import { money } from './amazon-economics.mjs';
import { parcelBasis, parcelFields } from './amazon-logistics.mjs';
import { commercialRates, retailRates, cubicRates } from './amazon-postal-rates.mjs';

const inch = 2540; // thousandths of one cm
const oneFoot = 12 ** 3;
const volume = sides => sides[0] * sides[1] * sides[2];
const period = '2026-10-04';
const ounces = [4, 8, 12, 15.999];

function weightClass(pounds, dimensional, oversized) {
  if (oversized) return { rateIndex: 74, label: '超大件' };
  if (!dimensional) {
    const index = ounces.findIndex(n => pounds * 16 <= n);
    if (index !== -1) return { rateIndex: index, label: ounces[index] + ' oz' };
  }
  const billed = Math.min(70, Math.max(Math.ceil(pounds), dimensional));
  return { rateIndex: 3 + billed, label: billed + ' lb' };
}

// Domestic, outward, ordinary rectangular cartons. No Alaska LOR, tubes,
// liquid, hazardous or special handling. Fee rules are different from DIM.
export function estimatePostage(logistics, fulfillment, asOf) {
  if (!logistics) return null;
  const { parcel, missing, pounds } = logistics;
  const basis = parcelBasis[parcel.basis];
  if (missing.length) return { issue: '先补齐' + missing.map(k => parcelFields[k]).join('、') + '。' };
  const sides = [parcel.length, parcel.width, parcel.height].map(v => Math.round(Number(v) * 1000)).sort((a,b) => b-a);
  const combined = sides[0] + 2 * (sides[1] + sides[2]);
  if (pounds > 70 || combined > 130 * inch) return { issue: '实重超过 70 lb 或长度加围长超过 130 英寸。请改用其他承运方案询价。' };
  if (sides[2] < inch / 4) return { issue: '最短边不足 1/4 英寸，请按实际邮件形状和标签要求单独核价。' };

  const oversized = combined > 108 * inch;
  const up = sides.map(n => Math.ceil(n / inch));
  const nearest = sides.map(n => Math.floor((n + inch / 2) / inch));
  const quarters = sides.map(n => Math.floor(n / (inch / 4)));
  const cubicInches = volume(quarters) / 64;
  const dimensional = !oversized && volume(up) > oneFoot ? Math.ceil(volume(up) / 139) : 0;
  const { rateIndex, label } = weightClass(pounds, dimensional, oversized);
  const lengthFee = oversized ? 0 : sides[0] > 30 * inch ? 1000 : sides[0] > 22 * inch ? 450 : 0;
  const volumeFee = !oversized && volume(nearest) > oneFoot * 2 ? 2100 : 0;
  const fee = lengthFee + volumeFee;
  const missingCubic = [];
  if (pounds > 20) missingCubic.push('超过 20 lb');
  if (sides[0] > 22 * inch) missingCubic.push('最长边超过 22 英寸');
  if (cubicInches > oneFoot || oversized) missingCubic.push('超过体积价范围');
  const tier = missingCubic.length ? null : Math.ceil(cubicInches * 10 / oneFoot);
  const rows = retailRates[rateIndex].map((value, i) => {
    const retail = value + fee, commercial = commercialRates[rateIndex][i] + fee;
    const cubic = tier == null ? null : cubicRates[tier - 1][i];
    const room = rate => fulfillment == null || rate == null ? null : fulfillment - rate;
    return {
      zone: i+1, retail, commercial, cubic,
      retailRoom: room(retail), commercialRoom: room(commercial), cubicRoom: room(cubic)
    };
  });
  const peak = logistics.quotes.find(row => row.key === 'peak26');
  return {
    effective: period, outsidePeriod: !asOf || asOf < period || asOf >= '2027-01-17',
    basis, up, nearest, quarters, cubicInches, combined: combined / inch, pounds,
    label, dimensional, oversized, lengthFee, volumeFee, tier, missingCubic,
    checkCubic: tier != null && volume(sides) > oneFoot * inch ** 3,
    fbaShipping: peak?.shipping ?? null,
    fbaWithPackaging: peak?.shipping != null && peak.packaging != null ? peak.shipping + peak.packaging : null,
    fulfillment: fulfillment ?? null, rows
  };
}

export const postageNote = '按 2026-10-04 生效的美国境内 USPS Ground Advantage 公开价试算。假设与上方同一外箱、同一毛重，普通矩形纸箱、无液体或特殊处理。商业价需符合渠道和面单条件，体积价另核资格。不含阿拉斯加特殊路线、额外服务或协议优惠。';
export const postageMethod = '每行三种邮费互为备选。余量为每单固定费预算扣除相应邮费，须再覆盖拣货、包装人工、仓储等费用。负数表示邮费已超预算。按实际寄件、收件邮编及日期查区，最终以购买面单时的报价为准。未自动替换固定费。';
export const postageUrls = Object.freeze({
  '邮费表': 'https://pe.usps.com/text/dmm300/Notice123.htm', '商业规则': 'https://pe.usps.com/text/dmm300/283.htm', '零售规则': 'https://pe.usps.com/text/dmm300/133.htm',
  '取整': 'https://pe.usps.com/text/dmm300/604.htm', '尺寸': 'https://pe.usps.com/text/dmm300/201.htm', '查邮区': 'https://postcalc.usps.com/DomesticZoneChart', '调价日期': 'https://pe.usps.com/pricechange'
});
export const postageLinks = Object.entries(postageUrls).map(([title,url]) => '[' + title + '](' + url + ')').join(' · ');

export function postageSummary(result) {
  if (!result) return '可在上方手填面单价，也可补齐单件包装的外箱尺寸和毛重获取公开邮费。';
  if (result.issue) return result.issue;
  const { label, tier, basis, up, nearest, quarters, dimensional, oversized, lengthFee, volumeFee } = result;
  const dimensions = oversized ? '长加围长超过 108 英寸，采用超大件费率，另两项尺寸附加费不重复计。'
    : '三边上取整为 ' + up.join(' × ') + ' 英寸，' +
      (dimensional ? '体积重 ' + dimensional + ' lb' + (dimensional > 70 ? '，按 70 lb 封顶' : '') : '未触发体积重') +
      '。长度附加费 ' + money(lengthFee) + '，体积附加费 ' + money(volumeFee) +
      '（按四舍五入后的 ' + volume(nearest).toLocaleString('en-US') + ' 立方英寸核对）。两项已计入。';
  const cubic = tier == null ? '商业体积价不适用，' + result.missingCubic.join('、') + '。'
    : '按 1/4 英寸向下取整为 ' + quarters.map(n => n / 4).join(' × ') + ' 英寸，可核 ' +
      (tier / 10).toFixed(2) + ' ft³ 商业体积价。' + (result.checkCubic ? '原箱未取整体积超过 1 ft³，须先确认承运人接受此档。' : '');
  return basis + ' · 计费档 ' + label + '。' + dimensions + cubic;
}
export function postageBudget(result) {
  if (!result?.rows) return '';
  const budget = result.fulfillment == null ? '未填写固定费预算，暂不计算余量。' : '每单固定费预算 ' + money(result.fulfillment) + '。';
  const fba = result.fbaShipping == null ? '' : '同包装的 2026 旺季 FBA 配送费 ' + money(result.fbaShipping)
    + (result.fbaWithPackaging == null ? '' : '，若另收包装费合计 ' + money(result.fbaWithPackaging))
    + '。需分开计入两种方案各自的入仓与仓储成本。';
  return budget + fba;
}
export const postageDateWarning = '分析日期在本表可复核的价格期间之外。下表仅供历史情景比较，请重新查价。';
export function postageTable(result) {
  if (!result?.rows) return { headers: [], rows: [] };
  const columns = [['retail','零售重量价'], ['commercial','商业重量价']];
  if (result.tier) columns.push(['cubic','商业体积价']);
  const costColumns = columns.map(([key,name]) => [key, result.oversized ? name.replace('重量价','超大件') : name]);
  if (result.fulfillment != null) {
    for (const [key,name] of columns) costColumns.push([key + 'Room', name.replace('重量价','').replace('价','') + '余量']);
  }
  return {
    headers: ['邮区', ...costColumns.map(([,name]) => name)],
    rows: result.rows.map(row => [String(row.zone), ...costColumns.map(([key]) => money(row[key]))])
  };
}
