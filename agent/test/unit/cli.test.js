import { createRuntime } from '../../src/runtime.js';
import { commandReceiveHome } from '../support/command-phone.js';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { main, parseArgs, commandNames } from '../../src/cli.js';
import { runCli, tempHome } from '../support/helpers.js';
import { setup, identity, keys } from '../support/thin-transport.js';
import { saveSecrets } from '../../src/secrets.js';
import { saveConfig, LocalStateError, POLL_INTERVAL_MIN_S } from '../../src/config.js';
import { ERROR_GUIDANCE, errorHint } from '../../src/error-guidance.js';
import { RelayError } from '../../src/relay-client.js';
import fs from 'node:fs';
import { startLegacyPairing } from '../support/legacy-pairing.js';
import { pairingWaitHome } from '../support/relay-socket.js';
import { RESPONSE_WAIT_MS } from '../../src/response-waits.js';
import { FAST_POLL_S } from '../../src/thin-poller.js';
import { acquireHomeLock } from '../../src/protected-files.js';
import { b64uDecode } from '../../src/encoding.js';
import { updateHomeState } from '../../src/home-state.js';

test('pair accepts explicit read and write scopes', () => {
  assert.equal(parseArgs(['pair', '--read', 'steps,body_mass', '--write', 'body_mass']).flags.read, 'steps,body_mass');
  assert.ok(!commandNames().includes('access'));
});

test('pair --v2 is an unknown flag', async t => {
  const { home } = setup(t), before = fs.readdirSync(home);
  for (const flag of ['--v2', '--v1']) {
    assert.throws(() => parseArgs(['pair', flag]), /unknown option/);
    const result = await runCli(['--home', home, 'pair', flag], { fetch: () => assert.fail('obsolete flag reached Relay') });
    assert.equal(result.code, 1);
    assert.equal(JSON.parse(result.stderr).error, 'invalid_arguments');
  }
  assert.deepEqual(fs.readdirSync(home), before);
});

test('a bare --qr-png before pair leaves the command intact and an explicit path after pair is read', () => {
  const bare = parseArgs(['--qr-png', 'pair']);
  assert.equal(bare.command, 'pair');
  assert.equal(bare.flags['qr-png'], true);
  assert.equal(parseArgs(['pair', '--qr-png', '/abs/x.png']).flags['qr-png'], '/abs/x.png');
});

test('wait on an existing pairing listens before catch-up, checks at 30 seconds and wakes promptly on a hint', async t => {
  const { home, now, clock, pending, sockets, WebSocket } = pairingWaitHome(t);
  const checks = [], sleeps = [];
  const start = clock.now();
  await startLegacyPairing(home, { v1: true, now, fetch: () => Response.json(pending) });
  const result = await runCli(['--home', home, 'wait', '--timeout', '120'], {
    now, WebSocket, timers: clock.timers,
    fetch: async (url, options) => {
      const path = new URL(url).pathname;
        if (path === '/v1/members') return Response.json({ members: [{ member_id: keys.dev1.member_id, role: 'device', public_key: keys.dev1.pk }] });
      assert.equal(path, `/v1/pairings/${pending.pairing_id}`);
      assert.equal(sockets.length, 1);
      checks.push(clock.now() - start);
      if (checks.length === 1) sockets[0].open();
      if (checks.length === 4) return Response.json({ status: 'completed', member_id: keys.dev1.member_id, public_key: keys.dev1.pk, completed_at: now().toISOString() });
      return Response.json({ status: 'pending' });
    },
    sleep: async ms => {
      sleeps.push(ms);
      if (sleeps.length === 1) clock.advance(ms);
      else {
        assert.equal(sleeps.length, 2);
        clock.advance(400);
        sockets[0].message('changed'); sockets[0].message('changed');
      }
    },
  });
  assert.equal(result.code, 0);
  assert.equal(JSON.parse(result.stdout.trim().split('\n').at(-1)).status, 'completed');
  assert.ok(!/websocket|socket|real-time/i.test(result.stdout + result.stderr), 'pairing output exposed transport terminology');
  assert.deepEqual(checks, [0, 0, 30_000, 30_400]);
  assert.deepEqual(sleeps, [30_000, 30_000]);
  assert.equal(sockets[0].url.href, 'wss://relay.example/v1/socket');
  assert.equal(sockets[0].closes, 1);
  assert.equal(clock.pending.size, 0);
});

for (const source of ['file', 'env']) test(`wait on an existing pairing uses the two-second cadence when opted out by ${source}`, async t => {
  const { home, now, clock, pending, sockets, WebSocket } = pairingWaitHome(t, source === 'file' ? { fast_path: 'off' } : { fast_path: 'on' });
  const sleeps = [];
  await startLegacyPairing(home, { v1: true, now, fetch: () => Response.json(pending) });
  const result = await runCli(['--home', home, 'wait', '--timeout', '5'], {
    now, WebSocket, timers: clock.timers, env: source === 'env' ? { SYNCKY_FAST_PATH: 'off' } : {},
    fetch: async () => Response.json({ status: 'pending' }),
    sleep: async ms => { assert.ok(sleeps.length < 3); sleeps.push(ms); clock.advance(ms); },
  });
  assert.equal(result.code, 4);
  assert.equal(JSON.parse(result.stderr.trim().split('\n').at(-1)).error, 'timeout');
  assert.deepEqual(sleeps, [2000, 2000, 1000]);
  assert.equal(sockets.length, 0);
  assert.equal(clock.pending.size, 0);
});
for (const args of [[], ['unknown'], ['send','--json'], ['send','--json','--validate'], ['status','--bad'], ['status','extra'], ['status','--json=true'], ['help','unknown']]) test(`invalid CLI arguments fail safely: ${args[0] ?? 'none'}`, async t => {
  const tmp = tempHome(); t.after(tmp.cleanup);
  const result = await runCli(['--home', tmp.home, ...args]); assert.equal(result.code, 1);
  assert.equal(JSON.parse(result.stderr).error, 'invalid_arguments');
  assert.equal(JSON.parse(result.stderr).hint, ERROR_GUIDANCE.invalid_arguments);
});
test('send input flag is a path; other JSON flags are output switches', () => {
  assert.equal(parseArgs(['--home','/tmp/home','send','--type','future','--json','-']).flags.json, '-');
  assert.equal(parseArgs(['status','--json']).flags.json, true);
  assert.equal(parseArgs(['revoke','m_dev_1','--json']).flags.json, true);
});
test('refused forget returns the local failure exit and the recovery command', async t => {
  const { home } = setup(t);
  saveSecrets(home, { private_key: keys.agent.sk, public_key: keys.agent.pk,
    token: `sk_${identity.hub_id}_${'T'.repeat(40)}`, webhook_secret: `whsec_${'W'.repeat(43)}` });
  saveConfig(home, { relay_url: 'https://relay.example', name: 'Test' });
  const result = await runCli(['--home', home, 'forget', keys.dev1.member_id]);
  assert.equal(result.code, 4);
  assert.match(JSON.parse(result.stderr).hint, /revoke <member_id> with the same runner/);
  assert.ok(!JSON.parse(result.stderr).hint.includes('syncky-agent'));
});
test('receive exposes explicit record output while other commands refuse it', () => {
  assert.equal(parseArgs(['receive', '--once', '--emit-records']).flags['emit-records'], true);
  assert.throws(() => parseArgs(['receive', '--emit-records=true']), /boolean option takes no value/);
  assert.throws(() => parseArgs(['inbox', '--emit-records']), /unknown option/);
});

