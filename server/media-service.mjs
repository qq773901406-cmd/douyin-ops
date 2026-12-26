import { requireResult } from './motion-guide.mjs';
import { link, lstat, open, realpath, rename, unlink, readFile } from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { basename, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { verifyCoverPng, verifyCharacterPng } from './cover-image.mjs';
import { maxCharacterBytes } from '../workbuddy/connector/lib/character-image.mjs';
import { coverSizes, maxCoverSize } from '../shared/video-covers.mjs';
import { hashFile } from '../lib/fs-utils.mjs';

const mediaTypes = {
  '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp'
};
const maxUploadBytes = 4 * 1024 * 1024 * 1024;
const fail = (message, status) => Object.assign(new Error(message), { status });
const contained = path => path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path);

// A finished-video import may be repeated after a browser disconnect. Install
// the complete file without replacing a different file or exposing partial data.
async function storeMediaCopy(temp, directory, size, sha256, extension, linkFile, character=false) {
  const dest = join(directory, (character ? 'character-' : extension === '.png' ? 'cover-' : 'finished-') + sha256 + extension);
  let reused = false;
  try { await linkFile(temp, dest); }
  catch (error) {
    if (error.code !== 'EEXIST') {
      if (['ENOSYS', 'ENOTSUP', 'EOPNOTSUPP', 'EPERM', 'EXDEV'].includes(error.code)) {
        // On filesystems without hard links, finish into our own reserved
        // playback path. Returning .part breaks both preview and draft approval.
        const copy = join(directory, (character?'character-'+sha256+'-':'')+randomUUID()+extension);
        const reservation = await open(copy, 'wx');
        try {
          await reservation.close();
          await rename(temp, copy);
        } catch (cause) {
          await unlink(copy).catch(() => {});
          throw cause;
        }
        return { path:copy, size, sha256, warning:'磁盘不支持合并重复文件，已保留本次独立副本。' };
      }
      throw error;
    }
    const info = await lstat(dest);
    if (!info.isFile() || info.size !== size || relative(await realpath(dest),dest) !== '' || await hashFile(dest) !== sha256)
      throw fail('已存素材与记录不一致，原文件未覆盖。请先检查本机素材。', 409);
    reused = true;
  }
  await unlink(temp);
  return { path:dest, size, sha256, reused };
}

export async function receiveMedia(req, uploadDir, original, { inspectVideo = false, finishedVideo = false, motionSource = false, linkFile = link, coverRatio = undefined, character=false } = {}) {
  const extension = extname(original).toLowerCase();
  if (!Object.hasOwn(mediaTypes, extension)) throw fail('仅支持 MP4、MOV、WebM、PNG、JPG 和 WebP。', 400);
  const length = Number(req.headers['content-length']);
  if (!Number.isSafeInteger(length) || length <= 0 || length > maxUploadBytes) throw fail('文件为空或超过 4GB。', 413);
  const isImage = mediaTypes[extension].startsWith('image/');
  const cover = coverRatio !== undefined;
  if(character && (extension!=='.png' || inspectVideo || finishedVideo || cover))
    throw fail('请选择有效的本机角色图。',400);
  if(character && length>maxCharacterBytes) throw fail('角色图最大 20 MB。',413);
  if (cover && (extension !== '.png' || finishedVideo || inspectVideo || !coverSizes.some(item=>item.ratio===coverRatio)))
    throw fail('请按封面规格选择 PNG 图片。',400);
  if (cover && length>maxCoverSize) throw fail('单张封面不能超过 8 MB。',413);
  if (finishedVideo && !inspectVideo) throw fail('导入成片需要核对视频内容。',400);
  const root = await lstat(uploadDir);
  if (!root.isDirectory() || root.isSymbolicLink() || relative(uploadDir,await realpath(uploadDir)) !== '')
    throw fail('本机素材目录已更改，请检查目录位置。',409);
  if (inspectVideo && isImage) throw fail('请选择 MP4、MOV 或 WebM 视频。', 400);
  if (isImage && length > 20 * 1024 * 1024) throw fail('图片不得超过 20MB。', 413);
  const name = basename(original, extname(original)).replace(/[^a-zA-Z0-9\u4e00-\u9fa5_-]+/g, '-').slice(0, 80) || 'upload';
  const target = join(uploadDir, (finishedVideo || cover || character) ? `${randomUUID()}.part` : `${randomUUID()}-${name}${extension}`);
  let received = 0;
  let created = false;
  const hash = inspectVideo && createHash('sha256');
  const header = inspectVideo && Buffer.alloc(12);
  const limit = new Transform({
    transform(chunk, encoding, callback) {
      if (inspectVideo) {
        if (received < header.length) chunk.copy(header, received, 0, header.length - received);
        hash.update(chunk);
      }
      received += chunk.length;
      if (received > length || received > maxUploadBytes) callback(fail('文件大小超过上传限制。', 413));
      else callback(null, chunk);
    }
  });
  const output = createWriteStream(target, { flags: 'wx' });
  output.once('open', () => { created = true; });
  try {
    await pipeline(req, limit, output);
    if (received !== length) throw fail('上传未完成，请重新选择文件。', 400);
    if (cover || character) {
      const bytes = await readFile(target), dimensions = character?await verifyCharacterPng(bytes):await verifyCoverPng(bytes,coverRatio);
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      return { ...await storeMediaCopy(target,uploadDir,received,sha256,extension,linkFile,character), ...dimensions };
    }
    if (isImage) {
      const file = await open(target, 'r'); const header = Buffer.alloc(12);
      try { await file.read(header, 0, header.length, 0); } finally { await file.close(); }
      const valid = extension === '.png' ? header.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
        : extension === '.webp' ? header.toString('ascii', 0, 4) === 'RIFF' && header.toString('ascii', 8, 12) === 'WEBP'
          : header[0] === 255 && header[1] === 216 && header[2] === 255;
      if (!valid) throw fail('图片内容与扩展名不符，请重新选择有效的图片。', 400);
    }
    if (inspectVideo) {
      // A container signature only filters obvious mismatches. Decoding and
      // visual review are still required before approval.
      const valid = extension === '.webm' ? header.readUInt32BE(0) === 0x1a45dfa3
        : ['ftyp', 'moov', 'mdat', 'wide', 'free', 'skip'].includes(header.toString('latin1', 4, 8));
      if (received < header.length || !valid) throw fail('视频内容与文件格式不符，请检查文件或重新导出。', 400);
      if (!motionSource || !finishedVideo) await requireResult(target,fail);
      const sha256 = hash.digest('hex');
      if (finishedVideo) return await storeMediaCopy(target, uploadDir, received, sha256, extension, linkFile);
      return { path: target, size: received, sha256 };
    }
    return { path: target, size: received };
  } catch (error) {
    if (created) await unlink(target).catch(() => {});
    if (error.code === 'ENOSPC' || error.code === 'EDQUOT') throw fail('本机磁盘空间不足，请清理空间后重新选择素材。', 507);
    throw error;
  }
}

