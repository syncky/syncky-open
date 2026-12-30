import { errorHint } from '../../src/error-guidance.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { AGENT_VERSION, createRuntime } from '../../src/runtime.js';
import { createPairingService, readPairingFile } from '../../src/pairing.js';
import { createHomeState, readHomeState, updateHomeState, createCipherFiles } from '../../src/home-state.js';
import { saveConfig } from '../../src/config.js';
import { saveSecrets } from '../../src/secrets.js';
import { createInbox } from '../../src/inbox.js';
import { createFakePhone } from '../support/fake-phone.js';
import { startRelayDouble } from '../support/relay-double.js';
import { runCli, tempHome } from '../support/helpers.js';
import { main } from '../../src/cli.js';
import { acquireHomeLock, atomicPrivateWrite } from '../../src/protected-files.js';
import { RETRY_POLICY } from '../../src/relay-client.js';
import { buildPairUri, parsePairUri } from '../../src/pair-uri.js';
import { loadVectors } from '../../src/protocol-files.js';
import { b64uDecode, formatTimestamp } from '../../src/encoding.js';
import { PAIRING_ACCESS_NOTICE, PAIRING_REPLY_MS } from '../../src/pairing-access.js';
import { createOutbox } from '../../src/outbox.js';
import { isShortPairUri, linkFingerprint } from '../../src/pair-link.js';
import { fixture as localHome, identity, keys } from '../support/thin-home.js';
import { agentBin } from '../support/agent-bin.js';
import { decodeQr, pngModules, svgModules } from '../support/qr-decode.js';
import { startLegacyPairing } from '../support/legacy-pairing.js';
import { pairingWaitHome } from '../support/relay-socket.js';
import { delivery } from '../support/thin-transport.js';
import { pairProof } from '../../src/pair-code.js';

for (const v1 of [false, true]) for (const kind of ['joined', 'joined_scoped', 'bare', 'resolved', 'no_reply']) test(`CLI wait restores expired ${kind} v${v1 ? 1 : 2} binding after restart without a relay link lookup`, async t => {
  const f = await fixture(t), scoped = ['joined_scoped', 'resolved', 'no_reply'].includes(kind), joined = kind.startsWith('joined');
  const started = v1 && scoped ? await startLegacyV1(f) : await f.legacy({ v1, ...(scoped && { read: ['steps'] }) });
  const phone = createFakePhone({ relayUrl: f.relay.url }); await phone.pair(started.uri);
  await f.pairing.refreshPairing(started.pairing_id);
  assert.ok(readHomeState(f.home).pairings[started.pairing_id].public_key === phone.publicKey);
  if (!joined) f.pairing.confirmWithFingerprint(phone.memberId, phone.fingerprint());
  if (kind === 'resolved') updateHomeState(f.home, s => {
    Object.assign(s.pairings[started.pairing_id].access, { state: 'resolved', decided_at: f.now().toISOString(),
      outcomes: { read: [{ type: 'steps', outcome: 'declined' }], write: [] } });
  });
  f.advance(3600000);
  let lookups = 0;
  const result = await runCli(['--home', f.home, 'wait', '--timeout', '10'], { now: f.now, fetch: (url, options) => {
    if (new URL(url).pathname.startsWith('/v1/pairings/')) { lookups++; throw Error('expired link lookup'); }
    return fetch(url, options);
  } });
  assert.equal(result.code, 0, result.stderr); assert.equal(lookups, 0);
  const value = JSON.parse(result.stdout);
  assert.equal(value.member.state, joined ? 'joined' : 'confirmed');
  assert.equal(value.member.fingerprint, phone.fingerprint());
  if (scoped && !joined) {
    assert.equal(value.member.pairing_access.state, kind);
    assert.equal(value.member.pairing_access.notice, kind === 'no_reply' ? PAIRING_ACCESS_NOTICE : null);
  }
  if (!joined) {
    await phone.fetchCommands();
    assert.equal(phone.controlReceived.filter(r => r.type === 'confirmed').length, 1);
  }
});

test('wait rechecks confirmation after a scoped receive observes revocation', async t => {
  const f = await fixture(t), started = await startLegacyV1(f);
  const phone = createFakePhone({ relayUrl: f.relay.url }); await phone.pair(started.uri);
  await f.pairing.refreshPairing(started.pairing_id); f.pairing.confirmWithFingerprint(phone.memberId, phone.fingerprint());
  await phone.revokeSelf();
  const result = await runCli(['--home', f.home, 'wait', '--timeout', '10'], { now: f.now });
  assert.equal(result.code, 4); assert.equal(result.stdout, '');
  assert.equal(JSON.parse(result.stderr.trim().split('\n').at(-1)).error, 'invalid_transition');
});

test('explicit wait restores legacy bare bindings without a stored key while preserving current membership checks', async t => {
  const f = await fixture(t), started = await f.legacy();
  const phone = createFakePhone({ relayUrl: f.relay.url }); await phone.pair(started.uri);
  await f.pairing.refreshPairing(started.pairing_id);
  f.pairing.confirmWithFingerprint(phone.memberId, phone.fingerprint());
  updateHomeState(f.home, s => { delete s.pairings[started.pairing_id].public_key; });
  f.advance(3600000);
  const result = await runCli(['--home', f.home, 'wait'], { now: f.now });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).member.state, 'confirmed');
});

for (const invalid of ['stale_key', 'wrong_pairing', 'missing_member', 'revoked', 'rejected', 'forgotten', 'unpaired', 'unpaired_empty', 'hub_revoked', 'hub_deleted']) test(`wait excludes an expired completed ${invalid} binding without fetching it`, async t => {
  const f = await fixture(t), started = await f.legacy({ v1: true });
  const phone = createFakePhone({ relayUrl: f.relay.url }); await phone.pair(started.uri);
  await f.pairing.refreshPairing(started.pairing_id);
  if (invalid === 'forgotten') {
    await f.pairing.rejectMember(phone.memberId); f.pairing.forgetMember(phone.memberId, { yes: true });
  } else updateHomeState(f.home, s => {
    const member = s.members[phone.memberId], row = s.pairings[started.pairing_id];
    if (invalid === 'stale_key') row.public_key = s.identity.public_key;
    if (invalid === 'wrong_pairing') member.pairing_id = null;
    if (invalid === 'missing_member') delete s.members[phone.memberId];
    if (['revoked', 'rejected'].includes(invalid)) member.state = invalid;
    if (invalid === 'unpaired') member.unpair_reason = 'user';
    if (invalid === 'unpaired_empty') member.unpair_reason = '';
    if (invalid.startsWith('hub_')) s.transport[invalid] = true;
  });
  f.advance(3600000);
  let fetches = 0;
  const result = await runCli(['--home', f.home, 'wait'], { now: f.now, fetch: () => { fetches++; throw Error('unexpected relay lookup'); } });
  assert.equal(result.code, 4); assert.equal(JSON.parse(result.stderr).error, 'pairing_expired'); assert.equal(fetches, 0);
});

test('wait prefers a newer pending link and never substitutes an older binding after expiry', async t => {
  const f = await fixture(t), first = await f.legacy({ v1: true });
  const phone = createFakePhone({ relayUrl: f.relay.url }); await phone.pair(first.uri);
  await f.pairing.refreshPairing(first.pairing_id);
  f.advance(1000);
  const second = await f.legacy({ v1: true });
  const other = createFakePhone({ relayUrl: f.relay.url }); await other.pair(second.uri);
  await f.pairing.refreshPairing(second.pairing_id);
  updateHomeState(f.home, s => { s.pairings[second.pairing_id].expires_at = new Date(Date.parse(first.expires_at) + 1000).toISOString(); });
  const pending = await f.legacy({ v1: true });
  assert.equal(f.pairing.currentPairing({ includeCompleted: true }).pairing_id, pending.pairing_id);
  const waiting = await runCli(['--home', f.home, 'wait', '--timeout', '1'], { now: f.now, sleep: async ms => f.advance(ms) });
  assert.equal(waiting.code, 4); assert.equal(JSON.parse(waiting.stderr).error, 'timeout');
  f.advance(3600000);
  assert.equal(f.pairing.currentPairing({ includeCompleted: true }), null);
  for (const status of ['pending', 'expired']) {
    updateHomeState(f.home, s => { s.pairings[pending.pairing_id].status = status; });
    let fetches = 0;
    const result = await runCli(['--home', f.home, 'wait'], { now: f.now, fetch: () => { fetches++; throw Error('unexpected expired pairing lookup'); } });
    assert.equal(result.code, 4); assert.equal(result.stdout, '');
    assert.equal(JSON.parse(result.stderr).error, 'pairing_expired'); assert.equal(fetches, 0);
    assert.equal(f.pairing.currentPairing({ includeCompleted: true, graceMs: 60000 }), null);
  }
  fs.unlinkSync(join(f.home, 'pairing.json'));
  assert.equal(f.pairing.currentPairing({ includeCompleted: true }).pairing_id, second.pairing_id);
  updateHomeState(f.home, s => { s.members[other.memberId].state = 'revoked'; });
  assert.equal(f.pairing.currentPairing({ includeCompleted: true }).pairing_id, first.pairing_id);
});

