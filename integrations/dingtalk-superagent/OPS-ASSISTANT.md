# 钉钉 AI 运营管家入站桥接

此模块未自动接到服务器，未进行真实钉钉联调。默认关闭，无外部回复发送器，无上传、发布、队列或恢复计划入口。回复仅作为本机预览返回；Stream 的 ACK 只是确认收到事件，不是给会话发送消息。

## 本地模拟

```js
import { createOpsAssistant } from './integrations/dingtalk-superagent/ops-assistant.mjs';
const ops = createOpsAssistant({ runtimeDir, autopilot });
const preview = await ops.simulate('运营 收稿 run-1');
// { reply, simulated: true, executed: false, delivery: 'preview-only', action, ... }
```

`simulate` 也接受官方原始 `{ headers, data }` envelope（`data` 可以是 JSON 字符串）。沿用 `normalizeRobotMessage` 校验格式，但绝不据此认定真实身份、登记事件或执行审批。只有 `autopilot.snapshot()` 会被调用；帮助命令甚至无需读取状态。不要求配置钉钉凭据。不要将模拟结果写成真实入站或发布回执。

本机 HTTP 模拟入口如需接入，只调用 `ops.simulate(body.text)`，不得暴露下面的可信 Stream 回调。

## 命令与操作范围

真实消息必须以 `运营 `、`运营：` 或 `运营:` 开头。未加此前缀的消息由宿主原有路由决定处理方式。

| 命令 | 行为 |
| --- | --- |
| 运营 状态 | 查看本机计划、最近五项任务 |
| 运营 选题 | 查看本机候选与洞察；不声称全站热榜 |
| 运营 稿件 | 查看最近三份含正文的稿件 |
| 运营 稿件 run-1 | 查看指定稿件 |
| 运营 收稿 run-1 | 仅将指定待审稿任务交给本机 `review(accept)` |
| 运营 退回 run-1 标题需要修改 | 仅将指定待审稿任务交给本机 `review(reject)`，必须写原因 |
| 运营 暂停 | 仅调用 AI 运营计划 `pause` |
| 运营 帮助 | 显示命令 |

收稿必须带精确任务 ID，不接受“同意”“最新一篇”等隐含目标。指令采用完整匹配，不执行自由文本中的指令、代码或多段复合操作。稿件不是 `review` 状态时不变更它。收稿/退回以刚读取的 `revision` 调用服务，冲突不重试。`autopilot.review(accept)` 必须保持**仅写本机待检查草稿和图文、不发布、不入实发队列**的契约。

## 开关与授权

仅在需要真实接入时，由本机配置管理明确创建：

```json
// <runtimeDir>/dingtalk-superagent/ops-assistant-config.json
{ "enabled": false, "allowLocalActions": false }
```

JSON 文件实际内容不要包含注释。`enabled: true` 允许真实入站查询；`allowLocalActions: true` 才允许真实暂停、收稿或退回。关闭本地操作开关时，这三类真实消息也只生成预览，之后开启开关不会重新执行已记录的消息。

企业、Client ID、用户/群白名单读取既有 `dingtalk-superagent/workflow.json` 的 `settings.source`；仅当该文件不存在时才读取旧 `config.json`。新配置损坏不会回退到旧授权。两者均复用 `normalizeConfig` 和 `authorizeMessage`：企业、机器人、人员必须匹配；群聊还要求群白名单和明确 @ 机器人。单聊按现有人员策略处理。

每条真实消息另要求进程已有 `DINGTALK_CLIENT_SECRET`，没有凭据时拒绝，即使该消息只查询。密钥不会出现在文件、返回值或日志中。变更类命令执行前会再次检查配置与授权。模块不会生成/安装/写入凭据或开关。

## 推荐：复用开发代理的一条 Stream

在服务器创建开发代理的地方通过已有 `streamFactory` 注入路由，无需另开 `ops.createStream()`。示例的 `runtimeDir` 和 `autopilot` 使用服务器现有实例；导入相对路径由服务器文件位置调整。

```js
import { createOpsAssistant } from './integrations/dingtalk-superagent/ops-assistant.mjs';
import { WorkflowService } from './integrations/dingtalk-superagent/workflow-service.mjs';
import { DingTalkStream } from './integrations/dingtalk-superagent/stream-client.mjs';

const ops = createOpsAssistant({ runtimeDir, autopilot });
const opsMessage = ops.createStreamHandler({
  onReplyPreview: receipt => {
    // 可交给本机预览界面。不要在此调用 stream.send 或外部消息接口。
    // receipt.reply 是纯文本；页面用 textContent，勿用 innerHTML。
  },
});
const development = new WorkflowService(runtimeDir, {
  streamFactory: options => new DingTalkStream({
    ...options,
    onMessage: (message, context) => /^运营(?:\s+|[：:]\s*|$)/.test(message.text)
      ? opsMessage(message)
      : options.onMessage(message, context),
  }),
});
await development.start();
// 不再启动另一条运营 Stream。
```

`options` 原有卡片处理器、健康回调等保持原样。运营消息即使被拒绝也不可回退到开发任务入口，以免变成代码任务。回调必须仅接入现有 `DingTalkStream` 已经校验的机器人事件，不可当作 HTTP/Webhook 接口、前端 API 或模拟函数。原始 Webhook 验签不在本模块支持范围内。

`handle(input)` 直接调用总是返回 `unverified_transport`。可信适配回调持有内部非序列化能力标记，消息体里的 `verified`、`transport`、管理员自称都无法代替它。宿主应用代码属于受信任边界，必须防止把 `createStreamHandler()` 返回的闭包暴露给未认证入口。

## 可选：独立连接

仅当该机器人尚未由开发代理或其他进程监听时使用。此方式不要与 `development.start()` 为同一机器人创建的 Stream 同时启动：

```js
const connection = ops.createStream({ onReplyPreview: receipt => { /* 本机预览 */ } });
await connection.start(); // 双方 source/ops 开关关闭时不加载 SDK、不连接
connection.health();
await connection.stop();
```

适配器只公开 `start/stop/health`，不公开 `send`。生产不得注入测试的 `loadSdk` 或假凭据。是否真正连接和业务授权仍需在具备真实配置后单独验收；本次测试只使用假 SDK 与本机临时目录。

## 去重、失败与数据

`dingtalk-superagent/ops-assistant-events.json` 是独立去重日志，不改变开发代理 Ticket 或 Outbox。键与原 Ticket 机制一致：企业 ID、机器人 ID、官方消息 ID 的 SHA256。另存规范化消息指纹，防止同一事件 ID 换正文或身份后执行。

首次处理先通过现有 `JsonStore` 跨进程锁持久化 `processing`，再调用本机操作，最终保存状态与纯文本回复预览。原始消息、Webhook、身份字段和密钥不落盘；回复中仍可能含本机稿件业务内容，应按本机私有运行数据保存。上限 5000 条，达到上限拒绝新增，不删除去重键。

重复投递只返回原结果，不执行动作，也不重复触发预览回调。进程崩溃留下的 `processing` 或不明结果 `uncertain` 不自动重做；先在工作台核对实际计划/稿件状态。不要通过删除日志、改状态或更换事件 ID 自动绕过去重。人工核实后才发新的明确指令。日志损坏保留原文件并拒绝处理。

验证：`node --test tests/ops-assistant.test.mjs`。
