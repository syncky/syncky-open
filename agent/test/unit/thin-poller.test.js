import { startLegacyPairing } from '../support/legacy-pairing.js';
import { pairingId, requestedScope, scopedRequest, resolvedReply } from "../support/pairing-scope.js";
import { waitFor } from "../support/helpers.js";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createGenericSender } from "../../src/send.js";
import { createThinPoller } from "../../src/thin-poller.js";
import { createRelayClient } from "../../src/relay-client.js";
import { createInbox } from "../../src/inbox.js";
import { createCipherFiles, readHomeState, updateHomeState } from "../../src/home-state.js";
import fs from "node:fs";
import { diskFailure } from "../support/thin-home.js";
import { fixture } from "../support/thin-home.js";
import { createHomeState } from "../../src/home-state.js";
import { createThinTransport } from "../../src/thin-transport.js";
import { createThinPairing } from "../../src/thin-pairing.js";
import { createPairingService, readPairingFile } from "../../src/pairing.js";
import { createOutbox } from "../../src/outbox.js";
import { activateResponseWaits, completeResponseWaits, RESPONSE_WAIT_MS } from "../../src/response-waits.js";
import { acquireHomeLock } from "../../src/protected-files.js";
import { pairProof } from "../../src/pair-code.js";
import { b64uDecode, formatTimestamp } from "../../src/encoding.js";
import { createRelaySocket } from "../../src/relay-socket.js";
import { fakeSockets, socketClock, stepSleep } from "../support/relay-socket.js";
import { setup, delivery, self, now, identity, keys, messageId, tablePath } from "../support/thin-transport.js";

function receiverFixture(t, relay, homeFixture = setup(t), extra = {}) {
  const { home, transport } = homeFixture;
  const clock = socketClock(now().getTime()), steps = stepSleep(), { sockets, connect } = fakeSockets();
  const poller = createThinPoller({ home, transport, self, relay, now: () => new Date(clock.now()),
    intervalS: 1800, sleep: steps.sleep, timers: clock.timers, ...extra,
    pairingSocket: options => createRelaySocket({ ...options, connect, now: clock.now, timers: clock.timers, random: () => 0.5 }),
  });
  return { home, clock, steps, sockets, poller };
}

test('awaiting wait polls at 300 s and opens no socket after the window', async t => {
  const polls = [];
  const relay = { async getMessages(_query, { commandAck }) {
    polls.push({ at: clock.now(), commandAck }); return { messages: [] };
  } };
  const { home, clock, steps, sockets, poller } = receiverFixture(t, relay);
  const at = clock.now(), sentAt = at - RESPONSE_WAIT_MS, lastPoll = at - 299000;
  updateHomeState(home, s => {
    s.transport.last_poll_at = s.transport.poll_attempt_at = lastPoll;
    activateResponseWaits(s, [{ state: 'sent', sent_at: new Date(sentAt).toISOString(), response_waits: [{ kind: 'command',
      member_id: keys.dev1.member_id, public_key: keys.dev1.pk, command_id: 'one', version: 1, opened_at: sentAt, expires_at: null }] }], lastPoll);
    completeResponseWaits(s, keys.dev1.member_id, keys.dev1.pk, { v: 1, type: 'sync',
      acks: [{ command_id: 'one', version: 1, status: 'awaiting_user' }] }, lastPoll);
  });
  const receiver = poller.start();
  try {
    let paused = await steps.next();
    assert.deepEqual(polls, []);
    assert.equal(sockets.length, 0);
    assert.equal(readHomeState(home).transport.next_poll_at, lastPoll + 300000);
    clock.advance(1000);
    paused.resume();
    paused = await steps.next();
    assert.deepEqual(polls, [{ at: at + 1000, commandAck: false }]);
    assert.equal(readHomeState(home).transport.next_poll_at, at + 301000);
    clock.advance(300000);
    paused.resume();
    await steps.next();
    assert.deepEqual(polls, [{ at: at + 1000, commandAck: false }, { at: at + 301000, commandAck: false }]);
    assert.equal(sockets.length, 0);
  } finally { await receiver.stop(); }
});

test('subscription and hints wake the single cursor owner after ACK, including hints during pagination', async t => {
  const homeFixture = setup(t), calls = [];
  const deliveryRow = await delivery(homeFixture.transport, 6);
  const ackStarted = Promise.withResolvers(), acked = Promise.withResolvers();
  const fetchStarted = Promise.withResolvers(), firstPage = Promise.withResolvers();
  const relay = {
    async ack(seq) {
      calls.push(`ack:${seq}`);
      if (seq === 5) { ackStarted.resolve(); await acked.promise; }
    },
    async getMessages({ after }) {
      calls.push(`get:${after}`);
      if (after !== 5) return { messages: [] };
      fetchStarted.resolve();
      return firstPage.promise;
    },
  };
  const { home, clock, steps, sockets, poller } = receiverFixture(t, relay, homeFixture);
  updateHomeState(home, s => Object.assign(s.transport, { last_poll_at: clock.now(), cursor: 5, pending_ack: { up_to_seq: 5 } }));
  await poller.startFastPoll(keys.dev1.member_id, clock.now() + 900000);
  const loop = poller.start();
  try {
    await ackStarted.promise;
    sockets[0].open();
    assert.deepEqual(calls, ['ack:5']);
    acked.resolve();
    await fetchStarted.promise;
    sockets[0].message('changed');
    sockets[0].message('changed');
    assert.deepEqual(calls, ['ack:5', 'get:5']);
    firstPage.resolve({ messages: [deliveryRow], next_after: 6, has_more: true });
    await steps.next();
    assert.deepEqual(calls, ['ack:5', 'get:5', 'ack:6', 'get:6', 'get:6']);
    assert.equal(readHomeState(home).transport.acked_seq, 6);
    const hintedAt = clock.now();
    sockets[0].message('changed');
    let paused = await steps.next();
    assert.equal(calls.length, 5, 'a second hint within the gap waits');
    for (let i = 0; i < 10 && calls.length === 5; i++) {
      clock.advance(paused.ms);
      paused.resume();
      paused = await steps.next();
    }
    assert.deepEqual(calls, ['ack:5', 'get:5', 'ack:6', 'get:6', 'get:6', 'get:6']);
    assert.ok(clock.now() - hintedAt >= 3000 && clock.now() - hintedAt <= 4000);
  } finally {
    acked.resolve();
    firstPage.resolve({ messages: [] });
    await loop.stop();
  }
  assert.equal(sockets[0].closes, 1);
  assert.equal(clock.pending.size, 0);
});

for (const retryAfterS of [4, undefined]) test(`a refused early poll respects ${retryAfterS ?? 'local'} retry timing`, async t => {
  const polls = [], relay = { async getMessages() {
    polls.push(clock.now());
    if (polls.length === 1) throw { status: 429, retryAfterS };
    return { messages: [] };
  } };
  const { home, clock, steps, sockets, poller } = receiverFixture(t, relay);
  const at = clock.now(), last = at - 300000, retryMs = (retryAfterS ?? 1) * 1000;
  updateHomeState(home, s => {
    s.transport.last_poll_at = s.transport.poll_attempt_at = last;
    s.pairings[pairingId] = { pairing_id: pairingId, status: 'pending', expires_at: new Date(at + 60000).toISOString() };
  });
  const loop = poller.start();
  try {
    await steps.next();
    assert.deepEqual(polls, []);
    sockets[0].open();
    await steps.next();
    assert.deepEqual(polls, [at]);
    const checkpoint = readHomeState(home).transport;
    assert.equal(checkpoint.poll_attempt_at, last);
    assert.equal(checkpoint.poll_retry_at, at + retryMs);
    assert.equal(checkpoint.poll_retry_after_until, retryAfterS === undefined ? 0 : at + retryMs);
    sockets[0].message('changed');
    const blocked = await steps.next();
    clock.advance(retryMs - 1);
    blocked.resume();
    const edge = await steps.next();
    assert.deepEqual(polls, [at]);
    assert.equal(edge.ms, 1);
    clock.advance(1);
    edge.resume();
    await steps.next();
    assert.deepEqual(polls, [at, at + retryMs]);
  } finally { await loop.stop(); }
});

test('Pro catches up before the next scheduled poll after three failed startup connections', async t => {
  const fixture = setup(t), row = await delivery(fixture.transport, 1), polls = [];
  const relay = {
    async getMessages() {
      polls.push(clock.now());
      return { messages: [row], next_after: 1 };
    },
    async ack() {},
  };
  const { home, clock, steps, sockets, poller } = receiverFixture(t, relay, fixture, { alwaysOn: true });
  const start = clock.now();
  updateHomeState(home, s => { s.transport.last_poll_at = start; });
  const loop = poller.start();
  try {
    await steps.next();
    for (const [index, retry] of [500, 1000, 2000].entries()) {
      sockets[index].error();
      const paused = await steps.next();
      clock.advance(retry - 1);
      assert.equal(sockets.length, index + 1);
      clock.advance(1);
      paused.resume();
      await steps.next();
    }
    assert.deepEqual(polls, []);
    assert.equal(sockets.length, 4);
    const recovered = sockets[3];
    recovered.open();
    assert.deepEqual(recovered.sent, ['ping']);
    recovered.message('pong');
    await steps.next();
    assert.deepEqual(polls, [start + 3500]);
    assert.equal(readHomeState(home).transport.acked_seq, 1);
  } finally { await loop.stop(); }
  assert.equal(clock.pending.size, 0);
});

test('Pro catches up at Retry-After when a second reconnect has no opening allowance or new hint', async t => {
  const fixture = setup(t), row = await delivery(fixture.transport, 1), polls = [];
  const relay = {
    async getMessages() {
      polls.push(clock.now());
      if (polls.length === 3) throw { status: 429, retryAfterS: 4 };
      return polls.length === 4 ? { messages: [row], next_after: 1 } : { messages: [] };
    },
    async ack() {},
  };
  const { home, clock, steps, sockets, poller } = receiverFixture(t, relay, fixture, { alwaysOn: true });
  const start = clock.now();
  updateHomeState(home, s => { s.transport.last_poll_at = start; });
  const loop = poller.start();
  try {
    await steps.next();
    sockets[0].open();
    sockets[0].message('pong');
    await steps.next();
    for (let index = 0; index < 2; index++) {
      sockets[index].peerClose(1006);
      const paused = await steps.next();
      clock.advance(500);
      paused.resume();
      await steps.next();
      sockets[index + 1].open();
      sockets[index + 1].message('pong');
      if (index === 0) await steps.next();
    }
    const blocked = await steps.next();
    assert.deepEqual(polls, [start, start + 500, start + 1000]);
    clock.advance(3999);
    blocked.resume();
    const edge = await steps.next();
    assert.equal(polls.length, 3);
    assert.equal(edge.ms, 1);
    clock.advance(1);
    edge.resume();
    await steps.next();
    assert.deepEqual(polls, [start, start + 500, start + 1000, start + 5000]);
    assert.equal(readHomeState(home).transport.acked_seq, 1);
  } finally { await loop.stop(); }
});

test('a fresh Pro hint delivers after a transient fetch failure without waiting for the next poll', async t => {
  const fixture = setup(t), row = await delivery(fixture.transport, 1), polls = [];
  const relay = {
    async getMessages() {
      polls.push(clock.now());
      if (polls.length === 1) throw { status: 503 };
      return { messages: [row], next_after: 1 };
    },
    async ack() {},
  };
  const { home, clock, steps, sockets, poller } = receiverFixture(t, relay, fixture, { alwaysOn: true });
  const at = clock.now();
  updateHomeState(home, s => { s.transport.last_poll_at = at; });
  const loop = poller.start();
  try {
    await steps.next();
    const link = sockets[0];
    link.open();
    link.message('pong');
    await steps.next();
    assert.deepEqual(polls, [at]);

    link.message('changed');
    const blocked = await steps.next();
    clock.advance(999);
    blocked.resume();
    const edge = await steps.next();
    assert.deepEqual(polls, [at]);
    clock.advance(1);
    edge.resume();
    await steps.next();
    assert.deepEqual(polls, [at, at + 1000]);
    assert.equal(link.closes, 0);
    assert.equal(readHomeState(home).transport.acked_seq, 1);
  } finally { await loop.stop(); }
});

test('Pro catch-up resumes a rate-limited second page at Retry-After without another hint', async t => {
  const fixture = setup(t), rows = await Promise.all([1, 2].map(seq => delivery(fixture.transport, seq)));
  const calls = [];
  let refused = false;
  const relay = {
    async getMessages({ after }) {
      calls.push(['get', after, clock.now()]);
      if (after === 0) return { messages: [rows[0]], next_after: 1, has_more: true };
      if (!refused) { refused = true; throw { status: 429, retryAfterS: 18 }; }
      return { messages: [rows[1]], next_after: 2 };
    },
    async ack(seq) { calls.push(['ack', seq]); },
  };
  const { home, clock, steps, sockets, poller } = receiverFixture(t, relay, fixture, { alwaysOn: true });
  const at = clock.now();
  updateHomeState(home, s => { s.transport.last_poll_at = at; });
  const loop = poller.start();
  try {
    await steps.next();
    sockets[0].open();
    sockets[0].message('pong');
    const blocked = await steps.next();
    const firstPage = [['get', 0, at], ['ack', 1], ['get', 1, at]];
    assert.deepEqual(calls, firstPage);

    clock.advance(17_999);
    blocked.resume();
    const edge = await steps.next();
    assert.deepEqual(calls, firstPage);
    clock.advance(1);
    edge.resume();
    await steps.next();
    assert.deepEqual(calls, [...firstPage, ['get', 1, at + 18_000], ['ack', 2]]);
    assert.equal(readHomeState(home).transport.acked_seq, 2);
  } finally { await loop.stop(); }
});

for (const allowed of [true, false]) test(allowed
  ? 'after the owner turns the renewable connection back on, the next poll that reports it reconnects at once, one try per poll'
  : 'without the poll report a refused renewable connection waits for its ten-minute recheck', async t => {
  const polls = [];
  const relay = { async getMessages() {
    polls.push(clock.now());
    return polls.length > 1 && allowed ? { messages: [], renewable_connection: true } : { messages: [] };
  } };
  const { home, clock, steps, sockets, poller } = receiverFixture(t, relay, setup(t), { alwaysOn: true, intervalS: 300 });
  const start = clock.now();
  updateHomeState(home, s => { s.transport.last_poll_at = start; });
  async function untilPoll(count) {
    let paused = await steps.next();
    while (polls.length < count) {
      clock.advance(paused.ms); paused.resume(); paused = await steps.next();
    }
    return paused;
  }
  const loop = poller.start();
  try {
    await steps.next();
    sockets[0].open();
    sockets[0].message('pong');
    await steps.next();
    assert.deepEqual(polls, [start]);
    sockets[0].peerClose(4403, 'polling');
    let paused = await untilPoll(2);
    assert.equal(polls[1], start + 300_000);
    if (!allowed) {
      assert.equal(sockets.length, 1, 'a phone that keeps the connection off must not get a new always-on socket each poll');
      clock.advance(paused.ms); paused.resume();
      paused = await untilPoll(3);
      assert.equal(polls[2], start + 600_000);
      assert.equal(sockets.length, 2);
      return;
    }
    assert.equal(sockets.length, 2, 'the agent must reconnect at the poll that reports the grant, not after 10–60 min');
    sockets[1].open();
    assert.deepEqual(sockets[1].sent, ['ping']);
    sockets[1].peerClose(4403, 'polling');
    clock.advance(paused.ms); paused.resume();
    paused = await steps.next();
    assert.equal(sockets.length, 2, 'a refused retry waits for the next poll');
    clock.advance(paused.ms); paused.resume();
    await untilPoll(3);
    assert.equal(sockets.length, 3);
  } finally { await loop.stop(); }
});

