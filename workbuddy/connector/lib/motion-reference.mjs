import { videoAttachment, editRates } from './local-video.mjs';

const positive=n=>Number.isSafeInteger(n) && n>0;
const natural=n=>Number.isSafeInteger(n) && n>=0;
export const secondsText=us=>String(Math.round(us)/1000000);
export const motionTime=us=>Number((Math.round(us)/1000000).toFixed(3))+' 秒';

const constantTime=(frame,rate)=>Math.round(frame*1000000/rate);
export function constantRate(timesUs,estimatedEnd=false) {
  if(estimatedEnd || !Array.isArray(timesUs) || timesUs.length<3) return;
  const rate=Math.round((timesUs.length-1)*1000000/timesUs.at(-1));
  if(editRates.includes(rate) && timesUs.every((time,i)=>time===constantTime(i,rate))) return rate;
}

export function referenceFile(input) {
  if(input===undefined) return;
  const file=videoAttachment(input?.path,input);
  const match=file?.path.split(/[\\/]/).at(-1).match(/^(?:finished-([\da-f]{64})|[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})\.(?:mp4|mov|webm)$/u);
  if(!file?.duration || !positive(input.frames) || input.frames>14400 || !positive(input.durationUs)
      || input.durationUs>120000000 || file.size>1024**3 || file.duration!==input.durationUs/1000000
      || !match || match[1] && match[1]!==file.sha256 || file.width*file.height>3840*2160
      || input.frames>input.durationUs)
    throw new Error('无法确认动作参考片，请重新选择本机视频。');
  const {frameRate,videoStartUs=0}=input;
  if(!natural(videoStartUs) || videoStartUs>120000000) throw new Error('参考片画面起点无效，请重新分析。');
  if(frameRate!==undefined && (!editRates.includes(frameRate) || input.estimatedEnd || input.frames<2 ||
     constantTime(input.frames,frameRate)!==input.durationUs)) throw new Error('原片帧率与时长不匹配。');
  return {...file,frames:input.frames,durationUs:input.durationUs,estimatedEnd:input.estimatedEnd===true,
    ...(videoStartUs?{videoStartUs}:{}),
    ...(frameRate?{frameRate}:{})};
}

export function referenceRange(input,reference) {
  if(input===undefined) return;
  const {sha256,startFrame,endFrame,startUs,endUs,beats=[]}=input||{};
  if(!reference || reference.sha256!==sha256 || !natural(startFrame) || !positive(endFrame)
      || !natural(startUs) || !positive(endUs) || startFrame>=endFrame || startUs>=endUs
      || endFrame>reference.frames || endUs>reference.durationUs
      || (startFrame===0)!==(startUs===0) || (endFrame===reference.frames)!==(endUs===reference.durationUs)
      || !Array.isArray(beats) || beats.length>12) throw new Error('原动作范围无效，请重新核对参考片。');
  const marks=beats.map((beat,i)=>{
    if(!natural(beat?.frame) || beat.frame<startFrame || beat.frame>=endFrame ||
        !natural(beat.us) || beat.us<startUs || beat.us>=endUs ||
        (beat.frame===startFrame)!==(beat.us===startUs) ||
        (i && (beat.frame<=beats[i-1].frame || beat.us<=beats[i-1].us)) ||
        typeof beat.note!=='string' || beat.note.length>160)
      throw new Error('动作标记与原片范围不符，请核对顺序和时间。');
    return {frame:beat.frame,us:beat.us,note:beat.note.trim()};
  });
  const {frameRate}=reference;
  if(input.frameRate!==undefined && input.frameRate!==frameRate ||
     frameRate && (constantTime(startFrame,frameRate)!==startUs || constantTime(endFrame,frameRate)!==endUs ||
       marks.some(mark=>constantTime(mark.frame,frameRate)!==mark.us)))
    throw new Error('原片帧率和切点不一致。');
  return {sha256,startFrame,endFrame,startUs,endUs,beats:marks,...(frameRate?{frameRate}:{})};
}

export function referenceDuration(shot) {
  return shot?.motion ? (shot.motion.endUs-shot.motion.startUs)/1e6 : Number(shot?.seconds)||0;
}

export function referenceIssue(project) {
  if(!project?.motionReference) return '';
  let previous;
  for (const shot of project.shots) {
    const motion=shot.motion;
    if (!motion) return '有镜头没有绑定原动作，逐镜核对后再拼接。';
    if (motion.sha256!==project.motionReference.sha256) return '原动作文件与已保存的分段不一致。';
    if (motion.frameRate!==project.motionReference.frameRate) return '各段原动作的帧率不一致，请核对项目。';
    if (previous && (motion.startFrame!==previous.endFrame || motion.startUs!==previous.endUs))
      return '原动作区间的顺序或衔接已改变，请检查跳段和重复片段。';
    previous=motion;
  }
  return '';
}

