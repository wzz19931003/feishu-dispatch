import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, existsSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { assertActivation, run, parseArgs, nextScanTime, createEngine, inspect, MAX_SALES_DETAIL_DEFERRAL_MS, RECENT_LEAD_CHECK_MS } from './cli.mjs';
import { workflowConfig } from './test-fixtures.mjs';
import { WorkflowEvents } from './events.mjs';
import { createBackup } from './backup.mjs';
import { restore } from './restore.mjs';
import { requestStop, acquireLock, writeSnapshot, status, safeDetailStatus, safeAttachmentStatus, KIND } from '../production/control.mjs';

test('v2 rejects disabled or wrong-host activation before engine, network, or lock', async()=>{
  const root=mkdtempSync(path.join(tmpdir(),'shiyeji-v2-guard-'));let calls=0;
  const options={root,host:'PRODUCTION-PC',makeEngine(){calls++;throw new Error('unexpected');}};
  await assert.rejects(run({enabled:false,notification:{enabled:true},allowedHost:'PRODUCTION-PC'},options),{code:'WORKFLOW_DISABLED'});
  await assert.rejects(run({enabled:true,notification:{enabled:true},allowedHost:'DEVELOPER-PC'},options),{code:'WORKFLOW_HOST_NOT_ALLOWED'});
  assert.equal(calls,0);assert.equal(existsSync(path.join(root,'data')),false);
  assert.doesNotThrow(()=>assertActivation({enabled:true,notification:{enabled:true},allowedHost:'production-pc'},'PRODUCTION-PC'));
  assert.doesNotThrow(()=>assertActivation({enabled:true,notification:{enabled:true},allowedHost:'飞书派单生产电脑'},'飞书派单生产电脑'));
  assert.throws(()=>assertActivation({enabled:true,notification:{enabled:true},allowedHost:'飞书派单生产电脑'},'开发电脑'),{code:'WORKFLOW_HOST_NOT_ALLOWED'});
});
test('only explicit single actions are accepted',()=>{
  assert.equal(parseArgs(['--status']),'--status');assert.equal(parseArgs(['--activation-check']),'--activation-check');
  assert.throws(()=>parseArgs([]),{code:'ARGS_INVALID'});assert.throws(()=>parseArgs(['--check','--run']),{code:'ARGS_INVALID'});
});
test('a mirror setup error closes an already-created engine',async()=>{
  let closed=0;
  class FakeEngine{constructor({config}){this.config=config;this.db={};}async close(){closed++;}}
  class BrokenMirror{constructor(){throw Object.assign(new Error('setup failed'),{code:'MIRROR_TEST_FAILURE'});}}
  await assert.rejects(createEngine({dbPath:'data/workflow.sqlite'},{root:tmpdir(),client:{},Engine:FakeEngine,Mirror:BrokenMirror}),{code:'MIRROR_TEST_FAILURE'});
  assert.equal(closed,1);
});
test('attachment setup distinguishes missing, disabled, and blocked configuration without calling Feishu', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'shiyeji-v2-attachment-status-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const config = workflowConfig();
  const file = path.join(root, 'config.attachments.local.json');
  const client = { async api() { assert.fail('setup must not contact Feishu'); } };
  class FakeEngine { constructor({ config }) { this.config = config; this.db = {}; } }
  class FakeMirror {}
  const open = () => createEngine(config, { root, client, Engine: FakeEngine, Mirror: FakeMirror, enableAttachmentRuntime: true });
  assert.equal((await open()).attachmentSetupState, 'not_configured');
  writeFileSync(file, JSON.stringify({ enabled: false }));
  assert.equal((await open()).attachmentSetupState, 'disabled');
  writeFileSync(file, '{malformed private fixture');
  const blocked = await open();
  assert.equal(blocked.attachmentSetupState, 'blocked');
  assert.equal(blocked.attachmentError, 'ATTACHMENT_CONFIG_INVALID');
  assert.equal(blocked.attachments, undefined);
});
test('personal clients and tenant-token cache are reused instead of reauthenticating per customer',async()=>{
  const config=workflowConfig();
  class FakeEngine{constructor({config}){this.config=config;this.db={};}async close(){}}
  class CapturingMirror{constructor(options){this.clientFactory=options.clientFactory;}}
  const sourceClient={},engine=await createEngine(config,{root:tmpdir(),client:sourceClient,Engine:FakeEngine,Mirror:CapturingMirror});
  const factory=engine.mirror.clientFactory,first=factory(config.members[0].target.appToken);let authentications=0;
  first.fetch=async()=>{authentications++;return new Response(JSON.stringify({access_token:'fake-offline-token',expires_in:7200}),{status:200,headers:{'content-type':'application/json'}});};
  await first.tenantToken();await factory(config.members[0].target.appToken).tenantToken();
  assert.equal(authentications,1);assert.equal(factory(config.appToken),sourceClient);
  assert.equal(factory(config.members[0].target.appToken),first);assert.notEqual(factory(config.members[1].target.appToken),first);
});
test('online schema inspection also checks disabled members that can be manually assigned',async()=>{
  const config=workflowConfig();config.members[1].enabled=false;const seen=[];
  const targets=[{appToken:config.appToken,fields:config.fields.leads},...config.members.map(m=>m.target)];
  const client={async api(url){const target=targets.find(t=>url.includes('/'+t.appToken+'/'));assert(target);seen.push(target.appToken);return{items:Object.entries(target.fields).map(([key,spec])=>({field_id:spec.fieldId,field_name:key,type:spec.types[0],property:{multiple:false}})),has_more:false};}};
  const result=await inspect(config,client);assert.equal(result.targetsChecked,3);assert(seen.includes(config.members[1].target.appToken));
});
test('feedback and pending events wake before the ten-minute compensation scan',()=>{
  assert.equal(nextScanTime({now:1000,pollSeconds:600,nextRetryAt:2000}),2000);
  assert.equal(nextScanTime({now:1000,pollSeconds:600,nextRetryAt:500}),2000);
  assert.equal(nextScanTime({now:1000,pollSeconds:600}),601000);
  assert.equal(nextScanTime({now:1000,pollSeconds:600,hasError:true,nextRetryAt:2000}),61000);
});
test('the runner preempts only deferred work when a core event arrives', { timeout: 5000 }, async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'shiyeji-v2-idle-fixture-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(path.join(root, 'config.workflow.local.json'), '{}');
  let eventHandler, eventQueued = false;
  const calls = [];
  class FakeEvents {
    status() { return { state: eventHandler ? 'connected' : 'idle' }; }
    async start(handler) { eventHandler = handler; }
    async stop() {}
  }
  const engine = {
    status: () => ({ initialized: true }),
    async scan(options) {
      assert.equal(options.deferSalesDetails, true);
      calls.push('core scan');
      return { ok: true, salesDetailsReady: true };
    },
    async acceptEvent() { calls.push('core event'); eventQueued = true; return true; },
    async processPendingEvents() { if (eventQueued) { calls.push('targeted event'); requestStop(root); } },
    async syncDeferredSalesDetails({ signal }) {
      calls.push('idle slice');
      await eventHandler({ id: 'fixture-event' });
      assert.equal(signal.aborted, true);
      calls.push('idle cancelled');
      return { detailPreempted: 1, detailPending: 2 };
    },
    async close() { calls.push('closed'); },
  };
  await run({ enabled: true, notification: { enabled: true }, allowedHost: 'OFFLINE-FIXTURE', pollSeconds: 600 },
    { root, host: 'OFFLINE-FIXTURE', client: {}, Events: FakeEvents, makeEngine: async () => engine });
  assert.deepEqual(calls, ['core scan', 'idle slice', 'core event', 'idle cancelled', 'targeted event', 'closed']);
});

