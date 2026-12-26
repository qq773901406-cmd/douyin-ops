import { parseDelimited } from './delimited-text.mjs';
import { analyzeAssessment, normalizeAssessment, maxBytes, maxOffers, sources, relations, emptyOffer, parseAsin } from './amazon-assessment.mjs';
import { availability, placements, observationLabels } from './amazon-observations.mjs';

export const offerColumns = Object.freeze({
  name: '品牌与型号', asin: '子ASIN', parent: '父ASIN', source: '证据来源', relation: '可比程度',
  observed: '核价日期', price: '税前含运价USD', ...observationLabels, url: '证据链接', evidence: '规格与证据'
});
export const offerHeader = Object.values(offerColumns).join('\t');

// One link per child, including historical and third-party leads. A logged
// observation can be unavailable or conditional, and need not qualify for
// the price sample. Only analyzeAssessment decides which prices qualify.
export function recheckEntries({ offers, asOf }) {
  const entries = new Map();
  for (const [index, row] of offers.entries()) {
    const asin = parseAsin(row.asin);
    if (!asin) continue;
    if (!entries.has(asin)) entries.set(asin, {
      asin, url: 'https://www.amazon.com/dp/' + asin, name: '', original: index, logged: 0, pending: null
    });
    const item = entries.get(asin);
    item.name ||= row.name;
    if (row.source !== 'amazon' || (row.observed && row.observed !== asOf)) continue;
    const documented = row.observed && row.name && row.zip && row.round && row.evidence &&
      row.availability && (row.price || row.availability === 'unavailable');
    if (documented) item.logged++;
    else if (row.observed || (!row.price && !row.evidence)) item.pending = index;
  }
  return [...entries.values()];
}

export function recheckDraft({ asin, name }) {
  const id = parseAsin(asin);
  if (!id) throw new Error('请先填写子 ASIN。');
  return { ...emptyOffer(), asin: id, name: name || '' };
}

export function recheckTable(raw) {
  return recheckIdsTable(recheckEntries(normalizeAssessment(raw)).map(row => row.asin));
}

export function recheckIdsTable(ids, batch) {
  const children = [...new Set(ids.map(parseAsin).filter(Boolean))];
  if (!children.length) throw new Error('没有可复核的子 ASIN。请先填写编号或美国站商品链接。');
  const batches = Math.ceil(children.length / maxOffers);
  if (batch !== undefined && (!Number.isSafeInteger(batch) || batch < 1 || batch > batches)) {
    throw new Error('本次共 ' + children.length + ' 个编号，请选第 1 至 ' + batches + ' 批，每批最多 ' + maxOffers + ' 个。');
  }
  const selected = batch === undefined ? children : children.slice((batch - 1) * maxOffers, batch * maxOffers);
  // Use canonical URLs so Excel cannot strip a leading zero or interpret
  // a numeric identifier as scientific notation. Omit all free text.
  const rows = selected.map(asin => {
    const values = { asin: 'https://www.amazon.com/dp/' + asin, source: '站内', relation: '相邻' };
    return Object.keys(offerColumns).map(key => values[key] || '').join('\t');
  });
  return [offerHeader, ...rows, ''].join('\r\n');
}

const aliases = {
  name: ['型号', '商品名称'], asin: ['ASIN', '子体ASIN'], parent: ['父体ASIN'], source: ['来源'],
  relation: ['规格关系'], price: ['报价USD', '价格USD'], zip: ['邮编'], round: ['批次'],
  placement: ['广告标记'], brand: ['品牌名'], ratings: ['ratings count'], url: ['链接'], evidence: ['依据']
};
const normalized = value => value.normalize('NFKC').trim().toLowerCase().replace(/\s+/gu, '');
const choices = {
  source: [sources, { 'amazon.com': 'amazon', '站内': 'amazon', '历史快照': 'archive', '官网': 'brand', '零售': 'retail' }],
  relation: [relations, { '同规格': 'direct', '相邻': 'adjacent', '参考': 'reference' }],
  availability: [availability, { '可购': 'regular', '有条件': 'conditional', '缺货': 'unavailable', '未知': '' }],
  placement: [placements, { '自然': 'organic', '广告': 'ad', '未知': '', sponsored: 'ad' }]
};

