import test from 'node:test';
import assert from 'node:assert/strict';
import { saveVideoEdit, studioDraft } from '../workbuddy/connector/lib/video-projects.mjs';
import { normalizeState } from '../workbuddy/connector/lib/workspace-model.mjs';
import { moveToTrash, restoreTrash } from '../workbuddy/connector/lib/workspace-actions.mjs';
import { newVideo, newShot, copyVideo, validateVideo, videoPrompt, videoQuality, shotPrompt, shotBoundary, resetChangedCuts, petBriefsFromVideo } from '../workbuddy/connector/lib/video-projects.mjs';

const legacyVideo = () => ({
  id: 'existing-video', title: '已经完成的小猫视频', subject: '橘白小猫', setting: '客厅',
  style: '写实', ratio: '9:16', budget: 'free', provider: '外部生成工具', cost: '0',
  status: 'completed', asset: 'D:/existing/cat.mp4', blocker: '', notes: '保留原制作说明',
  sourceProductId: 'product-1', createdAt: '2026-10-16T00:00:00Z', updatedAt: '2026-10-17T00:00:00Z',
  shots: [
    { seconds: 3, action: '低头看发夹', camera: '中景' },
    { seconds: 5, action: '抬起前爪', camera: '近景' }
  ]
});

function readyVideo() {
  const project = newVideo('kitten');
  project.characterReference = 'D:/references/cat.png';
  project.referenceVideo = 'https://example.com/reference?clip=1';
  project.shots = project.shots.map((shot, index) => ({
    ...shot, referenceImage: `D:/references/shot-${index}.png`,
    asset: `D:/renders/shot-${index}.mp4`, reviewStatus: 'approved', reviewNotes: '角色、发夹和动作已人工核对'
  }));
  return project;
}

test('仅看过单镜的记录可保存，但不计为通过，换内容或帧率必须复核下一镜', () => {
  const project=readyVideo();
  project.shots[1].reviewStatus='clipChecked';
  const normalized=validateVideo(project);
  const check=videoQuality(normalized);
  assert.equal(normalized.shots[1].reviewStatus,'clipChecked');
  assert.equal(check.approvedCount,project.shots.length-1);
  assert.equal(check.readyForAssembly,false);
  assert.ok(check.issues.some(issue=>issue.code==='pending-review' && issue.message.includes('衔接')));
  for (const patch of [{localVideo:{sha256:'a'.repeat(64)}},{cut:{frameRate:30}}]) {
    const shots=structuredClone(normalized.shots);
    Object.assign(shots[0],patch);
    assert.deepEqual(resetChangedCuts(normalized.shots,shots),[]);
    shots[1].reviewStatus='approved';
    assert.deepEqual(resetChangedCuts(normalized.shots,shots),[1]);
    assert.equal(shots[1].reviewStatus,'pending');
  }
});

test('legacy completed projects retain all existing fields and receive stable optional defaults', () => {
  const original = legacyVideo();
  const before = structuredClone(original);
  const normalized = validateVideo(original);
  for (const [key, value] of Object.entries(original)) {
    if (key !== 'shots') assert.deepEqual(normalized[key], value);
  }
  original.shots.forEach((shot, index) => {
    for (const [key, value] of Object.entries(shot)) assert.deepEqual(normalized.shots[index][key], value);
    assert.equal(normalized.shots[index].id, `legacy-shot-${index + 1}`);
    assert.equal(normalized.shots[index].asset, '');
    assert.equal(normalized.shots[index].reviewStatus, 'pending');
  });
  assert.equal(normalized.referenceVideo, '');
  assert.equal(normalized.characterReference, '');
  assert.equal(normalized.visualIdentity, '');
  assert.deepEqual(validateVideo(normalized), normalized);
  assert.deepEqual(original, before);
  assert.equal(normalized.status, 'completed');
  assert.equal(videoQuality(normalized).readyForAssembly, false);
});

test('视频项目回读、回收站和修改标题保留制作凭据，换片或复制不转移原验收', () => {
  const record = { ...legacyVideo(), aiGenerated:true, sourceProductionId:'run1',
    generationReceipt:{ runId:'run1', shots:[{id:'shot-1'}] }, audioVerification:{ nonSilent:true },
    motionVerification:{ checked:true }, editVerification:{ cuts:4 } };
  const workspace = normalizeState({ videos:[record] });
  const trash = moveToTrash(workspace,'videos',record.id);
  const saved = normalizeState(structuredClone(workspace));
  restoreTrash(saved,trash.id);
  const [original] = saved.videos;
  assert.equal(original.contentDeclaration,'ai-generated');
  assert.equal(original.sourceProductionId,'run1');
  assert.deepEqual(original.generationReceipt,record.generationReceipt);
  const input = { ...original, title:'编辑后', aiGenerated:false, contentDeclaration:'', generationReceipt:{ shots:[] } };
  const updated = saveVideoEdit(input,original);
  assert.equal(updated.aiGenerated,true);
  assert.equal(updated.contentDeclaration,'ai-generated');
  assert.deepEqual(updated.generationReceipt,record.generationReceipt);
  assert.notEqual(updated.generationReceipt,original.generationReceipt);
  const edited = saveVideoEdit({ ...input, asset:'other.mp4' }, original);
  for (const copy of [edited, copyVideo(original), saveVideoEdit({ ...original, id:'new-id' },original)]) {
    for (const key of ['sourceProductionId','generationReceipt','audioVerification','motionVerification','editVerification'])
      assert.equal(copy[key],undefined,key);
    assert.equal(copy.aiGenerated,true);
  }
  assert.equal(saveVideoEdit({ ...record, generationReceipt:{ forged:true } }).generationReceipt,undefined);
});

