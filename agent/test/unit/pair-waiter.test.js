import { MAX_CONTROL_ENVELOPE_BYTES } from '../../src/thin-transport.js';
import { startLegacyPairing } from '../support/legacy-pairing.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { commandNames, generalHelp } from '../../src/cli.js';
import { createPairingService, readPairingFile } from '../../src/pairing.js';
import { saveConfig } from '../../src/config.js';
import { createRuntime } from '../../src/runtime.js';
import { createThinPoller } from '../../src/thin-poller.js';
import { createHomeState, readHomeState, updateHomeState } from '../../src/home-state.js';
import { acquireHomeLock } from '../../src/protected-files.js';
import { maintainResponseWaits } from '../../src/response-waits.js';
import { fixture as localHome, identity, keys } from '../support/thin-home.js';
import { createFakePhone, sevenDaysOfStepsAndHeartRate } from '../support/fake-phone.js';
import { startRelayDouble } from '../support/relay-double.js';
import { runCli, tempHome, waitFor } from '../support/helpers.js';
import { b64uDecode } from '../../src/encoding.js';
import { PAIRING_ACCESS_NOTICE, PAIRING_REPLY_MS } from '../../src/pairing-access.js';
import { pairingWaitHome } from '../support/relay-socket.js';
import { saveSecrets } from '../../src/secrets.js';
import { pairProof, publicPairCode } from '../../src/pair-code.js';

const sourceCli = fileURLToPath(new URL('../../bin/syncky-agent.js', import.meta.url));
const expectedWaiterEntry = process.env.SYNCKY_AGENT_BUNDLE_FIXTURE ? fs.realpathSync(process.env.SYNCKY_AGENT_BIN) : sourceCli;

async function startFakeWaiter(t) {
  const f = pairingWaitHome(t);
  await startLegacyPairing(f.home, { now: f.now, fetch: () => Response.json(f.pending) });
  return f;
}

test('a detached waiter falls back immediately on replacement and releases the connection at receiver handoff', async t => {
  const { home, now, clock, pending, sockets, WebSocket } = await startFakeWaiter(t);
  const checks = [], sleeps = [], start = clock.now();
  let receiver;
  const result = await runCli(['--home', home, 'pair-waiter', pending.pairing_id], {
    now, WebSocket, timers: clock.timers,
    fetch: async url => {
      assert.equal(new URL(url).pathname, `/v1/pairings/${pending.pairing_id}`);
      checks.push(clock.now() - start);
      if (checks.length === 1) sockets[0].open();
      return Response.json({ status: 'pending' });
    },
    sleep: async ms => {
      assert.ok(sleeps.length < 2);
      sleeps.push(ms);
      if (sleeps.length === 1) {
        clock.advance(400); sockets[0].peerClose(4409);
      } else {
        receiver = acquireHomeLock(home, 'receiver');
        clock.advance(ms);
      }
    },
  }).finally(() => receiver?.release());
  assert.match(result.stderr, /pair_waiter_finished/);
  assert.deepEqual(sleeps, [30_000, 2000]);
  assert.deepEqual(checks, [0, 0, 400]);
  assert.equal(sockets.length, 1);
  assert.equal(sockets[0].closes, 1);
  assert.equal(clock.pending.size, 0);
});

test('a rejected handshake leaves HTTP authoritative and a stale waiter cannot reconnect after Retry-After', async t => {
  const { home, now, clock, pending, sockets, WebSocket } = await startFakeWaiter(t);
  const sleeps = [];
  let checks = 0;
  const result = await runCli(['--home', home, 'pair-waiter', pending.pairing_id], {
    now, WebSocket, timers: clock.timers,
    fetch: async url => {
      assert.equal(new URL(url).pathname, `/v1/pairings/${pending.pairing_id}`);
      checks++;
      sockets[0].error();
      return Response.json({ error: 'rate_limited' }, { status: 429, headers: { 'Retry-After': '120' } });
    },
    sleep: async ms => {
      assert.equal(sleeps.length, 0);
      sleeps.push(ms);
      clock.advance(ms - 1);
      assert.equal(sockets.length, 1);
      updateHomeState(home, s => { s.pairings[pending.pairing_id].status = 'expired'; });
      clock.advance(1);
      assert.equal(sockets.length, 1);
    },
  });
  assert.match(result.stderr, /pair_waiter_finished/);
  assert.deepEqual(sleeps, [120_000]);
  assert.equal(checks, 1);
  assert.ok(!readHomeState(home).transport.hub_revoked);
  assert.equal(sockets[0].closes, 1);
  assert.equal(clock.pending.size, 0);
});

test('a joined phone lets one subscription hint skip the local poll floor in the waiter', async t => {
  const { home, now, clock, pending, sockets, WebSocket } = await startFakeWaiter(t);
  updateHomeState(home, s => { s.transport.last_poll_at = s.transport.poll_attempt_at = clock.now(); });
  const polls = [], sleeps = [];
  let receiver;
  const result = await runCli(['--home', home, 'pair-waiter', pending.pairing_id], {
    now, WebSocket, timers: clock.timers, random: () => 0.5, env: { SYNCKY_HEARTBEAT: 'off' },
    fetch: async (url, { method }) => {
      const path = new URL(url).pathname;
      if (path === `/v1/pairings/${pending.pairing_id}`) return Response.json({ status: 'completed', member_id: keys.dev1.member_id, public_key: keys.dev1.pk, completed_at: now().toISOString() });
      if (path === '/v1/members') return Response.json({ members: [{ member_id: keys.dev1.member_id, role: 'device', public_key: keys.dev1.pk }] });
      if (path === '/v1/hub/state') return Response.json({ state: 'active' });
      assert.equal(`${method} ${path}`, 'GET /v1/messages');
      polls.push(clock.now());
      return Response.json({ messages: [] });
    },
    sleep: async ms => {
      sleeps.push(ms);
      if (sleeps.length === 1) { clock.advance(100); sockets[0].open(); }
      else if (sleeps.length === 3) receiver = acquireHomeLock(home, 'receiver');
    },
  }).finally(() => receiver?.release());
  assert.match(result.stderr, /pair_waiter_finished/);
  assert.equal(readHomeState(home).members[keys.dev1.member_id].state, 'joined');
  assert.deepEqual(polls, [clock.now()]);
  assert.deepEqual(sleeps, [2000, 30000, 30000]);
  assert.equal(sockets.length, 1);
  assert.equal(clock.pending.size, 0);
});

