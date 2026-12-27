import assert from 'node:assert/strict';
import fs from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { registerAgent, AGENT_FILES, isInitialized } from '../../src/register.js';
import { loadSecrets } from '../../src/secrets.js';
import { readHomeState, updateHomeState } from '../../src/home-state.js';
import { AGENT_VERSION, localStatus } from '../../src/runtime.js';
import { redact } from '../../src/log.js';
import { tempHome, runCli } from '../support/helpers.js';
import { startRelayDouble } from '../support/relay-double.js';

const invite = 'register-private-invite';
async function fixture(t) {
  const tmp = tempHome(), relay = await startRelayDouble({ invite });
  t.after(async () => { await relay.stop(); tmp.cleanup(); });
  return { ...tmp, relay, init: (args = [], env = {}) => runCli(['--home', tmp.home, 'init', '--name', 'Lab agent', '--relay', relay.url, ...args], { env: { SYNCKY_INVITE: invite, ...env } }) };
}

test('registration writes protected file identity and no database; all credentials stay private', async t => {
  const { home, relay, init } = await fixture(t);
  const result = await init(); assert.equal(result.code, 0);
  const out = JSON.parse(result.stdout), secrets = loadSecrets(home), state = readHomeState(home);
  assert.equal(out.hub_id, state.identity.hub_id); assert.equal(state.identity.public_key, secrets.public_key);
  assert.equal(relay.state.member(out.member_id, out.hub_id).publicKey, secrets.public_key);
  assert.equal(out.self_update, 'on'); assert.match(out.self_update_notice, /SYNCKY_SELF_UPDATE=off/);
  assert.equal(JSON.parse(fs.readFileSync(join(home, 'config.json'), 'utf8')).self_update, 'on');
  assert.equal(fs.statSync(home).mode & 0o777, 0o700);
  assert.deepEqual(fs.readdirSync(home).sort(), ['config.json', 'secrets.json', 'state.json']);
  for (const f of fs.readdirSync(home)) assert.equal(fs.statSync(join(home, f)).mode & 0o777, 0o600);
  for (const secret of [invite, secrets.token, secrets.private_key, secrets.webhook_secret]) {
    assert.ok(!result.stdout.includes(secret) && !result.stderr.includes(secret));
    assert.ok(!redact(secret).includes(secret));
    if (secret === invite) for (const f of fs.readdirSync(home)) assert.ok(!fs.readFileSync(join(home, f), 'utf8').includes(secret));
  }
});

test('init refuses every initialized/legacy artifact without touching it or registering', async t => {
  const { home, relay } = await fixture(t); fs.mkdirSync(home, { mode: 0o700 });
  for (const f of AGENT_FILES) {
    fs.writeFileSync(join(home, f), 'retained', { mode: 0o600 }); assert.equal(isInitialized(home), true);
    await assert.rejects(registerAgent({ home, relayUrl: relay.url, name: 'Lab', invite }), { code: 'already_initialized' });
    assert.equal(fs.readFileSync(join(home, f), 'utf8'), 'retained'); fs.unlinkSync(join(home, f));
  }
  assert.equal(relay.state.requests.length, 0);
});

for (const scheme of ['syncky', 'syncky-alpha', 'syncky-other']) test(`init preserves explicit ${scheme} scheme with a local relay`, async t => {
  const { home, init } = await fixture(t); assert.equal((await init(['--url-scheme', scheme])).code, 0);
  assert.equal(JSON.parse(fs.readFileSync(join(home, 'config.json'))).url_scheme, scheme);
});

test('invalid scheme and insecure home fail before any relay operation', async t => {
  const { home, relay, init } = await fixture(t);
  assert.equal((await init(['--url-scheme', 'https://PRIVATE'])).code, 4);
  fs.mkdirSync(home, { mode: 0o755 }); fs.writeFileSync(join(home, 'notes'), 'retain');
  assert.equal((await init()).code, 4); assert.equal(relay.state.requests.length, 0);
});

for (const bad of [{ hub_id: 'bad' }, { member_id: 'bad' }, { webhook_secret: 'bad' }, { token: 'bad' }]) test(`malformed registration identity is refused: ${Object.keys(bad)[0]}`, async t => {
  const { home, relay } = await fixture(t);
  await assert.rejects(registerAgent({ home, relayUrl: relay.url, name: 'Lab', invite, fetch: async (url, init) => {
    const res = await fetch(url, init); return Response.json({ ...await res.json(), ...bad }, { status: 201 });
  } }), { code: 'invalid_response' });
  assert.equal(fs.existsSync(join(home, 'state.json')), false);
});

