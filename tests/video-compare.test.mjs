import { test } from 'node:test';
import assert from 'node:assert/strict';
import { comparePosition, mediaSummary, openVideoComparison, sharedWindow, referenceStart } from '../public/video-compare.js';

test('comparison constrains the shared timeline on both sides of independently chosen cues', () => {
  const recording = { duration: 23.57, cue: 5.67 };
  const take = { duration: 5.0625, cue: 1.0625 };
  assert.deepEqual(sharedWindow([recording, take]), { start: -1.0625, end: 4 });
  assert.deepEqual(sharedWindow([take, recording]), { start: -1.0625, end: 4 });
  assert.deepEqual(sharedWindow([{ ...recording, cue: 0 }, take]), { start: 0, end: 4 });
  assert.deepEqual(sharedWindow([{ ...recording, cue: 23.57 }, take]), { start: -1.0625, end: 0 });
  for (const invalid of [null, [], [take], [null, take], [take, take, take],
    [take, { duration: 0, cue: 0 }], [take, { duration: Infinity, cue: 0 }],
    [take, { duration: 3, cue: 4 }], [take, { duration: 5, cue: -1 }],
    [take, { duration: 5, cue: NaN }], [{ duration: 5, cue: 5 }, { duration: 5, cue: 0 }]]) {
    assert.equal(sharedWindow(invalid), null);
  }
});

test('bounded comparisons exclude the next cut and allow arbitrary cues within a variable-rate selection',()=>{
  const shot={duration:6,from:1,to:3,cue:3,exclusive:true};
  assert.equal(sharedWindow([shot,shot]),null);
  const span={start:-1.5,end:172/30,exclusive:true};
  assert.ok(Math.abs(comparePosition(span.end,span,30)-5.7)<.000001);
  assert.equal(comparePosition(1.23456,span,30),1.23456);
  assert.equal(comparePosition(-10,span,30),-1.5);
  assert.equal(comparePosition(6,{...span,exclusive:false}),span.end);
  assert.equal(comparePosition(9,{start:8.5,end:8.533333,exclusive:true},30),8.5);
  assert.ok(comparePosition(9,span)>span.end-.002 && comparePosition(9,span)<span.end);
});

test('a 120 fps frame and a short cue overlap still allow comparison within the cut',()=>{
  const frame={duration:5,cue:4,from:4,to:4+1/120,exclusive:true};
  const span=sharedWindow([frame,{duration:8,cue:3}]);
  assert.equal(span.start,0);
  assert.ok(Math.abs(span.end-1/120)<1e-10);
  assert.equal(comparePosition(span.end,{...span,exclusive:true},120),0);
  assert.equal(sharedWindow([frame,{duration:8,cue:8}]),null);
  assert.equal(sharedWindow([frame,{duration:8,cue:8-1e-10}]),null);
});

test('saved source offsets follow selected windows, never a nominal storyboard duration',()=>{
  const original={asset:'local',seconds:8,localVideo:{path:'local',duration:9},cut:{startFrame:12,endFrame:204}};
  const next={asset:'other',seconds:5,localVideo:{path:'other',duration:1.48}};
  assert.equal(referenceStart({shots:[original,next]},1),8);
  assert.equal(referenceStart({shots:[original,next,{}]},2),8+36/24);
  assert.equal(referenceStart({shots:[{},next]},1),0);
  assert.equal(referenceStart({shots:[original,next]},2),0);
  const a={cue:0,duration:23.57};
  const b={cue:0.5,duration:9,from:0.5,to:8.5};
  assert.deepEqual(sharedWindow([a,b]),{start:0,end:8});
  assert.deepEqual(sharedWindow([{...a,cue:2.5},{...b,cue:2}]),{start:-1.5,end:6.5});
  for (const patch of [{from:-1},{from:1},{to:0},{to:9.2},{to:NaN}])
    assert.equal(sharedWindow([a,{...b,...patch}]), null);
});

test('only the generated take is measured against a duration and composition plan', () => {
  const file = { videoWidth: 480, videoHeight: 832, duration: 5.0625 };
  assert.equal(mediaSummary(file, 5, '9:16'), '480 × 832 · 5.06 秒');
  assert.equal(mediaSummary({ ...file, duration: 4.94 }, null, null), '480 × 832 · 4.94 秒');
  assert.match(mediaSummary({ ...file, duration: 4.94 }, '5', '16:9'), /画幅与计划不同.*短于计划 5 秒/);
  for (const bad of [{ videoHeight: 0 }, { videoWidth: Infinity }, { duration: NaN }, { duration: -2 }]) {
    assert.throws(() => mediaSummary({ ...file, ...bad }, 5, '9:16'), /读不到画面/);
  }
});

