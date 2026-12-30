import assert from 'node:assert/strict';
import { test } from 'node:test';
import { errorDetail } from '../../src/config.js';
import { b64uDecode } from '../../src/encoding.js';
import { LEGACY_CARD_BYTES, LEGACY_CARD_PAGES, LEGACY_MAP_PLACES, liveCardProblem } from '../../src/home-cards.js';
import { CARD_TILE_MAP_ALT, CARD_TILE_MAP_LABEL, CARD_TILE_MAP_PLACES, CARD_TILE_MAP_ROUTE_POINTS, CARD_TILE_PAGES, CARD_TRIMS, CARD_WITHOUT_QUICK_CONNECTION, MAX_CARD_BYTES } from '../../src/home-limits.generated.js';
import { cipherEntries, createHomeState, readHomeState, updateHomeState } from '../../src/home-state.js';
import { localStatus, validateSend } from '../../src/runtime.js';
import { createGenericSender, validateSendInput } from '../../src/send.js';
import { createThinInbound } from '../../src/thin-inbound.js';
import { createThinTransport } from '../../src/thin-transport.js';
import { fixture } from '../support/thin-home.js';
import { delivery, identity, keys, now, self, setup, table, tablePath } from '../support/thin-transport.js';

const report = { card_bytes: MAX_CARD_BYTES, map_places: CARD_TILE_MAP_PLACES, trims: CARD_TRIMS,
  without_quick_connection: CARD_WITHOUT_QUICK_CONNECTION };
const sync = { v: 1, type: 'sync', actions: ['card'], card_pages: { max: CARD_TILE_PAGES } };

function cardMessage(bytes) {
  const card = { schema: 1, id: 'a'.repeat(40), revision: Number.MAX_SAFE_INTEGER,
    generated_at: now().toISOString().replace('.000Z', 'Z'), title: 'Daily', summary: '', compact: [{ t: 'text', text: 'Ready' }] };
  card.summary = 'x'.repeat(bytes - Buffer.byteLength(JSON.stringify(card)));
  return { v: 1, type: 'commands', commands: [{ command_id: 'c'.repeat(64), version: 1, op: 'action', type: 'card', card }] };
}

const input = (inner, to) => ({ type: 'commands', innerText: JSON.stringify(inner), to });

test('the largest card fits the full encrypted envelope with maximum-length IDs and one more byte is refused', async t => {
  const home = fixture(t), transport = createThinTransport({ tablePath });
  const from = 'm_agent_999999', to = 'm_dev_999999';
  createHomeState(home, { ...identity, member_id: from });
  updateHomeState(home, state => { state.members[to] = { member_id: to, public_key: keys.dev1.pk, role: 'device', state: 'confirmed',
    actions: ['card'], actions_seq: 1, card_limits: { ...report, card_bytes: MAX_CARD_BYTES + 1 } }; });
  const send = createGenericSender({ home, transport, self: { ...self, memberId: from }, now });
  await assert.rejects(send(input(cardMessage(MAX_CARD_BYTES + 1), to)),
    { code: 'schema_invalid', detail: 'too_large', card_bytes: MAX_CARD_BYTES });
  assert.equal(cipherEntries(home, 'outbox').length, 0);

  const inner = cardMessage(MAX_CARD_BYTES);
  assert.equal(Buffer.byteLength(JSON.stringify(inner.commands[0].card)), MAX_CARD_BYTES);
  const receipt = await send(input(inner, to));
  const [entry] = cipherEntries(home, 'outbox');
  assert.equal(entry.msg_id, receipt.msg_id);
  assert.ok(Buffer.byteLength(entry.body) <= table().limits.max_envelope_bytes);
  const envelope = JSON.parse(entry.body);
  assert.equal(envelope.from, from);
  assert.equal(envelope.feature, 'card');
  assert.deepEqual(envelope.recipients.map(r => r.member_id), [to]);
  const opened = await transport.receive({ envelope, hubId: identity.hub_id,
    self: { memberId: to, privateKey: b64uDecode(keys.dev1.sk) }, senderKeyOf: () => b64uDecode(keys.agent.pk) });
  assert.deepEqual(opened.inner, inner);
  await assert.rejects(send(input({ ...inner, extra: 'x'.repeat(16_384) }, to)),
    { code: 'invalid_input' });
  assert.equal(cipherEntries(home, 'outbox').length, 1);
});

