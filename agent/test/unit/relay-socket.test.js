import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { createRelayClient } from '../../src/relay-client.js';
import { createRelaySocket } from '../../src/relay-socket.js';
import { createRuntime } from '../../src/runtime.js';
import { fakeSockets, pairingWaitHome, socketClock, stepSleep } from '../support/relay-socket.js';

function fixture(t, options = {}) {
  const clock = socketClock(), transport = fakeSockets(), wakes = [];
  const link = createRelaySocket({ connect: transport.connect, onWake: () => wakes.push(clock.now()),
    now: clock.now, timers: clock.timers, random: () => 0.5, ...options });
  t.after(() => link.stop());
  link.start();
  return { ...clock, ...transport, link, wakes };
}

function receiving(t, config = {}) {
  let receiver;
  t.after(() => receiver?.stop());
  const { home, WebSocket, sockets, clock, now } = pairingWaitHome(t, { heartbeat: 'off', poll_interval_s: 300, ...config });
  const steps = stepSleep(), polls = [], startedAt = clock.now();
  receiver = createRuntime({ home, WebSocket, now, timers: clock.timers, sleep: steps.sleep, env: {},
    fetch: url => {
      if (new URL(url).pathname === '/v1/messages') {
        polls.push(clock.now() - startedAt);
        return Response.json({ messages: [], next_after: 0, has_more: false });
      }
      return Response.json({ state: 'active' });
    } }).poller.start();
  return { sockets, clock, steps, polls };
}

test('one receiver follows refuse, grant, withdraw and regrant without a restart', async t => {
  const { sockets, clock, steps, polls } = receiving(t), minute = 60_000;
  let step = await steps.next();
  const pollAfter = async minutes => {
    clock.advance(minutes * minute);
    step.resume();
    step = await steps.next();
  };
  for (const [index, delay] of [10, 20, 40, 60, 60].entries()) {
    assert.equal(sockets.length, index + 1);
    assert.equal(sockets[index].url.search, '?lease=always_on');
    sockets[index].open();
    sockets[index].peerClose(4403);
    step = await steps.next();
    const [before] = polls.slice(-1);
    await pollAfter(delay - 5);
    assert.equal(polls.at(-1), before + (delay - 5) * minute);
    assert.equal(sockets.length, index + 1);
    await pollAfter(5);
  }
  const granted = sockets[5];
  assert.equal(granted.url.search, '?lease=always_on');
  granted.open();
  granted.message('pong');
  step = await steps.next();
  granted.peerClose(4403);
  step = await steps.next();
  await pollAfter(5);
  assert.equal(sockets.length, 6);
  await pollAfter(5);
  assert.equal(sockets.length, 7);
  assert.equal(sockets[6].url.search, '?lease=always_on');
  sockets[6].open();
  sockets[6].message('pong');
  await steps.next();
});

test('the recheck never requests a connection while always_on is off', async t => {
  const { sockets, clock, steps, polls } = receiving(t, { always_on: 'off' });
  let step = await steps.next();
  for (const elapsed of [5, 10, 60]) {
    clock.advance(elapsed * 60_000);
    step.resume();
    step = await steps.next();
  }
  assert.deepEqual(polls, [0, 5, 15, 75].map(minutes => minutes * 60_000));
  assert.equal(sockets.length, 0);
});

test('open and text hints wake a check while keepalive only tracks pongs', t => {
  const { link, sockets: [ws], wakes, advance, pending } = fixture(t);
  assert.equal(link.healthy, false);
  ws.open();
  assert.equal(link.healthy, true);
  ws.message('changed'); ws.message('other'); ws.message(new Uint8Array([1]));
  assert.deepEqual(wakes, [0, 0]);
  advance(29_999); assert.deepEqual(ws.sent, []);
  advance(1); assert.deepEqual(ws.sent, ['ping']);
  advance(30_000); assert.equal(link.healthy, true);
  ws.message('pong');
  advance(30_000); advance(30_000);
  assert.equal(link.healthy, true);
  advance(30_000);
  assert.equal(link.healthy, false);
  assert.deepEqual(ws.sent, Array(4).fill('ping'));
  assert.deepEqual(wakes, [0, 0, 150_000]);
  assert.equal(ws.closes, 1);
  link.stop(); assert.equal(pending.size, 0);
});

