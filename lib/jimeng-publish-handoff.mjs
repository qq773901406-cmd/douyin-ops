import { open, stat, realpath } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { isAbsolute, resolve, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hashFile } from './fs-utils.mjs';
import { generationGuard, hasConversion, verifiedComparison, reason as generationIssue } from './jimeng-generation.mjs';
import { parseZonedTime } from '../workbuddy/connector/lib/task-time.mjs';
import { verifiedAudio, verifiedEdit, verifiedMotion, verifiedVideo } from './pet-video-quality.mjs';
import { JsonStore } from '../workbuddy/connector/lib/json-store.mjs';
import { blocksQueuePublication, draftPublishCopy, validatePublishText } from '../shared/automation-model.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const shaPattern = /^[a-f0-9]{64}$/;
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const stamp = () => new Date().toISOString();
const samePath = (a, b) => process.platform === 'win32' ? resolve(a).toLowerCase() === resolve(b).toLowerCase() : resolve(a) === resolve(b);
const blocked = message => Object.assign(new Error(message), { code: 'HANDOFF_BLOCKED' });
const requireValue = (condition, message) => { if (!condition) throw blocked(message); };
// This path is for a single authorized video. Even if a queue or local
// journal was rolled back to an early status, retain any trace of delivery.
const deliveryFields = [
  'startedAt','uploadStartedAt','uploadedAt','submitStartedAt','submittedAt','finishedAt','evidence','receipt',
  'publishedUrl','publishedAt','boundWorkId','boundUrl','platformWorkId','platformUrl','platformObservedAt',
  'platformPublishedAt','platformReview','platformTrackingRef','reconciledAt','reconciledResult',
  'observedSubmission','browserUpload','openApiSubmission','openApiReview','receiptConflict'
];
const hasExecutionEvidence = item => item?.submitted === true || item?.published === true ||
  deliveryFields.some(key => item?.[key] != null && item[key] !== '') ||
  [item?.openApiAttempts,item?.reconciliationHistory].some(rows => rows != null && (!Array.isArray(rows) || rows.length > 0));
const receiptOnly = item => item && (['running','submitting','submitted','published','uncertain'].includes(item.status) || hasExecutionEvidence(item));
export async function readJson(path) {
  const file = await open(absoluteFile(path,'本机记录'),'r');
  try {
    const info = await file.stat();
    requireValue(info.isFile() && info.size > 0 && info.size <= 8*1024*1024, '本机记录不是普通文件、为空或超过 8 MB。');
    const raw = Buffer.alloc(info.size+1);
    let total = 0;
    while (total < raw.length) {
      const {bytesRead} = await file.read(raw,total,raw.length-total,null);
      if (!bytesRead) break;
      total += bytesRead;
    }
    requireValue(total === info.size, '读取期间本机记录长度已变化，请重试检查。');
    try { return JSON.parse(raw.toString('utf8',0,total).replace(/^\uFEFF/,'')); }
    catch { throw blocked('本机 JSON 记录格式不完整，未继续操作。'); }
  } finally { await file.close(); }
}