for (const response of ['404', 'expired']) for (const newer of [false, true]) for (const confirmed of [false, true]) test(`late ${response} preserves concurrent ${confirmed ? 'confirmed' : 'joined'} binding and ${newer ? 'resolved reply with newer credentials' : 'awaiting reply'}`, async t => {
  const f = await fixture(t), started = await f.legacy({ read: ['steps'] });
  const phone = createFakePhone({ relayUrl: f.relay.url }); await phone.pair(started.uri);
  let next;
  const service = createPairingService({ home: f.home, now: f.now, relay: { getPairing: async () => {
    await f.pairing.refreshPairing(started.pairing_id);
    if (confirmed || newer) f.pairing.confirmWithFingerprint(phone.memberId, phone.fingerprint());
    if (newer) {
      updateHomeState(f.home, s => { Object.assign(s.pairings[started.pairing_id].access, { state: 'resolved', decided_at: f.now().toISOString(),
        outcomes: { read: [{ type: 'steps', outcome: 'allowed' }], write: [] } }); });
      next = await f.legacy();
    }
    if (response === '404') throw Object.assign(Error('late missing link'), { status: 404 });
    return { status: 'expired' };
  } } });
  const result = await service.refreshPairing(started.pairing_id);
  assert.equal(result.status, 'completed'); assert.equal(result.member.state, confirmed || newer ? 'confirmed' : 'joined');
  const state = readHomeState(f.home);
  assert.equal(state.pairings[started.pairing_id].status, 'completed');
  assert.equal(state.pairings[started.pairing_id].access.state, newer ? 'resolved' : 'awaiting');
  assert.equal(readPairingFile(f.home)?.pairing_id ?? null, next?.pairing_id ?? null);
  assert.equal(service.currentPairing({ includeCompleted: true }).pairing_id, next?.pairing_id ?? started.pairing_id);
});

async function fixture(t, options) {
  const tmp = tempHome(), relay = await startRelayDouble({ invite: 'pair-fixture', ...options });
  t.after(async () => { await relay.stop(); tmp.cleanup(); });
  assert.equal((await runCli(['--home', tmp.home, 'init', '--name', 'Lab', '--relay', relay.url], { env: { SYNCKY_INVITE: 'pair-fixture' } })).code, 0);
  let at = Date.now(); const now = () => new Date(at);
  const runtime = createRuntime({ home: tmp.home, env: {}, now, flags: { "poll-interval": "300" } });
  const pairing = createPairingService({ home: tmp.home, relay: runtime.relay, publicKey: readHomeState(tmp.home).identity.public_key, agentName: 'Lab', now });
  return { ...tmp, relay, runtime, pairing, now, legacy: options => startLegacyPairing(tmp.home, { ...options, runtime, now }), advance: (ms = 300000) => { at += ms; } };
}

function shortFixture(t, { origin = 'https://relay.syncky.app', name = 'Lab', urlScheme, store } = {}) {
  const home = localHome(t);
  createHomeState(home, identity);
  saveConfig(home, { relay_url: origin, name, url_scheme: urlScheme });
  saveSecrets(home, { private_key: keys.agent.sk, public_key: keys.agent.pk, token: `sk_${identity.hub_id}_${'T'.repeat(40)}`,
    webhook_secret: `whsec_${'W'.repeat(43)}` });
  let at = Date.now(), count = 0;
  const now = () => new Date(at), advance = ms => { at += ms; };
  const requests = [];
  const fetch = async (url, options) => {
    const path = new URL(url).pathname;
    requests.push(path === '/v1/pair-links' ? 'E22' : path);
    if (path === '/v1/pairings') {
      const isPublic = JSON.parse(options.body).public === true;
      return Response.json({ hub_id: identity.hub_id, pairing_id: `p_${Buffer.alloc(16, ++count).toString('base64url')}`,
        expires_at: new Date(at + 600_000).toISOString(), ...(isPublic ? { public_join: true } : { pairing_token: `pt_${'T'.repeat(43)}` }) }, { status: 201 });
    }
    if (path === '/v1/pair-links') {
      const body = JSON.parse(options.body);
      return store ? store(body, options) : Response.json({}, { status: 201 });
    }
    assert.match(path, /^\/v1\/pairings\//);
    return Response.json({ status: 'pending' });
  };
  const cli = (args, options) => runCli(['--home', home, ...args], { fetch, now, ...options });
  const start = async (args = [], options) => {
    const result = await cli(['pair', '--json', ...args], options);
    assert.equal(result.code, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  return { home, requests, start, cli, advance };
}

const pairingDayMs = 24 * 60 * 60 * 1000;

test('a relay cannot keep a new pairing open for years or accept a correct pick after its capped reply window', async t => {
  for (const late of [false, true]) await t.test(late ? 'pick just after the deadline' : 'pick just before the deadline', async t => {
    const { home, now, clock, pending } = pairingWaitHome(t);
    const answerAt = clock.now() + 1123;
    const limit = Math.floor((answerAt + pairingDayMs) / 1000) * 1000;
    const expires_at = formatTimestamp(answerAt + 365 * 5 * pairingDayMs);
    const member = { member_id: keys.dev1.member_id, role: 'device', public_key: keys.dev1.pk, pairing_id: pending.pairing_id };
    const fetch = async url => {
      switch (new URL(url).pathname) {
        case '/v1/pairings':
          clock.advance(answerAt - clock.now());
          return Response.json({ pairing_id: pending.pairing_id, hub_id: identity.hub_id, expires_at, public_join: true }, { status: 201 });
        case `/v1/pairings/${pending.pairing_id}`:
          return Response.json({ ...member, expires_at, status: 'completed', completed_at: now().toISOString() });
        case '/v1/members': return Response.json({ members: [{ ...member, expires_at }] });
        default: assert.fail('unexpected relay request');
      }
    };
    const result = await runCli(['--home', home, 'pair', '--json', '--no-qr-png'], { fetch, now });
    assert.equal(result.code, 0, result.stderr);
    const shown = JSON.parse(result.stdout), row = () => readHomeState(home).pairings[shown.pairing_id];
    const expected = formatTimestamp(limit);
    assert.equal(shown.expires_at, expected);
    assert.equal(readPairingFile(home).expires_at, expected);
    assert.equal(row().expires_at, expected);

    const runtime = createRuntime({ home, now, fetch, env: {} });
    const service = createPairingService({ home, now, relay: runtime.relay, publicKey: keys.agent.pk, agentName: 'Test' });
    assert.equal((await service.refreshPairing(shown.pairing_id)).status, 'completed');
    assert.equal(row().expires_at, expected);
    clock.advance(limit + PAIRING_REPLY_MS + (late ? 1 : -1) - clock.now());
    const pick = await delivery(runtime.transport, 1, { v: 1, type: 'pair_pick', choice: shown.code.split(' ').at(-1) });
    const outcome = await runtime.inbound.receive(pick);
    const saved = readHomeState(home).members[member.member_id];
    if (late) {
      assert.deepEqual(outcome, { status: 'poison', code: 'pair_pick_wrong' });
      assert.equal(saved.pick_failed, true);
      assert.equal(saved.state, 'joined');
    } else {
      assert.equal(outcome.status, 'stored');
      assert.equal(saved.state, 'confirmed');
    }
  });
});

test('pairing preserves relay expiry timestamps within the local lifetime limit', async t => {
  for (const offset of [0, -600_000]) {
    const { home, now, clock, pending } = pairingWaitHome(t);
    clock.advance(123);
    const expires_at = new Date(clock.now() + pairingDayMs + offset).toISOString().replace('Z', '000Z');
    const fetch = async () => Response.json({ pairing_id: pending.pairing_id, hub_id: identity.hub_id, expires_at, public_join: true }, { status: 201 });
    const result = await runCli(['--home', home, 'pair', '--json', '--no-qr-png'], { fetch, now });
    assert.equal(result.code, 0, result.stderr);
    const shown = JSON.parse(result.stdout);
    assert.equal(shown.expires_at, expires_at);
    assert.equal(readPairingFile(home).expires_at, expires_at);
    assert.equal(readHomeState(home).pairings[shown.pairing_id].expires_at, expires_at);
  }
});

test('a relay without the link endpoint gets a long v3 link', async t => {
  const f = shortFixture(t, { store: () => Response.json({ error: 'not_found' }, { status: 404 }) });
  const shown = await f.start();
  assert.deepEqual(f.requests, ['/v1/pairings', 'E22']);
  assert.equal(shown.version, 3);
  assert.equal(shown.link_form, 'long');
  assert.ok(shown.uri === readPairingFile(f.home).uri && !isShortPairUri(shown.uri));
});

test('self-hosted, non-default-port and HTTP relays are never asked to store a link', async t => {
  for (const origin of ['https://relay.example', 'https://relay.syncky.app:9443', 'http://relay.syncky.app']) {
    const f = shortFixture(t, { origin });
    assert.equal((await f.start()).link_form, 'long');
    assert.deepEqual(f.requests, ['/v1/pairings']);
  }
});

test('a generic labelled relay gets its matching short-link site after one E22 outside the home lock', async t => {
  let record;
  const f = shortFixture(t, { origin: 'https://relay-example.syncky.app:443', urlScheme: 'syncky-example', name: '  Lab | 台所‍  ',
    store: body => {
      const lock = acquireHomeLock(f.home, 'state');
      try {
        assert.equal(readPairingFile(f.home), null);
        assert.deepEqual(readHomeState(f.home).pairings, {});
      } finally { lock.release(); }
      record = body;
      return Response.json({}, { status: 201 });
    } });
  const started = await f.start();
  assert.deepEqual(f.requests, ['/v1/pairings', 'E22']);
  assert.equal(started.link_form, 'short');
  assert.equal(new URL(started.uri).hostname, 'example.syncky.app');
  assert.deepEqual(Object.keys(record).sort(), ['agent_name', 'fingerprint', 'pairing_id', 'salt']);
  assert.equal(record.agent_name, '  Lab | 台所‍  ');
  assert.equal(b64uDecode(record.salt, { length: 16 }).length, 16);
  assert.equal(record.pairing_id, started.pairing_id);
  assert.ok(record.fingerprint === linkFingerprint({ agentPublicKey: keys.agent.pk, hubId: identity.hub_id,
    pairingId: started.pairing_id, salt: record.salt, agentName: record.agent_name }), 'short fingerprint differs');
  const doc = readPairingFile(f.home);
  assert.ok(doc.short_uri === started.uri && !isShortPairUri(doc.uri));
  assert.equal(parsePairUri(doc.uri).value.agentName, record.agent_name);
  const row = readHomeState(f.home).pairings[doc.pairing_id];
  assert.equal(row.expires_at, doc.expires_at);
  assert.equal(row.pick_answer, started.code.split(' ').at(-1));
});

test('a valid configured scheme naming another site falls back and an invalid scheme fails before E2', async t => {
  const origin = 'https://relay-example.syncky.app';
  const valid = shortFixture(t, { origin, urlScheme: 'syncky' });
  const long = await valid.start();
  assert.equal(long.link_form, 'long');
  assert.equal(new URL(long.uri).hostname, 'syncky.app');
  assert.deepEqual(valid.requests, ['/v1/pairings']);
  const invalid = shortFixture(t, { origin, urlScheme: 'syncky-other' });
  const refused = await invalid.cli(['pair', '--json']);
  assert.equal(JSON.parse(refused.stderr).error, 'invalid_url_scheme');
  assert.equal(refused.stdout, '');
  assert.deepEqual(invalid.requests, []);
});

test('a name outside the short form uses the exact name in a long link', async t => {
  const name = 'Lab\u0085Desk', f = shortFixture(t, { name });
  const result = await f.start();
  assert.equal(result.link_form, 'long');
  assert.equal(parsePairUri(result.uri).value.agentName, name);
  assert.deepEqual(f.requests, ['/v1/pairings']);
});

test('a fresh process shows the same short link and code and status and wait make no E22 call', async t => {
  const f = shortFixture(t), started = await f.start();
  const offline = 'data:text/javascript,' + encodeURIComponent(
    "globalThis.fetch = () => { process.stderr.write('unexpected relay request\\n'); throw new Error('offline'); };");
  const args = ['--import', offline, agentBin(), '--home', f.home, 'pair', '--show-qr', '--json'];
  const { stdout, stderr } = await promisify(execFile)(process.execPath, args,
    { env: { PATH: process.env.PATH }, timeout: 2000 });
  assert.equal(stderr, '');
  const shown = JSON.parse(stdout);
  assert.equal(shown.link_form, 'short');
  assert.ok(shown.uri === started.uri && shown.code === started.code && shown.qr_text === started.qr_text, 'redisplay changed the pairing');
  assert.equal((await f.cli(['status'], { fetch: () => assert.fail('status made a relay request') })).code, 0);
  const wait = await f.cli(['wait', '--timeout', '1'], { sleep: async ms => f.advance(ms) });
  assert.equal(JSON.parse(wait.stderr).error, 'timeout');
  assert.equal(f.requests.filter(path => path === 'E22').length, 1);
});

test('home PNG and SVG, external PNG and the reused private PNG on Hermes decode to the displayed short link', async t => {
  const f = shortFixture(t), tmp = tempHome();
  t.after(tmp.cleanup);
  const env = { HERMES_HOME: tmp.root };
  const issued = await f.start(['--qr-png', '--qr-svg']);
  const external = JSON.parse((await f.cli(['pair', '--show-qr', '--json', '--qr-png', join(tmp.root, 'external.png')])).stdout);
  const inode = fs.statSync(issued.qr_png).ino;
  const reuse = JSON.parse((await f.cli(['pair', '--show-qr', '--json'], { env })).stdout).qr_png;
  assert.equal(reuse, issued.qr_png);
  assert.equal(fs.statSync(reuse).ino, inode);
  assert.equal(issued.link_form, 'short');
  assert.equal(f.requests.filter(path => path === 'E22').length, 1);
  for (const path of [issued.qr_png, external.qr_png]) {
    assert.ok(await decodeQr(pngModules(fs.readFileSync(path)), 4) === issued.uri, 'PNG decoded to a different link');
  }
  assert.ok(await decodeQr(svgModules(fs.readFileSync(issued.qr_svg, 'utf8')), 0) === issued.uri, 'SVG decoded to a different link');
});

for (const failure of ['timeout', 409, 404]) test(`an E22 ${failure} publishes one consistent long-link document`, async t => {
  const timers = {
    setTimeout(fn, ms) {
      return ms <= 3000 ? setImmediate(fn) : setTimeout(fn, ms);
    },
    clearTimeout(timer) { clearTimeout(timer); clearImmediate(timer); },
  };
  const f = shortFixture(t, { store: (_body, { signal }) => failure === 'timeout'
    ? new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
    : Response.json({}, { status: failure }) });
  const rename = fs.renameSync, path = join(f.home, 'pairing.json');
  let writes = 0;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === path) writes++;
    return rename(from, to);
  });
  const started = await f.start([], { timers });
  assert.deepEqual(f.requests, ['/v1/pairings', 'E22']);
  assert.equal(writes, 1);
  const doc = readPairingFile(f.home), row = readHomeState(f.home).pairings[doc.pairing_id];
  assert.equal(started.link_form, 'long');
  assert.ok(started.uri === doc.uri && doc.short_uri === undefined, 'failed E22 saved a short link');
  assert.equal(row.status, 'pending');
  assert.equal(row.expires_at, doc.expires_at);
  assert.equal(row.pick_answer, started.code.split(' ').at(-1));
});