// Verify an archive using the same open handle that serves the response.
// A review HEAD can request an additional comparison without a second read.
async function verifyReviewCopy(req,res,file,info,type,archive) {
  const expected = req.headers['x-doufeng-video-sha256'];
  if (!archive && expected === undefined) return false;
  if (expected !== undefined) {
    if (req.method !== 'HEAD' || req.headers['sec-fetch-site'] !== 'same-origin')
      throw fail('请在本机工作台核对分镜。',403);
    if (!type.startsWith('video/') || req.headers.range !== undefined || !/^[a-f0-9]{64}$/.test(expected))
      throw fail('请提供有效的本机分镜记录。',400);
    if (!info.size || info.size > maxUploadBytes || String(info.size) !== req.headers['x-doufeng-video-size'])
      throw fail('镜头文件大小发生变化，请重新选择。',409);
  }
  if (archive && (!info.size || info.size > 1024 ** 3 || (archive.size !== undefined && info.size !== archive.size)
    || expected !== undefined && archive.sha256 !== expected))
    throw fail('已归档成片校验不一致，停止预览。',409);
  const controller=new AbortController();
  const stop=()=>controller.abort();
  res.once('close',stop);
  try {
    if (res.destroyed) throw fail('本机视频核对已取消。',409);
    const hash=createHash('sha256');
    const stream=file.createReadStream({start:0,end:info.size-1,autoClose:false,signal:controller.signal});
    for await (const chunk of stream) hash.update(chunk);
    const current=await file.stat();
    if (info.size!==current.size || info.mtimeMs!==current.mtimeMs || info.ctimeMs!==current.ctimeMs ||
        hash.digest('hex')!==(archive ? archive.sha256 : expected))
      throw fail(archive ? '已归档成片校验不一致，停止预览。' : '分镜视频与导入时不同，请重新选择。',409);
    return expected !== undefined;
  } finally { res.off('close',stop); }
}

// Only files inside the uploads directory are exposed, including after symlink resolution.
export async function serveMedia(req, res, uploadDir, requestedPath, archive = null) {
  if (!requestedPath || requestedPath.length > 5000) throw fail('请选择工作台中已上传的素材。', 400);
  const candidate = resolve(requestedPath);
  if (!contained(relative(uploadDir, candidate))) throw fail('只能预览已上传到工作台素材目录的文件。', 403);
  let target;
  try {
    const realRoot = await realpath(uploadDir);
    target = await realpath(candidate);
    if (!contained(relative(realRoot, target))) throw fail('素材路径超出工作台目录。', 403);
  } catch (error) {
    if (error.code === 'ENOENT') throw fail('素材不存在，可能已被移动或删除。', 404);
    throw error;
  }
  const type = mediaTypes[extname(target).toLowerCase()];
  if (!type) throw fail('不支持预览这个文件类型。', 415);
  const file = await open(target, 'r');
  try {
    const stat = await file.stat();
    if (!stat.isFile()) throw fail('素材不是普通文件。', 400);
    let start = 0;
    let end = stat.size - 1;
    const range = req.headers.range;
    const headers = { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Cross-Origin-Resource-Policy': 'same-origin' };
    if (await verifyReviewCopy(req,res,file,stat,type,archive)) headers['X-Doufeng-Video-Verified']='1';
    if (range) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(range);
      if (match && (match[1] || match[2])) {
        if (!match[1]) { const suffix = Number(match[2]); start = suffix > 0 ? Math.max(0, stat.size - suffix) : stat.size; }
        else { start = Number(match[1]); end = match[2] ? Math.min(Number(match[2]), end) : end; }
      }
      if (!match || !(match[1] || match[2]) || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= stat.size) {
        res.writeHead(416, { ...headers, 'Content-Range': `bytes */${stat.size}`, 'Content-Length': 0 }); res.end(); return;
      }
      headers['Content-Range'] = `bytes ${start}-${end}/${stat.size}`;
    }
    headers['Content-Length'] = Math.max(0, end - start + 1);
    res.writeHead(range ? 206 : 200, headers);
    if (req.method === 'HEAD' || stat.size === 0) { res.end(); return; }
    await pipeline(file.createReadStream({ start, end, autoClose: false }), res);
  } finally { await file.close(); }
}