test('a phone without a valid limits report only gets cards within the legacy limit, and unpair clears the report', async t => {
  const { home, transport } = setup(t), to = keys.dev1.member_id;
  const inbound = createThinInbound({ home, transport, self, now });
  const receive = async (seq, inner) => inbound.receive(await delivery(transport, seq, inner));
  const send = createGenericSender({ home, transport, self, now });
  const request = input(cardMessage(LEGACY_CARD_BYTES + 1), to);
  const stored = () => readHomeState(home).members[to];
  const shown = () => localStatus(home, { status: () => ({}) }, now().getTime()).members.find(member => member.member_id === to);
  const refuse = () => assert.rejects(send(request), { code: 'schema_invalid', detail: 'too_large', card_bytes: LEGACY_CARD_BYTES });

  assert.equal(validateSendInput(request).valid, true);
  await receive(1, sync);
  await assert.rejects(validateSend(home, request), { code: 'schema_invalid', detail: 'too_large', card_bytes: LEGACY_CARD_BYTES });
  await refuse();
  assert.equal(cipherEntries(home, 'outbox').length, 0);

  const future = { ...report, trims: true, without_quick_connection: ['image', 'future_block'] };
  await receive(2, { ...sync, card_limits: future });
  assert.deepEqual(stored().card_limits, future);
  assert.deepEqual(shown().card_limits, future);
  assert.equal((await validateSend(home, request)).valid, true);
  const receipt = await send(request);
  assert.equal(cipherEntries(home, 'outbox').find(entry => entry.msg_id === receipt.msg_id).state, 'pending');

  await receive(3, { ...sync, card_limits: { ...report, without_quick_connection: ['image', 'image'] } });
  assert.equal(stored().card_limits, undefined);
  assert.deepEqual(stored().card_pages, sync.card_pages);
  await refuse();
  assert.equal(cipherEntries(home, 'outbox').length, 1);

  await receive(4, { ...sync, card_limits: report });
  await receive(5, { v: 1, type: 'unpair', reason: 'user' });
  assert.equal(stored().card_limits, undefined);
  assert.equal(shown().card_limits, undefined);
});

const text = { t: 'text', text: 'Ready' };
const map = { t: 'map', places: [{ lat: 0, lon: 0 }], alt: 'Stops' };
const picture = { t: 'image', w: 1, h: 1, mime: 'image/png', data: 'iVBORw0KGgoAAAAAAAAAAA==' };
const button = { t: 'button', id: 'open', label: 'Open' };
const video = { t: 'video', id: 'open', source: { kind: 'webrtc' } };
const pages = count => ({ t: 'pages', pages: Array.from({ length: count }, () => ({ blocks: [text] })) });
const frames = count => ({ t: 'frames', frames: Array.from({ length: count }, (_, index) => ({
  at: new Date(now().getTime() + index * 5_000).toISOString(), blocks: [text],
})) });
const modern = { actions: ['card'], card_limits: report, card_pages: sync.card_pages, card_live: { state: 'on', video: ['hls'] } };
const legacy = [{}, { ...modern, card_limits: { ...report, trims: false } }];

for (const [name, limit, lowerLimit, lowerReport, block] of [
  ['map places', CARD_TILE_MAP_PLACES, LEGACY_MAP_PLACES, { card_limits: { ...report, map_places: LEGACY_MAP_PLACES } },
    count => ({ ...map, places: Array(count + 1).fill(map.places[0]) })],
  ['pages', CARD_TILE_PAGES, LEGACY_CARD_PAGES, { card_limits: report, card_pages: { max: LEGACY_CARD_PAGES } }, count => {
    const pager = pages(count + 1);
    pager.pages.at(-1).blocks = [video];
    return pager;
  }],
]) test(`the phone's reported ${name} limit produces a warning and the original card is sent`, async t => {
  const { home, transport } = setup(t), to = keys.dev1.member_id;
  const inbound = createThinInbound({ home, transport, self, now });
  const receive = (seq, fields) => delivery(transport, seq, { ...sync, ...fields }).then(packet => inbound.receive(packet));
  const send = createGenericSender({ home, transport, self, now });
  const inner = cardMessage(1024), card = inner.commands[0].card;
  card.revision = 1;
  card.compact = [block(limit)];
  const request = input(inner, to);
  assert.equal(validateSendInput(request).warnings.length, 1);
  await receive(1, {});
  await assert.rejects(validateSend(home, { ...request, to: undefined }), { code: 'schema_invalid', detail: 'card_invalid' });
  await assert.rejects(send(request), { code: 'schema_invalid', detail: 'card_invalid' });
  await receive(2, { card_limits: { ...report, trims: false } });
  await assert.rejects(send(request), { code: 'schema_invalid', detail: 'card_invalid' });
  assert.equal(cipherEntries(home, 'outbox').length, 0);

  await receive(3, { card_limits: report });
  const checked = await validateSend(home, { ...request, to: undefined });
  assert.equal(checked.warnings.length, 1);
  assert.deepEqual((await send(request)).warnings, checked.warnings);
  const [entry] = cipherEntries(home, 'outbox');
  const opened = await transport.receive({ envelope: JSON.parse(entry.body), hubId: identity.hub_id,
    self: { memberId: to, privateKey: b64uDecode(keys.dev1.sk) }, senderKeyOf: () => b64uDecode(keys.agent.pk) });
  assert.deepEqual(opened.inner, inner);

  card.compact = [block(lowerLimit)];
  inner.commands[0].command_id = 'smaller';
  card.revision++;
  const smaller = input(inner, to);
  assert.equal(validateSendInput(smaller).warnings, undefined);
  await receive(4, lowerReport);
  assert.equal((await validateSend(home, smaller)).warnings.length, 1);
  assert.equal((await send(smaller)).warnings.length, 1);
});