test('inbox refuses a repeated prune flag before parsing the final ID', () => {
  assert.throws(() => parseArgs(['inbox', '--prune', 'first', '--prune=second']), /only be specified once/);
});

test('receive emits only clipboard metadata and inbox returns the text', async t => {
  const phone = commandReceiveHome(t);
  const text = 'Private clipboard fixture text';
  await phone.offer(1, { v: 1, type: 'clipboard', text });
  const result = await phone.run(['receive', '--once', '--emit-records']);
  assert.equal(result.code, 0);
  const emitted = JSON.parse(result.stdout);
  assert.equal(emitted.type, 'clipboard');
  assert.equal(emitted.inner, undefined);
  assert.ok(!result.stdout.includes(text) && !result.stderr.includes(text));
  const inbox = await phone.run(['inbox', '--type', 'clipboard']);
  assert.equal(inbox.code, 0);
  assert.equal(JSON.parse(inbox.stdout).records[0].inner.text, text);
});

test('send --validate accepts clipboard text longer than the old 4096-byte cap', async t => {
  const phone = commandReceiveHome(t);
  const send = text => phone.run(['send', '--type', 'commands', '--json', '-', '--validate'], {
    stdin: Readable.from([JSON.stringify({ v: 1, type: 'commands', commands: [
      { command_id: 'copy', version: 1, op: 'action', type: 'clipboard', text },
    ] })]),
  });
  const accepted = await send('🙂'.repeat(4096));
  assert.equal(accepted.code, 0);
  assert.deepEqual(JSON.parse(accepted.stdout), { valid: true });
});

const findPhone = { command_id: 'ring', version: 1, op: 'action', type: 'find_phone' };
const notification = { command_id: 'notice', version: 1, op: 'action', type: 'notification', title: 'Ready' };
const commandBatch = commands => ({ v: 1, type: 'commands', commands });
const sendActions = (phone, commands, flags = []) => phone.run(['send', '--type', 'commands', '--json', '-', ...flags], {
  stdin: Readable.from([JSON.stringify(commandBatch(commands))]),
});

async function assertNoSend(phone) {
  assert.equal(phone.posts.length, 0);
  const status = await phone.run(['status', '--json']);
  assert.equal(status.code, 0);
  assert.deepEqual(JSON.parse(status.stdout).outbox, { pending: 0, sent: 0, failed: 0 });
}

const calendarEvent = { command_id: 'event', version: 1, op: 'action', type: 'calendar_event', title: 'Test', date: '2026-12-05' };
const busyHint = errorHint('action_unavailable', 'busy_unsupported');

async function calendarPhone(t, actions) {
  const phone = commandReceiveHome(t);
  await phone.offer(1, { v: 1, type: 'sync', samples: [], actions, more: false });
  await phone.receive();
  return phone;
}

test('CLI and MCP deliver the destination and write set on item edits', async t => {
  const phone = await calendarPhone(t, ['calendar_event', 'reminder']);
  for (const [type, target] of [['calendar_event', { calendar: 'Work' }], ['reminder', { list: 'Home' }]]) {
    const command = { command_id: type, version: 1, op: 'action', type, item: 'a'.repeat(32), target_set: 'b'.repeat(32), ...target };
    const inner = commandBatch([command]);
    assert.equal((await sendActions(phone, [command], ['--validate'])).code, 0);
    if (type === 'calendar_event') {
      assert.equal((await sendActions(phone, [command])).code, 0);
    } else {
      const request = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
        name: 'syncky_send', arguments: { type: 'commands', inner },
      } };
      await phone.run(['mcp'], { stdin: Readable.from([JSON.stringify(request) + '\n']) });
    }
    const opened = await phone.transport.receive({ envelope: phone.posts.at(-1), hubId: identity.hub_id,
      self: { memberId: keys.dev1.member_id, privateKey: b64uDecode(keys.dev1.sk) }, senderKeyOf: () => b64uDecode(keys.agent.pk) });
    assert.deepEqual(opened.inner, inner);
  }
});

test('send --if-free refuses a phone offering calendar reads without busy times', async t => {
  const phone = await calendarPhone(t, ['calendar_event', 'calendar_read']);
  const result = await sendActions(phone, [calendarEvent], ['--if-free']);
  assert.equal(result.code, 4);
  assert.deepEqual(JSON.parse(result.stderr), { error: 'action_unavailable', detail: 'busy_unsupported', hint: busyHint });
  await assertNoSend(phone);
});