test('subscription, a healthy hint and a failure report distinct wakes', t => {
  const events = [];
  const { sockets: [ws] } = fixture(t, { onWake: event => events.push(event) });
  ws.message('changed');
  ws.open();
  ws.message('changed');
  ws.peerClose(4409);
  ws.message('changed');
  assert.deepEqual(events, ['subscribed', 'hint', 'failure']);
});

test('a handshake failure reported again during close wakes polling only once', t => {
  let reportError, closes = 0;
  const { wakes, pending } = fixture(t, { connect: () => ({
    addEventListener(event, handler) {
      if (event === 'error') reportError = handler;
    },
    close() {
      if (++closes === 1) reportError();
    },
  }) });
  reportError();
  assert.equal(closes, 1);
  assert.deepEqual(wakes, [0]);
  assert.equal(pending.size, 1);
});

test('first-sync hold sends an immediate heartbeat and then falls back to polling when the phone leaves', t => {
  const events = [];
  const { link, sockets, advance } = fixture(t, { onWake: (...event) => events.push(event) });
  const [ws] = sockets;
  ws.open();
  ws.message('first_sync');
  assert.equal(link.firstSync, true);
  assert.deepEqual(ws.sent, ['ping']);

  ws.message('pong');
  ws.message('first_sync');
  assert.deepEqual(ws.sent, ['ping']);
  ws.peerClose(4403);
  assert.equal(link.healthy, false);
  assert.equal(link.firstSync, false);
  assert.deepEqual(events, [['subscribed'], ['failure', 'polling']]);
  advance(120_000);
  assert.equal(sockets.length, 1);
});

test('failure to send the first-sync heartbeat leaves the agent free to poll and retry', t => {
  const events = [];
  const { link, sockets, advance } = fixture(t, { onWake: event => events.push(event) });
  const [ws] = sockets;
  ws.send = () => { throw new Error('connection lost'); };
  ws.open();
  ws.message('first_sync');
  assert.equal(link.healthy, false);
  assert.equal(link.firstSync, false);
  assert.equal(ws.closes, 1);
  assert.deepEqual(events, ['subscribed', 'failure']);
  advance(500);
  assert.equal(sockets.length, 2);
  const [, retry] = sockets;
  retry.open();
  retry.message('first_sync');
  assert.equal(link.healthy, true);
  assert.equal(link.firstSync, true);
  assert.deepEqual(retry.sent, ['ping']);
});

for (const code of [4403, 4409]) test(`open followed by ${code} promptly falls back without retrying the same wait`, t => {
  const { link, sockets, wakes, advance, pending } = fixture(t), [ws] = sockets;
  ws.open(); ws.peerClose(code);
  assert.equal(link.healthy, false);
  assert.deepEqual(wakes, [0, 0]);
  link.start(); advance(120_000); link.start();
  assert.equal(sockets.length, 1);
  assert.equal(pending.size, 0);
  assert.deepEqual(ws.sent, []);
  const next = fixture(t);
  assert.equal(next.sockets.length, 1);
});

for (const code of [4401, 4408]) test(`${code} wakes HTTP and retries with full jitter within the three-attempt cap`, t => {
  const { link, sockets, wakes, advance, pending } = fixture(t), [first] = sockets;
  first.open(); first.peerClose(code);
  assert.deepEqual(wakes, [0, 0]);
  for (let i = 0; i < 4; i++) link.start();
  advance(499); assert.equal(sockets.length, 1);
  advance(1); assert.equal(sockets.length, 2);
  first.message('changed'); first.error();
  assert.deepEqual(wakes, [0, 0]);
  sockets[1].error();
  advance(999); assert.equal(sockets.length, 2);
  advance(1); assert.equal(sockets.length, 3);
  sockets[2].open(); sockets[2].peerClose(4408);
  advance(120_000); link.start();
  assert.equal(sockets.length, 3);
  assert.equal(pending.size, 0);
});