function absoluteFile(value, label) {
  requireValue(typeof value === 'string' && !value.includes('\0') && isAbsolute(value) &&
    !/^[\\/]{2}/.test(value) && (process.platform !== 'win32' || /^[a-zA-Z]:[\\/]/.test(value)), `${label}需要完整本地路径。`);
  return value;
}
function expectedHash(value, label) {
  requireValue(typeof value === 'string' && shaPattern.test(value), `${label}尚未记录真实 SHA256，当前不能交接发布。`);
  return value;
}
export function validateManifest(manifest) {
  const m = manifest;
  requireValue(m?.version === 1 && typeof m.id === 'string' && /^[A-Za-z0-9_-]{1,160}$/.test(m.id), '发布清单缺少稳定任务编号。');
  requireValue(typeof m.originalRunId === 'string' && m.originalRunId.length > 0, '发布清单缺少原生成记录。');
  absoluteFile(m.asset, '成片'); expectedHash(m.assetSha256, '成片');
  requireValue(extname(m.asset).toLowerCase() === '.mp4', '只交接已验收的 MP4 成片。');
  requireValue(typeof m.accountId === 'string' && m.accountId.length > 0, '发布清单缺少目标抖音号。');
  requireValue(m.visibility === 'public' && m.contentDeclaration === 'ai-generated', '本流程要求明确授权公开发布并标注 AI 生成。');
  requireValue(m.authorization?.confirmed === true && m.authorization.scope === 'publish-completed-video-once'
    && m.authorization.targetAccountId === m.accountId
    && Number.isFinite(parseZonedTime(m.authorization.authorizedAt))
    && (m.authorization.scheduleMode === undefined || m.authorization.scheduleMode === 'when-ready')
    && (m.authorization.dailyMaximum === undefined || m.authorization.dailyMaximum === 1) && typeof m.authorization.userInstruction === 'string'
    && m.authorization.userInstruction.trim().length >= 10, '缺少用户针对本条完整视频的发布授权。');
  const content = validatePublishText(m.title, m.caption);
  requireValue(typeof m.tags === 'string', '话题必须是文本。');
  const { caption } = draftPublishCopy({ ...content, tags:m.tags });
  validatePublishText(content.title, caption);
  requireValue(Array.isArray(m.sources) && m.sources.length === 4, '需要四段真实源片。');
  absoluteFile(m.publicationState, '发布交接状态');
  m.sources.forEach((source, index) => {
    requireValue(source.shot === index + 1, '源片必须依照第 1 至 4 镜头排列。');
    absoluteFile(source.path, `镜头 ${source.shot}`); expectedHash(source.sha256, `镜头 ${source.shot}`);
    if (hasConversion(source)) {
      requireValue(source.shot >= 3, '已完成的原始镜头不能重新转换。');
      for (const proof of [source.download,source.conversionReport]) {
        absoluteFile(proof?.path, '原下载或降帧报告'); expectedHash(proof?.sha256, '原下载或降帧报告');
        requireValue(!samePath(proof.path,m.publicationState), '交接记录不能覆盖原下载或降帧报告。');
      }
    }
  });
  requireValue(new Set(m.sources.map(source => source.sha256)).size === 4, '不能重复使用相同片段代替四个镜头。');
  for (const key of ['assemblyReport', 'qualityReview']) {
    absoluteFile(m.verification?.[key]?.path, key); expectedHash(m.verification?.[key]?.sha256, key);
  }
  absoluteFile(m.tools?.python, 'Python'); absoluteFile(m.tools?.ffmpeg, 'FFmpeg');
  requireValue(![m.asset, ...m.sources.map(source => source.path), ...Object.values(m.verification).map(report => report.path)].some(path => samePath(path, m.publicationState)), '状态文件不能覆盖成片或验收文件。');
  return { ...m, title: content.title, effectiveCaption: caption, runtimeDir: resolve(m.runtimeDir || resolve(root, 'runtime')),
    draftId: `jimeng-${digest(m.id).slice(0, 32)}`, bindingHash: digest([m.id, m.originalRunId, m.assetSha256, m.accountId, content.title, caption, m.visibility, m.contentDeclaration]) };
}

async function checkedFile(path, expected) {
  const info = await stat(path).catch(() => { throw blocked(`所需文件尚不存在或不可读：${path}`); });
  requireValue(info.isFile() && info.size > 0, `文件为空或不是普通文件：${path}`);
  requireValue(await hashFile(path) === expected, `文件已变化，与验收 SHA256 不符：${path}`);
  return realpath(path);
}

