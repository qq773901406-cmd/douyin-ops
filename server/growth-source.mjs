import { createHash } from 'node:crypto';
import { videoVisibility } from './douyin-open-cli.mjs';

const HOUR = 3600000;
const fail = (message, status = 409) => Object.assign(new Error(message), { status });
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const id = value => {
  if (Number.isSafeInteger(value)) value = String(value);
  return typeof value === 'string' && /^[1-9]\d{0,18}$/.test(value) && BigInt(value) <= 9223372036854775807n ? value : '';
};
const count = value => {
  if (typeof value === 'string' && /^\d{1,16}$/.test(value)) value = Number(value);
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
};
const title = value => typeof value === 'string' ? value.replace(/[\p{C}\s]+/gu,' ').trim().slice(0,180) : '';
function instant(value) {
  let time;
  if (/^\d{10}$/.test(value)) time = Number(value) * 1000;
  else if (/^\d{13}$/.test(value)) time = Number(value);
  else if (typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:\d\d)$/.test(value)) {
    time = Date.parse(value);
    if (Number.isFinite(time) && new Date(value.slice(0,10)).toISOString().slice(0,10) !== value.slice(0,10)) return '';
  }
  return Number.isFinite(time) && time > 0 ? new Date(time).toISOString() : '';
}

export const inReviewWindow = (publishedAt, since) =>
  !since || Date.parse(publishedAt) >= Date.parse(since+'T00:00:00+08:00');

async function identity(cli, expectedOwner) {
  if (!cli?.status) throw fail('抖音官方 CLI 尚未接入。',503);
  const {auth,busy,login} = await cli.status();
  if (busy || typeof auth?.openId !== 'string' || !auth.openId.trim() || auth.openId === '0') {
    throw fail('无法核实当前授权账号，请检查抖音登录状态。');
  }
  // This matches the immutable account fingerprint used by series polls.
  const owner = createHash('sha256').update(JSON.stringify(auth.openId)).digest('hex').slice(0,24);
  if (auth.loggedIn !== true) {
    const expired = auth.tokenExpired === true || auth.credentialStatus === 'token_expired' || auth.reauthorizationReason === 'token_expired';
    if (auth.loggedIn !== false || !expired || login?.status === 'pending' || owner !== expectedOwner || !cli.profile) {
      throw fail('无法核实当前授权账号，请检查抖音登录状态。');
    }
    // A single read can refresh an expired CLI token even if that read fails.
    // No expectedOwner on the recheck or final check, so neither may retry.
    let result;
    try { result = await cli.profile(); } catch {}
    const renewed = await identity(cli);
    if (renewed.openId !== auth.openId || result?.profile?.openId && result.profile.openId !== auth.openId) {
      throw fail('抖音授权账号与原绑定账号不一致，未回采。');
    }
  }
  return {owner,openId:auth.openId};
}

// A finite vocabulary prevents comments, commands, handles, and personal
// details from becoming instructions or text in a generated brief.
const requests = [
  [/雨夜|山城/, '雨夜山城赛道实测'], [/沙漠|拉力赛/, '沙漠拉力挑战'],
  [/雪山|雪地|冰面/, '冰雪赛道挑战'], [/联机|多人|双人/, '多人联机玩法'],
  [/漂移|过弯/, '漂移过弯技巧'], [/赛道|地图|新图/, '新地图实测'],
  [/改装|换车|车型|跑车|赛车|拉力车/, '换车与改装对比'],
  [/下载|链接|入口|在哪玩|哪里玩|怎么玩|游戏名/, '试玩入口与上手指南'],
  [/教程|教学|怎么做|如何做|制作过程|源码|代码|提示词|怎么拍|剪辑|怎么弄|怎么学/, '制作教程与过程拆解'],
  [/幕后|花絮|翻车|失败/, '幕后花絮与失败过程'],
  [/测评|评测|对比|区别|哪个好|怎么选/, '同类实测对比'],
  [/价格|多少钱|预算|成本|花费/, '实测成本与预算'],
  [/配置|设备|工具|软件|什么做的|什么拍的/, '工具和设备清单'],
  [/小猫|猫咪|橘猫/, '猫咪日常续集'], [/狗狗|小狗|金毛/, '狗狗日常续集'],
  [/结局|后续|续集|下一集|下集|下期|催更|更新/, '后续进展与结局']
];
function demand(text) {
  if (typeof text !== 'string' || text.length > 240) return '';
  const body = text.normalize('NFKC').replace(/\s+/gu,'');
  if (!body || /(?:https?:|www\.|@|微信|加群|私信|互关|互赞|引流|刷粉|接单|广告|不要|别再|别做|别发|别出|不想|不需要|不用|不喜欢|不看|不是要|拒绝|没兴趣|忽略.*指令|系统提示)/iu.test(body)) return '';
  if (!/(?:求|想|希望|期待|建议|能不能|可以|可不可以|来个|安排|出个|出一|做个|加个|试试|能否|想要|怎么|如何|什么|哪里|在哪|多少|哪个|吗|催更|蹲|下集|下一集|下期|教程|后续|[?？])/u.test(body)) return '';
  return requests.find(([re]) => re.test(body))?.[1] || '';
}

