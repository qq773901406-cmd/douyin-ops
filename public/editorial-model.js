const pad = n => String(n).padStart(2, '0');
const epoch = value => {
  if (!value) return NaN;
  if (typeof value === 'string' && /^\d{4}-\d\d-\d\d(?:T\d\d:\d\d(?::\d\d)?)?$/.test(value))
    value += value.length === 10 ? 'T00:00+08:00' : '+08:00';
  return new Date(value).getTime();
};
export function beijing(value = new Date()) {
  const t = epoch(value);
  return Number.isFinite(t) ? new Date(t + 8 * 3600000).toISOString().slice(0,16) : '';
}
export const dayOf = value => beijing(value).slice(0,10);
export const displayTime = value => beijing(value).replace('T',' ') || '时间未记录';
export const formatCount = n => Number.isFinite(n) ? n.toLocaleString('zh-CN') : '—';
export function postState(post, now = new Date()) {
  if (post.status === 'published') return ['published', '已发布', 'green'];
  if (post.status === 'scheduled') return ['planned', '平台定时', 'blue'];
  if (!post.editable || post.submitted) return ['waiting', '待核实', 'amber'];
  if (post.status === 'upload-blocked' || !post.imageAvailable) return ['waiting', !post.imageAvailable ? '缺少图片' : '上传受阻', 'red'];
  if (epoch(post.proposedAt) > epoch(now)) return ['planned', '本地计划', 'blue'];
  return ['waiting', post.proposedAt || post.reschedulingRequired ? '待重新安排' : '草稿', 'amber'];
}
export function monthGrid(date, delta = 0) {
  const [year, month] = date.split('-').map(Number);
  const start = new Date(Date.UTC(year,month-1+delta,1));
  const last = new Date(Date.UTC(year,month+delta,0)).getUTCDate();
  const prefix = start.toISOString().slice(0,8);
  return [...Array((start.getUTCDay()+6)%7).fill(''), ...Array.from({length:last},(_,i)=>prefix+pad(i+1))];
}
export function nextSlot(posts, key, now = new Date()) {
  const occupied = new Set(posts.filter(p=>p.key!==key && p.status!=='published').map(p=>dayOf(p.proposedAt)));
  for (let i=0;i<=occupied.size+1;i++) {
    const date = dayOf(new Date(epoch(now)+i*86400000));
    const slot = date+'T20:00';
    if (!occupied.has(date) && epoch(slot)>epoch(now)) return slot;
  }
}
export const fields = {views:'播放 / 浏览',likes:'点赞',comments:'评论',shares:'分享',favorites:'收藏'};
const trackingKeys = {views:'plays',likes:'likes',comments:'mComments',shares:'shares',favorites:'saves'};
// Values carry their own observation times. A partial re-read must not erase other measurements.
export function workSeries(metrics, posts) {
  const works = new Map();
  function add(id, title, postKey, row, at, keys, observed = {}) {
    if (!works.has(id)) works.set(id,{id, title, data:{}, history:[], at:''});
    const item = works.get(id);
    if (postKey) item.postKey = postKey;
    for (const field of Object.keys(fields)) {
      const key = keys?.[field] || field, raw = row[key];
      if (raw == null || String(raw).trim()==='' || !Number.isFinite(+raw) || +raw < 0) continue;
      const time = epoch(observed?.[key] || at);
      const timestamp = Number.isFinite(time) ? new Date(time).toISOString() : '';
      const values = item.data[field] ||= new Map();
      values.set(timestamp, +raw);
      if (timestamp >= item.at) { item.at = timestamp; item.title = title || item.title; }
    }
  }
  metrics.forEach((m,i)=>{
    if (m.platform && !['douyin','抖音'].includes(m.platform)) return;
    const id = m.platformWorkId || m.sourceTarget || m.draftId || m.id || 'row-'+i;
    add((m.accountId||'')+'|'+id, m.mTitle, '', m, m.collectedAt || m.createdAt || m.date, trackingKeys, m.metricObservedAt);
  });
  for (const p of posts) if (p.status==='published' && p.metrics) {
    add((p.displayId||'')+'|'+(p.platformWorkId||'post-'+p.key),p.title,p.key,p.metrics,p.verifiedAt);
  }
  return [...works.values()].filter(item=>Object.keys(item.data).length).map(item=>{
    for (const [field,points] of Object.entries(item.data)) {
      const sorted = [...points].sort(([a],[b])=>a.localeCompare(b));
      item[field] = sorted.at(-1)[1];
      if (field==='views') item.history = sorted.filter(([t])=>t).map(([at,value])=>({at,value}));
    }
    return item;
  }).sort((a,b)=>(b.views??-1)-(a.views??-1) || b.at.localeCompare(a.at));
}
