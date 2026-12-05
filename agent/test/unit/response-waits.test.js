import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import Ajv from 'ajv/dist/2020.js';
import { activateResponseWaits, completeResponseWaits, hasResponseWait, latestFastPollWaitStart, maintainResponseWaits, RESPONSE_WAIT_MS, responseWaitKey, responseWaitUntil, responseWaitView, validResponseCorrelation } from '../../src/response-waits.js';
import { createCipherFiles, newHomeState, readHomeState, updateHomeState, validateHomeState } from '../../src/home-state.js';
import { formatTimestamp } from '../../src/encoding.js';
import { createInbox } from '../../src/inbox.js';
import { localStatus } from '../../src/runtime.js';
import { validateHomeState as validateHomeState033 } from '../fixtures/agent-0.3.3/home-state.js';
import { setup, identity, keys, now, messageId } from '../support/thin-transport.js';

const correlation = () => ({ kind: 'command', member_id: 'm_dev_1', public_key: keys.dev1.pk, command_id: 'one', version: 1,
  opened_at: now().getTime(), expires_at: null, inbox_after: 10 });
const acknowledgement = (status = 'applied', version = 1) => ({ v: 1, type: 'sync', acks: [{ command_id: 'one', version, status }] });
const receiveAck = (s, at, status, version) => completeResponseWaits(s, keys.dev1.member_id, keys.dev1.pk, acknowledgement(status, version), at);
function state() {
  const s = newHomeState(identity);
  s.members.m_dev_1 = { member_id: 'm_dev_1', role: 'device', state: 'confirmed', public_key: keys.dev1.pk };
  activateResponseWaits(s, [{ state: 'sent', sent_at: now().toISOString(), response_waits: [correlation()] }], now().getTime());
  return s;
}

test('wait correlations retain readable old rows while validating the independent cursor boundary', () => {
  const w = correlation(); assert.equal(validResponseCorrelation(w), true);
  const { inbox_after, ...old } = w; assert.equal(validResponseCorrelation(old), true);
  for (const value of [-2, 0.5, '1', null, Number.MAX_SAFE_INTEGER + 1]) assert.equal(validResponseCorrelation({ ...w, inbox_after: value }), false);
  for (const value of [-1, 0, 10]) assert.equal(validResponseCorrelation({ ...w, inbox_after: value }), true);
});

for (const cursor of [9, 10]) test(`cursor ${cursor} cannot complete a wait opened after that inbox row`, () => {
  const s = state(), w = s.transport.response_waits[responseWaitKey(correlation())];
  completeResponseWaits(s, 'm_dev_1', keys.dev1.pk, acknowledgement(), now().getTime(),
    { cursor, accepted_at: now().getTime() + 86400000, public_key: keys.dev1.pk });
  assert.equal(w.completed_at, undefined); validateHomeState(s);
});

test('a later admitted reply closes its wait despite a regressed receiver clock, and only once', () => {
  const s = state(), w = s.transport.response_waits[responseWaitKey(correlation())], at = now().getTime() - 86400000;
  completeResponseWaits(s, 'm_dev_1', keys.dev1.pk, acknowledgement(), at, { cursor: 11, accepted_at: at, public_key: keys.dev1.pk });
  assert.equal(w.completed_at, at);
  completeResponseWaits(s, 'm_dev_1', keys.dev1.pk, acknowledgement(), at + 1, { cursor: 12, accepted_at: at + 1, public_key: keys.dev1.pk });
  assert.equal(w.completed_at, at); validateHomeState(s);
});

test('history recovery checks the recorded key binding before completing a current wait', () => {
  const s = state(), w = s.transport.response_waits[responseWaitKey(correlation())];
  completeResponseWaits(s, 'm_dev_1', keys.dev1.pk, acknowledgement(), now().getTime(), { cursor: 11, public_key: keys.dev2.pk });
  assert.equal(w.completed_at, undefined);
});

test('only sent and unanswered replies extend the receiver window', () => {
  const s = state(), at = now().getTime();
  const later = { ...correlation(), command_id: 'two' };
  activateResponseWaits(s, [{ state: 'pending', response_waits: [later] }], at + 1000);
  assert.equal(responseWaitUntil(s), at + RESPONSE_WAIT_MS);
  activateResponseWaits(s, [{ state: 'sent', sent_at: new Date(at + 1000).toISOString(), response_waits: [later] }], at + 1000);
  assert.equal(responseWaitUntil(s), at + RESPONSE_WAIT_MS + 1000);
  completeResponseWaits(s, 'm_dev_1', keys.dev1.pk, { ...acknowledgement(), acks: [{ command_id: 'two', version: 1, status: 'applied' }] }, at + 2000);
  assert.equal(responseWaitUntil(s), at + RESPONSE_WAIT_MS);
  maintainResponseWaits(s, at + RESPONSE_WAIT_MS);
  assert.equal(responseWaitUntil(s), 0);
});