test('twenty completed record events leave the regular sweep on its original schedule', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'shiyeji-v2-targeted-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(path.join(root, 'config.workflow.local.json'), '{}');
  const start = Date.now();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: start });
  const scans = [];
  let eventHandler, queued = 0, processed = 0, finished = false;
  class FakeEvents {
    status() { return { state: eventHandler ? 'connected' : 'idle' }; }
    async start(handler) { eventHandler = handler; }
    async stop() {}
  }
  const engine = {
    status: () => ({ initialized: true }), async acceptEvent() { queued++; return true; },
    nextTargetRetryAt() { return queued ? Date.now() : null; }, fullRetryTimes() { return {}; },
    async processPendingEvents({ includeRetries }) { assert.equal(includeRetries, true); processed += queued; queued = 0; },
    async scan() { scans.push(Date.now()); if (scans.length === 2) requestStop(root); return { ok: true }; }, async close() {},
  };
  const running = run({ enabled: true, notification: { enabled: true }, allowedHost: 'OFFLINE-FIXTURE', pollSeconds: 600 },
    { root, host: 'OFFLINE-FIXTURE', client: {}, Events: FakeEvents, makeEngine: async () => engine });
  running.finally(() => { finished = true; }).catch(() => {});
  for (let i = 0; i <= 610 && !finished; i++) {
    await new Promise(resolve => setImmediate(resolve));
    if (i >= 4 && i < 44 && i % 2 === 0) await eventHandler({ id: `fixture-event-${i}` });
    t.mock.timers.tick(1000);
  }
  if (!finished) { requestStop(root); t.mock.timers.tick(1000); }
  await running;
  assert.equal(processed, 20);
  assert.deepEqual(scans, [start, start + 600_000]);
});

test('sales details use their own readiness signal while an operator-link error remains visible', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'shiyeji-v2-details-error-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(path.join(root, 'config.workflow.local.json'), '{}');
  let calls = 0;
  class FakeEvents { status() { return { state: 'connected' }; } async stop() {} }
  const engine = {
    status: () => ({ initialized: true }),
    async scan() { return { ok: false, salesDetailsReady: true, errors: [{ code: 'OPERATOR_LINK_FAILURE' }] }; },
    async syncDeferredSalesDetails() { calls++; requestStop(root); return { detailWrites: 1, detailPending: 0 }; },
    async close() {},
  };
  await run({ enabled: true, notification: { enabled: true }, allowedHost: 'OFFLINE-FIXTURE', events: false },
    { root, host: 'OFFLINE-FIXTURE', client: {}, Events: FakeEvents, makeEngine: async () => engine });
  assert.equal(calls, 1);
});

