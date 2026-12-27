import { startLegacyPairing } from '../support/legacy-pairing.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { decodeQr, pngModules, textModules } from '../support/qr-decode.js';
import { pairingQr, renderTerminalQr } from '../../src/pair-qr.js';
import { saveConfig } from '../../src/config.js';
import { createHomeState, readHomeState } from '../../src/home-state.js';
import { saveSecrets } from '../../src/secrets.js';
import { identity, keys } from '../support/thin-home.js';
import { pairCode, publicPairCode } from '../../src/pair-code.js';
import { buildShortPairUri, shortLinkSite } from '../../src/pair-link.js';
import { ownerExpiry, pairOutput } from '../../src/pair-output.js';
import { parsePairUri } from '../../src/pair-uri.js';
import { readPairingFile } from '../../src/pairing.js';
import { acquireHomeLock } from '../../src/protected-files.js';
import { startRelayDouble } from '../support/relay-double.js';
import { runCli, tempHome } from '../support/helpers.js';

const imagePath = (home, doc) => join(home, 'pairing-qr', `${doc.pairing_id}.png`);
const limits = { hosted_defaults: { pairing_link_ttl_s: 600, unjoined_hub_ttl_s: 86400, poll_floor_s: 300 },
  pairing_link_deadline: 'expires_at', unjoined_hub_clock: 'registration', max_pairing_scope_blob_bytes: 12000,
  max_pairing_scope_blob_base64url_chars: 16000, max_pairing_request_body_bytes: 16384,
  max_control_envelope_bytes: 16384, max_access_envelope_bytes: 131072 };
function assertOwnerBlock(stdout, uri, code, expiry, noQr = false) {
  const lines = stdout.split('\n');
  assert.equal(stdout.includes('```text\n' + renderTerminalQr(uri) + '```\n'), !noQr, 'the fenced QR of the link is printed unless --no-qr');
  assert.ok(lines.includes(uri), 'the pairing link is printed');
  if (code) assert.ok(lines.some(line => line.endsWith(' ' + code)), 'the pairing code is printed');
  assert.ok(stdout.includes(ownerExpiry(expiry)), 'the expiry is printed');
}

test('show-qr uses the configured home and opens with copy-ready details for the owner', async t => {
  const tmp = tempHome(), relay = await startRelayDouble({ invite: 'output-fixture' });
  t.after(async () => { await relay.stop(); tmp.cleanup(); });
  const home = join(tmp.root, 'configured home');
  const env = { SYNCKY_AGENT_HOME: home };
  assert.equal((await runCli(['--home', home, 'init', '--name', 'Lab', '--relay', relay.url], { env: { SYNCKY_INVITE: 'output-fixture' } })).code, 0);
  const fetchLocal = (url, options) => {
    assert.equal(new URL(url).origin, relay.url);
    return fetch(url, options);
  };
  await startLegacyPairing(home, { fetch: fetchLocal });
  const result = await runCli(['pair', '--show-qr'], { env, fetch: () => assert.fail('cached pairing contacted Relay') });
  assert.equal(result.code, 0);
  const { uri, pair_secret, expires_at } = readPairingFile(home);
  assert.ok(uri.startsWith('https://'), 'the owner needs a tappable HTTPS link');
  assertOwnerBlock(result.stdout, uri, pairCode(pair_secret), expires_at);
  assert.ok(!result.stdout.includes(home), 'default pairing must not substitute file paths');

  relay.failNext('createPairing', 401);
  const refused = await runCli(['pair'], { env, fetch: fetchLocal,
    spawn: () => assert.fail('a refused pairing must not start a waiter') });
  assert.equal(refused.code, 3);
  assert.equal(JSON.parse(refused.stderr.trim().split('\n').at(-1)).error, 'invalid_token');
  assert.ok(refused.stdout === '', 'a refused pairing must not print instructions or credentials to copy');
  assert.ok(!refused.stderr.includes(uri) && !refused.stderr.includes(pair_secret), 'a refused pairing must not disclose existing credentials');
});

