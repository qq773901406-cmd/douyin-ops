import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { clipRate, shotRate } from '../shared/local-video.mjs';
import { assemblyIssue } from '../shared/studio-assembly.mjs';

const issue = (message,status=409) => Object.assign(new Error(message),{status,code:'requires_action'});
const hash = input => createHash('sha256').update(JSON.stringify(input)).digest('hex');
const prefix = 'studio-assembly:';
export const assemblyKind = 'media.studio';
export function studioOnlyTask(input) {
  return input?.kind === assemblyKind || typeof input?.idempotencyKey === 'string' && input.idempotencyKey.startsWith(prefix);
}

function savedProject(state,id) {
  if (typeof id !== 'string' || !id || id.length>100 || !state?.account) throw issue('请选择工作区内的制作项目。',400);
  const project = state.videos.find(row=>row.id===id);
  if (!project) throw issue('制作项目不存在，请重新载入。',404);
  const blocker = assemblyIssue(project);
  if (blocker) throw issue(blocker.message,400);
  return project;
}

// Changing notes or saving the same form cannot start a second render.
// The full version is still checked before reading files and before archiving.
function identity(state,project) {
  const key = prefix + hash([state.account,project.id,project.ratio,project.contentDeclaration,
    ...(shotRate(project.shots[0])===clipRate?[]:[shotRate(project.shots[0])]),
    project.shots.map(s=>[s.asset,s.localVideo?.sha256,...(s.cut?[s.cut.startFrame,s.cut.endFrame]:[])])]);
  return { projectId:project.id, account:state.account, version:hash(project), key };
}

export function checkedProject(state,ref) {
  if (!ref || state?.account !== ref.account) throw issue('工作区已变化，已停止合成，未覆盖原项目。');
  const project = savedProject(state,ref.projectId), expected = identity(state,project);
  if (ref.key !== expected.key || ref.version !== expected.version)
    throw issue('分镜或制作项目已变化，请重新核对后合成。');
  return project;
}

export function studioHandler(media,workspace) {
  return {
    readOnly:true,
    async validate(input) {
      checkedProject((await workspace.read()).value,input);
      return input;
    },
    async execute(input,context) {
      if (context.task?.idempotencyKey !== attemptKey(input) || context.task.schedule?.type !== 'once' ||
          context.task.enabled || context.task.kind !== assemblyKind)
        throw issue('制作台拼接仅允许单次本机执行。');
      const project = checkedProject((await workspace.read()).value,input);
      return media.execute('edit',{
        title:project.title,ratio:project.ratio,platform:'douyin',clipPaths:project.shots.map(s=>s.asset)
      },{...context,studio:{ref:input,expected:project.shots.map(s=>s.localVideo?.sha256),
        ...(project.motionReference ? {referenceSha256:project.motionReference.sha256,rate:shotRate(project.shots[0]),
          sourceTimeline:{sha256:project.motionReference.sha256,videoStartUs:project.motionReference.videoStartUs || 0,
            ranges:project.shots.map(({motion:m})=>[m.startFrame,m.endFrame,m.startUs,m.endUs])}} : {}),
        cuts:project.shots.map(s=>s.cut),
        declaration:project.aiGenerated?'ai-generated':project.contentDeclaration}});
    }
  };
}

const retryStates = new Set(['requires_action','cancelled','failed']);
const attemptKey = input => input.retryOf ? prefix + hash([input.key,input.retryOf]) : input.key;

function inspect(state,ref) {
  const byKey = new Map(state.tasks.map(t=>[t.idempotencyKey,t]));
  let key=ref.key, retryOf;
  const seen = new Set();
  for (;;) {
    const task=byKey.get(key);
    if (!task) return { receipt:{status:'ready'} };
    if (task.kind!==assemblyKind || task.input.projectId!==ref.projectId || task.input.account!==ref.account ||
        task.input.key!==ref.key || task.schedule.type!=='once' || task.enabled || !task.readOnly ||
        task.input.retryOf!==retryOf || seen.has(task.id))
      throw issue('合成任务与当前项目不一致，请在运营任务中核实。');
    seen.add(task.id);
    const attempts=state.runs.filter(r=>r.taskId===task.id);
    const run=attempts[0];
    if (attempts.length>1 || run && (run.id!==task.lastRunId || run.status!==task.status ||
        run.kind!==task.kind || !run.readOnly || !isDeepStrictEqual(run.input,task.input)) ||
        !run && (task.lastRunId || !['paused','cancelled'].includes(task.status)))
      throw issue('合成回执需要人工核实，未再次执行。');
    const follow=attemptKey({key:ref.key,retryOf:task.id});
    if (byKey.has(follow)) {
      if (!retryStates.has(task.status) || run?.output!=null) throw issue('原合成结果不允许重试，请查看原任务。');
      retryOf=task.id; key=follow;
      continue;
    }
    const receipt={taskId:task.id,status:task.status,oldVersion:task.input.version!==ref.version,
      ...(retryOf?{retryOf}: {})};
    if (run?.status==='completed') {
      const {videoId,draftId,media,publicationSubmitted}=run.output || {};
      if (!videoId || !draftId || !media?.decoded || !media.frames || !media.audio ||
          !/^[a-f0-9]{64}$/u.test(media.sha256) || publicationSubmitted!==false)
        throw issue('合成回执不完整，请查看原任务。');
      Object.assign(receipt,{videoId,draftId,frames:media.frames,seconds:media.seconds,sha256:media.sha256});
    } else if (run) {
      const message=run.status==='running' ? run.progress?.message : run.error;
      receipt.message=String(message || '').slice(0,500);
    }
    return {task,run,receipt};
  }
}

