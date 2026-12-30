import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { cardCheck, cardProblem, homeActionProblem, validateCardItemUrl, validateCardLink, validHomeResult } from '../../src/home-cards.js';
import { runHomeAction } from '../../src/home-action-results.js';
import { homeActionHint } from '../../src/error-guidance.js';
import { homeCommand } from '../../src/home-command.js';
import { CARD_TILE_CHART_POINTS, CARD_TILE_CHART_SERIES, MAX_CARD_BYTES, MAX_HOME_CHANGES } from '../../src/home-limits.generated.js';
import { homeSkillSchemas } from '../../src/home-skill-document.js';
import { updateHomeState } from '../../src/home-state.js';
import { createMcpServer } from '../../src/mcp.js';
import { createOutbox } from '../../src/outbox.js';
import { loadVectors } from '../../src/protocol-files.js';
import { parseArgs } from '../../src/cli.js';
import { createGenericSender, createLocalValidator, validateSendInput } from '../../src/send.js';
import { b64uDecode } from '../../src/encoding.js';
import { createThinTransport } from '../../src/thin-transport.js';
import { delivery, identity, keys, now, self, setup, table } from '../support/thin-transport.js';

const linkDropReasons = new Set(['scheme', 'own_app', 'own_domain', 'host', 'bad_recipient', 'message_body', 'bad_shortcut', 'bad_label']);
const reply = { v: 1, type: 'home_result', command_id: 'home-1', version: 1, decided: 'user', results: [{ position: 2, after: 'today' }] };
const command = (type, fields) => ({ v: 1, type: 'commands', commands: [{ op: 'action', type, command_id: 'id-1', version: 1, ...fields }] });

test('the sender queues an add of the Recovery HRV widget', async t => {
  const { home, transport } = setup(t);
  const send = createGenericSender({ home, transport, self, now });
  const inner = command('home', { changes: [{ op: 'add', widget: 'recovery_hrv', size: 'compact' }] });
  assert.equal((await send({ type: 'commands', innerText: JSON.stringify(inner) })).state, 'pending');
});

test('the sender accepts a large map placement but refuses a goal for it', async t => {
  const { home, transport } = setup(t);
  const send = createGenericSender({ home, transport, self, now });
  const inner = command('home', { changes: [{ op: 'add', widget: 'map', size: 'large' }] });
  assert.equal((await send({ type: 'commands', innerText: JSON.stringify(inner) })).state, 'pending');
  const goal = command('home', { changes: [{ op: 'goal', widget: 'map', clear: true }] });
  await assert.rejects(send({ type: 'commands', innerText: JSON.stringify(goal) }), { code: 'schema_invalid', detail: 'no_goal' });
});

test('the sender queues Home changes that add and resize water and agent status', async t => {
  const { home, transport } = setup(t);
  const send = createGenericSender({ home, transport, self, now });
  const inner = command('home', { changes: ['water', 'agent_status'].flatMap(widget => [
    { op: 'add', widget, size: 'compact' },
    { op: 'resize', widget, size: 'expanded' },
  ]) });
  assert.equal((await send({ type: 'commands', innerText: JSON.stringify(inner) })).state, 'pending');
  for (const widget of ['water', 'agent_status']) {
    const goal = command('home', { changes: [{ op: 'goal', widget, clear: true }] });
    await assert.rejects(send({ type: 'commands', innerText: JSON.stringify(goal) }), { code: 'schema_invalid', detail: 'no_goal' });
  }
});

for (const fixture of loadVectors('card-links').cases) test(`card link ${fixture.name}`, () => {
  const { link, own_schemes, own_hosts, outcome, normalized, reason, field } = fixture;
  assert.deepEqual(validateCardLink(link, { own_schemes, own_hosts }), outcome === 'accepted'
    ? { outcome, normalized } : { outcome, reason, field });
  if (outcome === 'accepted') {
    const { url, target, link_policy } = normalized;
    assert.deepEqual(validateCardItemUrl(link.url, { own_schemes, own_hosts }), { outcome, normalized: { url, target, link_policy } });
  }
});

