import { errorHint } from "../../src/error-guidance.js";
import { createGenericSender } from "../../src/send.js";
import { createOutbox } from "../../src/outbox.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { createThinInbound, THIN_HELD_LIMITS } from "../../src/thin-inbound.js";
import { MAX_MESSAGE_SEQ } from "../../src/transport-time.js";
import { createInbox, inboxCursor } from "../../src/inbox.js";
import { createCipherFiles, readHomeState, updateHomeState } from "../../src/home-state.js";
import { pairProof } from "../../src/pair-code.js";
import { acquireHomeLock, atomicPrivateWrite } from "../../src/protected-files.js";
import { b64uDecode } from "../../src/encoding.js";
import { MAX_ANSWER_BYTES } from "../../src/thin-transport.js";
import { localStatus, readInbox } from "../../src/runtime.js";
import { loadVectors } from "../../src/protocol-files.js";
import { diskFailure, syncTrace } from "../support/thin-home.js";
import { setup, delivery, identity, self, now, keys, messageId } from "../support/thin-transport.js";
import { scopedRequest, pairingId, resolvedReply } from '../support/pairing-scope.js';

test('held pairing reply resolves only after confirmation and survives duplicate inbox replay and restart', async t => {
  const { home, transport, pairing } = setup(t, { confirmed: false }); scopedRequest(home);
  const message = await delivery(transport, 1, resolvedReply());
  const inbound = () => createThinInbound({ home, transport, self, now });
  assert.equal((await inbound().receive(message)).status, 'held');
  assert.equal(readHomeState(home).pairings[pairingId].access.state, 'awaiting');
  pairing.confirmFingerprint('m_dev_1', readHomeState(home).members.m_dev_1.fingerprint);
  await inbound().releaseHeld();
  const access = readHomeState(home).pairings[pairingId].access;
  assert.equal(access.state, 'resolved'); assert.deepEqual(access.outcomes, { read: resolvedReply().read, write: resolvedReply().write });
  assert.equal(readHomeState(home).members.m_dev_1.scope, undefined);
  await inbound().receive(message);
  assert.deepEqual(readHomeState(home).pairings[pairingId].access, access);
  assert.equal(createInbox(home).read().filter(r => r.type === 'access_reply').length, 1);
  updateHomeState(home, s => { const pending = s.pairings[pairingId].access; pending.state = 'awaiting'; delete pending.outcomes; delete pending.decided_at; });
  assert.equal((await inbound().receive(message)).status, 'duplicate');
  assert.equal(readHomeState(home).pairings[pairingId].access.state, 'awaiting');
  assert.equal(readHomeState(home).pairings[pairingId].access.outcomes, undefined);
  assert.equal(createInbox(home).read().filter(r => r.type === 'access_reply').length, 1);
  await inbound().receive(await delivery(transport, 2, { type: 'sync', scope: { read: 'none', write: ['body_mass'] } }));
  assert.deepEqual(readHomeState(home).members.m_dev_1.scope, { read: 'none', write: ['body_mass'], seq: 2 });
});

test('v2 proof releases an earlier held access reply in the same receive round', async t => {
  const { home, transport } = setup(t, { confirmed: false }); scopedRequest(home);
  const proof = pairProof('AAECAwQFBgcICQoLDA0ODw', keys.agent.pk, keys.dev1.pk);
  updateHomeState(home, s => { s.members.m_dev_1.pair_proof = proof; });
  const inbound = createThinInbound({ home, transport, self, now });
  assert.equal((await inbound.receive(await delivery(transport, 1, resolvedReply()))).status, 'held');
  assert.equal((await inbound.receive(await delivery(transport, 2, { v: 1, type: 'pair_proof', proof }))).status, 'stored');
  assert.equal(readHomeState(home).pairings[pairingId].access.state, 'resolved');
  assert.deepEqual(createInbox(home).read().map(r => r.type), ['pair_proof', 'access_reply']);
  assert.equal(createCipherFiles(home, 'held').list().length, 0);
});

test("sync reports the latest usable actions in status and keeps each report in the inbox", async t => {
  const { home, transport } = setup(t);
  const inbound = () => createThinInbound({ home, transport, self, now });
  const status = () => localStatus(home, { status: () => ({}) }).members.find(member => member.member_id === keys.dev1.member_id);
  const receive = async (seq, fields = {}) =>
    inbound().receive(await delivery(transport, seq, { v: 1, type: "sync", ...fields }));

  assert.equal(status().actions, undefined);
  await receive(1, { actions: ["notification"] });
  await receive(2);
  await receive(3, { actions: ["notification", "notification"] });
  assert.deepEqual(status().actions, ["notification"]);
  await inbound().receive(await delivery(transport, 5, { v: 1, type: "sync", actions: [] },
    { msgId: "01a1ab94-8601-7000-8000-000000000005" }));
  await receive(4, { actions: ["notification"] });
  assert.deepEqual(status().actions, []);
  const newer = await delivery(transport, 13, { v: 1, type: "sync", actions: ["notification"] },
    { msgId: "01a1ab94-8602-7000-8000-000000000013" });
  await inbound().receive({ ...newer, seq: 2 });
  assert.deepEqual(status().actions, ["notification"]);
  assert.equal(readHomeState(home).members.m_dev_1.actions_msg_id, newer.msg_id);
  updateHomeState(home, s => { s.members.m_dev_1.actions_seq = Number.MAX_SAFE_INTEGER; delete s.members.m_dev_1.actions_msg_id; });
  await inbound().receive({ ...await delivery(transport, 14, { v: 1, type: "sync", actions: [] }), seq: 3 });
  assert.deepEqual(status().actions, []);
  assert.equal(readHomeState(home).members.m_dev_1.actions_seq, 3);
  const inbox = readInbox(home, { type: "sync" }).records;
  assert.deepEqual(inbox.find(record => record.seq === 1).inner.actions, ["notification"]);
  assert.deepEqual(inbox.find(record => record.seq === 5).inner.actions, []);

  const targets = { reminder: { default: "Home", allowed: ["Home", "Work"], set: "0123456789abcdef0123456789abcdef" } };
  await receive(6, { actions: ["reminder"], action_targets: targets });
  assert.deepEqual(status().action_targets, targets);
  await receive(7, { actions: ["reminder"], action_targets: { reminder: { default: "Gone", allowed: ["Home"] } } });
  assert.equal(status().action_targets, undefined, "a default the phone did not share must not be shown as a target");
  await receive(8, { actions: ["reminder"], action_targets: targets });
  await receive(9, { actions: ["reminder"] });
  assert.equal(status().action_targets, undefined, "names the owner stopped sharing must disappear");

  const stored = () => readHomeState(home).members[keys.dev1.member_id].action_targets;
  await receive(10, { actions: ["reminder"], action_targets: targets });
  assert.deepEqual(stored(), targets);
  await inbound().receive(await delivery(transport, 11, { v: 1, type: "unpair", reason: "user" }));
  assert.equal(stored(), undefined, "the shared names must not outlive the pairing");
  await receive(12, { actions: ["reminder"], action_targets: targets });
  assert.equal(stored(), undefined, "a late sync must not bring the names back after the phone left");
});

test("calendar and list names shared for reading follow the phone's latest sync and end with the pairing", async t => {
  const { home, transport } = setup(t);
  const inbound = () => createThinInbound({ home, transport, self, now });
  const stored = () => readHomeState(home).members[keys.dev1.member_id].read_targets;
  const shown = () => localStatus(home, { status: () => ({}) }).members.find(member => member.member_id === keys.dev1.member_id).read_targets;
  const receive = async (seq, fields = {}) => inbound().receive(await delivery(transport, seq, { v: 1, type: "sync", actions: ["calendar_read"], ...fields }));
  const targets = { calendar_read: { allowed: ["Work", "Home"], set: "0123456789abcdef0123456789abcdef" } };
  await receive(1, { read_targets: targets });
  assert.deepEqual(shown(), targets);
  await receive(2, { read_targets: { calendar_read: { allowed: ["Work"], set: "not-a-set" } } });
  assert.equal(stored(), undefined, "a malformed set must not be offered for a read");
  await receive(3, { read_targets: targets });
  await receive(4);
  assert.equal(stored(), undefined, "names the owner stopped sharing must disappear");
  await receive(5, { actions: [], read_targets: targets });
  assert.equal(stored(), undefined, "names for a reading kind the phone no longer reports must not be kept");
  const both = { ...targets, reminder_read: { allowed: ["Errands"], set: "fedcba9876543210fedcba9876543210" } };
  await receive(6, { read_targets: both });
  assert.deepEqual(stored(), targets, "only the reading kinds in the same action list keep their names");
  await receive(7, { read_targets: targets });
  await inbound().receive(await delivery(transport, 8, { v: 1, type: "unpair", reason: "user" }));
  assert.equal(stored(), undefined, "the shared names must not outlive the pairing");
  await receive(9, { read_targets: targets });
  assert.equal(stored(), undefined, "a late sync must not bring the names back after the phone left");
});

