import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { after, before, describe, test } from 'node:test';
import { createRuntime } from '../../src/runtime.js';
import { createThinPoller } from '../../src/thin-poller.js';
import { createGenericSender } from '../../src/send.js';
import { copyPrivateHome, runCli, tempHome } from '../support/helpers.js';
import { createFakePhone } from '../support/fake-phone.js';
import { startRelayDouble } from '../support/relay-double.js';
import { waitForSend } from '../support/send-receipt.js';
import { startLegacyPairing } from '../support/legacy-pairing.js';
import { delivery, setup, identity, keys, now, self } from '../support/thin-transport.js';
import { createThinInbound } from '../../src/thin-inbound.js';
import { cipherEntries as legacyCipherEntries, readHomeState as readLegacyHome, updateHomeState as updateLegacyHome } from '../fixtures/agent-0.4.1/home-state.js';
import { maintainResponseWaits as maintainLegacyWaits, RESPONSE_WAIT_MS } from '../fixtures/agent-0.4.1/response-waits.js';
import { saveConfig } from '../../src/config.js';
import { saveSecrets } from '../../src/secrets.js';
import { createCipherFiles, updateHomeState } from '../../src/home-state.js';
import { b64uDecode, formatTimestamp } from '../../src/encoding.js';
import { runHomeAction } from '../../src/home-action-results.js';
import { HOME_INVITED_HINT, homeInviteAfterHint } from '../../src/error-guidance.js';
import { uuidv7 } from '../../src/ids.js';

const findPhone = { command_id: 'ring', version: 1, op: 'action', type: 'find_phone' };
const notification = { command_id: 'notice', version: 1, op: 'action', type: 'notification', title: 'Ready' };
const batch = (...commands) => ({ v: 1, type: 'commands', commands });
function sendActions(home, inner, { mcp, validate, ...options } = {}) {
  const args = mcp ? ['mcp'] : ['send', '--type', 'commands', '--json', '-', ...(validate ? ['--validate'] : [])];
  const input = mcp ? { jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'syncky_send', arguments: { type: 'commands', inner, ...(validate && { validate }) } } } : inner;
  return runCli(['--home', home, ...args], { env: {}, ...options, stdin: Readable.from([JSON.stringify(input) + '\n']) });
}

function actionHome(t) {
  const fixture = setup(t), { home } = fixture;
  saveConfig(home, { relay_url: 'https://relay.example', name: 'Test' });
  saveSecrets(home, { private_key: keys.agent.sk, public_key: keys.agent.pk,
    token: `sk_${identity.hub_id}_${'T'.repeat(40)}`, webhook_secret: `whsec_${'W'.repeat(43)}` });
  updateHomeState(home, state => { Object.assign(state.members[keys.dev1.member_id], { actions: ['find_phone'], actions_seq: 1 }); });
  return fixture;
}

test('find phone with a message is refused before sealing', async t => {
  const { home } = actionHome(t), inner = batch({ ...findPhone, message: 'Extra text' });
  const fetch = () => assert.fail('invalid action reached Relay');
  for (const mcp of [false, true]) {
    const result = await sendActions(home, inner, { mcp, fetch });
    const refusal = mcp ? JSON.parse(result.stdout).result.structuredContent : JSON.parse(result.stderr);
    assert.equal(refusal[mcp ? 'code' : 'error'], 'schema_invalid');
    assert.equal(refusal.detail, 'unexpected_field');
  }
  const sealMessage = () => assert.fail('invalid action reached the sealer');
  const send = createGenericSender({ home, transport: { sealMessage } });
  await assert.rejects(send({ type: 'commands', innerText: JSON.stringify(inner) }), { code: 'schema_invalid' });
});

test('validate rejects a mixed action batch', async t => {
  const { home } = actionHome(t), fetch = () => assert.fail('mixed action batch reached Relay');
  for (const inner of [batch(notification, findPhone), batch(notification, { command_id: 'water', version: 1, op: 'write', type: 'dietary_water' })]) {
    for (const validate of [true, false]) for (const mcp of [false, true]) {
      const result = await sendActions(home, inner, { mcp, validate, fetch });
      const refusal = mcp ? JSON.parse(result.stdout).result.structuredContent : JSON.parse(result.stderr);
      assert.equal(refusal[mcp ? 'code' : 'error'], 'schema_invalid');
      assert.equal(refusal.detail, 'action_mixed');
    }
  }
  for (const mcp of [false, true]) {
    const result = await sendActions(home, batch(notification), { mcp, validate: true, fetch });
    assert.deepEqual(mcp ? JSON.parse(result.stdout).result.structuredContent : JSON.parse(result.stdout), { valid: true });
  }
});

