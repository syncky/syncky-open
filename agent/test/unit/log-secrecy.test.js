import assert from 'node:assert/strict';
import fs from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { b64uEncode, toHex } from '../../src/encoding.js';
import { clearRegisteredSecrets, createLogger, redact } from '../../src/log.js';
import { createRuntime } from '../../src/runtime.js';
import { createPairingService, readPairingFile } from '../../src/pairing.js';
import { loadSecrets } from '../../src/secrets.js';
import { openPrivateAppend } from '../../src/protected-files.js';
import { loadVectors } from '../../src/protocol-files.js';
import { createFakePhone } from '../support/fake-phone.js';
import { startRelayDouble } from '../support/relay-double.js';
import { runCli, tempHome } from '../support/helpers.js';

function absent(text, needles, channel) { for (const needle of needles) assert.ok(!text.includes(needle), `private fixture leaked into ${channel}`); }

test('waiter loads and registers pairing credentials and keeps its log free of URI, code and secrets', async t => {
  const tmp = tempHome(), relay = await startRelayDouble({ invite: 'waiter-log-fixture' });
  t.after(async () => { clearRegisteredSecrets(); await relay.stop(); tmp.cleanup(); });
  assert.equal((await runCli(['--home', tmp.home, 'init', '--name', 'Lab', '--relay', relay.url], { env: { SYNCKY_INVITE: 'waiter-log-fixture' } })).code, 0);
  const runtime = createRuntime({ home: tmp.home, env: {} });
  const pairing = createPairingService({ home: tmp.home, relay: runtime.relay, publicKey: loadSecrets(tmp.home).public_key, agentName: 'Lab' });
  const started = await pairing.startPairing({ v2: true });
  clearRegisteredSecrets();
  const pending = readPairingFile(tmp.home);
  for (const secret of [pending.pair_secret, pending.pairing_token]) assert.ok(redact(secret) === '[redacted]', 'loaded pairing credential was not registered');
  clearRegisteredSecrets();
  let at = Date.parse(started.expires_at) + 59000;
  const logPath = join(tmp.home, 'pair-waiter.log'), fd = openPrivateAppend(logPath);
  try {
    const result = await runCli(['--home', tmp.home, 'pair-waiter', started.pairing_id], {
      env: { SYNCKY_LOG_LEVEL: 'debug' }, now: () => new Date(at), sleep: async ms => { at += ms; },
      stderr: { write: text => fs.writeSync(fd, text) },
    });
    assert.equal(result.code, 0); assert.equal(result.stdout, '');
  } finally { fs.closeSync(fd); }
  const log = fs.readFileSync(logPath, 'utf8');
  assert.match(log, /pair_waiter_started/); assert.match(log, /pair_waiter_stopped/);
  absent(log, [pending.pair_secret, pending.pairing_token, started.uri, started.code, loadSecrets(tmp.home).token], 'waiter log');
  for (const secret of [pending.pair_secret, pending.pairing_token]) assert.ok(redact(secret) === '[redacted]', 'waiter did not register a loaded credential');
});

test('credentials, CEKs, all Health kinds and inner bodies stay out of logs/status/receipts and ciphertext files', async t => {
  const tmp = tempHome(), relay = await startRelayDouble({ invite:'private-log-invite' });
  t.after(async () => { await relay.stop(); tmp.cleanup(); });
  const initialized = await runCli(['--home',tmp.home,'init','--name','Lab','--relay',relay.url,'--log-level','debug'], { env:{ SYNCKY_INVITE:'private-log-invite' } });
  assert.equal(initialized.code, 0);
  const secrets = loadSecrets(tmp.home), logs = [initialized.stdout, initialized.stderr], ceks = [];
  let at = Date.now(); const now = () => new Date(at);
  const runtime = createRuntime({ home:tmp.home, env:{}, now, logger:createLogger({ level:'debug', sink:s => logs.push(s) }) });
  const pairing = createPairingService({ home:tmp.home, relay:runtime.relay, publicKey:secrets.public_key, agentName:'Lab', now });
  const pair = await pairing.startPairing({ v2: true });
  const phone = createFakePhone({ relayUrl:relay.url, random:n => { const bytes = crypto.getRandomValues(new Uint8Array(n)); if (n === 32) ceks.push(bytes); return bytes; } });
  await phone.pair(pair.uri); await pairing.refreshPairing(pair.pairing_id);
  const samples = loadVectors('series-parts').cases.flatMap(c => c.parts);
  const raw = JSON.stringify({ type:'sync', samples, more:false, private:'INNER_CANARY', diagnostics_ref:'DIAGNOSTICS_CANARY' });
  await phone.postEnvelope(await phone.seal(raw)); await runtime.poller.once();
  await phone.sendPairProof(); at += 300000; await runtime.poller.once(); await runtime.outbox.flush();
  const receipt = await runtime.send({ type:'future', inner:{ type:'future', private:'SEND_CANARY' } });
  const params = new URLSearchParams(new URL(pair.uri).hash.slice(1) || new URL(pair.uri).search.slice(1));
  for (const key of ['t', 'c']) assert.ok(params.get(key), `pairing URI lacks ${key} credential`);
  const credentials = ['private-log-invite', secrets.token, secrets.private_key, toHex(secrets.privateKeyBytes), secrets.webhook_secret, params.get('t'), params.get('c'), ...ceks.flatMap(b => [b64uEncode(b),toHex(b)])].filter(Boolean);
  const health = ['INNER_CANARY','SEND_CANARY','DIAGNOSTICS_CANARY','"samples"','"points"','"beats"', ...samples.map(s => s.uuid)];
  absent(logs.join('\n') + JSON.stringify(runtime.status()) + JSON.stringify(receipt), [...credentials, ...health, pair.uri, pair.code], 'operational output');
  for (const folder of ['outbox','held']) for (const name of fs.readdirSync(join(tmp.home,folder))) absent(fs.readFileSync(join(tmp.home,folder,name),'utf8'), [...credentials, ...health], folder);
  for (const name of fs.readdirSync(join(tmp.home,'inbox'))) absent(fs.readFileSync(join(tmp.home,'inbox',name),'utf8'), credentials, 'inbox credentials');
  assert.ok(runtime.inbox({ limit:100 }).records.some(r => r.inner.private === 'INNER_CANARY'));
  assert.equal(fs.existsSync(join(tmp.home,'agent.db')), false);
});
