import test from 'node:test';
import assert from 'node:assert/strict';
import { buildPulse } from '../public/pulse-model.js';
import { normalizeState } from '../workbuddy/connector/lib/workspace-model.mjs';

const now = '2026-12-15T12:00:00+08:00';
const empty = () => ({ now, state: normalizeState(), automation: { ok: true, config: { enabled: false }, items: [], scheduler: { running: true } }, production: { ok: true, config: { enabled: false }, runs: [], readiness: { checks: [] } }, operations: { ok: true, tasks: [], runs: [], scheduler: { running: true } }, posts: [] });
const date = (day, hour = '20:00') => `2026-12-${day}T${hour}:00+08:00`;
const allItems = result => result.days.flatMap(day => day.items);
const draft = (id, extra = {}) => ({ id, pubTitle: `草稿 ${id}`, status: '待检查', ...extra });

test('旧排期与上传记录冲突时，日历和待办都要求核实而不建议再次排期', () => {
  const input=empty();
  input.automation.config.enabled=true;
  input.automation.items=[
    {id:'stale',status:'approved',scheduledAt:date(15),submittedAt:date(14)},
    {id:'stale-cancel',status:'cancelled',scheduledAt:date(15),submitted:true},
    {id:'stale-asset',status:'pending',scheduledAt:date(15),browserUpload:{uploadedAt:date(14)}}
  ];
  const result=buildPulse(input);
  for (const row of input.automation.items) {
    const attention=result.attention.find(a=>a.automationId===row.id);
    assert.equal(attention?.kind,'uncertain',row.id);
    assert.equal(allItems(result).find(i=>i.automationId===row.id)?.status,'uncertain',row.id);
  }
  assert.equal(result.counts.published,0);
});

test('已有上传或投稿痕迹的失败项先核实，不能因本地排期过期而提示重排', () => {
  const input=empty();
  const failed={status:'failed',scheduledAt:date(14),approval:{accountId:'test'}};
  input.automation.items=[
    {...failed,id:'draft',browserUpload:{uploadedAt:now},sourceDraftId:'d'},
    {...failed,id:'legacy',message:'浏览器步骤 fill 未完成'},
    {...failed,id:'upload',browserUpload:{startedAt:now}},
    {...failed,id:'submit',submitStartedAt:now},
    {...failed,id:'safe',browserUpload:{startedAt:now,effectState:'none'}},
    {...failed,id:'posted',browserUpload:{uploadedAt:now},platformReview:{state:'published'}}
  ];
  input.state.drafts=[draft('d',{scheduledAt:date(14)})];
  input.production.runs=[
    {id:'daily',status:'failed',submitStartedAt:now},
    {id:'daily-cleared',status:'failed',submitStartedAt:now,reconciledResult:'not-published'}
  ];
  const result=buildPulse(input);
  const lookup=id=>result.attention.find(r=>(r.automationId||r.productionId)===id);
  for(const id of ['draft','legacy','submit','upload','daily']){
    assert.equal(lookup(id)?.kind,'uncertain',id);
    assert.equal(lookup(id)?.severity,'critical');
  }
  assert.equal(lookup('draft').draftId,'d');
  assert.match(lookup('draft').detail,/草稿箱/);
  assert.match(lookup('legacy').detail,/草稿箱/);
  assert.match(lookup('upload').detail,/上传结果不明/);
  assert.match(lookup('submit').detail,/投稿已开始/);
  assert.equal(lookup('safe').kind,'overdue');
  assert.equal(lookup('daily-cleared').kind,'blocked');
  assert.equal(lookup('posted'),undefined);
  assert.equal(result.counts.published,1);
});

test('归档隐藏本地待办，已公开作品的统计仍保留', () => {
  const input = empty();
  input.automation.items = ['pending', 'failed', 'published'].map((status, i) => ({
    id: 'archive-' + i, status, title: status, createdAt: now, queueArchivedAt: now
  }));
  const view = buildPulse(input);
  assert.deepEqual(view.counts, { waiting: 0, scheduled: 0, published: 1, blocked: 0 });
  assert.deepEqual(view.attention, []);
});