for (const fixture of loadVectors('card-format').cases) test(`card semantics ${fixture.name}`, () => {
  if (fixture.sequence) {
    for (const change of fixture.sequence) {
      if (change.card) assert.equal(cardProblem(change.card), undefined);
    }
    return;
  }
  const raw = fixture.raw_card ?? JSON.stringify(fixture.card), card = JSON.parse(raw);
  const { problem, warnings } = cardCheck(card, { bytes: Buffer.byteLength(raw) });
  if (['accepted', 'clipped', 'partial', 'warned'].includes(fixture.outcome)) {
    assert.equal(problem, undefined);
    const droppedLink = fixture.diagnostics?.clipped?.some(({ reason }) => linkDropReasons.has(reason));
    if (droppedLink) assert.ok(warnings.length > 0, 'a link the phone drops is reported before sending');
  } else assert.equal(problem, fixture.outcome);
});

test('only card set and home apply treat --json as input for these commands', () => {
  assert.equal(parseArgs(['card', 'set', '--json', '-']).flags.json, '-');
  assert.equal(parseArgs(['home', 'apply', '--to', 'm_dev_1', '--json', 'changes.json']).flags.json, 'changes.json');
  assert.equal(parseArgs(['home', 'result', 'id-1', '--json']).flags.json, true);
  assert.equal(parseArgs(['card', 'remove', 'daily', '--revision', '3', '--json']).flags.json, true);
});

test('card and home sends validate against the Home skill document while the main document carries neither', () => {
  const envelope = JSON.parse(readFileSync(new URL('../../skills/syncky/bootstrap.json', import.meta.url)));
  const main = Object.values(JSON.parse(Buffer.from(envelope.payload, 'base64')).schemas).map(text => JSON.parse(text));
  assert.ok(main.every(schema => !schema.$defs?.command_action_card && !schema.$defs?.command_action_home));
  const accepted = loadVectors('card-format').cases.find(c => c.outcome === 'accepted' && c.card);
  assert.deepEqual(validateSendInput({ type: 'commands', innerText: JSON.stringify(command('card', { card: accepted.card })) }, main), { valid: true });
  const removal = command('card', { remove: { id: 'daily', revision: 2 } });
  assert.deepEqual(validateSendInput({ type: 'commands', innerText: JSON.stringify(removal) }, main), { valid: true });
  removal.commands[0].note = 'kept';
  assert.throws(() => validateSendInput({ type: 'commands', innerText: JSON.stringify(removal) }, main), { code: 'schema_invalid' });
  assert.deepEqual(validateSendInput({ type: 'commands', innerText: JSON.stringify(command('home', { changes: [{ op: 'remove', widget: 'steps' }] })) }, main), { valid: true });
});

test('the bundled card schema accepts a supplementary symbol label and refuses an unpaired surrogate', () => {
  const validate = createLocalValidator(homeSkillSchemas());
  const { card } = loadVectors('card-format').cases.find(c => c.outcome === 'accepted' && c.card);
  const input = label => command('card', { card: { ...card, symbol: { name: 'leaf', label } } });
  assert.doesNotThrow(() => validate(input('🌱')));
  assert.throws(() => validate(input('Plant \ud800')), { code: 'schema_invalid' });
});

test('home apply sends the configured maximum and refuses one extra change locally', async t => {
  const { home, transport } = setup(t);
  const send = createGenericSender({ home, transport, self, now });
  let relayPosts = 0;
  const outbox = createOutbox({ home, now, relay: { postMessage: async () => ({ seq: ++relayPosts }) } });
  const runtime = {
    home,
    send: async ({ type, inner, to, validate }) => {
      const queued = await send({ type, innerText: JSON.stringify(inner), to, validate });
      await outbox.flush();
      return outbox.receipts().find(receipt => receipt.msg_id === queued.msg_id);
    },
  };
  const apply = async count => {
    const change = { op: 'source', widget: 'calendar', calendars: ['Family', 'Work'], target_set: 'a'.repeat(32) };
    const request = await homeCommand(['apply'], { json: '-' }, () => JSON.stringify({ changes: Array(count).fill(change) }));
    return runHomeAction(runtime, 'home', request, {}, { now });
  };

  assert.equal((await apply(MAX_HOME_CHANGES)).state, 'sent');
  await assert.rejects(apply(MAX_HOME_CHANGES + 1), { code: 'schema_invalid', detail: 'too_many_changes' });
  assert.equal(relayPosts, 1);
});

