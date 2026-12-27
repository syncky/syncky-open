import assert from 'node:assert/strict';
import { test } from 'node:test';
import { newHomeState } from '../../src/home-state.js';
import { activateResponseWaits, commandResult, completeResponseWaits, maintainResponseWaits, RESPONSE_WAIT_MS, responseCorrelations } from '../../src/response-waits.js';
import { identity, keys, now } from '../support/thin-transport.js';
import { cardDiagnosticLines } from '../../src/home-cards.js';
import { homeActionOutput } from '../../src/home-action-results.js';
import { printable } from '../../src/encoding.js';

const phone = { member_id: keys.dev1.member_id, role: 'device', state: 'confirmed', public_key: keys.dev1.pk };
const at = now().getTime();
function setup(type) {
  const s = newHomeState(identity), command = { op: 'action', type, command_id: 'one', version: 1 };
  s.members[phone.member_id] = phone;
  const response_waits = responseCorrelations({ v: 1, type: 'commands', commands: [command] }, phone, at);
  activateResponseWaits(s, [{ state: 'sent', sent_at: now().toISOString(), response_waits }], at);
  const records = [];
  const inbox = { readPage: () => ({ records, has_more: false }) };
  const acknowledge = (outcome, received = at) => completeResponseWaits(s, phone.member_id, phone.public_key,
    { v: 1, type: 'sync', acks: [{ command_id: command.command_id, version: 1, ...outcome }] }, received);
  return { s, acknowledge, records, result: () => commandResult(s.transport, phone, command, inbox) };
}

for (const ackFirst of [true, false]) test(`Home pairs its result with the ack with ackFirst=${ackFirst}`, () => {
  const { acknowledge, records, result } = setup('home');
  const reply = { v: 1, type: 'home_result', command_id: 'one', version: 1, decided: 'user', results: [{}] };
  records.push({ from: phone.member_id, public_key: keys.dev2.pk, kind: 'data', accepted_at: at, inner: reply });
  if (ackFirst) {
    acknowledge({ status: 'applied' });
    assert.equal(result().state, 'result_pending');
  }
  records.push({ from: phone.member_id, public_key: phone.public_key, kind: 'data', accepted_at: at, inner: reply });
  if (!ackFirst) {
    assert.equal(result(), undefined);
    acknowledge({ status: 'applied' });
  }
  assert.equal(result().state, 'allowed');
  assert.deepEqual(result().result, reply);
});

test('a late card ack remains available after the polling window and clipping takes precedence', () => {
  const { s, acknowledge, result } = setup('card'), late = at + RESPONSE_WAIT_MS + 1;
  maintainResponseWaits(s, late);
  const card = { clipped: [{ path: 'summary', reason: 'text' }], partial: true };
  acknowledge({ status: 'applied', card }, late);
  assert.equal(result().state, 'clipped');
  assert.equal(result().partial, true);
  assert.deepEqual(result().clipped, card.clipped);
});

test('a card ack cannot insert terminal controls or extra lines through diagnostic paths and reasons', () => {
  const { acknowledge, result } = setup('card');
  const path = 'compact\n\u202e', reason = 'future\u001b[2J';
  acknowledge({ status: 'applied', card: { clipped: [{ path, reason }], warnings: [{ path, reason: 'hidden' }, { path, reason }] } });
  const view = result(), warnings = cardDiagnosticLines(view);
  assert.equal(warnings.length, 3);
  for (const line of warnings) {
    assert.equal(line, printable(line));
    assert.ok(line.includes(printable(path)));
  }
  assert.ok(warnings.some(line => line.includes(printable(reason))));
  const output = homeActionOutput({ ...view, command_id: 'one', warnings });
  assert.equal(output.split('\n').length, warnings.length + 2);
  assert.equal(output.replaceAll('\n', ''), printable(output.replaceAll('\n', '')));
});

test('a card ack with tile warnings, unknown reasons and unknown keys is kept and each warning reaches the operator', () => {
  const { acknowledge, result } = setup('card');
  const card = { warnings: [
    { path: 'compact[3]', reason: 'hidden', surface: 'compact' }, { path: 'compact[4]', reason: 'hidden', surface: 'compact' },
    { path: 'title', reason: 'truncated' }, { path: 'tint', reason: 'default' },
    { path: 'some.future[path]', reason: 'future_reason', surface: 'watch' },
  ], future_key: { anything: true } };
  acknowledge({ status: 'applied', card });
  const view = result();
  assert.equal(view.state, 'ok');
  assert.deepEqual(view.warnings, card.warnings);
  assert.equal(Object.hasOwn(view, 'future_key'), false);
  const lines = cardDiagnosticLines(view);
  assert.equal(lines.length, 4);
  for (const { path } of card.warnings) assert.ok(lines.some(line => line.includes(path)), path);
});
