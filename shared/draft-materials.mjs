import { videoAttachment } from './local-video.mjs';
import { draftPublishCopy } from './automation-model.mjs';
import { coverForPlatform } from './video-covers.mjs';

export function managedVideo(row) {
  return !!(row?.sourceProductionId || row?.sourceEditionId || row?.handoffManifestId ||
    /^ai-video-[\da-f-]{36}$/iu.test(row?.id));
}

export function canExportMaterials(draft) {
  return (draft?.format || '视频') === '视频' && ['douyin','bilibili'].includes(draft?.platform || 'douyin') &&
    !managedVideo(draft) && !!videoAttachment(draft?.asset,draft?.localVideo);
}

const clean = s => (s || '').trim().replace(/\r\n?/gu,'\n');
const count = s => [...s].length;
const platforms = ['douyin','bilibili'];
export function materialPlatforms(target) {
  return target==='both' ? platforms.slice() : platforms.includes(target) ? [target] : [];
}
export function materialImages(images,target) {
  const selected = materialPlatforms(target);
  return images.filter(row=>selected.some(key=>coverForPlatform(row.ratio,key)));
}

// Prefer the author's own tag list. Only explicit hashtags are inferred
// from prose. Never treat a fragment from a URL as a topic.
export function materialTags(draft) {
  const raw=draft.hashtags ?? draft.topics ?? draft.tags;
  const seen=new Set(), tags=[];
  function add(name) {
    const tag=name.trim().normalize('NFC');
    const key=tag.normalize('NFKC').toLowerCase();
    if (key && !seen.has(key)) { tags.push(tag); seen.add(key); }
  }
  if (Array.isArray(raw)) {
    for (const tag of raw) for (const name of tag.split(/[#＃,，、;；\n]/u)) add(name);
  } else if (typeof raw==='string') {
    for (const name of raw.replace(/https?:\/\/\S+/giu,'').split(/[\s#＃,，、;；]/u)) add(name);
  }
  if (!tags.length) {
    const body=clean(draft.caption).replace(/https?:\/\/\S+/giu,'');
    for (const [,tag] of body.matchAll(/[#＃]([^\s#＃，。！？、,.!?:：；;（）()【】「」《》“”‘’"'<>]+)/gu)) add(tag);
  }
  return tags;
}

export function materialCopies(draft) {
  const raw=draft.hashtags ?? draft.topics ?? draft.tags;
  if ([draft.pubTitle,draft.title,draft.caption].some(v=>v!=null && typeof v!=='string') ||
      raw!=null && typeof raw!=='string' && (!Array.isArray(raw) || raw.some(v=>typeof v!=='string')))
    throw new Error('标题、正文或标签格式异常，请先编辑保存这份草稿。');
  const title=(clean(draft.pubTitle)||clean(draft.title)).replace(/\n+/gu,' ').normalize('NFC');
  const description=clean(draft.caption).normalize('NFC');
  if (!title) throw new Error('请先补充草稿标题。');
  const copy=draftPublishCopy(draft), tags=materialTags(draft);
  const douyin=[], bilibili=[];
  if (!copy.title) douyin.push('请核对标题里的特殊字符。');
  else if (copy.shortened) douyin.push('已按工作台送审规则缩短标题，完整标题仍在原稿中。');
  if (copy.captionLength>1000) douyin.push('文案和话题超过 1000 字，请在发布前精简。');
  if (count(title)>80) bilibili.push('标题超过 80 字，请在投稿前精简。');
  if (count(description)>2000) bilibili.push('简介超过 2000 字，请在投稿前精简。');
  if (!tags.length || tags.length>10 || tags.some(tag=>count(tag)>20))
    bilibili.push('请在投稿前核对标签，建议 1–10 个，每个最多 20 字。');
  return {
    douyin:{ title:copy.title,body:copy.caption,notes:douyin },
    bilibili:{ title,body:description,tags,notes:bilibili }
  };
}
