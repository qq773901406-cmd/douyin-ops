// Optional integration check. Headless, temporary browser profile, only inline
// fixture HTML. No app server, platform, credentials or actual submission.
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { inspectCreatorDOM } from '../server/douyin-publisher.mjs';
import { inspectPublishSettingsDOM, preparePublicationSettings } from '../server/douyin-publish-settings.mjs';

const browser = await chromium.launch({
  headless: true,
  ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: process.env.CHROME_CHANNEL || 'chrome' })
});
try {
  const context = await browser.newContext({ serviceWorkers: 'block' });
  await context.route('**/*', route => route.abort());
  const page = await context.newPage();
  page.setDefaultTimeout(3000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const inspect = () => page.evaluate(inspectCreatorDOM);
  const fixture = `<span>抖音号：local-test</span>
    <input placeholder="填写作品标题" value="上传失败">
    <div contenteditable="true"><p>上传成功</p><p>正在转码</p><p>抖音号：different</p>
      <span class="toast">发布成功</span><div role="alert">上传失败</div><div>上传视频</div></div>
    <label><input type="radio" checked>公开</label><label><input type="radio" checked>立即发布</label>
    <label><input type="checkbox" checked>不同时发布</label>
    <div hidden><button>发布</button><div role="alert">发布成功</div></div>
    <button id="publish">发布</button><div id="status"></div>`;
  await page.setContent(fixture);
  const neutral = await inspect();
  assert.deepEqual(neutral.accountIds, ['local-test']);
  assert.equal(neutral.uploaded, false);
  assert.equal(neutral.uploading, false);
  assert.equal(neutral.validationError, '');
  assert.equal(neutral.success, '');
  assert.equal(neutral.upload, null);
  assert.equal(neutral.publicVisible && neutral.immediateVisible, true);
  assert.equal(await page.locator(neutral.publish).getAttribute('id'), 'publish');
  assert.equal(neutral.title.value, '上传失败');
  assert.ok(neutral.caption.value.includes('抖音号：different'));
  const setStatus = body => page.locator('#status').evaluate((el, html) => { el.innerHTML = html; }, body);
  await setStatus('<label><input type="file" hidden>上传视频</label>');
  assert.equal(await page.locator((await inspect()).upload).textContent(), '上传视频');
  await setStatus('<button>更换视频</button><span>转码中 56%</span>');
  assert.equal((await inspect()).uploading, true);
  await setStatus('<button>更换视频</button><span role="status">上次发布成功后有新评论</span>');
  const ready = await inspect();
  assert.equal(ready.uploaded, true);
  assert.equal(ready.uploading, false);
  assert.equal(ready.success, '');
  await setStatus('<span role="status">视频提交成功，等待审核</span>');
  assert.equal((await inspect()).success, '提交成功');
  await setStatus('<span role="alert">失败，private text</span>');
  assert.ok((await inspect()).validationError);
  assert.doesNotMatch((await inspect()).validationError, /private/);
  await setStatus('<label><input type="radio" checked>仅自己可见</label>');
  assert.equal((await inspect()).publicVisible, false);
  await setStatus('<div role="dialog">扫码验证</div>');
  assert.equal((await inspect()).needsHuman, true);
  await setStatus('<button>发布</button>');
  assert.equal((await inspect()).publish, null);

  const cover = title => `<div class="coverControl-test">
    <div class="cover-frame"><div class="background-test">
      <img alt="" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='16' height='16'/%3E">
      <div hidden class="title-test">编辑封面</div>
    </div></div><div class="cover-tip-test">${title}</div></div>`;
  await page.setContent(fixture + cover('竖封面3:4') + cover('横封面4:3') + `
    <button id="unrelated">确定</button>
    <div class="selectText-test">请选择自主声明</div>
    <div role="dialog" hidden>
      <label><input type="radio" name="kind">内容由 AI 生成</label>
      <button>确定</button>
    </div>`);
  await page.evaluate(() => {
    const entry = document.querySelector('.selectText-test');
    const dialog = document.querySelector('[role="dialog"]');
    entry.onclick = () => { dialog.hidden = false; };
    dialog.querySelector('button').onclick = () => {
      if (!dialog.querySelector('input').checked) throw Error('declaration not selected');
      entry.textContent = '内容由 AI 生成';
      dialog.hidden = true;
    };
    document.querySelector('#publish').onclick = document.querySelector('#unrelated').onclick = () => {
      throw Error('unexpected click');
    };
  });
  const observed = async () => ({
    ...await inspect(),
    // Simulate the editor route in memory only. No network navigation.
    url: 'https://creator.douyin.com/creator-micro/content/post/video',
    settings: await page.evaluate(inspectPublishSettingsDOM)
  });
  const actions = [];
  const publisher = {
    page: observed,
    waitPage: async (_, condition) => {
      const state = await observed();
      assert.ok(condition(state), 'the next state must be observable');
      return state;
    },
    command: async args => {
      assert.equal(args[0], 'click');
      const target = page.locator(args[args.indexOf('--selector') + 1]);
      actions.push(await target.innerText());
      await target.click();
    }
  };
  const outcome = await preparePublicationSettings(publisher, 'fixture', { accountId: 'local-test', contentDeclaration: 'ai-generated' });
  assert.deepEqual(actions, ['请选择自主声明', '内容由 AI 生成', '确定']);
  assert.equal(outcome.contentDeclaration, 'ai-generated');
  assert.equal(outcome.covers, 'confirmed-existing');
  assert.deepEqual(errors, []);
  console.log('Creator DOM fixture passed: form, upload, identity, visibility, covers, declaration and receipt.');
} finally {
  await browser.close();
}
