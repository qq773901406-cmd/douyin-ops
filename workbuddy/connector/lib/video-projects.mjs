import { videoAttachment, checkedCut, shotRate, editableClip } from './local-video.mjs';
import { referenceFile, referenceRange, referenceDuration, referenceIssue, sameAsReference, motionPrompt, secondsText } from './motion-reference.mjs';

export const videoStatuses = { planned: '构思中', ready: '待制作', producing: '制作中', blocked: '遇到问题', completed: '已完成' };
export const videoRatios = ['9:16', '16:9', '1:1'];
export const videoReviewStatuses = { pending: '待验收', clipChecked: '本镜已看，待核对衔接', approved: '已通过', rejected: '需返工' };
const short = (value, max = 5000) => String(value ?? '').trim().slice(0, max);

function optionalText(value, maximum, label, singleLine = false) {
  if (value === undefined) return '';
  if (typeof value !== 'string') throw new Error(`${label}必须是文本。`);
  const normalized = value.trim();
  if (normalized.length > maximum) throw new Error(`${label}不能超过 ${maximum} 字符。`);
  if (/\u0000/u.test(normalized) || singleLine && /[\u0000-\u001f\u007f]/u.test(normalized)) throw new Error(`${label}含不支持的控制字符。`);
  return normalized;
}

export function newShot(overrides = {}) {
  if (overrides.localVideo && overrides.localVideo.path !== overrides.asset) {
    overrides = { ...overrides };
    delete overrides.localVideo;
    delete overrides.cut;
  }
  return {
    seconds: 5, action: '', camera: '中景，固定机位。',
    referenceImage: '', startState: '', endState: '', asset: '', reviewStatus: 'pending', reviewNotes: '',
    ...overrides,
    id: typeof overrides.id === 'string' && overrides.id.trim() ? overrides.id.trim() : `shot-${globalThis.crypto.randomUUID()}`
  };
}

// These are the actual five-second I2V inputs when a creator explicitly
// chooses fixed prompts. Never infer this mode from a project name.
export function kittenDuetPrompts() {
  return [
    'From beside its ear, the black and white kitten on the right reaches its inner paw towards the lens. Its pink pad fills the lower foreground below both eyes. Both paws return to its chest. The orange tabby tilts its head. Static camera.',
    'The orange tabby on the left lifts both front paws from its chest to the sides of its ears, eyes visible. The black and white kitten blinks. The tabby lowers both paws to its chest, still standing. Static camera.',
    'The orange tabby on the left offers its inner paw for a high five. The black and white kitten raises its outer paw on screen right. Their paws miss. The tabby retracts its paw. The outer paw stays raised. Static wide shot.',
    'The black and white kitten on the right looks at its raised outer paw and slowly draws it to its chest. The orange tabby tracks the paw. Both face the camera. The tabby tilts its head. Only ears twitch. Static camera.'
  ];
}

export function kittenDuetStory(prompts) {
  // Changing even one fixed prompt leaves this authored storyboard.
  if (!Array.isArray(prompts) || prompts.length !== 4 || kittenDuetPrompts().some((p, i) => prompts[i] !== p)) return '';
  return '右边的黑白猫把粉扑扑的爪垫伸向镜头。左边的橘猫跟着举起双爪，轻轻贴在耳边。橘猫伸爪等着击掌，黑白猫却举起了外侧的爪子，扑了个空。它瞄一眼举错的爪，默默收回胸前。两只猫一起看向镜头，橘猫歪了歪头。';
}

export const kittenDuetTitles = Object.freeze([
  '说好一起击掌，怎么举错爪了', '橘猫的爪子在半空等了一会儿', '黑白猫悄悄收回了那只爪', '击掌的时候，队友举了另一只爪'
]);
export const kittenDuetCaptions = Object.freeze([
  '橘猫的爪子都伸好了，你猜黑白猫举了哪一边？',
  '你先注意到那只举错的爪子，还是最后那个歪头？',
  '黑白猫低头看了看自己的爪子。它是不是也发现了？',
  '这次没对上。再来一遍，它俩能击到掌吗？'
]);

