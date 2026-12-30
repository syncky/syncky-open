import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { b64uDecode } from '../../src/encoding.js';
import { cardCheck } from '../../src/home-cards.js';
import { readHomeState, updateHomeState } from '../../src/home-state.js';
import { loadVectors } from '../support/protocol-files.js';
import { commandReceiveHome } from '../support/command-phone.js';
import { openEnvelope } from '../support/envelope.js';
import { tempDir } from '../support/helpers.js';
import { identity, keys } from '../support/thin-transport.js';

const capability = { actions: ['card', 'notification', 'question'], actions_seq: 1, card_live: { state: 'on' }, card_vars: { row_buttons: 4 }, card_call: { timeout_s: 10, allowed: true } };
const { card_call: _, ...older } = capability, { card_vars: __, ...oldest } = older;
const secretPath = 'hooks/a-private-path', query = 'one=private-query', key = `whsec_${'k'.repeat(43)}`;
const value = { t: 'value', value: 'Closed', label: 'Gate' }, button = { t: 'button', id: 'ask', label: 'Ask' };
const call = more => ({ t: 'call', id: 'gate', label: 'Open gate', url: `https://agent.example.com/${secretPath}?${query}`, key, ...more });
const frame = { schema: 1, id: 'gate-card', revision: 1, generated_at: '2027-01-03T12:00:00Z', title: 'Gate', summary: 'Closed', compact: [value] };
const card = (...expanded) => ({ ...frame, expanded });
const ifOpen = (then, otherwise) => ({ t: 'if', var: 'open', is: true, then, else: otherwise });
const withVars = (...expanded) => ({ ...card(...expanded), vars: { open: false } });

function fixture(t, reported = capability) {
  const phone = commandReceiveHome(t), { dir: folder, cleanup } = tempDir();
  t.after(cleanup);
  updateHomeState(phone.home, state => Object.assign(state.members[keys.dev1.member_id], structuredClone(reported)));
  const open = async envelope => JSON.parse(Buffer.from((await openEnvelope({ envelope, hubId: identity.hub_id,
    self: { memberId: keys.dev1.member_id, privateKey: b64uDecode(keys.dev1.sk) }, senderKeyOf: () => b64uDecode(keys.agent.pk) }))).toString()).commands[0];
  const file = body => { const path = join(folder, 'card.json'); writeFileSync(path, JSON.stringify(body)); return path; };
  return { ...phone, file, set: body => phone.run(['card', 'set', '--json', file(body)]), sent: () => Promise.all(phone.posts.map(open)) };
}

test('the report of a phone that calls servers is kept and goes with the cards', async t => {
  const phone = fixture(t, {}), report = { timeout_s: 10, allowed: false, later: true };
  const member = () => readHomeState(phone.home).members[keys.dev1.member_id];
  await phone.deliverInner(5, { v: 1, type: 'sync', samples: [], more: false, actions: ['card'], card_call: report });
  await phone.receive();
  const { stdout } = await phone.run(['status', '--json']);
  assert.deepEqual(JSON.parse(stdout).members.find(({ member_id }) => member_id === keys.dev1.member_id).card_call, report);
  phone.advance(360000);
  await phone.deliverInner(6, { v: 1, type: 'sync', samples: [], more: false, actions: [], card_call: report });
  await phone.receive();
  assert.equal(member().card_call, undefined);
});

test('a card reaches the phone with its call as written', async t => {
  const phone = fixture(t), body = withVars({ t: 'row', items: [value, call()] }, ifOpen([call({ id: 'close', key: undefined, set: { open: false } })], [call({ id: 'open', set: { open: true } })]));
  const { code, stderr } = await phone.set(body);
  assert.equal(code, 0);
  assert.ok(!stderr.includes('call_unsupported'));
  assert.deepEqual((await phone.sent())[0].card, JSON.parse(JSON.stringify(body)));
});

test('the agent takes and refuses the same call addresses as the phone', () => {
  const at = (url, own_hosts) => cardCheck(card(value, call({ url })), { own_hosts }).problem;
  for (const { url, own_hosts, accepted } of loadVectors('card-links').calls) assert.equal(at(url, own_hosts), accepted ? undefined : 'card_invalid', url);
  assert.equal(at(undefined), 'card_invalid');
});

