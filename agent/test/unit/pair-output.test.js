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
const limitsNotice = 'Hosted default pairing-link lifetime: 10 minutes; expires_at from the relay is authoritative.\nHosted default never-joined hub lifetime: 24 hours from registration; creating another link does not restart it.\nEncrypted pairing scope: 12000 bytes, 16000 base64url characters. Hosted pairing body: 16384 bytes.\nComplete UTF-8 envelope limits: 4096 bytes for ordinary controls, 131072 bytes for access requests and replies.\n';
const limits = { hosted_defaults: { pairing_link_ttl_s: 600, unjoined_hub_ttl_s: 86400, poll_floor_s: 300 },
  pairing_link_deadline: 'expires_at', unjoined_hub_clock: 'registration', max_pairing_scope_blob_bytes: 12000,
  max_pairing_scope_blob_base64url_chars: 16000, max_pairing_request_body_bytes: 16384,
  max_control_envelope_bytes: 4096, max_access_envelope_bytes: 131072 };
function assertOwnerBlock(stdout, uri, code, expiry, noQr = false) {
  const [instruction, , separator, ...lines] = stdout.split('\n');
  for (const rule of [/single-use.*owner/i, /expir(?:e|es|y)/i,
    /\b(?:never|do not)\b[^.]*\b(?:substitute|include)\b[^.]*\bpaths\b/i]) {
    assert.ok(rule.test(instruction), 'missing relay instruction');
  }
  assert.ok(instruction.includes(expiry));

  const sentences = instruction.split(/(?<=[.!?])\s+/);
  const ownerReply = sentences.find(sentence => /\b(?:show|paste|include)\b.*\bin this chat\b|\bIn the first reply, copy\b/i.test(sentence));
  assert.ok(ownerReply, 'the instruction must tell the agent to show the details in the owner chat');
  assert.match(ownerReply, /\b(?:unchanged|verbatim|as printed)\b/i);
  assert.equal(/\bQR\b/i.test(ownerReply), !noQr);
  assert.equal(/\bpairing code\b/i.test(ownerReply), Boolean(code));
  const ownerCommands = sentences.filter(sentence => /\b(?:ask|tell|instruct)\s+the owner to (?:run|execute) `?pair\b/i.test(sentence));
  assert.equal(ownerCommands.length, 1, 'the instruction must address the owner running pair once');
  assert.match(ownerCommands[0], /^(?:do not|never)\s+(?:ask|tell|instruct)\b/i);
  const noWriting = /\b(?:keep\b.*out of|(?:never|do not)\s+(?:write|save|store|copy|put))\b/i;
  for (const destination of [/\bfiles\b/i, /\bcommits\b/i]) {
    assert.ok(sentences.some(sentence => noWriting.test(sentence) && destination.test(sentence)),
      `the instruction must prohibit writing pairing details to ${destination.source}`);
  }

  assert.equal(separator, '', 'the owner block must follow one instruction line');
  if (!noQr) {
    const expected = ['```text', ...renderTerminalQr(uri).slice(0, -1).split('\n'), '```', ''];
    assert.ok(lines.splice(0, expected.length).join('\n') === expected.join('\n'), 'the exact fenced QR must start the owner block');
  }
  assert.ok(/^Pairing link\b.*:$/i.test(lines.shift()), 'the link label must follow the QR');
  assert.ok(lines.shift() === uri, 'the pairing link must follow its label');
  if (code) assert.ok(lines.shift() === 'Pairing code: ' + code, 'the code must follow the link');
  assert.ok(lines.shift() === 'Link expires: ' + ownerExpiry(expiry), 'the expiry must end the owner block');
  assert.equal(lines.shift(), '', 'the limits must follow the owner block');
  const tail = lines.join('\n');
  assert.ok(tail.startsWith(limitsNotice), 'the limits must start immediately after the owner block');
  const afterLimits = tail.slice(limitsNotice.length);
  if (noQr) {
    assert.match(afterLimits, /^[^\n]+\n$/, 'only the redisplay hint should follow the limits');
    assert.match(afterLimits, /\brun `pair --show-qr` with the same runner for this home\b/i, 'the agent must redisplay the QR for the same home');
    assert.match(afterLimits, /\bshow the QR block\b.*\bin this chat\b.*\bbefore replying\b/i, 'the agent must show the QR in chat before replying');
  } else assert.equal(afterLimits, '', 'plain pair must finish after the limits');
}

test('plain pair uses the configured home and opens with copy-ready details for the owner', async t => {
  const tmp = tempHome(), relay = await startRelayDouble({ invite: 'output-fixture' });
  t.after(async () => { await relay.stop(); tmp.cleanup(); });
  const home = join(tmp.root, 'configured home');
  const env = { SYNCKY_AGENT_HOME: home };
  assert.equal((await runCli(['--home', home, 'init', '--name', 'Lab', '--relay', relay.url], { env: { SYNCKY_INVITE: 'output-fixture' } })).code, 0);
  const fetchLocal = (url, options) => {
    assert.equal(new URL(url).origin, relay.url);
    return fetch(url, options);
  };
  const result = await runCli(['pair', '--v2'], { env, fetch: fetchLocal });
  assert.equal(result.code, 0);
  const { uri, pair_secret, expires_at } = readPairingFile(home);
  assert.ok(uri.startsWith('https://'), 'the owner needs a tappable HTTPS link');
  assertOwnerBlock(result.stdout, uri, pairCode(pair_secret), expires_at);
  assert.ok(!result.stdout.includes(home) && !result.stdout.includes('Private QR'), 'default pairing must not substitute file paths');

  relay.failNext('createPairing', 401);
  const refused = await runCli(['pair', '--v2'], { env, fetch: fetchLocal,
    spawn: () => assert.fail('a refused pairing must not start a waiter') });
  assert.equal(refused.code, 3);
  assert.equal(JSON.parse(refused.stderr.trim().split('\n').at(-1)).error, 'invalid_token');
  assert.ok(refused.stdout === '', 'a refused pairing must not print instructions or credentials to copy');
  assert.ok(!refused.stderr.includes(uri) && !refused.stderr.includes(pair_secret), 'a refused pairing must not disclose existing credentials');
});

test('the v3 block has the four items in order and contains no t=, no c=, no pairing_token, no "single-use"', async t => {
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
  const instruction = "This pairing QR and link hold only public pairing information: the relay address, the hub and pairing ids, and this agent's name and public key. They share no data by themselves. For onboarding, follow the saved skill's receiver startup and one liveness check before replying. In the first reply, copy any MEDIA line first, followed by the QR block, HTTPS pairing link, pairing code and expiry exactly as printed, then the phone step and the receiving notice from the saved skill word for word (run `skill` with the same runner if you have not saved it). The owner scans the QR in Syncky and picks the code on the iPhone; pairing completes after that pick. Do not write them to files or commits, or replace the QR, link or code with a file path. Do not ask the owner to run pair.";
  const qrLines = renderTerminalQr(doc.uri).slice(0, -1).split('\n');
  const sizeLine = `The QR block is ${qrLines.length} lines of ${[...qrLines[0]].length} characters; paste it unchanged.`;
  const png = imagePath(home, doc);
  const block = [instruction, 'If the Syncky app is older than 0.3.0, update it from the App Store first.', '', sizeLine, '```text\n' + renderTerminalQr(doc.uri) + '```', '',
    'Pairing link (open on the iPhone with Syncky Health):', doc.uri,
    'Pairing code (for the owner: show it in this chat, they pick it on the iPhone): ' + code, 'Link expires: ' + ownerExpiry(doc.expires_at), '', limitsNotice + 'QR PNG: ' + png + '\n'].join('\n');
  assert.ok(result.stdout === block, 'v3 owner block changed');
  assert.ok(!/[?&#][tc]=|pairing_token|single-use/.test(result.stdout), 'v3 output contains legacy pairing information');
  const shownAgain = await runCli(['--home', home, 'pair', '--show-qr', '--json'], { fetch: () => assert.fail('show-qr contacted the relay') });
  assert.equal(shownAgain.code, 0);
  const json = JSON.parse(shownAgain.stdout);
  assert.deepEqual(Object.keys(json).sort(), ['code', 'expires_at', 'limits', 'link_form', 'pairing_id', 'qr_png', 'qr_text', 'uri', 'version']);
  assert.equal(json.qr_png, png);
  assert.equal(json.version, 3);
  assert.ok(json.code === code && json.uri === doc.uri && json.qr_text === renderTerminalQr(doc.uri), 'v3 JSON differs from the human block');
});

test('the QR size line names the line count and width of the QR block printed under it', async t => {
  const tmp = tempHome(), relay = await startRelayDouble({ invite: 'output-fixture' });
  t.after(async () => { await relay.stop(); tmp.cleanup(); });
  const { home } = tmp;
  assert.equal((await runCli(['--home', home, 'init', '--name', 'Lab', '--relay', relay.url], { env: { SYNCKY_INVITE: 'output-fixture' } })).code, 0);
  for (const args of [['pair'], ['pair', '--show-qr']]) {
    const { code, stdout } = await runCli(['--home', home, ...args]);
    assert.equal(code, 0);
    const lines = stdout.split('\n'), at = lines.findIndex(line => line.startsWith('The QR block is '));
    const [, n, w] = lines[at].match(/^The QR block is (\d+) lines of (\d+) characters; paste it unchanged\.$/);
    assert.equal(lines[at + 1], '```text', 'the size line sits directly above the QR fence');
    const block = lines.slice(at + 2, lines.indexOf('```', at + 2));
    assert.ok(block.join('\n') + '\n' === renderTerminalQr(readPairingFile(home).uri), 'the fence holds the rendered QR');
    assert.equal(block.length, Number(n), `${args.join(' ')}: line count`);
    assert.ok(block.every(line => [...line].length === Number(w)), `${args.join(' ')}: every QR line is W characters wide`);
  }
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
    assert.equal(lines[start - 1], 'The QR block is 17 lines of 33 characters; paste it unchanged.');
    assert.equal(block.length, 17);
    assert.ok(block.every(line => [...line].length === 33));
    assert.ok(await decodeQr(textModules(block, { keepMargin: true }), 0) === printed, 'terminal QR decodes to a different link');
  }
});

