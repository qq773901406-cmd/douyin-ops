import { analyzeAssessment } from './amazon-assessment.mjs';
import { money, percent } from './amazon-economics.mjs';
import { serviceBasis } from './amazon-aftersales.mjs';
import { cny } from './amazon-procurement.mjs';
import { parcelBasis, parcelWarning } from './amazon-logistics.mjs';
import { placementRange } from './amazon-placement.mjs';
import { deliveryContribution, deliveryMethods } from './amazon-delivery.mjs';
import { buyerBasis, buyerStatus, buyerNet, buyerPriceSummary, buyerPriceNote } from './amazon-buyer-value.mjs';
import { plain, priceBound } from './amazon-markdown.mjs';
import { appendPriceHistory, priceHistory } from './amazon-price-history.mjs';

export const maxComparisons = 30;
export const portfolioNote = '按输入顺序保留各份试算。每款独立核算，不能把可用现金重复分配给多款。不同规格、日期或费用假设应分别核实。没有按毛利或报价条数给产品排名。';
export const portfolioPrivacy = '供内部决策。可能含采购成本、利润和试单预算，分享前请核对。';
const ordinal = index => String(index + 1).padStart(2, '0');
const costCap = n => n < 0 ? '零成本仍不足' : money(n);
const factoryCap = n => n < 0 ? '零出厂价仍不足' : cny(n);
const signed = n => n == null ? '待补充' : (n > 0 ? '+' : '') + percent(n);
const middle = n => n == null ? '无有效价' : Number.isInteger(n) ? money(n) : '$' + (n / 100).toFixed(3);
const sales = n => n == null ? '待补充' : n === 'unattainable' ? '不可达' : n + ' 件';
const qty = n => n == null ? '待补充' : n + ' 件';
const label = (data, index) => ordinal(index) + ' · ' + (data.title || '未命名商品');

function costState(base, stress) {
  if (!base) return '待补售价与费用';
  if (base.ceiling < 0) return '零到仓仍不达标';
  if (base.gap == null) return '待核到仓价';
  if (base.gap < 0) return '基准未达标';
  if (!stress) return '组合未测算';
  if (stress.gap < 0) return '组合未达标';
  return stress.gap === 0 ? '组合刚好达标' : '组合达标';
}
function trialState(m) {
  if (m.reviewOverrun) return '核对广告超支';
  if (m.blockedByFixed) return '前期已超限';
  if (m.conflict) return '数量条件冲突';
  if (m.belowMinimum) return '低于起订量';
  if (m.cashGap < 0) return '现金不足';
  if (m.lossGap < 0) return '零成交超限';
  if (m.fullTargetGap < 0) return '售完仍未达标';
  if (m.blocked) return '条件未满足';
  return m.complete ? '售完可达标' : '待补条件';
}
function collectEntry(raw, index) {
  try {
    const result = analyzeAssessment(raw);
    const { data, economics, priceGroups, logistics } = result;
    return {
      ...result, id: ordinal(index), name: label(data, index),
      stress: economics.scenarios.find(row => row.label === '三项同时发生'),
      evidence: priceGroups.some(g => g.comparison.count > 0),
      warning: parcelWarning(logistics, economics.amounts.fulfillment)
    };
  } catch (error) {
    throw new Error('第 ' + (index + 1) + ' 份测算有误。' + error.message);
  }
}