test('awaiting_user keeps the wait for 24 h', () => {
  const s = state(), openedAt = now().getTime(), at = openedAt + 1000, key = responseWaitKey(correlation());
  const expiry = at + 86400000 + 600000;
  for (const fields of [{ reason: 'type_not_in_scope' }, { detail: 'hold_expired' }]) {
    const inner = acknowledgement('awaiting_user');
    Object.assign(inner.acks[0], fields);
    completeResponseWaits(s, keys.dev1.member_id, keys.dev1.pk, inner, at);
    assert.equal(responseWaitView(s.transport.response_waits[key], at).state, 'sent');
  }
  receiveAck(s, at, 'awaiting_user');
  assert.equal(responseWaitView(s.transport.response_waits[key], at).state, 'awaiting_user');
  assert.equal(s.transport.response_waits[key].expires_at, expiry);
  assert.equal(responseWaitUntil(s), openedAt + RESPONSE_WAIT_MS);
  assert.equal(latestFastPollWaitStart(s, at), openedAt);
  assert.equal(latestFastPollWaitStart(s, openedAt + RESPONSE_WAIT_MS), -1);
  assert.equal(hasResponseWait(s, expiry - 1), true);
  receiveAck(s, expiry - 1, 'awaiting_user');
  assert.equal(s.transport.response_waits[key].expires_at, expiry);
  maintainResponseWaits(s, expiry);
  receiveAck(s, expiry + 1, 'awaiting_user');
  assert.equal(s.transport.response_waits[key], undefined);
  validateHomeState(s);
});

test('status shows awaiting_user then applied outcome for the command', t => {
  const { home } = setup(t), sentAt = now().getTime(), appliedAt = sentAt + RESPONSE_WAIT_MS + 300000;
  const status = at => localStatus(home, { status: () => ({}) }, at).transport.response_waits;
  updateHomeState(home, s => activateResponseWaits(s, [{ state: 'sent', sent_at: now().toISOString(), response_waits: [correlation()] }], sentAt));
  updateHomeState(home, s => receiveAck(s, sentAt + 1000, 'awaiting_user'));
  const [awaiting] = status(appliedAt);
  assert.equal(awaiting.command_id, 'one');
  assert.equal(awaiting.version, 1);
  assert.equal(awaiting.state, 'awaiting_user');
  assert.equal(awaiting.outcome, undefined);

  updateHomeState(home, s => receiveAck(s, appliedAt, 'applied'));
  const [completed] = status(appliedAt + RESPONSE_WAIT_MS - 1);
  assert.equal(completed.command_id, awaiting.command_id);
  assert.equal(completed.version, awaiting.version);
  assert.equal(completed.completed_at, appliedAt);
  assert.deepEqual(completed.outcome, { status: 'applied' });
  assert.equal(hasResponseWait(readHomeState(home), appliedAt), false);
  assert.deepEqual(status(appliedAt + RESPONSE_WAIT_MS), []);
});

test('rejected outcome carries reason and detail codes', t => {
  const { home } = setup(t), sentAt = now().getTime(), rejectedAt = sentAt + 1000;
  const status = at => localStatus(home, { status: () => ({}) }, at).transport.response_waits;
  const inner = acknowledgement('rejected');
  Object.assign(inner.acks[0], { reason: 'type_not_in_scope', detail: 'declined_by_user', value: 1 });
  updateHomeState(home, s => {
    activateResponseWaits(s, [{ state: 'sent', sent_at: now().toISOString(), response_waits: [correlation()] }], sentAt);
    completeResponseWaits(s, keys.dev1.member_id, keys.dev1.pk, inner, rejectedAt);
  });
  assert.deepEqual(status(sentAt + RESPONSE_WAIT_MS - 1)[0].outcome,
    { status: 'rejected', reason: 'type_not_in_scope', detail: 'declined_by_user' });
  assert.deepEqual(status(sentAt + RESPONSE_WAIT_MS), []);
});