test('a phone that joins while the renewable connection waits for a late relay refusal gets the pass-through connection at once', async t => {
  const relay = { async getMessages() { return { messages: [] }; }, async ack() {} };
  const homeFixture = setup(t), kinds = [];
  const clock = socketClock(now().getTime()), steps = stepSleep(), { sockets, connect } = fakeSockets();
  const poller = createThinPoller({ home: homeFixture.home, transport: homeFixture.transport, self, relay,
    now: () => new Date(clock.now()), intervalS: 1800, sleep: steps.sleep, timers: clock.timers, alwaysOn: true,
    pairingSocket: options => {
      kinds.push(options.alwaysOn ? 'renewable' : 'bounded');
      return createRelaySocket({ ...options, connect, now: clock.now, timers: clock.timers, random: () => 0.5 });
    },
  });
  updateHomeState(homeFixture.home, s => { s.transport.last_poll_at = clock.now(); });
  const loop = poller.start();
  try {
    let paused = await steps.next();
    assert.deepEqual(kinds, ['renewable']);
    sockets[0].open();
    const waited = clock.now() + 10_000;
    while (clock.now() < waited) {
      clock.advance(Math.min(paused.ms, waited - clock.now()));
      paused.resume();
      paused = await steps.next();
    }
    assert.deepEqual(kinds, ['renewable'], 'without a pairing window the receiver keeps waiting for the renewable answer');

    const joinedAt = clock.now();
    await poller.startFastPoll(keys.dev1.member_id, joinedAt + 900_000);
    clock.advance(paused.ms);
    paused.resume();
    await steps.next();
    assert.deepEqual(kinds, ['renewable', 'bounded'], 'the new phone must not wait for the 15-second handshake timeout');
    assert.ok(clock.now() - joinedAt <= 1000);
    assert.equal(sockets[0].closes, 1);
    const live = sockets[1];
    live.open();
    live.message('first_sync');
    live.message('pass_offer');
    assert.ok(live.sent.includes('pass_ready'));
  } finally { await loop.stop(); }
});

test('a phone in its first sync moves a healthy renewable connection to the bounded pass-through one and keeps it there', async t => {
  const relay = { async getMessages() { return { messages: [], renewable_connection: true }; }, async ack() {} };
  const homeFixture = setup(t), kinds = [];
  const clock = socketClock(now().getTime()), steps = stepSleep(), { sockets, connect } = fakeSockets();
  const poller = createThinPoller({ home: homeFixture.home, transport: homeFixture.transport, self, relay,
    now: () => new Date(clock.now()), intervalS: 1800, sleep: steps.sleep, timers: clock.timers, alwaysOn: true,
    pairingSocket: options => {
      kinds.push(options.alwaysOn ? 'renewable' : 'bounded');
      return createRelaySocket({ ...options, connect, now: clock.now, timers: clock.timers, random: () => 0.5 });
    },
  });
  updateHomeState(homeFixture.home, s => { s.transport.last_poll_at = clock.now(); });
  const loop = poller.start();
  try {
    let paused = await steps.next();
    sockets[0].open();
    sockets[0].message('pong');
    paused = await steps.next();
    assert.deepEqual(kinds, ['renewable']);

    await poller.startFastPoll(keys.dev1.member_id, clock.now() + 900_000);
    clock.advance(paused.ms);
    paused.resume();
    paused = await steps.next();
    assert.deepEqual(kinds, ['renewable', 'bounded'], 'pass-through is offered only on a bounded connection');
    assert.equal(sockets[0].closes, 1);
    const live = sockets[1];
    live.open();
    live.message('pong');
    live.message('first_sync');
    live.message('pass_offer');
    assert.ok(live.sent.includes('pass_ready'));

    const until = clock.now() + 120_000;
    while (clock.now() < until) {
      clock.advance(Math.min(paused.ms, until - clock.now()));
      paused.resume();
      paused = await steps.next();
    }
    assert.deepEqual(kinds, ['renewable', 'bounded'], 'a poll that allows the renewable connection must not end the first sync\'s pass-through');
  } finally { await loop.stop(); }
});

test('a burst of queue hints polls at most once every three seconds', async t => {
  const polls = [];
  const relay = { async getMessages() { polls.push(clock.now()); return { messages: [] }; }, async ack() {} };
  const { home, clock, steps, sockets, poller } = receiverFixture(t, relay, setup(t), { alwaysOn: true });
  updateHomeState(home, s => { s.transport.last_poll_at = clock.now(); });
  const loop = poller.start();
  try {
    await steps.next();
    const link = sockets[0];
    link.open();
    link.message('pong');
    let paused = await steps.next();
    const settled = polls.length;

    const start = clock.now(), until = start + 9000;
    while (clock.now() < until) {
      link.message('changed');
      clock.advance(Math.min(paused.ms, 250, until - clock.now()));
      paused.resume();
      paused = await steps.next();
    }
    const hinted = polls.slice(settled);
    assert.ok(hinted[0] - start <= 250, 'the first hint of a burst polls at once');
    assert.ok(hinted.length >= 3 && hinted.length <= 4, `polls ${hinted.map(at => at - start)}`);
    for (let i = 1; i < hinted.length; i++) assert.ok(hinted[i] - hinted[i - 1] >= 3000);
  } finally { await loop.stop(); }
});

function floorRefusalFixture(t, { reason, retryAfterS, pairing = true, restarted = false, held }) {
  const polls = [], refusal = { status: 429, retryAfterS, details: reason && { reason } };
  let pick = [];
  const relay = { async getMessages() {
    polls.push(clock.now());
    if (polls.length === 1 && !restarted) { await held; throw refusal; }
    const messages = pick; pick = [];
    return { messages, next_after: messages.at(-1)?.seq };
  }, ack: async () => {} };
  const homeFixture = { home: fixture(t), transport: createThinTransport({ tablePath }) };
  createHomeState(homeFixture.home, identity);
  const { home, clock, steps, sockets, poller } = receiverFixture(t, relay, homeFixture);
  const at = clock.now(), answer = '123';
  updateHomeState(home, s => {
    s.transport.last_poll_at = s.transport.poll_attempt_at = at - 1800000;
    if (restarted) Object.assign(s.transport, { poll_retry_at: at + retryAfterS * 1000, poll_retry_after_until: 0,
      poll_retry_checkpoint: { attempted_at: at - 10000, reason: 'poll_floor' } });
    if (pairing) s.pairings[pairingId] = { pairing_id: pairingId, status: 'pending', version: 3, pick_answer: answer,
      expires_at: new Date(at + 600000).toISOString() };
  });
  async function phonePicks() {
    const message = await delivery(homeFixture.transport, 1, { v: 1, type: 'pair_pick', choice: answer });
    createThinPairing(home, { now: () => new Date(clock.now()) }).join({ member_id: keys.dev1.member_id, role: 'device',
      public_key: keys.dev1.pk, pairing_id: pairingId, joined_at: new Date(clock.now()).toISOString() }, { verified: true });
    pick = [message];
  }
  return { home, clock, steps, sockets, poller, polls, at, phonePicks, advanceTo: target => advanceTo(clock, steps, target) };
}

async function advanceTo(clock, steps, target) {
  while (clock.now() < target) {
    const paused = await steps.next();
    clock.advance(Math.min(paused.ms, target - clock.now()));
    paused.resume();
  }
}

test('a pick after a poll-floor refusal is received within one fast-poll tick instead of after the Retry-After', async t => {
  const f = floorRefusalFixture(t, { reason: 'agent_poll_floor', retryAfterS: 290 });
  const loop = f.poller.start();
  try {
    await f.steps.next().then(step => step.resume());
    assert.deepEqual(f.polls, [f.at]);
    await f.advanceTo(f.at + 60000);
    await f.phonePicks();
    await f.advanceTo(f.at + 60000 + 25000);
    assert.equal(f.polls.length, 2, 'the join did not lift the poll-floor deferral');
    assert.ok(f.polls[1] <= f.at + 60000 + 25000);
    assert.equal(readHomeState(f.home).members[keys.dev1.member_id].state, 'confirmed');
  } finally { await loop.stop(); }
});

test('a poll-floor refusal that arrives after the join cannot delay the pick by its Retry-After', async t => {
  const response = Promise.withResolvers();
  const f = floorRefusalFixture(t, { reason: 'agent_poll_floor', retryAfterS: 290, held: response.promise });
  const loop = f.poller.start();
  try {
    await waitFor(() => f.polls.length === 1, { what: 'the first poll' });
    f.clock.advance(1000);
    await f.phonePicks();
    response.resolve();
    await f.advanceTo(f.at + 1000 + 25000);
    assert.equal(f.polls.length, 2, 'the late refusal restored the poll-floor deferral');
    assert.equal(readHomeState(f.home).members[keys.dev1.member_id].state, 'confirmed');
  } finally { response.resolve(); await loop.stop(); }
});

test('a receiver restarted inside a poll-floor wait opens the pairing hint socket and polls on the join hint', async t => {
  const f = floorRefusalFixture(t, { retryAfterS: 290, restarted: true });
  const loop = f.poller.start();
  try {
    await f.steps.next().then(step => step.resume());
    assert.equal(f.sockets.length, 1, 'the hint socket waited for the poll floor');
    f.sockets[0].open();
    await f.advanceTo(f.at + 60000);
    await f.phonePicks();
    f.sockets[0].message('changed');
    await waitFor(() => readHomeState(f.home).members[keys.dev1.member_id].state === 'confirmed', { what: 'the pick confirmation' });
    assert.deepEqual(f.polls, [f.at + 60000]);
  } finally { await loop.stop(); }
});

test('a join does not lift a token-rate Retry-After', async t => {
  const f = floorRefusalFixture(t, { reason: 'token_rate', retryAfterS: 120 });
  const loop = f.poller.start();
  try {
    await f.steps.next().then(step => step.resume());
    await f.advanceTo(f.at + 60000);
    await f.phonePicks();
    await f.advanceTo(f.at + 119999);
    assert.deepEqual(f.polls, [f.at]);
    await f.advanceTo(f.at + 121000);
    assert.deepEqual(f.polls, [f.at, f.at + 120000]);
  } finally { await loop.stop(); }
});

test('outside a pairing window a poll-floor refusal still waits its full Retry-After', async t => {
  const f = floorRefusalFixture(t, { reason: 'agent_poll_floor', retryAfterS: 290, pairing: false });
  const loop = f.poller.start();
  try {
    await f.steps.next().then(step => step.resume());
    await f.advanceTo(f.at + 289999);
    assert.deepEqual(f.polls, [f.at]);
    await f.advanceTo(f.at + 291000);
    assert.deepEqual(f.polls, [f.at, f.at + 290000]);
  } finally { await loop.stop(); }
});

test('a hinted poll refused with Retry-After retries when it ends instead of at the 30-minute cadence', async t => {
  const polls = [], relay = { async getMessages() {
    polls.push(clock.now());
    if (polls.length === 1) throw { status: 429, code: 'rate_limited', retryAfterS: 19 };
    return { messages: [] };
  } };
  const { home, clock, steps, sockets, poller } = receiverFixture(t, relay);
  const at = clock.now();
  updateHomeState(home, s => {
    s.transport.last_poll_at = s.transport.poll_attempt_at = at - 300000;
    s.pairings[pairingId] = { pairing_id: pairingId, status: 'pending', expires_at: new Date(at + 600000).toISOString() };
  });
  const loop = poller.start();
  try {
    await steps.next();
    sockets[0].open();
    await advanceTo(clock, steps, at + 18999);
    assert.deepEqual(polls, [at]);
    await advanceTo(clock, steps, at + 20000);
    assert.deepEqual(polls, [at, at + 19000]);
  } finally { await loop.stop(); }
});

test('a refused follow-up page is retried from its page marker when the Retry-After ends', async t => {
  const homeFixture = setup(t), message = await delivery(homeFixture.transport, 1), gets = [];
  const relay = { async getMessages({ after }) {
    gets.push([after, clock.now()]);
    if (gets.length === 1) return { messages: [message], next_after: 1, has_more: true };
    if (gets.length === 2) throw { status: 429, code: 'rate_limited', retryAfterS: 19 };
    return { messages: [] };
  }, ack: async () => {} };
  const { home, clock, steps, poller } = receiverFixture(t, relay, homeFixture);
  const at = clock.now();
  updateHomeState(home, s => { s.transport.last_poll_at = s.transport.poll_attempt_at = at - 1800000; });
  const loop = poller.start();
  try {
    await advanceTo(clock, steps, at + 20000);
    assert.deepEqual(gets, [[0, at], [1, at], [1, at + 19000]]);
  } finally { await loop.stop(); }
});

test('a hinted poll lost to a network error retries at its backoff after fast polling ends', async t => {
  const polls = [], relay = { async getMessages() {
    polls.push(clock.now());
    if (polls.length === 1) throw { status: 0, code: 'timeout' };
    return { messages: [] };
  } };
  const { home, clock, steps, sockets, poller } = receiverFixture(t, relay);
  const at = clock.now();
  updateHomeState(home, s => {
    s.transport.last_poll_at = s.transport.poll_attempt_at = at;
    s.pairings[pairingId] = { pairing_id: pairingId, status: 'pending', expires_at: new Date(at + 600000).toISOString() };
  });
  await poller.startFastPoll(keys.dev1.member_id, at + 70000);
  const loop = poller.start();
  try {
    await steps.next();
    sockets[0].open();
    await advanceTo(clock, steps, at + 24999);
    assert.deepEqual(polls, [at]);
    await advanceTo(clock, steps, at + 26000);
    assert.deepEqual(polls, [at, at + 25000]);
  } finally { await loop.stop(); }
});