for (const interrupted of ['expired', 'replaced']) test(`an E22 success for an ${interrupted} pairing writes no short link`, async t => {
  let replacement;
  const f = shortFixture(t, { store: async () => {
    if (interrupted === 'expired') f.advance(600_000);
    else {
      if (f.requests.filter(route => route === 'E22').length > 1) return Response.json({}, { status: 503 });
      replacement = await f.start(['--no-qr-png']);
    }
    return Response.json({}, { status: 201 });
  } });
  const result = await f.cli(['pair', '--json']);
  assert.equal(JSON.parse(result.stderr).error, 'pairing_expired');
  assert.equal(result.stdout, '');
  const doc = readPairingFile(f.home);
  assert.equal(doc?.pairing_id, replacement?.pairing_id);
  assert.equal(doc?.short_uri, undefined);
  assert.equal(Object.keys(readHomeState(f.home).pairings).length, replacement ? 1 : 0);
});

test('stored short links must be canonical and match the relay site of the long v3 document', async t => {
  const f = shortFixture(t), started = await f.start(), doc = readPairingFile(f.home), path = join(f.home, 'pairing.json');
  assert.ok(doc.short_uri === started.uri);
  for (const changed of [
    { short_uri: started.uri.slice(0, -1) + 'B' },
    { short_uri: started.uri.replace('syncky.app', 'example.syncky.app') },
    { uri: doc.uri.replace('#v=3&', '#v=3&s=http&') },
    { pairing_token: `pt_${'T'.repeat(43)}` },
    { uri: started.uri },
  ]) {
    atomicPrivateWrite(path, JSON.stringify({ ...doc, ...changed }));
    assert.throws(() => readPairingFile(f.home), { code: 'corrupt_state' });
  }
});

test('pair on a relay without public pairing fails with pairing_public_unsupported and prints no link', async t => {
  const f = await fixture(t, { publicPairing: false });
  for (const args of [['--v1', '--v2'], ['--show-qr', '--v2']]) {
    const invalid = await runCli(['--home', f.home, 'pair', ...args], { fetch: () => assert.fail('invalid flags reached the relay') });
    assert.equal(invalid.code, 1);
    assert.equal(invalid.stdout, '');
    assert.equal(JSON.parse(invalid.stderr).error, 'invalid_arguments');
  }
  const result = await runCli(['--home', f.home, 'pair'], { spawn: () => assert.fail('unsupported pairing spawned a waiter') });
  assert.equal(result.code, 4);
  assert.ok(result.stdout === '', 'unsupported public pairing printed output');
  assert.equal(JSON.parse(result.stderr).error, 'pairing_public_unsupported');
  const requests = f.relay.state.requests.filter(r => r.route === 'createPairing');
  assert.deepEqual(requests.map(r => JSON.parse(r.body)), [{ public: true }]);
  assert.equal(readPairingFile(f.home), null);
});

test('pair --read queues exactly one access request after the relay accepted confirmed, also when the agent restarts in between', async t => {
  for (const restart of [false, true]) await t.test(restart ? 'restart and start a new pairing after relay acceptance' : 'continuous agent', async t => {
    const f = await fixture(t);
    const result = await runCli(['--home', f.home, 'pair', '--read', 'steps', '--json'], { now: f.now });
    assert.equal(result.code, 0);
    const started = JSON.parse(result.stdout), phone = createFakePhone({ relayUrl: f.relay.url });
    assert.deepEqual(readPairingFile(f.home).v1_scope, { read: ['steps'], write: [] });
    await phone.pair(started.uri);
    await f.pairing.refreshPairing(started.pairing_id);
    const { body, seq } = await phone.sendPairPick(started.code.split(' ').at(-1));
    assert.equal((await f.runtime.inbound.receive({ ...JSON.parse(body), seq })).status, 'stored');
    const row = () => readHomeState(f.home).pairings[started.pairing_id];
    const confirmation = () => f.runtime.outbox.receipts().find(r => r.type === 'confirmed');
    assert.ok(row().v1_confirmation === confirmation().msg_id);
    assert.equal(confirmation().state, 'pending');
    assert.equal(row().v1_request, undefined);
    await phone.fetchCommands();
    assert.equal(phone.controlReceived.length, 0);

    let runtime = f.runtime;
    if (restart) {
      await createOutbox({ home: f.home, relay: f.runtime.relay, now: f.now }).flush();
      assert.equal(confirmation().state, 'sent');
      assert.equal(row().v1_request, undefined);
      await f.pairing.startPairing();
      runtime = createRuntime({ home: f.home, now: f.now, env: {} });
    }
    await runtime.outbox.flush();
    await runtime.outbox.flush();
    await phone.fetchCommands();
    const ordered = phone.controlReceived.filter(r => ['confirmed', 'access_request'].includes(r.type));
    assert.deepEqual(ordered.map(r => r.type), ['confirmed', 'access_request']);
    assert.deepEqual(ordered[1].read, ['steps']);
    assert.deepEqual(ordered[1].write, []);
    assert.equal(row().v1_request.queued, true);
    assert.equal(runtime.outbox.receipts().filter(r => r.type === 'access_request').length, 1);
  });
});