test('成片转草稿带上声明，有历史稿件、回收站记录或每日生产归属时不能另建同源稿件', () => {
  const original = { ...legacyVideo(), sourceMediaTaskId:'example-task', contentDeclaration:'ai-generated' };
  const state = normalizeState({ videos:[original] });
  const { draft, existing } = studioDraft(original,state);
  assert.equal(existing,false);
  assert.equal(draft.aiGenerated,true);
  assert.equal(draft.contentDeclaration,'ai-generated');
  assert.equal(draft.sourceMediaTaskId,'example-task');
  assert.equal(draft.sourceVideoId,original.id);
  state.drafts.push(draft);
  const linked = studioDraft({ ...original, asset:'updated.mp4' },state);
  assert.equal(linked.changed,true);
  assert.equal(linked.draft,draft);
  assert.equal(linked.draft.asset,original.asset);
  assert.ok(studioDraft(original,state).existing);
  const trash = moveToTrash(state,'drafts',draft.id);
  assert.throws(() => studioDraft(original,state), /回收站/);
  restoreTrash(state, trash.id);
  state.drafts.push({ ...draft, id:'other' });
  assert.throws(() => studioDraft(original,state), /多份/);
  assert.throws(() => studioDraft({ ...original, sourceProductionId:'r' },{drafts:[]}),/每日生产/);
});

test('kitten template binds five separate actions to continuous explicit states', () => {
  const project = validateVideo(newVideo('kitten'));
  assert.equal(project.shots.length, 5);
  assert.equal(new Set(project.shots.map(shot => shot.id)).size, 5);
  assert.ok(project.visualIdentity.includes('左耳外侧'));
  assert.ok(project.shots.every(shot => shot.startState && shot.endState && shot.reviewStatus === 'pending'));
  for (let index = 1; index < project.shots.length; index++) {
    assert.equal(project.shots[index].startState, project.shots[index - 1].endState);
  }
  const copiedShot = newShot({ ...project.shots[0], id: undefined });
  assert.notEqual(copiedShot.id, project.shots[0].id);
  assert.equal(copiedShot.action, project.shots[0].action);
});

test('legacy id migration avoids identifiers already used by a newer shot', () => {
  const project = legacyVideo();
  project.shots[0].id = 'legacy-shot-2';
  const normalized = validateVideo(project);
  assert.equal(normalized.shots[0].id, 'legacy-shot-2');
  assert.notEqual(normalized.shots[1].id, normalized.shots[0].id);
  assert.deepEqual(validateVideo(normalized), normalized);
});

test('two kittens have four independent five-second beats with matching handoffs, no simulated assets or approvals', () => {
  const project = validateVideo(newVideo('kitten-duet'));
  assert.equal(project.budget, 'free');
  assert.equal(project.ratio, '9:16');
  assert.deepEqual(project.shots.map(shot => shot.seconds), [5, 5, 5, 5]);
  assert.equal(new Set(project.shots.map(shot => shot.action)).size, 4);
  assert.equal(new Set(project.shots.map(shot => shot.id)).size, 4);
  assert.equal(shotBoundary(project.shots, 0), null);
  for (const [i, shot] of project.shots.entries()) {
    assert.ok(!shot.asset && !shot.referenceImage && shot.reviewStatus === 'pending');
    if (i) assert.equal(shotBoundary(project.shots, i).status, 'match');
    for (const key of ['subject', 'setting', 'visualIdentity']) assert.ok(shotPrompt(project, i).includes(project[key]));
  }
  assert.equal(videoQuality(project).readyForAssembly, false);
  project.shots[1].startState = ' ';
  assert.equal(shotBoundary(project.shots, 1).status, 'missing');
  project.shots[1].startState = '橘猫在右侧';
  assert.equal(shotBoundary(project.shots, 1).status, 'check');
});