test('home goal sends the journey start and date and accepts the phone’s echo', async t => {
  const startDate = '2026-11-20';
  const { positionals, flags } = parseArgs(['home', 'goal', 'weight', '70', '--unit', 'kg',
    '--kind', 'journey', '--start', '90', '--start-date', startDate]);
  const sent = [];
  const runtime = { home: setup(t).home, send: async input => {
    validateSendInput({ type: input.type, innerText: JSON.stringify(input.inner) });
    sent.push(...input.inner.commands);
    return { state: 'sent' };
  } };
  const response = await runHomeAction(runtime, 'home', await homeCommand(positionals, flags), flags, { now });
  assert.equal(response.state, 'sent');
  const goal = { value: 70, unit: 'kg', kind: 'journey', start: 90, start_date: startDate };
  assert.deepEqual(sent.map(entry => entry.changes), [[{ op: 'goal', widget: 'weight', ...goal }]]);
  assert.equal(validHomeResult({ ...reply, command_id: response.command_id, results: [goal] }), true);
});

test('home goal refuses a steps limit locally without sending', async () => {
  const { positionals, flags } = parseArgs(['home', 'goal', 'steps', '8000', '--unit', 'count', '--kind', 'limit']);
  const runtime = { send: async () => assert.fail('an unsupported goal kind reached the sender') };
  await assert.rejects(async () => runHomeAction(runtime, 'home', await homeCommand(positionals, flags), flags, { now }),
    { code: 'schema_invalid', detail: 'wrong_goal_kind' });
});

