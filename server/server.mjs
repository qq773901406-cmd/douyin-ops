import { createServer } from 'node:http';
import { publicAssets } from './public-assets.mjs';
import { GrowthAdvisor } from './growth-advisor.mjs';
import { createPhoneReview } from './phone-review.mjs';
import { readFile, mkdir, access } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { receiveMedia, serveMedia } from './media-service.mjs';
import { createBrowserSkillAdapter } from './browser-skill-adapter.mjs';
import { startPublishingSchedulers } from './scheduler-lifecycle.mjs';
import { JsonStore } from '../workbuddy/connector/lib/json-store.mjs';
import { normalizeState } from '../workbuddy/connector/lib/workspace-model.mjs';
import { BackupStore } from '../workbuddy/connector/lib/backup-store.mjs';
import { maxWorkspaceBytes, workspaceBytes, checkedImport } from '../shared/workspace-backup.mjs';
import { AutomationService } from './automation-service.mjs';
import { DailyProduction } from './daily-production.mjs';
import { DailyProductionPanel } from './daily-panel.mjs';
import { DeskSchedules } from './desk-schedules.mjs';
import { previewSummary } from './preview-control.mjs';
import { inspectJimengWorkflow } from '../lib/jimeng-workflow-status.mjs';
import { DouyinInspector } from './douyin-inspector.mjs';
import { DouyinTracking } from './douyin-tracking.mjs';
import { trackingPanel } from './douyin-tracking-panel.mjs';
import { assertDouyinVideoDraft } from '../shared/publish-target.mjs';
import { OperationsService } from './operations-service.mjs';
import { createBackupCheckHandler } from './runtime-backup-check.mjs';
import { restoreRecords } from './record-recovery.mjs';
import { checkedRender, checkedVersion, motionRequests } from './motion-reference.mjs';
import { motionAudit } from './motion-audit.mjs';
import { inspectPictureTiming } from './video-timing.mjs';
import { exportMotionClip } from './motion-clip.mjs';
import { exportMotionPack } from './motion-pack.mjs';
import { operationReceipt, operationRunSummary, operationsPanel } from './operations-panel.mjs';
import { assemblyStatus, startAssembly, studioOnlyTask } from './studio-assembly.mjs';
import { saveCaptureJob } from '../workbuddy/connector/lib/capture-job.mjs';
import { PetVideoPipeline } from './pet-video-pipeline.mjs';
import { ensureProjectLocalModel } from '../lib/local-model-runtime.mjs';
import { SuperagentService } from '../integrations/dingtalk-superagent/service.mjs';
import { WorkflowService } from '../integrations/dingtalk-superagent/workflow-service.mjs';
import { DouyinOpenCli } from './douyin-open-cli.mjs';
import { DouyinOpenApiAuth } from './douyin-openapi-auth.mjs';
import { DouyinOpenApiClient } from './douyin-openapi-client.mjs';
import { DouyinOpenApiPublisher } from './douyin-openapi-publisher.mjs';
import { DouyinCliConsole } from './douyin-cli-console.mjs';
import { createOriginalPosts } from './original-posts.mjs';
import { listCoastCandidates } from './coast-series.mjs';
import { AutopilotService } from './autopilot-service.mjs';
import { TodayDesk } from './today-desk.mjs';
import { serveCreatorPackage } from './douyin-creator-package.mjs';
import { serveDraftMaterials } from './draft-materials.mjs';
import { guardDraftEdits } from './draft-integrity.mjs';
import { handleRepair } from './workspace-repair.mjs';
import { createOpsAssistant } from '../integrations/dingtalk-superagent/ops-assistant.mjs';
import { DingTalkStream } from '../integrations/dingtalk-superagent/stream-client.mjs';

