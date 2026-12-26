import test from 'node:test';
import assert from 'node:assert/strict';
import { prepareShopImport, planShopImport, newShopProducts } from '../public/shop-import.js';
import { shopImageIssue, shopImageSelection } from '../public/shop-image-picker.js';

const file = (path, content = '', size = new TextEncoder().encode(content).length) => ({ name: path.split('/').at(-1), webkitRelativePath: path, size, text: async () => content });
test('上传阶段发生并发编辑时只返回仍可加入的商品，筛选中不改变工作区', () => {
  const state = { products: [{ sourceKey: '1' }], trash: [{ collection: 'products', item: { sourceKey: '2' } }] };
  const before = structuredClone(state);
  const staged = ['1','2','3','3','4'].map((sourceKey, index) => ({ sourceKey, index }));
  assert.deepEqual(newShopProducts(staged, state), [staged[2], staged[4]]);
  assert.deepEqual(state, before);
});
test('日报导入按商品目录分组，保留报告、日期和中英文文案', async () => {
  const prefix = 'output/2026-10-15/旅行杯/';
  const entries = await prepareShopImport([
    file(prefix + '01_全链路分析.md', '**供应商**：示例货源'),
    file(prefix + '03_价格单.md', '| 建议定价 | $20–30 |\n| 货源成本 | $5 |'),
    file(prefix + '05_发布文案.md', '## 中文\n带上杯子出发。\n## English\nBring a cup.'),
    file('output/2026-10-15/收纳包/04_视频脚本.md', '演示收纳过程'),
    file(prefix + '忽略.txt', '其他文件')
  ]);
  assert.equal(entries.length, 2);
  const p = entries[0].product;
  assert.equal(p.title, '旅行杯'); assert.equal(p.sourceDate, '2026-10-15'); assert.equal(p.sourceKey, '2026-10-15/旅行杯');
  assert.equal(p.price, ''); assert.equal(p.cost, '5'); assert.equal(p.supplier, '示例货源');
  assert.match(p.captionZh, /带上杯子/); assert.match(p.captionEn, /Bring a cup/);
  assert.equal(entries[1].product.documents.script, '演示收纳过程');
});
test('素材只取对应商品目录中按名称排序的前两张图片', async () => {
  const prefix = 'output/2026-10-15/杯子/';
  const entries = await prepareShopImport([
    file(prefix + '01_全链路分析.md', '测试'),
    ...['z.png', 'a.jpg', 'b.webp', 'c.txt'].map(name => file(prefix + '06_素材/images/' + name)),
    file(prefix + '06_素材/images/备份/00-old.jpg'),
    file(prefix + '06_素材/images/internal/私有/0.png'),
    file('output/2026-10-15/其他/06_素材/images/0.png')
  ]);
  assert.deepEqual(entries[0].pictures.map(f => f.name), ['a.jpg', 'b.webp']);
});
test('长报告有截断标记，限制文件大小和数量', async () => {
  const path = '商品/01_全链路分析.md';
  const [entry] = await prepareShopImport([file(path, '字'.repeat(13000))]);
  assert.equal(entry.clipped, true); assert.equal(entry.product.documents.analysis.length, 12000);
  await assert.rejects(prepareShopImport([file(path, '', 201 * 1024)]), /200KB/);
  await assert.rejects(prepareShopImport(Array(5001).fill(file(path))), /5000/);
  await assert.rejects(prepareShopImport([file('没有报告.txt')]), /没有找到/);
});
test('不含日期的商品目录仍可导入，兼容 UTF-8 BOM', async () => {
  const [entry] = await prepareShopImport([file('商品/03_价格单.md', '\ufeff| 建议定价 | $25 |')]);
  assert.equal(entry.product.price, '25'); assert.equal(entry.product.sourceKey, 'undated/商品');
});
test('最近一级日期与自动同步一致，混币和超长价格单在导入前提示', async () => {
  const name = 'output/2024-10-01/2025-12-26/泵/03_价格单.md';
  const [entry] = await prepareShopImport([file(name, '| 售价 | $100 |\n| 采购成本 | 10 元 |')]);
  assert.equal(entry.date, '2025-12-26');
  const [row] = planShopImport([entry], { products: [] });
  assert.equal(row.label, '需核价');
  assert.match(row.message, /币种不同/);
  const partial = '| 售价 | $12';
  const [clipped] = await prepareShopImport([file(name, 'x'.repeat(11999 - partial.length) + '\n' + partial + '9.9 |')]);
  assert.equal(clipped.product.price, '');
  assert.equal(clipped.documents.pricing.length, 12000);
  assert.equal(clipped.clipped, true);
});
test('预览跳过已有和回收站商品，规范化同名项交给用户选择，日期无效的单品不阻断整批', async () => {
  const paths = ['甲/2025-12-01/AAA', '乙/2025-12-01/ａａａ', '2025-12-02/泵', '2025-12-02/工具', '2025-02-29/无效日期', '新品'];
  const entries = await prepareShopImport(paths.map(path => file(path + '/01_全链路分析.md', '资料')));
  const plan = planShopImport(entries, {
    products: [{ sourceKey: '2025-12-02/泵' }],
    trash: [{ collection: 'products', item: { sourceKey: '2025-12-02/工具' } }]
  });
  assert.deepEqual(plan.map(row => row.label), ['同名待选', '同名待选', '已存在', '回收站中', '需修正', '待导入']);
  assert.deepEqual(plan.filter(row => row.selected).map(row => row.entry.title), ['新品']);
  assert.deepEqual(plan.filter(row => row.disabled).map(row => row.entry.title), ['泵', '工具', '无效日期']);
  assert.match(plan[4].message, /日期/);
});
test('预览隔离重复文件、空文件、读取失败和编码损坏，保留可选的正常商品', async () => {
  const report = title => `日报/2025-12-01/${title}/03_价格单.md`;
  const bytes = (title, buffer) => ({
    ...file(report(title), '| 售价 | $999 |', buffer.length),
    arrayBuffer: async () => Uint8Array.from(buffer).buffer
  });
  const entries = await prepareShopImport([
    file(report('重复'), '| 售价 | $100 |'), file(report('重复'), '| 售价 | $199 |'),
    file('日报/2025-12-01/重复/06_素材/images/1.jpg'),
    file(report('空白'), '\uFEFF \n\t'),
    { ...file(report('读失败')), text: async () => { throw new Error('private/filename'); } },
    bytes('断字', [0x31, 0xE4, 0xB8]),
    file(report('替代字'), '| 售价 | $20\uFFFD |'),
    file(report('空壳'), 'p\0u\0m\0p'),
    file(report('坏字符'), '\udfff'),
    bytes('可用', Buffer.from('\ufeff| 售价 | $123 |\r\n| 采购成本 | $30 |'))
  ]);
  const preview = planShopImport(entries, { products: [] });
  assert.equal(preview.length, 8);
  assert.deepEqual(preview.filter(row => row.selected).map(row => row.entry.title), ['可用']);
  assert.equal(entries.at(-1).product.price, '123');
  assert.equal(entries.at(-1).product.cost, '30');
  for (const row of preview.slice(0, -1)) {
    assert.equal(row.disabled, true); assert.equal(row.label, '需修正');
    assert.deepEqual(row.entry.pictures, []); assert.deepEqual(row.entry.documents, {});
    assert.equal(row.entry.product, null);
  }
  assert.match(preview[0].message, /重复.*03_价格单/);
  assert.match(preview[1].message, /为空/);
  assert.match(preview[2].message, /无法读取/);
  assert.doesNotMatch(preview[2].message, /private/);
  for (const row of preview.slice(3, -1)) assert.match(row.message, /UTF-8/);
});
test('同名的另一目录损坏时仍需确认来源，保留币种核对信息', async () => {
  const entries = await prepareShopImport([
    file('甲/2025-12-01/ABC/03_价格单.md', '| 售价 | $150 |\n| 采购成本 | 10 元 |'),
    file('乙/2025-12-01/ａｂｃ/03_价格单.md', '\0')
  ]);
  const [pending, invalid] = planShopImport(entries, { products: [] });
  assert.equal(pending.label, '同名待选'); assert.equal(pending.selected, false);
  assert.match(pending.message, /甲\/2025-12-01\/ABC.*币种不同/);
  assert.equal(invalid.disabled, true);
});
test('长文本截断不拆分双码元字符，报告读取后再次核对实际字节数', async () => {
  const path = '示例/01_全链路分析.md';
  const [entry] = await prepareShopImport([file(path, 'x'.repeat(11999) + '📦内容')]);
  assert.equal(entry.documents.analysis, 'x'.repeat(11999)); assert.equal(entry.clipped, true);
  await assert.rejects(prepareShopImport([file(path, '量'.repeat(70000), 0)]), /200KB/);
  const batch = Array.from({ length: 21 }, (_, n) => file(n + '/' + path, '0'.repeat(200 * 1024), 1));
  await assert.rejects(prepareShopImport(batch), /4MB/);
});

