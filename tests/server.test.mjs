import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { start, stop } from './workbench-http.fixture.mjs';
import { createServer, request } from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { basename, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeState } from '../workbuddy/connector/lib/workspace-model.mjs';
import { newVideo } from '../workbuddy/connector/lib/video-projects.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const temporaryRoot = join(root, '.codex_tmp');
let dir, child, base, port;
before(async () => {
  await mkdir(temporaryRoot, { recursive: true }); dir = await mkdtemp(join(temporaryRoot, 'http-test-'));
  ({ child, base, port } = await start('127.0.0.1', dir));
});
after(async () => {
  await stop(child);
  if (dir) { assert.ok(resolve(dir).startsWith(resolve(temporaryRoot) + sep)); await rm(dir, { recursive: true, force: true }); }
});
async function json(path, options = {}) { const response = await fetch(base + path, options); return { status: response.status, data: await response.json() }; }
test('启动器只复用同版本的工作台，遇到旧版不再另开服务，页面和锁文件与服务标识一致', async t => {
  const {version}=JSON.parse(await readFile(join(root,'package.json'),'utf8'));
  const lock=JSON.parse(await readFile(join(root,'package-lock.json'),'utf8'));
  assert.equal(lock.version,version);
  assert.equal(lock.packages[''].version,version);
  const info=(await json('/api/system')).data;
  assert.equal(info.version,version);
  const main=await fetch(base+'/');
  assert.ok((await main.text()).includes('豆蜂工作台 · v'+version));
  const launch=port=>promisify(execFile)(process.execPath,[join(root,'scripts','start.mjs'),'--no-open'],{
    windowsHide:true,timeout:12000,env:{...process.env,PORT:String(port),DOUFENG_DATA_DIR:dir}
  });
  assert.ok((await launch(port)).stdout.includes(base+'/#home'));
  const requests=[];
  const old=createServer((req,res)=>{
    requests.push([req.method,req.url]);
    res.writeHead(200,{'Content-Type':'application/json'});
    res.end(JSON.stringify({...info,version:'0.0.1'}));
  });
  await new Promise((resolve,reject)=>old.once('error',reject).listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>old.close(resolve)));
  await assert.rejects(launch(old.address().port),error=>{
    assert.equal(error.code,1);
    assert.ok(error.stderr.includes('仍在运行 v0.0.1') && error.stderr.includes('源码为 v'+version));
    assert.match(error.stderr,/保存页面内容.*重新启动/);
    return true;
  });
  assert.deepEqual(requests,[['GET','/api/system']]);
});
test('video studio loads the local action comparison module from the workbench', async () => {
  const studio = await fetch(base + '/video-studio.js');
  assert.equal(studio.status, 200);
  assert.match(await studio.text(), /import\('\.\/video-compare\.js'\)/);
  const compare = await fetch(new URL('./video-compare.js', studio.url));
  assert.equal(compare.status, 200);
  assert.match(compare.headers.get('content-type'), /javascript/);
  assert.equal(await compare.text(), await readFile(join(root, 'public', 'video-compare.js'), 'utf8'));
});
const put = (state, revision) => json('/api/state', { method: 'PUT', headers: { 'Content-Type': 'application/json', ...(revision ? { 'If-Match': revision } : {}) }, body: JSON.stringify(state) });

const originalPostImage = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLttAAAAABJRU5ErkJggg==', 'base64');
const originalPostWrite = (input, revision, method = 'PUT') => json('/api/original-posts', {
  method, headers: { 'Content-Type': 'application/json', ...(revision ? { 'If-Match': revision } : {}) }, body: JSON.stringify(input),
});