test('MCP refuses a calendar-only conflict check on a phone without busy times', async t => {
  const phone = await calendarPhone(t, ['calendar_read']);
  const request = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
    name: 'syncky_send', arguments: { type: 'commands', inner: commandBatch([{ ...calendarEvent, if_free: 'calendar' }]) },
  } };
  const response = await phone.run(['mcp'], { stdin: Readable.from([JSON.stringify(request) + '\n']) });
  const { result } = JSON.parse(response.stdout);
  assert.equal(result.isError, true);
  assert.deepEqual(result.structuredContent, { code: 'action_unavailable', detail: 'busy_unsupported', hint: busyHint });
  await assertNoSend(phone);
});

test('thin runtime refuses the whole batch when a later event needs unsupported busy times', async t => {
  const phone = await calendarPhone(t, ['calendar_event', 'calendar_read']);
  const runtime = createRuntime({ home: phone.home, env: {}, fetch: () => assert.fail('unexpected network') });
  const inner = commandBatch([calendarEvent, { ...calendarEvent, command_id: 'checked', if_free: true }]);
  await assert.rejects(runtime.send({ type: 'commands', inner }), { code: 'action_unavailable', detail: 'busy_unsupported', message: busyHint });
  await assertNoSend(phone);
});

test('send --if-free with calendar reading off asks for reading access instead of an update', async t => {
  const phone = await calendarPhone(t, ['calendar_event']);
  const result = await sendActions(phone, [calendarEvent], ['--if-free']);
  assert.equal(result.code, 4);
  assert.deepEqual(JSON.parse(result.stderr), { error: 'action_unavailable', detail: 'read_off', hint: errorHint('action_unavailable', 'read_off') });
  await assertNoSend(phone);
});

test('before the first sync only the event sent with if_free gets the busy hint on unexpected_field', async t => {
  const phone = commandReceiveHome(t);
  const commands = [calendarEvent, { ...calendarEvent, command_id: 'checked', if_free: true }];
  assert.equal(JSON.parse((await sendActions(phone, commands)).stdout).state, 'sent');
  phone.advance(2000);
  const outcome = { status: 'rejected', reason: 'invalid', detail: 'unexpected_field' };
  await phone.deliver(3, commands.map(({ command_id, version }) => ({ command_id, version, ...outcome })));
  await phone.receive();
  const waits = JSON.parse((await phone.run(['status', '--json'])).stdout).transport.response_waits;
  for (const command of commands) {
    const wait = waits.find(w => w.command_id === command.command_id);
    assert.deepEqual(wait.outcome, outcome);
    assert.equal(wait.notice, command.if_free ? busyHint : undefined);
  }
});

test('send --if-free accepts a phone advertising busy times', async t => {
  const phone = await calendarPhone(t, ['calendar_busy', 'calendar_event', 'calendar_read']);
  const result = await sendActions(phone, [calendarEvent], ['--if-free', 'calendar']);
  assert.equal(JSON.parse(result.stdout).state, 'sent');
  assert.equal(phone.posts.length, 1);
});

test('send uses an authenticated urgent wake after the phone reports Find phone', async t => {
  const phone = commandReceiveHome(t);
  await phone.offer(1, { v: 1, type: 'sync', samples: [], actions: ['find_phone'], more: false });
  await phone.receive();
  const open = envelope => phone.transport.receive({ envelope, hubId: identity.hub_id,
    self: { memberId: keys.dev1.member_id, privateKey: b64uDecode(keys.dev1.sk) }, senderKeyOf: () => b64uDecode(keys.agent.pk) });
  for (const commands of [[findPhone], [findPhone, { ...findPhone, command_id: 'ring-2' }]]) {
    const result = await sendActions(phone, commands);
    assert.equal(result.code, 0);
    assert.equal(JSON.parse(result.stdout).state, 'sent');
    const { feature, wake, ...unmarked } = phone.posts.at(-1);
    assert.equal(feature, 'find_phone');
    assert.equal(wake, 'urgent');
    assert.deepEqual((await open({ ...unmarked, feature, wake })).inner, commandBatch(commands));
    await assert.rejects(open(unmarked), { code: 'hpke_open_failed' });
  }
  assert.equal(phone.posts.length, 2);
});

for (const [report, actions] of [['no action list', undefined], ['an empty action list', []], ['only notifications', ['notification']]]) {
  test(`send refuses Find phone when the phone reports ${report}`, async t => {
    const phone = commandReceiveHome(t);
    await phone.offer(1, { v: 1, type: 'sync', samples: [], actions, more: false });
    await phone.receive();
    const result = await sendActions(phone, [findPhone]);
    assert.equal(result.code, 4);
    assert.equal(JSON.parse(result.stderr).error, 'action_unavailable');
    await assertNoSend(phone);
  });
}

test('MCP refuses a mixed Find phone batch before the first sync', async t => {
  const phone = commandReceiveHome(t);
  const request = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
    name: 'syncky_send', arguments: { type: 'commands', inner: commandBatch([notification, findPhone]) },
  } };
  const response = await phone.run(['mcp'], { stdin: Readable.from([JSON.stringify(request) + '\n']) });
  assert.equal(response.code, 0);
  const { result } = JSON.parse(response.stdout);
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent.code, 'schema_invalid');
  assert.equal(result.structuredContent.detail, 'action_mixed');
  await assertNoSend(phone);
});

test('send refuses to mix Find phone with other commands even when the phone supports it', async t => {
  const phone = commandReceiveHome(t);
  await phone.offer(1, { v: 1, type: 'sync', samples: [], actions: ['find_phone'], more: false });
  await phone.receive();
  const result = await sendActions(phone, [notification, findPhone]);
  assert.equal(result.code, 4);
  const { error, detail } = JSON.parse(result.stderr);
  assert.equal(error, 'schema_invalid');
  assert.equal(detail, 'action_mixed');
  await assertNoSend(phone);
});

