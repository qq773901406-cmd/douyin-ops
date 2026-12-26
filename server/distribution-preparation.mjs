import { createHash, randomUUID } from 'node:crypto';
import { mkdir, copyFile, realpath, stat, lstat, link, unlink, writeFile, readFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { resolve, join, extname, isAbsolute, relative } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { shopPlatforms } from '../workbuddy/connector/lib/shop-products.mjs';
import { hashFile } from '../lib/fs-utils.mjs';
import { draftTopics } from '../shared/automation-model.mjs';
import { fileDeclaration, localVideoHash, workspaceVideoIndex } from '../shared/publish-target.mjs';
import { coverName } from '../shared/video-covers.mjs';
import { distributionCovers, packageCovers } from './distribution-covers.mjs';

const fail = message => Object.assign(new Error(message), { status: 400, code: 'requires_action' });
const checkCancelled = context => { if (context.signal?.aborted) throw Object.assign(new Error('已取消'), { code: 'cancelled' }); };
const MAX_IMAGES = 20;
const MAX_IMAGE_BYTES = 20 * 1024 ** 2;

function findDraft(wb, id) {
  const matches = wb?.drafts?.filter(d=>d?.id===id);
  if (!matches?.length) throw fail('发布草稿需要可读取的本机成片或图片素材。');
  const draft = matches[0];
  if (matches.length!==1 || draft.account && draft.account!==wb.account)
    throw fail('无法确认草稿所属的工作区，请切回原账号核对。');
  return draft;
}

export function videoDeclarations(wb, draft, videoHash, index=workspaceVideoIndex(wb)) {
  const prior = index.declarations.get(videoHash);
  const own = fileDeclaration(draft);
  if (prior && own && prior!==own || draft.aiGenerated===true && draft.contentDeclaration==='external-source')
    throw fail('相同视频的内容声明存在冲突，请先核对原稿。');
  const contentDeclaration = prior || own;
  return {
    ...(contentDeclaration ? {contentDeclaration} : {}),
    ...(contentDeclaration==='ai-generated' ? {aiGenerated:true} : draft.aiGenerated===false ? {aiGenerated:false} : {})
  };
}

async function checkPath(path, directory = false) {
  const info = await lstat(path);
  if (!(directory ? info.isDirectory() : info.isFile()) || relative(path,await realpath(path))!=='')
    throw fail('发布包目录或文件已被替换，请检查原发布包。');
}

// A second request can reuse an already complete manifest, never overwrite
// a different record. On volumes without hard links use exclusive copy.
async function installManifest(path, result) {
  const temp = path+'.'+randomUUID()+'.part';
  await writeFile(temp, JSON.stringify(result, null, 2)+'\n', {flag:'wx'});
  try {
    await link(temp,path).catch(async error=>{
      if (!['ENOSYS','ENOTSUP','EOPNOTSUPP','EPERM','EXDEV'].includes(error.code)) throw error;
      await copyFile(temp,path,constants.COPYFILE_EXCL);
    });
  } finally { await unlink(temp).catch(()=>{}); }
}

export function distributionHandler(runtimeDir, workspace) {
  const validate = input => {
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(k => !['draftId', 'platforms'].includes(k))) throw fail('发布包参数无效。');
    if (typeof input.draftId !== 'string' || !input.draftId || !Array.isArray(input.platforms) || !input.platforms.length || input.platforms.length > 8 || input.platforms.some(p => !Object.hasOwn(shopPlatforms, p))) throw fail('请选择草稿和目标平台。');
    return { draftId: input.draftId, platforms: [...new Set(input.platforms)] };
  };
  return { readOnly: true, validate, async execute(input, context = {}) {
    input = validate(input);
    checkCancelled(context);
    const wb = (await workspace.read()).value, account = wb.account;
    const draft = structuredClone(findDraft(wb,input.draftId));
    const expected = context.expectedSource;
    if (expected && (expected.account!==account || !isDeepStrictEqual(expected.draft,draft)))
      throw fail('工作区或草稿已变化，请刷新后核对。');
    const content = { title: draft.pubTitle || draft.title || '', caption: draft.caption || '', tags: draftTopics(draft), format: draft.format || '视频' };
    if (!['视频','图文'].includes(content.format) || typeof content.title!=='string' || typeof content.caption!=='string')
      throw fail('发布草稿的内容格式错误，请核对标题、正文和素材类型。');
    const isImagePost = content.format === '图文';
    if (isImagePost && draft.images !== undefined && !Array.isArray(draft.images)) throw fail('图文图片清单需要按顺序提供本机图片路径。');
    const sourcePaths = isImagePost && draft.images?.length ? draft.images : [draft.asset];
    if (sourcePaths.length > MAX_IMAGES) throw fail(`图文发布包最多支持 ${MAX_IMAGES} 张图片。`);
    const sources = [];
    for (const path of sourcePaths) {
      checkCancelled(context);
      if (typeof path !== 'string' || !path || !isAbsolute(path) || /^\\\\/.test(path)) throw fail('发布草稿需要可读取的本机成片或图片素材。');
      const source = await realpath(path);
      if (/^\\\\/.test(source)) throw fail('发布素材实际路径不能使用网络共享。');
      const info = await stat(source);
      const allowedExtension = isImagePost ? /\.(png|jpe?g|webp)$/i : /\.(mp4|mov|webm|mkv|m4v|png|jpe?g|webp)$/i;
      if (!info.isFile() || !info.size || info.size > (isImagePost ? MAX_IMAGE_BYTES : 4 * 1024 ** 3) || !allowedExtension.test(source)) throw fail(isImagePost ? '图文素材仅支持 PNG、JPEG、WebP 图片，每张不超过 20 MiB。' : '发布素材格式或大小不支持。');
      sources.push({ source, extension: extname(source).toLowerCase(), bytes: info.size, sha256: await hashFile(source,{signal:context.signal}) });
    }
    const original=sources[0];
    if (!isImagePost && draft.localVideo && (original.sha256!==localVideoHash(draft) ||
        draft.localVideo.size!==undefined && draft.localVideo.size!==original.bytes))
      throw fail('视频与导入时的记录不一致，请核对原片后重新选择。');
    if (expected?.sha256 && expected.sha256!==original.sha256)
      throw fail('交付视频与原任务不匹配，请核对原片。');
    const disclosure = isImagePost ? {} : videoDeclarations(wb,draft,original.sha256);
    Object.assign(content,disclosure);
    const covers = await distributionCovers(runtimeDir,draft,original.sha256,input.platforms,context.signal);
    // Preserve legacy keys for video packages with no extra information.
    const identity = isImagePost ? sources.map(({ extension, bytes, sha256 }) => ({ extension, bytes, sha256 }))
      : covers ? [original.sha256,covers.atMs,...covers.images.map(img=>img.sha256)] : original.sha256;
    const key = createHash('sha256').update(JSON.stringify([input, content, identity])).digest('hex');
    const directory = join(resolve(runtimeDir), 'distribution', key), manifestPath = join(directory, 'manifest.json');
    const files = sources.map((source, index) => ({ path: join(directory, (isImagePost ? `image-${String(index + 1).padStart(3, '0')}` : 'asset') + source.extension), sha256: source.sha256, bytes: source.bytes }));
    const asset = files[0].path, sha256 = files[0].sha256;
    for (const image of covers?.images || []) {
      sources.push(image);
      files.push({path:join(directory,coverName(image.ratio)),sha256:image.sha256,bytes:image.bytes});
    }
    const packages = input.platforms.map(platform => ({ platform, label: shopPlatforms[platform], ...content, asset, sha256,
      ...packageCovers(covers,directory,platform),
      ...(isImagePost ? { images: files.map(file => file.path), imageFiles: files } : {}),
      status: 'awaiting_approval', execution: platform === 'douyin' && content.format === '视频' ? 'approved-douyin-queue' : platform === 'bilibili' && content.format === '视频' ? 'agent-bilibili-workflow' : 'platform-executor-required' }));
    const checkSourceUnchanged = async () => {
      for (const source of sources) {
        checkCancelled(context);
        await checkPath(source.source);
        if (await hashFile(source.source,{signal:context.signal})!==source.sha256)
          throw fail('复制过程中素材发生变化，未建立发布包。');
      }
      const fresh=(await workspace.read()).value;
      if (fresh.account!==account || !isDeepStrictEqual(findDraft(fresh,draft.id),draft) ||
          !isImagePost && !isDeepStrictEqual(videoDeclarations(fresh,draft,original.sha256),disclosure))
        throw fail('准备发布包时工作区、草稿或内容声明已变化，请刷新后核对。');
      checkCancelled(context);
    };
    const summary = `已准备 ${packages.length} 个平台发布包，尚未提交。`;
    const description = createdAt => ({id:key,sourceDraftId:draft.id,createdAt,summary,packages,artifacts:[manifestPath],publicationSubmitted:false});
    const readExisting = async () => {
      await checkPath(manifestPath);
      const text = await readFile(manifestPath, 'utf8');
      let existing;
      try { existing=JSON.parse(text); } catch { throw fail('已有发布包清单损坏，请检查原清单。'); }
      if (typeof existing?.createdAt!=='string' || !Number.isFinite(Date.parse(existing.createdAt)) ||
        !isDeepStrictEqual(existing,description(existing.createdAt)))
        throw fail('已有发布包清单与来源不一致，请检查原清单。');
      for (const file of files) {
        checkCancelled(context);
        let actual;
        try { await checkPath(file.path); actual = await hashFile(file.path,{signal:context.signal}); }
        catch { checkCancelled(context); throw fail('已有发布包的素材缺失或无法读取，请检查原发布包。'); }
        if (actual !== file.sha256) throw fail('已有发布包的素材校验失败，未将损坏副本标记为完成。');
      }
      await checkSourceUnchanged();
      return { status: 'completed', output: { ...existing, reused: true } };
    };
    checkCancelled(context);
    const root = join(resolve(runtimeDir),'distribution');
    await mkdir(root, { recursive:true });
    await checkPath(root,true);
    await mkdir(directory, {recursive:true});
    await checkPath(directory,true);
    const manifest = await lstat(manifestPath).catch(error=>{ if (error.code!=='ENOENT') throw error; });
    if (manifest) return readExisting();
    for (let index = 0; index < sources.length; index++) {
      checkCancelled(context);
      try { await copyFile(sources[index].source, files[index].path, constants.COPYFILE_EXCL); } catch (error) { if (error.code !== 'EEXIST') throw error; }
      await checkPath(files[index].path);
      if (await hashFile(files[index].path,{signal:context.signal}) !== files[index].sha256) throw fail('复制过程中素材发生变化，未建立发布包。');
    }
    await checkSourceUnchanged();
    checkCancelled(context);
    const result = description(new Date().toISOString());
    try { await installManifest(manifestPath,result); }
    catch (error) { if (error.code === 'EEXIST') return readExisting(); throw error; }
    return { status: 'completed', output: result };
  } };
}