function keysFor(header) {
  const index = new Map();
  for (const [key, label] of Object.entries(offerColumns)) {
    for (const name of [key, label, ...(aliases[key] || [])]) index.set(normalized(name), key);
  }
  const used = new Set();
  const keys = header.map((name, i) => {
    const key = index.get(normalized(name));
    if (!key) throw new Error('第 ' + (i + 1) + ' 列表头无法识别，请按模板填写。');
    if (used.has(key)) throw new Error('表头重复或同义。请只保留一列「' + offerColumns[key] + '」。');
    used.add(key);
    return key;
  });
  for (const key of ['source', 'relation']) if (!used.has(key)) {
    throw new Error('缺少「' + offerColumns[key] + '」列，不能自动假设出处或规格一致。');
  }
  if (!['name', 'asin', 'url'].some(key => used.has(key))) throw new Error('请至少提供型号、ASIN 或证据链接列。');
  return keys;
}

function readValue(key, value) {
  if (Object.hasOwn(choices, key)) {
    const [labels, synonyms] = choices[key];
    const code = normalized(value);
    if (Object.hasOwn(synonyms, code)) return synonyms[code];
    if (Object.hasOwn(labels, code)) return code;
    const entry = Object.entries(labels).find(([, label]) => normalized(label) === code);
    if (!entry) throw new Error('无法识别「' + offerColumns[key] + '」，请用' + Object.values(labels).join('、') + '。');
    return entry[0];
  }
  if (key === 'price' && value) {
    // Strict US currency format. Never strip an unknown currency or parse a
    // range, formula, comma decimal or two adjacent dollar amounts as one.
    const price = value.replace(/^(?:USD\s*|\$\s*)/i, '');
    if (!/^(?:(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,2})?|\.\d{1,2})$/.test(price)) {
      throw new Error('税前含运价请填单一美元金额，最多两位小数。');
    }
    return price.replaceAll(',', '');
  }
  if (key === 'ratings' && /^\d{1,3}(?:,\d{3})+$/.test(value)) return value.replaceAll(',', '');
  return value;
}

export function previewOfferTable(raw, text) {
  if (typeof text !== 'string' || text.length > maxBytes || new TextEncoder().encode(text).length > maxBytes) {
    throw new Error('请提供 512 KB 以内的报价表。');
  }
  const current = normalizeAssessment(raw);
  const { header, records } = parseDelimited(text, { maxRows: maxOffers, maxColumns: 32, noun: '报价', inchMarks: true });
  const keys = keysFor(header);
  const incoming = [], lines = [];
  for (const { fields, line } of records) {
    if (fields.every(value => !value)) continue;
    if (fields.length !== keys.length) throw new Error('表格第 ' + line + ' 行列数与表头不一致，请检查分隔符与引号。');
    try {
      const offer = emptyOffer();
      keys.forEach((key, i) => { offer[key] = readValue(key, fields[i]); });
      if (!offer.name && !offer.asin && !offer.url) throw new Error('请填写型号、子 ASIN 或证据链接。');
      incoming.push(offer);
      lines.push(line);
    } catch (error) { throw new Error('表格第 ' + line + ' 行有误。' + error.message); }
  }
  if (!incoming.length) throw new Error('没有可添加的报价。');
  const offset = current.offers.length;
  if (offset + incoming.length > maxOffers) {
    throw new Error('已有 ' + offset + ' 条，新表有 ' + incoming.length + ' 条，合计超过 ' + maxOffers + ' 条。请按型号或日期拆分。');
  }
  try {
    const analysis = analyzeAssessment({ ...current, offers: [...current.offers, ...incoming] });
    return { analysis, offset, lines, additions: analysis.data.offers.slice(offset) };
  } catch (error) {
    const line = lines[error.offerIndex - offset];
    if (line != null) throw new Error('表格第 ' + line + ' 行有误。' + error.message.replace(/^第 \d+ 条报价有误。/, ''));
    throw error;
  }
}