for (const action of ['collect data', 'collect data after a transport drop', 'finish on first_sync_done', 'finish when the phone backgrounds', 'yield to receive', 'stop at the window cap']) {
  test(`after confirmation the socket waiter can ${action}`, async t => {
    const { home, now, clock, pending, sockets, WebSocket } = await startFakeWaiter(t);
    const runtime = createRuntime({ home, now, env: {} });
    const collectionEnd = clock.now() + 30 * 60_000;
    const joinedAt = new Date(clock.now() - 16 * 60_000).toISOString();
    const device = { member_id: keys.dev1.member_id, role: 'device', public_key: keys.dev1.pk,
      pairing_id: pending.pairing_id, joined_at: joinedAt };
    const seal = async (seq, inner) => ({ seq, ...await runtime.transport.sealMessage({
      hubId: identity.hub_id, from: device.member_id, senderPrivateKey: b64uDecode(keys.dev1.sk),
      recipients: [{ memberId: keys.agent.member_id, publicKey: b64uDecode(keys.agent.pk) }],
      innerText: JSON.stringify(inner),
    }) });
    const proof = await seal(1, { v: 1, type: 'pair_proof', proof: pairProof(readPairingFile(home).pair_secret, keys.agent.pk, keys.dev1.pk) });
    const [sample] = sevenDaysOfStepsAndHeartRate({ now: now(), days: 1 });
    const data = await seal(4, { v: 1, type: 'sync', device: { name: 'Test Phone' }, samples: [sample], deleted: [], acks: [], more: false });
    const messages = [proof], acks = [];
    let posted = 1, receiver, sleeps = 0;
    const result = await runCli(['--home', home, 'pair-waiter', pending.pairing_id], {
      now, WebSocket, timers: clock.timers, env: { SYNCKY_HEARTBEAT: 'off' },
      fetch: async (url, { method, body }) => {
        const { pathname, searchParams } = new URL(url);
        if (pathname === `/v1/pairings/${pending.pairing_id}`) {
          sockets[0].open();
          sockets[0].message('first_sync');
          return Response.json({ status: 'completed', member_id: device.member_id, public_key: device.public_key, completed_at: joinedAt });
        }
        if (pathname === '/v1/members') return Response.json({ members: [device] });
        if (pathname === '/v1/hub/state') return Response.json({ state: 'active' });
        if (pathname === '/v1/messages' && method === 'GET') {
          const page = messages.filter(message => message.seq > Number(searchParams.get('after') ?? acks.at(-1) ?? 0));
          return Response.json({ messages: page, ...(page.length && { next_after: page.at(-1).seq }) });
        }
        if (pathname === '/v1/messages') return Response.json({ seq: ++posted }, { status: 201 });
        assert.equal(pathname, '/v1/acks');
        const { up_to_seq } = JSON.parse(body);
        acks.push(up_to_seq);
        return Response.json({ acked_up_to: up_to_seq });
      },
      sleep: async ms => {
        if (action === 'collect data after a transport drop' && sleeps > 0) {
          clock.advance(acks.includes(4) ? collectionEnd - clock.now() : ms);
          return;
        }
        assert.equal(runtime.outbox.receipts().find(entry => entry.type === 'confirmed')?.state, 'sent');
        assert.equal(sockets[0].closes, 0);
        if (++sleeps === 1 && action === 'collect data') {
          messages.push(data);
          sockets[0].message('changed');
        } else if (action === 'collect data after a transport drop') {
          sockets[0].peerClose(1006);
          messages.push(data);
        } else if (action === 'finish when the phone backgrounds') {
          sockets[0].peerClose(4403);
        } else if (action === 'yield to receive') {
          receiver = acquireHomeLock(home, 'receiver');
        } else if (action === 'stop at the window cap') {
          for (let elapsed = 0; elapsed < 30 * 60_000; elapsed += 30_000) {
            clock.advance(30_000);
            sockets[0].message('pong');
          }
        } else {
          sockets[0].peerClose(4403, 'first_sync_done');
        }
      },
    }).finally(() => receiver?.release());
    assert.equal(result.code, 0);
    assert.match(result.stderr, /pair_waiter_collecting/);
    const finished = result.stderr.trim().split('\n').map(JSON.parse).find(entry => entry.event === 'pair_waiter_finished');
    const reason = { 'yield to receive': 'receiver', 'stop at the window cap': 'window_cap', 'finish when the phone backgrounds': 'polling',
      'collect data after a transport drop': 'window_cap' }[action] ?? 'first_sync_done';
    assert.equal(finished?.reason, reason);
    if (reason === 'window_cap') {
      const confirmed = Date.parse(readHomeState(home).members[device.member_id].confirmed_at);
      assert.equal(clock.now() - confirmed, 30 * 60_000);
    }
    assert.equal(sockets.length, 1);
    assert.equal(sockets[0].closes, 1);
    assert.equal(clock.pending.size, 0);
    if (action.startsWith('collect data')) {
      assert.ok(runtime.inbox({}).records.some(record => record.type === 'sync' && record.inner.samples?.[0]?.uuid === sample.uuid));
      assert.deepEqual(acks, [1, 4]);
    } else {
      assert.deepEqual(acks, [1]);
    }
  });
}

test('a short pairing Retry-After inside the client retry holds the reconnect until it passes', async t => {
  const { home, now, clock, pending, sockets, WebSocket } = await startFakeWaiter(t);
  const sleeps = [], checks = [];
  const result = await runCli(['--home', home, 'pair-waiter', pending.pairing_id], {
    now, WebSocket, timers: clock.timers, random: () => 0.5,
    fetch: async url => {
      assert.equal(new URL(url).pathname, `/v1/pairings/${pending.pairing_id}`);
      checks.push(clock.now());
      if (checks.length > 1) return Response.json({ status: 'expired' });
      sockets[0].error();
      return Response.json({ error: 'rate_limited' }, { status: 429, headers: { 'Retry-After': '5' } });
    },
    sleep: async ms => {
      sleeps.push(ms);
      clock.advance(ms - 1);
      assert.equal(sockets.length, 1);
      clock.advance(1);
      assert.equal(sockets.length, 2);
    },
  });
  assert.match(result.stderr, /pair_waiter_stopped/);
  assert.deepEqual(sleeps, [5000]);
  assert.deepEqual(checks, [checks[0], checks[0] + 5000]);
  assert.ok(!readHomeState(home).transport.hub_revoked);
  assert.ok(sockets.every(link => link.closes === 1));
  assert.equal(clock.pending.size, 0);
});

test('waiter startup retries state renames before its first current pairing snapshot', async t => {
  const f = await fixture(t), started = await f.legacy();
  let armed = false, writing = false, writes = 0;
  const openSync = fs.openSync;
  t.mock.method(fs, 'openSync', (...args) => {
    const fd = openSync(...args);
    if (armed && !writing && writes < 3 && args[0] === join(f.home, 'state.json')) {
      writing = true;
      try { updateHomeState(f.home, s => { s.transport.heartbeat_day = `receiver-${++writes}`; }); }
      finally { writing = false; }
    }
    return fd;
  });
  const result = await runCli(['--home', f.home, 'pair-waiter', started.pairing_id], {
    now: f.now, createPoller: options => { armed = true; return createThinPoller(options); },
    sleep: async () => { updateHomeState(f.home, s => { s.pairings[started.pairing_id].status = 'expired'; }); },
  });
  assert.equal(result.code, 0, result.stderr.trim());
  assert.match(result.stderr, /pair_waiter_started/); assert.match(result.stderr, /pair_waiter_finished/);
  assert.equal(writes, 3);
});

for (const stage of ['access maintenance', 'join', 'expiry']) test(`waiter startup retries a live state lock during ${stage}`, async t => {
  const f = await fixture(t), started = await f.legacy({ read: ['steps'] });
  updateHomeState(f.home, s => {
    const row = s.pairings[started.pairing_id];
    if (stage === 'join') {
      s.members[keys.dev1.member_id] = { member_id: keys.dev1.member_id, public_key: keys.dev1.pk,
        role: 'device', state: 'joined', pairing_id: started.pairing_id };
      Object.assign(row, { status: 'completed', member_id: keys.dev1.member_id, public_key: keys.dev1.pk });
      Object.assign(row.access, { joined_at: f.now().toISOString(), deadline_at: new Date(f.now().getTime() + 900000).toISOString() });
    } else {
      row.status = 'expired';
      if (stage === 'expiry') row.access.state = 'cancelled';
    }
    maintainResponseWaits(s, f.now().getTime());
  });
  let lock, timer, receiver, stderr = '', released = false;
  const result = await runCli(['--home', f.home, 'pair-waiter', started.pairing_id], {
    now: f.now, createPoller: options => {
      lock = acquireHomeLock(f.home, 'state');
      timer = setTimeout(() => { lock.release(); released = true; }, 30);
      return createThinPoller(options);
    },
    stderr: { write(line) {
      stderr += line;
      if (JSON.parse(line).event === 'pair_waiter_started') receiver = acquireHomeLock(f.home, 'receiver');
    } },
    sleep: async ms => f.advance(ms),
  }).finally(() => { clearTimeout(timer); lock?.release(); receiver?.release(); });
  assert.equal(result.code, 0, stderr.trim()); assert.equal(released, true);
  assert.equal(readPairingFile(f.home), null);
  const state = readHomeState(f.home), row = state.pairings[started.pairing_id];
  if (stage === 'join') {
    assert.equal(row.status, 'completed'); assert.equal(row.access.state, 'awaiting');
    assert.ok(state.members[keys.dev1.member_id].pair_proof);
  } else { assert.equal(row.status, 'expired'); assert.equal(row.access.state, 'cancelled'); }
});

