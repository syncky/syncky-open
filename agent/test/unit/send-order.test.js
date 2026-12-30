import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cipherEntries, createCipherFiles } from '../../src/home-state.js';
import { createOutbox } from '../../src/outbox.js';
import { loadVectors } from '../../src/protocol-files.js';
import { createGenericSender } from '../../src/send.js';
import { now, self, setup } from '../support/thin-transport.js';

const body = loadVectors('card-format').cases.find(c => c.outcome === 'accepted' && c.card).card;
const item = 'a'.repeat(32), otherItem = 'b'.repeat(32);
const action = (type, fields) => ({ op: 'action', type, ...fields });
const cardSet = (id, revision = 1) => action('card', { card: { ...body, id, revision } });
const cardRemove = (id, revision = 2) => action('card', { remove: { id, revision } });
const home = (...changes) => action('home', { changes });
const goal = widget => home({ op: 'add', widget });
const edit = (title, reference = item) => action('reminder', { item: reference, title });
const alarm = action('alarm', { label: 'Tea', at: now().getTime() / 1000 + 600 });
const healthWrite = { op: 'write', type: 'water', value: 200 };

function phone(t, refuse = () => {}) {
  const { home: dir, transport } = setup(t), names = new Map(), posts = [], accepted = [];
  let at = now().getTime();
  const clock = () => new Date(at);
  return {
    dir, posts, accepted,
    async queue(name, command, dependsOn, beforeSave) {
      const sealing = { ...transport, async sealMessage(message) {
        const envelope = await transport.sealMessage(message);
        await beforeSave?.();
        return envelope;
      } };
      const receipt = await createGenericSender({ home: dir, transport: sealing, self, now: clock })({ type: 'commands', dependsOn,
        innerText: JSON.stringify({ v: 1, type: 'commands', commands: [{ command_id: name, version: 1, ...command }] }) });
      names.set(receipt.msg_id, name);
      return receipt.msg_id;
    },
    async pass(ms = 0) {
      at += ms;
      await createOutbox({ home: dir, now: clock, maxAttempts: 2, relay: { postMessage: async envelope => {
        const name = names.get(JSON.parse(envelope).msg_id);
        posts.push(name);
        const error = await refuse(name, posts.filter(post => post === name).length);
        if (error) throw error;
        accepted.push(name);
        return { seq: posts.length };
      } } }).flush();
    },
    lease: (id, ms) => createCipherFiles(dir, 'outbox').update(id, { lease_owner: 'other', lease_until: at + ms }),
    state: id => cipherEntries(dir, 'outbox').find(entry => entry.msg_id === id).state,
  };
}
const failOnce = (name, attempt) => name === 'first' && attempt === 1 ? { status: 503 } : undefined;

for (const [loss, first, second] of [
  ['a removed new card does not stay on the phone', cardSet('daily'), cardRemove('daily')],
  ['the older of two Home changes does not win', goal('today'), goal('steps')],
  ['the older of two edits of one reminder does not win', edit('Old'), edit('New')],
]) test(`after a failed send ${loss}`, async t => {
  const { queue, pass, posts, accepted } = phone(t, failOnce);
  await queue('first', first);
  await pass();
  await queue('second', second);
  await pass();
  assert.deepEqual(posts, ['first']);
  await pass(2000);
  await pass(60000);
  assert.deepEqual(accepted, ['first', 'second']);
});

for (const [kind, first, others] of [
  ['card', cardSet('daily'), { card: cardSet('weekly'), look: home({ op: 'status' }), alarm, healthWrite }],
  ['reminder edit', edit('Old'), { edit: edit('Other', otherItem), card: cardSet('daily'), alarm, healthWrite }],
]) test(`an alarm, a Health write and other objects do not wait behind a failing ${kind}`, async t => {
  const { queue, pass, accepted } = phone(t, failOnce);
  await queue('first', first);
  await pass();
  for (const [name, command] of Object.entries(others)) await queue(name, command);
  await pass();
  assert.deepEqual([...accepted].sort(), Object.keys(others).sort());
});

