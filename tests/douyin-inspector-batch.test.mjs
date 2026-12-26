import test from 'node:test';
import assert from 'node:assert/strict';
import { DouyinInspector } from '../server/douyin-inspector.mjs';

const accountId = 'batch-account';
const browserId = 'batch-browser';
const manageUrl = 'https://creator.douyin.com/creator-micro/content/manage';
const targets = [0, 1].map(index => ({
  ref: `queue:batch-${index}`, browserId, accountId, sha256: String(index).repeat(64),
  title: `批量测试${index}`, caption: '完整说明', submitStartedAt: '2026-10-26T02:00:30.000Z',
  ...(index === 0 ? { boundWorkId: '1234567890000000000', boundUrl: 'https://www.douyin.com/video/1234567890000000000' } : {}),
}));

function fixture({ accounts = [], failPreview = [], wrongPreview = [], wrongCaption = [], failClose = false, reservation } = {}) {
  let sessions = 0, stopped = 0, current = -1, nextTabId = 2;
  const calls = [];
  const tabs = new Map([
    [1, { tab_id: 1, active: true, scope: 'agent', url: 'about:blank' }],
    [900, { tab_id: 900, active: false, scope: 'user', url: 'https://example.com/' }],
  ]);
  const card = () => ({
    title: targets[current].title + (wrongCaption.includes(current) ? '其他说明' : targets[current].caption),
    time: '2026年10月26日 10:00', status: '已发布', cover: '#cover', metrics: { 播放: String(10 + current) },
  });
  const select = id => {
    assert.equal(tabs.get(id)?.scope, 'agent');
    for (const tab of tabs.values()) tab.active = tab.tab_id === id;
  };
  const publisher = {
    session: async (id, action, slot) => {
      assert.equal(slot, reservation);
      assert.equal(id, browserId);
      sessions++;
      try { return await action('owned-batch-session'); } finally { stopped++; }
    },
    accountInSession: async session => {
      assert.equal(session, 'owned-batch-session');
      current++;
      return { accountId: accounts[current] || accountId };
    },
    command: async args => {
      calls.push(args);
      assert.equal(args[args.indexOf('--session') + 1], 'owned-batch-session');
      if (args[0] === 'navigate') {
        const active = [...tabs.values()].find(tab => tab.active);
        active.url = args[1];
        return {};
      }
      if (args[0] === 'evaluate') return { value: { url: manageUrl, accountIds: [accountId], cards: [card()] } };
      if (args[0] === 'click') {
        const id = nextTabId++;
        tabs.set(id, { tab_id: id, active: false, scope: 'agent', url: 'https://www.douyin.com/user/self' });
        select(id);
        return {};
      }
      if (args[0] === 'tab' && args[1] === 'list') return { tabs: [...tabs.values()].map(tab => ({ ...tab })) };
      if (args[0] === 'tab' && args[1] === 'select') { select(Number(args[2])); return {}; }
      if (args[0] === 'tab' && args[1] === 'close') {
        const id = Number(args[2]);
        assert.ok(id > 1 && id < 900, 'close only preview tabs created by this batch');
        if (failClose) throw new Error('disconnected');
        tabs.delete(id);
        return {};
      }
      throw new Error(`Unexpected command ${args[0]}`);
    },
  };
  publisher.inspectDOM = (...args) => publisher.command(...args);
  const inspector = new DouyinInspector({
    publisher, pause: async () => {}, pageAttempts: 1, stableSamples: 2,
    previewReader: async () => {
      if (failPreview.includes(current)) throw new Error('preview timed out');
      return {
        url: 'https://www.douyin.com/user/self', accountIds: [accountId],
        items: [{ title: card().title, url: `https://www.douyin.com/video/${wrongPreview.includes(current) ? '999999' : `123456789000000000${current}`}` }],
      };
    },
  });
  // Bound fake clock keeps missing-card failures deterministic and immediate.
  let elapsed = 0;
  inspector.now = () => elapsed;
  inspector.pause = async ms => { elapsed += ms; };
  inspector.manageTimeoutMs = 2;
  return { inspector, calls, tabs, sessions: () => sessions, stopped: () => stopped };
}

