# 钉钉任务互动卡片

为工作台使用的企业内部应用发布一份互动卡片模板后，机器人可以把任务交给原发起人批准。按下“批准执行”将符合当前授权的任务加入 Worker 队列。任务卡片会显示本次授权范围以及是否允许提交草稿 PR。

## 配置模板

1. 在[钉钉卡片平台](https://open-dev.dingtalk.com/fe/card)选择机器人的企业内部应用，新建高级互动卡片模板。发布模板的应用、Stream 连接和投放时的应用凭据须一致。
2. 在设计器右上角选择“更多 → 导入”，选择这个目录中的 [task-card-template.json](./task-card-template.json)。文件包含编辑器组件树、普通文本字段、四个按钮、变量声明和预览数据。导入方式参考[钉钉官方示例](https://github.com/open-dingtalk/dingtalk-card-examples#项目介绍)。
3. 使用模拟数据预览。将四个显示变量分别切换为字符串 `"true"` 和 `"false"`，核对下表中的按钮；“查看 PR”使用当前卡片的 `prUrl`。保存预览后回到模板编辑页面。若自行修改按钮，保留对应的回传动作 ID 或固定回传参数 `action`。
4. 发布模板，复制模板 ID。在开放平台给应用开通卡片实例写入权限，并发布应用版本。模板或权限变更后，核对新版本生效状态。[创建并投放卡片](https://open.dingtalk.com/document/orgapp/create-and-deliver-cards)
5. 在工作台的 AI 开发代理设置中配置企业、机器人、人员及群白名单，启用 Stream，启用互动卡片并填写模板 ID。凭据来自接入服务的 `DINGTALK_CLIENT_SECRET` 环境变量。同一应用只运行一个 Stream 消费者。[官方回调排查说明](https://github.com/open-dingtalk/dingtalk-card-examples#注意事项)

| 模板字符串变量 | 用途 |
| --- | --- |
| `title`、`ticketId`、`status` | 任务标题、任务编号和状态 |
| `scope`、`text` | 原始授权范围、最近一条输入 |
| `approvalScope` | “批准执行”可见时显示，说明执行及交付权限 |
| `showApprove`、`showStop`、`showSupplement`、`showViewPr` | 值为字符串 `"true"` 时显示对应按钮，其他值隐藏 |
| `prUrl` | 已校验的目标仓库 PR 地址，供“查看 PR”使用 |
| `feedback` | 可选的用户私有文本变量，显示本次点击的处理回执 |

| 按钮 | 显示条件 | 按钮行为 |
| --- | --- | --- |
| 批准执行 | `showApprove == "true"` | 回传 `approve`。Worker 健康检查通过后才可排队。若离线，操作者收到私有提示，待恢复后需要重新点击批准 |
| 停止 | `showStop == "true"` | 回传 `stop`。撤销任务授权并请求停止正在运行的派工 |
| 补充信息 | `showSupplement == "true"` | 回传 `supplement`。机器人在原会话发出带任务编号的回复指引；用户直接回复，群内需 @机器人 |
| 查看 PR | `showViewPr == "true"` | 选择打开链接，绑定 `prUrl`。如采用回传行为，动作名为 `view_pr`，机器人会发送已保存的 PR 地址 |

## 投放和回调

服务向 `POST /v1.0/card/instances/createAndDeliver` 发送已发布的 `cardTemplateId`、随机 `outTrackId`、`callbackType: "STREAM"`、`userIdType: 1` 和 `cardData.cardParamMap`。群场域使用 `dtv1.card//IM_GROUP.{conversationId}`，单聊使用 `dtv1.card//IM_ROBOT.{senderStaffId}`。服务设置 `supportForward: false`。响应中的全局 `success`、返回的实例 ID、目标场域和目标投递结果共同决定是否送达。[官方卡片投放示例](https://github.com/open-dingtalk/dingtalk-stream-sdk-python/blob/main/dingtalk_stream/card_replier.py) · [官方响应类型](https://pkg.go.dev/github.com/alibabacloud-go/dingtalk/card_1_0#CreateAndDeliverResponseBody)

SDK 订阅 `/v1.0/card/instances/callback`。外层 Stream 的 `headers.messageId` 用于投递去重，`data` 和它的 `content` 分别是序列化 JSON。以下是解码后的一个按钮动作示意。[官方回调数据结构](https://github.com/open-dingtalk/dingtalk-stream-sdk-go/blob/main/card/model.go) · [官方 ACK 处理](https://github.com/open-dingtalk/dingtalk-stream-sdk-go/blob/main/card/handler.go)

```json
{
  "actionIds": ["approve"],
  "params": {}
}
```

这段对象位于 `data.content.cardPrivateData`。回调中的 `userId`、`corpId`、`outTrackId` 来自应用 Stream 消息，机器人身份来自当前连接。服务基于已投放实例查找任务，检查原发起人、原会话、当前白名单、任务版本和允许的动作。模板参数仅提供动作名称；任何附加的任务编号、操作者、地址或授权范围均会丢弃。补充正文由正常的单聊或群聊消息接收。

## 验收

在项目根目录运行 `node --test tests/superagent-card-transport.test.mjs` 验证导出容器、模板变量与发送端的一致性、四个按钮的绑定、分项投递结果及 ACK 时机。本地验证覆盖文件结构和服务协议。平台导入、客户端排版与真实点击仍需在所属企业的应用和测试会话中验收。

1. 在允许的会话发送一条开发请求。核对卡片的任务编号、标题和授权范围与工作台一致。
2. 用原发起人点击“补充信息”，按提示回复，检查新增输入进入同一任务。用旧卡片批准时，应提示使用最新卡片。
3. 在手动执行模式用一个测试任务核对“批准执行”的范围，点击后查看派工记录。测试完成并生成 PR 后，核对“查看 PR”指向当前仓库的该条草稿 PR。
4. 在独立测试任务上点击“停止”，检查工作台记录和远端 Worker 的停止回执。网络中断造成投递结果未知时，先核对原会话，再在工作台调和投递状态。
