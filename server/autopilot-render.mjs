import { spawn } from 'node:child_process';
import { mkdir, lstat, realpath, writeFile, readFile, open } from 'node:fs/promises';
import { resolve, join, parse, relative, isAbsolute, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { resolveMediaPython } from '../lib/python-runtime.mjs';

const projectRoot = fileURLToPath(new URL('../', import.meta.url));
const script = fileURLToPath(new URL('../scripts/autopilot_render.py', import.meta.url));
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const fail = (message, status = 400, code = 'RENDER_INVALID_INPUT') => Object.assign(new Error(message), { status, code });
const aborted = () => fail('渲染已停止，未完成的文件不可用于发布。', 409, 'RENDER_ABORTED');

function text(value, name, maximum, required = true) {
  if (typeof value !== 'string' || [...value].length > maximum || (required && !value.trim()) || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)) throw fail(`${name}内容或长度不符合渲染要求。`);
  return value.trim();
}

function configFor({ content, topic, day, format }) {
  if (!['post', 'both'].includes(format)) throw fail('请选择图文或图文加视频。');
  if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isFinite(Date.parse(day)) || new Date(day).toISOString().slice(0, 10) !== day) throw fail('日期需要是有效的 YYYY-MM-DD。');
  if (!content || typeof content !== 'object' || Array.isArray(content)) throw fail('缺少已审核的创作内容。');
  const title = text(content.title, '标题', 20);
  if (/[\r\n\t]/.test(title)) throw fail('标题不能包含换行或制表符。');
  if (!Array.isArray(content.beats) || content.beats.length !== 3) throw fail('需要三个简短内容要点。');
  if (!Array.isArray(content.tags) || content.tags.length > 8) throw fail('标签最多八个。');
  if (!['model', 'rules', 'edited'].includes(content.method)) throw fail('内容生成方式无效。');
  let series;
  if (content.series !== undefined) {
    const item = content.series;
    if (!item || typeof item !== 'object' || Array.isArray(item) || !Number.isSafeInteger(item.episode) || item.episode < 1 || item.episode > 999999 || !['A', 'B'].includes(item.variant)) throw fail('连载期号或版本不正确。');
    // Experiment labels and the internal prompt never enter the artwork.
    series = { name: text(item.name, '系列名称', 96), episode: item.episode, nextTitle: text(item.nextTitle, '下期标题', 200) };
  }
  if (!topic || typeof topic !== 'object' || Array.isArray(topic)) throw fail('缺少选题信息。');
  const normalizedTopic = {
    id: text(topic.id, '选题编号', 160), title: text(topic.title, '选题标题', 200),
    source: text(topic.source || '', '选题来源', 120, false), url: text(topic.url || '', '来源链接', 2000, false),
    reason: text(topic.reason || '', '选题理由', 500, false), angle: text(topic.angle || '', '创作角度', 500, false),
  };
  // Sources are attribution text only. Rendering never fetches this URL.
  if (normalizedTopic.url) {
    let parsed; try { parsed = new URL(normalizedTopic.url); } catch { throw fail('选题来源链接格式不正确。'); }
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) throw fail('选题来源只接受无账号信息的网页链接。');
  }
  return { day, format, topic: normalizedTopic, content: {
    ...(series ? { series } : {}), title, caption: text(content.caption, '正文', 1000), hook: text(content.hook, '开场', 96),
    beats: content.beats.map(beat => text(beat, '内容要点', 32)), cta: text(content.cta, '结语', 96),
    tags: content.tags.map(tag => text(tag, '标签', 32)), method: content.method,
    model: text(content.model || '', '模型名称', 120, false), notice: text(content.notice || '', '内容声明', 160, false),
  } };
}

