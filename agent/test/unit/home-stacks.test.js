import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseArgs } from '../../src/cli.js';
import { runHomeAction } from '../../src/home-action-results.js';
import { homeActionProblem, homeStackChangeProblem, validHomeResult } from '../../src/home-cards.js';
import { homeCommand } from '../../src/home-command.js';
import { HOME_STACK_INTERVALS, MAX_HOME_STACKS, MAX_HOME_STACK_SHOW_REASON, MAX_HOME_STACK_SHOW_SECONDS, MAX_HOME_STACK_WIDGETS, MIN_HOME_STACK_SHOW_SECONDS } from '../../src/home-limits.generated.js';
import { cipherEntries, readHomeState } from '../../src/home-state.js';
import { b64uDecode } from '../../src/encoding.js';
import { createOutbox } from '../../src/outbox.js';
import { createGenericSender, validateSendInput } from '../../src/send.js';
import { createThinInbound } from '../../src/thin-inbound.js';
import { delivery, identity, keys, now, self, setup } from '../support/thin-transport.js';

const revision = 'A'.repeat(22);
const capability = { max_widgets: MAX_HOME_STACK_WIDGETS, max_stacks: MAX_HOME_STACKS, intervals: [...HOME_STACK_INTERVALS],
  orders: ['in_turn', 'smart'], show: true };
const stackSet = { op: 'stack_set', stack: 'body', widgets: ['steps', 'weight'] };
const stackShow = { op: 'stack_show', stack: 'body', widget: 'weight' };
const add = widget => ({ op: 'add', widget, last: true });
const request = (args, input) => {
  const { positionals, flags } = parseArgs(['home', ...args]);
  return homeCommand(positionals, flags, async () => JSON.stringify(input));
};

async function phone(t, fields = {}) {
  const { home, transport } = setup(t), commands = [];
  const receive = async (seq, inner) => createThinInbound({ home, transport, self, now }).receive(await delivery(transport, seq, { v: 1, ...inner }));
  await receive(1, { type: 'sync', actions: ['home'], ...fields });
  const runtime = { home, send: async input => {
    validateSendInput({ type: input.type, innerText: JSON.stringify(input.inner) });
    commands.push(...input.inner.commands);
    return { state: 'sent', to: [keys.dev1.member_id] };
  } };
  return { home, transport, receive, commands, apply: async (args, input) => runHomeAction(runtime, 'home', await request(args, input), {}, { now }),
    stored: () => readHomeState(home).members[keys.dev1.member_id].home_stacks };
}

test('stack commands become the wire changes a phone understands', async t => {
  const { commands, apply } = await phone(t, { home_stacks: capability });
  await apply(['stack', 'set', 'body', '--widgets', 'steps,card:daily', '--size', 'expanded', '--interval', String(HOME_STACK_INTERVALS.at(-1)),
    '--order', 'smart', '--allow-show', '--if-revision', revision]);
  await apply(['stack', 'remove', 'body', '--if-revision', revision]);
  await apply(['stack', 'set', '--widgets', 'steps,weight']);
  await apply(['stack', 'show', 'body', 'weight', '--reason', 'Weigh in', '--for', '1800']);
  await apply(['stack', 'show', 'body', 'card:daily']);
  assert.deepEqual(commands.map(({ changes, if_revision, accepts }) => ({ changes, if_revision, accepts })), [
    { changes: [{ op: 'stack_set', stack: 'body', widgets: ['steps', 'card:daily'], size: 'expanded',
      interval_s: HOME_STACK_INTERVALS.at(-1), order: 'smart', allow_show: true }], if_revision: revision, accepts: ['stacks'] },
    { changes: [{ op: 'stack_remove', stack: 'body' }], if_revision: revision, accepts: ['stacks'] },
    { changes: [{ op: 'stack_set', widgets: ['steps', 'weight'] }], if_revision: undefined, accepts: ['stacks'] },
    { changes: [{ ...stackShow, reason: 'Weigh in', for_s: 1800 }], if_revision: undefined, accepts: ['stacks'] },
    { changes: [{ ...stackShow, widget: 'card:daily' }], if_revision: undefined, accepts: ['stacks'] },
  ]);
});