for (const command of ['pair', 'wait']) test(`scoped foreground ${command} returns confirmed with an awaiting notice at its timeout`, { timeout: 10000 }, async t => {
  const f = await fixture(t), phone = createFakePhone({ relayUrl: f.relay.url });
  await f.legacy({ read: ['steps'] });
  const at = f.now().getTime();
  let picked = false, sleeps = 0;
  const result = await runCli(['--home', f.home, command, '--timeout', '10',
    ...(command === 'pair' ? ['--show-qr', '--wait', '--json'] : [])], {
    now: f.now, sleep: async ms => {
      assert.ok(++sleeps <= 6, 'foreground wait must be bounded');
      f.advance(ms);
      if (!picked) {
        picked = true;
        await phone.pair(readPairingFile(f.home).uri); await phone.sendPairProof();
      }
    },
  });
  assert.equal(result.code, 0);
  const completed = JSON.parse(result.stdout.trim().split('\n').at(-1));
  assert.equal(completed.status, 'completed'); assert.equal(completed.member.state, 'confirmed');
  assert.equal(completed.member.pairing_access.state, 'awaiting');
  assert.equal(completed.member.pairing_access.notice, PAIRING_ACCESS_NOTICE);
  assert.match(completed.member.pairing_access.follow_up, /renewed explicit owner approval and phone availability/);
  assert.match(completed.member.pairing_access.follow_up, /finite positive TTL <= 24 hours/);
  assert.ok(Date.parse(completed.member.pairing_access.deadline_at) > f.now().getTime());
  assert.equal(f.now().getTime(), at + 10000);
  assert.doesNotMatch(JSON.stringify(completed) + result.stderr, /"request_ref":|syncky:\/\/|https:\/\//);
  await phone.fetchCommands(); assert.ok(!phone.controlReceived.some(r => r.type === 'access_request'));
  assert.ok(phone.controlReceived.some(r => r.type === 'confirmed'));
});

test('scoped waiter continues after proof until the held reply resolves without requesting access', async t => {
  const f = await fixture(t), started = await f.legacy({ read: ['steps'], write: ['body_mass'] });
  const scope = readPairingFile(f.home).requested_scope, phone = createFakePhone({ relayUrl: f.relay.url });
  await phone.pair(started.uri); await phone.sendPairProof();
  let replied = false;
  const result = await runCli(['--home', f.home, 'pair-waiter', started.pairing_id], {
    now: f.now, sleep: async ms => {
      f.advance(ms);
      if (!replied && readHomeState(f.home).members[phone.memberId]?.state === 'confirmed') {
        replied = true;
        await phone.postEnvelope(await f.runtime.transport.sealMessage({ hubId: phone.hubId, from: phone.memberId,
          senderPrivateKey: phone.keys.privateKey, recipients: [{ memberId: phone.agentMemberId, publicKey: b64uDecode(phone.agentPublicKey) }],
          innerText: JSON.stringify({ v: 1, type: 'access_reply', request_ref: scope.request_ref, decided_at: f.now().toISOString(),
            outcome: 'resolved', read: [{ type: 'steps', outcome: 'declined' }], write: [{ type: 'body_mass', outcome: 'needs_health_settings' }] }) }));
      }
    },
  });
  assert.equal(result.code, 0); assert.equal(replied, true);
  assert.equal(readHomeState(f.home).pairings[started.pairing_id].access.state, 'resolved');
  await phone.fetchCommands(); assert.ok(!phone.controlReceived.some(r => r.type === 'access_request'));
  assert.doesNotMatch(result.stdout + result.stderr, new RegExp(scope.request_ref));
});

test('scoped waiter reconciles a timely join first observed after link expiry and restart', async t => {
  const f = await fixture(t), started = await f.legacy({ read: ['steps'] });
  const scope = readPairingFile(f.home).requested_scope, phone = createFakePhone({ relayUrl: f.relay.url });
  await phone.pair(started.uri);
  await phone.postEnvelope(await f.runtime.transport.sealMessage({ hubId: phone.hubId, from: phone.memberId,
    senderPrivateKey: phone.keys.privateKey, recipients: [{ memberId: phone.agentMemberId, publicKey: b64uDecode(phone.agentPublicKey) }],
    innerText: JSON.stringify({ v: 1, type: 'access_reply', request_ref: scope.request_ref, decided_at: f.now().toISOString(),
      outcome: 'resolved', read: [{ type: 'steps', outcome: 'declined' }], write: [] }) }));
  await phone.sendPairProof();
  f.advance(Date.parse(started.expires_at) + 5000 - f.now().getTime());
  const result = await runCli(['--home', f.home, 'pair-waiter', started.pairing_id], { now: f.now, sleep: async ms => f.advance(ms) });
  assert.equal(result.code, 0); assert.match(result.stderr, /pair_waiter_finished/);
  const row = readHomeState(f.home).pairings[started.pairing_id];
  assert.equal(row.status, 'completed'); assert.equal(row.access.state, 'resolved');
  assert.equal(readHomeState(f.home).members[phone.memberId].state, 'confirmed');
  assert.equal(readPairingFile(f.home), null);
});

test('missing access reply leaves a durable notice at the post-confirmation deadline across waiter restarts', async t => {
  const f = await fixture(t), started = await f.legacy({ read: ['steps'] });
  const phone = createFakePhone({ relayUrl: f.relay.url }); await phone.pair(started.uri); await phone.sendPairProof();
  await f.pairing.refreshPairing(started.pairing_id); await f.runtime.poller.once(); await f.runtime.outbox.flush();
  const access = readHomeState(f.home).pairings[started.pairing_id].access;
  f.advance(Date.parse(started.expires_at) + 61000 - f.now().getTime());
  const result = await runCli(['--home', f.home, 'pair-waiter', started.pairing_id], { now: f.now, sleep: async ms => f.advance(ms) });
  assert.equal(result.code, 0); assert.equal(f.now().getTime(), Date.parse(access.deadline_at));
  assert.match(result.stderr, /pair_waiter_finished/);
  assert.doesNotMatch(result.stderr, /pair_waiter_stopped/);
  const member = f.runtime.status().members.find(m => m.member_id === phone.memberId);
  assert.equal(member.pairing_access.state, 'no_reply'); assert.equal(member.scope, null);
  assert.equal(member.pairing_access.notice, PAIRING_ACCESS_NOTICE);
  assert.doesNotMatch(member.pairing_access.notice, /older app|exactly 24/);
  await phone.fetchCommands(); assert.deepEqual(phone.controlReceived.map(r => r.type), ['confirmed', 'agent_info']);
});

for (const detached of [false, true]) test(`verified proof without a reply keeps the ${detached ? 'detached' : 'foreground'} pairing confirmed`, async t => {
  const home = localHome(t), baseUrl = 'https://relay.example', pairingId = `p_${'A'.repeat(22)}`;
  createHomeState(home, identity);
  saveConfig(home, { relay_url: baseUrl, name: 'Agent' });
  saveSecrets(home, { private_key: keys.agent.sk, public_key: keys.agent.pk,
    token: `sk_${identity.hub_id}_${'T'.repeat(40)}`, webhook_secret: `whsec_${'W'.repeat(43)}` });
  let at = Date.now(), seq = 0, proof, acked = 0;
  const now = () => new Date(at), device = { member_id: keys.dev1.member_id, role: 'device', public_key: keys.dev1.pk,
    pairing_id: pairingId, joined_at: now().toISOString() };
  const sent = [];
  const fetch = async (url, options) => {
    const { pathname, searchParams } = new URL(url);
    if (pathname === '/v1/pairings') return Response.json({ pairing_id: pairingId, pairing_token: `pt_${'T'.repeat(43)}`,
      expires_at: new Date(at + 600000).toISOString(), pairing_scope_stored: true }, { status: 201 });
    if (pathname.startsWith('/v1/pairings/')) return Response.json({ status: 'completed', member_id: device.member_id,
      public_key: device.public_key, completed_at: device.joined_at });
    if (pathname === '/v1/members') return Response.json({ members: [device] });
    if (pathname === '/v1/messages' && options.method === 'GET') {
      return Response.json(Number(searchParams.get('after') ?? acked) < proof.seq ? { messages: [proof], next_after: proof.seq } : { messages: [] });
    }
    if (pathname === '/v1/messages') {
      const { inner } = await runtime.transport.receive({ envelope: JSON.parse(options.body), hubId: identity.hub_id,
        self: { memberId: device.member_id, privateKey: b64uDecode(keys.dev1.sk) }, senderKeyOf: () => b64uDecode(keys.agent.pk) });
      sent.push(inner.type);
      return Response.json({ seq: ++seq }, { status: 201 });
    }
    if (pathname === '/v1/hub/state') return Response.json({ state: 'active' });
    if (pathname === '/v1/acks') acked = JSON.parse(options.body).up_to_seq;
    return Response.json({});
  };
  const runtime = createRuntime({ home, fetch, now, env: {} });
  await startLegacyPairing(home, { runtime, now, read: ['steps'] });
  proof = { seq: 1, ...await runtime.transport.sealMessage({ hubId: identity.hub_id, from: device.member_id,
    senderPrivateKey: b64uDecode(keys.dev1.sk), recipients: [{ memberId: keys.agent.member_id, publicKey: b64uDecode(keys.agent.pk) }],
    innerText: JSON.stringify({ v: 1, type: 'pair_proof', proof: pairProof(readPairingFile(home).pair_secret, keys.agent.pk, keys.dev1.pk) }) }) };
  const result = await runCli(['--home', home, ...(detached ? ['pair-waiter', pairingId] : ['wait', '--timeout', '10'])], {
    now, fetch, sleep: async ms => { at += ms; },
  });
  assert.equal(result.code, 0);
  assert.deepEqual(sent, ['confirmed', 'agent_info']);
  const member = runtime.status().members.find(m => m.member_id === device.member_id);
  assert.equal(member.state, 'confirmed'); assert.equal(member.scope, null);
  assert.equal(member.pairing_access.notice, PAIRING_ACCESS_NOTICE);
  if (detached) {
    assert.match(result.stderr, /pair_waiter_finished/);
    assert.doesNotMatch(result.stderr, /pair_waiter_stopped/);
    assert.equal(member.pairing_access.state, 'no_reply');
    assert.equal(at, Date.parse(member.pairing_access.deadline_at));
  } else {
    assert.equal(JSON.parse(result.stdout).member.pairing_access.state, 'awaiting');
  }
});

test('scoped waiter hands off to a continuous receiver without losing the expected reply', async t => {
  const f = await fixture(t), started = await f.legacy({ read: ['steps'] });
  const phone = createFakePhone({ relayUrl: f.relay.url }); await phone.pair(started.uri); await phone.sendPairProof();
  let receiver, sleeps = 0;
  try {
    const result = await runCli(['--home', f.home, 'pair-waiter', started.pairing_id], { now: f.now, sleep: async ms => {
      if (++sleeps > 1) throw Error('waiter did not yield');
      f.advance(ms); receiver = acquireHomeLock(f.home, 'receiver');
    } });
    assert.equal(result.code, 0); assert.equal(sleeps, 1);
    assert.equal(readHomeState(f.home).pairings[started.pairing_id].access.state, 'awaiting');
    assert.equal(readHomeState(f.home).members[phone.memberId].state, 'confirmed');
  } finally { receiver?.release(); }
});

async function fixture(t, { sharedClock = false, pairLinks = false } = {}) {
  let at;
  const tmp = tempHome(), relay = await startRelayDouble({ invite: 'waiter-fixture', pairLinks, ...(sharedClock && { now: () => at ?? Date.now() }) });
  t.after(async () => { await relay.stop(); tmp.cleanup(); });
  assert.equal((await runCli(['--home', tmp.home, 'init', '--name', 'Lab', '--relay', relay.url], { env: { SYNCKY_INVITE: 'waiter-fixture' } })).code, 0);
  at = Date.now();
  const now = () => new Date(at), runtime = createRuntime({ home: tmp.home, env: {}, now });
  const pairing = createPairingService({ home: tmp.home, relay: runtime.relay, publicKey: readHomeState(tmp.home).identity.public_key, agentName: 'Lab', now });
  return { ...tmp, relay, pairing, runtime, now, legacy: args => startLegacyPairing(tmp.home, { ...args, runtime, now }), advance: ms => { at += ms; } };
}

test('the detached waiter confirms a pick after short-link issuance', async t => {
  const f = await fixture(t, { pairLinks: true }), origin = 'https://relay.syncky.app';
  saveConfig(f.home, { relay_url: origin, name: 'Lab' });
  const forward = (url, opts) => {
    const target = new URL(url);
    assert.equal(target.origin, origin);
    return fetch(f.relay.url + target.pathname + target.search, opts);
  };
  let waiterArgs;
  const parent = await runCli(['--home', f.home, 'pair', '--json'], { fetch: forward, now: f.now,
    spawn: (_node, args) => { waiterArgs = args.slice(1); return { once() {}, unref() {} }; } });
  assert.equal(parent.code, 0);
  const started = JSON.parse(parent.stdout);
  assert.equal(started.link_form, 'short');
  assert.deepEqual(waiterArgs.slice(-2), ['pair-waiter', started.pairing_id]);
  assert.ok(readPairingFile(f.home).short_uri === started.uri);

  const tampered = createFakePhone({ relayUrl: f.relay.url, fetch: async (url, opts) => {
    assert.equal(opts.method, 'GET');
    const record = await (await fetch(url, opts)).json();
    return Response.json({ ...record, agent_name: 'Different name' });
  } });
  await assert.rejects(tampered.pair(started.uri), { code: 'pairing_link_mismatch' });
  const phone = createFakePhone({ relayUrl: f.relay.url });
  await phone.pair(started.uri);
  await phone.sendPairPick(started.code.split(' ').at(-1));

  const result = await runCli(waiterArgs, { now: f.now, fetch: forward, sleep: async () => assert.fail('pick was not confirmed') });
  assert.equal(result.code, 0);
  assert.match(result.stderr, /pair_waiter_finished/);
  assert.equal(readHomeState(f.home).members[phone.memberId].confirmation_method, 'pick');
  await phone.fetchCommands();
  assert.equal(phone.controlReceived.filter(r => r.type === 'confirmed').length, 1);
  assert.equal(f.relay.state.requests.filter(r => r.route === 'createPairLink').length, 1);
  assert.equal(f.relay.state.requests.filter(r => r.route === 'getPairLink').length, 2);
  assert.equal(f.relay.state.requests.filter(r => r.route === 'pair').length, 1);
});

test('the detached waiter confirms a v3 pick made after the link expiry but inside the 15 minutes', async t => {
  const f = await fixture(t, { sharedClock: true }), phone = createFakePhone({ relayUrl: f.relay.url });
  let waiterArgs;
  const parent = await runCli(['--home', f.home, 'pair', '--json'], {
    now: f.now, spawn: (_node, args) => {
      waiterArgs = args.slice(1);
      return { once() {}, unref() {} };
    },
  });
  assert.equal(parent.code, 0);
  const started = JSON.parse(parent.stdout);
  assert.deepEqual(waiterArgs.slice(-2), ['pair-waiter', started.pairing_id]);
  assert.equal(started.version, 3);
  await phone.pair(started.uri);
  f.advance(Date.parse(started.expires_at) + 90_000 - f.now().getTime());
  await phone.sendPairPick(started.code.split(' ').at(-1));
  const waiter = await runCli(waiterArgs, { now: f.now, sleep: async () => assert.fail('late pick was not confirmed') });
  assert.equal(waiter.code, 0);
  assert.match(waiter.stderr, /pair_waiter_finished/);
  await phone.fetchCommands();
  assert.equal(phone.controlReceived.filter(r => r.type === 'confirmed').length, 1);
  assert.equal(readHomeState(f.home).members[phone.memberId].confirmation_method, 'pick');
});

test('wait after the v3 pick deadline sends a confirmation left pending by an earlier run', async t => {
  const f = await fixture(t, { sharedClock: true });
  const started = await f.pairing.startPairing(), phone = createFakePhone({ relayUrl: f.relay.url });
  await phone.pair(started.uri);
  await f.pairing.refreshPairing(started.pairing_id);
  const { body, seq } = await phone.sendPairPick(started.code.split(' ').at(-1));
  assert.equal((await f.runtime.inbound.receive({ ...JSON.parse(body), seq })).status, 'stored');
  assert.equal(f.runtime.outbox.receipts().find(e => e.type === 'confirmed')?.state, 'pending');
  f.advance(Date.parse(started.expires_at) + PAIRING_REPLY_MS + 1 - f.now().getTime());

  const result = await runCli(['--home', f.home, 'wait'], { now: f.now });
  assert.equal(result.code, 0);
  assert.equal(JSON.parse(result.stdout).member.state, 'confirmed');
  await phone.fetchCommands();
  assert.equal(phone.controlReceived.filter(r => r.type === 'confirmed').length, 1);
});

async function joinedWithWrongPick(f) {
  const started = await f.pairing.startPairing(), phone = createFakePhone({ relayUrl: f.relay.url });
  await phone.pair(started.uri);
  await f.pairing.refreshPairing(started.pairing_id);
  const { identity } = readHomeState(f.home), answer = started.code.split(' ').at(-1);
  const wrong = publicPairCode(identity.hub_id, started.pairing_id, identity.public_key).choices.find(c => c !== answer);
  await phone.sendPairPick(wrong);
  return { started, phone };
}

test('after a wrong pick the phone is removed from the relay, a failed removal is retried on the next cycle, and wait reports pair_pick_wrong', async t => {
  const f = await fixture(t), { started, phone } = await joinedWithWrongPick(f);
  f.relay.failNext('revokeMember', 429, { 'Retry-After': '3' });
  f.relay.failNext('revokeMember', 503);
  const attempts = [];
  const waited = await runCli(['--home', f.home, 'wait', '--timeout', '360'], {
    now: f.now, env: { SYNCKY_POLL_INTERVAL_S: '300' },
    sleep: async ms => {
      assert.equal(readHomeState(f.home).members[phone.memberId].pick_failed, true);
      f.advance(ms);
    },
    fetch: (url, options) => {
      if (options.method === 'DELETE' && new URL(url).pathname === `/v1/members/${phone.memberId}`) attempts.push(f.now().getTime());
      return fetch(url, options);
    },
  });
  assert.equal(waited.code, 4);
  assert.equal(waited.stdout, '');
  assert.equal(JSON.parse(waited.stderr.trim().split('\n').at(-1)).error, 'pair_pick_wrong');
  assert.equal(attempts.length, 3);
  assert.ok(attempts[1] - attempts[0] >= 3000);
  assert.ok(attempts[2] > attempts[1]);
  await assert.rejects(phone.fetchCommands(), { code: 'invalid_token' });
  const state = readHomeState(f.home);
  assert.equal(state.pairings[started.pairing_id].pick_result, 'wrong');
  assert.equal(f.runtime.status().members.find(m => m.member_id === phone.memberId).pick_failed, true);
});

test('wait started after the receiver finished the removal still reports pair_pick_wrong', async t => {
  const f = await fixture(t), { started, phone } = await joinedWithWrongPick(f);
  await f.runtime.poller.once();
  await assert.rejects(phone.fetchCommands(), { code: 'invalid_token' });
  f.advance(Date.parse(started.expires_at) + 16 * 60_000 - f.now().getTime());
  let calls = 0;
  const result = await runCli(['--home', f.home, 'wait'], {
    now: f.now, fetch: () => { calls++; throw Error('completed removal contacted the relay'); },
  });
  assert.equal(result.code, 4);
  assert.equal(result.stdout, '');
  assert.equal(JSON.parse(result.stderr.trim()).error, 'pair_pick_wrong');
  assert.equal(calls, 0);
});

test('wait after the pick deadline retries a failed removal and reports the wrong pick', async t => {
  const f = await fixture(t), { started, phone } = await joinedWithWrongPick(f);
  f.relay.failNext('revokeMember', 503);
  await assert.rejects(f.runtime.poller.once(), { status: 503 });
  assert.equal(readHomeState(f.home).members[phone.memberId].pick_failed, true);
  f.advance(Date.parse(started.expires_at) + 16 * 60_000 - f.now().getTime());

  let attempts = 0;
  const wait = () => runCli(['--home', f.home, 'wait'], {
    now: f.now,
    fetch: (url, options) => {
      if (options.method === 'DELETE' && new URL(url).pathname === `/v1/members/${phone.memberId}`) attempts++;
      return fetch(url, options);
    },
  });
  f.relay.failNext('revokeMember', 503);
  const pending = await wait();
  assert.equal(pending.code, 4);
  const pendingError = JSON.parse(pending.stderr.trim().split('\n').at(-1));
  assert.equal(pendingError.error, 'pair_pick_wrong');
  assert.equal(pendingError.detail, 'removal_pending');
  assert.equal(attempts, 1);

  const removed = await wait();
  assert.equal(removed.code, 4);
  const removedError = JSON.parse(removed.stderr.trim().split('\n').at(-1));
  assert.equal(removedError.error, 'pair_pick_wrong');
  assert.equal(removedError.detail, undefined);
  assert.equal(attempts, 2);
  await assert.rejects(phone.fetchCommands(), { code: 'invalid_token' });
});

for (const json of [false, true]) test(`public pair spawns one detached waiter after ${json ? 'JSON' : 'terminal'} output`, async t => {
  const home = localHome(t), calls = [], env = { SYNCKY_LOG_LEVEL: 'debug' };
  createHomeState(home, identity);
  saveConfig(home, { relay_url: 'https://relay.example', name: 'Lab' });
  saveSecrets(home, { private_key: keys.agent.sk, public_key: keys.agent.pk,
    token: `sk_${identity.hub_id}_${'T'.repeat(40)}`, webhook_secret: `whsec_${'W'.repeat(43)}` });
  const result = await runCli(['--home', relative(process.cwd(), home), 'pair', '--no-qr-png', ...(json ? ['--json'] : [])], {
    env, fetch: async (url, { method }) => {
      assert.equal(url, 'https://relay.example/v1/pairings');
      assert.equal(method, 'POST');
      return Response.json({ pairing_id: `p_${'A'.repeat(22)}`, public_join: true,
        expires_at: new Date(Date.now() + 600000).toISOString() }, { status: 201 });
    }, spawn: (command, args, options) => {
      assert.ok(readPairingFile(home));
      assert.equal(options.stdio[0], 'ignore'); assert.equal(options.stdio[1], 'ignore');
      fs.writeSync(options.stdio[2], 'fixture metadata\n');
      const child = new EventEmitter(); child.unref = () => { calls.push('unref'); };
      calls.push({ command, args, options }); return child;
    },
  });
  assert.equal(result.code, 0); assert.equal(calls.length, 2); assert.equal(calls[1], 'unref');
  const { command, args, options } = calls[0], doc = readPairingFile(home);
  assert.equal(command, process.execPath);
  assert.notEqual(args[0], process.argv[1]);
  assert.deepEqual(args, [expectedWaiterEntry, '--home', home, 'pair-waiter', doc.pairing_id]);
  assert.equal(options.detached, true); assert.equal(options.windowsHide, true); assert.equal(options.env, env);
  assert.throws(() => fs.fstatSync(options.stdio[2]), { code: 'EBADF' });
  assert.equal(fs.statSync(join(home, 'pair-waiter.log')).mode & 0o777, 0o600);
  assert.ok(result.stdout.includes(doc.uri));
  if (json) {
    const output = JSON.parse(result.stdout);
    assert.deepEqual(Object.keys(output).sort(), ['code', 'expires_at', 'limits', 'link_form', 'pairing_id', 'qr_text', 'uri', 'version']);
    assert.deepEqual(output.limits, { hosted_defaults: { pairing_link_ttl_s: 600, unjoined_hub_ttl_s: 86400, poll_floor_s: 300 },
      pairing_link_deadline: 'expires_at', unjoined_hub_clock: 'registration', max_pairing_scope_blob_bytes: 12000,
      max_pairing_scope_blob_base64url_chars: 16000, max_pairing_request_body_bytes: 16384,
      max_control_envelope_bytes: MAX_CONTROL_ENVELOPE_BYTES, max_access_envelope_bytes: 131072 });
  }
  else assert.ok(result.stdout.includes('\n' + doc.uri + '\n') && result.stdout.includes('Pairing code ('));
});

for (const mode of ['show', 'wait', 'receiver']) test(`pair does not spawn a waiter for ${mode}`, async t => {
  const f = await fixture(t), lock = mode === 'receiver' ? acquireHomeLock(f.home, 'receiver') : null;
  let calls = 0, picked = false;
  try {
    if (mode === 'show') await f.legacy({ v1: true });
    const result = await runCli(['--home', f.home, 'pair', '--json', ...(mode === 'show' ? ['--show-qr'] : []), ...(mode === 'wait' ? ['--wait', '--timeout', '10'] : [])], {
      now: f.now, spawn: () => { calls++; throw Error('unexpected spawn'); }, sleep: async ms => {
        f.advance(ms);
        if (!picked) {
          picked = true; const phone = createFakePhone({ relayUrl: f.relay.url });
          const doc = readPairingFile(f.home);
          await phone.pair(doc.uri); await phone.sendPairPick(readHomeState(f.home).pairings[doc.pairing_id].pick_answer);
        }
      },
    });
    assert.equal(result.code, 0); assert.equal(calls, 0);
    assert.equal(fs.existsSync(join(f.home, 'pair-waiter.log')), false);
    if (mode === 'wait') assert.equal(JSON.parse(result.stdout.trim().split('\n').at(-1)).member.state, 'confirmed');
  } finally { lock?.release(); }
});

test('pair forwards relay and URL scheme overrides to the detached waiter', async t => {
  const f = await fixture(t), calls = [];
  const origin = 'https://relay-alpha.syncky.app';
  saveConfig(f.home, { relay_url: origin, name: 'Alpha' });
  const forward = (url, options) => { const target = new URL(url); return fetch(f.relay.url + target.pathname + target.search, options); };
  const result = await runCli(['--home', f.home, '--relay', origin, '--url-scheme', "syncky-alpha", 'pair', '--json'], {
    fetch: forward, env: { SYNCKY_RELAY_URL: 'http://127.0.0.1:1' }, spawn: (command, args) => {
      calls.push(args); const child = new EventEmitter(); child.unref = () => {}; return child;
    },
  });
  assert.equal(result.code, 0); assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], [expectedWaiterEntry, '--home', f.home, '--relay', origin, '--url-scheme', "syncky-alpha", 'pair-waiter', JSON.parse(result.stdout).pairing_id]);
  const phone = createFakePhone({ relayUrl: f.relay.url });
  const started = JSON.parse(result.stdout);
  await phone.pair(started.uri); await phone.sendPairPick(started.code.split(' ').at(-1));
  const waiter = await runCli(calls[0].slice(1), { fetch: forward, env: { SYNCKY_RELAY_URL: 'http://127.0.0.1:1' }, now: f.now, sleep: async ms => f.advance(ms) });
  assert.equal(waiter.code, 0); assert.equal(readHomeState(f.home).members[phone.memberId].state, 'confirmed');
});