// Read-only media checks reuse the assembler's actual full decode, PCM and
// frame-difference probes. No source file or preview is generated here.
const pythonProbe = `import json,sys
sys.path.insert(0,sys.argv[1])
import assemble,prepare
config=json.loads(sys.stdin.read()); ffmpeg=config['ffmpeg']
copies=[prepare.verify_copy(ffmpeg,row) for row in config['converted']]
result=assemble.verify_media(ffmpeg,config['sources'],config['asset'],fit='contain')
result['conversions']=copies
print(json.dumps(result))
`;
export async function probeMedia(manifest) {
  return new Promise((accept, reject) => {
    const child = spawn(manifest.tools.python, ['-X', 'utf8', '-B', '-c', pythonProbe, resolve(root, 'tools/pet_video')], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let output = '', errors = '', settled = false;
    const finish = (problem, result) => { if (settled) return; settled = true; clearTimeout(timer); problem ? reject(problem) : accept(result); };
    const timer = setTimeout(() => { child.kill(); finish(blocked('成片解码验证超时，未进入发布队列。')); }, 240_000);
    child.on('error', problem => finish(blocked(`无法启动媒体验证：${problem.message}`)));
    child.stdout.on('data', data => { output += data; if (output.length > 2_000_000) { child.kill(); finish(blocked('媒体验证输出异常。')); } });
    child.stderr.on('data', data => { errors = (errors + data).slice(-4000); });
    child.on('close', code => {
      if (code !== 0) return finish(blocked(`真实媒体解码未通过：${errors.trim()}`));
      try { finish(null, JSON.parse(output)); } catch { finish(blocked('媒体验证没有返回完整结果。')); }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify({ ffmpeg: manifest.tools.ffmpeg, asset: manifest.asset, sources: manifest.sources.map(source => source.path), converted:manifest.sources.filter(hasConversion) }));
  });
}

async function checkedArtifacts(input, { probe = probeMedia, manifestPath } = {}) {
  const m = validateManifest(structuredClone(input));
  let guard;
  if (manifestPath) requireValue(!samePath(absoluteFile(manifestPath,'发布清单'),m.publicationState),'交接记录不能覆盖发布清单。');
  try { guard = await generationGuard(input, m.runtimeDir, manifestPath); }
  catch (error) { throw blocked(generationIssue(error)); }
  const verify = async () => {
    try { await guard(); } catch (error) { throw blocked(generationIssue(error)); }
  };
  for (const source of m.sources) await checkedFile(source.path, source.sha256);
  await checkedFile(m.asset, m.assetSha256);
  for (const report of Object.values(m.verification)) await checkedFile(report.path, report.sha256);
  const assembly = await readJson(m.verification.assemblyReport.path), review = await readJson(m.verification.qualityReview.path);
  requireValue(assembly.status === 'completed' && assembly.sha256 === m.assetSha256 && samePath(assembly.asset, m.asset), '合成回执未绑定这条成片。');
  requireValue(assembly.fit === 'contain', '本流程要求保留完整画面的 contain 合成，不能裁切即梦水印。');
  requireValue(JSON.stringify(assembly.sourceHashes) === JSON.stringify(m.sources.map(source => source.sha256)), '合成回执与四段真实源片不一致。');
  requireValue(assembly.video?.decoded === true && assembly.video.frames === 320 && Math.abs(assembly.video.seconds - 20) <= .1
    && assembly.audioVerification?.decoded === true && assembly.audioVerification.nonSilent === true
    && assembly.audioVerification.passed !== false
    && assembly.motionVerification?.passed === true && assembly.motionVerification.distinctSourceCount === 4
    && (!Object.hasOwn(assembly, 'editVerification') || verifiedEdit(assembly.editVerification)), '合成技术验收不完整。');
  requireValue(review.version === 1 && review.assetSha256 === m.assetSha256 && Number.isFinite(parseZonedTime(review.reviewedAt))
    && review.visualPassed === true && review.watermarksPreserved === true && review.continuityPassed === true
    && Array.isArray(review.notes) && review.notes.some(note => typeof note === 'string' && note.trim()), '尚未完成本条成片的画面、连续性及水印审查。');
  const measured = await probe(m);
  const copies = m.sources.filter(hasConversion);
  if (copies.length) requireValue(Array.isArray(measured.conversions) && measured.conversions.length === copies.length &&
    copies.every((source,i) => {
      const result = measured.conversions[i];
      return result?.passed === true && result.shot === source.shot && result.sourceSha256 === source.download.sha256 &&
        result.sha256 === source.sha256 && result.comparedFrames === 80 && verifiedComparison(result);
    }), '实际原片与降帧副本的 80 帧对照未通过。');
  const v = measured.video, a = measured.audio;
  requireValue(verifiedVideo(v, true), '成片实际解码、帧时间、20 秒时长或画面规格不合格。');
  requireValue(verifiedAudio(a), '成片实际音轨有静音、断音、削波或时长异常。');
  requireValue(verifiedEdit(measured.edit), '成片逐帧对照不通过，请核实四个镜头的顺序、运动及内容。');
  requireValue(Array.isArray(measured.sources) && measured.sources.length === 4 && measured.sources.every(source =>
    verifiedVideo(source?.video) && verifiedMotion(source.motion)), '实际源片时长、分辨率、帧时间或运动检查未通过。');
  // Reject a change that happened while FFmpeg was checking the files.
  await checkedFile(m.asset, m.assetSha256);
  for (const source of m.sources) await checkedFile(source.path, source.sha256);
  for (const report of Object.values(m.verification)) await checkedFile(report.path, report.sha256);
  await verify();
  return { manifest: m, measured, verify };
}

export async function verifyArtifacts(input, options) {
  const { manifest, measured } = await checkedArtifacts(input, options);
  return { manifest, measured };
}

function makeApi(baseURL, fetchImpl) {
  const base = new URL(baseURL);
  requireValue(base.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname) && !base.username && !base.password && base.pathname === '/' && !base.search && !base.hash, '发布交接只允许本机 HTTP 工作台地址。');
  return async (path, method = 'GET', body, revision) => {
    let response;
    try { response = await fetchImpl(new URL(path, base), { method, redirect: 'error', headers: { Origin: base.origin, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...(revision ? { 'If-Match': revision } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(30_000) }); }
    catch (problem) { throw Object.assign(new Error(`工作台请求未取得确定结果：${problem.message}`), { uncertain: method !== 'GET' }); }
    let value; try { value = await response.json(); } catch { throw Object.assign(new Error('工作台返回不可识别的结果。'), { uncertain: method !== 'GET' }); }
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw Object.assign(new Error('工作台返回的回执格式不完整。'), { uncertain: method !== 'GET' });
    if (!response.ok || value.ok === false) throw Object.assign(new Error(value.message || `工作台请求失败：${response.status}`), { status: response.status, uncertain: method !== 'GET' && (response.status === 408 || response.status >= 500) });
    return value;
  };
}

function matchingItem(queue, m) {
  requireValue(Array.isArray(queue.items), '发布队列快照不完整。');
  const matches = queue.items.filter(item => item.sourceDraftId === m.draftId);
  requireValue(matches.length <= 1, '同一成片出现多个队列记录，需人工核实。');
  const item = matches[0];
  if (item) {
    requireValue(typeof item.id === 'string' && /^[a-zA-Z0-9_-]+$/.test(item.id) && queue.items.filter(row => row.id === item.id).length === 1, '同一队列编号缺失或重复，请先核实。');
    requireValue(!item.queueArchivedAt || receiptOnly(item), '原发布记录已归档，请先核对并恢复原记录。');
    requireValue(item.title === m.title && item.caption === m.effectiveCaption && item.contentDeclaration === 'ai-generated', '队列条目内容或 AI 声明与授权不一致。');
    if (item.approval) requireValue(item.approval.sha256 === m.assetSha256 && item.approval.accountId === m.accountId
      && item.approval.contentDeclaration === 'ai-generated' && item.approval.title === m.title && item.approval.caption === m.effectiveCaption, '已保存的批准与本次成片授权不一致。');
  }
  return item;
}

// A local status check follows the original queue item after enqueue. It must
// never evaluate eligibility for new writes or depend on the current browser.
export function savedHandoffItem(manifest, state, queue) {
  const m = validateManifest(manifest);
  const item = matchingItem(queue, m);
  checkHandoffState(state, m, item);
  requireValue(item && state.queueItemId === item.id, '未找到对应本次交接的唯一队列条目。');
  if (['approved', 'running', 'submitting', 'submitted', 'published', 'uncertain'].includes(item.status)) {
    requireValue(item.approval?.browserId && !item.approval.publishChannel && item.scheduleMode === 'when-ready'
      && item.approval.scheduleMode === 'when-ready' && item.approval.scheduledAt === item.scheduledAt
      && Number.isFinite(Date.parse(item.scheduledAt)), '队列审批的浏览器或排期记录缺失。');
  }
  requireValue(!['approved','pending','missed','cancelled'].includes(item.status) || !hasExecutionEvidence(item),
    '本地排期与已有执行凭据冲突，请核实，不可重发。');
  if (state.pendingOperation) checkPendingExecution(state, item, m);
  return item;
}

// If the queue advanced while the HTTP acknowledgement was lost, its
// execution can be observed independently. Do not infer that our enable
// request succeeded, clear the original intent or send a new request.
function checkPendingExecution(state, item, manifest) {
  const pending = state.pendingOperation;
  const intent = state.events.find(event => event.state === 'intent' && event.operationId === pending.id);
  const start = parseZonedTime(item.startedAt);
  const scheduled = parseZonedTime(item.scheduledAt);
  const action = pending.kind === 'approve'
    ? pending.path === `/api/automation/items/${item.id}/approve` &&
      pending.requestHash === digest(approvalRequest(manifest, item.scheduledAt))
    : pending.kind === 'enable' && pending.path === '/api/automation/toggle' &&
      pending.requestHash === digest({enabled:true}) && state.scheduledAt === item.scheduledAt;
  const submitted = ['submitted','published'].includes(item.status);
  if (!action || !['running','submitting','submitted','published','uncertain','failed'].includes(item.status) ||
      !pending.id || !pending.workspaceAccount?.trim() || pending.browserId !== item.approval?.browserId ||
      pending.queueItemId !== item.id || state.verifiedAssetSha256 !== manifest.assetSha256 ||
      intent?.operationHash !== digest(pending) || intent.requestHash !== pending.requestHash ||
      !Number.isFinite(start) || !Number.isFinite(scheduled) || !(parseZonedTime(pending.at) <= start) ||
      submitted && (!(parseZonedTime(item.submitStartedAt) >= start) || !item.evidence))
    throw Object.assign(blocked('交接请求尚未确认，队列执行凭据与原意图未能对应，不能重复请求。'),{uncertain:true});
}

function existingReceipt(manifest, state, queue, item) {
  if (state?.pendingOperation) {
    try { savedHandoffItem(manifest, state, queue); }
    catch (problem) { throw Object.assign(problem,{uncertain:true}); }
  }
  return { ok:true, status:item.status, action:'existing-receipt-only', draftId:manifest.draftId,
    queueItemId:item.id, publishedUrl:item.publishedUrl || '', resubmitted:false,
    ...(state?.pendingOperation && {handoffResponseMissing:true}),
    needsUser:!['running','submitted','published'].includes(item.status) };
}

function assertQueue(queue, m, { allowTerminal = false } = {}) {
  requireValue(queue.capabilities?.contentDeclaration === true && queue.capabilities?.whenReadySchedule === true && queue.capabilities?.expectedAssetHash === true, '当前服务尚未加载 AI 声明、素材哈希校验与成片就绪排期能力，请先升级服务。');
  requireValue(queue.config?.accountId === m.accountId && queue.config.browserId && queue.config.verifiedAt, '正式发布绑定的账号不匹配或尚未识别。');
  requireValue(typeof queue.revision === 'string', '发布队列快照不完整。');
  const item = matchingItem(queue, m);
  requireValue(!queue.items.some(row => row.id !== item?.id && (['approved', 'running', 'submitting'].includes(row.status) || blocksQueuePublication(row, queue.config))), '存在其他已批准、执行中或结果不明的条目，不能一起开启发布。');
  requireValue(!queue.items.some(row => row.id !== item?.id && row.approval?.accountId === m.accountId && row.approval?.sha256 === m.assetSha256 && (row.status === 'approved' || receiptOnly(row))), '相同成片已经在其他发布记录中，不能重复交接。');
  if (!allowTerminal) {
    if (item) {
      requireValue(['pending', 'approved', 'missed'].includes(item.status) && !hasExecutionEvidence(item), '该条已有执行或提交结果，不能再次批准或发布。');
      if (item.status === 'approved') requireValue(item.approval?.browserId === queue.config.browserId
        && !item.approval.publishChannel && item.approval.scheduledAt === item.scheduledAt
        && item.scheduleMode === 'when-ready' && item.approval.scheduleMode === 'when-ready'
        && Number.isFinite(Date.parse(item.scheduledAt)), '已批准条目的浏览器或排期与正式队列不一致。');
    }
    requireValue(!queue.workspaceMismatch && !queue.scheduleProblem && !queue.dailyConflict && !item?.sourceIssue,
      '工作区、原始素材或每日排期存在冲突，请先核对。');
    requireValue(typeof queue.config.enabled === 'boolean' && typeof queue.config.browserId === 'string' &&
      queue.config.browserId.trim() && Number.isFinite(parseZonedTime(queue.config.verifiedAt)),
    '正式发布绑定记录或调度状态不完整。');
    requireValue(!queue.config.reviewSince && !queue.config.publishChannel, '当前发布配置要求在工作台手动审批，不能通过即梦自动交接。');
    requireValue(typeof queue.config.folder === 'string' && queue.config.folder.trim(), '正式发布尚未设置视频文件夹，不能交接。');
  }
  return item;
}

function checkHandoffState(state, manifest, item) {
  if (state === undefined) return;
  requireValue(state?.version === 1 && state.manifestId === manifest.id && state.bindingHash === manifest.bindingHash
    && state.draftId === manifest.draftId && Array.isArray(state.events), '本地交接记录缺失或对应另一份内容，不能重新使用。');
  if (state.verifiedAssetSha256 != null) requireValue(state.verifiedAssetSha256 === manifest.assetSha256,
    '本地交接记录的验收哈希与本次成片不一致。');
  if (state.pendingOperation) {
    const intent = state.events.filter(event => event.state === 'intent' && event.operationId === state.pendingOperation.id);
    if (intent.length !== 1 || intent[0].kind !== state.pendingOperation.kind ||
        intent[0].requestHash !== undefined && intent[0].requestHash !== state.pendingOperation.requestHash ||
        intent[0].operationHash !== undefined && intent[0].operationHash !== digest(state.pendingOperation))
      throw Object.assign(blocked('交接意图与操作日志不一致，请保留原记录并核实。'),{uncertain:true});
  }
  const imported = state.events.some(event => event.kind === 'import-draft' && ['acknowledged', 'recovered-from-server'].includes(event.state));
  if (state.queueItemId != null || imported) {
    requireValue(item && (state.queueItemId == null || item.id === state.queueItemId), '已交接的队列条目丢失或编号变化，不能创建替代任务。');
  }
  if (item?.status === 'pending' && !receiptOnly(item)) {
    const latest = state.events.findLast(event => ['acknowledged','recovered-from-server'].includes(event.state));
    const cancelledByHandoff = state.pendingOperation?.kind === 'cancel-expired-schedule' ||
      latest?.kind === 'cancel-expired-schedule';
    if (state.schedulerEnabled || (!cancelledByHandoff &&
        (state.status === 'approved' || state.status === 'approved-waiting-for-daily-limit' || latest?.kind === 'approve')))
      throw blocked('原审批已撤销或回到待审批，不能自动重新批准。');
  }
  if (receiptOnly(state)) requireValue(receiptOnly(item), '本地已有执行回执，正式队列的状态需要核实，不能重新交接。');
}

function approvalRequest(m, scheduledAt) {
  return { reviewed:true, accountId:m.accountId, title:m.title, caption:m.effectiveCaption, contentDeclaration:'ai-generated',
    expectedSha256:m.assetSha256, scheduleMode:'when-ready', scheduledAt };
}

function importRequest(draft, account) {
  return { draftId:draft.id, workspaceAccount:account, updatedAt:draft.updatedAt || '' };
}

function checkPending(pending, draft, item, queue, manifest, account) {
  if (!pending) return;
  const uncertain = message => Object.assign(blocked(message), { uncertain:true });
  const kind = pending.kind;
  const beforeItem = kind === 'create-draft' || kind === 'import-draft';
  if (beforeItem ? pending.queueItemId != null : !item?.id || item.id !== pending.queueItemId)
    throw uncertain('待核实的请求对应另一个队列编号。');
  const path = {
    'create-draft':'/api/state', 'import-draft':'/api/automation/import-draft',
    approve:`/api/automation/items/${item?.id}/approve`, enable:'/api/automation/toggle',
    'cancel-expired-schedule':`/api/automation/items/${item?.id}/cancel`
  }[kind];
  if (typeof path !== 'string' || pending.path !== path || !shaPattern.test(pending.requestHash) ||
      !Number.isFinite(parseZonedTime(pending.at)) || !pending.id ||
      pending.browserId !== undefined && pending.browserId !== queue.config.browserId ||
      pending.workspaceAccount !== undefined && pending.workspaceAccount !== account)
    throw uncertain('交接意图的操作、账号或浏览器记录不符，不能继续写入。');
  // The draft is part of a larger workspace document. Other rows can change
  // without invalidating a successful write. Verify this draft, not its peers.
  const proven = kind === 'create-draft' && draft && (!pending.draftCreatedAt || pending.draftCreatedAt === draft.createdAt)
    || kind === 'import-draft' && draft && item && pending.requestHash === digest(importRequest(draft,account))
    || kind === 'approve' && item.status === 'approved' && pending.requestHash === digest(approvalRequest(manifest,item.scheduledAt))
    || kind === 'enable' && queue.config.enabled && item.status === 'approved' && pending.requestHash === digest({enabled:true})
    || kind === 'cancel-expired-schedule' && item.status === 'pending' && !item.approval && !hasExecutionEvidence(item) &&
      pending.requestHash === digest({});
  if (!proven) throw uncertain('上次交接请求结果不明，服务器尚未提供已完成证据；不会重复请求。');
}

function checkDraft(draft, m) {
  requireValue(draft.id === m.draftId && draft.handoffManifestId === m.id && draft.handoffBindingHash === m.bindingHash
    && samePath(draft.asset, m.asset) && draft.pubTitle === m.title && draft.caption === m.caption && draft.hashtags === m.tags
    && draft.title === m.title && draft.originalGenerationRunId === m.originalRunId && draft.aiGenerated === true
    && draft.verificationReport === m.verification.assemblyReport.path
    && draft.platform === 'douyin' && draft.format === '视频' && draft.contentDeclaration === 'ai-generated' && !draft.sourceProductionId,
  '已有草稿与此成片授权不一致，不能覆盖用户内容。');
}

function workspaceDraft(wb, m) {
  requireValue(wb.state && Array.isArray(wb.state.drafts) && typeof wb.revision === 'string' && typeof wb.state.account === 'string', '工作区数据尚未准备好。');
  const drafts = wb.state.drafts.filter(row => row.id === m.draftId || row.handoffManifestId === m.id);
  requireValue(drafts.length <= 1, '相同授权对应多条草稿，请先核实。');
  const draft = drafts[0];
  if (draft) {
    checkDraft(draft, m);
    requireValue(!receiptOnly(draft), '草稿已存在发布、绑定或核实记录，请先核对原作品。');
    requireValue(!draft.account || draft.account === wb.state.account, '草稿与当前工作区账号不一致。');
  }
  return draft;
}

export async function handoff(input, { command = 'inspect', baseURL = 'http://127.0.0.1:4174', fetchImpl = fetch, probe = probeMedia, manifestPath } = {}) {
  requireValue(['inspect', 'enqueue'].includes(command), '仅支持 inspect 或 enqueue。');
  const api = makeApi(baseURL, fetchImpl);
  const { manifest: m, measured, verify } = await checkedArtifacts(input, { probe, manifestPath });
  const health = await api('/api/health');
  requireValue(typeof health.dataDir === 'string' && samePath(health.dataDir, m.runtimeDir), '工作台连接到了另一个 runtime，不能交接。');
  let queue = await api('/api/automation');
  let item = assertQueue(queue, m, { allowTerminal: true });
  const boundBrowser = queue.config.browserId;
  const existingState = await readJson(m.publicationState).catch(problem => { if (problem.code === 'ENOENT') return undefined; throw problem; });
  // Once we have seen the scheduler enabled, a later false value is a
  // pause. This holds across a 409 refresh and a new process after a crash.
  let enabledSeen = !!(existingState?.schedulerEnabled || existingState?.enabledObservedAt);
  const checkPause = (snapshot, row) => {
    if (snapshot.config.enabled === true) enabledSeen = true;
    else if (enabledSeen && !receiptOnly(row)) throw blocked('交接期间或交接后调度已暂停，不能自动重新启用。');
  };
  const currentItem = (snapshot, options) => {
    const current = assertQueue(snapshot, m, options);
    requireValue(snapshot.config.browserId === boundBrowser, '交接期间已更换浏览器，请重新核对账号和绑定。');
    requireValue(!item || item.id === current?.id, '交接期间原队列编号丢失或变化，不能另建条目。');
    checkPause(snapshot, current);
    return current;
  };
  checkHandoffState(existingState, m, item);
  if (receiptOnly(item)) return existingReceipt(m, existingState, queue, item);
  assertQueue(queue, m);
  checkPause(queue, item);
  const wb = await api('/api/state');
  let draft = workspaceDraft(wb, m);
  if (!draft) requireValue(!item && !existingState?.events.some(event => event.kind === 'create-draft' && ['acknowledged', 'recovered-from-server'].includes(event.state)), '已创建的草稿缺失，不能覆盖或重新创建。');
  const pending = existingState?.pendingOperation;
  checkPending(pending, draft, item, queue, m, wb.state.account);
  const browsers = await api('/api/automation/browsers');
  requireValue(Array.isArray(browsers.browsers) && browsers.browsers.some(browser => browser?.id === queue.config.browserId &&
    browser.connected !== false && browser.online !== false && !['offline','disconnected'].includes(browser.status)), '绑定的发布浏览器当前未连接，不能替换为其他实例。');
  requireValue(queue.scheduler?.running === true && !queue.scheduler.busy, '正式发布调度器未就绪或正在执行。');
  if (item) await checkedFile(item.status === 'approved' ? item.approval.asset : item.sourcePath, m.assetSha256);
  await verify();
  if (command === 'inspect') return { ok: true, status: 'ready', draftId: m.draftId, queueItemId: item?.id || null, suggestedAt: queue.readySuggestedAt, accountId: m.accountId, measured, writesPerformed: false, pendingOperation: existingState?.pendingOperation || null };
  if (item?.status === 'approved' && queue.config.enabled && !pending && existingState?.schedulerEnabled
    && existingState.queueItemId === item.id && existingState.scheduledAt === item.scheduledAt && existingState.verifiedAssetSha256 === m.assetSha256) {
    return { ok: true, status: item.status, queueItemId: item.id, draftId: m.draftId, scheduledAt: item.scheduledAt, schedulerEnabled: true,
      contentDeclaration: 'ai-generated', publicationSubmittedByCommand: false, writesPerformed: false };
  }
  const store = new JsonStore(m.publicationState, { version: 1, manifestId: m.id, bindingHash: m.bindingHash, draftId: m.draftId, queueItemId: null, status: 'verified', pendingOperation: null, events: [] });
  const persist = async change => store.update(state => {
    checkHandoffState(state, m, item);
    if (enabledSeen) state.enabledObservedAt ??= stamp();
    state.verifiedAssetSha256 = m.assetSha256; state.updatedAt = stamp(); change(state); state.events = state.events.slice(-100);
  });
  if (enabledSeen && !existingState?.schedulerEnabled && !existingState?.enabledObservedAt)
    await persist(() => {});
  const mutate = async (kind, path, body, revision, method = 'POST') => {
    await verify();
    const operation = { id: randomUUID(), kind, at: stamp(), path, requestHash: digest(body), queueItemId: item?.id || null,
      workspaceAccount:wb.state.account, browserId:boundBrowser,
      ...(kind === 'create-draft' ? { draftCreatedAt:body.drafts.find(row => row.id === m.draftId).createdAt } : {}) };
    await persist(state => {
      requireValue(!state.pendingOperation, '有结果未明的交接操作，必须先核实服务器状态。');
      requireValue(queue.config.enabled || !state.enabledObservedAt && !state.schedulerEnabled,
        '上次交接已记录调度启用，当前处于暂停状态，不能继续写入。');
      state.pendingOperation = operation;
      state.events.push({ at: stamp(), kind, operationId: operation.id, requestHash:operation.requestHash,
        operationHash:digest(operation), state: 'intent' });
    });
    let result, confirmed;
    try {
      await verify();
      result = await api(path, method, body, revision);
      // A 2xx is insufficient. Keep the operation pending until the returned
      // queue proves the change on this draft and this exact item.
      try {
        if (kind === 'create-draft') {
          const current = await api('/api/state');
          draft = workspaceDraft(current, m);
          requireValue(draft && current.state.account === wb.state.account, '创建草稿后未核实原工作区和草稿。');
        } else {
          confirmed = currentItem(result, { allowTerminal: true });
          if (!receiptOnly(confirmed)) assertQueue(result, m);
          checkPending(operation, draft, confirmed, result, m, wb.state.account);
        }
      } catch (problem) { throw Object.assign(problem, { uncertain: true }); }
    } catch (problem) {
      await persist(state => {
        requireValue(state.pendingOperation?.id === operation.id, '交接操作已由另一进程接管，不覆盖其回执。');
        state.status = problem.uncertain ? 'handoff-uncertain' : 'blocked'; state.lastError = problem.message;
        if (!problem.uncertain) state.pendingOperation = null;
        state.events.push({ at: stamp(), kind, operationId: operation.id, state: problem.uncertain ? 'uncertain' : 'rejected' });
      });
      throw problem;
    }
    await persist(state => {
      requireValue(state.pendingOperation?.id === operation.id, '交接操作已由另一进程接管，不覆盖其回执。');
      if (confirmed) state.queueItemId = confirmed.id;
      if (kind === 'enable') state.schedulerEnabled = true;
      state.pendingOperation = null; state.events.push({ at: stamp(), kind, operationId: operation.id, state: 'acknowledged' });
    });
    return result;
  };
  if (pending) {
    await persist(state => {
      requireValue(JSON.stringify(state.pendingOperation) === JSON.stringify(pending), '交接操作已更新，请重新读取；不能清除另一次请求。');
      state.pendingOperation = null; state.events.push({ at: stamp(), kind: pending.kind, operationId: pending.id, state: 'recovered-from-server' });
    });
  }
  if (!draft) {
    wb.state.drafts.push({ id: m.draftId, handoffManifestId: m.id, handoffBindingHash: m.bindingHash, originalGenerationRunId: m.originalRunId, account: wb.state.account,
      title: m.title, pubTitle: m.title, caption: m.caption, hashtags: m.tags, asset: m.asset, platform: 'douyin', format: '视频', status: '待检查', aiGenerated: true,
      contentDeclaration: 'ai-generated', verificationReport: m.verification.assemblyReport.path, createdAt: stamp(), updatedAt: stamp() });
    await mutate('create-draft', '/api/state', wb.state, wb.revision, 'PUT');
  }
  queue = await api('/api/automation'); item = currentItem(queue, { allowTerminal: true });
  checkHandoffState(existingState, m, item);
  if (receiptOnly(item)) return existingReceipt(m, await readJson(m.publicationState), queue, item);
  assertQueue(queue, m);
  if (!item) {
    queue = await mutate('import-draft', '/api/automation/import-draft', importRequest(draft,wb.state.account), queue.revision);
    item = assertQueue(queue, m);
    requireValue(item, '导入返回后未找到确定队列条目，请核实。');
  }
  await persist(state => { state.queueItemId = item.id; state.status = item.status; });
  // Only an expired approval that was never enabled or executed can be moved.
  // Keep the same queue item and use its public cancel/approve APIs, so a crash
  // never leads to a second imported video or a hidden receipt edit.
  if (item.status === 'approved' && !queue.config.enabled && Date.parse(item.scheduledAt) <= Date.now()) {
    requireValue(!hasExecutionEvidence(item) && item.approval.browserId === queue.config.browserId, '旧排期已有执行证据或绑定变化，不能重新排期。');
    await checkedFile(item.approval.asset, m.assetSha256);
    queue = await mutate('cancel-expired-schedule', `/api/automation/items/${item.id}/cancel`, {}, queue.revision);
    item = assertQueue(queue, m);
    requireValue(item?.status === 'pending' && !item.approval, '撤销过期排期的结果未核实。');
  }
  if (item.status !== 'approved') {
    await checkedFile(item.sourcePath, m.assetSha256);
    for (let attempt = 0; ; attempt++) {
      requireValue(Number.isFinite(Date.parse(queue.readySuggestedAt)) && Date.parse(queue.readySuggestedAt) > Date.now(), '成片就绪排期无效或已经过期。');
      try {
        queue = await mutate('approve', `/api/automation/items/${item.id}/approve`, approvalRequest(m,queue.readySuggestedAt), queue.revision);
        item = assertQueue(queue, m); break;
      } catch (problem) {
        if (problem.status !== 409 || attempt !== 0) throw problem;
        queue = await api('/api/automation'); item = currentItem(queue);
        requireValue(item && ['pending', 'missed'].includes(item.status) && !item.submitStartedAt, '审批冲突后状态已变化，不能重复请求。');
      }
    }
  }
  requireValue(item?.status === 'approved' && item.approval.browserId === queue.config.browserId, '成片批准或浏览器绑定未持久保存。');
  await checkedFile(item.approval.asset, m.assetSha256);
  await persist(state => { state.status = 'approved'; state.scheduledAt = item.scheduledAt; state.queueItemId = item.id; });
  if (!queue.config.enabled) {
    requireValue(Date.parse(item.scheduledAt) > Date.now(), '批准的排期已过期，不能直接开启发布。');
    try { queue = await mutate('enable', '/api/automation/toggle', { enabled: true }, queue.revision); }
    catch (problem) {
      // Existing daily-production protections may delay enabling until tomorrow.
      // Keep this same approved item; never create a replacement or alter receipts.
      if (!problem.uncertain && /今天已提交|每日生产正在启用/.test(problem.message)) {
        await persist(state => { state.status = 'approved-waiting-for-daily-limit'; });
        return { ok: true, status: 'approved-waiting-for-daily-limit', queueItemId: item.id, scheduledAt: item.scheduledAt, message: problem.message };
      }
      throw problem;
    }
  }
  const final = assertQueue(queue, m, { allowTerminal: true });
  requireValue(final && queue.config.enabled, '调度启用结果未确认。');
  await persist(state => { state.status = final.status; state.schedulerEnabled = true; state.scheduledAt = final.scheduledAt; state.verifiedAssetSha256 = m.assetSha256; });
  return { ok: true, status: final.status, queueItemId: final.id, draftId: m.draftId, scheduledAt: final.scheduledAt, schedulerEnabled: true, contentDeclaration: 'ai-generated', publicationSubmittedByCommand: false };
}
