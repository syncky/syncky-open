import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import { createCipherFiles, readHomeState, updateHomeState } from '../../src/home-state.js';
import { createInbox } from '../../src/inbox.js';
import { createRelaySocket } from '../../src/relay-socket.js';
import { createThinInbound } from '../../src/thin-inbound.js';
import { createThinPoller } from '../../src/thin-poller.js';
import { chunkSync } from '../support/fake-phone.js';
import { waitFor } from '../support/helpers.js';
import { fakeSockets, socketClock, stepSleep } from '../support/relay-socket.js';
import { diskFailure, syncTrace } from '../support/thin-home.js';
import { delivery, keys, messageId, now, self, setup } from '../support/thin-transport.js';

function openLink(t, onEnvelope) {
  const { connect, sockets } = fakeSockets(), clock = socketClock();
  const link = createRelaySocket({ connect, onEnvelope, onWake() {}, retryFirstSync: true, now: clock.now, timers: clock.timers, random: () => 0 });
  t.after(() => link.stop());
  link.start();
  sockets[0].open();
  return { link, sockets, clock };
}

test('only an opted-in receiver answers an offer', t => {
  const optedIn = openLink(t, () => {});
  const legacy = openLink(t);
  for (const { link, sockets: [ws] } of [optedIn, legacy]) {
    ws.message('first_sync');
    ws.message('pass_offer');
    link.ack(messageId(1), ws);
  }
  assert.deepEqual(optedIn.sockets[0].sent, ['ping', 'pass_ready', `ack ${messageId(1)}`]);
  assert.deepEqual(legacy.sockets[0].sent, ['ping']);

  optedIn.sockets[0].peerClose(4408);
  optedIn.clock.advance(0);
  const retry = optedIn.sockets[1];
  retry.open();
  retry.message('first_sync');
  retry.message('pass_offer');
  optedIn.link.ack(messageId(1), optedIn.sockets[0]);
  optedIn.link.refusePass(optedIn.sockets[0]);
  assert.equal(retry.closes, 0);
  assert.deepEqual(retry.sent, ['ping', 'pass_ready']);
  retry.send = () => { throw new Error('connection lost'); };
  assert.doesNotThrow(() => optedIn.link.ack(messageId(1), retry));
});

test('a renewed offer on the same connection gets a fresh pass_ready', t => {
  const { sockets: [ws] } = openLink(t, () => {});
  ws.message('first_sync');
  ws.message('pass_offer');
  assert.deepEqual(ws.sent, ['ping', 'pass_ready']);
  ws.message('pass_offer');
  assert.deepEqual(ws.sent, ['ping', 'pass_ready', 'pass_ready']);
});

test('an offer without a first-sync announcement gets no answer', t => {
  const { sockets: [ws] } = openLink(t, () => {});
  ws.message('pass_offer');
  assert.deepEqual(ws.sent, []);
});

async function receiverFixture(t, options = {}) {
  let receiver;
  t.after(() => receiver?.stop());
  const { home, transport } = setup(t);
  const { connect, sockets } = fakeSockets(), clock = socketClock(now().getTime()), sleeps = stepSleep();
  const pages = [], polls = [], httpAcks = [];
  const relay = {
    async getMessages({ after }) { polls.push(after); return await (pages.shift() ?? { messages: [] }); },
    async ack(seq) { httpAcks.push(seq); },
  };
  updateHomeState(home, s => Object.assign(s.transport, { cursor: 5, acked_seq: 5 }));
  const poller = createThinPoller({ home, transport, self, relay, now: () => new Date(clock.now()),
    timers: clock.timers, sleep: sleeps.sleep, ...options,
    pairingSocket: args => createRelaySocket({ ...args, connect, now: clock.now, timers: clock.timers }),
  });
  await poller.startFastPoll(keys.dev1.member_id, clock.now() + 900_000);
  receiver = poller.start();
  await sleeps.next();
  const [ws] = sockets;
  ws.open();
  ws.message('first_sync');
  ws.message('pass_offer');
  await sleeps.next();
  assert.ok(ws.sent.includes('pass_ready'));
  return { home, transport, ws, pages, polls, httpAcks, sleeps, sockets, clock };
}

