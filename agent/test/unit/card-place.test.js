import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { runHomeAction } from '../../src/home-action-results.js';
import { homeInviteAfterHint } from '../../src/error-guidance.js';
import { cardPlaceOutput, runCardPlace } from '../../src/card-place.js';
import { cardDiagnosticLines } from '../../src/home-cards.js';
import { STATE_FILE, cipherEntries, createCipherFiles, readHomeState, updateHomeState } from '../../src/home-state.js';
import { uuidv7 } from '../../src/ids.js';
import { createInbox } from '../../src/inbox.js';
import { createOutbox } from '../../src/outbox.js';
import { loadVectors } from '../../src/protocol-files.js';
import { completeResponseWaits } from '../../src/response-waits.js';
import { createGenericSender } from '../../src/send.js';
import { commandReceiveHome } from '../support/command-phone.js';
import { keys, now, self, setup } from '../support/thin-transport.js';

const card = { ...loadVectors('card-format').cases.find(c => c.outcome === 'accepted' && c.card).card, id: 'daily' };
const widget = 'card:daily';
const snapshot = { revision: 'A'.repeat(22), tiles: [{ widget, size: 'compact' }], showing: null,
  schedule: { on: false, default: null, rules: [] }, layouts: [{ layout: 'work', name: 'Work', widgets: [] }] };
const success = { decided: 'auto', results: [{}] };
const refusal = reason => ({ failed: { index: 1, reason } });
const input = object => Readable.from([JSON.stringify(object) + '\n']);
const updatedCard = { ...card, revision: card.revision + 1 };
const mcpSet = (card, args = {}) => ({ jsonrpc: '2.0', id: 1, method: 'tools/call',
  params: { name: 'syncky_card_set', arguments: { card, ...args } } });

function reportActions(home, ...actions) {
  updateHomeState(home, state => Object.assign(state.members[keys.dev1.member_id], { actions, actions_seq: 1 }));
}

function phone(t, replies = [], post, acknowledge = true) {
  const { home, transport, pairing } = setup(t);
  const { member_id, pk } = keys.dev1;
  let at = now().getTime(), seq = 0, polls = 0;
  const clock = { now: () => new Date(at), sleep: async ms => { at += ms; } };
  const commands = [], posts = [];
  const queue = createGenericSender({ home, transport, self, now: clock.now });
  const relay = { postMessage: async body => {
    posts.push(JSON.parse(body).feature);
    post?.(posts.length);
    return { seq: posts.length };
  } };
  const outbox = createOutbox({ home, relay, now: clock.now });
  function append(command_id, fields, public_key = pk, relaySeq = ++seq) {
    createInbox(home).append({ seq: relaySeq, from: member_id, public_key, kind: 'data', type: 'home_result',
      received_at: clock.now().toISOString(), inner: { v: 1, type: 'home_result', command_id, version: 1, ...fields } });
  }
  const runtime = {
    home,
    async send({ inner, innerText = JSON.stringify(inner), ...options }) {
      commands.push(...inner.commands);
      const queued = await queue({ ...options, innerText });
      await outbox.flush();
      return outbox.receipts().find(row => row.msg_id === queued.msg_id);
    },
    poller: { async once() {
      if (!polls++) assert.deepEqual(posts, ['card', 'home']);
      let reply = replies.shift();
      const ack = (command, fields) => updateHomeState(home, state => completeResponseWaits(state, member_id, pk,
        { v: 1, type: 'sync', acks: [{ command_id: command.command_id, version: 1, ...fields }] }, at));
      if (polls === 1 && acknowledge) ack(commands[0], { status: 'applied' });
      if (!reply) return;
      const last = commands.at(-1);
      if (reply.status === 'awaiting_user' && replies.length) {
        ack(last, reply);
        reply = replies.shift();
      }
      if (reply.status) return ack(last, reply);
      append(last.command_id, reply);
      ack(last, reply.failed ? { status: 'rejected', reason: 'invalid', detail: reply.revision ? 'conflict' : 'refused' }
        : { status: 'applied' });
    } },
  };
  return { commands, posts, append, clock, relay, home, pairing, runtime,
    set: (flags = {}, value = card) => runCardPlace(runtime, { body: { card: value } }, flags, clock),
    run: flags => runCardPlace(runtime, { body: { card } }, { place: 'after:card:other', wait: '10', ...flags }, clock) };
}