test('a follow-up page lost to a network error retries at its backoff after fast polling ends', async t => {
  const homeFixture = setup(t), message = await delivery(homeFixture.transport, 1), gets = [];
  const relay = { async getMessages({ after }) {
    gets.push([after, clock.now()]);
    if (gets.length === 1) return { messages: [message], next_after: 1, has_more: true };
    if (gets.length === 2) throw { status: 0, code: 'timeout' };
    return { messages: [] };
  }, ack: async () => {} };
  const { home, clock, steps, poller } = receiverFixture(t, relay, homeFixture);
  const at = clock.now();
  updateHomeState(home, s => { s.transport.last_poll_at = s.transport.poll_attempt_at = at - 300000; });
  await poller.startFastPoll(keys.dev1.member_id, at + 70000);
  const loop = poller.start();
  try {
    await advanceTo(clock, steps, at + 24999);
    assert.deepEqual(gets, [[0, at], [1, at]]);
    await advanceTo(clock, steps, at + 26000);
    assert.deepEqual(gets, [[0, at], [1, at], [1, at + 25000]]);
  } finally { await loop.stop(); }
});

test('a hinted poll refused with Retry-After still retries when it ends after the hint socket closed', async t => {
  const polls = [], relay = { async getMessages() {
    polls.push(clock.now());
    if (polls.length === 1) throw { status: 429, code: 'rate_limited', retryAfterS: 19 };
    return { messages: [] };
  } };
  const { home, clock, steps, sockets, poller } = receiverFixture(t, relay);
  const at = clock.now();
  updateHomeState(home, s => {
    s.transport.last_poll_at = s.transport.poll_attempt_at = at - 300000;
    s.pairings[pairingId] = { pairing_id: pairingId, status: 'pending', expires_at: new Date(at + 10000).toISOString() };
  });
  const loop = poller.start();
  try {
    await steps.next();
    sockets[0].open();
    await advanceTo(clock, steps, at + 18999);
    assert.equal(sockets[0].closes, 1);
    assert.deepEqual(polls, [at]);
    await advanceTo(clock, steps, at + 20000);
    assert.deepEqual(polls, [at, at + 19000]);
  } finally { await loop.stop(); }
});

test('a hinted poll refused without Retry-After waits for a new hint instead of retrying every second', async t => {
  const polls = [], relay = { async getMessages() {
    polls.push(clock.now());
    if (polls.length === 1) throw { status: 429, code: 'rate_limited' };
    return { messages: [] };
  } };
  const { home, clock, steps, sockets, poller } = receiverFixture(t, relay);
  const at = clock.now();
  updateHomeState(home, s => {
    s.transport.last_poll_at = s.transport.poll_attempt_at = at - 300000;
    s.pairings[pairingId] = { pairing_id: pairingId, status: 'pending', expires_at: new Date(at + 600000).toISOString() };
  });
  const loop = poller.start();
  try {
    await steps.next();
    sockets[0].open();
    await advanceTo(clock, steps, at + 10000);
    assert.deepEqual(polls, [at]);
  } finally { await loop.stop(); }
});

const hangUntilAbort = signal => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));

test('a retry interrupted by shutdown keeps its early retry for the restarted receiver', async t => {
  const homeFixture = setup(t), message = await delivery(homeFixture.transport, 1), gets = [], fetching = Promise.withResolvers();
  const relay = { async getMessages({ after }, { signal }) {
    gets.push([after, clock.now()]);
    if (gets.length === 1) return { messages: [message], next_after: 1, has_more: true };
    if (gets.length === 2) throw { status: 0, code: 'timeout' };
    if (gets.length === 3) { fetching.resolve(); return hangUntilAbort(signal); }
    return { messages: [] };
  }, ack: async () => {} };
  const { home, clock, steps, poller } = receiverFixture(t, relay, homeFixture);
  const at = clock.now();
  updateHomeState(home, s => { s.transport.last_poll_at = s.transport.poll_attempt_at = at - 300000; });
  await poller.startFastPoll(keys.dev1.member_id, at + 100000);
  const first = poller.start();
  const advancing = advanceTo(clock, steps, at + 25000).catch(() => {});
  await fetching.promise;
  await first.stop(); await advancing;
  assert.deepEqual(gets, [[0, at], [1, at], [1, at + 25000]]);
  const retryAt = readHomeState(home).transport.poll_retry_at;
  assert.ok(retryAt < at + 300000);
  const restarted = createThinPoller({ home, transport: homeFixture.transport, self, relay, now: () => new Date(clock.now()),
    intervalS: 1800, sleep: steps.sleep, timers: clock.timers }).start();
  try {
    await advanceTo(clock, steps, retryAt + 1000);
    assert.deepEqual(gets.slice(3), [[1, retryAt]]);
  } finally { await restarted.stop(); }
});

test('a command wait stamped after a clock rollback cannot turn transient failures into back-to-back polls', async t => {
  const homeFixture = setup(t), polls = [], spinning = Promise.withResolvers();
  const relay = { async getMessages(query, { signal }) {
    polls.push(clock.now());
    if (polls.length > 2) { spinning.resolve(); return hangUntilAbort(signal); }
    throw { status: 0, code: 'timeout' };
  } };
  const { home, clock, steps, poller } = receiverFixture(t, relay, homeFixture);
  const at = clock.now(), sentAt = at + 3600000;
  updateHomeState(home, s => {
    s.transport.last_poll_at = s.transport.poll_attempt_at = at - 1800000;
    activateResponseWaits(s, [{ state: 'sent', sent_at: new Date(sentAt).toISOString(), response_waits: [{ kind: 'command',
      member_id: keys.dev1.member_id, public_key: keys.dev1.pk, command_id: 'one', version: 1, opened_at: sentAt, expires_at: null }] }], at);
  });
  const loop = poller.start();
  try {
    await Promise.race([steps.next(), spinning.promise]);
    assert.deepEqual(polls, [at]);
  } finally { await loop.stop(); }
});

test('receiver spends one retry budget across overlapping windows and renews it after eligibility ends', async t => {
  const polls = [], relay = { async getMessages() { polls.push(clock.now()); return { messages: [] }; } };
  const { home, clock, steps, sockets, poller } = receiverFixture(t, relay);
  const at = clock.now();
  await poller.startFastPoll(keys.dev1.member_id, at + 63000);
  const loop = poller.start();
  try {
    await steps.next();
    assert.equal(sockets.length, 1);
    for (const [index, retryMs] of [500, 1000].entries()) {
      sockets[index].error();
      const paused = await steps.next();
      clock.advance(retryMs - 1);
      assert.equal(sockets.length, index + 1);
      clock.advance(1);
      paused.resume();
      await steps.next();
      assert.equal(sockets.length, index + 2);
    }
    updateHomeState(home, s => {
      s.pairings[pairingId] = { pairing_id: pairingId, status: 'pending', expires_at: new Date(at + 6000).toISOString() };
    });
    sockets[2].error();
    let paused = await steps.next();
    clock.advance(at + 3000 - clock.now());
    paused.resume();
    paused = await steps.next();
    assert.equal(sockets.length, 3);
    clock.advance(3000);
    paused.resume();
    paused = await steps.next();
    assert.equal(sockets.length, 3);
    await poller.startFastPoll(keys.dev1.member_id, clock.now() + 62000);
    paused.resume();
    await steps.next();
    assert.equal(sockets.length, 4);
    assert.deepEqual(polls, [at]);
    assert.equal(readHomeState(home).transport.hub_revoked, undefined);
  } finally { await loop.stop(); }
  assert.ok(sockets.every(link => link.closes === 1));
  assert.equal(clock.pending.size, 0);
});

for (const overlap of [false, true]) test(`a 4403 during a slow drain is ${overlap ? 'kept across an overlapping trigger' : 'dropped when a new window opens after a gap'}`, async t => {
  const fetching = Promise.withResolvers(), page = Promise.withResolvers();
  const relay = { async getMessages() { fetching.resolve(); return page.promise; } };
  const { home, clock, steps, sockets, poller } = receiverFixture(t, relay);
  const at = clock.now();
  const openPairing = () => updateHomeState(home, s => {
    s.pairings[pairingId] = { pairing_id: pairingId, status: 'pending', expires_at: new Date(at + 60000).toISOString() };
  });
  await poller.startFastPoll(keys.dev1.member_id, at + 63000);
  const loop = poller.start();
  try {
    await fetching.promise;
    assert.equal(sockets.length, 1);
    sockets[0].open();
    sockets[0].peerClose(4403);
    clock.advance(1000);
    if (overlap) openPairing();
    clock.advance(2000);
    if (!overlap) openPairing();
    page.resolve({ messages: [] });
    await steps.next();
    assert.equal(sockets.length, overlap ? 1 : 2);
  } finally {
    page.resolve({ messages: [] });
    await loop.stop();
  }
  assert.ok(sockets.every(link => link.closes === 1));
  assert.equal(clock.pending.size, 0);
});

test('a retry skipped on a transient state read resumes at the next refresh with its attempt count', async t => {
  let failRead = false;
  const flaky = new Proxy(fs, { get(target, key) {
    if (key !== 'openSync') return target[key];
    return (...args) => {
      if (failRead && String(args[0]).endsWith('/state.json')) { failRead = false; throw Object.assign(new Error('fixture busy'), { code: 'EBUSY' }); }
      return target.openSync(...args);
    };
  } });
  const polls = [], relay = { async getMessages() { polls.push(clock.now()); return { messages: [] }; } };
  const { home, clock, steps, sockets, poller } = receiverFixture(t, relay, setup(t), { fs: flaky });
  const at = clock.now();
  updateHomeState(home, s => {
    s.pairings[pairingId] = { pairing_id: pairingId, status: 'pending', expires_at: new Date(at + 600000).toISOString() };
  });
  const loop = poller.start();
  try {
    await steps.next();
    assert.equal(sockets.length, 1);
    sockets[0].error();
    let paused = await steps.next();
    failRead = true;
    clock.advance(500);
    assert.equal(failRead, false);
    assert.equal(sockets.length, 1);
    paused.resume();
    paused = await steps.next();
    assert.equal(sockets.length, 2);
    sockets[1].error();
    paused.resume();
    paused = await steps.next();
    clock.advance(999);
    assert.equal(sockets.length, 2);
    clock.advance(1);
    assert.equal(sockets.length, 3);
    sockets[2].error();
    paused.resume();
    paused = await steps.next();
    clock.advance(120000);
    paused.resume();
    await steps.next();
    assert.equal(sockets.length, 3);
    assert.deepEqual(polls, [at]);
  } finally { await loop.stop(); }
  assert.ok(sockets.every(link => link.closes === 1));
  assert.equal(clock.pending.size, 0);
});

test('a bounded receiver recovers a dropped first-sync connection while join polling is still active', async t => {
  const fixture = setup(t), row = await delivery(fixture.transport, 1);
  let queued = false;
  const relay = {
    async getMessages() { return queued ? { messages: [row], next_after: 1 } : { messages: [] }; },
    async ack() {},
  };
  const { home, clock, steps, sockets, poller } = receiverFixture(t, relay, fixture);
  const start = clock.now();
  updateHomeState(home, s => { s.transport.last_poll_at = start; });
  await poller.startFastPoll(keys.dev1.member_id, start + 62_000);
  const loop = poller.start();
  try {
    await steps.next();
    sockets[0].open();
    sockets[0].message('first_sync');
    await steps.next();
    sockets[0].peerClose(1006);
    const paused = await steps.next();
    clock.advance(500);
    paused.resume();
    await steps.next();
    assert.equal(sockets.length, 2);
    const recovered = sockets[1];
    recovered.open();
    recovered.message('first_sync');
    await steps.next();

    clock.advance(2000);
    queued = true;
    recovered.message('changed');
    await steps.next();
    assert.equal(recovered.closes, 0);
    assert.equal(readHomeState(home).transport.acked_seq, 1);
  } finally { await loop.stop(); }
  assert.equal(clock.pending.size, 0);
});

test('a bounded receiver reconnects after join grace while the phone is still in first sync', async t => {
  const fixture = setup(t), row = await delivery(fixture.transport, 1);
  let queued = false;
  const relay = {
    async getMessages() { return queued ? { messages: [row], next_after: 1 } : { messages: [] }; },
    async ack() {},
  };
  const { home, clock, steps, sockets, poller } = receiverFixture(t, relay, fixture);
  const grace = clock.now() + 900_000;
  await poller.startFastPoll(keys.dev1.member_id, grace);
  updateHomeState(home, s => { s.transport.last_poll_at = clock.now(); });
  const loop = poller.start();
  try {
    await steps.next();
    const link = sockets[0];
    link.open();
    link.message('first_sync');
    link.send = () => link.message('pong');
    await steps.next();

    clock.advance(grace - clock.now() + 60_000);
    assert.equal(link.closes, 0);
    link.peerClose(1006);
    const paused = await steps.next();
    clock.advance(500);
    paused.resume();
    await steps.next();
    assert.equal(sockets.length, 2);

    queued = true;
    sockets[1].open();
    sockets[1].message('first_sync');
    assert.deepEqual(sockets[1].sent, ['ping']);
    await steps.next();
    assert.equal(readHomeState(home).transport.acked_seq, 1);

    sockets[1].peerClose(4403, 'first_sync_done');
    const polling = await steps.next();
    clock.advance(60_000);
    polling.resume();
    await steps.next();
    assert.equal(sockets.length, 2);
  } finally { await loop.stop(); }
  assert.equal(clock.pending.size, 0);
});

test('the last sync page leaves the open connection under relay control', async t => {
  const fixture = setup(t), row = await delivery(fixture.transport, 1, { type: 'sync', more: false });
  let gets = 0;
  const relay = { async getMessages() {
    return ++gets === 1 ? { messages: [row], next_after: 1 } : { messages: [] };
  }, ack: async () => {} };
  const { home, clock, steps, sockets, poller } = receiverFixture(t, relay, fixture);
  updateHomeState(home, s => { s.transport.last_poll_at = clock.now(); });
  await poller.startFastPoll(keys.dev1.member_id, clock.now() + 900000);
  const loop = poller.start();
  try {
    await steps.next();
    sockets[0].open();
    sockets[0].message('first_sync');
    await steps.next();
    assert.equal(readHomeState(home).transport.acked_seq, 1);
    assert.equal(sockets[0].closes, 0);
    sockets[0].peerClose(4403, 'first_sync_done');
    assert.equal(sockets[0].closes, 1);
    sockets[0].message('changed');
    sockets[0].error();
    const polling = await steps.next();
    clock.advance(polling.ms);
    polling.resume();
    await steps.next();
    assert.equal(gets, 1);
    assert.equal(sockets.length, 1);
  } finally { await loop.stop(); }
});

