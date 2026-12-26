import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { runInNewContext } from 'node:vm';
import { productVideoPython } from '../server/product-video.mjs';

const execute = promisify(execFile);
const root = fileURLToPath(new URL('../', import.meta.url));

test('离线审片验证时间点、视频哈希、暂停状态及单次意图，隔离测试不访问生产索引', { timeout: 120000 }, async t => {
  try {
    const { stderr } = await execute(productVideoPython(), [
      '-B', '-X', 'utf8', '-m', 'unittest', 'discover', '-s', 'tests', '-p', 'pet_video_review_test.py'
    ], { cwd: root, windowsHide: true, timeout: 110000 });
    assert.match(stderr, /Ran [1-9]\d* tests/);
    assert.match(stderr, /\bOK\b/);
  } catch (error) {
    if (error.code === 'ENOENT') return t.skip('本机未安装 Python。');
    throw error;
  }
});

// Execute the inline offline reviewer with in-memory elements. The template
// has no external imports and should never need access to the network.
class ReviewElement {
  children = [];
  style = {};
  listeners = {};
  attrs = {};
  textContent = '';
  currentTime = 0;
  constructor(tag) { this.tag = tag; }
  setAttribute(key, value) { this.attrs[key] = value; }
  append(...items) { this.children.push(...items); }
  replaceChildren(...items) { this.children = items; }
  addEventListener(type, callback) { this.listeners[type] = callback; }
  click() { return this.listeners.click?.(); }
  pause() { this.paused = true; }
  scrollIntoView() {}
  find(predicate) {
    if (predicate(this)) return this;
    for (const child of this.children) {
      const result = child.find(predicate);
      if (result) return result;
    }
  }
  querySelector(tag) { return this.find(node => node.tag === tag); }
}

