import {growthSignals} from './growth-signals.mjs';
import {experimentViews} from './hook-experiments.mjs';

// The caller supplies only the active account. Never interpolate a raw title,
// author, comment, experiment prompt, identifier or URL into editing advice.
const DAY=86400000;
const rows=value=>Array.isArray(value)?value.filter(x=>x&&typeof x==='object'):[];
const text=value=>typeof value==='string'?value.trim():'';
const compact=value=>text(value).normalize('NFKC').replace(/[^\p{L}\p{N}]/gu,'').toLowerCase();
const seriesOf=run=>text(run.episode?.seriesName)||text(run.content?.series?.name);
const recent=(value,now,days)=>{
  const time=Date.parse(value);
  return time<=now&&time>=now-days*DAY;
};
const check=(label,detail,tone='info')=>({label,detail,tone});
const generic=/真实瞬间|平凡之美|生活中的|生活的美好|生活[的中]?[小细]节|每一个瞬间|日常分享|美好时光|精彩瞬间|值得被看见|热点视觉化|感受生活|用镜头记录|最少的必要步骤|未完的故事|让我们一起/;
const filler=/^(在.{0,10}的(现代)?生活中|今天(我|我们)?(来|要|给大家|和大家)|大家好|你是否(也)?曾|你有没有想过|让我们|在这个|众所周知|随着.{0,10}发展)/;
const action=/起步|冲过|加速|漂移|超车|转弯|刹车|减速|冲刺|追车|反弹|拐弯|碰墙|击中|滑动|拖动|松手|跳跃|跳上|跳下|扑向|撞上|甩开|推开|伸出|伸手|转身|回头|抬头|低头|跑过|转动|摔倒|滑倒|倒入|切开|拆开|翻开|打开|拿起|放下|递给|掉落|对比|替换|换成|调低|调高|关掉|装上|拉开/;
const firstLine=content=>text(content.caption).split(/[\r\n]+/).map(x=>x.trim())
  .find(x=>x&&!x.startsWith('#')&&!/^《[^》]+》\s*(第\s*\d+\s*[集期]|·\s*玩法演示)$/.test(x))||text(content.hook);

function similar(a,b){
  if(Math.min(a.length,b.length)<5)return false;
  if(a===b)return true;
  const grams=s=>new Set(Array.from({length:s.length-1},(_,i)=>s.slice(i,i+2)));
  const x=grams(a),y=grams(b),common=[...x].filter(k=>y.has(k)).length;
  return common>=5&&common/(x.size+y.size-common)>=0.72;
}

function repeated(run,history,now){
  const current=run.content||{},series=seriesOf(run);
  const entries=[run,...rows(history).filter(h=>!h.accountChanged&&(!h.account||!run.account||h.account===run.account))];
  const index=new Map(entries.map(h=>[h.id,h]));
  function family(row){
    let id=row.id;
    const seen=new Set();
    while(id&&!seen.has(id)){
      seen.add(id);
      const parent=index.get(id)?.editedFrom||index.get(id)?.retryId;
      if(!parent)break;
      id=parent;
    }
    return id;
  }
  const seen=new Set([family(run)]);
  const title=compact(current.title),lead=compact(firstLine(current)).slice(0,32);
  let titles=0,leads=0;
  for(const h of entries){
    if(!h.id||!h.content||!['review','accepted'].includes(h.status)||h.supersededBy||
       seriesOf(h)!==series||!recent(h.startedAt,now,30))continue;
    const id=family(h);
    if(seen.has(id))continue;
    seen.add(id);
    if(similar(title,compact(h.content.title)))titles++;
    if(similar(lead,compact(firstLine(h.content)).slice(0,32)))leads++;
  }
  if(!titles&&!leads)return null;
  const matches=[titles&&('标题与 '+titles+' 份接近'),leads&&('首句与 '+leads+' 份接近')].filter(Boolean);
  return check('近期相似稿','近 30 天'+(series?'同栏目':'独立')+'稿件中，'+matches.join('，')+'。改用这一期独有的动作或转折。','warn');
}

