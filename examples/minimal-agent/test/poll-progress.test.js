import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { generateKeys, loadState, MAX_MESSAGE_SEQ, pollOnce, saveState, sealEnvelope, uuidv7 } from '../agent.mjs';

async function fixture(t, last_seq, acked_seq, run) {
  const home = mkdtempSync(join(tmpdir(), 'minimal-poll-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const agent = await generateKeys(), device = await generateKeys();
  const hub_id = 'hub_AAAAAAAAAAAAAAAAAAAAAA', member_id = 'm_agent_1', from = 'm_dev_1';
  saveState(home, { relay: 'https://relay.example', hub_id, member_id, ...agent, last_seq, acked_seq,
    members: { [from]: { pk: device.pk, state: 'confirmed' } },
    commands: { one: { to: from, msg_id: uuidv7(), version: 1, state: 'sent' } } });
  const envelope = await sealEnvelope({ hubId: hub_id, from, sk: device.sk, recipients: [{ member_id, pk: agent.pk }],
    plaintext: JSON.stringify({ v: 1, type: 'sync', device: from, ...(run && { scope: { read: 'all', write: 'all' }, run }), samples: [], deleted: [], acks: [{ command_id: 'one', version: 1, status: 'applied' }] }) });
  t.mock.method(console, 'log', () => {});
  return { home, envelope, agent, device, hub_id, member_id, from };
}

for (const push of [false, true]) test(`sync run with a future trigger ${push ? 'with' : 'without'} push time still applies the command ACK`, async t => {
  const run = { started_by: 'future_start', started_at: '2026-11-05T12:00:00Z',
    app_at_start: 'background', app_now: 'background', process_age_s: 2,
    ...(push && { joined_by: ['background', 'push'], push_sent_at: '2026-11-05T11:59:59.500Z' }) };
  const { home, envelope, from } = await fixture(t, 0, 0, run);
  t.mock.method(globalThis, 'fetch', async (url, init) => Response.json(init.method === 'GET'
    ? { messages: [{ ...envelope, seq: 1 }], next_after: 1 } : { cursor: 1 }));
  await pollOnce(home);
  const state = loadState(home);
  assert.equal(state.commands.one.state, 'applied');
  assert.equal(state.acked_seq, 1);
  assert.equal(state.members[from].last_sync, undefined);
});

for (const pending of [true, false]) test(`poll resumes at the relay mark${pending ? ' after a refused ACK' : ''}`, async t => {
  const high = Number.MAX_SAFE_INTEGER, { home, envelope } = await fixture(t, high, pending ? 0 : high);
  const requests = [], pages = [
    { messages: [{ ...envelope, seq: 1 }], next_after: 1, has_more: true },
    { messages: [{ ...envelope, seq: 2 }], next_after: 2 },
    { messages: [], next_after: 1 }, { messages: [], next_after: 4 },
  ];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (init.method === 'GET') {
      requests.push(new URL(url).searchParams.get('after'));
      return Response.json(pages.shift());
    }
    const { up_to_seq } = JSON.parse(init.body);
    requests.push(up_to_seq);
    return Response.json({ cursor: up_to_seq });
  });
  await pollOnce(home);
  assert.deepEqual(requests, [null, 1, '1', 2]);
  let state = loadState(home);
  assert.equal(state.last_seq, 2); assert.equal(state.acked_seq, 2);
  assert.equal(state.commands.one.state, 'applied');
  const answer = state.commands.one;
  await pollOnce(home); state = loadState(home);
  assert.equal(state.last_seq, 1); assert.equal(state.acked_seq, 1);
  await pollOnce(home); state = loadState(home);
  assert.equal(state.last_seq, 1); assert.equal(state.acked_seq, 1);
  assert.deepEqual(state.commands.one, answer);
});

test('out-of-range pages leave command state and ACK progress intact', async t => {
  const { home, envelope } = await fixture(t, 0, 0), high = MAX_MESSAGE_SEQ + 1;
  const pages = [...[high, -1, 0.5, "2", null].map(seq => ({ messages: [{ ...envelope, seq: 1 }, { ...envelope, seq }], next_after: 1 })), { messages: [], next_after: high }];
  const count = pages.length;
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json(pages.shift()));
  for (let i = 0; i < count; i++) await assert.rejects(pollOnce(home), { code: 'invalid_response' });
  assert.equal(fetch.mock.callCount(), count);
  const state = loadState(home);
  assert.equal(state.last_seq, 0); assert.equal(state.acked_seq, 0);
  assert.equal(state.commands.one.state, 'sent');
});