test('the v3 pairing prints no t=, no c= and no pairing_token, and show-qr --json matches the saved pairing', async t => {
  const tmp = tempHome(), relay = await startRelayDouble({ invite: 'output-fixture' });
  t.after(async () => { await relay.stop(); tmp.cleanup(); });
  const { home } = tmp, origin = 'https://relay-alpha.syncky.app:9443';
  assert.equal((await runCli(['--home', home, 'init', '--name', 'Lab', '--relay', relay.url], { env: { SYNCKY_INVITE: 'output-fixture' } })).code, 0);
  saveConfig(home, { relay_url: origin, name: 'Lab' });
  const forward = (url, options) => {
    const target = new URL(url);
    assert.equal(target.origin, origin);
    return fetch(relay.url + target.pathname + target.search, options);
  };
  const result = await runCli(['--home', home, 'pair'], { fetch: forward });
  assert.equal(result.code, 0);
  const doc = readPairingFile(home), { identity, pairings } = readHomeState(home);
  const parsed = parsePairUri(doc.uri);
  assert.equal(new URL(doc.uri).origin, 'https://alpha.syncky.app');
  assert.deepEqual(parsed, { ok: true, value: { relayBase: origin, hubId: identity.hub_id, pairingId: doc.pairing_id,
    agentPublicKey: identity.public_key, agentName: 'Lab' } });
  assert.deepEqual(Object.keys(doc).sort(), ['expires_at', 'pairing_id', 'uri']);
  const { shown, choices } = publicPairCode(identity.hub_id, doc.pairing_id, identity.public_key);
  const answer = pairings[doc.pairing_id].pick_answer;
  assert.ok(choices.includes(answer));
  const code = `${shown} ${answer}`;
  const png = imagePath(home, doc);
  assertOwnerBlock(result.stdout, doc.uri, code, doc.expires_at);
  assert.ok(!/[?&#][tc]=|pairing_token/.test(result.stdout), 'v3 output contains legacy pairing information');
  const shownAgain = await runCli(['--home', home, 'pair', '--show-qr', '--json'], { fetch: () => assert.fail('show-qr contacted the relay') });
  assert.equal(shownAgain.code, 0);
  const json = JSON.parse(shownAgain.stdout);
  assert.deepEqual(Object.keys(json).sort(), ['code', 'expires_at', 'limits', 'link_form', 'pairing_id', 'qr_png', 'qr_text', 'uri', 'version']);
  assert.equal(json.qr_png, png);
  assert.equal(json.version, 3);
  assert.ok(json.code === code && json.uri === doc.uri && json.qr_text === renderTerminalQr(doc.uri), 'v3 JSON differs from the human block');
});

test('production and three-character relay labels print 49- and 53-character links in decodable 17-by-33 QR blocks', async () => {
  for (const [relay, length] of [['relay.syncky.app', 49], ['relay-lab.syncky.app', 53]]) {
    const uri = buildShortPairUri(shortLinkSite(`https://${relay}`), 'A'.repeat(22));
    const stdout = pairOutput({ uri, link_form: 'short', version: 3, expires_at: '2026-12-01T00:00:00Z' });
    const lines = stdout.split('\n'), start = lines.indexOf('```text');
    const end = lines.indexOf('```', start + 1);
    const printed = lines[end + 3], block = lines.slice(start + 1, end);
    assert.equal(printed.length, length);
    assert.ok(printed === uri, 'printed link differs');
    assert.equal(block.length, 17);
    assert.ok(block.every(line => [...line].length === 33));
    assert.ok(await decodeQr(textModules(block, { keepMargin: true }), 0) === printed, 'terminal QR decodes to a different link');
  }
});

test('the owner block keeps QR, link, code and expiry in order, reports the measured QR size and never prints an earlier expiry', () => {
  const long = 'https://syncky.app/pair#' + 'B'.repeat(180);
  for (const uri of [buildShortPairUri('syncky.app', 'A'.repeat(22)), long]) for (const media of [false, true]) {
    for (const expires_at of ['2026-12-01T09:05:30.123Z', '2026-12-01T09:05:30.000Z', '2026-12-01T09:05:30.5Z', '2026-12-31T23:59:59.999Z']) {
      const started = { uri, link_form: uri === long ? 'long' : 'short', version: 3, code: 'K7 42', expires_at, qr_png: '/private/qr.png' };
      const lines = pairOutput(started, { media }).split('\n');
      const fence = lines.indexOf('```text'), close = lines.indexOf('```', fence + 1), block = lines.slice(fence + 1, close);
      const link = lines.indexOf(uri), code = lines.findIndex(line => line.endsWith(' ' + started.code));
      const expiry = lines.findIndex(line => line.endsWith(' ' + ownerExpiry(expires_at)));
      assert.ok(fence > 0 && fence < close && close < link && link < code && code < expiry, 'owner block items out of order');
      assert.equal(lines[expiry + 1], '', 'the expiry must close the owner block');
      const widths = new Set(block.map(line => [...line].length));
      assert.equal(widths.size, 1, 'QR lines differ in width');
      assert.deepEqual([...lines[fence - 1].matchAll(/\d+/g)].map(Number), [block.length, [...widths][0]], 'reported QR size differs from the printed block');
      const printed = Date.parse(ownerExpiry(expires_at).replace(' ', 'T').replace(/ UTC$/, 'Z'));
      assert.equal(printed, Date.parse(expires_at), `${expires_at}: printed expiry is not the same UTC instant`);
    }
  }
});

test('short pairing JSON output carries the short link form and the link', () => {
  const uri = buildShortPairUri('syncky.app', 'A'.repeat(22));
  const started = { uri, link_form: 'short', version: 3, code: 'Test code', expires_at: '2026-12-01T00:00:00Z' };
  const json = JSON.parse(pairOutput(started, { json: true }));
  assert.equal(json.link_form, 'short');
  assert.ok(json.uri === uri, 'JSON link differs');
});

test('pair --qr-png <dir> keeps the text QR and writes a private PNG of the same v3 link', async t => {
  const tmp = tempHome(), relay = await startRelayDouble({ invite: 'output-fixture' });
  t.after(async () => { await relay.stop(); tmp.cleanup(); });
  const { home } = tmp, images = join(tmp.root, 'host-cache', 'images');
  assert.equal((await runCli(['--home', home, 'init', '--name', 'Lab', '--relay', relay.url], { env: { SYNCKY_INVITE: 'output-fixture' } })).code, 0);
  const legacy = await runCli(['--home', home, 'pair', '--v2', '--qr-png', images], { fetch: () => assert.fail('a v2 PNG path contacted the relay') });
  assert.ok(legacy.code === 1 && !fs.existsSync(images), 'a v2 link, which lets its holder join, is never written outside the home');
  const { code, stdout } = await runCli(['--home', home, 'pair', '--qr-png', images], { env: { OPENCLAW_SHELL: 'exec' } });
  assert.equal(code, 0);
  const doc = readPairingFile(home), png = join(images, `${doc.pairing_id}.png`);
  assert.equal(parsePairUri(doc.uri, { allowInsecureRelay: true }).value.pairingId, doc.pairing_id);
  assert.ok(stdout.includes('\nQR PNG: ' + png + '\n'), 'the PNG path is printed');
  assert.doesNotMatch(stdout, /^MEDIA:/m, 'an explicit external path is not a reply directive');
  assert.equal(fs.statSync(png).mode & 0o777, 0o600);
  assert.equal(fs.existsSync(join(home, 'pairing-qr', `${doc.pairing_id}.png`)), false, 'the PNG goes only to the given path');
  const lines = stdout.split('\n'), start = lines.indexOf('```text');
  assert.ok(start >= 0, 'the text QR stays with --qr-png');
  const text = textModules(lines.slice(start + 1, lines.indexOf('```', start + 1))), image = pngModules(fs.readFileSync(png));
  const encoded = pairingQr(doc.uri).map(row => row.map(Boolean));
  assert.ok(JSON.stringify(image) === JSON.stringify(encoded), 'the PNG holds the QR of the printed link');
  assert.ok(JSON.stringify(text) === JSON.stringify(image), 'the PNG and the text QR hold the same modules');
  const file = join(images, 'shown.png'), shown = await runCli(['--home', home, 'pair', '--show-qr', '--json', '--qr-png', file]);
  assert.equal(shown.code, 0);
  assert.equal(JSON.parse(shown.stdout).qr_png, file);
  assert.deepEqual(fs.readFileSync(file), fs.readFileSync(png));
});

test('an occupied external PNG path preserves the file and still prints the pairing details and starts a waiter', async t => {
  const tmp = tempHome(), relay = await startRelayDouble({ invite: 'output-fixture' });
  t.after(async () => { await relay.stop(); tmp.cleanup(); });
  const { home } = tmp, path = join(tmp.root, 'occupied.png'), original = Buffer.from('keep this file');
  fs.writeFileSync(path, original);
  assert.equal((await runCli(['--home', home, 'init', '--name', 'Lab', '--relay', relay.url], { env: { SYNCKY_INVITE: 'output-fixture' } })).code, 0);
  const waiters = [];
  const { code, stdout } = await runCli(['--home', home, 'pair', '--qr-png', path], {
    spawn: (_exec, args) => { waiters.push(args.slice(-2)); return { once() {}, unref() {} }; },
  });
  assert.equal(code, 0);
  const doc = readPairingFile(home), { hubId, pairingId, agentPublicKey } = parsePairUri(doc.uri, { allowInsecureRelay: true }).value;
  const answer = readHomeState(home).pairings[pairingId].pick_answer;
  assert.ok(stdout.includes('\n```text\n' + renderTerminalQr(doc.uri) + '```\n'), 'the terminal QR is printed');
  assert.ok(stdout.split('\n').includes(doc.uri), 'the pairing link is printed');
  assert.ok(stdout.split('\n').some(line => line.endsWith(` ${publicPairCode(hubId, pairingId, agentPublicKey).shown} ${answer}`)), 'the pairing code is printed');
  assert.ok(stdout.includes(ownerExpiry(doc.expires_at)), 'the expiry is printed');
  assert.ok(/^QR PNG: not written\b/m.test(stdout), 'the PNG write failure is reported');
  assert.ok(waiters.length === 1 && waiters[0][0] === 'pair-waiter' && waiters[0][1] === pairingId, 'a waiter was started for the new pairing');
  assert.deepEqual(fs.readFileSync(path), original);
});

test('an explicit QR PNG directory named ..qr inside the agent home is refused before contacting the relay', async t => {
  const tmp = tempHome(), relay = await startRelayDouble({ invite: 'output-fixture' });
  t.after(async () => { await relay.stop(); tmp.cleanup(); });
  const { home } = tmp, images = join(home, '..qr');
  assert.equal((await runCli(['--home', home, 'init', '--name', 'Lab', '--relay', relay.url], { env: { SYNCKY_INVITE: 'output-fixture' } })).code, 0);
  const result = await runCli(['--home', home, 'pair', '--qr-png', images], { fetch: () => assert.fail('an in-home PNG path contacted the relay') });
  assert.equal(result.code, 1);
  assert.equal(fs.existsSync(images), false);
});

test('on Hermes and OpenClaw a default pair writes the private-home QR PNG and prints one MEDIA line; other hosts get the QR PNG line', async t => {
  const tmp = tempHome(), relay = await startRelayDouble({ invite: 'output-fixture', pairLinks: true });
  t.after(async () => { await relay.stop(); tmp.cleanup(); });
  const { home } = tmp, hermes = join(tmp.root, 'hermes-data'), images = join(hermes, 'cache', 'images');
  const directory = join(home, 'pairing-qr');
  fs.mkdirSync(hermes, { mode: 0o700 });
  assert.equal((await runCli(['--home', home, 'init', '--name', 'Lab', '--relay', relay.url], { env: { SYNCKY_INVITE: 'output-fixture' } })).code, 0);
  const offline = () => assert.fail('redisplay contacted the relay');
  for (const env of [{ HERMES_HOME: hermes }, { OPENCLAW_SHELL: 'exec' }]) {
    const cli = (args, options = {}) => runCli(['--home', home, 'pair', ...args], { env, ...options });
    await startLegacyPairing(home);
    const legacy = await cli(['--show-qr']);
    assert.equal(legacy.code, 0);
    assert.doesNotMatch(legacy.stdout, /^(?:MEDIA:|QR PNG:)/m);
    assert.equal(fs.existsSync(imagePath(home, readPairingFile(home))), false, 'v2 does not create an implicit PNG');
    const shownLegacy = await cli(['--show-qr'], { fetch: offline });
    assert.equal(shownLegacy.code, 0);
    assert.doesNotMatch(shownLegacy.stdout, /^(?:MEDIA:|QR PNG:)/m);
    assert.equal(fs.existsSync(imagePath(home, readPairingFile(home))), false, 'legacy redisplay does not create an implicit PNG');
    const legacyFile = join(tmp.root, 'legacy.png');
    const externalLegacy = await cli(['--show-qr', '--qr-png', legacyFile], { fetch: offline });
    assert.equal(externalLegacy.code, 0);
    assert.equal(fs.existsSync(legacyFile), false, 'legacy redisplay does not write an external PNG');

    const short = env.OPENCLAW_SHELL !== undefined;
    if (short) saveConfig(home, { relay_url: 'https://relay.syncky.app', name: 'Lab' });
    const fetchForPair = short ? (url, options) => {
      const target = new URL(url);
      return fetch(relay.url + target.pathname + target.search, options);
    } : fetch;
    const optedOut = await cli(['--no-qr-png', '--json'], { fetch: fetchForPair });
    assert.equal(optedOut.code, 0);
    assert.equal(Object.hasOwn(JSON.parse(optedOut.stdout), 'qr_png'), false);
    assert.equal(fs.existsSync(imagePath(home, readPairingFile(home))), false, 'a new pairing with --no-qr-png writes no PNG');
    const { code, stdout } = await cli([], { fetch: fetchForPair });
    assert.equal(code, 0);
    const doc = readPairingFile(home), png = imagePath(home, doc), lines = stdout.split('\n');
    assert.equal(Boolean(doc.short_uri), short, 'covers both v3 instruction variants');
    const mediaLine = 'MEDIA:' + png, at = lines.indexOf(mediaLine);
    assert.deepEqual(lines.filter(line => line.startsWith('MEDIA:')), [mediaLine]);
    assert.doesNotMatch(stdout, /^QR PNG:/m);
    assert.equal(stdout.split(png).length, 2, 'the PNG path appears only in the MEDIA line');
    assert.equal(fs.statSync(directory).mode & 0o777, 0o700);
    assert.equal(fs.statSync(png).mode & 0o777, 0o600);
    assert.equal(fs.existsSync(images), false, 'nothing is written to the Hermes cache');

    const start = lines.indexOf('```text'), end = lines.indexOf('```', start + 1);
    assert.ok(start > at, 'the text QR follows the MEDIA line');
    const image = pngModules(fs.readFileSync(png)), printedLink = lines.find(line => line.startsWith('https://'));
    assert.ok(printedLink === (doc.short_uri ?? doc.uri), 'the owner gets a tappable link');
    assert.deepEqual(image, pairingQr(printedLink).map(row => row.map(Boolean)), 'the PNG holds the QR of the printed link');
    assert.deepEqual(textModules(lines.slice(start + 1, end)), image, 'the PNG and the text QR hold the same modules');

    const again = await cli(['--show-qr'], { fetch: offline });
    assert.equal(again.code, 0);
    assert.deepEqual(again.stdout.split('\n').filter(line => line.startsWith('MEDIA:')), [mediaLine]);
    const shown = await cli(['--show-qr', '--json'], { fetch: offline });
    assert.equal(shown.code, 0);
    assert.equal(JSON.parse(shown.stdout).qr_png, png);
    for (const json of [false, true]) {
      const optOut = await cli(['--show-qr', '--no-qr-png', ...(json ? ['--json'] : [])], { fetch: offline });
      assert.equal(optOut.code, 0);
      if (json) assert.equal(Object.hasOwn(JSON.parse(optOut.stdout), 'qr_png'), false);
      else assert.doesNotMatch(optOut.stdout, /^(?:MEDIA:|QR PNG:)/m);
    }
    const bare = await cli(['--qr-png'], { fetch: fetchForPair });
    assert.equal(bare.code, 0);
    assert.ok(bare.stdout.split('\n').includes('MEDIA:' + imagePath(home, readPairingFile(home))));
  }

  const png = imagePath(home, readPairingFile(home));
  const realHome = join(tmp.root, 'real-home');
  const plain = { HERMES_REAL_HOME: realHome };
  for (const env of [{}, plain, { HERMES_SCRATCH_DIR: relative(process.cwd(), join(hermes, 'cache', 'scratch')) }, { OPENCLAW_SHELL: '' }]) {
    const unmarked = await runCli(['--home', home, 'pair', '--show-qr'], { env, fetch: offline });
    assert.equal(unmarked.code, 0);
    assert.doesNotMatch(unmarked.stdout, /^MEDIA:/m);
    assert.ok(unmarked.stdout.split('\n').includes('QR PNG: ' + png));
  }
  fs.mkdirSync(join(realHome, '.hermes'), { recursive: true });
  for (const env of [plain, { HERMES_SCRATCH_DIR: join(hermes, 'cache', 'scratch') }]) {
    const marked = await runCli(['--home', home, 'pair', '--show-qr'], { env, fetch: offline });
    assert.equal(marked.code, 0);
    assert.ok(marked.stdout.split('\n').includes('MEDIA:' + png));
  }
});

test('a default pair with a short link writes a PNG that decodes to the printed HTTPS line', async t => {
  const tmp = tempHome(), relay = await startRelayDouble({ invite: 'output-fixture', pairLinks: true });
  t.after(async () => { await relay.stop(); tmp.cleanup(); });
  const { home } = tmp;
  assert.equal((await runCli(['--home', home, 'init', '--name', 'Lab', '--relay', relay.url], { env: { SYNCKY_INVITE: 'output-fixture' } })).code, 0);
  saveConfig(home, { relay_url: 'https://relay.syncky.app', name: 'Lab' });
  const { code, stdout } = await runCli(['--home', home, 'pair'], { fetch: (url, options) => {
    const target = new URL(url);
    return fetch(relay.url + target.pathname + target.search, options);
  } });
  assert.equal(code, 0);
  const doc = readPairingFile(home), lines = stdout.split('\n');
  const printedLink = lines.find(line => line.startsWith('https://'));
  assert.ok(printedLink && printedLink === doc.short_uri && printedLink !== doc.uri, 'a short HTTPS link is printed');
  const png = imagePath(home, doc);
  assert.ok(lines.includes('QR PNG: ' + png));
  assert.deepEqual(pngModules(fs.readFileSync(png)), pairingQr(printedLink).map(row => row.map(Boolean)));
});

test('a relative --home still prints an absolute MEDIA path', async t => {
  const tmp = tempHome(), relay = await startRelayDouble({ invite: 'output-fixture' });
  t.after(async () => { await relay.stop(); tmp.cleanup(); });
  const { home } = tmp;
  assert.equal((await runCli(['--home', home, 'init', '--name', 'Lab', '--relay', relay.url], { env: { SYNCKY_INVITE: 'output-fixture' } })).code, 0);
  const { code, stdout } = await runCli(['--home', relative(process.cwd(), home), 'pair'], { env: { OPENCLAW_SHELL: 'exec' } });
  assert.equal(code, 0);
  const png = imagePath(home, readPairingFile(home));
  assert.deepEqual(stdout.split('\n').filter(line => line.startsWith('MEDIA:')), ['MEDIA:' + png]);
  assert.ok(fs.existsSync(png));
});

test('a home path with whitespace prints no MEDIA or QR PNG line and keeps the text QR', async t => {
  const tmp = tempHome(), relay = await startRelayDouble({ invite: 'output-fixture' });
  t.after(async () => { await relay.stop(); tmp.cleanup(); });
  for (const [whitespace, env] of [['\n', { OPENCLAW_SHELL: 'exec' }], ['\r', {}], [' ', { OPENCLAW_SHELL: 'exec' }]]) {
    const home = join(tmp.root, 'home' + whitespace + 'MEDIA:injected');
    assert.equal((await runCli(['--home', home, 'init', '--name', 'Lab', '--relay', relay.url], { env: { SYNCKY_INVITE: 'output-fixture' } })).code, 0);
    const { code, stdout } = await runCli(['--home', home, 'pair'], { env });
    assert.equal(code, 0);
    assert.doesNotMatch(stdout, /^(?:MEDIA:|QR PNG:)/m);
    const lines = stdout.split('\n'), start = lines.indexOf('```text'), end = lines.indexOf('```', start + 1);
    assert.ok(start >= 0 && end > start, 'text QR remains available');
    const printedLink = lines.find(line => line.startsWith('https://'));
    assert.ok(printedLink && printedLink === readPairingFile(home).uri, 'the pairing link remains available');
    assert.deepEqual(textModules(lines.slice(start + 1, end)), pairingQr(printedLink).map(row => row.map(Boolean)));
    assert.ok(fs.existsSync(imagePath(home, readPairingFile(home))), 'a private PNG still exists');
  }
});

test('a saved legacy pairing still displays its details and waits for the phone', async t => {
  const tmp = tempHome(), home = tmp.home;
  fs.mkdirSync(home, { mode: 0o700 });
  createHomeState(home, identity);
  const token = `sk_${identity.hub_id}_${'T'.repeat(40)}`, webhookSecret = `whsec_${'W'.repeat(43)}`;
  saveSecrets(home, { private_key: keys.agent.sk, public_key: keys.agent.pk, token, webhook_secret: webhookSecret });
  saveConfig(home, { relay_url: 'https://relay.example', name: 'Lab' });
  const lock = acquireHomeLock(home, 'receiver'); t.after(() => { lock.release(); tmp.cleanup(); });
  let instant = Date.parse('2026-11-13T00:00:00Z'), count = 0;
  const expires = '2026-11-14T00:07:00Z';
  const fetch = async (_url, options) => Response.json(options.method === 'POST'
    ? { pairing_id: `p_${String(++count).padStart(22, 'A')}`, pairing_token: `pt_${'P'.repeat(43)}`, expires_at: expires }
    : { status: 'pending', expires_at: expires });
  for (const v1 of [false, true]) for (const wait of [false, true]) for (const noQr of [false, true]) for (const json of [false, true]) {
    instant += 3600000;
    await startLegacyPairing(home, { v1, fetch, now: () => new Date(instant) });
    const result = await runCli(['--home', home, 'pair', '--show-qr', ...(wait ? ['--wait', '--timeout', '1'] : []),
      ...(noQr ? ['--no-qr'] : []), ...(json ? ['--json'] : [])], { fetch, now: () => new Date(instant),
      sleep: async ms => { instant += ms; }, spawn: () => assert.fail('must not spawn a detached waiter') });
    assert.equal(result.code, wait ? 4 : 0);
    for (const secret of [keys.agent.sk, token, webhookSecret]) {
      assert.ok(!(result.stdout + result.stderr).includes(secret), 'pair exposed a private home credential');
    }
    if (wait) assert.equal(JSON.parse(result.stderr.trim().split('\n').at(-1)).error, 'timeout');
    const pairing = readPairingFile(home), parsed = parsePairUri(pairing.uri);
    assert.equal(parsed.ok, true);
    if (json) {
      const output = JSON.parse(result.stdout);
      assert.deepEqual(output.limits, limits);
      assert.equal(output.expires_at, expires);
      assert.ok(output.uri === pairing.uri, 'private URI changed');
      assert.equal(output.qr_text, noQr ? null : renderTerminalQr(pairing.uri));
      assert.deepEqual(Object.keys(output).sort(), ['pairing_id', 'uri', 'link_form', 'expires_at', 'version', 'limits', 'qr_text', ...(v1 ? [] : ['code'])].sort());
    } else {
      assertOwnerBlock(result.stdout, pairing.uri, v1 ? null : pairCode(pairing.pair_secret), expires, noQr);
    }
    for (const secret of [pairing.uri, parsed.value.pairingToken, parsed.value.pairSecret].filter(Boolean)) {
      assert.ok(!result.stderr.includes(secret), 'credential leaked into logs');
      assert.ok(!JSON.stringify(limits).includes(secret), 'credential leaked into limits');
    }
    assert.ok(!Object.hasOwn(pairing, 'limits'), 'presentation metadata changed stored pairing');
  }
  const member = { member_id: keys.dev1.member_id, public_key: keys.dev1.pk, role: 'device', name: 'Phone' };
  await startLegacyPairing(home, { v1: true, fetch, now: () => new Date(instant) });
  const completed = await runCli(['--home', home, 'pair', '--show-qr', '--wait', '--no-qr', '--json'], {
    now: () => new Date(instant), spawn: () => assert.fail('must not spawn a detached waiter'),
    fetch: async (url, options) => {
      if (options.method === 'POST') return fetch(url, options);
      return Response.json(new URL(url).pathname === '/v1/members' ? { members: [member] }
        : { status: 'completed', member_id: member.member_id, public_key: member.public_key, completed_at: new Date(instant).toISOString() });
    },
  });
  assert.equal(completed.code, 0);
  const lines = completed.stdout.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(lines.length, 2);
  assert.deepEqual(lines[0].limits, limits);
  assert.equal(lines[0].expires_at, expires);
  assert.equal(lines[1].status, 'completed');
  assert.equal(lines[1].member.state, 'joined');
  assert.equal(lines[1].member.fingerprint.split(' ').join('').length, 16);
});

test('pair output follows flag > environment > saved config, leaving config intact and QR/print/JSON identical', async t => {
  const tmp = tempHome(), relay = await startRelayDouble({ invite: 'output-fixture' });
  let lock;
  t.after(async () => { lock?.release(); await relay.stop(); tmp.cleanup(); });
  assert.equal((await runCli(['--home', tmp.home, 'init', '--name', 'Lab', '--relay', relay.url], { env: { SYNCKY_INVITE: 'output-fixture' } })).code, 0);
  const origin = 'https://relay-alpha.syncky.app';
  const forward = (url, options) => { const target = new URL(url); return fetch(relay.url + target.pathname + target.search, options); };
  const path = join(tmp.home, 'config.json'), config = { ...JSON.parse(fs.readFileSync(path, 'utf8')), relay_url: origin };
  lock = acquireHomeLock(tmp.home, 'receiver');
  for (const [saved, envScheme, flagScheme, prefix] of [
    [undefined, undefined, undefined, 'https://alpha.syncky.app/pair#'],
    [null, '', undefined, 'https://alpha.syncky.app/pair#'],
    ['syncky', undefined, undefined, 'https://syncky.app/pair#'],
    ['syncky', "syncky-alpha", undefined, "https://alpha.syncky.app/pair#"],
    ['syncky', "syncky-beta", "syncky-alpha", "https://alpha.syncky.app/pair#"],
  ]) {
    saveConfig(tmp.home, { ...config, ...(saved === undefined ? {} : { url_scheme: saved }) });
    const before = fs.readFileSync(path, 'utf8'), env = envScheme === undefined ? {} : { SYNCKY_URL_SCHEME: envScheme };
    for (const json of [false, true]) {
      const result = await runCli(['--home', tmp.home, 'pair', '--no-qr-png', ...(flagScheme ? ['--url-scheme', flagScheme] : []), ...(json ? ['--json'] : [])], { env, fetch: forward });
      assert.equal(result.code, 0, result.stderr);
      const pairing = readPairingFile(tmp.home), uri = pairing.uri;
      assert.ok(uri.startsWith(prefix), 'wrong pairing transport');
      const parsed = parsePairUri(uri, { allowInsecureRelay: true }); assert.equal(parsed.ok, true);
      assert.equal(parsed.value.relayBase, origin);
      if (json) assert.ok(JSON.parse(result.stdout).uri === uri, 'JSON differs from persisted link');
      else {
        assert.ok(result.stdout.includes('\n' + uri + '\n'));
        assert.ok(result.stdout.includes(renderTerminalQr(uri)));
      }
      assert.equal(fs.readFileSync(path, 'utf8'), before);
      for (const credential of [uri, parsed.value.pairingToken, parsed.value.pairSecret].filter(Boolean)) assert.ok(!result.stderr.includes(credential), 'credential leaked into logs');
      const status = await runCli(['--home', tmp.home, 'status', '--json']);
      assert.equal(status.code, 0);
      for (const credential of [uri, parsed.value.pairingToken, parsed.value.pairSecret].filter(Boolean)) assert.ok(!(status.stdout + status.stderr).includes(credential), 'credential leaked into status');
    }
  }
  saveConfig(tmp.home, { ...config, relay_url: relay.url, url_scheme: null });
  for (const [flagRelay, envRelay, site] of [
    [undefined, undefined, 'syncky.app'],
    [relay.url + '/', undefined, 'syncky.app'],
    [undefined, relay.url + '/', 'syncky.app'],
    [undefined, "https://relay-beta.syncky.app:9443", "beta.syncky.app"],
    ["https://relay-alpha.syncky.app:9443", "https://relay-beta.syncky.app", "alpha.syncky.app"],
    ["https://relay-alpha.syncky.app.example", "https://relay-alpha.syncky.app", 'syncky.app'],
  ]) {
    const before = fs.readFileSync(path, 'utf8'), requested = [];
    const result = await runCli(['--home', tmp.home, 'pair', '--json', ...(flagRelay ? ['--relay', flagRelay] : [])], {
      env: envRelay ? { SYNCKY_RELAY_URL: envRelay } : {}, fetch: (url, options) => {
        const target = new URL(url); requested.push(target.origin);
        return fetch(relay.url + target.pathname + target.search, options);
      },
    });
    if ([flagRelay, envRelay].some(value => value && new URL(value).origin !== relay.url)) {
      assert.notEqual(result.code, 0); assert.equal(result.stdout, '');
      assert.equal(JSON.parse(result.stderr.trim().split('\n').at(-1)).error, 'invalid_config');
      assert.deepEqual(requested, []); assert.equal(fs.readFileSync(path, 'utf8'), before);
      continue;
    }
    assert.equal(result.code, 0);
    const uri = JSON.parse(result.stdout).uri;
    assert.equal(new URL(uri).origin, `https://${site}`);
    assert.equal(parsePairUri(uri, { allowInsecureRelay: true }).value.relayBase, new URL(flagRelay ?? envRelay ?? relay.url).origin);
    assert.ok(requested.every(origin => origin === new URL(flagRelay ?? envRelay ?? relay.url).origin));
    assert.equal(fs.readFileSync(path, 'utf8'), before);
  }
  const requests = relay.state.requests.length;
  for (const [args, env] of [[['--url-scheme', 'PRIVATE_SCHEME'], {}], [[], { SYNCKY_URL_SCHEME: 'PRIVATE_SCHEME' }], [['--link-host', 'PRIVATE_HOST'], {}]]) {
    const result = await runCli(['--home', tmp.home, 'pair', ...args], { env });
    assert.notEqual(result.code, 0); assert.equal(result.stdout, '');
    assert.doesNotMatch(result.stderr, /PRIVATE_/);
  }
  assert.equal(relay.state.requests.length, requests);
});