test('集中回采复用一个会话，保留逐作品绑定证明并清理自己的预览标签', async () => {
  const reservation = () => {};
  const f = fixture({ reservation });
  const results = await f.inspector.collectBatch(targets, reservation);
  assert.equal(f.sessions(), 1);
  assert.equal(f.stopped(), 1);
  assert.equal(results[0].observation.workId, targets[0].boundWorkId);
  assert.equal(results[0].observation.metrics.plays, 10);
  assert.equal(results[1].proposal.requiresExplicitBinding, true);
  assert.equal(results[1].proposal.candidate.metrics.plays, 11);
  const proofs = [JSON.parse(results[0].observation.evidence.text).bindingProof, results[1].proposal.bindingProof];
  for (let index = 0; index < proofs.length; index++) {
    assert.equal(proofs[index].targetRef, targets[index].ref);
    assert.equal(proofs[index].assetSha256, targets[index].sha256);
    assert.equal(proofs[index].cardTitle, targets[index].title + targets[index].caption);
    assert.equal(proofs[index].accountId, accountId);
    assert.equal(proofs[index].browserId, browserId);
    assert.equal(proofs[index].stableSamples, 2);
  }
  assert.deepEqual([...f.tabs.keys()], [1, 900]);
  assert.equal(f.tabs.get(900).url, 'https://example.com/');
  assert.deepEqual(f.calls.filter(args => args[1] === 'close').map(args => args[2]), ['2', '3']);
});

test('跨账号或跨浏览器批次在开窗前拒绝，空批次不创建会话', async () => {
  const f = fixture();
  assert.deepEqual(await f.inspector.collectBatch([]), []);
  for (const field of ['browserId', 'accountId']) {
    await assert.rejects(f.inspector.collectBatch([targets[0], { ...targets[1], [field]: 'different' }]), /同一浏览器和抖音账号/);
  }
  assert.equal(f.sessions(), 0);
  assert.equal(f.calls.length, 0);
});

test('目标预览失败后同一窗口继续后续作品，不重建会话或混入前一条证据', async () => {
  const f = fixture({ failPreview: [0] });
  const results = await f.inspector.collectBatch(targets);
  assert.match(results[0].error, /preview timed out/);
  assert.equal(results[0].observation, undefined);
  assert.equal(results[1].proposal.bindingProof.targetRef, targets[1].ref);
  assert.equal(results[1].proposal.candidate.workId, '1234567890000000001');
  assert.equal(f.sessions(), 1);
  assert.equal(f.stopped(), 1);
  assert.deepEqual([...f.tabs.keys()], [1, 900]);
});

test('每个目标重新核验账号，账号变化不能产生观察或候选', async () => {
  const f = fixture({ accounts: [accountId, 'other-account'] });
  const results = await f.inspector.collectBatch(targets);
  assert.ok(results[0].observation);
  assert.match(results[1].error, /账号/);
  assert.equal(results[1].proposal, undefined);
  assert.equal(f.calls.filter(args => args[0] === 'click').length, 1);
  assert.equal(f.sessions(), 1);
  assert.equal(f.stopped(), 1);
});

test('集中回采仍拒绝已绑定 ID 不符及完整说明不符', async () => {
  const wrongId = fixture({ wrongPreview: [0] });
  const idResults = await wrongId.inspector.collectBatch(targets);
  assert.equal(idResults[0].observation, null);
  assert.ok(idResults[1].proposal);
  const caption = fixture({ wrongCaption: [0] });
  const captionResults = await caption.inspector.collectBatch(targets);
  assert.match(captionResults[0].error, /超时/);
  assert.ok(captionResults[1].proposal);
  assert.equal(caption.calls.filter(args => args[0] === 'click').length, 1);
});

test('集中回采在开窗前拒绝无效身份以及相同的回采编号', async () => {
  const f = fixture();
  for (const patch of [{ ref: '' }, { ref: targets[0].ref }, { ref: ' invalid' }, { ref: 3 },
    { accountId: ' ' }, { browserId: '--all' }, { browserId: {} }]) {
    await assert.rejects(f.inspector.collectBatch([targets[0], { ...targets[1], ...patch }]), /编号|浏览器和抖音账号/);
  }
  assert.equal(f.sessions(), 0);
});

test('预览延迟时只接受同一个标签的站内跳转，无法确认时不再点击下一个作品', async t => {
  for (const variant of ['redirect', 'vanish', 'replacement', 'other site', 'moved', 'missing', 'before click', 'manager gone']) {
    await t.test(variant, async () => {
      const f = fixture(), publisher = f.inspector.publisher, command = publisher.command;
      f.inspector.pageAttempts = 3;
      let readings = 0;
      publisher.command = async args => {
        const result = await command(args);
        if (args[0] !== 'tab' || args[1] !== 'list') return result;
        const tab = result.tabs.find(row => row.tab_id === 2);
        if (!tab) {
          if (variant === 'before click' && result.tabs[0].url === manageUrl) result.tabs[0].url = 'https://example.org/';
          return result;
        }
        readings++;
        if (readings === 1) tab.url = 'about:blank';
        if (variant === 'missing' || variant === 'vanish' && readings === 2) {
          result.tabs = result.tabs.filter(row => row !== tab); result.tabs[0].active = true;
        }
        if (variant === 'replacement' && readings === 1) tab.tab_id = 57;
        if (variant === 'moved' && readings === 1) tab.window_id = 23;
        if (variant === 'other site' && readings === 1) tab.url = 'https://www.douyin.com.example.org/';
        if (variant === 'manager gone' && readings === 1) result.tabs = [tab];
        if (variant === 'redirect' && readings === 2) tab.url = 'https://www.douyin.com/';
        return result;
      };
      const results = await f.inspector.collectBatch(targets);
      if (variant === 'redirect') {
        assert.equal(results[0].observation.workId, targets[0].boundWorkId);
        assert.ok(results[1].proposal);
        assert.deepEqual([...f.tabs.keys()], [1, 900]);
      } else {
        assert.match(results[0].error, /无法确认/);
        assert.match(results[1].error, /本轮未检查/);
        assert.equal(f.calls.filter(row => row[0] === 'click').length, variant === 'before click' ? 0 : 1);
        assert.ok(!f.calls.some(row => row[0] === 'tab' && row[1] !== 'list'));
      }
      assert.equal(f.sessions(), 1); assert.equal(f.stopped(), 1);
    });
  }
});