// Keep test inputs in memory. The two video elements have independently
// controlled clocks, so seeking, stale events and interruption are deterministic.
function fixture(t, onNote) {
  class Element extends EventTarget {
    children = new Map();
    dataset = {};
    value = '';
    currentTime = 0;
    paused = true;
    setAttribute() {}
    removeAttribute() {}
    append() {}
    replaceChildren(video) { this.video = video; }
    remove() { this.removed = true; }
    focus() { this.focused = true; }
    querySelector(key) {
      if (!this.children.has(key)) this.children.set(key, new Element());
      return this.children.get(key);
    }
    querySelectorAll(key) { return key === '.compare-track' ? rows : steps; }
    showModal() { this.open = true; }
    close() { this.open = false; this.fire('close'); }
    play() { this.paused = false; return Promise.resolve(); }
    pause() { this.paused = true; }
    load() { this.released = true; }
    fire(type) { this.dispatchEvent(new Event(type)); }
    get valueAsNumber() { return this.value === '' ? NaN : Number(this.value); }
  }
  const rows = [new Element(), new Element()];
  const steps = [new Element(), new Element()];
  steps[0].dataset.step = '-0.1'; steps[1].dataset.step = '0.1';
  const document = Object.assign(new Element(), { body: new Element(), createElement: () => new Element() });
  const frames = new Map(), notes = [], revocations = [];
  let frameId = 0, urlId = 0;
  const environment = {
    document, window: new Element(), confirm: () => false,
    requestAnimationFrame(fn) { frames.set(++frameId, fn); return frameId; },
    cancelAnimationFrame(id) { frames.delete(id); }
  };
  for (const [name, value] of Object.entries(environment)) {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true });
    t.after(() => { if (descriptor) Object.defineProperty(globalThis, name, descriptor); else delete globalThis[name]; });
  }
  t.mock.method(URL, 'createObjectURL', () => 'blob:mock-' + ++urlId);
  t.mock.method(URL, 'revokeObjectURL', url => revocations.push(url));
  const dialog = openVideoComparison({ index: 1, seconds: 5, ratio: '9:16', onNote: onNote || (s => notes.push(s)) });
  const field = key => dialog.querySelector(key);
  function select(i, file = { name: 'private-' + i + '.mp4', size: 10000 }) {
    const input = rows[i].querySelector('input');
    input.files = [file]; input.fire('change');
    if (input.value === '' && !rows[i].querySelector('.compare-window').video) return;
    const video = rows[i].querySelector('.compare-window').video;
    if (video.released) return;
    Object.assign(video, { videoWidth: 480, videoHeight: 832, duration: i ? 4.94 : 5 });
    video.fire('loadedmetadata');
    return video;
  }
  function position(i, seconds) {
    const input = rows[i].querySelector('[data-position]');
    input.value = String(seconds); input.fire('change');
  }
  return { document, dialog, field, rows, select, steps, position, frames, notes, revocations };
}

test('independent cues support stepping, restoring, bounded seeks and explicit notes free of file names', t => {
  const { select, position, rows, steps, field, notes, dialog, revocations } = fixture(t);
  const recording = select(0);
  assert.equal(field('[data-play]').disabled, true);
  const shot = select(1);
  position(0, 1.55); position(1, .74);
  rows[0].querySelector('[data-cue]').fire('click');
  assert.ok(Math.abs(shot.currentTime-.74)<.000005);
  assert.equal(rows[1].querySelector('[data-position]').value,'0.74');
  rows[1].querySelector('[data-cue]').fire('click');
  assert.equal(field('[data-range]').textContent, '共同范围 4.19 秒');
  steps[1].fire('click');
  assert.equal(field('[data-times]').textContent, '录屏 1.65 秒　原片 0.84 秒');
  field('[data-back]').fire('click');
  assert.equal(field('[data-times]').textContent, '录屏 1.55 秒　原片 0.74 秒');
  field('[data-add]').fire('click');
  assert.equal(notes.length, 0);
  field('textarea').value = '  前爪没有伸向镜头  ';
  field('[data-close]').fire('click');
  assert.equal(dialog.open, true);
  field('[data-add]').fire('click');
  assert.deepEqual(notes, ['[录屏 1.55 秒 / 本镜 0.74 秒] 前爪没有伸向镜头']);
  for (let i = 0; i < 15; i++) steps[0].fire('click');
  assert.equal(shot.currentTime, 0);
  for (let i = 0; i < 55; i++) steps[1].fire('click');
  assert.equal(recording.currentTime, 5);
  field('[data-close]').fire('click');
  assert.equal(dialog.removed, true);
  assert.deepEqual(revocations, ['blob:mock-1', 'blob:mock-2']);
  assert.ok(recording.released && shot.released);
});