export function sameAsReference(reference,item) {
  if(!reference || !item) return false;
  const path=value=>typeof value!=='string'?'':/^[a-z]:[\\/]/i.test(value.trim()) ?
    value.trim().replaceAll('\\','/').toLowerCase():value.trim();
  return !!(item.asset && path(reference.path)===path(item.asset)) ||
    !!(reference.sha256 && item.localVideo?.path===item.asset && item.localVideo?.sha256===reference.sha256);
}

// Never send file names, SHA values, local paths or submission receipts in
// generator copy. Reference placeholders are instructions, not platform IDs.
// Corrections come from an explicit selection of review labels. Do not
// include private review text, file names or previous results in a prompt.
const corrections=Object.freeze({
  '动作不符':'逐帧对准原片的身体朝向、关节位置和运动方向，保留每次伸出、接触与收回。',
  '节奏偏移':'对齐开始、停顿和结束的每个时刻，全程按原速完成动作。',
  '画面停滞':'按参考片连续完成中间动作，原片运动时不要停在同一姿势，保留原有停顿。',
  '衔接跳变':'严格复现首尾帧的姿势、视线、主体位置和大小，前后帧自然衔接。',
  '角色变化':'按参考图锁定每个角色的外形、颜色与相对位置，交叠和转身后仍保持原身份。',
  '画面异常':'保持轮廓完整、身体结构自然、遮挡关系连续，避免闪烁、重影或多余肢体。',
  '声音异常':'仅输出无声画面。'
});
export const motionFlags=Object.freeze(Object.keys(corrections));
// The reference timestamp survives a revised take with a new in-point.
// Accept only whole, machine-formatted lines. No free-form text is carried.
export function filmReviewMark(line,motion) {
  const tag=/^\[成片 \d+(?:\.\d+)? 秒 \/ 参考 (\d+(?:\.\d+)?) 秒 \/ 本镜素材 \d+(?:\.\d+)? 秒\] (\S+)$/u.exec(line);
  if (!tag || !motionFlags.includes(tag[2])) return;
  const us=Math.round(Number(tag[1])*1e6);
  return {flag:tag[2],offsetUs:us>=motion.startUs && us<motion.endUs?us-motion.startUs:undefined};
}

export function correctionPrompt(range,fixes=[]) {
  if (!Array.isArray(fixes) || fixes.length>24) throw new Error('每镜最多选择 24 处修正。');
  return fixes.map(item=>{
    if (!item || typeof item!=='object' || !motionFlags.includes(item.flag) ||
        Object.keys(item).some(key=>!['flag','offsetUs'].includes(key)) ||
        item.offsetUs!==undefined && (!natural(item.offsetUs) || item.offsetUs>=range.endUs-range.startUs))
      throw new Error('问题标签或修正时间超出本镜范围。');
    const when=item.offsetUs===undefined?'全段':'片段内 '+secondsText(item.offsetUs)+' 秒';
    return when+'，'+corrections[item.flag];
  }).join('');
}

export function motionPrompt(project,index,{fixes}={}) {
  const shot=project.shots?.[index];
  const ref=referenceFile(project.motionReference);
  const range=referenceRange(shot?.motion,ref);
  if(!range) throw new Error('该镜头尚未绑定原动作。');
  const clean=value=>{
    const text=String(value || '').trim().replace(/\s+/gu,' ');
    if(/(?:https?|file):\/\/|[a-z]:[\\/]|\\\\|(?:^|\s)\/(?:home|users|mnt|tmp|var|private|opt)\//iu.test(text))
      throw new Error('请把文件路径或链接移到参考素材栏，提示词只保留画面描述。');
    return text && !/[。！？.!?]$/u.test(text)?text+'。':text;
  };
  const duration=secondsText(range.endUs-range.startUs);
  const identity=clean(project.subject);
  const rules=clean(project.visualIdentity);
  return [
    '编辑参考视频，按角色参考图替换主体外观。以这段视频的每一帧为动作依据。',
    '保留原镜头 '+duration+' 秒的动作顺序、方向、幅度、停顿和速度。保持原机位、构图、背景、光影和前后遮挡。',
    identity && '角色对应关系为'+identity,
    rules,
    '每个角色从头到尾保持同一身份，保留身体朝向、视线、肢体关节与接触位置。',
    shot.startState?.trim() && '起始姿势为'+clean(shot.startState),
    clean(shot.action),
    ...range.beats.map(mark=>'片段内 '+secondsText(mark.us-range.startUs)+' 秒，'+(mark.note?
      clean(mark.note):'匹配原片此时的姿势和运动方向。')),
    shot.endState?.trim() && '结束姿势为'+clean(shot.endState),
    clean(shot.camera),
    correctionPrompt(range,fixes),
    '不添加动作、道具、肢体、字幕或转场。保留原有镜头运动，避免变速、循环与定格。',
  ].filter(Boolean).join('');
}