test('点击后出现两个代理标签、无关网址或错误打开者时，均不选择或关闭它们', async t => {
  for (const variant of ['extra', 'external', 'wrong opener', 'foreign session']) await t.test(variant, async () => {
    const f = fixture(), publisher = f.inspector.publisher;
    const execute = publisher.command;
    publisher.command = async args => {
      const result = await execute(args);
      if (args[0] === 'click') {
        if (variant === 'extra') f.tabs.set(7, { tab_id: 7, scope: 'agent', active: false, url: 'https://example.org/' });
        if (variant === 'external') f.tabs.get(2).url = 'https://www.douyin.com.example.org/user/self';
        if (variant === 'wrong opener') f.tabs.get(2).opener_tab_id = 7;
        if (variant === 'foreign session') f.tabs.get(2).session_id = 'not-owned';
      }
      return result;
    };
    const result = await f.inspector.collectBatch(targets);
    assert.equal(result[0].observation ?? null, null);
    assert.match(result[1].error, /本轮未检查/);
    assert.equal(f.calls.filter(row => row[0] === 'click').length, 1);
    assert.ok(!f.calls.some(row => row[0] === 'tab' && row[1] !== 'list'));
    assert.ok(f.tabs.has(2)); assert.ok(f.tabs.has(900));
    assert.equal(f.sessions(), 1); assert.equal(f.stopped(), 1);
  });
});

test('预览后出现无关标签或原地址跳转，不误关或重开，保留核实完的结果', async t => {
  for (const variant of ['extra', 'url', 'manager']) await t.test(variant, async () => {
    const f = fixture(), publisher = f.inspector.publisher;
    const command = publisher.command;
    publisher.command = async args => {
      const response = await command(args);
      if (args[0] === 'tab' && args[1] === 'select' && args[2] === '1') {
        if (variant === 'extra') f.tabs.set(7, { tab_id: 7, scope: 'agent', active: false, url: 'https://example.org/' });
        if (variant === 'url') f.tabs.get(2).url = 'https://example.org/';
        if (variant === 'manager') f.tabs.get(1).url = 'https://example.org/';
      }
      return response;
    };
    const result = await f.inspector.collectBatch(targets);
    assert.equal(result[0].observation.workId, targets[0].boundWorkId);
    assert.match(result[0].cleanupError, /清理/);
    assert.match(result[1].error, /本轮未检查/);
    assert.equal(f.calls.filter(row => row[1] === 'close').length, 0);
    assert.equal(f.sessions(), 1); assert.equal(f.stopped(), 1);
  });
});

test('账号变化、验证码以及用户接管会停止后续所有作品检查', async t => {
  for (const variant of ['account', 'verify', 'human']) await t.test(variant, async () => {
    const f = fixture({ accounts: variant === 'account' ? ['wrong'] : [] });
    if (variant === 'verify') f.inspector.previewReader = async () => ({ needsHuman: true });
    if (variant === 'human') f.inspector.previewReader = async () => {
      throw Object.assign(new Error('用户操作中'), { requiresReconcile: true });
    };
    const result = await f.inspector.collectBatch(targets);
    assert.match(result[0].error, /账号|验证|用户操作/);
    assert.match(result[1].error, /本轮未检查/);
    assert.equal(f.calls.filter(row => row[0] === 'click').length, variant === 'account' ? 0 : 1);
    assert.ok(!f.calls.some(row => row[1] === 'close'));
    assert.equal(f.sessions(), 1); assert.equal(f.stopped(), 1);
  });
});

test('会话清理断线时结束本轮，不为剩余目标另开窗口', async () => {
  const f = fixture({ failClose: true });
  const results = await f.inspector.collectBatch(targets);
  assert.match(results[0].error, /清理失败/);
  assert.match(results[1].error, /本轮未检查/);
  assert.equal(results[1].proposal, undefined);
  assert.equal(f.sessions(), 1);
  assert.equal(f.stopped(), 1);
  assert.equal(f.calls.filter(args => args[0] === 'click').length, 1);
});
