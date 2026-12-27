import { startLegacyPairing } from '../support/legacy-pairing.js';
import { before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { updateHomeState } from '../../src/home-state.js';
import { agentBin } from '../support/agent-bin.js';
import { createFakePhone } from '../support/fake-phone.js';
import { tempHome, waitFor } from '../support/helpers.js';
import { createFixtureRuntime } from '../support/receive-fixture.js';
import { waitForSend } from '../support/send-receipt.js';
import { futureEcho } from '../support/skill-extension.js';

const RELAY = process.env.SYNCKY_E2E_RELAY;
const BIN = process.env.SYNCKY_E2E_AGENT_BIN || agentBin();
const launch = args => /\.m?js$/.test(BIN) ? [process.execPath, [BIN, ...args]] : [BIN, args];
const WAIT = { timeoutMs: 30_000, intervalMs: 250 };
const TIMEOUT = 60_000;
const SKIP = RELAY ? false : 'SYNCKY_E2E_RELAY is not set';

// The real receiver's reconnect and fallback against the relay's lease and poll floor; each side's unit tests use a double of the other.
describe('the renewable connection between the real agent and relay (wrangler dev)', { skip: SKIP }, () => {
  const env = () => {
    const result = { ...process.env, SYNCKY_INVITE: process.env.SYNCKY_E2E_INVITE || 'dev-invite' };
    for (const key of ['SYNCKY_AGENT_HOME', 'SYNCKY_RELAY_URL', 'SYNCKY_LOG_LEVEL', 'SYNCKY_URL_SCHEME']) delete result[key];
    return result;
  };
  async function run(args, { home, input } = {}) {
    const child = spawn(...launch(['--home', home, ...args]), { env: env(), stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
    if (input !== undefined) { child.stdin.on('error', () => {}); child.stdin.end(input); }
    let stdout = '', stderr = '';
    child.stdout.on('data', c => { stdout += c; }); child.stderr.on('data', c => { stderr += c; });
    const timer = setTimeout(() => child.kill('SIGKILL'), 60_000);
    const code = await new Promise((resolve, reject) => { child.on('error', reject); child.on('close', resolve); }).finally(() => clearTimeout(timer));
    return { code, stdout, stderr };
  }
  async function json(args, options = {}) {
    const output = await run(args[0] === 'send' ? args : [...args, '--json'], options);
    assert.equal(output.code, 0, `agent ${args[0]} exited ${output.code}`);
    return JSON.parse(output.stdout);
  }
  before(async () => { assert.equal((await fetch(`${RELAY}/v1/health`)).status, 200); });

  it('sends Card and Arrange Home CLI commands through their relay grants', { timeout: TIMEOUT }, async t => {
    const fixture = tempHome(), local = { home: fixture.home };
    t.after(fixture.cleanup);
    await json(['init', '--relay', RELAY, '--name', 'Home fixture agent'], local);
    const pairing = await startLegacyPairing(fixture.home, { v1: true });
    const phone = createFakePhone({ relayUrl: RELAY });
    await phone.pair(pairing.uri);
    assert.equal((await run(['receive', '--once'], local)).code, 0);
    assert.equal((await json(['confirm', phone.memberId, phone.fingerprint()], local)).state, 'confirmed');

    const headers = { Authorization: `Bearer ${phone.token}`, 'Content-Type': 'application/json' };
    const expiration = new Date(Date.now() + 86_400_000).toISOString();
    const proof = await fetch(`${RELAY}/v1/members/me/plan`, { method: 'POST', headers,
      body: JSON.stringify({ proof: `mock:pro:${expiration}` }) });
    assert.equal(proof.status, 200);
    await proof.body?.cancel();
    const at = new Date().toISOString();
    const grant = await fetch(`${RELAY}/v1/features`, { method: 'PUT', headers,
      body: JSON.stringify({ agent_member_id: phone.agentMemberId, revision: 1, incarnations: { card: 1, home: 1 },
        features: ['card', 'home'].map(feature => ({ feature, set_at: at })) }) });
    assert.equal(grant.status, 200);
    const { grants } = await grant.json();
    assert.equal(grants.card.enabled, true);
    assert.equal(grants.home.enabled, true);

    const card = { schema: 1, id: 'relay-card', revision: 1, generated_at: at, title: 'Card fixture', summary: 'Two entries',
      compact: [{ t: 'value', value: '2' }] };
    const changes = [{ op: 'add', widget: 'today', size: 'compact', last: true }];
    const set = await run(['card', 'set', '--to', phone.memberId, '--json', '-'], { ...local, input: JSON.stringify(card) });
    assert.equal(set.code, 0);
    const apply = await run(['home', 'apply', '--to', phone.memberId, '--json', '-'],
      { ...local, input: JSON.stringify({ changes }) });
    assert.equal(apply.code, 0);

    const commands = await phone.fetchCommands();
    assert.deepEqual(commands.map(command => command.type), ['card', 'home']);
    assert.ok(JSON.stringify(commands[0].card) === JSON.stringify(card));
    assert.deepEqual(commands[1].changes, changes);
  });

  for (const mode of ['Pro', 'reconnected Pro', 'free']) it(`round-trips encrypted controls on a ${mode} hub`, { timeout: TIMEOUT }, async () => {
    const entitled = mode !== 'free';
    const fixture = tempHome(), local = { home: fixture.home }, attempts = [];
    let receiver;
    try {
      await json(['init', '--relay', RELAY, '--name', 'Lease test agent'], local);
      const pairing = await startLegacyPairing(fixture.home, { v1: true });
      const phone = createFakePhone({ relayUrl: RELAY });
      await phone.pair(pairing.uri);
      assert.equal((await run(['receive', '--once'], local)).code, 0);
      assert.equal((await json(['confirm', phone.memberId, phone.fingerprint()], local)).state, 'confirmed');
      if (entitled) {
        const expiration = new Date(Date.now() + 86_400_000).toISOString();
        const proof = await fetch(`${RELAY}/v1/members/me/plan`, { method: 'POST',
          headers: { Authorization: `Bearer ${phone.token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ proof: `mock:pro:${expiration}` }) });
        assert.equal(proof.status, 200);
        await proof.body?.cancel();
        const grant = await fetch(`${RELAY}/v1/features`, { method: 'PUT',
          headers: { Authorization: `Bearer ${phone.token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ agent_member_id: phone.agentMemberId, revision: 1,
            features: [{ feature: 'renewable_connection', set_at: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z') }] }) });
        assert.equal(grant.status, 200, 'the phone allows the renewable connection for this agent');
        await grant.body?.cancel();
      }

      let at = Date.now() + 31 * 60_000;
      if (entitled) updateHomeState(fixture.home, state => { state.transport.last_poll_at = at - 1000; });
      class ObservedWebSocket extends WebSocket {
        constructor(url, options) {
          super(url, options);
          const attempt = { query: new URL(url).search, disconnect: () => this.close() };
          attempts.push(attempt);
          this.addEventListener('message', ({ data }) => { if (data === 'pong') attempt.admitted = true; });
          this.addEventListener('close', ({ code }) => { attempt.closed = code; });
        }
      }
      const runtime = await createFixtureRuntime({ ...local, agentBin: BIN, useConfiguredCadence: true,
        now: () => new Date(at), WebSocket: ObservedWebSocket, env: { SYNCKY_HEARTBEAT: 'off' } });
      receiver = runtime.poller.start();
      await waitFor(() => runtime.status().transport.last_poll_at === at &&
        (entitled ? attempts[0]?.admitted : attempts[0]?.closed === 4403), { ...WAIT, what: 'lease decision and ordinary catch-up' });
      assert.equal(attempts[0].query, '?lease=always_on');
      const scheduled = runtime.status().transport.next_poll_at;
      assert.equal(scheduled, at + 1_800_000);

      if (mode === 'reconnected Pro') {
        at += 1000;
        attempts[0].disconnect();
        await waitFor(() => attempts[0]?.closed !== undefined && attempts[1]?.admitted && runtime.status().transport.last_poll_at === at,
          { ...WAIT, what: 'Pro receiver restored delivery and caught up after disconnect' });
        assert.equal(attempts[1].query, '?lease=always_on');
      }

      if (entitled) {
        const expiredGrace = await fetch(`${RELAY}/__test/first-sync-clear-ordinary-lease`, {
          method: 'POST', headers: { Authorization: `Bearer ${phone.token}` },
        });
        assert.equal(expiredGrace.status, 204);
        await assert.rejects(runtime.relay.getMessages(), error => error.status === 429 && error.retryAfterS > 0,
          'the relay refuses an early fetch before the phone sends a reply');
      }

      at += 1000;
      const sent = await json(['send', '--type', futureEcho.type, '--to', phone.memberId, '--json', '-'],
        { ...local, input: JSON.stringify(futureEcho) });
      const receipt = await waitForSend(sent, () => json(['status'], local), WAIT);
      await phone.fetchCommands();
      const received = phone.controlReceived.find(row => row.msg_id === receipt.msg_id);
      assert.ok(received, 'phone authenticated the request');
      const { seq, msg_id, ...echo } = received;
      assert.ok(JSON.stringify(echo) === JSON.stringify(futureEcho), 'request arrives unchanged');
      const reply = await phone.sendControl(echo);
      if (!entitled) {
        await delay(1100);
        assert.ok(runtime.status().transport.acked_seq < reply.seq, 'free receiver waits for the next scheduled poll');
        at = scheduled;
      }
      await waitFor(() => runtime.status().transport.acked_seq >= reply.seq, { ...WAIT, what: 'durable acknowledgement of the reply' });
      assert.equal(runtime.status().transport.last_poll_at, at);
      const page = await json(['inbox', '--type', futureEcho.type], { ...local, privateOutput: true });
      assert.equal(page.records.length, 1);
      assert.ok(JSON.stringify(page.records[0].inner) === JSON.stringify(echo), 'receiver stored the authenticated reply');
      if (!entitled) {
        await waitFor(() => attempts[1]?.closed === 4403, { ...WAIT, what: 'the free receiver rechecks the renewable connection and is refused again' });
        assert.equal(attempts[1].query, '?lease=always_on');
      }
      assert.equal(attempts.length, entitled && mode !== 'reconnected Pro' ? 1 : 2);
    } finally {
      await receiver?.stop();
      fixture.cleanup();
    }
  });
});
