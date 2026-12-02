import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { WorkflowClient } from './client.mjs';
import { eventInteger } from './events.mjs';
import { boundedSalesDetailClient } from './sales-mirror.mjs';
import { EXTRA_SOURCE_FIELDS, validateWorkflowConfig, resolveFields, recordView, encodePatch, chooseMember } from './field-map.mjs';

export class WorkflowError extends Error {
  constructor(code) { super(`工作流操作未完成（${code}）`); this.code = code; }
}
const fail = code => { throw new WorkflowError(code); };
const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
const digest = value => createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
const safeCode = error => /^[A-Z0-9_]{1,80}$/.test(String(error?.code || '')) ? String(error.code) : 'REMOTE_FAILURE';
const stopped = callback => { try { return Boolean(callback?.()); } catch { return true; } };
const pending = item => ['pending', 'waiting_details', 'waiting_member', 'waiting_operator', 'waiting_mirror'].includes(item.state);
const EVENT_BATCH_SIZE = 10;
const EVENT_RETRY_DELAYS_MS = [30_000, 60_000, 120_000, 240_000, 480_000, 900_000];
const RECENT_LEAD_SCHEMA_TTL_MS = 5 * 60_000;
const FRESH_EVENT_MS = 10 * 60_000;
const SOURCE_APPEARANCE_GRACE_MS = 2 * 60_000;
const HISTORY_CATCHUP_AFTER_MS = 15 * 60_000;
const HISTORY_PAGE_INTERVAL_MS = 60_000;
const WAITING_DETAILS_RECHECK_MS = 5 * 60_000;
const WAITING_SALES_RECHECK_MS = 60_000;
// Only an explicit missing record proves deletion. Missing fields/tables/access do not.
const missingSource = error => ['SOURCE_NOT_FOUND', 'RECORD_NOT_FOUND', 'SOURCE_RECORD_NOT_FOUND', '1254043'].includes(String(error?.code || ''));
const activeContact = view => view.addMethod === '客户主动加';
const operatorNoticeStatuses = new Set(['未通过', '号码错误', '主动加未添加']);
const ready = view => Boolean(view.wx?.trim() && view.needs?.trim());
const enabledPool = config => [...config.members].filter(member => member.enabled).sort((a, b) => a.order - b.order || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
const stableConfig = config => { const { members, pendingTargets, ...rest } = config; return digest(rest); };
const memberPin = member => ({ id: member.id, openId: member.openId, target: member.target });
const MIRROR_MANUAL = new Set(['MIRROR_CREATE_REVIEW_REQUIRED', 'MIRROR_REVOKE_REVIEW_REQUIRED']);
const salesEventKey = (event, id) => digest([event.appToken, event.tableId, id]);
const salesEvent = event => event.scope === 'sales';
const eventTable = event => salesEvent(event) ? 'v2_sales_inbox' : 'v2_inbox';
const awaitingAssignment = snapshot => Boolean(snapshot && !snapshot.deleted && !snapshot.blocked &&
  snapshot.autoEligible && !snapshot.view.owner && ['awaiting_details', 'awaiting_sales'].includes(snapshot.phase));
const statusOriginError = task => task.kind === 'status' && !task.statusWritebackId
  ? task.statusEditRevision ? 'MASTER_STATUS_REMINDER_DISABLED' : 'STATUS_ORIGIN_UNVERIFIED'
  : '';

async function listAll(client, tableId, shouldStop) {
  const rows = [], ids = new Set(), tokens = new Set(); let token;
  do {
    if (stopped(shouldStop)) return null;
    const page = await client.listRecords(tableId, { pageSize: 100, ...(token ? { pageToken: token } : {}) });
    if (!Array.isArray(page?.items)) fail('SOURCE_RESPONSE_INVALID');
    for (const record of page.items) {
      const id = record.record_id || record.recordId;
      if (typeof id !== 'string' || !id || ids.has(id)) fail('SOURCE_RECORD_ID_INVALID');
      ids.add(id); rows.push({ ...record, record_id: id });
    }
    if (!page.hasMore) break;
    if (typeof page.pageToken !== 'string' || !page.pageToken || tokens.has(page.pageToken) || tokens.size >= 1000) fail('SOURCE_PAGINATION_INVALID');
    token = page.pageToken; tokens.add(token);
  } while (true);
  return rows;
}

/** v2 core has no listener, timer, host startup or cloud-side installation effects. */
export class WorkflowEngine {
  constructor({ config, client, dbPath, memberProvider, mirror, now = Date.now } = {}) {
    this.config = validateWorkflowConfig(config); this.client = client || new WorkflowClient(this.config);
    this.memberProvider = memberProvider; this.mirror = mirror || null; this.now = now; this.inFlight = null; this.closed = false;
    this.salesDetailsReady = false;
    this.startedAt = this.now();
    this.configSignature = stableConfig(this.config);
    const filename = dbPath || this.config.dbPath;
    if (filename !== ':memory:') mkdirSync(path.dirname(path.resolve(filename)), { recursive: true });
    this.db = new DatabaseSync(filename);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS v2_meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS v2_snapshots(id TEXT PRIMARY KEY,data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS v2_outbox(id TEXT PRIMARY KEY,data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS v2_reviews(id TEXT PRIMARY KEY,data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS v2_inbox(id TEXT PRIMARY KEY,data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS v2_sales_inbox(id TEXT PRIMARY KEY,data TEXT NOT NULL);`);
    if(this.config.staffManagement?.enabled)this.db.exec('CREATE TABLE IF NOT EXISTS v2_staff_runtime_events(id TEXT PRIMARY KEY,data TEXT NOT NULL)');
    try { this.bindSource(); } catch (error) { this.db.close(); throw error; }
    for (const task of this.all('v2_outbox').filter(task => task.state === 'sending')) {
      this.put('v2_outbox', { ...task, state: 'review', errorCode: 'SEND_OUTCOME_UNKNOWN' });
      this.review(task.recordId, 'SEND_OUTCOME_UNKNOWN', task.id);
    }
  }
  bindSource() {
    const fields = this.config.fields.leads;
    const core = Object.fromEntries(Object.entries(fields).filter(([key]) => !Object.hasOwn(EXTRA_SOURCE_FIELDS, key)));
    const binding = digest([this.config.appId, this.config.appToken, this.config.tableIds.leads, core]);
    const pins = this.meta('source_extension_pins') || {};
    const additions = Object.fromEntries(Object.entries(fields)
      .filter(([key]) => Object.hasOwn(EXTRA_SOURCE_FIELDS, key)).map(([key, value]) => [key, digest(value)]));
    if ((this.meta('binding') && this.meta('binding') !== binding) ||
      Object.entries(additions).some(([key, value]) => pins[key] && pins[key] !== value)) fail('DATABASE_BINDING_MISMATCH');
    this.transaction(() => {
      this.setMeta('binding', binding);
      if (Object.keys(additions).length) this.setMeta('source_extension_pins', { ...pins, ...additions });
    });
  }
  hasSalesWechat() { return Boolean(this.config.staffManagement?.fields?.salesWechat); }
  stamp() { return new Date(this.now()).toISOString(); }
  meta(key) { const row = this.db.prepare('SELECT value FROM v2_meta WHERE key=?').get(key); return row ? JSON.parse(row.value) : null; }
  setMeta(key, value) { this.db.prepare('INSERT INTO v2_meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, JSON.stringify(value)); }
  table(table) { if (!['v2_snapshots', 'v2_outbox', 'v2_reviews', 'v2_inbox', 'v2_sales_inbox'].includes(table)) fail('INTERNAL_TABLE_INVALID'); return table; }
  all(table) { return this.db.prepare(`SELECT data FROM ${this.table(table)} ORDER BY id`).all().map(row => JSON.parse(row.data)); }
  get(table, id) { const row = this.db.prepare(`SELECT data FROM ${this.table(table)} WHERE id=?`).get(id); return row ? JSON.parse(row.data) : null; }
  put(table, value) { this.db.prepare(`INSERT INTO ${this.table(table)}(id,data) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data`).run(value.id, JSON.stringify({ ...value, updatedAt: this.stamp() })); }
  transaction(callback) {
    if (this.transactionDepth) return callback();
    this.db.exec('BEGIN IMMEDIATE'); this.transactionDepth = true;
    try { const result = callback(); this.db.exec('COMMIT'); return result; } catch (error) { this.db.exec('ROLLBACK'); throw error; } finally { this.transactionDepth = false; }
  }
  review(recordId, code, eventId = '') { const id = digest([recordId, code, eventId]); this.put('v2_reviews', { id, recordId, code, eventId, state: 'open', createdAt: this.stamp() }); }
  resolveReview(recordId, code) { for (const item of this.all('v2_reviews')) if (item.recordId === recordId && item.code === code && item.state === 'open') this.put('v2_reviews', { ...item, state: 'resolved' }); }
  async refreshMembers({ persist = true } = {}) {
    let fresh = this.config;
    if (this.memberProvider) {
      try { fresh = validateWorkflowConfig(await this.memberProvider()); } catch { fail('MEMBER_REFRESH_FAILED'); }
      if (stableConfig(fresh) !== this.configSignature) fail('LIVE_CONFIG_BINDING_CHANGED');
    }
    const pins = this.meta('member_pins') || {};
    for (const member of fresh.members) {
      const byId = pins[member.id], byPerson = Object.values(pins).find(pin => pin.openId === member.openId);
      if (byId && digest(byId) !== digest(memberPin(member)) || byPerson && byPerson.id !== member.id) fail('MEMBER_BINDING_CHANGED');
    }
    const changed = digest(this.config.members) !== digest(fresh.members);
    this.config.members = fresh.members;
    if (persist) {
      this.setMeta('member_pins', { ...pins, ...Object.fromEntries(fresh.members.map(member => [member.id, memberPin(member)])) });
      if (changed) for (const task of this.all('v2_outbox').filter(task => task.state === 'waiting_member')) this.put('v2_outbox', { ...task, state: 'pending', nextAttemptAt: 0 });
    }
    return fresh.members;
  }
  async resolveSource() { return resolveFields(this.client, { appToken: this.config.appToken, tableId: this.config.tableIds.leads, fields: this.config.fields.leads }); }
  async readSource(id) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const resolved = await this.resolveSource();
      const record = await this.client.readRecord(this.config.tableIds.leads, id);
      if (digest(resolved) !== digest(await this.resolveSource())) continue;
      return recordView(record, resolved);
    }
    fail('SOURCE_SCHEMA_CHANGED_DURING_READ');
  }
  async readSourceView(id) { return this.readSource(id); }
  isSalesEvent(event) {
    return typeof this.mirror?.feedbackForRecord === 'function' && this.config.members.some(member =>
      member.target?.appToken === event?.appToken && member.target?.tableId === event?.tableId);
  }
  pendingEvents() {
    return [...this.all('v2_inbox'), ...this.all('v2_sales_inbox')].filter(event => event.state === 'pending');
  }
  async discoverRecentLeads(signal) {
    const { appToken, tableIds: { leads: tableId }, fields: { leads: fields } } = this.config;
    if (this.closed || signal.aborted || !this.config.enabled || !this.meta('initialized') || !fields.leadDate) return 0;
    const client = boundedSalesDetailClient(this.client, signal);
    const binding = digest([appToken, tableId, fields]);
    if (this.recentLeadSchema?.binding !== binding || this.recentLeadSchema.expiresAt <= this.now()) {
      const resolved = await resolveFields(client, { appToken, tableId, fields });
      this.recentLeadSchema = { binding, name: resolved.leadDate.name, expiresAt: this.now() + RECENT_LEAD_SCHEMA_TTL_MS };
    }
    const { name } = this.recentLeadSchema;
    let response;
    try {
      response = await client.api(`${client.tablePath(tableId)}/search`, {
        method: 'POST', query: { page_size: 50 },
        body: { field_names: [name], sort: [{ field_name: name, desc: true }], automatic_fields: true },
      });
    } catch (error) {
      this.recentLeadSchema = null;
      throw error;
    }
    if (signal.aborted || this.closed) return 0;
    if (!Array.isArray(response?.items) || response.items.length > 50) {
      this.recentLeadSchema = null;
      fail('RECENT_LEAD_RESPONSE_INVALID');
    }
    const queued = new Set(this.all('v2_inbox').filter(event => event.state === 'pending').flatMap(event => event.recordIds));
    const legacy = new Set(this.meta('legacy_known_ids') || []);
    const now = this.now(), cutoff = Math.max(this.startedAt, now - 10 * 60_000);
    let accepted = 0;
    for (const record of response.items) {
      const id = record?.record_id, created = eventInteger(record?.created_time);
      if (typeof id !== 'string' || !/^rec[A-Za-z0-9]{5,100}$/.test(id) || created === null || created < cutoff || created > now + 5000 ||
          legacy.has(id) || queued.has(id) || this.get('v2_snapshots', id)) continue;
      // A read can recover a missing delivery of a new record event. It cannot attest
      // to a status edit or mark any record absent from this bounded result as deleted.
      if (this.acceptEvent({ id: `recent-lead:${id}`, appToken, tableId, recordIds: [id] })) accepted++;
    }
    return accepted;
  }
  async discoverRecentFeedback(signal) {
    if (this.closed || signal.aborted || typeof this.mirror?.discoverRecentFeedback !== 'function') return 0;
    const hints = await this.mirror.discoverRecentFeedback(signal);
    if (signal.aborted || this.closed) return 0;
    const pendingKeys = new Set(this.all('v2_sales_inbox').filter(event => event.state === 'pending')
      .flatMap(event => event.recordIds.filter(id => !event.processedRecordIds?.includes(id)).map(id => salesEventKey(event, id))));
    let accepted = 0;
    for (const { appToken, tableId, recordId } of hints) {
      const target = { appToken, tableId };
      const key = salesEventKey(target, recordId);
      if (pendingKeys.has(key)) continue;
      if (this.acceptEvent({ ...target, id: `recent-feedback:${key}:${this.now()}`, recordIds: [recordId] })) {
        pendingKeys.add(key);
        accepted++;
      }
    }
    return accepted;
  }
  async discoverMissedLeads(signal) {
    if (this.closed || signal.aborted) return 0;
    const now = this.now(), initializedAt = Date.parse(this.meta('initialized')?.at);
    const lastSweep = Date.parse(this.meta('last_scan')?.at ?? '') || initializedAt;
    if (!Number.isFinite(initializedAt) || now - lastSweep < HISTORY_CATCHUP_AFTER_MS) {
      this.historyPageToken = null;
      return 0;
    }
    if (now < (this.nextHistoryPageAt ?? 0)) return 0;
    this.nextHistoryPageAt = now + HISTORY_PAGE_INTERVAL_MS;
    const { appToken, tableIds: { leads: tableId } } = this.config;
    const client = boundedSalesDetailClient(this.client, signal);
    const token = this.historyPageToken;
    let page;
    const { owner } = await resolveFields(client, { appToken, tableId, fields: { owner: this.config.fields.leads.owner } });
    try {
      page = await client.api(`/open-apis/bitable/v1/apps/${appToken}/tables/${tableId}/records`, {
        method: 'GET', query: { page_size: 100, automatic_fields: true, ...(token ? { page_token: token } : {}) },
      });
    } catch (error) {
      if (String(error?.code) === '1254006') this.historyPageToken = null;
      throw error;
    }
    if (this.closed || signal.aborted) return 0;
    if (!Array.isArray(page?.items) || page.items.length > 100 ||
      page.has_more && (typeof page.page_token !== 'string' || !page.page_token || page.page_token === token)) {
      this.historyPageToken = null;
      fail('HISTORY_LEAD_PAGE_INVALID');
    }
    const queued = new Set(this.all('v2_inbox').filter(event => event.state === 'pending').flatMap(event => event.recordIds));
    const legacy = new Set(this.meta('legacy_known_ids') || []);
    let accepted = 0;
    for (const record of page.items) {
      const id = record?.record_id, created = eventInteger(record?.created_time);
      if (typeof id !== 'string' || !/^rec[A-Za-z0-9]{5,100}$/.test(id) || created === null || created < initializedAt || created > now + 5000 ||
        legacy.has(id) || queued.has(id) || this.get('v2_snapshots', id)) continue;
      if (recordView(record, { owner }).owner) continue;
      if (this.acceptEvent({ id: `history-lead:${id}`, appToken, tableId, recordIds: [id] })) accepted++;
    }
    this.historyPageToken = page.has_more ? page.page_token : null;
    return accepted;
  }
  acceptEvent(event) {
    if (this.closed) fail('ENGINE_CLOSED');
    const staff=this.config.staffManagement;
    if(staff?.enabled&&event?.appToken===staff.appToken&&event?.tableId===staff.tableId){
      if(typeof event.id!=='string'||!event.id||event.id.length>300||!Array.isArray(event.recordIds)||event.recordIds.some(id=>typeof id!=='string'||!id||id.length>300))return false;
      if(this.db.prepare('SELECT 1 FROM v2_staff_runtime_events WHERE id=?').get(event.id))return false;
      this.db.prepare('INSERT INTO v2_staff_runtime_events(id,data) VALUES(?,?)').run(event.id,JSON.stringify({id:event.id,state:'pending',recordIds:[...new Set(event.recordIds)],receivedAt:this.stamp()}));
      return true;
    }
    if (!event || typeof event.id !== 'string' || !event.id || event.id.length > 300 || !Array.isArray(event.recordIds) || event.recordIds.some(id => typeof id !== 'string' || !id || id.length > 300)) return false;
    const master = event.appToken === this.config.appToken && event.tableId === this.config.tableIds.leads;
    if (!master && !this.isSalesEvent(event)) return false;
    // Created child rows have no feedback to read. Edits and deletions still require a fresh lookup.
    const actionable = master || !Array.isArray(event.actions) ? null : new Set(event.actions
      .filter(action => action?.action === 'record_edited' || action?.action === 'record_deleted').map(action => action.recordId));
    const recordIds = [...new Set(event.recordIds)].filter(id => !actionable || actionable.has(id));
    if (!recordIds.length) return false;
    const id = master ? event.id : salesEventKey(event, event.id);
    const table = master ? 'v2_inbox' : 'v2_sales_inbox';
    if (this.get(table, id)) return false;
    const createdIds = master && Array.isArray(event.actions) ? event.actions.filter(action => action?.action === 'record_added' && recordIds.includes(action.recordId))
      .map(action => action.recordId) : [];
    this.transaction(() => {
      this.put(table, { id, recordIds, state: 'pending', receivedAt: this.stamp(),
        ...(createdIds.length ? { createdRecordIds: [...new Set(createdIds)] } : {}),
        ...(master ? {} : { scope: 'sales', appToken: event.appToken, tableId: event.tableId }) });
    });
    return true;
  }
  staffEvents(){return this.config.staffManagement?.enabled?this.db.prepare('SELECT id,data FROM v2_staff_runtime_events').all().map(row=>JSON.parse(row.data)):[];}
  async refreshStaff({apply=false,shouldStop=()=>false}={}){
    if(!this.staff)return{ok:true,errors:[]};
    // Local activation/binding changes must reject before any onboarding side effect.
    if(apply)await this.refreshMembers({persist:false});
    try{
      const result=await this.staff.refresh({apply,shouldStop});
      const healthy=this.staff.status?.().healthy??(result?.ok!==false);this.staffFailure=!healthy;
      return{...result,healthy,errors:(result?.errors||[]).map(error=>({code:safeCode(typeof error==='string'?{code:error}:error)}))};
    }catch(error){this.staffFailure=true;return{ok:false,healthy:false,errors:[{code:safeCode(error)}]};}
  }
  legacyRows(input) {
    let rows = input;
    if (rows === undefined && this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='v2_legacy_jobs'").get()) rows = this.db.prepare('SELECT id,data FROM v2_legacy_jobs ORDER BY id').all();
    if (rows === undefined) return [];
    if (!Array.isArray(rows)) fail('LEGACY_ROWS_INVALID');
    return rows.map(row => { const value = row?.data !== undefined ? typeof row.data === 'string' ? JSON.parse(row.data) : row.data : row; if (!value || typeof value.id !== 'string' || !value.id) fail('LEGACY_ROW_INVALID'); return value; });
  }
  async initialize(options = {}) {
    if (this.closed) fail('ENGINE_CLOSED');
    if (this.inFlight) fail('ENGINE_BUSY');
    if (this.meta('initialized')) return { ok: true, alreadyInitialized: true, ...this.status() };
    if(this.staff){const staff=await this.refreshStaff({apply:false});if(staff.healthy===false)fail(staff.errors?.[0]?.code||'STAFF_NOT_READY');}
    await this.refreshMembers();
    const resolved = await this.resolveSource(), records = await listAll(this.client, this.config.tableIds.leads);
    // A baseline must use the same field identities and names as its full record snapshot.
    if (digest(resolved) !== digest(await this.resolveSource())) fail('SOURCE_SCHEMA_CHANGED_DURING_INITIALIZE');
    const legacy = this.legacyRows(options.legacyRows), hasLegacy = Object.hasOwn(options, 'legacyRows') || Boolean(this.meta('legacy_import')) || legacy.length > 0;
    const legacyById = new Map(legacy.map(row => [row.id, row]));
    const legacyMeta = options.legacyMeta || {};
    this.transaction(() => {
      this.setMeta('legacy_metadata', legacyMeta);
      this.setMeta('legacy_known_ids', [...legacyById.keys()]);
      let imported = 0, deferred = 0;
      for (const record of records) {
        if (hasLegacy && !legacyById.has(record.record_id)) { deferred++; continue; }
        try {
          const view = recordView(record, resolved), old = legacyById.get(view.id);
          const waiting = old && ['awaiting_details', 'awaiting_sales'].includes(old.state) && !view.owner;
          const snapshot = this.observe(view, { baseline: true, phase: waiting ? ready(view) ? 'awaiting_sales' : 'awaiting_details' : view.owner ? 'assigned' : 'history_review' });
          if (old && !['done', 'baseline_assigned', 'awaiting_details', 'awaiting_sales'].includes(old.state)) {
            snapshot.blocked = true; this.put('v2_snapshots', snapshot); this.review(view.id, 'LEGACY_UNRESOLVED');
          }
          if (waiting) { snapshot.autoEligible = true; this.put('v2_snapshots', snapshot); }
          imported++;
        } catch (error) { this.review(record.record_id, safeCode(error), 'baseline'); }
      }
      const candidates = Object.entries(legacyMeta).filter(([key, value]) => /cursor|last-assignee/i.test(key) && typeof value === 'string' && this.config.members.some(member => member.id === value));
      const latest = [...legacy].filter(row => row.state === 'done' && row.intendedOwner).sort((a, b) => String(b.sentAt || b.updatedAt || b.createdAt || '').localeCompare(String(a.sentAt || a.updatedAt || a.createdAt || '')))[0];
      const lastId = candidates[0]?.[1] || this.config.members.find(member => member.openId === latest?.intendedOwner)?.id;
      if (lastId) this.setMeta('last_member_id', lastId);
      this.setMeta('initialized', { at: this.stamp(), imported, deferred, legacy: hasLegacy });
    });
    return { ok: true, ...this.status() };
  }
  queue(kind, snapshot, extra = {}) {
    const version = kind === 'owner' ? snapshot.ownerVersion : kind === 'status' ? snapshot.statusVersion : snapshot.contactSignature;
    const id = digest([snapshot.id, kind, version, kind === 'status' ? snapshot.operatorVersion : '']);
    if (!this.get('v2_outbox', id)) this.put('v2_outbox', { id, recordId: snapshot.id, kind, state: 'pending', owner: snapshot.view.owner, ownerVersion: snapshot.ownerVersion, statusVersion: snapshot.statusVersion,
      contactSignature: snapshot.contactSignature, attempts: 0, nextAttemptAt: 0, createdAt: this.stamp(), ...extra });
  }
  cancel(recordId, predicate, reason) {
    for (const task of this.all('v2_outbox').filter(task => task.recordId === recordId && predicate(task))) {
      if (task.state === 'sending') { this.put('v2_outbox', { ...task, state: 'review', errorCode: 'SEND_OUTCOME_UNKNOWN' }); this.review(recordId, 'SEND_OUTCOME_UNKNOWN', task.id); }
      else if (pending(task)) this.put('v2_outbox', { ...task, state: 'cancelled', errorCode: reason });
    }
  }
  unseenStatusWriteback(view, previous) {
    const receipt = this.mirror?.statusWriteback?.(view.id);
    return receipt?.id && receipt.id !== previous?.statusWritebackId ? receipt : null;
  }
  observe(view, { baseline = false, phase } = {}) {
    return this.transaction(() => {
      const old = this.get('v2_snapshots', view.id), first = !old;
      const ownerChanged = !first && old.view.owner !== view.owner;
      const statusChanged = !first && old.view.wxStatus !== view.wxStatus;
      const addChanged = !first && old.view.addMethod !== view.addMethod;
      const operatorChanged = !first && old.view.operator !== view.operator;
      const notifyStatus = operatorNoticeStatuses.has(view.wxStatus);
      const receipt = baseline ? null : this.unseenStatusWriteback(view, old);
      const pendingStatus = notifyStatus && operatorChanged && !statusChanged && this.all('v2_outbox')
        .find(task => task.recordId === view.id && task.kind === 'status' && task.statusVersion === old.statusVersion && task.statusWritebackId && pending(task));
      const confirmedStatus = notifyStatus && statusChanged && receipt && receipt.owner === view.owner && old.view.owner === view.owner &&
        receipt.from === old.view.wxStatus && receipt.to === view.wxStatus;
      const contactOnAssignment = this.hasSalesWechat();
      const contactAwaitingOperator = contactOnAssignment && activeContact(view) && operatorChanged && !ownerChanged && this.all('v2_outbox')
        .some(task => task.recordId === view.id && task.kind === 'contact' && task.ownerVersion === old.ownerVersion && pending(task) && !task.delivery);
      const wxChanged = !first && old.view.wx !== view.wx;
      const detailsChanged = !first && (wxChanged || old.view.needs !== view.needs);
      const snapshot = { ...(old || {}), id: view.id, view, ownerVersion: (old?.ownerVersion || 0) + (ownerChanged || first && view.owner ? 1 : 0),
        statusVersion: (old?.statusVersion || 0) + (statusChanged ? 1 : 0), addVersion: (old?.addVersion || 0) + (addChanged ? 1 : 0),
        operatorVersion: (old?.operatorVersion || 0) + (operatorChanged ? 1 : 0), wxVersion: (old?.wxVersion || 0) + (wxChanged ? 1 : 0),
        autoEligible: old?.autoEligible ?? !baseline, phase: phase || (view.owner ? 'assigned' : ready(view) ? 'awaiting_sales' : 'awaiting_details'), deleted: false };
      if (receipt) snapshot.statusWritebackId = receipt.id;
      if (ownerChanged) {
        this.cancel(view.id, task => ['owner', 'contact'].includes(task.kind), 'OWNER_CHANGED');
        delete snapshot.displayNextAttemptAt;
        if (!view.owner) { snapshot.autoEligible = false; snapshot.intent = null; snapshot.phase = 'owner_cleared'; this.review(view.id, 'OWNER_CLEARED'); }
        else { snapshot.displayPending = true; if (snapshot.intent && snapshot.intent.owner !== view.owner) snapshot.intent = null; }
      }
      if (first && view.owner && !baseline) snapshot.displayPending = true;
      if (statusChanged) this.cancel(view.id, task => task.kind === 'status', 'STATUS_CHANGED');
      if (operatorChanged) this.cancel(view.id, task => ['status', 'contact'].includes(task.kind), 'OPERATOR_CHANGED');
      const carryContact = contactOnAssignment && !ownerChanged && !operatorChanged && !addChanged && old?.contactSignature;
      snapshot.contactSignature = view.owner && activeContact(view) && (contactOnAssignment || ready(view))
        ? carryContact || digest([snapshot.ownerVersion, snapshot.addVersion, snapshot.wxVersion, snapshot.operatorVersion]) : '';
      if (old?.contactSignature && old.contactSignature !== snapshot.contactSignature) this.cancel(view.id, task => task.kind === 'contact', 'CONTACT_CHANGED');
      if (old?.blocked && !view.owner) snapshot.phase = 'legacy_review';
      this.put('v2_snapshots', snapshot);
      if (!baseline) {
        if ((first && view.owner) || ownerChanged && view.owner) this.queue('owner', snapshot);
        if (confirmedStatus || pendingStatus) this.queue('status', snapshot, confirmedStatus
          ? { statusWritebackId: receipt.id, statusFrom: receipt.from }
          : { statusWritebackId: pendingStatus.statusWritebackId, statusFrom: pendingStatus.statusFrom });
        if (snapshot.contactSignature && (contactOnAssignment ? first || ownerChanged || addChanged || contactAwaitingOperator : first || old.contactSignature !== snapshot.contactSignature)) this.queue('contact', snapshot);
        if (detailsChanged || operatorChanged) for (const task of this.all('v2_outbox').filter(task => task.recordId === view.id && ['waiting_details', 'waiting_operator'].includes(task.state))) this.put('v2_outbox', { ...task, state: 'pending', nextAttemptAt: 0 });
      }
      return snapshot;
    });
  }
  markMissing(id) {
    const snapshot = this.get('v2_snapshots', id); if (!snapshot || snapshot.deleted) return;
    this.transaction(() => { this.cancel(id, () => true, 'SOURCE_MISSING'); this.put('v2_snapshots', { ...snapshot, deleted: true, phase: 'deleted', intent: null, autoEligible: false }); });
  }
  scan(options = {}) {
    if (this.closed) return Promise.reject(new WorkflowError('ENGINE_CLOSED'));
    if (this.inFlight) return Promise.reject(new WorkflowError('ENGINE_BUSY'));
    this.inFlight = this.runScan(options).finally(() => { this.inFlight = null; });
    return this.inFlight;
  }
  processPendingEvents(options = {}) {
    if (this.closed) return Promise.reject(new WorkflowError('ENGINE_CLOSED'));
    if (this.inFlight) return Promise.reject(new WorkflowError('ENGINE_BUSY'));
    this.inFlight = this.runPendingEvents(options).finally(() => { this.inFlight = null; });
    return this.inFlight;
  }
  async runPendingEvents({ shouldStop = () => false, shouldDeferSales = () => false, includeRetries = false } = {}) {
    if (!this.meta('initialized')) fail('INITIALIZATION_REQUIRED');
    if (!this.config.enabled) fail('WORKFLOW_DISABLED');
    if (typeof shouldStop !== 'function') fail('STOP_CALLBACK_INVALID');
    const queued = this.pendingEvents()
      .sort((a, b) => String(a.receivedAt).localeCompare(String(b.receivedAt)) || a.id.localeCompare(b.id));
    const masterEvents = queued.filter(event => !salesEvent(event));
    const now = this.now();
    const dueIds = event => event.recordIds.filter(id => !event.processedRecordIds?.includes(id) && !(event.retryAtByRecord?.[id] > now));
    const eventIds = new Set(masterEvents.flatMap(dueIds));
    const timely = event => !event.id.startsWith('history-lead:') && now - Date.parse(event.receivedAt) <= FRESH_EVENT_MS;
    const recentMasterIds = new Set(masterEvents.filter(timely).reverse().flatMap(dueIds));
    const retryWork = includeRetries ? this.recordRetryTimes() : new Map();
    const retryIds = [...retryWork].filter(([, at]) => at <= now).sort((a, b) => a[1] - b[1]).map(([id]) => id);
    // Reserve space for oldest events and persisted retries even during a burst.
    const recordIds = [...new Set([...Array.from(recentMasterIds).slice(0, EVENT_BATCH_SIZE - 4),
      ...Array.from(eventIds).slice(0, 2), ...retryIds.slice(0, 2), ...eventIds, ...retryIds])].slice(0, EVENT_BATCH_SIZE);
    const salesEvents = queued.filter(salesEvent);
    const salesRecords = new Map();
    const salesCandidates = salesEvents.flatMap(event => dueIds(event).map(id => ({ event, id })));
    const recentSales = salesCandidates.filter(({ event }) => timely(event)).reverse();
    for (const { event, id } of [...recentSales.slice(0, 3), ...salesCandidates.slice(0, 1), ...recentSales, ...salesCandidates]) {
      const key = salesEventKey(event, id);
      if (!salesRecords.has(key)) salesRecords.set(key, { event, id });
      if (salesRecords.size === 4) break;
    }
    if ((!recordIds.length && !salesRecords.size) || stopped(shouldStop)) return { processed: 0, errors: [] };
    const staff = await this.refreshStaff({ apply: true, shouldStop });
    await this.refreshMembers();
    const knownLegacy = new Set(this.meta('legacy_known_ids') || []);
    const results = new Map(), errors = [...(staff.errors || [])];
    const operatorResults = new Map();
    const processedMaster = new Map();
    let operatorWork = Promise.resolve();
    const queueOperator = (key, sourceIds) => {
      operatorWork = operatorWork.then(async () => {
        let needsOperator = false;
        for (const id of sourceIds) {
          const latest = this.get('v2_snapshots', id);
          const pending = latest ? await this.syncOperatorRecord(latest, staff, shouldStop, errors) : Boolean(this.operatorMirror);
          needsOperator ||= pending;
        }
        operatorResults.set(key, { needsOperator });
      }).catch(error => {
        errors.push({ code: safeCode(error) });
        operatorResults.set(key, { failed: true });
      });
    };
    for (const id of recordIds) {
      if (stopped(shouldStop)) break;
      try {
        const before = this.get('v2_snapshots', id);
        const recheck = awaitingAssignment(before) && retryWork.get(id) <= now;
        if (eventIds.has(id) || recheck) {
          try {
            const view = await this.readSource(id);
            this.observe(view, { baseline: !before && knownLegacy.has(id) });
          } catch (error) {
            if (!missingSource(error)) {
              if (recheck) this.deferUnassigned(before);
              throw error;
            }
            // A creation event may arrive before the record is visible to the read API.
            if (!before && masterEvents.some(event => event.recordIds.includes(id) &&
              now - Date.parse(event.receivedAt) < SOURCE_APPEARANCE_GRACE_MS)) throw error;
            this.markMissing(id);
          }
        }
        await this.processRecord(id, shouldStop);
        const changed = current => Boolean(current && (!before || before.deleted !== current.deleted || digest(before.view) !== digest(current.view)));
        const beforeDrain = this.get('v2_snapshots', id);
        const queuedOperator = changed(beforeDrain) || eventIds.has(id) && (!before || masterEvents.some(event => event.requiresOperatorReconciliation && event.recordIds.includes(id)));
        if (queuedOperator) queueOperator(id, [id]);
        processedMaster.set(id, { before, changed, beforeDrain, queuedOperator });
      } catch (error) { results.set(id, { failed: true }); errors.push({ code: safeCode(error) }); }
    }
    // Apply recent personal feedback before any slow send retry or operator mirror copy.
    const salesResults = new Map();
    for (const [key, { event, id }] of salesRecords) {
      if (stopped(shouldStop) || stopped(shouldDeferSales)) break;
      try {
        if (!this.isSalesEvent(event)) { salesResults.set(key, { needsSales: true }); continue; }
        const result = await this.mirror.feedbackForRecord({ appToken: event.appToken, tableId: event.tableId, targetRecordId: id, shouldStop });
        if (stopped(shouldStop)) break;
        const confirmed = await this.notifyConfirmedMirrorStatuses(result?.statusSources || [], shouldStop);
        if (confirmed.size || result?.sourceWrites > 0) this.setMeta('mirror_rescan_needed', true);
        if (confirmed.size) queueOperator(key, confirmed);
        salesResults.set(key, { needsSales: result?.needsReconciliation === true });
      } catch (error) {
        if (stopped(shouldStop)) break;
        salesResults.set(key, { failed: true }); errors.push({ code: safeCode(error) });
      }
    }
    for (const [id, { before, changed, beforeDrain, queuedOperator }] of processedMaster) {
      if (stopped(shouldStop)) break;
      try {
        if (retryWork.has(id) || beforeDrain && !beforeDrain.deleted) await this.drain(shouldStop, task => task.recordId === id &&
          (includeRetries || task.state === 'pending' && task.attempts === 0), { contactFirst: true });
        if (stopped(shouldStop)) break;
        // Delivery also reads current ownership and can discover deletion independently of the event stream.
        const after = this.get('v2_snapshots', id);
        if (!queuedOperator && changed(after)) queueOperator(id, [id]);
        const owner = after?.deleted ? '' : after?.view?.owner;
        const lostOwner = Boolean(before?.view?.owner && !before.deleted && before.view.owner !== owner);
        const detailsChanged = Boolean(before && after && (before.view.leadDate !== after.view.leadDate || before.view.operator !== after.view.operator));
        const copyNeedsScan = (changed(after) || !before) &&
          (!after || after.deleted || (this.mirror?.needsReconciliationForView?.(after.view, { detailsChanged }) ?? true));
        const needsSales = Boolean(this.mirror && (lostOwner || copyNeedsScan || this.attachments && eventIds.has(id)));
        if (needsSales && !eventIds.has(id)) {
          if (lostOwner) this.setMeta('mirror_urgent_rescan_at', this.now());
          else this.setMeta('mirror_rescan_needed', true);
        }
        results.set(id, { needsSales, urgentReconciliation: lostOwner });
      } catch (error) { results.set(id, { failed: true }); errors.push({ code: safeCode(error) }); }
    }
    await operatorWork;
    for (const [id, operatorResult] of operatorResults) {
      const target = results.get(id) ?? salesResults.get(id);
      if (!target) continue;
      Object.assign(target, operatorResult);
      if (results.has(id) && !eventIds.has(id) && (operatorResult.needsOperator || operatorResult.failed)) this.setMeta('mirror_rescan_needed', true);
    }
    this.settleRecordEvents(masterEvents, results, now);
    this.settleRecordEvents(salesEvents, salesResults, now);
    return { processed: [...results.values(), ...salesResults.values()].filter(result => !result.failed).length, errors, stopped: stopped(shouldStop),
      urgentReconciliation: [...results.values()].some(result => result.urgentReconciliation === true) };
  }
  settleRecordEvents(events, results, selectedAt) {
    for (const event of events) {
      const processedRecordIds = [...(event.processedRecordIds || [])], retryAtByRecord = { ...event.retryAtByRecord };
      const retryAttemptsByRecord = { ...event.retryAttemptsByRecord };
      let changed = false, requiresReconciliation = event.requiresReconciliation === true, requiresOperatorReconciliation = event.requiresOperatorReconciliation === true;
      let urgentReconciliation = event.urgentReconciliation === true;
      for (const id of event.recordIds) {
        // A new event for the same record can be processed while this one still backs off.
        if (processedRecordIds.includes(id) || retryAtByRecord[id] > selectedAt) continue;
        const result = results.get(salesEvent(event) ? salesEventKey(event, id) : id);
        if (!result) continue;
        changed = true;
        if (result.failed) {
          const previous = retryAttemptsByRecord[id] ?? (retryAtByRecord[id] ? 1 : 0);
          const attempts = Math.min(previous + 1, EVENT_RETRY_DELAYS_MS.length);
          retryAttemptsByRecord[id] = attempts;
          retryAtByRecord[id] = this.now() + EVENT_RETRY_DELAYS_MS[attempts - 1];
          continue;
        }
        processedRecordIds.push(id);
        delete retryAtByRecord[id];
        delete retryAttemptsByRecord[id];
        requiresReconciliation ||= result.needsSales === true;
        requiresOperatorReconciliation ||= result.needsOperator === true;
        urgentReconciliation ||= result.urgentReconciliation === true;
      }
      if (!changed) continue;
      const done = event.recordIds.every(id => processedRecordIds.includes(id));
      const settled = done && !requiresReconciliation && !requiresOperatorReconciliation;
      this.put(eventTable(event), { ...event, processedRecordIds, retryAtByRecord, retryAttemptsByRecord, requiresReconciliation, requiresOperatorReconciliation, urgentReconciliation,
        state: settled ? 'done' : 'pending', ...(settled ? { processedAt: this.stamp() } : {}) });
    }
  }
  async syncOperatorRecord(snapshot, staff, shouldStop, errors) {
    if (!this.operatorMirror) return false;
    if (snapshot?.deleted || !snapshot?.view || staff.healthy !== true || typeof this.operatorMirror.syncRecord !== 'function' || stopped(shouldStop)) return true;
    try {
      const result = await this.operatorMirror.syncRecord(snapshot.view, { operators: this.staff.operatorCandidates(), shouldStop });
      return result?.synced !== true || result?.needsReconciliation === true;
    } catch (error) {
      if (!stopped(shouldStop)) errors.push({ code: safeCode(error) });
      return true;
    }
  }
  syncDeferredSalesDetails(options = {}) {
    if (this.closed) return Promise.reject(new WorkflowError('ENGINE_CLOSED'));
    if (this.inFlight) return Promise.reject(new WorkflowError('ENGINE_BUSY'));
    if (!this.config.enabled || this.staffFailure || !this.salesDetailsReady || !this.mirror?.syncDeferredDetails || options.shouldStop?.() || options.signal?.aborted) return Promise.resolve({});
    this.inFlight = (async () => {
      const result = await this.mirror.syncDeferredDetails(options);
      const detail = Object.fromEntries(Object.entries(result || {}).filter(([key, value]) =>
        key.startsWith('detail') && Number.isSafeInteger(value) && value >= 0));
      this.rememberDetailStatus(result);
      if (!detail.detailPending) this.salesDetailsReady = false;
      return detail;
    })().finally(() => { this.inFlight = null; });
    return this.inFlight;
  }
  rememberDetailStatus(result) {
    if (!result || !Object.keys(result).some(key => key.startsWith('detail'))) return;
    const previous = this.meta('sales_detail_status') || {};
    const status = { ...previous, ...Object.fromEntries(Object.entries(result).filter(([key, value]) =>
      key.startsWith('detail') && Number.isSafeInteger(value) && value >= 0)) };
    for (const key of ['detailAttempts', 'detailWrites', 'detailConfirmed', 'detailReviews', 'detailTimeouts', 'detailPreempted', 'detailRateLimited', 'detailWriteUnconfirmed']) {
      if (Number.isSafeInteger(result[key]) && result[key] >= 0) status[`${key}Total`] = (previous[`${key}Total`] || 0) + result[key];
    }
    if (typeof result.detailLastErrorCode === 'string') status.detailLastErrorCode = /^[A-Z0-9_]{1,80}$/.test(result.detailLastErrorCode) ? result.detailLastErrorCode : '';
    this.setMeta('sales_detail_status', status);
  }
  syncDeferredAttachments(options = {}) {
    if (this.closed) return Promise.reject(new WorkflowError('ENGINE_CLOSED'));
    if (this.inFlight) return Promise.reject(new WorkflowError('ENGINE_BUSY'));
    if (!this.config.enabled || !this.attachmentsReady || !this.attachments || stopped(options.shouldStop) || options.signal?.aborted) {
      return Promise.resolve({ status: 'skipped' });
    }
    this.inFlight = this.attachments.runDeferred(options).catch(error => {
      this.attachmentsReady = false;
      this.attachmentError = safeCode(error);
      return { status: 'review' };
    }).finally(() => { this.inFlight = null; });
    return this.inFlight;
  }
  attachmentDueAt() {
    if (!this.attachmentsReady || !this.attachments) return null;
    const due = this.attachments.status().nextDueAt;
    return Number.isSafeInteger(due) && due >= 0 ? due : null;
  }
  preview(view) {
    const old = this.get('v2_snapshots', view.id), actions = [];
    if (old?.view.owner && !view.owner) actions.push('owner_cleared');
    else if (view.owner && (!old || old.view.owner !== view.owner)) actions.push('owner_changed');
    else if (!view.owner && (old?.autoEligible ?? !(this.meta('legacy_known_ids') || []).includes(view.id))) actions.push(ready(view) ? enabledPool(this.config).length ? 'assign' : 'awaiting_sales' : 'awaiting_details');
    const receipt = old && this.unseenStatusWriteback(view, old);
    if (receipt && receipt.owner === view.owner && old.view.owner === view.owner && receipt.from === old.view.wxStatus &&
      receipt.to === view.wxStatus && old.view.wxStatus !== view.wxStatus && operatorNoticeStatuses.has(view.wxStatus)) actions.push('status_notification');
    if (view.owner && activeContact(view) && (this.hasSalesWechat()
      ? !old || old.view.owner !== view.owner || old.view.addMethod !== view.addMethod
      : ready(view) && (!old || old.view.owner !== view.owner || old.view.addMethod !== view.addMethod || old.view.wx !== view.wx || old.view.operator !== view.operator))) actions.push('contact_notification');
    return { recordId: view.id, actions };
  }
  async runScan({ apply = false, shouldStop = () => false, deferSalesDetails = false } = {}) {
    if (!this.meta('initialized')) fail('INITIALIZATION_REQUIRED');
    if (typeof shouldStop !== 'function') fail('STOP_CALLBACK_INVALID');
    if (apply && !this.config.enabled) fail('WORKFLOW_DISABLED');
    if (apply) { this.attachmentsReady = false; if (!this.mirror?.hasPendingDetails) this.salesDetailsReady = false; }
    const acknowledgedEvents = apply ? this.pendingEvents() : [];
    const acknowledgedStaffEvents=apply?this.staffEvents().filter(event=>event.state==='pending').map(event=>event.id):[];
    const interrupted = () => ({ ok: true, apply, scanned: 0, counts: {}, errors: [], plans: [], stopped: true,
      salesDetailsReady: apply && this.salesDetailsReady, needsRescan: Boolean(this.meta('mirror_rescan_needed')), nextRetryAt: this.nextRetryAt() });
    const staffResult=await this.refreshStaff({apply,shouldStop});
    if (staffResult.healthy === false) this.salesDetailsReady = false;
    if (stopped(shouldStop)) return interrupted();
    await this.refreshMembers({ persist: apply });
    if (stopped(shouldStop)) return interrupted();
    const resolved = await this.resolveSource(), records = await listAll(this.client, this.config.tableIds.leads, shouldStop);
    if (!records || stopped(shouldStop)) return interrupted();
    // A rename during pagination must not turn an existing owner into an apparent blank.
    if (digest(resolved) !== digest(await this.resolveSource())) fail('SOURCE_SCHEMA_CHANGED_DURING_SCAN');
    const plans = [], sourceViews = [], errors = [...(staffResult.errors||[])], present = new Set(records.map(record => record.record_id));
    let mirrorReconciled = false, operatorReconciled = false;
    const knownLegacy = new Set(this.meta('legacy_known_ids') || []);
    const eventRecordIds = new Set(this.all('v2_inbox').filter(event => event.state === 'pending').flatMap(event => event.recordIds));
    const orderedRecords = [...records.filter(record => eventRecordIds.has(record.record_id)), ...records.filter(record => !eventRecordIds.has(record.record_id))];
    const operatorRetryIds = new Set(acknowledgedEvents.filter(event => !salesEvent(event) && event.requiresOperatorReconciliation)
      .flatMap(event => event.recordIds));
    const priorityOperatorLimit = 4;
    const priorityOperatorRetries = [];
    let operatorPriorityCount = 0, priorityOperatorWork = Promise.resolve();
    const queuePriorityOperator = id => {
      operatorPriorityCount++;
      priorityOperatorWork = priorityOperatorWork.then(() => this.syncOperatorRecord(this.get('v2_snapshots', id), staffResult, shouldStop, errors))
        .catch(error => { if (!stopped(shouldStop)) errors.push({ code: safeCode(error) }); });
    };
    for (const record of orderedRecords) {
      if (stopped(shouldStop)) break;
      try {
        const view = recordView(record, resolved);
        sourceViews.push(view); plans.push(this.preview(view));
        if (!apply) continue;
        const old = this.get('v2_snapshots', view.id);
        this.observe(view, { baseline: !old && knownLegacy.has(view.id) });
        await this.processRecord(view.id, shouldStop);
        if (operatorPriorityCount < priorityOperatorLimit && staffResult.healthy === true && this.operatorMirror?.syncRecord && view.operator) {
          // A discovered lead can publish to a ready operator table while sales delivery and
          // the history scan proceed. Targeted sync retains its own ACL and source checks.
          if (!old && !knownLegacy.has(view.id)) queuePriorityOperator(view.id);
          else if (operatorRetryIds.has(view.id) && priorityOperatorRetries.length < priorityOperatorLimit) priorityOperatorRetries.push(view.id);
        }
        await this.drain(shouldStop, task => task.recordId === view.id && task.state === 'pending' && task.attempts === 0, { contactFirst: true });
      } catch (error) {
        errors.push({ code: safeCode(error) });
        if (apply) this.review(record.record_id, safeCode(error));
      }
    }
    for (const id of priorityOperatorRetries.slice(0, priorityOperatorLimit - operatorPriorityCount)) queuePriorityOperator(id);
    await priorityOperatorWork;
    if (apply && !stopped(shouldStop)) {
      for (const snapshot of this.all('v2_snapshots')) if (!present.has(snapshot.id)) this.markMissing(snapshot.id);
      this.setMeta('mirror_rescan_needed', false);
      await this.drain(shouldStop);
      if (this.mirror && !stopped(shouldStop)) {
        try {
          const allowDetailsStaging = sourceViews.length === records.length && staffResult.healthy === true;
          const result = await this.mirror.sync({ shouldStop, deferDetails: deferSalesDetails, allowDetailsStaging,
            sourceViews: this.all('v2_snapshots').filter(snapshot => !snapshot.deleted).map(snapshot => snapshot.view) });
          mirrorReconciled = !result?.stopped && !(result?.reviews > 0) && sourceViews.length === records.length;
          const staged = deferSalesDetails && this.mirror.detailEnabled === true && !result?.stopped && allowDetailsStaging && !stopped(shouldStop);
          if (staged) this.salesDetailsReady = true;
          if (this.mirror.hasPendingDetails) this.salesDetailsReady = this.salesDetailsReady && this.mirror.hasPendingDetails();
          this.rememberDetailStatus(this.mirror.detailStatus?.());
          this.setMeta('mirror_status', Object.fromEntries(Object.entries(result || {}).filter(([, value]) => Number.isSafeInteger(value) && value >= 0)));
          if (result?.sourceWrites > 0 || result?.ensured > 0) this.setMeta('mirror_rescan_needed', true);
          if (result?.statusSources?.length && !stopped(shouldStop)) await this.notifyConfirmedMirrorStatuses(result.statusSources, shouldStop);
          if (!result?.stopped && !stopped(shouldStop)) await this.releaseMirroredNotices(shouldStop);
        } catch (error) { if (safeCode(error) !== 'MIRROR_STOP_REQUESTED') { this.review('', safeCode(error), 'mirror_sync'); errors.push({ code: safeCode(error) }); } }
        if (this.meta('mirror_urgent_rescan_at') && !stopped(shouldStop)) this.setMeta('mirror_urgent_rescan_at', mirrorReconciled ? null : this.now() + 30_000);
      }
      if (this.operatorMirror && staffResult.healthy === true && sourceViews.length === records.length && !stopped(shouldStop)) {
        try {
          const operators = this.staff.operatorCandidates();
          const latestViews = new Map(this.all('v2_snapshots').filter(snapshot => !snapshot.deleted).map(snapshot => [snapshot.id, snapshot.view]));
          const result = await this.operatorMirror.sync(sourceViews.map(view => latestViews.get(view.id) ?? view), { operators, shouldStop });
          operatorReconciled = !result.stopped && !result.pending && !result.revocationBacklog && !result.reviews;
          const byPerson = new Map(operators.map(operator => [operator.openId, operator]));
          const urls = (result.readyUrls || []).flatMap(({ openId, url }) => byPerson.has(openId)
            ? [{ ...byPerson.get(openId), url }] : []);
          const links = await this.staff.recordOperatorViewUrls(urls, { shouldStop });
          errors.push(...(links.errors || []).map(error => ({ code: safeCode(error) })));
          this.setMeta('operator_mirror_status', Object.fromEntries(Object.entries(result).filter(([, value]) => Number.isSafeInteger(value) && value >= 0)));
        } catch (error) {
          if (!stopped(shouldStop)) {
            this.review('', safeCode(error), 'operator_mirror_sync');
            errors.push({ code: safeCode(error) });
          }
        }
      }
      if (!stopped(shouldStop)) {
        for (const accepted of acknowledgedEvents) {
          const table = eventTable(accepted);
          const event = this.get(table, accepted.id);
          if (event?.state !== 'pending') continue;
          if (!salesEvent(event) && this.now() - Date.parse(event.receivedAt) < SOURCE_APPEARANCE_GRACE_MS &&
            event.recordIds.some(id => !present.has(id) && !this.get('v2_snapshots', id) &&
              (event.createdRecordIds?.includes(id) || event.retryAtByRecord?.[id] > 0))) continue;
          const salesNeedsFull = salesEvent(event) || event.requiresReconciliation;
          if (salesNeedsFull && !mirrorReconciled || event.requiresOperatorReconciliation && !operatorReconciled) {
            this.put(table, { ...event, urgentReconciliation: false, reconciliationRetryAt: this.now() + 30_000 });
            continue;
          }
          this.put(table, { ...event, state: 'done', requiresReconciliation: false, requiresOperatorReconciliation: false, urgentReconciliation: false, processedAt: this.stamp() });
        }
        if(staffResult.healthy!==false)for(const id of acknowledgedStaffEvents){const row=this.db.prepare('SELECT data FROM v2_staff_runtime_events WHERE id=?').get(id);if(row){const event=JSON.parse(row.data);if(event.state==='pending')this.db.prepare('UPDATE v2_staff_runtime_events SET data=? WHERE id=?').run(JSON.stringify({...event,state:'done',processedAt:this.stamp()}),id);}}
      }
      // Attachment writes recheck the active record, owner and target ACL. An unrelated
      // record's notification or mirror failure must not disable every attachment.
      if (this.attachments && staffResult.healthy === true && sourceViews.length === records.length && !stopped(shouldStop)) {
        try {
          this.attachmentsReady = this.attachments.stageCore({ apply, healthy: true, complete: true, records }) === true;
          this.attachmentError = '';
        } catch (error) {
          this.attachmentError = safeCode(error);
        }
      }
    }
    const counts = {};
    for (const plan of plans) for (const action of plan.actions) counts[action] = (counts[action] || 0) + 1;
    const result = { ok: errors.length === 0, apply, scanned: records.length, counts, errors, plans, stopped: stopped(shouldStop), salesDetailsReady: apply && this.salesDetailsReady, needsRescan: Boolean(this.meta('mirror_rescan_needed')), nextRetryAt: this.nextRetryAt() };
    if (apply && !result.stopped) this.setMeta('last_scan', { at: this.stamp(), scanned: records.length, counts, errors: errors.map(error => error.code) });
    return result;
  }
  assignmentDisplay(member, intent = null) {
    const index = enabledPool(this.config).findIndex(candidate => candidate.id === member.id);
    return { actualSlot: intent ? intent.slot : index >= 0 ? index + 1 : null, actualSort: intent ? intent.order : member.order, salesName: intent ? intent.name : member.displayName };
  }
  deferUnassigned(snapshot, phase = snapshot.phase) {
    const delay = phase === 'awaiting_details' ? WAITING_DETAILS_RECHECK_MS : WAITING_SALES_RECHECK_MS;
    this.put('v2_snapshots', { ...snapshot, phase, awaitingRetryAt: this.now() + delay });
  }
  waitForSales(snapshot, intent, errorCode = '') {
    const canPickAgain = Boolean(this.config.staffManagement?.fields?.leaveStart) &&
      !snapshot.view.owner && intent.writeStarted === false;
    const waiting = { ...snapshot, ...(errorCode ? { errorCode } : {}) };
    this.deferUnassigned(canPickAgain ? { ...waiting, intent: null } : waiting, 'awaiting_sales');
  }
  async processRecord(id, shouldStop) {
    let snapshot = this.get('v2_snapshots', id);
    if (!snapshot || snapshot.deleted || stopped(shouldStop)) return;
    if (!snapshot.view.owner && !snapshot.intent && snapshot.autoEligible && !snapshot.blocked) {
      if (!ready(snapshot.view)) { this.deferUnassigned(snapshot, 'awaiting_details'); return; }
      const member = chooseMember(this.config.members, this.meta('last_member_id'));
      if (!member) { this.deferUnassigned(snapshot, 'awaiting_sales'); return; }
      this.transaction(() => {
        snapshot = { ...snapshot, phase: 'assigning', intent: { owner: member.openId, memberId: member.id, slot: enabledPool(this.config).findIndex(item => item.id === member.id) + 1, order: member.order, name: member.displayName, createdAt: this.stamp(), attempts: 0, nextAttemptAt: 0, writeStarted: false } };
        this.put('v2_snapshots', snapshot); this.setMeta('last_member_id', member.id);
      });
    }
    if (snapshot.intent && (!snapshot.intent.nextAttemptAt || snapshot.intent.nextAttemptAt <= this.now())) await this.commitAssignment(id, shouldStop);
    else if (!snapshot.intent && snapshot.view.owner && snapshot.displayPending && (!snapshot.displayNextAttemptAt || snapshot.displayNextAttemptAt <= this.now())) {
      try {
        await this.commitDisplay(id, shouldStop);
      } catch (error) {
        if (missingSource(error)) { this.markMissing(id); return; }
        const pendingDisplay = this.get('v2_snapshots', id);
        if (pendingDisplay?.displayPending && pendingDisplay.view.owner === snapshot.view.owner && pendingDisplay.ownerVersion === snapshot.ownerVersion) {
          this.put('v2_snapshots', { ...pendingDisplay, displayNextAttemptAt: this.now() + 60_000 });
        }
        throw error;
      }
    }
  }
  async commitAssignment(id, shouldStop) {
    let snapshot = this.get('v2_snapshots', id), intent = snapshot?.intent;
    if (!intent || stopped(shouldStop)) return;
    try {
      const view = await this.readSource(id); snapshot = this.observe(view);
      if (stopped(shouldStop)) return;
      if (view.owner && view.owner !== intent.owner) return; // observe() preserves the manual choice.
      if (!ready(view)) { this.deferUnassigned(snapshot, 'awaiting_details'); return; }
      await this.refreshMembers();
      let member = this.config.members.find(member => member.id === intent.memberId && member.openId === intent.owner);
      if (!member || !member.enabled && !view.owner) { this.waitForSales(snapshot, intent); return; }
      const resolved = await this.resolveSource(), raw = await this.client.readRecord(this.config.tableIds.leads, id); let current = recordView(raw, resolved);
      snapshot = this.observe(current);
      if (stopped(shouldStop)) return;
      if (current.owner && current.owner !== intent.owner) return;
      if (!ready(current)) { this.deferUnassigned(snapshot, 'awaiting_details'); return; }
      await this.refreshMembers();
      member = this.config.members.find(member => member.id === intent.memberId && member.openId === intent.owner);
      if (!member || !member.enabled && !current.owner) { this.waitForSales(snapshot, intent); return; }
      const latestFields = await this.resolveSource();
      if (digest(latestFields) !== digest(resolved)) fail('SOURCE_SCHEMA_CHANGED_BEFORE_WRITE');
      // An employee-table request may await the network. It must precede the
      // final source read, so an intervening manual owner change still wins.
      if(!current.owner&&this.staff){
        let permitted=false;
        try{permitted=!this.staffFailure&&await this.staff.verifyCandidate(member);}catch(error){this.review(id,safeCode(error),'staff_candidate');}
        if(!permitted){this.waitForSales(snapshot, intent, 'STAFF_CANDIDATE_NOT_READY');return;}
        if(digest(await this.resolveSource())!==digest(latestFields))fail('SOURCE_SCHEMA_CHANGED_DURING_STAFF_CHECK');
      }
      current = recordView(await this.client.readRecord(this.config.tableIds.leads, id), latestFields); snapshot = this.observe(current);
      if (current.owner && current.owner !== intent.owner) return;
      if (!ready(current)) { this.deferUnassigned(snapshot, 'awaiting_details'); return; }
      await this.refreshMembers();
      member = this.config.members.find(member => member.id === intent.memberId && member.openId === intent.owner);
      if (!member || !member.enabled && !current.owner) { this.waitForSales(snapshot, intent); return; }
      if (stopped(shouldStop)) return;
      const display = this.assignmentDisplay(member, intent);
      const logical = { ...(!current.owner ? { owner: intent.owner } : {}), ...Object.fromEntries(Object.entries(display).filter(([key, value]) => current[key] !== value)) };
      if (Object.keys(logical).length) {
        this.put('v2_snapshots', { ...snapshot, intent: { ...intent, writeStarted: true } });
        await this.client.updateRecord(this.config.tableIds.leads, id, encodePatch(logical, resolved));
      }
      const confirmed = await this.readSource(id); snapshot = this.observe(confirmed);
      if (confirmed.owner !== intent.owner) return;
      if (Object.entries(display).some(([key, value]) => confirmed[key] !== value)) fail('ASSIGNMENT_DISPLAY_UNCONFIRMED');
      this.put('v2_snapshots', { ...snapshot, intent: null, displayPending: false, phase: 'assigned' });
    } catch (error) {
      if (missingSource(error)) { this.markMissing(id); return; }
      snapshot = this.get('v2_snapshots', id);
      if (snapshot?.intent) {
        const attempts = (snapshot.intent.attempts || 0) + 1;
        this.put('v2_snapshots', { ...snapshot, phase: snapshot.phase === 'awaiting_details' ? snapshot.phase : 'assigning', intent: { ...snapshot.intent, attempts, nextAttemptAt: this.now() + Math.min(300_000, 2000 * 2 ** Math.min(attempts, 8)) }, errorCode: safeCode(error) });
      }
      this.review(id, safeCode(error), 'assignment');
    }
  }
  async commitDisplay(id, shouldStop) {
    let snapshot = this.get('v2_snapshots', id);
    const member = this.config.members.find(member => member.openId === snapshot?.view.owner);
    if (!member) { this.review(id, 'OWNER_NOT_CONFIGURED', String(snapshot?.ownerVersion)); return; }
    if (stopped(shouldStop)) return;
    const resolved = await this.resolveSource(), current = recordView(await this.client.readRecord(this.config.tableIds.leads, id), resolved);
    snapshot = this.observe(current);
    if (current.owner !== member.openId || stopped(shouldStop)) return;
    await this.refreshMembers();
    const latestFields = await this.resolveSource();
    if (digest(latestFields) !== digest(resolved)) fail('SOURCE_SCHEMA_CHANGED_BEFORE_WRITE');
    await this.refreshMembers();
    const final = recordView(await this.client.readRecord(this.config.tableIds.leads, id), latestFields);
    snapshot = this.observe(final);
    if (final.owner !== current.owner) return;
    const latestMember = this.config.members.find(item => item.openId === final.owner);
    if (!latestMember) { this.review(id, 'OWNER_NOT_CONFIGURED', String(snapshot.ownerVersion)); return; }
    if (stopped(shouldStop)) return;
    const desired = this.assignmentDisplay(latestMember), patch = Object.fromEntries(Object.entries(desired).filter(([key, value]) => final[key] !== value));
    if (Object.keys(patch).length) {
      await this.client.updateRecord(this.config.tableIds.leads, id, encodePatch(patch, latestFields));
      const confirmed = await this.readSource(id);
      snapshot = this.observe(confirmed);
      if (confirmed.owner !== final.owner) return;
      if (Object.entries(desired).some(([key, value]) => confirmed[key] !== value)) fail('ASSIGNMENT_DISPLAY_UNCONFIRMED');
    }
    delete snapshot.displayNextAttemptAt;
    this.transaction(() => {
      this.put('v2_snapshots', { ...snapshot, displayPending: false });
      this.resolveReview(id, 'ASSIGNMENT_DISPLAY_UNCONFIRMED');
      for (const task of this.all('v2_outbox')) {
        if (task.recordId === id && task.kind === 'owner' && task.state === 'pending' && task.attempts === 0 &&
          task.errorCode === 'OWNER_RESULTS_PENDING' && this.taskCurrent(task, snapshot)) {
          this.put('v2_outbox', { ...task, nextAttemptAt: 0 });
        }
      }
    });
  }
  async notifyConfirmedMirrorStatuses(statusSources, shouldStop) {
    const confirmed = new Set();
    for (const view of statusSources) {
      if (stopped(shouldStop)) break;
      const prior = this.get('v2_snapshots', view.id);
      if (!prior || prior.deleted) continue;
      const receipt = this.unseenStatusWriteback(view, prior);
      if (!receipt || prior.view.owner !== receipt.owner || prior.view.wxStatus !== receipt.from ||
        view.owner !== receipt.owner || view.wxStatus !== receipt.to) continue;
      this.observe(view);
      confirmed.add(view.id);
    }
    if (confirmed.size) await this.drain(shouldStop, task => task.kind === 'status' && confirmed.has(task.recordId));
    return confirmed;
  }
  async drain(shouldStop, select = () => true, { contactFirst = false } = {}) {
    if (stopped(shouldStop)) return;
    const queued = this.all('v2_outbox').filter(pending);
    const obsolete = queued.filter(task => statusOriginError(task));
    if (obsolete.length) this.transaction(() => {
      for (const task of obsolete) this.put('v2_outbox', { ...task, state: 'cancelled', errorCode: statusOriginError(task) });
    });
    if (!this.config.notification.enabled) return;
    const due = queued.filter(task => !statusOriginError(task) && (!task.nextAttemptAt || task.nextAttemptAt <= this.now()) && select(task))
      .sort((a, b) => (contactFirst ? Number(b.kind === 'contact') - Number(a.kind === 'contact') : 0) ||
        String(a.createdAt).localeCompare(String(b.createdAt)) || a.id.localeCompare(b.id));
    const firstAttempts = due.filter(task => task.state === 'pending' && task.attempts === 0).slice(0, 10);
    const reserved = new Set(firstAttempts.map(task => task.id));
    const tasks = [...firstAttempts, ...due.filter(task => !reserved.has(task.id)).slice(0, 50 - firstAttempts.length)];
    for (const task of tasks) { if (stopped(shouldStop)) break; await this.deliver(task.id, shouldStop); }
  }
  async releaseMirroredNotices(shouldStop) {
    if (typeof this.mirror?.latest !== 'function' || stopped(shouldStop)) return;
    const released = new Set();
    for (const task of this.all('v2_outbox')) {
      if (task.kind !== 'owner' || task.state !== 'waiting_mirror' || task.attempts !== 0 || task.delivery) continue;
      const snapshot = this.get('v2_snapshots', task.recordId);
      if (!this.taskCurrent(task, snapshot)) continue;
      const member = this.config.members.find(member => member.openId === task.owner), mapping = this.mirror.latest(task.recordId);
      if (!member?.target || mapping?.state !== 'active' || !mapping.targetRecordId || mapping.owner !== task.owner ||
          mapping.memberId !== member.id || digest(mapping.target) !== digest(member.target)) continue;
      this.put('v2_outbox', { ...task, state: 'pending', nextAttemptAt: 0 });
      released.add(task.id);
    }
    if (released.size) await this.drain(shouldStop, task => released.has(task.id));
  }
  wait(task, state, code, retryMilliseconds = this.config.pollSeconds * 1000) {
    this.put('v2_outbox', { ...task, state, errorCode: code, nextAttemptAt: this.now() + retryMilliseconds });
  }
  taskCurrent(task, snapshot) {
    if (!snapshot || snapshot.deleted) return false;
    if (task.kind === 'owner') return Boolean(snapshot.view.owner && snapshot.view.owner === task.owner && snapshot.ownerVersion === task.ownerVersion);
    if (task.kind === 'status') {
      return Boolean(task.statusWritebackId && snapshot.statusVersion === task.statusVersion && operatorNoticeStatuses.has(snapshot.view.wxStatus));
    }
    return Boolean(activeContact(snapshot.view) && snapshot.contactSignature && snapshot.contactSignature === task.contactSignature && snapshot.view.owner === task.owner);
  }
  validMirrorURL(result, member) {
    if (!result?.url || !result.targetRecordId || !member?.target) return false;
    try {
      const target = new URL(member.target.baseUrl), url = new URL(result.url);
      return url.origin === target.origin && url.pathname.replace(/\/$/, '') === target.pathname.replace(/\/$/, '') && !url.username && !url.password && url.searchParams.get('table') === member.target.tableId && url.searchParams.get('record') === result.targetRecordId;
    } catch { return false; }
  }
  async deliver(id, shouldStop) {
    let task = this.get('v2_outbox', id);
    if (!task || !pending(task) || stopped(shouldStop)) return;
    const originError = statusOriginError(task);
    if (originError) {
      this.put('v2_outbox', { ...task, state: 'cancelled', errorCode: originError });
      return;
    }
    const validationStartedAt = this.now();
    let snapshot, view, member, mirrorConfirmedAt;
    try {
      view = await this.readSource(task.recordId); snapshot = this.observe(view); task = this.get('v2_outbox', id);
      if (!task || !pending(task)) return;
      if (!this.taskCurrent(task, snapshot)) {
        this.put('v2_outbox', { ...task, state: 'cancelled', errorCode: 'EVENT_SUPERSEDED' });
        return;
      }
      await this.refreshMembers();
      if (task.kind === 'owner' || task.kind === 'contact') {
        if (!ready(view)) { this.wait(task, 'waiting_details', 'DETAILS_REQUIRED'); return; }
        member = this.config.members.find(member => member.openId === view.owner);
        if (!member || !member.target) { this.wait(task, 'waiting_member', 'OWNER_NOT_CONFIGURED'); this.review(view.id, 'OWNER_NOT_CONFIGURED', String(snapshot.ownerVersion)); return; }
        this.resolveReview(view.id, 'OWNER_NOT_CONFIGURED');
        if (snapshot.intent || task.kind === 'owner' && snapshot.displayPending) {
          const resultsRetryAt = snapshot.intent?.nextAttemptAt || snapshot.displayNextAttemptAt || 0;
          this.wait(task, 'pending', 'OWNER_RESULTS_PENDING', Math.max(4000, resultsRetryAt - this.now()));
          return;
        }
      }
      if (task.kind === 'owner') {
        if (!this.mirror) { this.wait(task, 'waiting_mirror', 'MIRROR_NOT_CONFIGURED'); return; }
        if (stopped(shouldStop)) return;
        const target = await this.mirror.ensure(view, { shouldStop });
        if (!this.validMirrorURL(target, member)) fail('MIRROR_URL_INVALID');
        view = await this.readSource(task.recordId); snapshot = this.observe(view); task = this.get('v2_outbox', id);
        if (!task || !pending(task) || !this.taskCurrent(task, snapshot) || !ready(view)) return;
        await this.refreshMembers();
        member = this.config.members.find(member => member.openId === view.owner);
        if (!member?.target || !this.validMirrorURL(target, member)) fail('MEMBER_BINDING_CHANGED');
        mirrorConfirmedAt = this.now();
      }
      const recipient = task.kind === 'owner' ? view.owner : view.operator;
      if (!recipient) { this.wait(task, 'waiting_operator', 'OPERATOR_REQUIRED'); return; }
      if (stopped(shouldStop)) return;
      if (task.kind === 'contact' && this.hasSalesWechat() && !task.delivery && !member.salesWechat) {
        this.wait(task, 'waiting_member', 'SALES_WECHAT_REQUIRED'); return;
      }
      const draft = task.kind === 'owner' ? { recipientOpenId: recipient, title: this.config.notification.title, text: `您有一条${task.ownerVersion > 1 ? '转派' : '新'}客资，请及时跟进。\n客户微信号：${view.wx}\n客户需求：${view.needs}\n添加方式：${view.addMethod || '未填写'}\n所属账号：${view.account || '未填写'}`, url: '' }
        : task.kind === 'status' ? { recipientOpenId: recipient, title: '客资微信状态有变化', text: `客户微信号：${view.wx || '未填写'}\n微信状态：${view.wxStatus}`, url: '' }
        : this.hasSalesWechat() ? { recipientOpenId: recipient, title: '客资已分配', text: `客资已分配给销售【${member.displayName}】\n请复制他的微信号，发给客户：【${member.salesWechat || ''}】`, url: '' }
        : { recipientOpenId: recipient, title: '客户主动添加销售', text: `实际销售：${member.displayName}\n客户微信号：${view.wx}`, url: '' };
      if (task.delivery && task.delivery.recipientOpenId !== draft.recipientOpenId) { this.put('v2_outbox', { ...task, state: 'cancelled', errorCode: 'RECIPIENT_CHANGED' }); return; }
      const firstAttemptAt = task.firstAttemptAt || this.now();
      if (this.now() - firstAttemptAt >= 55 * 60_000) { this.put('v2_outbox', { ...task, state: 'review', errorCode: 'MESSAGE_RETRY_WINDOW_EXCEEDED' }); this.review(task.recordId, 'MESSAGE_RETRY_WINDOW_EXCEEDED', task.id); return; }
      const firstValidation = task.attempts === 0 ? { validationStartedAt, ...(mirrorConfirmedAt === undefined ? {} : { mirrorConfirmedAt }) } : {};
      task = { ...task, ...firstValidation, state: 'sending', attempts: task.attempts + 1, firstAttemptAt, delivery: task.delivery || draft };
      this.put('v2_outbox', task);
      try {
        const sent = await this.client.sendNotification({ ...task.delivery, idempotencyKey: task.id });
        if (!sent?.messageId) fail('MESSAGE_RESULT_UNKNOWN');
        this.put('v2_outbox', { ...task, state: 'sent', sentAt: this.stamp(), messageId: sent.messageId, errorCode: '' });
      } catch (error) {
        const definite = /^\d+$/.test(String(error?.code || ''));
        const retry = definite && task.attempts < 8;
        this.put('v2_outbox', { ...task, state: retry ? 'pending' : 'review', errorCode: definite ? 'MESSAGE_REJECTED' : 'SEND_OUTCOME_UNKNOWN', nextAttemptAt: this.now() + Math.min(300_000, 2000 * 2 ** task.attempts) });
        if (!retry) this.review(task.recordId, definite ? 'MESSAGE_REJECTED' : 'SEND_OUTCOME_UNKNOWN', task.id);
      }
    } catch (error) {
      if (missingSource(error)) { this.markMissing(task.recordId); return; }
      if (safeCode(error) === 'MIRROR_STOP_REQUESTED') return;
      task = this.get('v2_outbox', id) || task;
      if (!pending(task)) return;
      if (MIRROR_MANUAL.has(safeCode(error)) || safeCode(error) === 'MIRROR_URL_INVALID') { this.put('v2_outbox', { ...task, state: 'review', errorCode: safeCode(error) }); this.review(task.recordId, safeCode(error), task.id); }
      else this.wait(task, 'waiting_mirror', safeCode(error), 30_000);
    }
  }
  recordRetryTimes() {
    const due = new Map();
    const add = (id, at) => due.set(id, Math.min(due.get(id) ?? Infinity, at || this.now()));
    for (const snapshot of this.all('v2_snapshots')) {
      if (snapshot.deleted) continue;
      if (awaitingAssignment(snapshot)) add(snapshot.id, Math.max(snapshot.awaitingRetryAt || 0, snapshot.intent?.nextAttemptAt || 0));
      if (snapshot.intent && !snapshot.blocked && ready(snapshot.view) && ['assigning', 'assigned'].includes(snapshot.phase)) add(snapshot.id, snapshot.intent.nextAttemptAt);
      if (!snapshot.intent && snapshot.displayPending && snapshot.displayNextAttemptAt > 0 && this.config.members.some(member => member.openId === snapshot.view.owner)) add(snapshot.id, snapshot.displayNextAttemptAt);
    }
    for (const task of this.all('v2_outbox')) if (pending(task)) add(task.recordId, task.nextAttemptAt);
    return due;
  }
  nextTargetRetryAt() {
    let next = Infinity;
    for (const at of this.recordRetryTimes().values()) next = Math.min(next, at);
    for (const event of this.pendingEvents()) for (const id of event.recordIds) {
      if (!(event.processedRecordIds || []).includes(id)) next = Math.min(next, event.retryAtByRecord?.[id] || this.now());
    }
    return Number.isFinite(next) ? next : null;
  }
  fullRetryTimes() {
    const due = [];
    let urgent = this.meta('mirror_urgent_rescan_at') || null;
    if (this.meta('mirror_rescan_needed')) due.push(this.now());
    for (const event of this.pendingEvents()) {
      if (event.recordIds.some(id => !(event.processedRecordIds || []).includes(id))) continue;
      const at = event.reconciliationRetryAt || this.now();
      if (event.urgentReconciliation) urgent = Math.min(urgent ?? Infinity, at);
      else due.push(at);
    }
    const mirrorRetry = this.mirror?.status?.()?.nextRetryAt ?? this.meta('mirror_status')?.nextRetryAt;
    if (Number.isSafeInteger(mirrorRetry) && mirrorRetry > 0) due.push(mirrorRetry);
    const staffRetry=this.staff?.status?.()?.nextRetryAt;
    if(Number.isSafeInteger(staffRetry)&&staffRetry>0)due.push(staffRetry);
    const operatorRetry = this.meta('operator_mirror_status')?.nextRetryAt;
    if (Number.isSafeInteger(operatorRetry) && operatorRetry > 0) due.push(operatorRetry);
    return { reconciliation: due.length ? Math.min(...due) : null, urgent };
  }
  nextRetryAt() {
    const { reconciliation, urgent } = this.fullRetryTimes();
    const next = Math.min(reconciliation ?? Infinity, urgent ?? Infinity, this.nextTargetRetryAt() ?? Infinity);
    return Number.isFinite(next) ? Math.max(this.now() + 1000, next) : null;
  }
  status() {
    const records = {}, notifications = {};
    for (const snapshot of this.all('v2_snapshots')) records[snapshot.phase] = (records[snapshot.phase] || 0) + 1;
    for (const task of this.all('v2_outbox')) notifications[task.state] = (notifications[task.state] || 0) + 1;
    return { initialized: Boolean(this.meta('initialized')), busy: Boolean(this.inFlight), records, notifications, counts: { ...Object.fromEntries(Object.entries(records).map(([key, value]) => [`records_${key}`, value])), ...Object.fromEntries(Object.entries(notifications).map(([key, value]) => [`notifications_${key}`, value])) },
      reviews: this.all('v2_reviews').filter(review => review.state === 'open').length, eventsPending: this.pendingEvents().length,
      staffEventsPending:this.staffEvents().filter(event=>event.state==='pending').length,
      nextRetryAt: this.nextRetryAt(), lastScan: this.meta('last_scan'), mirror: { ...this.meta('mirror_status'), ...this.meta('sales_detail_status') },
      salesDetailsReady: this.salesDetailsReady && !this.staffFailure, salesDetails: this.meta('sales_detail_status') || {},
      operatorMirror: this.meta('operator_mirror_status') || {},
      ...(this.staff?{staff:this.staff.status()}:{} ),
      ...(this.attachments ? { attachments: this.attachments.status() } : {}),
      ...(this.attachmentError ? { attachmentError: this.attachmentError } : {}) };
  }
  async close() { if (this.closed) return; try { if (this.inFlight) await this.inFlight; } finally { this.closed = true;try{await this.staff?.close?.();}finally{this.db.close();} } }
}
