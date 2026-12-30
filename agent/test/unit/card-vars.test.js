import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { b64uDecode } from '../../src/encoding.js';
import { cardCheck } from '../../src/home-cards.js';
import { readHomeState, updateHomeState } from '../../src/home-state.js';
import { commandReceiveHome } from '../support/command-phone.js';
import { openEnvelope } from '../support/envelope.js';
import { tempDir } from '../support/helpers.js';
import { identity, keys } from '../support/thin-transport.js';

const capability = { actions: ['card', 'notification', 'question'], actions_seq: 1, card_live: { state: 'on' }, card_vars: { row_buttons: 4 } };
const older = { ...capability, card_vars: undefined };
const home = JSON.parse(readFileSync(new URL('../fixtures/smarthome-card.json', import.meta.url)));
const [value] = home.compact;
const button = (id, more) => ({ t: 'button', id, label: id, ...more });
const set = (values, more) => ({ t: 'set', label: 'Go', set: values, ...more });
const when = (is, then, otherwise) => ({ t: 'if', var: typeof is === 'boolean' ? 'rooms' : 'screen', is, then, ...(otherwise && { else: otherwise }) });
const row = (...items) => ({ t: 'row', items });
const { expanded: _, large: __, ...frame } = home;
const card = (...expanded) => ({ ...frame, expanded });
const problem = (...blocks) => cardCheck(card(...blocks)).problem;

function fixture(t, reported = capability) {
  const phone = commandReceiveHome(t), { dir: folder, cleanup } = tempDir();
  t.after(cleanup);
  updateHomeState(phone.home, state => Object.assign(state.members[keys.dev1.member_id], structuredClone(reported)));
  const open = async envelope => JSON.parse(Buffer.from((await openEnvelope({ envelope, hubId: identity.hub_id,
    self: { memberId: keys.dev1.member_id, privateKey: b64uDecode(keys.dev1.sk) }, senderKeyOf: () => b64uDecode(keys.agent.pk) }))).toString()).commands[0];
  const file = body => { const path = join(folder, 'card.json'); writeFileSync(path, JSON.stringify(body)); return path; };
  return { ...phone, file, set: body => phone.run(['card', 'set', '--json', file(body)]), sent: () => Promise.all(phone.posts.map(open)) };
}

test('the report of a phone that knows variables is kept with fields of a later version and goes with the cards', async t => {
  const phone = fixture(t, {}), report = { row_buttons: 5, later: true };
  const member = () => readHomeState(phone.home).members[keys.dev1.member_id];
  await phone.deliverInner(5, { v: 1, type: 'sync', samples: [], more: false, actions: ['card'], card_vars: report });
  await phone.receive();
  assert.deepEqual(member().card_vars, report);
  const { stdout } = await phone.run(['status', '--json']);
  assert.deepEqual(JSON.parse(stdout).members.find(({ member_id }) => member_id === keys.dev1.member_id).card_vars, report);
  phone.advance(360000);
  await phone.deliverInner(6, { v: 1, type: 'sync', samples: [], more: false, actions: [], card_vars: report });
  await phone.receive();
  assert.equal(member().card_vars, undefined);
});

test('a card reaches the phone with its variables and blocks as written', async t => {
  const phone = fixture(t), body = { ...home, vars_reset: true };
  assert.equal((await phone.set(body)).code, 0);
  assert.deepEqual((await phone.sent())[0].card, body);
  assert.deepEqual(cardCheck(body).warnings, []);
});

test('a card without variables gives no new output', async t => {
  const { vars, ...plain } = card(value), phone = fixture(t, older);
  const { code, stderr } = await phone.set(plain);
  assert.equal(code, 0);
  assert.equal(stderr, '');
});

test('an if stands in an if, on a page and in a row', () => {
  const nested = when('main', [when(true, [value], [when('light', [value])])]);
  const page = { t: 'pages', pages: [{ blocks: [nested] }, { blocks: [value] }] };
  assert.equal(problem(nested, page, row(value, when(true, [button('a'), set({ rooms: false })], [])), set({ screen: 'light', rooms: true })), undefined);
});

