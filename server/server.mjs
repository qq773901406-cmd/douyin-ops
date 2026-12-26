import { createServer } from 'node:http';
import { GrowthAdvisor } from './growth-advisor.mjs';
import { createPhoneReview } from './phone-review.mjs';
import { readFile, mkdir, access } from 'node:fs/promises';
import { extname, resolve, sep, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { receiveMedia, serveMedia } from './media-service.mjs';
import { browserSkillStatus, executeBrowserSkill } from './browser-skill-adapter.mjs';
import { JsonStore } from '../workbuddy/connector/lib/json-store.mjs';
import { normalizeState } from '../workbuddy/connector/lib/workspace-model.mjs';
import { BackupStore } from '../workbuddy/connector/lib/backup-store.mjs';
import { AutomationService } from './automation-service.mjs';
import { DailyProduction } from './daily-production.mjs';
import { DouyinInspector } from './douyin-inspector.mjs';
import { DouyinTracking } from './douyin-tracking.mjs';
import { assertDouyinVideoDraft } from '../shared/publish-target.mjs';
import { OperationsService } from './operations-service.mjs';
import { PetVideoPipeline } from './pet-video-pipeline.mjs';
import { ensureProjectLocalModel } from '../lib/local-model-runtime.mjs';
import { SuperagentService } from '../integrations/dingtalk-superagent/service.mjs';
import { WorkflowService } from '../integrations/dingtalk-superagent/workflow-service.mjs';
import { DouyinOpenCli } from './douyin-open-cli.mjs';
import { DouyinCliConsole } from './douyin-cli-console.mjs';
import { createOriginalPosts } from './original-posts.mjs';
import { listCoastCandidates } from './coast-series.mjs';
import { AutopilotService } from './autopilot-service.mjs';
import { TodayDesk } from './today-desk.mjs';
import { createOpsAssistant } from '../integrations/dingtalk-superagent/ops-assistant.mjs';
import { DingTalkStream } from '../integrations/dingtalk-superagent/stream-client.mjs';

const root = resolve(fileURLToPath(new URL('../', import.meta.url)));
const { version } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
const runtimeDir = resolve(process.env.DOUFENG_DATA_DIR || join(root, 'runtime'));
const uploadDir = join(runtimeDir, 'uploads');
const stateFile = join(runtimeDir, 'workbench.json');
const jobsFile = join(runtimeDir, 'jobs.json');
const activityFile = join(runtimeDir, 'activity.json');
const workbuddyConfig = join(root, 'workbuddy', 'connector', 'connector-meta.json');
const host = process.env.HOST || '127.0.0.1';
const port = Number(process.env.PORT || 4174);
if (!['127.0.0.1', 'localhost', '::1'].includes(host) || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error('个人版本仅支持本机地址，PORT 必须是 1–65535 的整数。');
const address = `http://${host === '::1' ? '[::1]' : host}:${port}`;
const localHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`]);
const localOrigins = new Set([...localHosts].map(value => `http://${value}`));
const types = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml' };
const stateStore = new JsonStore(stateFile, normalizeState(), normalizeState, { snapshots: true });
const backups = new BackupStore(join(runtimeDir, 'backups'));
const validateList = value => { if (!Array.isArray(value)) throw new Error('数据文件必须是列表。'); return value; };
const jobsStore = new JsonStore(jobsFile, [], validateList);
const activityStore = new JsonStore(activityFile, [], validateList);
const automation = new AutomationService(runtimeDir);
const dailyProduction = new DailyProduction(runtimeDir, stateStore, automation);
const douyinInspector = new DouyinInspector({ publisher: automation.publisher });
const douyinTracking = new DouyinTracking(runtimeDir, {
  workspace: stateStore, automation, dailyProduction,
  inspect: target => douyinInspector.inspect(target),
  discover: target => douyinInspector.discover(target),
  collectBatch: targets => douyinInspector.collectBatch(targets),
});
const operations = new OperationsService(runtimeDir, { workspace: stateStore, automation, dailyProduction, tracking: douyinTracking, jobsStore });
const superagent = new SuperagentService(runtimeDir);
const douyinOpen = new DouyinOpenCli();
const douyinConsole = new DouyinCliConsole({ runtimeDir, cli: douyinOpen });
const originals = createOriginalPosts({ runtimeDir });
const autopilot = new AutopilotService(runtimeDir,{workspace:stateStore,originals,automation,dailyProduction,douyinOpen});
const advisor=new GrowthAdvisor(runtimeDir,{autopilot,douyinOpen,tracking:douyinTracking});
autopilot.advisor=advisor;
const todayDesk=new TodayDesk(autopilot);
const phoneReview=createPhoneReview({autopilot,workspace:stateStore,advisor});
const opsAssistant = createOpsAssistant({runtimeDir,autopilot});
const opsMessage = opsAssistant.createStreamHandler();
const development = new WorkflowService(runtimeDir, {
  streamFactory: options => new DingTalkStream({
    ...options, onMessage: (message,context) => /^运营(?:\s+|[：:]\s*|$)/.test(message.text)
      ? opsMessage(message) : options.onMessage(message,context),
  }),
});
dailyProduction.petPipeline = new PetVideoPipeline(runtimeDir, { workspace: stateStore, content: operations.content, text: operations.text, media: operations.media });
const publicFiles = new Set(['index.html', 'app.css', 'app.js', 'state-sync.js', 'video-studio.js', 'workbuddy/connector/lib/workspace-model.mjs', 'workbuddy/connector/lib/video-projects.mjs']);
for (const file of ['product.css', 'workspace-ui.js', 'content-library.js', 'publish-planner.js', 'data-center.js', 'dashboard.js', 'legacy-pages.js', 'workbuddy/connector/lib/workspace-actions.mjs']) publicFiles.add(file);
for (const file of ['shop-workspace.js', 'shop-import.js', 'shop-cards.js', 'shop.css', 'workbuddy/connector/lib/shop-products.mjs', 'workbuddy/connector/lib/shop-copy.mjs']) publicFiles.add(file);
for (const file of ['amazon-results.js', 'amazon-demand.js', 'amazon-catalog.js', 'shared/amazon-query-report.mjs', 'shared/amazon-report-reader.mjs', 'shared/amazon-top-terms.mjs', 'shared/amazon-pricing-report.mjs', 'shared/amazon-demand.mjs', 'shared/amazon-catalog.mjs', 'amazon-workspace.js', 'amazon-workspace.css', 'shared/amazon-economics.mjs', 'shared/amazon-logistics.mjs', 'shared/amazon-postal-rates.mjs', 'shared/amazon-postage.mjs', 'shared/amazon-delivery.mjs', 'shared/amazon-buyer-value.mjs', 'shared/amazon-storage.mjs', 'shared/amazon-placement.mjs', 'shared/amazon-procurement.mjs', 'shared/amazon-advertising.mjs', 'shared/amazon-launch.mjs', 'shared/amazon-aftersales.mjs', 'shared/amazon-observations.mjs', 'shared/delimited-text.mjs', 'shared/amazon-offer-table.mjs', 'shared/amazon-assessment.mjs', 'shared/amazon-markdown.mjs', 'shared/amazon-portfolio.mjs', 'shared/amazon-price-history.mjs']) publicFiles.add(file);
publicFiles.add('shop-editor-cache.js');
publicFiles.add('shop-image-picker.js');
for (const file of ['automation.js', 'automation.css', 'automation-model.mjs']) publicFiles.add(file);
publicFiles.add('daily-production.js');
publicFiles.add('douyin-tracking.js');
publicFiles.add('shared/automation-model.mjs');
publicFiles.add('shared/publish-target.mjs');
publicFiles.add('operations.js');
publicFiles.add('operations-form.js');
publicFiles.add('superagent-panel.js');
publicFiles.add('douyin-open-panel.js');
publicFiles.add('douyin-cli-console.js');
publicFiles.add('douyin-cli-console.css');
publicFiles.add('autopilot.js');
publicFiles.add('autopilot.css');
publicFiles.add('growth.css');
publicFiles.add('growth.js');
publicFiles.add('workspace-navigation.js');
publicFiles.add('editor-desk.js');
publicFiles.add('today-desk.js');
for(const file of ['advisor.js','advisor.css','advisor-lab.js','advisor-lab.css','growth-report.js','phone-pair.js','phone-pair.css'])publicFiles.add(file);
for(const file of ['growth-game.html','growth-game.js','growth-game.css'])publicFiles.add(file);
for (const file of ['coast.html','coast.js','coast.css','coast-world.js','coast-race.js','coast-car.js','coast-land.js','coast-city.js','coast-sound.js','vendor/three.module.min.js','vendor/three-LICENSE.txt']) publicFiles.add(file);
for (const file of ['studio.css', 'pulse.css', 'icons.js', 'pulse-model.js', 'editorial.js', 'editorial-model.js', 'post-editor.js', 'post-pack.js']) publicFiles.add(file);
// Keep browser URLs stable while serving only explicitly allowed source files.
const publicPaths = new Map([...publicFiles].map(file => [file, resolve(root,
  file.startsWith('workbuddy/') || file.startsWith('shared/') ? file
    : file === 'automation-model.mjs' ? 'shared/automation-model.mjs'
    : join('public', file))]));

await mkdir(uploadDir, { recursive: true });

async function exists(path) { try { await access(path); return true; } catch { return false; } }
function sendJson(res, status, value) { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }); res.end(JSON.stringify(value)); }
async function bodyJson(req, maxBytes = 8 * 1024 * 1024) {
  const chunks = []; let size = 0;
  for await (const chunk of req) { size += chunk.length; if (size > maxBytes) throw Object.assign(new Error('请求内容过大。'), { status: 413 }); chunks.push(chunk); }
  const value = Buffer.concat(chunks).toString('utf8');
  let parsed;
  try { parsed = value ? JSON.parse(value) : {}; }
  catch { throw Object.assign(new Error('JSON 格式不正确。'), { status: 400 }); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw Object.assign(new Error('请求必须是 JSON 对象。'), { status: 400 });
  return parsed;
}
function sameOrigin(req) { return !req.headers.origin || localOrigins.has(req.headers.origin); }
async function trackingSnapshot() {
  return { ...(await douyinTracking.snapshot()), targets: await douyinTracking.targets() };
}
async function addActivity(entry) {
  await activityStore.update(activity => {
    activity.push({ id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, at: new Date().toISOString(), ...entry });
    if (activity.length > 200) activity.splice(0, activity.length - 200);
  });
}

const server = createServer(async (req, res) => {
  if (!localHosts.has(req.headers.host)) { sendJson(res, 403, { ok: false, message: '仅允许通过本机工作台地址访问。' }); return; }
  let url;
  try { url = new URL(req.url || '/', address); } catch { sendJson(res, 400, { ok: false, message: '请求地址无效。' }); return; }
  if (url.pathname.startsWith('/api/')) {
    if (!sameOrigin(req)) { sendJson(res, 403, { ok: false, message: '请求来源不受信任。' }); return; }
    try {
      if(url.pathname.startsWith('/api/phone-review')){
        await phoneReview.local(req,res,url);return;
      }
      if(url.pathname==='/api/advisor'){
        if(req.headers['sec-fetch-site']==='cross-site'||url.search){sendJson(res,403,{ok:false,message:'仅限本机工作台。'});return;}
        if(req.method==='GET'){sendJson(res,200,{ok:true,...await advisor.snapshot()});return;}
        if(req.method!=='POST'||!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type']||'')){
          sendJson(res,415,{ok:false,message:'请使用工作台提交操作。'});return;
        }
        const input=await bodyJson(req,2*1024*1024+4096);
        if(!['previewCreator','importCreator','experiment'].includes(input.action)&&Buffer.byteLength(JSON.stringify(input))>4096){
          sendJson(res,413,{ok:false,message:'请求内容过大。'});return;
        }
        const result=await advisor.act(input,req.headers['if-match']);
        sendJson(res,200,{ok:true,...result});return;
      }
      if (url.pathname === '/api/autopilot' || url.pathname.startsWith('/api/autopilot/')) {
        const route=url.pathname.slice('/api/autopilot'.length);
        if(req.headers['sec-fetch-site']==='cross-site')throw Object.assign(new Error('请求来源不受信任。'),{status:403});
        if(url.search)throw Object.assign(new Error('不接受额外参数。'),{status:400});
        if(req.method==='GET'&&!route){sendJson(res,200,{ok:true,...await autopilot.snapshot()});return;}
        if(req.method==='GET'&&route==='/today'){sendJson(res,200,{ok:true,...await todayDesk.view()});return;}
        if(req.method==='GET'&&route==='/home'){
          const home=await autopilot.home();
          const advice=await advisor.brief(home.account).catch(()=>({error:true}));
          sendJson(res,200,{ok:true,...home,advice});return;
        }
        if(req.method==='GET'&&route==='/readiness'){sendJson(res,200,{ok:true,...await autopilot.readiness()});return;}
        const media=/^\/media\/([a-f0-9-]{36})\/(poster|video)$/.exec(route);
        if(media&&['GET','HEAD'].includes(req.method)){
          const {bytes}=await autopilot.media(media[1],media[2]);
          const headers={'Content-Type':media[2]==='poster'?'image/png':'video/mp4','Accept-Ranges':'bytes','X-Content-Type-Options':'nosniff','Cache-Control':'private, no-store','Cross-Origin-Resource-Policy':'same-origin'};
          const range=req.headers.range;
          let start=0,end=bytes.length-1;
          if(range){
            const m=/^bytes=(\d*)-(\d*)$/.exec(range);
            if(m && m[1]){start=Number(m[1]);if(m[2])end=Math.min(end,Number(m[2]));}
            else if(m && m[2])start=Math.max(0,bytes.length-Number(m[2]));
            if(!m||(!m[1]&&!m[2])||start>end||!Number.isSafeInteger(start)||!Number.isSafeInteger(end)){res.writeHead(416,{'Content-Range':'bytes */'+bytes.length}).end();return;}
            headers['Content-Range']=`bytes ${start}-${end}/${bytes.length}`;
          }
          res.writeHead(range?206:200,{...headers,'Content-Length':end-start+1});
          res.end(req.method==='HEAD'?undefined:bytes.subarray(start,end+1));return;
        }
        if(req.method==='POST' && ['/configure','/enable','/pause','/run','/cancel','/review','/handoff','/simulate','/growth','/coast-candidates','/refine','/today'].includes(route)){
          if(!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type']||''))throw Object.assign(new Error('只支持 JSON。'),{status:415});
          const input=await bodyJson(req,16384),revision=req.headers['if-match'];
          if(route==='/today'){
            const cancel=new AbortController();
            res.once('close',()=>cancel.abort());
            const result=await todayDesk.decide(input,revision,cancel.signal);
            if(!res.destroyed)sendJson(res,result.stage==='revising'?202:200,{ok:true,...result});
            return;
          }
          if(route==='/refine'){
            const cancel=new AbortController();
            res.once('close',()=>cancel.abort());
            const result=await autopilot.editor.suggest(input,revision,cancel.signal);
            if(!res.destroyed)sendJson(res,200,{ok:true,...result});
            return;
          }
          if(route==='/coast-candidates'){
            const result=await listCoastCandidates(autopilot,input,revision);
            sendJson(res,200,{ok:true,...result});return;
          }
          if(route==='/simulate'){
            if(typeof input.text!=='string'||input.text.length>600||Object.keys(input).length!==1)throw Object.assign(new Error('请输入一条模拟指令。'),{status:400});
            const preview=await opsAssistant.simulate(input.text);
            sendJson(res,200,{ok:true,reply:preview.reply,simulated:true});return;
          }
          const method=route.slice(1);
          const toggle=['enable','pause'].includes(method);
          if(toggle&&Object.keys(input).length)throw Object.assign(new Error('此操作不接受额外参数。'),{status:400});
          const result=toggle?await autopilot[method](revision):await autopilot[method](input,revision);
          sendJson(res,method==='run'?202:200,{ok:true,...result});return;
        }
        sendJson(res,404,{ok:false,message:'没有这个运营操作。'});return;
      }
      if (url.pathname === '/api/original-posts' || url.pathname.startsWith('/api/original-posts/')) {
        const route = url.pathname.slice('/api/original-posts'.length);
        if (req.headers['sec-fetch-site'] === 'cross-site') throw Object.assign(new Error('请求来源不受信任。'), { status: 403 });
        if (url.search) throw Object.assign(new Error('不接受额外查询参数。'), { status: 400 });
        if (!route && req.method === 'GET') { sendJson(res, 200, { ok: true, ...await originals.snapshot() }); return; }
        const cover = /^\/([a-zA-Z0-9_-]+)\/cover$/.exec(route);
        if (cover && ['GET', 'HEAD'].includes(req.method)) {
          const { bytes, contentType } = await originals.image(cover[1]);
          res.writeHead(200, { 'Content-Type': contentType, 'Content-Length': bytes.length, 'Cache-Control': 'private, no-store',
            'X-Content-Type-Options': 'nosniff', 'Cross-Origin-Resource-Policy': 'same-origin', 'Content-Security-Policy': "default-src 'none'" });
          res.end(req.method === 'HEAD' ? undefined : bytes); return;
        }
        if (!route && ['POST', 'PUT'].includes(req.method)) {
          if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) throw Object.assign(new Error('仅接受 JSON 格式。'), { status: 415 });
          const revision = req.headers['if-match'];
          if (typeof revision !== 'string') throw Object.assign(new Error('请先读取最新图文版本。'), { status: 428 });
          const input = await bodyJson(req, 16 * 1024);
          const created = req.method === 'POST';
          const snapshot = created ? await originals.create(input, revision) : await originals.save(input, revision);
          sendJson(res, created ? 201 : 200, { ok: true, ...snapshot }); return;
        }
        sendJson(res, 404, { ok: false, message: '没有这个图文操作。' }); return;
      }
      if (url.pathname === '/api/douyin-console' || url.pathname.startsWith('/api/douyin-console/')) {
        if (req.headers['sec-fetch-site'] === 'cross-site') throw Object.assign(new Error('请求来源不受信任。'), { status: 403 });
        if (url.search) throw Object.assign(new Error('此接口不接受查询参数。'), { status: 400 });
        const route = url.pathname.slice('/api/douyin-console'.length);
        if (req.method === 'GET' && route === '/catalog') { sendJson(res, 200, { ok: true, ...(await douyinConsole.catalog()) }); return; }
        if (req.method === 'GET' && route === '/history') { sendJson(res, 200, { ok: true, ...(await douyinConsole.history()) }); return; }
        if (req.method === 'POST' && ['/run', '/prepare', '/confirm'].includes(route)) {
          if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) throw Object.assign(new Error('此接口只接受 JSON 请求。'), { status: 415 });
          const input = await bodyJson(req, 256 * 1024);
          const allowed = route === '/confirm' ? ['confirmationId', 'confirmed'] : ['action', 'input'];
          if (Object.keys(input).some(key => !allowed.includes(key))) throw Object.assign(new Error('请求包含未知字段。'), { status: 400 });
          if (route !== '/confirm' && (typeof input.action !== 'string' || !input.input || typeof input.input !== 'object' || Array.isArray(input.input))) throw Object.assign(new Error('请选择功能并填写参数。'), { status: 400 });
          if (route === '/confirm' && (typeof input.confirmationId !== 'string' || input.confirmed !== true)) throw Object.assign(new Error('请先核对方案，再明确确认执行。'), { status: 400 });
          const result = route === '/run' ? await douyinConsole.run(input) : route === '/prepare' ? await douyinConsole.prepare(input) : await douyinConsole.confirm(input);
          sendJson(res, 200, { ok: true, ...result }); return;
        }
        sendJson(res, 404, { ok: false, message: '官方工具接口不存在。' }); return;
      }
      if (url.pathname === '/api/douyin-open' || url.pathname.startsWith('/api/douyin-open/')) {
        const route = url.pathname.slice('/api/douyin-open'.length);
        if (req.headers['sec-fetch-site'] === 'cross-site') throw Object.assign(new Error('请求来源不受信任。'), { status: 403 });
        if (url.search) throw Object.assign(new Error('此接口不接受查询参数。'), { status: 400 });
        if (req.method === 'GET' && route === '/status') { sendJson(res, 200, { ok: true, ...(await douyinOpen.status()) }); return; }
        if (req.method === 'GET' && route === '/auth/qr') {
          const image = await douyinOpen.loginQr();
          res.writeHead(200, { 'Content-Type': image.contentType, 'Content-Length': image.bytes.length, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Cross-Origin-Resource-Policy': 'same-origin' });
          res.end(image.bytes); return;
        }
        if (req.method === 'POST' && ['/auth/begin', '/auth/complete', '/profile', '/videos'].includes(route)) {
          if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) throw Object.assign(new Error('此接口只接受 JSON 请求。'), { status: 415 });
          const input = await bodyJson(req, 4096);
          const allowed = route === '/auth/begin' ? ['acceptDefaultPermissions'] : route === '/videos' ? ['count', 'maxTime'] : [];
          if (Object.keys(input).some(key => !allowed.includes(key))) throw Object.assign(new Error('请求包含未知字段。'), { status: 400 });
          let result;
          if (route === '/auth/begin') {
            if (input.acceptDefaultPermissions !== true) throw Object.assign(new Error('请先确认官方 CLI 默认授权范围。'), { status: 400 });
            result = await douyinOpen.loginBegin();
          } else if (route === '/auth/complete') result = await douyinOpen.loginComplete();
          else if (route === '/profile') result = await douyinOpen.profile();
          else result = await douyinOpen.videos(input);
          sendJson(res, 200, { ok: true, ...result }); return;
        }
        sendJson(res, 404, { ok: false, message: '接口不存在。' }); return;
      }
      if (url.pathname === '/api/superagent/workflow' || url.pathname.startsWith('/api/superagent/workflow/')) {
        const route = url.pathname.slice('/api/superagent/workflow'.length);
        if (req.method === 'GET' && route === '') { sendJson(res, 200, { ok: true, ...(await development.snapshot()) }); return; }
        if (['POST', 'PUT'].includes(req.method)) {
          if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) throw Object.assign(new Error('此接口只接受 JSON 请求。'), { status: 415 });
          const input = await bodyJson(req, 128 * 1024), revision = req.headers['if-match'];
          let result;
          if (req.method === 'PUT' && route === '/settings') result = await development.saveSettings(input, revision);
          else if (req.method === 'POST' && route === '/requests') result = await development.request(input);
          else if (req.method === 'POST' && route === '/settings/restore' && Object.keys(input).every(key => key === 'version')) result = await development.restoreSettings(input.version, revision);
          else if (req.method === 'POST' && route === '/pause' && Object.keys(input).every(key => key === 'paused')) result = await development.pause(input.paused, revision);
          else if (req.method === 'POST' && /^\/outbox\/[a-f0-9-]{36}\/reconcile$/.test(route) && Object.keys(input).every(key => key === 'resolution')) result = await development.reconcileOutbound(route.split('/')[2], input.resolution, revision);
          else {
            const match = /^\/tickets\/([a-f0-9-]{36})\/(queue|stop|retry|evaluate|complete)$/.exec(route);
            if (!match || req.method !== 'POST' || Object.keys(input).length) throw Object.assign(new Error('开发代理操作或参数无效。'), { status: 400 });
            result = await development.action(match[1], match[2], revision);
          }
          sendJson(res, 200, { ok: true, ...result }); return;
        }
        sendJson(res, 404, { ok: false, message: '开发代理接口不存在。' }); return;
      }
      if (url.pathname === '/api/superagent' || url.pathname.startsWith('/api/superagent/')) {
        const route = url.pathname.slice('/api/superagent'.length);
        if (req.method === 'GET' && route === '') { sendJson(res, 200, { ok: true, ...(await superagent.snapshot()) }); return; }
        if (req.method === 'POST') {
          if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) throw Object.assign(new Error('此接口只接受 JSON 请求。'), { status: 415 });
          const input = await bodyJson(req, 1024);
          if (Object.keys(input).length) throw Object.assign(new Error('观察模式不接受任务命令或权限覆盖参数。'), { status: 400 });
          if (route === '/demo') { sendJson(res, 200, { ok: true, ...(await superagent.demo()) }); return; }
          const match = /^\/(tickets|demo)\/([a-f0-9-]{36})\/cancel$/.exec(route);
          if (match) { sendJson(res, 200, { ok: true, ...(await superagent.cancel(match[2], req.headers['if-match'], match[1] === 'demo')) }); return; }
        }
        sendJson(res, 404, { ok: false, message: '观察模式接口不存在；代码执行与远端投递尚未开放。' }); return;
      }
      if (url.pathname === '/api/operations' || url.pathname.startsWith('/api/operations/')) {
        const route = url.pathname.slice('/api/operations'.length);
        if (req.method === 'GET' && route === '') { sendJson(res, 200, { ok: true, ...(await operations.snapshot()) }); return; }
        if (req.method === 'GET' && route === '/environment') { sendJson(res, 200, { ok: true, environment: await operations.environment() }); return; }
        if (req.method === 'POST' || req.method === 'PATCH') {
          const input = await bodyJson(req, 64 * 1024), revision = req.headers['if-match'];
          if (typeof revision !== 'string') throw Object.assign(new Error('请刷新任务状态后再操作。'), { status: 428 });
          if (req.method === 'POST' && route === '/settings') { sendJson(res, 200, { ok: true, ...(await operations.configure(input, revision)) }); return; }
          if (req.method === 'POST' && route === '/tasks') {
            await operations.runner.create(input, revision);
            sendJson(res, 201, { ok: true, ...(await operations.snapshot()) }); return;
          }
          const match = /^\/tasks\/([a-f0-9-]{36})(?:\/(run|cancel|resume))?$/.exec(route);
          if (match) {
            if (req.method === 'PATCH' && !match[2]) await operations.runner.update(match[1], input, revision);
            else if (req.method === 'POST' && match[2] === 'run') {
              const run = await operations.runner.enqueue(match[1], revision);
              sendJson(res, 202, { ok: true, run, ...(await operations.snapshot()) }); return;
            } else if (req.method === 'POST' && ['cancel', 'resume'].includes(match[2])) await operations.runner[match[2]](match[1], revision);
            else throw Object.assign(new Error('不支持此任务操作。'), { status: 404 });
            sendJson(res, 200, { ok: true, ...(await operations.snapshot()) }); return;
          }
        }
        sendJson(res, 404, { ok: false, message: '任务接口不存在。' }); return;
      }
      if (url.pathname === '/api/douyin-tracking' || url.pathname.startsWith('/api/douyin-tracking/')) {
        const route = url.pathname.slice('/api/douyin-tracking'.length);
        if (req.method === 'GET' && route === '') { sendJson(res, 200, { ok: true, ...(await trackingSnapshot()) }); return; }
        if (req.method === 'POST' && route === '/settings') {
          const input = await bodyJson(req, 4096), revision = req.headers['if-match'];
          if (typeof revision !== 'string') throw Object.assign(new Error('请刷新回采状态后再保存。'), { status: 428 });
          if (Object.keys(input).some(key => !['enabled', 'dailyTime'].includes(key))) throw Object.assign(new Error('回采设置仅接受开关和每日时间。'), { status: 400 });
          await douyinTracking.configure(input, revision);
          sendJson(res, 200, { ok: true, ...(await trackingSnapshot()) }); return;
        }
        if (req.method === 'POST' && ['/check', '/bind'].includes(route)) {
          const input = await bodyJson(req, 4096);
          const allowed = route === '/bind' ? ['targetRef', 'workURL'] : ['targetRef'];
          if (Object.keys(input).some(key => !allowed.includes(key))
            || input.targetRef !== undefined && (typeof input.targetRef !== 'string' || !/^(?:daily|queue):[A-Za-z0-9_-]{1,160}$/.test(input.targetRef))) {
            throw Object.assign(new Error('回采请求只接受提交记录编号和作品链接。'), { status: 400 });
          }
          if (route === '/bind' && (!input.targetRef || typeof input.workURL !== 'string' || !input.workURL.trim())) {
            throw Object.assign(new Error('绑定需要提交记录编号和完整作品链接。'), { status: 400 });
          }
          const result = route === '/bind'
            ? await douyinTracking.bind(input.targetRef, input.workURL)
            : await douyinTracking.checkNow(input.targetRef);
          sendJson(res, 200, { ok: true, result, ...(await trackingSnapshot()) }); return;
        }
        sendJson(res, 404, { ok: false, message: '抖音回采接口不存在。' }); return;
      }
      if (url.pathname.startsWith('/api/daily-production')) {
        const route = url.pathname.slice('/api/daily-production'.length);
        if (req.method === 'GET' && route === '') { sendJson(res, 200, { ok: true, ...(await dailyProduction.snapshot()) }); return; }
        if (req.method === 'GET' && route === '/browsers') { sendJson(res, 200, { browsers: await automation.browsers() }); return; }
        if (req.method === 'GET' && route === '/preview-resume-state') { sendJson(res, 200, { ok: true, ...(await dailyProduction.inspectGenerationResume(String(url.searchParams.get('id') || ''))) }); return; }
        if (['GET', 'HEAD'].includes(req.method) && route === '/media') { const media = await dailyProduction.media(String(url.searchParams.get('id') || '')); await serveMedia(req, res, media.directory, media.path); return; }
        if (req.method === 'POST' && ['/toggle', '/preview', '/source', '/sync', '/connect', '/reconcile', '/resolve-generation', '/resume-generation', '/check', '/schedule', '/content-source', '/production-settings'].includes(route)) {
          const input = await bodyJson(req, ['/production-settings', '/resolve-generation'].includes(route) ? 16 * 1024 : 4096), revision = req.headers['if-match'];
          if (route === '/production-settings' && typeof revision !== 'string') throw Object.assign(new Error('请刷新生产状态后再保存成片方式。'), { status: 428 });
          if (['/preview', '/sync', '/check'].includes(route)) await dailyProduction[route.slice(1)](revision);
          else await dailyProduction[route === '/content-source' ? 'contentSource' : route === '/production-settings' ? 'productionSettings' : route === '/resolve-generation' ? 'resolveGeneration' : route === '/resume-generation' ? 'resumeGeneration' : route.slice(1)](input, revision);
          sendJson(res, 200, { ok: true, ...(await dailyProduction.snapshot()) }); return;
        }
        sendJson(res, 404, { ok: false, message: '每日生产接口不存在。' }); return;
      }
      if (url.pathname.startsWith('/api/automation')) {
        const route = url.pathname.slice('/api/automation'.length);
        if (req.method === 'GET' && route === '') { sendJson(res, 200, { ok: true, ...(await automation.snapshot()) }); return; }
        if (req.method === 'GET' && route === '/browsers') { sendJson(res, 200, { ok: true, browsers: await automation.browsers() }); return; }
        if (['GET', 'HEAD'].includes(req.method) && route === '/media') {
          const file = await automation.preview(String(url.searchParams.get('id') || '')); await serveMedia(req, res, file.directory, file.path); return;
        }
        if (req.method === 'POST') {
          const input = await bodyJson(req, 32 * 1024), revision = req.headers['if-match'];
          if (!input || typeof input !== 'object' || Array.isArray(input)) throw Object.assign(new Error('请求必须是 JSON 对象。'), { status: 400 });
          let result;
            if (route === '/settings') await automation.settings(input, revision);
            else if (route === '/scan') result = await automation.scan(revision);
            else if (route === '/connect') await automation.connect(revision);
            else if (route === '/toggle') await automation.toggle(input.enabled, revision);
            else if (route === '/import-draft') {
              const draftId = String(input.draftId || '');
              const wb = await stateStore.read();
              const draft = wb.value?.drafts?.find(d => d.id === draftId);
              if (!draft) throw Object.assign(new Error('工作台草稿不存在。'), { status: 404 });
              assertDouyinVideoDraft(draft);
              if ((Object.hasOwn(input, 'workspaceAccount') && input.workspaceAccount !== wb.value.account) ||
                  (Object.hasOwn(input, 'updatedAt') && input.updatedAt !== (draft.updatedAt || '')))
                throw Object.assign(new Error('工作区账号或草稿版本不一致，请等待同步完成并核对后再送审。'), { status: 409 });
              if (draft.sourceProductionId) throw Object.assign(new Error('此成片由每日生产管理，请到每日自动生产查看，不能重复加入另一条发布队列。'), { status: 409 });
              result = await autopilot.queueWorkspaceDraft(wb.value, draft, revision);
            }
            else {
            const match = /^\/items\/([a-f0-9-]{36})\/(edit|approve|cancel|reconcile)$/.exec(route);
            if (!match) { sendJson(res, 404, { ok: false, message: '自动发布接口不存在。' }); return; }
            if (match[2] === 'cancel') await automation.cancel(match[1], revision);
            else await automation[match[2]](match[1], input, revision);
          }
          sendJson(res, 200, { ok: true, result, ...(await automation.snapshot()) }); return;
        }
      }
      if (req.method === 'GET' && ['/api/health', '/api/system'].includes(url.pathname)) {
        sendJson(res, 200, { ok: true, service: 'douyin-ops-workbuddy-workbench', version, root, dataDir: runtimeDir, node: process.version, pid: process.pid, uptime: Math.floor(process.uptime()), workbuddy: { packageReady: await exists(workbuddyConfig), connectorPath: 'workbuddy/connector', skillPath: 'SKILL.md' }, now: new Date().toISOString() });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/browser-skill/status') { sendJson(res, 200, await browserSkillStatus()); return; }
      if (req.method === 'GET' && url.pathname === '/api/background-services') {
        let state;
        try { state = JSON.parse(await readFile(join(runtimeDir, 'background-services', 'state.json'), 'utf8')); }
        catch (error) {
          sendJson(res, error.code === 'ENOENT' ? 200 : 503, { ok: false, status: 'unavailable', message: '后台恢复状态暂不可用。' }); return;
        }
        const stale = !Number.isFinite(Date.parse(state.at)) || Date.now() - Date.parse(state.at) > 120_000;
        sendJson(res, 200, { ok: !stale && !state.stopping, stale, ...state }); return;
      }
      if (req.method === 'GET' && url.pathname === '/api/backups') { sendJson(res, 200, { ok: true, backups: await backups.list() }); return; }
      if (req.method === 'POST' && url.pathname === '/api/backups') {
        const input = await bodyJson(req, 4096); const current = await stateStore.read();
        if (current.revision === 'missing') throw Object.assign(new Error('请先保存工作区数据。'), { status: 400 });
        sendJson(res, 201, { ok: true, backup: await backups.create(current.value, 'manual', input.label || '手动备份') }); return;
      }
      if (req.method === 'POST' && url.pathname === '/api/backups/restore') {
        const revision = req.headers['if-match'];
        if (typeof revision !== 'string') throw Object.assign(new Error('恢复前需要读取工作区版本。'), { status: 428 });
        const input = await bodyJson(req);
        if (!input.id && (!input.state || typeof input.state !== 'object')) throw Object.assign(new Error('缺少待导入的数据。'), { status: 400 });
        let value;
        if (input.id) value = (await backups.read(String(input.id))).state;
        else { try { value = normalizeState(input.state); } catch (error) { error.status = 400; throw error; } }
        const saved = await stateStore.update(async current => {
          await backups.create(current, 'restore', '恢复或导入前的工作区');
          for (const key of Object.keys(current)) delete current[key];
          Object.assign(current, value);
        }, revision);
        sendJson(res, 200, { ok: true, state: saved.value, revision: saved.revision }); return;
      }
      if (req.method === 'GET' && url.pathname.startsWith('/api/backups/')) { sendJson(res, 200, { ok: true, backup: await backups.read(decodeURIComponent(url.pathname.slice(13))) }); return; }
      if (req.method === 'GET' && url.pathname === '/api/state') { const snapshot = await stateStore.read(); sendJson(res, 200, { ok: true, state: snapshot.revision === 'missing' ? null : snapshot.value, revision: snapshot.revision }); return; }
      if (req.method === 'PUT' && url.pathname === '/api/state') {
        if (typeof req.headers['if-match'] !== 'string') throw Object.assign(new Error('保存需要数据版本，请刷新工作台或升级客户端。'), { status: 428 });
        let state;
        try { state = normalizeState(await bodyJson(req)); } catch (error) { error.status ||= 400; throw error; }
        const saved = await stateStore.replace(state, req.headers['if-match']); sendJson(res, 200, { ok: true, revision: saved.revision }); return;
      }
      if (req.method === 'POST' && url.pathname === '/api/browser-skill/execute') {
        const input = await bodyJson(req, 64 * 1024);
        const result = await executeBrowserSkill(input);
        await addActivity({ type: 'browser-skill', action: input.action || 'status', ok: !!result.ok, message: result.message || result.stderr || '' });
        sendJson(res, result.ok || result.installed !== undefined ? 200 : 503, result); return;
      }
      if (req.method === 'POST' && url.pathname === '/api/uploads') {
        const original = String(url.searchParams.get('name') || 'upload.bin');
        const uploaded = await receiveMedia(req, uploadDir, original);
        let warning;
        try { await addActivity({ type: 'upload-prepared', label: original, path: uploaded.path, ok: true }); }
        catch (error) { warning = '素材已上传，但活动日志未写入。'; console.warn('活动日志写入失败：', error?.message || error); }
        sendJson(res, 201, { ok: true, ...uploaded, ...(warning ? { warning } : {}) }); return;
      }
      if (['GET', 'HEAD'].includes(req.method) && url.pathname === '/api/media') {
        const prepared = await operations.media.mediaByPath(url.searchParams.get('path'));
        if (prepared) { await serveMedia(req, res, prepared.directory, prepared.path); return; }
        const generated = await dailyProduction.mediaByPath(url.searchParams.get('path'));
        if (generated) { await serveMedia(req, res, generated.directory, generated.path); return; }
        await serveMedia(req, res, uploadDir, url.searchParams.get('path')); return;
      }
      if (req.method === 'GET' && url.pathname === '/api/jobs') { sendJson(res, 200, { ok: true, jobs: (await jobsStore.read()).value }); return; }
      if (req.method === 'POST' && url.pathname === '/api/jobs') {
        const input = await bodyJson(req, 128 * 1024); const next = new Date(input.nextRunAt);
        let target;
        try { target = new URL(String(input.url || '')); }
        catch { throw Object.assign(new Error('请填写有效的抖音 HTTPS 链接。'), { status: 400 }); }
        if (!['www.douyin.com', 'douyin.com', 'creator.douyin.com'].includes(target.hostname) || target.protocol !== 'https:') throw Object.assign(new Error('任务只允许读取抖音页面。'), { status: 400 });
        if (!['currentVideo', 'creatorMetrics', 'account'].includes(input.extractor)) throw Object.assign(new Error('不支持该回采类型。'), { status: 400 });
        if (Number.isNaN(next.getTime())) throw Object.assign(new Error('执行时间无效。'), { status: 400 });
        const job = { id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, label: String(input.label || '效果回采').slice(0, 100), url: target.href, extractor: input.extractor, repeat: ['once', 'daily', 'weekly'].includes(input.repeat) ? input.repeat : 'once', nextRunAt: next.toISOString(), enabled: true, createdAt: new Date().toISOString(), runner: 'workbuddy', lastResult: null };
        await jobsStore.update(jobs => jobs.push(job));
        await operations.legacy.sync();
        sendJson(res, 201, { ok: true, job: (await jobsStore.read()).value.find(item => item.id === job.id) }); return;
      }
      if (req.method === 'DELETE' && url.pathname.startsWith('/api/jobs/')) {
        const id = decodeURIComponent(url.pathname.slice('/api/jobs/'.length));
        const saved = await jobsStore.update(jobs => { const index = jobs.findIndex(job => job.id === id); if (index < 0) return false; jobs.splice(index, 1); return true; });
        await operations.legacy.sync();
        sendJson(res, 200, { ok: true, removed: saved.result }); return;
      }
      if (req.method === 'GET' && url.pathname === '/api/activity') { sendJson(res, 200, { ok: true, activity: (await activityStore.read()).value.slice(-100).reverse() }); return; }
      sendJson(res, 404, { ok: false, message: 'API 不存在。' });
    } catch (error) {
      if (res.headersSent || res.destroyed) { res.destroy(); return; }
      const details = {};
      if (url.pathname.startsWith('/api/douyin-open/') || url.pathname.startsWith('/api/douyin-console/')) {
        if (/^[A-Z_]{1,64}$/.test(error.code || '')) details.code = error.code;
        if (Number.isInteger(error.retryAfterSeconds) && error.retryAfterSeconds >= 0 && error.retryAfterSeconds <= 300) details.retryAfterSeconds = error.retryAfterSeconds;
      }
      sendJson(res, error.status || 500, { ok: false, message: error instanceof SyntaxError ? 'JSON 格式不正确。' : error.message, ...details });
    }
    return;
  }
  let pathname;
  try { pathname = decodeURIComponent(url.pathname); } catch { res.writeHead(400).end('Invalid URL'); return; }
  const relative = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, ''); const target = publicPaths.get(relative);
  if (!target) { res.writeHead(404).end('Not found'); return; }
  if (target !== root && !target.startsWith(root + sep)) { res.writeHead(403).end('Forbidden'); return; }
  try { const body = await readFile(target); res.writeHead(200, { 'Content-Type': types[extname(target)] || 'application/octet-stream', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' }); res.end(body); }
  catch { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Not found'); }
});

server.on('error', error => { if (error.code === 'EADDRINUSE') { console.error(`端口 ${port} 已被占用。请关闭旧服务，或设置其他端口后重新运行。`); process.exitCode = 1; return; } throw error; });
server.listen(port, host, () => {
  void development.start().catch(() => { console.error('开发代理初始化失败，请检查独立状态文件。'); });
  void ensureProjectLocalModel(runtimeDir).catch(error => console.error('项目本地模型未就绪：' + error.message))
    .then(()=>autopilot.start()).catch(error=>{autopilot.lastError=error.message;console.error('自主运营初始化失败');})
    .finally(()=>advisor.start());
  console.log(`豆蜂 WorkBuddy 运营工作台已就绪：${address}`);
  void Promise.all([
    automation.start().catch(error => { automation.lastError = error.message; console.error('自动发布调度未启动：' + error.message); }),
    dailyProduction.start().catch(error => { dailyProduction.error = error.message; console.error('每日生产调度未启动：' + error.message); }),
  ]).then(() => douyinTracking.start()).catch(error => { douyinTracking.error = error.message; console.error('抖音回采调度未启动：' + error.message); });
  void operations.start().catch(error => { operations.runner.lastError = error.message; console.error('运营任务调度未启动：' + error.message); });
});
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => {
  advisor.stop();
  phoneReview.close();
  void development.stop().catch(() => {});
  void autopilot.stop().catch(() => {});
  automation.stop();
  dailyProduction.stop();
  douyinTracking.stop();
  void operations.stop().catch(error => console.error('运营任务收尾失败：' + error.message));
  server.close(() => { process.exitCode = 0; });
  server.closeIdleConnections();
});