test('home source repeated flags require one unambiguous grant on the selected phone', async t => {
  const { home, pairing } = setup(t);
  const readPhone = keys.dev1.member_id, writePhone = keys.dev2.member_id;
  const readToken = 'a'.repeat(32), reminderToken = 'b'.repeat(32), calendarWriteToken = 'c'.repeat(32);
  pairing.join({ member_id: writePhone, public_key: keys.dev2.pk, role: 'device' }, { verified: true });
  updateHomeState(home, state => {
    Object.assign(state.members[readPhone], {
      actions: ['calendar_read', 'home'], actions_seq: 1,
      read_targets: { calendar_read: { allowed: ['Family', 'Work'], set: readToken } },
    });
    Object.assign(state.members[writePhone], {
      state: 'confirmed', actions: ['home', 'reminder'], actions_seq: 1,
      action_targets: { reminder: { allowed: ['Shopping'], default: 'Shopping', set: reminderToken } },
    });
  });
  const sent = [];
  const runtime = { home, send: async input => {
    validateSendInput({ type: input.type, innerText: JSON.stringify(input.inner) });
    sent.push(input);
    return { state: 'sent', to: [input.to] };
  } };
  const source = async (widget, flag, names, to) => {
    const { positionals, flags } = parseArgs(['home', 'source', widget, ...names.flatMap(name => [flag, name]), '--to', to]);
    return runHomeAction(runtime, 'home', await homeCommand(positionals, flags), flags, { now });
  };

  const calendars = ['Family', 'Work'];
  assert.equal((await source('calendar', '--calendar', calendars, readPhone)).state, 'sent');
  await assert.rejects(source('calendar', '--calendar', ['Family', 'Family'], readPhone), { detail: 'bad_sources' });
  assert.notEqual(homeActionHint('home', 'bad_sources'), homeActionHint('home', 'unknown_change'));
  updateHomeState(home, state => {
    const phone = state.members[readPhone];
    phone.actions = ['calendar_event', ...phone.actions];
    phone.actions_seq++;
    phone.action_targets = { calendar_event: { allowed: ['Family', 'Personal'], default: 'Family', set: calendarWriteToken } };
  });
  await assert.rejects(source('calendar', '--calendar', ['Work', 'Personal'], readPhone), { detail: 'bad_calendar' });
  updateHomeState(home, state => {
    state.members[readPhone].action_targets.calendar_event.allowed.push('Work');
  });
  assert.equal((await source('calendar', '--calendar', calendars, readPhone)).state, 'sent');
  updateHomeState(home, state => {
    state.members[readPhone].action_targets.calendar_event.allowed.push('Family');
  });
  assert.equal((await source('calendar', '--calendar', calendars, readPhone)).state, 'sent');
  updateHomeState(home, state => {
    state.members[readPhone].read_targets.calendar_read.allowed.push('Family');
  });
  await assert.rejects(source('calendar', '--calendar', calendars, readPhone), { code: 'invalid_input', detail: 'bad_calendar' });
  updateHomeState(home, state => {
    state.members[readPhone].target_ids = { calendar_read: [{ id: 'd'.repeat(32), name: 'Family' }, { id: 'e'.repeat(32), name: 'Family' }] };
  });
  assert.equal((await source('calendar', '--calendar', ['e'.repeat(32)], readPhone)).state, 'sent');
  assert.deepEqual(sent.pop().inner.commands[0].changes[0].calendars, ['e'.repeat(32)]);
  assert.equal((await source('reminders', '--list', ['Shopping'], writePhone)).state, 'sent');
  await assert.rejects(source('reminders', '--list', ['Shopping'], readPhone), { code: 'invalid_input', detail: 'bad_list' });
  await assert.rejects(source('calendar', '--list', ['Family'], readPhone), { code: 'invalid_input' });
  assert.deepEqual(sent.map(({ to, inner }) => ({ to, change: inner.commands[0].changes[0] })), [
    { to: readPhone, change: { op: 'source', widget: 'calendar', calendars, target_set: readToken } },
    { to: readPhone, change: { op: 'source', widget: 'calendar', calendars, target_set: calendarWriteToken } },
    { to: readPhone, change: { op: 'source', widget: 'calendar', calendars, target_set: readToken } },
    { to: writePhone, change: { op: 'source', widget: 'reminders', lists: ['Shopping'], target_set: reminderToken } },
  ]);
});

test('MCP Home batches can submit named sources only when Home tools are enabled', async t => {
  const change = { op: 'source', widget: 'reminders', lists: ['Shopping', 'Trips'], target_set: 'a'.repeat(32) };
  const sent = [];
  const runtime = { home: setup(t).home, send: async input => {
    validateSendInput({ type: input.type, innerText: JSON.stringify(input.inner) });
    sent.push(input);
    return { state: 'sent', to: [input.to] };
  } };
  const call = { jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'syncky_home_apply', arguments: { to: keys.dev1.member_id, changes: [change] } } };
  const handlers = { syncky_home_apply: ({ to, ...body }) => runHomeAction(runtime, 'home', { body }, { to }, { now }) };
  assert.equal((await createMcpServer({ handlers }).handle(call)).error.code, -32602);
  assert.equal(sent.length, 0);
  const response = await createMcpServer({ handlers, homeActions: true }).handle(call);
  assert.equal(response.result.structuredContent.state, 'sent');
  assert.deepEqual(sent[0].inner.commands[0].changes, [change]);
});

test('generated Home source commands agree with local validation', () => {
  for (const fixture of loadVectors('command-policy').cases.filter(c => c.name.startsWith('home_source_'))) {
    const inner = { v: 1, type: 'commands', commands: [fixture.command] };
    const input = { type: 'commands', innerText: JSON.stringify(inner) };
    assert.equal(homeActionProblem('home', inner, input.innerText), fixture.detail, fixture.name);
    if (fixture.expect === 'allow') assert.deepEqual(validateSendInput(input), { valid: true });
    else assert.throws(() => validateSendInput(input), { code: 'schema_invalid' });
  }
});

