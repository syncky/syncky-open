import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { b64uDecode, formatTimestamp } from '../../src/encoding.js';
import { readHomeState, updateHomeState } from '../../src/home-state.js';
import { createInbox } from '../../src/inbox.js';
import { createOutbox } from '../../src/outbox.js';
import { activateResponseWaits, completeResponseWaits, maintainResponseWaits, RESPONSE_WAIT_MS, responseCorrelations, responseWaitKey } from '../../src/response-waits.js';
import { localStatus } from '../../src/runtime.js';
import { createGenericSender, createLocalValidator } from '../../src/send.js';
import { createThinInbound } from '../../src/thin-inbound.js';
import { delivery, identity, keys, now, self, setup } from '../support/thin-transport.js';

const start = now().getTime();
const request = { v: 1, type: 'access_request', request_ref: 'a'.repeat(32), read: ['steps'], write: [],
  created_at: now().toISOString(), expires_at: formatTimestamp(start + 3600000) };
const interim = { v: 1, type: 'request_status', request: request.type, request_ref: request.request_ref,
  status: 'awaiting_user', expires_at: request.expires_at };
const reply = { v: 1, type: 'access_reply', request_ref: request.request_ref, outcome: 'resolved', decided_at: '2026-11-05T12:00:02Z',
  read: [{ type: 'steps', outcome: 'allowed' }], write: [] };
const member = { member_id: keys.dev1.member_id, public_key: keys.dev1.pk };
const entry = (correlations, at = start) => ({ state: 'sent', sent_at: new Date(at).toISOString(), response_waits: correlations });
const access = responseCorrelations(request, member, start)[0];
const accessKey = responseWaitKey(access);
const status = (home, at) => localStatus(home, { status: () => ({}) }, at).transport.response_waits.find(w => w.kind === 'access');

async function legacyAgent(version, home) {
  const root = new URL(`../fixtures/agent-${version}/`, import.meta.url);
  const [state, waits, { createThinTransport }] = await Promise.all(['home-state.js', 'response-waits.js', 'thin-transport.js'].map(file => import(new URL(file, root))));
  const transport = createThinTransport({ tablePath: new URL('messages.json', root) });
  const inbox = createInbox(home);
  const commandSchema = JSON.parse(readFileSync(new URL('inner-commands.schema.json', root), 'utf8'));
  return {
    state, waits, transport, validate: createLocalValidator([commandSchema]),
    async receive(message, at) {
      const { inner } = await transport.receive({ envelope: message, hubId: identity.hub_id, self, senderKeyOf: () => b64uDecode(member.public_key) });
      const record = { seq: message.seq, from: message.from, kind: message.kind, type: inner.type, inner, received_at: new Date(at).toISOString() };
      inbox.append(record);
      state.updateHomeState(home, saved => waits.completeResponseWaits(saved, member.member_id, member.public_key, inner, at, record));
    },
  };
}

for (const version of ['0.3.3', '0.3.5']) {
  test(`${version} keeps an unknown interim in history, sends a command from a downgraded home and completes both waits`, async t => {
    const { home, transport } = setup(t);
    const old = await legacyAgent(version, home);
    updateHomeState(home, s => activateResponseWaits(s, [entry([access])], start));
    const message = await delivery(transport, 1, interim);
    await old.receive(message, start + 1000);
    assert.deepEqual(createInbox(home).readPage({ type: 'request_status' }).records.map(r => r.inner), [interim]);
    assert.equal(old.state.readHomeState(home).transport.response_waits[accessKey].state, 'sent');

    updateHomeState(home, s => completeResponseWaits(s, member.member_id, member.public_key, interim, start + 1000));
    assert.equal(status(home, start + 1000).state, 'awaiting_user');
    const before = old.state.readHomeState(home).transport;
    assert.equal(before.response_waits[accessKey].state, 'sent');
    assert.equal(before.response_waits[accessKey].expires_at, access.expires_at);

    const command = { v: 1, type: 'commands', commands: [{ command_id: 'another', version: 1, op: 'delete', type: 'dietary_water' }] };
    old.validate(command);
    const envelope = await old.transport.sealMessage({ hubId: identity.hub_id, from: self.memberId, senderPrivateKey: self.privateKey,
      recipients: [{ memberId: member.member_id, publicKey: b64uDecode(member.public_key) }], innerText: JSON.stringify(command) });
    assert.equal(envelope.kind, 'data');
    const correlations = old.waits.responseCorrelations(command, member, start + 1500);
    old.state.updateHomeState(home, s => old.waits.activateResponseWaits(s, [entry(correlations, start + 1500)], start + 1500));
    await old.receive(await delivery(transport, 2, { v: 1, type: 'sync', acks: [{ command_id: 'another', version: 1, status: 'applied' }] }), start + 2000);
    const commandWait = old.state.readHomeState(home).transport.response_waits[responseWaitKey(correlations[0])];
    assert.equal(commandWait.completed_at, start + 2000);
    await old.receive(await delivery(transport, 3, reply), start + 3000);
    assert.equal(old.state.readHomeState(home).transport.response_waits[accessKey].completed_at, start + 3000);
    assert.deepEqual(status(home, start + 3000), {
      kind: 'access', member_id: member.member_id, state: 'sent', opened_at: start,
      expires_at: access.expires_at, completed_at: start + 3000,
    });
    updateHomeState(home, () => {});
    assert.equal(old.state.readHomeState(home).transport.request_wait_extensions, undefined);
  });

  test(`${version} keeps a final five minutes after the request deadline only in history`, async t => {
    const { home, transport } = setup(t);
    const old = await legacyAgent(version, home);
    const retained = { ...access, large_access: true };
    const at = access.expires_at + 300000;
    old.state.updateHomeState(home, s => old.waits.activateResponseWaits(s, [entry([retained])], start));
    await old.receive(await delivery(transport, 1, interim), start + 1000);
    await old.receive(await delivery(transport, 2, reply), at);
    assert.equal(old.state.readHomeState(home).transport.response_waits[accessKey].completed_at, undefined);
    assert.equal(status(home, at).state, 'no_reply');
    assert.deepEqual(createInbox(home).readPage({ type: 'access_reply' }).records.map(r => r.inner), [reply]);
  });
}

