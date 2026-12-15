import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, stat, rm, symlink } from 'node:fs/promises';
import { resolve, join, relative, isAbsolute } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { renderEdition, inspectRenderer } from '../server/autopilot-render.mjs';
import { resolveMediaPython } from '../lib/python-runtime.mjs';

const execute = promisify(execFile);
const content = { title: '和猫一起慢下来', caption: '把普通的一天，过成值得收藏的小片段。\n这是生活灵感，不是专业建议。', hook: '今天，试着把注意力放回身边。', beats: ['给窗边留一个安静的位置', '把手机放下，观察一次小表情', '记住这段不用赶路的时光'], cta: '你想把今天的哪一刻留下来？', tags: ['生活灵感', '猫咪日常'], method: 'rules', model: '', notice: 'AI 辅助创作，仅分享生活灵感；涉及事实请核验来源。' };
const topic = { id: 'offline-cat', title: '猫咪与慢生活', source: '本地创意选题', url: '', score: 0, reason: '原创练习', angle: '日常观察' };
async function fixture(t) {
  const scratch = resolve('.codex_tmp'); await mkdir(scratch, { recursive: true });
  const directory = await mkdtemp(join(scratch, 'autopilot-render-test-'));
  t.after(async () => { const part = relative(scratch, directory); assert.ok(part && !part.startsWith('..') && !isAbsolute(part)); await rm(directory, { recursive: true, force: true }); });
  return { directory, runtimeDir: join(directory, 'runtime'), runId: randomUUID(), content, topic, day: '2026-12-15', format: 'post' };
}

test('renderer inspection reports separate real poster and video capabilities without creating state', async t => {
  const input = await fixture(t), status = await inspectRenderer(input);
  assert.equal(typeof status.poster, 'boolean'); assert.equal(typeof status.video, 'boolean'); assert.equal(typeof status.message, 'string');
  assert.ok(status.message); await assert.rejects(stat(input.runtimeDir), { code: 'ENOENT' });
  assert.deepEqual(await inspectRenderer({ runtimeDir: '../outside' }), { poster: false, video: false, message: '渲染数据目录需要是绝对路径。' });
});

test('invalid render requests and pre-cancelled jobs never create media', async t => {
  const input = await fixture(t);
  for (const change of [
    { runId: '../outside' }, { runId: '12345' }, { runtimeDir: 'runtime' }, { day: '2026-02-30' }, { format: 'video' },
    { content: { ...content, title: '字'.repeat(21) } }, { content: { ...content, title: '两行\n标题' } },
    { content: { ...content, beats: ['只有一句'] } }, { content: { ...content, beats: ['太长'.repeat(17), '二', '三'] } },
    { content: { ...content, caption: '字'.repeat(1001) } }, { content: { ...content, method: 'unknown' } },
    { topic: { ...topic, url: 'file:///secret' } }, { topic: { ...topic, url: 'https://username:password@example.com/' } },
  ]) await assert.rejects(renderEdition({ ...input, ...change }), { status: 400 });
  const controller = new AbortController(); controller.abort();
  await assert.rejects(renderEdition({ ...input, signal: controller.signal }), { code: 'RENDER_ABORTED' });
  await assert.rejects(stat(input.runtimeDir), { code: 'ENOENT' });
});

test('offline poster has verified dimensions, provenance and immutable per-run output', async t => {
  const input = await fixture(t), environment = await inspectRenderer(input);
  if (!environment.poster) { t.skip(environment.message); return; }
  const result = await renderEdition(input);
  assert.equal(result.posterPath, join(input.runtimeDir, 'autopilot', 'media', input.runId, 'poster.png'));
  assert.equal(result.videoPath, ''); assert.equal(result.video, null); assert.equal(result.aiGenerated, true); assert.equal(result.sourceVerified, false);
  assert.equal(result.illustration, 'cat'); assert.equal(result.poster.width, 1080); assert.equal(result.poster.height, 1440);
  const bytes = await readFile(result.posterPath); assert.equal(bytes.readUInt32BE(16), 1080); assert.equal(bytes.readUInt32BE(20), 1440);
  assert.equal(result.poster.sha256, createHash('sha256').update(bytes).digest('hex'));
  const stored = JSON.parse(await readFile(join(input.runtimeDir, 'autopilot', 'media', input.runId, 'render-input.json')));
  assert.deepEqual(stored.content, content); assert.equal(stored.topic.source, topic.source);
  const receipt = JSON.parse(await readFile(join(input.runtimeDir, 'autopilot', 'media', input.runId, 'render-receipt.json')));
  assert.equal(receipt.poster.sha256, result.poster.sha256); assert.equal(receipt.aiGenerated, true);
  await assert.rejects(renderEdition(input), { status: 409, code: 'RENDER_ALREADY_EXISTS' });
  assert.deepEqual(await readFile(result.posterPath), bytes);
});

