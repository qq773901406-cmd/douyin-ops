import { newShot, newVideo } from '../workbuddy/connector/lib/video-projects.mjs';
import { videoAttachment, checkedCut, shotRate } from '../shared/local-video.mjs';
import { referenceFile, referenceRange } from '../workbuddy/connector/lib/motion-reference.mjs';

export const studioFields = ['title','subject','setting','style','referenceVideo','characterReference','visualIdentity',
  'ratio','budget','provider','cost','status','asset','blocker','notes'];
const shotFields = ['action','camera','referenceImage','startState','endState','asset','reviewStatus','reviewNotes'];
export const legacyStudioKey = 'doufeng.video-editor.v1';
export const studioKey = account => 'doufeng.video-editor.v2.' + JSON.stringify(account || '');

// Only keep editable state. The workspace remains authoritative for platform
// receipts, rendering history and association with production runs.
function editorValues(p) {
  if (!p || !Array.isArray(p.shots) || p.shots.length < 1 || p.shots.length > 12) return null;
  const project = newVideo();
  if(p.motionReference!==undefined) {
    try { project.motionReference=referenceFile(p.motionReference); }
    catch { return null; }
  }
  for (const key of [...studioFields, 'id', 'createdAt', 'updatedAt', 'sourceProductId', 'revisionOf']) {
    if (p[key] == null) continue;
    if (typeof p[key] !== 'string') return null;
    project[key] = p[key];
  }
  const ids = new Set();
  project.shots = [];
  for (const [index, shot] of p.shots.entries()) {
    if (!shot || typeof shot !== 'object' || Array.isArray(shot)) return null;
    const id = shot.id ?? 'legacy-shot-' + (index + 1);
    if (typeof id !== 'string' || !id.trim() || ids.has(id)) return null;
    ids.add(id);
    const restored = newShot({ id, seconds: shot.seconds ?? '' });
    if(shot.motion!==undefined) {
      try { restored.motion=referenceRange(shot.motion,project.motionReference); }
      catch { return null; }
    }
    if (!['string','number'].includes(typeof restored.seconds)) return null;
    for (const key of shotFields) {
      if (shot[key] == null) continue;
      if (typeof shot[key] !== 'string') return null;
      restored[key] = shot[key];
    }
    const attachment = videoAttachment(restored.asset,shot.localVideo);
    if (attachment) restored.localVideo = attachment;
    else if (shot.localVideo && shot.localVideo.path === restored.asset) return null;
    if (shot.cut!==undefined) {
      try {
        const cut=checkedCut(shot.cut,attachment,shotRate(restored));
        if (cut) restored.cut=cut;
      } catch { return null; }
    }
    project.shots.push(restored);
  }
  if (p.aiGenerated === true || p.contentDeclaration === 'ai-generated') {
    project.aiGenerated = true;
    project.contentDeclaration = 'ai-generated';
  } else if (p.contentDeclaration === 'external-source') project.contentDeclaration = 'external-source';
  const upload = videoAttachment(project.asset,p.localVideo);
  if (upload) project.localVideo = upload;
  return project;
}

export function studioCache(account, editing) {
  const project = editorValues(editing);
  if (!project) throw new Error('无法暂存这份制作表单，请先保存或导出。');
  return JSON.stringify({ version:2, account, project, savedAt:new Date().toISOString() });
}

export function readStudioCache(state, storage) {
  const account = state.account || '';
  const current = studioKey(account);
  const stored = storage.getItem(current);
  const source = stored === null ? legacyStudioKey : current;
  const raw = stored ?? storage.getItem(legacyStudioKey);
  if (raw === null) return null;
  const problem = { source, problem:'本标签页有一份无法还原的制作表单，可先导出暂存内容。' };
  let cache;
  try { cache = JSON.parse(raw); } catch { return problem; }
  const legacy = source === legacyStudioKey;
  if (cache?.version !== (legacy ? 1 : 2) || !legacy && cache.account !== account) return problem;
  const project = editorValues(cache.project);
  if (!project) return problem;
  const original = project.id && state.videos.find(p => p.id === project.id);
  if (legacy && (!original || !project.updatedAt || original.updatedAt !== project.updatedAt))
    return { source, problem:'旧版暂存无法确认所属工作区，已保留原文。' };
  if (original) {
    if (original.revisionOf) project.revisionOf=original.revisionOf;
    else delete project.revisionOf;
  }
  if (original?.aiGenerated || original?.contentDeclaration === 'ai-generated') {
    project.aiGenerated = true;
    project.contentDeclaration = 'ai-generated';
  }
  const originals = new Map(original?.shots?.map(shot=>[shot.id,shot]));
  for (const shot of project.shots) {
    const saved = originals.get(shot.id);
    if (saved?.localVideo && saved.asset === shot.asset) {
      if (shot.cut && shot.cut.sha256!==saved.localVideo.sha256) return problem;
      shot.localVideo = structuredClone(saved.localVideo);
    }
  }
  if (original && original.asset === project.asset) {
    delete project.localVideo;
    if (original.localVideo) project.localVideo = structuredClone(original.localVideo);
    if (original.sourceProductionId) project.sourceProductionId=original.sourceProductionId;
  } else if (cache.project.localVideo && !project.localVideo) return problem;
  return { project, source };
}