function inspect(run){
  const content=run.content||{},title=text(content.title),caption=text(content.caption);
  const lead=firstLine(content).split(/[。！？!?]/u)[0],size=[...lead].length;
  const shots=Array.isArray(content.beats)?content.beats.map(text):[];
  const focus=shots.findIndex(line=>action.test(line));
  const scene=focus<0?'分镜里最明显的变化':'第 '+(focus+1)+' 段的“'+shots[focus].match(action)[0]+'”';
  const coast=run.episode?.coast,options=coast?.options;
  const poll=Array.isArray(options)&&options.length===2&&options.every(v=>text(v));
  const inOrder=value=>value.includes(options[0])&&value.indexOf(options[0])<value.indexOf(options[1]);
  const reversed=poll&&['B','A'].some((marker,i)=>caption.includes(marker+' '+options[i]));
  const titleCheck=poll?
    (inOrder(title)&&inOrder(caption)&&!reversed?
      check('投票选项','标题和正文都保留了两项选择及原顺序。','ok'):
      check('投票选项','标题或正文的两项选择缺失或顺序有变。先和实机片尾逐字核对。','warn')):
    !title||generic.test(title)||filler.test(title)?
      check('标题偏泛','把'+scene+'写进标题，点明是谁做了什么。','warn'):
      check('标题', '标题共 '+[...title].length+' 字。核对其中的看点能否从现有画面直接看出。');
  let opening;
  if(poll&&!inOrder(lead)&&!/(你|大家|评论|观众).{0,8}(选|定|挑|决定|说了算)|选哪|谁来定|由你|听你的/.test(lead)){
    opening=check('文案首句','第一句还没点明观众能决定什么。把二选一的问题前置，让观众先看到决定权。','warn');
  }else if(!lead||generic.test(lead)||filler.test(lead)){
    opening=check('文案首句','开头缺少具体事件。直接从'+scene+'写起，删去背景铺垫。','warn');
  }else if(size>32){
    opening=check('文案首句','第一句有 '+size+' 字。保留一个动作和一个结果，把解释放到后面。','warn');
  }else if(generic.test(caption)){
    opening=check('正文','文中有概括性的套话。保留'+scene+'，精简重复感慨。','warn');
  }else{
    opening=check('文案首句',poll?'首句已点明观众的选择权，保留原顺序和投票问题。':
      '首句约 '+size+' 字。可试着先写'+scene+'，再交代原因。',poll?'ok':'info');
  }
  const lock=poll?'仅改发布文案，按原顺序保留两项选择、投票规则和已录制结尾，不预判结果。':
    coast?'保留收官挑战与既有结果，不新增投票或续集承诺。':
    run.episode?'保留已制作的画面、集数和下集预告，不添加未展示的情节。':'沿用现有分镜，只改标题和正文表述。';
  return {titleCheck,opening,lock,poll};
}

// Only allow the aggregate labels emitted by growth-source. Counts are for
// distinct authors across all contributing posts, so never apportion a
// mixed-series aggregate to the current one.
const demands=new Map([
  ['雨夜山城赛道实测',/雨夜|山城/],['沙漠拉力挑战',/沙漠|拉力/],['冰雪赛道挑战',/雪山|雪地|冰面/],
  ['多人联机玩法',/多人|联机|双人/],['漂移过弯技巧',/漂移|过弯/],['新地图实测',/赛道|地图|新图/],
  ['换车与改装对比',/换车|改装|车型|跑车/],['试玩入口与上手指南',/试玩|上手|游戏/],
  ['制作教程与过程拆解',/教程|教学|制作|怎么做/],['幕后花絮与失败过程',/幕后|花絮|翻车|失败/],
  ['同类实测对比',/对比|实测|测评/],['实测成本与预算',/成本|花费|预算/],['工具和设备清单',/工具|设备|软件/],
  ['猫咪日常续集',/猫|喵/],['狗狗日常续集',/狗|犬/],['后续进展与结局',/下集|连载|续集|后续|结局/]
]);
export function audienceSignal(profile,run,reviews,now){
  if(!recent(profile.commentsAt,now,7))return '';
  const c=run.content||{},theme=[c.title,c.caption,c.hook,seriesOf(run)].join(' ');
  const sources=new Map(reviews.map(w=>[w.workId,w]));
  const related=rows(profile.demands).filter(d=>{
    const match=demands.get(d.topic);
    if(!match?.test(theme)||!Number.isSafeInteger(d.count)||d.count<1||d.count>400||
       (Number.isInteger(profile.sampledComments)&&d.count>profile.sampledComments))return false;
    return Array.isArray(d.workIds)&&d.workIds.length&&d.workIds.every(id=>{
      const w=sources.get(id);
      return w&&(seriesOf(run)?w.series===seriesOf(run):!w.series&&match.test(w.title));
    });
  }).sort((a,b)=>b.count-a.count)[0];
  return related?'近期已读评论中，'+related.count+' 位观众提出「'+related.topic+'」需求。仅作选题参考。':'';
}