test('a receiver reclaims a replaced connection with jitter inside the same three-attempt budget', t => {
  const { sockets, wakes, advance, pending } = fixture(t, { reclaimReplaced: true });
  sockets[0].open(); sockets[0].peerClose(4409);
  assert.deepEqual(wakes, [0, 0]);
  advance(499); assert.equal(sockets.length, 1);
  advance(1); assert.equal(sockets.length, 2);
  sockets[1].open(); sockets[1].peerClose(4409);
  advance(999); assert.equal(sockets.length, 2);
  advance(1); assert.equal(sockets.length, 3);
  sockets[2].peerClose(4409);
  advance(120_000);
  assert.equal(sockets.length, 3);
  assert.equal(pending.size, 0);
});

test('a retry the gate skips stays owed and resumes on start with its attempt count and retry deadline', t => {
  let allowed = true;
  const gates = [];
  const { link, sockets, advance, pending } = fixture(t, { canConnect: retrying => { gates.push(retrying); return allowed; } });
  sockets[0].error();
  allowed = false;
  advance(500);
  assert.equal(sockets.length, 1);
  assert.equal(pending.size, 0);
  link.start();
  assert.equal(sockets.length, 1);
  allowed = true;
  link.deferRetriesUntil(2_000);
  link.start(); link.start();
  advance(1_499); assert.equal(sockets.length, 1);
  advance(1); assert.equal(sockets.length, 2);
  assert.deepEqual(gates, [false, true, true, true]);
  sockets[1].error();
  advance(999); assert.equal(sockets.length, 2);
  advance(1); assert.equal(sockets.length, 3);
  sockets[2].error();
  link.start(); advance(120_000); link.start();
  assert.equal(sockets.length, 3);
  assert.equal(pending.size, 0);
});

test('a stalled handshake times out and the reconnect honors a later HTTP retry deadline', t => {
  const { link, sockets, wakes, advance } = fixture(t);
  advance(14_999); assert.deepEqual(wakes, []);
  advance(1);
  assert.equal(sockets[0].closes, 1);
  assert.deepEqual(wakes, [15_000]);
  link.deferRetriesUntil(27_000);
  advance(11_999); assert.equal(sockets.length, 1);
  advance(1); assert.equal(sockets.length, 2);
});

test('an always-on upgrade without a reply reconnects at the handshake deadline', t => {
  const { link, sockets, wakes, advance } = fixture(t, { alwaysOn: true });
  const [silent] = sockets;
  advance(1000);
  silent.open();
  assert.deepEqual(silent.sent, ['ping']);
  advance(13_999);
  assert.equal(silent.closes, 0);
  assert.deepEqual(wakes, []);
  advance(1);
  assert.equal(silent.closes, 1);
  assert.deepEqual(wakes, [15_000]);
  advance(499);
  assert.equal(sockets.length, 1);
  advance(1);
  assert.equal(sockets.length, 2);
  sockets[1].open();
  sockets[1].message('pong');
  advance(15_000);
  assert.equal(link.healthy, true);
  assert.deepEqual(wakes, [15_000, 15_500]);
});

test('an always-on connection keeps retrying through an outage and resets the jitter after recovery', t => {
  const { sockets, wakes, advance, pending } = fixture(t, { alwaysOn: true });
  sockets[0].open();
  sockets[0].message('pong');
  for (const [index, delay] of [500, 1000, 2000, 4000, 8000, 16000, 30000, 30000].entries()) {
    sockets[index].error();
    advance(delay - 1);
    assert.equal(sockets.length, index + 1);
    advance(1);
    assert.equal(sockets.length, index + 2);
  }
  const recovered = sockets.at(-1), wakeCount = wakes.length;
  recovered.open();
  assert.deepEqual(recovered.sent, ['ping']);
  assert.equal(wakes.length, wakeCount);
  recovered.message('pong');
  assert.equal(wakes.length, wakeCount + 1);
  recovered.peerClose(1000);
  advance(499);
  assert.equal(sockets.length, 9);
  advance(1);
  assert.equal(sockets.length, 10);
  sockets.at(-1).peerClose(4401);
  advance(120000);
  assert.equal(sockets.length, 10);
  assert.equal(pending.size, 0);
});