test('large built-in widgets fall back even when the phone can use large cards', async t => {
  const { commands, apply } = await phone(t, {
    actions: ['card', 'home'],
    cards: { schema: 1, links: false, answers: false, blocks: [], chart_styles: [], large: true },
  });
  const result = await apply(['apply', '--json', '-'], { changes: [
    { op: 'add', widget: 'activity', size: 'large' },
    { op: 'resize', widget: 'calendar', size: 'large' },
    { op: 'resize', widget: 'agent_status', size: 'large' },
    { op: 'resize', widget: 'card:daily', size: 'large' },
  ] });
  assert.deepEqual(commands.map(command => command.changes.map(change => change.size)), [['expanded', 'expanded', 'expanded', 'large']]);
  assert.equal(commands[0].accepts, undefined);
  assert.equal(result.warnings?.length, 1);
});

test('a Home report enables large built-in widgets without a Cards grant', async t => {
  const { commands, apply } = await phone(t, { home_stacks: { ...capability, large_widgets: true } });
  const added = await apply(['add', 'activity', '--size', 'large']);
  const resized = await apply(['resize', 'activity', 'large']);
  assert.deepEqual(commands.map(command => command.changes.map(change => change.size)), [['large'], ['large']]);
  assert.equal(added.warnings, undefined);
  assert.equal(resized.warnings, undefined);
  await assert.rejects(apply(['resize', 'steps', 'large']), { code: 'invalid_input' });
  await assert.rejects(apply(['add', 'steps', '--size', 'large']), { code: 'schema_invalid', detail: 'invalid_size' });
  assert.equal(commands.length, 2);
});

test('Home keeps stack reports with or without the large widget flag and drops a malformed flag', async t => {
  const { receive, stored } = await phone(t, { home_stacks: capability });
  assert.deepEqual(stored(), capability);
  const large = { ...capability, large_widgets: true };
  await receive(2, { type: 'sync', actions: ['home'], home_stacks: large });
  assert.deepEqual(stored(), large);
  await receive(3, { type: 'sync', actions: ['home'], home_stacks: { ...large, large_widgets: 'true' } });
  assert.equal(stored(), undefined);
});

test('generic sends seal the widget size supported by the selected phone and preserve the rest of the batch', async t => {
  const { home, transport, receive } = await phone(t);
  const send = createGenericSender({ home, transport, self, now });
  const change = { op: 'resize', widget: 'activity', size: 'large' };
  const other = { op: 'add', widget: 'steps', size: 'compact', first: true };
  const body = { command_id: 'home-batch', version: 1, op: 'action', type: 'home', changes: [change, other] };
  const submit = async command => {
    const receipt = await send({ type: 'commands', to: keys.dev1.member_id,
      innerText: JSON.stringify({ type: 'commands', v: 1, commands: [command] }) });
    const envelope = JSON.parse(cipherEntries(home, 'outbox').find(entry => entry.msg_id === receipt.msg_id).body);
    const bytes = await transport.open({ envelope, hubId: identity.hub_id,
      self: { memberId: keys.dev1.member_id, privateKey: b64uDecode(keys.dev1.sk) }, senderKeyOf: () => b64uDecode(keys.agent.pk) });
    return { command: JSON.parse(new TextDecoder().decode(bytes)).commands[0], warnings: receipt.warnings };
  };
  const older = await submit(body);
  assert.deepEqual(older.command.changes, [{ ...change, size: 'expanded' }, other]);
  assert.equal(older.warnings?.length, 1);
  await receive(2, { type: 'sync', actions: ['home'], home_stacks: { ...capability, large_widgets: true } });
  const newer = await submit({ ...body, command_id: 'home-batch-next' });
  assert.deepEqual(newer.command.changes, [change, other]);
  assert.equal(newer.warnings, undefined);
});