test('the expiry reads as a date and time in UTC, never earlier than the real one, without the raw expires_at label', () => {
  const uri = buildShortPairUri('syncky.app', 'A'.repeat(22));
  const stdout = pairOutput({ uri, link_form: 'short', version: 3, code: 'Test code', expires_at: '2026-12-01T09:05:30.123Z' });
  assert.ok(stdout.split('\n').includes('Link expires: 2026-12-01 09:05:30.123 UTC'), 'the printed expiry is unreadable or earlier than the real one');
  const whole = pairOutput({ uri, link_form: 'short', version: 3, code: 'Test code', expires_at: '2026-12-01T09:05:30.000Z' });
  assert.ok(whole.split('\n').includes('Link expires: 2026-12-01 09:05:30 UTC'), 'a zero fraction clutters the expiry');
  assert.doesNotMatch(stdout, /^Link expires_at:/m);
});

test('short pairing output describes the fingerprint and what the app does with it', () => {
  const uri = buildShortPairUri('syncky.app', 'A'.repeat(22));
  const started = { uri, link_form: 'short', version: 3, code: 'Test code', expires_at: '2026-12-01T00:00:00Z' };
  const opening = pairOutput(started).split('\n', 1)[0];
  assert.equal(opening, "This pairing QR and link hold only public pairing information: a fingerprint that the Syncky app uses to fetch this agent's public pairing details from the relay and to check them. They share no data by themselves. For onboarding, follow the saved skill's receiver startup and one liveness check before replying. In the first reply, copy any MEDIA line first, followed by the QR block, HTTPS pairing link, pairing code and expiry exactly as printed, then the phone step and the receiving notice from the saved skill word for word (run `skill` with the same runner if you have not saved it). The owner scans the QR in Syncky and picks the code on the iPhone; pairing completes after that pick. Do not write them to files or commits, or replace the QR, link or code with a file path. Do not ask the owner to run pair.");
  assert.doesNotMatch(opening, /relay address|public key/);
  const json = JSON.parse(pairOutput(started, { json: true }));
  assert.equal(json.link_form, 'short');
  assert.ok(json.uri === uri, 'JSON link differs');
});