test("calendar ids are shown next to the names the phone shares and disappear with them", async t => {
  const { home, transport } = setup(t);
  const inbound = () => createThinInbound({ home, transport, self, now });
  const shown = () => localStatus(home, { status: () => ({}) }).members.find(member => member.member_id === keys.dev1.member_id);
  const receive = async (seq, fields = {}) => inbound().receive(await delivery(transport, seq, { v: 1, type: "sync", actions: ["calendar_read"], ...fields }));
  const read_targets = { calendar_read: { allowed: ["Work"], set: "0123456789abcdef0123456789abcdef" } };
  const ids = [{ id: "a".repeat(32), name: "Work" }, { id: "b".repeat(32), name: "Work" }];
  await receive(1, { read_targets, target_ids: { calendar_read: ids, reminder: ids } });
  assert.deepEqual(shown().target_ids, { calendar_read: ids }, "ids of a kind without shared names are not usable");
  await receive(2, { read_targets, target_ids: { calendar_read: [{ id: "Work", name: "Work" }] } });
  assert.equal(shown().target_ids, undefined);
  assert.deepEqual(shown().read_targets, read_targets, "malformed ids must not cost the names");
  await receive(3, { read_targets, target_ids: { calendar_read: ids } });
  await receive(4, { read_targets });
  assert.equal(shown().target_ids, undefined);
  await receive(5, { read_targets, target_ids: { calendar_read: ids } });
  await inbound().receive(await delivery(transport, 6, { v: 1, type: "unpair", reason: "user" }));
  assert.equal(readHomeState(home).members[keys.dev1.member_id].target_ids, undefined);
});

test("the names a phone shared are dropped when the relay refuses this agent's own membership", async t => {
  const { home, transport } = setup(t);
  const targets = { reminder: { default: "Home", allowed: ["Home", "Work"] } };
  await createThinInbound({ home, transport, self, now }).receive(await delivery(transport, 1, { v: 1, type: "sync", actions: ["reminder"], action_targets: targets }));
  assert.deepEqual(readHomeState(home).members[keys.dev1.member_id].action_targets, targets);
  updateHomeState(home, state => { state.transport.hub_revoked = true; });
  assert.equal(readHomeState(home).members[keys.dev1.member_id].action_targets, undefined);
});

test("location request replies are stored and tracking controls are refused", async t => {
  const { home, transport } = setup(t);
  const inbound = createThinInbound({ home, transport, self, now });
  const tracking = { v: 1, type: "location", source: "tracking", latitude: 12.345, longitude: -89.25,
    horizontal_accuracy: 8, timestamp: "2026-11-26T08:10:00Z" };
  const reply = { ...tracking, source: "request", command_id: "loc-1", version: 2 };
  assert.equal((await inbound.receive(await delivery(transport, 1, reply))).status, "stored");
  const envelope = await transport.seal({ hubId: identity.hub_id, from: keys.dev1.member_id, senderPrivateKey: b64uDecode(keys.dev1.sk),
    recipients: [{ memberId: self.memberId, publicKey: b64uDecode(keys.agent.pk) }], kind: "control",
    plaintext: JSON.stringify(tracking), msgId: messageId(3) });
  assert.deepEqual(await inbound.receive({ ...envelope, seq: 3 }), { status: "poison", code: "inner_invalid" });
  assert.deepEqual(readInbox(home, { type: "location" }).records.map(record => record.inner), [reply]);
  const moved = { ...tracking, source: "significant_change", horizontal_accuracy: 65 };
  assert.equal((await inbound.receive(await delivery(transport, 5, moved))).status, "stored");
  assert.deepEqual(readInbox(home, { type: "location" }).records.map(record => record.inner), [reply, moved]);
  await inbound.receive(await delivery(transport, 6, { v: 1, type: "sync", actions: ["location_request"] }));
  assert.deepEqual(localStatus(home, { status: () => ({}) }).members.find(member => member.member_id === keys.dev1.member_id).actions,
    ["location_request"]);
});

test("clipboard is stored verbatim and pruning only that record keeps cursor and replay protection", async t => {
  const { home, transport } = setup(t), inbox = createInbox(home);
  const inbound = createThinInbound({ home, transport, self, now });
  const clipboard = { v: 1, type: "clipboard", text: "First\nSecond 🙂" };
  const first = await delivery(transport, 1, clipboard);
  const second = await delivery(transport, 2, { ...clipboard, text: "Other text" });
  const sync = await delivery(transport, 3, { v: 1, type: "sync" });
  for (const message of [first, second, sync]) assert.equal((await inbound.receive(message)).status, "stored");
  assert.deepEqual(readInbox(home, { type: "clipboard" }).records[0].inner, clipboard);
  const cursor = inboxCursor(home);
  const committed = readHomeState(home).transport.inbox_committed_cursor;
  assert.equal(inbox.pruneClipboard(sync.msg_id), false);
  assert.equal(inbox.pruneClipboard(first.msg_id), true);
  assert.equal(inbox.pruneClipboard(first.msg_id), false);
  assert.equal(inboxCursor(home), cursor);
  assert.equal(readHomeState(home).transport.inbox_committed_cursor, committed);
  assert.equal((await inbound.receive({ ...first, seq: 4 })).status, "duplicate");
  assert.deepEqual(inbox.read().map(row => row.msg_id), [second.msg_id, sync.msg_id]);
});

async function requestClipboard(home, transport, identityOf, { postMessage = async () => ({ seq: 1 }), ...outbox } = {}) {
  updateHomeState(home, state => { Object.assign(state.members[keys.dev1.member_id], { actions: ["clipboard_read"], actions_seq: 0 }); });
  const send = createGenericSender({ home, transport, self, now });
  await send({ type: "commands", innerText: JSON.stringify({ v: 1, type: "commands", commands: [{ ...identityOf, op: "action", type: "clipboard_read" }] }) });
  await createOutbox({ home, now, relay: { postMessage }, ...outbox }).flush();
}

test("clipboard text for a request this agent did not send is refused", async t => {
  const { home, transport } = setup(t), inbound = createThinInbound({ home, transport, self, now });
  await requestClipboard(home, transport, { command_id: "clip-1", version: 1 });
  const answer = { v: 1, type: "clipboard", text: "Text", source: "request", command_id: "clip-1", version: 1 };
  for (const [seq, inner] of [[1, { ...answer, command_id: "clip-2" }], [2, { ...answer, version: 2 }]]) {
    assert.deepEqual(await inbound.receive(await delivery(transport, seq, inner)), { status: "poison", code: "inner_invalid" });
  }
  assert.deepEqual(readInbox(home, { type: "clipboard" }).records, []);
});

for (const [state, maxAttempts] of [["pending", 5], ["failed", 1]]) {
  test(`clipboard text is stored when the relay took the request but its reply was lost: ${state}`, async t => {
    const { home, transport } = setup(t), inbound = createThinInbound({ home, transport, self, now });
    const postMessage = async () => { throw Object.assign(new Error("lost"), { code: "timeout", status: 0 }); };
    await requestClipboard(home, transport, { command_id: "clip-1", version: 1 }, { postMessage, maxAttempts });
    assert.equal(createCipherFiles(home, "outbox").list()[0].state, state);
    const answer = { v: 1, type: "clipboard", text: "Text", source: "request", command_id: "clip-1", version: 1 };
    assert.equal((await inbound.receive(await delivery(transport, 1, answer))).status, "stored");
    assert.deepEqual(readInbox(home, { type: "clipboard" }).records.map(record => record.inner), [answer]);
  });
}

for (const detail of ["declined", "expired", "empty", "too_long", "unsupported_text"]) {
  test(`status tells the agent why no clipboard text came: ${detail}`, async t => {
    const { home, transport } = setup(t), inbound = createThinInbound({ home, transport, self, now });
    await requestClipboard(home, transport, { command_id: "clip-1", version: 1 });
    const reason = detail === "declined" ? "type_not_allowed" : "invalid";
    const ack = { command_id: "clip-1", version: 1, status: "rejected", reason, detail };
    assert.equal((await inbound.receive(await delivery(transport, 2, { v: 1, type: "sync", acks: [ack] }))).status, "stored");
    const [wait] = localStatus(home, { status: () => ({}) }, now().getTime()).transport.response_waits;
    assert.deepEqual(wait.outcome, { status: "rejected", reason, detail });
    assert.equal(wait.notice, errorHint(reason, detail));
    assert.notEqual(wait.notice, errorHint("local_error"));
  });
}

test("the clipboard text the owner sends for a request is stored with the command it answers", async t => {
  const { home, transport } = setup(t), inbound = createThinInbound({ home, transport, self, now });
  const answer = { v: 1, type: "clipboard", text: "First\nSecond", source: "request", command_id: "clip-1", version: 2 };
  await requestClipboard(home, transport, { command_id: "clip-1", version: 2 });
  const asked = await delivery(transport, 1, answer), offered = { v: 1, type: "clipboard", text: "Own idea" };
  assert.equal((await inbound.receive(asked)).status, "stored");
  assert.equal((await inbound.receive(await delivery(transport, 2, offered))).status, "stored");
  assert.deepEqual(readInbox(home, { type: "clipboard" }).records.map(record => record.inner), [answer, offered]);
  assert.equal(createInbox(home).pruneClipboard(asked.msg_id), true);
  assert.deepEqual(readInbox(home, { type: "clipboard" }).records.map(record => record.inner), [offered]);
});

