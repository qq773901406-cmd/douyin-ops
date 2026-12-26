import test from 'node:test';
import assert from 'node:assert/strict';
import { readProductCopy, productCaption, productCopyWarning, productVideoText } from '../workbuddy/connector/lib/shop-copy.mjs';
import { inspectProductReports } from '../workbuddy/connector/lib/shop-products.mjs';

test('明确语言标题内提取正文，支持编号、常见章节和不同换行符，保留话题标签', () => {
  const content = ['# 发布文案', '## 1. **中文文案**', '### 正文', '带上杯子。', '### 话题标签', '#旅行杯 #随手拍',
    '## 2. English Copy', '### Features', 'Bring a cup.', '## 国内', '看看杯盖。'];
  for (const newline of ['\r\n', '\n', '\r']) {
    const parsed = readProductCopy('\uFEFF' + content.join(newline));
    assert.equal(parsed.captionZh, '带上杯子。\n#旅行杯 #随手拍\n\n看看杯盖。');
    assert.equal(parsed.captionEn, 'Bring a cup.');
    assert.deepEqual(parsed.warnings, []);
  }
  for (const heading of ['## English', '## International', '# 英语', '### 英文版：', '  #### 海外发布文案']) {
    assert.equal(readProductCopy(heading + '\nTest.').captionEn, 'Test.');
  }
});

test('文案与同级、下级的备注、货源和核算分开，原报告保留', () => {
  for (const block of ['## 内部备注', '### 内部参考', '## 其他内容', '#### 供应商', '### Internal notes', '**备注**：先核价',
    '| 进货价 | 198 元 |', '内部报价：234', 'Unit cost: $12', '##### 3. 采购清单', '## 中文 / English']) {
    const copy = '## 中文\n杯盖展示。\n' + block + '\n联络方式\n## English\nA cup.\n## Review\nwholesale';
    const { product, warnings, review } = inspectProductReports('杯子', { copy });
    assert.equal(product.captionZh, '杯盖展示。', block);
    assert.equal(product.captionEn, 'A cup.');
    assert.equal(product.documents.copy, copy);
    assert.equal(review, '文案');
    assert.ok(warnings.length);
  }
  assert.equal(readProductCopy('## 中文\n内部收纳空间可见。\n杯盖可拆。').captionZh, '内部收纳空间可见。\n杯盖可拆。');
});

test('混合标题、示例和注释均不作为真实语言段，正文只作文本保存', () => {
  const copy = ['## 中文 / English', '待确认', '```markdown', '## English', 'Do not copy.', '```',
    '<!--', '## 中文', '这里是内部备注。', '-->', '## English Version', '<b>A cup.</b>',
    '~~~', '## 中文', '不应导入', '~~~', 'Bring it.'].join('\n');
  const result = readProductCopy(copy);
  assert.equal(result.captionZh, '');
  assert.equal(result.captionEn, '<b>A cup.</b>\nBring it.');
  assert.match(result.warnings.join(' '), /语言/);
  assert.deepEqual(readProductCopy(''), { captionEn: '', captionZh: '', warnings: [] });
  assert.equal(readProductCopy('仅有原文').captionZh, '');
  assert.equal(readProductCopy('## 英文说明书\n本段是说明书。').captionEn, '');
});

test('截取时保留完整闭合的文案，未读完的价格或说明不带入', () => {
  const start = '## 中文\n中文稿。\n## English\nPrice $1';
  const { captionZh, captionEn, warnings } = readProductCopy(start + '99.90', start.length);
  assert.equal(captionZh, '中文稿。');
  assert.equal(captionEn, '');
  assert.match(warnings.join(' '), /未完整/);
  assert.equal(readProductCopy(start, start.length).captionEn, 'Price $1');
  assert.equal(readProductCopy('## English\nA'.padEnd(12001,'字')).captionEn, '');
});

test('旧版自动提取文案只在原报告完全吻合时重读，手工编辑和主动留空不回填', () => {
  const copy = '## 中文\n杯盖展示。\n## 备注\n内部费用 123\n## English\nBring a cup.\n## Contacts\nPrivate details';
  const product = { documents: { copy },
    captionZh: '## 中文\n杯盖展示。\n\n## 备注\n内部费用 123',
    captionEn: '## English\nBring a cup.\n\n## Contacts\nPrivate details' };
  const original = structuredClone(product);
  assert.equal(productCaption(product), '杯盖展示。');
  assert.equal(productCaption(product, true), 'Bring a cup.');
  assert.deepEqual(product, original);
  assert.equal(productCaption({ ...product, captionZh: '## 中文\n自己的稿子。' }), '## 中文\n自己的稿子。');
  assert.equal(productCaption({ ...product, captionEn: '' }, true), '');
  assert.equal(productCaption({ captionZh: '原始手稿' }), '原始手稿');
  assert.match(productCopyWarning(product.captionZh), /内部信息/);
  assert.equal(productCopyWarning('内部有一格可收纳杯盖。'), '');
  assert.match(productCopyWarning('## 供应商\nPrivate'), /内部/);
});

