import { join } from 'node:path';
import { deskReader } from './desk-reads.mjs';
import { JsonStore } from '../workbuddy/connector/lib/json-store.mjs';
import { studioVersions } from '../shared/studio-versions.mjs';
import { canEditPublication, draftPublishCopy, inReviewWindow, validatePublishText } from '../shared/automation-model.mjs';
import { fileDeclaration, isDouyinVideoDraft, localVideoHash, workspaceVideoIndex } from '../shared/publish-target.mjs';

const linked = '已有提交、发布或作品关联记录，请核对原作，避免重复投稿。';
const altered = '原稿的视频、平台或内容声明已更改，请回到发布计划核对。';
const knownHash = row => row.approval?.sha256 || row.localImport?.sha256 || row.localDraftSha256 || row.expectedDraftSha256;
const changed = '原视频草稿与收稿批次不一致，请核对发布计划。';
const unavailable = '暂时无法核对原稿和抖音作品关联，已阻止投稿。请检查本机记录。';
const editionId = /^ai-video-([\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12})$/i;

// A manual association can prevent another upload. It is not an upload receipt
// and must never promote a pending copy to "published" or change its approval.
export function publicationIndex(runtimeDir, wb, ledger) {
  const drafts = new Map(), runs = new Map(), ambiguous = new Set();
  const recorded = new Set(), associated = new Set();
  for (const d of wb.drafts || []) {
    if (!d?.id) continue;
    if (drafts.has(d.id)) ambiguous.add(d.id);
    drafts.set(d.id, d);
  }
  for (const p of ledger.growth || []) {
    for (const o of p.observations || []) if (o.runId && o.workId) associated.add(o.runId);
    if (p.coast?.poll?.runId) associated.add(p.coast.poll.runId);
    for (const h of p.coast?.history || []) if (h.runId) associated.add(h.runId);
  }
  for (const r of ledger.runs) {
    if (runs.has(r.id)) throw new Error('收稿批次重复。');
    runs.set(r.id, r);
    if (associated.has(r.id) && r.draftId) recorded.add(r.draftId);
  }
  const { linkedHashes, declarations } = workspaceVideoIndex(wb, recorded);
  for (const r of runs.values()) {
    if (!r.checksums?.video || !wb.account || r.account !== wb.account) continue;
    if (associated.has(r.id) || recorded.has(r.draftId)) linkedHashes.add(r.checksums.video);
    if (r.status === 'accepted' && drafts.get(r.draftId)?.aiGenerated) declarations.set(r.checksums.video, 'ai-generated');
  }
  const lookup = (item, sha256 = knownHash(item)) => {
    const id = item.sourceDraftId, d = drafts.get(id);
    const runId = editionId.exec(id || '')?.[1] || d?.sourceEditionId;
    if (recorded.has(id) || linkedHashes.has(sha256) || associated.has(runId)) return linked;
    if (ambiguous.has(id)) return changed;
    if (d?.account && d.account !== wb.account) return '请切回草稿所属的工作区账号。';
    const required = declarations.get(sha256);
    if (required && item.contentDeclaration !== required)
      return required === 'ai-generated' ? '该视频与本机 AI 稿件相同，请保留原作的 AI 生成声明。'
        : '该视频与本机转载稿件相同，请保留原作的站外来源声明。';
    if (!runId) {
      if (d && (!isDouyinVideoDraft(d) || d.localVideo && (!localVideoHash(d) || sha256 && localVideoHash(d) !== sha256) ||
        fileDeclaration(d) && fileDeclaration(d) !== item.contentDeclaration)) return altered;
      return '';
    }
    const r = runs.get(runId);
    if (!r || r.status !== 'accepted' || !d || r.draftId !== id || d.sourceEditionId !== r.id || d.sourceProductionId)
      return changed;
    if (!r.account || wb.account !== r.account) return '当前工作区账号与收稿账号不同，请切回原账号。';
    if (d.asset !== join(runtimeDir, 'uploads', r.id + '-edition.mp4') || !r.checksums?.video ||
      (sha256 && sha256 !== r.checksums.video) || d.format !== '视频' || d.platform !== 'douyin' ||
      d.aiGenerated !== true || d.contentDeclaration !== 'ai-generated' || item.aiGenerated !== true ||
      item.contentDeclaration !== 'ai-generated') return '原稿素材、平台或 AI 声明已变化，请核对发布计划。';
    if (linkedHashes.has(r.checksums.video)) return linked;
    return '';
  };
  lookup.required = (item, sha256 = knownHash(item)) =>
    !item.approval && !item.contentDeclaration && !item.aiGenerated ? declarations.get(sha256) : undefined;
  lookup.draftReview=(item,sha256,queue)=>draftReview(wb,item,sha256,queue);
  return lookup;
}