test('card updates on a home written by 1.0.0 never ask the phone to place the card', async t => {
  const { run, home, posts } = commandReceiveHome(t);
  updateHomeState(home, state => Object.assign(state.members[keys.dev1.member_id], { actions: ['card', 'home'], actions_seq: 1, agent_info_version: '1.0.0' }));
  const cli = await run(['card', 'set', '--json', '-'], { stdin: input(card) });
  assert.equal(cli.code, 0);
  assert.equal(cli.stdout.trim().split('\n').length, 1);
  const mcp = await run(['mcp', '--home-actions'], { stdin: input(mcpSet(updatedCard)) });
  assert.equal(JSON.parse(mcp.stdout).result.structuredContent.placement, undefined);
  assert.deepEqual(posts.map(row => row.feature), ['card', 'card']);
});

test('several new cards leave no Home request that could replace another one', async t => {
  const { set, home, commands } = phone(t);
  reportActions(home, 'card', 'home');
  for (const id of ['one', 'two', 'three', 'four', 'five']) await set({}, { ...card, id });
  assert.deepEqual(commands.map(row => row.type), Array(5).fill('card'));
});

test('waiting for a card without a position ends with the card answer alone', async t => {
  const { set, home, clock, runtime, commands } = phone(t);
  reportActions(home, 'card');
  runtime.poller.once = async () => updateHomeState(home, state => completeResponseWaits(state, keys.dev1.member_id, keys.dev1.pk,
    { v: 1, type: 'sync', acks: [{ command_id: commands[0].command_id, version: 1, status: 'applied' }] }, clock.now().getTime()));
  const result = await set({ 'no-place': true, wait: '10' });
  assert.equal(result.state, 'ok');
  assert.equal(result.placement, undefined);
  assert.deepEqual(commands.map(row => row.type), ['card']);
});

const rows = count => ({ t: 'list', items: Array.from({ length: count }, (_, i) => ({ text: `Row ${i + 1}` })) });
const total = { t: 'value', value: '640', label: 'left today' };
const hiddenOn = (...sizes) => sizes.map(surface => ({ path: surface, reason: 'hidden', surface }));