test('repeated one-second retries give three sales bounded turns without suppressing a new event', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'shiyeji-v2-details-fair-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(path.join(root, 'config.workflow.local.json'), '{}');
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: Date.now() });
  let eventHandler, scans = 0, completed = false;
  const turns = [];
  let lastTurn = Date.now();
  class FakeEvents {
    status() { return { state: eventHandler ? 'connected' : 'idle' }; }
    async start(handler) { eventHandler = handler; }
    async stop() {}
  }
  const engine = {
    status: () => ({ initialized: true }),
    async scan() { scans++; return { ok: true, salesDetailsReady: true, nextRetryAt: Date.now() + 1000 }; },
    async acceptEvent() {},
    async syncDeferredSalesDetails({ signal }) {
      turns.push(Date.now() - lastTurn); lastTurn = Date.now();
      assert(turns.at(-1) <= MAX_SALES_DETAIL_DEFERRAL_MS + 1000);
      if (turns.length === 2) {
        await eventHandler({ id: 'offline-new-core-event' });
        assert.equal(signal.aborted, true);
      }
      if (turns.length === 3) requestStop(root);
      return { detailWrites: 1, detailPending: 3 - turns.length };
    },
    async close() {},
  };
  const running = run({ enabled: true, notification: { enabled: true }, allowedHost: 'OFFLINE-FIXTURE', pollSeconds: 600 },
    { root, host: 'OFFLINE-FIXTURE', client: {}, Events: FakeEvents, makeEngine: async () => engine });
  running.finally(() => { completed = true; }).catch(() => {});
  for (let tick = 0; tick < 110 && !completed; tick++) {
    await new Promise(resolve => setImmediate(resolve));
    t.mock.timers.tick(1000);
  }
  if (!completed) requestStop(root);
  t.mock.timers.tick(1000);
  await running;
  assert.equal(turns.length, 3);
  assert(scans > turns.length);
});

test('interrupted core passes cannot reset the age of already validated detail work', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'shiyeji-v2-persistent-detail-age-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(path.join(root, 'config.workflow.local.json'), '{}');
  const initial = 1_760_000_000_000;
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: initial });
  let scans = 0, details = 0, completed = false;
  class FakeEvents { status() { return { state: 'connected' }; } async stop() {} }
  const engine = {
    status: () => ({ initialized: true, salesDetailsReady: true,
      salesDetails: { detailPending: 1, detailOldestPendingAt: initial, detailNextAttemptAt: initial } }),
    async scan() { scans++; return { ok: true, stopped: scans % 4 !== 1, salesDetailsReady: scans % 4 === 1, nextRetryAt: Date.now() }; },
    async syncDeferredSalesDetails() {
      details++;
      assert(Date.now() - initial <= MAX_SALES_DETAIL_DEFERRAL_MS + 1000);
      requestStop(root); return { detailPending: 0, detailOldestPendingAt: 0 };
    }, async close() {},
  };
  const running = run({ enabled: true, notification: { enabled: true }, allowedHost: 'OFFLINE-FIXTURE', events: false },
    { root, host: 'OFFLINE-FIXTURE', client: {}, Events: FakeEvents, makeEngine: async () => engine });
  running.finally(() => { completed = true; }).catch(() => {});
  for (let tick = 0; tick < 45 && !completed; tick++) { await new Promise(resolve => setImmediate(resolve)); t.mock.timers.tick(1000); }
  if (!completed) { requestStop(root); t.mock.timers.tick(1000); }
  await running;
  assert.equal(details, 1); assert(scans > 4);
});

