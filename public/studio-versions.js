import { draftTopics } from '../shared/automation-model.mjs';
import { esc } from './workspace-ui.js';

// A one-click text handoff is intentionally narrower than copying a draft.
// Old schedules, generated covers, checks, source IDs and receipts stay put.
export function revisionCopy(draft,info,prior) {
  if (!draft || !prior?.id || prior.id!==info?.original || prior.id===draft.id || prior.format!=='视频' ||
      draft.format!=='视频' || (draft.platform || 'douyin')!==(prior.platform || 'douyin') ||
      draft.sourceProductId || draft.sourceProductIds?.length || draft.sourceProductionId ||
      draft.sourceEditionId || draft.handoffManifestId || prior.sourceProductId || prior.sourceProductIds?.length || prior.sourceProductionId ||
      prior.sourceEditionId || prior.handoffManifestId) return {};
  const patch={};
  const title=String(prior.pubTitle || prior.title || '').trim();
  if ((!draft.pubTitle?.trim() || draft.pubTitle===info.defaultTitle) && title && title!==draft.pubTitle && title.length<=120)
    patch.pubTitle=title;
  if (!draft.caption?.trim() && typeof prior.caption==='string' && prior.caption.trim() && prior.caption.length<=5000)
    patch.caption=prior.caption;
  const tags=draftTopics(prior);
  if (!draftTopics(draft) && tags && tags.length<=5000) patch.hashtags=tags;
  return patch;
}

export function versionPanel(info) {
  if (!info) return '';
  const link=(id,label)=>'<button type="button" class="text-link" data-plan="edit" data-id="'+esc(id)+'">'+label+'</button>';
  return '<div class="studio-version" data-version="'+esc(info.label)+'"><strong>'+esc(info.label)+'</strong>'+
    '<span>'+esc(info.title)+'</span>'+
    (info.notice?'<p>'+esc(info.notice)+'</p>':'')+
    (info.original?link(info.original,'查看上一版'):'')+
    (info.next?link(info.next,'查看后续成片'):'')+
    (info.projectId?'<button type="button" class="text-link" data-open-video="'+esc(info.projectId)+'">查看修订项目</button>':'')+'</div>';
}
