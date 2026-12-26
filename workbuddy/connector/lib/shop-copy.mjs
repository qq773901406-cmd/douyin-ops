// Publication copy is opt-in by heading. Never use whole reports as captions.
const headings = {
  zh: /^(?:中文|国内|Chinese)(?:版|版本| version)?(?:发布文案|推广文案|社媒文案|文案| copy| caption| captions)?$/i,
  en: /^(?:英文|英语|国外|海外|English|International)(?:版|版本| version)?(?:发布文案|推广文案|社媒文案|文案| copy| caption| captions)?$/i
};
const languageMention = /中文|国内|英文|英语|海外|国外|\b(?:english|chinese|international)\b/i;
const bodyHeading = /^(?:标题|正文|内容|介绍|商品介绍|卖点|话题|话题标签|标签|文案|结尾|title|body|description|copy|caption|hashtags?|tags?|features?)$/i;
const internalLabel = /^(?:内部(?:备注|说明|资料|报价|成本|核算|用|参考|提示|信息|价格?)?|备注|编者注|运营备注|供货商|供应商(?:名称|联系(?:人|方式)|报价)?|货源(?:成本)?|进(?:货)?价|采购(?:价|成本)|毛利(?:率)?|利润(?:率)?|internal(?: notes?| only| use only)?|private notes?|supplier(?: contact| quote)?|wholesale price|unit cost|cost price|profit margin)(?:\s*[:|]|$)/i;
const priceLabel = /^(?:内部(?:成本|价格?|报价)|进(?:货)?价|采购(?:价|成本)|货源成本|毛利率?|利润率?|wholesale price|unit cost|cost price|profit margin)\s*(?:约|为|是|[~≈=])?\s*(?:[¥$€£±+\d-]|USD|RMB|CNY)/i;
const internalSection = /^(?:仅(?:供)?内部|内部(?:备注|说明|资料|报价|成本|核算|用|参考|提示|信息|价格?)|(?:文案|代码|格式)?示例|供应商|供货商|货源|采购(?:清单|记录|建议|成本|报价|价)|(?:运营|销售|内部)?备注|成本核算|不可发布|请勿发布|(?:internal|private|examples?|samples?|supplier|wholesale|notes?|do not publish|not for publication)\b)/i;
const label = raw => raw.normalize('NFKC').replace(/[*_]/g, '').trim()
  .replace(/^[>\s]+/, '').replace(/^(?:\d+[.、)]|[-+•|])\s*/, '').replace(/^\[[x ]?\]\s*/i, '')
  .replace(/\s+/g, ' ').trim();
