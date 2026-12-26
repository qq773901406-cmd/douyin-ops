import { openApiText } from '../shared/automation-model.mjs';

const hold = message => Object.assign(new Error(message), { status: 409 });
const mismatch = () => hold('OpenAPI 授权失效或与审批账号不符，请核对本机授权后重新绑定。');

// The scheduler owns the lease and durable transitions. Neither API call may
// be repeated or redirected to the browser on an ambiguous response.
export class DouyinOpenApiPublisher {
  constructor({ auth, client }) { this.auth = auth; this.client = client; }

  async status() {
    const { ready, accountKey, accountId, expiresAt, refreshExpiresAt, message, needsRefresh, canQuery } = await this.auth.status();
    return { ready, accountKey, accountId, expiresAt, refreshExpiresAt, message, needsRefresh, canQuery };
  }

  async check(accountId, accountKey) {
    const current = await this.status();
    if (!current.ready || !accountId || !accountKey || current.accountId !== accountId || current.accountKey !== accountKey) throw mismatch();
  }

  async publish(item, { guard, beforeUpload, uploaded, beforeSubmit }) {
    const a = item.approval;
    if (a.publishChannel !== 'openapi' || a.fromWorkbench !== true || a.privateStatus !== 0 ||
      a.text !== openApiText(item)) throw hold('OpenAPI 作品或审批内容已变化。');
    const credentials = async () => {
      const identity = await this.auth.credentials(a.accountKey).catch(() => { throw mismatch(); });
      if (!identity?.openId || !identity.accessToken || identity.accountId !== a.accountId || identity.accountKey !== a.accountKey) throw mismatch();
      return { openId: identity.openId, accessToken: identity.accessToken };
    };
    await guard();
    const first = await credentials();
    await beforeUpload();
    const media = await this.client.upload({ ...first, asset: a.asset, guard });
    if (!media?.videoId) throw hold('上传回执缺少媒体标识，已停止投稿，请核实。');
    await uploaded({ videoId: media.videoId, logId: media.logId || '' });
    await guard();
    const next = await credentials();
    if (next.openId !== first.openId) throw mismatch();
    await beforeSubmit();
    const result = await this.client.create({ ...next, videoId: media.videoId, text: a.text });
    if (!result?.itemId || result.itemId === media.videoId) throw hold('投稿缺少独立的作品回执，请核实。');
    return {
      message: '抖音 OpenAPI 已接受投稿，等待平台审核。',
      evidence: { kind: 'douyin-openapi', itemId: result.itemId, logId: result.logId || '',
        platformWorkId: result.platformWorkId || '', checkedAt: new Date().toISOString() }
    };
  }
}