test('wrong invite and authoritative Retry-After retain no credentials; bounded retry succeeds', async t => {
  const { home, relay, init } = await fixture(t);
  assert.equal((await init([], { SYNCKY_INVITE: 'PRIVATE_WRONG' })).code, 2);
  assert.equal(fs.existsSync(join(home, 'secrets.json')), false);
  relay.failNext('E1', 429, { 'Retry-After': '2' });
  const result = await init(); assert.equal(result.code, 0); assert.deepEqual(result.sleeps, [2000]);
  const before = fs.readFileSync(join(home, 'secrets.json'));
  assert.equal((await init()).code, 4); assert.equal((await init(['--force'])).code, 1);
  assert.deepEqual(fs.readFileSync(join(home, 'secrets.json')), before);
});

for (const scheme of ['syncky-alpha', 'syncky-other']) test(`init refuses unbound ${scheme} before registration`, async t => {
  const { home, relay } = await fixture(t);
  const result = await runCli(['--home', home, 'init', '--name', 'Alpha agent', '--relay', 'https://relay.syncky.app', '--url-scheme', scheme], {
    env: { SYNCKY_INVITE: invite }, fetch: (url, init) => fetch(relay.url + new URL(url).pathname, init),
  });
  assert.equal(result.code, 4);
  assert.equal(JSON.parse(result.stderr).error, 'invalid_url_scheme');
  assert.equal(relay.state.requests.length, 0);
  assert.equal(fs.existsSync(home), false);
});

test('init preserves a bound labelled override', async t => {
  const { home, relay } = await fixture(t);
  const result = await runCli(['--home', home, 'init', '--name', 'Alpha agent', '--relay', 'https://relay-alpha.syncky.app', '--url-scheme', 'syncky-alpha'], {
    env: { SYNCKY_INVITE: invite }, fetch: (url, init) => fetch(relay.url + new URL(url).pathname, init),
  });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(JSON.parse(fs.readFileSync(join(home, 'config.json'))).url_scheme, 'syncky-alpha');
});

test('an operator who sets the switch off before setup gets a home that refuses phone-requested updates', async t => {
  const { home, init } = await fixture(t);
  const result = await init([], { SYNCKY_SELF_UPDATE: 'off' }); assert.equal(result.code, 0);
  const out = JSON.parse(result.stdout);
  assert.equal(out.self_update, 'off'); assert.equal(out.self_update_notice, undefined);
  assert.equal(JSON.parse(fs.readFileSync(join(home, 'config.json'), 'utf8')).self_update, 'off');
});

test('an operator who declines after setup saves a refusal that a leftover SYNCKY_SELF_UPDATE=on cannot undo', async t => {
  const { home, init } = await fixture(t);
  assert.equal((await init()).code, 0);
  const run = (args, env = {}) => runCli(['--home', home, 'self-update', ...args], { env });
  const saved = await run(['off'], { SYNCKY_SELF_UPDATE: 'on' }); assert.equal(saved.code, 0);
  assert.deepEqual(JSON.parse(saved.stdout), { self_update: 'off', effective: 'off', restart_required: true });
  assert.equal(JSON.parse(fs.readFileSync(join(home, 'config.json'), 'utf8')).name, 'Lab agent');
  assert.equal(JSON.parse((await run([], { SYNCKY_SELF_UPDATE: 'on' })).stdout).effective, 'off');
  const blocked = JSON.parse((await run(['on'], { SYNCKY_SELF_UPDATE: 'off' })).stdout);
  assert.equal(blocked.self_update, 'on'); assert.equal(blocked.effective, 'off'); assert.equal(blocked.self_update_notice, undefined);
  const enabled = JSON.parse((await run(['on'])).stdout);
  assert.equal(enabled.effective, 'on'); assert.match(enabled.self_update_notice, /self-update off/);
  assert.equal((await run(['maybe'])).code, 1);
});

test('status stops offering a release the receiver already runs, and --version names the runner', async t => {
  const { home, init } = await fixture(t);
  assert.equal((await init()).code, 0);
  const updater = { status: () => ({}), latestAgent: () => '999.0.0' };
  const before = localStatus(home, updater);
  assert.equal(before.agent_version, AGENT_VERSION); assert.deepEqual(before.update, { available: '999.0.0' });
  updateHomeState(home, state => { state.transport.receiver_version = '999.0.0'; });
  const after = localStatus(home, updater);
  assert.equal(after.receiver_version, '999.0.0'); assert.equal(after.update, undefined);
  const version = await runCli(['--version']);
  assert.equal(version.code, 0); assert.equal(version.stdout, AGENT_VERSION + '\n');
});