for (const { name, tiles, warnings, large = true, diagnostics = {}, advised = [] } of [
  { name: 'a list cut on medium that large holds', tiles: { expanded: [rows(5)], large: [total, rows(5)] }, warnings: hiddenOn('expanded'), advised: ['expanded'] },
  { name: 'small and medium both cut', tiles: { compact: [rows(5)], expanded: [rows(5)], large: [rows(5)] }, warnings: hiddenOn('compact', 'expanded'), advised: ['compact', 'expanded'] },
  { name: 'more rows of the same list in large', tiles: { expanded: [rows(5)], large: [total, rows(7)] }, warnings: hiddenOn('expanded'), advised: ['expanded'] },
  { name: 'another title on the list in large', tiles: { expanded: [rows(5)], large: [{ ...rows(5), title: 'Rows' }] }, warnings: hiddenOn('expanded') },
  { name: 'the rows of large in another order', tiles: { expanded: [rows(5)], large: [{ ...rows(5), items: rows(5).items.reverse() }] }, warnings: hiddenOn('expanded') },
  { name: 'rows missing from the list in large', tiles: { expanded: [rows(5)], large: [total, rows(4)] }, warnings: hiddenOn('expanded') },
  { name: 'a large list too high for its tile', tiles: { expanded: [rows(5)], large: [total, total, total, rows(5)] }, warnings: hiddenOn('expanded') },
  { name: 'a block of unknown height in large', tiles: { expanded: [rows(5)], large: [{ t: 'gauge', style: 'ring', rings: [{ value: 1, max: 2 }], center: { value: '50' }, alt: 'Half' }, rows(5)] }, warnings: hiddenOn('expanded') },
  { name: 'a block of large dropped by the phone', tiles: { expanded: [rows(5)], large: [rows(5)] }, warnings: hiddenOn('expanded'), diagnostics: { clipped: [{ path: 'large[0]', reason: 'limit' }] } },
  { name: 'a card the phone shows in part', tiles: { expanded: [rows(5)], large: [rows(5)] }, warnings: hiddenOn('expanded'), diagnostics: { partial: true } },
  { name: 'a card with a question', tiles: { expanded: [rows(5)], large: [rows(5)], answers: { question: 'q1', version: 1 } }, warnings: hiddenOn('expanded') },
  { name: 'large cut too', tiles: { expanded: [rows(9)], large: [rows(9)] }, warnings: hiddenOn('expanded', 'large') },
  { name: 'no large list sent', tiles: { expanded: [rows(5)] }, warnings: hiddenOn('expanded') },
  { name: 'a large list without the cut block', tiles: { expanded: [rows(5)], large: [total] }, warnings: hiddenOn('expanded') },
  { name: 'a phone without the large tile', tiles: { expanded: [rows(5)], large: [rows(5)] }, warnings: hiddenOn('expanded'), large: false },
  { name: 'a shortened warning list', tiles: { expanded: [rows(5)], large: [rows(5)] }, warnings: [...hiddenOn('expanded'), { path: 'card', reason: 'count' }] },
  { name: 'nothing cut', tiles: { expanded: [rows(3)], large: [rows(3)] }, warnings: [] },
]) for (const placed of [false, true]) test(`the answer to card set advises large only when that is known: ${name}, placed=${placed}`, async t => {
  const { set, home, clock, runtime, commands } = phone(t);
  reportActions(home, 'card', 'home');
  updateHomeState(home, state => Object.assign(state.members[keys.dev1.member_id], {
    cards: { schema: 1, blocks: ['value', 'list'], chart_styles: ['line'], links: false, answers: false, ...(large && { large: true }) } }));
  runtime.poller.once = async () => updateHomeState(home, state => completeResponseWaits(state, keys.dev1.member_id, keys.dev1.pk,
    { v: 1, type: 'sync', acks: [{ command_id: commands[0].command_id, version: 1, status: 'applied', ...(warnings.length && { card: { warnings, ...diagnostics } }) }] }, clock.now().getTime()));
  const { compact, expanded, large: _, ...base } = card;
  const result = await set({ wait: '10', ...(placed && { place: 'last' }) }, { ...base, ...tiles, detail: [rows(9)] });
  assert.equal(result.outcome?.status, 'applied');
  const advice = (result.warnings ?? []).slice(cardDiagnosticLines({ warnings, clipped: diagnostics.clipped }).length);
  assert.equal(advice.length, advised.length);
  advised.forEach((size, i) => assert.ok(advice[i].includes(size)));
});

test('a Home request left in the outbox by an earlier version still leaves once beside a card update', async t => {
  const { set, home, clock, runtime, relay, posts } = phone(t, [], attempt => {
    if (attempt === 1) throw { status: 503 };
  });
  reportActions(home, 'card', 'home');
  const queued = await runtime.send({ type: 'commands', inner: { v: 1, type: 'commands', commands: [
    { command_id: uuidv7({ now: () => clock.now().getTime() }), version: 1, op: 'action', type: 'home', changes: [{ op: 'add', widget, last: true }] },
  ] } });
  assert.equal(queued.state, 'pending');
  assert.equal((await set({}, updatedCard)).state, 'sent');
  await clock.sleep(queued.next_attempt_at - clock.now().getTime());
  const receiver = createOutbox({ home, relay, now: clock.now });
  await receiver.flush();
  await receiver.flush();
  assert.deepEqual(posts, ['home', 'card', 'home']);
});

test('placement and opt-out are mutually exclusive in CLI and MCP', async t => {
  const { run, posts } = commandReceiveHome(t);
  const cli = await run(['card', 'set', '--json', '-', '--place', 'last', '--no-place'], { stdin: input(card) });
  assert.notEqual(cli.code, 0);
  const mcp = await run(['mcp', '--home-actions'], { stdin: input(mcpSet(card, { place: 'last', no_place: true })) });
  assert.equal(JSON.parse(mcp.stdout).error.code, -32602);
  assert.deepEqual(posts, []);
});

for (const history of [{ binding: 'x', cards: { [widget]: null } }, 'unreadable']) test(`a home with ${typeof history} card placement history loads and loses it on the next write`, t => {
  const { home } = phone(t);
  const path = join(home, STATE_FILE), saved = () => JSON.parse(readFileSync(path, 'utf8'));
  const state = saved();
  state.members[keys.dev1.member_id].card_placements = history;
  writeFileSync(path, JSON.stringify(state));
  assert.equal(readHomeState(home).members[keys.dev1.member_id].card_placements, undefined);
  reportActions(home, 'card', 'home');
  assert.equal(Object.hasOwn(saved().members[keys.dev1.member_id], 'card_placements'), false);
});