async function reviewPage() {
  const source = await readFile(new URL('../tools/pet_video/review.html', import.meta.url), 'utf8');
  const script = source.match(/<script>([\s\S]*?)<\/script>/)[1];
  const elements = new Map([...source.matchAll(/\bid="([^"]+)"/g)].map(([, id]) => [id, new ReviewElement(id)]));
  const get = id => elements.get(id);
  const shots = [1, 2, 3, 4].map(shot => ({
    shot, frameHash: 'image-' + shot, firstFrame: 'picture-' + shot, prompt: 'test', notes: 'note ' + shot,
    ...(shot > 2 ? { availability: 'missing', status: shot === 3 ? 'uncertain' : 'not-dispatched', queryOnly: shot === 3 } : {
      status: 'original', clip: 'clip-' + shot, sha256: 'movie-' + shot, frameMatch: { nearest: shot },
      video: { width: 480, height: 832, frames: 81, seconds: 5.06, fps: 16 }, motion: { passed: true, motionBySecond: [1, 2, 3, 4, 5], peakChangeFrame: 20 },
      frameNumbers: [0, 79], stills: ['first-' + shot, 'last-' + shot], markers: [{ frame: 32, label: '动作' }],
      comparisons: [{ label: '伸爪', refPhoto: 'ref', refSeconds: 5.6, localPhoto: 'pose', localFrame: 43, observation: 'test', nextTake: 'test',
        context: [{ refPhoto: 'earlier', refSeconds: 5.47, localPhoto: 'before', localFrame: 41 },
          { refPhoto: 'later', refSeconds: 5.73, localPhoto: 'after', localFrame: 45 }] }]
    })
  }));
  const report = { shots, title: '测试审片', runId: 'local-review', available: 2, technicalReady: false, pausedInRecord: true,
    checkedAt: '2026-11-12T03:30:00Z', stateUpdatedAt: '2026-11-11T03:30:00Z', nearDuplicatePairs: [] };
  get('data').textContent = JSON.stringify(report);
  const text = s => Object.assign(new ReviewElement('text'), { textContent: s });
  const document = { getElementById: get, createElement: tag => new ReviewElement(tag), createTextNode: text };
  const downloads = [];
  const sandbox = { document, window: new ReviewElement('window'), confirm: () => true, Blob, setTimeout: () => {},
    URL: { createObjectURL: blob => { downloads.push(blob); return 'blob:fixture'; } } };
  runInNewContext(script, sandbox, { timeout: 1000 });
  const find = (element, pattern) => get(element).find(item => pattern.test(item.textContent));
  const readExport = async () => { get('export').click(); return JSON.parse(await downloads.at(-1).text()); };
  const load = async (data, size = 123) => get('import').listeners.change({ target: { files: [{ size, text: async () => JSON.stringify(data) }] } });
  return { get, find, readExport, load, sandbox };
}

test('离线对照定位实际帧和切点，缺片时保留计划图及禁止重复提交提示', async () => {
  const { get, find } = await reviewPage();
  const video = get('preview').querySelector('video');
  assert.equal(get('count').textContent, '2 / 4');
  assert.match(get('asOf').textContent, /已暂停/);
  find('detail', /回看本镜/).click();
  assert.equal(video.currentTime, 43 / 16);
  find('preview', /下帧/).click();
  assert.equal(video.currentTime, 44 / 16);
  find('preview', /^0\.5×/).click();
  assert.equal(video.playbackRate, .5);
  find('detail', /定位变化/).click();
  assert.equal(video.currentTime, 20 / 16);
  video.currentTime = 5; get('record').click();
  assert.match(get('saveStatus').textContent, /前 80 帧/);
  get('slots').children[1].click();
  assert.equal(get('pair').children[0].querySelector('img').src, 'last-2');
  assert.equal(get('pair').children[1].querySelector('img').src, 'picture-3');
  assert.match(get('cutHint').textContent, /实际衔接仍待检查/);
  get('slots').children[2].click();
  assert.equal(get('record').disabled, true);
  assert.equal(get('preview').querySelector('video'), undefined);
  assert.ok(find('detail', /请勿重复提交/));
  get('slots').children[3].click();
  assert.ok(find('detail', /续做已暂停/));
});

test('按录屏显示时间预览动作前后，回看和复位定位到实际取样的镜头帧', async () => {
  const { get, find } = await reviewPage();
  const slider = get('detail').find(node => node.attrs['aria-label'] === '对照动作前后画面');
  assert.equal(slider.value, '1');
  assert.equal(find('detail', /回到标记/).disabled, true);
  find('detail', /往后看/).click();
  assert.equal(find('detail', /往后看/).disabled, true);
  assert.equal(slider.value, '2');
  assert.match(slider.attrs['aria-valuetext'], /5\.73s.*2\.81s/);
  find('detail', /回看本镜/).click();
  assert.equal(get('preview').querySelector('video').currentTime, 45 / 16);
  slider.value = '0'; slider.listeners.input();
  assert.equal(find('detail', /往前看/).disabled, true);
  assert.ok(get('detail').find(node => node.src === 'earlier'));
  assert.ok(get('detail').find(node => node.src === 'before'));
  find('detail', /回到标记/).click();
  assert.equal(slider.value, '1');
  assert.ok(get('detail').find(node => node.src === 'pose'));
  get('slots').children[2].click();
  assert.equal(find('detail', /往后看/), undefined);
});

test('导入笔记原子核对运行编号、哈希和帧号，导出不夹带素材和提示词', async () => {
  const { get, find, readExport, load, sandbox } = await reviewPage();
  const file = await readExport();
  assert.doesNotMatch(JSON.stringify(file), /picture-|clip-|prompt|data:|stills/);
  file.entries[0].notes = '修改记录';
  file.entries[0].markers = [{ frame: 5, label: '回应' }];
  for (const change of [v => v.runId = 'other', v => v.entries.pop(), v => v.entries[3].firstFrameSha256 = 'wrong',
    v => v.entries[1].clipSha256 = null, v => v.entries[0].markers[0].frame = 80, v => v.entries[0].markers[0].label = ' ',
    v => v.entries[2].markers = v.entries[0].markers, v => v.entries[3].notes = 'a'.repeat(2501)]) {
    const bad = structuredClone(file);
    change(bad); await load(bad);
    assert.match(get('saveStatus').textContent, /原笔记保留/);
    assert.equal(get('notes').value, 'note 1');
  }
  await load(file, 1000000);
  assert.match(get('saveStatus').textContent, /原笔记保留/);
  get('notes').value = '未保存'; get('notes').listeners.input();
  sandbox.confirm = () => false;
  await load(file);
  assert.equal(get('notes').value, '未保存');
  sandbox.confirm = () => true;
  await load(file);
  assert.equal(get('notes').value, '修改记录');
  find('detail', /回应/).click();
  assert.equal(get('preview').querySelector('video').currentTime, 5 / 16);
  assert.deepEqual(await readExport(), file);
});
