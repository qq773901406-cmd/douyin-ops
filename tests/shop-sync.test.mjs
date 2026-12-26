import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { join, dirname, basename } from 'node:path';
import { mkdir, mkdtemp, writeFile, readdir, rm, realpath } from 'node:fs/promises';
import { syncProductReports } from '../server/product-source.mjs';
import { planShopImport, prepareShopImport } from '../public/shop-import.js';

const scratch = fileURLToPath(new URL('../.codex_tmp/', import.meta.url));
const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLttAAAAABJRU5ErkJggg==', 'base64');

async function fixture(t) {
  await mkdir(scratch, { recursive: true });
  const root = await realpath(scratch);
  const dir = await mkdtemp(join(root, 'shop-sync-'));
  const source = join(dir, '2024-01-01'), uploads = join(dir, 'uploads');
  t.after(async () => {
    const resolved = await realpath(dir);
    assert.equal(dirname(resolved), root);
    assert.match(basename(resolved), /^shop-sync-[A-Za-z0-9]+$/);
    await rm(resolved, { recursive: true, force: true });
  });
  const files = [];
  async function add(path, price) {
    const product = join(source, path);
    const images = join(product, '06_素材', 'images');
    await mkdir(images, { recursive: true });
    const name = '03_价格单.md';
    await writeFile(join(product, name), price);
    await writeFile(join(images, 'sample.png'), pixel);
    files.push({ name, webkitRelativePath: '2024-01-01/' + path + '/' + name, size: Buffer.byteLength(price), arrayBuffer: async () => Uint8Array.from(Buffer.from(price)).buffer });
    files.push({ name: 'sample.png', webkitRelativePath: '2024-01-01/' + path + '/06_素材/images/sample.png' });
  }
  const state = { products: [], trash: [] };
  const workspace = {
    read: async () => ({ value: structuredClone(state) }),
    update: async fn => ({ result: fn(state) })
  };
  const sync = () => syncProductReports(source, uploads, workspace);
  return { state, workspace, add, sync, files, uploads, source };
}

test('手工和服务端导入保持价格、币种、日期、截断与回收站去重一致', async t => {
  const { state, add, sync, files, uploads } = await fixture(t);
  await add('2025-02-28/样品A', '\uFEFF| 建议售价 | $199 |\n| 采购成本 | 123 元 |');
  const fragment = '| 售价 | $12';
  await add('2025-02-28/样品B', 'x'.repeat(11999 - fragment.length) + '\n' + fragment + '9.00 |');
  await add('2025-02-28/回收站', '| 售价 | $119 |');
  await add('2025-02-29/日期错误', '| 售价 | $119 |');
  state.trash.push({ collection: 'products', item: { sourceKey: '2025-02-28/回收站' } });
  const entries = await prepareShopImport(files);
  const preview = planShopImport(entries, state);
  assert.equal(preview.filter(row => row.selected).length, 2);
  const result = await sync();
  assert.equal(result.scanned, 4);
  assert.equal(result.added, 2);
  assert.equal(result.existing, 1);
  assert.match(result.warnings[0], /日期/);
  assert.ok(result.warnings.some(w => /样品A.*已导入.*币种不同/.test(w)));
  assert.ok(result.warnings.some(w => /样品B.*已导入.*12000/.test(w)));
  assert.equal(state.products.length, 2);
  for (const product of state.products) {
    const entry = entries.find(row => row.product?.sourceKey === product.sourceKey);
    assert.ok(entry);
    for (const key of ['price', 'cost', 'currency', 'notes', 'documents', 'sourceDate']) assert.deepEqual(product[key], entry.product[key], key);
    assert.equal(product.images.length, 1);
    assert.equal(product.images[0].name, entry.pictures[0].name);
  }
  const saved = await readdir(uploads);
  assert.equal(saved.length, 2);
  assert.ok(planShopImport(entries, state).every(row => row.disabled));
  const again = await sync();
  assert.equal(again.added, 0);
  assert.equal(again.existing, 3);
  assert.deepEqual(await readdir(uploads), saved);
});