test('Home leaves before the first poll and uses only the newest snapshot for the current phone key', async t => {
  const { run, append, commands } = phone(t, [success]);
  append('old', { ...success, home: { ...snapshot, tiles: [] } }, keys.dev1.pk, Number.MAX_SAFE_INTEGER - 10);
  append('current', { ...success, home: snapshot });
  append('other', { ...success, home: { ...snapshot, tiles: [] } }, keys.dev2.pk);
  const result = await run({ size: 'expanded' });
  assert.equal(result.placement.state, 'applied');
  assert.equal(commands[1].if_revision, undefined);
  assert.deepEqual(commands[1].changes, [{ op: 'move', widget, after: 'card:other' }, { op: 'resize', widget, size: 'expanded' }]);
});

async function removedCard(t, replies, outcome = { status: 'applied' }) {
  const p = phone(t, replies);
  p.append('placed', { ...success, home: snapshot });
  await runHomeAction(p.runtime, 'card', { body: { remove: { id: card.id, revision: card.revision } } }, {}, p.clock);
  if (outcome) updateHomeState(p.home, state => completeResponseWaits(state, keys.dev1.member_id, keys.dev1.pk,
    { v: 1, type: 'sync', acks: [{ command_id: p.commands[0].command_id, version: 1, ...outcome }] }, p.clock.now().getTime()));
  p.commands.length = p.posts.length = 0;
  return p;
}
const moved = { op: 'move', widget, first: true }, resized = { op: 'resize', widget, size: 'expanded' };
const added = { op: 'add', widget, first: true, size: 'expanded' };

for (const answered of [true, false]) test(`a card removed and placed again at once is added without waiting, removal answered=${answered}`, async t => {
  const { set, commands } = await removedCard(t, [], answered ? undefined : null);
  await set({ place: 'first', size: 'expanded' }, updatedCard);
  assert.deepEqual(commands[1].changes, [added]);
  await set({ place: 'first', size: 'expanded' }, { ...updatedCard, revision: updatedCard.revision + 1 });
  assert.deepEqual(commands[3].changes, [moved, resized]);
});

test('a card removed, sent again and already put on Home by the phone ends on the wanted place', async t => {
  const { set, commands } = await removedCard(t, [refusal('already_on_home'), success]);
  const result = await set({ place: 'first', size: 'expanded', wait: '10' }, updatedCard);
  assert.equal(result.placement.state, 'applied');
  assert.deepEqual(commands.slice(1).map(row => row.changes), [[added], [moved, resized]]);
});

test('a removed card whose next revision the phone refused is still added', async t => {
  const { set, commands, home, clock } = await removedCard(t, []);
  const answer = (command, fields) => updateHomeState(home, state => completeResponseWaits(state, keys.dev1.member_id, keys.dev1.pk,
    { v: 1, type: 'sync', acks: [{ command_id: command.command_id, version: 1, ...fields }] }, clock.now().getTime()));
  const next = revision => set({ place: 'first', size: 'expanded' }, { ...card, revision });
  await next(card.revision + 1);
  answer(commands[0], { status: 'rejected', reason: 'invalid', detail: 'card_invalid' });
  await next(card.revision + 2);
  assert.deepEqual(commands[3].changes, [added]);
  answer(commands[2], { status: 'applied' });
  await next(card.revision + 3);
  answer(commands[4], { status: 'rejected', reason: 'invalid', detail: 'card_invalid' });
  await next(card.revision + 4);
  assert.deepEqual([commands[5], commands[7]].map(row => row.changes), [[moved, resized], [moved, resized]]);
  assert.equal(readHomeState(home).members[keys.dev1.member_id].removed_cards, undefined);
});

test('a repeated removal that the phone refuses does not bring the old tile back', async t => {
  const { set, commands, home, clock, runtime } = await removedCard(t, []);
  await runHomeAction(runtime, 'card', { body: { remove: { id: card.id, revision: card.revision } } }, {}, clock);
  updateHomeState(home, state => completeResponseWaits(state, keys.dev1.member_id, keys.dev1.pk, { v: 1, type: 'sync',
    acks: [{ command_id: commands[0].command_id, version: 1, status: 'rejected', reason: 'invalid', detail: 'stale_revision' }] }, clock.now().getTime()));
  await set({ place: 'first', size: 'expanded' }, updatedCard);
  assert.deepEqual(commands.at(-1).changes, [added]);
});