test('a pairing started with v2 before the upgrade still completes', async t => {
  const { home, now, pending } = pairingWaitHome(t, { heartbeat: 'off', fast_path: 'off' });
  const started = await startLegacyPairing(home, { now, fetch: () => Response.json(pending) });
  const doc = readPairingFile(home);
  const phone = { member_id: keys.dev1.member_id, role: 'device', public_key: keys.dev1.pk };
  let proofEnvelope;
  const resumed = createRuntime({ home, now, env: {}, fetch: (url, { method }) => {
    const path = new URL(url).pathname;
    if (path === `/v1/pairings/${started.pairing_id}`) return Response.json({ ...phone, status: 'completed', completed_at: now().toISOString() });
    if (path === '/v1/members') return Response.json({ members: [phone] });
    if (path === '/v1/messages' && method === 'POST') return Response.json({ seq: 2 }, { status: 201 });
    if (path === '/v1/messages') return Response.json({ messages: [proofEnvelope], next_after: 1, has_more: false });
    if (path === '/v1/acks') return Response.json({ acked_up_to: 1 });
    return Response.json({ state: 'active' });
  } });
  proofEnvelope = await delivery(resumed.transport, 1, { v: 1, type: 'pair_proof',
    proof: pairProof(doc.pair_secret, keys.agent.pk, keys.dev1.pk) });
  const service = createPairingService({ home, relay: resumed.relay, publicKey: keys.agent.pk, agentName: 'Test', now });
  await service.refreshPairing(started.pairing_id);
  await resumed.poller.once();
  const member = resumed.status().members.find(member => member.role === 'device');
  assert.equal(member.state, 'confirmed');
  assert.equal(member.confirmation_method, 'proof');
});

test('a 0.2.x home retains a confirmed phone when another v2 link pairs by its proof', async t => {
  const f = await fixture(t), first = await f.legacy();
  const confirmed = createFakePhone({ relayUrl: f.relay.url });
  await confirmed.pair(first.uri);
  await confirmed.sendPairProof();
  await f.runtime.poller.once();
  const pending = await f.legacy();
  assert.deepEqual(Object.keys(readPairingFile(f.home)).sort(), ['expires_at', 'pair_secret', 'pairing_id', 'pairing_token', 'uri']);
  const restarted = createRuntime({ home: f.home, now: f.now, env: {} });
  assert.equal(restarted.status().members.find(m => m.member_id === confirmed.memberId)?.confirmation_method, 'proof');
  const phone = createFakePhone({ relayUrl: f.relay.url });
  await phone.pair(pending.uri);
  await phone.sendPairProof();
  f.advance();
  await restarted.poller.once();
  const members = restarted.status().members.filter(m => m.role === 'device');
  assert.deepEqual(members.map(m => [m.state, m.confirmation_method]), [['confirmed', 'proof'], ['confirmed', 'proof']]);
});

async function startLegacyV1(f) {
  const started = await f.legacy({ v1: true });
  const doc = readPairingFile(f.home), parsed = parsePairUri(doc.uri, { allowInsecureRelay: true });
  const scope = { request_ref: 'a'.repeat(32), read: ['steps'], write: [] };
  const uri = buildPairUri({ ...parsed.value, requestedScope: scope });
  fs.writeFileSync(join(f.home, 'pairing.json'), JSON.stringify({ ...doc, uri, requested_scope: scope }), { mode: 0o600 });
  updateHomeState(f.home, s => Object.assign(s.pairings[started.pairing_id], { requested_scope: scope, access: { state: 'awaiting', deadline_at: doc.expires_at } }));
  return { ...started, uri };
}

for (const v1 of [false, true]) test(`scoped v${v1 ? 1 : 2} pairing persists its request and binds it before removing credentials`, async t => {
  const f = await fixture(t), started = await f.legacy({ v1, read: ['steps', 'body_mass', 'steps'], write: ['body_mass'] });
  assert.equal(parsePairUri(started.uri, { allowInsecureRelay: true }).value.requestedScope, undefined);
  const scope = readPairingFile(f.home)[v1 ? 'v1_scope' : 'requested_scope'];
  if (!v1) assert.match(scope.request_ref, /^[a-f0-9]{32}$/);
  assert.deepEqual(scope.read, ['body_mass', 'steps']);
  assert.deepEqual(readPairingFile(f.home)[v1 ? 'v1_scope' : 'requested_scope'], scope);
  assert.deepEqual(readHomeState(f.home).pairings[started.pairing_id][v1 ? 'v1_scope' : 'requested_scope'], scope);
  const credentials = readPairingFile(f.home), persisted = fs.readFileSync(join(f.home, 'state.json'), 'utf8');
  for (const secret of [credentials.pair_secret, credentials.pairing_token, credentials.uri].filter(Boolean)) assert.ok(!persisted.includes(secret));
  const phone = createFakePhone({ relayUrl: f.relay.url }); await phone.pair(started.uri);
  await f.pairing.refreshPairing(started.pairing_id);
  assert.equal(readPairingFile(f.home), null);
  const row = readHomeState(f.home).pairings[started.pairing_id];
  assert.deepEqual(row[v1 ? 'v1_scope' : 'requested_scope'], scope);
  assert.equal(row.member_id, phone.memberId); assert.equal(row.public_key, phone.publicKey);
  if (v1) assert.ok(!row.v1_request && !row.access);
  else assert.equal(row.access.state, 'awaiting');
  const next = await f.legacy({ read: ['steps'] });
  assert.notEqual(readPairingFile(f.home).requested_scope.request_ref, scope.request_ref);
  const previous = readHomeState(f.home).pairings[started.pairing_id];
  assert.equal(v1 ? previous.v1_cancelled : previous.access.state, v1 ? true : 'cancelled');
  assert.equal(readHomeState(f.home).pairings[next.pairing_id].expires_at, next.expires_at);
});

test('CLI pair flags normalize both sides and keep diagnostics free of pairing credentials', async t => {
  const f = await fixture(t);
  const result = await runCli(['--home', f.home, 'pair', '--read', 'steps,body_mass,steps', '--write', 'body_mass', '--json']);
  assert.equal(result.code, 0);
  const doc = readPairingFile(f.home), scope = doc.v1_scope;
  assert.equal(parsePairUri(JSON.parse(result.stdout).uri, { allowInsecureRelay: true }).value.requestedScope, undefined);
  assert.deepEqual(scope.read, ['body_mass', 'steps']); assert.deepEqual(scope.write, ['body_mass']);
  for (const value of [doc.pairing_token, doc.uri]) if (value) assert.ok(!result.stderr.includes(value));
});

for (const expired of ['expired', '404']) test(`scoped pairing cleans up only after relay expiry reconciliation (${expired})`, async t => {
  const f = await fixture(t), started = await f.legacy({ read: ['steps'] });
  f.advance(Date.parse(started.expires_at) - f.now().getTime());
  assert.equal(f.pairing.currentPairing(), null);
  assert.ok(readPairingFile(f.home));
  assert.equal(readHomeState(f.home).pairings[started.pairing_id].status, 'pending');
  assert.equal(readHomeState(f.home).pairings[started.pairing_id].access.state, 'awaiting');
  let offline = true;
  const pairing = createPairingService({ home: f.home, now: f.now, relay: { getPairing: async () => {
    if (offline) throw Error('offline');
    if (expired === '404') throw Object.assign(Error('not found'), { status: 404 });
    return { status: 'expired' };
  } } });
  await assert.rejects(pairing.refreshPairing(started.pairing_id), /offline/);
  assert.ok(readPairingFile(f.home));
  assert.equal(f.runtime.status().pairings[0].state, 'awaiting');
  offline = false;
  assert.equal((await pairing.refreshPairing(started.pairing_id)).status, 'expired');
  assert.equal(readPairingFile(f.home), null);
  assert.equal(readHomeState(f.home).pairings[started.pairing_id].status, 'expired');
  assert.equal(readHomeState(f.home).pairings[started.pairing_id].access.state, 'cancelled');
});