for (const asyncFailure of [false, true]) test(`pair preserves success on ${asyncFailure ? 'asynchronous' : 'synchronous'} spawn failure`, async t => {
  const f = await fixture(t);
  const result = await runCli(['--home', f.home, 'pair', '--json'], { spawn: () => {
    const error = Error('private spawn failure');
    if (!asyncFailure) throw error;
    const child = new EventEmitter(); child.unref = () => queueMicrotask(() => child.emit('error', error)); return child;
  } });
  assert.equal(result.code, 0); assert.match(result.stderr, /pair_waiter_spawn_failed/);
  assert.doesNotMatch(result.stderr, /private spawn failure/); assert.equal(JSON.parse(result.stdout).version, 3);
});

test('pair-waiter stays out of public help and requires exactly one pairing id', async () => {
  assert.ok(!commandNames().includes('pair-waiter')); assert.doesNotMatch(generalHelp(), /pair-waiter/);
  for (const args of [['help', 'pair-waiter'], ['pair-waiter'], ['pair-waiter', 'bad'], ['pair-waiter', 'p_' + 'A'.repeat(22), 'extra']]) {
    assert.equal((await runCli(args)).code, 1);
  }
});

test('waiter confirms a later phone pick and exits without a further command', async t => {
  const f = await fixture(t), started = await f.legacy({ qrPng: true }), png = started.qr_png, phone = createFakePhone({ relayUrl: f.relay.url });
  let picked = false;
  const result = await runCli(['--home', f.home, 'pair-waiter', started.pairing_id], {
    now: f.now, sleep: async ms => { f.advance(ms); if (!picked) { picked = true; await phone.pair(started.uri); await phone.sendPairProof(); } },
  });
  assert.equal(result.code, 0); assert.equal(result.stdout, '');
  assert.equal(readHomeState(f.home).members[phone.memberId].state, 'confirmed');
  const polls = f.relay.state.requests.filter(r => r.route === 'getMessages').length;
  assert.equal(polls, 1);
  assert.equal(fs.existsSync(png), false);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.relay.state.requests.filter(r => r.route === 'getMessages').length, polls);
  await phone.fetchCommands(); assert.deepEqual(phone.controlReceived.map(r => r.type), ['confirmed', 'agent_info']);
});