test('a removal that the phone refused leaves the card to be moved', async t => {
  const { set, commands } = await removedCard(t, [], { status: 'rejected', reason: 'invalid', detail: 'refused' });
  await set({ place: 'first' }, updatedCard);
  assert.deepEqual(commands[1].changes, [moved]);
});

test('waiting corrects a move and resize of a card that is no longer on Home', async t => {
  const failures = [1, 2].map(index => ({ index, reason: 'not_on_home' }));
  const { set, append, commands } = phone(t, [{ failed: failures[0], failures }, success]);
  append('placed', { ...success, home: snapshot });
  const result = await set({ place: 'first', size: 'expanded', wait: '10' }, updatedCard);
  assert.equal(result.placement.state, 'applied');
  assert.deepEqual(commands.slice(1).map(row => row.changes), [[moved, resized], [added]]);
});

test('a conflict after owner review ends placement even when both acks arrive in one poll', async t => {
  const { run, commands } = phone(t, [{ status: 'awaiting_user' }, { ...refusal('home_changed'), revision: snapshot.revision }]);
  const result = await run();
  assert.equal(result.placement.state, 'conflict');
  assert.equal(commands.length, 2);
});

test('a newer reply without Home leaves the last snapshot usable', async t => {
  const { run, append, commands } = phone(t, [success]);
  append('current', { ...success, home: snapshot });
  append('later', success);
  await run();
  assert.equal(commands[1].changes[0].op, 'move');
});

test('saving a layout absent from a truncated snapshot uses its id and guards the revision', async t => {
  const { run, append, commands } = phone(t, [success]);
  append('current', { ...success, home: { ...snapshot, truncated: true, layouts: [] } });
  await run({ 'save-layout': 'work' });
  assert.equal(commands[1].if_revision, snapshot.revision);
  assert.deepEqual(commands[1].changes[1], { op: 'layout_save', layout: 'work', name: 'work' });
});

for (const terminal of [false, true]) test(`a queued card keeps Home behind its retry across a restart, terminal=${terminal}`, async t => {
  const { run, posts, clock, home, relay } = phone(t, [], attempt => {
    if (attempt === 1) throw { status: 503 };
    if (terminal) throw { status: 403, code: 'feature_off' };
  });
  const result = await run({ wait: undefined });
  assert.deepEqual(posts, ['card']);
  assert.equal(result.placement.state, 'pending');
  await clock.sleep(result.receipt.next_attempt_at - clock.now().getTime());
  const receiver = createOutbox({ home, relay, now: clock.now });
  await receiver.flush();
  assert.deepEqual(posts, terminal ? ['card', 'card'] : ['card', 'card', 'home']);
  assert.equal(receiver.receipts().find(row => row.msg_id === result.placement.receipt.msg_id).state, terminal ? 'failed' : 'sent');
});

for (const withSnapshot of [true, false]) test(`revision refusal rebuilds once with the layout name and revision, included snapshot=${withSnapshot}`, async t => {
  const failed = { ...refusal('home_changed'), revision: snapshot.revision };
  const replies = withSnapshot ? [{ ...failed, home: snapshot }] : [failed, { ...success, home: snapshot }];
  const { run, commands } = phone(t, [...replies, { ...failed, home: snapshot }]);
  const result = await run({ 'save-layout': 'work' });
  assert.deepEqual(commands.slice(1).map(c => c.changes[0].op), withSnapshot ? ['add', 'move'] : ['add', 'status', 'move']);
  assert.equal(commands[1].changes[1].name, 'work');
  assert.equal(commands.at(-1).if_revision, snapshot.revision);
  assert.deepEqual(commands.at(-1).changes[1], { op: 'layout_save', layout: 'work', name: 'Work' });
  assert.notEqual(result.placement.command_id, commands[1].command_id);
  assert.equal(result.placement.command_id, commands.at(-1).command_id);
  const output = cardPlaceOutput(result);
  assert.ok(output.includes(result.placement.command_id));
  assert.ok(!output.includes(commands[1].command_id));
});