test('the sender validates widget units and the byte span of a card as sent', () => {
  const goal = command('home', { changes: [{ op: 'goal', widget: 'steps', value: 10, unit: 'kg' }] });
  assert.throws(() => validateSendInput({ type: 'commands', innerText: JSON.stringify(goal) }), { detail: 'wrong_unit' });
  const raw = loadVectors('card-format').cases.find(c => c.outcome === 'too_large').raw_card;
  const inner = command('card', { card: JSON.parse(raw) });
  const text = JSON.stringify(inner).replace(JSON.stringify(inner.commands[0].card), raw);
  assert.equal(homeActionProblem('card', inner, text), 'too_large');
  assert.throws(() => validateSendInput({ type: 'commands', innerText: text }), { detail: 'too_large' });
});

test('the sender refuses overflowing numeric literals in Card and Arrange Home inputs', () => {
  const card = { schema: 1, id: 'daily', revision: 1, generated_at: now().toISOString(), title: 'Daily', summary: '',
    compact: [{ t: 'progress', items: [{ label: 'Steps', value: 'overflow' }] }] };
  const changes = [{ op: 'goal', widget: 'steps', value: 'overflow', unit: 'count' }];
  for (const inner of [command('card', { card }), command('home', { changes })]) {
    const innerText = JSON.stringify(inner).replace('"overflow"', '1e309');
    assert.throws(() => validateSendInput({ type: 'commands', innerText }), { code: 'schema_invalid' });
  }
});

test('a chart accepts distinct trimmed series names that share a display prefix', () => {
  const prefix = 'Daily measurements ';
  const series = [{ name: ` ${prefix}at home `, values: [1] }, { name: `${prefix}outdoors`, values: [2] }];
  const card = { schema: 1, id: 'daily', revision: 1, generated_at: now().toISOString(), title: 'Daily', summary: '',
    compact: [{ t: 'chart', style: 'line', series }] };
  const validate = () => validateSendInput({ type: 'commands', innerText: JSON.stringify(command('card', { card })) });
  assert.deepEqual(validate(), { valid: true });
  series[0].name = ` ${series[1].name} `;
  assert.throws(validate, { detail: 'card_invalid' });
});

test('a news card with a blocked headline link is still sent and the operator is told the phone drops that link', () => {
  const items = [{ text: 'Tram line opens', url: 'https://news.example.org/tram' }, { text: 'Call the desk', url: 'tel:+43123456' }];
  const card = { schema: 1, id: 'news', revision: 1, generated_at: now().toISOString(), title: 'News', summary: '',
    expanded: [{ t: 'list', items }] };
  const innerText = JSON.stringify(command('card', { card }));
  assert.deepEqual(validateSendInput({ type: 'commands', innerText }), { valid: true });
  items[1].url = 'http://news.example.org/library';
  const result = validateSendInput({ type: 'commands', innerText: JSON.stringify(command('card', { card })) });
  assert.equal(result.valid, true);
  assert.match(result.warnings.join('\n'), /expanded\[0\]\.items/);
});

test('a card with many linked list items, long link labels and local-network links is sent without warnings', () => {
  const items = Array.from({ length: 12 }, (_, index) => ({ text: `Story ${index}`, url: `https://example.org/${index}` }));
  const links = [
    { label: 'Open the household dashboard on the NAS', url: `https://nas.home.arpa:8080/${'x'.repeat(900)}` },
    { label: 'Router', url: 'https://192.168.1.1/' }, { label: 'Printer', url: 'https://printer.local/' },
  ];
  const card = { schema: 1, id: 'news', revision: 1, generated_at: now().toISOString(), title: 'News', summary: '',
    detail: [{ t: 'list', items }, { t: 'list', items: items.slice(0, 3) }], links };
  assert.deepEqual(cardCheck(card).warnings, []);
  assert.deepEqual(validateSendInput({ type: 'commands', innerText: JSON.stringify(command('card', { card })) }), { valid: true });
});