test('the current agent keeps the wait across restart and completes a final five minutes after the original deadline', async t => {
  const { home, transport } = setup(t);
  let at = start + 1000;
  const receive = message => createThinInbound({ home, transport, self, now: () => new Date(at) }).receive(message);
  updateHomeState(home, s => activateResponseWaits(s, [entry([access])], start));
  await receive(await delivery(transport, 1, interim));
  assert.equal(status(home, at).state, 'awaiting_user');
  at = access.expires_at + 300000;
  updateHomeState(home, s => maintainResponseWaits(s, at));
  assert.equal(readHomeState(home).transport.response_waits[accessKey].state, 'awaiting_user');
  await receive(await delivery(transport, 2, reply));
  assert.equal(status(home, at).completed_at, at);
  assert.equal(status(home, at).state, 'sent');
  assert.deepEqual(createInbox(home).readPage({ type: 'access_reply' }).records.map(r => r.inner), [reply]);
});

test('a stale request extension cannot restore a missing row or attach to a different request', async t => {
  const { home } = setup(t);
  const old = await legacyAgent('0.3.5', home);
  const hold = () => updateHomeState(home, s => {
    activateResponseWaits(s, [entry([access])], start);
    completeResponseWaits(s, member.member_id, member.public_key, interim, start + 1000);
  });
  hold();
  for (const [field, value] of [['kind', 'diagnostics'], ['member_id', keys.dev2.member_id], ['public_key', keys.dev2.pk], ['request_ref', 'b'.repeat(32)]]) {
    old.state.updateHomeState(home, s => { s.transport.request_wait_extensions[accessKey][field] = value; });
    assert.equal(status(home, start + 1000).state, 'sent');
    hold();
  }
  old.state.updateHomeState(home, s => { delete s.transport.response_waits[accessKey]; });
  assert.equal(status(home, start + 1000), undefined);
});

