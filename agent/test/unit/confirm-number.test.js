import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { CONFIRM_NUMBERS_NOTICE, confirmNumber } from '../../src/confirm-number.js';
import { commandReceiveHome } from '../support/command-phone.js';
import { identity } from '../support/thin-transport.js';

const { cases } = JSON.parse(readFileSync(new URL('../fixtures/confirm-number.json', import.meta.url), 'utf8'));
const phoneNumber = (command_id, version = 1) => {
  const found = cases.find(c => c.hub_id === identity.hub_id && c.from === identity.member_id && c.command_id === command_id && c.version === version);
  assert.ok(found, `no shared vector for ${command_id} v${version}`);
  return found.confirm_number;
};
const write = (command_id, at, version = 1) => ({ command_id, version, op: 'write', type: 'dietary_water', value: 0.25, unit: 'L', start: at, end: at });
const mcp = async (phone, calls) => {
  const lines = calls.map(([name, args], i) => JSON.stringify({ jsonrpc: '2.0', id: i + 1, method: 'tools/call', params: { name, arguments: args } }) + '\n');
  const response = await phone.run(['mcp'], { stdin: Readable.from(lines) });
  const results = response.stdout.trim().split('\n').map(line => JSON.parse(line)).sort((a, b) => a.id - b.id);
  return results.map(({ result }) => { assert.notEqual(result.isError, true, JSON.stringify(result)); return result.structuredContent; });
};

test('the agent and the phone show the same number for one request', () => {
  for (const c of cases) {
    assert.equal(confirmNumber({ hubId: c.hub_id, from: c.from, commandId: c.command_id, version: c.version }), c.confirm_number);
  }
});

test('a held command ack carries the phone number in inbox, status, MCP and emitted records while the raw ack stays as received', async t => {
  const phone = commandReceiveHome(t);
  await phone.deliver(1, []);
  await phone.receive();
  phone.advance(1000);
  await phone.sendInner({ type: 'commands', commands: [write('write-1', '2026-11-05T12:00:01Z', 2)] });
  phone.advance(2000);
  const held = { v: 1, type: 'sync', samples: [], acks: [{ command_id: 'write-1', version: 2, status: 'awaiting_user' }], more: false };
  await phone.deliverInner(3, held);
  const received = await phone.run(['receive', '--once', '--emit-records']);
  assert.equal(received.code, 0, received.stderr);
  const expected = [{ command_id: 'write-1', version: 2, confirm_number: phoneNumber('write-1', 2) }];
  const emitted = received.stdout.trim().split('\n').map(line => JSON.parse(line)).find(record => record.type === 'sync');
  assert.deepEqual(emitted.confirm_numbers, expected, 'receive --emit-records left the owner without the number');
  assert.deepEqual(emitted.inner, held, 'the emitted raw sync changed');

  const inbox = await phone.run(['inbox', '--type', 'sync', '--json']);
  const record = JSON.parse(inbox.stdout).records.at(-1);
  assert.deepEqual(record.confirm_numbers, expected, 'syncky inbox left the owner without the number');
  assert.deepEqual(record.inner, held, 'the stored raw sync changed');
  assert.equal(record.notice, CONFIRM_NUMBERS_NOTICE, 'the model is not told to give the number before its other steps, so the owner gets it only at the end of the run');
  const status = JSON.parse((await phone.run(['status', '--json'])).stdout);
  const wait = status.transport.response_waits.find(w => w.command_id === 'write-1');
  assert.equal(wait.state, 'awaiting_user');
  assert.equal(wait.confirm_number, phoneNumber('write-1', 2), 'status shows a number the phone does not');
  assert.equal(wait.notice, CONFIRM_NUMBERS_NOTICE, 'status does not tell the model to give the number now');
  const stored = readdirSync(join(phone.home, 'inbox')).filter(name => name.endsWith('.jsonl')).map(name => readFileSync(join(phone.home, 'inbox', name), 'utf8')).join('');
  assert.ok(stored.includes('"acks":[{"command_id":"write-1","version":2,"status":"awaiting_user"}]'));
  assert.doesNotMatch(stored, /confirm_number/, 'the stored phone JSON gained agent fields');

  const [mcpInbox, mcpStatus] = await mcp(phone, [['syncky_inbox', { type: 'sync' }], ['syncky_status', {}]]);
  assert.deepEqual(mcpInbox.records.at(-1).confirm_numbers, expected, 'MCP syncky_inbox left the owner without the number');
  assert.deepEqual(mcpInbox.records.at(-1).inner, held);
  assert.equal(mcpInbox.records.at(-1).notice, CONFIRM_NUMBERS_NOTICE, 'MCP syncky_inbox does not tell the model to give the number now');
  assert.equal(mcpStatus.transport.response_waits.find(w => w.command_id === 'write-1').confirm_number, phoneNumber('write-1', 2));

  phone.advance(30_000);
  await phone.deliver(4, [{ command_id: 'write-1', version: 2, status: 'applied' }]);
  assert.equal((await phone.receive()).fetched, 1);
  const final = JSON.parse((await phone.run(['inbox', '--type', 'sync', '--json'])).stdout).records.at(-1);
  assert.equal(final.confirm_numbers, undefined, 'a final ack asks the owner for a confirmation that is no longer pending');
  assert.equal(final.notice, undefined, 'a final ack still asks the model to give a number');
});

test('a two-command send returns the phone number for each command', async t => {
  const phone = commandReceiveHome(t);
  await phone.deliver(1, []);
  await phone.receive();
  phone.advance(1000);
  const at = '2026-11-05T12:00:01Z';
  const sent = await phone.run(['send', '--type', 'commands', '--json', '-'], { stdin: Readable.from([JSON.stringify({
    v: 1, type: 'commands', commands: [write('write-1', at), write('write-2', at, 2)] })]) });
  assert.equal(sent.code, 0, sent.stderr);
  const receipt = JSON.parse(sent.stdout);
  assert.equal(receipt.confirm_number, undefined, 'one number for two commands names the wrong one');
  assert.deepEqual(receipt.confirm_numbers, [
    { command_id: 'write-1', version: 1, confirm_number: phoneNumber('write-1') },
    { command_id: 'write-2', version: 2, confirm_number: phoneNumber('write-2', 2) },
  ]);
  phone.advance(2000);
  await phone.deliver(3, [{ command_id: 'write-1', version: 1, status: 'awaiting_user' }, { command_id: 'write-2', version: 2, status: 'awaiting_user' }]);
  await phone.receive();
  const status = JSON.parse((await phone.run(['status', '--json'])).stdout);
  for (const [id, version] of [['write-1', 1], ['write-2', 2]]) {
    assert.equal(status.transport.response_waits.find(w => w.command_id === id).confirm_number, phoneNumber(id, version));
  }
  const record = JSON.parse((await phone.run(['inbox', '--type', 'sync', '--json'])).stdout).records.at(-1);
  assert.deepEqual(record.confirm_numbers.map(n => n.confirm_number), [phoneNumber('write-1'), phoneNumber('write-2', 2)]);
});
