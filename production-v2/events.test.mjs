import test from 'node:test';
import assert from 'node:assert/strict';
import { WorkflowEvents } from './events.mjs';
import { normalizeRecordEvent } from '../lib/feishu.mjs';
import { workflowConfig, clone } from './test-fixtures.mjs';

const EVENT = 'drive.file.bitable_record_changed_v1';
const recordId = 'recOfflineStatus123';
const actor = 'ou_offlineHumanEditor123';
function payload(config, { from = '待添加', to = '未通过', rawFrom, rawTo } = {}) {
  return { schema: '2.0', header: { event_id: 'offline-status-event', event_type: EVENT, create_time: '1795650000000' }, event: {
    file_token: config.appToken, table_id: config.tableIds.leads, revision: 42, update_time: 1795650000,
    operator_id: { open_id: actor, user_id: 'unused-user', union_id: 'unused-union' },
    action_list: [{ action: 'record_edited', record_id: recordId,
      before_value: [{ field_id: config.fields.leads.wxStatus.fieldId, field_value: rawFrom ?? JSON.stringify(from) }],
      after_value: [{ field_id: config.fields.leads.wxStatus.fieldId, field_value: rawTo ?? JSON.stringify(to) }] }],
  } };
}
async function fixture(t) {
  let config = workflowConfig(), handler, closed = 0;
  const received = [];
  class Dispatcher { register(handlers) { handler = handlers[EVENT]; return this; } }
  class WS {
    constructor(options) { this.options = options; }
    start() { this.options.onReady(); }
    close() { closed++; }
  }
  const stream = new WorkflowEvents(config, { sdkLoader: async () => ({ WSClient: WS, EventDispatcher: Dispatcher }), currentConfig: () => config });
  await stream.start(async event => received.push(clone(event)));
  t.after(() => stream.stop());
  return { get config() { return config; }, set config(value) { config = value; }, received, stream, deliver: input => handler(input), closed: () => closed };
}
test('master status edit payloads emit record events without parsing or forwarding edit proofs', async t => {
  const f = await fixture(t);
  for (const to of ['未通过', '号码错误', '主动加未添加', '通过']) {
    const nested = payload(f.config, { to });
    nested.event.action_list[0].after_value.push({ field_id: f.config.fields.leads.wx.fieldId, field_value: '"OFFLINE CUSTOMER DATA"' });
    for (const input of [nested, { ...nested.event, ...nested.header }]) {
      await f.deliver(input);
      const event = f.received.at(-1);
      assert.deepEqual(event, normalizeRecordEvent(input));
      assert.deepEqual(event.actions, [{ action: 'record_edited', recordId }]);
      assert.equal(JSON.stringify(event).includes('OFFLINE CUSTOMER DATA'), false);
      assert.equal(JSON.stringify(event).includes(actor), false);
    }
  }
  assert.equal(f.stream.status().state, 'connected');
});

test('master additions, sales child edits and employee updates retain their routing', async t => {
  const f = await fixture(t);
  f.config.staffManagement = { enabled: true, appToken: 'OfflineStaffToken123', tableId: 'tblOfflineStaff123' };
  const created = payload(f.config);
  created.event.action_list[0].action = 'record_added';
  await f.deliver(created);
  assert.deepEqual(f.received.at(-1).actions, [{ action: 'record_added', recordId }]);
  for (const target of [f.config.members[0].target, f.config.staffManagement]) {
    const input = payload(f.config);
    input.event.file_token = target.appToken;
    input.event.table_id = target.tableId;
    await f.deliver(input);
    assert.deepEqual(f.received.at(-1), normalizeRecordEvent(input));
    assert.deepEqual(f.received.at(-1).recordIds, [recordId]);
  }
  const count = f.received.length, input = payload(f.config);
  input.event.table_id = 'tblUnapprovedMaster123';
  await f.deliver(input);
  assert.equal(f.received.length, count);
});

test('stopping the stream drains accepted record callbacks and admits no later events', async t => {
  const f = await fixture(t); await f.deliver(payload(f.config));
  await f.stream.stop(); await f.deliver(payload(f.config));
  assert.equal(f.received.length, 1); assert.equal(f.closed(), 1); assert.equal(f.stream.status().state, 'stopped');
});