test('a link with credentials in its host is reported as dropped while the card is still sent', () => {
  const card = { schema: 1, id: 'news', revision: 1, generated_at: now().toISOString(), title: 'News', summary: '',
    compact: [{ t: 'text', text: 'Hi' }], links: [{ label: 'Admin', url: 'https://admin:secret@nas.local/' }] };
  const { problem, warnings } = cardCheck(card);
  assert.equal(problem, undefined);
  assert.match(warnings[0], /^links\[0\]/);
});

test('only supplied tiles warn for excess chart series or points, and hidden series still need valid tints', () => {
  const series = Array.from({ length: CARD_TILE_CHART_SERIES + 1 }, (_, index) => ({ name: String(index), values: [1, 2] }));
  const line = { t: 'chart', style: 'line', series };
  const area = { t: 'chart', style: 'area', series: series.slice(0, CARD_TILE_CHART_SERIES) };
  const longArea = { ...area, series: [{ values: Array(CARD_TILE_CHART_POINTS + 1).fill(1) }] };
  const validate = fields => {
    const card = { schema: 1, id: 'trend', revision: 1, generated_at: now().toISOString(), title: 'Trend', summary: '', ...fields };
    return validateSendInput({ type: 'commands', innerText: JSON.stringify(command('card', { card })) });
  };
  const result = validate({ tint: 'magenta', compact: [line], expanded: [area] });
  assert.equal(result.valid, true);
  assert.equal(result.warnings.length, 2);
  assert.equal(validate({ expanded: [longArea] }).warnings.length, 1);
  assert.deepEqual(validate({ detail: [line, longArea] }), { valid: true });
  assert.throws(() => validate({ compact: [line], expanded: [area], tint: 'teal',
    detail: [{ t: 'text', text: 'x'.repeat(MAX_CARD_BYTES) }] }), { detail: 'too_large' });
  series.at(-1).tint = 1;
  assert.throws(() => validate({ compact: [line] }), { code: 'schema_invalid' });
});

test('unknown symbol and background tints are refused before sending', () => {
  for (const fields of [{ tints: ['magenta'] }, { background: { shape: 'circle', tint: 'magenta' } }]) {
    const card = { schema: 1, id: 'daily', revision: 1, generated_at: now().toISOString(), title: 'Daily', summary: '',
      symbol: { name: 'leaf', ...fields }, compact: [{ t: 'text', text: 'Ready' }] };
    assert.throws(() => validateSendInput({ type: 'commands', innerText: JSON.stringify(command('card', { card })) }), { code: 'schema_invalid' });
  }
});

test('Home result has closed rows and a closed failure vocabulary', () => {
  assert.equal(validHomeResult(reply), true);
  assert.equal(validHomeResult({ ...reply, results: [{ position: 1, last: true, first: true }] }), false);
  assert.equal(validHomeResult({ ...reply, results: [{ value: 2, unit: 'count', widget: 'steps' }] }), false);
  const { decided, results, ...header } = reply;
  assert.equal(validHomeResult({ ...header, failed: { index: 1, reason: 'unknown_position' }, revision: 'A'.repeat(22) }), true);
  assert.equal(validHomeResult({ ...header, failed: { index: 1, reason: 'unrecognised' } }), false);
  for (const fixture of loadVectors('inner-messages').cases.filter(c => c.name.startsWith('home_result_source_'))) {
    assert.equal(validHomeResult(JSON.parse(fixture.json)), true, fixture.name);
  }
});

test('the agent keeps and drops the same generated Home results as core, including newer snapshot keys and widget ids', () => {
  for (const fixture of loadVectors('inner-messages').cases.filter(c => c.name.startsWith('home_result_'))) {
    assert.equal(validHomeResult(JSON.parse(fixture.json)), fixture.expect === 'ok', fixture.name);
  }
});

test('a Home request naming a widget the agent does not know is still refused before sending', () => {
  for (const [change, detail] of [
    [{ op: 'add', widget: 'future_widget' }, 'unknown_widget'],
    [{ op: 'move', widget: 'steps', after: 'future_widget' }, 'unknown_position'],
    [{ op: 'layout_set', layout: 'focus', name: 'Focus', widgets: [{ widget: 'future_widget' }] }, 'unknown_widget'],
  ]) {
    const inner = command('home', { changes: [change] });
    assert.equal(homeActionProblem('home', inner, JSON.stringify(inner)), detail, change.op);
  }
});

