import { join, resolve } from 'node:path';
import { savedHandoffItem } from './jimeng-publish-handoff.mjs';
import { check, readGeneration, reason, timestamp } from './jimeng-generation.mjs';

const publicationStates = new Set(['pending', 'approved', 'running', 'submitting', 'submitted', 'published', 'uncertain', 'failed', 'missed', 'cancelled']);
const base = { readOnly: true, generationObservationFresh: false };

async function publicationStatus(files, manifest, runtimeDir) {
  if (!manifest.publicationState) return { publication: 'unverified' };
  let record;
  try { record = await files.json(manifest.publicationState); }
  catch (error) { if (error.code === 'ENOENT') return { publication: 'no-receipt' }; throw error; }
  check(record.version === 1 && record.manifestId === manifest.id, '发布回执与当前清单不一致。');
  if (record.pendingOperation && record.queueItemId == null) return { publication: 'uncertain' };
  if (record.queueItemId == null) {
    // A legacy receipt can warn about a submission, but cannot establish
    // publication or approval without a matching item in the local queue.
    return { publication: ['running', 'submitting', 'submitted', 'uncertain'].includes(record.status) ? record.status : 'unverified' };
  }
  try {
    const queue = await files.json(join(resolve(runtimeDir), 'automation', 'queue.json'));
    const item = savedHandoffItem(manifest, record, queue);
    const publication = publicationStates.has(item.status) ? item.status : 'unverified';
    const info = { publication, queueVerified: true, scheduledAt: timestamp(item.scheduledAt),
      ...(record.pendingOperation && { handoffResponseMissing: true }),
      schedulerEnabled: typeof queue.config?.enabled === 'boolean' ? queue.config.enabled : null };
    if (item.platformReview || item.platformWorkId || item.platformUrl || item.platformTrackingRef) {
      const review = item.platformReview, observedAt = timestamp(item.platformObservedAt);
      check(['published', 'submitted', 'uncertain', 'failed'].includes(publication)
        && item.platformTrackingRef === `queue:${item.id}` && item.platform === 'douyin'
        && typeof item.platformWorkId === 'string' && /^\d{1,32}$/.test(item.platformWorkId)
        && item.platformUrl === `https://www.douyin.com/video/${item.platformWorkId}`
        && observedAt && observedAt === timestamp(review?.observedAt)
        && ['published', 'pending', 'rejected', 'unknown'].includes(review?.state), '作品绑定或审核记录需要核实。');
      info.review = { state: review.state, observedAt, url: item.platformUrl };
    }
    return info;
  } catch {
    return { publication: 'uncertain', publicationIssue: '交接回执、正式队列或作品绑定未能对应，请核对原记录，禁止重发。' };
  }
}

export async function inspectJimengWorkflow(runtimeDir) {
  const checkedAt = new Date().toISOString();
  try {
    const generation = await readGeneration(runtimeDir);
    if (!generation) return { ...base, checkedAt, available: false };
    const { files, state, policy, manifest, shots } = generation;
    const paused = state.lastManualCheck?.fiveHourAutomation === 'PAUSED' || state.lastManualCheck?.status === 'ended-at-user-request';
    const publication = await publicationStatus(files, manifest, runtimeDir);
    await files.verifySnapshot();
    return { ...base, checkedAt, available: true, recordedAt: timestamp(state.updatedAt), pausedAsRecorded: paused,
      sourceCount: shots.filter(shot => shot.sourceVerified).length, shots, ...publication,
      nextEligibleAt: timestamp(state.nextEligibleAt), policyVersion: policy.version };
  } catch (error) {
    return { ...base, checkedAt, available: true, issue: reason(error) };
  }
}