test('late first awaiting_user reopens the wait after restart', t => {
  const { home } = setup(t), sentAt = now().getTime(), at = sentAt + RESPONSE_WAIT_MS + 300000;
  const key = responseWaitKey(correlation()), entries = [{ state: 'sent', sent_at: now().toISOString(), response_waits: [correlation()] }];
  updateHomeState(home, s => {
    activateResponseWaits(s, entries, sentAt);
    maintainResponseWaits(s, at);
  });
  assert.equal(hasResponseWait(readHomeState(home), at), false);
  updateHomeState(home, s => receiveAck(s, at, 'awaiting_user'));
  const restarted = readHomeState(home);
  assert.equal(responseWaitView(restarted.transport.response_waits[key], at).state, 'awaiting_user');
  assert.equal(restarted.transport.response_waits[key].opened_at, sentAt);
  assert.equal(restarted.transport.response_waits[key].expires_at, at + 86400000 + 600000);
  receiveAck(restarted, at + 1000, 'applied');
  activateResponseWaits(restarted, entries, at + 2000);
  receiveAck(restarted, at + 3000, 'awaiting_user');
  assert.equal(hasResponseWait(restarted, at + 3000), false);
});

test('0.3.3 loads homes with held and completed command waits', t => {
  const { home } = setup(t), sentAt = now().getTime(), key = responseWaitKey(correlation());
  const activate = s => activateResponseWaits(s, [{ state: 'sent', sent_at: now().toISOString(), response_waits: [correlation()] }], sentAt);
  const readLegacy = () => validateHomeState033(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))).transport;
  updateHomeState(home, s => {
    activate(s);
    receiveAck(s, sentAt + 1000, 'applied');
  });
  assert.equal(readLegacy().response_waits[key].completed_at, sentAt + 1000);
  assert.equal(readLegacy().command_wait_deadlines[key].completed_at, undefined);
  assert.deepEqual(readHomeState(home).transport.response_waits[key].outcome, { status: 'applied' });

  const held = { ...correlation(), version: 2 }, heldKey = responseWaitKey(held);
  updateHomeState(home, s => {
    activateResponseWaits(s, [{ state: 'sent', sent_at: now().toISOString(), response_waits: [held] }], sentAt);
    receiveAck(s, sentAt + 2000, 'awaiting_user', 2);
  });
  const legacy = readLegacy();
  assert.equal(legacy.response_waits[heldKey].state, 'sent');
  assert.equal(legacy.response_waits[heldKey].expires_at, sentAt + RESPONSE_WAIT_MS);
  assert.equal(legacy.command_wait_deadlines[heldKey].expires_at, sentAt + RESPONSE_WAIT_MS);
  const restored = readHomeState(home).transport;
  assert.equal(restored.response_waits[heldKey].state, 'awaiting_user');
  assert.equal(restored.command_wait_deadlines[heldKey].awaiting_user_at, sentAt + 2000);

  const appliedAt = sentAt + RESPONSE_WAIT_MS + 1000;
  updateHomeState(home, s => receiveAck(s, appliedAt, 'applied', 2));
  assert.equal(readLegacy().response_waits[heldKey].completed_at, appliedAt);
  assert.deepEqual(readHomeState(home).transport.response_waits[heldKey].outcome, { status: 'applied' });
});

test('newer version closes the older wait', () => {
  const at = now().getTime(), key = responseWaitKey(correlation());
  const original = { state: 'sent', sent_at: now().toISOString(), response_waits: [correlation()] };
  const newer = { state: 'sent', sent_at: new Date(at + 2000).toISOString(), response_waits: [{ ...correlation(), version: 2 }] };
  const sent = state();
  receiveAck(sent, at + 1000, 'awaiting_user');
  activateResponseWaits(sent, [newer], at + 2000);
  activateResponseWaits(sent, [original, newer], at + 3000);
  receiveAck(sent, at + 3000, 'awaiting_user');
  assert.deepEqual(Object.values(sent.transport.response_waits).map(w => [w.version, w.state]), [[2, 'sent']]);

  const acknowledged = state();
  receiveAck(acknowledged, at + 1000, 'awaiting_user');
  receiveAck(acknowledged, at + 2000, 'applied', 2);
  activateResponseWaits(acknowledged, [original], at + 3000);
  receiveAck(acknowledged, at + 3000, 'awaiting_user');
  assert.equal(acknowledged.transport.response_waits[key], undefined);
  assert.equal(hasResponseWait(acknowledged, at + 3000), false);
});