for (const firstSync of [false, true]) test(firstSync
  ? 'a first_sync connection stays open past join grace until 4403, then polls without redialing'
  : 'a healthy connection closes when join grace ends without first_sync', async t => {
  const polls = [], relay = { async getMessages() { polls.push(clock.now()); return { messages: [] }; } };
  const { home, clock, steps, sockets, poller } = receiverFixture(t, relay);
  const grace = clock.now() + 900_000;
  await poller.startFastPoll(keys.dev1.member_id, grace);
  clock.advance(839_000);
  const at = clock.now();
  updateHomeState(home, s => { s.transport.last_poll_at = at; });
  const loop = poller.start();
  try {
    await steps.next();
    const link = sockets[0];
    link.open();
    if (firstSync) link.message('first_sync');
    const idle = await steps.next();
    assert.deepEqual(polls, [at]);
    for (const elapsed of [30_000, 30_000, 1_000]) {
      clock.advance(elapsed);
      link.message('pong');
    }
    assert.equal(clock.now(), grace);
    assert.equal(link.closes, firstSync ? 0 : 1);
    idle.resume();
    let polling = await steps.next();
    if (firstSync) {
      assert.equal(link.closes, 0);
      link.message('changed');
      await steps.next();
      link.peerClose(4403);
      assert.equal(link.closes, 1);
      polling = await steps.next();
    }
    const caughtUp = firstSync ? [at, grace] : [at];
    assert.deepEqual(polls, caughtUp);

    clock.advance(60_000);
    polling.resume();
    const next = await steps.next();
    assert.equal(sockets.length, 1);
    assert.deepEqual(polls, caughtUp);
    const nextPoll = caughtUp.at(-1) + 1_800_000;
    clock.advance(nextPoll - clock.now());
    next.resume();
    await steps.next();
    assert.deepEqual(polls, [...caughtUp, nextPoll]);
    assert.equal(sockets.length, 1);
    assert.equal(clock.pending.size, 0);
  } finally { await loop.stop(); }
});

for (const [kind, size] of [["control", 10], ["data", 10], ["data", 180010]]) test(`unlisted ${kind} inner (${size} bytes) reaches the durable inbox before ACK`, async t => {
  const { home, transport } = setup(t), raw = JSON.stringify({ type: "future_data", extra: "x".repeat(size) });
  const envelope = await transport.seal({ hubId: identity.hub_id, from: keys.dev1.member_id, senderPrivateKey: b64uDecode(keys.dev1.sk),
    recipients: [{ memberId: self.memberId, publicKey: b64uDecode(keys.agent.pk) }], kind, plaintext: raw, msgId: messageId(1) });
  let acks = 0;
  const relay = { getMessages: async () => ({ messages: [{ ...envelope, seq: 1 }], next_after: 1 }), ack: async seq => {
    const record = createInbox(home).read()[0];
    assert.equal(record.kind, kind); assert.equal(record.type, "future_data");
    assert.ok(JSON.stringify(record.inner) === raw, "inner bytes changed");
    assert.equal(seq, 1); acks++;
  } };
  await createThinPoller({ home, transport, self, relay, now }).once();
  assert.equal(acks, 1); assert.equal(readHomeState(home).transport.acked_seq, 1);
});

test('one-shot receive waits for a CLI transaction before pruning', async t => {
  const { home, transport } = setup(t), transaction = acquireHomeLock(home, 'state');
  const timer = setTimeout(() => transaction.release(), 30);
  const relay = { getMessages: async () => ({ messages: [] }) };
  try { assert.equal((await createThinPoller({ home, transport, self, relay, now }).once()).pages, 1); }
  finally { clearTimeout(timer); transaction.release(); }
});

test('one-shot callers retry a short receiver lease and retain a full bounded cycle after acquisition', async t => {
  const { home, transport } = setup(t), lease = acquireHomeLock(home, 'receiver', { role: 'once' });
  const started = now().getTime(); let at = started, sleeps = 0;
  const poller = createThinPoller({ home, transport, self, relay: { getMessages: async () => ({ messages: [] }) },
    now: () => new Date(at), sleep: async ms => { at += ms; if (++sleeps === 150) lease.release(); },
    watchPairing: async ({ deadline }) => { assert.equal(deadline, at + 15000); },
  });
  try { assert.equal((await poller.once()).pages, 1); assert.equal(sleeps, 150); assert.equal(at - started, 15000); }
  finally { lease.release(); }
});

for (const abort of [false, true]) test(`one-shot lease retries respect ${abort ? 'cancellation' : 'an explicit deadline'}`, async t => {
  const { home, transport } = setup(t), lease = acquireHomeLock(home, 'receiver'), controller = new AbortController();
  let at = now().getTime(); const sleeps = [], deadline = at + 250;
  const poller = createThinPoller({ home, transport, self, relay: {}, now: () => new Date(at), sleep: async ms => {
    sleeps.push(ms); at += ms; if (abort) controller.abort();
  } });
  try {
    await assert.rejects(poller.once({ signal: controller.signal, deadline }), abort ? { name: 'AbortError' } : { code: 'home_locked' });
    assert.deepEqual(sleeps, abort ? [100] : [100, 100, 50]);
  } finally { lease.release(); }
});

test('one-shot pairing watcher receives the caller cancellation and bounded deadline', async t => {
  const { home, transport } = setup(t), controller = new AbortController();
  const deadline = now().getTime() + 500;
  const poller = createThinPoller({ home, transport, self, relay: {}, now, watchPairing: async context => {
    assert.equal(context.deadline, deadline);
    controller.abort(new Error('pairing watcher cancelled'));
    context.signal.throwIfAborted();
  } });
  await assert.rejects(poller.once({ signal: controller.signal, deadline }), /pairing watcher cancelled/);
});

for (const operation of ['once', 'ack']) test(`${operation} cancels a contended state snapshot before another read`, async t => {
  const { home, transport } = setup(t), controller = new AbortController();
  const reason = new DOMException('snapshot cancelled', 'AbortError');
  let armed = operation === 'ack', attempts = 0, calls = 0;
  const io = new Proxy(fs, { get(target, key) {
    if (key !== 'openSync') return target[key];
    return (path, ...args) => {
      if (armed && path === `${home}/state.json`) {
        attempts++;
        if (attempts === 1) setImmediate(() => controller.abort(reason));
        throw Object.assign(new Error('fixture snapshot contention'), { code: 'home_locked' });
      }
      return target.openSync(path, ...args);
    };
  } });
  const poller = createThinPoller({ home, transport, self, fs: io, now,
    watchPairing: async () => { armed = true; },
    relay: { getMessages: async () => { calls++; return { messages: [] }; }, ack: async () => { calls++; } },
  });
  await assert.rejects(operation === 'once' ? poller.once({ signal: controller.signal }) : poller.ack(0, { signal: controller.signal }), error => error === reason);
  assert.equal(attempts, 1); assert.equal(calls, 0);
  armed = false;
  assert.equal((await createThinPoller({ home, transport, self, now, relay: { getMessages: async () => ({ messages: [] }) } }).once()).pages, 1);
});

for (const confirmed of [true, false]) for (const failStore of [false, true]) test(`extended relay responses reach durable ${confirmed ? "inbox" : "hold"} before ACK${failStore ? " after a storage failure and restart" : ""}`, async t => {
  const { home, transport, pairing } = setup(t, { confirmed });
  let at = now().getTime(); const clock = () => new Date(at);
  const raws = ['{ "type":"sync", "v":999, "future":{"value":1e+2} }', '{ "type":"future", "future":[true,{"extra":null}] }'];
  const messages = await Promise.all(raws.map(async (raw, i) => {
    const row = await delivery(transport, i + 1, raw);
    return { ...row, received_at: "relay extension", delivery: { attempt: 1 }, recipients: row.recipients.map(r => ({ ...r, future: true })) };
  }));
  let acks = 0;
  const relay = createRelayClient({ baseUrl: "https://relay.example", token: "fixture-token", now: () => now().getTime(), fetch: async (_url, options) => {
    if (options.method === "GET") return Response.json({ messages, next_after: 2, has_more: false, future: { page: true }, queue: { hub_bytes: 1, sender_rows: 1, max_hub_bytes: 100, max_sender_rows: 100, as_of: now().toISOString(), future: true } });
    assert.deepEqual(JSON.parse(options.body), { up_to_seq: 2 });
    assert.deepEqual((confirmed ? createInbox(home).read() : createCipherFiles(home, "held").list()).map(r => r.seq), [1, 2]);
    acks++; return Response.json({ acked: 2, cursor: 2, future: { receipt: true } });
  } });
  if (failStore) {
    const io = confirmed ? diskFailure("writeSync", 1, /\.jsonl$/) : diskFailure("renameSync", 1, /\/held\/\./);
    await assert.rejects(createThinPoller({ home, transport, self, relay, now: clock, fs: io }).once(), { code: "ENOSPC" });
    assert.equal(acks, 0); assert.equal(readHomeState(home).transport.cursor, 0);
    at += 299999;
    assert.equal((await createThinPoller({ home, transport, self, relay, now: clock }).once()).reason, 'poll_floor');
    assert.equal(acks, 0); at++;
  }
  await createThinPoller({ home, transport, self, relay, now: clock }).once();
  assert.equal(acks, 1); assert.equal(readHomeState(home).transport.acked_seq, 2);
  assert.deepEqual(readHomeState(home).transport.events ?? [], []);
  if (!confirmed) {
    pairing.confirmFingerprint("m_dev_1", readHomeState(home).members.m_dev_1.fingerprint);
    await createThinPoller({ home, transport, self, relay, now: clock }).once();
    assert.equal(createCipherFiles(home, "held").list().length, 0);
  }
  assert.deepEqual(createInbox(home).read().map(r => r.inner), raws.map(raw => JSON.parse(raw)));
  const stored = fs.readFileSync(`${home}/inbox/2026-11-05.jsonl`, "utf8");
  for (const raw of raws) assert.ok(stored.includes(raw));
});

test("pair, hold, proof, confirmed reply, data and revocation preserve the whole lifecycle in one page", async t => {
  const home = fixture(t), transport = createThinTransport({ tablePath }); createHomeState(home, identity);
  const pairingId = `p_${"P".repeat(22)}`, secret = Buffer.alloc(16, 1).toString("base64url");
  fs.writeFileSync(`${home}/pairing.json`, JSON.stringify({ pairing_id: pairingId, pair_secret: secret }), { mode: 0o600 });
  updateHomeState(home, s => { s.pairings[pairingId] = { pairing_id: pairingId, status: "pending", expires_at: "2026-11-06T00:00:00Z" }; });
  const member = { member_id: "m_dev_1", role: "device", public_key: keys.dev1.pk, pairing_id: pairingId, joined_at: now().toISOString() };
  const rows = [
    { seq: 1, kind: "system", event: "member_joined", body: member },
    await delivery(transport, 2, { type: "sync", more: true, future: { keep: true } }),
    await delivery(transport, 3, { v: 1, type: "pair_proof", proof: pairProof(secret, identity.public_key, keys.dev1.pk) }),
    await delivery(transport, 4, { type: "sync", more: false }),
    await delivery(transport, 5, { v: 1, type: "unpair", reason: "user" }),
    { seq: 6, kind: "system", event: "member_revoked", body: { member_id: member.member_id } },
  ];
  let lists = 0, confirmed;
  const receive = transport.receive;
  transport.receive = async options => {
    if (options.envelope.msg_id === messageId(4)) {
      assert.deepEqual(createInbox(home).read().map(r => r.seq), [3, 2]);
      assert.equal(createCipherFiles(home, "held").list().length, 0);
      const state = readHomeState(home);
      assert.deepEqual(state.transport.fast_poll.devices, [member.member_id]);
      assert.equal(state.transport.fast_poll.until, now().getTime() + 840000);
      confirmed = createCipherFiles(home, "outbox").list().find(e => e.type === "confirmed");
      assert.equal(confirmed?.state, "pending");
      const parsed = await receive({ envelope: JSON.parse(confirmed.body), hubId: identity.hub_id,
        self: { memberId: member.member_id, privateKey: b64uDecode(keys.dev1.sk) }, senderKeyOf: () => b64uDecode(keys.agent.pk) });
      assert.deepEqual(parsed.inner, { v: 1, type: "confirmed" });
    }
    return receive(options);
  };
  const relay = { getMessages: async () => ({ messages: rows, next_after: 6 }),
    listMembers: async () => ({ members: ++lists === 1 ? [member] : [] }),
    ack: async seq => {
      assert.equal(seq, 6); assert.deepEqual(createInbox(home).read().map(r => r.seq), [3, 2, 4, 5]);
    } };
  await createThinPoller({ home, transport, self, relay, now }).once();
  assert.ok(confirmed); assert.equal(readHomeState(home).transport.acked_seq, 6);
  assert.equal(readHomeState(home).members.m_dev_1.state, "revoked");
  assert.equal(readHomeState(home).transport.fast_poll.devices.length, 0);
  assert.equal(createCipherFiles(home, "outbox").list().find(e => e.msg_id === confirmed.msg_id).code, "target_revoked");
  assert.equal(createThinPairing(home).trustedKey(member.member_id), null);
});

test("held seq1 reaches durable inbox before proof seq2 and revocation seq3 can be ACKed", async t => {
  const { home, transport } = setup(t, { confirmed: false }), proof = Buffer.alloc(32, 1).toString("base64url");
  updateHomeState(home, s => { s.members.m_dev_1.pair_proof = proof; });
  const messages = [await delivery(transport, 1), await delivery(transport, 2, { v: 1, type: "pair_proof", proof }),
    { seq: 3, kind: "system", event: "member_revoked", body: { member_id: "m_dev_1" } }];
  const relay = { getMessages: async () => ({ messages, next_after: 3 }), listMembers: async () => ({ members: [] }),
    ack: async seq => { assert.equal(seq, 3); assert.deepEqual(createInbox(home).read().map(r => r.seq), [2, 1]); } };
  await createThinPoller({ home, transport, self, relay, now }).once();
});

test("fingerprint confirmation resumes before a deferred poll and retries the exact confirmed envelope after restart", async t => {
  const { home, transport, pairing } = setup(t, { confirmed: false }); let at = now().getTime(), gets = 0;
  updateHomeState(home, s => {
    s.members.m_dev_1.join_grace_until = at + 900000;
    s.transport.last_poll_at = at; s.transport.next_poll_at = at + 300000;
  });
  pairing.confirmFingerprint("m_dev_1", readHomeState(home).members.m_dev_1.fingerprint);
  const bodies = [], relay = { getMessages: async () => { gets++; return { messages: [] }; }, postMessage: async body => {
    bodies.push(body); if (bodies.length === 1) throw { status: 0, code: "timeout" }; return { seq: 10 };
  } };
  const poller = () => createThinPoller({ home, transport, self, relay, now: () => new Date(at) });
  assert.equal((await poller().once()).deferred, true);
  const queue = createCipherFiles(home, "outbox");
  assert.equal(queue.list().length, 2); assert.deepEqual(queue.list().map(e => e.type), ["confirmed", "agent_info"]);
  assert.equal(readHomeState(home).transport.fast_poll.until, at + 840000); assert.equal(gets, 0);
  await createOutbox({ home, relay, now: () => new Date(at) }).flush();
  at = queue.list()[0].next_attempt_at;
  await poller().once();
  await createOutbox({ home, relay, now: () => new Date(at) }).flush();
  assert.equal(bodies.length, 3); assert.equal(bodies[0], bodies[1]);
  assert.equal(bodies[2], queue.list().find(e => e.type === "agent_info").body);
  assert.equal(queue.list().length, 2); assert.ok(queue.list().every(e => e.state === "sent"));
});