test('manual cues can narrow the shared window to a few milliseconds and restore the full range',t=>{
  const { select,position,rows,field }=fixture(t);
  select(0);select(1);
  const firstCue=rows[0].querySelector('[data-cue]');
  position(0,4.997);firstCue.fire('click');
  assert.equal(field('[data-range]').textContent,'共同范围 0.003 秒');
  assert.equal(field('[data-play]').disabled,false);
  position(0,5);firstCue.fire('click');
  assert.equal(field('[data-play]').disabled,true);
  position(0,0);firstCue.fire('click');
  assert.equal(field('[data-range]').textContent,'共同范围 4.94 秒');
  assert.equal(field('[data-play]').disabled,false);
  field('[data-close]').fire('click');
});

test('visible playback follows the shot clock, corrects drift and stops on hidden or page exit', async t => {
  const { select, frames, document, field, revocations } = fixture(t);
  const reference = select(0), shot = select(1), play = field('[data-play]');
  field('[data-rate]').value = '0.5';
  play.fire('click'); await Promise.resolve(); await Promise.resolve();
  assert.equal(shot.playbackRate, .5);
  assert.ok(reference.muted && shot.muted && !reference.paused && !shot.paused);
  reference.currentTime = .5; shot.currentTime = .93;
  const [id, tick] = frames.entries().next().value;
  frames.delete(id); tick();
  assert.equal(reference.currentTime, .93);
  assert.equal(field('input[type=range]').value, '0.93');
  document.hidden = true; document.fire('visibilitychange');
  assert.ok(reference.paused && shot.paused);
  assert.equal(frames.size, 0);
  play.fire('click');
  assert.equal(shot.paused, true);
  assert.match(field('[data-message]').textContent, /后台/);
  document.hidden = false; document.fire('visibilitychange');
  assert.equal(shot.paused, true);
  play.fire('click'); window.fire('pagehide');
  await Promise.resolve(); await Promise.resolve();
  assert.equal(frames.size, 0);
  assert.deepEqual(revocations, ['blob:mock-1', 'blob:mock-2']);
});

test('changing or rejecting a file disables old controls without losing unsaved notes', async t => {
  const { select, field, rows, revocations, dialog } = fixture(t, () => { throw Error('已换镜头'); });
  const previous = select(0), shot = select(1);
  field('textarea').value = '保留我';
  field('[data-add]').fire('click');
  assert.match(field('[data-message]').textContent, /已换镜头/);
  select(0, { name: 'bad.mp4', size: 0 });
  assert.equal(field('[data-add]').disabled, true);
  assert.equal(field('[data-play]').disabled, true);
  assert.match(rows[0].querySelector('[data-details]').textContent, /4GB/);
  select(0, { name: 'bad.webm', size: 4 * 1024 ** 3 + 1 });
  select(0, { name: 'bad.html', size: 21 });
  const fresh = select(0);
  previous.fire('error');
  assert.equal(field('[data-play]').disabled, false);
  fresh.play = () => Promise.reject(Error('unsupported'));
  field('[data-play]').fire('click');
  await Promise.resolve(); await Promise.resolve();
  assert.equal(shot.paused, true);
  assert.match(field('[data-message]').textContent, /播放失败/);
  shot.fire('error');
  assert.match(rows[1].querySelector('[data-details]').textContent, /无法解码/);
  assert.equal(field('textarea').value, '保留我');
  assert.equal(field('[data-play]').disabled, true);
  dialog.close();
  assert.deepEqual(revocations, ['blob:mock-1', 'blob:mock-2', 'blob:mock-3']);
});