test('detail and attachment status expose fixed diagnostics without raw record or customer values', t => {
  const root = mkdtempSync(path.join(tmpdir(), 'shiyeji-v2-safe-detail-status-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const lease = acquireLock(root);
  try {
    const value = { detailPending: 1, detailAttemptsTotal: 3, detailLastAttemptAt: 1_760_000_000_000,
      detailLastErrorCode: 'SALES_DETAIL_TIMEOUT', recordId: 'recPrivateFixture', customerWechat: 'private-fixture-value', detailUnexpectedSecret: 123 };
    writeSnapshot(root, { kind: KIND, ...lease.lock, checkedAt: new Date().toISOString(), salesDetails: value,
      attachmentSync: { state: 'enabled', ready: true, configuredTargets: 2, expiredProofs: 1, notYetValidProofs: -1,
        errorCode: 'ATTACHMENT_EFFECTIVE_ACL_UNVERIFIED', fileToken: 'private-fixture-value' } });
    assert.deepEqual(status(root).salesDetails, { detailPending: 1, detailAttemptsTotal: 3,
      detailLastAttemptAt: 1_760_000_000_000, detailLastErrorCode: 'SALES_DETAIL_TIMEOUT' });
    assert.equal(JSON.stringify(status(root)).includes('private-fixture-value'), false);
    assert.equal(safeDetailStatus({ detailPending: -1, detailLastErrorCode: 'unsafe error with private details' }), undefined);
    assert.equal(safeDetailStatus({}), undefined);
    assert.deepEqual(status(root).attachmentSync, { state: 'enabled', ready: true, configuredTargets: 2, expiredProofs: 1,
      errorCode: 'ATTACHMENT_EFFECTIVE_ACL_UNVERIFIED' });
    assert.deepEqual(safeAttachmentStatus({ state: 'blocked', ready: true, errorCode: 'unsafe private fixture' }), { state: 'blocked' });
  } finally { lease.release(); }
});

test('a previously-ready salesperson who stops new work still passes the historical detail guard', async () => {
  const config = { ...workflowConfig(), staffManagement: { enabled: true } };
  const member = config.members[0]; member.enabled = false;
  const registered = { ...member, role: 'sales', ready: true, retired: false, state: 'disabled', recordId: 'recOfflineDisabledSales' };
  class FakeEngine {
    constructor({ config }) { this.config = config; this.db = {}; }
    async refreshMembers() { return this.config.members; }
    async close() {}
  }
  class FakeRoster { constructor() { this.healthy = true; } registry() { return [registered]; } }
  class FakeProvisioner { privateSharing() { return true; } members() {} }
  class FakeAdmin { async getSharing() { return {}; } async listMembers() { return [{ isApp: true, perm: 'full_access' }]; } }
  class CapturingMirror { constructor(options) { this.audit = options.auditDetailsTarget; } }
  const engine = await createEngine(config, {
    root: tmpdir(), client: {}, Engine: FakeEngine, Mirror: CapturingMirror,
    Roster: FakeRoster, Provisioner: FakeProvisioner, Admin: FakeAdmin,
  });
  assert.equal(await engine.mirror.audit(member, () => false, new AbortController().signal), true);
  registered.retired = true;
  assert.equal(await engine.mirror.audit(member, () => false, new AbortController().signal), false);
});

test('a pending WebSocket handshake cannot delay core work or its two-minute error retry', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'shiyeji-v2-async-websocket-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(path.join(root, 'config.workflow.local.json'), '{}');
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: Date.now() });
  let state = 'idle', resolveStart, starts = 0, completed = false;
  const scans = [];
  class FakeEvents {
    status() { return { state }; }
    async start() { starts++; state = 'connecting'; await new Promise(resolve => { resolveStart = resolve; }); state = 'stopped'; }
    async stop() { resolveStart?.(); }
  }
  const engine = {
    status: () => ({ initialized: true }),
    async scan() {
      scans.push(Date.now());
      if (scans.length === 1) throw Object.assign(new Error('offline scan timeout'), { code: 'CORE_FIXTURE_FAILURE' });
      requestStop(root); return { ok: true };
    },
    async close() { assert.equal(state, 'stopped'); },
  };
  const running = run({ enabled: true, notification: { enabled: true }, allowedHost: 'OFFLINE-FIXTURE', pollSeconds: 600 },
    { root, host: 'OFFLINE-FIXTURE', client: {}, Events: FakeEvents, makeEngine: async () => engine });
  running.finally(() => { completed = true; }).catch(() => {});
  for (let tick = 0; tick < 125 && !completed; tick++) { await new Promise(resolve => setImmediate(resolve)); t.mock.timers.tick(1000); }
  if (!completed) { requestStop(root); t.mock.timers.tick(1000); }
  await running;
  assert.equal(starts, 1); assert.equal(scans.length, 2);
  assert.equal(scans[1] - scans[0], 120_000);
});

test('a master event arriving in mirror work yields to targeted notices without a polling sleep', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'shiyeji-v2-event-priority-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(path.join(root, 'config.workflow.local.json'), '{}');
  let eventHandler, queued = false;
  const config = { enabled: true, notification: { enabled: true }, allowedHost: 'OFFLINE-FIXTURE', appToken: 'OFFLINE-SOURCE', tableIds: { leads: 'OFFLINE-TABLE' } };
  const calls = [];
  class FakeEvents {
    status() { return { state: eventHandler ? 'connected' : 'idle' }; }
    async start(handler) { eventHandler = handler; }
    async stop() {}
  }
  const engine = {
    config, status: () => ({ initialized: true }),
    async processPendingEvents() { if (queued) { calls.push('targeted notice'); requestStop(root); } },
    async acceptEvent() { queued = true; calls.push('event persisted'); return true; },
    async scan({ shouldStop }) {
      calls.push('mirror entered');
      await eventHandler({ id: 'offline-new-master', appToken: config.appToken, tableId: config.tableIds.leads, recordIds: ['recOfflineNew'] });
      assert.equal(shouldStop(), true); calls.push('mirror yielded');
      return { ok: true, stopped: true };
    },
    async close() { calls.push('closed'); },
  };
  await run(config, { root, host: 'OFFLINE-FIXTURE', client: {}, Events: FakeEvents, makeEngine: async () => engine });
  assert.deepEqual(calls, ['mirror entered', 'event persisted', 'mirror yielded', 'targeted notice', 'closed']);
});

