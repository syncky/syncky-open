import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ask, remind, REMINDER_WAIT_MS } from '../../src/ask.js';
import { parseArgs } from '../../src/cli.js';
import { MAX_REPLY_TEXT_BYTES } from '../../src/home-limits.generated.js';
import { createCipherFiles, updateHomeState } from '../../src/home-state.js';
import { loadSchemas } from '../../src/protocol-files.js';
import { activateResponseWaits } from '../../src/response-waits.js';
import { createGenericSender } from '../../src/send.js';
import { createThinInbound } from '../../src/thin-inbound.js';
import { delivery, keys, now, self, setup } from '../support/thin-transport.js';

function fixture(t) {
  const { home, transport } = setup(t);
  const sender = createGenericSender({ home, transport, self, now, schemas: loadSchemas() });
  const send = async ({ inner, ...options }) => sender({ ...options, innerText: JSON.stringify(inner) });
  return { home, transport, send };
}

test('ask refuses phones without question support before queuing', async t => {
  const runtime = fixture(t);
  await assert.rejects(ask(runtime, 'Ready?', { text: true }, { now }), { code: 'action_unavailable', detail: 'question_off' });
  assert.equal(createCipherFiles(runtime.home, 'outbox').list().length, 0);
});

for (const expired of [false, true]) test(expired ? 'ask reports expired' : 'ask waits for both the selected option and final ack', async t => {
  const runtime = fixture(t), { home, transport } = runtime;
  updateHomeState(home, state => Object.assign(state.members[keys.dev1.member_id], { actions: ['notification', 'question'], actions_seq: 1 }));
  const inbound = createThinInbound({ home, transport, self, now });
  let calls = 0;
  let abortFirstPoll = !expired;
  runtime.poller = { async once() {
    if (abortFirstPoll) {
      abortFirstPoll = false;
      throw new DOMException('Poll timed out', 'AbortError');
    }
    const [entry] = createCipherFiles(home, 'outbox').list();
    assert.equal(JSON.parse(entry.body).feature, 'notification');
    const { command_id, version } = entry.response_waits[0];
    if (++calls === 1) {
      updateHomeState(home, state => activateResponseWaits(state, [{ ...entry, state: 'sent', sent_at: now().toISOString() }], now().getTime()));
      if (!expired) {
        await inbound.receive(await delivery(transport, 2, { v: 1, type: 'question_answer', command_id, version,
          answered_at: Math.floor(now().getTime() / 1000), option: { index: 2, label: 'Later' } }));
        return;
      }
    }
    assert.ok(calls <= 2);
    const ack = expired ? { status: 'rejected', reason: 'invalid', detail: 'expired' } : { status: 'applied' };
    await inbound.receive(await delivery(transport, 3, { v: 1, type: 'sync', acks: [{ command_id, version, ...ack }] }));
  } };
  const { flags } = parseArgs(['ask', 'Ready?', '--option', 'Yes', '--option', 'Later', '--text', '--expires-in', '30m', '--wait']);
  const result = await ask(runtime, 'Ready?', flags, { now, sleep: async () => {} });
  assert.equal(result.state, expired ? 'expired' : 'answered');
  if (!expired) assert.deepEqual(result.answer.option, { index: 2, label: 'Later' });
});
test('ask accepts many options within the reply byte budget and refuses oversized, repeated or blank labels', async t => {
  const runtime = fixture(t);
  updateHomeState(runtime.home, state => Object.assign(state.members[keys.dev1.member_id], { actions: ['notification', 'question'], actions_seq: 1 }));
  const options = Array.from({ length: 6 }, (_, i) => `Option number ${i + 1} with a label longer than the earlier limit`);
  const label = 'é'.repeat(Math.floor(MAX_REPLY_TEXT_BYTES / 2)) + 'x'.repeat(MAX_REPLY_TEXT_BYTES % 2);
  options.push(label);
  const title = 'A question title that runs well past the hundred characters the agent used to allow for a single question';
  const result = await ask(runtime, title, { option: options }, { now });
  assert.equal(result.state, 'pending');
  const [entry] = createCipherFiles(runtime.home, 'outbox').list();
  assert.equal(entry.response_waits.length, 1);
  for (const option of [[...options, options[0]], ['Yes', ' '], ['Yes', label + 'x']]) {
    await assert.rejects(ask(runtime, 'Ready?', { option }, { now }), { code: 'invalid_input', detail: 'bad_question' });
  }
});

for (const reply of [true, false]) test(reply ? 'remind waits for the Reminders ack' : 'remind times out without resending', async t => {
  const runtime = fixture(t), { home, transport, send } = runtime;
  updateHomeState(home, state => Object.assign(state.members[keys.dev1.member_id], { actions: ['reminder'], actions_seq: 1 }));
  const inbound = createThinInbound({ home, transport, self, now });
  let elapsed = 0, sends = 0;
  runtime.send = args => {
    sends++;
    const [command] = args.inner.commands;
    assert.equal(command.type, 'reminder');
    assert.equal(command.due_date, '2027-01-03');
    return send(args);
  };
  runtime.poller = { async once({ deadline }) {
    assert.equal(deadline, now().getTime() + REMINDER_WAIT_MS);
    if (!reply) { elapsed = REMINDER_WAIT_MS - 1; return; }
    const [entry] = createCipherFiles(home, 'outbox').list();
    const { command_id, version } = entry.response_waits[0];
    updateHomeState(home, state => activateResponseWaits(state, [{ ...entry, state: 'sent', sent_at: now().toISOString() }], now().getTime()));
    await inbound.receive(await delivery(transport, 2, { v: 1, type: 'sync', acks: [{ command_id, version, status: 'applied' }] }));
  } };
  const { flags } = parseArgs(['remind', 'Groceries', '--due-date', '2027-01-03']);
  const result = await remind(runtime, 'Groceries', flags, { now: () => new Date(now().getTime() + elapsed), sleep: async ms => { elapsed += ms; } });
  assert.equal(result.state, reply ? 'applied' : 'no_answer');
  assert.equal(sends, 1);
  if (!reply) assert.equal(elapsed, REMINDER_WAIT_MS);
});