test('an older message table still opens and validates an authenticated Home result', async () => {
  const current = table();
  const envelope = await delivery(createThinTransport({ table: current }), 10, reply);
  delete current.messages.home_result;
  const old = createThinTransport({ table: current });
  const { seq, ...wire } = envelope;
  const opened = await old.receive({ envelope: wire, hubId: identity.hub_id, self,
    senderKeyOf: id => id === keys.dev1.member_id ? b64uDecode(keys.dev1.pk) : null });
  assert.deepEqual(opened.inner, reply);
});

test('a card with a large list and a table passes the local check, and a table row of the wrong width does not', () => {
  const base = { schema: 1, id: 'week', revision: 1, generated_at: '2026-12-18T20:40:00Z', title: 'Week', summary: 'Steps by day' };
  const table = rows => ({ t: 'table', columns: ['Day', 'Steps'], rows, fallback: 'Mon 8214, Tue 10350' });
  assert.equal(cardProblem({ ...base, expanded: [{ t: 'value', value: '8214' }], large: [table([['Mon', 8214], ['Tue', 10350]])] }), undefined);
  assert.equal(cardProblem({ ...base, expanded: [], large: [table([['Mon', 8214, 'extra']])] }), 'card_invalid');
  assert.equal(cardProblem({ ...base, large: [table([['Mon', 8214]])] }), 'card_invalid');
});

test('home resize takes large for a card and not for a built-in widget', async () => {
  const resize = widget => homeCommand(['resize', widget, 'large'], {}, async () => '');
  assert.deepEqual((await resize('card:week')).body.changes, [{ op: 'resize', widget: 'card:week', size: 'large' }]);
  await assert.rejects(resize('steps'));
});

const png = 'iVBORw0KGgoAAAAAAAAAAA==', at = '2026-12-22T07:00:00Z';
const picture = { mime: 'image/png', w: 40, h: 30, data: png, alt: 'A door' };
const blob = { id: 'b_1', key: 'A'.repeat(43), size: 4096 };
const lamp = { t: 'toggle', id: 'lamp', label: 'Lamp', on: true };
const door = { t: 'button', id: 'door', label: 'Open' };
const cam = source => ({ t: 'video', id: 'cam', source });
const frames = (times, rest) => ({ t: 'frames', frames: times.map(time => ({ at: `2026-12-${time}`, blocks: [] })), ...rest });
const liveCard = (...expanded) => ({ schema: 1, id: 'home', revision: 1, generated_at: at, title: 'Home', summary: 'Ready', expanded });
const schemaFile = JSON.parse(readFileSync(new URL('../../../protocol/schemas/inner-commands.schema.json', import.meta.url)));
const validateSchema = createLocalValidator([schemaFile]);

for (const [name, blocks] of Object.entries({
  'an inline image': [{ t: 'image', ...picture, caption: 'Front' }],
  'a stored image': [{ t: 'image', mime: 'image/heic', w: 4000, h: 3000, blob, decorative: true }],
  'a toggle and buttons in a row': [lamp, { t: 'row', items: [door, { ...door, id: 'bell' }] }],
  'a countdown': [{ t: 'timer', end: at, label: 'Pasta', done: 'Ready' }],
  'a daily set of frames': [frames(['22T06:00:00Z', '22T20:00:00Z'], { repeat: 'daily', tz: 'Europe/Vienna' })],
  'a repeating set of frames': [frames(['22T06:00:00Z', '22T06:00:20Z'], { repeat: { every_s: 25 } })],
  'a control inside a frame': [{ t: 'frames', frames: [{ at, blocks: [lamp, { t: 'text', text: 'Hi' }] }] }],
  'one control in a morning and an evening frame': [{ t: 'frames', frames: [{ at, blocks: [lamp] }, { at: '2026-12-22T19:00:00Z', blocks: [lamp] }] }],
  'a clip with a poster': [{ ...cam({ kind: 'clip', blob, mime: 'video/mp4', duration_s: 15 }), poster: picture }],
  'live video': [cam({ kind: 'webrtc' })],
  'a stream from this computer': [cam({ kind: 'hls', url: 'http://127.0.0.1:8080/live.m3u8' })],
})) test(`card set accepts ${name}`, () => {
  assert.equal(cardProblem(liveCard(...blocks)), undefined);
  assert.doesNotThrow(() => validateSchema(command('card', { card: liveCard(...blocks) })));
});