const columns = ['a', 'b', 'c', 'd', 'e'];
for (const [name, detail] of Object.entries({
  'too many route points': [{ ...map, route: Array(CARD_TILE_MAP_ROUTE_POINTS + 1).fill([0, 0]) }],
  'long map alt': [{ ...map, alt: 'a'.repeat(CARD_TILE_MAP_ALT + 1) }],
  'long place label': [{ ...map, places: [{ ...map.places[0], label: 'a'.repeat(CARD_TILE_MAP_LABEL + 1) }] }],
  'missing map alt': [{ ...map, alt: undefined }],
  'missing image alt': [picture],
  'long image alt': [{ ...picture, alt: 'a'.repeat(201) }],
  'long image caption': [{ ...picture, alt: 'A', caption: 'a'.repeat(81) }],
  'long button label': [{ ...button, label: 'a'.repeat(41) }],
  'long toggle label': [{ t: 'toggle', id: 'lamp', on: true, label: 'a'.repeat(61) }],
  'long timer label': [{ t: 'timer', end: now().toISOString(), label: 'a'.repeat(41) }],
  'long video label': [{ t: 'video', id: 'cam', source: { kind: 'hls', url: 'https://example.org/live.m3u8' }, label: 'a'.repeat(41) }],
  'too many symbol tints': [{ t: 'list', items: [{ text: 'Star', symbol: { name: 'star', tints: ['amber', 'blue'] } }] }],
  'a second pages block': [pages(2), { t: 'pages', pages: [{ blocks: [video] }, { blocks: [text] }] }],
  'too many table columns': [{ t: 'table', columns, rows: [columns] }],
  'too many blocks in a frame': [{ t: 'frames', frames: [{ at: now().toISOString(), blocks: [button, ...Array(11).fill(text), video] }] }],
})) test(`a trimming phone accepts ${name} with one warning, a legacy phone refuses`, () => {
  const inner = cardMessage(1024), command = inner.commands[0];
  delete command.card.compact;
  command.card.detail = detail;
  const request = input(inner);
  assert.equal(validateSendInput({ ...request, phone: modern }).warnings.length, 1);
  assert.equal(liveCardProblem(modern, command), undefined);
  for (const phone of legacy) {
    assert.throws(() => validateSendInput({ ...request, phone }), { code: 'schema_invalid', detail: 'card_invalid' });
  }
});

test('a schedule with too many frames is refused, because a cut would leave an old state on the screen', () => {
  const inner = cardMessage(1024);
  inner.commands[0].card.compact = [frames(48)];
  assert.equal(validateSendInput({ ...input(inner), phone: modern }).warnings, undefined);
  inner.commands[0].card.compact = [frames(49)];
  assert.throws(() => validateSendInput({ ...input(inner), phone: modern }), error => {
    assert.deepEqual(errorDetail(error), { detail: 'card_invalid', max_frames: 48 });
    return true;
  });
});

test('at most eight warning lines are returned for a trimming phone', () => {
  const inner = cardMessage(1024);
  inner.commands[0].card.compact = Array.from({ length: 10 }, () => ({ ...map, alt: undefined }));
  assert.equal(validateSendInput({ ...input(inner), phone: modern }).warnings.length, 8);
});
