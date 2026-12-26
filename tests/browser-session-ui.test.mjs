import test from 'node:test';
import assert from 'node:assert/strict';
import { browserSessionControls, browserCommandTimeout } from '../public/legacy-pages.js';
import { BSK_TIMEOUTS } from '../lib/bsk-client.mjs';

const btn = (label, action, style, flags) => `<button data-action="${action}" ${flags}>${label}</button>`;
const browsers = [{ id: 'chrome-001', name: 'Chrome' }, { id: 'edge-002', name: 'Edge' }];
const status = { connected: true, browsers };
const control = (markup, action) => markup.match(new RegExp(`<button data-action="${action}"[^>]*>`))?.[0];

test('空闲预览可选择浏览器，刷新时仅保留仍在线的选择，并转义设备名称', () => {
  const markup = browserSessionControls(status, btn, 'edge-002');
  assert.match(markup, /id="connector-browser"/);
  assert.match(markup, /value="edge-002" selected/);
  assert.doesNotMatch(control(markup, 'connector-start'), /disabled/);
  assert.match(control(markup, 'open-creator'), /disabled/);
  const changed = browserSessionControls({ ...status, browsers: [browsers[0], { id: 'new', name: '<img src=x>' }] }, btn, 'edge-002');
  assert.doesNotMatch(changed, /selected|edge-002|<img/);
  assert.match(changed, /&lt;img/);
});

test('已领取的窗口可复用，所属浏览器掉线时不会因为另一浏览器在线而放行', () => {
  const live = { ...status, sessionId: 'session', activeBrowserId: 'chrome-001' };
  const markup = browserSessionControls(live, btn);
  assert.match(markup, /Chrome/);
  assert.doesNotMatch(markup, /connector-start|connector-browser/);
  assert.doesNotMatch(control(markup, 'open-creator'), /disabled/);
  const offline = browserSessionControls({ ...live, browsers: [browsers[1]] }, btn);
  assert.match(control(offline, 'open-creator'), /disabled/);
  assert.doesNotMatch(control(offline, 'connector-stop'), /disabled/);
});

test('关闭结果未知时可只读核对或显式清理，执行期间禁用重复操作', () => {
  const markup = browserSessionControls({ ...status, cleanupPending: true, startCheckAt: '2026-10-31T20:15:23.000Z' }, btn);
  assert.match(markup, /北京时间.*04:15:23/);
  assert.doesNotMatch(control(markup, 'connector-verify'), /disabled/);
  assert.doesNotMatch(markup, /connector-start/);
  assert.match(control(markup, 'connector-observe'), /disabled/);
  assert.doesNotMatch(control(markup, 'connector-stop'), /disabled/);
  const busy = browserSessionControls({ ...status, busy: true, sessionId: 'session' }, btn);
  assert.ok([...busy.matchAll(/<button [^>]*>/g)].every(([text]) => text.includes('disabled')));
});

test('重启前的未确认窗口与失联的原预览只提供核对入口，不提示另开窗口', () => {
  for (const issue of ['windowCheckRequired', 'previewCheckRequired']) {
    const markup = browserSessionControls({ ...status, [issue]: true }, btn);
    assert.match(markup, /核对原窗口/);
    assert.doesNotMatch(markup, /connector-start|connector-browser/);
    assert.doesNotMatch(control(markup, 'connector-verify'), /disabled/);
    for (const action of ['connector-observe', 'connector-stop', 'open-douyin', 'open-creator'])
      assert.match(control(markup, action), /disabled/);
  }
});

test('页面等待覆盖启动链路、超时后的清理和导航操作', () => {
  assert.ok(browserCommandTimeout('start') > BSK_TIMEOUTS.SESSION_REQUEST_MS * 4 + BSK_TIMEOUTS.SESSION_START_ADAPTER_MS + BSK_TIMEOUTS.SESSION_STOP_MS);
  assert.ok(browserCommandTimeout('navigate') > BSK_TIMEOUTS.NAVIGATE_ADAPTER_MS);
  assert.ok(browserCommandTimeout('stop') > BSK_TIMEOUTS.SESSION_REQUEST_MS + BSK_TIMEOUTS.SESSION_STOP_MS);
});