// File-level estimates stay independent. Only the separate observation tables
// can reunite files from the exact same day, variant, ZIP and sampling round.
export function compareAssessments(records) {
  if (!Array.isArray(records) || !records.length || records.length > maxComparisons) {
    throw new Error('请提供 1 至 ' + maxComparisons + ' 份美国站测算。');
  }
  const entries = records.map(collectEntry);
  const notes = [], dates = new Set(), rates = new Set(), seen = new Map(), duplicates = [];
  for (const { data, id, economics: { amounts: x } } of entries) {
    dates.add(data.asOf);
    rates.add([x.referralRate, x.minimumFee, x.lossRate, x.adRate, x.targetRate].join('/'));
    const identity = JSON.stringify(data);
    if (seen.has(identity)) duplicates.push(seen.get(identity) + ' 和 ' + id);
    else seen.set(identity, id);
  }
  const count = test => entries.filter(test).length;
  const totals = {
    records: entries.length, withEvidence: count(e => e.evidence),
    withCost: count(e => e.economics.amounts.landed != null),
    tested: count(e => e.stress?.gap != null),
    resilient: count(e => e.stress?.gap != null && e.stress.gap >= 0),
    blockedLots: count(e => e.launch?.blocked), shippingWarnings: count(e => e.warning)
  };
  if (duplicates.length) notes.push('编号 ' + duplicates.join('、') + ' 内容完全相同，均保留。下列数量按文件统计。');
  if (dates.size > 1) notes.push('分析日期不同，报价时点可能变化，不能据此计算同一天的价差。');
  if (rates.size > 1) notes.push('佣金、损耗、广告或目标贡献条件不同，先核对费用假设再比较余量。');
  if (!totals.withEvidence) notes.push('没有符合条件的同日站内报价。暂时无法确定站内价格位置或销量。');
  if (!totals.withCost) notes.push('尚无到仓报价。优先核实实际到仓价与含包装尺寸，再判断能否达到目标。');
  const ids = test => entries.filter(test).map(e => e.id).join('、');
  if (totals.blockedLots) notes.push('编号 ' + ids(e => e.launch?.blocked) + ' 的试单至少有一项约束未满足。请复核明细和起订量。');
  if (totals.shippingWarnings) notes.push('编号 ' + ids(e => e.warning) + ' 需复核包装费用或尺寸分档。');
  const history = priceHistory(entries);
  if (history.differentDates && !history.pairs.length) {
    notes.push('同一商品有多日测算，但没有邮编和批次均一致的当日站内记录。不能计算跨日价差。');
  } else if (history.pairs.length && !history.pairs.some(p => p.matched)) {
    notes.push('采样条件一致，仍没有两次都可比的相同子 ASIN。未计算涨跌。');
  }
  return { entries, totals, notes, history };
}

export const portfolioMetrics = m => [
  ['测算文件', m.totals.records + ' 份'], ['已填到仓价', m.totals.withCost + ' 份'],
  ['有同日可比价', m.totals.withEvidence + ' 份'],
  ['组合达标 / 已测', m.totals.tested ? m.totals.resilient + ' / ' + m.totals.tested : '待核算']
];

