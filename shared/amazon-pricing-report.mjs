import { parseCheckedJson } from './amazon-assessment.mjs';
import { hundredths, money, evaluateEconomics, ceilingText, percent } from './amazon-economics.mjs';

export const maxPricingBytes = 4 * 1024 * 1024;
export const pricingBatchSize = 20;
const marketplaceId = 'ATVPDKIKX0DER';
const validId = id => typeof id === 'string' && /^[A-Z0-9]{10}$/.test(id);
const unknown = '待核';
const refs = new Map([['CompetitivePriceThreshold', '竞争价格阈值'], ['CompetitivePrice', '竞争价格'], ['WasPrice', '历史参考价']]);
const membership = new Map([['PRIME', 'Prime'], ['NON_PRIME', '非 Prime'], ['DEFAULT', '默认分组']]);
const primeRegions = new Map([['NATIONAL','全站'], ['REGIONAL','部分地区'], ['NONE','无']]);
const links = {
  '亚马逊报价接口模型': 'https://github.com/amzn/selling-partner-api-models/blob/main/models/product-pricing-api-model/productPricing_2022-05-01.json',
  '推荐报价说明': 'https://sell.amazon.com/blog/buy-box-featured-offer'
};

// Only the public product IDs leave the assessment. No credentials, file paths,
// commercial terms or seller details belong in a request body.
export function pricingRequest({ known }, batch) {
  const ids = [...known.keys()];
  if (!ids.length || !ids.every(validId)) throw new Error('请提供含有效子 ASIN 的对照测算。');
  const batches = Math.ceil(ids.length / pricingBatchSize);
  if (batches > 1 && batch === undefined) throw new Error('每批最多 20 个编号，请用 --batch=N 指定第 1 至 ' + batches + ' 批。');
  if (batch === undefined) batch = 1;
  if (!Number.isSafeInteger(batch) || batch < 1 || batch > batches) throw new Error('报价请求的批次超出范围。');
  const requests = ids.slice((batch - 1) * pricingBatchSize, batch * pricingBatchSize).map(asin => ({
    asin, marketplaceId, includedData: ['featuredBuyingOptions','referencePrices','lowestPricedOffers','similarItems'],
    lowestPricedOffersInputs: [{ itemCondition: 'New', offerType: 'Consumer' }],
    uri: '/products/pricing/2022-05-01/items/competitiveSummary', method: 'GET'
  }));
  return JSON.stringify({ requests }, null, 2) + '\n';
}

export function decodePricingFile(bytes) {
  if (!bytes?.byteLength || bytes.byteLength > maxPricingBytes) throw new Error('请选择 4 MB 以内的非空报价 JSON。');
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { throw new Error('无法读取报价文件，请使用 UTF-8 编码。'); }
}

function object(v, name) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error(name + '缺少有效对象。');
  return v;
}
function list(v, name, max = 20) {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.length > max) throw new Error(name + '应为最多 ' + max + ' 条的数组。');
  return v;
}
function usd(v, name, positive = false) {
  if (v?.currencyCode !== 'USD' || typeof v.amount !== 'number') throw new Error(name + '需要 USD 币种和数字金额。');
  return hundredths(v.amount, name, { positive });
}
function customerGroup(row) {
  if (!membership.has(row?.customerMembership)) throw new Error('请确认买家分组类型。');
  const detail = object(row.segmentDetails, '买家分组信息');
  const p = detail.glanceViewWeightPercentage;
  if (p !== undefined && (!Number.isFinite(p) || p < 0 || p > 100)) throw new Error('分组浏览占比应在 0 到 100 之间。');
  const zip = detail.sampleLocation?.postalCode;
  if (zip?.countryCode !== undefined && zip.countryCode !== 'US') throw new Error('代表地点必须位于美国。');
  if (zip?.value !== undefined && (typeof zip.value !== 'string' || !/^\d{5}(?:-\d{4})?$/.test(zip.value))) {
    throw new Error('代表地点的邮编格式有误。');
  }
  return { group: membership.get(row.customerMembership), zip: zip?.value?.slice(0, 5) ?? null, weight: p ?? null };
}