test('a card that the phone would drop for its depth is refused, however deep', async t => {
  const nest = depth => { let block = value; for (let i = 0; i < depth; i += 1) block = when('main', [block]); return card(block); };
  assert.equal(cardCheck(nest(14)).problem, undefined);
  for (const depth of [15, 100000]) assert.equal(cardCheck(nest(depth)).problem, 'card_invalid');
  const phone = fixture(t), path = phone.file(value);
  writeFileSync(path, JSON.stringify(card('BLOCK')).replace('"BLOCK"', () => `${'{"t":"if","var":"screen","is":"main","then":['.repeat(5000)}${']}'.repeat(5000)}`));
  for (const command of [['card', 'set', '--json'], ['ask', 'Which one?', '--option', 'Bar', '--card']]) {
    const { code, stderr } = await phone.run([...command, path]);
    assert.notEqual(code, 0);
    assert.ok(stderr.includes('card_invalid'));
  }
  assert.equal(phone.posts.length, 0);
});

test('the command refuses what the phone refuses and names the place', async t => {
  const phone = fixture(t), at = '2027-01-03T12:00:00Z', pages = { t: 'pages', pages: [{ blocks: [value] }, { blocks: [value] }] };
  const wrong = [
    [{ ...home, vars: ['screen'] }, 'vars'], [{ ...home, vars: { Screen: true } }, 'vars'], [{ ...home, vars: { screen: 7 } }, 'vars'],
    [{ ...home, vars: { screen: 'Main page' } }, 'vars'], [{ ...home, vars_reset: 'yes' }, 'vars_reset'],
    ...[{ t: 'if', var: 'other', is: 'main', then: [] }, { t: 'if', var: 'screen', then: [] }, { t: 'if', var: 'screen', is: 'main' },
      { ...when('main', []), is: true }, { ...when('main', []), else: value }, set({}), set({ other: 'main' }), set({ screen: true }), set({ screen: 'Main page' }),
      { t: 'set', set: { screen: 'main' } }, button('a', { set: {} }), button('a', { set: { rooms: 'on' } })].map(block => [card(value, block), 'expanded[1]']),
    [card(when('main', [value, pages])), 'expanded[0].then[1]'], [card(when('main', [], [set({ other: true })])), 'expanded[0].else[0]'],
    [card(when('main', [{ t: 'frames', frames: [{ at, blocks: [value] }] }])), 'expanded[0].then[0]'],
    [card({ t: 'frames', frames: [{ at, blocks: [when('main', [value])] }] }), 'expanded[0].frames[0].blocks[0]'],
    [card(row(value, when('main', [{ t: 'table', columns: ['A', 'B'], rows: [] }]))), 'expanded[0].items[1].then[0]'],
  ];
  for (const [body, field] of wrong) {
    const check = cardCheck(body);
    assert.deepEqual([check.problem, check.field], ['card_invalid', field], JSON.stringify(body.expanded));
  }
  const { code, stderr } = await phone.set(card(value, set({ other: true })));
  assert.notEqual(code, 0);
  assert.ok(stderr.includes('expanded[1]'));
  assert.equal(phone.posts.length, 0);
});

test('one control can stand in several parts, but not twice in one and not beside its if', () => {
  const a = button('a'), slow = button('a', { wait_s: 60 });
  for (const taken of [[when('main', [a], [a])], [when('main', [a]), when(true, [a])], [when('main', [when(true, [a], [a])])],
    [{ t: 'pages', pages: [{ blocks: [when('main', [a])] }, { blocks: [a] }] }], [{ t: 'pages', pages: [{ blocks: [when('main', [a])] }, { blocks: [value] }] }, when(true, [a])]]) assert.equal(problem(...taken), undefined);
  for (const refused of [[when('main', [a, a])], [when('main', [a]), a], [a, row(value, when('main', [a]))], [when('main', [a, when(true, [a])])],
    [{ t: 'pages', pages: [{ blocks: [a] }, { blocks: [value] }] }, when(true, [a])], [when('main', [a], [slow])], [when('main', [a]), when(true, [slow])]]) {
    const check = cardCheck(card(...refused));
    assert.deepEqual([check.problem, check.field], ['card_invalid', `expanded[${refused.length - 1}]`], JSON.stringify(refused));
  }
});