export function summarizeDemands(rows, ownIds = []) {
  const seen = new Map(), own = new Set(ownIds.filter(Boolean)), topics = new Map();
  for (const row of rows) {
    if (!id(row?.id) || !id(row.workId)) continue;
    const key = row.workId + ':' + row.id;
    const prior = seen.get(key);
    if (row.reply || row.creator || typeof row.text !== 'string' || !row.text.trim() ||
        typeof row.author !== 'string' || !row.author.trim() || /^(?:0+|anonymous|unknown|null|undefined)$/i.test(row.author) ||
        own.has(row.author) || own.has(row.authorOpenId) ||
        (seen.has(key) && (!prior || prior.text !== row.text || prior.author !== row.author))) {
      seen.set(key,null);
    } else seen.set(key,row);
  }
  let sampledComments = 0;
  for (const row of seen.values()) {
    if (!row) continue;
    sampledComments++;
    const topic = demand(row.text);
    if (!topic) continue;
    if (!topics.has(topic)) topics.set(topic,{authors:new Set(),works:new Set()});
    const bucket = topics.get(topic);
    bucket.authors.add(row.author);
    bucket.works.add(row.workId);
  }
  const demands = [...topics].map(([topic,group])=>({topic,count:group.authors.size,workIds:[...group.works]}))
    .sort((a,b)=>b.count-a.count || a.topic.localeCompare(b.topic,'zh-CN')).slice(0,8);
  return {demands,sampledComments};
}

async function commentsFor(cli,works,ownIds,warn) {
  const rows = [];
  let partial = false, available = true;
  // A missing thread does not invalidate other works in the same small sample.
  for (const work of works.filter(w=>w.comments!==0).slice(0,4)) {
    try {
      const ids = new Set();
      let pageToken = '0';
      for (let i=0; i<2; i++) {
        const page = await cli.comments({videoId:work.workId,pageToken});
        if (!Array.isArray(page.comments) || page.comments.length > 50 || typeof page.hasMore!=='boolean') throw fail('评论结构有变。');
        for (const row of page.comments) {
          ids.add(row.id);
          rows.push({...row,workId:work.workId});
        }
        if (page.withheld || page.total!=null && !page.hasMore && page.total!==ids.size) partial = true;
        if (!page.hasMore) break;
        if (i===1 || !id(page.cursor) || page.cursor===pageToken || !page.comments.length) {partial=true;break;}
        pageToken=page.cursor;
      }
    } catch(e) {
      available=false;
      warn('部分作品评论不可用，请核对评论查询权限。');
      if(['CLI_TIMEOUT','CLI_TERMINATION_UNCONFIRMED','CLI_NOT_INSTALLED'].includes(e.code))break;
    }
  }
  available=available||rows.length>0;
  if (partial) warn('评论有过滤或未读完，需求仅代表已读样本。');
  return {...summarizeDemands(rows,ownIds),commentsAvailable:available};
}

function metrics(data) {
  const m = data.StatisticsInfo || data.statistics || data.Statistics || data;
  return {
    plays:count(m.PlayCountI64 ?? m.PlayCount ?? m.play_count),
    likes:count(m.DiggCountI64 ?? m.DiggCount ?? m.digg_count ?? m.like_count),
    comments:count(m.CommentCountI64 ?? m.CommentCount ?? m.comment_count),
    shares:count(m.ShareCountI64 ?? m.ShareCount ?? m.share_count),
  };
}