test('a stack with nine widgets is refused for an eight-widget phone and sent to a twenty-widget phone', async t => {
  const { home, transport, receive } = await phone(t, { home_stacks: { ...capability, max_widgets: 8 } });
  const widgets = Array.from({ length: 9 }, (_, index) => `card:tile-${index}`);
  assert.equal(homeStackChangeProblem({ op: 'stack_set', widgets }, {}), 'unknown_change');
  const send = createGenericSender({ home, transport, self, now });
  const runtime = { home, send: input => send({ ...input, innerText: JSON.stringify(input.inner) }) };
  const parsed = await request(['stack', 'set', '--widgets', widgets.join(',')]);
  const apply = () => runHomeAction(runtime, 'home', parsed, {}, { now });
  await assert.rejects(apply(), { code: 'schema_invalid', detail: 'unknown_change' });
  assert.equal(cipherEntries(home, 'outbox').length, 0);
  await receive(2, { type: 'sync', actions: ['home'], home_stacks: capability });
  const result = await apply();
  const entry = cipherEntries(home, 'outbox').find(row => row.msg_id === result.receipt.msg_id);
  const envelope = JSON.parse(entry.body);
  const bytes = await transport.open({ envelope, hubId: identity.hub_id,
    self: { memberId: keys.dev1.member_id, privateKey: b64uDecode(keys.dev1.sk) }, senderKeyOf: () => b64uDecode(keys.agent.pk) });
  assert.deepEqual(JSON.parse(new TextDecoder().decode(bytes)).commands[0].changes[0].widgets, widgets);
});

test('a stack the phone would refuse is stopped before sending', async () => {
  const problem = change => {
    const inner = { v: 1, type: 'commands', commands: [{ command_id: 'c', version: 1, op: 'action', type: 'home', changes: [change] }] };
    return homeActionProblem('home', inner, JSON.stringify(inner));
  };
  assert.equal(problem(stackSet), undefined);
  assert.equal(problem({ ...stackSet, widgets: ['steps'] }), 'unknown_change');
  assert.equal(problem({ op: 'stack_set', widgets: ['calories', 'nutrition'] }), undefined);
  assert.equal(problem({ ...stackSet, widgets: ['steps', 'files'] }), 'cannot_stack');
  assert.equal(problem({ op: 'stack_remove' }), 'unknown_change');
  assert.equal(problem({ ...stackSet, widgets: ['steps', 'missing'] }), 'unknown_widget');
  assert.equal(problem({ ...stackSet, size: 'huge' }), 'invalid_size');
  assert.equal(problem({ ...stackSet, size: 'large' }), 'invalid_size');
  assert.equal(problem({ ...stackSet, widgets: ['card:daily', 'calendar'], size: 'large' }), undefined);
  assert.equal(problem({ ...stackSet, interval_s: HOME_STACK_INTERVALS.at(-1) + 1 }), 'unknown_change');
  assert.equal(problem({ ...stackShow, reason: 'a'.repeat(MAX_HOME_STACK_SHOW_REASON), for_s: MIN_HOME_STACK_SHOW_SECONDS }), undefined);
  assert.equal(problem({ ...stackShow, widget: 'missing' }), 'unknown_widget');
  for (const fields of [{ stack: undefined }, { for_s: MIN_HOME_STACK_SHOW_SECONDS - 1 }, { for_s: MAX_HOME_STACK_SHOW_SECONDS + 1 }, { for_s: -3600 },
    { reason: 'a'.repeat(MAX_HOME_STACK_SHOW_REASON + 1) }, { reason: 'two\nlines' }, { until: '2020-01-01T00:00:00Z' }]) {
    assert.equal(problem({ ...stackShow, ...fields }), 'unknown_change', JSON.stringify(fields));
  }
  for (const args of [['stack', 'show', 'body'], ['stack', 'show', 'body', 'weight', '--for', 'soon'], ['stack', 'show', 'body', 'weight', '--size', 'compact'],
    ['stack', 'show', 'body', 'weight', '--if-revision', revision], ['stack', 'remove', 'body', 'weight'], ['stack', 'remove', 'body', '--for', '60'],
    ['resize', 'steps', 'compact', 'weight'], ['add', 'steps', '--for', '60'], ['stack', 'set', 'body'], ['stack', 'remove', 'body', '--widgets', 'steps,weight'], ['stack', 'body'], ['stack', 'remove'],
    ['add', 'steps', '--interval', '10']]) await assert.rejects(request(args), { code: 'invalid_input' }, args.join(' '));
});

