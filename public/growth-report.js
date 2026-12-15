import {esc} from './workspace-ui.js';

const day = 86400000, offset = 8 * 3600000;
const rows = xs => Array.isArray(xs) ? xs.filter(x => x && typeof x === 'object') : [];
const count = n => Number.isSafeInteger(n) && n >= 0;
const fmt = n => typeof n === 'bigint' || count(n) ? n.toLocaleString('zh-CN') : '—';
const rate = n => Number.isFinite(n) && n >= 0 && n <= 1000;
const perK = n => rate(n) ? n.toFixed(2) : '—';
// Round the same way for a single work and a whole cohort, including ties.
function efficiency(plays, followers) {
  const views = BigInt(plays);
  return views ? perK(Number((BigInt(followers) * 100000n + views / 2n) / views) / 100) : '—';
}
function date(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\d$/.test(value)) return '';
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0,10) === value ? value : '';
}
function localDate(value) {
  if (typeof value !== 'string' || !date(value.slice(0,10)) || !/T\d\d:\d\d.*(?:Z|[+-]\d\d:\d\d)$/.test(value)) return '';
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms + offset).toISOString().slice(0,10) : '';
}

// Only editorial copy enters the document. Drop fields containing handles,
// links or identifiers, even if someone pasted them into a title or a hook.
function copyFilter(s) {
  const ids = new Set();
  for (const item of [s, s.decision, ...rows(s.works), ...rows(s.plans), ...rows(s.experiments), ...rows(s.choices)]) {
    for (const key of ['account','owner','revision','id','key','workId','runId','episodeKey']) {
      const id = item?.[key];
      if (typeof id === 'string' && (key === 'account' || id.length >= 4) && id.trim()) ids.add(id.normalize('NFKC').toLowerCase());
    }
  }
  const hidden = [...ids];
  return (value, fallback = '') => {
    if (typeof value !== 'string') return fallback;
    const line = value.replace(/[\p{Cc}\p{Cf}]/gu,' ').replace(/\s+/g,' ').trim();
    const key = line.normalize('NFKC').toLowerCase();
    if (!line || /@|\/\/|(?:https?|file|javascript|data):|\b[\w.-]+\.[a-z]{2,}\b|\d{7}|[a-z0-9_-]{16}|(?:抖音号|账号|微信号|\bid)\s*[:=]/i.test(key)
        || hidden.some(id => key.includes(id))) return fallback;
    return esc(line.length > 168 ? [...line].slice(0,165).join('') + '…' : line);
  };
}

