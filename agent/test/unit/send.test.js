import { confirmNumber } from '../../src/confirm-number.js';
import assert from "node:assert/strict";
import Ajv from "ajv/dist/2020.js";
import { TOOLS } from "../../src/mcp.js";
import { test } from "node:test";
import { createGenericSender, createLocalValidator } from "../../src/send.js";
import { createCipherFiles, updateHomeState } from "../../src/home-state.js";
import { requestWaitExpiry, responseWaitKey } from "../../src/response-waits.js";
import { b64uDecode } from "../../src/encoding.js";
import { loadJson, loadSchemas, loadVectors } from "../../src/protocol-files.js";
import { validateAccessScope, accessEnvelopeSizes } from '../../src/access-scope.js';
import { createOutbox } from '../../src/outbox.js';
import { setup, self, now, identity, keys } from "../support/thin-transport.js";

test('only capable phones receive notification deadlines and downgrades warn the sender', async t => {
  const { home, transport } = setup(t), send = createGenericSender({ home, transport, self, now });
  for (const capable of [false, true]) {
    const to = keys.dev1.member_id;
    updateHomeState(home, state => { state.members[to].actions_seq = 1; state.members[to].actions = capable ? ['notification', 'question'] : ['notification']; });
    const command = { command_id: 'notice', version: 1, op: 'action', type: 'notification', title: 'Ready', expires_at: 1800000000 };
    const receipt = await send({ to, type: 'commands', innerText: JSON.stringify({ v: 1, type: 'commands', commands: [command] }) });
    assert.equal(Boolean(receipt.warning), !capable);
    const entry = createCipherFiles(home, 'outbox').list().find(row => row.msg_id === receipt.msg_id);
    const opened = await transport.receive({ envelope: JSON.parse(entry.body), hubId: identity.hub_id,
      self: { memberId: to, privateKey: b64uDecode(keys.dev1.sk) }, senderKeyOf: () => b64uDecode(keys.agent.pk) });
    assert.equal(opened.inner.commands[0].expires_at, capable ? command.expires_at : undefined);
  }
});

test('a clipboard request reaches the phone under its own permission and waits for the answer', async t => {
  const { home, transport } = setup(t), send = createGenericSender({ home, transport, self, now }), to = keys.dev1.member_id;
  const command = { command_id: 'clip-1', version: 1, op: 'action', type: 'clipboard_read' };
  const message = { to, type: 'commands', innerText: JSON.stringify({ v: 1, type: 'commands', commands: [command] }) };
  for (const actions of [undefined, ['clipboard', 'notification']]) {
    if (actions) updateHomeState(home, state => { state.members[to].actions_seq = 1; state.members[to].actions = actions; });
    await assert.rejects(send(message), { code: 'action_unavailable', detail: 'clipboard_request_off' });
    assert.deepEqual(createCipherFiles(home, 'outbox').list(), []);
  }
  updateHomeState(home, state => { state.members[to].actions = ['clipboard', 'clipboard_read']; });
  const receipt = await send(message);
  const [entry] = createCipherFiles(home, 'outbox').list(), envelope = JSON.parse(entry.body);
  assert.equal(entry.msg_id, receipt.msg_id);
  assert.ok(receipt.warning);
  assert.equal(envelope.feature, 'clipboard_read');
  assert.deepEqual(entry.response_waits.map(wait => wait.command_id), ['clip-1']);
  const opened = await transport.receive({ envelope, hubId: identity.hub_id,
    self: { memberId: to, privateKey: b64uDecode(keys.dev1.sk) }, senderKeyOf: () => b64uDecode(keys.agent.pk) });
  assert.deepEqual(opened.inner.commands, [command]);
});

test('access TTL accepts positive bounded durations and rejects malformed timestamps even without schemas', () => {
  for (const validate of [createLocalValidator(), createLocalValidator(loadSchemas())]) {
    const base = { v: 1, type: 'access_request', request_ref: 'a'.repeat(32), created_at: '2026-11-13T12:00:00Z', read: ['steps'], write: [] };
    for (const ttl of [1, 3600000, 86400000]) assert.doesNotThrow(() => validate({ ...base, expires_at: new Date(Date.parse(base.created_at) + ttl).toISOString().replace('.000Z', 'Z') }));
    for (const patch of [
      ...[0, -1, 86400001].map(ttl => ({ expires_at: new Date(Date.parse(base.created_at) + ttl).toISOString().replace('.000Z', 'Z') })),
      {}, { expires_at: 'invalid' }, { expires_at: 'Infinity' }, { expires_at: null },
      { expires_at: '2026-11-14' }, { created_at: '2026-02-30T12:00:00Z', expires_at: '2026-03-03T12:00:00Z' },
      { created_at: undefined, expires_at: '2026-11-14T12:00:00Z' },
    ]) assert.throws(() => validate({ ...base, ...patch }), { code: 'schema_invalid', detail: 'ttl' });
  }
});