test('an action batch carries its feature label', async t => {
  const { home, transport } = actionHome(t);
  const open = envelope => transport.receive({ envelope, hubId: identity.hub_id,
    self: { memberId: keys.dev1.member_id, privateKey: b64uDecode(keys.dev1.sk) }, senderKeyOf: () => b64uDecode(keys.agent.pk) });
  for (const command of [notification, findPhone]) {
    let envelope;
    const inner = batch(command, { ...command, command_id: 'item-2' });
    const result = await sendActions(home, inner, { fetch: (_url, { body }) => {
      envelope = JSON.parse(body);
      return Response.json({ seq: 1 }, { status: 201 });
    } });
    assert.equal(JSON.parse(result.stdout).state, 'sent');
    assert.equal(envelope.feature, command.type);
    assert.equal(envelope.wake, command === findPhone ? 'urgent' : undefined);
    assert.deepEqual(Object.keys(envelope).slice(2, command === findPhone ? 6 : 5),
      command === findPhone ? ['kind', 'feature', 'wake', 'from'] : ['kind', 'feature', 'from']);
    assert.deepEqual((await open(envelope)).inner, inner);
    const tampered = { ...envelope };
    delete tampered.feature;
    delete tampered.wake;
    await assert.rejects(open(tampered), { code: 'hpke_open_failed' });
  }
});

test('a relay 403 feature_off reaches the CLI and the MCP tool', async t => {
  const { home } = actionHome(t);
  for (const [status, error] of [[403, 'feature_off'], [404, 'unknown_agent']]) for (const mcp of [false, true]) {
    const posts = [];
    const result = await sendActions(home, batch(notification), { mcp, fetch: (url, { method, body }) => {
      assert.equal(new URL(url).pathname, '/v1/messages');
      assert.equal(method, 'POST');
      posts.push(JSON.parse(body).feature);
      return Response.json({ error }, { status });
    } });
    assert.equal(result.code, 0);
    const receipt = mcp ? JSON.parse(result.stdout).result.structuredContent : JSON.parse(result.stdout);
    assert.deepEqual(posts, ['notification']);
    assert.equal(receipt.state, 'failed');
    assert.equal(receipt.relay_status, status);
    assert.equal(receipt.relay_code, error);
  }

  await t.test('a before-start refusal preserves the opening time in the send and later result', async t => {
    const { home } = actionHome(t);
    const notBefore = formatTimestamp(now().getTime() + 60_000);
    for (const not_before of [notBefore, 'invalid', undefined]) {
      const args = ['--home', home, 'home'];
      const send = await runCli([...args, 'add', 'today', '--json'], {
        now, fetch: () => Response.json({ error: 'feature_off', details: { not_before } }, { status: 403 }),
      });
      assert.equal(send.code, 0);
      const result = JSON.parse(send.stdout);
      assert.equal(result.state, 'refused');
      assert.equal(result.detail, 'feature_off');
      assert.equal(result.not_before, not_before === notBefore ? notBefore : undefined);
      assert.equal(result.receipt.not_before, result.not_before);
      assert.equal(result.hint === undefined, not_before === notBefore);
      const lookedUp = await runCli([...args, 'result', result.command_id], { now });
      assert.equal(lookedUp.code, 0);
      const fields = JSON.parse(lookedUp.stdout.slice(lookedUp.stdout.indexOf('{')));
      assert.equal(fields.not_before, result.not_before);
    }
  });

  await t.test('a refused Home request with a relay invitation tells the agent to wait, not resend', async t => {
    const inviteAfter = formatTimestamp(now().getTime() + 86_400_000);
    const plain = (await (async () => {
      const { home } = actionHome(t);
      const send = await runCli(['--home', home, 'home', 'add', 'today', '--json'], {
        now, fetch: () => Response.json({ error: 'feature_off', details: { feature: 'home' } }, { status: 403 }),
      });
      return JSON.parse(send.stdout);
    })()).hint;
    for (const details of [{ invited: true, invite_after: inviteAfter }, { invite_after: inviteAfter }, {}]) {
      const { home } = actionHome(t);
      const args = ['--home', home, 'home'];
      let posts = 0;
      const send = await runCli([...args, 'add', 'today', '--json'], {
        now, fetch: () => { posts++; return Response.json({ error: 'feature_off', details: { feature: 'home', ...details } }, { status: 403 }); },
      });
      assert.equal(send.code, 0);
      const result = JSON.parse(send.stdout);
      assert.equal(posts, 1, 'a refused Home request must not be resent');
      assert.equal(result.state, 'refused');
      assert.equal(result.invited, details.invited);
      assert.equal(result.invite_after, details.invite_after);
      const expected = details.invited ? HOME_INVITED_HINT : details.invite_after ? homeInviteAfterHint(inviteAfter) : plain;
      assert.equal(result.hint, expected);
      const lookedUp = await runCli([...args, 'result', result.command_id], { now });
      const fields = JSON.parse(lookedUp.stdout.slice(lookedUp.stdout.indexOf('{')));
      assert.equal(fields.hint, expected);
      assert.equal(fields.invite_after, details.invite_after);
    }
  });
});