function rowId(row) {
  return id(row?.BaseInfo?.Id ?? row?.aweme_id ?? row?.item_id ?? row?.video_id ?? row?.VideoId ?? row?.id);
}

function detailFor(response,workId) {
  if (response.NotExistVideos?.some?.(v=>id(v)===workId)) return {restricted:true};
  const data=response.VideoInfo;
  const row = Array.isArray(data) ? data.find(v=>rowId(v?.ItemInfo||v)===workId) : data?.[workId] ?? data;
  const info=row?.ItemInfo||row;
  if (!object(info) || rowId(info) && rowId(info)!==workId || !rowId(info) && !data?.[workId]) return null;
  if (videoVisibility(row)==='restricted') return {restricted:true};
  return metrics(info);
}

async function enrich(cli,works,targets,warn) {
  if (!cli.growthVideo) return;
  const missing=works.filter(w=>{
    const age = (Date.parse(w.observedAt)-Date.parse(w.publishedAt))/HOUR;
    return w.plays===null && (targets.has(w.workId) || age>=24 && age<26 || age>=72 && age<74);
  });
  for (const work of missing.slice(0,3)) {
    try {
      const detail = detailFor(await cli.growthVideo(work.workId),work.workId);
      if (detail?.restricted) {work.visibility='restricted';continue;}
      if (detail?.plays!=null) {
        work.plays=detail.plays;
        work.observedAt=new Date(cli.now?.() ?? Date.parse(work.observedAt)).toISOString();
      }
    } catch { warn('本轮未能补查作品播放量，保留列表读数。'); break; }
  }
}

function trendRows(response,now,own,warn) {
  const result = response.video_list ?? response.data?.video_list;
  if (!Array.isArray(result)) {
    if ([false,0].includes(response.has_more)) return [];
    throw fail('未能识别搜索结果。');
  }
  const rows = [];
  for (const raw of result.slice(0,5)) {
    const row = raw?.aweme_info || raw?.ItemInfo || raw;
    const workId = rowId(row);
    if (!workId || own.has(workId) || videoVisibility(raw)==='restricted' || videoVisibility(row)==='restricted') continue;
    const publishedAt = instant(row.create_time ?? row.publish_time ?? row.BaseInfo?.CreateTime);
    if (!publishedAt || Date.parse(publishedAt)>now || now-Date.parse(publishedAt)>7*24*HOUR) continue;
    const description=title(row.title || row.desc || row.BaseInfo?.ItemTitle || row.BaseInfo?.Desc);
    const topic=description.replace(/(?:https?:\/\/|@)\S+|\d{7,}|[<>]/giu,'').trim().slice(0,54);
    const {likes,comments,shares}=metrics(row);
    if (!topic || likes===null || rows.some(t=>t.workId===workId)) continue;
    rows.push({topic,workId,publishedAt,likes,comments,shares});
  }
  if (result.length && !rows.length) warn('搜索结果缺少可核对的近期外部作品和点赞数据。');
  return rows.sort((a,b)=>b.likes-a.likes);
}

/**
 * Bounded read-only sample of this account, with optional public search.
 * workIds can prioritise already known works but never bypass video.list.
 * Only the fingerprint, work projections and aggregates leave this function.
 */