// The snapshot already decides when each window is due. Never infer the
// status from the browser's clock or replace it with a lifetime reading.
function reading(work, hours) {
  const status = work['status' + hours], p = work['h' + hours];
  if (status === 'pending') return {label:'未到期'};
  if (status === 'due' || status === 'missed') return {due:true, missing:true, label:status === 'due' ? '待采集' : '错过采集'};
  if (status !== 'captured' && !p) return {label:'状态待核对'};
  if (!count(p?.plays) || !count(p.followers) || p.followers > p.plays)
    return {due:true, missing:true, label:count(p?.plays) && p.followers == null ? fmt(p.plays) + ' 播 · 缺吸粉' : '数据待核对'};
  if (!p.plays) return {due:true, label:'零播放'};
  return {due:true, paired:true, plays:p.plays, followers:p.followers, manual:p.manual === true};
}
function windowCard(works, hours) {
  const samples = works.map(w => w[hours]), valid = samples.filter(p => p.paired);
  const due = samples.filter(p => p.due).length, missing = samples.filter(p => p.missing).length;
  const zero = due - missing - valid.length;
  const sum = field => valid.reduce((n,p) => n + BigInt(p[field]), 0n);
  const plays = sum('plays'), followers = sum('followers');
  const percent = due ? Math.round(valid.length * 100 / due) : 0;
  return `<article class="metric">
    <header><h3>发布后 ${hours} 小时</h3><b>已到期 ${due} 条</b></header>
    <strong>${efficiency(plays,followers)}</strong> 人 / 千播放
    <p>${valid.length ? `合计 ${fmt(plays)} 播 · 单篇吸粉合计 ${fmt(followers)} 人` : '暂时没有可比数据'}</p>
    <div class="track" aria-hidden="true"><div style="width:${percent}%"></div></div>
    <small>可比 ${valid.length} / ${due}　缺数 ${missing}　零播放 ${zero}${valid.some(p => p.manual) ? '　含人工补录' : ''}</small>
  </article>`;
}
function cell(p) {
  if (!p.paired) return `<td${p.missing ? ' class="missing"' : ''}>${p.label}</td>`;
  return `<td><b>${efficiency(p.plays,p.followers)}</b>${p.manual ? ' · 补录' : ''}<small>${fmt(p.plays)} 播 · 吸粉 ${fmt(p.followers)}</small></td>`;
}
function accountWeek(w) {
  if (!date(w?.end)) return '<p>尚无完整的账号周报。请在账号数据中记录最近一个已结束的七天周期。</p>';
  const net = Number.isSafeInteger(w.net) ? (w.net > 0 ? '+' : '') + w.net.toLocaleString('zh-CN') : '—';
  return `<p>原始截止日 <b>${w.end}</b>，统计周期可能与上面的作品不同。账号净增包含取关，不能分摊给单篇作品。</p>
    <div class="stats">${[['净增粉丝',net],['账号播放',fmt(w.plays)],['主页访问',fmt(w.visits)],['分享',fmt(w.shares)]]
      .map(([label,value]) => `<div>${label}<b>${value}</b></div>`).join('')}</div>`;
}

function experiments(data, copy) {
  const items = rows(data).filter(e => ['active','archived'].includes(e.status));
  if (!items.length) return '<p>还没有开场实验。选一个题材，只换前三秒的开场，两组交替发布，按相同窗口比较。</p>';
  const group = g => count(g?.complete) && g.complete && rate(g.perK) ? `${perK(g.perK)}（${g.complete} 条）` : '—';
  return '<p>以下为实验累计样本，可能跨周。数值为每千播放吸粉人数，括号内是可比作品数。</p>' + items.map(e => {
    const {A,B} = e.h72 || {}, archived = e.status === 'archived';
    const leader = e.winner;
    const supported = ['A','B'].includes(leader) && [A,B].every(g => count(g?.complete) && g.complete >= 3 && rate(g.perK))
      && (leader === 'A' ? A.perK > B.perK : B.perK > A.perK)
      && [e.h24,e.h72].every(w => !w?.winner || w.winner === leader);
    const headline = archived ? '已归档' : supported ? '优先复测 ' + leader + ' 组' : '暂不选组';
    const hook = !archived && supported && copy(e.winningHook);
    const reason = archived ? '保留归档时的读数，供回看。' : leader && !supported ? '样本或领先方向需要核对。' : copy(e.reason, '继续收集两组的同期数据。');
    return `<article class="experiment"><header><h3>${copy(e.topic,'开场对照')}</h3><b>${headline}</b></header>
      ${[24,72].map(h => `<div class="groups"><span>${h} 小时</span><span>A　${group(e['h'+h]?.A)}</span><span>B　${group(e['h'+h]?.B)}</span></div>`).join('')}
      <p>${reason}</p>${hook ? `<blockquote>${hook}</blockquote>` : ''}</article>`;
  }).join('');
}