test('single-shot prompts only include the selected performance and visual constraints', () => {
  const project = readyVideo(), shot = project.shots[2];
  project.notes = 'private note';
  project.provider = 'local vendor';
  project.shots[0].action = '';
  const original = structuredClone(project);
  const text = shotPrompt(project, 2);
  assert.match(text, /^4 秒，9:16，一镜到底/);
  for (const key of ['action', 'camera', 'startState', 'endState']) assert.ok(text.includes(shot[key]));
  for (const value of [shot.id, shot.reviewNotes, project.notes, project.provider, 'D:/', 'https:', project.shots[4].action]) assert.ok(!text.includes(value));
  assert.deepEqual(project, original);
  for (const i of [-1, 10, 0.5, '1']) assert.throws(() => shotPrompt(project, i), /已有分镜/);
  assert.throws(() => shotPrompt(project, 0), /填写本镜动作/);
  shot.seconds = '4.5';
  assert.throws(() => shotPrompt(project, 2), /时长/);
  shot.seconds = '5'; project.ratio = 'unspecified';
  assert.throws(() => shotPrompt(project, 2), /画幅/);
});

test('daily pet action transfer keeps four separate beats and rejects paths and unsuitable scripts', () => {
  const project = newVideo('kitten-duet');
  assert.deepEqual(petBriefsFromVideo(project), project.shots.map(shot => shot.action));
  assert.match(project.shots[2].endState, /外侧前爪/);
  assert.match(project.shots[3].startState, /外侧前爪/);
  assert.throws(() => petBriefsFromVideo(newVideo('kitten')), /四个镜头/);
  for (const bad of ['', 'a'.repeat(181), 'a\0', '看 https://example.org/clip', '读 C:\\desk\\cat.png', 'file:///mnt/clip']) {
    project.shots[1].action = bad;
    assert.throws(() => petBriefsFromVideo(project), /镜头 2/);
  }
  project.shots[1].action = '  一只猫\n跳到同伴身旁  ';
  assert.equal(petBriefsFromVideo(project)[1], '一只猫 跳到同伴身旁');
});

test('using a repeated path blocks assembly readiness while preserving case-sensitive URL paths', () => {
  const project = readyVideo();
  project.shots[2].asset = '  d:\\RENDERS\\SHoT-0.MP4 ';
  project.shots[3].asset = 'https://example.org/cats/A.mp4';
  project.shots[4].asset = 'https://example.org/cats/a.mp4';
  const quality = videoQuality(project);
  assert.equal(quality.readyForAssembly, false);
  assert.equal(quality.issues.length, 1);
  assert.equal(quality.issues[0].code, 'reused-asset');
  assert.equal(quality.issues[0].shotIndex, 2);
  assert.match(quality.issues[0].message, /分镜 1 /);
  project.shots[2].asset = project.shots[3].asset;
  assert.equal(videoQuality(project).issues[0].shotIndex, 3);
});

test('changes to cut order and end frame invalidate only affected approvals without erasing evidence', () => {
  const original = readyVideo().shots;
  const swapped = structuredClone(original);
  [swapped[1], swapped[2]] = [swapped[2], swapped[1]];
  assert.deepEqual(resetChangedCuts(original, swapped), [1, 2, 3]);
  assert.deepEqual(swapped.map(s => s.reviewStatus), ['approved', 'pending', 'pending', 'pending', 'approved']);
  for (const shot of swapped) {
    const source = original.find(s => s.id === shot.id);
    assert.equal(shot.reviewNotes, source.reviewNotes);
    assert.equal(shot.asset, source.asset);
  }
  const removed = structuredClone(original).slice(1);
  assert.deepEqual(resetChangedCuts(original, removed), [0]);
  const edits = structuredClone(original);
  edits[0].endState += '   ';
  edits[1].asset = 'new.mp4';
  edits[2].seconds = 6;
  edits[3].reviewStatus = 'rejected';
  edits[3].endState = '回头';
  assert.deepEqual(resetChangedCuts(original, edits), [2, 4]);
  assert.equal(edits[3].reviewStatus, 'rejected');
  assert.deepEqual(resetChangedCuts(original, edits), []);
});

test('copying a project keeps references and planned states while resetting every generated result', () => {
  const original = { ...readyVideo(), id: 'finished', status: 'completed', asset: 'D:/renders/final.mp4', cost: '42', budget: 'confirm' };
  const before = structuredClone(original);
  const copy = validateVideo(copyVideo(original));
  assert.equal(copy.id, undefined);
  assert.equal(copy.status, 'planned');
  assert.equal(copy.asset, '');
  assert.equal(copy.cost, '');
  assert.equal(copy.characterReference, original.characterReference);
  assert.equal(copy.referenceVideo, original.referenceVideo);
  assert.equal(copy.visualIdentity, original.visualIdentity);
  copy.shots.forEach((shot, index) => {
    assert.notEqual(shot.id, original.shots[index].id);
    for (const field of ['referenceImage', 'startState', 'endState', 'seconds', 'action', 'camera']) assert.equal(shot[field], original.shots[index][field]);
    assert.equal(shot.asset, '');
    assert.equal(shot.reviewStatus, 'pending');
    assert.equal(shot.reviewNotes, '');
  });
  assert.deepEqual(original, before);
});

