import { join, resolve } from 'node:path';
import { isAbsolute } from 'node:path';
import { access, realpath } from 'node:fs/promises';
import { JsonStore } from '../workbuddy/connector/lib/json-store.mjs';
import { LocalTextGeneration } from './local-text-generation.mjs';
import { TaskRunner } from './task-runner.mjs';
import { ContentAutomation } from './content-automation.mjs';
import { MediaAutomation } from './media-automation.mjs';
import { BilibiliTracking } from './bilibili-tracking.mjs';
import { runtimeBackupHandler } from './runtime-backup.mjs';
import { LegacyJobBridge, verifyCapturePlan } from './legacy-job-bridge.mjs';
import { distributionHandler } from './distribution-preparation.mjs';
import { operationsCatalog } from './operations-catalog.mjs';
import { studioHandler, assemblyKind } from './studio-assembly.mjs';
import { draftHandoff, verifyHandoff, checkRenderDraft } from './draft-handoff.mjs';
import { validateNewsSettings } from './news-source.mjs';
import { isDeepStrictEqual } from 'node:util';
import { operationsPanel } from './operations-panel.mjs';
import { PollCheckpoint } from './poll-checkpoint.mjs';

const problem = (message, status = 400) => Object.assign(new Error(message), { status, code: 'requires_action' });
export class OperationsService {
  constructor(runtimeDir, { workspace, automation, dailyProduction, tracking, jobsStore, content, media, bilibili } = {}) {
    Object.assign(this, { runtimeDir, workspace, automation, dailyProduction, tracking });
    this.generation = 0;
    this.panelPoll = new PollCheckpoint();
    this.content = content || new ContentAutomation(runtimeDir, { workspace, publisher: automation?.publisher, tracking });
    this.media = media || new MediaAutomation(runtimeDir, { workspace });
    this.bilibili = bilibili || new BilibiliTracking(runtimeDir, { workspace, windows: automation?.publisher?.windows });
    this.text = new LocalTextGeneration(runtimeDir, { workspace, content: this.content, getBinding: () => this.binding() });
    this.settings = new JsonStore(join(runtimeDir, 'operations', 'settings.json'), { wanDepsDir: '' });
    const contentHandlers = Object.fromEntries(Object.entries(this.content.handlers()).map(([kind, handler]) => [`content.${kind}`, {
      ...handler, execute: async (input, context) => {
        const binding = await this.binding();
        if (kind === 'capture') {
          if (this.legacy) await this.legacy.beforeCapture(context?.task, binding);
          else await verifyCapturePlan(jobsStore, context?.task, binding);
        }
        context?.signal?.throwIfAborted();
        return handler.execute({ ...binding, ...input }, context);
      },
    }]));
    const backup = runtimeBackupHandler(runtimeDir);
    const backupDir = join(resolve(runtimeDir, '..'), '.runtime-backups');
    const handlers = { ...contentHandlers, ...this.media.handlers(), ...this.bilibili.handlers(), ...this.text.handlers(),
      [assemblyKind]: studioHandler(this.media, workspace),
      'backup.full': { ...backup, validate: input => backup.validate({ ...input, backupDir: input.backupDir || backupDir }) },
      'distribution.prepare': distributionHandler(runtimeDir, workspace),
      'workflow.news': this.workflowHandler('news'), 'workflow.product': this.workflowHandler('product'),
    };
    this.runner = new TaskRunner(runtimeDir, { handlers });
    if (jobsStore) this.legacy = new LegacyJobBridge({ jobsStore, runner: this.runner, getBinding: () => this.binding() });
  }
  async binding() {
    const { value } = await this.dailyProduction.store.read();
    return { ...(value.config.browserId ? { browserId: value.config.browserId } : {}), ...(value.config.accountId ? { accountId: value.config.accountId } : {}) };
  }
  workflowHandler(kind) {
    return { readOnly: true,
      validate(input) {
        if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(k => !['feedUrl', 'keywords', 'productId', 'platform', 'enqueue'].includes(k))) throw problem('生产流程参数无效。');
        if (input.platform && !['douyin', 'bilibili'].includes(input.platform)) throw problem('请选择抖音或B站草稿。');
        if (input.enqueue !== undefined && typeof input.enqueue !== 'boolean') throw problem('入队选项无效。');
        if (input.enqueue && input.platform === 'bilibili') throw problem('B站草稿不能加入抖音自动发布队列。');
        if (kind === 'product' && (typeof input.productId !== 'string' || !input.productId)) throw problem('请选择商品。');
        return { ...(kind === 'news' ? validateNewsSettings(input) : { productId: input.productId }), platform: input.platform || 'douyin', enqueue: input.enqueue === true };
      },
      execute: async (input, context) => {
        const notCancelled=()=>{
          if (context.signal?.aborted) throw Object.assign(new Error('任务已取消，已生成的成片会保留。'),{code:'cancelled'});
        };
        notCancelled();
        const account=(await this.workspace.read()).value.account;
        const current=async()=>{
          notCancelled();
          const {value}=await this.workspace.read();
          notCancelled();
          if (value.account!==account) throw problem('制作过程中工作区已变化，已停止后续操作。',409);
          return value;
        };
        let research, ideas, items;
        if (kind === 'news') {
          research = await this.content.run('research', { feedUrl: input.feedUrl, keywords: input.keywords, limit: 3 }, context);
          if (research.status !== 'completed') return research;
          items = research.output.articles;
          if (!items?.length) return { status: 'requires_action', output: { summary: '来源中没有可制作的近期资讯。', research: research.output } };
          await current();
          ideas = await this.content.run('ideas', { researchIds: research.output.ids, limit: 3 }, context);
          if (ideas.status !== 'completed') return ideas;
        }
        await context.reportProgress?.({ message: '正在制作并校验本地成片。' });
        await current();
        const output = await this.media.handlers()[`media.${kind}`].execute(kind === 'news' ? { items, platform: input.platform } : { productId: input.productId, platform: input.platform }, {...context,workspaceAccount:account});
        if (output.status !== 'completed') return output;
        let queued = null;
        if (input.enqueue) {
          const wb=await current();
          const draft = wb.drafts.find(row => row.id === output.output.draftId);
          if (!draft) throw problem('成片已生成，但草稿未找到。');
          const handoff=draftHandoff(wb,draft);
          checkRenderDraft(output.output,draft,context.task?.id);
          const queue = await this.automation.snapshot();
          notCancelled();
          queued = await this.automation.importDraft(handoff, queue.revision, async ()=>{
            verifyHandoff(await current(),account,draft,handoff);
          });
        }
        return { status: 'completed', output: { ...output.output, summary: input.enqueue ? '采集与制作完成，成片已进入待审批队列。' : '采集与制作完成，成片和待检查草稿已归档。', researchIds: research?.output.ids || [], ideaIds: ideas?.output.ids || [], queue: queued, publicationSubmitted: false } };
      },
    };
  }
  async snapshot() {
    // A damaged platform-specific receipt must not hide other tasks or their
    // controls. The tracking service still validates the original on every run.
    const [state, wb, bili, settings] = await Promise.all([this.runner.snapshot(), this.workspace.read(),
      this.bilibili.snapshot().catch(() => ({ targets: [], records: [], error: 'B 站记录暂时无法核实，请在效果追踪页检查回执。' })),
      this.settings.read()]);
    const kinds = new Map(state.kinds.map(row => [row.kind, row]));
    return { ...state, catalog: operationsCatalog.filter(row => kinds.has(row.kind)).map(row => ({ ...row, recurring: kinds.get(row.kind).readOnly && row.recurring !== false })),
      products: wb.value.products.map(p => ({ id: p.id, title: p.title, imageCount: p.images?.length || 0 })),
      drafts: wb.value.drafts.map(d => ({ id: d.id, title: d.pubTitle || d.title, platform: d.platform || 'douyin', format: d.format || '视频', asset: d.asset || '' })),
      bilibili: bili, settings: settings.value, settingsRevision: settings.revision, legacy: this.legacy ? { error: this.legacy.lastError || '' } : null,
    };
  }
  async panel(previous) {
    const check = await this.panelPoll.check([this.runner.store.path, this.workspace.path, this.settings.path,
      this.bilibili.store?.path, this.bilibili.workflow?.store?.path]);
    if (previous && previous === check.value?.panelRevision &&
        check.value.legacyError === (this.legacy?.lastError || '') && isDeepStrictEqual(check.value.scheduler, this.runner.schedulerStatus()))
      return { unchanged: true, panelRevision: previous };
    try {
      const snapshot = await this.snapshot();
      const result = operationsPanel(snapshot, previous);
      if (snapshot.bilibili.error) this.panelPoll.clear();
      else await check.remember({ panelRevision: result.panelRevision, scheduler: snapshot.scheduler, legacyError: snapshot.legacy?.error || '' });
      return result;
    } catch (error) { this.panelPoll.clear(); throw error; }
  }
  async configure(input, revision) {
    if (!input || Object.keys(input).some(key => key !== 'wanDepsDir') || typeof input.wanDepsDir !== 'string') throw problem('制作设置只接受本机 Wan 依赖目录。');
    let path = input.wanDepsDir.trim();
    if (path) {
      if (!isAbsolute(path) || /^\\\\/.test(path)) throw problem('依赖目录必须为本机绝对路径。');
      path = await realpath(path);
      if (/^\\\\/.test(path)) throw problem('依赖目录不能使用网络共享。');
      await access(join(path, 'gradio_client', '__init__.py'));
    }
    await this.settings.replace({ wanDepsDir: path }, revision);
    this.media.depsDir = path || process.env.DOUFENG_WAN_DEPS || '';
    return this.snapshot();
  }
  async environment() { const [media, text] = await Promise.all([this.media.readiness(), this.text.readiness()]); return { media, text }; }
  async changeSchedule(id, action, revision) {
    if (!['cancel', 'resume'].includes(action)) throw problem('排期操作无效。');
    const task = (await this.runner.snapshot()).tasks.find(row => row.id === id);
    if (!task?.idempotencyKey?.startsWith('legacy-job:')) return this.runner[action](id, revision);
    if (action === 'cancel') {
      await this.runner.cancel(id, revision);
      // Stopping the runner's task is authoritative even with a damaged
      // legacy file. Show the synchronization warning on the next snapshot.
      await this.legacy?.sync().catch(() => {});
      return;
    }
    if (!this.legacy) throw problem('原回采计划不可用，不能恢复。', 409);
    await this.legacy.resume(task, revision);
  }
  async start() {
    if (this.closing) throw problem('运营任务执行器正在停止。', 409);
    if (this.starting) return this.starting;
    const generation = this.generation;
    this.starting = (async () => {
      const config = await this.settings.read();
      if (generation !== this.generation) return;
      if (config.value.wanDepsDir) this.media.depsDir = config.value.wanDepsDir;
      await this.runner.start();
      if (generation === this.generation) await this.legacy?.start();
    })();
    try { await this.starting; }
    finally { if (generation === this.generation) this.starting = null; }
  }
  async stop() {
    if (this.closing) return this.closing;
    this.generation++;
    this.starting = null;
    this.closing = (async () => {
      try { await this.legacy?.stop(); }
      finally { await this.runner.stop(); }
    })();
    try { await this.closing; } finally { this.closing = null; }
  }
}
