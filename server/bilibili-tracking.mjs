import { join, resolve } from 'node:path';
import { JsonStore } from '../workbuddy/connector/lib/json-store.mjs';
import { saveObservationResult } from './observation-write.mjs';
import { BilibiliWorkflow } from './bilibili-workflow.mjs';
import { parseBskJson, runBsk, BSK_TIMEOUTS } from '../lib/bsk-client.mjs';
import { browserListComplete, isBskId } from '../lib/bsk-status.mjs';
import { BskCooperation } from '../lib/bsk-cooperation.mjs';
import { BskWindowGuard } from '../lib/bsk-window-guard.mjs';
import { BskWindowJournal } from '../lib/bsk-window-journal.mjs';
import { withBskSession } from '../lib/bsk-session.mjs';
import { bilibiliWorkURL } from '../lib/bilibili-work-url.mjs';
import { managementURL, onManagementPage, failure, observationFromBilibiliDOM, readBilibiliDOM } from './bilibili-observation.mjs';
import { bilibiliTargets, checkBilibiliTarget, saveBilibiliObservation, selectBilibiliBatch, validateBilibiliTracking } from './bilibili-receipts.mjs';
import { projectBilibili } from './bilibili-projection.mjs';

export { bilibiliWorkURL };
export { parseBilibiliMetrics, observationFromBilibiliDOM, readBilibiliDOM } from './bilibili-observation.mjs';

const now = () => new Date().toISOString();
const checkCancelled = signal => {
  if (signal?.aborted) throw Object.assign(new Error('回采已取消。'), { code: 'cancelled' });
};

