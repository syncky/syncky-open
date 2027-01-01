import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { agentBin } from '../support/agent-bin.js';
import { chunkSync, createFakePhone, MAX_INNER_BYTES } from '../support/fake-phone.js';
import { tempDir, waitFor } from '../support/helpers.js';
import { startLegacyPairing } from '../support/legacy-pairing.js';

const RELAY = process.env.SYNCKY_E2E_RELAY;
const BIN = agentBin();
const RECEIVE_FIXTURE = fileURLToPath(new URL('../support/receive-fixture.js', import.meta.url));
const exec = promisify(execFile);
const WAIT = { timeoutMs: 40_000, intervalMs: 100 };
const SLOW = { timeoutMs: 1_500_000, intervalMs: 500 };
const TIMEOUT = 120_000;
const COUNT = 8;
const PAGE_SIZE = 20;

function launch(args) {
  return /\.m?js$/.test(BIN) ? [process.execPath, [BIN, ...args]] : [BIN, args];
}

async function pairedAgent(t, { fastPath = 'on', receiveFixture = false } = {}) {
  assert.ok(new URL(RELAY).hostname === '127.0.0.1' || process.env.SYNCKY_PASS_REMOTE === '1', 'the test requires a loopback relay unless SYNCKY_PASS_REMOTE=1');
  const { dir, cleanup } = tempDir();
  const home = join(dir, 'home');
  const env = { ...process.env, HOME: dir, SYNCKY_INVITE: process.env.SYNCKY_E2E_INVITE ?? 'dev-invite', SYNCKY_FAST_PATH: fastPath,
    SYNCKY_ALWAYS_ON: 'off', SYNCKY_LOG_LEVEL: 'info', SYNCKY_HEARTBEAT: 'off', SYNCKY_SELF_UPDATE: 'off' };
  for (const key of ['SYNCKY_AGENT_HOME', 'SYNCKY_RELAY_URL', 'SYNCKY_URL_SCHEME', 'SYNCKY_SKILL_UPDATES', 'SYNCKY_POLL_INTERVAL_S']) delete env[key];
  let receiver, rateLimited = 0;

  async function stopReceive() {
    if (!receiver) return;
    const { child, done } = receiver;
    receiver = undefined;
    child.kill('SIGTERM');
    const timer = setTimeout(() => child.kill('SIGKILL'), 15_000);
    try { assert.equal(await done, receiveFixture ? 0 : 143, 'receiver handled SIGTERM'); }
    finally { clearTimeout(timer); }
  }
  t.after(async () => {
    try { await stopReceive(); }
    finally { cleanup(); }
  });

  async function cli(args, { json = true } = {}) {
    const [command, launchArgs] = launch(['--home', home, ...args, ...(json ? ['--json'] : [])]);
    let output;
    try { output = await exec(command, launchArgs, { env, timeout: 30_000, killSignal: 'SIGKILL', maxBuffer: 8 * 1024 * 1024 }); }
    catch (error) { throw new Error(`agent ${args[0]} failed (${error.code ?? error.signal ?? 'unknown'})`); }
    if (json) {
      try { return JSON.parse(output.stdout); }
      catch { throw new Error(`agent ${args[0]} returned invalid JSON`); }
    }
  }

  async function startReceive() {
    const [command, args] = receiveFixture ? [process.execPath, [RECEIVE_FIXTURE, '--agent-bin', BIN, '--home', home]]
      : launch(['--home', home, 'receive']);
    const child = spawn(command, args, { env, stdio: ['ignore', 'ignore', 'pipe'] });
    let ready = false, exited = false;
    const done = new Promise(resolve => {
      child.once('error', () => { exited = true; });
      child.once('close', code => { exited = true; resolve(code); });
    });
    receiver = { child, done };
    createInterface({ input: child.stderr }).on('line', line => {
      if (line.includes('receive_ready')) ready = true;
      if (line.includes('"status":429')) rateLimited++;
    });
    await waitFor(() => {
      assert.ok(!exited, 'receiver stayed running');
      return ready;
    }, { ...WAIT, what: 'receiver readiness' });
  }

  await cli(['init', '--relay', RELAY, '--name', 'First sync test agent']);
  const pairing = await startLegacyPairing(home, { v1: true });
  const phone = createFakePhone({ relayUrl: RELAY });
  await phone.pair(pairing.uri);
  await cli(['receive', '--once'], { json: false });
  assert.equal((await cli(['confirm', phone.memberId, phone.fingerprint()])).state, 'confirmed');
  await startReceive();

  async function inboxIds() {
    const ids = [];
    let after = -1;
    for (;;) {
      const page = await cli(['inbox', '--type', 'sync', '--member', phone.memberId, '--limit', String(PAGE_SIZE),
        ...(after >= 0 ? ['--after-seq', String(after)] : [])]);
      ids.push(...page.records.map(row => row.msg_id));
      if (!page.has_more) return ids;
      assert.ok(page.next_after_seq > after, 'inbox pagination advanced');
      after = page.next_after_seq;
    }
  }

  return { home, phone, startReceive, stopReceive, inboxIds, rateLimited: () => rateLimited };
}