test('send keeps notifications on ordinary delivery when the phone has never reported actions', async t => {
  const phone = commandReceiveHome(t);
  const result = await sendActions(phone, [notification]);
  assert.equal(result.code, 0);
  assert.equal(JSON.parse(result.stdout).state, 'sent');
  assert.equal(phone.posts.length, 1);
  assert.equal(phone.posts[0].wake, undefined);
});

test('inbox filters request_status and status shows a diagnostics request waiting on Home', async t => {
  const phone = commandReceiveHome(t);
  const request = { v: 1, type: 'diagnostics_request', request_ref: 'a'.repeat(32),
    created_at: '2026-11-05T12:00:00Z', expires_at: '2026-11-06T12:00:00Z' };
  const sent = await phone.run(['send', '--type', request.type, '--json', '-'], { stdin: Readable.from([JSON.stringify(request)]) });
  assert.equal(sent.code, 0);
  assert.equal(JSON.parse(sent.stdout).state, 'sent');
  const interim = { v: 1, type: 'request_status', request: request.type, request_ref: request.request_ref,
    status: 'awaiting_user', expires_at: request.expires_at };
  phone.advance(1000);
  await phone.deliverInner(3, interim);
  await phone.receive();
  const inbox = await phone.run(['inbox', '--type', 'request_status', '--json']);
  assert.equal(inbox.code, 0);
  assert.deepEqual(JSON.parse(inbox.stdout).records.map(record => record.inner), [interim]);
  const status = await phone.run(['status', '--json']);
  assert.equal(JSON.parse(status.stdout).transport.response_waits.find(w => w.kind === 'diagnostics').state, 'awaiting_user');
});

test('receive --once under a receiver exits home_locked with inbox guidance', async t => {
  const phone = commandReceiveHome(t);
  await phone.deliver(1, []);
  await phone.receive();
  phone.advance(1000);
  await phone.send();
  phone.advance(2000);
  await phone.deliver(3, [{ command_id: 'write-1', version: 1, status: 'awaiting_user' }]);
  assert.equal((await phone.receive()).fetched, 1);
  const status = await phone.run(['status', '--json']);
  assert.equal(status.code, 0);
  assert.equal(JSON.parse(status.stdout).transport.response_waits.find(w => w.kind === 'command').state, 'awaiting_user');
  const receiver = acquireHomeLock(phone.home, 'receiver', { role: 'receiver' });
  try {
    const result = await phone.run(['receive', '--once'], { sleep: async () => {} });
    assert.equal(result.code, 4);
    const failure = JSON.parse(result.stderr);
    assert.equal(failure.error, 'home_locked');
    assert.match(failure.hint, /syncky inbox/);
    assert.equal(failure.receiver_running, undefined);
    const inbox = await phone.run(['inbox', '--json']);
    assert.equal(inbox.code, 0);
    assert.equal(JSON.parse(inbox.stdout).records.at(-1).inner.acks[0].status, 'awaiting_user');
    assert.deepEqual(phone.queries, [null, '1']);
  } finally { receiver.release(); }
});

test('rate-workout sends a rating and surfaces an already_rated refusal for its command', async t => {
  const phone = commandReceiveHome(t);
  await phone.deliver(1, []);
  await phone.receive();
  phone.advance(1000);
  const workout = '6F1D2C3B-4A59-4E68-9B7C-8D9EAFB0C1D2';
  const sent = await phone.run(['rate-workout', '--workout', workout, '--score', '7', '--command-id', 'rate-1']);
  assert.equal(sent.code, 0);
  const receipt = JSON.parse(sent.stdout);
  assert.equal(receipt.command_id, 'rate-1');
  assert.equal(receipt.version, 1);
  assert.equal(receipt.state, 'sent');
  phone.advance(2000);
  await phone.deliver(3, [{ command_id: 'rate-1', version: 1, status: 'rejected', reason: 'invalid', detail: 'already_rated' }]);
  assert.equal((await phone.receive()).fetched, 1);
  const status = JSON.parse((await phone.run(['status', '--json'])).stdout);
  const wait = status.transport.response_waits.find(w => w.command_id === 'rate-1');
  assert.deepEqual(wait.outcome, { status: 'rejected', reason: 'invalid', detail: 'already_rated' });
});

const readSet = '0123456789abcdef0123456789abcdef';
const readingSync = (extra = {}) => ({ v: 1, type: 'sync', samples: [], acks: [], more: false,
  actions: ['calendar_read', 'reminder_read'], read_targets: { calendar_read: { allowed: ['Work', 'Home'], set: readSet } }, ...extra });
const event = (n, start) => ({ item: `evt_${n}`, calendar: 'Work', title: `Meeting ${n}`, start_at: start, end_at: start + 1800,
  repeats: false, own: false, can_write: false });
const answerPart = (part, more, events) => ({ v: 1, type: 'calendar_events', command_id: 'cal-1', version: 1, part, more, truncated: false, events });
const readJson = async (phone, args, opts) => { const result = await phone.run(['read', ...args], opts); return { code: result.code, out: JSON.parse(result.stdout || result.stderr) }; };

