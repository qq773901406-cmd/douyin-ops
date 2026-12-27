import { queueTitle } from '../shared/automation-model.mjs';
import { videoFileName } from '../shared/local-video.mjs';

// A microsecond timestamp rounded down at a cut can decode the preceding
// picture. Nudge the player only, never the edit, the clock or saved notes.
export function decoderTime(seconds,limit) {
  if (!(seconds>0 && limit>seconds)) return seconds;
  return seconds+Math.min(.000004,(limit-seconds)/2);
}

// Read-only proof. Neither the review state nor the user's reference files
// are sent. Only the same-origin media service can confirm an uploaded file.
export async function verifyLocalVideo(file,url,signal) {
  const res=await fetch(url,{ method:'HEAD',signal,cache:'no-store',headers:{
    'X-Doufeng-Video-Sha256':file.sha256,'X-Doufeng-Video-Size':String(file.size)
  }});
  if (res.status === 409) throw new Error('视频与导入时不同，请重新选择。');
  if (!res.ok || res.headers.get('x-doufeng-video-verified') !== '1' ||
      Number(res.headers.get('content-length')) !== file.size)
    throw new Error('无法核对视频，请检查文件位置。');
}

export function fileIssue(file) {
  if (!videoFileName(file?.name))
    return '请选择 MP4、MOV 或 WebM 文件';
  if (!Number.isSafeInteger(file.size) || file.size <= 0) return '文件为空，请等导出完成';
  if (file.size > 4 * 1024 ** 3) return '文件超过 4 GB';
  return '';
}

export function videoTitle(name) {
  const title = String(name || '').replace(/\.(mp4|mov|webm)$/i, '').trim();
  return queueTitle(title);
}

export function postLocalVideo(file, endpoint, headers, signal, progress) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(new Error('已取消')); return; }
    const xhr = new XMLHttpRequest();
    xhr.open('POST', endpoint + '?name=' + encodeURIComponent(file.name));
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    for (const [key, value] of Object.entries(headers)) xhr.setRequestHeader(key, value);
    xhr.timeout = 30 * 60 * 1000;
    xhr.responseType = 'json';
    const cancel = () => xhr.abort();
    const fail = () => reject(new Error('本机连接中断'));
    signal.addEventListener('abort', cancel, { once: true });
    xhr.onloadend = () => signal.removeEventListener('abort', cancel);
    xhr.upload.onprogress = event => progress(event.loaded);
    xhr.onerror = xhr.ontimeout = xhr.onabort = fail;
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300 && xhr.response?.ok) resolve(xhr.response);
      else reject(Object.assign(new Error(xhr.response?.message || '本机未确认导入'), { status: xhr.status }));
    };
    try { xhr.send(file); }
    catch (error) { signal.removeEventListener('abort', cancel); reject(error); }
  });
}

// Keep an upload in the local media library independent from queue imports.
export async function uploadLocalVideo(file, signal, progress, { finishedVideo = false, motionSource = false } = {}) {
  const issue = fileIssue(file);
  if (issue) throw new Error(issue);
  const result = await postLocalVideo(file, '/api/uploads', {
    ...(motionSource && finishedVideo ? { 'X-Doufeng-Motion-Source':'1' } : finishedVideo ? {'X-Doufeng-Clip-Timing':'1'} : {}),
    'X-Doufeng-Video': '1', ...(finishedVideo ? { 'X-Doufeng-Finished':'1' } : {})
  }, signal, progress);
  if (typeof result.path !== 'string' || !result.path || result.size !== file.size ||
      !/^[a-f0-9]{64}$/.test(result.sha256 || '')) throw new Error('本机未返回完整的视频保存结果，请核对素材。');
  return { ...result, fileName:file.name };
}