test('empty loaded sources give an empty Beijing week; missing sources remain explicitly unknown', () => {
  const result = buildPulse(empty());
  assert.deepEqual(result.counts, { waiting: 0, scheduled: 0, published: 0, blocked: 0 });
  assert.equal(result.complete, true); assert.equal(result.attention.length, 0);
  assert.deepEqual(result.days.map(day => day.date), Array.from({ length: 7 }, (_, i) => `2026-12-${15 + i}`));
  const missing = buildPulse({ now });
  assert.equal(missing.complete, false); assert.equal(missing.missingSources.length, 5);
  assert.equal(missing.attention.filter(item => item.kind === 'unavailable').length, 5);
  assert.deepEqual(missing.counts, result.counts);
});

test('Beijing midnight and timezone-less dates do not depend on the machine timezone', () => {
  const input = empty(); input.now = '2026-12-14T16:01:00Z';
  input.state.drafts = [draft('a', { scheduledAt: '2026-12-15T00:30' }), draft('b', { scheduledAt: '2026-12-15T16:00:00Z' }), draft('last', { scheduledAt: date(21, '23:59') }), draft('outside', { scheduledAt: date(22, '00:00') })];
  const result = buildPulse(input);
  assert.equal(result.today, '2026-12-15');
  assert.equal(result.days[0].items[0].at, '2026-12-14T16:30:00.000Z');
  assert.equal(result.days[1].items[0].draftId, 'b');
  assert.equal(result.days[6].items[0].draftId, 'last');
  assert.equal(result.counts.scheduled, 3);
  assert.throws(() => buildPulse({ now: 'invalid' }), TypeError);
});

test('local proposals and confirmed platform schedules are distinct, including submitted=true schedules', () => {
  const input = empty();
  input.posts = [{ key: 'prepared', title: '本地稿', status: 'prepared', proposedAt: date(16), imageAvailable: true }, { key: 'scheduled', title: '平台稿', status: 'scheduled', submitted: true, proposedAt: date(17) }];
  const result = buildPulse(input), items = allItems(result);
  assert.equal(items.find(item => item.postKey === 'prepared').scheduleType, 'local-plan');
  assert.equal(items.find(item => item.postKey === 'scheduled').scheduleType, 'platform');
  assert.equal(items.find(item => item.postKey === 'scheduled').status, 'platform-scheduled');
  assert.equal(result.counts.waiting, 1); assert.equal(result.counts.scheduled, 2);
  assert.equal(result.attention[0].page, 'douyin');
});

test('published or submitted content never becomes a new review item because its proposal expired', () => {
  const input = empty();
  input.posts = [{ key: 'published', status: 'published', proposedAt: date(6), reschedulingRequired: true }, { key: 'submitted', status: 'submitted', proposedAt: date(7) }, { key: 'flag', status: 'prepared', submitted: true, proposedAt: date(7) }];
  input.state.drafts = [draft('published', { status: '已发布', scheduledAt: date(1) })];
  const result = buildPulse(input);
  assert.deepEqual(result.counts, { waiting: 0, scheduled: 0, published: 2, blocked: 0 });
  assert.equal(result.attention.length, 0); assert.equal(allItems(result).length, 0);
  assert.deepEqual(result.breakdown.published, { platform: 1, recorded: 1 });
});

test('stale platform schedule requires verification, whereas a stale local plan requires rescheduling', () => {
  const input = empty();
  input.posts = [{ key: 'remote', status: 'scheduled', proposedAt: date(14) }, { key: 'local', status: 'prepared', proposedAt: date(14) }];
  const result = buildPulse(input);
  assert.equal(result.counts.blocked, 2); assert.equal(result.counts.waiting, 0);
  assert.equal(result.attention.find(item => item.postKey === 'remote').kind, 'platform-check');
  assert.match(result.attention.find(item => item.postKey === 'remote').detail, /不要.*重新提交/);
  assert.equal(result.attention.find(item => item.postKey === 'local').kind, 'overdue');
});