// Exclude quotes, escapes and JSON delimiters from the model grammar.
export const petPromptPattern = "^[A-Za-z][A-Za-z ,.!?:;()'-]{79,449}$";
const promptCharacters = new RegExp(petPromptPattern);
export function petPromptIssue(prompt) {
  if (typeof prompt !== 'string' || !promptCharacters.test(prompt) || (prompt.match(/[A-Za-z]{2,}/g) || []).length < 12) {
    return '请写 80–450 个字符、至少 12 个词的英文动作。以英文字母开头，只用英文和常用标点。';
  }
  return '';
}

export function actionSignature(prompt) {
  // Keep subject words such as "the first kitten". Only remove standalone
  // sequence labels, punctuation and spacing that can hide a repeated beat.
  return prompt.toLowerCase()
    .replace(/^(?:the )?(?:(?:first|second|third|fourth|last|final|opening|closing) (?:shot|scene|clip|take)|(?:shot|scene|clip|take) (?:one|two|three|four|first|second|third|fourth|[a-d]))\b[ .,:!-]*/u, '')
    .replace(/^(?:first|second|third|fourth|last|finally|next|then)\s*[:,.-]\s*/u, '')
    .replace(/[^a-z]+/gu, ' ').trim();
}

function kittenDuet() {
  const poses = [
    '橘猫在左后方，两只前爪悬在胸前。右前方的黑白猫张着嘴，双爪贴着耳边看镜头。',
    '两猫站立，前爪收在胸前。左边橘猫歪着头，右边黑白猫张嘴望向镜头。',
    '两猫看向镜头，橘猫在左，黑白猫在右，各自双爪停在胸口，后脚稳稳着地。',
    '两猫并排，左边橘猫双爪停在胸前，右边黑白猫歪头，把靠画面右边的外侧前爪举到耳边，另一爪留在胸前。',
    '两猫前爪都收至胸前，一起看镜头，橘猫学着黑白猫的样子歪头。'
  ];
  const scenes = [
    ['第一秒，黑白猫把靠画面中间的前爪从耳旁探向镜头。到第 2 秒，粉色爪垫靠近镜头下沿，双眼仍然可见。接着它把两爪收至胸前，橘猫晚半拍歪头。',
      '固定低机位，黑白猫在右前方，左后方保留橘猫全身。只有伸出的爪垫变大，镜头不推近。'],
    ['第一秒，橘猫抬起胸前的双爪。第 2 到 3 秒，两爪分开轻贴耳边，露出两眼。黑白猫慢半拍眨眼。最后两秒橘猫放低双爪，仍然站着。',
      '固定低机位，橘猫占左前景，黑白猫留在右后方。两猫的耳尖和前爪都入画。'],
    ['第一秒橘猫望向同伴，伸出靠中间的前爪等它击掌。黑白猫慢半拍举起靠画面右边的外侧前爪。两爪隔空错开。最后一秒橘猫缩回爪子，黑白猫仍举着那只爪。',
      '正面固定全景，橘猫在左，黑白猫在右。保留两猫之间的空隙、耳尖和脚掌接地点。'],
    ['第一秒黑白猫瞄向自己举错的爪。第 2 到 3 秒，它把这只爪缓缓收回胸前，橘猫的目光跟着爪子移动。两猫一起看向镜头，橘猫晚半拍歪头，最后半秒只动耳尖。',
      '低机位双猫同框。保持上一镜的站位和地面接触点，两张脸都在焦内。']
  ];
  return {
    ...newVideo(), title: '说好一起击掌，怎么举错爪了',
    subject: '两只写实幼猫。左侧是额头带条纹的橘色虎斑猫，右侧是头顶有黑斑、鼻梁和胸口雪白的黑白猫。',
    setting: '同一间明亮的屋子，浅色地砖，窗光从画面左侧照入，背景家具位置固定。',
    style: '真实毛发与柔和日光，动作俏皮。用视线、前爪和半拍的时间差讲故事。',
    visualIdentity: '全程只有这两只猫，保持脸纹、体型、尾巴与左右关系。后脚承重，前爪从肩部自然带动，两猫轮廓分开。光线和地面倒影一致，无新增服饰或道具。全镜静音，始终不叠加字幕、对白文字或贴纸。',
    notes: '按四个五秒镜头准备独立首帧。核对伸爪、抱头、举错爪和收爪的先后。单镜保持静音，合成时再配原创音乐。',
    shots: scenes.map(([action, camera], index) => newShot({ action, camera, startState: poses[index], endState: poses[index + 1] }))
  };
}

