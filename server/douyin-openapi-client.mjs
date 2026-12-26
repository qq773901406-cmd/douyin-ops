import { lstat } from 'node:fs/promises';
import fs from 'node:fs';
import { extname, isAbsolute } from 'node:path';

// Mobile/website OpenAPI: video.create.bind for uploads and creation,
// posting.behavior separately for video_basic_info. No CLI/browser credentials.
const BASE = 'https://open.douyin.com/api/douyin/v1/video/';
const MiB = 1024 ** 2;
const types = new Map([['.mp4', 'video/mp4'], ['.mov', 'video/quicktime'], ['.webm', 'video/webm']]);
const fail = (code, message) => Object.assign(new Error(message), { code });
const invalidReceipt = () => fail('OPENAPI_INVALID_RECEIPT', '抖音开放平台未返回可核实的回执，请核对结果，勿重复提交。');

function credentials(openId, accessToken) {
  if (typeof openId !== 'string' || !/^[!-~]{1,256}$/.test(openId) || openId === '0'
    || typeof accessToken !== 'string' || !/^[!-~]{1,4096}$/.test(accessToken) || openId.includes(accessToken)) {
    throw fail('OPENAPI_CREDENTIALS', '请检查抖音开放平台授权信息。');
  }
  return { openId, accessToken };
}

const echoesAuth = (value, auth) => value.includes(auth.accessToken) || value.includes(auth.openId);
function validId(id, auth) {
  // Upload sessions, encrypted media and item IDs are opaque. A plain
  // numeric work ID must never substitute for one of those receipts.
  return typeof id === 'string' && /^@?[A-Za-z0-9_+/-]{1,4093}={0,2}$/.test(id)
    && /[A-Za-z0-9]/.test(id) && !/^(?:\d+|null|undefined)$/i.test(id) && !echoesAuth(id, auth);
}

function workId(row, auth) {
  const id = row.video_id;
  return typeof id === 'string' && /^[1-9]\d{0,19}$/.test(id) && !echoesAuth(id, auth) ? { platformWorkId: id } : {};
}

async function readResponse(response) {
  if (response.status !== 200 || response.redirected || !response.body) {
    await response.body?.cancel();
    throw invalidReceipt();
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > 128 * 1024) throw invalidReceipt();
    chunks.push(chunk);
  }
  // Numeric work IDs exceed JS integer precision. Recover the literal on Node
  // 24 and omit it when the original digits are unavailable.
  return JSON.parse(Buffer.concat(chunks).toString('utf8'), (key, value, context) =>
    key === 'video_id' && typeof value === 'number' ? context?.source : value);
}

function videoForm(blob, extension) {
  const form = new FormData();
  form.set('video', blob, 'video' + extension);
  return form;
}

export class DouyinOpenApiClient {
  #fetch;
  constructor({ fetchImpl = globalThis.fetch } = {}) { this.#fetch = fetchImpl; }

  async #post(endpoint, auth, body = '', params = {}, guard) {
    const url = new URL(BASE + endpoint + '/');
    url.search = new URLSearchParams({ open_id: auth.openId, ...params });
    const headers = { 'access-token': auth.accessToken };
    const media = body instanceof FormData;
    if (!media) headers['content-type'] = 'application/json';
    await guard?.();
    let result;
    try {
      const response = await this.#fetch(url.href, {
        method: 'POST', headers, body, redirect: 'error', credentials: 'omit',
        signal: AbortSignal.timeout(media ? 180_000 : 30_000)
      });
      result = await readResponse(response);
    } catch {
      // Transport errors may contain headers, paths, account IDs or response
      // fragments. A broken response does not justify retrying a write.
      throw fail('OPENAPI_REQUEST_FAILED', '未取得抖音开放平台有效响应，请核对结果，勿重复提交。');
    }
    const { data, extra } = result ?? {};
    if (data?.error_code !== 0 || extra?.error_code !== 0
      || [result, data, extra].some(row => ['error_code', 'sub_error_code', 'status_code'].some(key => Object.hasOwn(row, key) && row[key] !== 0))) {
      throw invalidReceipt();
    }
    const logId = typeof extra.logid === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(extra.logid)
      && !echoesAuth(extra.logid, auth) ? extra.logid : '';
    return { data, logId };
  }

  async upload({ openId, accessToken, asset, guard } = {}) {
    const auth = credentials(openId, accessToken);
    const extension = typeof asset === 'string' && isAbsolute(asset) && !/^[\\/]{2}/.test(asset) && extname(asset).toLowerCase();
    let blob;
    try {
      if (!types.has(extension) || !(await lstat(asset)).isFile()) throw new Error();
      blob = await fs.openAsBlob(asset, { type: types.get(extension) });
    } catch {
      throw fail('OPENAPI_ASSET', '无法读取已审批的视频副本，请检查本地素材。');
    }
    if (!blob.size || blob.size > 4 * 1024 ** 3) throw fail('OPENAPI_ASSET_SIZE', '视频不能为空或超过 4 GB。');

    let receipt, uploadId;
    if (blob.size <= 50 * MiB) {
      receipt = await this.#post('upload_video', auth, videoForm(blob, extension), {}, guard);
    } else {
      const { data } = await this.#post('init_video_part_upload', auth, '', {}, guard);
      if (!validId(data.upload_id, auth)) throw invalidReceipt();
      uploadId = data.upload_id;
      const params = { upload_id: uploadId };
      // Balance parts to avoid a final fragment smaller than the 5 MiB minimum.
      const partSize = Math.ceil(blob.size / Math.ceil(blob.size / (20 * MiB)));
      for (let start = 0, number = 1; start < blob.size; start += partSize, number++) {
        const part = blob.slice(start, start + partSize, blob.type);
        await this.#post('upload_video_part', auth, videoForm(part, extension), { ...params, part_number: number }, guard);
      }
      receipt = await this.#post('complete_video_part_upload', auth, '', params, guard);
    }
    const videoId = receipt.data.video?.video_id;
    if (!validId(videoId, auth) || videoId === uploadId) throw invalidReceipt();
    return { videoId, logId: receipt.logId };
  }

  async create({ openId, accessToken, videoId, text } = {}) {
    const auth = credentials(openId, accessToken);
    if (!validId(videoId, auth) || typeof text !== 'string' || !text.trim() || [...text].length > 1000 || echoesAuth(text, auth)) {
      throw fail('OPENAPI_CREATE_INPUT', '请检查视频上传回执和投稿文案，文案总长应为 1–1000 字。');
    }
    const body = JSON.stringify({ video_id: videoId, text, private_status: 0 });
    const { data, logId } = await this.#post('create_video', auth, body);
    if (!validId(data.item_id, auth) || data.item_id === videoId) throw invalidReceipt();
    return { itemId: data.item_id, logId, ...workId(data, auth) };
  }

  async query({ openId, accessToken, itemId } = {}) {
    const auth = credentials(openId, accessToken);
    if (!validId(itemId, auth)) throw fail('OPENAPI_QUERY_INPUT', '请提供投稿回执中的作品标识。');
    const { data, logId } = await this.#post('video_basic_info', auth, JSON.stringify({ item_ids: [itemId] }));
    const row = Array.isArray(data.list) && data.list.length === 1 && data.list[0];
    if (row?.item_id !== itemId || !Number.isSafeInteger(row.video_status) || row.video_status < 0) throw invalidReceipt();
    return { itemId, videoStatus: row.video_status, logId, ...workId(row, auth) };
  }
}