function actions(s, works, start, end, copy) {
  const d = s.decision || {};
  const plan = rows(s.plans).filter(p => ['review','approved'].includes(p.status) && end && date(p.date) >= end)
    .sort((a,b) => a.date.localeCompare(b.date))[0];
  const pick = rows(s.signals?.recommendations).find(r => r.workId && works.some(w => w.id === r.workId));
  const demand = rows(s.demands).filter(r => count(r.count) && r.count > 0 && copy(r.topic)).sort((a,b) => b.count - a.count)[0];
  const comments = localDate(s.commentsAt);
  const test = d.kind === 'task' && d.stage === 'review' ? '保留成片片尾，只把问题放在发布文案第一行。' : copy(d.test);
  const suggestions = [
    [d.method === 'model' ? '本机 AI 建议' : '本地规则建议', copy(d.title), copy(d.reason)],
    ['开场',copy(d.hook),test],
    ['优先复测',copy(pick?.title),copy(pick?.reason)],
    ['观众想看',comments && comments >= start && comments <= end && demand && copy(demand.topic),
      demand && `${comments} 的评论样本中，${fmt(demand.count)} 位观众提出了这个需求。`],
    [plan?.status === 'review' ? '待审计划' : '已采纳计划',plan && `${plan.date}　${copy(plan.title,'内容计划')}`, '']
  ].filter(([,body]) => body);
  return suggestions.map(([label,body,note]) => `<div class="action"><b>${label}</b><div><strong>${body}</strong>${note ? `<p>${note}</p>` : ''}</div></div>`).join('')
    || '<p>同步本人作品，核对发布时间，再为下一期选一个可以重复测试的开场。</p>';
}

