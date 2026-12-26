import {isDeepStrictEqual} from 'node:util';
import {coastCopy,gateFor,matchesTitle,reversedBallot} from './coast-series.mjs';
import {checkComparisonCopy,checkComparisonSource,comparisonCopy} from './coast-side-story.mjs';

const mismatch='正片或投票轮次已变化。请先在连载页核对进度，暂勿转发旧投票。';
const compact=s=>s.normalize('NFKC').toUpperCase().replace(/[\s\p{Cf}]+/gu,'');
const unavailable=()=>({heading:'落日海岸 · 待核对',warning:mismatch});

// Only suggest audience copy for the current ballot. Neither text in the
// queue nor a hand-edited title can turn a side story into a voting post.
export function coastPublishNotes(state,run,{title,caption}){
  if(!run.episode?.coast&&!run.comparison)return null;
  try{
    const view=gateFor(state,run.account);
    if(!view)return unavailable();
    const {episode,options,question,kind}=view;
    const heading='落日海岸 · 第 '+episode+' 集';
    if(run.comparison){
      if(run.episode?.coast)return unavailable();
      checkComparisonSource(state,run.account,run.comparison);
      const {cta}=comparisonCopy(run.comparison);
      const note={heading:heading+(run.comparison.cut==='making'?' 制作幕后':' 对比番外'),
        detail:'番外不计票。不要把本条绑定为正片。'};
      try{checkComparisonCopy({title,caption,cta},run.comparison);}
      catch{return {...note,warning:'标题保留“落日海岸番外”，正文保留 A '+options[0]+' / B '+options[1]+' 和“'+cta+'”'};}
      return view.stage==='voting'?{...note,comment:cta}:
        {...note,detail:note.detail+' 先确认正片已公开并绑定，再引导观众投票。'};
    }
    const original=run.episode;
    if(view.runId!==run.id||original.episode!==episode||original.coast.season!==1||
        !isDeepStrictEqual(original.coast.options,options)||!isDeepStrictEqual(original.coast.setup,view.setup))
      return unavailable();
    if(view.stage==='finished'&&episode===4)return {heading:heading+' 收官',detail:'本季已收官，不开新投票。',comment:question};
    if(view.stage!=='bind'||options.length!==2)return unavailable();
    const line='A '+options[0]+' / B '+options[1];
    const note={heading:heading+' 正片',detail:'本轮选'+kind+'。公开后只绑定这条正片，每人一票。'};
    const warnings=[];
    if(!matchesTitle(title,view))
      warnings.push('当前标题无法匹配本轮投票。建议用“'+coastCopy(original).title+'”。');
    if(reversedBallot(caption,options)||!compact(caption).includes(compact(line))||
        /(?:本条不计票|投票请到|番外不计票)/u.test(compact(caption)))
      warnings.push('请核对正文，正片应在本条计票，选项顺序为 '+line+'。');
    if(warnings.length)return {...note,warning:warnings.join(' ')};
    return {...note,comment:question+' '+line+'。在这条视频下只留 A 或 B，每人一票。'};
  }catch{
    return unavailable();
  }
}

export function notesForFile(note){
  if(!note)return [];
  return ['',note.heading,note.detail,note.warning&&'发布前先核对 · '+note.warning,
    note.comment&&'可选评论提示（请自行确认后发送）',note.comment].filter(v=>typeof v==='string');
}