test('a restored relay delivers new rows at reused sequence numbers before ACK', async t => {
  const { home, envelope, agent, device, hub_id, member_id, from } = await fixture(t, 0, 0);
  const state = loadState(home);
  state.commands.two = { to: from, msg_id: uuidv7(), version: 1, state: 'sent' };
  saveState(home, state);
  const second = await sealEnvelope({ hubId: hub_id, from, sk: device.sk, recipients: [{ member_id, pk: agent.pk }],
    plaintext: JSON.stringify({ v: 1, type: 'sync', device: from, acks: [{ command_id: 'two', version: 1, status: 'applied' }] }) });
  let queue = [{ ...envelope, seq: 5 }], refused = true;
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (init.method === 'GET') {
      const after = new URL(url).searchParams.get('after'); calls.push(['get', after]);
      const available = queue.filter(row => row.seq > Number(after ?? -1)), messages = available.slice(0, 1);
      return Response.json({ messages, next_after: messages.at(-1)?.seq, has_more: available.length > 1 });
    }
    const { up_to_seq } = JSON.parse(init.body); calls.push(['ack', up_to_seq]);
    if (refused) return Response.json({ error: 'invalid_request', details: { field: 'other' } }, { status: 400 });
    queue = queue.filter(row => row.seq > up_to_seq);
    return Response.json({ cursor: up_to_seq });
  });
  await assert.rejects(pollOnce(home), { code: 'invalid_request' });
  assert.equal(loadState(home).commands.one.state, 'applied');
  assert.equal(loadState(home).last_seq, 5); assert.equal(loadState(home).acked_seq, 0);
  refused = false; queue = [{ ...envelope, seq: 1 }, { ...second, seq: 5 }];
  await pollOnce(home);
  assert.deepEqual(calls, [['get', null], ['ack', 5], ['get', null], ['ack', 1], ['get', '1'], ['ack', 5]]);
  assert.deepEqual(queue, []);
  assert.equal(loadState(home).commands.one.state, 'applied');
  assert.equal(loadState(home).commands.two.state, 'applied');
  assert.equal(loadState(home).acked_seq, 5);
});

test('a message is reported once while its acknowledgement keeps failing, and a new one still arrives', async t => {
  const { home, envelope, agent, device, hub_id, member_id, from } = await fixture(t, 0, 0);
  const next = await sealEnvelope({ hubId: hub_id, from, sk: device.sk, recipients: [{ member_id, pk: agent.pk }],
    plaintext: JSON.stringify({ v: 1, type: 'sync', device: from, samples: [], deleted: [], acks: [] }) });
  let queue = [{ ...envelope, seq: 1 }], refused = true;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (init.method === 'GET') return Response.json({ messages: queue, next_after: queue.at(-1)?.seq });
    if (refused) return Response.json({ error: 'invalid_request', details: { field: 'other' } }, { status: 400 });
    queue = [];
    return Response.json({ cursor: 2 });
  });
  for (let i = 0; i < 3; i++) await assert.rejects(pollOnce(home), { code: 'invalid_request' });
  assert.equal(console.log.mock.callCount(), 1);
  queue.push({ ...next, seq: 2 }); refused = false;
  await pollOnce(home); await pollOnce(home);
  assert.equal(console.log.mock.callCount(), 2);
  assert.equal(loadState(home).commands.one.state, 'applied');
  assert.equal(loadState(home).acked_seq, 2);
});

test('a repeated pairing report sends one confirmation', async t => {
  const { home, agent, device, hub_id, member_id, from } = await fixture(t, 0, 0);
  const state = loadState(home);
  Object.assign(state.members[from], { state: 'joined', answer: '012', pick_until: Date.now() + 900_000 });
  saveState(home, state);
  const pick = await sealEnvelope({ hubId: hub_id, from, sk: device.sk, recipients: [{ member_id, pk: agent.pk }], kind: 'control',
    plaintext: JSON.stringify({ v: 1, type: 'pair_pick', choice: '012' }) });
  let refused = true, confirmations = 0;
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const path = new URL(url).pathname;
    calls.push([init.method, path]);
    if (init.method === 'GET') return Response.json({ messages: [{ ...pick, seq: 1 }], next_after: 1 });
    if (path === '/v1/messages') { confirmations++; return Response.json({ seq: 2 }); }
    if (refused) return Response.json({ error: 'invalid_request', details: { field: 'other' } }, { status: 400 });
    return Response.json({ cursor: 1 });
  });
  await assert.rejects(pollOnce(home), { code: 'invalid_request' });
  assert.equal(loadState(home).members[from].state, 'confirmed');
  refused = false;
  await pollOnce(home);
  assert.equal(confirmations, 1);
  assert.deepEqual(calls, [['GET', '/v1/messages'], ['POST', '/v1/messages'], ['POST', '/v1/acks'], ['GET', '/v1/messages'], ['POST', '/v1/acks']]);
  assert.equal(loadState(home).acked_seq, 1);
});
