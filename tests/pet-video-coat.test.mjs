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

for (const suite of ['coat', 'matte', 'portrait', 'inbetween', 'reel']) {
  test('萌宠本地制作回归 · ' + suite, { timeout: 170000 }, async t => {
    try {
      const { stderr } = await execute(productVideoPython(), [
        '-B', '-X', 'utf8', '-m', 'unittest', 'discover', '-s', 'tests', '-p', 'pet_video_' + suite + '_test.py'
      ], { cwd: root, windowsHide: true, timeout: 160000 });
      assert.match(stderr, /Ran [1-9]\d* tests/);
      assert.match(stderr, /\bOK\b/);
      const skipped = stderr.match(/skipped=(\d+)/);
      if (skipped) t.diagnostic('可选媒体依赖不全，跳过 ' + skipped[1] + ' 个 CPU 用例。');
    } catch (error) {
      if (error.code === 'ENOENT') return t.skip('未安装 Python');
      throw error;
    }
  });
}

class Element {
  attrs = {};
  children = [];
  listeners = {};
  classList = { toggle() {} };
  style = {};
  dataset = {};
  paused = true;
  value = '';
  setAttribute(key, value) { this.attrs[key] = value; }
  addEventListener(type, fn) { this.listeners[type] = fn; }
  dispatch(type, event = {}) { this.listeners[type]?.(event); }
  append(...items) { this.children.push(...items); }
  getBoundingClientRect() { return { x: 0, y: 0, top: 0, bottom: 400, left: 0, width: 500, height: 400 }; }
  pause() { this.paused = true; this.dispatch('pause'); }
  play() { this.paused = false; this.dispatch('play'); return Promise.resolve(); }
  getContext() {
    this.operations = [];
    return new Proxy({}, { get: (_, key) => (...args) => { this.operations.push([key, ...args]); } });
  }
}