test('导入预览保留同目录全部候选图，按选择次序确定首图，不改默认两张', async () => {
  const folder = 'output/2026-10-15/示例商品/';
  const [entry] = await prepareShopImport([
    file(folder + '01_全链路分析.md', '测试商品'),
    ...['d.png', 'b.jpg', 'c.webp', 'a.JPEG','备份/0.png','0.gif'].map(name => file(folder+'06_素材/images/'+name,'png'))
  ]);
  const picks = shopImageSelection(entry);
  assert.deepEqual(picks.files.map(f => f.name), ['a.JPEG','b.jpg','c.webp','d.png']);
  assert.deepEqual(picks.selected(),entry.pictures);
  assert.equal(picks.update(3,true),false);
  assert.equal(picks.update(-1,true),false);
  assert.equal(picks.update(1.5,true),false);
  assert.equal(picks.update(0,false),true);
  assert.equal(picks.update(2,true),true);
  assert.equal(picks.order(1),1);
  assert.equal(picks.order(2),2);
  assert.deepEqual(picks.selected().map(f=>f.name),['b.jpg','c.webp']);
  assert.deepEqual(entry.pictures.map(f=>f.name),['a.JPEG','b.jpg']);
  assert.ok(!('pictures' in entry.product) && !('pictureCandidates' in entry.product));
  assert.deepEqual(shopImageSelection(entry).selected(),entry.pictures);
});

