import { esc } from './workspace-ui.js';
import { shopPlatforms } from '../workbuddy/connector/lib/shop-products.mjs';
import { captureTarget } from '../workbuddy/connector/lib/capture-target.mjs';
import { beijingTaskInput, firstExecution } from '../workbuddy/connector/lib/task-time.mjs';

const pendingJobs = new Map();
export async function captureJobRequest(values) {
  const body = {
    label: values.jobLabel.trim(), url: values.jobUrl.trim(), extractor: values.extractor,
    repeat: values.repeat, nextRunAt: firstExecution(values.nextRunAt).iso };
  body.url = captureTarget(body.url, body.extractor).href;
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(body)));
  const key = 'doufeng.capture.' + Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
  let requestId = pendingJobs.get(key);
  try { requestId ||= sessionStorage.getItem(key); } catch {}
  if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(requestId || '')) requestId = crypto.randomUUID();
  pendingJobs.set(key, requestId);
  try { sessionStorage.setItem(key, requestId); } catch {}
  return { body: { ...body, requestId },
    matches(job) {
      return job?.id === 'capture-' + requestId.toLowerCase() && job.url === body.url &&
        job.extractor === body.extractor && job.repeat === body.repeat;
    },
    acknowledge() {
      if (pendingJobs.get(key) === requestId) pendingJobs.delete(key);
      try { if (sessionStorage.getItem(key) === requestId) sessionStorage.removeItem(key); } catch {}
    }
  };
}

export function captureJobStatus(job, running) {
  if (job.status === 'running') return '正在回采';
  if (job.status === 'completed') return '回采完成';
  if (['interrupted', 'unknown', 'requires_action', 'failed'].includes(job.status)) return '需要核实';
  if (!job.enabled) return '已停用';
  if (job.runner !== 'local' || !job.taskId || job.status !== 'scheduled') return '等待接入';
  if (!running) return '调度未就绪';
  return '已排期';
}

export function captureJobRow(job, running) {
  const status = captureJobStatus(job, running);
  const color = ['已排期', '回采完成'].includes(status) ? 'green' : ['已停用', '正在回采'].includes(status) ? '' : 'orange';
  const time = job.nextRunAt && beijingTaskInput(job.nextRunAt).replace('T', ' ');
  const link = job.taskId ? `<a href="#operations?record=${encodeURIComponent(job.taskId)}">查看任务</a>` : '';
  const frequency = { once: '单次', daily: '每天', weekly: '每周' }[job.repeat] || '未知';
  const reason = status === '需要核实' && (job.syncError || job.lastResult?.error ||
    job.lastResult?.requiresAction?.message || job.lastResult?.output?.summary);
  return `<tr><td>${esc(job.label)}${reason ? `<p class="muted">${esc(String(reason).slice(0, 160))}</p>` : ''}</td>
    <td>${esc(time || '—')}</td><td>${esc(frequency)}</td><td><span class="pill ${color}">${status}</span></td>
    <td>${link} <button class="text-link" data-job-delete="${esc(job.id)}">删除</button></td></tr>`;
}

export function browserCommandTimeout(action) {
  // Allow the local CLI to finish prepare/start/claim (or cleanup) before the
  // UI releases its busy guard. A timed-out browser fetch cannot cancel a CLI.
  if (action === 'start') return 160000;
  if (action === 'navigate') return 120000;
  return 60000;
}