export class BilibiliTracking {
  constructor(runtimeDir, { workspace, workflow, run, clock = now, windows } = {}) {
    this.directory = join(resolve(runtimeDir), 'bilibili-tracking');
    this.store = new JsonStore(join(this.directory, 'state.json'), { version: 1, records: [] }, validateBilibiliTracking);
    this.workflow = workflow || new BilibiliWorkflow(join(resolve(runtimeDir), 'bilibili-publish'));
    this.workspace = workspace; this.clock = clock;
    this.run = run || ((args, options) => runBsk(args, { ...options, dataDir: runtimeDir }));
    this.windows = windows || new BskWindowGuard(new BskWindowJournal(runtimeDir,
      () => this.command(['status'], { timeout: BSK_TIMEOUTS.STATUS_MS })));
  }
  handlers() { return { 'bilibili.track': { readOnly: true, validate: input => {
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(k => !['jobId', 'browserId'].includes(k)) || input.jobId !== undefined && (typeof input.jobId !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(input.jobId)) || input.browserId !== undefined && (!isBskId(input.browserId) || input.browserId.length > 200)) throw failure('回采只接受已有任务编号和浏览器选择。');
    return input;
  }, execute: async (input, context) => ({ status: 'completed', output: await this.checkNow(input.jobId, { ...context, browserId: input.browserId }) }) } }; }
  async targets() {
    return bilibiliTargets(await this.workflow.list());
  }
  async snapshot() {
    const [{ value, revision }, targets] = await Promise.all([this.store.read(), this.targets()]);
    return { ...value, revision, targets };
  }
  async panel() {
    const [{ value, revision }, jobs] = await Promise.all([this.store.read(), this.workflow.list()]);
    const targets = bilibiliTargets(jobs);
    const statuses = new Map(jobs.map(job => [job.id, job.status]));
    const saved = new Map(value.records.map(row => [row.target.jobId, row]));
    const byWork = new Map(value.records.map(row => [row.target.bvid, row.target.jobId]));
    const entries = targets.map(target => {
      const { jobId, title, url, bvid } = target;
      const row = saved.get(jobId);
      saved.delete(jobId);
      const info = { jobId, title, url, bvid, accountName: target.account.name, submission: statuses.get(jobId) };
      if (byWork.has(bvid) && byWork.get(bvid) !== jobId) return { ...info, issue: '作品编号已关联其他投稿，请先核对原回执。' };
      if (!row) return info;
      try { checkBilibiliTarget(row.target, target); }
      catch (error) { return { ...info, issue: error.message }; }
      const { observedAt, reviewState, metrics } = row.observation;
      return { ...info, observedAt, reviewState, metrics, pending: row.projectedSequence < row.sequence,
        ...(row.projectionError ? { projectionError: row.projectionError } : {}) };
    });
    return { revision, entries, detachedCount: saved.size };
  }
  async syncSaved(jobId, revision) {
    if (typeof revision !== 'string' || !revision) throw Object.assign(failure('请先刷新回采状态。'), { status: 428 });
    if (typeof jobId !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(jobId)) throw failure('请指定要同步的投稿编号。');
    const saved = await this.store.read();
    if (revision !== saved.revision) throw Object.assign(failure('B 站回采记录已变化，请刷新后再同步。'), { status: 409 });
    const record = saved.value.records.find(row => row.target.jobId === jobId);
    if (!record) throw failure('没有找到这条投稿的本地回采记录。');
    await this.project(record);
  }
  async command(args, { signal, timeout = 30000 } = {}) {
    checkCancelled(signal);
    if (!['browsers', 'session', 'status', 'cooperate', 'navigate', 'evaluate'].includes(args[0])) throw failure('B 站回采只执行已定义的只读步骤。');
    let result;
    try { result = await this.run(args, { signal, timeout }); }
    catch (error) { if (error.code === 'cancelled') throw error; throw failure(`BrowserSkill ${args[0]} 无法执行，请检查客户端安装、现有守护进程和浏览器连接。`); }
    if (!result.ok) checkCancelled(signal);
    const parsed = parseBskJson(result.stdout);
    if (!result.ok || !parsed || parsed.ok === false || parsed.error || parsed.success === false) throw failure(`BrowserSkill ${args[0]} 未完成，请检查浏览器连接和站点权限。`);
    return parsed;
  }
  async withWindow(context, batch) {
    const browsers = await this.command(['browsers'], { signal: context.signal, timeout: BSK_TIMEOUTS.SESSION_REQUEST_MS });
    const available = browserListComplete(browsers) ? browsers.filter(b => !b.unresponsive) : [];
    const selected = context.browserId !== undefined ? available.find(b => b.instance_id === context.browserId) : available.length === 1 ? available[0] : null;
    if (!selected) throw failure('请连接并选择一个 BrowserSkill 浏览器后回采。');
    let signal = context.signal;
    checkCancelled(signal);
    const command = (args, timeout) => this.command(args, { signal, timeout });
    const cleanup = (args, timeout) => this.command(args, { timeout });
    const cooperation = new BskCooperation(command);
    let entered = false;
    try {
      return await withBskSession({ browserId: selected.instance_id, name: 'B站只读审核回采',
        windows: this.windows, command, cleanup, cooperation }, async session => {
        entered = true;
        try { return await batch({ session, cooperation, previousURL: null }); }
        finally { signal = undefined; } // Cleanup may need a fresh coordination sync after cancellation.
      });
    } catch (error) {
      if (error.code === 'cancelled' || error.code === 'requires_action') throw error;
      if (!entered || error.requiresReconcile) throw failure(error.message);
      throw error;
    }
  }
  async inspect(target, window) {
    const { session, cooperation } = window;
    const navigate = url => cooperation.action(['navigate', url, '--session', session, '--timeout', '60s'],
      BSK_TIMEOUTS.NAVIGATE_PUBLISHER_MS, current => !!window.previousURL && current === window.previousURL);
    const read = async () => {
      const args = ['evaluate', `(${readBilibiliDOM.toString()})(${JSON.stringify(target.bvid)})`, '--session', session, '--timeout', '10s'];
      const page = (await cooperation.inspect(args, BSK_TIMEOUTS.EVALUATE_MS, { readOnly: true })).value;
      if (page?.needsHuman) throw failure('B 站需要登录或验证码，请在浏览器中完成。');
      return page;
    };
    await navigate(target.url);
    const page = await read();
    if (bilibiliWorkURL(page?.url)?.bvid !== target.bvid) throw failure('页面未停留在本条 B 站作品，停止本次回采。');
    // Keep the exact URL for the next guarded navigation only. The durable
    // evidence stores canonical addresses without share or tracking queries.
    window.previousURL = page.url;
    try { return observationFromBilibiliDOM(page, target, this.clock()); }
    catch (error) {
      if (error.code !== 'requires_action' || !page.unavailable && page.videoVisible !== false) throw error;
      // Only a verified work page can lead to the fixed management view.
      await navigate(managementURL);
      const management = await read();
      let location;
      try { location = new URL(management?.url); } catch {}
      if (!location || !onManagementPage(location)) throw failure('未能确认 B 站稿件管理页，停止本次回采。');
      window.previousURL = management.url;
      return observationFromBilibiliDOM(management, target, this.clock());
    }
  }
  async project(record) { return projectBilibili(this, [record]); }
  async checkNow(jobId, context = {}) {
    checkCancelled(context.signal);
    const [targets, prior] = await Promise.all([this.targets(), this.store.read()]);
    const batch = selectBilibiliBatch(targets, prior.value.records, jobId);
    const pending = batch.map(row => row.record).filter(row => row && row.projectedSequence < row.sequence);
    checkCancelled(context.signal);
    await projectBilibili(this, pending);
    checkCancelled(context.signal);
    const captured = [];
    let interrupted;
    try {
      await this.withWindow(context, async window => {
        for (const { target, record } of batch) {
          checkCancelled(context.signal);
          await context.reportProgress?.({ phase: 'tracking', message: `正在只读核对 ${captured.length + 1}/${batch.length} · ${target.title}` });
          checkCancelled(context.signal);
          const observation = await this.inspect(target, window);
          checkCancelled(context.signal);
          const saved = await saveObservationResult(this.store, async state => {
            const current = (await this.targets()).find(t => t.jobId === target.jobId);
            checkCancelled(context.signal);
            checkBilibiliTarget(target, current);
            return saveBilibiliObservation(state, target, observation, record);
          });
          captured.push(saved.result);
        }
      });
    } catch (error) { interrupted = error; }
    // Never keep the window open waiting for a workspace lock or discard
    // observations already saved when a later page needs human attention.
    try { await projectBilibili(this, captured); }
    catch (error) { if (!interrupted) throw error; }
    if (interrupted) throw interrupted;
    const records = captured.map(({ target, observation }) => ({ jobId: target.jobId, ...observation }));
    return { summary: `完成 ${records.length} 条 B 站只读审核与可见指标回采，未执行投稿。`, records, publicationSubmitted: false };
  }
}