const root = resolve(fileURLToPath(new URL('../', import.meta.url)));
const { version } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
const runtimeDir = resolve(process.env.DOUFENG_DATA_DIR || join(root, 'runtime'));
let jimengInspection;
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
const { status: browserSkillStatus, execute: executeBrowserSkill } = createBrowserSkillAdapter({
  directory: runtimeDir, initialSession: process.env.BSK_SESSION_ID, windows: automation.publisher.windows,
});
automation.workspace = stateStore;
automation.openApi = new DouyinOpenApiPublisher({
  auth: new DouyinOpenApiAuth({ runtimeDir }), client: new DouyinOpenApiClient()
});
async function publicationSnapshot(read) {
  const queue = await automation.snapshot({ allowScheduleError: true, read });
  if (!await automation.matchesWorkspace(queue.config).catch(() => false)) queue.workspaceMismatch = true;
  queue.capabilities = { ...queue.capabilities, creatorPackage: true, packageNotes: true, phonePickup: true, reviewAsset: true, organizeQueue: true, importVideo: true };
  queue.openApi = await automation.openApi.status();
  if (queue.config.publishChannel || !queue.config.reviewSince) return queue;
  // The supervisor is optional. A stale or missing probe means unknown.
  try {
    const bg = JSON.parse(await readFile(join(runtimeDir, 'background-services', 'state.json'), 'utf8'));
    const probe = bg.connection;
    if (!bg.stopping && Date.now() - Date.parse(bg.at) < 120000 && Date.now() - probe.checkedAt < 120000 &&
        Array.isArray(probe.connectedBrowserIds)) {
      queue.browserConnected = probe.connectedBrowserIds.includes(queue.config.browserId);
    }
  } catch { /* Publication always verifies the live browser separately. */ }
  return queue;
}
const dailyProduction = new DailyProduction(runtimeDir, stateStore, automation);
const dailyPanel = new DailyProductionPanel(dailyProduction);
const douyinInspector = new DouyinInspector({ publisher: automation.publisher });
const douyinTracking = new DouyinTracking(runtimeDir, {
  workspace: stateStore, automation, dailyProduction,
  inspect: target => douyinInspector.inspect(target),
  discover: target => douyinInspector.discover(target),
  collectBatch: (targets, reservation) => douyinInspector.collectBatch(targets, reservation),
});
const operations = new OperationsService(runtimeDir, { workspace: stateStore, automation, dailyProduction, tracking: douyinTracking, jobsStore });
const checkBackup = createBackupCheckHandler(operations, sendJson);
const superagent = new SuperagentService(runtimeDir);
const douyinOpen = new DouyinOpenCli();
const douyinConsole = new DouyinCliConsole({ runtimeDir, cli: douyinOpen });
const originals = createOriginalPosts({ runtimeDir });
const autopilot = new AutopilotService(runtimeDir,{workspace:stateStore,originals,automation,dailyProduction,douyinOpen});
automation.editions = autopilot.store;
const advisor=new GrowthAdvisor(runtimeDir,{autopilot,douyinOpen,tracking:douyinTracking});
autopilot.advisor=advisor;
const todayDesk=new TodayDesk(autopilot);
const deskSchedules = new DeskSchedules(dailyProduction, operations.runner);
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
for (const file of ['automation.js', 'automation-queue.js', 'automation-draft.js', 'automation.css', 'automation-model.mjs']) publicFiles.add(file);
publicFiles.add('daily-production.js');
publicFiles.add('daily-records.js');
publicFiles.add('daily-settings.js');
publicFiles.add('preview-resume.js');
publicFiles.add('video-compare.js');
publicFiles.add('douyin-tracking.js');
publicFiles.add('douyin-tracking.css');
publicFiles.add('bilibili-tracking.js');
publicFiles.add('bilibili-tracking.css');
publicFiles.add('shared/automation-model.mjs');
publicFiles.add('shared/task-schedule.mjs');
publicFiles.add('shared/desk-activity.mjs');
publicFiles.add('workbuddy/connector/lib/task-time.mjs');
publicFiles.add('workbuddy/connector/lib/capture-target.mjs');
publicFiles.add('workbuddy/connector/lib/metric-entry.mjs');
publicFiles.add('workbuddy/connector/lib/metric-observation.mjs');
publicFiles.add('metric-history.js');
publicFiles.add('metric-history.css');
publicFiles.add('capture-form.js');
publicFiles.add('shared/stored-zip.mjs');
publicFiles.add('shared/publish-target.mjs');
publicFiles.add('operations.js');
publicFiles.add('operations-form.js');
publicFiles.add('operations-list.js');
publicFiles.add('operations.css');
publicFiles.add('automation-import.js');
publicFiles.add('local-video.js');
publicFiles.add('shared/local-video.mjs');
publicFiles.add('shared/video-covers.mjs');
publicFiles.add('video-covers.js');
publicFiles.add('planner-materials.js');
publicFiles.add('shared/draft-materials.mjs');
publicFiles.add('planner-materials.css');
publicFiles.add('workspace-reconcile.js');
publicFiles.add('workspace-conflict.js');
publicFiles.add('workspace-repair.js');
publicFiles.add('workspace-repair.css');
publicFiles.add('shared/workspace-backup.mjs');
publicFiles.add('workbuddy/connector/lib/local-video.mjs');
publicFiles.add('shared/studio-assembly.mjs');
publicFiles.add('planner-model.js');
publicFiles.add('planner-suggestions.js');
publicFiles.add('planner-cache.js');
publicFiles.add('form-memory.js');
publicFiles.add('startup.js');
publicFiles.add('backup-check.js');
publicFiles.add('data-history.js');
publicFiles.add('record-recovery.js');
publicFiles.add('shared/record-recovery.mjs');
publicFiles.add('shop-editor-cache.js');
publicFiles.add('shop-image-picker.js');
publicFiles.add('studio-cache.js');
publicFiles.add('studio-import.js');
publicFiles.add('studio-assembly.js');
publicFiles.add('studio-clips.js');
publicFiles.add('studio-library.js');
publicFiles.add('studio-lengths.js');
publicFiles.add('studio-trim.js');
publicFiles.add('studio-review.js');
publicFiles.add('studio-resume.js');
publicFiles.add('studio-versions.js');
publicFiles.add('shared/studio-versions.mjs');
publicFiles.add('review-draft-copy.js');
publicFiles.add('studio-rework.js');
publicFiles.add('workbuddy/connector/lib/motion-reference.mjs');
publicFiles.add('motion-timeline.js');
publicFiles.add('motion-audit.js');
publicFiles.add('film-comparison.js');
publicFiles.add('film-notes.js');
publicFiles.add('motion-io.js');
publicFiles.add('motion-offset.js');
publicFiles.add('film-rhythm.js');
publicFiles.add('workbuddy/connector/lib/character-image.mjs');
publicFiles.add('studio-reference.js');
publicFiles.add('studio-motion.js');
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
async function trackingSnapshot(req) {
  const snapshot = await douyinTracking.snapshot();
  const targets = await douyinTracking.targets(snapshot);
  return req.headers['x-doufeng-tracking-view'] === 'panel' ? trackingPanel(snapshot, targets) : { ...snapshot, targets };
}
async function addActivity(entry) {
  await activityStore.update(activity => {
    activity.push({ id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, at: new Date().toISOString(), ...entry });
    if (activity.length > 200) activity.splice(0, activity.length - 200);
  });
}