test("fingerprint confirmation during fetching releases held data before the revocation row", async t => {
  const { home, transport, pairing } = setup(t, { confirmed: false });
  const message = await delivery(transport, 1);
  const relay = { getMessages: async () => {
    createCipherFiles(home, "held").put({ msg_id: message.msg_id, seq: 1, from: message.from, kind: message.kind, body: transport.serialize(Object.fromEntries(Object.entries(message).filter(([key]) => key !== "seq"))), received_at: now().toISOString() });
    pairing.confirmFingerprint("m_dev_1", readHomeState(home).members.m_dev_1.fingerprint);
    return { messages: [{ seq: 2, kind: "system", event: "member_revoked", body: { member_id: "m_dev_1" } }], next_after: 2 };
  }, listMembers: async () => ({ members: [] }), ack: async () => { assert.deepEqual(createInbox(home).read().map(r => r.seq), [1]); } };
  await createThinPoller({ home, transport, self, relay, now }).once();
});

test("failed held release stops the page before revocation and recovers before ACK on restart", async t => {
  const { home, transport } = setup(t, { confirmed: false }), proof = Buffer.alloc(32, 1).toString("base64url");
  updateHomeState(home, s => { s.members.m_dev_1.pair_proof = proof; });
  const messages = [await delivery(transport, 1), await delivery(transport, 2, { v: 1, type: "pair_proof", proof }),
    { seq: 3, kind: "system", event: "member_revoked", body: { member_id: "m_dev_1" } }];
  let acks = 0, reconciliations = 0, at = now().getTime();
  const relay = { getMessages: async () => ({ messages, next_after: 3 }), listMembers: async () => { reconciliations++; return { members: [] }; },
    ack: async () => { acks++; assert.deepEqual(createInbox(home).read().map(r => r.seq), [2, 1]); } };
  await assert.rejects(createThinPoller({ home, transport, self, relay, now, fs: diskFailure("writeSync", 2, /\.jsonl$/) }).once(), { code: "ENOSPC" });
  assert.equal(acks, 0); assert.equal(reconciliations, 0); assert.equal(readHomeState(home).members.m_dev_1.state, "confirmed");
  assert.equal(createCipherFiles(home, "held").list().length, 1);
  assert.equal((await createThinPoller({ home, transport, self, relay, now }).once()).reason, 'poll_floor');
  at += 300000;
  await createThinPoller({ home, transport, self, relay, now: () => new Date(at) }).once();
  assert.equal(acks, 1); assert.equal(reconciliations, 1);
});

for (const messages of [null, [null], [{ seq: 2 }, { seq: 1 }], [{ seq: 1 }]]) test(`malformed page ${JSON.stringify(messages)} persists a retry floor across restart`, async t => {
  const { home, transport } = setup(t); let at = now().getTime(), gets = 0, acks = 0;
  updateHomeState(home, s => { s.transport.next_poll_at = at - 1; });
  const relay = { getMessages: async () => { gets++; return { messages, next_after: 9, has_more: true }; }, ack: async () => { acks++; } };
  const create = () => createThinPoller({ home, transport, self, relay, now: () => new Date(at) });
  await assert.rejects(create().once(), { code: "invalid_response" });
  assert.equal(readHomeState(home).transport.poll_retry_at, at + 300000);
  assert.equal((await create().once()).deferred, true); assert.equal(gets, 1); assert.equal(acks, 0);
  at += 299999; assert.equal((await create().once()).deferred, true);
  at++; await assert.rejects(create().once(), { code: "invalid_response" }); assert.equal(gets, 2);
});

test("continuous receive waits after a malformed page even with an expired next poll", async t => {
  const { home, transport } = setup(t); let gets = 0, slept;
  updateHomeState(home, s => { s.transport.next_poll_at = now().getTime() - 1; });
  let reached; const waiting = new Promise(r => { reached = r; });
  const loop = createThinPoller({ home, transport, self, now,
    relay: { getMessages: async () => { gets++; if (gets > 1) throw { code: "invalid_token" }; return { messages: null }; } },
    sleep: ms => { slept = ms; reached(); return new Promise(() => {}); } }).start();
  await Promise.race([waiting, loop.done]); await loop.stop();
  assert.equal(gets, 1); assert.equal(slept, 1000);
});

test("durable data/poison checkpoints precede ACK; restart retries ACK before polling", async t => {
  const { home, transport } = setup(t), valid = await delivery(transport, 2);
  let fail = true, at = now().getTime(); const calls = [];
  const relay = { getMessages: async () => { calls.push("get"); return { messages: [{ seq: 1, msg_id: "bad", kind: "data" }, valid], next_after: 2 }; }, ack: async seq => {
    calls.push(`ack${seq}`); assert.equal(createInbox(home).read().length, 1); assert.equal(readHomeState(home).transport.cursor, 2);
    if (fail) { fail = false; throw { status: 0, code: "timeout" }; }
  } };
  const create = () => createThinPoller({ home, transport, self, relay, now: () => new Date(at) });
  await assert.rejects(create().once()); assert.equal(readHomeState(home).transport.pending_ack.up_to_seq, 2);
  await create().once(); assert.equal(calls.length, 2);
  at += 1000; await create().once(); assert.deepEqual(calls.slice(0, 3), ["get", "ack2", "ack2"]);
  assert.equal(readHomeState(home).transport.acked_seq, 2);
  await assert.rejects(create().ack(3), { code: "unsafe_ack" });
});
for (const [operation, count, pattern] of [["writeSync", 1, /\.jsonl$/], ["fsyncSync", 1, /\.jsonl$/], ["renameSync", 2, /\.state\.json\./]]) test(`ACK never precedes ${operation} durability`, async t => {
  const { home, transport } = setup(t), message = await delivery(transport, 1); let acked = 0, at = now().getTime();
  const relay = { getMessages: async () => ({ messages: [message], next_after: 1 }), ack: async () => { acked++; } };
  const poller = createThinPoller({ home, transport, self, now, relay, fs: diskFailure(operation, count, pattern) });
  await assert.rejects(poller.once()); assert.equal(acked, 0);
  assert.equal((await createThinPoller({ home, transport, self, now, relay }).once()).reason, 'poll_floor');
  at += 300000;
  await createThinPoller({ home, transport, self, now: () => new Date(at), relay }).once(); assert.equal(acked, 1); assert.equal(createInbox(home).read().length, 1);
});
test("ACK Retry-After persists across restart and explicit ACK cannot bypass it", async t => {
  const { home, transport } = setup(t), message = await delivery(transport, 1); let at = now().getTime(), calls = 0;
  const relay = { getMessages: async () => ({ messages: [message], next_after: 1 }), ack: async () => { if (++calls === 1) throw { status: 429, retryAfterS: 120 }; } };
  const create = () => createThinPoller({ home, transport, self, now: () => new Date(at), relay });
  await assert.rejects(create().once()); await create().ack(1); assert.equal(calls, 1);
  at += 120000; await create().ack(1); assert.equal(calls, 2);
});

test("E11 Retry-After persists across restart and explicit ACK cannot bypass it", async t => {
  const { home, transport } = setup(t); let at = now().getTime(), acks = 0;
  updateHomeState(home, s => { s.transport.cursor = 1; });
  const relay = { getMessages: async () => { throw { status: 429, retryAfterS: 120 }; }, ack: async () => { acks++; } };
  const create = () => createThinPoller({ home, transport, self, now: () => new Date(at), relay });
  await assert.rejects(create().once(), { status: 429 });
  assert.equal((await create().ack(1)).deferred, true); assert.equal(acks, 0);
  at += 119999; assert.equal((await create().ack(1)).deferred, true); assert.equal(acks, 0);
  at++; assert.deepEqual(await create().ack(1), { acked_up_to: 1 }); assert.equal(acks, 1);
});

for (const intervalS of [300, 1800, 25]) test(`ACK timeout preserves successful fetch cadence ${intervalS} across restart`, async t => {
  const { home, transport } = setup(t), message = await delivery(transport, 1);
  let at = now().getTime(), gets = 0, acks = 0;
  const relay = { getMessages: async () => { gets++; return { messages: [message], next_after: 1 }; },
    ack: async () => { if (++acks === 1) throw { status: 0, code: "timeout" }; } };
  const create = () => createThinPoller({ home, transport, self, relay, now: () => new Date(at), intervalS: Math.max(300, intervalS) });
  if (intervalS === 25) await create().startFastPoll("m_dev_1", at + 900000);
  await assert.rejects(create().once({ operator: false }), { code: "timeout" });
  const fetchedAt = at, checkpoint = readHomeState(home).transport;
  assert.equal(checkpoint.last_poll_at, fetchedAt);
  assert.equal(checkpoint.next_poll_at, fetchedAt + intervalS * 1000);
  at += 1000; assert.equal((await create().once({ operator: false })).deferred, true);
  assert.equal(acks, 2); assert.equal(gets, 1);
  at = fetchedAt + intervalS * 1000 - 1; await create().once({ operator: false }); assert.equal(gets, 1);
  at++; await create().once({ operator: false }); assert.equal(gets, 2);
});

for (const restart of [false, true]) for (const [failure, retryMs] of [
  [{ status: 0, code: "timeout" }, 1000], [{ status: 429, retryAfterS: 120 }, 120000],
]) test(`continuous ACK ${failure.status === 429 ? "Retry-After" : "timeout"} retry wakes before the next poll${restart ? " after restart" : ""}`, async t => {
  const { home, transport } = setup(t), message = await delivery(transport, 1);
  const fetchedAt = now().getTime(), retryDue = fetchedAt + retryMs, acks = [];
  let at = fetchedAt, gets = 0, reached;
  const waiting = new Promise(resolve => { reached = resolve; });
  const relay = { getMessages: async () => { gets++; return { messages: [message], next_after: 1 }; },
    ack: async () => { acks.push(at); if (acks.length === 1) throw failure; } };
  const create = () => createThinPoller({ home, transport, self, relay, intervalS: 1800, now: () => new Date(at),
    sleep: async ms => {
      if (at < retryDue) { assert.equal(acks.length, 1); at += ms; return; }
      reached(); return new Promise(() => {});
    } });
  if (restart) await assert.rejects(create().once());
  const loop = create().start();
  try {
    await Promise.race([waiting, loop.done]);
    assert.deepEqual(acks, [fetchedAt, retryDue]);
    assert.equal(gets, 1);
    const checkpoint = readHomeState(home).transport;
    assert.equal(checkpoint.pending_ack, null); assert.equal(checkpoint.acked_seq, 1);
    assert.equal(checkpoint.next_poll_at, fetchedAt + 1800000);
  } finally { await loop.stop(); }
});

for (const held of [false, true]) for (const once of [false, true]) test(`${once ? "once deadline" : "shutdown"} cancels ${held ? "held" : "page"} member reconciliation before processing or ACK`, async t => {
  const { home, transport } = setup(t), pending = createCipherFiles(home, "held");
  const message = { seq: 1, kind: "system", event: "member_revoked", body: { member_id: "m_dev_1" } };
  if (held) {
    pending.put({ msg_id: messageId(1), seq: 1, from: "relay", kind: "system", legacy_state: "new", body: JSON.stringify(message) });
    updateHomeState(home, s => { s.transport.cursor = 1; s.transport.pending_ack = { up_to_seq: 1 }; });
  }
  const before = readHomeState(home).transport;
  let reached, finish, requestSignal, acks = 0;
  const started = new Promise(resolve => { reached = resolve; });
  const relay = createRelayClient({ baseUrl: "https://relay.example", token: "fixture-token", timeoutMs: 60000,
    now: () => now().getTime(), fetch: async (input, options) => {
      const url = new URL(input);
      if (url.pathname === "/v1/members") return new Promise((resolve, reject) => {
        requestSignal = options.signal;
        finish = () => resolve(Response.json({ members: [] }));
        requestSignal.addEventListener("abort", () => reject(requestSignal.reason), { once: true });
        reached();
      });
      if (options.method === "POST") { acks++; return Response.json({ acked: 1, cursor: 1 }); }
      return Response.json({ messages: [message], next_after: 1 });
    } });
  if (once) t.mock.timers.enable({ apis: ["setTimeout"] });
  const poller = createThinPoller({ home, transport, self, relay, now });
  const loop = once ? null : poller.start();
  const result = (once ? poller.once() : loop.done).then(value => ({ value }), error => ({ error }));
  try {
    await started;
    if (once) t.mock.timers.tick(15000);
    else loop.stop();
    assert.equal(requestSignal.aborted, true);
    const outcome = await result;
    if (once) assert.equal(outcome.error?.name, "AbortError");
    else assert.equal(outcome.value?.reason, "stopped");
    assert.equal(acks, 0);
    assert.equal(readHomeState(home).members.m_dev_1.state, "confirmed");
    assert.equal(readHomeState(home).transport.cursor, before.cursor);
    assert.deepEqual(readHomeState(home).transport.pending_ack, before.pending_ack);
    assert.equal(pending.list().length, held ? 1 : 0);
    await createThinPoller({ home, transport, self, now, relay: { getMessages: async () => ({ messages: [] }), listMembers: async () => ({ members: [{ member_id: "m_dev_1" }] }), ack: async () => {} } }).once();
  } finally {
    finish?.(); await loop?.stop(); await result;
  }
});

test("receiver lease, advertised first-sync cadence, heartbeat hook and shutdown", async t => {
  const { home, transport } = setup(t); let at = now().getTime(), advertised, beats = 0, wake;
  const relay = { getMessages: async (_, options) => { advertised = options.pollIntervalS; return { messages: [] }; }, ack: async () => {} };
  const poller = createThinPoller({ home, transport, self, relay, now: () => new Date(at), heartbeat: async () => { beats++; }, sleep: () => new Promise(r => { wake = r; }) });
  await poller.startFastPoll("m_dev_1", at + 900000);
  const loop = poller.start(); await new Promise(r => setTimeout(r, 20));
  assert.equal(advertised, 300); assert.equal(beats, 1);
  assert.equal(readHomeState(home).transport.next_poll_at, at + 25000);
  assert.throws(() => createThinPoller({ home, transport, self, relay, now }).start(), { code: "home_locked" });
  const stopped = loop.stop(); wake?.(); await stopped;
  await createThinPoller({ home, transport, self, relay, now }).once();
});

