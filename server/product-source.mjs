import { open, readdir, realpath, stat, mkdir, writeFile, unlink } from 'node:fs/promises';
import { basename, extname, join, relative } from 'node:path';
import { randomUUID } from 'node:crypto';
import { inspectProductReports, readReportDocument, reportLimits, reportNames, reportDate, reportKey } from '../workbuddy/connector/lib/shop-products.mjs';
import { isInside } from '../lib/fs-utils.mjs';
import { imageExtension } from './content-download.mjs';

function changed(source) {
  return new Error(`${basename(source)} 正在写入或已经替换，请等待保存完成后重新同步。`);
}
const sameFile = (a, b) => a.dev === b.dev && a.ino === b.ino && a.size === b.size
  && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;

// Allocate only the preflighted byte count, even if the upstream writer
// appends to a report or an image while this batch is being read.
async function readSource(source, info, snapshots) {
  const file = await open(source, 'r');
  try {
    if (!sameFile(info, await file.stat())) throw changed(source);
    const data = Buffer.alloc(info.size);
    for (let offset = 0; offset < data.length;) {
      const { bytesRead } = await file.read(data, offset, data.length - offset, offset);
      if (!bytesRead) throw changed(source);
      offset += bytesRead;
    }
    snapshots.push({ source, info });
    return data;
  } finally { await file.close(); }
}

