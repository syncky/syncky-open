import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runHomeAction } from '../../src/home-action-results.js';
import { cardCheck, cardProblem, CARD_PAGES_FALLBACK } from '../../src/home-cards.js';
import { CARD_TILE_PAGES } from '../../src/home-limits.generated.js';
import { readHomeState } from '../../src/home-state.js';
import { loadVectors } from '../../src/protocol-files.js';
import { validateSendInput } from '../../src/send.js';
import { createThinInbound } from '../../src/thin-inbound.js';
import { delivery, keys, now, self, setup } from '../support/thin-transport.js';

const base = { schema: 1, id: 'plan', revision: 1, generated_at: '2026-12-18T20:40:00Z', title: 'Plan', summary: 'Three pages' };
const text = value => ({ t: 'text', text: value });
const pages = (...blocks) => ({ t: 'pages', fallback: 'Read chapter 3 today', pages: blocks.map(block => ({ blocks: [block] })) });
const card = (...blocks) => ({ ...base, expanded: blocks });

test('a card with pages passes the local check and one the phone would refuse does not', () => {
  const row = { t: 'row', items: [text('A'), text('B')] };
  assert.equal(cardProblem(card(pages(text('Today'), row, { t: 'table', columns: ['Day', 'Pages'], rows: [['Mon', 12]] }))), undefined);
  assert.equal(cardProblem(card(pages(text('A')))), 'card_invalid');
  assert.equal(cardProblem(card(pages(pages(text('A'), text('B')), text('C')))), 'card_invalid');
  assert.equal(cardProblem(card({ t: 'row', items: [pages(text('A'), text('B')), text('C')] })), 'card_invalid');
  assert.equal(cardProblem(card({ t: 'pages', pages: [{ blocks: [] }, { blocks: [text('B')] }] })), 'card_invalid');
});

test('a fallback the phone would refuse is stopped before sending', () => {
  const withFallback = fallback => card({ ...pages(text('A'), text('B')), fallback });
  assert.equal(cardProblem(withFallback('Chapter 3\nPage 40')), undefined);
  for (const refused of ['Chapter\t3', 'Chapter\u0085', '\ud83d', null, 3]) assert.equal(cardProblem(withFallback(refused)), 'card_invalid');
});

test('a link the phone drops on a page is reported before sending', () => {
  const list = { t: 'list', items: [{ text: 'Chapter 3', url: 'http://example.org/3' }] };
  assert.equal(cardCheck(card(pages(list, text('B')))).warnings.length, 1);
});

test('a control on a page follows the rule of the whole card, and pages that the phone leaves out do not count', () => {
  const button = (id, more) => ({ t: 'button', id, label: id, ...more }), slow = button('a', { wait_s: 60 }), many = { t: 'pages', pages: [{ blocks: [button('a'), button('a')] }, { blocks: [text('B')] }] };
  const limits = { card_pages: { max: 2 }, card_limits: { card_bytes: 200000, map_places: 8, trims: true, without_quick_connection: [] } };
  const problem = (...blocks) => cardProblem(card(...blocks), { phone: limits });
  for (const refused of [[pages(button('a'), slow)], [many], [pages(button('a'), text('B')), button('a')]]) assert.equal(problem(...refused), 'card_invalid');
  for (const taken of [[pages(button('a'), button('a'))], [pages(button('a'), text('B'), slow)], [pages(button('a'), text('B')), pages(slow, text('B'))]]) assert.equal(problem(...taken), undefined);
});

const cards = { schema: 1, blocks: ['text'], chart_styles: ['line'], links: false, answers: false, large: true };
const card_pages = { max: CARD_TILE_PAGES };

async function phone(t, ...syncs) {
  const { home, transport } = setup(t);
  for (const [index, sync] of syncs.entries()) {
    await createThinInbound({ home, transport, self, now }).receive(await delivery(transport, index + 1, { v: 1, ...sync }));
  }
  return { home, member: readHomeState(home).members[keys.dev1.member_id] };
}

async function send(t, fields, body) {
  const { home } = await phone(t, { type: 'sync', actions: ['card'], cards, ...fields }), commands = [];
  const runtime = { home, send: async input => {
    validateSendInput({ type: input.type, innerText: JSON.stringify(input.inner) });
    commands.push(...input.inner.commands);
    return { state: 'sent', to: [keys.dev1.member_id] };
  } };
  return { result: await runHomeAction(runtime, 'card', { body: { card: body } }, {}, { now }), commands };
}

test('the agent learns that an older phone shows the fallback, and the card still goes out unchanged', async t => {
  const paged = card(pages(text('Today'), text('Week')));
  const old = await send(t, {}, paged);
  assert.deepEqual(old.result.warnings, [CARD_PAGES_FALLBACK]);
  assert.deepEqual(old.commands[0].card, paged);
  assert.equal((await send(t, { card_pages }, paged)).result.warnings, undefined);
  assert.equal((await send(t, {}, card(text('Today')))).result.warnings, undefined);
});

test('the agent is warned when a card has more pages than the phone accepts', async t => {
  const paged = card(pages(text('Today'), text('Week'), text('Month')));
  const over = await send(t, { card_pages: { max: 2 } }, paged);
  assert.equal(over.result.warnings.length, 1);
  assert.notEqual(over.result.warnings[0], CARD_PAGES_FALLBACK);
  assert.equal((await send(t, { card_pages: { max: 3 } }, paged)).result.warnings, undefined);
});

function validCardsForReleasedAgents(cards) {
  const names = (values, supported) => Array.isArray(values) && values.length <= supported.length
    && new Set(values).size === values.length && values.every(value => supported.includes(value));
  return cards !== null && typeof cards === "object" && Object.keys(cards).length === (Object.hasOwn(cards, "large") ? 6 : 5) && cards.schema === 1
    && (cards.large === undefined || typeof cards.large === "boolean")
    && typeof cards.links === "boolean" && typeof cards.answers === "boolean"
    && names(cards.blocks, ["value", "text", "list", "row", "gauge", "progress", "chart", "segments", "table"])
    && names(cards.chart_styles, ["line", "area", "bar", "point"]);
}

test('a released agent keeps the cards of a phone that also shows pages', () => {
  const inner = JSON.parse(loadVectors('inner-messages').cases.find(c => c.name === 'sync_card_pages_capability').json);
  assert.ok(inner.card_pages.max >= 2);
  assert.equal(validCardsForReleasedAgents(inner.cards), true);
});

test('the report of pages follows the cards permission and a broken one costs only pages', async t => {
  const on = { type: 'sync', actions: ['card'], cards, card_pages };
  assert.deepEqual((await phone(t, on)).member.card_pages, card_pages);
  for (const malformed of [{ max: 1 }, { max: 2.5 }, { max: '6' }, { max: 2 ** 31 }, { max: 6, styles: [] }, {}, [6], null]) {
    const broken = (await phone(t, on, { ...on, card_pages: malformed })).member;
    assert.equal(broken.card_pages, undefined);
    assert.deepEqual(broken.cards, cards);
  }
  for (const end of [{ ...on, actions: [] }, { type: 'unpair', reason: 'user' }]) {
    const { member } = await phone(t, on, end);
    assert.equal(member.card_pages, undefined);
    assert.equal(member.cards, undefined);
  }
});
