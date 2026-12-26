import {askDraftEditor,editedContent} from './autopilot-brain.mjs';
import {validatePublishText} from '../shared/automation-model.mjs';
import {comparisonCopy,checkComparisonCopy} from './coast-side-story.mjs';

const fail=(message,code='EDITOR_INVALID',status=409)=>Object.assign(new Error(message),{code,status});
const check=signal=>{if(signal?.aborted)throw fail('精修已取消。','cancelled',499);};
const fieldList=['title','caption','hook','beats','cta','tags'];
const length=text=>Array.from(text).length;
const key=text=>text.normalize('NFKC').toLowerCase().replace(/[\p{P}\s]/gu,'');
const safeText=(text,max=120)=>{
  if(typeof text!=='string')return '';
  const cleaned=text.replace(/(?:https?:\/\/|www\.|file:|[a-z]:[\\/]|[\\/]|@)\S+|(?:[\w+.-]+)@[\w.-]+|\d{7,}|[\p{Cc}<>]/giu,' ');
  return Array.from(cleaned.replace(/\s+/g,' ').trim()).slice(0,max).join('');
};
const forbidden=/[<>@#\\/\p{Cc}\p{Zl}\p{Zp}]|(?:https?|file|ftp|javascript|data)\s*:|www\.|[\w-]+\.[a-z]{2,}\b|私信|加微|微信|扫码|链接|关注|点赞|求赞|必火|涨粉|稳赢|全网|第一名|百分之百|爆款|保证|独家|震惊|绝对|立刻见效|开场白|原标题|标题|文案|分镜|脚本|选题|拍摄|指令|模型|系统提示|我已|已发布|立即发布|自动发布|收稿|审稿|工作台|投票结果|胜出|获胜|赢了|[\d一二三四五六七八九十百千万亿]+[票%％]|票数/iu;
const issue=()=>fail('标题或首句与原稿不符，请检查题材、投票选项与表述。','EDITOR_OUTPUT_INVALID',422);

// The race is already recorded. Never infer weather, lap outcomes, or a
// winning map from requests for the next episode.
const raceLeads={
  地图:['开过这座桥，下一站由评论区决定。','从最后一位起步，下一条赛道交给你选。','这条海岸公路跑完，下一站你选哪儿？'],
  赛车:['赛道已经选好，这次轮到你来挑车。','沿着上集选的路追车，下集换你来挑座驾。','下次再过这个弯，你选哪辆车？'],
  玩法:['车和赛道都到位了，最后这局的规则由你定。','同一个弯道，换个玩法，你选哪种？','这一次，你来定最后一场怎么跑。'],
  收官:['评论区选的这套组合，跑起来是什么感觉？','从赛道到玩法，这一局由评论区拼出来。','赛道、赛车、玩法，这次一起上场。']
};

// A preview indicator can move before the finger is released. A free rewrite
// can incorrectly assign that motion to the object launched in the next shot.
function gestureChoices(source,caption){
  const release=source.beats.findIndex(s=>/^(松手|松开|放手)/u.test(s));
  if(release<1)return;
  const before=source.beats.slice(0,release).join('，');
  const gesture=before.match(/拖动|拖拽|拉动|长按|按住/u)?.[0];
  const guide=before.match(/瞄准线|虚线|轨迹线|准星|力度条|进度条|箭头|指针/u)?.[0];
  if(!gesture||!guide)return;
  const titles=['松手前，先看懂这'+(guide.endsWith('线')?'条':'个')+guide,gesture+'时，'+guide+'有什么用？'];
  const leads=[gesture+'时先看'+guide+'，再松手看结果。','先别松手，看看'+guide+'有什么变化。'];
  if(guide.endsWith('线')&&new RegExp(guide+'碰墙后?拐了?个?弯').test(before)){
    titles.unshift('还没松手，'+guide+'为什么会拐弯？');
    leads.unshift('先别松手，看'+guide+'碰到墙后往哪儿拐。');
  }
  return {titles:titles.filter(s=>key(s)!==key(source.title)),leads:leads.filter(s=>!caption.startsWith(s)&&key(s)!==key(source.hook))};
}

// A model gets a small, deliberately closed projection. The rest of the
// original copy, especially vote receipts and past episode details, stays local.
function material(run,context){
  const c=run.content,coast=run.episode?.coast;
  const redact=(value,max)=>{
    let text=typeof value==='string'?value:'';
    for(const id of [run.account,run.id,run.topic?.url])if(typeof id==='string'&&id)text=text.replaceAll(id,' ');
    return safeText(text,max);
  };
  const source={title:redact(c.title,20),hook:redact(c.hook,96),beats:c.beats.map(line=>redact(line,32))};
  if(run.comparison){
    checkComparisonCopy(c,run.comparison);
    const choices=[0,1,2].map(i=>comparisonCopy(run.comparison,i));
    source.titles=choices.map(o=>o.title).filter(text=>key(text)!==key(c.title));
    source.leads=choices.map(o=>o.hook).filter(text=>!c.caption.startsWith(text)&&key(text)!==key(c.hook));
  }else if(coast){
    const options=coast.options;
    if(!Object.hasOwn(raceLeads,coast.kind)||!Array.isArray(options)||options.length!==(coast.kind==='收官'?0:2)||
       options.some(o=>!o||typeof o!=='string'||redact(o)!==o||!c.title.includes(o)||!c.caption.includes(o))||
       options.length&&[c.title,c.caption].some(line=>line.indexOf(options[0])>=line.indexOf(options[1])))
      throw fail('请先核对原稿的投票选项与顺序。','EDITOR_BALLOT_INVALID',422);
    const base='落日海岸'+(['①','②','③','④'][run.episode.episode-1]||'');
    const [a,b]=options;
    const variants=options.length?
      [base+'选'+a+'还是'+b+'？',base+'，'+a+'和'+b+'你选哪个？',base+'，'+a+'或'+b+'？']:
      [base+'评论区定的组合，开跑！',base+'你选的组合，跑起来怎样？'];
    source.titles=variants.filter(title=>length(title)<=20&&key(title)!==key(c.title));
    if(!source.titles.length)throw fail('无法在标题长度限制内保留投票选项。');
    source.kind=redact(coast.kind,8);
    source.leads=raceLeads[coast.kind].filter(line=>!c.caption.startsWith(line));
  }else Object.assign(source,gestureChoices(source,c.caption));
  return {source,context:{note:redact(context?.note,140),signals:Array.isArray(context?.signals)?
    context.signals.slice(0,4).map(x=>redact(x,120)).filter(Boolean):[]}};
}

function grounded(text,source){
  const original=[source.title,source.hook,...source.beats].join(' ').toLowerCase();
  const segments=text.toLowerCase().match(/[\p{L}\p{N}]+/gu)||[];
  return segments.some(segment=>Array.from(segment).some((_,i)=>i>0&&original.includes(segment.slice(i-1,i+1))&&
    !/^(一个|这个|那个|没有|怎么|还是|开始|今天|我们|看看|你们|什么|自己|一下|时候|这样|你的|为何)$/.test(segment.slice(i-1,i+1))));
}
function validate(candidate,source,coast){
  if(!candidate||typeof candidate!=='object'||Object.keys(candidate).length!==2||
    typeof candidate.title!=='string'||typeof candidate.lead!=='string')throw issue();
  const title=candidate.title.trim(),lead=candidate.lead.trim();
  for(const [text,min,max] of [[title,4,20],[lead,6,30]]){
    if(length(text)<min||length(text)>max||!/\p{Script=Han}/u.test(text)||forbidden.test(text.normalize('NFKC')))throw issue();
    if((text.match(/\p{Nd}+/gu)||[]).some(n=>![source.title,source.hook,...source.beats].some(line=>line.includes(n))))throw issue();
  }
  if(key(title)===key(source.title)||key(lead)===key(source.hook)||key(lead)===key(title)||/[《》]/.test(lead))throw issue();
  if(source.leads){
    if(!source.titles.includes(title)||!source.leads.includes(lead))throw issue();
  }else if(coast||/下[集期]/.test(lead)||!grounded(title,source)||!grounded(lead,source)||
     /仿佛|值得被|在快节奏|每一个细节|生活中的|感悟|平凡的美好/.test(title+lead)||
     source.beats.some(line=>key(line)===key(lead)))throw issue();
  return {title,lead};
}

// Score clauses by the kinds of clues a viewer can see: a change, a small
// detail, an action. Keep complete clauses, without inventing a new outcome.
function subjects(source){
  const parts=[];
  for(const [index,beat] of source.beats.entries()){
    const plain=beat.replace(/^(?:镜头|画面)(?:捕捉到|对准|切换到|切到|中出现|中|里|展示了?)[:：，\s]*/u,'');
    for(const raw of plain.split(/[，、。！？；,.?!]/u)){
      const text=raw.trim();
      if(length(text)<4||!/\p{Script=Han}/u.test(text)||forbidden.test(text)||/[《》]|下[集期]|^(?:仿佛|好像在|似乎在|就像|让我们|大家好|首先|然后|最后|接下来)/.test(text))continue;
      const detail=/^.{1,8}(?:有|藏着|多了|少了|出现了).{2,10}$/.test(text);
      const turn=/突然|反而|居然|竟然|却|没想到|一转|瞬间|变成|转身|刚刚|还没|[时后].{1,5}了/.test(text);
      const action=/按|跳|碰|开|关|动|走|转|伸|拉|划|推|松|飞|看|落|停|弹|抬|放|滑|折|挂|跑|掉|摸|甩/.test(text);
      const score=(turn?5:0)+(detail?5:0)+(action?2:0)+(length(text)>=6&&length(text)<=14?1:0);
      parts.push({text,index,score,detail});
    }
  }
  return parts;
}
function candidates(source,run){
  if(source.leads)return source;
  const ranked=subjects(source).sort((a,b)=>b.score-a.score||length(b.text)-length(a.text));
  if(!ranked.length)throw fail('缺少可用于精修的分镜，请先核对原稿。','EDITOR_OUTPUT_INVALID',422);
  const focus=ranked.find(x=>length(x.text)<=20&&!/^[他她它这那]/.test(x.text)&&key(x.text)!==key(source.title));
  const title=focus?focus.text+(focus.detail&&length(focus.text)<=12?'，你注意到了吗？':''):source.title;
  const options=ranked.filter(x=>x!==focus);
  const start=options.find(x=>x.index===0)||options[0]||focus;
  const titles=[...new Set([title,...options.map(x=>x.text)])].filter(s=>
    length(s)<=20&&!/^[他她它这那]/.test(s)&&key(s)!==key(source.title)).slice(0,3);
  const change=options.find(x=>x.index===start.index+1&&length(x.text)>=7&&length(start.text+x.text)<=28);
  const leads=[...(change?[start.text+'。'+change.text+'。']:[]),
    ...[start,...options.filter(x=>x!==start),focus].filter(Boolean).flatMap(({text})=>
      [text+'。你猜接下来会怎样？','再看一遍，'+text+'。'])]
    .filter(line=>length(line)<=30&&!run.content.caption.startsWith(line)).slice(0,4);
  if(!leads.length)throw fail('缺少合适的画面短句，请先核对分镜。','EDITOR_OUTPUT_INVALID',422);
  return {...source,titles:titles.length?titles:[source.title],leads};
}

function tighten(body,lead,cta){
  // Only remove stock introductions and editorial asides in prose. Never
  // shorten questions, attribution, numbers, labels or a next-episode tease.
  const keep=/[#@《》“”\d？?]|https?:|下[集期回]|来源|授权|致谢|声明|标注|引用|AI|转载|原作/i;
  const lines=body.split(/(?<=[。！？\n])/u).map(line=>{
    if(keep.test(line)||cta.includes(line.trim()))return line;
    if(/^(?:大家好[！。]|朋友们好[！。]|在(?:快节奏|忙碌)的(?:现代)?生活中[，,]我们(?:常常|总是)[\p{Script=Han}]{3,18}。)$/u.test(line))return '';
    if(/^(?:热点视觉化|让我们一起|当我们学会|我们要学会|它不需要).{0,80}(?:捕捉最真实|平凡的生活|最少的必要步骤|独特的魅力|美好时光|生活中的每一个)/u.test(line))return '';
    return line.replace(/[，,]仿佛在(?:诉说|提醒|告诉)[\p{Script=Han}，,]{2,40}。$/u,'。');
  }).join('').trim();
  const rest=lines||body;
  // The replacement can already quote the first concrete actions. Remove
  // matched clauses once, leaving any continuation or closing text intact.
  let tail=rest;
  for(const clause of lead.split(/[，。！]/u)){
    if(length(clause)<5||keep.test(clause)||!tail.startsWith(clause)||![',','，','。','！'].includes(tail[clause.length]))break;
    tail=tail.slice(clause.length+1).trimStart();
  }
  return tail;
}

function assembled(run,{title,lead}){
  const c=run.content;
  // Replace an identical stand-alone hook, never rebuild a ballot or truncate
  // captions. Other paragraphs can contain labels, credits or a next-episode tease.
  let body=c.caption;
  if(['model','rules'].includes(c.refinedBy)){
    const first=body.split('\n\n',1)[0];
    if(length(first)<=30&&!/[#@《》\n]|https?:/.test(first))body=body.slice(first.length).trimStart();
  }else if(run.episode?.coast){
    const intro='《落日海岸》第 '+run.episode.episode+' 集\n\n';
    if(body.startsWith(intro+c.hook+'\n\n')&&!/[#@《》]|https?:|下[集期]|票/.test(c.hook)){
      body=intro+body.slice(intro.length+c.hook.length+2);
    }
  }else{
    const split=body.indexOf('\n');
    if(split!==-1&&body.slice(0,split).trim()===c.hook&&!/[#@《》]|https?:|下[集期]/.test(c.hook))body=body.slice(split).trimStart();
  }
  if(!run.episode&&!run.comparison)body=tighten(body,lead,c.cta);
  if(key(body).startsWith(key(lead)))throw issue();
  const caption=body?lead+'\n\n'+body:lead;
  if(length(caption)>1000)throw fail('原稿接近字数上限，请先精简正文。','EDITOR_CAPTION_LONG',422);
  const edit={title,caption,hook:c.hook,beats:[...c.beats],cta:c.cta,tags:[...c.tags]};
  const verified=editedContent(edit,run.topic||{});
  validatePublishText(verified.title,verified.caption);
  if(fieldList.some(k=>JSON.stringify(edit[k])!==JSON.stringify(verified[k])))throw fail('请先核对原稿的格式和标签。');
  return edit;
}

export async function refineDraft({run,context={},config={},signal,ask=askDraftEditor}={}){
  check(signal);
  if(!run||run.status!=='review'||run.accountChanged||!run.content)
    throw fail('只能精修当前账号的待审稿。');
  if(fieldList.some(k=>['beats','tags'].includes(k)?
    !Array.isArray(run.content[k])||run.content[k].some(s=>typeof s!=='string'):typeof run.content[k]!=='string'))
    throw fail('请先补齐原稿的标题、正文、分镜、互动和话题。','EDITOR_INPUT_INVALID',422);
  const mode=config.mode??'auto';
  if(!['auto','model','rules'].includes(mode))throw fail('精修模式无效。','MODE_INVALID',400);
  const data=material(run,context);
  const result=(changes,method,notice)=>({
    edit:assembled(run,changes),method,notice,
    reason:run.comparison?.cut==='making'?'用线框和实机的变化引出制作过程，保留正片投票提示。':
      run.comparison?'突出对照画面，保留两个选项和正片投票提示。':
      run.episode?.coast?'把赛道画面放到正文第一句，保留原片、片尾提问和投票口径。':
      data.source.leads?'先提示观众看操作时的变化，再展示松手后的结果，保留演示顺序和原来的提问。':
      '从分镜中的具体动作切入，让观众先看到变化。保留原来的画面、结尾和话题。'
  });
  let notice='当前使用本地规则，未调用模型。';
  let source=data.source;
  if(mode!=='rules'){
    for(let pass=0;pass<2;pass++){
      try{
        const answer=await ask({source,context:data.context,config:{model:config.model||''},signal});
        check(signal);
        const message=source.leads?'本机 AI 已从原稿衍生的候选中选出标题和首句。':'本机 AI 已精修标题和正文首句。';
        return result(validate(answer,source,run.episode?.coast),'model',message+'请核对画面及事实后再采用。');
      }catch(e){
        check(signal);
        if(e.code==='cancelled'||e.code==='EDITOR_CAPTION_LONG')throw e;
        const invalid=['EDITOR_OUTPUT_INVALID','MODEL_RESPONSE_INVALID','INVALID_EDIT'].includes(e.code);
        if(invalid&&!source.leads&&pass===0&&ask===askDraftEditor){
          source=candidates(source,run);
          continue;
        }
        const reason=invalid?'本机模型的精修结果未通过校验。':'本机模型暂不可用，请检查创作策略中的模型设置。';
        if(mode==='model')throw fail(reason,invalid?'EDITOR_OUTPUT_INVALID':'MODEL_UNAVAILABLE',invalid?422:503);
        notice=reason+'已改用本地规则。';
        break;
      }
    }
  }
  const {titles,leads}=candidates(source,run);
  return result({title:titles[0],lead:leads[0]},'rules',notice);
}