for (const path of ['refresh', 'receiver']) for (const v1 of [false, true]) test(`scoped v${v1 ? 1 : 2} ${path} recovers a timely join first observed after expiry and restart`, async t => {
  const f = await fixture(t), started = v1 ? await startLegacyV1(f) : await f.legacy({ read: ['steps'] });
  const scope = readPairingFile(f.home).requested_scope, phone = createFakePhone({ relayUrl: f.relay.url });
  await phone.pair(started.uri);
  const outcomes = { read: [{ type: 'steps', outcome: 'allowed' }], write: [] };
  await phone.postEnvelope(await f.runtime.transport.sealMessage({ hubId: phone.hubId, from: phone.memberId,
    senderPrivateKey: phone.keys.privateKey, recipients: [{ memberId: phone.agentMemberId, publicKey: b64uDecode(phone.agentPublicKey) }],
    innerText: JSON.stringify({ v: 1, type: 'access_reply', request_ref: scope.request_ref, decided_at: f.now().toISOString(), outcome: 'resolved', ...outcomes }) }));
  if (!v1) await phone.sendPairProof();
  f.advance(Date.parse(started.expires_at) + 61000 - f.now().getTime());
  const runtime = createRuntime({ home: f.home, env: {}, now: f.now });
  const pairing = createPairingService({ home: f.home, relay: runtime.relay, publicKey: runtime.status().public_key, agentName: 'Lab', now: f.now });
  assert.equal(pairing.currentPairing({ includeCompleted: true }), null);
  assert.ok(readPairingFile(f.home));
  assert.equal(runtime.status().pairings[0].state, 'awaiting');
  if (path === 'refresh') {
    assert.equal((await pairing.refreshPairing(started.pairing_id)).status, 'completed');
    if (!v1) assert.ok(readHomeState(f.home).members[phone.memberId].pair_proof);
  }
  await runtime.poller.once();
  if (v1) {
    assert.equal(runtime.status().members.find(m => m.member_id === phone.memberId).state, 'joined');
    pairing.confirmWithFingerprint(phone.memberId, phone.fingerprint());
    await runtime.inbound.releaseHeld();
  }
  assert.equal(readPairingFile(f.home), null);
  const row = readHomeState(f.home).pairings[started.pairing_id];
  assert.equal(row.status, 'completed'); assert.equal(row.member_id, phone.memberId);
  assert.deepEqual(row.requested_scope, scope);
  assert.equal(row.access.state, 'resolved'); assert.deepEqual(row.access.outcomes, outcomes);
  assert.equal(Date.parse(row.access.deadline_at), f.now().getTime() + 900000);
  const member = runtime.status().members.find(m => m.member_id === phone.memberId);
  assert.equal(member.state, 'confirmed'); assert.equal(member.confirmation_method, v1 ? 'fingerprint' : 'proof');
  assert.equal(member.scope, null);
});

test('legacy v2 receiver retains proof recovery for a timely join observed after expiry and restart', async t => {
  const f = await fixture(t), started = await f.legacy();
  const phone = createFakePhone({ relayUrl: f.relay.url }); await phone.pair(started.uri); await phone.sendPairProof();
  f.advance(Date.parse(started.expires_at) + 61000 - f.now().getTime());
  assert.equal(f.pairing.currentPairing(), null);
  const runtime = createRuntime({ home: f.home, env: {}, now: f.now });
  await runtime.poller.once();
  assert.equal(readHomeState(f.home).members[phone.memberId].state, 'confirmed');
  assert.equal(readPairingFile(f.home), null);
});

test('completed scoped pairing resumes from its durable member binding after relay link expiry', async t => {
  const f = await fixture(t), started = await f.legacy({ read: ['steps'] });
  const phone = createFakePhone({ relayUrl: f.relay.url }); await phone.pair(started.uri);
  await f.pairing.refreshPairing(started.pairing_id);
  f.advance(Date.parse(started.expires_at) + 61000 - f.now().getTime());
  const service = createPairingService({ home: f.home, publicKey: readHomeState(f.home).identity.public_key, agentName: 'Lab', now: f.now,
    relay: { getPairing: () => { throw Error('completed request must use state'); } } });
  const result = await service.refreshPairing(started.pairing_id);
  assert.equal(result.member.member_id, phone.memberId); assert.equal(result.status, 'completed');
  assert.equal(service.currentPairing({ includeCompleted: true }).pairing_id, started.pairing_id);
});

test('leftover credentials after a committed join cannot expire the bound scoped request', async t => {
  const f = await fixture(t), started = await f.legacy({ read: ['steps'] }), doc = readPairingFile(f.home);
  const phone = createFakePhone({ relayUrl: f.relay.url }); await phone.pair(started.uri);
  await f.pairing.refreshPairing(started.pairing_id);
  fs.writeFileSync(join(f.home, 'pairing.json'), JSON.stringify(doc), { mode: 0o600 });
  updateHomeState(f.home, s => { s.members[phone.memberId].pair_proof = null; });
  f.advance(Date.parse(started.expires_at) + 61000 - f.now().getTime());
  assert.equal(f.pairing.currentPairing({ includeCompleted: true }).pairing_id, started.pairing_id);
  assert.equal(readPairingFile(f.home), null);
  assert.ok(readHomeState(f.home).members[phone.memberId].pair_proof);
  assert.equal(readHomeState(f.home).pairings[started.pairing_id].access.state, 'awaiting');
});

test('pairing files restore only valid optional scope and keep malformed values out of errors', async t => {
  const f = await fixture(t); await f.legacy({ read: ['steps'] });
  const doc = readPairingFile(f.home);
  for (const requested_scope of [{ ...doc.requested_scope, request_ref: 'PRIVATE_CANARY' }, { ...doc.requested_scope, read: ['steps', 'steps'] },
    { ...doc.requested_scope, write: ['workout'] }, { ...doc.requested_scope, extra: 'PRIVATE_CANARY' }]) {
    fs.writeFileSync(join(f.home, 'pairing.json'), JSON.stringify({ ...doc, requested_scope }), { mode: 0o600 });
    assert.throws(() => readPairingFile(f.home), e => e.code === 'corrupt_state' && !e.message.includes('PRIVATE_CANARY'));
  }
});

test('a failed receive after confirmation cannot fabricate a missing-reply notice', async t => {
  const f = await fixture(t), started = await startLegacyV1(f);
  const phone = createFakePhone({ relayUrl: f.relay.url }); await phone.pair(started.uri);
  await f.pairing.refreshPairing(started.pairing_id); f.pairing.confirmWithFingerprint(phone.memberId, phone.fingerprint());
  f.relay.failNext('getMessages', 503);
  await assert.rejects(f.runtime.poller.once());
  const access = f.runtime.status().members.find(m => m.member_id === phone.memberId).pairing_access;
  assert.equal(access.state, 'awaiting'); assert.equal(access.notice, null);
});

test('invalid scoped pair inputs fail before any relay pairing is created and do not echo values', async t => {
  const f = await fixture(t), count = () => f.relay.state.requests.filter(r => r.route === 'createPairing').length;
  const over = loadVectors('pair-uris').cases.find(c => c.name === 'scope_v1_envelope_3_reply_4097');
  assert.ok(over);
  assert.deepEqual(parsePairUri(over.uri, { allowInsecureRelay: true }), { ok: false, code: over.expect.error, param: over.expect.param });
  for (const [args, detail] of [[{ read: [] }, 'empty'], [{ read: [''] }, 'unknown_type'], [{ read: ['PRIVATE_CANARY'] }, 'unknown_type'], [{ write: ['date_of_birth'] }, 'not_writable']]) {
    const before = count();
    await assert.rejects(f.pairing.startPairing(args), e => e.code === 'invalid_input' && e.detail === detail && !e.message.includes('PRIVATE_CANARY'));
    assert.equal(count(), before); assert.equal(readPairingFile(f.home), null);
  }
  for (const value of ['', 'steps,', ',steps', 'steps,,body_mass', 'PRIVATE_CANARY']) {
    const before = count(), result = await runCli(['--home', f.home, 'pair', '--read', value, '--no-qr']);
    assert.notEqual(result.code, 0); assert.equal(count(), before);
    if (value === 'PRIVATE_CANARY') assert.equal(JSON.parse(result.stderr).detail, 'unknown_type');
    assert.doesNotMatch(result.stdout + result.stderr, /PRIVATE_CANARY/);
  }
});

for (const v1 of [true, false]) test(`registration, pair, hold, ${v1 ? 'fingerprint' : 'proof'}, confirmation and revocation keep raw history`, async t => {
  const f = await fixture(t), started = await f.legacy({ v1, qrPng: true, qrSvg: true }), png = started.qr_png, svg = started.qr_svg;
  assert.ok(fs.existsSync(png) && fs.existsSync(svg));
  assert.ok(started.uri.startsWith(`https://syncky.app/pair#v=${v1 ? 1 : 2}&`));
  assert.equal(fs.statSync(join(f.home, 'pairing.json')).mode & 0o777, 0o600);
  const phone = createFakePhone({ relayUrl: f.relay.url }); await phone.pair(started.uri);
  const completed = await f.pairing.refreshPairing(started.pairing_id); assert.equal(completed.status, 'completed');
  assert.ok(readPairingFile(f.home) === null, 'completed pairing credentials retained');
  assert.ok(!fs.existsSync(png) && !fs.existsSync(svg), 'completed pairing images retained');
  assert.equal(f.pairing.currentPairing({ includeCompleted: true }).version, v1 ? 1 : 2);
  await phone.sendSync({ acks: [{ command_id: 'c_158', version: 1, status: 'applied' }] });
  await f.runtime.poller.once(); assert.equal(f.runtime.status().held, 1);
  assert.deepEqual(createInbox(f.home).read(), []);
  if (v1) {
    assert.throws(() => f.pairing.confirmWithFingerprint(phone.memberId, '0000'), { code: 'fingerprint_mismatch' });
    f.pairing.confirmWithFingerprint(phone.memberId, phone.fingerprint());
  } else { await phone.sendPairProof(); f.advance(); }
  await f.runtime.poller.once(); await f.runtime.outbox.flush();
  assert.equal(readHomeState(f.home).members[phone.memberId].state, 'confirmed');
  assert.ok(createInbox(f.home).read().some(r => r.type === 'sync'));
  await phone.fetchCommands(); assert.ok(phone.controlReceived.some(r => r.type === 'confirmed'));
  const agentInfo = phone.controlReceived.find(r => r.type === 'agent_info');
  assert.equal(agentInfo?.v, 1); assert.equal(agentInfo?.version, AGENT_VERSION);
  const before = createInbox(f.home).read(); await phone.revokeSelf(); f.advance(); await f.runtime.poller.once();
  assert.equal(readHomeState(f.home).members[phone.memberId].state, 'revoked');
  assert.deepEqual(createInbox(f.home).read(), before);
  assert.equal(f.pairing.forgetMember(phone.memberId).dry_run, true);
  f.pairing.forgetMember(phone.memberId, { yes: true }); assert.deepEqual(createInbox(f.home).read(), []);
  assert.equal(readHomeState(f.home).members[phone.memberId].state, 'revoked');
});