test('unknown card after an applied ack retries once and stops on a second refusal', async t => {
  const { run, commands } = phone(t, [refusal('unknown_widget'), refusal('already_on_home')]);
  const result = await run();
  assert.equal(result.placement.result.failed.reason, 'already_on_home');
  assert.equal(commands.length, 3);
  assert.deepEqual(commands[2].changes, commands[1].changes);
});

test('already on Home converts the add to a move and resize', async t => {
  const { run, commands } = phone(t, [refusal('already_on_home'), success]);
  const result = await run({ place: 'first', size: 'compact' });
  assert.equal(result.placement.state, 'applied');
  assert.deepEqual(commands[2].changes, [{ op: 'move', widget, first: true }, { op: 'resize', widget, size: 'compact' }]);
});

test('Arrange Home off leaves the card sent and preserves the invitation', async t => {
  const { run, posts } = phone(t, [], attempt => {
    if (attempt === 2) throw { status: 403, code: 'feature_off', details: { invited: true } };
  });
  const result = await run();
  assert.deepEqual(posts, ['card', 'home']);
  assert.equal(result.state, 'ok');
  assert.equal(result.placement.invited, true);
  assert.equal(result.placement.detail, 'feature_off');
});

for (const large of [true, false]) {
  test(`a large placement ${large ? 'stays large on a phone that shows large cards' : 'becomes expanded with a warning on an older phone'}`, async t => {
    const { run, commands, home } = phone(t, [success]);
    await updateHomeState(home, state => {
      const member = Object.values(state.members).find(row => row.role === 'device');
      member.actions = ['card', 'home'];
      member.actions_seq = 1;
      member.cards = { schema: 1, blocks: ['value', 'text'], chart_styles: ['line'], links: false, answers: false, ...(large && { large: true }) };
    });
    const result = await run({ place: 'last', size: 'large' });
    assert.equal(result.placement.state, 'applied');
    assert.equal(commands[1].changes[0].size, large ? 'large' : 'expanded');
    assert.equal((result.placement.warnings ?? []).length, large ? 0 : 1);
  });
}

test('invalid placement cannot send even the card', async t => {
  const { run, posts } = commandReceiveHome(t);
  for (const flags of [['--place', 'after:card:daily'], ['--place', 'before:missing'], ['--size', 'compact'],
    ['--place', 'last', '--size', 'huge'], ['--place', 'first', '--save-layout', 'Invalid']]) {
    const result = await run(['card', 'set', '--json', '-', ...flags], { stdin: input(card) });
    assert.notEqual(result.code, 0);
  }
  assert.deepEqual(posts, []);
});

test('MCP returns separate card and Home command IDs without polling', async t => {
  const { run, posts, queries } = commandReceiveHome(t);
  const call = args => run(['mcp', '--home-actions'], { stdin: input({ jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'syncky_card_set', arguments: { card, ...args } } }) });
  assert.equal(JSON.parse((await call({ save_layout: 'work' })).stdout).error.code, -32602);
  const response = await call({ place: 'last', save_layout: 'work' });
  const { command_id, placement } = JSON.parse(response.stdout).result.structuredContent;
  assert.ok(command_id && placement.command_id && command_id !== placement.command_id);
  assert.deepEqual(posts.map(row => row.feature), ['card', 'home']);
  assert.deepEqual(queries, []);
});

test('CLI reports both queued command IDs without needing a phone reply', async t => {
  const { run, home, posts } = commandReceiveHome(t);
  const result = await run(['card', 'set', '--json', '-', '--place', 'before:card:other'], { stdin: input(card) });
  assert.equal(result.code, 0);
  assert.deepEqual(posts.map(row => row.feature), ['card', 'home']);
  const entries = cipherEntries(home, 'outbox');
  assert.equal(entries.find(entry => entry.response_waits[0].action === 'home').depends_on, undefined);
  const ids = entries.map(entry => entry.response_waits[0].command_id);
  assert.ok(result.stdout.includes(ids[0]) && result.stdout.indexOf(ids[1]) > result.stdout.indexOf(ids[0]));
});