test('read calendar asks the phone for one shared calendar and read result joins the answer parts in order', async t => {
  const phone = commandReceiveHome(t);
  await phone.deliverInner(1, readingSync());
  await phone.receive();
  const targets = await readJson(phone, ['targets']);
  assert.deepEqual(targets.out.calendar, { readable: true, allowed: ['Work', 'Home'], set: readSet });
  assert.deepEqual(targets.out.reminders, { readable: true, allowed: [] });

  phone.advance(1000);
  const sent = await readJson(phone, ['calendar', '--from', '2026-11-05T00:00:00Z', '--until', '2026-11-12T00:00:00+00:00', '--calendar', 'Work', '--command-id', 'cal-1']);
  assert.equal(sent.code, 0);
  assert.deepEqual([sent.out.command_id, sent.out.version, sent.out.state], ['cal-1', 1, 'sent']);
  const envelope = phone.posts.at(-1);
  assert.equal(envelope.feature, 'calendar_read', 'the relay admits a read only under its own feature label');
  const { inner } = await phone.transport.receive({ envelope, hubId: identity.hub_id,
    self: { memberId: keys.dev1.member_id, privateKey: b64uDecode(keys.dev1.sk) }, senderKeyOf: () => b64uDecode(keys.agent.pk) });
  assert.deepEqual(inner, commandBatch([{ command_id: 'cal-1', version: 1, op: 'action', type: 'calendar_read',
    from: Date.parse('2026-11-05T00:00:00Z') / 1000, to: Date.parse('2026-11-12T00:00:00Z') / 1000,
    calendar: 'Work', target_set: readSet }]));
  assert.equal((await readJson(phone, ['result', 'cal-1'])).out.state, 'waiting');

  const first = event(1, 1762336800), second = event(2, 1762423200);
  phone.advance(1000);
  await phone.deliverInner(3, answerPart(2, false, [second]));
  await phone.receive();
  const partial = await readJson(phone, ['result', 'cal-1']);
  assert.equal(partial.out.state, 'waiting', 'a later part alone is not an answer');
  assert.equal(partial.out.received_parts, 1);
  await phone.deliverInner(4, answerPart(1, true, [first]));
  phone.advance(30_000);
  await phone.receive();
  const answered = await readJson(phone, ['result', 'cal-1']);
  assert.deepEqual(answered.out, { command_id: 'cal-1', version: 1, member_id: keys.dev1.member_id, state: 'answered',
    type: 'calendar_events', parts: 2, truncated: false, events: [first, second] });
});

test('read calendar reaches one of two calendars with the same name by its id', async t => {
  const phone = commandReceiveHome(t);
  const ids = [{ id: 'a'.repeat(32), name: 'Work' }, { id: 'b'.repeat(32), name: 'Work' }];
  await phone.deliverInner(1, readingSync({ target_ids: { calendar_read: ids } }));
  await phone.receive();
  assert.deepEqual((await readJson(phone, ['targets'])).out.calendar.ids, ids);
  phone.advance(1000);
  const read = id => readJson(phone, ['calendar', '--from', '2026-11-05T00:00:00Z', '--until', '2026-11-12T00:00:00Z', '--calendar', id]);
  assert.equal((await read(ids[1].id)).out.state, 'sent');
  const { inner } = await phone.transport.receive({ envelope: phone.posts.at(-1), hubId: identity.hub_id,
    self: { memberId: keys.dev1.member_id, privateKey: b64uDecode(keys.dev1.sk) }, senderKeyOf: () => b64uDecode(keys.agent.pk) });
  assert.equal(inner.commands[0].calendar, ids[1].id);
  assert.equal(inner.commands[0].target_set, readSet);
  assert.notEqual((await read('c'.repeat(32))).code, 0);
});

test('read result finds an answer after more than a page of other calendar answers', async t => {
  const phone = commandReceiveHome(t);
  const items = [event(1, 1793872800)];
  const records = Array.from({ length: 1002 }, (_, index) => {
    const seq = index + 1;
    return JSON.stringify({ seq, cursor: seq, from: keys.dev1.member_id, kind: 'data', type: 'calendar_events',
      received_at: '2026-11-05T12:00:00Z', inner: index === 1001 ? answerPart(1, false, items)
        : { ...answerPart(1, false, []), command_id: `other-${seq}` } });
  });
  const inbox = join(phone.home, 'inbox');
  fs.mkdirSync(inbox, { mode: 0o700 });
  fs.writeFileSync(join(inbox, '2026-11-05.jsonl'), records.join('\n') + '\n', { mode: 0o600 });
  const { code, out } = await readJson(phone, ['result', 'cal-1']);
  assert.equal(code, 0);
  assert.equal(out.state, 'answered');
  assert.deepEqual(out.events, items);
});

test('read result selects a newer queued version over an older sent version', async t => {
  const phone = commandReceiveHome(t);
  await phone.deliverInner(1, readingSync());
  await phone.receive();
  const read = ['calendar', '--from', '2026-11-05T00:00:00Z', '--until', '2026-11-12T00:00:00Z', '--command-id', 'cal-1'];
  assert.equal((await readJson(phone, read)).out.state, 'sent');
  const limited = async () => Response.json({ error: 'rate_limited' }, { status: 429, headers: { 'Retry-After': '60' } });
  assert.equal((await readJson(phone, [...read, '--version', '2'], { fetch: limited })).out.state, 'pending');

  const { out } = await readJson(phone, ['result', 'cal-1']);
  assert.equal(out.version, 2);
  assert.equal(out.state, 'queued');
  assert.equal((await readJson(phone, ['result', 'cal-1', '--version', '1'])).out.state, 'waiting');
});

test('read result refuses a command ID for a sent workout rating', async t => {
  const phone = commandReceiveHome(t);
  const workout = '6F1D2C3B-4A59-4E68-9B7C-8D9EAFB0C1D2';
  const sent = await phone.run(['rate-workout', '--workout', workout, '--score', '7', '--command-id', 'rate-1']);
  assert.equal(sent.code, 0);
  assert.equal(JSON.parse(sent.stdout).state, 'sent');

  const { code, out } = await readJson(phone, ['result', 'rate-1']);
  assert.notEqual(code, 0);
  assert.deepEqual([out.error, out.detail], ['invalid_input', 'not_a_read']);
});

test('a read is refused before sending when the phone has not allowed it, the name is not shared or the period is wrong', async t => {
  const phone = commandReceiveHome(t);
  await phone.deliverInner(1, readingSync({ actions: ['calendar_read'] }));
  await phone.receive();
  const posted = phone.posts.length;
  const week = ['--from', '1762300800', '--until', '1762905600'];
  for (const [args, error, detail] of [
    [['reminders'], 'action_unavailable', 'read_off'],
    [['busy', ...week], 'action_unavailable', 'busy_unsupported'],
    [['calendar', ...week, '--calendar', 'Private'], 'invalid_input', 'not_readable'],
    [['calendar', '--from', '1762300800', '--until', String(1762300800 + 93 * 86400)], 'invalid_input', 'bad_range'],
    [['calendar', '--from', '2026-11-05', '--until', '2026-11-06'], 'invalid_input', 'bad_range'],
  ]) {
    const result = await readJson(phone, args);
    assert.notEqual(result.code, 0, args.join(' '));
    assert.deepEqual([result.out.error, result.out.detail], [error, detail], args.join(' '));
    assert.equal(result.out.hint, errorHint(error, detail));
  }
  assert.equal(phone.posts.length, posted, 'nothing reaches the relay');
});