for (const [end, error, wait] of [['refused', { status: 403, code: 'feature_off' }, 0], ['given up', { status: 503 }, 2000]]) {
  test(`a command still arrives when the one before it was ${end}`, async t => {
    const { queue, pass, accepted, state } = phone(t, name => name === 'first' ? error : undefined);
    const first = await queue('first', goal('today'));
    await queue('second', goal('steps'));
    await pass();
    await pass(wait);
    await pass();
    assert.equal(state(first), 'failed');
    assert.deepEqual(accepted, ['second']);
  });
}

test('a removal waits while another process is still sending the card', async t => {
  const { queue, pass, accepted, posts, lease } = phone(t);
  const first = await queue('first', cardSet('daily'));
  await queue('second', cardRemove('daily'));
  lease(first, 30000);
  await pass();
  assert.deepEqual(posts, []);
  await pass(30000);
  assert.deepEqual(accepted, ['first', 'second']);
});

test('a removal goes out at once when another process has just sent the card', async t => {
  let first;
  const { queue, pass, dir, posts } = phone(t, name => {
    if (name === 'early') createCipherFiles(dir, 'outbox').update(first, { state: 'sent', seq: 9 });
  });
  await queue('early', cardSet('weekly'));
  first = await queue('first', cardSet('daily'));
  await queue('second', cardRemove('daily'));
  await pass();
  assert.deepEqual(posts, ['early', 'second']);
});

test('a removal does not overtake a card that another process saves during the pass', async t => {
  const sealed = Promise.withResolvers(), release = Promise.withResolvers();
  let first;
  const { queue, pass, accepted } = phone(t, async name => {
    if (name !== 'early') return;
    release.resolve();
    await first;
  });
  await queue('early', cardSet('weekly'));
  first = queue('first', cardSet('daily'), undefined, () => { sealed.resolve(); return release.promise; });
  await sealed.promise;
  await queue('second', cardRemove('daily'));
  await pass();
  assert.deepEqual(accepted, ['early']);
  await pass();
  assert.deepEqual(accepted, ['early', 'first', 'second']);
});

test('the newest card arrives in the first pass after a long outage', async t => {
  let down = true;
  const { queue, pass, accepted, dir } = phone(t, () => down ? { status: 0, code: 'timeout' } : undefined);
  for (let revision = 1; revision <= 6; revision++) {
    await queue(`v${revision}`, cardSet('daily', revision));
    await pass(20000);
  }
  down = false;
  await pass(20000);
  assert.equal(accepted.at(-1), 'v6');
  assert.equal(cipherEntries(dir, 'outbox').some(entry => entry.state === 'pending'), false);
});

test('a Home change keeps its place behind a card placement that waits for its card', async t => {
  const { queue, pass, accepted } = phone(t, failOnce);
  const first = await queue('first', cardSet('daily'));
  await pass();
  await queue('placement', goal('card:daily'), first);
  await queue('change', goal('today'));
  await queue('update', cardSet('daily', 2));
  await queue('unrelated', cardSet('weekly'));
  await pass();
  assert.deepEqual(accepted, ['unrelated']);
  await pass(2000);
  assert.deepEqual(accepted, ['unrelated', 'first', 'placement', 'change', 'update']);
});

test('a command the agent does not know is still sent', async t => {
  const { queue, pass, accepted } = phone(t);
  await queue('unknown', { op: 'future', type: 'card' });
  await queue('other', { op: 'future', type: 'home' });
  await pass();
  assert.deepEqual(accepted, ['unknown', 'other']);
});

test('the queue file does not name the card or the edited item', async t => {
  const { queue, dir } = phone(t);
  await queue('one', cardSet('daily'));
  await queue('two', edit('New'));
  const entries = cipherEntries(dir, 'outbox');
  assert.deepEqual(entries.map(entry => entry.order_keys.length), [1, 1]);
  for (const entry of entries) assert.doesNotMatch(JSON.stringify({ ...entry, body: '' }), new RegExp(`daily|${item}`));
});
