import { fields, money, percent, isRate, decisionText, ceilingText } from './amazon-economics.mjs';
import { analyzeAssessment, sources, relations } from './amazon-assessment.mjs';
import { parcelHeaders, parcelRows, parcelNote, parcelDescription, parcelWarning } from './amazon-logistics.mjs';
import { postageNote, postageMethod, postageLinks, postageSummary, postageBudget, postageTable, postageDateWarning } from './amazon-postage.mjs';
import { deliveryNote, deliverySummary, deliveryHeaders, deliveryRows } from './amazon-delivery.mjs';
import {
  buyerAssumptions, buyerCaution, buyerHeaders, buyerNote, buyerPerformance, buyerRows, buyerSummary,
  buyerPriceHeaders, buyerPriceRows, buyerPriceSummary, buyerPriceNote
} from './amazon-buyer-value.mjs';
import {
  storageHeaders, storageRows, storageLinks, storageNote, storageMethod, storageSummary, storageBudget, monthHeaders, monthRows
} from './amazon-storage.mjs';
import {
  placementCompare, placementHeaders, placementLinks, placementMethod, placementNote, placementRows, placementSummary
} from './amazon-placement.mjs';
import { cny, sourcingFields, sourcingMessage, sourcingNote } from './amazon-procurement.mjs';
import { availability, placements, sampleNotice, brandSummary, hasSearchPosition } from './amazon-observations.mjs';
import {
  adFields, adPlanNote, adReviewNote, adSummary, adRows, adMetrics, adHeaders, adSources, adPressureNote, adObservedNote, adTrialNotes
} from './amazon-advertising.mjs';
import {
  launchFields, launchNote, launchBasis, launchSaleNote, launchSummary, launchMetrics, launchHeaders, launchRows, launchDetails
} from './amazon-launch.mjs';
import {
  serviceBasis, serviceFields, serviceScope, serviceCosts, serviceSources, serviceMethod, serviceProjection,
  serviceMetrics, serviceSummary, serviceRows
} from './amazon-aftersales.mjs';

// Treat source notes as plain text, even when copied from a listing or Markdown.
// Entity encoding also keeps a literal table separator from adding a column.
export function plain(value, fallback = '待补充') {
  return String(value || fallback).replace(/\s+/gu, ' ').trim()
    .replace(/[&<>|\\`*_[\]!~#$@:]/g, char => '&#' + char.charCodeAt(0) + ';');
}
function link(url) {
  return new URL(url).href.replace(/[()|`<>[\]]/g, char => '%' + char.charCodeAt(0).toString(16));
}
function sourceLinks(row) {
  const references = [];
  if (row.asin) references.push('[' + row.asin + '](https://www.amazon.com/dp/' + row.asin + ')');
  if (row.url) references.push('[依据](' + link(row.url) + ')');
  if (row.parent) references.push('父体 ' + row.parent);
  return references.join(' · ') || '待核实';
}
export function comparisonText({ count, min, max, median, delta, split }) {
  if (split) return '存在多个邮编或采样批次，请分别查看各组结果。没有计算跨组中位价。';
  if (!count) return '没有符合条件的同日可比报价，暂时无法判断站内价格位置。';
  const sample = count === 1 ? '仅 1 条可比报价 ' + money(min) :
    count + ' 条可比报价，区间 ' + money(min) + ' 至 ' + money(max) +
    '，样本中位价 ' + (Number.isInteger(median) ? money(median) : '$' + (median / 100).toFixed(3));
  const relative = delta == null ? '' : delta === 0 ? (count === 1 ? '。计划售价与该报价相当' : '。计划售价与样本中位价相当') :
    '。计划售价比' + (count === 1 ? '该报价' : '样本中位价') + (delta > 0 ? '高 ' : '低 ') + percent(Math.abs(delta));
  return sample + relative + '。该样本无法证明销量或支付意愿。';
}
export function priceBound(model, key) {
  if (model.amounts.landed == null || model.missing.some(field => field !== 'price')) return '待补充';
  return model[key] == null ? '现有费率下不可达' : money(model[key]);
}
export const adBound = base => base?.maxAdRate < 0 ? '零广告仍不达标' : percent(base?.maxAdRate);