test('同步期间出现同来源记录时不留下重复的图片或覆盖原商品', async t => {
  const { state, workspace, add, sync, uploads } = await fixture(t);
  await add('2025-12-01/产品', '| 售价 | $199 |');
  const edited = { title: '手工改过的产品', sourceKey: '2025-12-01/产品' };
  workspace.update = async fn => {
    state.products.push(edited);
    return { result: fn(state) };
  };
  const result = await sync();
  assert.equal(result.added, 0);
  assert.equal(result.existing, 1);
  assert.deepEqual(state.products, [edited]);
  assert.deepEqual(await readdir(uploads), []);
});

test('同步拒绝缺少尾部和扩展名不符的图片，只回收本次未入库副本，修复后允许重试', async t => {
  const { state, add, sync, uploads, source } = await fixture(t);
  const samples = [
    ['PNG 截断', 'z.png', pixel.subarray(0, -12)],
    ['JPEG 截断', 'z.jpeg', Buffer.from([255, 216, 255, 224, 0, 16, 74, 70, 73, 70, 0, 1, 1])],
    ['WebP 截断', 'z.webp', Buffer.from('RIFF\x44\0\0\0WEBPVP8 \x30\0\0\0', 'latin1')],
    ['后缀错误', 'z.jpg', pixel]
  ];
  const image = (title, file) => join(source, title, '06_素材', 'images', file);
  for (const [title, file, bytes] of samples) {
    await add(title, '| 售价 | $119 |');
    await writeFile(image(title, file), bytes);
  }
  await add('正常', '| 售价 | $199 |');
  const first = await sync();
  assert.deepEqual([first.scanned, first.added, first.existing, first.warnings.length], [5, 1, 0, 4]);
  assert.deepEqual(state.products.map(p => p.title), ['正常']);
  const initial = await readdir(uploads);
  assert.equal(initial.length, 1);
  assert.ok(first.warnings.every(s => /z\.(png|jpeg|webp|jpg)/.test(s) && !s.includes(source)));
  await writeFile(image('PNG 截断', 'z.png'), pixel);
  const retry = await sync();
  assert.deepEqual([retry.added, retry.existing, retry.warnings.length], [1, 1, 3]);
  assert.equal(state.products[1].images.length, 2);
  const saved = await readdir(uploads);
  assert.equal(saved.length, 3);
  assert.ok(saved.includes(initial[0]));
});

test('同步跳过同日同名的所有目录，只导入可区分的商品，不以遍历顺序决定报价', async t => {
  const { state, add, sync, files, uploads } = await fixture(t);
  await add('2025-12-01/PUMP', '| 售价 | $210 |');
  await add('2025-12-01/ｐｕｍｐ', '| 售价 | $115 |');
  await add('2025-12-02/Pump', '| 售价 | $205 |');
  await add('2025-12-01/正常', '| 售价 | $89 |');
  const preview = planShopImport(await prepareShopImport(files), state);
  assert.deepEqual(preview.map(row => row.label), ['同名待选', '同名待选', '待导入', '待导入']);
  const first = await sync();
  assert.deepEqual([first.scanned, first.added, first.existing], [4, 2, 0]);
  assert.equal(first.warnings.length, 1);
  assert.match(first.warnings[0], /同名.*2 个目录.*手动导入/);
  for (const title of ['PUMP', 'ｐｕｍｐ']) assert.ok(first.warnings[0].includes(title));
  assert.doesNotMatch(first.warnings[0], /shop-sync-|\.codex_tmp/);
  assert.deepEqual(state.products.map(p => p.price).sort(), ['205', '89']);
  const saved = await readdir(uploads);
  assert.equal(saved.length, 2);
  state.trash.push({ collection: 'products', item: preview[0].entry.product });
  const after = await sync();
  assert.deepEqual([after.scanned, after.added, after.existing], [4, 0, 4]);
  assert.deepEqual(after.warnings, []);
  assert.deepEqual(await readdir(uploads), saved);
  assert.equal(state.trash[0].item.price, '210');
});