test("a clipboard answer that does not name its command is refused", async t => {
  const { home, transport } = setup(t), inbound = createThinInbound({ home, transport, self, now });
  const answer = { v: 1, type: "clipboard", text: "Text", source: "request", command_id: "clip-1", version: 1 };
  const { source, ...unsourced } = answer, { command_id, ...unnamed } = answer;
  let seq = 0;
  for (const inner of [unsourced, unnamed, { ...answer, source: "other" }, { ...answer, version: 0 }, { ...answer, command_id: "a b" }]) {
    const envelope = await transport.seal({ hubId: identity.hub_id, from: keys.dev1.member_id, senderPrivateKey: b64uDecode(keys.dev1.sk),
      recipients: [{ memberId: self.memberId, publicKey: b64uDecode(keys.agent.pk) }], kind: "control", plaintext: JSON.stringify(inner), msgId: messageId(++seq) });
    assert.deepEqual(await inbound.receive({ ...envelope, seq }), { status: "poison", code: "inner_invalid" });
  }
  assert.deepEqual(readInbox(home, { type: "clipboard" }).records, []);
});

test("a clipboard control beyond the UTF-8 limit is rejected before inbox admission", async t => {
  const { home, transport } = setup(t), inbound = createThinInbound({ home, transport, self, now });
  const inner = { v: 1, type: "clipboard", text: "🙂".repeat(MAX_ANSWER_BYTES / 4) + "x" };
  const envelope = await transport.seal({ hubId: identity.hub_id, from: keys.dev1.member_id, senderPrivateKey: b64uDecode(keys.dev1.sk),
    recipients: [{ memberId: self.memberId, publicKey: b64uDecode(keys.agent.pk) }], kind: "control", plaintext: JSON.stringify(inner), msgId: messageId(1) });
  assert.deepEqual(await inbound.receive({ ...envelope, seq: 1 }), { status: "poison", code: "inner_invalid" });
  assert.deepEqual(createInbox(home).read(), []);
});

test('pairing reply matching rejects wrong refs, items, senders, bindings, malformed and conflicting outcomes', async t => {
  const { home, transport, pairing } = setup(t); scopedRequest(home);
  pairing.join({ member_id: keys.dev2.member_id, role: 'device', public_key: keys.dev2.pk }, { verified: true });
  pairing.confirmFingerprint(keys.dev2.member_id, readHomeState(home).members[keys.dev2.member_id].fingerprint);
  const inbound = createThinInbound({ home, transport, self, now }); let seq = 0;
  for (const patch of [{ request_ref: 'b'.repeat(32) }, { read: [] }, { write: [{ type: 'steps', outcome: 'allowed' }] },
    { outcome: 'expired', read: [], write: [] }, { v: 2 }, { decided_at: 'bad' }, { extra: 'PRIVATE' }, { read: [{ type: 'steps', outcome: 'invalid' }] },
    { read: [{ type: 'steps', outcome: 'allowed' }, { type: 'steps', outcome: 'allowed' }] }]) {
    await inbound.receive(await delivery(transport, ++seq, { ...resolvedReply(), ...patch }));
    assert.equal(readHomeState(home).pairings[pairingId].access.state, 'awaiting');
  }
  await inbound.receive(await delivery(transport, ++seq, resolvedReply(), { from: keys.dev2.member_id, senderPrivateKey: b64uDecode(keys.dev2.sk) }));
  assert.equal(readHomeState(home).pairings[pairingId].access.state, 'awaiting');
  updateHomeState(home, s => { s.members.m_dev_1.pairing_id = null; });
  await inbound.receive(await delivery(transport, ++seq, resolvedReply()));
  assert.equal(readHomeState(home).pairings[pairingId].access.state, 'awaiting');
  updateHomeState(home, s => { s.members.m_dev_1.pairing_id = pairingId; });
  await inbound.receive(await delivery(transport, ++seq, resolvedReply()));
  const access = readHomeState(home).pairings[pairingId].access;
  await inbound.receive(await delivery(transport, ++seq, { ...resolvedReply(), read: [{ type: 'steps', outcome: 'declined' }] }));
  assert.deepEqual(readHomeState(home).pairings[pairingId].access, access);
});

for (const name of ["sync_ack_detail_kept", "sync_ack_detail_unknown_kept", "sync_ack_detail_dropped_non_string", "sync_ack_detail_dropped_bad_pattern", "sync_ack_detail_dropped_applied", "sync_ack_declined_by_user",
  "sync_summaries", "sync_summaries_only", "sync_drop_summary_rules", "sync_summaries_not_array"]) {
  test(`thin inbound preserves ${name} verbatim in inbox JSONL`, async t => {
    const { home, transport } = setup(t), inbound = createThinInbound({ home, transport, self, now });
    const vector = loadVectors("inner-messages").cases.find(c => c.name === name);
    assert.ok(vector);
    const raw = vector.json;
    assert.deepEqual(await inbound.receive(await delivery(transport, 1, raw)), { status: "stored", type: "sync", releasing: false });
    assert.deepEqual(createInbox(home).read().map(r => r.inner), [JSON.parse(raw)]);
    const line = fs.readFileSync(`${home}/inbox/2026-11-05.jsonl`, "utf8").trimEnd();
    assert.equal(line.slice(line.indexOf(',"inner":') + ',"inner":'.length, -1), raw);
  });
}

test("authenticated legacy diagnostics are stored while stripped current markers stay poison", async t => {
  const { home, transport } = setup(t), inbound = createThinInbound({ home, transport, self, now });
  let seq = 0;
  const cases = loadVectors("envelopes").cases.filter(c => c.name.startsWith("legacy_diagnostics_"));
  assert.equal(cases.length, 3);
  for (const c of cases) {
    const options = { hubId: identity.hub_id, from: keys.dev1.member_id, senderPrivateKey: b64uDecode(keys.dev1.sk),
      recipients: [{ memberId: self.memberId, publicKey: b64uDecode(keys.agent.pk) }] };
    const legacy = await transport.seal({ ...options, kind: c.envelope.kind, plaintext: c.plaintext, msgId: messageId(++seq) });
    assert.equal((await inbound.receive({ ...legacy, seq })).status, "stored");
    const current = await transport.sealMessage({ ...options, innerText: c.plaintext, msgId: messageId(++seq) });
    delete current.diagnostics;
    assert.deepEqual(await inbound.receive({ ...current, seq }), { status: "poison", code: "hpke_open_failed" });
  }
  assert.deepEqual(createInbox(home).read().map(r => r.type), cases.map(c => JSON.parse(c.plaintext).type));
});

test("held sync releases the exact emitted inner JSON after another member has been paged", async t => {
  const { home, transport, pairing } = setup(t, { confirmed: false });
  pairing.join({ member_id: keys.dev2.member_id, public_key: keys.dev2.pk, role: "device" }, { verified: true });
  pairing.confirmFingerprint(keys.dev2.member_id, readHomeState(home).members[keys.dev2.member_id].fingerprint);
  const raw = '{"v":1,"type":"sync","samples":[{"uuid":"fixture","type":"body_mass","value":72,"source":{"device":null,"app":"fixture"},"unknown":1e+2}],"deleted":[],"acks":[],"more":false}';
  assert.equal((await createThinInbound({ home, transport, self, now }).receive(await delivery(transport, 1, raw))).status, "held");
  createInbox(home).append({ seq: 2, from: keys.dev2.member_id, kind: "data", type: "sync", received_at: now().toISOString(), inner: { type: "sync" } });
  const first = readInbox(home);
  pairing.confirmFingerprint(keys.dev1.member_id, readHomeState(home).members[keys.dev1.member_id].fingerprint);
  await createThinInbound({ home, transport, self, now }).releaseHeld();
  const next = readInbox(home, { after_seq: first.next_after_seq });
  assert.deepEqual(next.records.map(r => r.seq), [1]);
  assert.equal(next.records[0].from, keys.dev1.member_id);
  const line = fs.readFileSync(`${home}/inbox/2026-11-05.jsonl`, "utf8").trimEnd().split("\n").at(-1);
  assert.equal(line.slice(line.indexOf(',"inner":') + ',"inner":'.length, -1), raw);
});

test('held release retries contention after trimming without losing raw records', async t => {
  const { home, transport, pairing } = setup(t, { confirmed: false });
  const inbound = createThinInbound({ home, transport, self, now });
  const message = await delivery(transport, 1);
  await inbound.receive(message);
  pairing.confirmFingerprint('m_dev_1', readHomeState(home).members.m_dev_1.fingerprint);
  await inbound.releaseHeld();
  const before = createInbox(home).read();
  const { seq, ...envelope } = message;
  createCipherFiles(home, "held").put({ msg_id: message.msg_id, seq, from: message.from, kind: message.kind, body: JSON.stringify(envelope), received_at: now().toISOString() });
  let acquisitions = 0, transaction, timer;
  const io = new Proxy(fs, { get(target, key) {
    if (key !== 'mkdirSync') return target[key];
    return (path, ...args) => {
      if (path === `${home}/.state.lock` && ++acquisitions === 2) {
        transaction = acquireHomeLock(home, 'state');
        timer = setTimeout(() => transaction.release(), 30);
      }
      return target.mkdirSync(path, ...args);
    };
  } });
  try { await createThinInbound({ home, transport, self, now, fs: io }).releaseHeld(); }
  finally { clearTimeout(timer); transaction?.release(); }
  assert.ok(transaction); assert.ok(acquisitions > 2);
  assert.deepEqual(createInbox(home).read(), before);
});

