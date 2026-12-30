import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { formatTimestamp } from '../../src/encoding.js';
import { cipherEntries, updateHomeState } from '../../src/home-state.js';
import { INBOX_RETENTION_MS } from '../../src/inbox.js';
import { createThinPairing } from '../../src/thin-pairing.js';
import { askOutputs } from '../support/ask-output.js';
import { commandReceiveHome } from '../support/command-phone.js';
import { keys } from '../support/thin-transport.js';

const MINUTE = 60000, DAY = 86400000, START = Date.parse('2026-11-05T12:00:00Z');
const chosen = { index: 2, label: 'Green' };
const question = ['ask', 'Which one?', '--option', 'Blue', '--option', 'Green', '--text'];

function fixture(t) {
  const phone = commandReceiveHome(t);
  updateHomeState(phone.home, state => Object.assign(state.members[keys.dev1.member_id], { actions: ['notification', 'question'], actions_seq: 1 }));
  let seq = 10, elapsed = 0;
  const asked = () => cipherEntries(phone.home, 'outbox').at(-1).response_waits[0].command_id;
  const advance = ms => { elapsed += ms; phone.advance(ms); };
  const at = () => START + elapsed;
  return { ...phone, advance, asked, at,
    answer: id => phone.deliverInner(++seq, { v: 1, type: 'question_answer', command_id: id, version: 1,
      answered_at: Math.floor(at() / 1000), option: chosen }),
    ack: (id, fields) => phone.deliver(++seq, [{ command_id: id, version: 1, ...fields }]),
    async ask() {
      assert.equal((await phone.run(question)).code, 0);
      return asked();
    },
    async receive() {
      advance(6 * MINUTE);
      assert.equal((await phone.run(['receive', '--once'])).code, 0);
    },
    async result(id) {
      const { code, stdout } = await phone.run(['ask', '--result', id, '--json']);
      assert.equal(code, 0);
      return JSON.parse(stdout);
    } };
}

for (const json of [false, true]) test(`ask --wait${json ? ' --json' : ''}: the ID is out before the question goes to the relay`, async t => {
  const phone = fixture(t), written = [], stop = new AbortController();
  let atPost;
  await phone.run([...question, '--wait', ...(json ? ['--json'] : [])], { signal: stop.signal, sleep: async () => stop.abort(),
    stderr: { write: text => written.push(text) },
    fetch: async (url, { method }) => {
      if (method !== 'POST') return Response.json({ messages: [], next_after: 0, has_more: false });
      atPost ??= written.join('');
      return Response.json({ seq: 2 }, { status: 201 });
    } });
  const command_id = phone.asked(), lines = atPost.trim().split('\n');
  if (json) assert.deepEqual(lines.map(line => JSON.parse(line)).filter(line => line.command_id), [{ command_id, version: 1 }]);
  else assert.equal(lines.filter(line => line.endsWith(command_id)).length, 1);
});

test('a finished ask --wait keeps the ID off stdout, and an ask without --wait adds nothing', async t => {
  const phone = fixture(t);
  const waited = await phone.run([...question, '--wait'], { sleep: async ms => {
    phone.advance(ms);
    if (phone.queries.length === 1) await phone.answer(phone.asked());
    if (phone.queries.length === 2) await phone.ack(phone.asked(), { status: 'applied' });
  } });
  assert.equal(waited.stdout.trim().split('\n').length, 1);
  assert.ok(waited.stdout.includes(chosen.label));
  assert.equal(waited.stdout.includes(phone.asked()), false);
  assert.ok(waited.stderr.includes(phone.asked()));
  const plain = await phone.run(question);
  assert.equal(plain.stdout.trim().split('\n').length, 1);
  assert.equal(plain.stderr.includes(JSON.parse(plain.stdout).command_id), false);
});