function reconnect({ clock, sockets }) {
  clock.advance(1000);
  const retry = sockets[1];
  retry.open();
  retry.message('first_sync');
  retry.message('pass_offer');
  assert.ok(retry.sent.includes('pass_ready'));
  return retry;
}

const syncRow = (transport, seq) => delivery(transport, seq, chunkSync({ device: keys.dev1.member_id })[0]);
const sendRow = (ws, { seq, ...envelope }) => ws.message(JSON.stringify({ seq, ...envelope }));
const acked = (ws, row) => waitFor(() => ws.sent.includes(`ack ${row.msg_id}`), { what: 'live acknowledgment' });
function pollCheckpoint(home) {
  const { cursor, pending_ack, last_poll_at, next_poll_at } = readHomeState(home).transport;
  return { cursor, pending_ack, last_poll_at, next_poll_at };
}

test('a live data acknowledgment follows durable inbox storage and preserves the HTTP checkpoint', { timeout: 10_000 }, async t => {
  const trace = syncTrace();
  const { home, transport, ws, polls, httpAcks } = await receiverFixture(t, { fs: trace.fs });
  const row = await syncRow(transport, 6);
  const prior = pollCheckpoint(home), priorPolls = polls.length;
  const send = ws.send.bind(ws);
  let atAck;
  ws.send = frame => {
    if (frame === `ack ${row.msg_id}`) atAck = {
      synced: trace.synced.some(path => path?.endsWith('.jsonl')),
      ids: createInbox(home).read().map(record => record.msg_id),
      checkpoint: pollCheckpoint(home),
    };
    send(frame);
  };
  sendRow(ws, row);
  await acked(ws, row);
  assert.deepEqual(atAck, { synced: true, ids: [row.msg_id], checkpoint: prior });
  assert.equal(polls.length, priorPolls);
  assert.deepEqual(httpAcks, []);
});

test('a polled fallback with a new sequence does not add a second inbox record', { timeout: 10_000 }, async t => {
  const { home, transport, ws, pages, httpAcks, sleeps } = await receiverFixture(t);
  const row = await syncRow(transport, 6);
  sendRow(ws, row);
  await acked(ws, row);
  pages.push({ messages: [{ ...row, seq: 7 }], next_after: 7 });
  ws.message('changed');
  await sleeps.next();
  assert.deepEqual(httpAcks, [7]);
  assert.deepEqual(createInbox(home).read().map(({ msg_id, seq }) => [msg_id, seq]), [[row.msg_id, 6]]);
});

test('a held-release failure does not suppress the acknowledgment of a durable live record', { timeout: 10_000 }, async t => {
  const { promise: releaseAttempted, resolve } = Promise.withResolvers();
  const trace = syncTrace(path => {
    if (path?.endsWith('/held')) {
      resolve();
      throw Object.assign(new Error('fixture disk failure'), { code: 'ENOSPC' });
    }
  });
  const { home, transport, ws } = await receiverFixture(t, { fs: trace.fs });
  mkdirSync(join(home, 'held'), { mode: 0o700 });
  const row = await syncRow(transport, 6);
  sendRow(ws, row);
  await releaseAttempted;
  assert.ok(ws.sent.includes(`ack ${row.msg_id}`));
  assert.equal(createInbox(home).read().length, 1);
});

test('an inbox write failure leaves this and later frames on the same connection unacknowledged', { timeout: 10_000 }, async t => {
  const { home, transport, ws } = await receiverFixture(t, { fs: diskFailure('writeSync', 1, /\.jsonl$/) });
  const failed = await syncRow(transport, 6), next = await syncRow(transport, 7);
  ws.message('{');
  sendRow(ws, failed);
  sendRow(ws, next);
  await waitFor(() => ws.closes === 1, { what: 'failed socket retirement' });
  sendRow(ws, next);
  await setImmediate();
  assert.deepEqual(ws.sent.filter(frame => frame.startsWith('ack ')), []);
  assert.deepEqual(createInbox(home).read(), []);
});

