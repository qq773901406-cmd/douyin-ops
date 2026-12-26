// The home calendar needs links, dates, review state and channel binding.
// Leave paths, full receipts, historical captions and audit events on the
// dedicated queue page. Every row remains available for duplicate detection.
import { browserUploadReview, queueSubmissionEvidence } from '../shared/automation-model.mjs';

const pick = (row, keys) => {
  if (!row) return row;
  const data = {};
  for (const key of keys) if (Object.hasOwn(row,key)) data[key]=row[key];
  return data;
};
const fields = [
  'id','title','status','account','accountChanged','sourceDraftId','sourceProductionId','sourceIssue',
  'contentDeclaration','aiGenerated','modified','approved','submitted','reschedulingRequired','previewOnly',
  'queueArchivedAt','day','date','createdAt','updatedAt','startedAt','finishedAt','reviewedAt','acceptedAt',
  'approvedAt','proposedAt','scheduledAt','submitStartedAt','submittedAt','publishedAt','platformPublishedAt',
  'reconciledAt','reconciledResult','scheduledFor','nextRunAt','uploadStartedAt','uploadedAt'
];
const approvalFields = ['accountId','browserId','accountKey','publishChannel','openApiWorkspace','reviewSince',
  'reviewWorkspace','fromWorkbench','scheduleMode','scheduledAt'];

function deskItem(row) {
  const view=pick(row,fields);
  if (row.status==='pending' && row.sourceDraftId) view.caption=row.caption;
  // Keep safety decisions but never expose the original error, API response
  // or local paths in a compact calendar row.
  const upload = browserUploadReview(row);
  if (upload) view.uploadReview=upload;
  if (queueSubmissionEvidence(row)) view.submissionEvidence=true;
  if (row.approval) view.approval=pick(row.approval,approvalFields);
  if (row.schedule) view.schedule=pick(row.schedule,['at','startAt']);
  if (row.browserUpload) view.browserUpload=pick(row.browserUpload,['startedAt','uploadedAt','effectState']);
  if (row.platformReview) view.platformReview=pick(row.platformReview,['state']);
  for (const key of ['binding','observedSubmission','openApiSubmission','publishedUrl','receipt','platformWorkId'])
    if (row[key]) view[key]=true;
  return view;
}

export function deskQueue(queue) {
  const view=pick(queue,['revision','workspaceMismatch','browserConnected','scheduleProblem','dailyConflict']);
  view.config=pick(queue.config,['enabled','reviewSince','reviewWorkspace','publishChannel','browserId',
    'verifiedAt','accountId','openApiAccountKey','openApiWorkspace']);
  view.openApi=pick(queue.openApi,['ready','accountId','accountKey','needsRefresh','refreshExpiresAt','expiresAt']);
  view.capabilities=pick(queue.capabilities,['creatorPackage']);
  view.scheduler=pick(queue.scheduler,['running','error']);
  view.items=queue.items.map(deskItem);
  return view;
}