test('the previous receiver can open a home after the current CLI queues and completes actions', async t => {
  await t.test('the previous receiver can read a queued Arrange Home send', async t => {
    const { home } = actionHome(t);
    const send = await runCli(['--home', home, 'home', 'add', 'today'], {
      now, fetch: () => Response.json({ error: 'rate_limited' }, { status: 429 }),
    });
    assert.equal(send.code, 0);
    assert.equal(legacyCipherEntries(home, 'outbox')[0].state, 'pending');
  });

  await t.test('the previous receiver can read a completed Card send with clipping', async t => {
    const { home, transport } = actionHome(t);
    const args = ['--home', home, 'card'];
    const send = await runCli([...args, 'remove', 'daily', '--revision', '1', '--json'], {
      now, fetch: () => Response.json({ seq: 1 }, { status: 201 }),
    });
    assert.equal(send.code, 0);
    const { command_id } = JSON.parse(send.stdout);
    const card = { clipped: [{ path: 'summary', reason: 'text' }] };
    const inbound = createThinInbound({ home, transport, self, now });
    await inbound.receive(await delivery(transport, 2, {
      v: 1, type: 'sync', acks: [{ command_id, version: 1, status: 'applied', card }],
    }));
    assert.equal(readLegacyHome(home).identity.hub_id, identity.hub_id);
    const later = now().getTime() + RESPONSE_WAIT_MS + 1;
    updateLegacyHome(home, state => maintainLegacyWaits(state, later));
    const result = await runCli([...args, 'result', command_id, '--json'], { now: () => new Date(later) });
    assert.equal(JSON.parse(result.stdout).state, 'clipped');
  });
});

test('Arrange Home reports pending with retry information until the relay accepts the send', async t => {
  const { home } = actionHome(t);
  const send = await runCli(['--home', home, 'home', 'add', 'today', '--json'], {
    now, fetch: () => Response.json({ error: 'rate_limited' }, { status: 429, headers: { 'Retry-After': '45' } }),
  });
  assert.equal(send.code, 0);
  const result = JSON.parse(send.stdout);
  assert.equal(result.state, 'pending');
  assert.equal(result.receipt.retry_after_until, now().getTime() + 45_000);
});

test('Card result reports relay acceptance after the receipt is pruned', async t => {
  const { home } = actionHome(t), clock = receiptClock();
  const runtime = createRuntime({ home, env: {}, now: clock.now, timers: clock.timers,
    fetch: () => Response.json({ seq: 1 }, { status: 201 }) });
  const send = await runCli(['--home', home, 'card', 'remove', 'daily', '--revision', '1', '--json'], {
    now: clock.now, timers: clock.timers, fetch: () => Response.json({ seq: 1 }, { status: 201 }),
  });
  assert.equal(send.code, 0);
  const { command_id, receipt } = JSON.parse(send.stdout);
  clock.advance(1000);
  const queue = createCipherFiles(home, 'outbox');
  for (let seq = 2; seq <= 101; seq++) {
    queue.put({ msg_id: uuidv7({ now: clock.nowMs }), body: '{"kind":"control"}', kind: 'control', state: 'sent', seq });
  }
  await runtime.outbox.flush();
  assert.ok(runtime.outbox.receipts().every(item => item.msg_id !== receipt.msg_id));
  for (const kind of ['card', 'home']) {
    const result = await runCli(['--home', home, kind, 'result', command_id, '--json'], { now: clock.now });
    assert.equal(JSON.parse(result.stdout).state, kind === 'card' ? 'sent' : 'unknown');
  }
});