test('预览有矛盾标记时不计发布或提交，不占用同日计划，也不掩盖需要核对的凭据', () => {
  for (const fields of [{previewOnly:true,status:'published'}, {trigger:'preview',status:'submitted'},
    {status:'preview',platformReview:{state:'published'}}, {trigger:'preview',status:'skipped',evidence:{}}]) {
    const input = empty();
    input.production.config = {enabled:true,executionMode:'once'};
    input.production.nextRunAt = date(15);
    input.production.runs = [{id:'test',day:'2026-12-15',startedAt:now,submitStartedAt:now,...fields}];
    const result = buildPulse(input);
    assert.equal(result.counts.published,0);
    assert.equal(result.counts.blocked,1);
    assert.equal(result.breakdown.scheduled.production,1);
    assert.match(result.attention.find(row=>row.productionId==='test').detail,/预览与投稿标记冲突/);
    assert.ok(!allItems(result).some(item=>['published','submitted'].includes(item.status)));
  }
});

test('首页按北京时间在开工、宽限期结束和跨日时更新，即使账本没有变化', () => {
  const input=empty(), at=Date.parse(date(15,'12:30'));
  input.automation.config={enabled:true,accountId:'account',browserId:'browser',verifiedAt:now};
  input.automation.items=[{id:'due',status:'approved',scheduledAt:new Date(at).toISOString(),
    approval:{accountId:'account',browserId:'browser'}}];
  const view=ms=>buildPulse({...input,now:ms});
  assert.equal(view(at-1).nextChangeAt,at);
  assert.equal(allItems(view(at))[0].status,'due');
  assert.equal(view(at+1).nextChangeAt,at+600001);
  assert.equal(allItems(view(at+600000))[0].status,'due');
  assert.equal(allItems(view(at+600001))[0].status,'overdue');
  input.automation.items[0].scheduledAt=date(15,'23:59');
  assert.equal(view(Date.parse(date(15,'23:59'))+1).nextChangeAt,Date.parse(date(16,'00:00')));
  assert.equal(view(Date.parse(date(16,'00:00'))).counts.scheduled,0);
});

test('explicit lineage deduplicates drafts, generated videos, production runs and queue receipts', () => {
  const input = empty();
  input.state.drafts = [draft('d', { sourceVideoId: 'v', sourceProductionId: 'p' })];
  input.state.videos = [{ id: 'v', title: '成片', status: 'completed', asset: 'movie.mp4' }];
  input.production.runs = [{ id: 'p', draftId: 'd', videoId: 'v', title: '生成成片', status: 'preview' }];
  input.automation.items = [{ id: 'q', sourceDraftId: 'd', sourceProductionId: 'p', title: '发布成片', status: 'submitted', platformReview: { state: 'published' } }];
  const result = buildPulse(input);
  assert.equal(result.counts.published, 1); assert.equal(result.attention.length, 0);
  assert.equal(result.counts.waiting, 0);
  input.automation.items[0].platformReview = null; input.automation.items[0].status = 'pending';
  const pending = buildPulse(input); assert.equal(pending.counts.waiting, 1); assert.equal(pending.attention.length, 1);
  assert.equal(pending.attention[0].page, 'automation'); assert.equal(pending.attention[0].draftId, 'd');
});

test('matching titles do not merge unrelated content and duplicate post keys do not double-count', () => {
  const input = empty(); input.state.drafts = [draft('1', { title: '同名', pubTitle: '同名' }), draft('2', { title: '同名', pubTitle: '同名' })];
  input.posts = [{ key: 'post', title: '同名', status: 'prepared' }, { key: 'post', title: '同名', status: 'prepared' }];
  const result = buildPulse(input); assert.equal(result.counts.waiting, 3); assert.equal(result.attention.length, 3);
});