test('re-pair during an older waiter cycle spawns a replacement waiter that confirms the new phone', async t => {
  const f = await fixture(t), started = await f.legacy(), firstPhone = createFakePhone({ relayUrl: f.relay.url });
  await firstPhone.pair(started.uri); await firstPhone.sendPairProof();
  const gate = f.relay.gateNext('getMessages'), calls = [];
  const older = runCli(['--home', f.home, 'pair-waiter', started.pairing_id], { now: f.now, sleep: async ms => f.advance(ms) });
  await gate.entered;
  try {
    const parent = await runCli(['--home', f.home, 'pair', '--json'], { now: f.now, spawn: (command, args) => {
      calls.push(args); const child = new EventEmitter(); child.unref = () => {}; return child;
    } });
    assert.equal(parent.code, 0); assert.equal(calls.length, 1);
    const replacement = JSON.parse(parent.stdout), phone = createFakePhone({ relayUrl: f.relay.url });
    assert.notEqual(replacement.pairing_id, started.pairing_id);
    await phone.pair(replacement.uri); await phone.sendPairPick(replacement.code.split(' ').at(-1));
    let retries = 0;
    const waiter = await runCli(calls[0].slice(1), { now: f.now, sleep: async ms => {
      retries++; gate.release(); assert.equal((await older).code, 0); f.advance(ms);
    } });
    assert.equal(waiter.code, 0); assert.match(waiter.stderr, /pair_waiter_started/);
    assert.match(waiter.stderr, /pair_waiter_finished/); assert.ok(retries > 0);
    assert.equal(readHomeState(f.home).members[phone.memberId].state, 'confirmed');
  } finally { gate.release(); await older; }
});