for (const [operation, count, pattern] of [["writeSync", 2, /\.state\.json\./], ["fsyncSync", 2, /\.state\.json\./], ["renameSync", 3, /\.state\.json\./], ["fsyncSync", 3, /\.state\.json\./], ["writeSync", 4, /\.state\.json\./], ["fsyncSync", 4, /\.state\.json\./], ["renameSync", 4, /\.state\.json\./]]) test(`checkpoint/ACK intent ${operation} ${count} failure is retryable`, async t => {
  const { home, transport } = setup(t), message = await delivery(transport, 1); let acked = 0, at = now().getTime();
  const relay = { getMessages: async () => ({ messages: [message], next_after: 1 }), ack: async () => { acked++; } };
  await assert.rejects(createThinPoller({ home, transport, self, relay, now, fs: diskFailure(operation, count, pattern) }).once());
  assert.equal(acked, 0);
  at += 300000;
  await createThinPoller({ home, transport, self, relay, now: () => new Date(at) }).once();
  assert.equal(acked, 1); assert.equal(createInbox(home).read().length, 1);
});

test("successful remote ACK with failed local commit retries the same checkpoint after restart", async t => {
  const { home, transport } = setup(t), message = await delivery(transport, 1); const acks = [];
  const relay = { getMessages: async () => ({ messages: [message], next_after: 1 }), ack: async seq => { acks.push(seq); } };
  await assert.rejects(createThinPoller({ home, transport, self, relay, now, fs: diskFailure("renameSync", 5, /\.state\.json\./) }).once());
  assert.deepEqual(acks, [1]); assert.equal(readHomeState(home).transport.pending_ack.up_to_seq, 1);
  await createThinPoller({ home, transport, self, relay, now }).once();
  assert.deepEqual(acks, [1, 1]); assert.equal(createInbox(home).read().length, 1);
});

test("encrypted hold failure prevents ACK; replay keeps the first durable receive timestamp", async t => {
  const { home, transport } = setup(t, { confirmed: false }), message = await delivery(transport, 1); let acks = 0, at = now().getTime();
  const relay = { getMessages: async () => ({ messages: [message], next_after: 1 }), ack: async () => { acks++; } };
  await assert.rejects(createThinPoller({ home, transport, self, relay, now, fs: diskFailure("renameSync", 1, /\/held\/\./) }).once());
  assert.equal(acks, 0);
  assert.equal((await createThinPoller({ home, transport, self, relay, now }).once()).reason, 'poll_floor');
  at += 300000;
  await assert.rejects(createThinPoller({ home, transport, self, relay, now: () => new Date(at), fs: diskFailure("renameSync", 2, /\.state\.json\./) }).once());
  assert.equal(acks, 0); const first = createCipherFiles(home, "held").list()[0].received_at;
  at += 300000;
  await createThinPoller({ home, transport, self, relay, now: () => new Date(at) }).once();
  assert.equal(acks, 1); assert.equal(createCipherFiles(home, "held").list()[0].received_at, first);
});

test("startup pruning touches only thin inbox; poll retry and cadence survive restart", async t => {
  const { home, transport } = setup(t); let at = now().getTime(), gets = 0;
  const bytes = Buffer.from("legacy fixture"); fs.writeFileSync(`${home}/agent.db`, bytes, { mode: 0o600 });
  createInbox(home).append({ seq: 1, from: "m_dev_1", kind: "control", type: "future", received_at: "2026-10-01T00:00:00Z", inner: { type: "future" } });
  const relay = { getMessages: async () => { if (++gets === 1) throw { status: 429, retryAfterS: 400 }; return { messages: [] }; } };
  const create = () => createThinPoller({ home, transport, self, relay, now: () => new Date(at) });
  await assert.rejects(create().once()); at += 399000; await create().once(); assert.equal(gets, 1);
  at += 1000; await create().once(); assert.equal(gets, 2);
  assert.deepEqual(fs.readFileSync(`${home}/agent.db`), bytes); assert.equal(createInbox(home).read().length, 0);
  at += 1000; await create().once(); assert.equal(gets, 2);
});

for (const mode of ['once', 'start']) test(`idle history stays intact until receive ${mode} prunes before polling`, async t => {
  const { home, transport } = setup(t), inbox = createInbox(home);
  let at = now().getTime();
  for (const [seq, received_at] of [[1, '2026-10-06T12:00:00Z'], [2, '2026-10-07T12:00:00Z'], [3, now().toISOString()]]) {
    inbox.append({ seq, from: 'm_dev_1', kind: 'control', type: 'future', received_at, inner: { type: 'future' } });
  }
  const path = `${home}/inbox/2026-10-06.jsonl`, original = fs.readFileSync(path);
  const boundaryPath = `${home}/inbox/2026-10-07.jsonl`, boundary = fs.readFileSync(boundaryPath);
  at += 86400000;
  assert.deepEqual(createInbox(home).read().map(r => r.seq), [1, 2, 3]);
  const observed = []; let reached;
  const sleeping = new Promise(resolve => { reached = resolve; });
  const poller = createThinPoller({ home, transport, self, now: () => new Date(at),
    relay: { getMessages: async () => {
      observed.push({ expiredFileExists: fs.existsSync(path), seqs: createInbox(home).read().map(r => r.seq),
        boundaryUnchanged: fs.readFileSync(boundaryPath).equals(boundary) });
      return { messages: [] };
    } },
    sleep: () => { reached(); return new Promise(() => {}); },
  });
  assert.ok(fs.readFileSync(path).equals(original));
  if (mode === 'once') assert.equal((await poller.once()).pages, 1);
  else {
    const loop = poller.start();
    try { await Promise.race([sleeping, loop.done]); }
    finally { await loop.stop(); }
  }
  assert.deepEqual(observed, [{ expiredFileExists: false, seqs: [2, 3], boundaryUnchanged: true }]);
  assert.equal(fs.existsSync(path), false);
  assert.deepEqual(inbox.read().map(r => r.seq), [2, 3]);
});

test("continuous receive prunes daily during long polling backoff and preserves boundary lines", async t => {
  const { home, transport } = setup(t); let at = now().getTime(), sleeps = 0, reached;
  const waiting = new Promise(resolve => { reached = resolve; }), inbox = createInbox(home);
  const bytes = Buffer.from("legacy fixture"); fs.writeFileSync(`${home}/agent.db`, bytes, { mode: 0o600 });
  for (const [seq, received_at] of [[1, "2026-10-07T11:59:59Z"], [2, "2026-10-07T12:00:00Z"], [3, now().toISOString()]]) {
    inbox.append({ seq, from: "m_dev_1", kind: "control", type: "future", received_at, inner: { type: "future", keep: true } });
  }
  const boundary = fs.readFileSync(`${home}/inbox/2026-10-07.jsonl`, "utf8").split("\n")[1] + "\n";
  updateHomeState(home, s => { s.transport.poll_retry_at = at + 3 * 86400000; });
  const loop = createThinPoller({ home, transport, self, now: () => new Date(at), relay: { getMessages: async () => { assert.fail("backoff must prevent polling"); } },
    sleep: async () => { if (++sleeps === 1) { at += 86400000; return; } reached(); return new Promise(() => {}); } }).start();
  try {
    await Promise.race([waiting, loop.done]);
    assert.deepEqual(inbox.read().map(r => r.seq), [2, 3]);
    assert.equal(fs.readFileSync(`${home}/inbox/2026-10-07.jsonl`, "utf8"), boundary);
    assert.deepEqual(fs.readFileSync(`${home}/agent.db`), bytes);
  } finally { await loop.stop(); }
});

test("first-sync completion ends fast polling and a stalled heartbeat/outbox cannot block receipt", async t => {
  const { home, transport } = setup(t), message = await delivery(transport, 1, { type: "sync", more: false });
  let resolveBackground, stopWait, polled, gets = 0; const cadences = [];
  const completed = new Promise(r => { polled = r; });
  const stalled = new Promise(r => { resolveBackground = r; });
  const relay = { getMessages: async (_, opts) => { cadences.push(opts.pollIntervalS); gets++; return { messages: [message], next_after: 1 }; }, ack: async () => {} };
  const poller = createThinPoller({ home, transport, self, relay, now, heartbeat: () => stalled, outbox: { flush: () => stalled }, sleep: () => { polled(); return new Promise(r => { stopWait = r; }); } });
  await poller.startFastPoll("m_dev_1", now().getTime() + 900000);
  const loop = poller.start();
  try {
    await Promise.race([completed, loop.done]);
    assert.equal(gets, 1); assert.equal(createInbox(home).read().length, 1); assert.equal(cadences[0], 300);
    assert.equal(readHomeState(home).transport.poll_interval_s, 300);
    assert.deepEqual(readHomeState(home).transport.fast_poll.devices, []);
  } finally { resolveBackground(); const stopped = loop.stop(); stopWait?.(); await stopped; }
});

test("once drives heartbeat and outbox independently; shutdown cancels a stalled heartbeat", async t => {
  const { home, transport } = setup(t); let beats = 0, sends = 0;
  const relay = { getMessages: async () => ({ messages: [] }) };
  const poller = createThinPoller({ home, transport, self, relay, now, heartbeat: async () => { beats++; }, outbox: { flush: async () => { sends++; } } });
  await poller.once(); await poller.once(); assert.equal(beats, 1); assert.equal(sends, 2);
  updateHomeState(home, s => { s.transport.heartbeat_day = null; });
  let started; const reached = new Promise(r => { started = r; });
  const loop = createThinPoller({ home, transport, self, relay, now, heartbeat: () => { started(); return new Promise(() => {}); } }).start();
  await reached; await loop.stop();
});

test("member reconciliation 429 cannot ACK or lose its deadline on restart", async t => {
  const { home, transport } = setup(t); let at = now().getTime(), calls = 0, acks = 0;
  const message = { seq: 1, kind: "system", event: "member_revoked", body: { member_id: "m_dev_1" } };
  const relay = { getMessages: async () => ({ messages: [message], next_after: 1 }), listMembers: async () => { if (++calls === 1) throw { status: 429, retryAfterS: 120 }; return { members: [] }; }, ack: async () => { acks++; } };
  const poller = () => createThinPoller({ home, transport, self, relay, now: () => new Date(at) });
  await assert.rejects(poller().once()); await poller().once(); assert.equal(acks, 0); assert.equal(calls, 1);
  at += 120000; assert.equal((await poller().once()).reason, 'poll_floor'); assert.equal(calls, 1); assert.equal(acks, 0);
  at += 180000; await poller().once(); assert.equal(calls, 2); assert.equal(acks, 1);
});

test("migrated system reconciliation retains its ciphertext and Retry-After across restart", async t => {
  const { home, transport } = setup(t), held = createCipherFiles(home, "held"); let at = now().getTime(), lists = 0, acks = 0;
  const message = { seq: 1, kind: "system", event: "member_revoked", body: { member_id: "m_dev_1" } };
  held.put({ msg_id: messageId(1), seq: 1, from: "relay", kind: "system", legacy_state: "new", body: JSON.stringify(message) });
  updateHomeState(home, s => { s.transport.cursor = 1; s.transport.pending_ack = { up_to_seq: 1 }; });
  const relay = { listMembers: async () => { if (++lists === 1) throw { status: 429, retryAfterS: 120 }; return { members: [] }; },
    getMessages: async () => ({ messages: [] }), ack: async () => { acks++; assert.equal(held.list().length, 0); } };
  const create = () => createThinPoller({ home, transport, self, relay, now: () => new Date(at) });
  await assert.rejects(create().once()); assert.equal(held.list().length, 1);
  assert.equal((await create().once()).deferred, true); assert.equal(lists, 1); assert.equal(acks, 0);
  at += 120000; await create().once(); assert.equal(lists, 2); assert.equal(acks, 1);
  assert.equal(readHomeState(home).members.m_dev_1.state, "revoked");
});

test("malformed envelopes make progress while an unexplained cursor jump cannot be ACKed", async t => {
  const { home, transport } = setup(t); let acks = 0, at = now().getTime();
  const clock = () => new Date(at);
  const valid = await delivery(transport, 2);
  const relay = { getMessages: async () => ({ messages: [null, { kind: "data" }, valid], next_after: 2 }), ack: async () => { acks++; } };
  await createThinPoller({ home, transport, self, relay, now: clock }).once();
  assert.equal(acks, 1); assert.equal(createInbox(home).read().length, 1);
  assert.ok(readHomeState(home).transport.events.some(e => e.status === "poison" && e.code === "malformed" && e.count === 2));
  at += 300000;
  relay.getMessages = async () => ({ messages: [await delivery(transport, 3)], next_after: 100 });
  await assert.rejects(createThinPoller({ home, transport, self, relay, now: clock }).once(), { code: "invalid_response" });
  assert.equal(acks, 1); assert.equal(readHomeState(home).transport.cursor, 2);
});

test("migrated retry deadlines protect explicit ACK as well as polling", async t => {
  const { home, transport } = setup(t); let at = now().getTime(), acks = 0;
  updateHomeState(home, s => {
    s.transport.cursor = 5; s.transport.pending_ack = { up_to_seq: 5 };
    s.transport.poll_progress = { retry_after_until: at + 120000 };
  });
  const relay = { ack: async () => { acks++; } };
  await createThinPoller({ home, transport, self, relay, now: () => new Date(at) }).ack(5);
  assert.equal(acks, 0); at += 120000;
  await createThinPoller({ home, transport, self, relay, now: () => new Date(at) }).ack(5);
  assert.equal(acks, 1);
});

test("migrated next poll defers E11 across restart without delaying a durable ACK or background work", async t => {
  const { home, transport } = setup(t); let at = now().getTime(), beats = 0, sends = 0;
  const due = at + 120000, calls = [];
  updateHomeState(home, s => {
    s.transport.cursor = 5; s.transport.pending_ack = { up_to_seq: 5 };
    s.transport.poll_progress = { next_poll_at: due };
  });
  const relay = { ack: async () => { calls.push("ack"); }, getMessages: async () => { calls.push("get"); return { messages: [] }; } };
  const create = () => createThinPoller({ home, transport, self, relay, now: () => new Date(at),
    heartbeat: async () => { beats++; }, outbox: { flush: async () => { sends++; } } });
  assert.equal((await create().once()).deferred, true);
  assert.deepEqual(calls, ["ack"]); assert.equal(beats, 1); assert.equal(sends, 1);
  at = due - 1; assert.equal((await create().once()).deferred, true); assert.deepEqual(calls, ["ack"]);
  at = due; await create().once(); assert.deepEqual(calls, ["ack", "get"]);
  at++; assert.equal((await create().once()).deferred, true); assert.equal(calls.length, 2);
  at = due + 300000; await create().once(); assert.equal(calls.length, 3);
});

test("continuous receive sleeps until the migrated first poll deadline", async t => {
  const { home, transport } = setup(t); let at = now().getTime(), gets = 0, reached;
  const due = at + 2000, waiting = new Promise(resolve => { reached = resolve; });
  updateHomeState(home, s => { s.transport.poll_progress = { next_poll_at: due }; });
  const loop = createThinPoller({ home, transport, self, now: () => new Date(at),
    relay: { getMessages: async () => { assert.equal(at, due); gets++; return { messages: [] }; } },
    sleep: async ms => {
      if (at < due) { assert.equal(gets, 0); at += ms; return; }
      reached(); return new Promise(() => {});
    } }).start();
  try { await Promise.race([waiting, loop.done]); assert.equal(gets, 1); }
  finally { await loop.stop(); }
});