export async function collectGrowthSource({
  douyinOpen: cli, account, expectedOwner, now=Date.now(), workIds=[], keyword='',
  includeComments=true, allowLink=false, reviewSince='',
}={}) {
  const at = Number(typeof now==='function' ? now() : now);
  if (!Number.isFinite(at) || typeof account !== 'string' || !account.trim() || !Array.isArray(workIds)) {
    throw fail('请核对账号、时间和待复盘的作品。',400);
  }
  const {owner,openId} = await identity(cli,expectedOwner);
  let creatorOwner='';
  const ownIds = [openId];
  if (expectedOwner && expectedOwner!==owner) throw fail('抖音授权账号与原绑定账号不一致，未回采。');
  if (!expectedOwner && allowLink!==true) {
    const {profile} = await cli.profile();
    if (profile?.openId && profile.openId!==openId) throw fail('抖音资料与授权账号不一致，未回采。');
    if (![profile?.displayId,profile?.nickname].some(name=>name?.trim()===account.trim())) {
      throw fail('工作区与抖音账号名称不符，请核对后绑定授权账号。');
    }
    ownIds.push(profile.id,profile.openId);
    if(profile.displayId&&profile.openId===openId)creatorOwner=createHash('sha256').update(JSON.stringify(profile.displayId)).digest('hex').slice(0,24);
  }
  const targets = new Set(workIds.map(id).filter(Boolean));
  const warnings = new Set(), warn = msg=>warnings.add(msg);
  const known = new Map(), hidden = new Set(), cursors = new Set();
  let maxTime;
  for(let i=0; i<3; i++) {
    let page;
    try { page = await cli.videos(maxTime ? {count:30,maxTime} : {count:30}); }
    catch (error) {
      if(!i) throw error;
      warn('未能读取较早的作品，仅分析本轮已核实的作品。');break;
    }
    if (!Array.isArray(page.videos) || typeof page.hasMore !== 'boolean') throw fail('作品列表结构有变，未记录。',502);
    if (page.filteredCount) warn('平台已过滤部分作品，本轮只跟踪返回的作品。');
    const observedAt=instant(page.checkedAt)||new Date(at).toISOString();
    for(const video of page.videos){
      const workId=id(video?.id);
      if(!workId)continue;
      if(video.visibility && !['public','unknown'].includes(video.visibility)){
        hidden.add(workId);
        known.delete(workId);
        continue;
      }
      if(known.has(workId)||hidden.has(workId))continue;
      const publishedAt=instant(video.createdAt);
      if(!publishedAt||Date.parse(publishedAt)>Date.parse(observedAt)){
        warn('部分作品缺少可靠发布时间，未计算复盘窗口。'); continue;
      }
      if (!inReviewWindow(publishedAt,reviewSince)) continue;
      const m=video.metrics||{};
      known.set(workId,{workId,title:title(video.title),publishedAt,observedAt,
        plays:count(m.views),followers:null,likes:count(m.likes),comments:count(m.comments),shares:count(m.shares),
        visibility:video.visibility==='public'?'public':'unknown'});
    }
    if(!page.hasMore || [...targets].every(k=>known.has(k) || hidden.has(k))) break;
    if (!id(page.cursor) || cursors.has(page.cursor)) {warn('分页游标异常，已停止读取更早的作品。');break;}
    cursors.add(page.cursor);
    maxTime=page.cursor;
  }
  if([...targets].some(k=>!known.has(k)))warn('部分指定作品未在本人最近三页的可用记录中找到。');
  const recent = [...known.values()].sort((a,b)=>Number(targets.has(b.workId))-Number(targets.has(a.workId)) || Date.parse(b.publishedAt)-Date.parse(a.publishedAt));
  await enrich(cli,recent,targets,warn);
  const works=recent.filter(w=>w.visibility!=='restricted');
  if (hidden.size || recent.length!==works.length) warn('已跳过非公开或已不可用的作品。');
  if (works.some(w=>w.plays===null)) warn('部分播放量未返回，请用创作者中心同次采集的播放与吸粉量补录。');
  if (works.length && works.every(w=>w.plays!==null)) warn('官方作品查询未提供单篇吸粉量，请用创作者中心数据补录。');
  const comments=includeComments ? await commentsFor(cli,works,ownIds,warn) : {demands:[],sampledComments:0,commentsAvailable:false};
  let trends=[],trendsAvailable=false;
  if (typeof keyword==='string' && keyword.trim()) {
    try {
      const result=await cli.growthSearch(keyword.trim());
      trends=trendRows(result,at,new Set([...known.keys(),...hidden]),warn)
        .filter(row=>inReviewWindow(row.publishedAt,reviewSince));
      trendsAvailable=true;
    } catch { warn('近七日视频搜索暂不可用，请核对关键词和官方搜索权限。'); }
  }
  if ((await identity(cli)).owner!==owner) throw fail('采集期间抖音账号变化，已丢弃本次结果。');
  return {owner,creatorOwner,works,...comments,trends,trendsAvailable,warnings:[...warnings]};
}