test('connected runtime recovers a missed new-lead event without waiting for the regular scan', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'shiyeji-v2-recent-probe-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(path.join(root, 'config.workflow.local.json'), '{}');
  const started = Date.now();
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: started });
  const config = { ...workflowConfig(), enabled: true, notification: { enabled: true }, allowedHost: 'OFFLINE-FIXTURE' };
  config.fields.leads.leadDate = { fieldId: 'fldRecentLeadDate123', types: [5] };
  let discovered = false, handled, probes = 0, scans = 0, finished = false;
  class QuietEvents {
    status() { return { state: 'connected' }; }
    async stop() {}
  }
  const engine = {
    config, status: () => ({ initialized: true }),
    async scan() { scans++; return { ok: true }; },
    async discoverRecentLeads(signal) { assert.equal(signal.aborted, false); probes++; discovered = true; return 1; },
    async processPendingEvents() {
      if (!discovered) return;
      handled = Date.now() - started;
      const current = status(root);
      assert.deepEqual(current.recentLeadCheck, { checks: 1, discovered: 1 });
      requestStop(root);
    },
    async close() {},
  };
  const running = run(config, { root, host: 'OFFLINE-FIXTURE', client: {}, Events: QuietEvents, makeEngine: async () => engine });
  running.finally(() => { finished = true; }).catch(() => {});
  for (let i = 0; i < RECENT_LEAD_CHECK_MS / 1000 + 5 && !finished; i++) { await new Promise(resolve => setImmediate(resolve)); t.mock.timers.tick(1000); }
  if (!finished) { requestStop(root); t.mock.timers.tick(1000); }
  await running;
  assert.equal(probes, 1);
  assert.equal(scans, 1);
  assert(handled >= RECENT_LEAD_CHECK_MS && handled <= RECENT_LEAD_CHECK_MS + 1000);
});

for (const scenario of ['no_lead_date', 'blocked_lead_probe']) test(`recent sales feedback wakes targeted work with ${scenario}`, async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'shiyeji-v2-feedback-probe-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(path.join(root, 'config.workflow.local.json'), '{}');
  const started = Date.now();
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: started });
  const config = { ...workflowConfig(), enabled: true, notification: { enabled: true }, allowedHost: 'OFFLINE-FIXTURE' };
  if (scenario === 'blocked_lead_probe') config.fields.leads.leadDate = { fieldId: 'fldRecentLeadDate123', types: [5] };
  else delete config.fields.leads.leadDate;
  let feedbackPending = false, handled, leadCalls = 0, leadAborted = false, finished = false;
  class QuietEvents { status() { return { state: 'connected' }; } async stop() {} }
  const engine = {
    config, status: () => ({ initialized: true }),
    async scan() { return { ok: true }; },
    async discoverRecentLeads(signal) {
      leadCalls++;
      await new Promise(resolve => signal.addEventListener('abort', () => { leadAborted = true; resolve(); }, { once: true }));
      return 0;
    },
    async discoverRecentFeedback(signal) {
      assert.equal(signal.aborted, false);
      feedbackPending = true;
      return 1;
    },
    async processPendingEvents() {
      if (!feedbackPending) return;
      handled = Date.now() - started;
      const snapshot = JSON.parse(readFileSync(path.join(root, 'data', 'production.status.json'), 'utf8'));
      assert.deepEqual(snapshot.recentFeedbackCheck, { checks: 1, discovered: 1 });
      assert.equal(snapshot.fullScanAttempt.result, 'completed');
      requestStop(root);
    },
    async close() {},
  };
  const running = run(config, { root, host: 'OFFLINE-FIXTURE', client: {}, Events: QuietEvents, makeEngine: async () => engine });
  running.finally(() => { finished = true; }).catch(() => {});
  for (let i = 0; i < RECENT_LEAD_CHECK_MS / 1000 + 5 && !finished; i++) { await new Promise(resolve => setImmediate(resolve)); t.mock.timers.tick(1000); }
  if (!finished) { requestStop(root); t.mock.timers.tick(1000); }
  await running;
  assert(handled >= RECENT_LEAD_CHECK_MS && handled <= RECENT_LEAD_CHECK_MS + 1000);
  assert.equal(leadCalls, scenario === 'blocked_lead_probe' ? 1 : 0);
  assert.equal(leadAborted, scenario === 'blocked_lead_probe');
});

test('disconnected polling checks new leads every 25 seconds without scanning all tables more than every three minutes', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'shiyeji-v2-disconnected-budget-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(path.join(root, 'config.workflow.local.json'), '{}');
  const started = Date.now();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: started });
  const config = { ...workflowConfig(), enabled: true, notification: { enabled: true }, allowedHost: 'OFFLINE-FIXTURE', pollSeconds: 30 };
  config.fields.leads.leadDate = { fieldId: 'fldRecentLeadDate123', types: [5] };
  const scans = [], probes = [];
  let finished = false;
  class ReconnectingEvents { status() { return { state: 'reconnecting' }; } async stop() {} }
  const engine = {
    config, status: () => ({ initialized: true }),
    async scan() {
      scans.push(Date.now() - started);
      if (scans.length === 2) requestStop(root);
      return { ok: true };
    },
    async discoverRecentLeads() { probes.push(Date.now() - started); return 0; },
    async close() {},
  };
  const running = run(config, { root, host: 'OFFLINE-FIXTURE', client: {}, Events: ReconnectingEvents, makeEngine: async () => engine });
  running.finally(() => { finished = true; }).catch(() => {});
  for (let i = 0; i < 185 && !finished; i++) { await new Promise(resolve => setImmediate(resolve)); t.mock.timers.tick(1000); }
  if (!finished) { requestStop(root); t.mock.timers.tick(1000); }
  await running;
  assert.deepEqual(scans, [0, 180_000]);
  assert.deepEqual(probes, [25_000, 50_000, 75_000, 100_000, 125_000, 150_000, 175_000]);
});