test('shared access validation normalizes lists, enforces catalog/writability/size and stays opt-in for send', async t => {
  const { home, transport } = setup(t), validate = createLocalValidator(loadSchemas());
  const base = { v: 1, type: 'access_request', request_ref: 'a'.repeat(32), created_at: now().toISOString().replace('.000Z', 'Z'),
    expires_at: new Date(now().getTime() + 86400000).toISOString().replace('.000Z', 'Z'), read: ['steps', 'body_mass', 'steps'], write: ['body_mass'] };
  validate(base); assert.deepEqual(base.read, ['body_mass', 'steps']);
  for (const patch of [{ read: ['PRIVATE_CANARY'] }, { write: ['workout'] }, { read: [], write: [] }]) {
    assert.throws(() => validate({ ...base, ...patch }), e => e.code === 'schema_invalid' && !e.message.includes('PRIVATE_CANARY'));
  }
  assert.throws(() => validate({ ...base, write: ['walking_speed', 'body_mass', 'vo2_max'] }),
    { code: 'schema_invalid', message: 'invalid access request: not_writable', detail: 'not_writable', types: ['vo2_max', 'walking_speed'] });
  assert.doesNotThrow(() => validate({ ...base, read: ['walking_speed', 'vo2_max'], write: [] }));
  assert.throws(() => validate({ ...base, read: ['PRIVATE_CANARY'], write: ['walking_speed'] }), e => e.detail === 'unknown_type' && e.types === undefined);
  const vector = loadVectors('pair-uris').cases.find(c => c.name === 'scope_v1_envelope_3_reply_4097');
  const params = new URLSearchParams(new URL(vector.uri).hash.slice(1));
  assert.doesNotThrow(() => validate({ ...base, read: JSON.parse(params.get('read')), write: JSON.parse(params.get('write')) }));
  const send = createGenericSender({ home, transport, self, now });
  const innerText = JSON.stringify({ ...base, read: ['future_type'], write: [] });
  assert.equal((await send({ type: 'access_request', innerText })).state, 'pending');
  await assert.rejects(send({ type: 'access_request', innerText, validate: true }), { code: 'schema_invalid' });
});

test('ordinary request validation budgets extended refusals and aliases beyond the old pairing limit', () => {
  const names = loadJson('types.json').types.map(t => t.name).sort(), validate = createLocalValidator(loadSchemas());
  const base = { v: 1, type: 'access_request', request_ref: 'a'.repeat(32), created_at: now().toISOString().replace('.000Z', 'Z'),
    expires_at: new Date(now().getTime() + 86400000).toISOString().replace('.000Z', 'Z'), write: [] };
  let prior;
  for (let count = 1; count <= names.length; count++) {
    const inner = { ...base, read: names.slice(0, count) }, sizes = accessEnvelopeSizes(inner, { request: inner });
    if (Math.max(...Object.values(sizes)) <= 4096) { prior = inner; continue; }
    assert.ok(prior); assert.doesNotThrow(() => validate(prior));
    assert.equal(validateAccessScope(inner, { maxBytes: 4096 }).ok, true);
    assert.equal(validateAccessScope(inner, { request: inner, maxBytes: 4096 }).detail, 'too_large');
    assert.doesNotThrow(() => validate(inner));
    return;
  }
  assert.fail('expected an extended-reply size boundary within the catalog');
});