for (const duringPoll of [true, false]) {
  test(`Card wait keeps send warnings when the acknowledgement arrives ${duringPoll ? 'during the poll' : 'at the deadline'}`, async t => {
    const { home, transport } = actionHome(t), clock = receiptClock();
    const runtime = createRuntime({ home, env: {}, now: clock.now, timers: clock.timers,
      fetch: () => Response.json({ seq: 1 }, { status: 201 }) });
    const send = runtime.send;
    let commandId;
    runtime.send = async input => {
      commandId = input.inner.commands[0].command_id;
      return send(input);
    };
    const acknowledge = async () => {
      const inbound = createThinInbound({ home, transport, self, now: clock.now });
      await inbound.receive(await delivery(transport, 2, {
        v: 1, type: 'sync', acks: [{ command_id: commandId, version: 1, status: 'applied' }],
      }, { createdAt: clock.now().toISOString(), msgId: uuidv7({ now: clock.nowMs }) }));
    };
    runtime.poller.once = async () => { if (duringPoll) await acknowledge(); };
    const sleep = async ms => {
      assert.ok(!duringPoll);
      clock.advance(ms);
      await acknowledge();
    };
    const card = { schema: 1, id: 'daily', revision: 1, generated_at: clock.now().toISOString(), title: 'Daily', summary: '',
      tint: 'magenta', compact: [{ t: 'text', text: 'Ready' }] };
    const result = await runHomeAction(runtime, 'card', { body: { card } }, { wait: '1' }, { now: clock.now, sleep });
    assert.equal(result.state, 'ok');
    assert.equal(result.warnings.length, 1);
  });
}

function receiptClock() {
  let at = Date.parse('2026-01-01T00:00:00Z'), scheduled = 0;
  const pending = new Map();
  const advance = ms => {
    at += ms;
    for (const [id, timer] of pending) if (timer.at <= at) { pending.delete(id); timer.callback(); }
  };
  return {
    now: () => new Date(at), nowMs: () => at, advance, sleep: async ms => advance(ms),
    get pending() { return pending.size; },
    get scheduled() { return scheduled; },
    timers: {
      setTimeout(callback, ms) { const id = ++scheduled; pending.set(id, { callback, at: at + ms }); return id; },
      clearTimeout: id => pending.delete(id),
    },
  };
}