test('feature_off adds conditional update advice only when actions are unknown and invitations take priority', async t => {
  const details = {};
  const { home, runtime, clock, set } = phone(t, [], () => { throw { status: 403, code: 'feature_off', details }; });
  const cardsHint = 'Allow my cards on Home in Syncky: Settings › Home › Agents.';
  const homeHint = 'Allow me to arrange Home in Syncky: Settings › Home › Agents.';
  const status = () => runHomeAction(runtime, 'home', { body: { changes: [{ op: 'status' }] } }, {}, clock);
  for (const [kind, hint] of [['card', cardsHint], ['home', homeHint]]) {
    const result = kind === 'card' ? await set() : await status();
    const expected = `${hint} If that setting is missing, update Syncky on the iPhone and sync before sending again.`;
    assert.equal(result.state, 'refused');
    assert.equal(result.hint, expected);
    const later = await runHomeAction(runtime, kind, { resultId: result.command_id }, {}, clock);
    assert.equal(later.hint, expected);
  }
  details.invite_after = '2027-01-02T00:00:00.000Z';
  assert.equal((await status()).hint, homeInviteAfterHint(details.invite_after));
  delete details.invite_after;
  reportActions(home);
  assert.equal((await set()).hint, cardsHint);
  reportActions(home, 'home');
  assert.equal((await set()).hint, cardsHint);
});

test('a terminal card send failure never queues a Home request', async t => {
  const { run, commands, home } = phone(t, [], () => { throw { status: 403, code: 'feature_off' }; });
  const result = await run();
  assert.equal(result.state, 'refused');
  assert.equal(result.placement.state, 'not_sent');
  assert.equal(commands.length, 1);
  assert.equal(cipherEntries(home, 'outbox').length, 1);
});

test('unknown position does not retry the card against a missing anchor', async t => {
  const { run, posts } = phone(t, [refusal('unknown_position')]);
  const result = await run();
  assert.equal(result.placement.result.failed.reason, 'unknown_position');
  assert.deepEqual(posts, ['card', 'home']);
});

test('unknown card cannot trigger another placement without an applied card ack', async t => {
  const { run, posts } = phone(t, [refusal('unknown_widget')], undefined, false);
  const result = await run();
  assert.equal(result.state, 'sent');
  assert.deepEqual(posts, ['card', 'home']);
});

test('missing answers consume only one wait window across a corrected placement and the card', async t => {
  const { run, posts, clock } = phone(t, [refusal('already_on_home')], undefined, false);
  const start = clock.now().getTime(), seconds = 3;
  const result = await run({ wait: String(seconds) });
  assert.equal(result.placement.state, 'sent');
  assert.deepEqual(posts, ['card', 'home', 'home']);
  assert.equal(clock.now().getTime() - start, seconds * 1000);
});

test('a live card lease blocks its Home batch while an unrelated card still leaves', async t => {
  const { run, set, home, clock, posts, relay } = phone(t, [], attempt => {
    if (attempt === 1) throw { status: 503 };
  });
  const result = await run({ wait: undefined });
  const due = result.receipt.next_attempt_at;
  await clock.sleep(due - clock.now().getTime());
  createCipherFiles(home, 'outbox').update(result.receipt.msg_id, { lease_owner: 'other', lease_until: due + 1 });
  await set({ place: 'after:card:other' }, { ...card, id: 'weekly' });
  assert.deepEqual(posts, ['card', 'card']);
  const held = cipherEntries(home, 'outbox').find(row => row.msg_id === result.placement.receipt.msg_id);
  assert.equal(held.state, 'pending');
  await clock.sleep(1);
  await createOutbox({ home, relay, now: clock.now }).flush();
  assert.deepEqual(posts, ['card', 'card', 'card', 'home', 'home']);
});

test('phone action_off keeps the stored card and stops placement attempts', async t => {
  const hint = 'Allow me to arrange Home in Syncky: Settings › Home › Agents.';
  for (const [actions, expected] of [
    [undefined, `${hint} If that setting is missing, update Syncky on the iPhone and sync before sending again.`],
    [[], hint],
  ]) {
    const { run, posts, home } = phone(t, [{ status: 'rejected', reason: 'type_not_allowed', detail: 'action_off' }]);
    if (actions) reportActions(home, ...actions);
    const result = await run();
    assert.equal(result.state, 'ok');
    assert.equal(result.placement.detail, 'action_off');
    assert.equal(result.placement.hint, expected);
    assert.deepEqual(posts, ['card', 'home']);
  }
});
