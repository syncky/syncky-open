import assert from 'node:assert/strict';
import { test } from 'node:test';
import { invalidCardField, unknownCardFields } from '../../src/card-fields.js';
import { errorDetail } from '../../src/config.js';
import { cipherEntries, updateHomeState } from '../../src/home-state.js';
import { createGenericSender, validateSendInput } from '../../src/send.js';
import { loadJson } from '../../src/protocol-files.js';
import { keys, now, self, setup } from '../support/thin-transport.js';

const base = { schema: 1, id: 'plant', revision: 1, generated_at: '2026-12-28T06:00:00Z', title: 'Plant', summary: 'Ready' };
const value = { t: 'value', value: '21', unit: '°C' };
const input = card => ({ type: 'commands', innerText: JSON.stringify({ v: 1, type: 'commands',
  commands: [{ command_id: 'card-1', version: 1, op: 'action', type: 'card', card }] }) });
const paths = card => unknownCardFields(card).map(line => line.slice(0, line.indexOf(':')));

test('a card with a misspelt field is queued as written and the warning names its place', async t => {
  const { home, transport } = setup(t);
  updateHomeState(home, state => { Object.assign(state.members[keys.dev1.member_id], { actions: ['card'], actions_seq: 0 }); });
  const send = createGenericSender({ home, transport, self, now });
  const card = { ...base, expanded: [{ t: 'row', items: [value, { ...value, lable: 'Room' }] }] };
  const receipt = await send({ ...input(card), to: keys.dev1.member_id });
  assert.equal(receipt.state, 'pending');
  assert.equal(cipherEntries(home, 'outbox').length, 1);
  assert.equal(receipt.warnings.length, 1);
  assert.match(receipt.warnings[0], /^expanded\[0\]\.items\[1\]\.lable: /);
  assert.deepEqual(validateSendInput(input(card)), { valid: true, warnings: receipt.warnings });
});

test('unknown fields are found at every level of a card', () => {
  assert.deepEqual(paths({ ...base, subtitle: 'x', symbol: { name: 'leaf', colour: 'green' },
    compact: [{ t: 'chart', style: 'bar', series: [{ values: [1, 2], colour: 'teal' }], legend: true }],
    expanded: [{ t: 'frames', frames: [{ at: '2026-12-28T06:00:00Z', blocks: [{ t: 'text', text: 'A', size: 3 }] }] }],
    detail: [{ t: 'pages', pages: [{ name: 'One', blocks: [value] }, { blocks: [{ t: 'video', id: 'cam', source: { kind: 'hls', url: 'https://example.com/a.m3u8', auto: true } }] }] }],
    links: [{ label: 'Open', url: 'https://example.com', icon: 'star' }],
  }), ['subtitle', 'symbol.colour', 'compact[0].series[0].colour', 'compact[0].legend', 'expanded[0].frames[0].blocks[0].size',
    'detail[0].pages[0].name', 'detail[0].pages[1].blocks[0].source.auto', 'links[0].icon']);
});

test('blocks of a kind this agent does not know bring no field warnings', () => {
  assert.deepEqual(unknownCardFields({ ...base, expanded: [{ t: 'hologram', depth: 3, fallback: 'Flat' }] }), []);
});

test('the published card examples bring no warnings, except the ones with an unknown field', () => {
  const accepted = loadJson('test-vectors/card-format.json').cases.filter(({ outcome }) => outcome === 'accepted');
  const unknown = { document_unknown_field_ignored: ['documents[0].future'], vars_unknown_field_ignored: ['expanded[0].future'],
    call_unknown_field_ignored: ['expanded[0].future'] };
  assert.ok(accepted.length > 0);
  for (const { name, card } of accepted) {
    assert.deepEqual(unknownCardFields(card).map(warning => warning.split(':')[0]), unknown[name] ?? [], name);
  }
});

for (const [name, card, field] of [
  ['a missing value', { ...base, expanded: [value, { t: 'value', unit: 'kg' }] }, 'expanded[1].value'],
  ['a number for text', { ...base, expanded: [{ t: 'row', items: [value, { ...value, value: 21 }] }] }, 'expanded[0].items[1].value'],
  ['an unknown trend', { ...base, compact: [{ ...value, trend: 'sideways' }] }, 'compact[0].trend'],
  ['a missing title', { ...base, title: undefined, compact: [value] }, 'title'],
  ['a chart without series', { ...base, detail: [{ t: 'chart', style: 'line' }] }, 'detail[0].series'],
  ['a table row that is too short', { ...base, detail: [value, { t: 'table', columns: ['A', 'B', 'C'], rows: [['1', '2']] }] }, 'detail[1]'],
  ['a block without its kind', { ...base, compact: [{ text: 'Hi' }] }, 'compact[0].t'],
  ['a button with a bad id', { ...base, detail: [{ t: 'button', id: 'Open door', label: 'Open' }] }, 'detail[0].id'],
  ['a stale time that is too short', { ...base, stale_after: 'PT0M', compact: [value] }, 'stale_after'],
]) test(`the refusal of a card names the field: ${name}`, () => {
  assert.throws(() => validateSendInput(input(card)), error => {
    assert.equal(error.code, 'schema_invalid');
    assert.deepEqual(errorDetail(error), { detail: 'card_invalid', field });
    return true;
  });
});

test('the named field never repeats text of the card', () => {
  const field = invalidCardField({ ...base, expanded: [{ t: 'value', value: 5, 'PRIVATE note': 'PRIVATE' }] });
  assert.equal(field, 'expanded[0].value');
});