test('queue pause, account mismatch and late approvals are visible and excluded from executable schedule count', () => {
  const input = empty(); input.automation.config = { enabled: false, accountId: 'account', browserId: 'browser', verifiedAt: now };
  const approval = { accountId: 'account', browserId: 'browser' };
  input.automation.items = [{ id: 'paused', title: '暂停条目', status: 'approved', scheduledAt: date(16), approval }, { id: 'wrong-account', title: '错误绑定', status: 'approved', scheduledAt: date(17), approval: { ...approval, accountId: 'other' } }, { id: 'late', title: '过期', status: 'approved', scheduledAt: date(14), approval }];
  const result = buildPulse(input);
  assert.equal(result.counts.blocked, 3); assert.equal(result.counts.scheduled, 0);
  assert.equal(allItems(result).find(item => item.automationId === 'paused').status, 'paused');
  input.automation.config.enabled = true;
  assert.equal(buildPulse(input).counts.scheduled, 1);
  input.automation.scheduler.running = false;
  assert.equal(buildPulse(input).counts.scheduled, 0);
});

test('local queue approval outranks a linked proposal, and a draft schedule never becomes a platform receipt', () => {
  const input = empty();
  input.posts = [{ key: 'post', title: '图文提案', status: 'prepared', proposedAt: date(16) }];
  input.state.drafts = [draft('d', { postKey: 'post', scheduledAt: date(16) }), draft('manual', { status: 'scheduled', scheduledAt: date(18) })];
  input.automation.config = { enabled: true, accountId: 'a', browserId: 'b', verifiedAt: now };
  input.automation.items = [{ id: 'q', sourceDraftId: 'd', title: '已批准内容', status: 'approved', scheduledAt: date(17), approval: { accountId: 'a', browserId: 'b' } }];
  const result = buildPulse(input);
  assert.equal(result.counts.waiting, 1); assert.equal(result.counts.scheduled, 2);
  assert.equal(allItems(result).find(item => item.postKey === 'post').scheduleType, 'local-queue');
  assert.equal(allItems(result).find(item => item.draftId === 'manual').scheduleType, 'local-plan');
});

test('unknown submissions outrank stale drafts, while deliberately abandoned preview generation stays closed', () => {
  const input = empty(); input.state.drafts = [draft('d')];
  input.automation.items = [{ id: 'q', sourceDraftId: 'd', title: '待核实提交', status: 'uncertain' }];
  input.production.runs = [{ id: 'abandoned', status: 'failed', previewOnly: true, generationState: 'uncertain' }, { id: 'unresolved', status: 'failed', previewOnly: true, generationState: 'uncertain' }];
  input.production.generationResolutionStatus = [{ runId: 'abandoned', abandoned: true }];
  const result = buildPulse(input);
  assert.equal(result.counts.blocked, 2); assert.equal(result.counts.waiting, 0);
  assert.equal(result.attention.length, 2); assert.ok(result.attention.every(item => item.severity === 'critical'));
});

test('invalid dates and unavailable images cannot appear as usable schedules', () => {
  const input = empty(); input.posts = [{ key: 'date', status: 'prepared', proposedAt: '2026-02-30T20:00:00+08:00' }, { key: 'media', status: 'prepared', proposedAt: date(16), imageAvailable: false }];
  const result = buildPulse(input);
  assert.equal(result.counts.blocked, 2); assert.equal(result.counts.scheduled, 0); assert.equal(result.counts.waiting, 0);
  assert.equal(allItems(result)[0].status, 'blocked');
});

test('production projection is labelled and needs an enabled server-provided next slot', () => {
  const input = empty(); input.production.config = { enabled: true, executionMode: 'daily', productionMode: 'ai-pet' }; input.production.nextRunAt = date(16, '06:00');
  input.production.runs = [{ id: 'used', day: '2026-12-17', previewOnly: false, status: 'failed' }];
  const result = buildPulse(input);
  const projections = allItems(result).filter(item => item.scheduleType === 'production');
  assert.equal(projections.length, 5); assert.ok(projections.every(item => item.projected && item.status === 'projected'));
  assert.equal(result.days[2].items.length, 0); assert.equal(result.counts.published, 0);
  input.production.config.enabled = false; assert.equal(allItems(buildPulse(input)).length, 0);
  input.production.config.enabled = true; delete input.production.nextRunAt; assert.equal(allItems(buildPulse(input)).length, 0);
});