test('older agents read a home with an action hold', async t => {
  const minute = 60_000, hour = 60 * minute, receivedAt = start + 1000;
  const alarmDeadline = start + 72 * hour;
  const alarm = { command_id: 'alarm', version: 1, op: 'action', type: 'alarm', label: 'Timer', at: alarmDeadline / 1000 };
  const sync = ack => ({ v: 1, type: 'sync', acks: [ack] });
  const applied = { command_id: alarm.command_id, version: 1, status: 'applied' };
  const hold = (commandId, deadline) => sync({ command_id: commandId, version: 1, status: 'awaiting_user', held_until: formatTimestamp(deadline) });
  const sendAction = async (t, command = alarm) => {
    const { home, transport } = setup(t);
    let at = start;
    const clock = () => new Date(at);
    const sender = createGenericSender({ home, transport, self, now: clock });
    const outbox = createOutbox({ home, now: clock, relay: { postMessage: async () => ({ seq: 1 }) } });
    await sender({ type: 'commands', innerText: JSON.stringify({ v: 1, type: 'commands', commands: [command] }) });
    await outbox.flush();
    assert.equal(outbox.receipts()[0].state, 'sent');
    return {
      home, key: responseWaitKey({ ...member, kind: 'command', command_id: command.command_id, version: command.version }),
      message: (seq, inner) => delivery(transport, seq, inner),
      async receive(seq, inner, receivedAt) {
        at = receivedAt;
        const inbound = createThinInbound({ home, transport, self, now: clock });
        assert.equal((await inbound.receive(await delivery(transport, seq, inner))).status, 'stored');
      },
      async flush(flushedAt) {
        at = flushedAt;
        await outbox.flush();
      },
      wait: at => localStatus(home, { status: () => ({}) }, at).transport.response_waits.find(w => w.command_id === command.command_id),
    };
  };

  for (const version of ['0.3.5', '0.4.1']) {
    await t.test(`${version} can record a final in a home written with an action hold`, async t => {
      const { home, key, message, receive, wait } = await sendAction(t);
      await receive(2, hold(alarm.command_id, alarmDeadline), receivedAt);
      const old = await legacyAgent(version, home);
      const legacy = old.state.readHomeState(home).transport.response_waits[key];
      assert.equal(legacy.state, 'awaiting_user');
      assert.equal(legacy.expires_at, receivedAt + 24 * hour + 10 * minute);
      const finalAt = receivedAt + 1000;
      await old.receive(await message(3, sync(applied)), finalAt);
      assert.equal(wait(finalAt).completed_at, finalAt);
      assert.deepEqual(wait(finalAt).outcome, { status: 'applied' });
    });
  }

  await t.test('1.0 restores an alarm wait that 0.4.1 pruned at hour 25', async t => {
    const { home, key, receive, wait } = await sendAction(t);
    await receive(2, hold(alarm.command_id, alarmDeadline), receivedAt);
    const old = await legacyAgent('0.4.1', home), after25Hours = start + 25 * hour;
    old.state.updateHomeState(home, s => old.waits.maintainResponseWaits(s, after25Hours));
    assert.equal(old.state.readHomeState(home).transport.response_waits[key], undefined);
    assert.equal(wait(after25Hours).state, 'awaiting_user');
    assert.equal(wait(after25Hours).expires_at, alarmDeadline + 10 * minute);
    const finalAt = after25Hours + 1000;
    await receive(3, sync(applied), finalAt);
    assert.equal(wait(finalAt).completed_at, finalAt);
    assert.deepEqual(wait(finalAt).outcome, { status: 'applied' });
  });

  await t.test('0.3.3 stores the interim and keeps its 15-minute wait', async t => {
    const { home, key, message } = await sendAction(t);
    const old = await legacyAgent('0.3.3', home), interim = hold(alarm.command_id, alarmDeadline);
    await old.receive(await message(2, interim), receivedAt);
    assert.deepEqual(createInbox(home).readPage({ type: 'sync' }).records.map(r => r.inner), [interim]);
    const saved = old.state.readHomeState(home);
    assert.equal(saved.transport.response_waits[key].state, 'sent');
    assert.equal(saved.transport.response_waits[key].expires_at, start + RESPONSE_WAIT_MS);
    assert.equal(old.waits.hasResponseWait(saved, start + RESPONSE_WAIT_MS), false);
  });

  await t.test('a fresh status process shows the location deadline and its short wait', async t => {
    const location = { command_id: 'location', version: 1, op: 'action', type: 'location_request' };
    const { home, receive } = await sendAction(t, location);
    const heldUntil = start + 15 * minute;
    await receive(2, hold(location.command_id, heldUntil), receivedAt);
    const moduleUrl = new URL('../../src/runtime.js', import.meta.url).href;
    const result = execFileSync(process.execPath, ['--input-type=module', '--eval', `
      import { localStatus } from ${JSON.stringify(moduleUrl)};
      const [home, at] = process.argv.slice(1);
      process.stdout.write(JSON.stringify(localStatus(home, { status: () => ({}) }, Number(at)).transport.response_waits));
    `, home, String(receivedAt)], { encoding: 'utf8' });
    const [wait] = JSON.parse(result);
    assert.equal(wait.state, 'awaiting_user');
    assert.equal(wait.held_until, heldUntil);
    assert.equal(wait.expires_at, heldUntil + 10 * minute);
  });

  for (const finalReceived of [true, false]) {
    await t.test(`a wait removed by 0.3.3 ${finalReceived ? 'after its final' : 'without a final'} stays closed after outbox recovery`, async t => {
      const { home, key, message, receive, flush, wait } = await sendAction(t);
      await receive(2, hold(alarm.command_id, alarmDeadline), receivedAt);
      const old = await legacyAgent('0.3.3', home);
      if (finalReceived) {
        const finalAt = receivedAt + 1000;
        await old.receive(await message(3, sync(applied)), finalAt);
        assert.equal(old.state.readHomeState(home).transport.response_waits[key].completed_at, finalAt);
      }
      const after15Minutes = start + 16 * minute;
      old.state.updateHomeState(home, s => old.waits.maintainResponseWaits(s, after15Minutes));
      assert.equal(wait(after15Minutes), undefined);
      await flush(after15Minutes);
      assert.equal(wait(after15Minutes), undefined);
      if (!finalReceived) {
        await receive(3, sync(applied), after15Minutes + 1000);
        assert.equal(wait(after15Minutes + 1000), undefined);
      }
      assert.deepEqual(createInbox(home).readPage({ type: 'sync' }).records.map(r => r.inner.acks[0]).at(-1), applied);
    });
  }

  await t.test('a final recorded by 0.3.3 stays completed when 1.0 prunes the visible row', async t => {
    const { home, message, receive, flush, wait } = await sendAction(t);
    await receive(2, hold(alarm.command_id, alarmDeadline), receivedAt);
    const old = await legacyAgent('0.3.3', home), finalAt = receivedAt + 1000;
    await old.receive(await message(3, sync(applied)), finalAt);
    assert.equal(wait(finalAt).completed_at, finalAt);
    const after15Minutes = start + 16 * minute;
    await flush(after15Minutes);
    assert.equal(wait(after15Minutes), undefined);
  });
});