/** Only the visible actions transfer to a local planning draft. Never infer
 * media, approval, notes, cost, or a production request from a project. */
export function petBriefsFromVideo(project) {
  const shots = project?.shots;
  if (!Array.isArray(shots) || shots.length !== 4 || shots.some(shot => shot?.seconds !== 5)) {
    throw new Error('请选择四个镜头、每镜五秒的制作项目。');
  }
  return shots.map((shot, i) => {
    const text = typeof shot.action === 'string' ? shot.action.trim().replace(/\s+/gu, ' ') : '';
    if (!text || text.length > 180 || /[\u0000-\u001f\u007f]/u.test(text)) {
      throw new Error(`镜头 ${i + 1} 的动作需要 1–180 字，请在制作台精简后再带入。`);
    }
    if (/(?:https?:\/\/|file:|[a-z]:[\\/]|\\\\|\/(?:home|users|mnt|tmp|var)\/)/iu.test(text)) {
      throw new Error(`镜头 ${i + 1} 的动作里有路径或网址，请只保留动作说明。`);
    }
    return text;
  });
}

export function newVideo(template = 'blank') {
  if (template === 'kitten-duet') return kittenDuet();
  const kitten = template === 'kitten';
  const states = [
    '同一客厅木地板上，小猫坐着，粉色蝴蝶结发夹在前爪旁的地上。',
    '同一客厅木地板上，小猫坐着低头看向前爪旁的粉色蝴蝶结发夹。',
    '同一客厅木地板上，小猫坐着，左前爪触到地上的粉色蝴蝶结发夹。',
    '同一客厅木地板上，小猫坐着，左前爪将粉色蝴蝶结发夹举在胸前。',
    '同一客厅木地板上，小猫坐着，粉色蝴蝶结发夹固定在左耳外侧，双前爪自然垂下。',
    '同一客厅木地板上，小猫坐着向右轻摆上身，粉色蝴蝶结发夹仍固定在左耳外侧。'
  ];
  return {
    title: kitten ? '小猫捡到发夹后跳舞' : '',
    subject: kitten ? '一只圆脸橘白小猫，白色口鼻、胸口和前爪，橘色额头与背部，全程使用同一角色参考。' : '',
    setting: kitten ? '温暖明亮的客厅，木地板，柔和日光，背景简洁。' : '',
    style: kitten ? '可爱写实，轻松搞笑，动作连贯，自然毛发质感。' : '',
    referenceVideo: '', characterReference: '',
    visualIdentity: kitten ? '圆脸、短耳、橘白毛色及胖瘦比例与角色参考一致；不添加墨镜、衣服或嘴叼物。唯一道具是同一枚粉色蝴蝶结发夹；戴好后始终在左耳外侧。背景与光线保持一致。' : '',
    ratio: '9:16', budget: 'free', provider: '', cost: '', status: 'planned',
    asset: '', blocker: '', notes: '',
    shots: kitten ? [
      newShot({ seconds: 3, action: '小猫低头看向地上的粉色蝴蝶结发夹。', camera: '中景，固定机位，猫与发夹同时入镜。', startState: states[0], endState: states[1] }),
      newShot({ seconds: 3, action: '小猫用左前爪轻触发夹。', camera: '前爪和发夹特写，固定机位。', startState: states[1], endState: states[2] }),
      newShot({ seconds: 4, action: '小猫将发夹举到胸前。', camera: '中近景，完整保留左前爪与发夹。', startState: states[2], endState: states[3] }),
      newShot({ seconds: 4, action: '小猫把发夹戴到左耳外侧。', camera: '头部与左前爪近景，动作过程不遮挡发夹。', startState: states[3], endState: states[4] }),
      newShot({ seconds: 4, action: '小猫向右轻摆一次上身。', camera: '全身固定镜头，留足头顶和脚下空间。', startState: states[4], endState: states[5] })
    ] : [newShot()]
  };
}