test('a warning names a part that can never show, a set block of the small tile and a fallback', async t => {
  const paths = body => cardCheck(body).warnings.map(line => line.split(':')[0]);
  assert.deepEqual(paths(card(when('light', [value]))), ['expanded[0]']);
  assert.deepEqual(paths(card(when('light', [value]), button('a', { set: { screen: 'light' } }))), []);
  assert.deepEqual(paths({ ...home, compact: [value, set({ screen: 'light' })] }), ['compact[1]']);
  assert.deepEqual(paths(card(value, set({ screen: 'main' }, { fallback: 'Go' }))), ['expanded[1].fallback']);
  const phone = fixture(t), body = card(when('light', [value]));
  assert.equal((await phone.set(body)).code, 0);
  assert.deepEqual((await phone.sent())[0].card, body);
});

test('a phone that knows no variables gets what the first values show, still valid there', async t => {
  const phone = fixture(t, older), at = home.generated_at, a = button('a');
  const body = { ...card(when('main', [value, row(set({ screen: 'light' }), button('a', { set: { screen: 'light' } }))]), when(false, [a, value]), when('light', [button('b')], [when(true, [], [button('c')])]),
    row(value, when('light', [value], [value, value]))), vars_reset: false,
  large: [{ t: 'pages', pages: [{ blocks: [when('main', [value])] }, { blocks: [set({ screen: 'light' })] }] }],
  detail: [row(set({ rooms: true }), set({ rooms: false })), { t: 'frames', frames: [{ at, blocks: [set({ rooms: true }), value] }] }] };
  const { code, stderr } = await phone.set(body);
  assert.equal(code, 0);
  assert.ok(stderr.includes('vars_unsupported'));
  const { vars, vars_reset, ...rest } = body, sent = (await phone.sent())[0].card;
  assert.deepEqual(sent, { ...rest, expanded: [value, a, value, button('c'), row(value, value, value)], large: [value],
    detail: [{ t: 'frames', frames: [{ at, blocks: [value] }] }] });
  assert.equal(cardCheck(sent).problem, undefined);
  assert.notEqual((await phone.set(card(value, set({ other: true })))).code, 0);
  assert.equal(phone.posts.length, 1);
});

test('an older phone gets a control of two parts and of a page once, and stderr names it', async t => {
  const phone = fixture(t, older), a = button('lamp'), b = button('fan');
  const body = card(when('main', [a]), when(false, [a, value]), { t: 'pages', pages: [{ blocks: [when('main', [a, value])] }, { blocks: [b] }, { blocks: [b, value] }] });
  const { code, stderr } = await phone.set(body);
  assert.equal(code, 0);
  assert.ok(stderr.split('\n').some(line => line.includes('vars_unsupported') && line.includes('lamp')));
  assert.ok(!stderr.includes('fan'));
  const sent = (await phone.sent())[0].card;
  assert.deepEqual(sent.expanded, [a, value, { t: 'pages', pages: [{ blocks: [value] }, { blocks: [b] }, { blocks: [b, value] }] }]);
  assert.equal(cardCheck(sent).problem, undefined);
});

test('an older phone keeps a button that otherwise stands only on a page it does not show', async t => {
  const lamp = button('lamp'), pages = (...parts) => ({ t: 'pages', pages: parts.map(blocks => ({ blocks })) });
  const build = { ...older, card_pages: { max: 2 }, card_limits: { card_bytes: 65536, map_places: 10, trims: true, without_quick_connection: [] } };
  for (const hidden of [[pages([value], [value]), pages([when('main', [lamp])], [value])], [pages([value], [value], [when('main', [lamp])])]]) {
    const phone = fixture(t, build);
    const { code, stderr } = await phone.set(card(...hidden, when('main', [lamp])));
    assert.equal(code, 0, stderr);
    assert.ok(!stderr.includes('lamp'));
    assert.deepEqual((await phone.sent())[0].card.expanded.at(-1), lamp);
  }
});

test('the limits of an older phone count only for the blocks it gets', async t => {
  const long = button('long', { label: 'x'.repeat(41) });
  const phone = fixture(t, older);
  assert.equal((await phone.set(card(when('main', [value], [long])))).code, 0);
  assert.deepEqual((await phone.sent())[0].card.expanded, [value]);
  assert.notEqual((await phone.set(card(when('main', [long], [value])))).code, 0);
  assert.equal(phone.posts.length, 1);
});

test('the author of a card hears of its faults also when the phone is older', async t => {
  const { code, stderr } = await fixture(t, older).set(card(value, when('light', [value]), set({ screen: 'main' }, { fallback: 'Go' })));
  assert.equal(code, 0);
  assert.ok(stderr.includes('expanded[1]:'));
  assert.ok(stderr.includes('expanded[2].fallback:'));
});

