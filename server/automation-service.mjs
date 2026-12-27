import { requireResult } from './motion-guide.mjs';
import { chmod, mkdir, readFile, stat, realpath, copyFile, unlink } from 'node:fs/promises';
import { constants } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { createHash, randomUUID } from 'node:crypto';
import { basename, extname, isAbsolute, join } from 'node:path';
import { videoFileName } from '../shared/local-video.mjs';
import { JsonStore } from '../workbuddy/connector/lib/json-store.mjs';
import { reservationWait } from '../lib/bsk-window-guard.mjs';
import {
  defaultAutomation, normalizeAutomation, scheduleSuggestions, shanghaiDay, queueSubmittedOn, publishGraceMinutes, scheduleElapsed,
  draftPublishCopy, matchingLocalVideo, validatePublishText, validateContentDeclaration, canEditPublication, browserUploadReview,
  needsPublicationReview, needsManualReview, blocksQueuePublication, queueDeliveryConflict, queueSubmissionEvidence, reservesPublication, dailyRunReservesVideo, dailyRunStatuses, dailyPreview, dailyPublicationUnclear,
  inReviewWindow, validReviewDay, channelMatches, openApiText, reviewedForSchedule,
  canArchivePublication, activeQueueCount, activeQueueLimit, archiveBatchLimit
} from '../shared/automation-model.mjs';
import { DouyinPublisher } from './douyin-publisher.mjs';
import { startScheduler, stopScheduler } from './scheduler-lifecycle.mjs';
import { idleSchedule } from './idle-schedule.mjs';
import { claimPublication } from './publication-claim.mjs';
import { saveObservationResult } from './observation-write.mjs';
import { acquirePublicationLease, livePublicationOwner, releasePublicationResources } from './publication-lease.mjs';
import { reviewSubmission } from './douyin-openapi-review.mjs';
import { workLink, recordInterruptedUpload, conflictingReceipt } from './douyin-work-receipt.mjs';
import { reviewWorkDecision, withReconciliation } from './douyin-reconciliation.mjs';
import { hashFile, isInside } from '../lib/fs-utils.mjs';
import { verifyPublicationFile } from '../lib/publication-file.mjs';
import { checkPublicationSource, projectPublicationSources, reviewPublicationSource } from './edition-publication.mjs';
import { deskReader } from './desk-reads.mjs';
import { importLocalVideo, importedVideo, localVideoDirectory } from './automation-import.mjs';
import { addScannedVideos, checkInbox, draftInbox, maxVideoBytes, scanVideoFolder, videoExtensions } from './automation-scan.mjs';

const error = (message, status = 400) => Object.assign(new Error(message), { status });
class DailyConstraintsError extends Error {
  constructor(message = '每日生产记录格式异常，已停止排期。') {
    super(message);
    this.status = 409;
  }
}
const stamp = () => new Date().toISOString();
const localCopy = item => item.localImport?.sha256 || item.localDraftSha256;
const expectedVideoHash = item => localCopy(item) || item.expectedDraftSha256;
const TICK_INTERVAL_MS = 15000;
const observedDigest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const observedText = (value, label) => {
  if (typeof value !== 'string' || !value.trim() || value.length > 2000) throw error(`${label}需要非空文本，最长 2000 字。`);
  return value.trim();
};
function observedWorkUrl(value, required = false) {
  if (!value && !required) return '';
  const url = workLink(value);
  if (!url) throw error('请提供本条真实的 https://www.douyin.com/video/数字编号 作品链接。');
  return url;
}
async function readObservedEvidence(path, title) {
  if (typeof path !== 'string' || !isAbsolute(path) || /^\\\\/.test(path)) throw error('观察证据需要本机 JSON 的完整路径。');
  const source = await realpath(path), info = await stat(source);
  if (/^\\\\/.test(source) || extname(source).toLowerCase() !== '.json' || !info.isFile() || !info.size || info.size > 4 * 1024 ** 2) throw error('观察证据必须是非空、至多 4 MiB 的本机 JSON 文件。');
  const raw = await readFile(source); let value;
  try { value = JSON.parse(raw.toString('utf8').replace(/^\uFEFF/, '')); } catch { throw error('观察证据不是有效 JSON。'); }
  const observation = value?.observation ?? value;
  if (!observation || typeof observation !== 'object' || Array.isArray(observation)
    || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(observation.observation_id || '')
    || typeof observation.text !== 'string' || !/^@vom \d+/m.test(observation.text) || !/RootWebArea\b/.test(observation.text)
    || !observation.text.normalize('NFC').includes(title.normalize('NFC')) || value.truncated === true || observation.truncated === true) throw error('需要完整 BrowserSkill observation_id 和含本条标题的可见 DOM 文本。');
  // These checks establish the evidence format, not platform truth. The caller
  // must inspect the current draft, video preview and publication settings.
  return { source, sha256: createHash('sha256').update(raw).digest('hex'), observationId: observation.observation_id };
}
function log(state, id, message) { state.events.push({ id: randomUUID(), itemId: id || '', at: stamp(), message }); state.events = state.events.slice(-300); }
function declarationFor(input, item = {}) {
  const previous = validateContentDeclaration(item.contentDeclaration);
  const explicit = Object.hasOwn(input, 'contentDeclaration') && input.contentDeclaration !== undefined;
  const declaration = explicit ? validateContentDeclaration(input.contentDeclaration) : (previous || (item.aiGenerated === true || input.aiGenerated === true ? 'ai-generated' : ''));
  if ((previous === 'ai-generated' || item.aiGenerated === true || input.aiGenerated === true) && declaration !== 'ai-generated') throw error('AI 视频必须保留 AI 生成声明，不能移除或改为其他声明。');
  if (previous && declaration !== previous) throw error('必须保留原有内容声明，不能移除或替换。');
  return declaration;
}

const receiptConflict = '队列中有结果不明或与状态不符的上传、投稿凭据，请先核实原记录。';
function requireClearReceipts(state) {
  if (state.items.some(row => row.status !== 'uncertain' && blocksQueuePublication(row, state.config))) throw error(receiptConflict, 409);
}
function pauseConflictingQueue(state) {
  const row = state.items.find(item => blocksQueuePublication(item, state.config));
  if (!row) return false;
  // Keep the complete row for reconciliation, including any approval that
  // would otherwise expire or be cleared by an account change.
  state.config.enabled = false;
  log(state, row.id, '自动发布已暂停。' + receiptConflict);
  return true;
}