test("held release retries transient state replacements during reads", async t => {
  const { home, transport, pairing } = setup(t, { confirmed: false });
  await createThinInbound({ home, transport, self, now }).receive(await delivery(transport, 1));
  pairing.confirmFingerprint("m_dev_1", readHomeState(home).members.m_dev_1.fingerprint);
  let replacements = 0;
  const io = new Proxy(fs, { get(target, key) {
    if (key !== "openSync") return target[key];
    return (path, ...args) => {
      if (path === `${home}/state.json` && replacements < 3) {
        replacements++;
        atomicPrivateWrite(path, target.readFileSync(path));
      }
      return target.openSync(path, ...args);
    };
  } });
  await createThinInbound({ home, transport, self, now, fs: io }).releaseHeld();
  assert.equal(replacements, 3);
  assert.deepEqual(createInbox(home).read().map(r => r.seq), [1]);
  assert.equal(createCipherFiles(home, "held").list().length, 0);
});

for (const method of ['fingerprint', 'proof']) test(`${method} confirmation automatically queues agent_info once per version across restarts`, async t => {
  const { home, transport, pairing } = setup(t, { confirmed: false });
  const inbound = version => createThinInbound({ home, transport, self, now, version });
  if (method === 'proof') {
    const proof = Buffer.alloc(32, 1).toString('base64url');
    updateHomeState(home, s => { s.members.m_dev_1.pair_proof = proof; });
    await inbound('1.0.0').receive(await delivery(transport, 1, { v: 1, type: 'pair_proof', proof }));
  } else pairing.confirmFingerprint('m_dev_1', readHomeState(home).members.m_dev_1.fingerprint);
  await inbound('1.0.0').releaseHeld();
  const queue = createCipherFiles(home, 'outbox'), before = queue.list();
  assert.deepEqual(before.map(e => e.type), ['confirmed', 'agent_info']);
  const open = async entry => (await transport.receive({ envelope: JSON.parse(entry.body), hubId: identity.hub_id,
    self: { memberId: keys.dev1.member_id, privateKey: b64uDecode(keys.dev1.sk) }, senderKeyOf: () => b64uDecode(keys.agent.pk) })).inner;
  assert.deepEqual(await open(before[1]), { v: 1, type: 'agent_info', version: '1.0.0' });
  await inbound('1.0.0').releaseHeld();
  assert.deepEqual(queue.list(), before);
  await inbound('1.0.1').releaseHeld();
  assert.equal(queue.list().length, 3);
  assert.deepEqual(await open(queue.list()[2]), { v: 1, type: 'agent_info', version: '1.0.1' });
  assert.equal(readHomeState(home).members.m_dev_1.agent_info_version, '1.0.1');
  pairing.revoke('m_dev_1');
  await inbound('1.0.2').releaseHeld();
  assert.equal(queue.list().length, 3);
});

for (const pattern of [/\/outbox\/\./, /\.state\.json\./]) test(`agent_info recovers after ${pattern} durability failure without resealing or losing receipt progress`, async t => {
  const { home, transport } = setup(t), version = '2.0.0';
  const inbound = fs => createThinInbound({ home, transport, self, now, version, fs });
  await assert.rejects(inbound(diskFailure('renameSync', 1, pattern)).releaseHeld(), { code: 'ENOSPC' });
  assert.notEqual(readHomeState(home).members.m_dev_1.agent_info_version, version);
  const queue = createCipherFiles(home, 'outbox'), prior = queue.list()[0];
  if (prior) queue.update(prior.msg_id, { state: 'sent', attempts: 1, seq: 10 });
  await inbound().releaseHeld();
  assert.equal(queue.list().length, 1);
  assert.equal(readHomeState(home).members.m_dev_1.agent_info_version, version);
  if (prior) {
    assert.equal(queue.list()[0].body, prior.body);
    assert.equal(queue.list()[0].state, 'sent');
    assert.equal(queue.list()[0].seq, 10);
  }
});

test('concurrent version observers queue one durable agent_info', async t => {
  const { home, transport } = setup(t);
  await Promise.all(Array.from({ length: 3 }, () => createThinInbound({ home, transport, self, now, version: '2.0.0' }).releaseHeld()));
  assert.equal(createCipherFiles(home, 'outbox').list().length, 1);
  assert.equal(readHomeState(home).members.m_dev_1.agent_info_version, '2.0.0');
});

for (const reason of ['joined', 'unpaired', 'revoked', 'hub_revoked', 'hub_deleted']) test(`agent_info is not queued for ${reason} targets`, async t => {
  const { home, transport } = setup(t, { confirmed: reason !== 'joined' });
  updateHomeState(home, s => {
    if (reason === 'unpaired') s.members.m_dev_1.unpair_reason = 'user';
    if (reason === 'revoked') s.members.m_dev_1.state = 'revoked';
    if (reason.startsWith('hub_')) s.transport[reason] = true;
  });
  await createThinInbound({ home, transport, self, now, version: '2.0.0' }).releaseHeld();
  assert.equal(createCipherFiles(home, 'outbox').list().length, 0);
});

test("unknown reconciliation, notice and proof fields preserve pairing and verbatim held release", async t => {
  const { home, transport } = setup(t, { confirmed: false }), proof = Buffer.alloc(32, 1).toString("base64url");
  updateHomeState(home, s => { s.members.m_dev_1.pair_proof = proof; });
  const member = { member_id: "m_dev_1", public_key: keys.dev1.pk, role: "device", future: { metadata: true } };
  const inbound = () => createThinInbound({ home, transport, self, now, relay: { listMembers: async () => ({ members: [member], future: true }) } });
  assert.equal((await inbound().receive({ seq: 1, kind: "system", event: "member_joined", body: member, future: true })).status, "metadata");
  const dataRaw = '{ "type":"sync", "future":{"extra":1e+2} }';
  assert.equal((await inbound().receive({ ...await delivery(transport, 2, dataRaw), delivery: true })).status, "held");
  const proofRaw = `{ "v":1, "type":"pair_proof", "proof":"${proof}", "future":{"extra":true} }`;
  const message = { ...await delivery(transport, 3, proofRaw), delivery: { attempt: 1 } };
  message.recipients[0].future = true;
  assert.equal((await inbound().receive(message)).status, "stored");
  assert.equal(readHomeState(home).members.m_dev_1.state, "confirmed");
  assert.equal(createCipherFiles(home, "held").list().length, 0);
  assert.deepEqual(createInbox(home).read().map(r => r.seq), [3, 2]);
  const stored = fs.readFileSync(`${home}/inbox/2026-11-05.jsonl`, "utf8");
  for (const raw of [dataRaw, proofRaw]) assert.ok(stored.includes(raw));
});

for (const [operation, count, pattern] of [["renameSync", 1, /\/outbox\/\./], ["renameSync", 2, /\.state\.json\./]]) test(`confirmation recovers its reply and fast polling after ${pattern} failure`, async t => {
  const { home, transport } = setup(t, { confirmed: false }), proof = Buffer.alloc(32, 1).toString("base64url");
  updateHomeState(home, s => { s.members.m_dev_1.pair_proof = proof; s.members.m_dev_1.join_grace_until = now().getTime() + 900000; });
  const message = await delivery(transport, 1, { v: 1, type: "pair_proof", proof });
  await assert.rejects(createThinInbound({ home, transport, self, now, fs: diskFailure(operation, count, pattern) }).receive(message), { code: "ENOSPC" });
  const state = readHomeState(home), prior = createCipherFiles(home, "outbox").list()[0];
  assert.equal(state.members.m_dev_1.state, "confirmed");
  assert.deepEqual(state.transport.fast_poll.devices, ["m_dev_1"]);
  assert.equal(state.transport.fast_poll.until, now().getTime() + 840000);
  await createThinInbound({ home, transport, self, now }).releaseHeld();
  const queued = createCipherFiles(home, "outbox").list();
  assert.equal(queued.length, 2); assert.deepEqual(queued.map(e => e.type), ["confirmed", "agent_info"]);
  if (prior) assert.equal(queued[0].body, prior.body);
  await createThinInbound({ home, transport, self, now }).receive(message);
  assert.equal(createCipherFiles(home, "outbox").list().length, 2);
});

test("confirmation recovery preserves concurrent outbox receipt progress", async t => {
  const { home, transport } = setup(t, { confirmed: false }), proof = Buffer.alloc(32, 1).toString("base64url");
  updateHomeState(home, s => { s.members.m_dev_1.pair_proof = proof; });
  await assert.rejects(createThinInbound({ home, transport, self, now, fs: diskFailure("renameSync", 2, /\.state\.json\./) }).receive(
    await delivery(transport, 1, { v: 1, type: "pair_proof", proof })), { code: "ENOSPC" });
  const queue = createCipherFiles(home, "outbox"), queued = queue.list()[0];
  const recovering = createThinInbound({ home, transport, self, now }).releaseHeld();
  queue.update(queued.msg_id, { attempts: 1, state: "sent", seq: 10 });
  await recovering;
  assert.equal(queue.list().length, 2); assert.deepEqual(queue.list().map(e => e.type).sort(), ["agent_info", "confirmed"]);
  const recovered = queue.list().find(e => e.msg_id === queued.msg_id);
  assert.equal(recovered.body, queued.body); assert.equal(recovered.state, "sent"); assert.equal(recovered.seq, 10);
});