test('空文件或超过限额的默认图片不能触发上传，也不自动改选后面的图片', () => {
  const max = 20 * 1024 * 1024;
  const pictures = [file('a.jpg','',0),file('b.png','',max+1)];
  const valid = file('c.jpg','',max);
  const picks = shopImageSelection({ pictures, pictureCandidates:[...pictures, valid] });
  assert.match(shopImageIssue(pictures[0]),/为空/);
  assert.match(shopImageIssue(pictures[1]),/20 MB/);
  assert.equal(shopImageIssue(valid),'');
  assert.deepEqual(picks.selected(),[]);
  assert.equal(picks.update(0,true),false);
  assert.equal(picks.update(1,true),false);
  assert.equal(picks.update(2,true),true);
  assert.deepEqual(picks.selected(),[valid]);
});

test('切换工作区打断正在读的日报后，不继续打开剩余的本地文件', async () => {
  for (const mode of ['before','read','failure']) {
    const stop = new AbortController();
    let reads = 0;
    const files = [file('商品/01_全链路分析.md','A'),file('商品/03_价格单.md','B')];
    for (const f of files) f.text = async () => {
      reads++;
      stop.abort();
      if (mode === 'failure') throw new Error('read');
      return 'OK';
    };
    if (mode==='before') stop.abort();
    await assert.rejects(prepareShopImport(files,stop.signal),e=>e.name==='AbortError');
    assert.equal(reads,mode==='before'?0:1);
  }
});