// Archival metadata belongs to one rendered file. It is retained on ordinary
// edits, never accepted as proof of a new render or a publication.
const renderFields = ['localVideo', 'generationReceipt', 'audioVerification', 'motionVerification', 'editVerification',
  'sourceProductionId', 'sourceProductionResumeId', 'sourceMediaTaskId', 'originalTaskId', 'originalMediaId', 'downloadRecovery'];
const aiContent = video => video?.aiGenerated === true || video?.contentDeclaration === 'ai-generated';

export function saveVideoEdit(input, original) {
  const next = { ...input };
  const same = original?.asset && original.asset === String(input.asset || '').trim() && original.id === input.id;
  for (const key of renderFields) {
    delete next[key];
    if (same && Object.hasOwn(original,key)) next[key] = original[key];
  }
  if (aiContent(original)) {
    next.aiGenerated = true;
    next.contentDeclaration = 'ai-generated';
  } else if (original?.contentDeclaration) next.contentDeclaration = original.contentDeclaration;
  const project=validateVideo(next);
  if(original?.motionReference && original.id===input.id) {
    const byId=new Map(original.shots.map(shot=>[shot.id,shot]));
    for(const shot of project.shots) {
      if(['approved','clipChecked'].includes(shot.reviewStatus) && (original.motionReference.sha256!==project.motionReference?.sha256 ||
         (original.motionReference.videoStartUs||0)!==(project.motionReference?.videoStartUs||0) ||
         JSON.stringify(byId.get(shot.id)?.motion)!==JSON.stringify(shot.motion))) shot.reviewStatus='pending';
    }
  }
  return project;
}

// Older imports kept the upload receipt only on the finished project. Bind
// it when editing that same file, without migrating persisted workspaces.
export function bindFinishedClip(project) {
  const shot=project.shots?.[0];
  if (project.status!=='completed' || project.sourceProductionId || project.shots?.length!==1 ||
      !shot || shot.localVideo || shot.cut || shot.motion || shot.asset!==project.asset) return project;
  const localVideo=editableClip(project.asset,project.localVideo);
  return localVideo ? {...project,shots:[{...shot,localVideo}]} : project;
}

export function studioPublishTitle(project) {
  // Only the revision workflow appends this internal suffix. Ordinary
  // titles with the same text must be preserved.
  return project.revisionOf && project.title.replace(/（修订 \d+）$/u,'').trim() || project.title;
}

export function copyVideo(input) {
  const copy = structuredClone(input);
  delete copy.id; delete copy.createdAt; delete copy.updatedAt; delete copy.revisionOf;
  for (const key of renderFields) delete copy[key];
  copy.title = `${short(input.title, 114) || '视频项目'}（副本）`;
  copy.status = 'planned'; copy.asset = ''; copy.blocker = ''; copy.cost = '';
  copy.shots = (copy.shots || []).map(shot => newShot({ ...shot, id: undefined, asset: '', reviewStatus: 'pending', reviewNotes: '' }));
  return copy;
}

// A cut from a finished import gets a separate editable timeline. In
// particular its draft must not point to the original full-length video.
export function trimFinishedClip(project,cut) {
  const shot=project.shots[0];
  const file=editableClip(project.asset,project.localVideo);
  if (project.sourceProductionId || project.status!=='completed' || project.shots.length!==1 ||
      !file || shot.asset!==file.path || shot.localVideo?.sha256!==file.sha256 || shot.motion ||
      !checkedCut(cut,file)) throw new Error('请从已登记的本机成片中选取有效片段。');
  const next=copyVideo(project);
  next.title=(short(project.title,114) || '本机成片')+'（剪辑）';
  next.notes=project.notes || '从本机成片截取，原片和原草稿保留。';
  next.provider='本机剪辑';
  next.shots=[newShot({...next.shots[0], asset:file.path,localVideo:file,cut:{...cut},
    seconds:Math.max(1,Math.round((cut.endFrame-cut.startFrame)/shotRate(shot)))})];
  return next;
}

