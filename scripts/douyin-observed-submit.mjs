import { parseArgs } from 'node:util';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { AutomationService } from '../server/automation-service.mjs';

const help = `同一抖音草稿观察续交的本地记账（不会操作浏览器或调用发布器）

node scripts/douyin-observed-submit.mjs show --id <原队列ID>
node scripts/douyin-observed-submit.mjs begin --id <原队列ID> --input <最终表单核对JSON>
node scripts/douyin-observed-submit.mjs finish --id <原队列ID> --input <同intentId的结果JSON>

可选 --revision <刚读取的队列revision>；--data-dir <runtime完整路径>。
begin 输入：reviewed、draftVideoConfirmed、noSubmissionObserved、publicVisible、immediateVisible 均为 true；accountId、browserId、expectedSha256、title、caption、contentDeclaration 与原审批一致；authorization、note、evidenceJson 指向本条实际观察。
仅在原草稿视频预览和完整表单均已实际核实后、最终单次点击之前 begin。新意图的 actor 为 agent-browser；不能用 flags 代替真实检查。
finish 输入：intentId、status（submitted/published/uncertain）、note、evidenceJson；published 还需要本条实际 https://www.douyin.com/video/数字编号 链接 url。
evidenceJson 是实际 BrowserSkill observe 或 cooperate.observation JSON，含 observation_id 和本条标题的完整可见 DOM。结构检查不认证平台真实性，副本会标明 browser-observation-json 而非截图。
CLI 不调用 start、tick、connect 或 publisher，不启用调度，不重传、不重新审批。已有意图不能再次 begin；响应不明只 show 核实。`;

try {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { id: { type: 'string' }, input: { type: 'string' }, revision: { type: 'string' }, 'data-dir': { type: 'string' }, help: { type: 'boolean' } } });
  if (values.help) console.log(help);
  else {
    const action = positionals[0] || 'show';
    if (positionals.length > 1 || !['show', 'begin', 'finish'].includes(action) || !/^[a-f0-9-]{36}$/.test(values.id || '')) throw new Error('需要有效的 show/begin/finish 和原 --id；使用 --help 查看参数。');
    const root = fileURLToPath(new URL('../', import.meta.url));
    const runtime = resolve(values['data-dir'] || process.env.DOUFENG_DATA_DIR || resolve(root, 'runtime'));
    const service = new AutomationService(runtime); // Never start this instance.
    let current = await service.store.read();
    if (!current.value.items.some(item => item.id === values.id)) throw new Error('未找到原队列条目。');
    if (action !== 'show') {
      if (!values.input) throw new Error('需要 --input <完整核对或回执JSON>。');
      const input = JSON.parse((await readFile(resolve(values.input), 'utf8')).replace(/^\uFEFF/, ''));
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('输入必须是 JSON 对象。');
      const method = action === 'begin' ? 'beginObservedSubmit' : 'finishObservedSubmit';
      await service[method](values.id, input, values.revision || current.revision);
      current = await service.store.read();
    }
    console.log(JSON.stringify({ ok: true, action, revision: current.revision, publisherEnabled: current.value.config.enabled, result: current.value.items.find(item => item.id === values.id), browserActionsPerformed: false }, null, 2));
  }
} catch (problem) {
  console.error(JSON.stringify({ ok: false, message: problem.message, retryAllowed: false, instruction: '不要重传、重审批或重按发布；先用 show 查看原条目是否已有意图或回执。' }, null, 2));
  process.exitCode = 1;
}