async function safeDirectory(directory, create = false) {
  const absolute = resolve(directory), root = parse(absolute).root;
  let current = root;
  for (const part of relative(root, absolute).split(sep).filter(Boolean)) {
    current = join(current, part);
    if (create) { try { await mkdir(current); } catch (error) { if (error.code !== 'EEXIST') throw error; } }
    const info = await lstat(current);
    if (!info.isDirectory() || info.isSymbolicLink()) throw fail('渲染目录不能使用链接或非目录文件。', 400, 'RENDER_UNSAFE_PATH');
    const actual = await realpath(current);
    if (resolve(actual).toLowerCase() !== resolve(current).toLowerCase()) throw fail('渲染目录的实际位置不一致。', 400, 'RENDER_UNSAFE_PATH');
  }
  return absolute;
}

function runPython(args, { signal, timeoutMs = 240000, cancellationPath } = {}) {
  if (signal?.aborted) return Promise.reject(aborted());
  return new Promise((resolveResult, reject) => {
    let stdout = '', stderr = '', stopError, killCompletion = Promise.resolve(), forceTimer, exited = false;
    const child = spawn(resolveMediaPython({ projectRoot }), [script, ...args], {
      cwd: projectRoot, shell: false, windowsHide: true, detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, PYTHONUTF8: '1', PYTHONDONTWRITEBYTECODE: '1' },
    });
    const forceKill = () => {
      if (child.pid && !exited) {
        if (process.platform === 'win32') {
          // Python may close before taskkill has finished its FFmpeg descendant.
          // Do not resolve cancellation while the encoder still holds media files.
          killCompletion = new Promise(done => {
            const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { shell: false, windowsHide: true, stdio: 'ignore' });
            killer.once('close', done);
            killer.once('error', () => { child.kill(); done(); });
          });
        } else { try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); } }
      }
    };
    const stop = error => {
      if (stopError) return; stopError = error;
      if (cancellationPath) {
        // The renderer closes and waits for its encoder before exiting. A short,
        // bounded fallback still terminates the whole tree if it stops responding.
        writeFile(cancellationPath, 'cancel\n', { flag: 'wx', mode: 0o600 }).catch(() => forceKill());
        forceTimer = setTimeout(forceKill, 2000);
      } else forceKill();
    };
    const onAbort = () => stop(aborted());
    const timer = setTimeout(() => stop(fail('本地渲染超时，未完成文件不可用于发布。', 504, 'RENDER_TIMEOUT')), timeoutMs);
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
    const cleanup = () => { clearTimeout(timer); clearTimeout(forceTimer); signal?.removeEventListener('abort', onAbort); };
    child.stdout.on('data', chunk => { stdout += chunk.toString('utf8'); if (stdout.length > 128 * 1024) stop(fail('渲染器输出超出限制。', 500, 'RENDER_OUTPUT_LIMIT')); });
    child.stderr.on('data', chunk => { stderr = (stderr + chunk.toString('utf8')).slice(-8192); });
    child.on('error', error => { cleanup(); reject(stopError || fail(error.code === 'ENOENT' ? '没有找到本地 Python，请配置 DOUFENG_PYTHON。' : '本地渲染器无法启动。', 503, 'RENDER_UNAVAILABLE')); });
    child.on('close', async code => {
      exited = true;
      cleanup();
      await killCompletion;
      if (stopError) { reject(stopError); return; }
      let result; try { result = JSON.parse(stdout.trim()); } catch { /* Never return raw interpreter output or local paths. */ }
      if (code !== 0 || !result || result.ok === false) {
        const message = /No module named ['"]PIL/.test(stderr) ? '当前 Python 缺少 Pillow 图片处理库。'
          : result?.error === 'font' ? '未找到中文字体，请配置 DOUFENG_FONT。'
            : result?.error === 'ffmpeg' ? '未找到可用的本地 FFmpeg 视频编码器。'
              : result?.error === 'layout' ? '文字无法完整排入版面，请缩短开场、结语或声明。'
                : '本地素材渲染或解码验收失败，未生成可交付结果。';
        reject(fail(message, 503, 'RENDER_FAILED')); return;
      }
      resolveResult(result);
    });
  });
}