test('all four palettes render original illustrations with maximum supported copy', async t => {
  const input = await fixture(t), environment = await inspectRenderer(input);
  if (!environment.poster) { t.skip(environment.message); return; }
  const ids = new Map();
  for (let index = 0; ids.size < 4; index++) { const id = `theme-${index}`; const palette = createHash('sha256').update(input.day + id).digest()[0] % 4; if (!ids.has(palette)) ids.set(palette, id); }
  const themes = new Set(), illustrations = new Set();
  for (const [index, id] of ids) {
    const result = await renderEdition({ ...input, runId: randomUUID(), topic: { ...topic, id, title: index % 2 ? '生活整理' : '阅读知识' }, content: { ...content, title: '标题'.repeat(10), hook: '灵感'.repeat(48), beats: ['短句'.repeat(16), '观察'.repeat(16), '记录'.repeat(16)], cta: '结语'.repeat(48), notice: '提示'.repeat(80) } });
    themes.add(result.theme); illustrations.add(result.illustration);
    assert.ok(result.poster.bytes > 10000);
  }
  assert.equal(themes.size, 4); assert.deepEqual([...illustrations].sort(), ['knowledge', 'living']);
});

test('orange-cat artwork follows the caption while internal diagnostics never change public pixels', async t => {
  const input = await fixture(t), environment = await inspectRenderer(input);
  if (!environment.poster) { t.skip(environment.message); return; }
  const orangeContent = { ...content, caption: '和橘猫一起度过安静的一天。', notice: '本次模型调用报告：这是内部诊断。' };
  const first = await renderEdition({ ...input, content: orangeContent, topic: { ...topic, source: '配置主题' } });
  const second = await renderEdition({ ...input, runId: randomUUID(), content: { ...orangeContent, notice: '另一条内部诊断，不能上画面。' }, topic: { ...topic, source: '另一个内部来源' } });
  assert.equal(first.illustration, 'orange-cat'); assert.equal(first.poster.sha256, second.poster.sha256);
});

test('real silent vertical MP4 decodes, has animated frames and carries AI disclosure', { timeout: 180000 }, async t => {
  const input = await fixture(t), environment = await inspectRenderer(input);
  if (!environment.video) { t.skip(environment.message); return; }
  const result = await renderEdition({ ...input, format: 'both' });
  assert.equal(result.video.width, 720); assert.equal(result.video.height, 1280); assert.equal(result.video.durationSeconds, 15); assert.equal(result.video.silent, true);
  assert.ok(result.video.bytes > 10000);
  const code = 'import sys,json,subprocess,imageio_ffmpeg,hashlib; p=imageio_ffmpeg.get_ffmpeg_exe(); r=subprocess.run([p,"-hide_banner","-i",sys.argv[1],"-f","null","-"],capture_output=True); assert r.returncode==0; frames=[]\nfor t in ["1","1.6","4","10"]:\n r=subprocess.run([p,"-v","error","-ss",t,"-i",sys.argv[1],"-frames:v","1","-f","rawvideo","-pix_fmt","rgb24","-"],capture_output=True,check=True); frames.append(hashlib.sha256(r.stdout).hexdigest())\nprint(json.dumps({"report":r.stderr.decode("utf8",errors="replace"),"frames":frames}))';
  // Inspect actual stream metadata separately; the renderer's receipt alone is not proof.
  const probe = 'import sys,subprocess,imageio_ffmpeg; p=imageio_ffmpeg.get_ffmpeg_exe(); r=subprocess.run([p,"-hide_banner","-i",sys.argv[1],"-f","null","-"],capture_output=True); print(r.stderr.decode("utf8",errors="replace")); sys.exit(r.returncode)';
  const options = { windowsHide: true, timeout: 30000, maxBuffer: 128 * 1024, env: { ...process.env, PYTHONUTF8: '1' } };
  const metadata = await execute(resolveMediaPython({ projectRoot: resolve('.') }), ['-c', probe, result.videoPath], options);
  assert.match(metadata.stdout, /720x1280/); assert.match(metadata.stdout, /Duration: 00:00:15\.00/); assert.match(metadata.stdout, /Video: h264/); assert.doesNotMatch(metadata.stdout, /Audio:/);
  assert.match(metadata.stdout, /AI-assisted original graphic design/);
  const animation = JSON.parse((await execute(resolveMediaPython({ projectRoot: resolve('.') }), ['-c', code, result.videoPath], options)).stdout);
  assert.equal(new Set(animation.frames).size, 4);
});

test('active cancellation stops the renderer tree and never produces a success receipt', { timeout: 30000 }, async t => {
  const input = await fixture(t), environment = await inspectRenderer(input);
  if (!environment.video) { t.skip(environment.message); return; }
  const controller = new AbortController(), pending = renderEdition({ ...input, format: 'both', signal: controller.signal });
  const timer = setTimeout(() => controller.abort(), 1000);
  try { await assert.rejects(pending, { code: 'RENDER_ABORTED' }); } finally { clearTimeout(timer); }
  await assert.rejects(stat(join(input.runtimeDir, 'autopilot', 'media', input.runId, 'render-receipt.json')), { code: 'ENOENT' });
});

test('renderer rejects a linked output root before writing media', async t => {
  const input = await fixture(t), outside = join(input.directory, 'outside'); await mkdir(outside);
  try { await symlink(outside, input.runtimeDir, process.platform === 'win32' ? 'junction' : 'dir'); }
  catch (error) { if (error.code === 'EPERM') { t.skip('当前沙箱不允许构造目录链接测试夹具。'); return; } throw error; }
  await assert.rejects(renderEdition(input), { code: 'RENDER_UNSAFE_PATH' });
  await assert.rejects(stat(join(outside, 'autopilot')), { code: 'ENOENT' });
});