export function portfolioSections({ entries, history }) {
  const sections = [];
  function section(title, note, headers, rows, textColumns = []) {
    if (rows.length) sections.push({ title, note, headers, rows, textColumns });
  }
  section('单件成本和压力', '金额为单件美元。组合同时按降价 10%、广告占比增加 5 个百分点和每单固定费增加 $5 计算。上限对应各自的目标贡献率。',
    ['编号与商品', '试算售价', '到仓价', '基准上限', '组合上限', '组合余量', '成本判断'],
    entries.map(({ name, economics: { amounts: x, base }, stress }) => [
      name, money(x.price), money(x.landed), costCap(base?.ceiling), stress ? costCap(stress.ceiling) : '未测算',
      money(stress?.gap), costState(base, stress)
    ]), [0]);
  section('规格和费用假设', '编号按文件顺序。佣金按比例与最低佣金取高值。对照前核实销售单位、费用依据和日期。',
    ['编号', '目标配置', '分析日期', '每单固定费', '佣金率 / 最低', '广告 / 损耗', '目标贡献率'],
    entries.map(({ id, data, economics: { amounts: x } }) => [
      id, data.variant || '待补规格', data.asOf, money(x.fulfillment), percent(x.referralRate) + ' / ' + money(x.minimumFee),
      percent(x.adRate) + ' / ' + percent(x.lossRate), percent(x.targetRate)
    ]), [1]);
  if (entries.some(e => e.economics.amounts.landed != null || e.advertising)) {
    section('基准收益与广告', '广告限额使用全付费情景，按预算与目标两者取低。未填购买率不反推 CPC。贡献未扣除未列出的经营开支和所得税。',
      ['编号', '贡献率', '单件贡献', '基准余量', '保本售价', '达标售价', '平均 CPC 上限'],
      entries.map(({ id, economics: e, advertising: a }) => [
        id, percent(e.base?.margin), money(e.base?.contribution), money(e.base?.gap), priceBound(e, 'breakEven'),
        priceBound(e, 'minimumPrice'), !a ? '未试算' : a.targetBudget < 0 ? '零广告仍不足' : money(a.caps[0].ceiling)
      ]));
  }
  if (entries.some(e => e.priceGroups.length)) {
    section('站内同日核价', '按同规格、普通买家可购、税前含运的站内报价统计，组内去重。价差为试算售价相对本组中位价的百分比。邮编与批次不混算，样本不能推算销量。',
      ['编号', '邮编', '采样批次', '可比报价', '中位价', '售价相对差异'],
      entries.flatMap(({ id, priceGroups }) => priceGroups.length
        ? priceGroups.map(({ zip, round, comparison: c }) => [
          id, zip, round, c.count + ' 条', middle(c.median), c.delta == null ? '待核' : signed(c.delta)
        ])
        : [[id, '—', '—', '0 条', '无有效价', '待核']]), [2]);
  }
  if (entries.some(e => e.rows.length)) {
    section('报价与技术资料的来源', '按原始记录计数，含缺价、重复和相邻规格。站内记录仍需核实日期、规格与可购买条件。记录数不代表独立竞品数。',
      ['编号', '含价 / 总记录', '站内页面', '历史快照', '品牌官网', '第三方跟踪', '其他渠道'],
      entries.map(({ id, rows }) => [
        id, rows.filter(row => row.cents != null).length + ' / ' + rows.length,
        ...['amazon', 'archive', 'brand', 'tracker', 'retail'].map(source => String(rows.filter(r => r.source === source).length))
      ]));
  }
  section('售后损耗核对', '各款单独按退款前商品销售额计算。观察中、缺项或金额异常的记录不重算上限。替代试算只调整该款损耗率，原计划保持不变。',
    ['编号', '依据与发货月', '售后 / 发货单数', '净损耗', '损耗率', '本批预算余量', '替代到仓上限'],
    entries.filter(e => e.aftersales).map(({ id, aftersales: m }) => [
      id, [serviceBasis[m.input.basis] || '待确认', m.input.month].filter(Boolean).join(' · '),
      (m.input.affected ?? '待核') + ' / ' + (m.input.orders ?? '待核'),
      money(m.net), percent(m.lossRate), money(m.remaining),
      ['credit', 'excess'].includes(m.status) ? '核对流水' : m.trialRate == null ? '暂不换算' : costCap(m.trialCeiling)
    ]));
  section('买家能否收回泵的差价', '以每份各自的对照价、工况和预计使用次数为准。正差价表示本款买入时更贵。累计节省仅计实际可节省的人工与用气，不能据此推断实际成交价。',
    ['编号','依据','本款购入差价','预计使用次数','累计节省','扣除差价后','次数判断或待核项'],
    entries.filter(e=>e.buyer).map(({id,buyer:b})=>[
      id, buyerBasis[b.input.basis], money(b.premium), b.input.uses==null ? '待补充' : b.input.uses + ' 次',
      money(b.selected?.saving), buyerNet(b.selected), b.issue || buyerStatus(b.selected)
    ]));
  section('买家与卖家的两条价格线', buyerPriceNote,
    ['编号','买家等成本价','卖家达标底价','两价之差','到仓上限','当前成本余量'],
    entries.filter(e=>e.buyer && buyerPriceSummary(e.buyer)).map(({id,buyer:b})=>{
      const f=b.selected.feasibility;
      return [id,money(f.equalPrice),f.state==='impossible'?'无法达标':money(f.floor),money(f.room),
        f.state==='nonpositive'?'无正售价':f.state==='large'?'超出范围':costCap(f.landedLimit),money(f.costGap)];
    }));
  section('人民币出厂价与采购分摊', '仅列采用批次分摊的方案。出厂价为含包装人民币单价。调整数量后需要更新批次费与阶梯报价。',
    ['编号', '可售件数', '汇率', '出厂价', '基准上限', '组合上限', '兼顾试单上限'],
    entries.filter(e => e.sourcing?.mode === 'batch').map(({ id, sourcing: s, data, launch }) => [
      id, qty(data.sourcing.units || null), data.sourcing.fx || '待补充', data.sourcing.factoryCny ? '¥' + data.sourcing.factoryCny : '待补充',
      factoryCap(s.factoryLimitCny), factoryCap(s.stressedLimitCny), launch ? factoryCap(launch.factoryLimitCny) : '未试算'
    ]));
  section('首批资金与销售条件', '各份都按自己的整轮广告上限核算，不能重复使用同一笔现金。成本上限兼顾现金、零成交损失、售完目标和常态经济性。需同时核实起订量、市场与售后。',
    ['编号', '件数', '现金预留', '零成交损失', '保本需售', '到仓上限 / 件', '试单判断'],
    entries.filter(e => e.launch).map(({ id, launch: m }) => [
      id, qty(m.input.quantity), money(m.cashNeed), money(m.lossNeed), sales(m.salesToBreakEven),
      m.blockedByFixed ? '前期已超限' : costCap(m.combinedCeiling), trialState(m)
    ]));
  section('单件包装与配送', '仅列已填包装的款式。美国站普通非服装、非危险品。合计按配送费加可能适用的大件包装服务费计算。余量为每单固定费减合计，负数表示预算不足。需另核包装服务适用性和其余固定支出。不会自动修改已填费用。',
    ['编号', '包装依据', '期间与分档', '计费重', '配送费', '如另收包装', '合计 / 余量'],
    entries.filter(e => e.logistics).flatMap(({ id, logistics: l, economics: e }) => l.quotes.length ? l.quotes.map(row => {
      const sum = row.shipping == null ? null : row.shipping + (row.packaging ?? 0);
      const spare = sum == null || e.amounts.fulfillment == null ? null : e.amounts.fulfillment - sum;
      return [
        id, parcelBasis[l.parcel.basis], row.period + ' · ' + row.tier, row.billedLb == null ? '重新核价' : row.billedLb + ' lb',
        money(row.shipping), row.billedLb == null ? '待核' : row.packaging == null ? '不适用' : money(row.packaging),
        sum == null ? '待核' : money(sum) + ' / ' + money(spare)
      ];
    }) : [[id, parcelBasis[l.parcel.basis], '待补包装', '待核', '待核', '待核', '补齐尺寸与毛重']]));
  section('按邮区件数核算自发货', '每份采用独立的自发货到仓成本和操作费用。均价按件数加权后向上取整至美分。成本余量按目标贡献率计算。请核对各区件数、面单与体积价资格，详见单份测算。',
    ['编号', '邮费来源 / 件数', '平均邮费', '每单固定费', '到仓上限 / 余量', '单件贡献 / 贡献率', '未达标邮区或待核项'],
    entries.filter(e => e.delivery).map(({ id, delivery: d }) => {
      const notes = [d.issue, d.atRisk.length && '第 ' + d.atRisk.join('、') + ' 区',
        d.historical && '历史费表', d.checkCubic && '体积档待核', d.skipped.length && '有未用面单价',
        !d.issue && d.ceiling == null && '缺售价或比例', d.cost == null && '缺到仓成本'].filter(Boolean);
      return [id, deliveryMethods[d.method] + ' / ' + d.count, money(d.average), money(d.fixed),
        costCap(d.ceiling) + ' / ' + money(d.gap), deliveryContribution(d), notes.join(' · ') || '均达标'];
    }));
  section('美国自发货商业邮费', '采用 2026-10-04 USPS Ground Advantage 公开价。每格先列商业重量价或超大件价，斜线后列可能适用的商业体积价。邮费已含表内尺寸附加费，不含操作费。按纸箱同重同尺寸比较，需核对寄件与收件邮编、发货日、渠道和体积价资格。超出费表日期仅作历史比较。',
    ['编号','包装依据','重量档 / 体积档','第 2 区','第 5 区','第 8 区','已含尺寸费'],
    entries.filter(e => e.postage).map(({ id, postage: p, logistics }) => {
      const basis = parcelBasis[logistics.parcel.basis];
      if (!p.rows) return [id, basis, '待核', '—', '—', '—', p.issue];
      const tier = p.tier ? ' / ' + (p.tier / 10).toFixed(2) + ' ft³' + (p.checkCubic ? ' 待核' : '') : '';
      return [
        id, basis + (p.outsidePeriod ? ' · 历史' : ''), p.label + tier,
        ...[1,4,7].map(i => money(p.rows[i].commercial) + (p.tier ? ' / ' + money(p.rows[i].cubic) : '')),
        money(p.volumeFee + p.lengthFee)
      ];
    }));
  section('FBA 入库配置费', '美国站 2027-01-15 费表按单件估算，运杂费另计。部分分仓只适用于大件。优化分仓需满足至少 5 个相同运输箱或托盘等条件，按平台提供的选项核实，不能直接按零计费。',
    ['编号', '包装依据', '档位', '计费重区间', '单点 / 件', '部分分仓 / 件'],
    entries.filter(e => e.placement?.plans).map(({ id, placement: p, logistics: l }) => [
      id, parcelBasis[l.parcel.basis], p.tier, p.weightBand, placementRange(p.plans[0].rate),
      p.plans[1].rate ? placementRange(p.plans[1].rate) : '不适用'
    ]));
  section('整批入库方案比较', '仅在同一编号内比较。合计包含运杂费和配置费。缺运价时暂不合计。节省额负数表示比单点贵，跨零需核实实际费用。条件或尺寸不明时请查看单份试算。不会自动替换采购分摊。',
    ['编号', '入仓件数', '方案', '整批合计', '比单点节省', '装箱或费率提示'],
    entries.filter(e => e.placement?.input).flatMap(({ id, placement: p }) =>
      p.plans ? p.plans.map(r => [id, p.input.count || '待补', r.label, placementRange(r.total),
        placementRange(r.savings), r.key === 'optimized' ? p.packing.message : r.blocked || (r.supplied == null ? '参考费率' : '已填配置费')])
        : [[id, p.input.count || '待补', '—', '—', '—', p.issue]]), [5]);
  section('FBA 仓储与库龄', '自 2027-02-01 起的普通非危险品统一仓储费。按单件包装体积计算，表中库龄为天数。前三个费用列按非旺季整月，最后一列按 10–12 月计。未含优惠，不自动修改固定费。排除服装、鞋、包、珠宝及手表。',
    ['编号', '包装依据', '体积 ft³', '0–180', '181–270', '271–365', '旺季 0–180'],
    entries.filter(e => e.storage?.tiers).map(({ id, storage: s, logistics: l }) => [
      id, parcelBasis[l.parcel.basis], s.cubicFeet.toFixed(4), ...s.tiers.slice(0, 3).map(t => money(t.normal)), money(s.tiers[0].peak)
    ]));
  section('在库与末日配送试算', '按各自设定的在库件数和天数估算。每件预算向上取到美分。假设末日每件单独发货，合计含可能适用的包装费。超出配送费表范围时只列仓储费。旧制仅算基础费，按月变化见对应单份测算。',
    ['编号', '起止日期', '首日库龄 / 件数', '整批仓储', '每件仓储预算', '含末日配送', '每单固定费余量'],
    entries.filter(e => e.storage?.input).map(({ id, storage: { plan, input, issue } }) => plan ? [
      id, input.start + ' 至 ' + plan.last, input.age + ' 天 / ' + input.units + ' 件', money(plan.total), money(plan.perUnit),
      money(plan.withPackaging ?? plan.withDelivery), money(plan.gap)
    ] : [id, issue || '待核', '—', '—', '—', '—', '—']), [1]);
  appendPriceHistory(history, section);
  return sections;
}

export function portfolioMarkdown(model) {
  const lines = ['# 亚马逊美国站多款测算对照', '', '**' + portfolioPrivacy + '**', '', portfolioNote, '',
    ...portfolioMetrics(model).map(([label, value]) => '- ' + label + ' ' + value), ''];
  if (model.notes.length) lines.push(...model.notes.map(note => '- ' + note), '');
  for (const { title, note, headers, rows, textColumns } of portfolioSections(model)) {
    lines.push('## ' + title, '', note, '', '| ' + headers.join(' | ') + ' |',
      '|' + headers.map((_, i) => i === 0 || textColumns.includes(i) ? '---' : '---:').join('|') + '|');
    for (const row of rows) lines.push('| ' + row.map((cell, i) => textColumns.includes(i) ? plain(cell) : cell).join(' | ') + ' |');
    lines.push('');
  }
  lines.push('核实原始报价、证据链接和未确认假设时，请按编号回到对应的单份测算。');
  return lines.join('\n') + '\n';
}