test('a name that every object has is no variable until the card declares it', () => {
  for (const name of ['constructor', 'toString', '__proto__', 'valueOf']) for (const block of [{ t: 'if', var: name, is: 'main', then: [] },
    { t: 'set', label: 'Go', set: JSON.parse(`{"${name}":"main"}`) }]) assert.equal(problem(block, value), 'card_invalid', name);
  const named = { ...card({ t: 'if', var: 'constructor', is: 'main', then: [value] }), vars: { constructor: 'main' } };
  assert.equal(cardCheck(named).problem, undefined);
});

test('the card of a question loses its variables on a phone that knows none, and says so', async t => {
  const { schema, id, revision, generated_at, ...content } = home;
  for (const [reported, kept] of [[capability, true], [older, false]]) {
    const phone = fixture(t, reported);
    const { code, stderr } = await phone.run(['ask', 'Which one?', '--option', 'Bar', '--card', phone.file(content)]);
    assert.equal(code, 0);
    assert.deepEqual((await phone.sent())[0].card.vars, kept ? home.vars : undefined);
    assert.equal(stderr.includes('vars_unsupported'), !kept);
  }
});

test('pages that only a hidden part opens stay behind on an older phone, and dead page buttons are named', async t => {
  const reported = { ...older, card_documents: { formats: ['html'] } }, list = document => ({ t: 'list', items: [{ text: 'Open', document }] });
  const page = (id, text = '<p>Hi</p>') => ({ id, format: 'html', text });
  const hidden = { ...card(value, when('light', [list('plan'), button('lamp')])), documents: [page('plan', '<syncky-button page="more">Go</syncky-button>'), page('more')] };
  const first = fixture(t, reported), { code, stderr } = await first.set(hidden);
  assert.equal(code, 0);
  assert.equal((await first.sent())[0].card.documents, undefined);
  assert.ok(stderr.includes('plan, more'));
  const second = fixture(t, reported);
  const shown = await second.set({ ...hidden, links: [{ label: 'Open', document: 'more' }], documents: [page('plan'), page('more', '<syncky-button press="lamp">Go</syncky-button>')] });
  assert.equal(shown.code, 0);
  assert.deepEqual((await second.sent())[0].card.documents.map(({ id }) => id), ['more']);
  assert.ok(shown.stderr.includes('lamp'));
});

test('a page of the card can press a button that stands only in a hidden part', async t => {
  const phone = fixture(t, { ...capability, card_documents: { formats: ['html'] } });
  const body = press => ({ ...home, links: [{ label: 'Open', document: 'plan' }],
    documents: [{ id: 'plan', format: 'html', text: `<syncky-button press="${press}">Go</syncky-button>` }] });
  assert.equal((await phone.set(body('vent_low'))).code, 0);
  assert.notEqual((await phone.set(body('vent_none'))).code, 0);
  assert.equal(phone.posts.length, 1);
});

test('a page button cannot press the values of a set block', async t => {
  const phone = fixture(t, { ...capability, card_documents: { formats: ['html'] } });
  const body = { ...card(value, set({ t: 'button', id: 'values' })), vars: { t: 'first', id: 'first' }, links: [{ label: 'Open', document: 'plan' }],
    documents: [{ id: 'plan', format: 'html', text: '<syncky-button press="values">Go</syncky-button>' }] };
  assert.equal(cardCheck(body).problem, undefined);
  assert.notEqual((await phone.set(body)).code, 0);
  assert.equal(phone.posts.length, 0);
});

test('a card with one field twice is refused with its variables', async t => {
  const phone = fixture(t), path = phone.file(home);
  writeFileSync(path, readFileSync(path, 'utf8').replace('{', '{"title":"Home",'));
  assert.notEqual((await phone.run(['card', 'set', '--json', path])).code, 0);
  assert.equal(phone.posts.length, 0);
});

test('only a block counts, not a field that looks like one', async t => {
  const { vars, ...plain } = card({ ...value, metadata: set({ screen: 'light' }) }), phone = fixture(t, older);
  const { code, stderr } = await phone.set(plain);
  assert.equal(code, 0);
  assert.ok(!stderr.includes('vars_unsupported'));
});