test('a named reminder read says the phone sent no read names when it lists reading without read targets', async t => {
  const phone = commandReceiveHome(t);
  await phone.deliverInner(1, readingSync());
  await phone.receive();
  const posted = phone.posts.length;
  const { code, out } = await readJson(phone, ['reminders', '--list', 'Errands']);
  assert.notEqual(code, 0);
  assert.deepEqual([out.error, out.detail], ['invalid_input', 'no_read_names']);
  assert.equal(out.hint, errorHint('invalid_input', 'no_read_names'));
  assert.equal(phone.posts.length, posted);
});

test('calendar reads reject an impossible calendar date before sending', async t => {
  const phone = commandReceiveHome(t);
  await phone.deliverInner(1, readingSync());
  await phone.receive();
  const { code, out } = await readJson(phone, ['calendar', '--from', '2026-02-30T00:00:00Z', '--until', '2026-03-05T00:00:00Z']);
  assert.notEqual(code, 0);
  assert.deepEqual([out.error, out.detail], ['invalid_input', 'bad_range']);
  assert.equal(phone.posts.length, 0);
});

test('a read the relay or the phone refuses, or the phone never answers, ends instead of waiting', async t => {
  const phone = commandReceiveHome(t);
  await phone.deliverInner(1, readingSync());
  await phone.receive();
  const week = ['--from', '1762300800', '--until', '1762905600'];
  const featureOff = async () => Response.json({ error: 'feature_off', message: 'off' }, { status: 403 });
  const refused = await readJson(phone, ['calendar', ...week, '--command-id', 'cal-off'], { fetch: featureOff });
  assert.equal(refused.out.state, 'failed');
  assert.equal(refused.out.relay_code, 'feature_off');
  assert.equal(refused.out.hint, errorHint('feature_off', 'read_off'));
  assert.equal((await readJson(phone, ['result', 'cal-off'])).out.state, 'not_sent');

  phone.advance(1000);
  assert.equal((await readJson(phone, ['calendar', ...week, '--command-id', 'cal-denied'])).out.state, 'sent');
  phone.advance(1000);
  await phone.deliver(4, [{ command_id: 'cal-denied', version: 1, status: 'rejected', reason: 'type_not_allowed', detail: 'permission_denied' }]);
  await phone.receive();
  const denied = await readJson(phone, ['result', 'cal-denied']);
  assert.equal(denied.out.state, 'refused');
  assert.deepEqual(denied.out.outcome, { status: 'rejected', reason: 'type_not_allowed', detail: 'permission_denied' });

  assert.equal((await readJson(phone, ['calendar', ...week, '--command-id', 'cal-silent'])).out.state, 'sent');
  assert.equal((await readJson(phone, ['result', 'cal-silent'])).out.state, 'waiting');
  phone.advance(RESPONSE_WAIT_MS + 1000);
  assert.equal((await readJson(phone, ['result', 'cal-silent'])).out.state, 'no_answer');
  assert.equal((await readJson(phone, ['result', 'never-sent'])).out.state, 'unknown');
});

test('a sent read stops waiting on time even when its deadline record is gone', async t => {
  const phone = commandReceiveHome(t);
  await phone.deliverInner(1, readingSync());
  await phone.receive();
  const read = ['calendar', '--from', '2026-11-05T00:00:00Z', '--until', '2026-11-12T00:00:00Z', '--command-id', 'cal-1'];
  assert.equal((await readJson(phone, read)).out.state, 'sent');
  updateHomeState(phone.home, state => {
    state.transport.command_wait_deadlines = {};
    state.transport.response_waits = {};
  });
  phone.advance(RESPONSE_WAIT_MS - 1);
  assert.equal((await readJson(phone, ['result', 'cal-1'])).out.state, 'waiting');
  phone.advance(1);
  assert.equal((await readJson(phone, ['result', 'cal-1'])).out.state, 'no_answer');
});

for (const [flag, value] of [['--score', '0x7'], ['--version', '1e3']]) {
  test(`rate-workout identifies the invalid decimal flag ${flag}`, async t => {
    const tmp = tempHome(); t.after(tmp.cleanup);
    const args = ['rate-workout', '--workout', '6F1D2C3B-4A59-4E68-9B7C-8D9EAFB0C1D2'];
    if (flag === '--version') args.push('--score', '7');
    const result = await runCli(['--home', tmp.home, ...args, flag, value]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, new RegExp(`invalid ${flag}`));
  });
}

for (const args of [['--score', '7'], ['--workout', '6F1D2C3B-4A59-4E68-9B7C-8D9EAFB0C1D2', '--score', '7.5'],
  ['--workout', 'w_1', '--score', '7'], ['--workout', '6F1D2C3B-4A59-4E68-9B7C-8D9EAFB0C1D2']]) test(`rate-workout refuses a rating the phone cannot use before sending: ${args.join(' ')}`, async t => {
  const tmp = tempHome(); t.after(tmp.cleanup);
  const result = await runCli(['--home', tmp.home, 'rate-workout', ...args]);
  assert.equal(result.code, 1);
  assert.equal(JSON.parse(result.stderr).error, 'invalid_arguments');
});

for (const status of ['applied', 'rejected']) test(`receive --once collects the ${status} write acknowledgment seconds after a post-sync send`, async t => {
  const phone = commandReceiveHome(t);
  await phone.deliver(1, []);
  assert.equal((await phone.receive()).fetched, 1);
  phone.advance(1000);
  await phone.send();
  phone.advance(2000);
  await phone.deliver(3, [{ command_id: 'write-1', version: 1, status, ...(status === 'rejected' && { reason: 'healthkit_denied' }) }]);
  assert.equal((await phone.receive()).fetched, 1);
  const inbox = await phone.run(['inbox', '--json']);
  assert.equal(inbox.code, 0);
  assert.equal(JSON.parse(inbox.stdout).records.at(-1).inner.acks[0].status, status);
  phone.advance(25000);
  assert.equal((await phone.receive()).reason, 'poll_floor');
  assert.deepEqual(phone.queries, [null, '1']);
});