export function browserSessionControls(status, btn, preference = '') {
  const browsers = status.browsers || [];
  const current = browsers.find(browser => browser.id === status.activeBrowserId);
  const active = !!status.sessionId;
  const pending = !!status.cleanupPending;
  const busy = !!status.busy;
  const check = pending || status.previewCheckRequired || status.windowCheckRequired;
  const available = active && status.connected && (!status.activeBrowserId || current) && !pending && !busy && !check;
  const disabled = when => when ? 'disabled' : '';
  const chooser = !active && !pending && !check && browsers.length > 1 ? `<label class="field">用于本次预览的浏览器
    <select id="connector-browser" ${disabled(busy)}><option value="">请选择已连接的浏览器</option>
    ${browsers.map(browser => `<option value="${esc(browser.id)}" ${browser.id === preference ? 'selected' : ''}>${esc(browser.name)} · ${esc(browser.id.slice(-6))}</option>`).join('')}</select></label>` : '';
  const message = pending && status.startCheckAt
    ? `上次启动未收到确认。可在北京时间 ${new Date(status.startCheckAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false })} 后核对原窗口。核对仅查询会话，不会新开窗口。`
    : pending ? '上次关闭结果还未确认。可先只读核对原窗口，或核对并结束本次会话。'
    : busy ? '浏览器正在处理上一项操作，请稍候。'
    : check ? '原窗口状态待核实。核对只读取会话列表，不会开启或关闭浏览器窗口。'
    : active && !available ? '原会话的浏览器当前不可用，请检查扩展连接或结束会话。'
    : active ? `已领取${current ? ' ' + current.name + ' ' : ''}会话。打开页面和观察均复用这个窗口。`
    : '启动后可在同一窗口查看抖音页面。这里不会上传或发布内容。';
  return `${chooser}<p role="status" class="form-hint">${esc(message)}</p>
    <div class="form-actions">
    ${check ? btn('核对原窗口', 'connector-verify', 'button-green', disabled(busy)) :
      active || pending ? '' : btn('启动会话', 'connector-start', 'button-green', disabled(!status.connected || busy))}
    ${btn('打开抖音', 'open-douyin', 'button-light', disabled(!available))}
    ${btn('打开创作者中心', 'open-creator', 'button-light', disabled(!available))}
    ${btn('观察当前页面', 'connector-observe', 'button-light', disabled(!available))}
    ${btn(pending ? '核对并结束原会话' : '结束会话', 'connector-stop', 'button-light', disabled(busy || !pending && (check || !active)))}
    </div>`;
}