test('a 0.3.3 ack schema leaves the wait open on awaiting_user and completes on applied', () => {
  const fixture = new URL('../../../e2e/test/fixtures/agent-0.3.3/inner-sync.schema.json', import.meta.url);
  const ajv = new Ajv({ strict: false, validateFormats: false });
  const released = existsSync(fixture) ? JSON.parse(readFileSync(fixture, 'utf8')) : {
    $defs: { ack: { type: 'object', required: ['status'], properties: { status: { enum: ['applied', 'rejected', 'deleted_by_user'] } } } },
  };
  const validReleasedAck = ajv.compile({ ...released, $ref: '#/$defs/ack' });
  const s = state(), at = now().getTime(), key = responseWaitKey(correlation());
  const receive = (status, receivedAt) => {
    const inner = acknowledgement(status);
    const acks = inner.acks.filter(validReleasedAck);
    assert.equal(acks.length, status === 'applied' ? 1 : 0);
    completeResponseWaits(s, keys.dev1.member_id, keys.dev1.pk, { ...inner, acks }, receivedAt);
  };
  receive('awaiting_user', at + 1000);
  assert.equal(s.transport.response_waits[key].state, 'sent');
  assert.equal(s.transport.response_waits[key].expires_at, at + RESPONSE_WAIT_MS);
  assert.equal(hasResponseWait(s, at + 1000), true);
  receive('applied', at + 2000);
  assert.equal(hasResponseWait(s, at + 2000), false);
});

test('outbox admission captures the inbox boundary under its existing lock and retries preserve it', t => {
  const { home } = setup(t), inbox = createInbox(home), queue = createCipherFiles(home, 'outbox');
  const record = seq => ({ seq, from: 'm_dev_1', kind: 'data', type: 'sync', received_at: now().toISOString(), inner: acknowledgement() });
  inbox.append(record(10));
  const { inbox_after, ...w } = correlation();
  const entry = { msg_id: messageId(100), kind: 'control', body: 'sealed', to: ['m_dev_1'], response_waits: [w] };
  assert.equal(queue.put(entry), true); assert.equal(queue.list()[0].response_waits[0].inbox_after, 10);
  inbox.append(record(11)); assert.equal(queue.put(entry), false);
  assert.equal(queue.list()[0].response_waits[0].inbox_after, 10);
  assert.equal(readHomeState(home).transport.cursor, 0);
});

test('legacy wait history recovery keeps the original local receipt boundary', () => {
  const s = state(), key = responseWaitKey(correlation()), w = s.transport.response_waits[key]; delete w.inbox_after;
  completeResponseWaits(s, 'm_dev_1', keys.dev1.pk, acknowledgement(), now().getTime(), { cursor: 11, received_at: new Date(w.opened_at - 1).toISOString() });
  assert.equal(w.completed_at, undefined);
  completeResponseWaits(s, 'm_dev_1', keys.dev1.pk, acknowledgement(), now().getTime(), { cursor: 12, received_at: new Date(w.opened_at).toISOString() });
  assert.equal(w.completed_at, now().getTime());
});

test('restoring a sent receipt preserves its original time boundary and any recorded cursor', t => {
  const { home } = setup(t), queue = createCipherFiles(home, 'outbox'), inbox = createInbox(home);
  inbox.append({ seq: 11, from: 'm_dev_1', kind: 'data', type: 'sync', received_at: now().toISOString(), inner: acknowledgement() });
  const { inbox_after, ...legacy } = correlation();
  for (const [i, w] of [legacy, correlation()].entries()) {
    const entry = { msg_id: messageId(100 + i), kind: 'control', body: 'sealed', to: ['m_dev_1'], state: 'sent',
      sent_at: now().toISOString(), response_waits: [w] };
    assert.equal(queue.put(entry), true); assert.equal(queue.put(entry), false);
    assert.deepEqual(queue.list().find(e => e.msg_id === entry.msg_id).response_waits, [w]);
  }
});

test('expired access notices are bounded, member-bound and no longer affect polling', () => {
  const s = state(), at = now().getTime();
  s.transport.response_waits = {};
  const correlations = Array.from({ length: 110 }, (_, i) => ({ kind: 'access', member_id: 'm_dev_1', public_key: keys.dev1.pk,
    opened_at: at, expires_at: at + i + 1, request_ref: i.toString(16).padStart(32, '0'), msg_id: messageId(i + 1),
    large_access: true, read: ['steps'], write: [] }));
  activateResponseWaits(s, [{ state: 'sent', sent_at: now().toISOString(), response_waits: correlations }], at);
  assert.equal(hasResponseWait(s, at), true);
  maintainResponseWaits(s, at + 110);
  assert.equal(hasResponseWait(s, at + 110), false);
  const expired = Object.values(s.transport.response_waits).map(w => responseWaitView(w, at + 110));
  assert.equal(expired.length, 100);
  assert.ok(expired.every(w => w.state === 'no_reply' && w.msg_id && !w.request_ref && !w.public_key && !w.read), 'expired wait leaked private correlation');
  s.members.m_dev_1.public_key = keys.dev2.pk;
  maintainResponseWaits(s, at + 110);
  assert.equal(Object.keys(s.transport.response_waits).length, 0);
});

