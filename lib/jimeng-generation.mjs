import { lstat, readFile, realpath, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { hashFile, isInside } from './fs-utils.mjs';
import { verifiedMotion, verifiedVideo } from './pet-video-quality.mjs';
import { isDeepStrictEqual } from 'node:util';
import { undispatchedEvidence } from './jimeng-dispatch-evidence.mjs';
import { parseZonedTime } from '../workbuddy/connector/lib/task-time.mjs';

const protectedStates = new Set(['submitted', 'queued', 'running', 'uncertain']);
const isHash = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
export const timestamp = value => {
  const time = parseZonedTime(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
};
export const check = (ok, message) => { if (!ok) throw Object.assign(new Error(message), { localCheck: true }); };
export const reason = error => error?.localCheck ? error.message : '本地文件缺失、格式错误或无法读取，请检查原记录。';

// The web view consumes the same read-only summary as the CLI. Keep absolute
// paths, prompts, account identifiers, browser tokens and raw errors local.
async function localFiles(runtime) {
  const root = resolve(runtime);
  const actual = await realpath(root);
  const observed = new Map();
  const signature = details => [details.dev, details.ino, details.size, details.mtimeNs, details.ctimeNs].join(':');
  const changed = '核对期间本地进度有变化，请刷新后重新核对。';
  async function file(path) {
    check(typeof path === 'string' && isAbsolute(path) && isInside(root, resolve(path)), '索引引用了数据目录之外的文件。');
    const canonical = await realpath(path);
    check(isInside(actual, canonical), '文件实际位置不在本机数据目录中。');
    const details = await stat(canonical, { bigint: true });
    check(details.isFile() && details.size > 0n, '记录未指向有效的非空文件。');
    const identity = signature(details);
    if (observed.has(path)) {
      const prior = observed.get(path);
      check(prior.canonical === canonical && prior.identity === identity, changed);
    } else observed.set(path, { canonical, identity, size: details.size });
    return canonical;
  }
  async function text(path, expectedHash) {
    const target = await file(path);
    check(observed.get(path).size <= 8n * 1024n * 1024n, '本地索引或回执过大，未读取。');
    const bytes = await readFile(target);
    if (expectedHash !== undefined) {
      check(isHash(expectedHash) && createHash('sha256').update(bytes).digest('hex') === expectedHash, '核验回执缺失或已变化。');
    }
    return bytes.toString('utf8').replace(/^\uFEFF/, '');
  }
  const json = async (path, expectedHash) => JSON.parse(await text(path, expectedHash));
  const digests = new Map();
  async function matches(path, digest, maxBytes) {
    if (!isHash(digest)) return false;
    const target = await file(path);
    if (maxBytes !== undefined && observed.get(path).size > BigInt(maxBytes)) return false;
    if (!digests.has(target)) digests.set(target, hashFile(target));
    return await digests.get(target) === digest;
  }
  async function verifySnapshot() {
    // Includes the recipe, manifest, every evidence file and every source
    // actually read. A different revision must not inherit an earlier hash.
    await Promise.all([...observed.keys()].map(path => file(path)));
  }
  async function protectOutput(path) {
    check(isAbsolute(path) && isInside(root, path) && isInside(actual, await realpath(dirname(path))),
      '交接状态需要保存在本次本机目录中。');
    let info;
    try { info = await lstat(path, { bigint: true }); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (!info) return;
    check(info.isFile() && info.nlink === 1n && ![...observed.values()].some(record =>
      !relative(record.canonical, path) || record.identity === signature(info)), '交接状态不能指向源片或其他核验记录。');
  }
  return { file, text, json, matches, verifySnapshot, protectOutput };
}

function checkPolicy(index, policy, state) {
  check(policy.version >= 4 && policy.version === index.policyVersion && state.continuationPolicyVersion === policy.version
    && state.continuationPolicyPath === index.policy, '本机策略版本或引用不一致。');
  check(policy.provider === 'jimeng-web' && policy.credits?.source === 'free-gifts-only' && policy.credits.purchaseAllowed === false
    && policy.maxOwnBrowserWindows === 1 && policy.generateAdditionalVideos === false, '生成渠道、免费额度或单窗口限制不完整。');
  check(policy.idempotency?.persistUniqueIntentBeforeClick === true && policy.idempotency.compareInputHashAndPromptBeforeSubmission === true
    && Array.isArray(policy.idempotency.neverResubmitStatuses)
    && [...protectedStates].every(status => policy.idempotency.neverResubmitStatuses.includes(status)), '未找到完整的镜头去重规则。');
}

async function latestReceipt(files, runId, row, plan) {
  const path = row.latestRetryReceipt || row.lastContinuationResult;
  if (!path) return null;
  const receipt = await files.json(path);
  check(receipt.originalRunId === runId && (receipt.shot === undefined || receipt.shot === row.shot), '镜头回执来自其他任务。');
  const retry = !!row.latestRetryReceipt;
  const intent = await files.json(retry ? receipt.intentPath : row.lastContinuationIntent);
  const key = retry ? 'authorizationId' : 'intentId';
  check(intent.originalRunId === runId && intent.shot === row.shot && intent[key] && intent[key] === receipt[key],
    '提交意图和回执编号不一致。');
  if (retry && row.oneTimeRetryAuthorization) {
    const auth = row.oneTimeRetryAuthorization;
    check(auth.id === receipt.authorizationId && auth.exclusiveIntentPath === receipt.intentPath, '重试回执与该镜头的单次意图不一致。');
  }
  check((intent.firstFrameSha256 || intent.inputSha256) === plan.inputSha256 && intent.prompt === plan.prompt
    && intent.model === plan.model, '提交意图与原首帧、完整提示词或模型不匹配。');
  for (const source of [intent, intent.parameters].filter(Boolean)) {
    check(['provider', 'model', 'mode', 'durationSeconds', 'aspectRatio', 'resolution', 'quantity', 'prompt']
      .every(field => source[field] === undefined || source[field] === plan[field])
      && ['inputSha256', 'firstFrameSha256'].every(field => source[field] === undefined || source[field] === plan.inputSha256),
    '提交意图与该镜头的生成参数不一致。');
  }
  return { receipt, intent };
}

const completedStates = new Set(['completed', 'succeeded', 'downloaded']);
const failedStates = new Set(['failed', 'generation-failed', 'moderation-failed', 'rejected']);

function remoteStatus(row, receipt) {
  const states = [row.status, receipt?.status];
  if (row.pendingIntent || states.some(status => status === 'uncertain' || status === 'submitting')) return 'uncertain';
  if (protectedStates.has(row.status)) return row.status;
  if (protectedStates.has(receipt?.status)) return receipt.status;
  if (row.status === 'not-dispatched') {
    return receipt?.status === 'not-dispatched' && receipt.accepted === false && receipt.submissionAttemptsThisCheck === 0
      && receipt.freeGiftCreditsCharged === 0 && receipt.providerAccepted !== true
      && (receipt.freeGiftCreditsAfter == null || receipt.freeGiftCreditsBefore === receipt.freeGiftCreditsAfter)
      ? 'not-dispatched' : 'uncertain';
  }
  // Accepted describes dispatch, not the outcome. A terminal row cannot
  // override a stale, negative or unrecognized result for the same attempt.
  if (states.some(status => failedStates.has(status))) return 'failed';
  if (completedStates.has(row.status)) {
    if (receipt && (!completedStates.has(receipt.status) || receipt.accepted === false ||
        receipt.providerAccepted === false || receipt.outputRetrieved === false)) return 'uncertain';
    if (!receipt && (row.lastContinuationIntent || row.oneTimeRetryAuthorization)) return 'uncertain';
    return 'completed';
  }
  if (receipt?.providerAccepted === true || receipt?.accepted === true) return 'submitted';
  return 'unverified';
}

const sameFile = (left, right) => typeof left === 'string' && typeof right === 'string' &&
  isAbsolute(left) && isAbsolute(right) && relative(left, right) === '';
const conversionFilter = 'setpts=PTS-STARTPTS,fps=16:round=up,trim=end_frame=80';
export const hasConversion = source => Object.hasOwn(source,'download') || Object.hasOwn(source,'conversionReport');

// Only a verified conversion can explain a difference between the hash in a
// provider receipt and the hash used by the 16 fps editor. The handoff also
// decodes both streams and checks all 80 frames against the source timestamps.
function checkedConversion(source, report) {
  const { original, video, sourceFrameIndices: indices, sourceFrameSeconds: times } = report;
  check(report.version === 1 && report.audioIncluded === false && report.filter === conversionFilter &&
    report.sha256 === source.sha256 && report.sourceSha256 === source.download.sha256 &&
    sameFile(report.asset,source.path) && sameFile(report.source,source.download.path) &&
    report.sha256 !== report.sourceSha256, '降帧报告与原下载或合成副本不一致。');
  check(verifiedVideo(video) && video.frames === 80 && video.hasAudio === false && Math.abs(video.seconds - 5) <= .01 &&
    Number.isFinite(video.timing.firstSeconds) && Math.abs(video.timing.firstSeconds) <= .0011 &&
    original?.decoded === true && original.width === video.width && original.height === video.height &&
    Number.isFinite(original.fps) && original.fps > 16 && Number.isInteger(original.frames) &&
    original.frames / original.fps >= 4.999 && Number.isFinite(original.seconds) && original.seconds >= 5 &&
    original.timing?.passed === true && original.timing.checkedFrames === original.frames &&
    Number.isFinite(original.timing.maxDriftMs) && original.timing.maxDriftMs >= 0 && original.timing.maxDriftMs <= 1.1,
  '降帧报告的时长、帧率或画面尺寸异常。');
  check(Array.isArray(indices) && Array.isArray(times) && indices.length === 80 && times.length === 80 &&
    indices.every((n,i) => Number.isInteger(n) && n < original.frames && (i ? n > indices[i-1] : n === 0) &&
      Number.isFinite(times[i]) && (i ? times[i] > times[i-1] : times[i] === 0) && times[i] <= i / 16 &&
      i / 16 - times[i] <= 1 / original.fps + .0011001 && Math.abs(times[i]-n/original.fps) <= .0011001) &&
    verifiedMotion(report.motion) && verifiedComparison(report.comparison),
  '降帧报告缺少有效的 80 帧原始时间或画面对照。');
}

export function verifiedComparison(match) {
  return Number.isFinite(match?.meanError) && match.meanError >= 0 && match.meanError <= 1.5 &&
    Number.isFinite(match.maxError) && match.maxError >= match.meanError && match.maxError <= 4;
}

async function checkDownload(files, source, records) {
  const converted = hasConversion(source);
  const original = converted ? source.download : source;
  const claims = records.flatMap(data => [data.outputSha256,data.downloadSha256,data.output?.sha256,data.download?.sha256])
    .filter(hash => hash != null);
  check(claims.every(hash => hash === original?.sha256) && records.every(data =>
    [data.output?.path,data.download?.path].every(path => path == null || sameFile(path,original?.path))),
  '原片哈希或路径与镜头取回回执不匹配。');
  if (!converted) return;
  check(source.shot >= 3 && claims.length > 0 && isHash(original?.sha256) && isHash(source.conversionReport?.sha256)
    && await files.matches(original.path,original.sha256,256 * 1024 * 1024), '降帧镜头缺少可核实的下载回执、原片或转换报告。');
  const report = await files.json(source.conversionReport.path,source.conversionReport.sha256);
  checkedConversion(source,report);
}

async function inspectShot(files, context, shot) {
  const { index, recipe, state, policy, manifest } = context;
  const result = { shot, frameVerified: false, sourceVerified: false, status: 'unverified', recordedAt: null, issue: '' };
  try {
    const frame = recipe.firstFrames[shot - 1];
    check(frame && await files.matches(frame.path, frame.sha256), '首帧哈希不匹配。');
    result.frameVerified = true;
    const source = manifest.sources[shot - 1];
    check(source?.shot === shot, '清单中的镜头顺序不正确。');
    const original = recipe.completedOriginalShots.find(entry => entry.shot === shot);
    if (original) {
      check(!hasConversion(source) && sameFile(original.path,source.path) && original.sha256 === source.sha256 && await files.matches(original.path, original.sha256), '原始镜头与清单不一致。');
    } else {
      const row = state[`shot${shot}`], plan = recipe.jimengShots.find(entry => entry.shot === shot);
      check(row?.shot === shot && (!row.model || row.model === plan?.model) && plan?.originalRunId === index.activeRunId, '缺少该镜头对应的持久进度。');
      check(plan.model === policy.model && plan.provider === policy.provider && plan.durationSeconds === policy.durationPerShotSeconds
        && plan.aspectRatio === policy.aspectRatio && plan.resolution === policy.resolution && plan.quantity === 1
        && plan.mode === '首尾帧' && typeof plan.prompt === 'string' && plan.prompt.trim(), '镜头配方与本次策略不一致。');
      check(plan.inputSha256 === frame.sha256 && await files.matches(plan.input, frame.sha256), '生成输入与本镜头首帧不一致。');
      const { receipt, intent } = await latestReceipt(files, index.activeRunId, row, plan) || {};
      result.recordedAt = timestamp(receipt?.observedAt) || timestamp(row.lastObservedAt);
      result.status = remoteStatus(row, receipt);
      if (result.status === 'not-dispatched') {
        const diagnostic = await undispatchedEvidence(files, receipt, intent, row);
        if (diagnostic) result.diagnostic = diagnostic;
        else {
          result.status = 'uncertain';
          result.issue = '定位、人工操作、任务列表或积分证据不一致或不完整，请先核实原任务。';
        }
      }
      if (!source.sha256) {
        check(!row.outputRetrieved, '记录称已取回原片，清单仍缺少文件哈希。');
        return result;
      }
      await checkDownload(files,source,[row,receipt].filter(Boolean));
      check(row.outputRetrieved === true && result.status === 'completed',
      '清单已填原片，但镜头仍缺少明确的取回记录，禁止重提。');
    }
    check(await files.matches(source.path, source.sha256), '原片哈希不匹配。');
    result.sourceVerified = true;
    result.status = 'verified-file';
  } catch (error) {
    result.status = 'check-evidence';
    result.issue = reason(error);
  }
  return result;
}

async function indexPresent(path) {
  try { await lstat(path); return true; }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

const indexPath = runtimeDir => join(resolve(runtimeDir), 'jimeng-workflow', 'index.json');

// The status panel and the handoff must agree on the active run. The caller
// may add more files before it verifies that all sources remained unchanged.
export async function readGeneration(runtimeDir) {
  const path = indexPath(runtimeDir);
  if (!await indexPresent(path)) return null;
  const files = await localFiles(runtimeDir);
  const index = await files.json(path);
  check(index.version === 1 && typeof index.activeRunId === 'string' && index.activeRunId.trim(), '缺少当前运行编号。');
  const [runbook, recipe, policy, state, manifest] = await Promise.all([
    files.text(index.runbook), files.json(index.recipe), files.json(index.policy), files.json(index.state), files.json(index.publicationManifest),
  ]);
  check(runbook.includes(index.activeRunId) && [recipe, policy, manifest].every(row => row.originalRunId === index.activeRunId)
    && [state.originalRunId, state.lastManualCheck?.originalRunId].every(id => !id || id === index.activeRunId)
    && recipe.publicationManifest === index.publicationManifest && state.publicationManifest === index.publicationManifest, '手册、配方、进度或发布清单不属于同一条视频。');
  checkPolicy(index, policy, state);
  check(recipe.firstFrames?.length === 4 && manifest.sources?.length === 4, '当前清单缺少四个镜头。');
  check(Array.isArray(recipe.completedOriginalShots) && Array.isArray(recipe.jimengShots) &&
    recipe.completedOriginalShots.length === 2 && recipe.jimengShots.length === 2 &&
    [...recipe.completedOriginalShots, ...recipe.jimengShots].every((entry, position) => entry.shot === position + 1), '镜头配方中有重复、缺失或来源错误的片段。');
  const hashes = manifest.sources.flatMap(source => [source.sha256,source.download?.sha256]).filter(Boolean);
  check(new Set(hashes).size === hashes.length, '清单重复使用同一原片。');
  const shots = await Promise.all([1, 2, 3, 4].map(shot => inspectShot(files, { index, recipe, policy, state, manifest }, shot)));
  return { files, index, recipe, manifest, state, policy, shots };
}

// Older standalone manifests have no local workflow index. Once one exists,
// every new handoff operation has to match that run and its verified sources.
export async function generationGuard(input, runtimeDir, manifestPath) {
  const generation = await readGeneration(runtimeDir);
  if (!generation) {
    check(!input.sources.some(hasConversion), '降帧镜头需先通过本机即梦索引核实下载和转换报告。');
    // A standalone manifest still needs the same file identities at every
    // write boundary, even after decoding and the initial API reads.
    const files = await localFiles(runtimeDir);
    const manifest = manifestPath ? await files.json(manifestPath) : structuredClone(input);
    check(isDeepStrictEqual(manifest, input), '交接期间发布清单发生变化，请重新核对。');
    await Promise.all([input.asset, ...input.sources.map(s => s.path), ...Object.values(input.verification).map(r => r.path)]
      .map(path => files.file(path)));
    await files.protectOutput(input.publicationState);
    return async () => {
      check(isDeepStrictEqual(manifest, input), '交接期间本次授权清单发生变化。');
      check(!await indexPresent(indexPath(runtimeDir)), '交接期间本机即梦索引已变化，请重新核对。');
      await files.verifySnapshot();
      await files.protectOutput(input.publicationState);
    };
  }
  const { files, index, recipe, manifest, policy, state, shots } = generation;
  check(!manifestPath || sameFile(index.publicationManifest,manifestPath), '交接命令的清单路径与本机即梦索引不一致。');
  check(isDeepStrictEqual(manifest, input), '交接清单与本机即梦索引指定的清单不同。');
  check(shots.every(shot => shot.frameVerified && shot.sourceVerified && shot.status === 'verified-file'),
    '四个镜头的首帧、原片及取回记录尚未全部核实，不能交接。');
  const rule = policy.publication;
  check(policy.publicationAuthorizedByThisChange === true && rule?.manifest === index.publicationManifest &&
    rule.scope === 'same-completed-video-once' && rule.accountId === manifest.accountId &&
    rule.visibility === manifest.visibility && rule.contentDeclaration === manifest.contentDeclaration &&
    rule.scheduleMode === 'when-ready' && rule.maxPerDay === 1 && rule.enableOnlyAfterVerifiedCompleteAsset === true &&
    rule.keepLegacyDailyGenerationDisabled === true && Array.isArray(rule.neverResubmitStatuses) &&
    ['running','submitting','submitted','published','uncertain'].every(value => rule.neverResubmitStatuses.includes(value)),
  '本机即梦策略与本条视频的单次发布授权、账号或排期不一致。');
  check(index.automationId === policy.automationId && index.automationId === state.automationId &&
    policy.idempotency.downloadOrAssemblyFailureDoesNotRegenerate === true,
  '本机即梦跟进记录或下载失败保护不一致。');
  const assembly = await files.json(recipe.assemblyInput);
  check(assembly.fit === 'contain' && assembly.duration === 20 && assembly.output === manifest.asset &&
    Array.isArray(assembly.clips) && assembly.clips.length === 4 &&
    assembly.clips.every((path, i) => path === manifest.sources[i].path), '合成输入与发布清单中的四段原片或成片不一致。');
  await Promise.all([manifest.asset, ...Object.values(manifest.verification).map(report => report.path)].map(path => files.file(path)));
  await files.protectOutput(manifest.publicationState);
  return async () => {
    check(isDeepStrictEqual(manifest, input), '交接期间本次授权清单发生变化。');
    await files.verifySnapshot();
    await files.protectOutput(manifest.publicationState);
  };
}