test('a phone without stacks gets nothing from a batch that needs them', async t => {
  const { home, transport, commands, apply } = await phone(t);
  const refused = { code: 'action_unavailable', detail: 'stacks_unsupported' };
  await assert.rejects(apply(['apply', '--json', '-'], { changes: [add('steps'), add('weight'), stackSet] }), refused);
  await assert.rejects(apply(['stack', 'set', '--widgets', 'steps,weight']), refused);
  assert.deepEqual(commands, []);

  const send = createGenericSender({ home, transport, self, now });
  const outbox = createOutbox({ home, now, relay: { postMessage: async () => assert.fail('a stack request reached the relay') } });
  const generic = fields => send({ type: 'commands', innerText: JSON.stringify({ v: 1, type: 'commands',
    commands: [{ command_id: 'c', version: 1, op: 'action', type: 'home', ...fields }] }) });
  await assert.rejects(generic({ changes: [add('steps'), stackSet] }), refused);
  await assert.rejects(generic({ changes: [{ op: 'stack_remove', stack: 'body' }] }), refused);
  await assert.rejects(generic({ changes: [add('steps')], accepts: ['stacks'] }), refused);
  await assert.rejects(generic({ changes: [stackShow] }), refused);
  await outbox.flush();
  assert.equal(outbox.receipts().length, 0);

  await apply(['add', 'steps', '--last']);
  assert.equal(Object.hasOwn(commands[0], 'accepts'), false);
});

test('a phone with stacks that cannot show a tile on request gets nothing', async t => {
  const { home, transport, commands, apply } = await phone(t, { home_stacks: { ...capability, show: false } });
  const refused = { code: 'action_unavailable', detail: 'stacks_unsupported' };
  await assert.rejects(apply(['stack', 'show', 'body', 'weight']), refused);
  await assert.rejects(apply(['apply', '--json', '-'], { changes: [add('steps'), stackShow] }), refused);
  const send = createGenericSender({ home, transport, self, now });
  await assert.rejects(send({ type: 'commands', innerText: JSON.stringify({ v: 1, type: 'commands',
    commands: [{ command_id: 'c', version: 1, op: 'action', type: 'home', changes: [stackShow] }] }) }), refused);
  assert.deepEqual(commands, []);
  await apply(['stack', 'remove', 'body', '--if-revision', revision]);
  assert.equal(commands.length, 1);
});

test('the reply to a show request says only that it was accepted', () => {
  const reply = fields => ({ v: 1, type: 'home_result', command_id: 'c', version: 1, ...fields });
  const accepted = row => validHomeResult(reply({ decided: 'auto', results: [row] }));
  assert.equal(accepted({ accepted: true }), true);
  assert.equal(accepted({ accepted: false }), false);
  assert.equal(accepted({ accepted: true, showing: true }), false);
  for (const reason of ['not_in_stack', 'rate_limited', 'unknown_stack']) {
    assert.equal(validHomeResult(reply({ failed: { index: 1, reason } })), true, reason);
  }
});

test('stack support follows the latest sync and ends with the pairing', async t => {
  const { receive, stored } = await phone(t, { home_stacks: { ...capability, later_field: true } });
  assert.equal(stored()?.max_widgets, capability.max_widgets);
  await receive(2, { type: 'sync', actions: ['home'], home_stacks: { ...capability, intervals: 'all' } });
  assert.equal(stored(), undefined);
  await receive(3, { type: 'sync', actions: ['home'], home_stacks: capability });
  await receive(4, { type: 'sync', actions: [], home_stacks: capability });
  assert.equal(stored(), undefined);
  await receive(5, { type: 'sync', actions: ['home'], home_stacks: capability });
  await receive(6, { type: 'unpair', reason: 'user' });
  assert.equal(stored(), undefined);
});

test('a Home snapshot with stacks is readable and one with private stack fields is not', () => {
  const stack = { stack: 'u-0a1b2c3d', widgets: ['steps', 'card:daily'], size: 'compact', interval_s: 10, order: 'smart', allow_show: false };
  const reply = row => ({ v: 1, type: 'home_result', command_id: 'c', version: 1, decided: 'user', results: [{}], home: {
    revision, tiles: [{ widget: 'steps', size: 'compact' }, { widget: 'card:daily', size: 'compact' }], showing: null,
    schedule: { on: false, default: null, rules: [] }, layouts: [], stacks: [row] } });
  assert.equal(validHomeResult(reply(stack)), true);
  assert.equal(validHomeResult(reply({ ...stack, pinned: 'steps' })), false);
  assert.equal(validHomeResult({ v: 1, type: 'home_result', command_id: 'c', version: 1, failed: { index: 1, reason: 'cannot_stack' } }), true);
});