test("confirmation adopts an outbox file written by another process while sealing", async t => {
  const { home, transport, pairing } = setup(t, { confirmed: false });
  pairing.confirmFingerprint("m_dev_1", readHomeState(home).members.m_dev_1.fingerprint);
  const pending = readHomeState(home).members.m_dev_1.confirmation, queue = createCipherFiles(home, "outbox");
  const sealMessage = transport.sealMessage;
  const envelope = await sealMessage({ hubId: identity.hub_id, from: self.memberId, senderPrivateKey: self.privateKey,
    recipients: [{ memberId: keys.dev1.member_id, publicKey: b64uDecode(keys.dev1.pk) }],
    innerText: '{"v":1,"type":"confirmed"}', msgId: pending.msg_id, createdAt: pending.created_at });
  const prior = { msg_id: envelope.msg_id, kind: envelope.kind, type: "confirmed", to: [keys.dev1.member_id], lane: transport.lane(envelope),
    body: transport.serialize(envelope), state: "sent", attempts: 1, next_attempt_at: 0, seq: 10 };
  let priorBytes, candidateBody;
  transport.sealMessage = async options => {
    const candidate = await sealMessage(options);
    if (options.msgId === pending.msg_id) {
      candidateBody = transport.serialize(candidate);
      queue.put(prior);
      priorBytes = fs.readFileSync(`${home}/outbox/${pending.msg_id}.json`);
    }
    return candidate;
  };
  await createThinInbound({ home, transport, self, now }).releaseHeld();
  assert.ok(candidateBody && candidateBody !== prior.body);
  assert.deepEqual(queue.list().filter(e => e.msg_id === pending.msg_id), [prior]);
  assert.ok(fs.readFileSync(`${home}/outbox/${pending.msg_id}.json`).equals(priorBytes));
  assert.equal(Object.hasOwn(readHomeState(home).members.m_dev_1, "confirmation"), false);
});

test("concurrent held releases queue one confirmation after both callers seal", async t => {
  const { home, transport, pairing } = setup(t, { confirmed: false });
  pairing.confirmFingerprint("m_dev_1", readHomeState(home).members.m_dev_1.fingerprint);
  const pending = readHomeState(home).members.m_dev_1.confirmation, sealMessage = transport.sealMessage;
  let sealed = 0, release;
  const barrier = new Promise(resolve => { release = resolve; });
  transport.sealMessage = async options => {
    const envelope = await sealMessage(options);
    if (options.msgId === pending.msg_id) {
      if (++sealed === 2) release();
      await barrier;
    }
    return envelope;
  };
  const results = await Promise.allSettled(Array.from({ length: 2 }, () => createThinInbound({ home, transport, self, now }).releaseHeld()));
  assert.equal(sealed, 2);
  assert.deepEqual(results.map(r => r.status === "rejected" ? r.reason.code : r.status), ["fulfilled", "fulfilled"]);
  const entries = createCipherFiles(home, "outbox").list().filter(e => e.msg_id === pending.msg_id);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].type, "confirmed");
  assert.equal(Object.hasOwn(readHomeState(home).members.m_dev_1, "confirmation"), false);
});

test("unknown controls and every command version survive replay/restart in either order", async t => {
  const { home, transport } = setup(t);
  const inbound = () => createThinInbound({ home, transport, self, now });
  const raw = '{ "type":"future", "v":999, "raw": {"extra":1e+2} }';
  const rows = [await delivery(transport, 1, raw)];
  for (const [seq, version] of [[2, 159], [3, 158], [4, 159]]) rows.push(await delivery(transport, seq, { type: "sync", acks: [{ command_id: "c_158", version, status: "applied" }], extra: true }));
  for (const r of rows) { await inbound().receive(r); await inbound().receive(r); }
  const records = createInbox(home).read();
  assert.equal(records.length, 4); assert.deepEqual(records.slice(1).map(r => r.inner.acks[0].version), [159, 158, 159]);
  assert.ok(fs.readFileSync(`${home}/inbox/2026-11-05.jsonl`, "utf8").includes(raw));
});
test("joined ciphertext is durable before confirmation; proof is appended before held messages release in relay order", async t => {
  const { home, transport } = setup(t, { confirmed: false });
  const expected = pairProof(Buffer.alloc(16, 1).toString("base64url"), identity.public_key, keys.dev1.pk);
  updateHomeState(home, s => { s.members.m_dev_1.pair_proof = expected; });
  const inbound = createThinInbound({ home, transport, self, now });
  for (const seq of [2, 1]) assert.equal((await inbound.receive(await delivery(transport, seq))).status, "held");
  assert.equal(createInbox(home).read().length, 0);
  assert.equal(createCipherFiles(home, "held").list().length, 2);
  assert.equal((await inbound.receive(await delivery(transport, 3, { type: "pair_proof", v: 1, proof: expected }))).status, "stored");
  assert.equal(readHomeState(home).members.m_dev_1.state, "confirmed");
  await createThinInbound({ home, transport, self, now }).releaseHeld();
  assert.deepEqual(createInbox(home).read().map(r => r.seq), [3, 1, 2]);
  assert.equal(createCipherFiles(home, "held").list().length, 0);
});
for (const expected of [null, Buffer.alloc(32, 1).toString("base64url")]) test(`rejected proof with ${expected ? "mismatched" : "missing"} expectation never enters the inbox`, async t => {
  const { home, transport, pairing } = setup(t, { confirmed: false });
  updateHomeState(home, s => { s.members.m_dev_1.pair_proof = expected; });
  const inbound = () => createThinInbound({ home, transport, self, now });
  await inbound().receive(await delivery(transport, 1));
  const held = createCipherFiles(home, "held").list();
  const rejected = await delivery(transport, 2, { v: 1, type: "pair_proof", proof: Buffer.alloc(32, 2).toString("base64url") });
  assert.deepEqual(await inbound().receive(rejected), { status: "poison", code: "pair_proof_invalid" });
  await inbound().releaseHeld();
  assert.equal(readHomeState(home).members.m_dev_1.state, "joined");
  assert.equal(readHomeState(home).members.m_dev_1.proof_invalidated, true);
  assert.equal(createInbox(home).read().length, 0);
  assert.deepEqual(createCipherFiles(home, "held").list(), held);
  pairing.confirmFingerprint("m_dev_1", readHomeState(home).members.m_dev_1.fingerprint);
  await inbound().releaseHeld();
  assert.deepEqual(createInbox(home).read().map(r => r.seq), [1]);
});

for (const confirmed of [true, false]) test(`cancellation after decrypt prevents ${confirmed ? "inbox storage" : "proof confirmation"}`, async t => {
  const { home, transport } = setup(t, { confirmed }), controller = new AbortController();
  const proof = Buffer.alloc(32, 1).toString("base64url");
  if (!confirmed) updateHomeState(home, s => { s.members.m_dev_1.pair_proof = proof; });
  const message = await delivery(transport, 1, confirmed ? { type: "future" } : { v: 1, type: "pair_proof", proof });
  const receive = transport.receive;
  transport.receive = async options => { const parsed = await receive(options); controller.abort(); return parsed; };
  await assert.rejects(createThinInbound({ home, transport, self, now }).receive(message, { signal: controller.signal }), { name: "AbortError" });
  assert.equal(createInbox(home).read().length, 0);
  assert.equal(readHomeState(home).members.m_dev_1.state, confirmed ? "confirmed" : "joined");
  assert.equal(createCipherFiles(home, "outbox").list().length, 0);
});

for (const operation of ["writeSync", "fsyncSync"]) test(`verified proof retries atomically and verbatim after inbox ${operation} failure`, async t => {
  const { home, transport } = setup(t, { confirmed: false }), proof = Buffer.alloc(32, 1).toString("base64url");
  updateHomeState(home, s => { s.members.m_dev_1.pair_proof = proof; });
  const raw = `{ "v":1, "type":"pair_proof", "proof":"${proof}", "future":true }`, message = await delivery(transport, 1, raw);
  await assert.rejects(createThinInbound({ home, transport, self, now, fs: diskFailure(operation, 1, /\.jsonl$/) }).receive(message), { code: "ENOSPC" });
  assert.equal(readHomeState(home).members.m_dev_1.state, "joined");
  assert.equal(readHomeState(home).members.m_dev_1.confirmation, undefined);
  assert.equal(readHomeState(home).transport.inbox_seen, undefined);
  assert.equal(createInbox(home).read().length, 0);
  await createThinInbound({ home, transport, self, now }).receive(message);
  assert.equal(readHomeState(home).members.m_dev_1.state, "confirmed");
  assert.deepEqual(createInbox(home).read().map(r => r.seq), [1]);
  assert.equal(createInbox(home).read()[0].msg_id, message.msg_id);
  assert.ok(fs.readFileSync(`${home}/inbox/2026-11-05.jsonl`, "utf8").includes(raw));
});