test('reject revokes only the untrusted member and discards held data without releasing it', async t => {
  const f = await fixture(t), started = await f.legacy();
  const phone = createFakePhone({ relayUrl: f.relay.url }); await phone.pair(started.uri);
  await f.pairing.refreshPairing(started.pairing_id); await phone.sendSync({}); await f.runtime.poller.once();
  assert.equal(f.runtime.status().held, 1); await f.pairing.rejectMember(phone.memberId);
  assert.equal(f.runtime.status().held, 0); assert.deepEqual(createInbox(f.home).read(), []);
  await assert.rejects(phone.sendSync({}), { code: 'invalid_token' });
});

async function confirmedPhone(f) {
  const started = await f.legacy({ v1: true });
  const phone = createFakePhone({ relayUrl: f.relay.url }); await phone.pair(started.uri);
  await f.pairing.refreshPairing(started.pairing_id);
  f.pairing.confirmWithFingerprint(phone.memberId, phone.fingerprint());
  return phone;
}

for (const state of ['joined', 'confirmed']) test(`CLI forget refuses a ${state} phone with fixed relay-first guidance`, async t => {
  const f = await fixture(t), started = await f.legacy({ v1: true });
  const phone = createFakePhone({ relayUrl: f.relay.url }); await phone.pair(started.uri);
  await f.pairing.refreshPairing(started.pairing_id);
  if (state === 'confirmed') f.pairing.confirmWithFingerprint(phone.memberId, phone.fingerprint());
  await phone.sendControl({ type: 'future_echo' }); await f.runtime.poller.once();
  const before = readHomeState(f.home), history = createInbox(f.home).read();
  const held = createCipherFiles(f.home, 'held').list(), requests = f.relay.state.requests.length;
  for (const flags of [[], ['--yes'], ['--json'], ['--yes', '--json']]) {
    const result = await runCli(['--home', f.home, 'forget', phone.memberId, ...flags], {
      fetch: () => { assert.fail('forget must not contact the relay'); },
    });
    assert.equal(result.code, 4); assert.equal(result.stdout, '');
    assert.deepEqual(JSON.parse(result.stderr), {
      error: 'invalid_transition', hint: 'Run revoke <member_id> with the same runner to remove the phone on the relay first, then retry forget.',
    });
    assert.deepEqual(readHomeState(f.home), before);
    assert.deepEqual(createInbox(f.home).read(), history);
    assert.deepEqual(createCipherFiles(f.home, 'held').list(), held);
  }
  for (const flags of [[], ['--yes'], ['--json'], ['--yes', '--json']]) {
    const result = await runCli(['--home', f.home, 'forget', 'm_dev_999999', ...flags]);
    assert.equal(result.code, 4); assert.equal(result.stdout, '');
    assert.deepEqual(JSON.parse(result.stderr), { error: 'unknown_member', hint: errorHint('unknown_member') });
  }
  for (const args of [[], ['not-a-member'], [phone.memberId, 'extra']]) {
    const result = await runCli(['--home', f.home, 'forget', ...args]);
    assert.equal(result.code, 1); assert.equal(result.stdout, '');
    assert.equal(JSON.parse(result.stderr).error, 'invalid_arguments');
    assert.equal(JSON.parse(result.stderr).hint, errorHint(JSON.parse(result.stderr).error));
    assert.doesNotMatch(JSON.parse(result.stderr).hint, /\brevoke\b/);
  }
  assert.equal(f.relay.state.requests.length, requests);
});

for (const [status, code, exit] of [[500, 'internal_error', 2], [401, 'invalid_token', 3]]) {
  test(`CLI reject retains local rejection after relay ${status} and gives fixed recovery guidance`, async t => {
    const f = await fixture(t), started = await f.legacy({ v1: true });
    const phone = createFakePhone({ relayUrl: f.relay.url }); await phone.pair(started.uri);
    await f.pairing.refreshPairing(started.pairing_id);
    await phone.sendControl({ type: 'future_echo' }); await f.runtime.poller.once();
    assert.equal(f.runtime.status().held, 1);
    const outbox = createCipherFiles(f.home, 'outbox'), msgId = '0192e0a0-0000-7000-8000-000000000210';
    outbox.put({ msg_id: msgId, to: [phone.memberId], kind: 'control', body: 'sealed fixture', state: 'pending' });
    const history = createInbox(f.home).read(), requests = f.relay.state.requests.length;
    for (let i = 0; i < (status === 401 ? 1 : RETRY_POLICY.maxAttempts); i++) f.relay.failNext('revokeMember', status);
    const result = await runCli(['--home', f.home, 'reject', phone.memberId, '--json']);
    assert.equal(result.code, exit); assert.equal(result.stdout, '');
    assert.deepEqual(JSON.parse(result.stderr.trim().split('\n').at(-1)), { error: code,
      hint: 'The phone is already rejected locally. Run revoke <member_id> with the same runner after the relay is reachable or the token is fixed to finish relay revocation. After invalid_token, stop and tell the owner.',
    });
    assert.equal(readHomeState(f.home).members[phone.memberId].state, 'rejected');
    assert.equal(f.runtime.status().held, 0);
    assert.equal(outbox.list().find(e => e.msg_id === msgId).state, 'failed');
    assert.equal(outbox.list().find(e => e.msg_id === msgId).code, 'target_revoked');
    assert.deepEqual(createInbox(f.home).read(), history);
    assert.equal(f.relay.state.member(phone.memberId).revokedAt, null);
    assert.deepEqual(f.relay.state.requests.slice(requests).map(r => r.route), Array(status === 401 ? 1 : RETRY_POLICY.maxAttempts).fill('revokeMember'));
    const finished = await runCli(['--home', f.home, 'revoke', phone.memberId]);
    assert.equal(finished.code, 0); assert.equal(JSON.parse(finished.stdout).revoked_on_relay, true);
    assert.equal(readHomeState(f.home).members[phone.memberId].state, 'rejected');
  });
}

test('CLI reject uses general hints for invalid input and failed local mutation and redacts unrelated errors', async t => {
  const f = await fixture(t), phone = await confirmedPhone(f), before = readHomeState(f.home);
  const requests = f.relay.state.requests.length;
  for (const args of [[], ['not-a-member'], [phone.memberId, 'extra'], ['m_dev_999999'], [phone.memberId]]) {
    const result = await runCli(['--home', f.home, 'reject', ...args]);
    assert.ok([1, 4].includes(result.code)); assert.equal(result.stdout, '');
    assert.equal(JSON.parse(result.stderr).hint, errorHint(JSON.parse(result.stderr).error));
    assert.doesNotMatch(JSON.parse(result.stderr).hint, /\brevoke\b/);
  }
  assert.equal(f.relay.state.requests.length, requests); assert.deepEqual(readHomeState(f.home), before);
  const result = await runCli(['--home', f.home, 'revoke', phone.memberId], {
    fetch: async () => { throw Error('PRIVATE_ERROR_CANARY'); },
  });
  assert.equal(result.code, 2); assert.equal(result.stdout, '');
  assert.deepEqual(JSON.parse(result.stderr.trim().split('\n').at(-1)), { error: 'network_error', hint: errorHint('network_error') });
  assert.ok(!result.stderr.includes('PRIVATE_ERROR_CANARY'));
  assert.deepEqual(readHomeState(f.home), before);
});

test('CLI reject omits its relay hint when a local write fails', async t => {
  const f = await fixture(t), started = await f.legacy({ v1: true });
  const phone = createFakePhone({ relayUrl: f.relay.url }); await phone.pair(started.uri);
  await f.pairing.refreshPairing(started.pairing_id);
  const before = readHomeState(f.home), requests = f.relay.state.requests.length, rename = fs.renameSync;
  const mock = t.mock.method(fs, 'renameSync', (...args) => {
    if (args[1] === join(f.home, 'state.json')) throw Object.assign(Error('PRIVATE_LOCAL_CANARY'), { code: 'disk_error' });
    return rename(...args);
  });
  let result;
  try { result = await runCli(['--home', f.home, 'reject', phone.memberId]); }
  finally { mock.mock.restore(); }
  assert.equal(result.code, 4); assert.equal(result.stdout, '');
  assert.deepEqual(JSON.parse(result.stderr), { error: 'disk_error', hint: errorHint('disk_error') });
  assert.ok(!result.stderr.includes('PRIVATE_LOCAL_CANARY'));
  assert.equal(f.relay.state.requests.length, requests); assert.deepEqual(readHomeState(f.home), before);
});

test('CLI reject preserves the relay error if the hint state check fails', async t => {
  const f = await fixture(t), started = await f.legacy({ v1: true });
  const phone = createFakePhone({ relayUrl: f.relay.url }); await phone.pair(started.uri);
  await f.pairing.refreshPairing(started.pairing_id);
  f.relay.failNext('revokeMember', 401);
  let denyRead = false;
  const open = fs.openSync, mock = t.mock.method(fs, 'openSync', (...args) => {
    if (denyRead && args[0] === join(f.home, 'state.json')) throw Error('PRIVATE_READ_CANARY');
    return open(...args);
  });
  let result;
  try {
    result = await runCli(['--home', f.home, 'reject', phone.memberId], { fetch: async (...args) => {
      const response = await fetch(...args); denyRead = true; return response;
    } });
  } finally { mock.mock.restore(); }
  assert.equal(result.code, 3); assert.equal(result.stdout, '');
  assert.deepEqual(JSON.parse(result.stderr.trim().split('\n').at(-1)), { error: 'invalid_token', hint: errorHint('invalid_token') });
  assert.ok(!result.stderr.includes('PRIVATE_READ_CANARY'));
  assert.equal(readHomeState(f.home).members[phone.memberId].state, 'rejected');
});