test('原创图文 HTTP 读取、版本保护、编辑还原和已提交锁定保留原清单', async () => {
  const batch = join(dir, 'douyin-daily-original', '20261204'), assets = join(batch, 'assets');
  await mkdir(assets, { recursive: true }); await writeFile(join(assets, 'cover.png'), originalPostImage);
  const file = join(batch, 'publication-manifest.json');
  const manifest = { account: { nickname: 'HTTP 测试昵称', displayId: 'public-test', openId: 'PRIVATE_OPEN_ID' }, posts: [
    { id: 'http-draft', title: 'HTTP 原始标题', caption: 'HTTP 原始正文', images: ['assets/cover.png'], coverIndex: 0, status: 'prepared', submitted: false, proposedAt: '2000-01-01T20:00:00+08:00', contentDeclaration: 'ai-generated' },
    { id: 'http-published', title: 'HTTP 已发布', caption: '原回执', images: ['assets/cover.png'], status: 'published', submitted: true, receipt: { verifiedAt: '2026-12-15T04:00:00Z', metrics: { views: 27, likes: 1 }, token: 'PRIVATE_TOKEN' } },
  ] };
  await writeFile(file, JSON.stringify(manifest)); const originalBytes = await readFile(file);
  const first = await json('/api/original-posts'); assert.equal(first.status, 200); assert.equal(first.data.ok, true);
  assert.match(first.data.revision, /^[a-f0-9]{64}$/); assert.deepEqual(first.data.warnings, []);
  const draft = first.data.posts.find(post => post.title === 'HTTP 原始标题'), published = first.data.posts.find(post => post.title === 'HTTP 已发布');
  assert.equal(draft.editable, true); assert.equal(draft.reschedulingRequired, true); assert.equal(draft.aiGenerated, true);
  assert.equal(published.editable, false); assert.equal(published.metrics.views, 27); assert.equal(published.metrics.likes, 1);
  assert.doesNotMatch(JSON.stringify(first.data), /PRIVATE|publication-manifest|assets[\\/]|[A-Z]:\\/);
  const edit = { key: draft.key, title: 'HTTP 本地修改', caption: '正文第一行\n第二行', proposedAt: draft.proposedAt };
  const saved = await originalPostWrite(edit, first.data.revision); assert.equal(saved.status, 200);
  assert.equal(saved.data.posts.find(post => post.key === draft.key).modified, true);
  assert.equal(saved.data.posts.find(post => post.key === draft.key).caption, edit.caption);
  assert.equal((await originalPostWrite({ ...edit, title: '过期覆盖' }, first.data.revision)).status, 409);
  assert.equal((await originalPostWrite({ key: published.key, reset: true }, saved.data.revision)).status, 409);
  assert.deepEqual(await readFile(file), originalBytes);
  const reset = await originalPostWrite({ key: draft.key, reset: true }, saved.data.revision); assert.equal(reset.status, 200);
  assert.equal(reset.data.posts.find(post => post.key === draft.key).title, draft.title);
  assert.equal(reset.data.posts.find(post => post.key === draft.key).modified, false);
  assert.deepEqual(await readFile(file), originalBytes);
});

test('原创图文经上传新建草稿，GET 与 HEAD 封面一致且不会进入已提交状态', async () => {
  const upload = await json('/api/uploads?name=original-cover.png', { method: 'POST', body: originalPostImage }); assert.equal(upload.status, 201);
  const first = await json('/api/original-posts');
  const input = { title: 'HTTP 新建单图', caption: '本地原创图文\n仍需手动发布', proposedAt: '', aiGenerated: true, account: '测试昵称', assetName: basename(upload.data.path) };
  const created = await originalPostWrite(input, first.data.revision, 'POST'); assert.equal(created.status, 201); assert.equal(created.data.ok, true);
  assert.match(created.data.createdKey, /^[A-Za-z0-9_-]+$/);
  const post = created.data.posts.find(post => post.key === created.data.createdKey);
  assert.equal(post.status, 'draft'); assert.equal(post.editable, true); assert.equal(post.submitted, false); assert.equal(post.imageAvailable, true);
  assert.equal(post.coverUrl, `/api/original-posts/${post.key}/cover`); assert.equal(post.account, input.account);
  assert.doesNotMatch(JSON.stringify(created.data), /original-cover\.png|[A-Z]:\\/);
  assert.equal((await originalPostWrite(input, first.data.revision, 'POST')).status, 409);
  const response = await fetch(base + post.coverUrl); assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'image/png'); assert.equal(response.headers.get('content-length'), String(originalPostImage.length));
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff'); assert.equal(response.headers.get('cross-origin-resource-policy'), 'same-origin');
  assert.match(response.headers.get('cache-control'), /no-store/); assert.deepEqual(Buffer.from(await response.arrayBuffer()), originalPostImage);
  const head = await fetch(base + post.coverUrl, { method: 'HEAD' }); assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-length'), String(originalPostImage.length)); assert.equal(head.headers.get('content-type'), 'image/png');
  assert.equal((await head.arrayBuffer()).byteLength, 0);
  const loaded = await json('/api/original-posts'); assert.equal(loaded.data.revision, created.data.revision);
  assert.deepEqual(loaded.data.posts.find(item => item.key === post.key), post);
});