export function validateVideo(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('视频项目格式不正确。');
  const project = { ...newVideo() };
  for (const key of ['title', 'subject', 'setting', 'style', 'provider', 'asset', 'blocker', 'notes']) project[key] = short(input[key], key === 'title' ? 120 : 5000);
  if (!project.title) throw new Error('请填写视频名称。');
  project.referenceVideo = optionalText(input.referenceVideo, 2000, '参考视频链接', true);
  if (project.referenceVideo) {
    let url;
    try { url = new URL(project.referenceVideo); } catch { throw new Error('参考视频链接须为完整的 HTTP(S) 网址。'); }
    if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || url.username || url.password) throw new Error('参考视频链接须为无账号密码的 HTTP(S) 网址。');
  }
  project.characterReference = optionalText(input.characterReference, 2000, '角色参考图', true);
  project.visualIdentity = optionalText(input.visualIdentity, 5000, '角色视觉约束');
  if (input.motionReference!==undefined) project.motionReference=referenceFile(input.motionReference);
  project.ratio = input.ratio ?? '9:16';
  project.status = input.status ?? 'planned';
  project.budget = input.budget ?? 'free';
  if (!videoRatios.includes(project.ratio)) throw new Error('画幅请选择 9:16、16:9 或 1:1。');
  if (!Object.hasOwn(videoStatuses, project.status)) throw new Error('视频状态无效。');
  if (!['free', 'confirm'].includes(project.budget)) throw new Error('费用策略无效。');
  project.cost = short(input.cost, 30);
  if (project.cost && (!Number.isFinite(Number(project.cost)) || Number(project.cost) < 0)) throw new Error('预计费用应为非负数字，未知时留空。');
  if (project.budget === 'free' && Number(project.cost) > 0) throw new Error('当前要求仅免费，请修改费用策略后再记录付费方案。');
  if (!Array.isArray(input.shots) || !input.shots.length || input.shots.length > 12) throw new Error('请保留 1–12 个分镜。');
  const shotIds = new Set();
  const declaredShotIds = new Set(input.shots.map(shot => typeof shot?.id === 'string' ? shot.id.trim() : '').filter(Boolean));
  project.shots = input.shots.map((shot, index) => {
    if (!shot || typeof shot !== 'object' || Array.isArray(shot)) throw new Error(`分镜 ${index + 1} 格式不正确。`);
    const seconds = Number(shot?.seconds);
    if (!Number.isInteger(seconds) || seconds < 1 || seconds > 120) throw new Error(`分镜 ${index + 1} 的时长应为 1–120 秒的整数。`);
    const action = short(shot?.action);
    if (!action) throw new Error(`请描述分镜 ${index + 1} 的画面。`);
    // Deterministic IDs keep legacy projects stable across reads without touching their files.
    let id = shot.id === undefined ? `legacy-shot-${index + 1}` : optionalText(shot.id, 100, `分镜 ${index + 1} 编号`, true);
    if (shot.id === undefined) while (declaredShotIds.has(id) || shotIds.has(id)) id += '-legacy';
    if (!id || shotIds.has(id)) throw new Error(`分镜 ${index + 1} 编号为空或重复。`);
    shotIds.add(id);
    const reviewStatus = shot.reviewStatus === undefined ? 'pending' : shot.reviewStatus;
    if (typeof reviewStatus !== 'string' || !Object.hasOwn(videoReviewStatuses, reviewStatus)) throw new Error(`分镜 ${index + 1} 验收状态无效。`);
    const asset = optionalText(shot.asset, 2000, `分镜 ${index + 1} 素材路径`, true);
    const attachment = videoAttachment(asset,shot.localVideo);
    if (shot.localVideo && asset && shot.localVideo.path === asset && !attachment)
      throw new Error(`分镜 ${index + 1} 的本机素材记录不完整，请重新选择视频。`);
    const motion=referenceRange(shot.motion,project.motionReference);
    const cut = shot.localVideo && shot.localVideo.path!==asset ? undefined : checkedCut(shot.cut,attachment,shotRate({motion}));
    return {
      ...(motion ? {motion} : {}),
      id, seconds, action, camera: short(shot.camera, 1000),
      referenceImage: optionalText(shot.referenceImage, 2000, `分镜 ${index + 1} 参考图`, true),
      startState: optionalText(shot.startState, 2000, `分镜 ${index + 1} 起点状态`),
      endState: optionalText(shot.endState, 2000, `分镜 ${index + 1} 终点状态`),
      asset, ...(attachment ? {localVideo:attachment} : {}), ...(cut ? {cut} : {}),
      reviewStatus,
      reviewNotes: optionalText(shot.reviewNotes, 5000, `分镜 ${index + 1} 验收备注`)
    };
  });
  if (project.status === 'blocked' && !project.blocker) throw new Error('请记录遇到的问题，方便下次继续。');
  if (project.status === 'completed' && !project.asset) throw new Error('标记完成前，请填写成片文件路径或链接。');
  for (const key of ['id', 'createdAt', 'updatedAt', 'sourceProductId']) if (input[key]) project[key] = short(input[key], 100);
  const revisionOf=optionalText(input.revisionOf,100,'原制作项目编号',true);
  if (revisionOf && revisionOf!==project.id && project.motionReference) project.revisionOf=revisionOf;
  if (aiContent(input)) {
    project.aiGenerated = true;
    project.contentDeclaration = 'ai-generated';
  } else if (input.contentDeclaration === 'external-source') project.contentDeclaration = input.contentDeclaration;
  if (project.asset) {
    for (const key of renderFields) if (input[key] != null) project[key] = structuredClone(input[key]);
  }
  return project;
}