test('UTF-8 损坏、空报告和含 NUL 的二进制单独提示，正常项在两条路径中一致', async t => {
  const { state, add, sync, files, uploads } = await fixture(t);
  await add('坏编码', Buffer.concat([Buffer.from('| 售价 | $123 |\n'), Buffer.from([0xc0, 0xaf])]));
  await add('空报告', '\ufeff \n');
  await add('二进制', 'X\0');
  await add('泵', '\ufeff| 售价 | $199 |\r\n| 采购成本 | $45 |');
  const preview = planShopImport(await prepareShopImport(files), state);
  assert.deepEqual(preview.filter(row => row.selected).map(row => row.entry.title), ['泵']);
  const first = await sync();
  assert.deepEqual([first.scanned, first.added, first.existing], [4, 1, 0]);
  assert.equal(first.warnings.filter(message => message.includes('UTF-8')).length, 2);
  assert.equal(first.warnings.filter(message => message.includes('为空')).length, 1);
  assert.equal((await readdir(uploads)).length, 1);
  assert.equal(state.products[0].sourceKey, preview.at(-1).entry.product.sourceKey);
  assert.equal(state.products[0].cost, '45');
  await add('坏编码', '| 售价 | $126 |');
  const retry = await sync();
  assert.deepEqual([retry.added, retry.existing, retry.warnings.length], [1, 1, 2]);
  assert.equal(state.products.at(-1).price, '126');
  assert.equal((await readdir(uploads)).length, 2);
});

test('两条导入路径按语言读取完整文案，原件中的内部资料和未闭合的长段不会进入草稿', async t => {
  const { state, add, sync, source, files } = await fixture(t);
  for (const [name, copy, price] of [
    ['甲', '## 中文\n带上杯子。\n## 内部备注 <!-- 待审 -->\n进价 99\n### English\nPrivate rate\n### 中文\n仅供内部\n## English\nBring a cup.', '| 售价 | $199 |'],
    ['乙', '## 中文\n中文稿。\n## English\n' + 'x'.repeat(11992) + 'Private', '| 售价 | $10-99 |']
  ]) {
    await add(name, price);
    const report = '05_发布文案.md';
    await writeFile(join(source, name, report), copy);
    files.push({ name: report, webkitRelativePath: '2024-01-01/' + name + '/' + report, size: Buffer.byteLength(copy), text: async () => copy });
  }
  const result = await sync();
  assert.equal(result.added, 2);
  assert.ok(result.warnings.some(s => /甲 已导入，请核对文案/.test(s)));
  assert.ok(result.warnings.some(s => /乙 已导入，请核对价格和文案/.test(s)));
  const entries = await prepareShopImport(files);
  const plan = planShopImport(entries, { products: [], trash: [] });
  assert.deepEqual(plan.map(row => row.label), ['核对文案', '核对价格和文案']);
  for (const { product: p } of entries) {
    const saved = state.products.find(item => item.title === p.title);
    assert.equal(saved.captionZh, p.captionZh);
    assert.equal(saved.captionEn, p.title === '甲' ? 'Bring a cup.' : '');
    assert.equal(saved.captionEn, p.captionEn);
    assert.equal(saved.documents.copy, p.documents.copy);
    assert.ok(saved.documents.copy.length <= 12000);
    assert.doesNotMatch(saved.captionZh, /进价|内部/);
  }
});

test('目录同步和手动导入对单列币种、多份报价、备注及示例的识别保持一致', async t => {
  const { state, add, sync, files } = await fixture(t);
  const checks = [
    ['分列', '|售价|199|USD|\n|进货价|120|人民币|', '199', '', 'USD', true],
    ['多档', '|售价|199|299|\n|采购价|5 元|', '', '5', 'CNY', true],
    ['列头', '项目|价格（英镑）|备注\r---|---|---\r售价|32|1000g\r进价|8|样品', '32', '8', 'GBP', false],
    ['样例', '<!--\n|售价|$129|\n-->\n|售价|20|EUR|\n|采购成本|9|欧元|', '20', '9', 'EUR', false]
  ];
  for (const [title,price] of checks) await add(title,price);
  const result = await sync();
  assert.equal(result.added, checks.length);
  const manual = await prepareShopImport(files);
  for (const [title, pricing, price, cost, currency, warning] of checks) {
    const saved = state.products.find(p => p.title === title);
    const loaded = manual.find(p => p.product.title === title);
    for (const p of [saved, loaded.product]) {
      assert.deepEqual([p.price,p.cost,p.currency], [price,cost,currency], title);
      assert.equal(p.documents.pricing, pricing);
    }
    assert.equal(result.warnings.some(s => s.startsWith(title + ' 已导入，请核对价格')), warning, title);
    assert.equal(loaded.product.notes, saved.notes, title);
  }
});
