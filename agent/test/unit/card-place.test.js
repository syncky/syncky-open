import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { cardPlaceOutput, runCardPlace } from '../../src/card-place.js';
import { cipherEntries, createCipherFiles, updateHomeState } from '../../src/home-state.js';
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

function phone(t, replies = [], post, acknowledge = true) {
  const { home, transport } = setup(t);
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
  function append(command_id, fields, public_key = pk) {
    createInbox(home).append({ seq: ++seq, from: member_id, public_key, kind: 'data', type: 'home_result',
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
  return { commands, posts, append, clock, relay, home,
    run: flags => runCardPlace(runtime, { body: { card } }, { place: 'after:card:other', wait: '10', ...flags }, clock) };
}

test('Home leaves before the first poll and uses only the newest snapshot for the current phone key', async t => {
  const { run, append, commands } = phone(t, [success]);
  append('old', { ...success, home: { ...snapshot, tiles: [] } });
  append('current', { ...success, home: snapshot });
  append('other', { ...success, home: { ...snapshot, tiles: [] } }, keys.dev2.pk);
  const result = await run({ size: 'expanded' });
  assert.equal(result.placement.state, 'applied');
  assert.equal(commands[1].if_revision, undefined);
  assert.deepEqual(commands[1].changes, [{ op: 'move', widget, after: 'card:other' }, { op: 'resize', widget, size: 'expanded' }]);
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
  const { run, home, clock, posts, relay } = phone(t, [], attempt => {
    if (attempt === 1) throw { status: 503 };
  });
  const result = await run({ wait: undefined });
  const due = result.receipt.next_attempt_at;
  await clock.sleep(due - clock.now().getTime());
  createCipherFiles(home, 'outbox').update(result.receipt.msg_id, { lease_owner: 'other', lease_until: due + 1 });
  await run({ wait: undefined });
  assert.deepEqual(posts, ['card', 'card', 'home']);
  const held = cipherEntries(home, 'outbox').find(row => row.msg_id === result.placement.receipt.msg_id);
  assert.equal(held.state, 'pending');
  await clock.sleep(1);
  await createOutbox({ home, relay, now: clock.now }).flush();
  assert.deepEqual(posts, ['card', 'card', 'home', 'card', 'home']);
});

test('phone action_off keeps the stored card and stops placement attempts', async t => {
  const { run, posts } = phone(t, [{ status: 'rejected', reason: 'type_not_allowed', detail: 'action_off' }]);
  const result = await run();
  assert.equal(result.state, 'ok');
  assert.equal(result.placement.detail, 'action_off');
  assert.ok(result.placement.hint);
  assert.deepEqual(posts, ['card', 'home']);
});