for (const once of [false, true]) test(`receive${once ? ' --once' : ''} waits for an in-flight waiter cycle and takes over the receiver lease`, async t => {
  const f = await fixture(t), started = await f.legacy(), phone = createFakePhone({ relayUrl: f.relay.url });
  await phone.pair(started.uri); await phone.sendPairProof();
  const gate = f.relay.gateNext('getMessages'), controller = new AbortController();
  const waiter = runCli(['--home', f.home, 'pair-waiter', started.pairing_id], { now: f.now, sleep: async ms => f.advance(ms) });
  await gate.entered;
  let retries = 0;
  try {
    const result = await runCli(['--home', f.home, 'receive', ...(once ? ['--once'] : [])], { now: f.now, signal: controller.signal, sleep: async ms => {
      f.advance(ms);
      if (!retries++) { gate.release(); assert.equal((await waiter).code, 0); }
      else controller.abort();
    } });
    assert.equal(result.code, 0); assert.match(result.stderr, once ? /receive_cycle/ : /receive_ready/); assert.ok(retries >= (once ? 1 : 2));
    assert.equal(readHomeState(f.home).members[phone.memberId].state, 'confirmed');
  } finally { gate.release(); controller.abort(); await waiter; }
});

for (const once of [false, true]) test(`receive${once ? ' --once' : ''} keeps lease acquisition bounded`, async t => {
  const f = await fixture(t), lock = acquireHomeLock(f.home, 'receiver'), sleeps = [];
  try {
    const result = await runCli(['--home', f.home, 'receive', ...(once ? ['--once'] : [])], { sleep: async ms => { sleeps.push(ms); } });
    assert.equal(result.code, 4); assert.match(result.stderr, /home_locked/);
    assert.deepEqual(sleeps, Array(200).fill(100));
  } finally { lock.release(); }
});

for (const bytes of [256 * 1024, 256 * 1024 + 1]) test(`pair caps its existing ${bytes}-byte waiter log before spawning`, async t => {
  const f = await fixture(t), path = join(f.home, 'pair-waiter.log');
  fs.writeFileSync(path, Buffer.alloc(bytes, 120), { mode: 0o600 });
  let spawns = 0;
  const result = await runCli(['--home', f.home, 'pair', '--json'], { spawn: (command, args, options) => {
    spawns++; assert.equal(fs.fstatSync(options.stdio[2]).size, bytes > 256 * 1024 ? 0 : bytes);
    fs.writeSync(options.stdio[2], 'metadata\n');
    const child = new EventEmitter(); child.unref = () => {}; return child;
  } });
  assert.equal(result.code, 0); assert.equal(spawns, 1);
  assert.equal(fs.statSync(path).size, (bytes > 256 * 1024 ? 0 : bytes) + 9);
  assert.equal(fs.statSync(path).mode & 0o777, 0o600);
});