test('an unanswered write fetches again after 25 seconds and returns to the normal floor when its wait expires', async t => {
  const phone = commandReceiveHome(t);
  await phone.receive();
  phone.advance(1000);
  await phone.send();
  phone.advance(1000);
  assert.equal((await phone.receive()).fetched, 0);
  phone.advance(24999);
  assert.equal((await phone.receive()).reason, 'poll_floor');
  phone.advance(1);
  assert.equal((await phone.receive()).fetched, 0);
  phone.advance(RESPONSE_WAIT_MS - 26001);
  assert.equal((await phone.receive()).fetched, 0);
  phone.advance(25000);
  assert.equal((await phone.receive()).reason, 'poll_floor');
  assert.deepEqual(phone.queries, [null, '1', '1', '1']);
});

test('receive --once honors Retry-After while a write acknowledgment is pending', async t => {
  const phone = commandReceiveHome(t);
  await phone.receive();
  phone.advance(1000);
  await phone.send();
  phone.limitNextPoll(60);
  const limited = await phone.run(['receive', '--once']);
  assert.notEqual(limited.code, 0);
  assert.equal(JSON.parse(limited.stderr.trim().split('\n').at(-1)).error, 'rate_limited');
  await phone.deliver(3, [{ command_id: 'write-1', version: 1, status: 'applied' }]);
  phone.advance(59_999);
  assert.equal((await phone.receive()).reason, 'retry_after');
  assert.deepEqual(phone.queries, [null, '1']);
  phone.advance(1);
  assert.equal((await phone.receive()).fetched, 1);
});

for (const reason of ['agent_poll_floor', undefined]) test(
  `a send after a ${reason ? 'poll-floor refusal allows an early one-shot receive' : 'general rate limit leaves one-shot receive deferred'}`,
  async t => {
    const phone = commandReceiveHome(t);
    phone.limitNextPoll(299, reason);
    if (reason) {
      assert.equal((await phone.receive()).reason, 'poll_floor');
    } else {
      const limited = await phone.run(['receive', '--once']);
      assert.notEqual(limited.code, 0);
      assert.equal(JSON.parse(limited.stderr.trim().split('\n').at(-1)).error, 'rate_limited');
    }
    phone.advance(1000);
    assert.equal((await phone.receive()).reason, 'retry_after');
    await phone.send();
    phone.advance(2000);
    await phone.deliver(3, [{ command_id: 'write-1', version: 1, status: 'applied' }]);

    if (reason) {
      assert.equal((await phone.receive()).fetched, 1);
      assert.deepEqual(phone.queries, [null, '1']);
    } else {
      assert.equal((await phone.receive()).reason, 'retry_after');
      assert.deepEqual(phone.queries, [null]);
      phone.advance(296_000);
      assert.equal((await phone.receive()).fetched, 1);
    }
  },
);

for (const kind of ['access', 'diagnostics']) test(`a control-only ${kind} request enables early receive on the relay`, async t => {
  const phone = commandReceiveHome(t, { enforceFloor: true });
  await phone.receive();
  phone.advance(1000);
  await phone.sendControl(kind);
  assert.equal((await phone.receive()).pages, 1);
  phone.advance(1000);
  await phone.sendControl(kind, 'b');
  assert.equal((await phone.receive()).reason, 'poll_floor');
  assert.deepEqual(phone.queries, [null, '1']);
  phone.advance((FAST_POLL_S - 1) * 1000);
  assert.equal((await phone.receive()).pages, 1);
  assert.deepEqual(phone.queries, [null, '1', '1']);
});

for (const kind of ['access', 'diagnostics']) test(`an older relay refuses one early GET and a second ${kind} request honors Retry-After`, async t => {
  const phone = commandReceiveHome(t, { enforceFloor: true, legacyRelay: true });
  const deadline = phone.relayPolledAt() + POLL_INTERVAL_MIN_S * 1000;
  phone.advance(1000);
  await phone.sendControl('access');
  const refused = await phone.receive();
  assert.equal(refused.deferred, true);
  assert.equal(refused.reason, 'poll_floor');
  assert.equal(refused.next_poll_at, deadline);
  phone.advance(1000);
  await phone.sendControl(kind, 'b');
  const deferred = await phone.receive();
  assert.equal(deferred.reason, 'retry_after');
  assert.equal(deferred.next_poll_at, deadline);
  assert.deepEqual(phone.queries, ['1']);
  phone.advance((POLL_INTERVAL_MIN_S - 2) * 1000 - 1);
  assert.equal((await phone.receive()).reason, 'retry_after');
  assert.deepEqual(phone.queries, ['1']);
  phone.advance(1);
  assert.equal((await phone.receive()).pages, 1);
  assert.deepEqual(phone.queries, ['1', '1']);
});

test('an accepted data send enables fast access polling without a second control send restarting the cadence', async t => {
  const phone = commandReceiveHome(t, { enforceFloor: true });
  await phone.receive();
  phone.advance(1000);
  await phone.sendInner({ type: 'sync', samples: [], deleted: [], acks: [], more: false });
  phone.advance(1000);
  await phone.sendControl('access');
  assert.equal((await phone.receive()).pages, 1);
  phone.advance(1000);
  await phone.sendControl('access', 'b');
  assert.equal((await phone.receive()).reason, 'poll_floor');
  assert.deepEqual(phone.queries, [null, '1']);
  phone.advance((FAST_POLL_S - 1) * 1000 - 1);
  assert.equal((await phone.receive()).reason, 'poll_floor');
  assert.deepEqual(phone.queries, [null, '1']);
  phone.advance(1);
  assert.equal((await phone.receive()).pages, 1);
  assert.deepEqual(phone.queries, [null, '1', '1']);
});