// Import the upstream report contract directly, without executing report content.
export async function syncProductReports(folder, uploadDirectory, workspace) {
  const root = await realpath(folder);
  if (!(await stat(root)).isDirectory()) throw new Error('选品来源必须是本机日报目录。');
  const groups = []; let count = 0, bytes = 0, imageBytes = 0;
  async function scan(directory, depth) {
    const entries = await readdir(directory, { withFileTypes: true });
    count += entries.length;
    if (count > 5000) throw new Error('日报目录超过 5000 个条目，请选择较近的日期目录。');
    if (entries.some(entry => entry.isFile() && Object.values(reportNames).includes(entry.name))) { groups.push(directory); return; }
    if (depth >= 2) return;
    for (const entry of entries.filter(e => e.isDirectory()).sort((a, b) => b.name.localeCompare(a.name))) {
      const child = await realpath(join(directory, entry.name));
      if (isInside(root, child)) await scan(child, depth + 1);
    }
  }
  await scan(root, 0);
  const known = (await workspace.read()).value;
  const keys = new Set([...known.products, ...known.trash.filter(e => e.collection === 'products').map(e => e.item)].map(p => p.sourceKey).filter(Boolean));
  const result = { scanned: groups.length, added: 0, existing: 0, warnings: [], at: new Date().toISOString() };
  const checks = [];
  // Resolve all same-day identities before copying anything. Directory sort
  // order must not silently decide between two different price sheets.
  const byKey = new Map();
  for (const directory of groups) {
    const title = basename(directory), date = reportDate(directory.split(/[\\/]/));
    const key = reportKey(title, date);
    if (keys.has(key)) { result.existing++; continue; }
    if (!byKey.has(key)) byKey.set(key, { title, date, directories: [] });
    byKey.get(key).directories.push(directory);
  }
  await mkdir(uploadDirectory, { recursive: true });
  for (const { title, date, directories } of byKey.values()) {
    if (directories.length > 1) {
      const examples = directories.slice(0, 2).map(path => relative(root, path)).join('、');
      result.warnings.push(`${date || '未识别日期'} 同名商品有 ${directories.length} 个目录（${examples}）。已全部跳过，请在手动导入中选择一份。`);
      continue;
    }
    const [directory] = directories;
    if (result.added >= 50) { result.warnings.push('本次新增已达 50 款，其余将在下次同步时继续导入。'); break; }
    const copies = [], snapshots = [];
    try {
      const documents = {};
      for (const [name, file] of Object.entries(reportNames)) {
        let source; try { source = await realpath(join(directory, file)); } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
        if (!isInside(root, source)) throw new Error('报告路径超出来源目录。');
        const info = await stat(source);
        if (!info.isFile() || info.size > reportLimits.single) throw new Error('报告超过 200KB 或不是普通文件。');
        bytes += info.size; if (bytes > reportLimits.total) throw new Error('报告总量超过 4MB，请缩小来源目录。');
        const data = await readSource(source, info, snapshots);
        documents[name] = readReportDocument(name, data).content;
      }
      if (!Object.values(documents).some(content => content.trim())) throw new Error('商品报告为空，请等待内容补齐后重新同步。');
      const { product, warnings, review } = inspectProductReports(title, documents, date);
      const imageDirectory = await realpath(join(directory, '06_素材', 'images'));
      if (!isInside(root, imageDirectory)) throw new Error('图片路径超出来源目录。');
      const images = (await readdir(imageDirectory, { withFileTypes: true })).filter(e => e.isFile() && /\.(png|jpe?g|webp)$/i.test(e.name)).sort((a, b) => a.name.localeCompare(b.name)).slice(0, 6);
      if (!images.length) throw new Error('缺少商品图片，待图片补齐后自动导入。');
      for (const image of images) {
        const source = await realpath(join(imageDirectory, image.name));
        if (!isInside(root, source)) throw new Error('图片路径超出来源目录。');
        const info = await stat(source);
        if (!info.isFile() || !info.size || info.size > 20 * 1024 ** 2) throw new Error('图片为空或超过 20MB。');
        imageBytes += info.size;
        if (imageBytes > 200 * 1024 ** 2) throw new Error('本次图片同步已达 200MB，其余商品下次继续。');
        const data = await readSource(source, info, snapshots), extension = imageExtension(data);
        if (!extension) throw new Error(`${image.name} 格式不支持或文件不完整，请核对原图。`);
        if (extname(image.name).toLowerCase().replace(/^\.jpeg$/, '.jpg') !== extension) {
          throw new Error(`${image.name} 的扩展名与图片内容不符，请核对原图。`);
        }
        const target = join(uploadDirectory, `${randomUUID()}-product${extension}`);
        await writeFile(target, data, { flag: 'wx' }); copies.push(target);
        product.images.push({ name: image.name, path: target, createdAt: result.at });
      }
      Object.assign(product, { id: randomUUID(), createdAt: result.at, updatedAt: result.at });
      // An earlier report can be replaced while later media is being copied.
      // Recheck pathname identities before committing the product once.
      await Promise.all(snapshots.map(async ({ source, info }) => {
        if (!sameFile(info, await stat(source))) throw changed(source);
      }));
      const saved = await workspace.update(state => {
        if (state.products.some(p => p.sourceKey === product.sourceKey) || state.trash.some(e => e.collection === 'products' && e.item.sourceKey === product.sourceKey)) return false;
        state.products.push(product); return true;
      });
      if (saved.result) {
        result.added++;
        copies.length = 0;
        if (warnings.length) checks.push(`${title} 已导入，请核对${review}。${warnings.join(' ')}`);
      } else result.existing++;
    } catch (error) {
      const message = error.code === 'ENOENT' ? '商品报告或图片尚未准备好。'
        : error.syscall ? '读写文件失败，请检查报告、图片和素材保存目录是否可用。' : error.message;
      result.warnings.push(`${title}：${message}`);
    } finally { for (const path of copies) await unlink(path).catch(() => {}); }
    if (bytes > reportLimits.total || imageBytes > 200 * 1024 ** 2) break;
  }
  // Show failed imports before non-blocking price and caption notes.
  result.warnings.push(...checks);
  if (result.warnings.length > 30) {
    const hidden = result.warnings.length - 29;
    result.warnings = [...result.warnings.slice(0, 29), `另有 ${hidden} 条提示未展开。请按日期分批核查，已导入商品的核对提示也保存在备注中。`];
  }
  return result;
}