async function sealSync(phone, n, innerBytes = 512) {
  const [base] = chunkSync({ device: phone.memberId });
  const inner = JSON.parse(base);
  const bodies = [];
  for (let i = 0; i < n; i++) {
    const chunk = { ...inner, more: i < n - 1, padding: '' };
    const paddingBytes = innerBytes - Buffer.byteLength(JSON.stringify(chunk));
    assert.ok(paddingBytes >= 0, 'configured inner size fits a sync message');
    chunk.padding = 'x'.repeat(paddingBytes);
    bodies.push(await phone.seal(JSON.stringify(chunk)));
  }
  return bodies;
}

const msgId = body => JSON.parse(body).msg_id;

async function assertInbox(lab, bodies, wait = WAIT) {
  const expected = new Set(bodies.map(msgId));
  const ids = await waitFor(async () => {
    const seen = await lab.inboxIds();
    return seen.length >= bodies.length && seen;
  }, { ...wait, what: 'all sync records in the agent inbox' });
  assert.equal(ids.length, bodies.length);
  assert.equal(new Set(ids).size, bodies.length, 'inbox records are unique');
  assert.ok(ids.every(id => expected.has(id)), 'inbox holds exactly the uploaded envelopes');
}

async function senderRows(phone) {
  const response = await fetch(`${RELAY}/v1/messages`, { headers: { Authorization: `Bearer ${phone.token}` }, signal: AbortSignal.timeout(10_000) });
  assert.equal(response.status, 200);
  return (await response.json()).queue.sender_rows;
}

async function queueOnly(t, phone) {
  const socket = phone.openSocket();
  t.after(() => socket.close());
  let ready = false, closed = false, refused = false, pong = false;
  socket.addEventListener('open', () => socket.send('first_sync'));
  socket.addEventListener('close', () => { closed = true; });
  socket.addEventListener('error', () => { closed = true; });
  socket.addEventListener('message', ({ data }) => {
    if (data === 'pass_open') ready = true;
    if (typeof data === 'string' && data.startsWith('nack ')) refused = true;
    if (data === 'pong') pong = true;
  });
  await waitFor(() => { assert.ok(!closed, 'phone connection stayed open'); return ready; }, { ...WAIT, what: 'first-sync offer for the queue-only phone' });
  return async () => {
    assert.equal(socket.readyState, WebSocket.OPEN);
    socket.send('ping');
    await waitFor(() => { assert.ok(!closed, 'phone connection stayed open'); return pong; }, { ...WAIT, what: 'heartbeat after queued uploads' });
    assert.equal(refused, false, 'Relay accepted a queue-only phone');
  };
}