// Only the editor of a matched local queue copy may retrieve changed text.
// Never send the parent draft, paths, notes, receipts or cover records.
function draftReview(wb,item,sha256,queue) {
  if (!item.sourceDraftId || !wb.account || !sha256 || sha256!==knownHash(item) ||
      !canEditPublication(item) || !isDouyinVideoDraft(item)) return;
  const matches=wb.drafts?.filter(row=>row?.id===item.sourceDraftId);
  if (matches?.length!==1) return;
  const [d]=matches;
  if (d.account && d.account!==wb.account || !isDouyinVideoDraft(d) || localVideoHash(d)!==sha256 ||
      d.sourceEditionId || d.sourceProductionId || d.handoffManifestId || d.sourceProductId ||
      d.sourceProductIds?.length || editionId.test(d.id)) return;
  const result={};
  if (d.sourceMediaTaskId) {
    const queued=new Set(queue.flatMap(row=>row.sourceDraftId ? [row.sourceDraftId]:[]));
    const info=studioVersions(wb,queued).get(d.id);
    if (info?.notice) result.notice=info.notice;
  }
  const {title,caption,shortened}=draftPublishCopy(d);
  if (title!==item.title || caption!==item.caption) {
    try {
      const text=validatePublishText(title,caption);
      if (text.title!==item.title) result.title=text.title;
      if (text.caption!==item.caption) result.caption=text.caption;
      if (shortened && result.title) result.shortened=true;
    } catch { result.issue='发布计划中的文案不符合送审长度，请回到草稿检查。'; }
  }
  if (Object.keys(result).length) return result;
}

// The workbench supplies validated stores. Standalone recovery tools also
// need to consult any existing on-disk records, without starting a scheduler.
async function readIndex(service, read = deskReader()) {
  const dir = join(service.directory, '..');
  const workspace = service.workspace || new JsonStore(join(dir, 'workbench.json'), {});
  const editions = service.editions || new JsonStore(join(dir, 'autopilot', 'ledger.json'), { runs: [] });
  try {
    const [{value:wb}, {value:ledger}] = await Promise.all([read(workspace), read(editions)]);
    return publicationIndex(dir, wb, ledger);
  } catch {
    // Do not leak paths or the contents of a damaged ledger into the UI.
    return () => unavailable;
  }
}

function inspect(lookup, item, sha256, suggest) {
  const required = suggest && lookup.required?.(item, sha256);
  return { required, message: lookup(required ? { ...item, contentDeclaration: required } : item, sha256) };
}

export async function reviewPublicationSource(service,item,sha256,{suggestDeclaration=false,queue}={}) {
  const lookup=await readIndex(service);
  const {message,required}=inspect(lookup,item,sha256,suggestDeclaration);
  if (message) throw Object.assign(new Error(message), { status:409, code:'PUBLICATION_SOURCE' });
  const review=queue && lookup.draftReview?.(item,sha256,queue);
  return {required:required || '',review};
}

export async function checkPublicationSource(service,item,sha256,options) {
  return (await reviewPublicationSource(service,item,sha256,options)).required;
}

export async function projectPublicationSources(service, items, config, read) {
  const active = row => (row.status === 'approved' || canEditPublication(row)) && inReviewWindow(row,config);
  if (!items.some(row => active(row) && (row.sourceDraftId || knownHash(row)))) return items;
  const issue = await readIndex(service, read);
  return items.map(row => {
    const sourceIssue = active(row) && inspect(issue, row, knownHash(row), canEditPublication(row)).message;
    return sourceIssue ? { ...row, sourceIssue } : row;
  });
}