test('an answer that comes after the wait was stopped is found by ID, again and again', async t => {
  const phone = fixture(t), stop = new AbortController();
  await phone.run([...question, '--wait'], { signal: stop.signal, sleep: async () => stop.abort() });
  const id = phone.asked(), sent = phone.posts.length;
  phone.advance(MINUTE);
  await phone.answer(id);
  const found = await phone.run(['ask', '--result', id]);
  assert.ok(found.stdout.includes(chosen.label));
  assert.equal(found.stderr.includes(chosen.label), false);
  await phone.ack(id, { status: 'applied' });
  await phone.receive();
  phone.advance(DAY);
  await phone.receive();
  for (let i = 0; i < 2; i++) {
    const result = await phone.result(id);
    assert.equal(result.state, 'answered');
    assert.deepEqual(result.answer.option, chosen);
  }
  assert.equal(phone.posts.length, sent);
});

test('an expired question is told as expired, and later as ended, never as waiting', async t => {
  const phone = fixture(t), id = await phone.ask();
  await phone.ack(id, { status: 'rejected', reason: 'invalid', detail: 'expired' });
  await phone.receive();
  assert.equal((await phone.run(['ask', '--result', id])).stdout, 'expired\n');
  phone.advance(20 * MINUTE);
  await phone.receive();
  assert.equal((await phone.result(id)).state, 'no_answer');
});

test('a refused question names the refusal', async t => {
  const phone = fixture(t), id = await phone.ask();
  await phone.ack(id, { status: 'rejected', reason: 'type_not_allowed', detail: 'pending_limit' });
  await phone.receive();
  const result = await phone.result(id);
  assert.equal(result.state, 'refused');
  assert.equal(result.outcome.detail, 'pending_limit');
});

test('a question on a phone that has not reported still waits after the first quarter of an hour', async t => {
  const phone = fixture(t), id = await phone.ask();
  phone.advance(30 * MINUTE);
  assert.equal((await phone.result(id)).state, 'waiting');
  phone.advance(8 * DAY);
  assert.equal((await phone.result(id)).state, 'no_answer');
});

test('a question held on the phone waits until its deadline has passed', async t => {
  const phone = fixture(t), id = await phone.ask();
  await phone.ack(id, { status: 'awaiting_user', held_until: formatTimestamp(phone.at() + 60 * MINUTE) });
  await phone.receive();
  phone.advance(30 * MINUTE);
  assert.equal((await phone.result(id)).state, 'waiting');
  phone.advance(60 * MINUTE);
  assert.equal((await phone.result(id)).state, 'no_answer');
});

test('a final ack that overtakes the answer does not end the question', async t => {
  const phone = fixture(t), id = await phone.ask();
  await phone.ack(id, { status: 'applied' });
  await phone.receive();
  assert.equal((await phone.result(id)).state, 'waiting');
});

test('an unknown ID, or the ID of another request, is not taken for a waiting question', async t => {
  const phone = fixture(t);
  assert.equal((await phone.result('never-asked')).state, 'unknown');
  await phone.send();
  assert.equal((await phone.result('write-1')).state, 'unknown');
});

test('with two phones the ID alone finds the question', async t => {
  const phone = fixture(t), pairing = createThinPairing(phone.home, { now: () => new Date(phone.at()) });
  const id = await phone.ask();
  pairing.join({ member_id: keys.dev2.member_id, public_key: keys.dev2.pk, role: 'device' }, { verified: true });
  updateHomeState(phone.home, state => { const member = state.members[keys.dev2.member_id]; member.state = 'confirmed'; delete member.confirmation; });
  const result = await phone.result(id);
  assert.equal(result.state, 'waiting');
  assert.equal(result.member_id, keys.dev1.member_id);
});

test('--result together with a question is refused and asks nobody', async t => {
  const phone = fixture(t);
  assert.equal((await phone.run([...question, '--result', 'never-asked'])).code, 1);
  assert.equal(phone.posts.length, 0);
});