test('a reconnected socket stores and acknowledges live frames after an inbox write failure', { timeout: 10_000 }, async t => {
  const fixture = await receiverFixture(t, { fs: diskFailure('writeSync', 1, /\.jsonl$/) });
  const { home, transport, ws } = fixture;
  const row = await syncRow(transport, 6);
  sendRow(ws, row);
  await waitFor(() => ws.closes === 1, { what: 'failed socket retirement' });
  const retry = reconnect(fixture);
  sendRow(retry, row);
  await acked(retry, row);
  assert.deepEqual(createInbox(home).read().map(record => record.msg_id), [row.msg_id]);
  assert.deepEqual(ws.sent.filter(frame => frame.startsWith('ack ')), []);
});

test('a fallback with a new sequence preserves the first held copy', async t => {
  const { home, transport } = setup(t, { confirmed: false }), row = await syncRow(transport, 6);
  const inbound = createThinInbound({ home, transport, self, now });
  assert.equal((await inbound.receive(row)).status, 'held');
  assert.equal((await inbound.receive({ ...row, seq: 7 })).status, 'held');
  assert.deepEqual(createCipherFiles(home, 'held').list().map(({ msg_id, seq }) => [msg_id, seq]), [[row.msg_id, 6]]);
});

test('a live buffer overflow drains admitted frames but never acknowledges past the gap', { timeout: 10_000 }, async t => {
  const fixture = await receiverFixture(t);
  const { home, transport, ws, pages, httpAcks } = fixture;
  const rows = await Promise.all(Array.from({ length: 10 }, (_, i) => syncRow(transport, i + 6)));
  const started = Promise.withResolvers(), resume = Promise.withResolvers(), receive = transport.receive;
  transport.receive = async args => {
    started.resolve();
    await resume.promise;
    return receive(args);
  };
  sendRow(ws, rows[0]);
  await started.promise;
  for (const row of rows.slice(1, 9)) sendRow(ws, row);
  let retry;
  try {
    assert.equal(ws.closes, 1);
    retry = reconnect(fixture);
  } finally { resume.resolve(); }
  await waitFor(() => createInbox(home).read().length === 8, { what: 'admitted frames' });
  sendRow(ws, rows[9]);
  pages.push({ messages: [{ ...rows[8], seq: 16 }], next_after: 16 });
  retry.message('changed');
  await waitFor(() => httpAcks.length, { what: 'HTTP fallback' });
  assert.deepEqual(httpAcks, [16]);
  assert.deepEqual(createInbox(home).read().map(record => record.msg_id), rows.slice(0, 9).map(row => row.msg_id));
  assert.deepEqual([...ws.sent, ...retry.sent].filter(frame => frame.startsWith('ack ')), []);
});

test('a backlogged live receive stays ordered and bounded while a poll waits for it', { timeout: 10_000 }, async t => {
  const { transport, ws, pages, polls, httpAcks } = await receiverFixture(t);
  const rows = await Promise.all(Array.from({ length: 8 }, (_, i) => syncRow(transport, i + 6)));
  const polled = await syncRow(transport, 15), first = rows[0], lastAdmitted = rows[7];
  const page = Promise.withResolvers(), liveStarted = Promise.withResolvers(), continueLive = Promise.withResolvers();
  const receive = transport.receive;
  let polledStarted = false;
  transport.receive = async args => {
    if (args.envelope.msg_id === polled.msg_id) polledStarted = true;
    if (args.envelope.msg_id === first.msg_id) {
      liveStarted.resolve();
      await continueLive.promise;
    }
    return receive(args);
  };
  const priorPolls = polls.length;
  try {
    pages.push(page.promise);
    ws.message('changed');
    await waitFor(() => polls.length > priorPolls, { what: 'HTTP fetch' });
    for (const row of rows) sendRow(ws, row);
    await liveStarted.promise;
    page.resolve({ messages: [polled], next_after: polled.seq });
    await setImmediate();
    assert.equal(polledStarted, false);
  } finally {
    page.resolve({ messages: [] });
    continueLive.resolve();
  }
  await acked(ws, lastAdmitted);
  assert.deepEqual(httpAcks, [polled.seq]);
  assert.deepEqual(ws.sent.filter(frame => frame.startsWith('ack ')), rows.slice(0, 8).map(row => `ack ${row.msg_id}`));
});
