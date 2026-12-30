import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cardEvents } from '../../src/card-events.js';
import { updateHomeState } from '../../src/home-state.js';
import { loadSchemas } from '../../src/protocol-files.js';
import { createRelaySocket } from '../../src/relay-socket.js';
import { createGenericSender } from '../../src/send.js';
import { createThinPoller } from '../../src/thin-poller.js';
import { fakeSockets, socketClock, stepSleep } from '../support/relay-socket.js';
import { delivery, keys, now, self, setup } from '../support/thin-transport.js';

const MINUTE = 60;

async function idleReceiver(t, { state = 'quick_connection_off', prepare } = {}) {
  let finish;
  t.after(() => finish?.());
  const { home, transport } = setup(t), clock = socketClock(now().getTime()), steps = stepSleep(), { sockets, connect } = fakeSockets();
  const start = clock.now(), seconds = () => (clock.now() - start) / 1000, clockNow = () => new Date(clock.now());
  const polls = [], tries = [], sleepers = [];
  let queue = [], allowed = false, seq = 0;
  const relay = { async getMessages() {
    polls.push(seconds());
    const messages = queue;
    queue = [];
    return { messages, next_after: messages.at(-1)?.seq, ...(allowed && { renewable_connection: true }) };
  }, async ack() {} };
  const poller = createThinPoller({ home, transport, self, relay, now: clockNow, intervalS: 1800, sleep: steps.sleep, timers: clock.timers, alwaysOn: true,
    pairingSocket: options => createRelaySocket({ ...options, now: clock.now, timers: clock.timers, random: () => 0.5, connect: () => {
      tries.push(seconds());
      return connect();
    } }) });
  updateHomeState(home, s => {
    s.transport.last_poll_at = start;
    Object.assign(s.members[keys.dev1.member_id], { actions: ['card'], actions_seq: 0, ...(state && { card_live: { state } }),
      card_limits: { card_bytes: 100000, map_places: 8, trims: true, without_quick_connection: ['button'] } });
    prepare?.(s, start);
  });
  const loop = poller.start();
  let paused = await steps.next(), answered = 0;
  finish = async () => { const stopped = loop.stop(); paused.resume(); await stopped; };
  const sender = createGenericSender({ home, transport, self, now: clockNow, schemas: loadSchemas() });
  return { clock, polls, tries, seconds,
    async until(target) {
      while (seconds() < target) {
        for (; answered < sockets.length; answered++) {
          sockets[answered].open();
          if (!allowed) sockets[answered].peerClose(4403, 'polling');
        }
        for (const socket of sockets) if (allowed && socket.readyState === 1 && socket.sent.length > (socket.answered ?? 0)) {
          socket.answered = socket.sent.length;
          socket.message('pong');
        }
        clock.advance(Math.min(paused.ms || 1, 1000));
        for (const sleeper of sleepers.splice(0)) { if (sleeper.until <= clock.now()) sleeper.resolve(); else sleepers.push(sleeper); }
        await new Promise(setImmediate);
        paused.resume();
        paused = await steps.next();
      }
    },
    async ownerAllows(...inners) {
      allowed = true;
      const report = { v: 1, type: 'sync', device: keys.dev1.member_id, samples: [], deleted: [], acks: [], more: false, actions: ['card'], card_live: { state: 'on', events: true } };
      for (const inner of [report, ...inners]) queue.push(await delivery(transport, ++seq, inner));
    },
    waitForPress: (wait = 300) => cardEvents({ home, poller }, wait ? { wait: String(wait) } : {}, { now: clockNow, sleep: ms => new Promise(resolve => sleepers.push({ until: clock.now() + ms, resolve })) }),
    sendSignal: () => sender({ type: 'commands', validate: true, innerText: JSON.stringify({ v: 1, type: 'commands', commands: [{ command_id: 'c-1', version: 1, op: 'action', type: 'card_signal',
      signal: { card: 'home', block: 'open', kind: 'event_result', data: { event_id: 'e-1', ok: true } } }] }) }),
  };
}

test('a send refused because Quick connection is off works about a minute after the owner turns it on, not at the next poll', async t => {
  const agent = await idleReceiver(t);
  await agent.until(700);
  await assert.rejects(agent.sendSignal(), { code: 'quick_connection_required' });
  await agent.until(705);
  assert.deepEqual(agent.tries.length, 2);
  await agent.ownerAllows();
  await assert.rejects(agent.sendSignal(), { code: 'quick_connection_required' });
  await agent.until(755);
  assert.equal(agent.tries.length, 2, 'a refused try is followed by a pause of a minute');
  await agent.until(770);
  assert.equal(agent.tries.length, 3);
  assert.equal((await agent.sendSignal()).state, 'pending');
});

test('a press reaches an agent that waits for it about a minute after the owner turns Quick connection on, and only once', async t => {
  const agent = await idleReceiver(t);
  await agent.until(700);
  const waiting = agent.waitForPress();
  await agent.until(710);
  const sent_at = Math.floor(agent.clock.now() / 1000);
  await agent.ownerAllows({ v: 1, type: 'card_event', event_id: 'e-1', card: 'home', revision: 3, block: 'open', kind: 'press', sent_at, expires_at: sent_at + 90 });
  await agent.until(780);
  assert.deepEqual((await waiting).map(event => event.event_id), ['e-1']);
  assert.deepEqual(await agent.waitForPress(0), []);
});

test('a waiting agent asks each minute for ten minutes, then every five, also when it starts waiting again', async t => {
  const agent = await idleReceiver(t);
  await agent.until(700);
  for (let round = 0; round < 60; round++) {
    const waiting = agent.waitForPress(MINUTE);
    await agent.until(700 + (round + 1) * 62);
    assert.deepEqual(await waiting, []);
  }
  const asked = agent.tries.filter(at => at >= 700), gaps = asked.slice(1).map((at, i) => at - asked[i]);
  assert.ok(asked[0] <= 702, 'the first try does not wait');
  assert.ok(gaps.every(gap => gap >= 60));
  const slow = asked.filter(at => at > asked[0] + 10 * MINUTE);
  assert.ok(asked.length - slow.length >= 8, `tries ${asked}`);
  const early = slow.filter(at => !agent.polls.some(poll => Math.abs(poll - at) <= 2));
  assert.ok(early.length >= 6 && early.slice(1).every((at, i) => at - early[i] >= 300), `tries ${asked}`);
  assert.deepEqual(agent.polls.map(at => Math.round(at / 10) * 10), [300, 2100, 3900], 'a refused try polls nothing');
});

for (const state of [null, 'not_covered', 'on']) test(`an agent whose phone reports ${state ?? 'no live cards'} makes no extra try while it waits`, async t => {
  const agent = await idleReceiver(t, { state });
  await agent.until(400);
  const before = agent.tries.length, waiting = agent.waitForPress(1000);
  await agent.until(1500);
  assert.deepEqual(await waiting, []);
  assert.equal(agent.tries.length, before);
});

test('an ask does not shorten the wait that the relay demanded', async t => {
  const agent = await idleReceiver(t, { prepare: (s, start) => { s.transport.retry_after_until = start + 1000_000; } });
  await agent.until(700);
  await assert.rejects(agent.sendSignal(), { code: 'quick_connection_required' });
  const before = agent.tries.length;
  await agent.until(995);
  assert.equal(agent.tries.length, before);
  await agent.until(1005);
  assert.equal(agent.tries.length, before + 1);
});