function positionLines(lines, rows, searches) {
  const sampled = rows.filter(row => hasSearchPosition(row) || row.brand || row.ratings);
  if (!sampled.length) return;
  lines.push('## 关键词与搜索位置', '', sampleNotice, '');
  if (searches.length) {
    lines.push('| 关键词与页码 | 邮编与批次 | 位置数 | 自然 / 广告 / 不明 | 记录的 ASIN 数 | 品牌出现次数 | 重复记录 / 冲突位置 |',
      '|---|---|---:|---:|---:|---|---:|');
    for (const g of searches) lines.push('| ' + [
      plain(g.keyword) + ' · 第 ' + g.page + ' 页', g.zip + ' · ' + plain(g.round),
      g.slots, [g.organic, g.ad, g.unknown].join(' / '), g.asins, plain(brandSummary(g)), g.duplicates + ' / ' + g.conflicts
    ].join(' | ') + ' |');
    lines.push('');
  }
  lines.push('| 记录 | 子 ASIN | 品牌 | 评分数 | 关键词 | 页码 / 页内序号 | 结果类型 | 位置处理 |',
    '|---:|---|---|---:|---|---:|---|---|');
  for (const row of sampled) lines.push('| ' + [
    rows.indexOf(row) + 1, row.asin || '待核实', plain(row.brand), row.ratings ?? '待核实', plain(row.keyword),
    (row.page || '—') + ' / ' + (row.position || '—'), placements[row.placement || ''],
    hasSearchPosition(row) ? row.searchReason || '已记录' : '未采样'
  ].join(' | ') + ' |');
  lines.push('', '评分数按各页面所示记录，可能由多个变体共享，不等于文字评价数。', '');
}

function advertisingLines(lines, data, model) {
  if (!model) return;
  lines.push('## 广告点击成本与投放复盘', '', adSummary(model), '',
    '| 参数 | 手填值 |', '|---|---:|');
  for (const [key, label] of Object.entries(adFields)) {
    if (data.advertising[key]) lines.push('| ' + label + ' | ' + data.advertising[key] + ' |');
  }
  lines.push('', '按所有订单分摊，计划单均广告费为 ' + money(model.plannedBudget) +
    '，保留目标贡献的单均广告承受额为 ' + money(model.targetBudget) + '。', '');
  if (model.input.conversionRate != null || model.input.expectedCpc != null) {
    lines.push(adPlanNote, '', '| ' + adHeaders.join(' | ') + ' |', '|---|---:|---:|---:|---:|---:|---:|');
    for (const row of adRows(model)) lines.push('| ' + row.join(' | ') + ' |');
    lines.push('', adPressureNote, '');
  }
  if (model.review) {
    lines.push('### 已填期间的本款表现', '', adReviewNote, '',
      '| 指标 | 结果 |', '|---|---:|');
    for (const row of adMetrics(model.review)) lines.push('| ' + row.join(' | ') + ' |');
    lines.push('', adObservedNote, '');
    if (model.review.notes.length) lines.push(...model.review.notes.map(line => '- ' + line), '');
  }
  const notices = adTrialNotes(model);
  if (notices.length) lines.push(...notices.map(note => '- ' + note), '');
  lines.push(Object.entries(adSources).map(([name, url]) => '[' + name + '](' + url + ')').join(' · '), '');
}

function launchLines(lines, model) {
  if (!model) return;
  lines.push('## 首批试单与资金风险', '', launchSummary(model), '', launchNote, '',
    '| 试单参数 | 采用值 |', '|---|---:|');
  for (const [key, label] of Object.entries(launchFields)) {
    const value = model.input[key];
    lines.push('| ' + label + ' | ' + (key === 'quantity' || key === 'minimumUnits' ? value ?? '待补充' : money(value)) + ' |');
  }
  lines.push('| 本轮广告总支出上限 | ' + money(model.spendLimit) + ' |', '', launchBasis, '',
    '| 指标 | 试算 |', '|---|---:|');
  for (const row of launchMetrics(model)) lines.push('| ' + row.join(' | ') + ' |');
  lines.push('', '| ' + launchHeaders.join(' | ') + ' |', '|---|---:|---:|---:|');
  for (const row of launchRows(model)) lines.push('| ' + row.join(' | ') + ' |');
  lines.push('', ...launchDetails(model).map(note => '- ' + note), '', launchSaleNote, '');
}

