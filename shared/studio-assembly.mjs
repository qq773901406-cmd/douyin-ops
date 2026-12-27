import { checkedCut, selectedDuration, shotRate, editableClip } from './local-video.mjs';
import { referenceIssue, sameAsReference } from '../workbuddy/connector/lib/motion-reference.mjs';

// Editorial guidance (prompt completeness and matching scene descriptions)
// is independent from the technical inputs required to join existing clips.
const local = path => typeof path === 'string' && /^(?:[a-z]:[\\/]|\/(?!\/))/iu.test(path) &&
  /\.(mp4|webm|mov|mkv)$/iu.test(path) && !/[\u0000-\u001f\u007f]/u.test(path);

export function assemblyIssue(project) {
  if (!Array.isArray(project?.shots) || !project.shots.length || project.shots.length > 12)
    return { message:'可截取单个镜头，或连续拼接 2–12 个镜头。' };
  if (project.sourceProductionId) return { message:'此项目由每日生产管理，请在原生产任务中核对。' };
  const issue=referenceIssue(project);
  if(issue) return {message:issue};
  const paths = new Map(), hashes = new Map();
  let seconds = 0;
  for (const [index,shot] of project.shots.entries()) {
    const at = '镜头 ' + (index+1);
    const issue = message => ({index,message:at + message});
    const path = typeof shot?.asset === 'string' ? shot.asset.trim() : '';
    if (!path) return issue('还没有视频，选择文件后可直接预览。');
    if (!local(path)) return issue('需要本机视频，支持 MP4、MOV、WebM 和 MKV。');
    const normal = /^[a-z]:/i.test(path) ? path.toLowerCase().replaceAll('\\','/') : path;
    const hash = shot.localVideo?.path === path && shot.localVideo.sha256;
    if (sameAsReference(project.motionReference,shot))
      return issue('使用了动作参考原片，请先选择生成后的镜头。');
    const earlier = paths.get(normal) || (hash && hashes.get(hash));
    if (earlier) return issue('与镜头 ' + earlier + ' 的素材重复，请更换后再验收。');
    paths.set(normal,index+1);
    if (hash) hashes.set(hash,index+1);
    if (shot.reviewStatus === 'clipChecked') return issue(index?'还需核对与上一镜的衔接。':'还需核对开场。');
    if (shot.reviewStatus === 'rejected') return issue('已退回，请更换素材或重新核对。');
    if (shot.reviewStatus !== 'approved') return issue('尚未通过验收，请先检查实际画面和声音。');
    try {
      const cut=checkedCut(shot.cut,hash && shot.localVideo,shotRate(shot));
      if (project.shots.length===1) {
        if (!editableClip(path,shot.localVideo)) return issue('请先选择有时长记录且不超过 1 GB 的本机视频。');
        if (!cut && !(project.motionReference && shot.motion)) return issue('请先截取片段。整片可直接导入，无需重复合成。');
      }
    }
    catch (error) { return issue('的'+error.message); }
    if (hash && Number.isFinite(shot.localVideo.duration)) seconds += selectedDuration(shot);
  }
  if (seconds > 120.001) return {message:'镜头实际总长超过 120 秒，请先精简。'};
  return null;
}