test('a question that ran out its own short time is ended, also when the phone never reported', async t => {
  const phone = fixture(t);
  assert.equal((await phone.run([...question, '--expires-in', '10m'])).code, 0);
  const id = phone.asked();
  phone.advance(15 * MINUTE);
  assert.equal((await phone.result(id)).state, 'waiting');
  phone.advance(6 * MINUTE);
  assert.equal((await phone.result(id)).state, 'no_answer');
});

test('a first ack that comes hours later still tells the outcome', async t => {
  const phone = fixture(t), id = await phone.ask();
  phone.advance(5 * 60 * MINUTE);
  await phone.ack(id, { status: 'rejected', reason: 'invalid', detail: 'expired' });
  await phone.receive();
  assert.equal((await phone.result(id)).state, 'expired');
});

test('ask --wait returns an answer whose only ack comes hours later', async t => {
  const phone = fixture(t);
  let step = 0;
  const { stdout } = await phone.run([...question, '--wait'], { sleep: async ms => {
    phone.advance(++step === 1 ? 5 * 60 * MINUTE : Math.max(ms, 10 * MINUTE));
    if (step === 1) await phone.answer(phone.asked());
    if (step === 2) await phone.ack(phone.asked(), { status: 'applied' });
    assert.ok(step < 20);
  } });
  assert.ok(stdout.includes(chosen.label));
});

test('ask --wait returns an answer that its last look at the relay brought', async t => {
  const phone = fixture(t);
  let step = 0;
  const { stdout } = await phone.run([...question, '--expires-in', '1m', '--wait'], { sleep: async ms => {
    phone.advance(++step === 1 ? MINUTE : step === 2 ? 10 * MINUTE - 2000 : ms);
    if (step === 1) await phone.answer(phone.asked());
    if (step === 2) await phone.ack(phone.asked(), { status: 'applied' });
  } });
  assert.ok(stdout.includes(chosen.label));
});

test('a plain notification is not taken for a waiting question', async t => {
  const phone = fixture(t);
  await phone.sendInner({ type: 'commands', commands: [{ command_id: 'note-1', version: 1, op: 'action', type: 'notification', title: 'Done' }] });
  assert.equal((await phone.result('note-1')).state, 'unknown');
});

test('the end of a question is known after many later requests', async t => {
  const phone = fixture(t);
  assert.equal((await phone.run([...question, '--expires-in', '10m'])).code, 0);
  const id = phone.asked();
  for (let i = 0; i < 101; i++) {
    await phone.sendInner({ type: 'commands', commands: [{ command_id: `note-${i}`, version: 1, op: 'action', type: 'notification', title: 'Done' }] });
  }
  assert.equal(cipherEntries(phone.home, 'outbox').some(entry => entry.question), false);
  assert.equal((await phone.result(id)).state, 'waiting');
  assert.equal((await phone.result('note-0')).state, 'unknown');
  phone.advance(21 * MINUTE);
  assert.equal((await phone.result(id)).state, 'no_answer');
});

test('ask without pages prints what the version before pages printed', async t => {
  // Recorded by running test/support/ask-output.js with the sources before pages.
  const { refused_later, ...same } = await askOutputs(t);
  assert.deepEqual(same, JSON.parse(readFileSync(new URL('../fixtures/ask-output.json', import.meta.url))));
  // The one wanted difference: the recorded version waits to the end of the question and says no_answer.
  assert.equal(JSON.parse(refused_later.stdout).state, 'failed');
});

test('an answer is found as long as the inbox keeps it, and not after that', async t => {
  const phone = fixture(t), id = await phone.ask();
  phone.advance(MINUTE);
  await phone.answer(id);
  await phone.receive();
  phone.advance(INBOX_RETENTION_MS - DAY);
  await phone.receive();
  assert.deepEqual((await phone.result(id)).answer.option, chosen);
  phone.advance(DAY);
  await phone.receive();
  const { state, answer } = await phone.result(id);
  assert.notEqual(state, 'answered');
  assert.equal(answer, undefined);
});