test('视频不把研究引语自动作为配文，仍可使用明确提供的文案与手工切入点', () => {
  const { product } = inspectProductReports('杯子', { analysis: '报价单“这是供应商内部报价内容”', copy: '## 备注\n不公开' });
  assert.match(product.hook, /供应商/);
  assert.doesNotMatch(productVideoText(product, product.title), /供应商|报价/);
  assert.equal(productVideoText({ ...product, hook: '真实演示' }, product.title), '真实演示');
  assert.equal(productVideoText({ ...product, caption: '自填文案' }, product.title), '自填文案');
  assert.equal(productVideoText({ ...product, captionZh: '中文优先', caption: '备用' }, product.title), '中文优先');
});

test('内部章节的下级语言标题不能重新开启提取，回到同级公开语言后恢复', () => {
  for (const name of ['内部备注','**备注**','供应商报价（不外发）','采购清单','示例','Internal notes','Supplier contact',
    '2. Internal use only','Not for publication','Private data','Examples']) {
    const source = ['# 发布文案', '## 中文','第一段。', '## ' + name,
      '### English','Private details','#### 中文','故意留空', '### 其他','#### English','Costs',
      '## English','This is public.','### Body','Click to see.','## 中文','第二段。'].join('\n');
    const result = readProductCopy(source);
    assert.equal(result.captionZh, '第一段。\n\n第二段。', name);
    assert.equal(result.captionEn, 'This is public.\nClick to see.', name);
    assert.match(result.warnings.join(' '), /跳过/);
    assert.match(productCopyWarning('## ' + name + '\nPrivate'), /内部/);
  }
  const groups = '# 方案 A\n## 中文\n甲\n# 方案 B\n## 中文\n乙\n## English\nB';
  assert.equal(readProductCopy(groups).captionZh, '甲\n\n乙');
  assert.equal(readProductCopy(groups).captionEn, 'B');
  assert.equal(readProductCopy('# 内部资料\n## English\nPrivate\n# 公共\n## English\nPublic').captionEn, 'Public');
});

test('多行、多个、紧挨标题的注释不会遮住边界或拼出不完整正文', () => {
  for (const line of ['## 供应商 <!-- 不要导出 -->','<!-- 说明 --> ## 供应商', '## 供应商 <!-- 开始\n继续\n-->','<!--a--><!--b--> ## 供应商']) {
    const text = '## 中文\n展示。\n' + line + '\n联系方式\n### English\nPrivate\n## English\nPublic';
    const result = readProductCopy(text);
    assert.deepEqual([result.captionZh,result.captionEn], ['展示。','Public'], line);
  }
  const source = ['## 中文 <!-- 语言 -->', '首句。', '99<!-- 原价 -->元', '<!-- a --> <!-- b',
    '## English','Private','--> <!-- hidden --> ## English','Visible.','<!-- hidden --> <!--',
    '## 中文','unclosed'].join('\n');
  const parsed = readProductCopy(source);
  assert.equal(parsed.captionZh, '首句。');
  assert.equal(parsed.captionEn, 'Visible.');
  assert.match(parsed.warnings.join(' '), /跳过/);
});

test('价格标签、引用与待办列表能截断私有附录，不误删内部收纳与面向顾客的零售价', () => {
  for (const entry of ['采购成本 234','采购价￥88','进价约 32','> **进货价**：$12','> - [ ] 货源成本：99',
    '1. Unit cost $99', 'Profit margin 30%','内部备注 待确认','##内部报价','**内部报价** <!--审核-->']) {
    const text = '## 中文\n杯身内部可装水。\n' + entry + '\n联络人\n### English\nNot public\n## English\nReady';
    const result = readProductCopy(text);
    assert.equal(result.captionZh, '杯身内部可装水。', entry);
    assert.equal(result.captionEn, 'Ready', entry);
    assert.match(productCopyWarning(entry), /内部/, entry);
  }
  for (const s of ['内部收纳空间。','内部有隔层。','售价 99 元。','Price $12','高利润率不是购买理由。']) {
    assert.equal(readProductCopy('## 中文\n' + s).captionZh, s);
    assert.equal(productCopyWarning(s),'');
  }
});

test('代码围栏匹配字符和长度，导入原件永不被改写', () => {
  for (const mark of ['````','~~~~']) {
    const text = ['## 中文','安全正文。',mark + 'markdown','## English','Private',mark.slice(1),'## 中文','也不要带入',
      mark + mark[0],'## English','Finished.'].join('\r\n');
    const {product} = inspectProductReports('杯子', { copy: text });
    assert.equal(product.captionZh,'安全正文。');
    assert.equal(product.captionEn,'Finished.');
    assert.equal(product.documents.copy,text);
  }
});
