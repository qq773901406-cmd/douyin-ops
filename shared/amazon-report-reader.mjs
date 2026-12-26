// SP-API Search Terms can be larger than a single JavaScript string. Scan
// the fixed envelope and hand each bounded JSON object to the strict reader.
// String bodies, escapes and multibyte characters can span arbitrary chunks.
import { parseCheckedJson } from './amazon-assessment.mjs';

export const maxReportBytes = 8 * 1024 ** 3;
const maxRecord = 65536;
const rowsKey = 'dataByDepartmentAndSearchTerm';
const specKey = 'reportSpecification';
const invalid = () => { throw new Error('热门搜索词报告结构有误或文件未读取完整。请检查原始 JSON。'); };

function envelope(onSpec, onRow) {
  const keys = new Set();
  let state = 'root', key, token = '', prefix = '', inString, escaped, depth;
  function accept(raw) {
    if (token === 'key') {
      try { key = JSON.parse(raw); } catch { invalid(); }
      if (keys.has(key)) throw new Error('报告顶层存在重复字段。');
      if (key !== rowsKey && key !== specKey) throw new Error('请选择热门搜索词报告，需包含 dataByDepartmentAndSearchTerm。');
      keys.add(key);
      state = 'colon';
    } else {
      const data = parseCheckedJson(raw, { providerRatios: true });
      if (token === 'spec') { onSpec(data); state = 'afterProperty'; }
      else { onRow(data); state = 'afterRow'; }
    }
    prefix = token = '';
  }

  function feed(text) {
    let start = 0;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (token) {
        if (prefix.length + i - start >= maxRecord) throw new Error('单条报告记录过长。');
        if (inString) {
          if (escaped) escaped = false;
          else if (c === '\\') escaped = true;
          else if (c === '"') inString = false;
        } else if (c === '"') inString = true;
        else if (c === '{' || c === '[') {
          if (++depth > 24) throw new Error('报告记录嵌套过深。');
        } else if (c === '}' || c === ']') depth--;
        if (!inString && !depth) accept(prefix + text.slice(start, i + 1));
        continue;
      }
      if (c === ' ' || c === '\n' || c === '\r' || c === '\t') continue;
      if (state === 'root' && c === '{') state = 'key';
      else if (state === 'key' && c === '"') {
        token = 'key'; start = i; inString = true; escaped = false; depth = 0;
      } else if (state === 'colon' && c === ':') state = key === rowsKey ? 'rows' : 'spec';
      else if (state === 'rows' && c === '[') state = 'firstRow';
      else if (['firstRow', 'row', 'spec'].includes(state) && c === '{') {
        token = state === 'spec' ? 'spec' : 'row';
        start = i; inString = false; escaped = false; depth = 1;
      } else if ((state === 'firstRow' || state === 'afterRow') && c === ']') state = 'afterProperty';
      else if (state === 'afterRow' && c === ',') state = 'row';
      else if (state === 'afterProperty' && c === ',') state = 'key';
      else if (state === 'afterProperty' && c === '}') state = 'end';
      else invalid();
    }
    if (token) prefix += text.slice(start);
  }
  return { feed, finish() {
    if (token || state !== 'end' || keys.size !== 2) invalid();
  } };
}

function decode(decoder, bytes) {
  try { return bytes ? decoder.decode(bytes, { stream: true }) : decoder.decode(); }
  catch { throw new Error('请提供 UTF-8 编码的完整热门搜索词报告。'); }
}

export async function readReportObjects(open, onSpec, onRow, { signal, gzip = false, onProgress } = {}) {
  if (typeof open !== 'function') throw new Error('需要可以重新读取的本地文件。');
  if (gzip && typeof DecompressionStream !== 'function') throw new Error('当前环境不支持 GZIP，请先将文件解压为 JSON。');
  const abort = () => { if (signal?.aborted) throw new Error('已取消读取。'); };
  abort();
  const scanner = envelope(onSpec, onRow);
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0, next = 0;
  const input = await open();
  const source = gzip ? input.pipeThrough(new DecompressionStream('gzip')) : input;
  const reader = source.getReader();
  let ended = false;
  const stop = () => { reader.cancel().catch(() => {}); };
  signal?.addEventListener('abort', stop, { once: true });
  try {
    while (true) {
      abort();
      let part;
      try { part = await reader.read(); }
      catch {
        abort();
        throw new Error(gzip ? '无法读取 GZIP，请核对文件格式与完整性。' : '报告读取失败，文件可能已移动或更改。');
      }
      abort();
      if (part.done) { ended = true; break; }
      bytes += part.value.byteLength;
      if (bytes > maxReportBytes) throw new Error('解压后的热门搜索词报告超过 8 GiB。');
      scanner.feed(decode(decoder, part.value));
      if (onProgress && bytes >= next) {
        await onProgress(bytes);
        next = bytes + 1024 * 1024;
      }
    }
    scanner.feed(decode(decoder));
    scanner.finish();
    return bytes;
  } finally {
    signal?.removeEventListener('abort', stop);
    if (!ended) await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