test('a confirmed first-sync connection falls back to polling after a transport drop', t => {
  const { link, sockets, advance, pending } = fixture(t), [ws] = sockets;
  ws.open();
  ws.message('first_sync');
  ws.peerClose(1006);
  advance(120000);
  link.start();
  assert.equal(sockets.length, 1);
  assert.equal(pending.size, 0);
});

for (const open of [false, true]) test(`abort closes a ${open ? 'healthy' : 'connecting'} transport and drops later events`, t => {
  const controller = new AbortController();
  const { link, sockets, wakes, advance, pending } = fixture(t, { signal: controller.signal }), [ws] = sockets;
  if (open) ws.open();
  controller.abort(); link.stop();
  ws.open(); ws.message('changed'); ws.error(); ws.peerClose(4409);
  link.start(); advance(120_000);
  assert.equal(ws.closes, 1);
  assert.equal(link.healthy, false);
  assert.equal(sockets.length, 1);
  assert.equal(pending.size, 0);
  assert.deepEqual(wakes, open ? [0] : []);
});

test('native upgrade sends Authorization, reports a private close, and refuses a rejected handshake and redirect', { timeout: 5_000 }, async t => {
  const credential = 'synthetic-fixture';
  const server = createServer(), wires = new Set(), requests = [];
  let response = 'upgrade';
  server.on('request', (request, reply) => {
    requests.push({ path: request.url });
    reply.writeHead(400).end();
  });
  server.on('connection', wire => {
    wires.add(wire);
    wire.once('close', () => wires.delete(wire));
  });
  server.on('upgrade', (request, wire) => {
    requests.push({ path: request.url, authorized: request.headers.authorization === `Bearer ${credential}` });
    if (response === 'reject') {
      wire.end('HTTP/1.1 401 Unauthorized\r\nRetry-After: 9\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
      return;
    }
    if (response === 'redirect') {
      wire.end('HTTP/1.1 307 Temporary Redirect\r\nLocation: /redirected\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
      return;
    }
    const accept = createHash('sha1').update(request.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    const headers = Buffer.from(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const close = Buffer.from([0x88, 2, 0, 0]);
    close.writeUInt16BE(4403, 2);
    wire.once('data', () => wire.end());
    wire.write(Buffer.concat([headers, close]));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    const closed = new Promise(resolve => server.close(resolve));
    for (const wire of wires) wire.destroy();
    assert.equal(await closed, undefined);
  });
  const relay = createRelayClient({ baseUrl: `http://127.0.0.1:${server.address().port}`, token: credential });
  const ws = relay.openSocket({ alwaysOn: true }), events = [];
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', () => events.push('open'));
    ws.addEventListener('close', ({ code }) => { events.push(code); resolve(); });
    ws.addEventListener('error', () => reject(new Error('upgrade failed')));
  });
  assert.deepEqual(events, ['open', 4403]);
  for (const mode of ['reject', 'redirect']) {
    response = mode;
    const denied = relay.openSocket();
    await new Promise((resolve, reject) => {
      denied.addEventListener('open', () => reject(new Error('upgrade unexpectedly succeeded')));
      denied.addEventListener('error', resolve, { once: true });
    });
    denied.close();
  }
  response = 'reject';
  const wake = Promise.withResolvers();
  const link = createRelaySocket({ connect: relay.openSocket, onWake: wake.resolve, timers: socketClock().timers });
  t.after(() => link.stop());
  link.start();
  assert.equal(await wake.promise, 'failure');
  assert.equal(link.healthy, false);
  assert.deepEqual(requests, [
    { path: '/v1/socket?lease=always_on', authorized: true },
    { path: '/v1/socket', authorized: true },
    { path: '/v1/socket', authorized: true },
    { path: '/v1/socket', authorized: true },
  ]);
});