export async function inspectRenderer({ runtimeDir } = {}) {
  if (runtimeDir !== undefined && (typeof runtimeDir !== 'string' || !isAbsolute(runtimeDir))) return { poster: false, video: false, message: '渲染数据目录需要是绝对路径。' };
  try {
    const result = await runPython(['--check'], { timeoutMs: 20000 });
    return { poster: result.poster === true, video: result.video === true, message: result.poster ? (result.video ? '中文字体、Pillow 和本地 H.264 编码器可用。' : '可生成中文海报；本地 H.264 编码器暂不可用。') : '中文字体或 Pillow 不可用。' };
  } catch (error) { return { poster: false, video: false, message: error.message }; }
}

async function verifyOutput(path, type) {
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.size <= 32 || info.size > 100 * 1024 * 1024) throw fail('渲染文件没有通过完整性检查。', 500, 'RENDER_INVALID_OUTPUT');
  const fd = await open(path, 'r'); const header = Buffer.alloc(32);
  try { await fd.read(header, 0, header.length, 0); } finally { await fd.close(); }
  if (type === 'png' && (!header.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) || header.readUInt32BE(16) !== 1080 || header.readUInt32BE(20) !== 1440)) throw fail('海报尺寸或格式未通过验收。', 500, 'RENDER_INVALID_OUTPUT');
  if (type === 'mp4' && header.toString('ascii', 4, 8) !== 'ftyp') throw fail('视频格式未通过验收。', 500, 'RENDER_INVALID_OUTPUT');
  return { bytes: info.size, sha256: createHash('sha256').update(await readFile(path)).digest('hex') };
}

/** Creates only local media. Does not upload, enqueue, or publish anything. */
export async function renderEdition({ runtimeDir, runId, content, topic, day, format = 'post', signal } = {}) {
  if (signal?.aborted) throw aborted();
  if (typeof runtimeDir !== 'string' || !isAbsolute(runtimeDir)) throw fail('渲染数据目录需要是绝对路径。');
  if (typeof runId !== 'string' || !uuid.test(runId)) throw fail('每次渲染必须使用标准 UUID。');
  const config = configFor({ content, topic, day, format });
  const root = await safeDirectory(runtimeDir, true), media = await safeDirectory(join(root, 'autopilot', 'media'), true);
  if (signal?.aborted) throw aborted();
  const directory = join(media, runId);
  try { await mkdir(directory); } catch (error) { if (error.code === 'EEXIST') throw fail('该次渲染已有记录，请使用新的运行编号。', 409, 'RENDER_ALREADY_EXISTS'); throw error; }
  await safeDirectory(directory);
  const configPath = join(directory, 'render-input.json'); await writeFile(configPath, JSON.stringify(config), { flag: 'wx', mode: 0o600 });
  const cancellationPath = join(directory, 'cancel.request');
  const rendered = await runPython(['--config', configPath, '--out', directory, '--cancel-file', cancellationPath], { signal, cancellationPath });
  if (signal?.aborted) throw aborted();
  await safeDirectory(directory);
  const posterPath = join(directory, 'poster.png'), videoPath = format === 'both' ? join(directory, 'video.mp4') : '';
  const poster = await verifyOutput(posterPath, 'png'), video = videoPath ? await verifyOutput(videoPath, 'mp4') : null;
  if (rendered.poster !== true || (videoPath && (rendered.video !== true || rendered.durationSeconds !== 15 || rendered.videoWidth !== 720 || rendered.videoHeight !== 1280))) throw fail('渲染器没有提供完整的媒体验收结果。', 500, 'RENDER_INVALID_OUTPUT');
  const receipt = { version: 1, runId, day, format, renderedAt: new Date().toISOString(), poster: { ...poster, width: 1080, height: 1440 }, video: video ? { ...video, width: 720, height: 1280, durationSeconds: 15, silent: true } : null, theme: rendered.theme, illustration: rendered.illustration, aiGenerated: true, sourceVerified: false };
  await writeFile(join(directory, 'render-receipt.json'), JSON.stringify(receipt, null, 2), { flag: 'wx', mode: 0o600 });
  return { posterPath, videoPath, ...receipt };
}
