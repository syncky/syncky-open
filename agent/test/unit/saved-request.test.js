import assert from 'node:assert/strict';
import fs from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { STATE_FILE, cipherEntries, updateHomeState } from '../../src/home-state.js';
import { savedFaultLine } from '../../src/error-guidance.js';
import { loadVectors } from '../../src/protocol-files.js';
import { commandReceiveHome } from '../support/command-phone.js';
import { keys } from '../support/thin-transport.js';

const card = { ...loadVectors('card-format').cases.find(c => c.outcome === 'accepted' && c.card).card, id: 'daily' };
const note = { v: 1, type: 'commands', commands: [{ command_id: 'note-1', version: 1, op: 'action', type: 'notification', title: 'T', body: 'B' }] };
const input = object => Readable.from([JSON.stringify(object) + '\n']);
const line = ({ code, stdout }) => {
  const [, state, id, json] = /^(\S+) (\S+)(?: (\{.*\}))?$/m.exec(stdout), { receipt, ...fields } = JSON.parse(json ?? '{}');
  return { ...receipt, ...fields, code, id, state };
};
const json = ({ code, stdout }) => { const value = JSON.parse(stdout); return { ...value, code, id: value.command_id }; };
const mcp = ({ stdout }) => {
  const { isError, structuredContent: { receipt, ...value } } = JSON.parse(stdout).result;
  return { ...receipt, ...value, code: isError ? 1 : 0, id: value.command_id };
};
const tool = (name, args) => [['mcp', '--home-actions'], { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, mcp];

const requests = {
  'send': [['send', '--type', 'commands', '--json', '-'], note, json],
  'remind': [['remind', 'Water'], undefined, json],
  'ask': [['ask', 'Ready?', '--option', 'Yes', '--option', 'No', '--json'], undefined, json],
  'home status': [['home', 'status'], undefined, line],
  'home apply': [['home', 'apply', '--json', '-'], { changes: [{ op: 'add', widget: 'steps', last: true }] }, line],
  'card set': [['card', 'set', '--json', '-'], card, line],
  'syncky_send': tool('syncky_send', { type: 'commands', inner: note }),
  'syncky_card_set': tool('syncky_card_set', { card }),
  'syncky_card_remove': tool('syncky_card_remove', { id: 'daily', revision: 2 }),
  'syncky_home_apply': tool('syncky_home_apply', { changes: [{ op: 'add', widget: 'steps', last: true }] }),
};

const plainLine = (log, code) => log.split('\n').some(row => !row.startsWith('{') && row.includes(code));
const outboxFile = path => /\/outbox\/[^/]+\.json$/.test(path);
const diskError = () => Object.assign(new Error('PRIVATE'), { code: 'EIO' });

function fixture(t) {
  const phone = commandReceiveHome(t);
  updateHomeState(phone.home, state => Object.assign(state.members[keys.dev1.member_id],
    { actions: ['card', 'home', 'notification', 'question', 'reminder'], actions_seq: 1 }));
  const rename = fs.renameSync, faults = [];
  const breakState = () => fs.writeFileSync(join(phone.home, STATE_FILE), 'PRIVATE');
  t.mock.method(fs, 'renameSync', (from, to) => {
    const fault = outboxFile(to) && !fs.existsSync(to) ? faults.shift() : undefined;
    if (fault === 'before') throw diskError();
    if (fault === 'unreadable') {
      const lstat = fs.lstatSync;
      t.mock.method(fs, 'lstatSync', (path, ...rest) => { if (path === to) throw diskError(); return lstat(path, ...rest); });
      throw diskError();
    }
    rename(from, to);
    if (fault === 'inside') throw diskError();
    if (fault === 'after') breakState();
  });
  return { ...phone, faults, breakState, outbox: () => cipherEntries(phone.home, 'outbox'),
    call: async ([args, body, parse], opts) => {
      const result = await phone.run(args, { sleep: async ms => phone.advance(ms), ...(body && { stdin: input(body) }), ...opts });
      assert.doesNotMatch(result.stdout + result.stderr, /PRIVATE/);
      return { code: result.code, log: result.stderr, ...(result.stdout.trim() && parse(result)) };
    } };
}

for (const [name, request] of Object.entries(requests)) {
  test(`${name}: a local fault after the request is saved returns its ID as queued`, async t => {
    const { call, faults, outbox, posts } = fixture(t);
    faults.push('after');
    const result = await call(request), [entry, ...others] = outbox();
    assert.deepEqual(others, []);
    assert.equal(entry.state, 'pending');
    assert.equal(result.code, 0);
    assert.equal(result.state, name === 'remind' ? 'no_answer' : 'pending');
    assert.equal(result.msg_id, entry.msg_id);
    if (!['send', 'syncky_send'].includes(name)) assert.equal(result.id, entry.response_waits[0].command_id);
    assert.equal(result.local_code, 'corrupt_state');
    assert.ok(result.hint);
    if (request[2] !== mcp) assert.ok(plainLine(result.log, 'corrupt_state'));
    assert.equal(posts.length, 0);
  });

  test(`${name}: a fault while the request is being saved does not make the caller send it again`, async t => {
    const { call, faults, outbox, posts } = fixture(t);
    faults.push('inside');
    const result = await call(request);
    assert.equal(result.code, 0);
    assert.equal(result.state, name === 'remind' ? 'no_answer' : 'sent');
    assert.equal(result.local_code, undefined);
    assert.equal(outbox().length, 1);
    assert.equal(posts.length, 1);
  });

  test(`${name}: a fault before the save stays an error and queues nothing`, async t => {
    const { call, faults, outbox, posts } = fixture(t);
    faults.push('before');
    const result = await call(request);
    assert.notEqual(result.code, 0);
    assert.deepEqual(outbox(), []);
    assert.equal(posts.length, 0);
  });
}

test('only a fault that needs the operator adds a line for them', () => {
  assert.equal(savedFaultLine({ state: 'pending', local_code: 'home_locked' }), undefined);
  assert.equal(savedFaultLine({ state: 'sent' }), undefined);
  assert.ok(savedFaultLine({ state: 'pending', receipt: { local_code: 'corrupt_state' } }));
});

test('a refused request stays refused when a later local step fails', async t => {
  const { call, breakState } = fixture(t);
  const result = await call(requests.send, { fetch: async (url, { method }) => {
    if (method !== 'POST') return Response.json({ state: 'active' });
    breakState();
    return Response.json({ error: 'forbidden' }, { status: 403 });
  } });
  assert.equal(result.state, 'failed');
  assert.equal(result.local_code, undefined);
});

for (const [name, state, request] of [
  ['ask', 'no_answer', [['ask', 'Ready?', '--option', 'Yes', '--wait', '--json'], undefined, json]],
  ['remind', 'no_answer', [['remind', 'Water'], undefined, json]],
  ['home status', 'sent', [['home', 'status', '--wait', '10'], undefined, line]],
  ['card set', 'sent', [['card', 'set', '--json', '-', '--wait', '10'], card, line]],
]) test(`${name}: a local fault while waiting for the answer keeps the command ID`, async t => {
  const { call, breakState, outbox } = fixture(t);
  const result = await call(request, { fetch: async (url, { method }) => {
    if (method !== 'POST') return Response.json({ state: 'active' });
    breakState();
    return Response.json({ seq: 7 }, { status: 201 });
  } });
  assert.equal(result.code, 0);
  assert.equal(result.state, state);
  assert.equal(result.id, outbox()[0].response_waits[0].command_id);
  assert.equal(result.local_code, 'corrupt_state');
  assert.ok(plainLine(result.log, 'corrupt_state'));
});

test('a line about a Home request tells a request that left from one that was not saved', () => {
  const line = placement => savedFaultLine({ state: 'sent', placement: { local_code: 'corrupt_state', ...placement } });
  const lines = [line({ state: 'sent' }), line({ state: 'pending' }), line({ state: 'not_sent' }), line({ state: 'unknown' }), line({ state: 'refused', corrected: 'not_sent' })];
  assert.equal(new Set(lines).size, lines.length);
  assert.ok(lines.every(Boolean));
  assert.equal(savedFaultLine({ state: 'sent', placement: { state: 'not_sent' } }), undefined);
});

const placeLast = ['card', 'set', '--json', '-', '--place', 'last'];
test('card set --place: a local fault after the Home request is saved reports it as queued', async t => {
  const { run, faults, outbox, posts } = fixture(t);
  faults.push(undefined, 'after');
  const result = await run(placeLast, { stdin: input(card) });
  assert.equal(result.code, 0);
  assert.equal(posts.length, 1);
  for (const entry of outbox()) assert.ok(result.stdout.includes(entry.response_waits[0].command_id));
  assert.ok(plainLine(result.stderr, 'corrupt_state'));
});

test('card set --place: a local fault while waiting for the Home answer keeps both IDs', async t => {
  const { run, breakState, outbox } = fixture(t);
  let posts = 0;
  const result = await run([...placeLast, '--wait', '10'], { stdin: input(card), fetch: async (url, { method }) => {
    if (method !== 'POST') return Response.json({ state: 'active' });
    if (++posts === 2) breakState();
    return Response.json({ seq: 6 + posts }, { status: 201 });
  } });
  assert.equal(result.code, 0);
  assert.equal(posts, 2);
  for (const entry of outbox()) assert.ok(result.stdout.includes(entry.response_waits[0].command_id));
  assert.ok(plainLine(result.stderr, 'corrupt_state'));
});

for (const [fault, state] of [['before', 'not_sent'], ['unreadable', 'unknown']]) for (const wait of [false, true]) test(`a placement whose save failed (${fault})${wait ? ' with a wait' : ''} keeps the ID of the card that was sent`, async t => {
  const { call, outbox, faults, run } = fixture(t);
  faults.push(undefined, fault);
  if (wait) {
    const { code, stdout } = await run(['card', 'set', '--json', '-', '--place', 'last', '--wait', '10'], { stdin: input(card) });
    assert.equal(code, 0);
    assert.ok(stdout.includes(outbox()[0].response_waits[0].command_id));
    return;
  }
  const result = await call(tool('syncky_card_set', { card, place: 'last' }));
  assert.equal(result.code, 0);
  assert.equal(result.state, 'sent');
  assert.equal(outbox().length, 1);
  assert.equal(result.id, outbox()[0].response_waits[0].command_id);
  assert.equal(result.placement.state, state);
  assert.equal(result.placement.local_code, 'local_error');
});