function testSignal(profile,series,reviews,now){
  if(!series)return '';
  const active=rows(profile.experiments).filter(e=>!e.archivedAt&&(!e.status||e.status==='active')&&e.series===series&&recent(e.createdAt,now,30)&&
    Array.isArray(e.assignments)&&e.assignments.every(a=>a&&['A','B'].includes(a.group))&&
    new Set(e.assignments.map(a=>a.workId)).size===e.assignments.length);
  const winner=experimentViews(active,reviews,now).find(e=>e.winner&&e.status==='active'&&text(e.winningHook));
  if(!winner)return '';
  const kind=/[？?]|还是|你选/.test(winner.winningHook)?'提问':/先看|结果|最后/.test(winner.winningHook)?'先展示结果':'';
  return '同栏目一组 72 小时对照中，'+winner.winner+' 组每千播放多吸粉 '+Math.abs(winner.h72.gap)+' 人。'+
    (kind?'可复测“'+kind+'”的写法。':'仅作复测参考。');
}

function weeklySignal(week,now){
  if(!week||!/^\d{4}-\d\d-\d\d$/.test(week.end))return '';
  const day=Date.parse(week.end),today=Date.parse(new Date(now+8*3600000).toISOString().slice(0,10));
  if(!Number.isFinite(day)||new Date(day).toISOString().slice(0,10)!==week.end||day>=today||today-day>7*DAY||
     ![week.plays,week.visits,week.net].every(Number.isSafeInteger)||week.plays<=0||week.visits<0)return '';
  if(!week.visits)return '账号最近记录的七天没有主页访问，可先把内容看点写在第一句。';
  if(week.net<=0)return '账号最近记录的七天有主页访问，净增粉丝未转正。写清下一步值得回看的细节。';
  return '';
}

function windowSignal(reviews,series){
  if(!series)return '';
  // Prefer the mature window. Never pool 24 h and 72 h, or average
  // per-work ratios. Round only after adding the exact integer counters.
  for(const hours of [72,24]){
    const points=reviews.filter(w=>w.series===series).map(w=>w['h'+hours]).filter(p=>p?.perK!=null);
    if(!points.length)continue;
    const plays=points.reduce((n,p)=>n+BigInt(p.plays),0n);
    const follows=points.reduce((n,p)=>n+BigInt(p.followers),0n);
    const rate=Number((follows*100000n+plays/2n)/plays)/100;
    return '近 30 天同栏目有 '+points.length+' 条有效的 '+hours+' 小时记录。按合计播放计算，每千播放吸粉 '+rate+' 人。'+
      (hours===24?'仅为早期信号。':'');
  }
  return '';
}

export function editorEvidence({run={},profile={},growth={},history=[],now=Date.now()}={}){
  const {titleCheck,opening,lock,poll}=inspect(run);
  const duplicate=!run.accountChanged&&repeated(run,history,now);
  const checks=[titleCheck,opening,check('保留原意',lock)];
  if(duplicate)checks.push(duplicate);
  const owned=!run.accountChanged&&(!run.account||!profile?.account||profile.account===run.account);
  const source=owned&&profile?profile:{};
  const works=rows(source.works).filter(w=>!w.accountChanged&&(!w.account||!run.account||w.account===run.account)&&
    (!w.visibility||['public','unknown'].includes(w.visibility))&&(!w.platform||['douyin','抖音'].includes(w.platform))&&recent(w.publishedAt,now,30));
  const ids=new Map();
  for(const w of works)ids.set(w.workId,ids.has(w.workId)?null:w);
  const {reviews,cooldowns}=growthSignals([...ids.values()],now);
  const series=seriesOf(run);
  const cooling=series&&cooldowns.some(r=>r.series===series)?'同栏目连续三条吸粉偏低，优先换开场做一次对照。':'';
  const evidence=[testSignal(source,series,reviews,now),audienceSignal(source,run,reviews,now),cooling||windowSignal(reviews,series),
    owned?weeklySignal(growth?.weekly,now):''].filter(Boolean);
  const priority=checks.find(c=>c.tone==='warn')||opening;
  const next=poll?'核对片尾与正文的 A、B 顺序。实际发布后绑定作品，按原规则计票。':
    '预览时对照标题与画面。发布后在 24、72 小时记录同期播放与单篇吸粉。';
  const note=priority===duplicate?'与近期稿件相似，换成本期独有的动作或转折。':
    priority.detail.includes('。')&&priority.tone!=='ok'?
      priority.detail.split('。').filter(Boolean).at(-1)+'。':priority.detail;
  return {note,signals:evidence,checks,next};
}