test("a reconciliation response arriving after cancellation cannot revoke trust", async t => {
  const { home, transport } = setup(t), controller = new AbortController(), deadline = now().getTime() + 15000;
  const relay = { listMembers: async options => {
    assert.equal(options.signal, controller.signal); assert.equal(options.deadline, deadline); assert.equal(options.retry, false);
    controller.abort(); return { members: [] };
  } };
  await assert.rejects(createThinInbound({ home, transport, self, now, relay }).receive(
    { seq: 1, kind: "system", event: "member_revoked", body: { member_id: "m_dev_1" } }, { signal: controller.signal, deadline }), { name: "AbortError" });
  assert.equal(readHomeState(home).members.m_dev_1.state, "confirmed");
});

test("plaintext notices require relay reconciliation and cannot insert authenticated inners", async t => {
  const { home, transport } = setup(t);
  const message = { seq: 1, msg_id: messageId(1), kind: "system", event: "member_revoked", body: { member_id: "m_dev_1" } };
  let members = [{ member_id: "m_dev_1", public_key: keys.dev1.pk, role: "device" }];
  const inbound = createThinInbound({ home, transport, self, now, relay: { listMembers: async () => ({ members }) } });
  await inbound.receive(message); assert.equal(readHomeState(home).members.m_dev_1.state, "confirmed");
  members = []; await inbound.receive(message);
  assert.equal(readHomeState(home).members.m_dev_1.state, "revoked");
  assert.equal(createInbox(home).read().length, 0);
});

for (const reason of ["user", "reset", "replaced", "delete_relay_data"]) test(`unpair ${reason} keeps the first reason and releases confirmed held data before reconciled revocation`, async t => {
  const { home, transport, pairing } = setup(t, { confirmed: false });
  const held = createCipherFiles(home, "held");
  let members = [{ member_id: "m_dev_1", public_key: keys.dev1.pk, role: "device" }], reconciliationError, calls = 0;
  const relay = { listMembers: async () => { calls++; if (reconciliationError) throw reconciliationError; return { members }; } };
  const inbound = () => createThinInbound({ home, transport, self, now, relay });
  await inbound().receive(await delivery(transport, 1));
  const heldBefore = held.list();
  pairing.confirmFingerprint("m_dev_1", readHomeState(home).members.m_dev_1.fingerprint);
  assert.equal((await inbound().receive(await delivery(transport, 2, { v: 1, type: "unpair", reason }))).status, "stored");
  assert.equal(readHomeState(home).members.m_dev_1.state, "confirmed");
  assert.equal(readHomeState(home).members.m_dev_1.unpair_reason, reason);
  assert.deepEqual(held.list(), heldBefore);
  const repeatedReason = reason === "user" ? "delete_relay_data" : "user";
  assert.equal((await inbound().receive(await delivery(transport, 3, { v: 1, type: "unpair", reason: repeatedReason }))).status, "stored");
  assert.equal(readHomeState(home).members.m_dev_1.unpair_reason, reason);
  assert.equal(calls, 0);
  const inboxBefore = fs.readFileSync(`${home}/inbox/2026-11-05.jsonl`);
  assert.deepEqual(createInbox(home).read().map(r => r.inner.reason), [reason, repeatedReason]);
  const revoked = { seq: 4, kind: "system", event: "member_revoked", body: { member_id: "m_dev_1" } };
  reconciliationError = Object.assign(new Error("fixture reconciliation failed"), { status: 503 });
  await assert.rejects(inbound().receive(revoked), reconciliationError);
  assert.equal(readHomeState(home).members.m_dev_1.state, "confirmed");
  assert.deepEqual(held.list(), heldBefore);
  reconciliationError = null;
  await inbound().receive(revoked);
  assert.equal(readHomeState(home).members.m_dev_1.state, "confirmed");
  assert.deepEqual(held.list(), heldBefore);
  members = []; await inbound().receive(revoked);
  assert.equal(readHomeState(home).members.m_dev_1.state, "revoked");
  assert.equal(readHomeState(home).members.m_dev_1.unpair_reason, reason);
  assert.equal(held.list().length, 0);
  assert.ok(fs.readFileSync(`${home}/inbox/2026-11-05.jsonl`).subarray(0, inboxBefore.length).equals(inboxBefore));
  assert.deepEqual(createInbox(home).read().map(r => r.seq), [2, 3, 1]);
  assert.equal((await inbound().receive(await delivery(transport, 5, { type: "future" }))).code, "unknown_sender");
});

test("held authentic messages reach the inbox after an unpair notice without losing their original receive time", async t => {
  const { home, transport, pairing } = setup(t, { confirmed: false });
  await createThinInbound({ home, transport, self, now }).receive(await delivery(transport, 1));
  pairing.confirmFingerprint("m_dev_1", readHomeState(home).members.m_dev_1.fingerprint);
  const inbound = createThinInbound({ home, transport, self, now: () => new Date(now().getTime() + 60000) });
  await inbound.receive(await delivery(transport, 2, { v: 1, type: "unpair", reason: "user" }));
  await inbound.releaseHeld();
  const rows = createInbox(home).read();
  assert.deepEqual(rows.map(r => r.seq), [2, 1]);
  assert.equal(rows.find(r => r.seq === 1).received_at, now().toISOString());
  assert.equal(createCipherFiles(home, "held").list().length, 0);
});

test("migrated system events reconcile before removal and retain ciphertext on failed reconciliation", async t => {
  const { home, transport } = setup(t), held = createCipherFiles(home, "held");
  const joined = { member_id: keys.dev2.member_id, public_key: keys.dev2.pk, role: "device" };
  for (const [seq, event, body] of [[1, "member_joined", joined], [2, "member_revoked", { member_id: "m_dev_1" }]]) {
    held.put({ msg_id: messageId(seq), seq, from: "relay", kind: "system", legacy_state: "new", received_at: now().toISOString(), body: JSON.stringify({ seq, kind: "system", event, body }) });
  }
  const before = held.list(); let calls = 0;
  const failing = createThinInbound({ home, transport, self, now, relay: { listMembers: async () => { throw { status: 503 }; } } });
  await assert.rejects(failing.releaseHeld()); assert.deepEqual(held.list(), before);
  const relay = { listMembers: async () => { calls++; return { members: [joined] }; } };
  await createThinInbound({ home, transport, self, now, relay }).releaseHeld();
  assert.equal(calls, 2); assert.equal(held.list().length, 0);
  const state = readHomeState(home);
  assert.equal(state.members[joined.member_id].state, "joined");
  assert.equal(state.members.m_dev_1.state, "revoked");
  assert.equal(createInbox(home).read().length, 0);
  assert.deepEqual(state.transport.events.map(e => e.seq), [1, 2]);
});

test("migrated pending proof releases earlier held data before replaying revocation", async t => {
  const { home, transport } = setup(t, { confirmed: false }), held = createCipherFiles(home, "held"), proof = Buffer.alloc(32, 1).toString("base64url");
  updateHomeState(home, s => { s.members.m_dev_1.pair_proof = proof; });
  const rows = [await delivery(transport, 1), await delivery(transport, 2, { v: 1, type: "pair_proof", proof }),
    { seq: 3, msg_id: messageId(3), kind: "system", event: "member_revoked", body: { member_id: "m_dev_1" } }];
  for (const row of rows) held.put({ msg_id: row.msg_id, seq: row.seq, from: row.from ?? "relay", kind: row.kind === "system" ? "system" : "data",
    legacy_state: row.seq === 1 ? "held" : "new", held_member: row.seq === 1 ? row.from : null, body: JSON.stringify(row), received_at: now().toISOString() });
  await createThinInbound({ home, transport, self, now, relay: { listMembers: async () => ({ members: [] }) } }).releaseHeld();
  assert.deepEqual(createInbox(home).read().map(r => r.seq), [2, 1]);
  assert.equal(readHomeState(home).members.m_dev_1.state, "revoked"); assert.equal(held.list().length, 0);
});

test("migrated pending non-proof ciphertext stays encrypted until manual confirmation", async t => {
  const { home, transport, pairing } = setup(t, { confirmed: false }), held = createCipherFiles(home, "held"), row = await delivery(transport, 1);
  held.put({ msg_id: row.msg_id, seq: row.seq, from: row.from, kind: "data", legacy_state: "new", body: JSON.stringify(row), received_at: now().toISOString() });
  const before = held.list(), inbound = () => createThinInbound({ home, transport, self, now });
  await inbound().releaseHeld(); assert.equal(held.list()[0].body, before[0].body); assert.equal(createInbox(home).read().length, 0);
  pairing.confirmFingerprint("m_dev_1", readHomeState(home).members.m_dev_1.fingerprint);
  await inbound().releaseHeld(); assert.equal(held.list().length, 0); assert.equal(createInbox(home).read()[0].seq, 1);
});