for (const retry of ["retry_after_until", "poll_retry_at", "ack_retry_at", "poll_progress.retry_after_until", "poll_progress.retry_at"]) test(`migrated ${retry} defers pending ACK and fetch across restart`, async t => {
  const { home, transport } = setup(t); let at = now().getTime(); const calls = [];
  updateHomeState(home, s => {
    s.transport.cursor = 5; s.transport.pending_ack = { up_to_seq: 5 };
    if (retry.startsWith("poll_progress.")) s.transport.poll_progress = { [retry.split(".")[1]]: at + 120000 };
    else s.transport[retry] = String(at + 120000);
  });
  const relay = { ack: async seq => { calls.push(`ack${seq}`); }, getMessages: async () => { calls.push("get"); return { messages: [] }; } };
  const create = () => createThinPoller({ home, transport, self, relay, now: () => new Date(at) });
  assert.equal((await create().ack(5)).deferred, true);
  assert.equal((await create().once()).deferred, true);
  assert.deepEqual(calls, []); assert.equal(readHomeState(home).transport.pending_ack.up_to_seq, 5);
  at += 120000; await create().once();
  assert.deepEqual(calls, ["ack5", "get"]);
});

test("a page without a sequence checkpoint cannot advance or ACK", async t => {
  const { home, transport } = setup(t); let acks = 0;
  const relay = { getMessages: async () => ({ messages: [null, { kind: "data" }], next_after: 10 }), ack: async () => { acks++; } };
  await assert.rejects(createThinPoller({ home, transport, self, relay, now }).once(), { code: "invalid_response" });
  assert.equal(acks, 0); assert.equal(readHomeState(home).transport.cursor, 0);
});

for (const intervalS of [300, 1800, 86400]) test(`fast polls advertise configured E11 cadence ${intervalS} on every page and restart`, async t => {
  const { home, transport } = setup(t), message = await delivery(transport, 1);
  let at = now().getTime(); const advertised = [];
  const relay = createRelayClient({ baseUrl: "https://relay.example", token: "fixture-token", now: () => at, fetch: async (input, options) => {
    const url = new URL(input);
    if (options.method === "POST") return Response.json({ acked: 1, cursor: 1 });
    const interval = url.searchParams.get("poll_interval_s");
    assert.match(interval, /^[0-9]+$/);
    assert.ok(Number(interval) >= 300 && Number(interval) <= 86400);
    advertised.push(Number(interval));
    return Response.json(advertised.length === 1 ? { messages: [message], next_after: 1, has_more: true } : { messages: [] });
  } });
  const create = () => createThinPoller({ home, transport, self, relay, intervalS, now: () => new Date(at) });
  await create().startFastPoll("m_dev_1", at + 900000);
  await create().once();
  assert.deepEqual(advertised, [intervalS, intervalS]);
  assert.equal(readHomeState(home).transport.poll_interval_s, intervalS);
  assert.equal(readHomeState(home).transport.next_poll_at, at + 25000);
  at += 24999; assert.equal((await create().once()).deferred, true);
  at++; await create().once();
  assert.deepEqual(advertised, [intervalS, intervalS, intervalS]);
  at = readHomeState(home).transport.fast_poll.until;
  await create().once();
  assert.equal(advertised.at(-1), intervalS);
  assert.equal(readHomeState(home).transport.next_poll_at, at + intervalS * 1000);
});

test("poll cadence rejects values outside the E11 contract", t => {
  const { home, transport } = setup(t);
  for (const intervalS of [0, 25, 299, 86401, 300.5, NaN, Infinity]) {
    assert.throws(() => createThinPoller({ home, transport, self, relay: {}, intervalS }), { code: "invalid_input" });
  }
});

test("fast scheduling preserves a poll Retry-After across restart", async t => {
  const { home, transport } = setup(t); let at = now().getTime(), gets = 0;
  const relay = { getMessages: async (_, options) => {
    assert.equal(options.pollIntervalS, 1800);
    if (++gets === 1) throw { status: 429, retryAfterS: 120 };
    return { messages: [] };
  } };
  const create = () => createThinPoller({ home, transport, self, relay, intervalS: 1800, now: () => new Date(at) });
  await create().startFastPoll("m_dev_1", at + 900000);
  await assert.rejects(create().once());
  at += 119999; assert.equal((await create().once()).deferred, true); assert.equal(gets, 1);
  at++; await create().once(); assert.equal(gets, 2);
  assert.equal(readHomeState(home).transport.next_poll_at, at + 25000);
});

for (const intervalS of [300, 1800]) test(`operator once uses the real floor independently of ${intervalS}s cadence and restart`, async t => {
  const { home, transport } = setup(t); let at = now().getTime(), calls = 0;
  const create = () => createThinPoller({ home, transport, self, intervalS, now: () => new Date(at),
    relay: { getMessages: async () => { calls++; return { messages: [] }; } } });
  await create().once(); const first = at;
  at = first + 299999;
  assert.deepEqual(await create().once(), { deferred: true, reason: 'poll_floor', next_poll_at: first + 300000 });
  assert.equal(calls, 1);
  at++; assert.equal((await create().once()).pages, 1); assert.equal(calls, 2);
  assert.equal(readHomeState(home).transport.next_poll_at, at + intervalS * 1000);
});

test('response activation brings background cadence forward and expiry restores it without polling early', async t => {
  const { home, transport } = setup(t); let at = now().getTime(), calls = 0;
  const send = createGenericSender({ home, transport, self, now: () => new Date(at) });
  const relay = { getMessages: async () => { calls++; return { messages: [] }; }, postMessage: async () => ({ seq: 1 }) };
  const create = () => createThinPoller({ home, transport, self, relay, intervalS: 1800, now: () => new Date(at) });
  await create().once(); const first = at;
  const expiry = first + 86400000;
  await send({ type: 'diagnostics_request', innerText: JSON.stringify({ v: 1, type: 'diagnostics_request', request_ref: '1'.repeat(32), created_at: now().toISOString(), expires_at: new Date(expiry).toISOString() }) });
  assert.equal((await create().once({ operator: false })).reason, 'poll_floor');
  await createOutbox({ home, relay, now: () => new Date(at) }).flush();
  at = first + 299999;
  assert.deepEqual(await create().once({ operator: false }), { deferred: true, reason: 'poll_floor', next_poll_at: first + 300000 });
  at++; await create().once({ operator: false }); assert.equal(calls, 2);
  at = expiry - 300000;
  await create().once({ operator: false });
  assert.equal(calls, 3);
  assert.equal(readHomeState(home).transport.next_poll_at, expiry);
  at = expiry;
  assert.deepEqual(await create().once({ operator: false }), { deferred: true, reason: 'cadence', next_poll_at: expiry + 1500000 });
  assert.equal(Object.keys(readHomeState(home).transport.response_waits).length, 0);
});

test('operator bypasses transient backoff after floor but persists authoritative Retry-After beyond it', async t => {
  const { home, transport } = setup(t); let at = now().getTime(), calls = 0;
  const relay = { getMessages: async () => { if (++calls === 1) throw { status: 0 }; if (calls === 2) throw { status: 429, retryAfterS: 500 }; return { messages: [] }; } };
  const create = () => createThinPoller({ home, transport, self, relay, intervalS: 1800, now: () => new Date(at) });
  await assert.rejects(create().once());
  at += 300000; await assert.rejects(create().once());
  const retry = at + 500000;
  at += 300000;
  assert.deepEqual(await create().once(), { deferred: true, reason: 'retry_after', next_poll_at: retry });
  at = retry - 1;
  assert.deepEqual(await create().once(), { deferred: true, reason: 'retry_after', next_poll_at: retry });
  assert.equal(calls, 2); at = retry; await create().once(); assert.equal(calls, 3);
});

test('operator reports the poll floor when Retry-After expires sooner', async t => {
  const { home, transport } = setup(t), message = await delivery(transport, 1);
  const first = now().getTime();
  let at = first, gets = 0, acks = 0;
  const relay = {
    getMessages: async () => ++gets === 1 ? { messages: [message], next_after: 1 } : { messages: [] },
    ack: async () => { if (++acks === 1) throw { status: 429, retryAfterS: 60 }; },
  };
  const create = () => createThinPoller({ home, transport, self, relay, intervalS: 1800, now: () => new Date(at) });
  await assert.rejects(create().once(), { status: 429 });
  const deferred = await create().once();
  assert.deepEqual(deferred, { deferred: true, reason: 'retry_after', next_poll_at: first + 300000 });
  assert.equal(gets, 1);
  assert.equal(acks, 1);
  at = deferred.next_poll_at;
  assert.equal((await create().once()).pages, 1);
  assert.equal(gets, 2);
  assert.equal(acks, 2);
});

test('operator reports pending ACK eligibility before resuming pagination after reconciliation', async t => {
  const { home, transport } = setup(t), held = createCipherFiles(home, 'held');
  const first = now().getTime(), floor = first + 300000, calls = [];
  let at = first;
  const message = { seq: 1, kind: 'system', event: 'member_revoked', body: { member_id: 'm_dev_1' } };
  held.put({ msg_id: messageId(1), seq: 1, from: 'relay', kind: 'system', legacy_state: 'new', body: JSON.stringify(message) });
  updateHomeState(home, s => {
    s.transport.cursor = 1;
    s.transport.pagination_after = 1;
    s.transport.pending_ack = { up_to_seq: 1 };
    s.transport.last_poll_at = first;
  });
  const relay = {
    listMembers: async () => {
      calls.push('list');
      if (calls.length === 1) throw { status: 503, retryAfterS: 60 };
      return { members: [] };
    },
    ack: async seq => { calls.push(`ack:${seq}`); },
    getMessages: async ({ after }) => { calls.push(`get:${after}`); return { messages: [] }; },
  };
  const create = () => createThinPoller({ home, transport, self, relay, intervalS: 1800, now: () => new Date(at) });
  await assert.rejects(create().once(), { status: 503 });
  assert.deepEqual(await create().once(), { deferred: true, reason: 'retry_after', next_poll_at: floor });
  assert.deepEqual(calls, ['list']);
  at = first + 60000;
  assert.deepEqual(await create().once(), { deferred: true, reason: 'poll_floor', next_poll_at: floor });
  assert.deepEqual(calls, ['list', 'list']);
  at = floor;
  assert.equal((await create().once()).pages, 1);
  assert.deepEqual(calls, ['list', 'list', 'ack:1', 'get:1']);
});

test('capped pagination resumes after restart without borrowing eligibility from an empty page', async t => {
  const { home, transport } = setup(t); let calls = 0;
  const message = await delivery(transport, 1);
  const relay = { getMessages: async () => { calls++; return calls === 1 ? { messages: [message], next_after: 1, has_more: true } : { messages: [], next_after: 1, has_more: true }; }, ack: async () => {} };
  const create = () => createThinPoller({ home, transport, self, relay, now, intervalS: 1800, maxPages: 1 });
  await create().once(); await create().once(); assert.equal(calls, 2);
  assert.equal((await create().once()).reason, 'poll_floor'); assert.equal(calls, 2);
});

test('simultaneous waiter, operator and receiver share the E11 gate', async t => {
  const { home, transport } = setup(t); let calls = 0, release, started;
  const reached = new Promise(r => { started = r; });
  const relay = { getMessages: async () => { calls++; started(); return new Promise(r => { release = () => r({ messages: [] }); }); } };
  const create = () => createThinPoller({ home, transport, self, relay, now });
  const waiter = create().once({ operator: false }); await reached;
  const operator = create().once();
  assert.throws(() => create().start(), { code: 'home_locked' });
  release(); await waiter; assert.equal((await operator).reason, 'poll_floor'); assert.equal(calls, 1);
  const loop = create().start(); await new Promise(r => setTimeout(r, 20)); await loop.stop(); assert.equal(calls, 1);
});

test('a final first-sync page keeps fast polling while a command acknowledgment is pending', async t => {
  const { home, transport } = setup(t); let at = now().getTime(), calls = 0, seq = 0;
  const send = createGenericSender({ home, transport, self, now });
  await send({ type: 'commands', innerText: JSON.stringify({ v: 1, type: 'commands', commands: [{ command_id: 'one', version: 1 }] }) });
  const relay = { getMessages: async () => { calls++; const message = await delivery(transport, ++seq, calls === 2 ? { v: 1, type: 'sync', more: false, acks: [] } : calls === 3 ? { v: 1, type: 'sync', acks: [{ command_id: 'one', version: 1, status: 'applied' }] } : { type: 'future' }); return { messages: [message], next_after: seq }; }, postMessage: async () => ({ seq: 1 }), ack: async () => {} };
  await createOutbox({ home, relay, now }).flush();
  const create = () => createThinPoller({ home, transport, self, relay, now: () => new Date(at), intervalS: 1800 });
  await create().startFastPoll('m_dev_1', at + 900000);
  await create().once(); at += 24999; assert.equal((await create().once()).reason, 'poll_floor');
  at++; await create().once(); assert.equal(readHomeState(home).transport.next_poll_at, at + 25000);
  at += 24999; assert.equal((await create().once()).reason, 'poll_floor');
  at++; await create().once(); assert.equal(calls, 3);
  assert.equal(readHomeState(home).transport.next_poll_at, at + 1800000);
});

for (const kind of ['access', 'diagnostics']) test(`recent data keeps a pending ${kind} request eligible for fast polling after an interim and restart`, async t => {
  const { home, transport } = setup(t);
  const started = now().getTime(), polls = [], type = `${kind}_request`;
  let at = started;
  const clock = () => new Date(at);
  const { request_ref, read, write } = requestedScope;
  const expires_at = formatTimestamp(started + 86400000);
  const interim = await delivery(transport, 2, { v: 1, type: 'request_status', request: type,
    request_ref, expires_at, status: 'awaiting_user' });
  const final = await delivery(transport, 3, kind === 'access' ? { ...resolvedReply(), decided_at: formatTimestamp(started + 25000) }
    : { v: 1, type: 'diagnostics_reply', request_ref, outcome: 'declined', reason: 'user' });
  const relay = {
    async getMessages({ after }, { commandAck }) {
      polls.push({ at, commandAck });
      return after === 0 ? { messages: [interim], next_after: 2 } : { messages: [final], next_after: 3 };
    },
    postMessage: async () => ({ seq: 1 }),
    ack: async () => {},
  };
  updateHomeState(home, s => { s.transport.last_poll_at = started - 1000; });
  const send = createGenericSender({ home, transport, self, now: clock });
  await send({ type: 'sync', innerText: JSON.stringify({ v: 1, type: 'sync', samples: [], deleted: [], acks: [], more: false }) });
  await send({ type, innerText: JSON.stringify({
    v: 1, type, request_ref, created_at: clock().toISOString(), expires_at, ...(kind === 'access' && { read, write }),
  }) });
  await createOutbox({ home, relay, now: clock }).flush();
  const create = () => createThinPoller({ home, transport, self, relay, now: clock, intervalS: 1800 });
  const first = await create().once();
  assert.equal(first.pages, 1, first.reason);
  assert.deepEqual(createInbox(home).read().map(row => row.type), ['request_status']);
  const wait = () => Object.values(readHomeState(home).transport.response_waits).find(row => row.kind === kind);
  assert.equal(wait().state, 'awaiting_user');
  assert.equal(readHomeState(home).transport.next_poll_at, started + 25000);
  at += 25000;
  await create().once();
  assert.deepEqual(polls, [{ at: started, commandAck: true }, { at, commandAck: true }]);
  assert.equal(wait().completed_at, at);
  assert.equal(readHomeState(home).transport.acked_seq, 3);
  assert.equal(readHomeState(home).transport.next_poll_at, at + 1800000);
});