describe('first-sync pass-through against the real relay', { skip: !RELAY }, () => {
  it('acknowledges each upload without adding sender rows to the relay queue', { timeout: TIMEOUT }, async t => {
    const lab = await pairedAgent(t, { receiveFixture: true });
    const bodies = await sealSync(lab.phone, COUNT);
    const result = await lab.phone.passSync(bodies, {
      async onOpen() {
        // A running poll could drain an accidental queue row before the phone sees it.
        writeFileSync(join(lab.home, '.e2e-receive-pause'), 'pass-through', { mode: 0o600 });
        await waitFor(() => existsSync(join(lab.home, '.e2e-receive-paused')), { ...WAIT, what: 'receiver polling to pause' });
      },
      async onAck() { assert.equal(await senderRows(lab.phone), 0); },
    });
    assert.deepEqual(result, { passed: COUNT, fellBack: 0, reason: null });
    await assertInbox(lab, bodies);
  });

  it('queues the rest in order when the receiving connection drops halfway through', { timeout: TIMEOUT }, async t => {
    const lab = await pairedAgent(t);
    const bodies = await sealSync(lab.phone, COUNT);
    let closed = false;
    const result = await lab.phone.passSync(bodies, {
      onOpen(socket) { socket.addEventListener('message', ({ data }) => { if (data === 'pass_closed') closed = true; }); },
      async onAck(passed) {
        if (passed !== COUNT / 2) return;
        await lab.stopReceive();
        await waitFor(() => closed, { ...WAIT, what: 'Relay to report the receiving connection closed' });
      },
    });
    assert.equal(result.reason, 'pass_closed');
    assert.ok(result.passed >= COUNT / 2 && result.fellBack > 0, 'the break left envelopes for the queue');
    assert.equal(result.passed + result.fellBack, COUNT);
    assert.deepEqual(lab.phone.sent.map(({ msg_id }) => msg_id), bodies.slice(-result.fellBack).map(msgId), 'fallback uploaded the unacknowledged envelopes in order');
    assert.equal(await senderRows(lab.phone), result.fellBack);
    await lab.startReceive();
    await assertInbox(lab, bodies);
  });

  it('falls back to the queue when the receiver has its live connection disabled', { timeout: TIMEOUT }, async t => {
    const lab = await pairedAgent(t, { fastPath: 'off' });
    const bodies = await sealSync(lab.phone, COUNT);
    assert.deepEqual(await lab.phone.passSync(bodies, { openTimeoutMs: 5_000 }), { passed: 0, fellBack: COUNT, reason: 'open_timeout' });
    await assertInbox(lab, bodies);
  });

  it('keeps the phone connection healthy when it ignores the offer and uploads by HTTP', { timeout: TIMEOUT }, async t => {
    const lab = await pairedAgent(t);
    const assertConnection = await queueOnly(t, lab.phone);
    const bodies = await sealSync(lab.phone, COUNT);
    for (const body of bodies) await lab.phone.postEnvelope(body);
    await assertInbox(lab, bodies);
    await assertConnection();
  });

  it('measures equal-size first-sync uploads over the queue and pass-through', { timeout: 1_800_000 }, async t => {
    const n = Number(process.env.SYNCKY_PASS_N ?? 60);
    const bytes = Number(process.env.SYNCKY_PASS_INNER_BYTES ?? 170_000);
    assert.ok(Number.isSafeInteger(n) && n > 0, 'SYNCKY_PASS_N must be a positive integer');
    assert.ok(Number.isSafeInteger(bytes) && bytes > 0 && bytes <= MAX_INNER_BYTES, 'SYNCKY_PASS_INNER_BYTES must fit a sync chunk');

    const queued = await pairedAgent(t);
    const queueBodies = await sealSync(queued.phone, n, bytes);
    const assertConnection = await queueOnly(t, queued.phone);
    const queueStart = performance.now();
    let phoneLimited = 0;
    for (const body of queueBodies) {
      for (;;) {
        try { await queued.phone.postEnvelope(body); break; }
        catch (error) {
          if (error.status !== 429) throw error;
          phoneLimited++;
          await delay(1000);
        }
      }
    }
    await assertInbox(queued, queueBodies, SLOW);
    const queueMs = Math.round(performance.now() - queueStart);
    await assertConnection();
    await queued.stopReceive();

    const passed = await pairedAgent(t);
    const passBodies = await sealSync(passed.phone, n, bytes);
    let passStart;
    const result = await passed.phone.passSync(passBodies, { onOpen() { passStart = performance.now(); } });
    assert.deepEqual(result, { passed: n, fellBack: 0, reason: null });
    await assertInbox(passed, passBodies, SLOW);
    const passMs = Math.round(performance.now() - passStart);

    const queue429 = queued.rateLimited() + phoneLimited, pass429 = passed.rateLimited();
    process.stdout.write(`pass-through timing: n=${n} bytes=${bytes} queue_ms=${queueMs} pass_ms=${passMs} queue_429=${queue429} pass_429=${pass429}\n`);
    const dir = process.env.SYNCKY_E2E_RUN_DIR;
    if (dir) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'pass-through-timing.json'), JSON.stringify({ n, bytes, queue_ms: queueMs, pass_ms: passMs, queue_429: queue429, pass_429: pass429 }) + '\n');
    }
  });
});