// Existing specialized forms remain isolated from application routing and persistence.
export function renderLegacyPage(name, { state, runtime, head, card, btn, field, metric, empty }) {
  const count = type => state.records.filter(record => record.type === type).length;
function account(){const d=state.diagnosis;const dims=['定位清晰','内容结构','互动转化','辨识度','可持续性'];return `${head('ACCOUNT CHECKUP','账号诊断','按定位、结构、互动、辨识度和可持续性做一次轻量体检。')}
  <div class="grid grid-2"><div>${card('账号基本信息',`<form id="diagnosis-form"><div class="form-grid">${field('目标用户','audience','例如：通勤人群，想快速学会做饭','text',state.audience)}${field('内容支柱','pillars','例如：快手菜、厨房技巧、食材避坑','text',state.pillars)}${field('样本观察','sample','记录最近 9–15 条视频的共同特点','textarea','', 'full')}${dims.map((x,i)=>`<div class="field"><label>${x}（1–5）</label><select name="score${i}">${[1,2,3,4,5].map(n=>`<option value="${n}" ${d?.scores?.[i]===n?'selected':''}>${n} 分</option>`).join('')}</select></div>`).join('')}${field('最大优势','strength','写下最明显的一点','text','','full')}${field('最大短板','weakness','最需要改善的一点','text','','full')}${field('下一步动作','next','本周可以完成的一件事','text','','full')}</div><div class="form-actions"><button class="button button-green">保存诊断</button><span class="form-hint">数据来自你填写的观察，不会自动访问账号。</span></div></form>`)}
  </div><div>${card('五维评分',d?dims.map((x,i)=>`<div class="score-row"><span>${x}</span><div class="bar"><i style="width:${d.scores[i]*20}%"></i></div><b>${d.scores[i]}</b></div>`).join(''):`<div class="empty"><div class="empty-icon">◉</div><b>待完成体检</b><div>填写左侧表单后查看维度得分。</div></div>`)}${d?`<div class="divider"></div><p class="inline-title">诊断结论</p><p style="font-size:12px"><b>优势：</b>${esc(d.strength)}</p><p style="font-size:12px"><b>短板：</b>${esc(d.weakness)}</p><div class="notice green"><span>→</span><span><b>下一步</b><br>${esc(d.next)}</span></div>`:''}</div></div>`;}

function research(){return `${head('FEED RESEARCH','推荐流研究','记录或由 WorkBuddy 读取内容信号，提炼结构、钩子与可迁移的选题方向。')}
  <div class="notice orange" style="margin-bottom:15px"><span class="notice-icon">ⓘ</span><span>仅研究你有权查看的公开内容或自己的推荐流。WorkBuddy 通过 BrowserSkill 读取时会保留来源并区分事实和推断。</span></div><div class="grid grid-2"><div>${card('新增观察',`<form id="research-form"><div class="form-grid">${field('视频链接（可选）','url','粘贴公开视频链接')}${field('作者 / 账号','creator','账号名称')}${field('主题与标题','title','这条内容讲了什么？','text','','full')}${field('开场钩子','hook','前 3 秒如何留住观众？','text','','full')}${field('内容结构','structure','例如：反常识开场 → 具体例子 → 评论提问','textarea','','full')}${field('评论区信号','signal','观众集中在问什么、争论什么？','textarea','','full')}${field('可借鉴点','takeaway','记录结构和方法，避免照搬内容','textarea','','full')}</div><div class="form-actions"><button class="button button-green">保存观察</button></div></form>`)}</div><div>${card('研究摘要',state.research.length?`<div class="score-big">${state.research.length}<span style="font-size:13px;color:#8d978f"> 条观察</span></div><p class="muted" style="font-size:11px">最近记录：${esc(state.research[state.research.length-1].date)}</p><div class="chip-list">${[...new Set(state.research.map(x=>x.creator).filter(Boolean))].slice(0,5).map(x=>`<span class="chip">${esc(x)}</span>`).join('')}</div>`:empty('⌕','观察池还是空的','记录一条视频的结构，逐步建立自己的内容判断。'))}${card('观察时关注',`<div class="check-row"><span>01</span><span>开场是否在前三秒提出悬念、冲突或反差？</span></div><div class="check-row"><span>02</span><span>视频长度、节奏和信息密度如何配合？</span></div><div class="check-row"><span>03</span><span>互动引导是否自然？评论区出现了什么需求？</span></div><div class="check-row"><span>04</span><span>哪些结构能迁移，哪些表达或素材不能照搬？</span></div>`)}</div></div><div class="section-row"><h2>最近观察</h2><span class="pill">${state.research.length} 条</span></div>${state.research.length?`<div class="grid grid-2">${[...state.research].reverse().map(x=>`<article class="card"><div class="kb-meta"><span>${esc(x.creator||'未标注账号')} · ${esc(x.date)}</span><button class="text-link" data-delete="research:${esc(x.id)}">删除</button></div><b>${esc(x.title)}</b><p class="quote" style="margin:12px 0">${esc(x.hook||'暂无开场记录')}</p><p class="muted" style="font-size:11px">${esc(x.takeaway||x.structure||'未填写可借鉴点')}</p></article>`).join('')}</div>`:''}`;}

function ideas(){return `${head('IDEA STUDIO','选题与脚本','把账号定位和观察到的需求，整理成能拍、能讲、能互动的短视频提案。')}
  <div class="grid grid-2"><div>${card('选题参数',`<form id="ideas-form"><div class="form-grid">${field('内容方向','direction','例如：厨房效率、职场沟通、亲子阅读','text',state.pillars)}${field('目标观众','target','例如：工作日没时间做饭的人','text',state.audience)}${field('本轮主题 / 用户痛点','pain','这次想解决的问题或热点','textarea','','full')}${field('表达立场','angle','你的独特角度是什么？')}${field('语气 / 人设','tone','直球、轻松、专业…','text',state.persona)}<div class="field"><label>建议时长</label><select name="duration"><option>15–30 秒</option><option>30–60 秒</option><option>60 秒以上</option></select></div></div><div class="form-actions"><button class="button button-green">套用 3 个写作模板</button><span class="form-hint">本页使用固定模板；可在内容库编辑，或交给 WorkBuddy 深入创作。</span></div></form>`)}</div><div>${card('内容支柱',`<p style="font-size:12px;line-height:1.9">${esc(state.pillars||'在账号设置中填写内容支柱，选题会更贴合定位。')}</p><div class="notice green"><span>✳</span><span>每个提案都会包含开场钩子、三段结构、互动问题、时长和 BGM 方向。</span></div>`)}</div></div><div class="section-row"><h2>本地选题草稿</h2><span class="pill">${state.ideas.length} 条</span></div><div id="idea-results">${state.ideas.length?`<div class="grid grid-2">${[...state.ideas].reverse().map(x=>ideaCard(x)).join('')}</div>`:empty('✳','还没有选题草稿','填写一个主题，生成适合你账号的拍摄提案。')}</div>`;}

function ideaCard(x){return `<article class="card"><div class="kb-meta"><span>${esc(x.date)} · ${esc(x.duration)}</span><button class="text-link" data-delete="ideas:${esc(x.id)}">删除</button></div><h3 style="font-size:15px;margin:7px 0">${esc(x.title)}</h3><div class="chip-list"><span class="chip">${esc(x.angle)}</span><span class="chip">BGM：${esc(x.bgm)}</span></div><div class="divider"></div><p class="inline-title">前三秒钩子</p><p class="quote">${esc(x.hook)}</p><p class="inline-title" style="margin-top:14px">视频结构</p><p style="font-size:11px;line-height:1.8">${esc(x.script)}</p><p class="muted" style="font-size:11px">结尾互动：${esc(x.cta)}</p><div class="form-actions">${btn('转为视频项目','idea-video:'+x.id,'button-green')}${btn('沉淀到知识库','save-idea:'+x.id,'button-light')}</div></article>`;}

function remix(){return `${head('VIRAL STRUCTURE LAB','爆款拆解','学习主题和叙事结构，产出原创表达。记录来源，避免照搬原文、画面或音乐。')}
  <div class="notice green" style="margin-bottom:15px"><span>↗</span><span>拆解方法、节奏和互动设计；不下载、不复制他人视频素材。成稿请核对事实、素材授权和平台音乐版权。</span></div><div class="grid grid-2"><div>${card('录入参考视频',`<form id="remix-form"><div class="form-grid">${field('参考链接','sourceUrl','粘贴你有权查看的公开链接','url','','full')}${field('主题 / 核心观点','sourceTopic','源内容在讨论什么？','text','','full')}${field('开场方式','sourceHook','悬念、冲突、反差或共鸣？')}${field('叙事结构','sourceFlow','开场 → 展开 → 收尾','text')}${field('互动机制','sourceCta','如何邀请观众参与？')}${field('准备迁移的角度','newAngle','你自己的经验或新观点','text')}${field('原创脚本草稿','newScript','用自己的案例、事实和语言重写','textarea','','full')}</div><div class="form-actions"><button class="button button-green">保存拆解</button></div></form>`)}</div><div>${card('原创检查清单',`<label class="check-row"><input type="checkbox">选题有自己的经验、观点或新证据。</label><label class="check-row"><input type="checkbox">没有逐字复用标题、口播或字幕。</label><label class="check-row"><input type="checkbox">画面、配乐和封面素材来源清楚。</label><label class="check-row"><input type="checkbox">核心事实已核验，表达不会误导。</label><div class="notice orange" style="margin-top:12px"><span>!</span><span>拆解只用于创作参考，不提供“相似度过关”或规避检测的判断。</span></div>`)}</div></div><div class="section-row"><h2>已保存拆解</h2><span class="pill">${count('拆解')} 条</span></div>${state.records.filter(x=>x.type==='拆解').length?`<div class="grid grid-2">${[...state.records].filter(x=>x.type==='拆解').reverse().map(x=>`<article class="card"><div class="kb-meta"><span>${esc(x.date)}</span><button class="text-link" data-delete="records:${esc(x.id)}">删除</button></div><h3 style="font-size:14px">${esc(x.title)}</h3><p class="muted" style="font-size:11px;white-space:pre-wrap">${esc(x.summary)}</p></article>`).join('')}</div>`:empty('↗','还没有拆解记录','录入一条参考内容，留下结构和原创改写方向。')}`;}

function comments(){return `${head('COMMUNITY CARE','评论回复','为评论准备符合人设的回复草稿；需要发送时由 WorkBuddy 在确认后执行。')}
  <div class="notice orange" style="margin-bottom:15px"><span>ⓘ</span><span>WorkBuddy 可通过 BrowserSkill 读取评论。发送前会展示目标评论和最终文本；请避免泄露隐私、虚假承诺或引战。</span></div><div class="grid grid-2"><div>${card('生成回复草稿',`<form id="comment-form"><div class="form-grid">${field('评论原文','commentText','粘贴需要回复的评论','textarea','','full')}${field('视频主题','commentContext','这条评论对应哪条内容？','text','','full')}<div class="field"><label>回复场景</label><select name="replyType"><option>普通交流</option><option>用户提问</option><option>被夸 / 闲聊</option><option>观点不同</option></select></div><div class="field"><label>回复风格</label><select name="replyStyle"><option>简短自然</option><option>直球带梗</option><option>先认同再补充</option><option>温和解释</option></select></div></div><div class="form-actions"><button class="button button-green">生成回复模板</button><span class="form-hint">发送前请核对事实和语气。</span></div></form><div id="reply-output"></div>`)}</div><div>${card('回复边界',`<div class="check-row"><span>✓</span><span>先回应对方真正说的内容，不套用万能话术。</span></div><div class="check-row"><span>✓</span><span>涉及隐私、争议或专业建议时，收敛表达并核实信息。</span></div><div class="check-row"><span>✓</span><span>一条一条确认，控制对话质量；不批量轰炸。</span></div><div class="check-row"><span>✓</span><span>遇到平台警告、验证码或异常提示，停止操作并人工处理。</span></div>`)}</div></div><div class="section-row"><h2>回复草稿记录</h2><span class="pill">${state.comments.length} 条</span></div>${state.comments.length?`<div class="grid grid-2">${[...state.comments].reverse().map(c=>`<article class="card"><div class="kb-meta"><span>${esc(c.date)} · ${esc(c.replyType)}</span><button class="text-link" data-delete="comments:${esc(c.id)}">删除</button></div><p style="font-size:11px;color:#839087">评论：${esc(c.comment)}</p><p class="quote">${esc(c.reply)}</p><button class="button button-light" data-copy="${esc(c.reply)}">复制回复</button></article>`).join('')}</div>`:empty('▤','暂时没有回复草稿','粘贴一条评论，准备一条自然、合适的回应。')}`;}

function tracking(){
    const latest = '<div id="metric-latest"></div>';
    const history = '<section id="metric-history" aria-label="历史表现"></section>';
    return `${head('PERFORMANCE REVIEW','效果追踪','核实作品审核状态和真实数据，对照账号基线，复盘下一步内容动作。')}
    <div id="douyin-tracking-root"><section class="card"><p role="status">正在读取自动回采状态…</p></section></div>
    <div id="bilibili-tracking-root"></div>
    <div class="notice green" style="margin-bottom:15px"><span>⌁</span><span>自动回采保留平台实际提供的指标。缺失数据标为“—”；也可在下方补录官方后台数据。</span></div><div class="grid grid-2"><div>${card('手动补录效果数据',`<form id="metrics-form"><div class="form-grid"><div class="field full"><label for="metric-draft">关联发布作品（可选）</label><select name="draftId" id="metric-draft"><option value="">不关联，按标题记录</option>${state.drafts.map(d=>`<option value="${esc(d.id)}">${esc((shopPlatforms[d.platform] ? shopPlatforms[d.platform] + ' · ' : '') + (d.pubTitle || d.title))}</option>`).join('')}</select></div>${field('视频标题 / 标识','mTitle','便于回查')}<div class="field"><label for="metric-platform">作品平台</label><select name="platform" id="metric-platform"><option value="">沿用关联作品或留空</option>${Object.entries(shopPlatforms).map(([key, label]) => `<option value="${esc(key)}">${esc(label)}</option>`).join('')}</select></div>${field('发布日期','mPublished','','date')}${field('观察时间（北京时间，可选）','observedAt','','datetime-local')}${field('播放量','plays','0','number')}${field('点赞','likes','0','number')}${field('评论','mComments','0','number')}${field('分享','shares','0','number')}${field('收藏','saves','0','number')}${field('新增粉丝','followers','0','number')}${field('完播率（%）','completion','例如 35','number')}${field('5 秒留存（%）','retention','例如 60','number')}${field('粉丝转化（%）','conversion','例如 2','number')}${field('账号播放基线','baseline','最近 5 条平均播放量','number')}${field('观察与下一步','reflection','下条视频打算调整什么？','textarea','','full')}</div><div class="form-actions"><button class="button button-green">保存效果记录</button></div></form>`)}</div><div>${card('最近一次表现',latest)}${card('建议的复盘节点',`<div class="task-row"><span class="pill">T+1</span><span style="font-size:11px">观察首日播放、互动和留存</span></div><div class="task-row" style="margin-top:8px"><span class="pill blue">T+7</span><span style="font-size:11px">观察一周表现，判断是否值得复用</span></div><p class="muted" style="font-size:10px;margin-top:12px">已绑定作品每天集中检查一次，同轮复用一个临时窗口；自动采样按天更新同一条效果记录。</p>`)}</div></div>${history}`;
  }

function live(){const c=runtime.browserSkill||{};const connected=c.installed&&c.connected;return `${head('WORKBUDDY INTEGRATION','WorkBuddy 接入','Skill、MCP Connector 与腾讯 BrowserSkill 已拆分成可安装的 WorkBuddy 能力包。',btn('刷新状态','connector-refresh','button-light'))}
  <div class="grid grid-3"><div>${metric('Buddy 应用',runtime.workbuddy?.packageReady?'就绪':'待生成','配置草案','WB')}</div><div>${metric('MCP 工具','已接入','内容与商品读写','⌘')}</div><div>${metric('浏览器',connected?'已连接':c.installed?'待连接':'未安装','腾讯 BrowserSkill','◎')}</div></div>
  <div class="notice ${connected?'green':'orange'}" style="margin:15px 0"><span>${connected?'✓':'!'}</span><span><b>${connected?'BrowserSkill 已连接':c.installed?'BrowserSkill 已安装，浏览器扩展尚未连接':'未检测到 BrowserSkill'}</b><br>${esc(c.message||'安装 bsk CLI 与浏览器扩展后运行 bsk doctor。')}</span></div>
  <div class="grid grid-2"><div>${card('浏览器会话（只读预览）',browserSessionControls(c,btn,runtime.previewBrowser))}</div>
  <div>${card('最近执行结果',`<pre id="connector-output" class="output-card console-output">${esc(runtime.output||'等待操作。')}</pre>`)}</div></div>
  <div class="grid grid-2" style="margin-top:15px"><div>${card('WorkBuddy 安装包',`<div class="check-row"><span>01</span><span><b>运营 Skill</b><br><small>SKILL.md 与业务参考资料</small></span></div><div class="check-row"><span>02</span><span><b>MCP Connector</b><br><small>workbuddy/connector，提供结构化数据工具</small></span></div><div class="check-row"><span>03</span><span><b>Buddy 应用配置</b><br><small>workbuddy/buddy-app.preview.json</small></span></div><div class="notice green" style="margin-top:12px"><span>→</span><span>在 WorkBuddy 开放平台创建 Buddy 应用后，绑定 douyin-ops Skill、豆蜂 Connector 和 browser-skill。</span></div>`)}</div>
  <div>${card('数据回采计划',`<form id="job-form"><div class="form-grid">${field('任务名称','jobLabel','例如：视频 001 T+1 回采')}${field('抖音页面地址','jobUrl','https://www.douyin.com/video/...','url')}<div class="field"><label for="job-extractor">读取内容</label><select name="extractor" id="job-extractor"><option value="currentVideo">视频公开数据</option><option value="creatorMetrics">创作者后台数据</option><option value="account">账号主页信息</option></select></div>${field('首次执行时间（北京时间）','nextRunAt','','datetime-local')}<div class="field"><label>重复</label><select name="repeat"><option value="once">仅一次</option><option value="daily">每天</option><option value="weekly">每周</option></select></div></div><div class="form-actions"><button class="button button-green">保存计划</button><span class="form-hint">本地任务调度器按排期调用 BrowserSkill，只读采集并保存真实回执；缺登录时停止并提示处理。</span></div></form>`)}</div></div>
  <div style="margin-top:15px">${card('素材准备',`<form id="upload-form"><div class="form-grid"><div class="field full"><label>视频、封面或图文素材</label><input id="media-file" name="media" type="file" accept="video/mp4,video/quicktime,video/webm,image/png,image/jpeg,image/webp" required></div></div><div class="form-actions"><button class="button button-green">复制到工作区素材目录</button><span class="form-hint">准备后的路径可交给 WorkBuddy；BrowserSkill 在本地模式下完成上传。</span></div>${runtime.lastUploadPath?`<div class="output-card" style="margin-top:12px">${esc(runtime.lastUploadPath)}</div>`:''}</form>`)}</div>
  <div class="section-row"><h2>回采任务</h2><span class="pill">${runtime.jobs.length} 个</span></div>${runtime.jobs.length?`<div class="card table-wrap"><table class="data-table"><thead><tr><th>任务</th><th>下次执行（北京时间）</th><th>频率</th><th>状态</th><th></th></tr></thead><tbody>${runtime.jobs.map(job => captureJobRow(job, runtime.jobsRunning)).join('')}</tbody></table></div>`:empty('⌁','没有回采计划','添加 T+1、T+7 或周期性数据采集计划。')}
  <div class="section-row"><h2>本地执行记录</h2><span class="pill">${runtime.activity.length} 条</span></div>${runtime.activity.length?`<div class="card">${runtime.activity.slice(0,12).map(a=>`<div class="kb-item"><div class="kb-meta"><span>${esc(new Date(a.at).toLocaleString('zh-CN'))} · ${esc(a.type)}</span><span class="pill ${a.ok?'green':'orange'}">${a.ok?'成功':'需处理'}</span></div><b>${esc(a.label||a.action||'浏览器任务')}</b><p>${esc(a.message||'已记录执行结果')}</p></div>`).join('')}</div>`:empty('⌘','还没有执行记录','启动 BrowserSkill 会话后，状态会记录在这里。')}`;}

function settings(){return `${head('WORKSPACE SETTINGS','连接与设置','管理账号定位、人设和本地数据。工作台数据会同步保存到本地服务。')}
    <div class="grid grid-2"><div>${card('账号工作区',`<form id="settings-form"><div class="form-grid">${field('账号名称','accountName','给工作区起个名字','text',state.account)}${field('目标用户','settingsAudience','你希望服务谁？','text',state.audience)}${field('内容支柱','settingsPillars','用逗号分隔，例如：知识、经验、故事','text',state.pillars)}${field('内容人设与语气','settingsPersona','视频和回复采用的表达风格','textarea',state.persona,'full')}</div><div class="form-actions"><button class="button button-green">保存设置</button></div></form>`)}</div><div>${card('连接状态',`<div class="task-row"><span class="task-badge">WB</span><span><b>WorkBuddy 能力包</b><small>Skill + MCP Connector + Buddy 应用配置</small></span><span class="pill ${runtime.workbuddy?.packageReady?'green':'orange'}">${runtime.workbuddy?.packageReady?'已就绪':'待检查'}</span></div><div class="task-row" style="margin-top:8px"><span class="task-badge">◎</span><span><b>腾讯 BrowserSkill</b><small>${esc(runtime.browserSkill?.message||'等待检查')}</small></span><span class="pill ${runtime.browserSkill?.connected?'green':'orange'}">${runtime.browserSkill?.connected?'已连接':'未连接'}</span></div><div class="divider"></div><p class="muted" style="font-size:11px;line-height:1.8">本页模板可离线使用；模型创作需要在 WorkBuddy 中执行。登录和验证码由你接管；评论发送与发布等写操作执行前必须确认。</p>${btn('打开 WorkBuddy 接入','connector-page','button-light')}`)}</div>${card('工作区数据',`<p class="muted" style="font-size:11px">数据保存在本机工作区，实际目录可在数据管理中查看。当前有 ${state.records.length} 条知识记录、${state.drafts.length} 条发布准备、${state.metrics.length} 条效果数据。</p><div class="form-actions">${btn('导出 JSON 备份','export-data','button-light')}<button class="button button-danger" data-go="data">打开数据管理</button></div><p class="form-hint">备份历史、导入预览和回收站均在数据管理中。</p>`)}</div>`;}
  return ({ account, research, ideas, remix, comments, tracking, live, settings })[name]();
}