for (const limit of ["rows", "bytes"]) test(`held ${limit} cap evicts oldest per member, records overflow, and survives restart/replay`, async t => {
  assert.deepEqual(THIN_HELD_LIMITS, { rows: 2000, bytes: 64 * 1024 * 1024 });
  const { home, transport, pairing } = setup(t, { confirmed: false }), held = createCipherFiles(home, "held");
  pairing.join({ member_id: keys.dev2.member_id, public_key: keys.dev2.pk, role: "device" }, { verified: true });
  const rows = await Promise.all([1, 2, 3].map(seq => delivery(transport, seq)));
  const bytes = Math.max(...rows.map(row => Buffer.byteLength(transport.serialize(row))));
  const heldLimits = limit === "rows" ? { rows: 2, bytes: 1e9 } : { rows: 100, bytes: bytes * 2 };
  held.put({ msg_id: messageId(99), seq: 99, from: keys.dev2.member_id, kind: "data", body: "unrelated ciphertext" });
  const inbound = fs => createThinInbound({ home, transport, self, now, heldLimits, fs });
  for (const row of rows) await inbound().receive(row);
  assert.deepEqual(held.list().map(e => e.seq), [2, 3, 99]);
  assert.ok(readHomeState(home).transport.events.some(e => e.code === "held_overflow" && e.seq === 1 && e.member_id === "m_dev_1"));
  await inbound().receive(rows[2]); await inbound().releaseHeld();
  assert.deepEqual(held.list().map(e => e.seq), [2, 3, 99]); assert.equal(createInbox(home).read().length, 0);
  pairing.confirmFingerprint("m_dev_1", readHomeState(home).members.m_dev_1.fingerprint);
  await inbound().releaseHeld(); assert.deepEqual(createInbox(home).read().map(r => r.seq), [2, 3]);
  assert.deepEqual(held.list().map(e => e.seq), [99]);
});

test("migrated malformed ciphertext makes poison progress without removing a failed metadata checkpoint", async t => {
  const { home, transport } = setup(t), held = createCipherFiles(home, "held");
  held.put({ msg_id: messageId(1), seq: 1, from: "relay", kind: "system", legacy_state: "new", body: "{" });
  await assert.rejects(createThinInbound({ home, transport, self, now, fs: diskFailure("renameSync", 1, /\.state\.json\./) }).releaseHeld(), { code: "ENOSPC" });
  assert.equal(held.list().length, 1);
  await createThinInbound({ home, transport, self, now }).releaseHeld();
  assert.equal(held.list().length, 0); assert.equal(readHomeState(home).transport.events[0].code, "malformed");
});

for (const [operation, pattern] of [["renameSync", /\.state\.json\./], ["unlinkSync", /\/held\/[^.].*\.json$/]]) test(`held overflow ${operation} failure remains retryable before receive can succeed`, async t => {
  const { home, transport } = setup(t, { confirmed: false }), heldLimits = { rows: 1, bytes: 1e9 };
  const rows = await Promise.all([1, 2].map(seq => delivery(transport, seq)));
  await createThinInbound({ home, transport, self, now, heldLimits }).receive(rows[0]);
  await assert.rejects(createThinInbound({ home, transport, self, now, heldLimits, fs: diskFailure(operation, 1, pattern) }).receive(rows[1]), { code: "ENOSPC" });
  await createThinInbound({ home, transport, self, now, heldLimits }).releaseHeld();
  assert.deepEqual(createCipherFiles(home, "held").list().map(e => e.seq), [2]);
});

test("migrated new ciphertext acquires held bounds without rewriting its raw envelope", async t => {
  const { home, transport } = setup(t, { confirmed: false }), held = createCipherFiles(home, "held");
  const rows = await Promise.all([1, 2, 3].map(seq => delivery(transport, seq)));
  for (const row of rows) held.put({ msg_id: row.msg_id, seq: row.seq, from: row.from, kind: "data", legacy_state: "new", body: JSON.stringify(row), received_at: now().toISOString() });
  await createThinInbound({ home, transport, self, now, heldLimits: { rows: 2, bytes: 1e9 } }).releaseHeld();
  const entries = held.list();
  assert.deepEqual(entries.map(e => e.seq), [2, 3]); assert.ok(entries.every(e => e.legacy_state === "held"));
  assert.deepEqual(entries.map(e => e.body), rows.slice(1).map(row => JSON.stringify(row)));
  assert.equal(createInbox(home).read().length, 0);
});

test("held bounds do not evict an unprocessed migrated proof before authentication", async t => {
  const { home, transport } = setup(t, { confirmed: false }), held = createCipherFiles(home, "held"), proof = Buffer.alloc(32, 1).toString("base64url");
  updateHomeState(home, s => { s.members.m_dev_1.pair_proof = proof; });
  const rows = [await delivery(transport, 1, { v: 1, type: "pair_proof", proof }), await delivery(transport, 2), await delivery(transport, 3)];
  for (const row of rows) held.put({ msg_id: row.msg_id, seq: row.seq, from: row.from, kind: "data", legacy_state: "new", body: JSON.stringify(row), received_at: now().toISOString() });
  await createThinInbound({ home, transport, self, now, heldLimits: { rows: 1, bytes: 1e9 } }).releaseHeld();
  assert.equal(readHomeState(home).members.m_dev_1.state, "confirmed");
  assert.deepEqual(createInbox(home).read().map(r => r.seq), [1, 2, 3]); assert.equal(held.list().length, 0);
});

test("empty held maintenance finishes an interrupted deletion without a state transaction", async t => {
  const { home, transport } = setup(t), held = createCipherFiles(home, "held");
  const entry = { msg_id: messageId(1), seq: 1, kind: "control", body: "sealed" };
  held.put(entry);
  assert.throws(() => createCipherFiles(home, "held", { fs: diskFailure("fsyncSync", 1, /\/held$/) }).remove(entry.msg_id), { code: "ENOSPC" });
  assert.equal(fs.existsSync(`${home}/held/${entry.msg_id}.json`), false);
  const retry = syncTrace();
  await createThinInbound({ home, transport, self, now, ...retry }).releaseHeld();
  assert.deepEqual(retry.synced, [`${home}/held`]);
});

test("nonempty held maintenance finishes an interrupted overflow eviction before success", async t => {
  const { home, transport } = setup(t, { confirmed: false }), heldLimits = { rows: 1, bytes: 1e9 };
  const inbound = options => createThinInbound({ home, transport, self, now, heldLimits, ...options });
  await inbound().receive(await delivery(transport, 1));
  const dir = `${home}/held`, evicted = `${dir}/${messageId(1)}.json`;
  const interrupted = syncTrace(path => {
    if (path === dir && !fs.existsSync(evicted)) throw Object.assign(new Error("fixture disk failure"), { code: "ENOSPC" });
  });
  await assert.rejects(inbound(interrupted).receive(await delivery(transport, 2)), { code: "ENOSPC" });
  assert.equal(fs.existsSync(evicted), false);
  const retained = createCipherFiles(home, "held").list();
  assert.deepEqual(retained.map(e => e.seq), [2]);
  await assert.rejects(inbound({ fs: diskFailure("fsyncSync", 1, /\/held$/) }).releaseHeld(), { code: "ENOSPC" });
  const retry = syncTrace();
  await inbound(retry).releaseHeld();
  assert.ok(retry.synced.includes(dir));
  assert.deepEqual(createCipherFiles(home, "held").list(), retained);
  assert.equal(readHomeState(home).members.m_dev_1.state, "joined");
  assert.deepEqual(readHomeState(home).transport.events.map(e => [e.seq, e.code]), [[1, "held_overflow"]]);
  assert.deepEqual(createInbox(home).read(), []);
});

for (const outcome of ['resolved', 'expired', 'invalid', 'pending_limit', 'rate_limited']) test(`access ${outcome} closes only its valid matching response wait`, async t => {
  const { home, transport } = setup(t);
  const send = createGenericSender({ home, transport, self, now });
  for (const request_ref of ['1'.repeat(32), '2'.repeat(32)]) await send({ type: 'access_request', innerText: JSON.stringify({ v: 1, type: 'access_request', request_ref,
    read: ['body_mass'], write: [], created_at: now().toISOString(), expires_at: new Date(now().getTime() + 86400000).toISOString() }) });
  await createOutbox({ home, now, relay: { postMessage: async () => ({ seq: 1 }) } }).flush();
  const inbound = createThinInbound({ home, transport, self, now });
  const reply = { v: 1, type: 'access_reply', request_ref: '1'.repeat(32), decided_at: now().toISOString().replace('.000Z', 'Z'), outcome,
    read: outcome === 'resolved' ? [{ type: 'body_mass', outcome: 'declined' }] : [], write: [],
    ...(['pending_limit', 'rate_limited'].includes(outcome) && { next_available_at: new Date(now().getTime() + 1000).toISOString().replace('.000Z', 'Z') }) };
  const active = () => Object.values(readHomeState(home).transport.response_waits).filter(w => w.completed_at === undefined);
  await inbound.receive(await delivery(transport, 1, { ...reply, decided_at: 'invalid' }));
  assert.equal(active().length, 2);
  await inbound.receive(await delivery(transport, 2, { ...reply, request_ref: '3'.repeat(32) }));
  assert.equal(active().length, 2);
  await inbound.receive(await delivery(transport, 3, reply));
  assert.equal(active().length, 1); assert.equal(active()[0].request_ref, '2'.repeat(32));
  await inbound.receive(await delivery(transport, 3, reply));
  await send({ type: 'access_request', innerText: JSON.stringify({ v: 1, type: 'access_request', request_ref: '1'.repeat(32), read: ['body_mass'], write: [], created_at: now().toISOString(), expires_at: new Date(now().getTime() + 86400000).toISOString() }) });
  await createOutbox({ home, now, relay: { postMessage: async () => ({ seq: 2 }) } }).flush();
  assert.equal(active().length, 1);
});