test('CLI revoke revokes a confirmed phone on the relay first, retains history, repeats and permits forget', async t => {
  const f = await fixture(t), phone = await confirmedPhone(f);
  await phone.sendControl({ type: 'future_echo' }); await f.runtime.poller.once();
  const history = createInbox(f.home).read(); assert.equal(history.length, 1);
  assert.throws(() => f.pairing.forgetMember(phone.memberId), { code: 'invalid_transition', message: /revoke <member_id>/ });
  let calls = 0;
  const result = await runCli(['--home', f.home, 'revoke', phone.memberId, '--json'], { fetch: (url, options) => {
    calls++;
    assert.equal(options.method, 'DELETE');
    assert.equal(new URL(url).pathname, `/v1/members/${phone.memberId}`);
    assert.equal(readHomeState(f.home).members[phone.memberId].state, 'confirmed');
    return fetch(url, options);
  } });
  assert.equal(result.code, 0, result.stderr); assert.equal(calls, 1);
  const revoked = JSON.parse(result.stdout);
  assert.equal(revoked.member.member_id, phone.memberId); assert.equal(revoked.member.state, 'revoked');
  assert.equal(revoked.state, 'revoked'); assert.equal(revoked.revoked_on_relay, true);
  assert.notEqual(f.relay.state.member(phone.memberId).revokedAt, null);
  assert.equal(readHomeState(f.home).members[phone.memberId].state, 'revoked');
  await assert.rejects(phone.sendControl({ type: 'future_echo' }), { code: 'invalid_token' });
  assert.deepEqual(createInbox(f.home).read(), history);
  const revokedAt = readHomeState(f.home).members[phone.memberId].revoked_at;
  const repeated = await runCli(['--home', f.home, 'revoke', phone.memberId]);
  assert.equal(repeated.code, 0, repeated.stderr);
  assert.equal(JSON.parse(repeated.stdout).revoked_on_relay, false);
  assert.equal(readHomeState(f.home).members[phone.memberId].revoked_at, revokedAt);
  const preview = await runCli(['--home', f.home, 'forget', phone.memberId]);
  assert.equal(preview.code, 0); assert.equal(JSON.parse(preview.stdout).dry_run, true);
  assert.equal(JSON.parse(preview.stdout).counts.inbox, 1); assert.deepEqual(createInbox(f.home).read(), history);
  const forgotten = await runCli(['--home', f.home, 'forget', phone.memberId, '--yes']);
  assert.equal(forgotten.code, 0); assert.equal(JSON.parse(forgotten.stdout).dry_run, false);
  assert.deepEqual(createInbox(f.home).read(), []);
  assert.equal(readHomeState(f.home).members[phone.memberId].state, 'revoked');
});

test('revoke reconciles a relay 404 while the phone is still confirmed locally', async t => {
  const f = await fixture(t), phone = await confirmedPhone(f);
  await phone.revokeSelf();
  assert.equal(readHomeState(f.home).members[phone.memberId].state, 'confirmed');
  const result = await f.pairing.revokeMember(phone.memberId);
  assert.equal(result.revoked_on_relay, false); assert.equal(result.member.state, 'revoked');
  assert.equal(readHomeState(f.home).members[phone.memberId].state, 'revoked');
});

for (const [status, code, exit] of [['reset', 'network_error', 2], [500, 'internal_error', 2], [401, 'invalid_token', 3]]) {
  test(`CLI revoke propagates relay ${status} without changing local state and can be retried`, async t => {
    const f = await fixture(t), phone = await confirmedPhone(f);
    const before = readHomeState(f.home);
    for (let i = 0; i < (status === 401 ? 1 : RETRY_POLICY.maxAttempts); i++) f.relay.failNext('revokeMember', status);
    const result = await runCli(['--home', f.home, 'revoke', phone.memberId]);
    assert.equal(result.code, exit); assert.equal(result.stdout, '');
    assert.equal(JSON.parse(result.stderr.trim().split('\n').at(-1)).error, code);
    assert.deepEqual(readHomeState(f.home), before);
    assert.equal(f.relay.state.member(phone.memberId).revokedAt, null);
    const retried = await runCli(['--home', f.home, 'revoke', phone.memberId]);
    assert.equal(retried.code, 0); assert.equal(JSON.parse(retried.stdout).revoked_on_relay, true);
    assert.equal(readHomeState(f.home).members[phone.memberId].state, 'revoked');
  });
}

for (const rejected of [false, true]) test(`revoke accepts a ${rejected ? 'rejected' : 'joined'} phone and discards held ciphertext`, async t => {
  const f = await fixture(t), started = await f.legacy();
  const phone = createFakePhone({ relayUrl: f.relay.url }); await phone.pair(started.uri);
  await f.pairing.refreshPairing(started.pairing_id);
  await phone.sendControl({ type: 'future_echo' }); await f.runtime.poller.once();
  assert.equal(f.runtime.status().held, 1);
  if (rejected) await f.pairing.rejectMember(phone.memberId);
  const requests = f.relay.state.requests.length;
  const result = await f.pairing.revokeMember(phone.memberId);
  assert.deepEqual(f.relay.state.requests.slice(requests).map(r => r.route), ['revokeMember']);
  const state = rejected ? 'rejected' : 'revoked';
  assert.equal(result.state, state); assert.equal(result.member.state, state);
  assert.equal(result.revoked_on_relay, !rejected);
  assert.equal(readHomeState(f.home).members[phone.memberId].state, state);
  assert.equal(f.runtime.status().held, 0); assert.deepEqual(createInbox(f.home).read(), []);
  const forgotten = await runCli(['--home', f.home, 'forget', phone.memberId, '--yes']);
  assert.equal(forgotten.code, 0, forgotten.stderr); assert.equal(JSON.parse(forgotten.stdout).dry_run, false);
});

test('revoke retries a local home lock after relay success', async t => {
  const f = await fixture(t), phone = await confirmedPhone(f);
  const revoke = f.runtime.relay.revokeMember;
  let transaction, timer;
  f.runtime.relay.revokeMember = async id => {
    await revoke(id);
    transaction = acquireHomeLock(f.home, 'state');
    timer = setTimeout(() => transaction.release(), 30);
  };
  try {
    const result = await f.pairing.revokeMember(phone.memberId);
    assert.equal(result.revoked_on_relay, true); assert.equal(result.member.state, 'revoked');
  } finally { clearTimeout(timer); transaction?.release(); }
});

test('CLI revoke refuses unknown phones, agents and invalid arguments before contacting the relay', async t => {
  const f = await fixture(t), before = readHomeState(f.home), requests = f.relay.state.requests.length;
  for (const id of ['m_dev_999999', before.identity.member_id]) {
    const result = await runCli(['--home', f.home, 'revoke', id]);
    assert.equal(result.code, 4); assert.deepEqual(JSON.parse(result.stderr), { error: 'unknown_member', hint: errorHint('unknown_member') });
  }
  for (const args of [[], ['not-a-member'], ['m_dev_999999', 'extra']]) {
    const result = await runCli(['--home', f.home, 'revoke', ...args]);
    assert.equal(result.code, 1); assert.equal(JSON.parse(result.stderr).error, 'invalid_arguments');
    assert.match(JSON.parse(result.stderr).usage, /revoke <member_id>/);
  }
  const unsupported = await runCli(['--home', f.home, 'revoke', 'm_dev_999999', '--replaced-by', 'm_dev_999998']);
  assert.equal(unsupported.code, 1); assert.equal(JSON.parse(unsupported.stderr).error, 'invalid_arguments');
  assert.equal(f.relay.state.requests.length, requests); assert.deepEqual(readHomeState(f.home), before);
});

test('CLI pairing operations survive repeated receiver transactions during a pending relay poll', { timeout: 15000 }, async t => {
  const f = await fixture(t), started = await f.legacy({ v1: true });
  const phone = createFakePhone({ relayUrl: f.relay.url }); await phone.pair(started.uri);
  await f.pairing.refreshPairing(started.pairing_id);
  await phone.sendControl({ type: 'future_echo', nested: { retained: true } });
  await f.runtime.poller.once();
  assert.equal(f.runtime.status().held, 1);
  f.advance();
  const poll = f.relay.gateNext('getMessages');
  const receiver = f.runtime.poller.start();
  async function contended(operation) {
    const transaction = acquireHomeLock(f.home, 'state');
    let blocked = false, released = false;
    const release = () => { if (!released) { released = true; transaction.release(); } };
    const mkdirSync = fs.mkdirSync;
    const mkdir = t.mock.method(fs, 'mkdirSync', (...args) => {
      try { return mkdirSync(...args); }
      catch (error) {
        if (args[0] === join(f.home, '.state.lock') && error.code === 'EEXIST') {
          blocked = true; queueMicrotask(release);
        }
        throw error;
      }
    });
    try { const result = await operation(); assert.equal(blocked, true); return result; }
    finally { mkdir.mock.restore(); release(); }
  }
  async function cli(args) {
    let stdout = '', stderr = '';
    const code = await main(['--home', f.home, ...args], { env: {}, now: f.now,
      stdout: { write: s => { stdout += s; } }, stderr: { write: s => { stderr += s; } } });
    assert.equal(code, 0, `${args[0]}: ${stderr}`);
    return JSON.parse(stdout);
  }
  try {
    await Promise.race([poll.entered, receiver.done.then(() => { throw Error('receiver stopped before polling'); })]);
    for (let iteration = 0; iteration < 20; iteration++) {
      assert.equal((await contended(() => cli(['confirm', phone.memberId, phone.fingerprint()]))).state, 'confirmed');
      assert.throws(() => acquireHomeLock(f.home, 'receiver'), { code: 'home_locked' });
    }
    const history = createInbox(f.home).read();
    assert.equal(history.length, 1); assert.equal(history[0].inner.nested.retained, true);
    assert.equal(f.runtime.status().held, 0);
    await phone.fetchCommands();
    assert.equal(phone.controlReceived.filter(r => r.type === 'confirmed').length, 1);
    const next = await contended(() => cli(['pair', '--json']));
    const untrusted = createFakePhone({ relayUrl: f.relay.url }); await untrusted.pair(next.uri);
    assert.equal((await contended(() => f.pairing.refreshPairing(next.pairing_id))).status, 'completed');
    assert.equal((await contended(() => cli(['reject', untrusted.memberId]))).state, 'rejected');
    await assert.rejects(untrusted.sendControl({ type: 'future_echo' }), { code: 'invalid_token' });
    assert.equal((await contended(() => cli(['forget', untrusted.memberId]))).dry_run, true);
    assert.equal((await contended(() => cli(['forget', untrusted.memberId, '--yes']))).dry_run, false);
    assert.deepEqual(createInbox(f.home).read(), history);
    assert.equal(readHomeState(f.home).members[untrusted.memberId].state, 'revoked');
  } finally { const done = receiver.stop(); poll.release(); await done; }
});