test('operations use complete HTTP snapshots and display recurrence as task plans, not publications', () => {
  const input = empty();
  input.operations.tasks = [
    { id: 'daily', name: '每日选题', enabled: true, readOnly: true, status: 'scheduled', nextRunAt: date(15), schedule: { type: 'daily', time: '20:00', timezone: 'Asia/Shanghai' } },
    { id: 'once', name: '单次查询', enabled: true, status: 'scheduled', nextRunAt: date(16), schedule: { type: 'once', at: date(16) } },
    { id: 'done', name: '已完成制作', enabled: false, status: 'completed' },
    { id: 'failed', name: '失败任务', enabled: false, status: 'failed' },
    { id: 'paused', name: '仅保存', enabled: false, status: 'paused', schedule: { type: 'once', at: date(17) } }
  ];
  input.operations.runs = [{ taskId: 'done', status: 'completed', output: { publicationSubmitted: false } }];
  const result = buildPulse(input);
  assert.equal(result.counts.scheduled, 8); assert.equal(result.counts.published, 0); assert.equal(result.counts.blocked, 1);
  assert.equal(result.breakdown.scheduled.operation, 8);
  assert.equal(result.attention[0].taskId, 'failed');
});

test('weekly schedules respect their own timezone while calendar days stay in Beijing', () => {
  const input = empty();
  input.operations.tasks = [{ id: 'weekly', name: '每周任务', enabled: true, readOnly: true, status: 'scheduled', nextRunAt: '2026-12-15T20:00:00-05:00', schedule: { type: 'weekly', time: '20:00', timezone: 'America/New_York', daysOfWeek: [2, 4] } }];
  const result = buildPulse(input); assert.equal(allItems(result).length, 2);
  assert.equal(result.days[1].items.length, 1); assert.equal(result.days[3].items.length, 1);
  assert.equal(result.days[1].items[0].at, '2026-12-16T01:00:00.000Z');
});

test('七日视图按调度器规则处理回拨日且保留服务器已给出的首次时间', () => {
  const input = empty();
  input.now = '2026-10-24T00:00:00+08:00';
  const task = { id: 'rollback', name: '回拨日检查', enabled: true, readOnly: true, status: 'scheduled',
    nextRunAt: '2026-10-24T00:30:00Z', schedule: { type: 'daily', time: '02:30', timezone: 'Europe/Berlin' } };
  input.operations.tasks = [task];
  const days = buildPulse(input).days;
  assert.equal(days[1].items.length, 1);
  assert.equal(days[1].items[0].at, '2026-10-25T00:30:00.000Z');
  assert.equal(days[2].items[0].at, '2026-10-26T01:30:00.000Z');
  task.nextRunAt = '2026-10-25T01:30:00Z';
  const explicit = buildPulse(input).days[1].items;
  assert.equal(explicit.length, 1); assert.equal(explicit[0].at, '2026-10-25T01:30:00.000Z');
  task.schedule.timezone = 'Invalid/Zone';
  assert.equal(allItems(buildPulse(input)).length, 1);
});

test('output is deterministic and never mutates the provided snapshots', () => {
  const input = empty(); input.posts = [{ key: 'p', title: '原始标题', status: 'prepared', proposedAt: date(16) }];
  const before = JSON.stringify(input);
  const freeze = value => { if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); } return value; };
  freeze(input);
  assert.deepEqual(buildPulse(input), buildPulse(input)); assert.equal(JSON.stringify(input), before);
  assert.doesNotMatch(JSON.stringify(buildPulse(input)), /NaN|undefined/);
});