test('new project and shot fields reject incorrect types, excessive lengths and duplicate ids', () => {
  const cases = [
    [project => { project.characterReference = { path: 'cat.png' }; }, /角色参考图必须是文本/],
    [project => { project.characterReference = 'x'.repeat(2001); }, /角色参考图不能超过/],
    [project => { project.visualIdentity = null; }, /角色视觉约束必须是文本/],
    [project => { project.visualIdentity = 'x'.repeat(5001); }, /角色视觉约束不能超过/],
    [project => { project.referenceVideo = 'javascript:alert(1)'; }, /参考视频链接须为/],
    [project => { project.referenceVideo = 'https://user:password@example.com/video'; }, /参考视频链接须为/],
    [project => { project.shots[0].referenceImage = false; }, /参考图必须是文本/],
    [project => { project.shots[0].startState = 'x'.repeat(2001); }, /起点状态不能超过/],
    [project => { project.shots[0].endState = []; }, /终点状态必须是文本/],
    [project => { project.shots[0].asset = 'D:/clip\n.mp4'; }, /素材路径含不支持的控制字符/],
    [project => { project.shots[0].reviewStatus = 'done'; }, /验收状态无效/],
    [project => { project.shots[0].reviewNotes = 'x'.repeat(5001); }, /验收备注不能超过/],
    [project => { project.shots[1].id = project.shots[0].id; }, /编号为空或重复/],
    [project => { project.shots[0].id = ''; }, /编号为空或重复/]
  ];
  for (const [change, expected] of cases) {
    const project = readyVideo();
    change(project);
    assert.throws(() => validateVideo(project), expected);
  }
});

test('quality checklist flags missing assets, rejected shots and uncertain continuity without rewriting review records', () => {
  const project = readyVideo();
  assert.deepEqual(videoQuality(project), { shotCount: 5, approvedCount: 5, readyForAssembly: true, issues: [] });
  project.shots[1].asset = '';
  project.shots[2].reviewStatus = 'rejected';
  project.shots[2].reviewNotes = '发夹消失';
  project.shots[3].startState = '另一间屋子，发夹在右耳';
  const before = structuredClone(project);
  const quality = videoQuality(project);
  assert.equal(quality.readyForAssembly, false);
  assert.equal(quality.approvedCount, 4);
  assert.ok(quality.issues.some(issue => issue.code === 'missing-asset' && issue.shotIndex === 1));
  assert.ok(quality.issues.some(issue => issue.code === 'rejected' && issue.shotId === project.shots[2].id && issue.message.includes('发夹消失')));
  assert.ok(quality.issues.some(issue => issue.code === 'continuity-review' && issue.shotIndex === 3 && issue.message.includes('不代表画面一定有误')));
  assert.deepEqual(project, before);
  assert.equal(videoQuality({ shots: [null] }).readyForAssembly, false);
  assert.equal(videoQuality(null).shotCount, 0);
  const unfinished = readyVideo();
  unfinished.shots[0].action = '';
  unfinished.shots[0].seconds = 0;
  assert.ok(videoQuality(unfinished).issues.some(issue => issue.code === 'shot-action'));
  assert.ok(videoQuality(unfinished).issues.some(issue => issue.code === 'shot-duration'));
});

test('exported production plan carries references, states, rejection notes and honest material status', () => {
  const project = readyVideo();
  project.shots[0].asset = '';
  project.shots[0].reviewStatus = 'pending';
  project.shots[1].reviewStatus = 'rejected';
  project.shots[1].reviewNotes = '左前爪数量异常，重新生成';
  const prompt = videoPrompt(project);
  assert.ok(prompt.includes(`角色参考图：${project.characterReference}`));
  assert.ok(prompt.includes(`参考视频：${project.referenceVideo}`));
  assert.ok(prompt.includes(`参考图：${project.shots[0].referenceImage}`));
  assert.ok(prompt.includes(`起点状态：${project.shots[0].startState}`));
  assert.ok(prompt.includes(`终点状态：${project.shots[0].endState}`));
  assert.ok(prompt.includes('缺少素材，尚未记录生成结果'));
  assert.ok(prompt.includes('需返工；左前爪数量异常，重新生成'));
  assert.ok(prompt.includes('3/5 个镜头已登记验收通过'));
  assert.ok(prompt.includes('没有读取文件、调用模型或验证画面'));
  assert.ok(prompt.includes('不代表已经生成视频'));
  assert.ok(videoPrompt(legacyVideo()).includes('待绑定'));
});