const servePublic = await publicAssets(root, publicPaths, types);
const handleMotion = motionRequests(uploadDir, bodyJson, sendJson, {download:exportMotionClip,pack:exportMotionPack,audit:motionAudit,
  prior:(query,signal)=>checkedVersion(stateStore,operations.media,query,signal),
  render:(file,signal)=>checkedRender(stateStore,operations.media,file,signal)});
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
        if (req.method === 'GET' && route === '/home') {
          const [home, changes] = await Promise.all([todayDesk.summary(), deskSchedules.changes(req.headers)]);
          sendJson(res, 200, { ok: true, ...home, ...changes }); return;
        }
        if(req.method==='GET'&&route==='/overview'){sendJson(res,200,{ok:true,...await todayDesk.overview(publicationSnapshot)});return;}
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
            if(!res.destroyed)sendJson(res,['revising','creating'].includes(result.stage)?202:200,{ok:true,...result});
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
        if (route === '/backup-check') {
          await checkBackup(req, res, url); return;
        }
        if (route === '/assembly' && ['GET','POST'].includes(req.method)) {
          if (req.headers['sec-fetch-site']!=='same-origin' || req.method==='POST' && !localOrigins.has(req.headers.origin)) {
            sendJson(res,403,{ok:false,message:'请从本机视频制作台核对项目。'}); return;
          }
          if (req.method==='GET' && url.searchParams.size===1 && url.searchParams.has('project')) {
            sendJson(res,200,{ok:true,assembly:await assemblyStatus(operations,url.searchParams.get('project'))}); return;
          }
          if (req.method==='POST' && !url.search && /^application\/json(?:;|$)/i.test(req.headers['content-type'] || '')) {
            const assembly = await startAssembly(operations,await bodyJson(req,4096),req.headers['if-match']);
            sendJson(res,assembly.status==='running'?202:200,{ok:true,assembly}); return;
          }
          sendJson(res,400,{ok:false,message:'请核对合成项目与工作区。'}); return;
        }
        const compact = req.headers['x-doufeng-operations-view'] === 'panel';
        const view = state => compact ? operationsPanel(state) : state;
        if (req.method === 'GET' && route === '') {
          if (req.headers['x-doufeng-operations-view'] === 'desk') {
            sendJson(res, 200, { ok: true, ...await deskSchedules.tasks() }); return;
          }
          const state = compact ? await operations.panel(req.headers['x-doufeng-operations-revision']) : await operations.snapshot();
          sendJson(res, 200, { ok: true, ...state }); return;
        }
        // Older ledgers can contain non-UUID IDs. Match one encoded segment
        // against the ledger only, without widening the task mutation routes.
        const details = req.method === 'GET' && /^\/tasks\/([^/]+)$/.exec(route);
        if (details) {
          let id;
          try { id = decodeURIComponent(details[1]); }
          catch { sendJson(res, 400, { ok: false, message: '任务编号编码无效。' }); return; }
          sendJson(res, 200, { ok: true, ...operationReceipt(await operations.runner.snapshot(), id) }); return;
        }
        if (req.method === 'GET' && route === '/environment') { sendJson(res, 200, { ok: true, environment: await operations.environment() }); return; }
        if (req.method === 'POST' || req.method === 'PATCH') {
          const input = await bodyJson(req, 64 * 1024), revision = req.headers['if-match'];
          if (typeof revision !== 'string') throw Object.assign(new Error('请刷新任务状态后再操作。'), { status: 428 });
          if (req.method === 'POST' && route === '/settings') { sendJson(res, 200, { ok: true, ...view(await operations.configure(input, revision)) }); return; }
          if (req.method === 'POST' && route === '/tasks') {
            if (studioOnlyTask(input)) {
              sendJson(res,400,{ok:false,message:'请从视频制作台核对分镜后开始合成。'}); return;
            }
            if (typeof input.idempotencyKey === 'string' && input.idempotencyKey.startsWith('legacy-job:'))
              throw Object.assign(new Error('旧回采任务的幂等键由系统分配，请使用其他编号。'), { status: 400 });
            await operations.runner.create(input, revision);
            sendJson(res, 201, { ok: true, ...view(await operations.snapshot()) }); return;
          }
          const match = /^\/tasks\/([a-f0-9-]{36})(?:\/(run|cancel|resume))?$/.exec(route);
          if (match) {
            const target = match[2] !== 'cancel' && (await operations.runner.snapshot()).tasks.find(task => task.id === match[1]);
            if (target && studioOnlyTask(target)) {
              sendJson(res,409,{ok:false,message:'此拼接任务由视频制作台管理，请到原项目核对。'}); return;
            }
            if (target?.idempotencyKey?.startsWith('legacy-job:')) {
              // A generic PATCH would bypass coordination with the saved plan,
              // including the plan's original account, time and source checks.
              if (req.method === 'PATCH' && !match[2]) {
                sendJson(res, 409, { ok: false, message: '原回采计划请使用暂停或启用排期。要更改来源或时间，请保留原记录并新建计划。' }); return;
              }
              if (match[2] === 'run' && !target.enabled) {
                sendJson(res, 409, { ok: false, message: '原回采计划已停用，请先核对原计划并启用排期。' }); return;
              }
            }
            if (req.method === 'PATCH' && !match[2]) await operations.runner.update(match[1], input, revision);
            else if (req.method === 'POST' && match[2] === 'run') {
              const run = await operations.runner.enqueue(match[1], revision);
              sendJson(res, 202, { ok: true, run: compact ? operationRunSummary(run) : run, ...view(await operations.snapshot()) }); return;
            } else if (req.method === 'POST' && ['cancel', 'resume'].includes(match[2])) await operations.changeSchedule(match[1], match[2], revision);
            else throw Object.assign(new Error('不支持此任务操作。'), { status: 404 });
            sendJson(res, 200, { ok: true, ...view(await operations.snapshot()) }); return;
          }
        }
        sendJson(res, 404, { ok: false, message: '任务接口不存在。' }); return;
      }
      if (req.method === 'GET' && url.pathname === '/api/bilibili-tracking') {
        sendJson(res, 200, { ok: true, ...await operations.bilibili.panel() }); return;
      }
      if (req.method === 'POST' && url.pathname === '/api/bilibili-tracking/sync-saved') {
        const input = await bodyJson(req, 1024);
        if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => key !== 'jobId'))
          throw Object.assign(new Error('本地同步只接受单条投稿编号。'), { status: 400 });
        await operations.bilibili.syncSaved(input.jobId, req.headers['if-match']);
        sendJson(res, 200, { ok: true, ...await operations.bilibili.panel() }); return;
      }
      if (url.pathname === '/api/douyin-tracking' || url.pathname.startsWith('/api/douyin-tracking/')) {
        const route = url.pathname.slice('/api/douyin-tracking'.length);
        if (req.method === 'GET' && route === '') { sendJson(res, 200, { ok: true, ...(await trackingSnapshot(req)) }); return; }
        if (req.method === 'POST' && route === '/sync-saved') {
          const input = await bodyJson(req, 1024);
          if (Object.keys(input).length) throw Object.assign(new Error('本地同步仅使用已经保存的回执，不接受额外参数。'), { status: 400 });
          const result = await douyinTracking.syncSaved(req.headers['if-match']);
          sendJson(res, 200, { ok: true, result, ...(await trackingSnapshot(req)) }); return;
        }
        if (req.method === 'POST' && route === '/settings') {
          const input = await bodyJson(req, 4096), revision = req.headers['if-match'];
          if (typeof revision !== 'string') throw Object.assign(new Error('请刷新回采状态后再保存。'), { status: 428 });
          await douyinTracking.configure(input, revision);
          sendJson(res, 200, { ok: true, ...(await trackingSnapshot(req)) }); return;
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
          sendJson(res, 200, { ok: true, result, ...(await trackingSnapshot(req)) }); return;
        }
        sendJson(res, 404, { ok: false, message: '抖音回采接口不存在。' }); return;
      }
      if (url.pathname.startsWith('/api/daily-production')) {
        const route = url.pathname.slice('/api/daily-production'.length);
        if (req.method === 'GET' && route === '') {
          if (req.headers['x-doufeng-daily-view'] === 'desk') {
            sendJson(res, 200, { ok: true, ...await deskSchedules.daily() }); return;
          }
          if (req.headers['x-doufeng-daily-view'] === 'panel') {
            sendJson(res, 200, { ok: true, ...(await dailyPanel.read(req.headers['x-doufeng-daily-revision'])) }); return;
          }
          const [snapshot, jimengAvailable] = await Promise.all([dailyProduction.snapshot(), exists(join(runtimeDir, 'jimeng-workflow', 'index.json'))]);
          sendJson(res, 200, { ok: true, ...snapshot, jimengAvailable }); return;
        }
        if (req.method === 'GET' && route === '/jimeng-status') {
          // Never hash video files during the dashboard's regular refresh.
          jimengInspection ??= inspectJimengWorkflow(runtimeDir).finally(() => { jimengInspection = null; });
          sendJson(res, 200, await jimengInspection); return;
        }
        if (req.method === 'GET' && route === '/browsers') { sendJson(res, 200, { browsers: await automation.browsers() }); return; }
        if (req.method === 'GET' && route === '/preview-resume-state') {
          const result = await dailyProduction.inspectGenerationResume(String(url.searchParams.get('id') || ''));
          sendJson(res, 200, { ok: true, ...(req.headers['x-doufeng-daily-view'] === 'panel' ? previewSummary(result) : result) }); return;
        }
        if (['GET', 'HEAD'].includes(req.method) && route === '/media') { const media = await dailyProduction.media(String(url.searchParams.get('id') || '')); await serveMedia(req, res, media.directory, media.path); return; }
        if (req.method === 'POST' && ['/toggle', '/preview', '/source', '/sync', '/connect', '/reconcile', '/resolve-generation', '/resume-generation', '/check', '/schedule', '/content-source', '/production-settings'].includes(route)) {
          const input = await bodyJson(req, ['/production-settings', '/resolve-generation'].includes(route) ? 16 * 1024 : 4096), revision = req.headers['if-match'];
          if (route === '/resume-generation' && req.headers['x-doufeng-daily-view'] === 'panel' && !input?.resumeKey)
            throw Object.assign(new Error('请先检查并确认原预览断点。'), { status: 428 });
          if (route === '/production-settings' && typeof revision !== 'string') throw Object.assign(new Error('请刷新生产状态后再保存成片方式。'), { status: 428 });
          if (['/preview', '/sync', '/check'].includes(route)) await dailyProduction[route.slice(1)](revision);
          else await dailyProduction[route === '/content-source' ? 'contentSource' : route === '/production-settings' ? 'productionSettings' : route === '/resolve-generation' ? 'resolveGeneration' : route === '/resume-generation' ? 'resumeGeneration' : route.slice(1)](input, revision);
          const snapshot = req.headers['x-doufeng-daily-view'] === 'panel' ? await dailyPanel.read() : await dailyProduction.snapshot();
          sendJson(res, 200, { ok: true, ...snapshot }); return;
        }
        sendJson(res, 404, { ok: false, message: '每日生产接口不存在。' }); return;
      }
      if (url.pathname.startsWith('/api/automation')) {
        const route = url.pathname.slice('/api/automation'.length);
        if (route === '/import-video' && req.method === 'POST') {
          if (!localOrigins.has(req.headers.origin) || req.headers['sec-fetch-site'] !== 'same-origin') {
            sendJson(res, 403, { ok: false, message: '请在本机工作台选择视频。' }); return;
          }
          if (req.headers['content-type'] !== 'application/octet-stream' ||
              url.searchParams.size !== 1 || !url.searchParams.has('name')) {
            sendJson(res, 400, { ok: false, message: '请选择一个视频文件。' }); return;
          }
          const receiptOnly = req.headers['x-doufeng-import-receipt'] === '1';
          const result = await automation.importVideo(req, {
            name: url.searchParams.get('name'), requestId: req.headers['x-doufeng-import-id'],
            revision: req.headers['if-match'], receiptOnly
          });
          if (receiptOnly) { sendJson(res, 200, { ok: true, ...result }); return; }
          sendJson(res, 200, { ok: true, result, ...(await publicationSnapshot()) }); return;
        }
        const review = /^\/items\/([a-f0-9-]{36})\/review-asset$/.exec(route);
        if (review && req.method === 'GET' && !url.search) {
          if (req.headers['sec-fetch-site'] !== 'same-origin' || !req.headers['if-match']) {
            sendJson(res, 403, { ok: false, message: '请在本机工作台中打开当前视频预览。' }); return;
          }
          const controller = new AbortController();
          const stop = () => controller.abort();
          res.once('close', stop);
          try {
            const proof = await automation.reviewAsset(review[1], req.headers['if-match'], controller.signal, { suggestDeclaration: true, includeDraft:true });
            if (!controller.signal.aborted) sendJson(res, 200, { ok: true, ...proof });
          } catch (problem) {
            if (!controller.signal.aborted) throw problem;
          } finally { res.off('close', stop); }
          return;
        }
        const kit = /^\/items\/([a-f0-9-]{36})\/package(-notes)?$/.exec(route);
        if (kit && req.method === 'GET' && !url.search) {
          await serveCreatorPackage(autopilot, req, res, kit[1], {notesOnly:!!kit[2]}); return;
        }
        if (req.method === 'GET' && route === '/draft-status' && !url.search) {
          sendJson(res, 200, { ok: true, ...await automation.draftStatus() }); return;
        }
        if (req.method === 'GET' && route === '/openapi/guide') {
          const html = await readFile(join(root, 'public', 'douyin-openapi-guide.html'));
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
            'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'" });
          res.end(html); return;
        }
        if (req.method === 'GET' && route === '') {
          const queue = await publicationSnapshot();
          // Only persisted rows use this revision. The schedule, workspace and
          // account probes can change independently, so always return them.
          if (req.headers['x-doufeng-queue-revision'] === queue.revision) {
            const { items, events, ...live } = queue;
            // Edition links may change without a queue write.
            const issues = items.filter(row => row.sourceIssue);
            if (issues.length) live.sourceIssues = Object.fromEntries(issues.map(row => [row.id, row.sourceIssue]));
            sendJson(res, 200, { ok: true, ...live, reuseQueueRows: true });
          } else sendJson(res, 200, { ok: true, ...queue });
          return;
        }
        if (req.method === 'GET' && route === '/browsers') { sendJson(res, 200, { ok: true, browsers: await automation.browsers() }); return; }
        if (['GET', 'HEAD'].includes(req.method) && route === '/media') {
          const file = await automation.preview(String(url.searchParams.get('id') || '')); await serveMedia(req, res, file.directory, file.path); return;
        }
        if (req.method === 'POST') {
          const input = await bodyJson(req, 32 * 1024), revision = req.headers['if-match'];
          if (!input || typeof input !== 'object' || Array.isArray(input)) throw Object.assign(new Error('请求必须是 JSON 对象。'), { status: 400 });
          let result;
            if (route === '/openapi') {
              if (req.headers['sec-fetch-site'] === 'cross-site' || !/^application\/json(?:;|$)/i.test(req.headers['content-type'] || '') ||
                  (input.pending !== true && (!localOrigins.has(req.headers.origin) || req.headers['sec-fetch-site'] !== 'same-origin')))
                throw Object.assign(new Error('请在本机工作台核对并绑定发布账号。'), { status: 403 });
              const allowed = input.pending === true ? ['pending','workspaceAccount','confirmed'] : ['accountKey','accountId','confirmed'];
              if (Object.keys(input).some(key => !allowed.includes(key)))
                throw Object.assign(new Error('工作台只接收账号绑定信息，请勿通过此入口提交凭据。'), { status: 400 });
              await automation.bindOpenApi(input, revision);
            }
            else if (route === '/settings') await automation.settings(input, revision);
            else if (route === '/scan') result = await automation.scan(revision);
            else if (route === '/organize') result = await automation.organize(input, revision);
            else if (route === '/connect') await automation.connect(revision);
            else if (route === '/toggle') await automation.toggle(input.enabled, revision, input);
            else if (route === '/import-draft') {
              const draftId = String(input.draftId || '');
              const wb = await stateStore.read();
              if (Object.hasOwn(input, 'workspaceRevision') && input.workspaceRevision !== wb.revision)
                throw Object.assign(new Error('已保存的工作区发生变化，请载入最新数据并核对草稿后再送审。'), { status: 409 });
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
            else if (match[2] === 'approve') {
              const fromWorkbench = input.approvalSource === 'workbench' && localOrigins.has(req.headers.origin) && req.headers['sec-fetch-site'] === 'same-origin';
              if (fromWorkbench && !input.expectedSha256) throw Object.assign(new Error('视频版本未经核对，请刷新工作台并重新打开预览。'), { status: 409 });
              await automation.approve(match[1], input, revision, fromWorkbench);
            }
            else await automation[match[2]](match[1], input, revision);
          }
          sendJson(res, 200, { ok: true, result, ...(await publicationSnapshot()) }); return;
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
        if (req.headers['if-match']!==undefined && current.revision!==req.headers['if-match'])
          throw Object.assign(new Error('当前工作区已更新，请载入最新数据后再创建备份。'),{status:409});
        if (current.revision === 'missing') throw Object.assign(new Error('请先保存工作区数据。'), { status: 400 });
        sendJson(res, 201, { ok: true, backup: await backups.create(current.value, 'manual', input.label || '手动备份') }); return;
      }
      if (req.method === 'POST' && url.pathname === '/api/backups/records') {
        if (url.search || req.headers['sec-fetch-site']!=='same-origin' || !localOrigins.has(req.headers.origin)
            || !/^application\/json(?:\s*;|$)/i.test(req.headers['content-type']||'')) {
          sendJson(res,403,{ok:false,message:'请从本机备份历史选择记录。'}); return;
        }
        const result=await restoreRecords({stateStore,backups,operations,automation},req.headers['if-match'],await bodyJson(req,256*1024));
        sendJson(res,200,{ok:true,...result}); return;
      }
      if (req.method === 'POST' && url.pathname === '/api/backups/restore') {
        const revision = req.headers['if-match'];
        if (typeof revision !== 'string') throw Object.assign(new Error('恢复前需要读取工作区版本。'), { status: 428 });
        const input = await bodyJson(req,maxWorkspaceBytes+4096);
        if (Object.keys(input).some(key=>!['state','id','backupRevision'].includes(key)))
          throw Object.assign(new Error('整份恢复不接受局部选择，请重新预览。'),{status:400});
        if (!input.id && (!input.state || typeof input.state !== 'object')) throw Object.assign(new Error('缺少待导入的数据。'), { status: 400 });
        let value;
        if (input.id) {
          if (typeof input.id!=='string' || Object.hasOwn(input,'state'))
            throw Object.assign(new Error('请只指定一份备份。'),{status:400});
          const snapshot=await backups.snapshot(input.id);
          if (input.backupRevision!==undefined && input.backupRevision!==snapshot.backupRevision)
            throw Object.assign(new Error('备份文件在预览后发生变化，请关闭并重新核对。'),{status:409});
          value=snapshot.backup.state;
        }
        else { try { value = checkedImport(input.state); } catch (error) { error.status ||= 400; throw error; } }
        const saved = await stateStore.update(async current => {
          await backups.create(current, 'restore', '恢复或导入前的工作区');
          for (const key of Object.keys(current)) delete current[key];
          Object.defineProperties(current,Object.getOwnPropertyDescriptors(value));
        }, revision);
        sendJson(res, 200, { ok: true, state: saved.value, revision: saved.revision }); return;
      }
      if (req.method === 'GET' && url.pathname.startsWith('/api/backups/')) { sendJson(res, 200, { ok: true, ...await backups.snapshot(decodeURIComponent(url.pathname.slice(13))) }); return; }
      if (url.pathname==='/api/state/repair') {
        const result=await handleRepair(stateStore,req,url,bodyJson);
        sendJson(res,200,{ok:true,...result}); return;
      }
      if (req.method==='GET' && url.pathname==='/api/state/materials') {
        await serveDraftMaterials({runtimeDir,workspace:stateStore,automation,media:operations.media,bilibili:operations.bilibili},req,res,url);
        return;
      }
      if (req.method==='GET' && url.pathname==='/api/state/previous') {
        const revision=req.headers['if-match'];
        if (req.headers['sec-fetch-site']!=='same-origin' || !sameOrigin(req)) {
          sendJson(res,403,{ok:false,message:'请从本机工作台核对旧版本。'}); return;
        }
        if (typeof revision!=='string' || !/^[a-f0-9]{64}$/.test(revision) || url.search) {
          sendJson(res,400,{ok:false,message:'请指定有效的工作区版本。'}); return;
        }
        const state=await stateStore.previousSnapshot(revision);
        sendJson(res,200,{ok:true,revision:state?revision:null,state}); return;
      }
      if (req.method === 'GET' && url.pathname === '/api/state') { const snapshot = await stateStore.read(); sendJson(res, 200, { ok: true, state: snapshot.revision === 'missing' ? null : snapshot.value, revision: snapshot.revision }); return; }
      if (req.method === 'PUT' && url.pathname === '/api/state') {
        if (typeof req.headers['if-match'] !== 'string') throw Object.assign(new Error('保存需要数据版本，请刷新工作台或升级客户端。'), { status: 428 });
        let state;
        try {
          state = normalizeState(await bodyJson(req,maxWorkspaceBytes));
          if (workspaceBytes(state)>maxWorkspaceBytes) throw Object.assign(new Error('保存后工作区超过 8 MB，请先导出备份。'),{status:413});
        } catch (error) { error.status ||= 400; throw error; }
        const saved = await stateStore.replace(state,req.headers['if-match'],{
          check:(current,next)=>guardDraftEdits(current,next,automation)
        });
        sendJson(res, 200, { ok: true, revision: saved.revision }); return;
      }
      if (req.method === 'POST' && url.pathname === '/api/browser-skill/execute') {
        const input = await bodyJson(req, 64 * 1024);
        const result = await executeBrowserSkill(input);
        await addActivity({ type: 'browser-skill', action: input.action || 'status', ok: !!result.ok, message: result.message || result.stderr || '' });
        sendJson(res, result.ok || result.installed !== undefined ? 200 : 503, result); return;
      }
      if (['/api/motion/scan','/api/motion/clip','/api/motion/pack','/api/motion/audit','/api/motion/rhythm'].includes(url.pathname)) {
        await handleMotion(req,res,url);return;
      }
      if (req.method === 'POST' && url.pathname === '/api/uploads') {
        const original = String(url.searchParams.get('name') || 'upload.bin');
        const inspectVideo = req.headers['x-doufeng-video'] === '1';
        const finishedVideo = req.headers['x-doufeng-finished'] === '1';
        const coverRatio = req.headers['x-doufeng-cover'];
        const character=req.headers['x-doufeng-character']==='1';
        if ((finishedVideo || coverRatio!==undefined || character) && (!localOrigins.has(req.headers.origin) || req.headers['sec-fetch-site'] !== 'same-origin')) {
          sendJson(res, 403, { ok:false, message:'请在工作台中导入成片。' }); return;
        }
        const motionSource = finishedVideo && req.headers['x-doufeng-motion-source']==='1';
        const uploaded = await receiveMedia(req, uploadDir, original, { inspectVideo, finishedVideo, coverRatio, character, motionSource });
        if (finishedVideo && !motionSource && uploaded.size<=1024**3 && req.headers['x-doufeng-clip-timing']==='1') {
          const controller=new AbortController(), stop=()=>controller.abort();
          res.once('close',stop);
          try { uploaded.timing=await inspectPictureTiming(uploaded.path,controller.signal); }
          finally { res.off('close',stop); }
          if(res.destroyed) return;
        }
        let warning;
        try { await addActivity({ type: 'upload-prepared', label: original, path: uploaded.path, ok: true }); }
        catch (error) { warning = '素材已上传，但活动日志未写入。'; console.warn('活动日志写入失败：', error?.message || error); }
        sendJson(res, 201, { ok: true, ...uploaded, ...(warning ? { warning } : {}) }); return;
      }
      if (['GET', 'HEAD'].includes(req.method) && url.pathname === '/api/media') {
        if (req.headers['x-doufeng-video-sha256'] !== undefined &&
            (!sameOrigin(req) || req.headers['sec-fetch-site'] !== 'same-origin' || req.method !== 'HEAD')) {
          sendJson(res,403,{ok:false,message:'请在本机工作台核对分镜。'}); return;
        }
        const prepared = await operations.media.archivedMedia(url.searchParams.get('path'));
        if (prepared) { await serveMedia(req, res, prepared.directory, prepared.path, prepared); return; }
        const generated = await dailyProduction.mediaByPath(url.searchParams.get('path'));
        if (generated) { await serveMedia(req, res, generated.directory, generated.path); return; }
        await serveMedia(req, res, uploadDir, url.searchParams.get('path')); return;
      }
      if (req.method === 'GET' && url.pathname === '/api/jobs') {
        sendJson(res, 200, { ok: true, jobs: (await jobsStore.read()).value,
          schedulerRunning: !!operations.runner.timer && !operations.runner.lastError && !!operations.legacy.timer && !operations.legacy.lastError }); return;
      }
      if (req.method === 'POST' && url.pathname === '/api/jobs') {
        const { job, created } = await saveCaptureJob(jobsStore, await bodyJson(req, 128 * 1024));
        await operations.legacy.sync();
        const current = (await jobsStore.read()).value.find(item => item.id === job.id);
        if (!current) throw Object.assign(new Error('这条回采计划已经移除，请刷新后核对。'), { status: 409 });
        sendJson(res, created ? 201 : 200, { ok: true, created, job: current,
          schedulerRunning: !!operations.runner.timer && !operations.runner.lastError && !!operations.legacy.timer && !operations.legacy.lastError }); return;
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
      if (url.pathname==='/api/state' && ['WORKSPACE_INVALID','WORKSPACE_NEWER'].includes(error.code)) {
        const message=error.code==='WORKSPACE_NEWER' ? '数据来自更新的软件版本，请先升级工作台。'
          : '工作区文件格式异常，已保留原文件。请检查可用备份。';
        sendJson(res,500,{ok:false,code:error.code,message}); return;
      }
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
  await servePublic(req, res, pathname);
});

server.on('error', error => { if (error.code === 'EADDRINUSE') { console.error(`端口 ${port} 已被占用。请关闭旧服务，或设置其他端口后重新运行。`); process.exitCode = 1; return; } throw error; });
let shuttingDown = false;
server.listen(port, host, () => {
  if (shuttingDown) return;
  void development.start().catch(() => { console.error('开发代理初始化失败，请检查独立状态文件。'); });
  void ensureProjectLocalModel(runtimeDir).catch(error => console.error('项目本地模型未就绪：' + error.message))
    .then(() => { if (!shuttingDown) return autopilot.start(); }).catch(error=>{autopilot.lastError=error.message;console.error('自主运营初始化失败');})
    .finally(() => { if (!shuttingDown) advisor.start(); });
  console.log(`豆蜂 WorkBuddy 运营工作台已就绪：${address}`);
  void startPublishingSchedulers({ automation, dailyProduction, douyinTracking }, () => shuttingDown);
  void operations.start().catch(error => { operations.runner.lastError = error.message; console.error('运营任务调度未启动：' + error.message); });
});
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => {
  if (shuttingDown) return;
  shuttingDown = true;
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