test('the every-type access request seals without validation; oversized requests fail before queueing', async t => {
  const { home, transport } = setup(t), send = createGenericSender({ home, transport, self, now, schemas: loadSchemas() });
  const { types, characteristics } = loadJson('types.json'), catalog = [...types, ...characteristics, { name: 'workout' }];
  const inner = { v: 1, type: 'access_request', request_ref: 'a'.repeat(32), created_at: now().toISOString(),
    expires_at: new Date(now().getTime() + 86400000).toISOString(),
    read: catalog.map(t => t.name), write: catalog.filter(t => t.write).map(t => t.name) };
  const queue = createCipherFiles(home, 'outbox');
  for (const validate of [false, true]) {
    await assert.rejects(send({ type: inner.type, innerText: JSON.stringify({ ...inner, reason: 'x'.repeat(100000) }), validate }),
      error => error.code === 'schema_invalid' && error.detail === 'too_large');
    assert.equal(queue.list().length, 0);
  }
  const receipt = await send({ type: inner.type, innerText: JSON.stringify(inner) });
  assert.equal(receipt.state, 'pending');
  const [entry] = queue.list(), bytes = Buffer.byteLength(entry.body);
  assert.ok(bytes > 4096 && bytes <= 131072, 'sealed envelope size outside access lane limits');
  const opened = await transport.receive({ envelope: JSON.parse(entry.body), hubId: identity.hub_id,
    self: { memberId: keys.dev1.member_id, privateKey: b64uDecode(keys.dev1.sk) }, senderKeyOf: () => b64uDecode(keys.agent.pk) });
  assert.ok(opened.inner.read.length === inner.read.length && opened.inner.write.length === inner.write.length, 'sealed request lost catalog types');
});

test('the outbox checks the raw stored body at and above the access cap before E10', async t => {
  const { home, transport } = setup(t), send = createGenericSender({ home, transport, self, now });
  const queue = createCipherFiles(home, 'outbox');
  for (const extra of [0, 1]) {
    const receipt = await send({ type: 'access_request', innerText: '{"type":"access_request"}' });
    const entry = queue.list().find(e => e.msg_id === receipt.msg_id);
    queue.remove(entry.msg_id);
    queue.put({ ...entry, body: entry.body.padEnd(131072 + extra, ' ') });
  }
  let posts = 0;
  const outbox = createOutbox({ home, now, relay: { async postMessage(body) {
    assert.equal(Buffer.byteLength(body), 131072);
    return { seq: ++posts };
  } } });
  await outbox.flush();
  assert.equal(posts, 1);
  const receipts = outbox.receipts();
  assert.equal(receipts.find(e => e.envelope_bytes === 131072).state, 'sent');
  assert.equal(receipts.find(e => e.envelope_bytes === 131073).code, 'payload_too_large');
});

test("generic send queues one sealed unknown control and returns only metadata", async t => {
  const { home, transport } = setup(t);
  const send = createGenericSender({ home, transport, self, now });
  const raw = '{ "type":"future", "v":999, "extra":true }';
  const receipt = await send({ type: "future", innerText: raw, validate: true });
  assert.deepEqual(Object.keys(receipt).sort(), ["kind", "msg_id", "state", "to", "type"].sort());
  const [entry] = createCipherFiles(home, "outbox").list();
  assert.equal(entry.kind, "control"); assert.equal(entry.state, "pending");
  const opened = await transport.receive({ envelope: JSON.parse(entry.body), hubId: identity.hub_id,
    self: { memberId: keys.dev1.member_id, privateKey: b64uDecode(keys.dev1.sk) }, senderKeyOf: () => b64uDecode(keys.agent.pk) });
  assert.equal(opened.innerText, raw);
  await assert.rejects(send({ type: "other", innerText: raw }), { code: "invalid_input" });
});
test("local schemas discover type consts in defs; missing schemas pass; refs never fetch", () => {
  const validate = createLocalValidator(loadSchemas());
  validate({ type: "future", v: 999 });
  validate({ type: "notification", v: 999 });
  validate({ type: "resumed", v: 1 });
  assert.throws(() => validate({ type: "resumed", v: 999 }), { code: "schema_invalid" });
  const hostile = createLocalValidator([{ $id: "https://example.invalid/local", $defs: { future: { properties: { type: { const: "future" } }, $ref: "https://example.invalid/remote" } } }]);
  assert.throws(() => hostile({ type: "future" }), { code: "schema_invalid" });
  hostile({ type: "absent" });
});

test("reminder and calendar schemas validate commands without registering new message types", () => {
  const validate = createLocalValidator(loadSchemas());
  for (const [type, schedule] of [["reminder", { due_date: "2026-12-05" }], ["calendar_event", { date: "2026-12-05" }]]) {
    assert.doesNotThrow(() => validate({ type, v: 999 }));
    const command = { command_id: "item", version: 1, op: "action", type, ...schedule };
    const message = { v: 1, type: "commands", commands: [{ ...command, title: "Ready" }] };
    assert.doesNotThrow(() => validate(message));
    assert.throws(() => validate({ ...message, commands: [command] }), { code: "schema_invalid" });
  }
});