export function growthReport(snapshot) {
  const s = snapshot || {}, copy = copyFilter(s), end = date(s.day);
  const start = end && new Date(Date.parse(end) - 6 * day).toISOString().slice(0,10);
  const seen = new Set(), works = [];
  for (const work of rows(s.works)) {
    const published = localDate(work.publishedAt);
    if (!published || published < start || published > end || (work.workId && seen.has(work.workId))) continue;
    if (work.workId) seen.add(work.workId);
    works.push({id:work.workId, published, title:copy(work.title,'作品标题已省略'), 24:reading(work,24), 72:reading(work,72)});
  }
  works.sort((a,b) => b.published.localeCompare(a.published));
  const missing = works.reduce((n,w) => n + [w[24], w[72]].filter(p => p.missing).length, 0);
  const range = end ? `${start} 至 ${end}` : '报告日期待核对';
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="format-detection" content="telephone=no">
<title>豆蜂 · 涨粉周报　${range}</title><style>${paper}</style></head>
<body><main>
<section class="cover"><header><b>豆蜂　/　运营观察</b><span>北京时间</span></header>
<h1>涨粉周报</h1><p>${range}　·　本期已同步 ${works.length} 条作品</p></section>
<div class="pair">${windowCard(works,24)}${windowCard(works,72)}</div>
<p class="note">统计含报告日在内的 7 个自然日发布的作品。每个窗口只计算播放量大于零、且同期记录了单篇吸粉数的作品。每千播放吸粉等于吸粉总数除以播放总数，再乘以 1,000。两个窗口的样本可能不同，累计值不可相加。</p>
${s.error ? '<p class="notice">最近一次同步未完成，以下分析使用已保存的数据。</p>' : ''}
<section><h2><i>01</i>下一步做什么</h2>
${missing ? `<p class="notice">有 ${missing} 个已到期窗口缺数。先同步作品，错过采集时仅补录当时保存的原始读数。</p>` : ''}
${actions(s,works,start,end,copy)}</section>
<section class="week"><h2><i>02</i>已记录的账号周报</h2>${accountWeek(s.weekly)}</section>
<section><h2><i>03</i>开场实验</h2>${experiments(s.experiments,copy)}</section>
<section><h2><i>04</i>本期作品明细</h2>${works.length ? `<p>粗体为每千播放吸粉人数。未到期的窗口不计入缺数，零播放不计算效率。</p>
<table><thead><tr><th>发布日期与作品</th><th>24 小时</th><th>72 小时</th></tr></thead><tbody>
${works.map(w => `<tr><th scope="row"><small>${w.published.slice(5)}</small>${w.title}</th>${cell(w[24])}${cell(w[72])}</tr>`).join('')}
</tbody></table>` : '<p>本期还没有可核对的作品记录。</p>'}</section>
<footer>豆蜂　/　离线周报　·　${range}</footer>
</main></body></html>`;
}

const paper = `
*{box-sizing:border-box}
body{margin:0;background:#e7eee7;color:#173f35;font:15px/1.65 system-ui,"Microsoft YaHei",sans-serif;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
main{max-width:880px;margin:32px auto;background:#fffef8;padding:clamp(18px,5vw,54px);box-shadow:0 16px 50px #10362914}
header,.pair,.stats{display:flex;align-items:center;justify-content:space-between;gap:16px}
header>b:last-child{color:#286447;font-size:.9em;flex:none}
.cover{padding:28px 32px 46px;background:#123e33;color:#fffef8;border-top:5px solid #bd924d}
.cover header{color:#dfcc9c;font-size:13px;letter-spacing:.08em}
h1,h2{font-family:Georgia,"Songti SC",SimSun,serif}
h1{font-size:clamp(32px,6vw,48px);letter-spacing:.12em;line-height:1.2;margin:22px 0 6px}
h2{margin:28px 0 10px;font-size:22px;border-bottom:2px solid;padding-bottom:5px;break-after:avoid}
i{font:italic 18px Georgia,serif;color:#946e2d;margin-right:14px}h3{font-size:16px;margin:0}
p{margin:6px 0}small,.note,footer{font-size:.88em;color:#536a61}small{display:block}
.pair{margin:-26px 18px 16px;align-items:stretch}.metric{border:1px solid #cbd8cb;background:#fffef8;flex:1;min-width:0;padding:20px}
.metric strong{font-size:36px;line-height:1.4}.track{background:#dfe7da;height:6px;margin:12px 0 8px}.track div{background:#357856;height:100%}
.notice,blockquote{padding:10px 14px;margin:10px 0;border-left:3px solid #a57023;background:#fbf2df;color:#714714}
.action,.experiment{border-bottom:1px solid #dae1d4;padding:12px 0}.action{display:grid;grid-template-columns:7em 1fr;gap:8px}
.action>b{font-size:.9em;color:#316949}.action p,.experiment p{color:#415c52;margin-bottom:0}
.stats{padding:14px;background:#edf3e9;margin-top:14px;display:grid;grid-template-columns:repeat(4,1fr)}
.stats b{font-size:1.3em;display:block}.groups{display:grid;grid-template-columns:1fr 2fr 2fr;gap:6px;margin-top:6px}
table{width:100%;table-layout:fixed;border-collapse:collapse;text-align:left;font-size:.95em}
td,th{padding:10px 6px;border-bottom:1px solid #cbd8cb}th:first-child{width:42%}tbody th{font-weight:400}
.missing{color:#8b4a17}footer{margin-top:24px;text-align:center;letter-spacing:.07em}
@media screen and (max-width:620px){
 body{font-size:14px}main{margin:0}.cover{padding:18px}.pair{display:grid;grid-template-columns:100%;margin:10px 0;gap:8px}.metric{padding:13px}
 .stats{grid-template-columns:repeat(2,1fr)}.action{display:block}td,th{padding:8px 3px}.groups{font-size:.9em}.experiment header{align-items:flex-start}
}
@page{size:A4;margin:15mm}
@media print{
 body{background:white;font-size:10pt}main{margin:0;padding:0;box-shadow:none;background:white}
 .cover,.cover header{color:#173f35;background:white}.cover{padding:10px 0}.pair{margin:4px 0}.metric{padding:12px}
 .pair,.experiment,.action,.week,tr,.notice{break-inside:avoid}thead{display:table-header-group}
 h1{font-size:25pt;margin:8px 0}h2{font-size:15pt;margin-top:16px}.track,.stats{print-color-adjust:exact}
}`;