test('pair wait receives authenticated code proof without a background service', async t => {
  const f = await fixture(t), started = await f.legacy();
  const phone = createFakePhone({ relayUrl: f.relay.url }); await phone.pair(started.uri); await phone.sendPairProof();
  const result = await runCli(['--home', f.home, 'wait', '--timeout', '10']);
  assert.equal(result.code, 0); assert.equal(JSON.parse(result.stdout).member.state, 'confirmed');
  await phone.fetchCommands();
  assert.deepEqual(phone.controlReceived.map(r => r.type), ['confirmed', 'agent_info']);
  assert.equal(phone.controlReceived.find(r => r.type === 'agent_info').version, AGENT_VERSION);
});

for (const [route, path, method] of [
  ['getPairing', /^\/v1\/pairings\//, 'GET'],
  ['listMembers', /^\/v1\/members$/, 'GET'],
  ['getMessages', /^\/v1\/messages$/, 'GET'],
  ['ack', /^\/v1\/acks$/, 'POST'],
]) test(`wait honors a 120-second Retry-After from ${route} and tells the phone`, async t => {
  const f = await fixture(t), started = await f.legacy();
  const phone = createFakePhone({ relayUrl: f.relay.url }); await phone.pair(started.uri); await phone.sendPairProof();
  f.relay.failNext(route, 429, { 'Retry-After': '120' });
  const at = f.now().getTime(), attempts = [], sleeps = [];
  const result = await runCli(['--home', f.home, 'wait', '--timeout', '180'], {
    now: f.now, sleep: async ms => { sleeps.push(ms); f.advance(ms); },
    fetch: (url, options) => {
      if (path.test(new URL(url).pathname) && options.method === method) attempts.push(f.now().getTime());
      return fetch(url, options);
    },
  });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).member.state, 'confirmed');
  assert.deepEqual(sleeps, [120000]);
  assert.equal(attempts[0], at);
  assert.ok(attempts.slice(1).every(time => time >= at + 120000));
  await phone.fetchCommands();
  assert.deepEqual(phone.controlReceived.map(r => r.type), ['confirmed', 'agent_info']);
});

test('wait bounds Retry-After by its remaining timeout', async t => {
  const f = await fixture(t), started = await f.legacy();
  const phone = createFakePhone({ relayUrl: f.relay.url }); await phone.pair(started.uri); await phone.sendPairProof();
  f.relay.failNext('getMessages', 429, { 'Retry-After': '120' });
  const sleeps = [];
  const result = await runCli(['--home', f.home, 'wait', '--timeout', '10'], {
    now: f.now, sleep: async ms => { sleeps.push(ms); f.advance(ms); },
  });
  assert.equal(result.code, 4);
  assert.deepEqual(JSON.parse(result.stderr.split('\n').filter(Boolean).at(-1)), { error: 'timeout', hint: errorHint('timeout') });
  assert.deepEqual(sleeps, [10000]);
  assert.equal(readHomeState(f.home).members[phone.memberId].state, 'joined');
});

test('wait can be cancelled during Retry-After without polling early', async t => {
  const f = await fixture(t), started = await f.legacy();
  const phone = createFakePhone({ relayUrl: f.relay.url }); await phone.pair(started.uri); await phone.sendPairProof();
  f.relay.failNext('getMessages', 429, { 'Retry-After': '120' });
  const controller = new AbortController(), sleeps = [];
  const result = await runCli(['--home', f.home, 'wait', '--timeout', '180'], {
    now: f.now, signal: controller.signal, sleep: async ms => {
      sleeps.push(ms); controller.abort();
    },
  });
  assert.equal(result.code, 4);
  assert.deepEqual(sleeps, [120000]);
  assert.equal(f.relay.state.requests.filter(r => r.route === 'getMessages').length, 1);
  assert.equal(readHomeState(f.home).members[phone.memberId].state, 'joined');
});

for (const confirmed of [false, true]) test(`wait observes an active receiver with ${confirmed ? 'completed' : 'pending'} proof confirmation`, async t => {
  const f = await fixture(t), started = await f.legacy();
  const phone = createFakePhone({ relayUrl: f.relay.url }); await phone.pair(started.uri);
  await f.pairing.refreshPairing(started.pairing_id);
  await phone.sendPairProof();
  if (confirmed) await f.runtime.poller.once();
  const receiver = acquireHomeLock(f.home, 'receiver');
  let stdout = '', stderr = '', sleeps = 0;
  try {
    const code = await main(['--home', f.home, 'wait', '--timeout', '10'], {
      env: {}, sleep: async () => {
        sleeps++;
        receiver.release();
        await f.runtime.poller.once();
      },
      stdout: { write: s => { stdout += s; } }, stderr: { write: s => { stderr += s; } },
    });
    assert.equal(code, 0, stderr);
    assert.equal(JSON.parse(stdout).member.state, 'confirmed');
    assert.equal(sleeps, confirmed ? 0 : 1);
    await phone.fetchCommands();
    assert.deepEqual(phone.controlReceived.map(r => r.type), ['confirmed', 'agent_info']);
  } finally { receiver.release(); }
});

for (const route of ['getPairing', 'listMembers']) test(`pairing refresh forwards cancellation and deadline through ${route}`, async t => {
  const f = await fixture(t), started = await f.legacy();
  const phone = createFakePhone({ relayUrl: f.relay.url }); await phone.pair(started.uri);
  const controller = new AbortController(), deadline = Date.now() + 1000;
  const relay = { ...f.runtime.relay, [route]: (...args) => {
    const context = args.at(-1);
    assert.equal(context.signal, controller.signal);
    assert.equal(context.deadline, deadline);
    controller.abort(new Error('cancelled pairing fixture'));
    return f.runtime.relay[route](...args);
  } };
  const service = createPairingService({ home: f.home, relay, publicKey: readHomeState(f.home).identity.public_key, agentName: 'Lab' });
  await assert.rejects(service.refreshPairing(started.pairing_id, { signal: controller.signal, deadline }), /cancelled pairing fixture/);
  assert.ok(readPairingFile(f.home));
  assert.equal(readHomeState(f.home).pairings[started.pairing_id].status, 'pending');
});

test('receiver completion erases credentials after durable proof derivation and wait resumes offline metadata', async t => {
  const f = await fixture(t), started = await f.legacy({ qrPng: true, qrSvg: true }), png = started.qr_png, svg = started.qr_svg;
  const phone = createFakePhone({ relayUrl: f.relay.url }); await phone.pair(started.uri);
  await f.runtime.poller.once();
  assert.ok(readPairingFile(f.home) === null, 'completed pairing credentials retained');
  assert.ok(!fs.existsSync(png) && !fs.existsSync(svg), 'completed pairing images retained');
  assert.ok(readHomeState(f.home).members[phone.memberId].pair_proof);
  await phone.sendPairProof(); f.advance(); await f.runtime.poller.once();
  const result = await runCli(['--home', f.home, 'wait', '--timeout', '10']);
  assert.equal(result.code, 0);
  assert.equal(JSON.parse(result.stdout).member.state, 'confirmed');
  await phone.fetchCommands();
  assert.deepEqual(phone.controlReceived.map(r => r.type), ['confirmed', 'agent_info']);
});

test('pair refuses an unbound labelled scheme before creating a relay pairing', async t => {
  const f = await fixture(t);
  let calls = 0;
  const service = createPairingService({ home: f.home, publicKey: 'unused', agentName: 'Alpha', urlScheme: 'syncky-alpha',
    relay: { baseUrl: 'https://relay.syncky.app', createPairing: async () => { calls++; } } });
  await assert.rejects(service.startPairing(), { code: 'invalid_url_scheme' });
  assert.equal(calls, 0);
});

test('a malformed completion time cannot enter a pairing result or bind a phone', async t => {
  const { home, now, pending } = pairingWaitHome(t, { heartbeat: 'off', fast_path: 'off' });
  const started = await startLegacyPairing(home, { now, fetch: () => Response.json(pending) });
  const member = { member_id: keys.dev1.member_id, role: 'device', public_key: keys.dev1.pk };
  const relay = { getPairing: async () => ({ ...member, status: 'completed', completed_at: `${now().toUTCString()} (untrusted\ncomment)` }),
    listMembers: async () => ({ members: [member] }) };
  const pairing = createPairingService({ home, relay, publicKey: keys.agent.pk, agentName: 'Test', now });
  await assert.rejects(pairing.refreshPairing(started.pairing_id), { code: 'invalid_response' });
  assert.equal(readHomeState(home).members[member.member_id], undefined);
  assert.equal(readHomeState(home).pairings[started.pairing_id].status, 'pending');
});