async function screen({ portrait = true, mask = true, sound = true, step = false, flank = false } = {}) {
  const source = await readFile(new URL('../tools/pet_video/coat_review.html', import.meta.url), 'utf8');
  const script = source.match(/<script>([\s\S]*?)<\/script>/)[1];
  const all = new Map([...source.matchAll(/\bid="([^"]+)"/g)].map(([, id]) => [id, new Element()]));
  const get = id => all.get(id);
  const btn = (key, value) => Object.assign(new Element(), { dataset: { [key]: value } });
  get('modes').append(btn('mode', 'pair'), btn('mode', 'wipe'), btn('mode', 'raw'), get('editMode'));
  get('editMode').dataset.mode = 'edit';
  get('rates').append(btn('rate', '0.25'), btn('rate', '0.5'), btn('rate', '1'));
  const marks = [0, 2, 4].map(frame => ({ frame, focus: [300, 600], label: '标记' + frame, note: '复核' + frame }));
  const frames = Array.from({ length: 5 }, (_, frame) => {
    const face = frame < 3;
    const details = { pixels: 1900, visible: [frame !== 2 ? 1 : 0, frame === 0 ? 1 : 0] };
    return {
      frame: frame + 48, kind: face ? 'face' : frame === 3 ? 'cap' : null,
      points: face ? [100, 424, 164, 420, 129, 463, 9, 7, 9, 6] : frame === 3 ? [122, 353, 64, 38, 1] : [],
      depth: face ? 1.8 : null, portrait: portrait && face ? details : null, lumaChanged: frame < 4 ? 1288 : 0,
      flank: flank && frame === 3 ? { pixels: 914, points: [300, 800, 45, 60, 1] } : null,
      chromaBlocksChanged: frame === 4 ? 1 : 3
    };
  });
  const outlines = mask ? frames.map(() => ({ pixels: 2345, paths: [[34, 71, 55, 64, 95, 86]] })) : null;
  get('payload').textContent = JSON.stringify({
    box: { width: 576, height: 1280, left: 8, right: 600, top: 76, canvasWidth: 1184, canvasHeight: 1432 },
    frames, marks, fps: 30, hash: 'b'.repeat(64), audio: sound, texture: true, naturalEyes: true,
    masked: mask, portrait, outlines, stills: { 0: 'a', 2: 'b', 4: 'c' }
  });
  const document = Object.assign(new Element(), {
    getElementById: get, createElement: () => new Element(), querySelectorAll: () => [get('prev'), get('next'), get('seek')]
  });
  const pending = [];
  class Image {
    naturalWidth = 1184;
    naturalHeight = 1432;
    set src(url) { this.url = url; if (step) pending.push(this); else this.onload(); }
  }
  const video = get('media');
  Object.assign(video, { muted: true, readyState: 2, currentTime: 0, duration: 5 / 30, videoWidth: 1184, videoHeight: 1432 });
  const sandbox = { document, Image, matchMedia: () => ({ matches: false }), setTimeout() {} };
  runInNewContext(script, sandbox, { timeout: 1000 });
  const load = () => { video.dispatch('loadedmetadata'); video.dispatch('loadeddata'); };
  return { get, video, load, pending, document };
}

test('局部换猫预览按实际遮挡帧显示状态，快速换帧和拖动对照线一致', async () => {
  const { get, video, load, document } = await screen();
  assert.equal(get('editMode').textContent, '换猫');
  assert.match(get('editNote').textContent, /鼻口/);
  assert.equal(get('method').textContent, '局部换猫');
  load();
  assert.equal(get('prev').disabled, true);
  get('next').onclick();
  assert.equal(get('method').textContent, '单眼可见');
  assert.equal(video.currentTime, 1.2 / 30);
  const event = { key: 'ArrowRight', target: { tagName: 'CANVAS' }, preventDefault() {} };
  document.dispatch('keydown', event);
  assert.equal(get('method').textContent, '双眼受遮挡');
  get('modes').children[1].onclick();
  assert.equal(get('splitbar').hidden, false);
  get('divider').value = '43';
  get('divider').oninput();
  assert.equal(get('ratio').textContent, '43%');
  get('outline').onclick();
  get('focus').onclick();
  get('guides').onclick();
  assert.match(get('maskInfo').textContent, /青色轮廓/);
  const canvas = get('surface');
  assert.equal(canvas.width, canvas.height);
  assert.ok(canvas.operations.some(([name]) => name === 'arc'));
  get('next').onclick();
  assert.equal(get('method').textContent, '深色毛发');
  assert.equal(get('method').title, '');
  get('next').onclick();
  assert.equal(get('method').textContent, '仅颜色变化');
  assert.equal(get('next').disabled, true);
  get('volume').onclick();
  assert.equal(video.muted, false);
  get('rates').children[1].onclick();
  assert.equal(video.playbackRate, .5);
});

test('侧身有变动时显示实际像素并跟随毛斑，离开后清除标记', async () => {
  const { get, load } = await screen({ flank: true });
  load();
  get('focus').onclick();
  get('guides').onclick();
  for (let i = 0; i < 3; i++) get('next').onclick();
  assert.equal(get('method').textContent, '侧身毛色');
  assert.match(get('method').title, /914/);
  const ops = get('surface').operations;
  assert.ok(ops.some(([name, x, y, rx, ry]) => name === 'ellipse' && x === 300 && y === 800 && rx === 45 && ry === 60));
  assert.ok(ops.some(([name, , , , w, h]) => name === 'drawImage' && w === 171 && h === 171));
  get('next').onclick();
  assert.equal(get('method').title, '');
  assert.equal(get('method').textContent, '仅颜色变化');
});

test('静帧慢回调不能覆盖用户新选择，加载错误时停用逐帧控件', async () => {
  const { get, video, pending, load } = await screen({ step: true });
  get('marks').children[1].dispatch('click');
  pending[1].onload();
  pending[0].onload();
  assert.equal(get('moment').textContent, '标记2');
  load();
  assert.equal(video.currentTime, 2.2 / 30);
  video.dispatch('error');
  assert.equal(get('seek').disabled, true);
  assert.match(get('notice').textContent, /同一目录/);
});

test('错误画幅不触发播放，普通调色版保留原说明并隐藏缺失的蒙版', async () => {
  const { get, load, video } = await screen({ portrait: false, mask: false, sound: false });
  assert.equal(get('outline').hidden, true);
  assert.match(get('editNote').textContent, /细毛/);
  video.videoHeight--;
  load();
  assert.equal(get('next').disabled, true);
  assert.match(get('notice').textContent, /画幅或时长/);
  assert.equal(video.paused, true);
});
