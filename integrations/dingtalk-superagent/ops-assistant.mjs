import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { JsonStore } from '../../workbuddy/connector/lib/json-store.mjs';
import { normalizeConfig, authorizeMessage, selectMessage } from './policy.mjs';
import { normalizeRobotMessage } from './dingtalk-source.mjs';
import { DingTalkStream } from './stream-client.mjs';

const object = value => value && typeof value === 'object' && !Array.isArray(value);
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const now = () => new Date().toISOString();
const fault = (message, status = 400) => Object.assign(new Error(message), { status });
const limit = 5000;
const idPattern = '[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}';
const prefix = /^运营(?:\s+|[：:]\s*|$)/;
const help = '运营管家命令：\n运营 状态\n运营 选题\n运营 稿件 [任务ID]\n运营 收稿 <任务ID>\n运营 退回 <任务ID> <原因>\n运营 暂停\n收稿只保存本机内容；此入口不发布、不投递、不恢复计划。';
const states = { running: '生成中', review: '待审稿', accepted: '已收稿', rejected: '已退回', failed: '失败', cancelled: '已取消', interrupted: '已中断', delivering: '本地交付中', uncertain: '待核实' };
const clean = (value, max = 1600) => String(value ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
  .replace(/((?:access[_-]?token|refresh[_-]?token|client[_-]?secret|authorization|password|cookie)\s*[=:]\s*)[^\s&,;]+/gi, '$1[已隐藏]').slice(0, max);
const denied = reason => ({ accepted: false, duplicate: false, executed: false, reason, reply: '', delivery: 'preview-only' });
const result = (reply, extra = {}) => ({ accepted: true, duplicate: false, executed: false, reply: clean(reply, 12000), delivery: 'preview-only', ...extra });

export function parseOpsCommand(text) {
  if (typeof text !== 'string' || !text.trim() || text.length > 8000 || text.includes('\0')) throw fault('请输入 1–8000 字符的文本。');
  const value = text.trim().replace(prefix, '').trim();
  if (/^(?:状态|进度|今天做什么|今日计划)$/.test(value)) return { kind: 'status' };
  if (/^(?:选题|今日选题|今天发什么)$/.test(value)) return { kind: 'topics' };
  if (/^(?:暂停|暂停计划|暂停运营)$/.test(value)) return { kind: 'pause' };
  if (/^(?:帮助|help|菜单)$/i.test(value)) return { kind: 'help' };
  let match = new RegExp(`^(?:稿件|查看稿件)(?:\\s+(${idPattern}))?$`).exec(value);
  if (match) return { kind: 'drafts', ...(match[1] ? { id: match[1] } : {}) };
  match = new RegExp(`^收稿\\s+(${idPattern})$`).exec(value);
  if (match) return { kind: 'accept', id: match[1], note: '钉钉授权人员明确收稿，仅本机流转。' };
  match = new RegExp(`^退回\\s+(${idPattern})\\s+([^\\r\\n]{1,500})$`).exec(value);
  if (match) return { kind: 'reject', id: match[1], note: clean(match[2].trim(), 500) };
  return { kind: 'help' };
}

function validateJournal(state) {
  if (!object(state) || state.version !== 1 || !Array.isArray(state.events) || state.events.length > limit || Object.keys(state).some(key => !['version', 'events'].includes(key))) throw fault('运营消息记录损坏，原文件已保留。', 500);
  const seen = new Set();
  for (const entry of state.events) {
    if (!object(entry) || Object.keys(entry).some(key => !['key', 'fingerprint', 'kind', 'state', 'createdAt', 'updatedAt', 'reply', 'executed'].includes(key))
      || !/^[a-f0-9]{64}$/.test(entry.key) || seen.has(entry.key) || !/^[a-f0-9]{64}$/.test(entry.fingerprint)
      || !['status', 'topics', 'drafts', 'pause', 'accept', 'reject', 'help'].includes(entry.kind)
      || !['processing', 'done', 'failed', 'uncertain'].includes(entry.state)
      || typeof entry.reply !== 'string' || entry.reply.length > 12000 || typeof entry.executed !== 'boolean'
      || ![entry.createdAt, entry.updatedAt].every(value => typeof value === 'string' && Number.isFinite(Date.parse(value)))) throw fault('运营消息去重记录无效，原文件已保留。', 500);
    seen.add(entry.key);
  }
  return state;
}

async function jsonFile(path) {
  try { return JSON.parse(await readFile(path, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return undefined; throw fault('运营入站配置无法读取，请检查本机配置。', 503); }
}

function describe(snapshot, command) {
  const runs = snapshot.runs || [], config = snapshot.config || {}, strategy = snapshot.strategy || {};
  if (command.kind === 'help') return help;
  if (command.kind === 'status') return `AI 运营计划：${config.enabled ? '已启用' : '已暂停 / 未启用'}\n方向：${clean(config.brief || '尚未设置', 400)}\n本地计划时间：${clean(config.time || '未设置', 80)}（北京时间）\n形式：${clean(config.format || '未设置', 80)}\n最近任务：\n${runs.slice(0, 5).map(run => `${clean(run.id, 160)} · ${states[run.status] || '未知状态'} · ${clean(run.topic?.title || run.content?.title || '未命名', 160)}`).join('\n') || '暂无任务'}\n这里显示本机计划和内容状态，不是平台发布回执。`;
  if (command.kind === 'topics') return `本机选题建议（样本 ${Number.isSafeInteger(strategy.sampleSize) && strategy.sampleSize >= 0 ? strategy.sampleSize : '未提供'} 条，非全站热榜）：\n${(strategy.candidates || []).slice(0, 5).map((item, index) => `${index + 1}. ${clean(item.title, 160)}${typeof item.score === 'number' && Number.isFinite(item.score) ? ` · 评分 ${item.score}` : ''}\n${clean(item.reason, 400)}`).join('\n') || '暂无建议，需等待本机分析。'}\n${(strategy.insights || []).slice(0, 3).map(item => `${clean(item.title, 160)}：${clean(item.detail, 400)}`).join('\n')}`;
  if (command.kind === 'drafts') {
    const selected = command.id ? runs.filter(run => run.id === command.id) : runs.filter(run => run.content).slice(0, 3);
    if (!selected.length) return command.id ? '未找到这份稿件，请先发送“运营 状态”核对任务 ID。' : '暂无可查看稿件。先发送“运营 状态”查看本机进度。';
    return selected.map(run => `任务 ${clean(run.id, 160)} · ${states[run.status] || '未知状态'}\n标题：${clean(run.content?.title || run.topic?.title || '未命名', 160)}\n${run.content ? `正文：${clean(run.content.caption, 2200)}\n开头：${clean(run.content.hook, 400)}\n段落：${Array.isArray(run.content.beats) ? run.content.beats.map(item => clean(typeof item === 'string' ? item : item?.text || item?.description || '', 200)).join(' / ') : clean(run.content.beats, 600)}\n结尾：${clean(run.content.cta, 400)}` : '稿件尚未生成。'}\n收稿或退回需明确指定此任务 ID。`).join('\n\n');
  }
  if (command.kind === 'pause') return '将暂停 AI 运营计划；不会停止其他调度器、撤回平台内容或取消已受理的发布。';
  const run = runs.find(item => item.id === command.id);
  if (!run) return '未找到指定任务，请先查看状态并核对任务 ID。';
  if (run.status !== 'review') return `任务 ${clean(run.id, 160)} 当前为“${states[run.status] || '未知状态'}”，只有待审稿任务可以收稿或退回。`;
  return `将${command.kind === 'accept' ? '收稿并保存本机内容' : '退回本机稿件'}：${clean(run.content?.title || run.topic?.title || run.id, 200)}\n任务 ${clean(run.id, 160)}${command.kind === 'reject' ? `\n退回原因：${clean(command.note, 500)}` : ''}\n不会发布到抖音或加入实发队列。`;
}

/** No sender and no publisher are accepted here. Only the three local autopilot APIs are used. */
export function createOpsAssistant({ runtimeDir, autopilot, env = process.env } = {}) {
  if (typeof runtimeDir !== 'string' || !runtimeDir || typeof autopilot?.snapshot !== 'function') throw fault('需要本机运行目录和 autopilot.snapshot。');
  const directory = join(runtimeDir, 'dingtalk-superagent');
  const journal = new JsonStore(join(directory, 'ops-assistant-events.json'), { version: 1, events: [] }, validateJournal);
  const trustedStream = Object.freeze({});
  async function configuration() {
    const flags = await jsonFile(join(directory, 'ops-assistant-config.json')) ?? { enabled: false, allowLocalActions: false };
    if (!object(flags) || Object.keys(flags).some(key => !['enabled', 'allowLocalActions'].includes(key)) || typeof flags.enabled !== 'boolean' || typeof flags.allowLocalActions !== 'boolean') throw fault('运营入站配置仅接受 enabled 和 allowLocalActions 布尔开关。', 503);
    const workflow = await jsonFile(join(directory, 'workflow.json'));
    let source;
    try {
      if (workflow !== undefined) { if (!object(workflow?.settings?.source)) throw new Error(); source = normalizeConfig(workflow.settings.source); }
      else source = normalizeConfig(await jsonFile(join(directory, 'config.json')) ?? {});
    } catch { throw fault('已有钉钉授权配置无效，运营入站已拒绝。', 503); }
    return { ...flags, source };
  }
  async function gate(message) {
    const config = await configuration();
    if (!config.enabled) return { reason: 'ops_disabled', config };
    if (typeof env.DINGTALK_CLIENT_SECRET !== 'string' || !env.DINGTALK_CLIENT_SECRET.trim()) return { reason: 'credentials_missing', config };
    const decision = authorizeMessage(message, config.source);
    return { reason: decision.allowed ? '' : decision.reason, config };
  }
  async function snapshot() {
    const value = await autopilot.snapshot();
    if (!object(value) || !Array.isArray(value.runs) || !object(value.config)) throw fault('本机运营状态暂不可用。', 503);
    return value;
  }
  async function simulate(input) {
    const command = parseOpsCommand(typeof input === 'string' ? input : normalizeRobotMessage(input).text);
    const state = command.kind === 'help' ? {} : await snapshot();
    return result(`本地模拟预览 · 未执行操作\n${describe(state, command)}`, { simulated: true, action: command.kind });
  }
  async function handle(input, transport) {
    if (transport !== trustedStream) return denied('unverified_transport');
    let message;
    try { message = Object.hasOwn(input || {}, 'data') ? normalizeRobotMessage(input) : selectMessage(input); }
    catch { return denied('invalid_message'); }
    if (input?.senderCorpId !== undefined && input.senderCorpId !== message.corpId) return denied('corp_not_allowed');
    let checked;
    try { checked = await gate(message); } catch { return denied('configuration_invalid'); }
    if (checked.reason) return denied(checked.reason);
    if (!prefix.test(message.text)) return denied('not_ops_message');
    const command = parseOpsCommand(message.text), key = hash([message.corpId, message.robotCode, message.eventId]), fingerprint = hash(message);
    // Reserve durably before any local side effect. A crash leaves processing,
    // which is intentionally never retried automatically, even after restart.
    const claimed = await journal.update(state => {
      const previous = state.events.find(entry => entry.key === key);
      if (previous) return { previous: structuredClone(previous) };
      if (state.events.length >= limit) throw fault('运营去重记录已满，保留记录并暂停接收。', 507);
      const at = now(); state.events.push({ key, fingerprint, kind: command.kind, state: 'processing', createdAt: at, updatedAt: at, reply: '', executed: false });
      return {};
    });
    if (claimed.result.previous) {
      const entry = claimed.result.previous;
      if (entry.fingerprint !== fingerprint) return denied('event_conflict');
      return result(entry.reply || '该消息已记录，结果仍待核实。不会自动重复执行，请在本机查看计划和稿件状态。', { duplicate: true, reason: 'already_recorded', state: entry.state });
    }
    let response, status = 'done', attempted = false;
    try {
      const state = command.kind === 'help' ? {} : await snapshot();
      let reply = describe(state, command), executed = false;
      if (['pause', 'accept', 'reject'].includes(command.kind)) {
        const latest = await gate(message);
        if (latest.reason) { response = denied(latest.reason); status = 'failed'; }
        else if (!latest.config.allowLocalActions) reply = `真实入站的本地操作开关未启用；以下仅为预览。\n${reply}`;
        else if (command.kind === 'pause' || state.runs.some(run => run.id === command.id && run.status === 'review')) {
          if (typeof state.revision !== 'string' || !state.revision) throw fault('请先在本机刷新运营状态。', 409);
          const method = command.kind === 'pause' ? 'pause' : 'review';
          if (typeof autopilot[method] !== 'function') throw fault('本机尚未接入此操作。', 503);
          attempted = true;
          if (command.kind === 'pause') await autopilot.pause(state.revision);
          else await autopilot.review({ id: command.id, decision: command.kind, note: command.note }, state.revision);
          executed = true;
          reply = command.kind === 'pause' ? '已暂停 AI 运营计划。其他调度器及已受理任务不受此操作影响。' : `已${command.kind === 'accept' ? '收稿，内容仅保存到本机' : '退回本机稿件'}：${clean(command.id, 160)}。未发布、未加入实发队列。`;
        }
      }
      response ??= result(reply, { action: command.kind, executed });
    } catch (error) {
      status = attempted && ![400, 403, 404, 409, 422].includes(error.status) ? 'uncertain' : 'failed';
      response = result(status === 'uncertain' ? '本机操作结果待核实；请在工作台检查状态。重复投递不会再次执行。' : '本次处理未完成，可能是状态已变化。请在工作台刷新后核对，再发送新的明确指令。', { action: command.kind, state: status });
    }
    await journal.update(state => {
      const entry = state.events.find(item => item.key === key);
      entry.state = status; entry.updatedAt = now(); entry.reply = response.reply; entry.executed = response.executed;
    });
    return response;
  }
  function createStreamHandler({ onReplyPreview = () => {} } = {}) {
    return async message => {
      const receipt = await handle(message, trustedStream);
      // Local callback only. A preview failure must never cause a write retry.
      if (receipt.accepted && !receipt.duplicate) { try { await onReplyPreview(structuredClone(receipt)); } catch {} }
      return receipt;
    };
  }
  function createStream({ onReplyPreview, loadSdk } = {}) {
    let stream, starting, generation = 0;
    return {
      async start() {
        if (stream) return stream.health();
        if (starting) return starting;
        const version = generation;
        starting = (async () => {
          const config = await configuration();
          if (version !== generation || !config.enabled || !config.source.enabled) return { state: 'disabled', message: '运营入站默认关闭。' };
          if (!env.DINGTALK_CLIENT_SECRET?.trim()) return { state: 'unconfigured', message: '缺少本机钉钉凭据。' };
          stream = new DingTalkStream({ config: config.source, cards: { enabled: false }, env, ...(loadSdk ? { loadSdk } : {}), onMessage: createStreamHandler({ onReplyPreview }) });
          return stream.start();
        })();
        try { return await starting; } finally { starting = undefined; }
      },
      async stop() { generation++; const previous = stream; stream = undefined; await previous?.stop(); await starting?.catch(() => {}); },
      health() { return stream?.health() ?? { state: 'disabled', message: '运营入站未启动。' }; },
    };
  }
  return { simulate, handle, createStreamHandler, createStream, configuration };
}