export class AutomationService {
  constructor(runtimeDir) {
    this.runtimeDir = runtimeDir;
    this.directory = join(runtimeDir, 'automation'); this.mediaDir = join(this.directory, 'media');
    this.store = new JsonStore(join(this.directory, 'queue.json'), defaultAutomation(), normalizeAutomation);
    this.publisher = new DouyinPublisher({ runtimeDir }); this.timer = null; this.busy = false; this.lastError = ''; this.stopping = false;
  }
  async snapshot({ allowScheduleError = false, read } = {}) {
    const current = await (read ? read(this.store) : this.store.read());
    let slots;
    try {
      slots = await this.scheduleSlots(current.value.items, current.value.config);
    } catch (problem) {
      // The workbench must still be able to display history and pause the queue.
      // All execution, approval and programmatic schedule checks remain strict.
      if (!allowScheduleError || !(problem instanceof DailyConstraintsError)) throw problem;
      slots = { suggestedAt: '', readySuggestedAt: '', dailyConflict: true, scheduleProblem: problem.message };
    }
    const items = await projectPublicationSources(this, current.value.items, current.value.config, read);
    return { ...current.value, items, revision: current.revision, ...slots,
      capabilities: { contentDeclaration: true, whenReadySchedule: true, expectedAssetHash: true },
      scheduler: { running: !!this.timer && !this.lastError, busy: this.busy, error: this.lastError,
        ...(this.windowWait && current.value.config.enabled ? { windowWait: this.windowWait } : {}),
        ...(this.executionWait && current.value.config.enabled ? { executionWait: this.executionWait } : {}),
        checkSeconds: 15, lateMinutes: publishGraceMinutes } };
  }
  // The planner needs only draft links, never the full queue, file paths,
  // publishing credentials, approval snapshots or a live browser probe.
  async draftStatus() {
    const read = deskReader();
    const [{ value: queue, revision }, workspace] = await Promise.all([read(this.store), read(this.workspace)]);
    const account = workspace?.value?.account;
    const expected = queue.config.openApiWorkspace || queue.config.reviewWorkspace;
    if (!account || expected && expected !== account)
      return { revision, items: [], workspaceMismatch: true };
    const ids = new Set(workspace.value.drafts.map(row => row.id));
    const matching = queue.items.filter(row => row.sourceDraftId && ids.has(row.sourceDraftId));
    const projected = await projectPublicationSources(this, matching, queue.config, read);
    return {
      revision, account, enabled: !!queue.config.enabled, official: queue.config.publishChannel === 'openapi',
      items: projected.map(row => ({
        id: row.id, sourceDraftId: row.sourceDraftId, status: row.status,
        ...(row.scheduledAt && row.status === 'approved' ? { scheduledAt: row.scheduledAt } : {}),
        ...(row.queueArchivedAt ? { archived: true } : {}),
        ...(row.sourceIssue ? { sourceIssue: true } : {}),
        ...(!inReviewWindow(row, queue.config) ? { historical: true } : {}),
        ...(needsManualReview(row) ? { needsReview: true } : {})
      }))
    };
  }
  async readySlot(items, config, now = Date.now()) {
    return (await this.scheduleSlots(items, config, now)).readySuggestedAt;
  }
  async scheduleSlots(items, config, now = Date.now()) {
    const daily = await this.dailyConstraints(config.accountId);
    const reservations = items.filter(item => !config.accountId || !item.approval?.accountId || item.approval.accountId === config.accountId);
    return { ...scheduleSuggestions(reservations, config.dailyTime, now, daily.days), dailyConflict: daily.blocked };
  }
  async update(revision, change) {
    if (typeof revision !== 'string') throw error('请先刷新自动发布页面，再执行操作。', 428);
    return this.store.update(change, revision);
  }
  async settings(input, revision) {
    let folder = String(input.folder || '').trim();
    if (folder) {
      if (!isAbsolute(folder) || /^\\\\/.test(folder)) throw error('请填写本机磁盘上的文件夹完整路径。');
      folder = await realpath(folder).catch(() => { throw error('视频文件夹不存在或无法读取。'); });
      if (!(await stat(folder)).isDirectory()) throw error('请选择文件夹。');
      checkInbox(folder, this.directory);
    }
    const dailyTime = String(input.dailyTime || '');
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(dailyTime)) throw error('请选择有效的每日时间。');
    const browserId = String(input.browserId || '').trim().slice(0, 200);
    await this.update(revision, async state => {
      await this.requireEditingWorkspace(state.config);
      if (state.items.some(i => i.status === 'running')) throw error('有视频正在执行，请完成或暂停后再更改设置。', 409);
      if (state.config.publishChannel === 'openapi' && browserId) throw error('官方通道不使用浏览器，请刷新设置。', 409);
      const changed = state.config.folder !== folder || state.config.dailyTime !== dailyTime || state.config.browserId !== browserId;
      if (changed) {
        requireClearReceipts(state);
        state.config.enabled = false;
        for (const item of state.items.filter(i => i.status === 'approved')) { item.status = 'pending'; item.approval = null; item.scheduledAt = ''; item.message = '设置已变更，请重新审批。'; }
        if (state.config.browserId !== browserId) { state.config.accountId = ''; state.config.verifiedAt = ''; }
      }
      Object.assign(state.config, { folder, dailyTime, browserId }); log(state, '', '已保存自动发布设置；变更后的内容需重新审批。');
    });
  }
  async browsers() { return this.publisher.browsers(); }
  async bindOpenApi(input, revision) {
    if (!this.openApi || input.confirmed !== true) throw error('请先核对官方发布账号。');
    const workspace = (await this.workspace?.read())?.value?.account;
    if (!workspace?.trim()) throw error('请先选择工作区账号。');
    const pending = input.pending === true;
    if (!pending) await this.openApi.check(input.accountId, input.accountKey);
    await this.update(revision, async state => {
      const c = state.config;
      requireClearReceipts(state);
      if (state.items.some(i => ['approved', 'running', 'uncertain'].includes(i.status)))
        throw error('请先处理已审批、执行中或结果不明的任务，不能移交旧审批。', 409);
      if (!await this.matchesWorkspace(c) || workspace !== (await this.workspace.read()).value.account)
        throw error('工作区已变化，请核对后再绑定。', 409);
      if (pending) {
        if (c.publishChannel || input.workspaceAccount !== workspace) throw error('请核对当前工作区和发布通道。', 409);
      } else {
        if (c.accountId && c.accountId !== input.accountId) throw error('授权抖音号与原发布目标不一致，已阻止切换。', 409);
        await this.openApi.check(input.accountId, input.accountKey);
        c.accountId = input.accountId;
      }
      Object.assign(c, { publishChannel: 'openapi', openApiWorkspace: workspace, browserId: '',
        openApiAccountKey: pending ? '' : input.accountKey, verifiedAt: pending ? '' : stamp() });
      log(state, '', pending ? '已切换到 OpenAPI，等待应用授权和账号绑定。' : '已绑定官方 OpenAPI 账号，只有在豆蜂手动批准并排期的作品才会投稿。');
    });
  }
  async connect(revision) {
    const { value, revision: actual } = await this.store.read();
    if (revision !== actual) throw error('设置已有更新，请刷新。', 409);
    if (value.config.publishChannel) throw error('官方通道不通过浏览器绑定账号。', 409);
    if (!value.config.browserId) throw error('请先选择并保存用于发布的浏览器。');
    await this.requireEditingWorkspace(value.config);
    requireClearReceipts(value);
    const account = await this.publisher.inspectAccount(value.config.browserId);
    await this.update(revision, async state => {
      await this.requireEditingWorkspace(state.config);
      if (state.items.some(i => i.status === 'running')) throw error('正在发布时不能重新绑定账号。', 409);
      if (state.config.accountId && state.config.accountId !== account.accountId) {
        state.config.enabled = false;
        for (const item of state.items.filter(i => i.status === 'approved')) { item.status = 'pending'; item.approval = null; item.scheduledAt = ''; item.message = '账号已变更，请重新审批。'; }
      }
      state.config.accountId = account.accountId; state.config.verifiedAt = stamp();
      log(state, '', `已识别抖音号 ${account.accountId}，审批时请确认此账号。`);
    });
    return account;
  }
  async scan(revision) {
    const { value, revision: actual } = await this.store.read();
    if (revision !== actual) throw error('设置已有更新，请刷新。', 409);
    if (!value.config.folder) throw error('请先设置视频文件夹。');
    await this.requireEditingWorkspace(value.config);
    const scan = await scanVideoFolder(value.config.folder, this.directory);
    let result;
    await this.update(revision, async state => {
      await this.requireEditingWorkspace(state.config);
      result = addScannedVideos(state, scan);
      log(state, '', `扫描完成，新增 ${result.added} 条待审批视频，已有 ${result.existing} 条，跳过 ${result.skipped.length} 条。`);
    });
    return result;
  }
  async importVideo(req, parameters) {
    return importLocalVideo(this, req, parameters, log);
  }
  async organize(input, revision) {
    const { action, ids, confirmed } = input || {};
    if (!['archive', 'restore'].includes(action) || confirmed !== true || !Array.isArray(ids) ||
        !ids.length || ids.length > archiveBatchLimit || new Set(ids).size !== ids.length ||
        ids.some(id => typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id)) ||
        Object.keys(input).some(key => !['action', 'ids', 'confirmed'].includes(key)))
      throw error('请核对本次整理的队列记录，单次最多 500 条。');
    const restoring = action === 'restore';
    const saved = await this.update(revision, async state => {
      await this.requireEditingWorkspace(state.config);
      const byId = new Map(state.items.map(item => [item.id, item]));
      const rows = ids.map(id => byId.get(id));
      if (rows.some(row => !row || !!row.queueArchivedAt !== restoring || !canArchivePublication(row)))
        throw error('记录已变化，或仍有排期、执行、待审核或待核实的任务。未整理任何记录，请刷新后核对。', 409);
      if (restoring && activeQueueCount(state.items) + rows.length > activeQueueLimit)
        throw error('恢复后队列将超过 2000 条，请先归档其他记录再恢复。', 409);
      const at = stamp();
      for (const row of rows) {
        if (restoring) delete row.queueArchivedAt;
        else row.queueArchivedAt = at;
      }
      log(state, rows.length === 1 ? rows[0].id : '', `已${restoring ? '恢复' : '归档'} ${rows.length} 条队列记录。原文件、发布状态和回执均保留。`);
      return { action, count: rows.length };
    });
    return saved.result;
  }
  async importDraft(input, revision, verifyCopy) {
    const { value, revision: actual } = await this.store.read();
    if (revision !== actual) throw error('队列已有更新，请刷新后导入。', 409);
    await this.requireEditingWorkspace(value.config);
    const draftId = String(input?.draftId || '');
    const managed = !value.config.folder;
    if (managed && !draftId.trim()) throw error('本机送审需要有效的工作台草稿编号。');
    if (draftId && value.items.some(i => i.sourceDraftId === draftId)) throw error('该草稿已在自动发布队列中，请查看原记录。', 409);
    if (activeQueueCount(value.items) >= activeQueueLimit) throw error('队列已达到 2000 条，请先归档历史记录。');
    const asset = String(input?.asset || '').trim();
    if (!asset || !isAbsolute(asset)) throw error('草稿缺少有效的素材路径。');
    const ext = extname(asset).toLowerCase();
    if (!videoExtensions.has(ext)) throw error('草稿素材不是受支持的视频文件（MP4 / MOV / WebM）。');
    const source = await realpath(asset).catch(() => { throw error('草稿素材不存在或无法读取。'); });
    const info = await stat(source).catch(() => { throw error('草稿素材不存在或无法读取。'); });
    if (!info.isFile() || !info.size || info.size > maxVideoBytes) throw error('草稿素材无效或过大。');
    const { title, caption } = draftPublishCopy(input, basename(source, extname(source)));
    const content = validatePublishText(title, caption);
    const contentDeclaration = declarationFor(input);
    const checked = Object.hasOwn(input, 'expectedDraftSha256');
    if (checked && matchingLocalVideo(value.items,input.expectedDraftSha256,value.config.accountId))
      throw error('相同成片已有队列记录，请先查看原记录。未更改声明或重复送审。', 409);
    const { folder, removeIfUnused } = managed
      ? { folder: await localVideoDirectory(this.directory, true), removeIfUnused: async () => {} }
      : await draftInbox(value.config.folder, this.directory);
    const target = join(folder, `${randomUUID()}${ext}`);
    try { await copyFile(source, target, constants.COPYFILE_EXCL); }
    catch (problem) { await removeIfUnused(); throw problem; }
    try {
      await requireResult(target,error);
      const localDraftSha256 = managed || checked ? await hashFile(target) : undefined;
      if (checked && input.expectedDraftSha256 !== localDraftSha256)
        throw error('成片内容已变化，未送审。请重新选择视频并核对。', 409);
      if ((managed || checked) && localDraftSha256 !== await hashFile(source))
        throw error('送审副本与原稿不一致，请核对成片后再试。', 409);
      const copied = await stat(target);
      const original = await stat(source);
      if (!copied.isFile() || copied.size !== info.size || original.size !== info.size ||
          original.mtimeMs !== info.mtimeMs || original.ino !== info.ino || await realpath(asset) !== source)
        throw error('复制期间草稿视频已变化，请核对源文件后重新送审。', 409);
      const originalName = checked && videoFileName(input.originalFileName);
      const incoming = {
        id: randomUUID(), sourceDraftId: draftId, sourcePath: target,
        fileName: originalName && extname(originalName).toLowerCase() === ext ? originalName : managed ? basename(source) : basename(target),
        sourceSize: copied.size, sourceMtime: copied.mtimeMs, ...(managed ? { localDraftSha256 } : {}),
        ...(checked && !managed ? { expectedDraftSha256: localDraftSha256 } : {}),
        title: content.title, caption: content.caption, contentDeclaration, ...(input.aiGenerated === true ? { aiGenerated: true } : {}),
        status: 'pending', scheduledAt: '', approval: null, createdAt: stamp(), message: '已从工作台草稿导入，请预览并审批。'
      };
      await this.update(revision, async state => {
        if (draftId && state.items.some(i => i.sourceDraftId === draftId)) throw error('该草稿已在自动发布队列中。', 409);
        if ((checked || managed) && matchingLocalVideo(state.items,localDraftSha256,state.config.accountId))
          throw error('相同成片已有队列记录，请先查看原记录。未更改声明或重复送审。', 409);
        if (activeQueueCount(state.items) >= activeQueueLimit) throw error('队列已达到 2000 条，请先归档历史记录。');
        // An upload or the workspace may change while the file is being copied.
        // Validate the actual pending copy before it becomes visible in the queue.
        if (verifyCopy) await verifyCopy(target);
        await this.sourceFile(incoming, state.config.folder);
        await this.requireEditingWorkspace(state.config);
        state.items.push(incoming);
        log(state, incoming.id, `已从工作台草稿导入「${content.title}」，请在每日自动发布中预览并审批。`);
      });
      return { added: true, id: incoming.id };
    } catch (problem) {
      // A write can commit before lock cleanup reports an error. Preserve any
      // copy referenced by the saved queue.
      try {
        await this.store.update(async state => {
          if (state.items.some(item => item.sourcePath === target || item.approval?.asset === target)) return;
          await unlink(target);
        });
      } catch (cleanupError) {
        if (cleanupError.code !== 'ENOENT') console.warn('草稿导入副本清理未完成：', cleanupError?.message || cleanupError);
      }
      await removeIfUnused();
      throw problem;
    }
  }
  async sourceFile(item, folder) {
    if (localCopy(item)) return importedVideo(this.directory, item);
    if (!folder) throw error('请先设置视频文件夹。');
    const root = await realpath(folder), file = await realpath(item.sourcePath).catch(() => { throw error('原视频已移动或删除，请重新扫描。'); });
    if (!isInside(root, file) || !videoExtensions.has(extname(file).toLowerCase())) throw error('视频不在当前选定文件夹内。');
    const info = await stat(file);
    if (!info.isFile() || info.size !== item.sourceSize || info.mtimeMs !== item.sourceMtime) throw error('视频文件已变化，请重新扫描并审批新版本。');
    return file;
  }
  async edit(id, input, revision) {
    const content = validatePublishText(input.title, input.caption);
    // Folder scans do not have an import checksum. A new immutable label
    // must be checked against the actual bytes before taking the write lock.
    let proof;
    if (input.contentDeclaration) {
      const before = await this.store.read();
      if (before.revision !== revision) throw error('队列已变化，请刷新后核对。', 409);
      const row = before.value.items.find(i => i.id === id);
      if (row && !row.contentDeclaration && canEditPublication(row) && !expectedVideoHash(row)) {
        const proposed = declarationFor(input, row);
        const path = await this.sourceFile(row, before.value.config.folder);
        const sha256 = await hashFile(path);
        if (input.expectedSha256 !== undefined && input.expectedSha256 !== sha256)
          throw error('视频与预览版本不一致，请重新核对声明。', 409);
        proof = { path, sha256, proposed };
      }
    }
    await this.update(revision, async state => {
      const item = state.items.find(i => i.id === id);
      if (item?.observedSubmission) throw error('本条已有观察续交意图，不能编辑或解除提交保护。', 409);
      if (needsPublicationReview(item)) throw error('请先核实草稿和投稿结果，不能覆盖原审批。', 409);
      if (!canEditPublication(item)) throw error('请先撤销批准，或选择待审批条目。', 409);
      if (!inReviewWindow(item, state.config)) throw error('历史任务仅供查看和核实，不能编辑。', 409);
      await this.requireEditingWorkspace(state.config);
      const contentDeclaration = declarationFor(input, item);
      if (proof && (proof.path !== await this.sourceFile(item,state.config.folder) || contentDeclaration !== proof.proposed))
        throw error('视频或声明已变化，请刷新后重新核对。', 409);
      if (item.sourceDraftId || expectedVideoHash(item) || proof)
        await checkPublicationSource(this, { ...item, contentDeclaration }, proof?.sha256);
      Object.assign(item, content, { contentDeclaration, status: 'pending', approval: null, scheduledAt: '', message: '' }); log(state, id, '已保存待审批内容。');
    });
  }
  async matchesWorkspace(config) {
    const expected = config.openApiWorkspace || config.reviewWorkspace;
    return !expected || (await this.workspace?.read())?.value?.account === expected;
  }
  async requireEditingWorkspace(config) {
    // Standalone local draft tools do not have a workbench store. All approval
    // and dispatch paths independently require the actual workspace binding.
    if (this.workspace && !await this.matchesWorkspace(config))
      throw error('工作区账号已变化，请切回发布队列绑定的工作区后再操作。', 409);
  }
  async reviewAsset(id, revision, signal, { suggestDeclaration = false, includeDraft = false } = {}) {
    if (!revision) throw error('请重新打开预览，核对视频版本。', 428);
    const current = await this.store.read();
    if (current.revision !== revision) throw error('队列已变化，请刷新后重新预览。', 409);
    const { items, config } = current.value;
    const item = items.find(row => row.id === id);
    if (!item) throw error('视频条目不存在。', 404);
    if (!canEditPublication(item) || !inReviewWindow(item, config) || !await this.matchesWorkspace(config))
      throw error('当前作品或账号无法重新审批，请核对原记录。', 409);
    const path = await this.sourceFile(item, config.folder);
    await requireResult(path,error);
    const sha256 = await hashFile(path, { signal });
    if (expectedVideoHash(item) && sha256 !== expectedVideoHash(item))
      throw error('本机副本与导入时的视频不一致，已阻止审批。', 409);
    if (path !== await this.sourceFile(item, config.folder) || (await this.store.read()).revision !== revision)
      throw error('视频或队列已变化，请刷新后重新预览。', 409);
    const {required:requiredDeclaration,review} = await reviewPublicationSource(this,item,sha256,{
      suggestDeclaration,queue:includeDraft ? items : undefined
    });
    const match = items.find(row => row.id !== id && reservesPublication(row) &&
      row.approval?.accountId === config.accountId && row.approval?.sha256 === sha256);
    const daily = await this.dailyConstraints(config.accountId);
    const duplicate = !!match || daily.hashes.has(sha256);
    const record = match ? match.id : daily.hashes.get(sha256);
    // The UI can jump to the matching receipt without returning any file path.
    signal?.throwIfAborted();
    if (review && (!await this.matchesWorkspace(config) || (await this.store.read()).revision!==revision))
      throw error('工作区或队列已变化，请刷新后重新核对草稿。',409);
    return { sha256, duplicate, ...(!duplicate && review ? {draftReview:review}:{}), ...(requiredDeclaration ? { requiredDeclaration } : {}),
      ...(record ? { record, page: match ? 'automation' : 'production' } : {}) };
  }
  async approve(id, input, revision, fromWorkbench = false) {
    if (input.reviewed !== true) throw error('请先确认视频、文案、账号和排期。');
    const requestId = input.requestId;
    if (requestId !== undefined && (!fromWorkbench || typeof requestId !== 'string' ||
        !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(requestId)))
      throw error('本次审批编号无效，请重新打开预览。');
    const expectedSha256 = input.expectedSha256;
    if (expectedSha256 !== undefined && (typeof expectedSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(expectedSha256))) throw error('验收视频 SHA256 必须是 64 位小写十六进制。');
    const current = await this.store.read(); if (current.revision !== revision) throw error('队列已有更新，请刷新后审批。', 409);
    const { config, items } = current.value, item = items.find(i => i.id === id);
    if (requestId && items.some(row => row.approval?.requestId === requestId ||
        row.reconciliationHistory?.some(log => log.previous?.approval?.requestId === requestId)))
      throw error('此审批请求已有记录，请先刷新核对，不能重复审批。', 409);
    if (item?.observedSubmission) throw error('本条已有观察续交意图，不能重新审批。', 409);
    if (needsPublicationReview(item)) throw error('请先核实草稿和投稿结果，不能再次批准。', 409);
    if (!canEditPublication(item)) throw error('此条目不能再次批准。', 409);
    const official = config.publishChannel === 'openapi';
    if (config.reviewSince || official) {
      if (fromWorkbench !== true) throw error('仅允许在豆蜂工作台手动批准排期。', 403);
      if (!inReviewWindow(item, config)) throw error('历史任务不能重新审批，请核实原记录。', 409);
      if (!await this.matchesWorkspace(config)) throw error('工作区账号已变化，不能批准排期。', 409);
      if (input.scheduleMode && input.scheduleMode !== 'daily-time') throw error('请在工作台确认每日排期。');
    }
    const content = validatePublishText(input.title, input.caption);
    const contentDeclaration = declarationFor(input, item);
    if (item.sourceDraftId || expectedVideoHash(item)) await checkPublicationSource(this, { ...item, contentDeclaration });
    let route;
    if (official) {
      if (!this.openApi || !config.verifiedAt || !config.openApiAccountKey || input.publishChannel !== 'openapi' ||
        input.accountKey !== config.openApiAccountKey) throw error('请先在工作台绑定并确认 OpenAPI 目标账号。', 409);
      if (item.contentDeclaration || contentDeclaration || item.aiGenerated) throw error('OpenAPI 暂不能核实该作品的内容声明，禁止省略声明投稿。', 409);
      if (item.sourceSize > maxVideoBytes) throw error('视频超过 OpenAPI 的 4 GB 上限。');
      route = { publishChannel: 'openapi', accountKey: config.openApiAccountKey, openApiWorkspace: config.openApiWorkspace,
        text: openApiText(content), privateStatus: 0 };
      await this.openApi.check(config.accountId, config.openApiAccountKey);
    } else if (input.publishChannel || !config.accountId || !config.verifiedAt || !config.browserId)
      throw error('请先检查浏览器并识别目标抖音号。');
    const scheduleMode = input.scheduleMode === undefined ? 'daily-time' : input.scheduleMode;
    if (!['daily-time', 'when-ready'].includes(scheduleMode)) throw error('自动发布排期方式无效。');
    const slots = await this.scheduleSlots(items, config);
    if (slots.dailyConflict) throw error('每日生产正在启用或有结果待核实，请先在每日生产页面处理。', 409);
    const scheduledAt = scheduleMode === 'when-ready' ? slots.readySuggestedAt : slots.suggestedAt;
    if (input.scheduledAt !== scheduledAt || input.accountId !== config.accountId) throw error('账号或建议排期已变化，请重新查看审批内容。', 409);
    const file = await this.sourceFile(item, config.folder);
    await mkdir(this.mediaDir, { recursive: true });
    const asset = join(this.mediaDir, randomUUID() + extname(file).toLowerCase());
    let copied = false, committed = false;
    try {
      await copyFile(file, asset, constants.COPYFILE_EXCL);
      copied = true;
      await this.sourceFile(item, config.folder);
      await requireResult(asset,error);
      const sha256 = await hashFile(asset);
      if (expectedVideoHash(item) && sha256 !== expectedVideoHash(item))
        throw error('本机副本与导入时的视频不一致，已阻止审批。', 409);
      if (expectedSha256 !== undefined && sha256 !== expectedSha256) throw error('视频 SHA256 与验收授权不一致，未批准发布。', 409);
      if (sha256 !== await hashFile(file)) throw error('复制期间视频发生变化，请重新扫描。');
      await this.update(revision, async state => {
        if (Date.parse(scheduledAt) <= Date.now() + 15000) throw error('距离排期太近，请刷新后重新安排。');
        await this.checkDailyProduction(config.accountId, shanghaiDay(Date.parse(scheduledAt)), sha256);
        if (state.items.some(i => i.id !== id && reservesPublication(i) && i.approval?.sha256 === sha256 && i.approval?.accountId === config.accountId)) throw error('相同视频已在该账号的队列或发布记录中，已阻止重复发布。');
        const target = state.items.find(i => i.id === id);
        if (!await this.matchesWorkspace(state.config)) throw error('工作区账号在复制期间发生了变化，请重新核对。', 409);
        await checkPublicationSource(this, { ...target, contentDeclaration }, sha256);
        for (const key of ['startedAt', 'submitStartedAt', 'finishedAt', 'evidence', 'publishedUrl', 'openApiReview', 'browserUpload', 'reconciledAt', 'reconciledResult']) delete target[key];
        Object.assign(target, content, { contentDeclaration, scheduleMode, status: 'approved', scheduledAt, approvedAt: stamp(), message: '', approval: { sha256, asset, accountId: config.accountId, browserId: config.browserId, title: content.title, caption: content.caption, contentDeclaration, scheduleMode, scheduledAt } });
        if (requestId) target.approval.requestId = requestId;
        if (config.reviewSince || official) {
          Object.assign(target.approval, { fromWorkbench: true, reviewSince: config.reviewSince, reviewWorkspace: config.reviewWorkspace }, route);
          if (!reviewedForSchedule(target, config)) throw error('审批时间或排期无效，请重新核对。', 409);
        }
        log(state, id, `已批准，计划 ${scheduledAt} 发布到抖音号 ${config.accountId}。`);
      });
      committed = true;
    } finally {
      // The rename can succeed even if releasing the queue lock then fails.
      // Preserve the approved copy if a durable reference cannot be ruled out.
      if (copied && !committed) {
        const saved = await this.store.read().catch(() => null);
        if (saved && !saved.value.items.some(row => row.approval?.asset === asset)) await unlink(asset).catch(() => {});
      }
    }
  }
  async cancel(id, revision) {
    await this.update(revision, async state => {
      const item = state.items.find(i => i.id === id);
      if (item?.observedSubmission) throw error('本条已有观察续交意图，不能撤销或解除提交保护。', 409);
      if (item?.status !== 'approved' || queueDeliveryConflict(item)) throw error('只能撤销尚未执行的已批准排期，请先核实结果。', 409);
      await this.requireEditingWorkspace(state.config);
      item.status = 'pending'; item.approval = null; item.scheduledAt = ''; item.message = '已撤销批准，可重新编辑。'; log(state, id, item.message);
    });
  }
  async reconcile(id, input, revision) {
    if (!['published', 'not-published'].includes(input.result) || input.confirmed !== true) throw error('请先到抖音核实后选择结果。');
    await withReconciliation(this, verify => this.update(revision, async state => {
      const item = state.items.find(i => i.id === id);
      if (item?.observedSubmission) throw error('本条已有观察续交意图，请使用 finish-observed-submit 保存同一意图的真实回执。', 409);
      if (!needsPublicationReview(item)) throw error('此记录不需要人工核实。', 409);
      await this.requireEditingWorkspace(state.config);
      const url = await reviewWorkDecision(this, 'queue', state.items, item, input);
      await verify();
      const at = stamp();
      if (input.result === 'published') {
        item.publishedUrl = url;
        item.status = 'published'; item.message = '用户已核实发布结果。';
      } else {
        if (browserUploadReview(item) && input.draftCleared !== true)
          throw error('请先确认没有本条草稿、定时作品或审核中的投稿。', 409);
        // Keep the old execution even after a future approval replaces the
        // current receipt. Do not carry an obsolete work ID into the next run.
        const keys = ['approvedAt', 'approval', 'startedAt', 'submitStartedAt', 'finishedAt', 'message', 'status',
          'scheduledAt', 'browserUpload', 'uploadStartedAt', 'uploadedAt', 'submittedAt', 'submitted', 'receipt',
          'evidence', 'openApiReview', 'openApiAttempts', 'openApiSubmission', 'platformWorkId', 'platformUrl',
          'platformReview', 'platformObservedAt', 'uploadReview', 'submissionEvidence', 'receiptConflict'];
        const previous = Object.fromEntries(keys.filter(key => Object.hasOwn(item, key)).map(key => [key, item[key]]));
        (item.reconciliationHistory ??= []).push({ at, result: input.result, previous, draftCleared: input.draftCleared === true });
        for (const key of keys) delete item[key];
        item.status = 'pending'; item.approval = null; item.scheduledAt = '';
        item.message = inReviewWindow(item, state.config) ? '用户确认未发布，需重新审批后执行。' : '用户确认未发布，保留为历史记录。';
      }
      item.reconciledAt = at; item.reconciledResult = input.result;
      log(state, id, item.message);
    }));
  }
  async saveObservedEvidence(source) {
    const directory = join(this.directory, 'evidence');
    await mkdir(directory, { recursive: true });
    const path = join(directory, `${randomUUID()}.json`);
    await copyFile(source.source, path, constants.COPYFILE_EXCL);
    if (await hashFile(path) !== source.sha256 || await hashFile(source.source) !== source.sha256) {
      await unlink(path); throw error('浏览器观察证据复制期间发生变化。');
    }
    await chmod(path, 0o444);
    return { kind: 'browser-observation-json', path, sha256: source.sha256, observationId: source.observationId, readOnly: true };
  }
  // Bookkeeping only: the caller has recovered and inspected the SAME platform
  // draft. Neither method starts the scheduler or calls a browser/publisher.
  async beginObservedSubmit(id, input, revision) {
    if (!input || ['reviewed', 'draftVideoConfirmed', 'noSubmissionObserved', 'publicVisible', 'immediateVisible'].some(key => input[key] !== true)) throw error('请先实际核实原草稿视频预览、完整文案、AI 声明、公开可见和立即发布，确认尚未投稿。');
    const content = validatePublishText(input.title, input.caption);
    const authorization = observedText(input.authorization, '本条既有用户授权'), note = observedText(input.note, '原草稿恢复与核实说明');
    if (!/^[a-f0-9]{64}$/.test(input.expectedSha256 || '')) throw error('需要本条验收视频的 SHA256。');
    if (this.busy || this.stopping) throw error('发布执行器尚未完全退出，不能登记续交意图。', 409);
    const release = await this.lease();
    try {
      await this.checkDailyProduction(input.accountId, shanghaiDay(Date.now()), input.expectedSha256);
      const saved = await this.update(revision, async state => {
        const item = state.items.find(row => row.id === id), a = item?.approval;
        if (!item || item.queueArchivedAt || item.status !== 'failed' || item.submitStartedAt || item.observedSubmission) throw error('仅允许尚无提交意图的原 failed 条目登记一次观察续交；已有意图不能重试。', 409);
        if (!/浏览器步骤 fill 未完成/.test(item.message || '') || !/reason=cooperation_sync_required/.test(item.message) || !/effectState=unknown/.test(item.message)) throw error('只允许已核实的 fill 协作中断恢复原草稿，不能恢复上传或其他未知步骤。', 409);
        if (queueSubmissionEvidence(item) || item.reconciledAt || item.reconciledResult) throw error('本条已有平台作品、提交证据或核实记录，不能新增提交意图。', 409);
        if (state.config.publishChannel || a?.publishChannel) throw error('官方通道不允许通过浏览器续交。', 409);
        if (state.config.enabled || !state.config.verifiedAt || state.config.accountId !== input.accountId || state.config.browserId !== input.browserId) throw error('发布必须保持暂停，当前已核验账号和浏览器必须与本次一致。', 409);
        if (!a || a.accountId !== input.accountId || a.browserId !== input.browserId || a.sha256 !== input.expectedSha256
          || a.title !== content.title || a.caption !== content.caption || item.title !== a.title || item.caption !== a.caption
          || validateContentDeclaration(input.contentDeclaration) !== validateContentDeclaration(a.contentDeclaration)
          || validateContentDeclaration(item.contentDeclaration) !== validateContentDeclaration(a.contentDeclaration)
          || a.scheduledAt !== item.scheduledAt || !Number.isFinite(Date.parse(a.scheduledAt))
          || (a.scheduleMode || 'daily-time') !== (item.scheduleMode || 'daily-time')) throw error('原审批、账号、浏览器、文案、AI 声明或素材哈希不一致。', 409);
        if (state.items.some(row => row.id !== id && (blocksQueuePublication(row, state.config) || ['approved', 'running'].includes(row.status)))) throw error('还有其他已批准、运行中或结果不明的条目，不能续交。', 409);
        if (state.items.some(row => row.id !== id && row.approval?.accountId === a.accountId && row.approval?.sha256 === a.sha256 && reservesPublication(row))) throw error('同账号相同视频已有提交或发布记录，不能重复续交。', 409);
        const today = shanghaiDay(Date.now());
        if (state.items.some(row => row.id !== id && row.approval?.accountId === a.accountId && ['submitted', 'published'].includes(row.status) && shanghaiDay(Date.parse(row.submitStartedAt || row.startedAt || row.scheduledAt)) === today)) throw error('该账号今天已有提交记录，不能再次续交。', 409);
        const asset = await realpath(a.asset);
        if (!isInside(await realpath(this.mediaDir), asset) || await hashFile(asset) !== a.sha256 || await hashFile(await this.sourceFile(item, state.config.folder)) !== a.sha256) throw error('原视频或审批素材副本的 SHA256 已变化。', 409);
        await checkPublicationSource(this, item, a.sha256);
        const source = await readObservedEvidence(input.evidenceJson, item.title);
        const proof = await this.saveObservedEvidence(source);
        const at = stamp();
        const previousExecution = Object.fromEntries(['status', 'startedAt', 'submitStartedAt', 'finishedAt', 'message', 'evidence', 'publishedUrl'].filter(key => Object.hasOwn(item, key)).map(key => [key, structuredClone(item[key])]));
        item.observedSubmission = { intentId: randomUUID(), actor: 'agent-browser', startedAt: at, approvalHash: observedDigest(a), sourceDraftId: item.sourceDraftId || '', accountId: a.accountId, browserId: a.browserId, sha256: a.sha256, authorization, note, evidence: proof, previousExecution, outcome: null, receipts: [] };
        item.status = 'running'; item.startedAt = at; item.submitStartedAt = at;
        delete item.finishedAt;
        item.message = '已记录同一草稿的单次观察续交意图；调度保持暂停，结果不明时禁止再次点击或重试。';
        log(state, id, item.message);
        return structuredClone(item);
      });
      return saved.result;
    } finally { await release(); }
  }
  async finishObservedSubmit(id, input, revision) {
    if (!input || !['submitted', 'published', 'uncertain'].includes(input.status) || typeof input.intentId !== 'string') throw error('需要同一 intentId 和 submitted/published/uncertain 结果。');
    const note = observedText(input.note, '本条实际平台观察结果');
    const url = observedWorkUrl(input.url, input.status === 'published');
    const release = await this.lease();
    try {
      const saved = await this.update(revision, async state => {
        const item = state.items.find(row => row.id === id), intent = item?.observedSubmission;
        if (!item || !intent || intent.intentId !== input.intentId || intent.actor !== 'agent-browser' || !['running', 'uncertain', 'submitted', 'published'].includes(item.status)) throw error('没有可收束的同一观察续交意图，不能补造提交过程。', 409);
        if (state.config.enabled) throw error('发布调度必须保持暂停才能保存观察续交结果。', 409);
        if (state.config.accountId !== intent.accountId || state.config.browserId !== intent.browserId) throw error('当前账号或浏览器绑定已变化，不能归档到不同绑定。', 409);
        if (observedDigest(item.approval) !== intent.approvalHash || item.submitStartedAt !== intent.startedAt || (item.sourceDraftId || '') !== intent.sourceDraftId) throw error('审批或提交意图绑定已变化，不能归档到另一任务。', 409);
        const existingUrl = intent.receipts.findLast(receipt => receipt.url)?.url || '';
        if (url && existingUrl && url !== existingUrl || item.publishedUrl && url && observedWorkUrl(item.publishedUrl) !== url) throw error('作品链接与本意图已有回执不一致。', 409);
        if (url) await reviewWorkDecision(this, 'queue', state.items, item, { result: 'published', url });
        if (item.status === 'published' && input.status !== 'published' || item.status === 'submitted' && input.status === 'uncertain') throw error('已确认的提交或发布结果不能降级。', 409);
        const source = await readObservedEvidence(input.evidenceJson, item.title);
        if (intent.outcome === input.status && (url || existingUrl) === existingUrl) return structuredClone(item);
        const proof = await this.saveObservedEvidence(source), at = stamp();
        await release.verify();
        const receipt = { actor: 'agent-browser', intentId: intent.intentId, status: input.status, observedAt: at, evidence: proof, note, ...(url ? { url } : {}) };
        intent.outcome = input.status; intent.receipts.push(receipt);
        item.status = input.status; item.finishedAt = at; item.message = note;
        item.evidence = { ...proof, actor: 'agent-browser', observedAt: at, intentId: intent.intentId };
        if (url) item.publishedUrl = url;
        log(state, id, `观察续交回执 ${input.status}：${note}`);
        return structuredClone(item);
      });
      return saved.result;
    } finally { await release(); }
  }
  async toggle(enabled, revision, options = {}) {
    if (typeof enabled !== 'boolean') throw error('开关值无效。');
    if (enabled && (!this.timer || this.stopping)) throw error('本地调度服务尚未就绪，请先处理页面错误并重新启动豆蜂。', 503);
    await this.update(revision, async state => {
      const c = state.config;
      if (enabled) {
        requireClearReceipts(state);
        const daily = await this.dailyConstraints(c.accountId);
        if (daily.blocked || state.items.some(i => i.status === 'approved' && daily.days.has(shanghaiDay(Date.parse(i.scheduledAt)))))
          throw error('每日生产正在启用、结果待核实或已占用审批日期，请先检查每日生产。', 409);
      }
      if (enabled && options.reviewSince !== undefined) {
        if (!validReviewDay(options.reviewSince) || options.reviewSince > shanghaiDay(Date.now()) ||
            typeof options.workspaceAccount !== 'string' || !options.workspaceAccount.trim()) throw error('请核对审批起始日期和工作区账号。');
        if (c.reviewSince && (c.reviewSince > options.reviewSince || c.reviewWorkspace !== options.workspaceAccount)) throw error('不能回退审批起始日或更换工作区。', 409);
        c.reviewSince = options.reviewSince;
        c.reviewWorkspace = options.workspaceAccount;
      }
      if (enabled && (c.reviewSince || c.publishChannel)) {
        if (!c.folder && state.items.some(item => localCopy(item) && !item.queueArchivedAt && inReviewWindow(item, c))) {
          await localVideoDirectory(this.directory);
        } else if (!(await stat(c.folder).catch(() => null))?.isDirectory()) throw error('请先核验视频文件夹。');
        if (c.publishChannel === 'openapi') {
          if (!this.openApi) throw error('OpenAPI 服务不可用。');
          if (c.openApiAccountKey) await this.openApi.check(c.accountId, c.openApiAccountKey);
        } else if (!c.accountId || !c.browserId || !c.verifiedAt) throw error('请先核验发布账号、浏览器和视频文件夹。');
        if (!await this.matchesWorkspace(c)) throw error('工作区账号已变化，无法开启调度。', 409);
        if (state.items.some(i => i.status === 'approved' && (!reviewedForSchedule(i, c) || Date.parse(i.scheduledAt) <= Date.now()))) throw error('存在未在工作台确认或已过期的排期，请先核实。', 409);
      } else if (enabled && (!c.accountId || !c.browserId || !state.items.some(i => i.status === 'approved' && Date.parse(i.scheduledAt) > Date.now()))) throw error('请先识别账号，并批准至少一条未来的视频排期。');
      if (enabled && state.items.some(i => ['running', 'uncertain'].includes(i.status))) throw error('请先处理正在执行或结果待核实的任务。');
      state.config.enabled = enabled;
      log(state, '', !enabled ? '已暂停；若已点击发布，仍会保存该次结果。' : c.reviewSince ? `自动发布已开启，仅执行 ${c.reviewSince} 起在豆蜂手动批准的排期。` : '每日自动发布已开启。');
    });
    if (enabled) this.lastError = '';
    this.executionWait = this.windowWait = '';
  }
  async preview(id) {
    const { value } = await this.store.read(), item = value.items.find(i => i.id === id);
    if (!item) throw error('视频条目不存在。', 404);
    if (item.approval?.asset && (!canEditPublication(item) || !inReviewWindow(item, value.config))) {
      const file = await realpath(item.approval.asset); if (!isInside(await realpath(this.mediaDir), file)) throw error('审批素材路径无效。');
      return { directory: this.mediaDir, path: file };
    }
    const path = await this.sourceFile(item, value.config.folder);
    const directory = localCopy(item) ? await localVideoDirectory(this.directory) : await realpath(value.config.folder);
    return { directory, path };
  }
  lease() { return acquirePublicationLease(this.directory, this.store); }
  async dailyLedger() {
    let daily;
    try { daily = JSON.parse(await readFile(join(this.directory, '..', 'daily-production', 'state.json'), 'utf8')); }
    catch (problem) {
      if (problem.code === 'ENOENT') return { runs: [] };
      throw new DailyConstraintsError('每日生产记录无法读取，请检查后再发布。');
    }
    if (daily?.version !== 1 || !Array.isArray(daily.runs) ||
        daily.config !== undefined && typeof daily.config?.enabled !== 'boolean') throw new DailyConstraintsError();
    if (daily.runs.some(run => !run || typeof run !== 'object')) throw new DailyConstraintsError();
    return daily;
  }
  async dailyConstraints(accountId) {
    const daily = await this.dailyLedger();
    const days = new Set(), hashes = new Map();
    let blocked = !!daily.config?.enabled;
    for (const run of daily.runs) {
      if (!dailyRunStatuses.includes(run?.status) ||
          run.previewOnly !== undefined && typeof run.previewOnly !== 'boolean' ||
          run.binding?.accountId != null && typeof run.binding.accountId !== 'string') throw new DailyConstraintsError();
      if (accountId && run.binding?.accountId && run.binding.accountId !== accountId) continue;
      if (dailyPreview(run)) {
        if (dailyPublicationUnclear(run)) blocked = true;
        continue;
      }
      if (['selecting', 'rendering', 'publishing'].includes(run.status) || dailyPublicationUnclear(run)) blocked = true;
      if (!dailyRunReservesVideo(run)) continue;
      if (run.sha256) hashes.set(run.sha256, run.id);
      if (!validReviewDay(run.day) || run.submitStartedAt &&
          (typeof run.submitStartedAt !== 'string' || !Number.isFinite(Date.parse(run.submitStartedAt))))
        throw new DailyConstraintsError('每日生产发布日期无法确认，已停止排期。');
      days.add(run.day);
      if (run.submitStartedAt) days.add(shanghaiDay(Date.parse(run.submitStartedAt)));
    }
    return { blocked, days, hashes };
  }
  async checkDailyProduction(accountId, day = shanghaiDay(Date.now()), sha256) {
    const daily = await this.dailyConstraints(accountId);
    if (sha256 && daily.hashes.has(sha256)) throw error('每日生产已有同账号相同视频的上传或投稿记录，已阻止重复发布。', 409);
    if (daily.blocked || daily.days.has(day))
      throw Object.assign(error('每日生产正在启用、结果待核实或当天已提交视频，请先在每日生产页面查看。', 409), { code: 'DAILY_PLAN_CONFLICT' });
  }
  async start() {
    return startScheduler(this, { intervalMs: TICK_INTERVAL_MS, initialize: active => this.recoverScheduler(active),
      tick: () => this.tick(), onError: problem => { this.lastError = problem.message; } });
  }
  async recoverScheduler(active, { monitoring = false } = {}) {
    const { value } = await this.store.read();
    // A manually observed submission can outlive the command that recorded
    // its intent. A regular poll must leave it to the matching receipt.
    const interrupted = item => item.status === 'running' && (!monitoring || !item.observedSubmission);
    if (active() && value.items.some(interrupted)) {
      // Hold the same lease as tick(); a separate check followed by a write can
      // otherwise mark another server's newly started publication as interrupted.
      const release = await this.lease();
      try {
        await this.store.update(async state => {
          await release.verify();
          if (!active() || !state.items.some(interrupted)) return;
          state.config.enabled = false;
          for (const item of state.items.filter(interrupted)) {
            item.status = 'uncertain';
            item.message = '上次服务在执行期间中断，请到抖音核实，系统不会重复提交。';
            log(state, item.id, item.message);
          }
        });
      } finally {
        await release();
      }
    }
  }
  stop() { return stopScheduler(this); }
  async tick() {
    if (this.busy || this.stopping) return;
    const idle = this.timer && !this.lastError ? await idleSchedule(this) : null;
    if (idle?.skip || this.busy || this.stopping) return;
    this.busy = true; let release, target, windowReservation, expected, outcome;
    try {
      const read = await this.store.read(), now = Date.now();
      this.windowWait = '';
      this.executionWait = '';
      if (this.stopping) return;
      if (read.value.items.some(item => item.status === 'running' && !item.observedSubmission)) {
        if (!await livePublicationOwner(this.directory))
          await this.recoverScheduler(() => !this.stopping, { monitoring: true });
        return;
      }
      if (!read.value.config.enabled) { await idle?.defer(); return; }
      if (read.value.items.some(item => blocksQueuePublication(item, read.value.config))) {
        release = await this.lease();
        await this.store.update(async state => {
          await release.verify();
          if (!this.stopping && state.config.enabled) pauseConflictingQueue(state);
        });
        return;
      }
      let due = Infinity;
      for (const item of read.value.items) {
        if (item.status !== 'approved') continue;
        const scheduled = Date.parse(item.scheduledAt);
        if (!Number.isFinite(scheduled)) throw error('已批准任务缺少有效的执行时间，已停止本轮调度。', 409);
        due = Math.min(due, scheduled);
      }
      if (due > now) {
        if (read.value.config.publishChannel && read.value.items.some(i => i.status === 'submitted' && i.evidence?.kind === 'douyin-openapi'))
          await reviewSubmission(this, now);
        else await idle?.defer(due);
        return;
      }
      release = await this.lease();
      if (this.stopping) return;
      // Finalize expired approvals even when the other scheduler still
      // occupies the day. Never start a task in this cleanup-only pass.
      const canStart = read.value.items.some(i => i.status === 'approved' &&
        Date.parse(i.scheduledAt) <= now && !scheduleElapsed(Date.parse(i.scheduledAt), now));
      if (canStart) await this.checkDailyProduction(read.value.config.accountId);
      if (this.stopping) return;
      // Reserve before moving an approval to running. A busy preview or an
      // unresolved close can defer an untouched approval, never a submission.
      if (canStart && !read.value.config.publishChannel && this.publisher.windows) {
        try { windowReservation = await this.publisher.windows.acquire(undefined, { reserve: true }); }
        catch (problem) {
          if (!['BROWSER_WINDOW_BUSY', 'BROWSER_CLEANUP_PENDING'].includes(problem.code)) throw problem;
          this.windowWait = problem.message;
          return;
        }
      }
      const claimed = await claimPublication(this.store, async state => {
        await release.verify();
        if (windowReservation) {
          this.windowWait = await reservationWait(windowReservation);
          if (this.windowWait) return;
        }
        if (this.stopping || !state.config.enabled || JSON.stringify(read.value.config) !== JSON.stringify(state.config)) return;
        if (pauseConflictingQueue(state)) return;
        const workspaceMatches = await this.matchesWorkspace(state.config);
        if (this.stopping) return;
        if (!workspaceMatches || state.items.some(i => i.status === 'approved' && !reviewedForSchedule(i, state.config))) {
          state.config.enabled = false;
          log(state, '', '工作区账号或人工审批记录不匹配，已暂停自动发布。');
          return;
        }
        const now = Date.now();
        for (const item of state.items.filter(i => i.status === 'approved' && scheduleElapsed(Date.parse(i.scheduledAt),now))) {
          item.status = 'missed';
          item.message = shanghaiDay(now)!==shanghaiDay(Date.parse(item.scheduledAt))
            ? '原排期已跨日，已跳过。请重新审批安排下次时间。'
            : `超过排期 ${publishGraceMinutes} 分钟，已跳过。请重新审批安排下次时间。`;
          log(state, item.id, item.message);
        }
        if (state.items.some(i => ['running', 'uncertain'].includes(i.status))) { state.config.enabled = false; return; }
        const item = state.items.find(i => i.status === 'approved' && Date.parse(i.scheduledAt) <= now);
        if (!canStart || !item || (!state.config.publishChannel && this.publisher.windows && !windowReservation)) return;
        if (queueSubmittedOn(state, item.approval.accountId, shanghaiDay(now))) {
          item.status = 'missed'; item.message = '该账号今天已有自动发布记录，请重新排期。'; log(state, item.id, item.message); return;
        }
        item.status = 'running'; item.startedAt = stamp(); item.message = '正在检查账号和视频。'; log(state, item.id, item.message);
        return structuredClone(item);
      }, {
        verify: release.verify,
        interrupt(state, claim) {
          const item = state.items.find(row => row.id === claim.id);
          item.status = 'failed'; item.finishedAt = stamp();
          item.message = '执行记录已保存，但未收到写入确认。未开始上传或投稿，已暂停发布。';
          state.config.enabled = false;
          log(state, item.id, item.message);
        }
      });
      target = claimed.result;
      if (!target) return;
      const verifyAsset = () => verifyPublicationFile(this.mediaDir, target.approval.asset, target.approval.sha256, '已批准的视频副本发生变化，已停止。');
      await verifyAsset();
      const official = target.approval.publishChannel === 'openapi';
      // Keep the acknowledged checkpoint for this item only. Other items,
      // a pause and concurrent log writes must not invalidate a late receipt.
      expected = structuredClone(target);
      const currentItem = (state, requireEnabled = true) => {
        const item = state.items.find(i => i.id === target.id);
        if (item?.status !== 'running' || item.startedAt !== target.startedAt || item.approvedAt !== target.approvedAt ||
            item.scheduledAt !== target.scheduledAt || JSON.stringify(item.approval) !== JSON.stringify(target.approval) ||
            (requireEnabled && (this.stopping || !state.config.enabled || !channelMatches(item.approval, state.config))))
          throw error('自动发布已暂停或审批内容变化。');
        if (!isDeepStrictEqual(item, expected))
          throw Object.assign(error('执行记录在上传或投稿期间发生变化，已停止，请核实原凭据。', 409),
            { code: 'PUBLICATION_RECEIPT_CHANGED' });
        return item;
      };
      const saveStep = async (change, requireEnabled = true) => {
        const saved = await this.store.update(async state => {
          const item = currentItem(state, requireEnabled);
          await change(state, item);
          return JSON.parse(JSON.stringify(item));
        });
        expected = saved.result;
      };
      const checkWindow = state => {
        if (state.items.some(row => blocksQueuePublication(row, state.config))) throw error(receiptConflict, 409);
        const scheduled = Date.parse(target.scheduledAt), checkedAt = Date.now();
        if (this.stopping) throw error('自动发布已暂停。');
        if (checkedAt < scheduled || scheduleElapsed(scheduled, checkedAt)) throw error('已超过本次排期的提交窗口，请重新审批安排下次时间。');
        if (queueSubmittedOn(state, target.approval.accountId, shanghaiDay(checkedAt)))
          throw error('该账号今天已有自动发布记录，请重新排期。');
        return new Date(checkedAt).toISOString();
      };
      const checkIntent = async (state, item, confirmFile) => {
        if (!reviewedForSchedule(item, state.config) || !await this.matchesWorkspace(state.config))
          throw error('工作区账号或人工审批记录已变化，已停止发布。');
        await checkPublicationSource(this, item, target.approval.sha256);
        await Promise.all([confirmFile(), release.verify()]);
        return checkWindow(state);
      };
      const guard = async () => {
        await Promise.all([release.verify(), this.checkDailyProduction(target.approval.accountId, shanghaiDay(Date.now()), target.approval.sha256)]);
        const { value } = await this.store.read(), item = currentItem(value);
        if (!reviewedForSchedule(item, value.config) || !await this.matchesWorkspace(value.config)) throw error('工作区账号或人工审批记录已变化，已停止发布。');
        await checkPublicationSource(this, item, target.approval.sha256);
        checkWindow(value);
      };
      const beforeSubmit = async () => {
        await guard();
        const confirmFile = await verifyAsset();
        await guard();
        await saveStep(async (state, item) => {
          if (item.submitStartedAt || (official ? !item.openApiAttempts?.at(-1)?.videoId : item.browserUpload && !item.browserUpload.uploadedAt)) throw error('投稿步骤重复或缺少上传回执。');
          item.submitStartedAt = await checkIntent(state, item, confirmFile);
          if (official) item.openApiAttempts.at(-1).submitStartedAt = item.submitStartedAt;
          item.message = '已进入提交步骤；结果不明确时不会重试。';
        });
      };
      const beforeUpload = async () => {
        await guard();
        const confirmFile = await verifyAsset();
        await guard();
        await saveStep(async (state, item) => {
          if (queueSubmissionEvidence(item) || item.browserUpload || item.uploadStartedAt || item.uploadedAt)
            throw error('本次审批已有上传或投稿记录，已阻止重复上传。', 409);
          const startedAt = await checkIntent(state, item, confirmFile);
          if (!official) {
            item.browserUpload = { startedAt, approvedAt: item.approvedAt, sha256: item.approval.sha256, accountId: item.approval.accountId };
            item.message = '正在上传到抖音创作者中心，尚未投稿。';
            return;
          }
          (item.openApiAttempts ??= []).push({ startedAt, approvedAt: item.approvedAt, sha256: item.approval.sha256,
            accountKey: item.approval.accountKey, scheduledAt: item.scheduledAt });
          item.message = '正在上传视频到抖音开放平台，尚未投稿。';
        });
      };
      const uploaded = async ({ videoId, logId } = {}) => {
        await saveStep((state, item) => {
          const attempt = official ? item.openApiAttempts?.at(-1) : item.browserUpload;
          if (!attempt || attempt.approvedAt !== item.approvedAt || attempt.uploadedAt || item.submitStartedAt)
            throw error('上传回执与本次审批不匹配，已停止。', 409);
          attempt.uploadedAt = stamp();
          if (official) Object.assign(attempt, { videoId, uploadLogId: logId });
          else attempt.effectState = 'committed';
          item.message = '视频已上传，正在重新核对账号和审批。';
        }, false);
      };
      await guard();
      outcome = await (official ? this.openApi : this.publisher).publish(target, { guard, beforeUpload, uploaded, beforeSubmit,
        ...(windowReservation && !official ? { windowReservation } : {}) });
      await saveObservationResult(this.store, state => {
        const item = currentItem(state, false);
        if (!item.submitStartedAt) throw error('缺少投稿意图，不能登记为已提交。');
        if (official) {
          if (!item.submitStartedAt || !outcome.evidence?.itemId) throw error('缺少官方作品回执。');
          Object.assign(item.openApiAttempts.at(-1), outcome.evidence);
          if (outcome.evidence.platformWorkId) item.platformWorkId = outcome.evidence.platformWorkId;
        }
        item.status = 'submitted'; item.finishedAt = stamp(); item.message = outcome.message;
        item.evidence = outcome.evidence; log(state, item.id, item.message);
      }, release.verify);
      this.lastError = '';
    } catch (problem) {
      if (!target && (!release && problem.code === 'PUBLICATION_BUSY' || problem.code === 'DAILY_PLAN_CONFLICT')) {
        this.executionWait = problem.code === 'PUBLICATION_BUSY' ? '已有发布或回采操作正在执行。' : problem.message;
        return;
      }
      const official = target?.approval.publishChannel === 'openapi';
      this.lastError = official && problem.code !== 'PUBLICATION_SOURCE' ? 'OpenAPI 执行已暂停，请检查授权与回执。' : problem.message;
      if (target) await this.store.update(state => {
        const item = state.items.find(i => i.id === target.id);
        if (item?.status !== 'running' || item.startedAt !== target.startedAt || item.approvedAt !== target.approvedAt) return;
        if (problem.code === 'PUBLICATION_RECEIPT_CHANGED') {
          item.receiptConflict = conflictingReceipt(expected, outcome?.evidence);
          item.status = 'uncertain'; item.finishedAt = stamp(); item.message = problem.message;
          state.config.enabled = false; log(state, item.id, item.message); return;
        }
        const attempt = official && item.openApiAttempts?.at(-1);
        const uploading = attempt && attempt.approvedAt === item.approvedAt;
        if (!official) recordInterruptedUpload(item.browserUpload, problem);
        const unknownUpload = item.browserUpload && !item.browserUpload.uploadedAt && item.browserUpload.effectState !== 'none';
        item.status = item.submitStartedAt || uploading || unknownUpload ? 'uncertain' : 'failed';
        item.message = !official ? problem.message : item.submitStartedAt ? '投稿结果未核实，请检查抖音作品和回执，不会重试。'
          : uploading ? (attempt.videoId ? '已保存上传回执，未继续投稿，请核实后处理。' : '上传结果不明，未继续投稿，请核实后处理。')
          : problem.code === 'PUBLICATION_SOURCE' ? problem.message : '尚未上传。请检查 OpenAPI 授权、账号绑定、审批副本和排期。';
        item.finishedAt = stamp(); state.config.enabled = false; log(state, item.id, item.message);
      });
    } finally {
      try { await releasePublicationResources(release, windowReservation); } finally { this.busy = false; }
    }
  }
}