test('invalid receive intervals and relay overrides fail locally with distinct safe guidance', async t => {
  const { home } = setup(t);
  saveSecrets(home, { private_key: keys.agent.sk, public_key: keys.agent.pk,
    token: `sk_${identity.hub_id}_${'T'.repeat(40)}`, webhook_secret: `whsec_${'W'.repeat(43)}` });
  saveConfig(home, { relay_url: 'https://relay.example', name: 'Test' });
  let relayCalls = 0, pollerCreations = 0;
  const run = (args, env = {}) => runCli(['--home', home, 'receive', ...args], { env,
    fetch: () => { relayCalls++; assert.fail('config validation must precede relay access'); },
    createPoller: () => { pollerCreations++; assert.fail('config validation must precede poller creation'); },
  });
  const pollError = { error: 'invalid_config', detail: 'poll_interval_s',
    hint: 'Report the invalid poll interval and the allowed range of 300–86,400 whole seconds. Check --poll-interval, SYNCKY_POLL_INTERVAL_S or poll_interval_s in config.json. Change the setting only when the owner asks.' };
  for (const once of [[], ['--once']]) {
    for (const value of ['10', '60', '299', '86401', '300.5', 'PRIVATE_CANARY']) {
      const result = await run([...once, '--poll-interval', value]);
      assert.equal(result.code, 4);
      assert.ok(result.stdout === '' && !result.stderr.includes('PRIVATE_CANARY'), 'invalid input leaked into output');
      assert.deepEqual(JSON.parse(result.stderr), pollError);
    }
  }
  const envError = await run(['--once'], { SYNCKY_POLL_INTERVAL_S: '60' });
  assert.equal(envError.code, 4);
  assert.deepEqual(JSON.parse(envError.stderr), pollError);
  for (const relay of ['https://other.example', 'https://PRIVATE_CANARY@relay.example']) {
    const result = await run(['--once', '--relay', relay]);
    assert.equal(result.code, 4);
    assert.ok(result.stdout === '' && !result.stderr.includes(relay), 'invalid relay override leaked into output');
    assert.deepEqual(JSON.parse(result.stderr), { error: 'invalid_config', hint: ERROR_GUIDANCE.invalid_config });
  }
  assert.equal(relayCalls, 0);
  assert.equal(pollerCreations, 0);
});
test('selftest keeps transport crypto, both pairing versions, markers and signature vectors', async () => {
  const result = await runCli(['selftest']); assert.equal(result.code, 0);
  assert.equal(JSON.parse(result.stdout).ok, true);

});


test('CLI error serialization preserves exits and suppresses untrusted details', async t => {
  const { home } = setup(t);
  saveSecrets(home, { private_key: keys.agent.sk, public_key: keys.agent.pk,
    token: `sk_${identity.hub_id}_${'T'.repeat(40)}`, webhook_secret: `whsec_${'W'.repeat(43)}` });
  saveConfig(home, { relay_url: 'https://relay.example', name: 'Test' });
  for (const code of ['invalid_token', 'invalid_config', 'future_error', 'constructor', 'PRIVATE_CANARY\nunsafe']) {
    for (const relay of [false, true]) {
      let stderr = '', stdout = '';
      const error = relay ? new RelayError({ code, status: 403, message: 'PRIVATE_CANARY', details: 'PRIVATE_CANARY' }) : new LocalStateError(code, 'PRIVATE_CANARY');
      error.hint = 'PRIVATE_CANARY';
      const exit = await main(['--home', home, 'status'], { env: {},
        stdout: { write: text => { stdout += text; } }, stderr: { write: text => { stderr += text; } },
        createPoller: () => { throw error; }, fetch: () => assert.fail('error serialization must not fetch'),
      });
      assert.equal(exit, relay ? code === 'invalid_token' ? 3 : 2 : 4);
      const value = JSON.parse(stderr);
      assert.equal(value.error, /^[a-z_]{1,64}$/.test(code) ? code : 'local_error');
      assert.equal(value.hint, errorHint(value.error)); assert.equal(stdout, '');
      assert.ok(!stderr.includes('PRIVATE_CANARY'));
      assert.equal(value.detail, undefined);
    }
  }
});

test('the dependency-free command registry states the byte limits the transport and the pairing scope enforce', async () => {
  const source = (await import('node:fs')).readFileSync(new URL('../../src/cli-commands.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /^import /m);
  const { PAIRING_BYTE_LIMITS } = await import('../../src/cli-commands.js');
  const { MAX_ACCESS_ENVELOPE_BYTES, MAX_CONTROL_ENVELOPE_BYTES } = await import('../../src/thin-transport.js');
  const { MAX_PAIRING_REQUEST_BODY_BYTES, MAX_PAIRING_SCOPE_BLOB_BYTES, MAX_PAIRING_SCOPE_BLOB_CHARS } = await import('../../src/pairing-scope-blob.js');
  assert.deepEqual({ ...PAIRING_BYTE_LIMITS }, {
    max_pairing_scope_blob_bytes: MAX_PAIRING_SCOPE_BLOB_BYTES,
    max_pairing_scope_blob_base64url_chars: MAX_PAIRING_SCOPE_BLOB_CHARS,
    max_pairing_request_body_bytes: MAX_PAIRING_REQUEST_BODY_BYTES,
    max_control_envelope_bytes: MAX_CONTROL_ENVELOPE_BYTES,
    max_access_envelope_bytes: MAX_ACCESS_ENVELOPE_BYTES,
  });
});

test('send help tells agents to wait on held actions and not to resend a declined one', async () => {
  let output = '';
  await main(['help', 'send'], { stdout: { write: text => { output += text; } } });
  assert.ok(output.includes('On awaiting_user for a command (write, delete or action), access request or diagnostics request, ask the owner to answer on Home and wait for the final result without resending.'));
  assert.ok(output.includes('After a declined action, do not resend until the owner asks again.'));
});