function priceRow(row, featured) {
  if (!['AFN','MFN'].includes(row.fulfillmentType)) throw new Error('请选择带 AFN 或 MFN 履约方式的报价。');
  const price = usd(row.listingPrice, '商品价格', true);
  const shipping = list(row.shippingOptions, '运费选项').filter(o => o?.shippingOptionType === 'DEFAULT');
  // Unreported shipping is unknown. Do not pick the cheapest of several options.
  const amounts = new Set(shipping.map(o => o.price == null ? null : usd(o.price, '默认运费')));
  const freight = amounts.size === 1 ? [...amounts][0] : null;
  const extras = [];
  if (list(row.promotions, '促销', 100).length) extras.push('促销');
  if (row.points != null) extras.push('积分');
  if (amounts.size > 1) extras.push('运费冲突');
  const groups = featured ? list(row.featuredOfferSegments, '推荐报价分组', 200).map(customerGroup) : [];
  return {
    price, freight, total: freight == null ? null : price + freight,
    fulfillment: row.fulfillmentType, prime: primeRegions.get(row.primeDetails?.eligibility) ?? unknown,
    extras, groups
  };
}

function readItem(body) {
  const featured = [], low = [], reference = [], similar = new Set();
  let excluded = 0, unknownReferences = 0;
  function collect(rows, target, include) {
    for (const offer of rows) {
      object(offer, '报价');
      // The API example omits condition on some offers. Trust an explicit New
      // group only if every supplied condition agrees with it.
      if (!include || (offer.condition !== undefined && offer.condition !== 'New') ||
          (offer.subCondition !== undefined && offer.subCondition !== 'New')) {
        excluded++;
        continue;
      }
      target.push(priceRow(offer, target === featured));
    }
  }
  for (const group of list(body.featuredBuyingOptions, '推荐报价组')) {
    object(group, '推荐报价组');
    collect(list(group.segmentedFeaturedOffers, '推荐报价', 100), featured, group.buyingOptionType === 'New');
  }
  for (const group of list(body.lowestPricedOffers, '低价报价组', 5)) {
    const filter = object(group?.lowestPricedOffersInput, '低价报价筛选条件');
    collect(list(group.offers, '低价报价'), low, filter.itemCondition === 'New' && filter.offerType === 'Consumer');
  }
  for (const entry of list(body.referencePrices, '参考价格')) {
    if (refs.has(entry?.name)) reference.push({ name: entry.name, price: usd(entry.price, '参考价格') });
    else unknownReferences++;
  }
  for (const group of list(body.similarItems, '相似商品组')) {
    for (const entry of list(object(group, '相似商品组').items, '相似商品')) {
      if (!validId(entry?.asin)) throw new Error('相似商品的 ASIN 格式有误。');
      if (entry.asin !== body.asin) similar.add(entry.asin);
    }
  }
  return { featured, low, reference, similar: [...similar], excluded, unknownReferences };
}

export function parsePricingReport(json, { known = new Map(), titles = [], budgets } = {}) {
  if (typeof json !== 'string' || json.length > maxPricingBytes || new TextEncoder().encode(json).length > maxPricingBytes) {
    throw new Error('请选择 4 MB 以内的报价 JSON。');
  }
  // Nested promotion requirements in the official example go beyond the
  // assessment template's depth. Do not loosen the limit on assessment files.
  const raw = parseCheckedJson(json, { maxObjectDepth: 12 });
  const responses = list(raw?.responses, '报价响应', pricingBatchSize);
  if (!responses.length) throw new Error('请打开 getCompetitiveSummary 响应 JSON，需要 1 到 20 条 responses 记录。');
  const items = [], related = new Map(), seen = new Set();
  for (const [i, row] of responses.entries()) {
    try {
      const status = row?.status?.statusCode;
      if (!Number.isInteger(status) || status < 100 || status > 599) throw new Error('缺少有效的 HTTP 状态码。');
      const body = row.body;
      const asin = validId(body?.asin) ? body.asin : '';
      const matching = known.get(asin) || [];
      if (status !== 200 || (body?.errors !== undefined && (!Array.isArray(body.errors) || body.errors.length))) {
        items.push({ asin, matching, status, ok: false });
        continue;
      }
      if (body?.marketplaceId !== marketplaceId) throw new Error('只接受美国站的报价响应。');
      if (!asin || seen.has(asin)) throw new Error('成功响应中的 ASIN 无效或重复，请按批次核对。');
      const data = readItem(body);
      seen.add(asin);
      items.push({ asin, matching, status, ok: true, ...data });
      for (const id of data.similar) {
        if (!related.has(id)) related.set(id, { asin: id, matching: known.get(id) || [], sources: [] });
        related.get(id).sources.push(asin);
      }
    } catch (error) { throw new Error('第 ' + (i + 1) + ' 条报价响应有误。' + error.message); }
  }
  const ids = [...new Set([...seen, ...related.keys()])];
  const additional = known.size ? ids.filter(id => !known.has(id)) : [];
  const covered = [...seen].filter(id => known.has(id)).length;
  const limits = pricingLimits(items, budgets);
  return { type: 'pricing', items, knownSize: known.size, covered, titles, similar: [...related.values()], ids, additional, limits };
}