export function studioDraft(project, state) {
  const video = validateVideo(project);
  if (!video.id || video.status !== 'completed') throw new Error('请先完成制作并填写成片路径。');
  if (sameAsReference(video.motionReference,video)) throw new Error('原动作参考片不能代替成片，请核对项目结果。');
  const matches = state.drafts.filter(d => d.sourceVideoId === video.id);
  if (matches.length > 1) throw new Error('此项目已有多份发布草稿，请到发布计划核对原稿。');
  if (matches.length) return { draft:matches[0], existing:true, changed:matches[0].asset !== video.asset };
  if (state.trash?.some(entry => entry.collection === 'drafts' && entry.item.sourceVideoId === video.id))
    throw new Error('此项目的发布草稿已在回收站，请在数据管理中恢复原稿。');
  if (video.sourceProductionId) throw new Error('此项目由每日生产管理，请在那里核对原稿与回执。');
  const draft = {
    id:crypto.randomUUID(), sourceVideoId:video.id, sourceProductId:video.sourceProductId || '',
    platform:'douyin', pubTitle:studioPublishTitle(video), format:'视频', asset:video.asset, caption:'', hashtags:'', cover:'',
    status:'待人工准备', date:new Date().toLocaleDateString('zh-CN')
  };
  if (video.localVideo) draft.localVideo = structuredClone(video.localVideo);
  if (video.contentDeclaration) draft.contentDeclaration = video.contentDeclaration;
  if (video.aiGenerated) draft.aiGenerated = true;
  if (video.sourceMediaTaskId) draft.sourceMediaTaskId = video.sourceMediaTaskId;
  return { draft, existing:false, changed:false };
}

/** Compare the written cut, without inferring what the video actually shows. */
export function shotBoundary(shots, index) {
  if (!Number.isInteger(index) || index < 1 || !shots?.[index] || !shots[index - 1]) return null;
  const text = value => typeof value === 'string' ? value.trim() : '';
  const before = text(shots[index - 1].endState);
  const after = text(shots[index].startState);
  const comparable = value => value.replace(/\s+/gu, ' ');
  return { before, after, status: !before || !after ? 'missing' : comparable(before) === comparable(after) ? 'match' : 'check' };
}

/** Each review includes the cut into the shot. Preserve notes, assets and explicit rejections. */
export function resetChangedCuts(previous, current) {
  const incoming = shots => new Map(shots.map((shot, i) => {
    const last = shots[i - 1];
    return [shot.id, last && JSON.stringify([last.id, last.asset?.trim(), last.endState?.trim(), Number(last.seconds),last.cut?.startFrame,last.cut?.endFrame,last.localVideo?.sha256,last.cut?.frameRate,last.localVideo?.videoStartUs,last.localVideo?.videoDurationUs])];
  }));
  const was = incoming(previous), now = incoming(current);
  const reset = [];
  for (const [i, shot] of current.entries()) {
    if (shot.reviewStatus === 'approved' && was.has(shot.id) && was.get(shot.id) !== now.get(shot.id)) {
      shot.reviewStatus = 'pending';
      reset.push(i);
    }
  }
  return reset;
}