for (const [name, failure] of [
  ['a new command wakes the receiver from an earlier transient fetch failure', { status: 503 }],
  ['a new command wakes the receiver as soon as a 503 Retry-After expires', { status: 503, retryAfterS: 2 }],
]) test(name, async t => {
  const { home, transport } = setup(t), steps = stepSleep();
  const started = now().getTime(), polls = [], acks = [];
  let at = started;
  const clock = () => new Date(at);
  const reply = await delivery(transport, 2, { v: 1, type: 'sync', acks: [{ command_id: 'one', version: 1, status: 'applied' }] });
  const relay = {
    async getMessages(_, { commandAck }) {
      polls.push({ at, commandAck });
      if (polls.length === 1) throw failure;
      return { messages: [reply], next_after: 2 };
    },
    postMessage: async () => ({ seq: 1 }),
    ack: async seq => { acks.push(seq); },
  };
  const loop = createThinPoller({ home, transport, self, relay, now: clock, intervalS: 1800, sleep: steps.sleep }).start();
  try {
    const pause = await steps.next();
    at += pause.ms;
    await createGenericSender({ home, transport, self, now: clock })({ type: 'commands',
      innerText: JSON.stringify({ v: 1, type: 'commands', commands: [{ command_id: 'one', version: 1 }] }) });
    await createOutbox({ home, relay, now: clock }).flush();
    pause.resume();
    const next = await steps.next();
    if (failure.retryAfterS) {
      assert.deepEqual(polls, [{ at: started, commandAck: false }]);
      at += next.ms;
      assert.equal(at, started + 2000);
      next.resume();
      await steps.next();
    }

    assert.deepEqual(polls, [{ at: started, commandAck: false }, { at, commandAck: true }]);
    assert.deepEqual(acks, [2]);
    assert.equal(createInbox(home).read()[0].inner.acks[0].status, 'applied');
  } finally { await loop.stop(); }
});

test('a control-only wait brings an already sleeping receiver forward to the 300-second floor', async t => {
  const { home, transport } = setup(t); let at = now().getTime(), wake, asleep;
  const waiting = new Promise(r => { asleep = r; }), polls = [];
  const relay = { getMessages: async () => { polls.push(at); return { messages: [] }; }, postMessage: async () => ({ seq: 1 }) };
  const loop = createThinPoller({ home, transport, self, relay, intervalS: 1800, now: () => new Date(at), sleep: () => { asleep(); return new Promise(r => { wake = r; }); } }).start();
  try {
    await waiting;
    await createGenericSender({ home, transport, self, now })({ type: 'diagnostics_request', innerText: JSON.stringify({ v: 1, type: 'diagnostics_request', request_ref: '1'.repeat(32),
      created_at: now().toISOString(), expires_at: new Date(at + 86400000).toISOString() }) });
    await createOutbox({ home, relay, now }).flush();
    at += 299999; wake();
    await waitFor(() => readHomeState(home).transport.next_poll_at === now().getTime() + 300000);
    assert.equal(polls.length, 1);
    at++; wake();
    await waitFor(() => polls.length === 2 && readHomeState(home).transport.last_poll_at === at);
    assert.deepEqual(polls, [now().getTime(), now().getTime() + 300000]);
  } finally { await loop.stop(); }
});

test('scoped one-shot receive holds before proof and learns scope only from an empty sync across restarts', async t => {
  const home = fixture(t), transport = createThinTransport({ tablePath }); createHomeState(home, identity);
  let at = now().getTime(), rows = [], acked = 0;
  const clock = () => new Date(at++), pairingId = 'p_' + 'B'.repeat(22);
  const member = { member_id: keys.dev1.member_id, role: 'device', public_key: keys.dev1.pk, pairing_id: pairingId, joined_at: clock().toISOString() };
  const relay = { baseUrl: 'https://relay.example',
    createPairing: async () => ({ pairing_id: pairingId, pairing_token: 'pt_' + 'B'.repeat(43), expires_at: new Date(at + 600000).toISOString(), pairing_scope_stored: true }),
    getPairing: async () => ({ status: 'completed', member_id: member.member_id, public_key: member.public_key, completed_at: member.joined_at }),
    listMembers: async () => ({ members: [member] }),
    getMessages: async ({ after }) => { const messages = rows.filter(r => r.seq > after); return { messages, next_after: messages.at(-1)?.seq ?? after }; },
    ack: async seq => { acked = seq; },
  };
  const service = () => createPairingService({ home, relay, publicKey: identity.public_key, agentName: 'Lab', now: clock });
  await startLegacyPairing(home, { runtime: { relay, config: { name: 'Lab' } }, now: clock, read: ['steps'], write: ['body_mass'] });
  const credentials = readPairingFile(home), request = credentials.requested_scope;
  rows = [{ seq: 1, kind: 'system', event: 'member_joined', body: member },
    await delivery(transport, 2, { ...resolvedReply(), request_ref: request.request_ref })];
  const poll = () => createThinPoller({ home, transport, self, relay, now: clock,
    watchPairing: async context => { const pending = service().currentPairing({ includeExpired: true }); if (pending) await service().refreshPairing(pending.pairing_id, context); },
  }).once();
  await poll();
  let state = readHomeState(home);
  assert.equal(acked, 2); assert.equal(state.members[member.member_id].state, 'joined');
  assert.equal(state.pairings[pairingId].access.state, 'awaiting');
  assert.equal(state.members[member.member_id].scope, undefined);
  assert.deepEqual(createInbox(home).read(), []); assert.equal(createCipherFiles(home, 'held').list().length, 1);
  assert.equal(readPairingFile(home), null);
  rows.push(await delivery(transport, 3, { v: 1, type: 'pair_proof', proof: pairProof(credentials.pair_secret, identity.public_key, member.public_key) }));
  at += 300000; await poll(); state = readHomeState(home);
  assert.equal(acked, 3); assert.equal(state.members[member.member_id].state, 'confirmed');
  assert.equal(state.pairings[pairingId].access.state, 'resolved');
  assert.equal(state.members[member.member_id].scope, undefined);
  assert.equal(createCipherFiles(home, 'held').list().length, 0);
  rows.push(await delivery(transport, 4, { v: 1, type: 'sync', samples: [], acks: [], more: false, scope: { read: ['steps'], write: 'none' } }));
  at += 300000; await poll(); state = readHomeState(home);
  assert.equal(acked, 4); assert.deepEqual(state.members[member.member_id].scope, { read: ['steps'], write: 'none', seq: 4 });
  assert.equal(createInbox(home).read().filter(r => r.type === 'access_reply').length, 1);
  assert.equal(createCipherFiles(home, 'outbox').list().filter(r => r.type === 'access_request').length, 0);
});

test('a pairing reply before scope closes its response wait while preserving first-sync join polling', async t => {
  const { home, transport } = setup(t); scopedRequest(home);
  let at = now().getTime(), calls = 0;
  const relay = { getMessages: async () => { const seq = ++calls; return { messages: [await delivery(transport, seq, seq === 1 ? resolvedReply() : { v: 1, type: 'sync', more: false, scope: { read: 'none', write: 'none' } })], next_after: seq }; }, ack: async () => {} };
  const create = () => createThinPoller({ home, transport, self, relay, intervalS: 1800, now: () => new Date(at) });
  await create().startFastPoll('m_dev_1', at + 900000);
  await create().once();
  let state = readHomeState(home);
  assert.equal(Object.keys(state.transport.response_waits).length, 0);
  assert.deepEqual(state.transport.fast_poll.devices, ['m_dev_1']);
  assert.equal(state.members.m_dev_1.scope, undefined); assert.equal(state.transport.next_poll_at, at + 25000);
  at += 25000; await create().once(); state = readHomeState(home);
  assert.deepEqual(state.members.m_dev_1.scope, { read: 'none', write: 'none', seq: 2 });
  assert.equal(state.transport.next_poll_at, at + 1800000);
});

test('a failed join poll cannot retain the join exception after verified grace ends', async t => {
  const { home, transport } = setup(t); let at = now().getTime(), calls = 0;
  const relay = { getMessages: async () => { if (++calls === 2) return { messages: null }; return { messages: [] }; } };
  const create = () => createThinPoller({ home, transport, self, relay, intervalS: 1800, now: () => new Date(at) });
  await create().startFastPoll('m_dev_1', at + 900000); await create().once();
  at = readHomeState(home).transport.fast_poll.until - 1;
  const failed = at; await assert.rejects(create().once(), { code: 'invalid_response' });
  at += 25000;
  assert.deepEqual(await create().once(), { deferred: true, reason: 'poll_floor', next_poll_at: failed + 300000 });
  assert.equal(calls, 2); at = failed + 300000; await create().once(); assert.equal(calls, 3);
});

test('a stale page cannot manufacture another pagination exception', async t => {
  const { home, transport } = setup(t), message = await delivery(transport, 1); let calls = 0;
  const relay = { getMessages: async () => { calls++; return { messages: [message], next_after: 1, has_more: true }; }, ack: async () => {} };
  const result = await createThinPoller({ home, transport, self, relay, now }).once();
  assert.equal(calls, 2); assert.equal(result.pages, 2); assert.equal(result.capped, false);
  assert.equal(readHomeState(home).transport.pagination_after, undefined);
});

for (const failure of ['cancellation', 'reconciliation']) test(`successful E11 keeps its floor after ${failure} and restart`, async t => {
  const { home, transport } = setup(t), controller = new AbortController();
  const first = now().getTime(); let at = first, gets = 0, lists = 0, acks = 0;
  const message = failure === 'reconciliation'
    ? { seq: 1, kind: 'system', event: 'member_revoked', body: { member_id: 'm_dev_1' } }
    : await delivery(transport, 1);
  const relay = {
    getMessages: async () => { if (++gets === 1 && failure === 'cancellation') controller.abort(); return { messages: [message], next_after: 1 }; },
    listMembers: async () => { if (++lists === 1) throw { status: 429, retryAfterS: 120 }; return { members: [] }; },
    ack: async () => { acks++; },
  };
  const create = () => createThinPoller({ home, transport, self, relay, intervalS: 1800, now: () => new Date(at) });
  await assert.rejects(create().once({ signal: controller.signal }), failure === 'cancellation' ? { name: 'AbortError' } : { status: 429 });
  assert.equal(readHomeState(home).transport.cursor, 0); assert.equal(acks, 0);
  for (const elapsed of [120000, 299999]) {
    at = first + elapsed;
    assert.deepEqual(await create().once(), { deferred: true, reason: 'poll_floor', next_poll_at: first + 300000 });
    assert.equal(gets, 1); assert.equal(acks, 0);
  }
  at = first + 300000;
  assert.equal((await create().once()).pages, 1); assert.equal(gets, 2); assert.equal(acks, 1);
});

test('a lost pagination response consumes its exception before a retry or restart', async t => {
  const { home, transport } = setup(t), message = await delivery(transport, 1);
  let at = now().getTime(), gets = 0;
  const relay = {
    getMessages: async () => {
      if (++gets === 1) return { messages: [message], next_after: 1, has_more: true };
      if (gets === 2) throw { status: 0, code: 'timeout' };
      return { messages: [], next_after: 1, has_more: false };
    }, ack: async () => {},
  };
  const create = () => createThinPoller({ home, transport, self, relay, maxPages: 1, now: () => new Date(at) });
  await create().once(); at += 1000;
  await assert.rejects(create().once(), { code: 'timeout' });
  const failedAt = at;
  for (const elapsed of [0, 299999]) {
    at = failedAt + elapsed;
    assert.deepEqual(await create().once(), { deferred: true, reason: 'poll_floor', next_poll_at: failedAt + 300000 });
    assert.equal(gets, 2);
  }
  at++; assert.equal((await create().once()).pages, 1); assert.equal(gets, 3);
  assert.equal(readHomeState(home).transport.pagination_after, undefined);
});

test('a failed attempt checkpoint prevents E11 dispatch', async t => {
  const { home, transport } = setup(t); let gets = 0;
  const relay = { getMessages: async () => { gets++; return { messages: [] }; } };
  await assert.rejects(createThinPoller({ home, transport, self, relay, now,
    fs: diskFailure('renameSync', 1, /\.state\.json\./) }).once(), { code: 'ENOSPC' });
  assert.equal(gets, 0);
});

test('successful E11 retains its floor when its first response checkpoint fails and the process restarts', async t => {
  const { home, transport } = setup(t), message = await delivery(transport, 1);
  const first = now().getTime(); let at = first, gets = 0, acks = 0, failCheckpoint = false;
  const io = new Proxy(fs, { get(target, key) {
    if (key !== 'renameSync') return target[key];
    return (path, ...args) => {
      if (failCheckpoint && /\.state\.json\./.test(path)) {
        failCheckpoint = false; throw Object.assign(new Error('fixture disk failure'), { code: 'ENOSPC' });
      }
      return target.renameSync(path, ...args);
    };
  } });
  const relay = {
    getMessages: async () => { failCheckpoint = ++gets === 1; return { messages: [message], next_after: 1 }; },
    ack: async () => { acks++; },
  };
  const create = fs => createThinPoller({ home, transport, self, relay, fs, intervalS: 1800, now: () => new Date(at) });
  await assert.rejects(create(io).once(), { code: 'ENOSPC' });
  assert.equal(readHomeState(home).transport.cursor, 0); assert.equal(acks, 0);
  for (const elapsed of [0, 299999]) {
    at = first + elapsed;
    assert.deepEqual(await create().once(), { deferred: true, reason: 'poll_floor', next_poll_at: first + 300000 });
    assert.equal(gets, 1); assert.equal(acks, 0);
  }
  at++; assert.equal((await create().once()).pages, 1);
  assert.equal(gets, 2); assert.equal(acks, 1); assert.equal(readHomeState(home).transport.cursor, 1);
});