test('a failed full scan backs off even when disconnected and ordinary reconciliation is due', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'shiyeji-v2-scan-backoff-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(path.join(root, 'config.workflow.local.json'), '{}');
  const started = Date.now();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: started });
  let finished = false;
  const scans = [];
  class ReconnectingEvents { status() { return { state: 'reconnecting' }; } async stop() {} }
  const engine = {
    status: () => ({ initialized: true }), fullRetryTimes: () => ({ reconciliation: Date.now() }),
    async scan() {
      scans.push(Date.now() - started);
      if (scans.length === 3) requestStop(root);
      return { ok: false, errors: [{ code: 'NETWORK_OR_TIMEOUT' }] };
    },
    async close() {},
  };
  const config = { enabled: true, notification: { enabled: true }, allowedHost: 'OFFLINE-FIXTURE', pollSeconds: 30 };
  const running = run(config, { root, host: 'OFFLINE-FIXTURE', client: {}, Events: ReconnectingEvents, makeEngine: async () => engine });
  running.finally(() => { finished = true; }).catch(() => {});
  for (let i = 0; i < 365 && !finished; i++) { await new Promise(resolve => setImmediate(resolve)); t.mock.timers.tick(1000); }
  if (!finished) { requestStop(root); t.mock.timers.tick(1000); }
  await running;
  assert.deepEqual(scans, [0, 120_000, 360_000]);
});

for (const traffic of ['repeated', 'sixty_seconds']) test(`a full pass yields to ${traffic} master traffic and resumes when it settles`, async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'shiyeji-v2-full-pass-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(path.join(root, 'config.workflow.local.json'), '{}');
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: Date.now() });
  let eventHandler, scans = 0, complete = 0, queued = 0, processed = 0, finished = false;
  const preemptions = traffic === 'repeated' ? 5 : 1;
  const config = { enabled: true, notification: { enabled: true }, allowedHost: 'OFFLINE-FIXTURE', appToken: 'OFFLINE-SOURCE', tableIds: { leads: 'OFFLINE-TABLE' } };
  class FakeEvents { status() { return { state: eventHandler ? 'connected' : 'idle' }; } async start(handler) { eventHandler = handler; } async stop() {} }
  const engine = {
    config, status: () => ({ initialized: true }), async acceptEvent() { queued++; return true; },
    nextTargetRetryAt() { return queued ? Date.now() : null; },
    async processPendingEvents() { processed += queued; queued = 0; },
    async scan({ shouldStop }) {
      scans++;
      if (traffic === 'sixty_seconds' && scans === 1) t.mock.timers.tick(61_000);
      if (scans <= preemptions) {
        await eventHandler({ id: `offline-master-${scans}`, appToken: config.appToken, tableId: config.tableIds.leads, recordIds: ['recOfflineChanging'] });
        assert.equal(shouldStop(), true);
        return { ok: true, stopped: true };
      }
      assert.equal(shouldStop(), false);
      complete++; requestStop(root); return { ok: true };
    }, async close() {},
  };
  const running = run(config, { root, host: 'OFFLINE-FIXTURE', client: {}, Events: FakeEvents, makeEngine: async () => engine });
  running.finally(() => { finished = true; }).catch(() => {});
  for (let i = 0; i < 30 && !finished; i++) {
    await new Promise(resolve => setImmediate(resolve));
    t.mock.timers.tick(1000);
  }
  if (!finished) { requestStop(root); t.mock.timers.tick(1000); }
  await running;
  assert.equal(processed, preemptions);
  assert.equal(complete, 1);
  assert.equal(scans, preemptions + 1);
});

test('timed retries run without new events and yield after two interrupted full passes', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'shiyeji-v2-timed-retry-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(path.join(root, 'config.workflow.local.json'), '{}');
  const started = Date.now();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: started });
  let due = started + 3000, scans = 0, finished = false;
  const order = [];
  class QuietEvents { status() { return { state: 'connected' }; } async stop() {} }
  const engine = {
    status: () => ({ initialized: true }), nextTargetRetryAt() { return due; },
    async processPendingEvents() {
      if (Date.now() < due) return;
      due = Date.now() + 3000;
      order.push('retry processed');
    },
    async scan({ shouldStop }) {
      scans++;
      assert.equal(shouldStop(), false);
      t.mock.timers.tick(3000);
      if (scans <= 2) {
        assert.equal(shouldStop(), true);
        order.push('scan yielded');
        return { ok: true, stopped: true };
      }
      assert.equal(shouldStop(), false);
      order.push('scan resumed');
      requestStop(root);
      return { ok: true };
    },
    async close() {},
  };
  const config = { enabled: true, notification: { enabled: true }, allowedHost: 'OFFLINE-FIXTURE', pollSeconds: 600 };
  const running = run(config, { root, host: 'OFFLINE-FIXTURE', client: {}, Events: QuietEvents, makeEngine: async () => engine });
  running.finally(() => { finished = true; }).catch(() => {});
  for (let i = 0; i < 15 && !finished; i++) {
    await new Promise(resolve => setImmediate(resolve));
    t.mock.timers.tick(1000);
  }
  if (!finished) { requestStop(root); t.mock.timers.tick(1000); }
  await running;
  assert.deepEqual(order, ['scan yielded', 'retry processed', 'scan yielded', 'retry processed', 'scan resumed']);
});