function internalLine(raw, section = false) {
  const name = label(raw.replace(/^\s*#{1,6}\s*/, '')).replace(/^#{1,6}\s*/, '').replace(/\s+#+$/, '');
  return internalLabel.test(name) || priceLabel.test(name) ||
    /^(?:内部(?:备注|资料|成本|报价)|供应商(?:报价|联系方式)|货源成本|采购(?:成本|价)|internal (?:use only|notes?)|private notes?)\s/i.test(name) ||
    (section && internalSection.test(name));
}

// Keep visible boundaries such as "## Supplier <!-- ... -->". Discard a
// body line containing comments rather than assembling a partial claim.
function stripComments(raw, inside) {
  let visible = '', start = 0;
  while (start < raw.length) {
    const next = raw.indexOf(inside ? '-->' : '<!--', start);
    if (next < 0) {
      if (!inside) visible += raw.slice(start);
      break;
    }
    if (!inside) visible += raw.slice(start, next) + ' ';
    start = next + (inside ? 3 : 4);
    inside = !inside;
  }
  return { visible, inside };
}

// The price sheet and public captions both come from Markdown reports.
// Preserve visible heading boundaries without treating examples as data.
export function* reportLines(lines) {
  let fence = '', comment = false;
  for (const raw of lines) {
    if (fence) {
      const end = raw.trim();
      if (end.startsWith(fence) && [...end].every(ch => ch === fence[0])) fence = '';
      continue;
    }
    const commented = comment || raw.includes('<!--');
    let visible = raw;
    if (commented) {
      const split = stripComments(raw, comment);
      visible = split.visible;
      comment = split.inside;
    }
    const block = visible.match(/^\s*(`{3,}|~{3,})/);
    if (block) {
      fence = block[1];
      comment = false;
      yield { visible: '', commented: true };
    } else yield { visible, commented };
  }
}
function languageOf(raw) {
  const name = label(raw).replace(/\s*[:：]?\s*(?:#+)?$/, '')
    .replace(/([\u4e00-\u9fff])\s+(?=[\u4e00-\u9fff])/g, '$1');
  return Object.keys(headings).find(key => headings[key].test(name));
}

export function readProductCopy(source, limit = 12000) {
  const original = String(source ?? '').replace(/^\uFEFF/, '');
  const clipped = original.length > limit;
  const lines = original.slice(0, limit).split(/\r\n?|\n/);
  if (clipped && !/[\r\n]/.test(original[limit])) lines.pop();
  const parts = { zh: [], en: [] };
  let current = '', depth = 0, body = [];
  let excluded = false, ambiguous = false, blockedDepth = 0;
  const finish = () => {
    const section = body.join('\n').trim();
    if (current && section) parts[current].push(section);
    current = '';
    body = [];
  };
  for (const { visible, commented } of reportLines(lines)) {
    if (commented) excluded = true;
    const heading = visible.match(/^\s*(#{1,6})[ \t]+(.+)$/);
    if (heading) {
      const level = heading[1].length;
      if (blockedDepth && level > blockedDepth) continue;
      blockedDepth = 0;
      const name = heading[2], language = languageOf(name);
      if (!language && current && level > depth && bodyHeading.test(label(name))) continue;
      // Inside a non-public section, a nested language heading labels its
      // own material. Only a sibling or parent can end that exclusion.
      if (internalLine(name, true)) blockedDepth = level;
      if (blockedDepth || (!language && current)) excluded = true;
      if (!language && languageMention.test(name)) ambiguous = true;
      finish();
      if (language && !blockedDepth) { current = language; depth = level; }
    } else if (current && internalLine(visible, /^\s*#{1,6}/.test(visible))) {
      excluded = true;
      blockedDepth = depth;
      finish();
    } else if (current && !commented) {
      body.push(visible);
    }
  }
  // A clipped section may be missing a qualification or part of the price.
  if (!clipped) finish();
  const captionZh = parts.zh.join('\n\n'), captionEn = parts.en.join('\n\n');
  const warnings = [];
  if (clipped) warnings.push('发布文案超过 ' + limit + ' 字，未带入末尾未完整读到的段落，请核对原件。');
  if (ambiguous || (original.trim() && !captionZh && !captionEn)) {
    warnings.push('部分文案语言或正文不明确，请分用「## 中文」和「## English」标题并核实草稿。');
  }
  if (excluded) warnings.push('文案已跳过其他章节、内部备注或示例，请对照原报告核实。');
  return { captionZh, captionEn, warnings };
}

// Older imports stored language headings, extra sections and sometimes
// internal notes in caption fields. Only reinterpret an exact old extraction.
function previousCopy(original, key) {
  const sections = original.split(/(?=^#{1,4}\s)/m);
  let language = '';
  return sections.filter(section => {
    const heading = section.split('\n', 1)[0];
    if (/^#{1,4}\s.*(?:英文|English|国外|海外|International)/i.test(heading)) language = 'captionEn';
    else if (/^#{1,4}\s.*(?:中文|国内|Chinese)/i.test(heading)) language = 'captionZh';
    return language === key;
  }).join('\n').trim().slice(0, 12000);
}
export function productCaption(product, english = false) {
  const key = english ? 'captionEn' : 'captionZh';
  const stored = product?.[key] || '';
  const original = product?.documents?.copy;
  if (typeof stored !== 'string' || !stored.trim()) return '';
  if (typeof original === 'string' && original.length <= 12000 && /^#{1,4}\s/.test(stored) &&
      previousCopy(original, key) === stored) {
    return readProductCopy(original)[key];
  }
  return stored;
}

export function productVideoText(product, title) {
  const explicit = productCaption(product) || product.caption;
  if (explicit) return explicit;
  // A hook guessed from a quotation in research notes is not approved copy.
  const fromReport = String(product.documents?.analysis || '').match(/[“"]([^”"\n]{8,100})[”"]/);
  if (product.hook && product.hook !== fromReport?.[1]?.trim()) return product.hook;
  return title + '。商品图片展示，具体规格请查看商品资料。';
}

export function productCopyWarning(caption) {
  if (typeof caption !== 'string' || !caption) return '';
  return caption.split(/\r\n?|\n/).some(line => internalLine(line, /^\s*#{1,6}/.test(line)))
    ? '文案可能包含内部信息，请检查备注、供应商和成本后再使用。' : '';
}
