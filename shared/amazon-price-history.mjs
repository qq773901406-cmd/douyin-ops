import { marketObservations } from './amazon-assessment.mjs';
import { money, percent } from './amazon-economics.mjs';

// Compare the same purchasable child on successive dates, never two group
// medians. A parent can represent multiple equally priced children per date.
function unavailableStatus(items) {
  const state = new Set(items.map(item => item.availability).filter(Boolean));
  if (state.has('unavailable')) return state.size > 1 ? '购买状态冲突' : '不可购';
  if (items.some(item => item.availability === 'regular' && item.relation === 'direct')) return '普通价待核';
  if (state.has('conditional') && !state.has('regular')) return '仅见受限优惠';
  if (items.every(item => item.relation !== 'direct')) return '非同规格报价';
  return '购买条件待核';
}

function snapshot(sample, key) {
  // An import can split a single round across files. Recompute both position
  // and price conflicts, without inheriting any of the model-specific costs.
  const { rows, searches, priceGroups } = marketObservations(sample);
  const seen = new Map(), quotes = new Map();
  for (const row of rows) {
    if (!row.asin) continue;
    if (!seen.has(row.asin)) seen.set(row.asin, []);
    seen.get(row.asin).push(row);
    if (row.priceFamily) quotes.set(row.asin, { family: row.priceFamily, cents: row.cents });
  }
  const other = new Map();
  for (const [asin, items] of seen) if (!quotes.has(asin)) other.set(asin, unavailableStatus(items));
  return {
    key, date: sample.asOf, zip: sample.zip, round: sample.round, ids: [...sample.ids],
    count: priceGroups[0]?.comparison.count ?? 0, slots: searches.reduce((n, s) => n + s.slots, 0),
    positionConflicts: searches.reduce((n, s) => n + s.conflicts, 0), quotes, other
  };
}

function pair(previous, next) {
  const asins = new Set([...previous.quotes.keys(), ...next.quotes.keys()]);
  const changes = [], families = new Set();
  let up = 0, flat = 0, down = 0;
  for (const asin of [...asins].sort()) {
    const before = previous.quotes.get(asin), after = next.quotes.get(asin);
    const item = {
      asin, from: before?.cents ?? null, to: after?.cents ?? null,
      difference: null, rate: null, status: '', counted: false
    };
    if (!before) item.status = previous.other.get(asin) ? '上次' + previous.other.get(asin) : '仅后次记录';
    else if (!after) item.status = next.other.get(asin) ? '本次' + next.other.get(asin) : '仅前次记录';
    else if (before.family !== after.family) item.status = '父体信息变化';
    else if (families.has(before.family)) item.status = '同父体另有代表';
    else {
      families.add(before.family);
      item.counted = true;
      item.status = before.family === asin ? '同子体，父体未填' : '同子体同父体';
      item.difference = after.cents - before.cents;
      item.rate = Math.sign(item.difference) * Math.round(Math.abs(item.difference) * 10_000 / before.cents);
      if (item.difference > 0) up++;
      else if (item.difference < 0) down++;
      else flat++;
    }
    changes.push(item);
  }
  return {
    from: previous.key, to: next.key, matched: families.size, up, flat, down,
    beforeOnly: previous.count - families.size, afterOnly: next.count - families.size, changes
  };
}

export function priceHistory(entries) {
  const groups = new Map(), byProduct = new Map();
  for (const { data, id } of entries) {
    const { title, variant, asOf } = data;
    if (!title || !variant) continue;
    const product = JSON.stringify([title, variant]);
    if (!byProduct.has(product)) byProduct.set(product, new Set());
    byProduct.get(product).add(asOf);
    for (const offer of data.offers) {
      const { zip, round, asin, parent } = offer;
      if (offer.source !== 'amazon' || offer.observed !== asOf || !zip || !round || (!asin && !parent)) continue;
      const scope = JSON.stringify([product, zip, round]);
      if (!groups.has(scope)) groups.set(scope, new Map());
      const dates = groups.get(scope);
      if (!dates.has(asOf)) dates.set(asOf, { zip, round, asOf, variant, ids: new Set(), offers: [] });
      const group = dates.get(asOf);
      group.offers.push(offer);
      group.ids.add(id);
    }
  }

  const rounds = [], pairs = [];
  for (const dates of groups.values()) {
    // A single unsplit date already has a summary in its own assessment.
    if (dates.size === 1 && dates.values().next().value.ids.size < 2) continue;
    let previous = null;
    for (const date of [...dates.keys()].sort()) {
      const current = snapshot(dates.get(date), 'R' + (rounds.length + 1));
      if (previous) pairs.push(pair(previous, current));
      const { quotes, other, ...summary } = current;
      rounds.push({ ...summary, eligible: quotes.size, excluded: other.size });
      previous = current;
    }
  }
  const differentDates = [...byProduct.values()].some(dates => dates.size > 1);
  return { rounds, pairs, differentDates };
}

function signedChange(row) {
  if (!row.counted) return '—';
  if (!row.difference) return '$0.00 / 0.00%';
  const sign = row.difference > 0 ? '+' : '−';
  const rate = row.rate ? sign + percent(Math.abs(row.rate)) : '变幅不足 0.01%';
  return sign + money(Math.abs(row.difference)) + ' / ' + rate;
}

export function appendPriceHistory(history, section) {
  if (!history?.rounds.length) return;
  section('按采样条件复核报价',
    '同名、同规格、同邮编和同批次的当日站内记录按日期整理。同一天拆在多份文件中的记录重新核对冲突并去重。只合并采样记录，各份成本、试单预算和目标售价保持独立。位置数不等于商品数。',
    ['轮次', '文件编号', '日期', '邮编与批次', '有效位置 / 冲突', '有效 / 其余子体', '独立可比价'],
    history.rounds.map(r => [r.key, r.ids.join('、'), r.date, r.zip + ' · ' + r.round,
      r.slots + ' / ' + r.positionConflicts, r.eligible + ' / ' + r.excluded, r.count + ' 条']), [3]);
  section('相同商品跨日核价',
    '按同一采样条件下相邻两次有记录的日期匹配。只有两次均有普通可购价的同一子 ASIN 才比较。已填父体需一致，且每个父体最多计一次。两次都未填父体时只按子体去重。未配对数按各轮独立可比价计算，不代表新增或下架数量。',
    ['前次 → 后次', '已配对', '涨价', '持平', '降价', '前次未配对', '后次未配对'],
    history.pairs.map(p => [p.from + ' → ' + p.to, p.matched, p.up, p.flat, p.down, p.beforeOnly, p.afterOnly].map(String)));
  section('逐个子 ASIN 的价格变化',
    '价差为后次减前次，百分比相对前次的美元含运价。每个父体从两次都核实的子体中按 ASIN 顺序取一个代表。同一父体换了子体、只在一轮出现或购买条件不明时不计算涨跌。缺少报价不等于零元，未再次记录不等于缺货。样本不能说明全站价格趋势或销量。',
    ['前次 → 后次', '子 ASIN', '前次价', '后次价', '价差 / 变幅', '处理'],
    history.pairs.flatMap(p => p.changes.map(c => [
      p.from + ' → ' + p.to, c.asin, c.from == null ? '—' : money(c.from),
      c.to == null ? '—' : money(c.to), signedChange(c), c.status
    ])));
}