for (const status of [503, 429, 'reset']) test(`waiter retries confirmation delivery after repeated ${status} failures`, async t => {
  const f = await fixture(t), started = await f.legacy(), phone = createFakePhone({ relayUrl: f.relay.url });
  await phone.pair(started.uri); await phone.sendPairProof();
  const posts = [], pendingTimers = new Map(), timers = {
    setTimeout(callback, ms) {
      const timer = Symbol();
      pendingTimers.set(timer, { callback, at: f.now().getTime() + ms });
      return timer;
    },
    clearTimeout: timer => pendingTimers.delete(timer),
  };
  const result = await runCli(['--home', f.home, 'pair-waiter', started.pairing_id], {
    now: f.now, timers, sleep: async ms => {
      f.advance(ms);
      for (const [timer, { callback, at }] of pendingTimers) if (at <= f.now().getTime()) { pendingTimers.delete(timer); callback(); }
    }, fetch: (url, options) => {
      if (options.method === 'POST' && new URL(url).pathname === '/v1/messages'
        && JSON.parse(options.body).msg_id === f.runtime.outbox.receipts().find(e => e.type === 'confirmed')?.msg_id) {
        posts.push({ at: f.now().getTime(), body: options.body });
        if (posts.length <= 6) {
          // Synthetic replies starve real socket timers while the fake clock advances.
          f.relay.failNext('postMessage', status, { 'Retry-After': '17' });
        }
      }
      return fetch(url, options);
    },
  });
  assert.equal(result.code, 0); assert.match(result.stderr, /pair_waiter_finished/);
  const receipt = f.runtime.outbox.receipts().find(e => e.type === 'confirmed');
  assert.equal(receipt.state, 'sent'); assert.equal(receipt.attempts, 7, JSON.stringify({ posts: posts.map(p => p.at), receipt }));
  assert.equal(posts.length, 7); assert.equal(pendingTimers.size, 0);
  assert.equal(f.relay.state.requests.filter(r => r.route === 'postMessage' && JSON.parse(r.body).msg_id === receipt.msg_id).length, 7);
  for (let n = 1; n <= 6; n++) {
    assert.equal(posts[n].at - posts[n - 1].at, status === 'reset' ? Math.min(60000, 1000 * 2 ** n) : 17000);
    assert.ok(posts[n].body === posts[0].body, 'confirmation ciphertext changed during retry');
  }
  await phone.fetchCommands(); assert.deepEqual(phone.controlReceived.map(r => r.type).sort(), ['agent_info', 'confirmed']);
});

test('waiter delivers a locally confirmed member with a pending confirmation receipt', async t => {
  const f = await fixture(t), started = await f.legacy(), phone = createFakePhone({ relayUrl: f.relay.url });
  await phone.pair(started.uri); await f.pairing.refreshPairing(started.pairing_id);
  const { body, seq } = await phone.sendPairProof(); await f.runtime.inbound.receive({ ...JSON.parse(body), seq });
  assert.equal(f.runtime.outbox.receipts().find(e => e.type === 'confirmed').state, 'pending');
  const result = await runCli(['--home', f.home, 'pair-waiter', started.pairing_id], { now: f.now, sleep: async ms => f.advance(ms) });
  assert.equal(result.code, 0); assert.equal(f.runtime.outbox.receipts().find(e => e.type === 'confirmed').state, 'sent');
  await phone.fetchCommands(); assert.deepEqual(phone.controlReceived.map(r => r.type), ['confirmed', 'agent_info']);
});

test('waiter retries failed confirmation delivery only until its original deadline', async t => {
  const f = await fixture(t), started = await f.legacy(), phone = createFakePhone({ relayUrl: f.relay.url });
  await phone.pair(started.uri); await phone.sendPairProof();
  f.relay.failNext('postMessage', 503, { 'Retry-After': '1000' });
  const result = await runCli(['--home', f.home, 'pair-waiter', started.pairing_id], { now: f.now, sleep: async ms => f.advance(ms) });
  assert.equal(result.code, 0); assert.match(result.stderr, /pair_waiter_stopped/);
  assert.equal(f.now().getTime(), Date.parse(started.expires_at) + 60000);
  const receipt = f.runtime.outbox.receipts().find(e => e.type === 'confirmed');
  assert.equal(receipt.state, 'pending'); assert.equal(receipt.attempts, 1);
});

for (const status of [503, 429, 'reset']) test(`waiter recovers from a post-join ${status} polling failure`, async t => {
  const f = await fixture(t), started = await f.legacy(), phone = createFakePhone({ relayUrl: f.relay.url });
  await phone.pair(started.uri); await phone.sendPairProof();
  f.relay.failNext('getMessages', status, { 'Retry-After': '17' });
  const polls = [];
  const result = await runCli(['--home', f.home, 'pair-waiter', started.pairing_id], {
    now: f.now, sleep: async ms => f.advance(ms), fetch: (url, options) => {
      if (options.method === 'GET' && new URL(url).pathname === '/v1/messages') {
        assert.equal(readHomeState(f.home).members[phone.memberId].state, 'joined'); polls.push(f.now().getTime());
      }
      return fetch(url, options);
    },
  });
  assert.equal(result.code, 0); assert.match(result.stderr, /pair_waiter_finished/);
  assert.equal(readHomeState(f.home).members[phone.memberId].state, 'confirmed');
  assert.equal(polls.length, 2); assert.ok(polls[1] - polls[0] >= (status === 429 ? 17000 : 25000));
  await phone.fetchCommands(); assert.deepEqual(phone.controlReceived.map(r => r.type), ['confirmed', 'agent_info']);
});

test('waiter stops early when post-join polling revokes authentication', async t => {
  const f = await fixture(t), started = await f.legacy(), phone = createFakePhone({ relayUrl: f.relay.url });
  await phone.pair(started.uri); await phone.sendPairProof();
  f.relay.failNext('getMessages', 401);
  const result = await runCli(['--home', f.home, 'pair-waiter', started.pairing_id], { now: f.now, sleep: () => assert.fail('fatal error must not retry') });
  assert.equal(result.code, 0); assert.match(result.stderr, /pair_waiter_stopped/);
  assert.equal(readHomeState(f.home).transport.hub_revoked, true);
});

test('waiter retries after the bounded receive cycle aborts a stalled poll', async t => {
  const f = await fixture(t), started = await f.legacy(), phone = createFakePhone({ relayUrl: f.relay.url });
  await phone.pair(started.uri); await phone.sendPairProof();
  const entered = Promise.withResolvers(), cycleTimers = []; let polls = 0;
  const setCycleTimer = (abort, ms) => { cycleTimers.push({ abort, ms }); };
  const waiter = runCli(['--home', f.home, 'pair-waiter', started.pairing_id], {
    now: f.now, sleep: async ms => f.advance(ms), createPoller: options => createThinPoller({ ...options, setCycleTimer }), fetch: (url, options) => {
      if (options.method === 'GET' && new URL(url).pathname === '/v1/messages' && !polls++) {
        entered.resolve();
        return new Promise((resolve, reject) => options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true }));
      }
      return fetch(url, options);
    },
  });
  await entered.promise; assert.equal(cycleTimers.at(-1).ms, 15000); f.advance(15000); cycleTimers.at(-1).abort();
  const result = await waiter;
  assert.equal(result.code, 0); assert.equal(polls, 2); assert.match(result.stderr, /pair_waiter_finished/);
  assert.equal(f.runtime.outbox.receipts().find(e => e.type === 'confirmed').state, 'sent');
});

for (const command of ['wait', 'pair']) test(`foreground ${command} preserves post-join relay error behavior`, async t => {
  const f = await fixture(t), phone = createFakePhone({ relayUrl: f.relay.url });
  await f.legacy();
  let picked = false;
  const result = await runCli(['--home', f.home, command, ...(command === 'pair' ? ['--show-qr', '--wait', '--json'] : [])], {
    now: f.now, sleep: async ms => {
      f.advance(ms);
      if (!picked) { picked = true; await phone.pair(readPairingFile(f.home).uri); await phone.sendPairProof(); f.relay.failNext('getMessages', 503); }
    },
  });
  assert.equal(result.code, 2); assert.equal(readHomeState(f.home).members[phone.memberId].state, 'joined');
});

for (const scoped of [false, true]) test(`${scoped ? 'scoped' : 'legacy'} waiter exits at the relay expiry plus 60 seconds rather than restarting the TTL`, async t => {
  const f = await fixture(t), started = await f.legacy({ qrPng: true, ...(scoped ? { read: ['steps'] } : {}) }), png = started.qr_png, sleeps = [];
  f.advance(Date.parse(started.expires_at) + 59000 - f.now().getTime());
  const result = await runCli(['--home', f.home, 'pair-waiter', started.pairing_id], { now: f.now, sleep: async ms => { sleeps.push(ms); f.advance(ms); } });
  assert.equal(result.code, 0); assert.deepEqual(sleeps, [1000]);
  assert.equal(f.now().getTime(), Date.parse(started.expires_at) + 60000);
  assert.equal(fs.existsSync(png), false);
  const requests = f.relay.state.requests.length;
  assert.equal((await runCli(['--home', f.home, 'pair-waiter', started.pairing_id], { now: f.now })).code, 0);
  assert.equal(f.relay.state.requests.length, requests);
});