test('pairTellsHowToUpdateAnOlderApp', () => {
  const started = { uri: buildShortPairUri('syncky.app', 'A'.repeat(22)), link_form: 'short', version: 3, expires_at: '2026-12-01T00:00:00Z' };
  const instruction = 'If the Syncky app is older than 0.3.0, update it from the App Store first.';
  assert.ok(pairOutput(started, { noQr: true }).split('\n').includes(instruction));
  assert.ok(!pairOutput(started, { json: true, noQr: true }).includes(instruction));
});

test('both v3 link forms put the phone step and receiving notice after the expiry in the reply instructions', () => {
  for (const link_form of ['short', 'long']) {
    const output = pairOutput({ uri: 'https://syncky.app/pair', version: 3, link_form, expires_at: '2026-12-01T00:00:00Z' }, { noQr: true });
    assert.match(output, /pairing code and expiry exactly as printed, then the phone step and the receiving notice from the saved skill word for word \(run `skill` with the same runner if you have not saved it\)\./);
  }
});

test('pair --qr-png <dir> keeps the text QR and size line and writes a private PNG of the same v3 link', async t => {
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
  const lines = stdout.split('\n'), at = lines.findIndex(line => line.startsWith('The QR block is '));
  assert.equal(lines[at + 1], '```text', 'the size line and text QR stay with --qr-png');
  const text = textModules(lines.slice(at + 2, lines.indexOf('```', at + 2))), image = pngModules(fs.readFileSync(png));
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
  assert.ok(stdout.split('\n').some(line => line.startsWith('Pairing code (') && line.endsWith(`: ${publicPairCode(hubId, pairingId, agentPublicKey).shown} ${answer}`)), 'the pairing code is printed');
  assert.ok(stdout.includes(`\nLink expires: ${ownerExpiry(doc.expires_at)}\n`), 'the expiry is printed');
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
    const legacy = await cli(['--v2']);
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

    assert.match(lines[0], /copy the MEDIA line first, followed by the HTTPS pairing link, pairing code and expiry exactly as printed/);
    assert.doesNotMatch(lines[0], /followed by the QR block/);
    assert.match(lines[0], /Do not write them to files or commits, or replace the QR, link or code with a file path\./);
    assert.match(lines[at - 1], /first line of your reply, in plain text with no code block or backticks/);
    assert.match(lines[at - 1], /If your host sends images with a tool instead, send this file with it first\. Do not make a QR image yourself\./);
    assert.match(lines[at + 1], /^Text QR fallback: if the image cannot be sent, the owner says it did not arrive, or they ask for the QR as text, paste it unchanged\. It is \d+ lines of \d+ characters\.$/);
    assert.equal(lines[at + 2], '```text');
    const end = lines.indexOf('```', at + 3);
    const image = pngModules(fs.readFileSync(png)), printedLink = lines[end + 3];
    assert.ok(printedLink === (doc.short_uri ?? doc.uri), 'the owner gets a tappable link');
    assert.deepEqual(image, pairingQr(printedLink).map(row => row.map(Boolean)), 'the PNG holds the QR of the printed link');
    assert.deepEqual(textModules(lines.slice(at + 3, end)), image, 'the PNG and the text QR hold the same modules');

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
    assert.match(lines[0], /followed by the QR block/);
    assert.ok(start >= 0 && end > start, 'text QR remains available');
    const printedLink = lines.find(line => line.startsWith('https://'));
    assert.ok(printedLink && printedLink === readPairingFile(home).uri, 'the pairing link remains available');
    assert.deepEqual(textModules(lines.slice(start + 1, end)), pairingQr(printedLink).map(row => row.map(Boolean)));
    assert.ok(fs.existsSync(imagePath(home, readPairingFile(home))), 'a private PNG still exists');
  }
});