test('command replies match every target, id and version and unpair clears remaining waits', async t => {
  const { home, transport, pairing } = setup(t);
  pairing.join({ member_id: 'm_dev_2', role: 'device', public_key: keys.dev2.pk }, { verified: true });
  pairing.confirmFingerprint('m_dev_2', readHomeState(home).members.m_dev_2.fingerprint);
  const send = createGenericSender({ home, transport, self, now });
  const innerText = JSON.stringify({ v: 1, type: 'commands', commands: [{ command_id: 'one', version: 2 }, { command_id: 'two', version: 1 }, { command_id: 'three', version: 1 }] });
  for (const to of ['m_dev_1', 'm_dev_2']) await send({ type: 'commands', to, innerText });
  await createOutbox({ home, now, relay: { postMessage: async () => ({ seq: 1 }) } }).flush();
  const active = () => Object.values(readHomeState(home).transport.response_waits).filter(w => w.completed_at === undefined);
  const inbound = createThinInbound({ home, transport, self, now });
  await inbound.receive(await delivery(transport, 1, { v: 1, type: 'sync', more: false, acks: [{ command_id: 'one', version: 1, status: 'applied' }, { command_id: 'two', version: 1, status: 'rejected' }] }));
  assert.equal(active().length, 6);
  await inbound.receive(await delivery(transport, 2, { v: 1, type: 'sync', more: false, acks: [{ command_id: 'three', version: 1, status: 'applied' }, { command_id: 'one', version: 2, status: 'rejected', reason: 'invalid' }] }));
  assert.equal(active().length, 4);
  assert.equal(active().filter(w => w.member_id === 'm_dev_2').length, 3);
  await inbound.receive(await delivery(transport, 3, { v: 1, type: 'unpair', reason: 'user' }));
  assert.equal(active().length, 3);
  assert.deepEqual(Object.values(readHomeState(home).transport.command_wait_deadlines).map(w => w.member_id), ['m_dev_2', 'm_dev_2', 'm_dev_2']);
  pairing.revoke('m_dev_2'); assert.equal(Object.keys(readHomeState(home).transport.response_waits).length, 0);
  assert.equal(Object.keys(readHomeState(home).transport.command_wait_deadlines).length, 0);
});

for (const result of ['archive', 'nse_poke', 'declined', 'expired']) test(`diagnostics ${result} completes the matching wait while malformed and unrelated replies retain it`, async t => {
  const { home, transport } = setup(t), ref = 'd'.repeat(32);
  await createGenericSender({ home, transport, self, now })({ type: 'diagnostics_request', innerText: JSON.stringify({ v: 1, type: 'diagnostics_request', request_ref: ref,
    created_at: now().toISOString(), expires_at: new Date(now().getTime() + 86400000).toISOString() }) });
  await createOutbox({ home, now, relay: { postMessage: async () => ({ seq: 1 }) } }).flush();
  const archive = loadVectors('envelopes').cases.map(v => v.plaintext && JSON.parse(v.plaintext)).find(v => v?.type === 'diagnostics');
  if (result === 'nse_poke') archive.events.push({ at: archive.generated_at, kind: 'sync_started', trigger: 'nse_poke', reason: 'none', counts: {} });
  const isArchive = result === 'archive' || result === 'nse_poke';
  const inner = isArchive ? { ...archive, request_ref: ref } : { v: 1, type: 'diagnostics_reply', request_ref: ref, outcome: result, reason: result === 'declined' ? 'user' : 'deadline' };
  const inbound = createThinInbound({ home, transport, self, now });
  const active = () => Object.values(readHomeState(home).transport.response_waits).filter(w => w.completed_at === undefined);
  await inbound.receive(await delivery(transport, 1, { ...inner, request_ref: 'e'.repeat(32) }));
  assert.equal(active().length, 1);
  await inbound.receive(await delivery(transport, 2, { ...inner, ...(isArchive ? { events: 'invalid' } : { reason: 'invalid' }) }));
  assert.equal(active().length, 1);
  await inbound.receive(await delivery(transport, 3, inner));
  assert.equal(active().length, 0);
});

test('diagnostics final closes the held wait and an interim delivered afterward cannot reopen it', async t => {
  const { home, transport } = setup(t), ref = 'd'.repeat(32);
  const expires_at = '2026-11-06T12:00:00Z';
  await createGenericSender({ home, transport, self, now })({ type: 'diagnostics_request', innerText: JSON.stringify({ v: 1, type: 'diagnostics_request',
    request_ref: ref, created_at: now().toISOString(), expires_at }) });
  await createOutbox({ home, now, relay: { postMessage: async () => ({ seq: 1 }) } }).flush();
  const inbound = createThinInbound({ home, transport, self, now });
  const wait = () => Object.values(readHomeState(home).transport.response_waits)[0];
  const interim = { v: 1, type: 'request_status', request: 'diagnostics_request', request_ref: ref, status: 'awaiting_user', expires_at };
  await inbound.receive(await delivery(transport, 1, interim));
  assert.equal(wait().state, 'awaiting_user');
  await inbound.receive(await delivery(transport, 2, { v: 1, type: 'diagnostics_reply', request_ref: ref, outcome: 'declined', reason: 'user' }));
  const final = wait();
  assert.equal(final.completed_at, now().getTime());
  await inbound.receive(await delivery(transport, 3, interim));
  assert.deepEqual(wait(), final);
});

test('a reply checkpointed before the outbox success bookkeeping is recovered without reopening it', async t => {
  const { home, transport } = setup(t), ref = 'd'.repeat(32);
  await createGenericSender({ home, transport, self, now })({ type: 'diagnostics_request', innerText: JSON.stringify({ v: 1, type: 'diagnostics_request', request_ref: ref,
    created_at: now().toISOString(), expires_at: new Date(now().getTime() + 86400000).toISOString() }) });
  const inbound = createThinInbound({ home, transport, self, now });
  const relay = { postMessage: async () => {
    await inbound.receive(await delivery(transport, 1, { v: 1, type: 'diagnostics_reply', request_ref: ref, outcome: 'declined', reason: 'user' }));
    return { seq: 2 };
  } };
  await createOutbox({ home, relay, now }).flush();
  assert.ok(Object.values(readHomeState(home).transport.response_waits).every(w => w.completed_at !== undefined));
});

test('a command sent during inbound decryption still closes on that checkpointed acknowledgement', async t => {
  const { home, transport } = setup(t);
  await createGenericSender({ home, transport, self, now })({ type: 'commands', innerText: JSON.stringify({ v: 1, type: 'commands', commands: [{ command_id: 'one', version: 1 }] }) });
  const message = await delivery(transport, 1, { v: 1, type: 'sync', acks: [{ command_id: 'one', version: 1, status: 'applied' }] });
  const receive = transport.receive;
  transport.receive = async options => {
    const result = await receive(options);
    await createOutbox({ home, now, relay: { postMessage: async () => ({ seq: 2 }) } }).flush();
    return result;
  };
  await createThinInbound({ home, transport, self, now }).receive(message);
  assert.ok(Object.values(readHomeState(home).transport.response_waits).every(w => w.completed_at !== undefined));
});

test('earlier held data survives a lower relay sequence on a later revocation', async t => {
  const { home, transport, pairing } = setup(t, { confirmed: false });
  const inbound = createThinInbound({ home, transport, self, now, relay: { listMembers: async () => ({ members: [] }) } });
  const first = await delivery(transport, 1), second = await delivery(transport, 2);
  await inbound.receive({ ...first, seq: 100 });
  await inbound.receive(second);
  pairing.confirmFingerprint('m_dev_1', readHomeState(home).members.m_dev_1.fingerprint);
  await inbound.receive({ seq: 3, kind: 'system', event: 'member_revoked', body: { member_id: 'm_dev_1' } });
  assert.deepEqual(createInbox(home).read().map(r => r.msg_id), [first.msg_id, second.msg_id]);
  assert.equal(readHomeState(home).members.m_dev_1.state, 'revoked');
  assert.equal(createCipherFiles(home, 'held').list().length, 0);
});

test("a held message with a large saved sequence is released at the message limit", async t => {
  const { home, transport } = setup(t), held = createCipherFiles(home, "held");
  const row = await delivery(transport, 1);
  held.put({ msg_id: row.msg_id, seq: Number.MAX_SAFE_INTEGER, from: row.from, kind: row.kind, body: JSON.stringify(row), received_at: now().toISOString() });
  await createThinInbound({ home, transport, self, now }).releaseHeld();
  assert.equal(held.list().length, 0);
  assert.equal(createInbox(home).read()[0].seq, MAX_MESSAGE_SEQ);
  await createThinInbound({ home, transport, self, now }).receive(await delivery(transport, 2));
  assert.deepEqual(createInbox(home).read().map(r => r.seq), [MAX_MESSAGE_SEQ, 2]);
});