test("unconfirmed and ambiguous recipients cannot be sent to", async t => {
  const { home, transport } = setup(t, { confirmed: false });
  await assert.rejects(createGenericSender({ home, transport, self, now })({ type: "future", innerText: '{"type":"future"}', to: "m_dev_1" }), { code: "target_not_confirmed" });
});

test('generic commands send keeps notification fields and returns the usual data receipt', async t => {
  const { home, transport } = setup(t);
  const send = createGenericSender({ home, transport, self, now, schemas: loadSchemas() });
  const raw = '{ "v":1, "type":"commands", "commands":[{"command_id":"notice","version":2,"op":"action","type":"notification","title":"Ready 🟢","body":"","deliver_at":1e0}] }';
  const receipt = await send({ type: 'commands', innerText: raw, validate: true });
  const [entry] = createCipherFiles(home, 'outbox').list();
  const { confirm_number: number, ...usual } = receipt;
  assert.deepEqual(usual, { msg_id: entry.msg_id, kind: 'data', type: 'commands', to: [keys.dev1.member_id], state: 'pending' });
  assert.equal(number, confirmNumber({ hubId: identity.hub_id, from: self.memberId, commandId: 'notice', version: 2 }));
  assert.deepEqual(entry.response_waits.map(w => [w.command_id, w.version]), [['notice', 2]]);
  const malformed = raw.replace('"body":""', '"body":null');
  await assert.rejects(send({ type: 'commands', innerText: malformed, validate: true }), { code: 'schema_invalid' });
  const rawReceipt = await send({ type: 'commands', innerText: malformed });
  const entries = createCipherFiles(home, 'outbox').list();
  for (const [msgId, expected] of [[receipt.msg_id, raw], [rawReceipt.msg_id, malformed]]) {
    const envelope = JSON.parse(entries.find(item => item.msg_id === msgId).body);
    const opened = await transport.receive({ envelope, hubId: identity.hub_id,
      self: { memberId: keys.dev1.member_id, privateKey: b64uDecode(keys.dev1.sk) }, senderKeyOf: () => b64uDecode(keys.agent.pk) });
    assert.equal(opened.innerText, expected);
  }
});


test('scope release validation returns safe details before queue admission even without validate', async t => {
  const { home, transport } = setup(t), send = createGenericSender({ home, transport, self, now });
  for (const [patch, detail] of [[{ read: null }, 'malformed'], [{}, 'empty'], [{ read: ['PRIVATE_CANARY'] }, 'unknown_type'], [{ write: ['vo2_max'] }, 'not_writable']]) {
    await assert.rejects(send({ type: 'scope_release', innerText: JSON.stringify({ v: 1, type: 'scope_release', read: [], write: [], ...patch }) }), e => e.code === 'schema_invalid' && e.detail === detail && !e.message.includes('PRIVATE_CANARY'));
  }
  assert.equal(createCipherFiles(home, 'outbox').list().length, 0);
});

const mcpResult = new Ajv({ strict: false, validateFormats: false }).compile(TOOLS.find(tool => tool.name === 'syncky_send').outputSchema);
const accessRequest = patch => JSON.stringify({ v: 1, type: 'access_request', request_ref: 'b'.repeat(32), created_at: now().toISOString().replace('.000Z', 'Z'),
  expires_at: new Date(now().getTime() + 86400000).toISOString().replace('.000Z', 'Z'), read: [], write: [], ...patch });
const grant = (home, scope, extra = {}) => updateHomeState(home, s => Object.assign(s.members[keys.dev1.member_id], { scope: { ...scope, seq: 1 } }, extra));