test('oldPairFlagsStillPairAndRemind', async t => {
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
    const result = await runCli(['--home', home, 'pair', v1 ? '--v1' : '--v2', ...(wait ? ['--wait', '--timeout', '1'] : []),
      ...(noQr ? ['--no-qr'] : []), ...(json ? ['--json'] : [])], { fetch, now: () => new Date(instant),
      sleep: async ms => { instant += ms; }, spawn: () => assert.fail('must not spawn a detached waiter') });
    assert.equal(result.code, wait ? 4 : 0);
    for (const secret of [keys.agent.sk, token, webhookSecret]) {
      assert.ok(!(result.stdout + result.stderr).includes(secret), 'pair exposed a private home credential');
    }
    assert.ok(result.stderr.split('\n').includes('Legacy v1/v2 pairing formats are deprecated. For new pairings, use `pair` with Syncky 0.3.0 or newer on the iPhone and a relay that supports public pairing links.'));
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
  const help = await runCli(['help', 'pair']);
  assert.ok(help.stdout.includes(limitsNotice));

  const member = { member_id: keys.dev1.member_id, public_key: keys.dev1.pk, role: 'device', name: 'Phone' };
  const completed = await runCli(['--home', home, 'pair', '--v1', '--wait', '--no-qr', '--json'], {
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
  assert.match(completed.stderr, /^Legacy v1\/v2 pairing formats are deprecated\./);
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
      const result = await runCli(['--home', tmp.home, 'pair', '--v2', ...(flagScheme ? ['--url-scheme', flagScheme] : []), ...(json ? ['--json'] : [])], { env, fetch: forward });
      assert.equal(result.code, 0, result.stderr);
      const pairing = readPairingFile(tmp.home), uri = pairing.uri;
      assert.ok(uri.startsWith(prefix), 'wrong pairing transport');
      const parsed = parsePairUri(uri, { allowInsecureRelay: true }); assert.equal(parsed.ok, true);
      assert.equal(parsed.value.relayBase, origin);
      if (json) assert.ok(JSON.parse(result.stdout).uri === uri, 'JSON differs from persisted link');
      else assertOwnerBlock(result.stdout, uri, pairCode(pairing.pair_secret), pairing.expires_at);
      assert.equal(fs.readFileSync(path, 'utf8'), before);
      for (const credential of [uri, parsed.value.pairingToken, parsed.value.pairSecret]) assert.ok(!result.stderr.includes(credential), 'credential leaked into logs');
      const status = await runCli(['--home', tmp.home, 'status', '--json']);
      assert.equal(status.code, 0);
      for (const credential of [uri, parsed.value.pairingToken, parsed.value.pairSecret]) assert.ok(!(status.stdout + status.stderr).includes(credential), 'credential leaked into status');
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
    const result = await runCli(['--home', tmp.home, 'pair', '--v2', '--json', ...(flagRelay ? ['--relay', flagRelay] : [])], {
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