test('request status is bound to the sent kind, member, key, reference and inbox boundary', () => {
  const s = state(), at = now().getTime();
  const wait = { kind: 'access', member_id: keys.dev1.member_id, public_key: keys.dev1.pk, opened_at: at,
    expires_at: at + 3600000, request_ref: 'a'.repeat(32), read: [], write: ['dietary_water'], inbox_after: 10 };
  const key = responseWaitKey(wait);
  activateResponseWaits(s, [{ state: 'sent', sent_at: now().toISOString(), response_waits: [wait] }], at);
  s.members.m_dev_2 = { member_id: keys.dev2.member_id, public_key: keys.dev2.pk, role: 'device', state: 'confirmed' };
  const interim = { v: 1, type: 'request_status', request: 'access_request', request_ref: wait.request_ref,
    status: 'awaiting_user', expires_at: formatTimestamp(wait.expires_at) };
  const receive = (inner, record = {}, member = keys.dev1) => completeResponseWaits(s, member.member_id, member.pk, inner, at + 1000, { cursor: 11, ...record });
  for (const fields of [{ request: 'diagnostics_request' }, { request_ref: 'b'.repeat(32) }, { status: 'future_status' }, { expires_at: 'yesterday' }]) {
    receive({ ...interim, ...fields });
  }
  receive(interim, { cursor: 10 });
  receive(interim, { kind: 'data' });
  receive(interim, { public_key: keys.dev2.pk });
  receive(interim, {}, keys.dev2);
  assert.equal(s.transport.response_waits[key].state, 'sent');
  receive(interim);
  assert.equal(s.transport.response_waits[key].state, 'awaiting_user');
});

test('phone deadlines cannot extend a request past its original deadline plus ten minutes or reset its wait', t => {
  for (const hours of [1, 3]) {
    const { home } = setup(t), at = now().getTime();
    const wait = { kind: 'access', member_id: keys.dev1.member_id, public_key: keys.dev1.pk, opened_at: at, large_access: true,
      expires_at: at + 7200000, request_ref: 'a'.repeat(32), read: ['steps'], write: [] };
    const key = responseWaitKey(wait);
    updateHomeState(home, s => activateResponseWaits(s, [{ state: 'sent', sent_at: now().toISOString(), response_waits: [wait] }], at));
    const interim = { v: 1, type: 'request_status', request: 'access_request', request_ref: wait.request_ref,
      status: 'awaiting_user', expires_at: formatTimestamp(at + hours * 3600000) };
    updateHomeState(home, s => completeResponseWaits(s, wait.member_id, wait.public_key, interim, at + 1000));
    updateHomeState(home, s => completeResponseWaits(s, wait.member_id, wait.public_key, { ...interim, expires_at: formatTimestamp(at + 86400000) }, at + 2000));
    const expected = at + Math.min(hours, 2) * 3600000 + 600000;
    const saved = readHomeState(home);
    assert.equal(responseWaitView(saved.transport.response_waits[key], expected - 1).state, 'awaiting_user');
    assert.equal(responseWaitView(saved.transport.response_waits[key], expected).state, 'no_reply');
    assert.equal(hasResponseWait(saved, expected), false);
  }
});

test('an unsupported write reports that this iPhone cannot write the type and discourages retries', t => {
  const { home } = setup(t), at = now().getTime();
  updateHomeState(home, s => {
    activateResponseWaits(s, [{ state: 'sent', sent_at: now().toISOString(), response_waits: [correlation()] }], at);
    const inner = acknowledgement('rejected');
    Object.assign(inner.acks[0], { reason: 'type_not_in_scope', detail: 'unsupported_on_device' });
    completeResponseWaits(s, keys.dev1.member_id, keys.dev1.pk, inner, at + 1000);
  });
  const [wait] = localStatus(home, { status: () => ({}) }, at + 1000).transport.response_waits;
  assert.equal(wait.outcome.detail, 'unsupported_on_device');
  assert.match(wait.notice, /iPhone cannot write.*Do not retry/);
});