test('a newly confirmed reassignment can remove stale access during unrelated scan backoff', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'shiyeji-v2-urgent-backoff-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(path.join(root, 'config.workflow.local.json'), '{}');
  const started = Date.now(), due = started + 3000;
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: started });
  let urgentAt, finished = false;
  const scans = [];
  class QuietEvents { status() { return { state: 'connected' }; } async stop() {} }
  const engine = {
    status: () => ({ initialized: true }),
    nextTargetRetryAt: () => urgentAt ? null : due,
    fullRetryTimes: () => ({ urgent: urgentAt }),
    async processPendingEvents() {
      if (Date.now() < due || urgentAt) return;
      urgentAt = Date.now();
      return { urgentReconciliation: true };
    },
    async scan() {
      scans.push(Date.now() - started);
      if (scans.length === 1) return { ok: false, errors: [{ code: 'NETWORK_OR_TIMEOUT' }] };
      requestStop(root);
      return { ok: true };
    },
    async close() {},
  };
  const config = { enabled: true, notification: { enabled: true }, allowedHost: 'OFFLINE-FIXTURE', pollSeconds: 600 };
  const running = run(config, { root, host: 'OFFLINE-FIXTURE', client: {}, Events: QuietEvents, makeEngine: async () => engine });
  running.finally(() => { finished = true; }).catch(() => {});
  for (let i = 0; i < 10 && !finished; i++) { await new Promise(resolve => setImmediate(resolve)); t.mock.timers.tick(1000); }
  if (!finished) { requestStop(root); t.mock.timers.tick(1000); }
  await running;
  assert.deepEqual(scans, [0, 3000]);
});

test('urgent reconciliation bypasses the ordinary five-minute sweep interval', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'shiyeji-v2-urgent-sweep-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(path.join(root, 'config.workflow.local.json'), '{}');
  const started = Date.now(), urgent = started + 35_000;
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: started });
  const scans = [];
  let finished = false;
  class QuietEvents { status() { return { state: 'connected' }; } async stop() {} }
  const engine = {
    status: () => ({ initialized: true }),
    fullRetryTimes() { return { reconciliation: started + 5000, urgent: scans.length < 2 ? urgent : null }; },
    async scan() {
      scans.push(Date.now());
      if (scans.length === 3) requestStop(root);
      return { ok: true };
    },
    async close() {},
  };
  const config = { enabled: true, notification: { enabled: true }, allowedHost: 'OFFLINE-FIXTURE', pollSeconds: 600 };
  const running = run(config, { root, host: 'OFFLINE-FIXTURE', client: {}, Events: QuietEvents, makeEngine: async () => engine });
  running.finally(() => { finished = true; }).catch(() => {});
  for (let i = 0; i <= 340 && !finished; i++) { await new Promise(resolve => setImmediate(resolve)); t.mock.timers.tick(1000); }
  if (!finished) { requestStop(root); t.mock.timers.tick(1000); }
  await running;
  assert.deepEqual(scans, [started, urgent, urgent + 300_000]);
});