test('a read request the synced scope already covers is answered locally and nothing is queued', async t => {
  const { home, transport } = setup(t), send = createGenericSender({ home, transport, self, now, schemas: loadSchemas() });
  grant(home, { read: ['body_mass', 'heart_rate'], write: 'none' });
  const result = await send({ type: 'access_request', innerText: accessRequest({ read: ['heart_rate'] }), validate: true });
  assert.equal(result.state, 'answered_locally'); assert.equal(result.msg_id, undefined);
  assert.deepEqual(result.access_reply.read, [{ type: 'heart_rate', outcome: 'allowed' }]);
  assert.equal(result.access_reply.outcome, 'resolved'); assert.equal(result.access_reply.request_ref, 'b'.repeat(32));
  assert.doesNotThrow(() => createLocalValidator(loadSchemas())(result.access_reply));
  assert.equal(mcpResult(result), true, JSON.stringify(mcpResult.errors));
  assert.equal(createCipherFiles(home, 'outbox').list().length, 0);
  const repeat = await send({ type: 'access_request', innerText: accessRequest({ request_ref: 'e'.repeat(32), read: ['heart_rate'] }), validate: true });
  assert.equal(repeat.state, 'pending', 'a repeat within the hour must reach the phone');
  const hourLater = createGenericSender({ home, transport, self, now: () => new Date(now().getTime() + 3600000), schemas: loadSchemas() });
  const later = { ...JSON.parse(accessRequest({ request_ref: 'f'.repeat(32), read: ['heart_rate'] })) };
  later.created_at = new Date(now().getTime() + 3600000).toISOString().replace('.000Z', 'Z');
  later.expires_at = new Date(now().getTime() + 7200000).toISOString().replace('.000Z', 'Z');
  assert.equal((await hourLater({ type: 'access_request', innerText: JSON.stringify(later), validate: true })).state, 'answered_locally');
});

test('a mixed request sends only what the scope does not cover', async t => {
  const { home, transport } = setup(t), send = createGenericSender({ home, transport, self, now, schemas: loadSchemas() });
  grant(home, { read: ['heart_rate'], write: ['body_mass'] });
  const result = await send({ type: 'access_request', innerText: accessRequest({ read: ['heart_rate', 'steps'], write: ['body_mass'] }), validate: true });
  assert.equal(result.state, 'pending');
  assert.deepEqual(result.answered_locally, { read: [{ type: 'heart_rate', outcome: 'allowed' }], write: [] });
  const [entry] = createCipherFiles(home, 'outbox').list();
  const opened = await transport.receive({ envelope: JSON.parse(entry.body), hubId: identity.hub_id,
    self: { memberId: keys.dev1.member_id, privateKey: b64uDecode(keys.dev1.sk) }, senderKeyOf: () => b64uDecode(keys.agent.pk) });
  assert.deepEqual([opened.inner.read, opened.inner.write], [['steps'], ['body_mass']]);
  assert.deepEqual(entry.response_waits[0].read, ['steps']);
});

test('requests the agent cannot judge still reach the phone: scope "all", a type being released, no scope yet', async t => {
  const { home, transport } = setup(t), send = createGenericSender({ home, transport, self, now, schemas: loadSchemas() });
  const queued = () => createCipherFiles(home, 'outbox').list().length;
  const ask = async ref => (await send({ type: 'access_request', innerText: accessRequest({ request_ref: ref.repeat(32), read: ['heart_rate'] }), validate: true })).state;
  assert.equal(await ask('1'), 'pending');
  grant(home, { read: 'all', write: 'none' });
  assert.equal(await ask('2'), 'pending');
  grant(home, { read: ['heart_rate'], write: 'none' }, { scope_release: { msg_id: '01937b4a-0000-7000-8000-000000000001', read: ['heart_rate'], write: [], requested_at: now().getTime(), state: 'pending' } });
  assert.equal(await ask('3'), 'pending');
  assert.equal(queued(), 3);
});

test('a diagnostics request is sent while the phone holds an earlier one, because the phone applies that limit', async t => {
  const { home, transport } = setup(t);
  const at = now().getTime(), held = { kind: 'diagnostics', member_id: keys.dev1.member_id, public_key: keys.dev1.pk, request_ref: 'c'.repeat(32),
    opened_at: at - 60000, state: 'awaiting_user', awaiting_user_at: at - 30000, original_expires_at: at + 3600000, phone_expires_at: at + 3600000,
    expires_at: requestWaitExpiry(at + 3600000, at + 3600000) };
  updateHomeState(home, s => { s.transport.response_waits = { [responseWaitKey(held)]: held }; });
  const request = JSON.stringify({ v: 1, type: 'diagnostics_request', request_ref: 'd'.repeat(32), created_at: now().toISOString(),
    expires_at: new Date(at + 86400000).toISOString() });
  const receipt = await createGenericSender({ home, transport, self, now })({ type: 'diagnostics_request', innerText: request });
  assert.equal(receipt.state, 'pending');
  assert.equal(mcpResult(receipt), true, JSON.stringify(mcpResult.errors));
  assert.equal(createCipherFiles(home, 'outbox').list().length, 1);
});