/** A record checklist, not a filesystem check or an automatic visual quality verdict. */
export function videoQuality(input = {}) {
  const shots = Array.isArray(input?.shots) ? input.shots : [];
  const hasText = value => typeof value === 'string' && !!value.trim();
  const issues = [], assets = new Map();
  const timing=referenceIssue({...input,shots});
  if(timing) issues.push({code:'motion-timeline',message:timing});
  if (!hasText(input?.characterReference)) issues.push({ code: 'character-reference', message: '尚未绑定角色参考图。' });
  if (!hasText(input?.visualIdentity)) issues.push({ code: 'visual-identity', message: '尚未填写角色外观与道具的视觉约束。' });
  if (!shots.length) issues.push({ code: 'no-shots', message: '尚未添加分镜。' });
  for (const [shotIndex, value] of shots.entries()) {
    const shot = value || {};
    const add = (code, message) => issues.push({ code, message: `分镜 ${shotIndex + 1}：${message}`, shotId: shot.id, shotIndex });
    if (!hasText(shot.action)) add('shot-action', '单镜动作待补充。');
    if(sameAsReference(input.motionReference,shot)) add('motion-source','请用实际生成结果替换参考原片。');
    if (!Number.isInteger(Number(shot.seconds)) || Number(shot.seconds) < 1 || Number(shot.seconds) > 120) add('shot-duration', '镜头时长须为 1–120 秒的整数。');
    if (!hasText(shot.referenceImage) && !hasText(input?.characterReference)) add('shot-reference', '缺少镜头参考图或可继承的角色参考图。');
    if (!hasText(shot.startState)) add('start-state', '起点状态待补充。');
    if (!hasText(shot.endState)) add('end-state', '终点状态待补充。');
    if (!hasText(shot.asset)) add('missing-asset', '尚未记录镜头素材。');
    else {
      const asset = shot.asset.trim();
      const key = /^[a-z]:[\\/]/i.test(asset) ? asset.replaceAll('\\', '/').toLowerCase() : asset;
      if (assets.has(key)) add('reused-asset', `与分镜 ${assets.get(key) + 1} 记录了同一素材，请核对是否误用了相同视频。`);
      else assets.set(key, shotIndex);
    }
    if (shot.reviewStatus === 'rejected') add('rejected', `镜头需返工${hasText(shot.reviewNotes) ? `：${shot.reviewNotes.trim()}` : '，请补充问题备注'}。`);
    else if (shot.reviewStatus === 'clipChecked') add('pending-review', shotIndex ? '本镜已看，请核对与上一镜的衔接。' : '已看过本镜，请核对开场。');
    else if (shot.reviewStatus !== 'approved') add('pending-review', '镜头尚未验收通过。');
    if (shotBoundary(shots, shotIndex)?.status === 'check') {
      add('continuity-review', '起点与上一镜终点的记录不同，请核对动作、道具位置和场景衔接；文字不同不代表画面一定有误。');
    }
  }
  return { shotCount: shots.length, approvedCount: shots.filter(shot => shot?.reviewStatus === 'approved').length, readyForAssembly: issues.length === 0, issues };
}

/** A single generation prompt excludes file locations and production records. */
export function shotPrompt(project, index) {
  const shot = project?.shots?.[index];
  if (!Number.isInteger(index) || index < 0 || !shot) throw new Error('请选择已有分镜。');
  if (shot.motion) return motionPrompt(project,index);
  const seconds = Number(shot.seconds);
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > 120) throw new Error('请先核对本镜时长。');
  if (!videoRatios.includes(project.ratio)) throw new Error('请先核对画幅。');
  const sentence = value => {
    const text = String(value || '').trim().replace(/\s+/gu, ' ');
    return text && !/[。！？.!?]$/u.test(text) ? text + '。' : text;
  };
  if (!sentence(shot.action)) throw new Error('请先填写本镜动作。');
  return [
    `${seconds} 秒，${project.ratio}，一镜到底。`,
    ...[project.subject, project.setting, project.style, shot.camera].map(sentence),
    shot.startState?.trim() && `开场时，${sentence(shot.startState)}`,
    sentence(shot.action),
    shot.endState?.trim() && `收尾时，${sentence(shot.endState)}`,
    sentence(project.visualIdentity)
  ].filter(Boolean).join('');
}