test('the command refuses a wrong call with its place, and prints neither address nor key', async t => {
  const phone = fixture(t);
  for (const [block, field] of [[call({ url: `http://agent.example.com/${secretPath}?${query}` }), 'expanded[1].url'], [call({ key: `${key}k` }), 'expanded[1].key'],
    [call({ id: undefined }), 'expanded[1].id'], [call({ set: { open: true } }), 'expanded[1].set'], [call({ label: '' }), 'expanded[1]']]) {
    assert.equal(cardCheck(card(value, block)).field, field);
    const { code, stdout, stderr } = await phone.set(card(value, block));
    assert.notEqual(code, 0);
    for (const secret of ['a-private-path', 'private-query', key]) assert.ok(!`${stdout}${stderr}`.includes(secret), field);
  }
  assert.equal(cardCheck(card(call(), { ...button, id: 'gate' })).problem, 'card_invalid');
  assert.equal(phone.posts.length, 0);
});

test('address and key of a sent call stand in no output and in no readable file of the agent', async t => {
  const phone = fixture(t), printed = [];
  for (const [command, body] of [[['card', 'set', '--json'], card(value, call())], [['ask', 'Open it?', '--option', 'Yes', '--card'], { title: 'Gate', summary: 'Closed', compact: [value], expanded: [call()] }],
    [['status', '--json']], [['status']]]) {
    const { code, stdout, stderr } = await phone.run(body ? [...command, phone.file(body)] : command);
    assert.equal(code, 0, stderr);
    printed.push(stdout, stderr);
  }
  assert.equal((await phone.sent()).filter(({ card: sent }) => sent?.expanded?.some(({ url }) => url)).length, 2);
  const files = folder => readdirSync(folder).flatMap(name => { const path = join(folder, name), at = statSync(path); return at.isDirectory() ? files(path) : at.isFile() ? [path] : []; });
  for (const secret of ['a-private-path', 'private-query', key]) {
    assert.ok(!printed.join('\n').includes(secret));
    for (const path of files(phone.home)) assert.ok(!readFileSync(path).includes(secret), path);
  }
});

test('a phone that cannot call a server gets the card without the button, and stderr names it', async t => {
  for (const [reported, kept] of [[older, { vars: { open: false }, expanded: [value, ifOpen([], [value])] }], [oldest, { expanded: [value, value] }]]) {
    const phone = fixture(t, reported);
    const { code, stderr } = await phone.set(withVars({ t: 'row', items: [value, call()] }, ifOpen([call({ id: 'close' })], [value])));
    assert.equal(code, 0);
    assert.ok(stderr.split('\n').some(line => line.includes('call_unsupported') && line.includes('gate, close')));
    const sent = (await phone.sent())[0].card;
    assert.deepEqual(sent, { ...frame, ...kept });
    assert.equal(cardCheck(sent).problem, undefined);
  }
  const phone = fixture(t, older);
  assert.notEqual((await phone.set(card(value, call({ url: 'http://agent.example.com' })))).code, 0);
  assert.equal(phone.posts.length, 0);
});

test('the card still goes while calls are not allowed, with a warning', async t => {
  for (const [allowed, warned] of [[false, true], [true, false], [undefined, false]]) {
    const phone = fixture(t, { ...capability, card_call: { timeout_s: 10, ...(allowed !== undefined && { allowed }) } });
    const { code, stdout, stderr } = await phone.set(card(value, call()));
    assert.equal(code, 0);
    assert.equal(`${stdout}${stderr}`.includes('warning: call:'), warned);
    assert.deepEqual((await phone.sent())[0].card, card(value, call()));
  }
});

test('a call that only the small tile holds is named', () => {
  const { warnings } = cardCheck({ ...card(value), compact: [value, call()] });
  assert.deepEqual(warnings.map(line => line.split(':')[0]), ['compact[1]']);
});

test('each fault of a new block is told once, whatever the phone knows', async t => {
  const body = withVars(value, { t: 'set', label: 'Go', set: { open: false }, fallback: 'Go' }, call({ fallback: 'Call' }));
  for (const reported of [capability, older, oldest]) {
    const { code, stdout, stderr } = await fixture(t, reported).set(body);
    assert.equal(code, 0);
    for (const path of ['expanded[1].fallback:', 'expanded[2].fallback:']) assert.equal(`${stdout}${stderr}`.split(path).length, 2, path);
  }
});

test('a page of the card cannot start a call', async t => {
  const phone = fixture(t, { ...capability, card_documents: { formats: ['html'] } });
  const { code } = await phone.set({ ...card(call()), links: [{ label: 'Open', document: 'plan' }], documents: [{ id: 'plan', format: 'html', text: '<syncky-button press="gate">Go</syncky-button>' }] });
  assert.notEqual(code, 0);
  assert.equal(phone.posts.length, 0);
});