test('waiter accepts proof during the short grace after a timely join', async t => {
  const f = await fixture(t), started = await f.legacy(), phone = createFakePhone({ relayUrl: f.relay.url });
  await phone.pair(started.uri); await f.pairing.refreshPairing(started.pairing_id); await phone.sendPairProof();
  f.advance(Date.parse(started.expires_at) + 5000 - f.now().getTime());
  const result = await runCli(['--home', f.home, 'pair-waiter', started.pairing_id], { now: f.now });
  assert.equal(result.code, 0); assert.equal(readHomeState(f.home).members[phone.memberId].state, 'confirmed');
});

test('waiter exits when a newer pair replaces its id', async t => {
  const f = await fixture(t), started = await f.legacy(); let sleeps = 0;
  const result = await runCli(['--home', f.home, 'pair-waiter', started.pairing_id], {
    now: f.now, sleep: async ms => { f.advance(ms); sleeps++; await f.legacy(); },
  });
  assert.equal(result.code, 0); assert.equal(sleeps, 1);
  assert.notEqual(readPairingFile(f.home).pairing_id, started.pairing_id);
  const requests = f.relay.state.requests.length;
  assert.equal((await runCli(['--home', f.home, 'pair-waiter', started.pairing_id])).code, 0);
  assert.equal(f.relay.state.requests.length, requests);
});

test('waiter is an immediate no-op when a receiver owns the home', async t => {
  const f = await fixture(t), started = await f.legacy(), lock = acquireHomeLock(f.home, 'receiver');
  const requests = f.relay.state.requests.length;
  try {
    const result = await runCli(['--home', f.home, 'pair-waiter', started.pairing_id], { sleep: () => { throw Error('unexpected sleep'); } });
    assert.equal(result.code, 0); assert.equal(result.stdout, ''); assert.equal(result.stderr, '');
    assert.equal(f.relay.state.requests.length, requests);
  } finally { lock.release(); }
});

for (const terminal of ['confirmed', 'rejected', 'invalidated']) test(`waiter exits without relay calls when its member is already ${terminal}`, async t => {
  const f = await fixture(t), started = await f.legacy(), phone = createFakePhone({ relayUrl: f.relay.url });
  await phone.pair(started.uri); await f.pairing.refreshPairing(started.pairing_id);
  if (terminal === 'rejected') await f.pairing.rejectMember(phone.memberId);
  else {
    await phone.sendPairProof(terminal === 'invalidated' ? { proof: Buffer.alloc(32).toString('base64url') } : {});
    await f.runtime.poller.once();
    if (terminal === 'confirmed') {
      await f.runtime.outbox.flush();
      assert.equal(f.runtime.outbox.receipts().find(e => e.type === 'confirmed').state, 'sent');
    }
  }
  let calls = 0;
  const result = await runCli(['--home', f.home, 'pair-waiter', started.pairing_id], {
    fetch: () => { calls++; throw Error('unexpected relay call'); }, sleep: () => { throw Error('unexpected sleep'); },
  });
  assert.equal(result.code, 0); assert.equal(calls, 0); assert.equal(result.stdout, '');
});

for (const invalid of [false, true]) test(`waiter exits successfully for ${invalid ? 'invalid proof' : 'expired pairing'}`, async t => {
  const f = await fixture(t), started = await f.legacy();
  let phone;
  if (invalid) {
    phone = createFakePhone({ relayUrl: f.relay.url }); await phone.pair(started.uri); await phone.sendPairProof({ proof: Buffer.alloc(32).toString('base64url') });
  } else updateHomeState(f.home, s => { s.pairings[started.pairing_id].status = 'expired'; });
  const result = await runCli(['--home', f.home, 'pair-waiter', started.pairing_id], { now: f.now, sleep: async ms => f.advance(ms) });
  assert.equal(result.code, 0); assert.equal(result.stdout, '');
  if (invalid) assert.equal(readHomeState(f.home).members[phone.memberId].proof_invalidated, true);
});

test('the pairing waiter confirms a delayed proof at the next permitted poll', async t => {
  const f = await fixture(t), started = await f.legacy();
  const phone = createFakePhone({ relayUrl: f.relay.url });
  await phone.pair(started.uri);
  const polls = [];
  let posted = false;
  const result = await runCli(['--home', f.home, 'pair-waiter', started.pairing_id], {
    env: { SYNCKY_FAST_PATH: 'off' }, now: f.now,
    fetch: async (url, options) => {
      if (options.method === 'GET' && new URL(url).pathname === '/v1/messages') polls.push(f.now().getTime());
      return fetch(url, options);
    },
    sleep: async ms => {
      if (!posted) {
        assert.equal(polls.length, 1);
        await phone.sendPairProof();
        posted = true;
      }
      f.advance(ms);
    },
  });
  assert.equal(result.code, 0);
  assert.equal(readHomeState(f.home).members[phone.memberId].state, 'confirmed');
  assert.equal(polls.length, 2);
  assert.ok(polls[1] - polls[0] >= 25_000);
});

test('real CLI leaves a detached waiter that confirms the phone and exits with a private metadata log', { timeout: 15000 }, async t => {
  const f = await fixture(t), cli = process.env.SYNCKY_AGENT_BIN ?? sourceCli;
  const pairingStatus = f.relay.gateNext('getPairing');
  const parent = spawn(process.execPath, [cli, '--home', f.home, 'pair', '--json'], { env: { ...process.env, SYNCKY_LOG_LEVEL: 'debug' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '', waiterPid;
  parent.stdout.on('data', chunk => { stdout += chunk; }); parent.stderr.on('data', chunk => { stderr += chunk; });
  t.after(() => { parent.kill(); if (waiterPid) { try { process.kill(waiterPid); } catch {} } });
  const code = await new Promise((resolve, reject) => { parent.once('error', reject); parent.once('close', resolve); });
  assert.equal(code, 0);
  assert.ok(stderr.trim().split('\n').filter(Boolean).every(s => JSON.parse(s).event === 'relay_request'));
  const started = JSON.parse(stdout), credentials = readPairingFile(f.home), logPath = join(f.home, 'pair-waiter.log');
  await waitFor(() => {
    const entry = fs.readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean).map(s => JSON.parse(s)).find(e => e.event === 'pair_waiter_started');
    waiterPid = entry?.pid; return waiterPid;
  });
  const phone = createFakePhone({ relayUrl: f.relay.url });
  try { await phone.pair(started.uri); await phone.sendPairPick(started.code.split(' ').at(-1)); }
  finally { pairingStatus.release(); }
  await waitFor(() => readHomeState(f.home).members[phone.memberId]?.state === 'confirmed');
  await waitFor(() => { try { process.kill(waiterPid, 0); return false; } catch (error) { return error.code === 'ESRCH'; } });
  waiterPid = undefined;
  const log = fs.readFileSync(logPath, 'utf8');
  assert.match(log, /pair_waiter_finished/); assert.equal(fs.statSync(logPath).mode & 0o777, 0o600);
  for (const secret of [credentials.pair_secret, credentials.pairing_token, started.uri, started.code]) assert.ok(!log.includes(secret), 'waiter log leaked a pairing credential');
  await phone.fetchCommands(); assert.deepEqual(phone.controlReceived.map(r => r.type), ['confirmed', 'agent_info']);
});

test('removing a test home first stops a detached pair waiter that is still writing into it', async t => {
  const tmp = tempHome();
  fs.mkdirSync(tmp.home, { recursive: true, mode: 0o700 });
  const writer = 'const { writeFileSync } = process.getBuiltinModule("node:fs"); const home = process.argv[process.argv.indexOf("--home") + 1]; let n = 0; setInterval(() => { try { writeFileSync(home + "/state-" + (n++ % 50) + ".tmp", "x"); } catch {} }, 2); process.stdout.write("ready\\n");';
  const waiter = spawn(process.execPath, ['-e', writer, '--', '--home', tmp.home, 'pair-waiter', 'pairing-1'], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
  t.after(() => { try { process.kill(waiter.pid, 'SIGKILL'); } catch {} });
  await new Promise((resolve, reject) => {
    waiter.stdout.once('data', resolve);
    waiter.once('exit', code => reject(new Error(`fake waiter exited before it was ready (${code})`)));
    setTimeout(() => reject(new Error('fake waiter did not start')), 10000).unref();
  });
  const exited = new Promise(resolve => waiter.once('exit', resolve));
  assert.doesNotThrow(() => tmp.cleanup());
  assert.equal(fs.existsSync(tmp.root), false);
  assert.equal(await Promise.race([exited.then(() => 'exited'), new Promise(resolve => setTimeout(resolve, 2000, 'running'))]), 'exited');
});