// Only model observable price endpoints for each source, not an average across
// duplicated offers or groups. No actual purchase price is used or copied out.
function pricingLimits(items, budgets) {
  const rows = [], terms = new Map();
  if (budgets) for (const item of items) {
    if (!item.ok || !item.matching.length) continue;
    for (const [source, offers] of [['推荐', item.featured], ['低价', item.low]]) {
      const prices = offers.map(o => o.total).filter(p => p != null);
      if (!prices.length) continue;
      const endpoints = [...new Set([Math.min(...prices), Math.max(...prices)])];
      for (const code of item.matching) {
        const budget = budgets.get(code);
        if (!budget) continue;
        for (const [i, total] of endpoints.entries()) {
          const label = source + (endpoints.length > 1 ? i === 0 ? '下端' : '上端' : '') +
            (prices.length !== offers.length ? '（部分）' : '');
          const model = evaluateEconomics({ ...budget, price: total <= 10_000_000_000 ? (total / 100).toFixed(2) : '' });
          const { fulfillment, referralRate, minimumFee, adRate, lossRate, targetRate } = model.amounts;
          if (!terms.has(code)) terms.set(code, [code, money(fulfillment), percent(referralRate),
            money(minimumFee), percent(adRate), percent(lossRate), percent(targetRate)]);
          const stress = model.scenarios.find(s => s.label === '三项同时发生');
          rows.push([item.asin, code, label, money(total), ceilingText(model.base?.ceiling), ceilingText(stress?.ceiling)]);
        }
      }
    }
  }
  return { rows, terms: [...terms.values()] };
}

const display = n => n == null ? unknown : money(n);
const targets = row => row.matching.join('、') || '—';
const qualified = item => item.ok && [...item.featured, ...item.low].some(o => o.total != null);
function totals(rows) {
  if (!rows.length) return '未返回';
  const values = rows.map(r => r.total).filter(n => n != null);
  if (!values.length) return '运费待核';
  const low = Math.min(...values), high = Math.max(...values);
  const range = low === high ? display(low) : display(low) + ' 至 ' + display(high);
  return range + (values.length < rows.length ? '（部分）' : '');
}