function serviceLines(lines, model) {
  if (!model) return;
  const { input } = model;
  lines.push('## 售后损耗核对', '', serviceScope, '', serviceCosts, '', '| 本批输入 | 采用值 |', '|---|---:|');
  for (const [key, label] of Object.entries(serviceFields)) {
    const value = key === 'basis' ? serviceBasis[input.basis] || '待确认' :
      key === 'month' ? input.month || '未填写' : key === 'orders' || key === 'affected' ? input[key] ?? '待补充' : money(input[key]);
    lines.push('| ' + label + ' | ' + value + ' |');
  }
  lines.push('', serviceMethod, '', '| 指标 | 结果 |', '|---|---:|');
  for (const row of [...serviceMetrics(model), ...serviceRows(model)]) lines.push('| ' + row.join(' | ') + ' |');
  lines.push('', serviceProjection, '', Object.entries(serviceSources).map(([label, url]) => '[' + label + '](' + url + ')').join(' · '), '');
}

export function assessmentMarkdown(raw) {
  const { data, economics: model, rows, comparison, logistics, postage, delivery, buyer, placement, storage, sourcing, priceGroups, searches, advertising, launch, aftersales } = analyzeAssessment(raw);
  const { base, amounts } = model;
  const lines = [
    '# ' + plain(data.title, '未命名商品') + ' · 亚马逊美国站竞争力试算', '',
    data.asOf + ' · 单件 USD · ' + plain(data.variant, '规格待补充'), '',
    '## 决策摘要', '',
    '- ' + decisionText(model),
    ...(launch ? ['- 首批试单。' + launchSummary(launch)] : []),
    ...(aftersales ? ['- 售后核对。' + serviceSummary(aftersales)] : []),
    '- ' + comparisonText(comparison),
    '- 本表根据手工录入的报价和费用计算。销量、关键词需求、广告竞价及实际退货损失需要另行核实。', '',
    '## 单件经济性', '',
    '| 指标 | 结果 |', '|---|---:|',
    '| 到仓成本上限 | ' + ceilingText(base?.ceiling) + ' |',
    '| 保本售价 | ' + priceBound(model, 'breakEven') + ' |',
    '| 达到目标贡献率的最低售价 | ' + priceBound(model, 'minimumPrice') + ' |',
    '| 估算每件贡献 | ' + money(base?.contribution) + ' |',
    '| 估算贡献率 | ' + percent(base?.margin) + ' |',
    '| 达标时广告费占总销售额上限 | ' + adBound(base) + ' |', '',
    '## 输入与假设', '',
    '| 参数 | 取值 |', '|---|---:|',
    ...Object.entries(fields).map(([k, name]) => '| ' + name + ' | ' + (isRate(k) ? percent : money)(amounts[k]) + ' |'), '',
    plain(data.assumptions, '尚未填写费用来源及待验证事项。'), '',
    '到仓成本包括采购、包装、头程、关税及入仓前分摊。每单固定费包括履约和其他未重复计算的费用。平台佣金取销售额乘费率与最低佣金中的较高者。', '',
    '单件贡献等于售价减去佣金、广告、损耗、到仓成本和每单固定费。广告按总销售额占比计算。目标贡献尚未扣除未列明的经营开支和所得税。', '',
    '到仓成本上限向下取整到美分，最低售价向上取整到美分。贡献与贡献率仅作显示取整，是否达标按未取整的金额判断。', ''
  ];
  if (sourcing) {
    lines.push('## 人民币报价与到仓分摊', '', sourcingMessage(sourcing), '',
      '| 采购参数 | 取值 |', '|---|---:|',
      ...Object.entries(sourcingFields).map(([key, label]) => '| ' + label + ' | ' + (data.sourcing[key] || '待补充') + ' |'),
      '| 基准最高出厂价 | ' + cny(sourcing.factoryLimitCny) + ' |',
      '| 组合压力下最高出厂价 | ' + cny(sourcing.stressedLimitCny) + ' |', '',
      '人民币出厂价除以汇率，加上按可售件数分摊的整批美元支出和其他单件费用，合计向上取到美分。最高出厂价向下取到人民币分。上限为负表示出厂价为零仍不达标。', '',
      sourcingNote, '');
  }
  if (logistics) {
    lines.push('## 单件包装与 FBA 配送费试算', '', parcelDescription(logistics), '');
    if (logistics.quotes.length) {
      lines.push('| ' + parcelHeaders.join(' | ') + ' |', '|---|---|---:|---:|---:|---:|');
      for (const row of parcelRows(logistics)) lines.push('| ' + row.join(' | ') + ' |');
      lines.push('', parcelNote, '');
      const warning = parcelWarning(logistics, amounts.fulfillment);
      if (warning) lines.push('**' + warning + '**', '');
      lines.push('[尺寸分档](https://sellercentral.amazon.com/help/hub/reference/external/GG5KW835AHDJCH8W) · [配送费](https://sellercentral.amazon.com/help/hub/reference/external/GABBX6GZPA8MSZGW) · [包装服务](https://sellercentral.amazon.com/help/hub/reference/external/GFGVB6C7ZF38285W)', '');
    }
  }
  if (buyer) {
    lines.push('## 买家能否收回泵的差价', '', buyerNote, '', buyerAssumptions(buyer), '',
      '| 单次对照 | 本款 | 对照款 |', '|---|---:|---:|');
    for (const row of buyerPerformance(buyer)) lines.push('| ' + row.join(' | ') + ' |');
    lines.push('', buyerSummary(buyer), '');
    if (buyer.rows.length) {
      lines.push('| ' + buyerHeaders.join(' | ') + ' |', '|---|' + '---:|'.repeat(buyerHeaders.length - 1));
      for (const row of buyerRows(buyer)) lines.push('| ' + row.join(' | ') + ' |');
      lines.push('');
    }
    lines.push(buyerCaution, '');
    if (buyerPriceSummary(buyer) || buyer.rows[0]?.feasibility.equalPrice!=null) {
      lines.push('### 买家与卖家的两条价格线', '', buyerPriceNote, '');
      if (buyerPriceSummary(buyer)) lines.push(buyerPriceSummary(buyer), '');
      if (buyer.rows.length) {
        lines.push('| ' + buyerPriceHeaders.join(' | ') + ' |', '|---|' + '---:|'.repeat(buyerPriceHeaders.length - 1));
        for (const row of buyerPriceRows(buyer)) lines.push('| ' + row.join(' | ') + ' |');
        lines.push('');
      }
    }
  }
  if (delivery) {
    lines.push('## 按邮区件数核算自发货', '', deliveryNote, '', deliverySummary(delivery), '');
    if (delivery.rows.length) {
      lines.push('| ' + deliveryHeaders.join(' | ') + ' |', '|---|' + '---:|'.repeat(deliveryHeaders.length - 1));
      for (const row of deliveryRows(delivery)) lines.push('| ' + row.join(' | ') + ' |');
      lines.push('');
    }
  }
  if (postage && !logistics.missing.length) {
    lines.push('## 美国自发货邮费与固定费余量', '', postageNote, '', postageSummary(postage), '');
    if (postage.rows) {
      if (postage.outsidePeriod) lines.push('**' + postageDateWarning + '**', '');
      const grid = postageTable(postage);
      lines.push(postageBudget(postage), '', '| ' + grid.headers.join(' | ') + ' |', '|---|' + '---:|'.repeat(grid.headers.length - 1));
      for (const row of grid.rows) lines.push('| ' + row.join(' | ') + ' |');
      lines.push('', postageMethod, '');
    }
    lines.push(postageLinks, '');
  }
  if (placement) {
    lines.push('## FBA 入库配置费与分仓', '', placementSummary(placement), '');
    if (placement.plans) {
      const columns = placement.input ? placementHeaders.length : 2;
      lines.push(placementNote, '', '| ' + placementHeaders.slice(0, columns).join(' | ') + ' |', '|---|' + '---:|'.repeat(columns - 1));
      for (const row of placementRows(placement)) lines.push('| ' + row.slice(0, columns).join(' | ') + ' |');
      if (placement.input) lines.push('', placementMethod, '', placementCompare);
      lines.push('', placementLinks, '');
    }
  }
  if (storage) {
    lines.push('## FBA 仓储与库龄', '', storageSummary(storage), '');
    if (storage.tiers) {
      lines.push(storageNote, '', '| ' + storageHeaders.join(' | ') + ' |', '|---|---:|---:|---|');
      for (const row of storageRows(storage)) lines.push('| ' + row.join(' | ') + ' |');
      lines.push('');
    }
    if (storage.input) lines.push(storageMethod, '');
    if (storage.plan) {
      lines.push('| ' + monthHeaders.join(' | ') + ' |', '|---|---:|---:|---|---:|');
      for (const row of monthRows(storage.plan)) lines.push('| ' + row.join(' | ') + ' |');
      lines.push('', storageBudget(storage.plan), '');
    }
    lines.push(storageLinks, '');
  }
  if (model.scenarios.length) {
    lines.push('## 压力测试', '', '| 情景 | 售价 | 广告占比 | 固定费 | 到仓成本上限 | 达标余量 |',
      '|---|---:|---:|---:|---:|---:|');
    for (const row of model.scenarios) lines.push('| ' + [
      row.label, money(row.price), percent(row.adRate), money(row.fulfillment), ceilingText(row.ceiling), money(row.gap)
    ].join(' | ') + ' |');
    lines.push('', '达标余量等于到仓成本上限减已填成本。负数表示需降低的金额。', '');
  }
  advertisingLines(lines, data, advertising);
  launchLines(lines, launch);
  serviceLines(lines, aftersales);
  lines.push('## 竞品核价表', '',
    '仅统计分析当日、同规格同单位、普通买家可购的 Amazon.com 税前含运价。按邮编和采样批次分组，组内按子 ASIN 和已填父体去重。父体本身不计价。优惠记录可提供父体关系，同一子体的普通报价相互冲突时暂不采用该组变体。缺少核价依据、购买条件、邮编或批次时保留记录，暂不计入。', '',
    '跟价上限是我方若按该价出售时可承受的到仓成本。表内链接用于核查，页面内容可能变化。', '');
  if (priceGroups.length) {
    for (const group of priceGroups) lines.push('- ' + group.zip + ' · ' + plain(group.round) + '  ' + comparisonText(group.comparison));
    lines.push('');
  }
  if (!rows.length) lines.push('暂无可核查报价。', '');
  else {
    lines.push('| 品牌型号 | 来源与规格 | 日期、邮编、批次与条件 | 价格 | 跟价上限 | 统计处理 | 链接 | 证据或差异 |',
      '|---|---|---|---:|---:|---|---|---|');
    for (const [index, row] of rows.entries()) lines.push('| ' + [
      (index + 1) + '. ' + plain(row.name), sources[row.source] + ' · ' + relations[row.relation],
      [row.observed || '待核实', row.zip, plain(row.round, ''), row.source === 'amazon' || row.availability ? availability[row.availability || ''] : ''].filter(Boolean).join(' · '), money(row.cents),
      ceilingText(row.ceiling) + (row.factoryLimitCny == null ? '' : '，出厂上限 ' + cny(row.factoryLimitCny)),
      row.reason || '纳入', sourceLinks(row), plain(row.evidence)
    ].join(' | ') + ' |');
    lines.push('');
  }
  positionLines(lines, rows, searches);
  lines.push('## 下次核实', '');
  if (!priceGroups.some(group => group.comparison.count)) lines.push('- 在同一邮编和批次下记录普通买家可购的子 ASIN、选中规格、数量、运费及无条件折后价。');
  if (amounts.landed == null) lines.push('- 补充同一配置的单件到仓成本和报价有效期。');
  if (model.missing.length) lines.push('- 补全' + model.missing.map(k => fields[k]).join('、') + '。');
  lines.push('- 用含包装尺寸与重量复核配送费，再用实际广告支出和售后损失更新模型。');
  return lines.join('\n') + '\n';
}