for (const [name, blocks] of Object.entries({
  'an image with broken base64': [{ t: 'image', ...picture, data: png.slice(0, -2) }],
  'an image of another type than it says': [{ t: 'image', ...picture, mime: 'image/jpeg' }],
  'an image with data and a blob': [{ t: 'image', ...picture, blob }],
  'one id on two controls': [lamp, { ...door, id: 'lamp' }],
  'one id outside and inside a frame': [lamp, { t: 'frames', frames: [{ at, blocks: [lamp] }] }],
  'one control twice in one frame': [{ t: 'frames', frames: [{ at, blocks: [lamp, lamp] }] }],
  'one control with two waiting times': [{ t: 'frames', frames: [{ at, blocks: [lamp] }, { at: '2026-12-22T19:00:00Z', blocks: [{ ...lamp, wait_s: 60 }] }] }],
  'a daily set that changes twice around midnight': [frames(['22T00:00:00Z', '22T23:59:59Z'], { repeat: 'daily', tz: 'UTC' })],
  'a daily set in a misspelt time zone': [frames(['22T06:00:00Z'], { repeat: 'daily', tz: 'Europe/Viena' })],
  'a toggle in a row': [{ t: 'row', items: [lamp, door] }],
  'a timer with an end and a start': [{ t: 'timer', end: at, start: at }],
  'frames out of order': [frames(['22T20:00:00Z', '22T06:00:00Z'])],
  'a daily set without a time zone': [frames(['22T06:00:00Z'], { repeat: 'daily' })],
  'frames in a frame': [{ t: 'frames', frames: [{ at, blocks: [frames(['22T06:00:00Z'])] }] }],
  'a stream over plain http': [cam({ kind: 'hls', url: 'http://cam.example.org/live.m3u8' })],
})) test(`card set refuses ${name}`, () => assert.equal(cardProblem(liveCard(...blocks)), 'card_invalid'));

test('card set accepts a map in any surface, frame or page and refuses one in a row', () => {
  const map = { t: 'map', places: [{ lat: 10, lon: -30, label: 'Start' }, { lat: 10.02, lon: -30.01 }],
    route: [[10, -30], [10.02, -30.01]], alt: 'Two stops', fallback: 'Two stops' };
  const text = { t: 'text', text: 'Walk' };
  const pages = { t: 'pages', pages: [{ blocks: [map] }, { blocks: [text] }] };
  const frame = { t: 'frames', frames: [{ at, blocks: [map] }] };
  const row = { t: 'row', items: [text, map] };
  const commands = card => ({ v: 1, type: 'commands', commands: [{ command_id: 'walk', version: 1, op: 'action', type: 'card', card }] });
  for (const block of [map, pages, frame]) {
    const card = liveCard(block);
    assert.equal(cardProblem(card), undefined);
    assert.doesNotThrow(() => validateSchema(commands(card)));
  }
  assert.equal(cardProblem(liveCard(row)), 'card_invalid');
  assert.throws(() => validateSchema(commands(liveCard(row))), { code: 'schema_invalid' });
});

test('card set refuses a map longitude outside the valid range before sending', () => {
  const map = { t: 'map', places: [{ lat: 10, lon: 200 }], alt: 'Start' };
  assert.equal(cardProblem(liveCard(map)), 'card_invalid');
  assert.throws(() => validateSchema({ v: 1, type: 'commands', commands: [{
    command_id: 'walk', version: 1, op: 'action', type: 'card', card: liveCard(map),
  }] }), { code: 'schema_invalid' });
});