export function pricingView(model) {
  const { items, similar, covered, knownSize, titles, additional } = model;
  const ok = items.filter(t => t.ok);
  const skipped = ok.reduce((sum, t) => sum + t.excluded, 0);
  const unknownRefs = ok.reduce((sum, t) => sum + t.unknownReferences, 0);
  const offers = [], groups = [], refsTable = [];
  const metrics = [
    ['响应成功', ok.length + ' / ' + items.length],
    ['已知含运价', ok.filter(qualified).length + ' 个编号'],
    ['命中候选', knownSize ? covered + ' / ' + knownSize : '未对照'],
    ['清单外编号', knownSize ? additional.length + ' 个' : '未对照']
  ];
  const notes = [
    '此次读取美国站 getCompetitiveSummary 响应。请在内部留存抓取时间、商品变体和配送地点。文件没有统一报价日期，不自动套用今天的日期。',
    '仅整理新品推荐报价及面向消费者的新品低价列表。商品价加明确的默认运费得到税前小计，未扣促销或积分。空运费不按免运计算。已排除 ' + skipped + ' 条非目标报价。',
    '同一报价可能在两个列表出现。代表邮编和会员分组影响买家所见价格。这里不计算卖家数、销量或市场中位价，也不回填竞品采样。'
  ];
  if (ok.length !== items.length) notes.push('失败项保留响应顺序和状态码。应在授权端核对原因，不能据此判断商品已下架或无人销售。');
  if (unknownRefs) notes.push('另有 ' + unknownRefs + ' 条未识别的参考价类型未展示。');
  if (knownSize) notes.push('命中候选仅指响应成功且编号与原清单相符。原清单可以跨批次，未命中项不视为请求失败。');
  const overview = items.map((item, i) => {
    const base = [String(i + 1), item.asin || unknown, targets(item)];
    if (!item.ok) return [...base, '失败 ' + item.status + (item.status === 200 ? '（含错误）' : ''), '—', '—', '—'];
    for (const [label, bucket] of [['推荐', item.featured], ['低价', item.low]]) {
      for (const [n, o] of bucket.entries()) {
        const code = label + (n + 1);
        offers.push([item.asin, code, o.fulfillment, o.prime, display(o.price), display(o.freight), display(o.total), o.extras.join('、') || '—']);
        for (const segment of o.groups) {
          groups.push([item.asin, code, segment.group, segment.zip ?? unknown,
            segment.weight == null ? unknown : String(segment.weight) + '%', display(o.total)]);
        }
      }
    }
    for (const ref of item.reference) refsTable.push([item.asin, refs.get(ref.name), ref.name, display(ref.price)]);
    return [...base, '成功', totals(item.featured), totals(item.low), String(item.similar.length)];
  });
  const sections = [{
    title: '逐项核价', note: '按响应顺序列出每组可算出的税前含运价区间。部分表示另有报价缺运费。未返回可能与请求字段有关。',
    headers: ['序号','子 ASIN','对照测算','响应','新品推荐','新品低价列表','相似编号数'], rows: overview, asinColumn: 1
  }];
  if (offers.length) sections.push({
    title: '报价明细', note: '报价序号仅用于本次分组对照。AFN 由亚马逊履约，MFN 由卖家履约。Prime 范围描述配送资格，具体时效以收货地为准。',
    headers: ['子 ASIN','报价','履约','Prime 范围','商品价','默认运费','税前小计','待核事项'], rows: offers, asinColumn: 0
  });
  if (groups.length) sections.push({
    title: '推荐报价对应的买家分组', note: '浏览占比来自该 ASIN 各组的浏览分布。代表地点仅显示邮编前五位，不代表全国统一价格。不能用浏览占比估算销量或成交份额。',
    headers: ['子 ASIN','报价','买家组','代表邮编','浏览占比','税前小计'], rows: groups, asinColumn: 0
  });
  if (model.limits.rows.length) {
    notes.push('以下跟价试算含内部费用假设。对外询价时请使用不含成本及利润信息的独立询价单。');
    sections.push({
      title: '假设跟价后的到仓成本上限',
      note: '按每组可算含运价的两端试算。假设我方按该税前总额成交，履约费用沿用对应测算。压力情景为售价降 10%、广告占比加 5 个百分点、固定费加 5 美元。未扣优惠，未核规格，不构成建议售价。',
      headers: ['子 ASIN','测算','价格来源','假设跟价','到仓上限','压力上限'], rows: model.limits.rows, asinColumn: 0
    }, {
      title: '跟价试算所用假设',
      note: '每项使用相应测算的内部费用，仅用于假设单台销售。缺费率、金额超出测算范围或压力条件无法计算时保留待补充。实际采购价不参与本表。',
      headers: ['测算','每单固定费','佣金率','最低佣金','广告占比','售后损耗率','目标贡献率'], rows: model.limits.terms
    });
  }
  if (refsTable.length) sections.push({
    title: '亚马逊参考价格', note: '参考价单列。它无法证明买家能按此价格结账，也不能保证按此定价就会获得推荐报价。',
    headers: ['子 ASIN','参考类型','接口字段值','参考金额'], rows: refsTable, asinColumn: 0
  });
  if (similar.length) sections.push({
    title: '相似商品待核', note: '按编号去重。相似关系不保证同规格。请打开商品页核对型号、材质、接口、包装数量及用途。',
    headers: ['待核 ASIN','对照测算','来自 ASIN'], rows: similar.map(row => [row.asin, targets(row), row.sources.join('、')]), asinColumn: 0
  });
  if (titles.length) sections.push({
    title: '参与对照的测算', note: '编号可对应多份测算。报价响应与原始测算独立保存。', headers: ['编号','名称','目标规格','子 ASIN 数'], rows: titles
  });
  return { title: '美国站推荐报价与竞价核验', metrics, notes, sections, links };
}