export function videoPrompt(input) {
  const p = validateVideo(input);
  const quality = videoQuality(p);
  let elapsed = 0;
  const shots = p.shots.map((shot, index) => {
    const start = elapsed; elapsed = Number((elapsed+referenceDuration(shot)).toFixed(6));
    return [
      `分镜 ${index + 1}｜${start}–${elapsed} 秒｜编号：${shot.id}`,
      ...(shot.motion ? [
        '原动作区间 '+secondsText(shot.motion.startUs)+'–'+secondsText(shot.motion.endUs)+' 秒，出点不含，原片逐帧对照。',
        '本镜替换提示词　'+motionPrompt(p,index)
      ]:[]),
      `参考图：${shot.referenceImage || p.characterReference || '待绑定，先确认角色与关键帧'}`,
      `起点状态：${shot.startState || '待补充'}`, `单镜动作：${shot.action}`,
      `镜头：${shot.camera || '自然构图，动作清晰'}`, `终点状态：${shot.endState || '待补充'}`,
      `镜头素材记录：${shot.asset || '缺少素材，尚未记录生成结果'}`,
      ...(shot.cut ? [`使用范围 ${(shot.cut.startFrame/shotRate(shot)).toFixed(3)}–${(shot.cut.endFrame/shotRate(shot)).toFixed(3)} 秒，按 ${shotRate(shot)} 帧/秒拼接`] : []),
      `验收记录：${videoReviewStatuses[shot.reviewStatus]}${shot.reviewNotes ? `；${shot.reviewNotes}` : ''}`
    ].join('\n');
  });
  return [
    `视频制作任务：${p.title}`, `画幅：${p.ratio}；目标总时长：${elapsed} 秒。`,
    `主角：${p.subject || '按分镜设定保持一致'}`, `场景：${p.setting || '按分镜设定'}`, `风格：${p.style || '自然连贯'}`,
    `角色参考图：${p.characterReference || '待绑定'}`, `视觉约束：${p.visualIdentity || '待补充角色、服饰与道具的固定特征'}`,
    `参考视频：${p.referenceVideo || '未指定'}`,
    ...(p.motionReference ? ['本机原动作参考片　'+p.motionReference.fileName+'，'+p.motionReference.frames+' 帧'+
      (p.motionReference.estimatedEnd?'，片尾时长为估算值':'')+'。按每段原片范围绑定视频与角色参考图。'] : []),
    '', ...shots.flatMap(shot => [shot, '']),
    `制作检查：${quality.approvedCount}/${quality.shotCount} 个镜头已登记验收通过。`,
    ...(quality.issues.length ? quality.issues.map(issue => `待处理：${issue.message}`) : ['镜头记录已齐备；进入剪辑前仍需核实每个素材文件、播放效果与使用范围。']),
    '参考图、参考视频和素材路径只是记录，本制作单没有读取文件、调用模型或验证画面。验收通过表示已保存的人工验收记录。',
    '衔接检查：逐镜比较上一镜终点与下一镜起点；主动切换场景或道具状态时，在镜头说明中写明过渡方式。',
    '一致性要求：角色外观和道具保持一致，避免多余肢体、身体变形、道具闪现、画面闪烁和无意生成的文字。',
    '制作建议：每镜只完成一个动作；先确认角色参考与逐镜关键帧，再生成短片并逐镜验收。需返工、缺素材或未验收镜头先处理，再进入成片剪辑。',
    '剪辑建议：按动作选择每镜入出点，检查裁切、字幕位置和声音；不要用统一叠化掩盖角色或道具变化。需要精确舞步时使用本人制作或获授权的动作参考。音乐单独添加，使用可用的授权音源。',
    `费用约束：${p.budget === 'free' ? '仅使用已核实为免费的方案；遇到付费、额度不足或无法确认价格时先停止并说明。' : '执行前说明实际报价并取得确认。'}`,
    `计划工具：${p.provider || '待选择'}；预计费用（人民币）：${p.cost === '' ? '待核实' : p.cost + ' 元'}。`,
    p.notes ? `补充要求：${p.notes}` : '',
    '完成后返回真实成片路径或可访问链接；失败时记录原因。此文本是制作说明，不代表已经生成视频。'
  ].filter((line, index, all) => line || all[index - 1]).join('\n');
}