// Never create another attempt based only on the scheduler's error. A
// complete, decoded file may already exist even if archiving was interrupted.
async function statusFor(operations,state,ref,wb) {
  const {task,run,receipt}=inspect(state,ref);
  if (!retryStates.has(receipt.status) || run?.output!=null) return receipt;
  if (!run) return {...receipt,action:'retry'};
  if (!operations.media?.studioResult) return receipt;
  const {action,job}=await operations.media.studioResult(task,run);
  if (action==='restore') {
    if (!job?.archiveRestoredAt) {
      const project = wb.videos.find(v=>v.id===ref.projectId);
      if (!project?.shots.every(s=>s.localVideo?.sha256)) return receipt;
      return {...receipt,action};
    }
    const {sha256,frames,seconds}=job.media;
    return {...receipt,status:'completed',restored:true,videoId:'media-'+job.id,
      draftId:'media-draft-'+job.id,sha256,frames,seconds};
  }
  if (action==='retry' && !hasProjection(wb,task.id)) return {...receipt,action};
  return receipt;
}

function hasProjection(wb,id) {
  return [...wb.videos,...wb.drafts,...(wb.trash || []).map(r=>r.item)].some(row=>row?.sourceMediaTaskId===id);
}

export async function assemblyStatus(operations,projectId) {
  const {value} = await operations.workspace.read();
  const project = savedProject(value,projectId);
  return statusFor(operations,await operations.runner.snapshot(),identity(value,project),value);
}

export async function startAssembly(operations,body,workspaceRevision) {
  const action=body?.action;
  const explicit=Object.hasOwn(body||{},'action') || Object.hasOwn(body||{},'taskId');
  if (!body || Object.keys(body).some(k=>!['projectId','account','action','taskId'].includes(k)) ||
      explicit && (!['retry','restore'].includes(action) || typeof body.taskId!=='string' || !body.taskId))
    throw issue('请在制作台核对项目和操作对应的原任务。',400);
  const {runner,workspace} = operations;
  const {value,revision} = await workspace.read();
  if (!workspaceRevision || revision!==workspaceRevision || value.account!==body.account)
    throw issue('保存的工作区已变化，请先同步并核对当前项目。');
  const project = savedProject(value,body.projectId), ref = identity(value,project);
  let state = await runner.snapshot(), receipt = await statusFor(operations,state,ref,value);
  if (explicit) {
    if (body.taskId!==receipt.taskId || action!==receipt.action) {
      if (action==='retry' && receipt.retryOf===body.taskId ||
          action==='restore' && receipt.taskId===body.taskId && receipt.restored) return receipt;
      throw issue('原任务已变化或结果无法核实，未开始新操作。');
    }
  } else if (!['ready','paused'].includes(receipt.status)) return receipt;
  if (state.scheduler.busy) throw issue('本机正在执行其他运营任务，稍后再开始拼接。');
  try {
    if (action==='restore') {
      const {task,run}=inspect(state,ref);
      await operations.media.restoreStudio({task,run,ref,revision});
      return await assemblyStatus(operations,project.id);
    }
    if (receipt.status==='ready' || action==='retry') {
      const input=action==='retry'?{...ref,retryOf:receipt.taskId}:ref;
      state = await runner.create({
        kind:assemblyKind,idempotencyKey:attemptKey(input),input,enabled:false,
        schedule:{type:'once',at:new Date().toISOString()},name:'分镜合成 · ' + project.title
      },state.revision);
      receipt = inspect(state,ref).receipt;
    }
    if (receipt.status!=='paused') return receipt;
    if (receipt.oldVersion) throw issue('原拼接计划的项目版本已改变，未启动。');
    const fresh=await workspace.read();
    checkedProject(fresh.value,ref);
    if (receipt.retryOf && hasProjection(fresh.value,receipt.retryOf)) throw issue('原任务已有关联成片，请先核对。');
    await runner.enqueue(receipt.taskId,state.revision);
    return inspect(await runner.snapshot(),ref).receipt;
  } catch (error) {
    // After a lost claim or a competing tab's archive, only read the result.
    const latest=await assemblyStatus(operations,project.id);
    if (latest.taskId && latest.status!=='paused' &&
        (!explicit || latest.retryOf===body.taskId || latest.taskId===body.taskId && latest.restored)) return latest;
    throw error;
  }
}