describe('pending send receipts', () => {
  let prepared, relay, phone, pairedHub, relayNow;
  const cli = async (clock, home, args, input = '') => {
    const scheduled = clock.scheduled;
    const result = await runCli(['--home', home, ...args], {
      env: {}, stdin: Readable.from([input]), now: clock.now, sleep: clock.sleep, timers: clock.timers,
    });
    assert.equal(result.code, 0);
    assert.ok(clock.scheduled > scheduled, 'CLI requests use the injected timers');
    assert.equal(clock.pending, 0);
    return JSON.parse(result.stdout);
  };
  before(async () => {
    const clock = receiptClock();
    relayNow = clock.nowMs;
    prepared = tempHome();
    relay = await startRelayDouble({ invite: 'delayed-send', now: () => relayNow() });
    await cli(clock, prepared.home, ['init', '--name', 'Delayed send', '--relay', relay.url, '--invite', 'delayed-send']);
    const pairing = await startLegacyPairing(prepared.home, { v1: true, now: clock.now });
    phone = createFakePhone({ relayUrl: relay.url });
    await phone.pair(pairing.uri);
    await cli(clock, prepared.home, ['wait', '--json']);
    await cli(clock, prepared.home, ['confirm', phone.memberId, phone.fingerprint()]);
    pairedHub = structuredClone(relay.state.hub());
  });
  after(async () => { await relay?.stop(); prepared?.cleanup(); });

  for (const mcp of [false, true]) test(`${mcp ? 'MCP' : 'CLI'} pending receipt waits for delayed receiver delivery of the same ciphertext`, async t => {
    const clock = receiptClock();
    relayNow = clock.nowMs;
    relay.state.hubs.set(pairedHub.hubId, structuredClone(pairedHub));
    relay.state.requests.length = 0;
    phone.controlReceived.length = 0;
    phone.openFailures.length = 0;
    const tmp = tempHome();
    copyPrivateHome(prepared.home, tmp.home);
    let receiver, delivery, queuedDelivery, posting;
    t.after(async () => {
      delivery?.release(); queuedDelivery?.release();
      await posting; await receiver?.stop(); tmp.cleanup(); assert.equal(clock.pending, 0);
    });
    const runtime = createRuntime({ home: tmp.home, env: {}, now: clock.now, sleep: clock.sleep, timers: clock.timers,
      createPoller: options => createThinPoller({ ...options, sleep: () => new Promise(() => {}) }) });
    relay.failNext('postMessage', 429, { 'Retry-After': '17' });
    const inner = { type: 'future_echo', private: 'DELAYED_SEND_CANARY' };
    const result = mcp
      ? await cli(clock, tmp.home, ['mcp'], JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'syncky_send', arguments: { type: inner.type, inner, to: phone.memberId } } }) + '\n')
      : await cli(clock, tmp.home, ['send', '--type', inner.type, '--to', phone.memberId, '--json', '-'], JSON.stringify(inner));
    if (mcp) assert.equal(result.result.isError, false);
    const receipt = mcp ? result.result.structuredContent : result;
    assert.equal(receipt.state, 'pending');
    assert.equal(receipt.retry_after_until, clock.nowMs() + 17000);
    await runtime.outbox.flush();
    assert.equal(relay.state.requests.filter(row => row.route === 'postMessage' && JSON.parse(row.body).msg_id === receipt.msg_id).length, 1);
    clock.advance(17000);
    delivery = relay.gateNext('postMessage');
    receiver = runtime.poller.start();
    await delivery.entered;
    let pendingReads = 0;
    const delivered = await waitForSend(receipt, () => {
      const status = runtime.status();
      if (status.sends.find(row => row.msg_id === receipt.msg_id)?.state === 'pending') pendingReads++;
      return status;
    }, { now: clock.nowMs, sleep: async () => { assert.equal(pendingReads, 1); delivery.release(); await runtime.outbox.flush(); } });
    assert.ok(pendingReads > 0, 'wait observes pending while relay delivery is delayed');
    assert.equal(delivered.msg_id, receipt.msg_id);
    assert.equal(delivered.state, 'sent');
    await phone.fetchCommands();
    assert.ok(phone.controlReceived.some(row => row.msg_id === receipt.msg_id), 'phone authenticated the waited-for message');
    const posts = relay.state.requests.filter(row => row.route === 'postMessage' && JSON.parse(row.body).msg_id === receipt.msg_id);
    assert.equal(posts.length, 2);
    assert.equal(posts[0].body, posts[1].body);
    await receiver.stop();

    const queued = await createGenericSender({ home: tmp.home, transport: runtime.transport, self: runtime.self, now: clock.now })({ type: inner.type, innerText: JSON.stringify(inner), to: phone.memberId });
    queuedDelivery = relay.gateNext('postMessage');
    let firstRead = true, queuedSleeps = 0;
    posting = runtime.outbox.flush();
    await queuedDelivery.entered;
    await waitForSend(queued, () => {
      const status = runtime.status();
      if (firstRead) {
        assert.equal(status.sends.find(row => row.msg_id === queued.msg_id).state, 'pending');
        firstRead = false;
      }
      return status;
    }, { now: clock.nowMs, sleep: async () => { assert.equal(queuedSleeps++, 0); queuedDelivery.release(); await posting; } });
    await posting;
  });
});

test('send receipt waits for its message and reports timeout or terminal failure without private data', async () => {
  const receipt = { msg_id: 'target', state: 'pending' };
  const clock = receiptClock(), options = { now: clock.nowMs, sleep: clock.sleep };
  let reads = 0;
  const sent = await waitForSend(receipt, () => ({ sends: [
    { msg_id: 'unrelated', state: 'sent' }, { msg_id: 'target', state: ++reads === 3 ? 'sent' : 'pending' },
  ] }), options);
  assert.equal(sent.msg_id, 'target'); assert.equal(reads, 3);
  const at = clock.nowMs();
  await assert.rejects(waitForSend(receipt, () => ({ sends: [{ ...receipt, private: 'PRIVATE' }] }), { ...options, timeoutMs: 0 }),
    { message: 'timed out waiting for queued message to reach sent in status.sends' });
  assert.equal(clock.nowMs(), at + 10);
  await assert.rejects(waitForSend(receipt, () => ({ sends: [{ ...receipt, state: 'failed', code: 'PRIVATE' }] }), options),
    { message: 'queued send failed before relay delivery' });
  await assert.rejects(waitForSend({ ...receipt, state: 'failed', code: 'PRIVATE' }, () => { throw Error(); }, options),
    { message: 'send did not queue a message' });
});