test('原创图文 HTTP 拒绝跨域、非 JSON、过大内容、路径和任意素材输入', async () => {
  const first = await json('/api/original-posts'), revision = first.data.revision;
  const post = first.data.posts.find(item => item.editable);
  const edit = { key: post.key, title: '有效标题', caption: '有效正文', proposedAt: post.proposedAt };
  const headers = { 'Content-Type': 'application/json', 'If-Match': revision };
  for (const method of ['GET', 'POST', 'PUT']) {
    const options = { method, headers: { ...headers, Origin: 'https://example.com' }, ...(method === 'GET' ? {} : { body: JSON.stringify(edit) }) };
    assert.equal((await json('/api/original-posts', options)).status, 403, method);
  }
  assert.equal((await json('/api/original-posts', { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
  assert.equal((await fetch(base + post.coverUrl, { headers: { Origin: 'https://example.com' } })).status, 403);
  assert.equal((await originalPostWrite(edit)).status, 428);
  assert.equal((await json('/api/original-posts', { method: 'PUT', headers: { 'If-Match': revision }, body: JSON.stringify(edit) })).status, 415);
  for (const body of ['{broken', 'null', '[]', '"text"']) assert.equal((await json('/api/original-posts', { method: 'PUT', headers, body })).status, 400, body);
  assert.equal((await json('/api/original-posts', { method: 'PUT', headers, body: JSON.stringify({ ...edit, caption: '字'.repeat(6000) }) })).status, 413);
  assert.equal((await originalPostWrite({ ...edit, title: '' }, revision)).status, 400);
  assert.equal((await originalPostWrite({ ...edit, submitted: true }, revision)).status, 400);
  const creation = { title: '路径测试', caption: '不能读取任意文件', proposedAt: '', aiGenerated: false };
  for (const assetName of ['../package.json', 'uploads/cover.png', join(dir, 'uploads', 'cover.png'), 'cover.png', 'x:secret.png']) {
    const result = await originalPostWrite({ ...creation, assetName }, revision, 'POST');
    assert.equal(result.status, 400, assetName); assert.doesNotMatch(JSON.stringify(result.data), /http-test-|package\.json/);
  }
  for (const path of ['/api/original-posts?path=secret', post.coverUrl + '?path=secret']) assert.equal((await json(path)).status, 400, path);
  for (const path of ['/api/original-posts/unknown/cover', '/api/original-posts/..%2Fpackage.json/cover', '/api/original-posts/%5csecret/cover', '/api/original-posts/unknown']) assert.equal((await json(path)).status, 404, path);
  const missingHead = await fetch(base + '/api/original-posts/unknown/cover', { method: 'HEAD' }); assert.equal(missingHead.status, 404); assert.equal((await missingHead.arrayBuffer()).byteLength, 0);
  assert.equal((await json('/api/original-posts', { method: 'DELETE' })).status, 404);
  assert.equal((await json('/api/original-posts')).data.revision, revision);
});

test('脚本与样式按内容重新验证，HTML、工作区与错误响应均不缓存',async()=>{
  for (const path of ['/startup.js','/app.css','/app.js','/shared/video-covers.mjs']) {
    const response=await fetch(base+path), tag=response.headers.get('etag');
    assert.equal(response.status,200);
    assert.match(tag,/^"[a-f0-9]{64}"$/);
    assert.match(response.headers.get('cache-control'),/private, no-cache, must-revalidate/);
    const bytes=await response.arrayBuffer();
    assert.equal(Number(response.headers.get('content-length')),bytes.byteLength);
    const head=await fetch(base+path,{method:'HEAD'});
    assert.equal(head.headers.get('etag'),tag);
    assert.equal((await head.arrayBuffer()).byteLength,0);
    for(const method of ['GET','HEAD']) {
      const again=await fetch(base+path,{method,headers:{'If-None-Match':'"unknown", W/'+tag}});
      assert.equal(again.status,304);
      assert.equal(again.headers.get('etag'),tag);
      assert.equal((await again.arrayBuffer()).byteLength,0);
    }
    assert.equal((await fetch(base+path,{headers:{'If-None-Match':'"old"'}})).status,200);
  }
  for(const path of ['/','/index.html','/api/state','/not-public.js']) {
    const response=await fetch(base+path,{headers:{'If-None-Match':'*'}});
    assert.match(response.headers.get('cache-control'),/no-store/);
    assert.notEqual(response.status,304);
    await response.arrayBuffer();
  }
  assert.equal((await fetch(base+'/app.js',{method:'POST'})).status,405);
});

test('从首页逐层加载前端模块、延迟面板和样式，每个本地依赖必须可用并返回正确类型',async()=>{
  const html=await (await fetch(base+'/')).text();
  const requests=new Map();
  function add(spec,from) {
    const url=new URL(spec,new URL(from,base));
    assert.equal(url.origin,new URL(base).origin,'需使用本机模块 '+spec);
    if (!requests.has(url.pathname)) requests.set(url.pathname,from);
  }
  for(const [,spec] of html.matchAll(/<(?:script|link)\b[^>]*?\b(?:src|href)=["']([^"']+\.(?:m?js|css)(?:\?[^"']*)?)["']/giu))
    add(spec,'/');
  assert.ok(requests.has('/app.js') && requests.has('/app.css'));
  for(const [path,from] of requests) {
    const response=await fetch(base+path);
    const reference=from+' -> '+path;
    assert.equal(response.status,200,reference);
    const css=path.endsWith('.css');
    assert.match(response.headers.get('Content-Type'),css?/text\/css/:/javascript/,reference);
    const source=await response.text();
    const pattern=css ? /@import\s+(?:url\()?["']([^"']+\.css)["']/gu
      : /\b(?:from\s*|import\s*(?:\(\s*)?)["']((?:\.{0,2}\/)[^"'?\n]+\.m?js)(?:\?[^"']*)?["']/gu;
    for (const [,spec] of source.matchAll(pattern)) add(spec,path);
  }
  for (const file of ['/startup.js','/state-sync.js','/workspace-reconcile.js','/shared/video-covers.mjs','/operations.js','/shop-image-picker.js','/backup-check.js'])
    assert.ok(requests.has(file),file);
});

test('前端模块可读取，运行数据和源码配置不暴露', async () => {
  const schedule = await fetch(base + '/shared/task-schedule.mjs');
  assert.equal(schedule.status, 200); assert.match(schedule.headers.get('Content-Type'), /javascript/);
  assert.match(await schedule.text(), /function\* recurringTaskTimes/);
  assert.match((await fetch(base + '/amazon-workspace.css')).headers.get('Content-Type'), /text\/css/);
  for (const path of ['/amazon-results.js', '/amazon-demand.js', '/amazon-catalog.js', '/shared/amazon-query-report.mjs', '/shared/amazon-report-reader.mjs', '/shared/amazon-top-terms.mjs', '/shared/amazon-pricing-report.mjs', '/shared/amazon-demand.mjs', '/shared/amazon-catalog.mjs', '/amazon-workspace.js', '/shared/amazon-economics.mjs', '/shared/amazon-logistics.mjs', '/shared/amazon-postal-rates.mjs', '/shared/amazon-postage.mjs', '/shared/amazon-delivery.mjs', '/shared/amazon-buyer-value.mjs', '/shared/amazon-storage.mjs', '/shared/amazon-placement.mjs', '/shared/amazon-procurement.mjs', '/shared/amazon-advertising.mjs', '/shared/amazon-launch.mjs', '/shared/amazon-aftersales.mjs', '/shared/amazon-observations.mjs', '/shared/delimited-text.mjs', '/shared/amazon-offer-table.mjs', '/shared/amazon-assessment.mjs', '/shared/amazon-markdown.mjs', '/shared/amazon-portfolio.mjs', '/shared/amazon-price-history.mjs']) {
    const response = await fetch(base + path);
    assert.equal(response.status, 200, path);
    assert.match(response.headers.get('Content-Type'), /javascript/);
  }
  for (const path of ['/', '/app.js', '/shop-workspace.js', '/shop-import.js', '/shop-image-picker.js', '/shop-cards.js', '/workbuddy/connector/lib/shop-products.mjs', '/workbuddy/connector/lib/shop-copy.mjs']) assert.equal((await fetch(base + path)).status, 200, path);
  for (const path of ['/runtime/workbench.json', '/server.mjs', '/package.json']) assert.equal((await fetch(base + path)).status, 404, path);
});

test('自主运营仅在本机使用带版本的白名单操作，模拟消息不可真的启用或暂停计划', async () => {
  const path='/api/autopilot';
  const post=(route,data,revision,extra={})=>json(path+route,{method:'POST',headers:{'Content-Type':'application/json',...(revision?{'If-Match':revision}:{}),...extra},body:JSON.stringify(data)});
  const {data:first}=await json(path);
  assert.equal(first.config.enabled,false);
  assert.equal((await post('/enable',{},undefined)).status,428);
  assert.equal((await post('/enable',{},first.revision,{Origin:'https://example.com'})).status,403);
  assert.equal((await post('/configure',{enabled:true},first.revision)).status,400);
  assert.equal((await post('/publish',{},first.revision)).status,404);
  assert.equal((await post('/run',{command:'anything'},first.revision)).status,400);
  assert.equal((await post('/configure',{brief:'a'.repeat(18000)},first.revision)).status,413);
  const {data:s}=await post('/configure',{topics:['生活记录'],time:'23:59',mode:'rules',format:'post'},first.revision);
  assert.deepEqual(s.config.topics,['生活记录']);
  assert.equal((await post('/enable',{},first.revision)).status,409);
  const {data:preview}=await post('/simulate',{text:'运营 暂停'});
  assert.equal(preview.simulated,true); assert.match(preview.reply,/模拟/);
  assert.equal((await json(path)).data.revision,s.revision);
  assert.equal((await json(path+'/media/00000000-0000-4000-8000-000000000000/poster')).status,404);
  assert.equal((await json(path+'?secret=1')).status,400);
  for(const asset of ['/autopilot.js','/autopilot.css'])assert.equal((await fetch(base+asset)).status,200);
});
test('拒绝外部 Origin 和伪造 Host', async () => {
  assert.equal((await json('/api/state', { headers: { Origin: 'https://example.com' } })).status, 403);
  // Fetch rewrites Host; use the HTTP client to exercise a real forged header.
  const status = await new Promise((resolve, reject) => { const req = request(base + '/api/state', { headers: { Host: 'example.com' } }, res => { res.resume(); resolve(res.statusCode); }); req.on('error', reject); req.end(); });
  assert.equal(status, 403);
});
test('允许三种本机地址的 Origin', async () => {
  for (const host of ['127.0.0.1', 'localhost', '[::1]']) assert.equal((await json('/api/state', { headers: { Origin: `http://${host}:${port}` } })).status, 200, host);
});
test('保存需要版本且拒绝无效输入', async () => {
  assert.equal((await put(normalizeState())).status, 428);
  assert.equal((await put({ products: [{ id: 'a', title: '商品', cost: '-1' }] }, 'missing')).status, 400);
});
test('保存、过期版本拒绝、手动备份、恢复保护完整闭环', async () => {
  const initial = await json('/api/state');
  const saved = await put(normalizeState({ account: '备份状态' }), initial.data.revision); assert.equal(saved.status, 200);
  const backup = await json('/api/backups', { method: 'POST', body: JSON.stringify({ label: 'HTTP 验证' }) }); assert.equal(backup.status, 201);
  const newer = await put(normalizeState({ account: '较新状态' }), saved.data.revision); assert.equal(newer.status, 200);
  const oldManual=await json('/api/backups',{method:'POST',headers:{'If-Match':saved.data.revision},body:'{}'});
  assert.equal(oldManual.status,409);
  const preview=await json('/api/backups/'+backup.data.backup.id);
  assert.match(preview.data.backupRevision,/^[a-f0-9]{64}$/);
  const restoreInput=input=>json('/api/backups/restore',{method:'POST',headers:{'If-Match':newer.data.revision},
    body:JSON.stringify({id:backup.data.backup.id,...input})});
  assert.equal((await restoreInput({backupRevision:'changed'})).status,409);
  assert.equal((await restoreInput({state:{}})).status,400);
  assert.equal((await json('/api/backups')).data.backups.some(row=>row.kind==='restore'),false);
  const previous=patch=>json('/api/state/previous',{headers:{'If-Match':saved.data.revision,'Sec-Fetch-Site':'same-origin',...patch}});
  assert.equal((await previous({'Sec-Fetch-Site':'cross-site'})).status,403);
  assert.equal((await previous({'If-Match':'missing'})).status,400);
  assert.equal((await previous({'If-Match':'0'.repeat(64)})).data.state,null);
  assert.equal((await previous()).data.state.account,'备份状态');
  assert.equal((await json('/api/state')).data.revision,newer.data.revision);
  assert.equal((await put(normalizeState({ account: '过期覆盖' }), saved.data.revision)).status, 409);
  const restored = await json('/api/backups/restore', { method: 'POST', headers: { 'If-Match': newer.data.revision }, body: JSON.stringify({ id: backup.data.backup.id }) });
  assert.equal(restored.status, 200); assert.equal(restored.data.state.account, '备份状态');
  const list = (await json('/api/backups')).data.backups;
  const protection = list.find(b => b.kind === 'restore'); assert.ok(protection);
  assert.equal((await json(`/api/backups/${protection.id}`)).data.backup.state.account, '较新状态');
});

test('工作区常规写入在版本锁内保留提交记录、视频身份和归档关联，拒绝写入不前移版本',async()=>{
  const first=await json('/api/state');
  const draft={id:'guarded',format:'视频',platform:'douyin',title:'原版',asset:'one.mp4',
    localVideo:{sha256:'1'.repeat(64)},platformWorkId:'12345',contentDeclaration:'ai-generated'};
  const state=normalizeState({drafts:[draft]});
  const saved=await put(state,first.data.revision);
  assert.equal(saved.status,200);
  for (const change of [{platform:'bilibili'},{asset:'two.mp4'},{format:'图文'},{localVideo:{sha256:'2'.repeat(64)}},
      {platformWorkId:undefined},{contentDeclaration:undefined}]) {
    assert.equal((await put({...state,drafts:[{...draft,...change}]},saved.data.revision)).status,409);
  }
  assert.equal((await json('/api/state')).data.revision,saved.data.revision);
  const edited=await put({...state,drafts:[{...draft,caption:'补记说明'}]},saved.data.revision);
  assert.equal(edited.status,200);
  const recycled=await put({...state,drafts:[],trash:[{id:'stash',collection:'drafts',item:draft}]},edited.data.revision);
  assert.equal(recycled.status,200);
  assert.equal((await put({...state,drafts:[{...draft,asset:'other.mp4'}]},recycled.data.revision)).status,409);
  assert.equal((await put(state,recycled.data.revision)).status,200);
});
test('错误的 JSON 与导入数据返回 400', async () => {
  assert.equal((await json('/api/backups', { method: 'POST', body: '{broken' })).status, 400);
  const revision = (await json('/api/state')).data.revision;
  assert.equal((await json('/api/backups/restore', { method: 'POST', headers: { 'If-Match': revision }, body: JSON.stringify({ state: { products: 'bad' } }) })).status, 400);
  assert.equal((await json('/api/backups/restore', { method: 'POST', headers: { 'If-Match': revision }, body: '{}' })).status, 400);
});

test('视频参考、分镜素材与验收记录经 HTTP 保存及备份恢复后完整保留', async () => {
  const current = await json('/api/state');
  const project = {
    ...newVideo('kitten'), id: 'quality-http-project',
    referenceVideo: 'https://example.com/reference-video',
    characterReference: 'D:/reference/cat.png',
    visualIdentity: '同一只橘白猫，粉色发夹始终在左耳',
  };
  project.shots[0] = {
    ...project.shots[0], referenceImage: 'D:/reference/shot-1.png',
    asset: 'D:/renders/shot-1.mp4', reviewStatus: 'rejected', reviewNotes: '第 2 秒发夹消失',
  };
  const state = normalizeState({ ...current.data.state, videos: [project] });
  const saved = await put(state, current.data.revision);
  assert.equal(saved.status, 200);
  const loaded = await json('/api/state');
  assert.deepEqual(loaded.data.state.videos[0], project);
  const backup = await json('/api/backups', { method: 'POST', body: JSON.stringify({ label: '镜头质量记录' }) });
  assert.equal(backup.status, 201);
  const modified = structuredClone(state);
  modified.videos[0].shots[0].reviewNotes = '修改后的备注';
  const newer = await put(modified, loaded.data.revision);
  assert.equal(newer.status, 200);
  const restored = await json('/api/backups/restore', {
    method: 'POST', headers: { 'If-Match': newer.data.revision },
    body: JSON.stringify({ id: backup.data.backup.id }),
  });
  assert.equal(restored.status, 200);
  assert.deepEqual(restored.data.state.videos[0], project);
});

test('JSON 非对象和非法回采链接返回 400，不产生服务器错误', async () => {
  for (const path of ['/api/backups', '/api/backups/restore', '/api/jobs', '/api/browser-skill/execute']) {
    for (const body of ['null', '[]', '"bad"', '12']) {
      const result = await json(path, { method: 'POST', headers: { 'If-Match': 'missing' }, body });
      assert.equal(result.status, 400, `${path}: ${body}`);
    }
  }
  assert.equal((await json('/api/jobs', { method: 'POST', body: JSON.stringify({ url: 'bad-url', nextRunAt: new Date().toISOString(), extractor: 'account' }) })).status, 400);
});
test('图片上传、范围预览和路径隔离', async () => {
  const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLttAAAAABJRU5ErkJggg==', 'base64');
  const uploaded = await json('/api/uploads?name=sample.png', { method: 'POST', body: bytes }); assert.equal(uploaded.status, 201);
  const path = '/api/media?path=' + encodeURIComponent(uploaded.data.path);
  const response = await fetch(base + path); assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
  const range = await fetch(base + path, { headers: { Range: 'bytes=0-7' } }); assert.equal(range.status, 206); assert.equal((await range.arrayBuffer()).byteLength, 8);
  assert.equal((await fetch(base + path, { headers: { Range: 'bytes=99999-' } })).status, 416);
  assert.equal((await json('/api/media?path=' + encodeURIComponent(join(root, 'package.json')))).status, 403);
});
test('逐镜预览可核对本机文件的内容，错误版本、其他站点和范围请求均不提供核对结果', async () => {
  const {createHash}=await import('node:crypto');
  const {writeFile}=await import('node:fs/promises');
  const body=Buffer.from('0000ftypisom0000local-preview');
  const {status,data}=await json('/api/uploads?name=review.mp4',{method:'POST',body});
  assert.equal(status,201);
  const file=base+'/api/media?path='+encodeURIComponent(data.path);
  const digest=createHash('sha256').update(body).digest('hex');
  const headers={'Sec-Fetch-Site':'same-origin','X-Doufeng-Video-Size':String(body.length),'X-Doufeng-Video-Sha256':digest};
  const read=extra=>fetch(file,{method:'HEAD',headers:{...headers,...extra}});
  const ok=await read();
  assert.equal(ok.status,200);
  assert.equal(ok.headers.get('x-doufeng-video-verified'),'1');
  assert.equal(ok.headers.get('content-length'),String(body.length));
  assert.equal((await read({'Sec-Fetch-Site':'cross-site'})).status,403);
  assert.equal((await read({Range:'bytes=0-1'})).status,400);
  assert.equal((await read({'X-Doufeng-Video-Size':'2'})).status,409);
  assert.equal((await read({'X-Doufeng-Video-Sha256':'bad'})).status,400);
  const preview=await fetch(file,{headers:{Range:'bytes=0-2'}});
  assert.equal(preview.status,206);
  assert.equal(preview.headers.get('x-doufeng-video-verified'),null);
  assert.equal((await preview.arrayBuffer()).byteLength,3);
  assert.ok(resolve(data.path).startsWith(resolve(dir)+sep));
  await writeFile(data.path,Buffer.alloc(body.length,123));
  const mismatch=await read();
  assert.equal(mismatch.status,409);
  assert.equal(mismatch.headers.get('x-doufeng-video-verified'),null);
});

test('伪装成图片的文本不会作为图片保存', async () => {
  assert.equal((await json('/api/uploads?name=fake.png', { method: 'POST', body: 'this is not an image' })).status, 400);
});
test('IPv6 本机模式可以正常访问', async t => {
  let instance;
  try { instance = await start('::1', join(dir, 'ipv6')); }
  catch (error) { if (['EAFNOSUPPORT', 'EADDRNOTAVAIL'].includes(error.code)) { t.skip('本机未启用 IPv6'); return; } throw error; }
  try { assert.equal((await fetch(instance.base + '/api/system')).status, 200); }
  finally { await stop(instance.child); }
});