test('a personal event aborts attachment work and resumes core without the extra one-second sleep', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'shiyeji-v2-attachment-priority-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(path.join(root, 'config.workflow.local.json'), '{}');
  let eventHandler, queued = false;
  const calls = [];
  class FakeEvents { status() { return { state: eventHandler ? 'connected' : 'idle' }; } async start(handler) { eventHandler = handler; } async stop() {} }
  const engine = {
    status: () => ({ initialized: true }), async acceptEvent() { queued = true; return true; },
    isSalesEvent: event => event.appToken === 'PERSONAL' && event.tableId === 'PERSONAL-TABLE',
    async scan() { calls.push('core'); return { ok: true }; },
    async processPendingEvents() { if (queued) { calls.push('targeted feedback'); requestStop(root); } },
    attachmentDueAt() { return 0; },
    async syncDeferredAttachments({ signal }) {
      calls.push('attachment');
      await eventHandler({ id: 'offline-child-change', appToken: 'PERSONAL', tableId: 'PERSONAL-TABLE' });
      assert.equal(signal.aborted, true); calls.push('attachment cancelled');
    }, async close() {},
  };
  await run({ enabled: true, notification: { enabled: true }, allowedHost: 'OFFLINE-FIXTURE' },
    { root, host: 'OFFLINE-FIXTURE', client: {}, Events: FakeEvents, makeEngine: async () => engine });
  assert.deepEqual(calls, ['core', 'attachment', 'attachment cancelled', 'targeted feedback']);
});
function fakeSdk(){
  const captured={closes:0,handlers:{}};
  return {captured,sdk:{EventDispatcher:class{register(handlers){captured.handlers=handlers;return this;}},WSClient:class{
    constructor(options){this.options=options;}
    start(){this.options.onReady();}
    async close(){captured.closes++;}
  }}};
}
test('one event stream accepts only exact configured master and personal table identities',async()=>{
  const {captured,sdk}=fakeSdk(),received=[];
  const config={appId:'fake-app',appSecret:'fake-secret',appToken:'MASTER',tableIds:{leads:'LEADS'},members:[{target:{appToken:'CHILD',tableId:'PERSONAL'}}]};
  let currentConfig=config;
  const events=new WorkflowEvents(config,{sdkLoader:async()=>sdk,timeoutMs:500,currentConfig:()=>currentConfig});
  await events.start(e=>received.push(`${e.appToken}/${e.tableId}`));
  const deliver=async(base,table)=>captured.handlers['drive.file.bitable_record_changed_v1']({header:{event_id:'test'},event:{file_token:base,table_id:table,action_list:[{record_id:'rec_test',action:'record_edited'}]}});
  await deliver('MASTER','LEADS');await deliver('CHILD','PERSONAL');await deliver('CHILD','OTHER');await deliver('FOREIGN','LEADS');
  assert.deepEqual(received,['MASTER/LEADS','CHILD/PERSONAL']);
  currentConfig={...config,members:[...config.members,{target:{appToken:'NEWCHILD',tableId:'NEWPERSONAL'}}]};
  await deliver('NEWCHILD','NEWPERSONAL');assert.equal(received.length,3);
  currentConfig={...config,members:currentConfig.members.slice(1)};await deliver('CHILD','PERSONAL');assert.equal(received.length,3);
  const oldHandler=captured.handlers['drive.file.bitable_record_changed_v1'];await events.stop();
  await oldHandler({event:{file_token:'MASTER',table_id:'LEADS'}});
  assert.equal(received.length,3);assert.equal(captured.closes,1);assert.equal(events.status().state,'stopped');
});
test('event shutdown drains an accepted callback before finishing',async()=>{
  const {captured,sdk}=fakeSdk();let release,done=false;
  const blocked=new Promise(resolve=>{release=resolve;});
  const events=new WorkflowEvents({appToken:'MASTER',tableIds:{leads:'LEADS'},members:[]},{sdkLoader:async()=>sdk,timeoutMs:500});
  await events.start(async()=>{await blocked;done=true;});
  const processing=captured.handlers['drive.file.bitable_record_changed_v1']({event:{file_token:'MASTER',table_id:'LEADS'}});
  await Promise.resolve();const stopping=events.stop();await Promise.resolve();assert.equal(done,false);
  release();await Promise.all([processing,stopping]);assert.equal(done,true);
});
test('durable inbox failure rejects the event instead of acknowledging loss',async()=>{
  const {captured,sdk}=fakeSdk();
  const events=new WorkflowEvents({appToken:'MASTER',tableIds:{leads:'LEADS'},members:[]},{sdkLoader:async()=>sdk,timeoutMs:500});
  await events.start(async()=>{throw new Error('private database detail must not escape');});
  await assert.rejects(captured.handlers['drive.file.bitable_record_changed_v1']({event:{file_token:'MASTER',table_id:'LEADS'}}),{code:'EVENT_HANDLER_FAILED'});
  assert.equal(events.status().state,'handler_error');await events.stop();
});
test('SDK close failure still drains callbacks before the database may close',async()=>{
  const {captured,sdk}=fakeSdk();sdk.WSClient.prototype.close=async()=>{throw new Error('close failed');};
  let release,finished=false;const blocked=new Promise(resolve=>{release=resolve;});
  const events=new WorkflowEvents({appToken:'MASTER',tableIds:{leads:'LEADS'},members:[]},{sdkLoader:async()=>sdk,timeoutMs:500});
  await events.start(async()=>{await blocked;finished=true;});
  const processing=captured.handlers['drive.file.bitable_record_changed_v1']({event:{file_token:'MASTER',table_id:'LEADS'}});
  await Promise.resolve();const stopping=events.stop();stopping.catch(()=>{});await Promise.resolve();assert.equal(finished,false);
  release();await processing;await assert.rejects(stopping);assert.equal(finished,true);assert.equal(events.status().state,'stopped');
});
test('consistent v2 backup contains committed WAL and restore refuses overwrite and tampering',async()=>{
  const root=mkdtempSync(path.join(tmpdir(),'shiyeji-v2-backup-'));mkdirSync(path.join(root,'data'));
  const source=path.join(root,'data/workflow.sqlite'),db=new DatabaseSync(source);
  db.exec('PRAGMA journal_mode=WAL;CREATE TABLE v2_meta(id);CREATE TABLE v2_snapshots(id);CREATE TABLE v2_outbox(id);CREATE TABLE v2_mirrors(id);INSERT INTO v2_snapshots VALUES(1);');
  const backup=await createBackup({root});assert.equal(backup.counts.v2_snapshots,1);assert.equal(backup.integrity,'ok');db.close();
  const destination=mkdtempSync(path.join(tmpdir(),'shiyeji-v2-restored-'));
  assert.equal(restore({from:backup.folder,root:destination}).restored,true);
  assert.throws(()=>restore({from:backup.folder,root:destination}));
  const manifestFile=path.join(backup.folder,'manifest.json'),manifest=JSON.parse(readFileSync(manifestFile));
  manifest.sha256='0'.repeat(64);writeFileSync(manifestFile,JSON.stringify(manifest));
  const rejected=mkdtempSync(path.join(tmpdir(),'shiyeji-v2-rejected-'));
  assert.throws(()=>restore({from:backup.folder,root:rejected}));assert.equal(existsSync(path.join(rejected,'data/workflow.sqlite')),false);
});
