import assert from "node:assert/strict";
import { test } from "node:test";
import { forgetThinMember, readHomeState, updateHomeState } from "../../src/home-state.js";
import { INBOX_SEEN_CLOCK_SKEW_MS, INBOX_SEEN_RETENTION_MS } from "../../src/inbox.js";
import { createMcpServer } from "../../src/mcp.js";
import { localStatus, readInbox } from "../../src/runtime.js";
import { createThinInbound } from "../../src/thin-inbound.js";
import * as older from "../fixtures/agent-0.4.1/home-state.js";
import { delivery, keys, now, self, setup } from "../support/thin-transport.js";

const scope = { read: "all", write: "all" };
const run = {
  push_sent_at: new Date(now().getTime() - 2500).toISOString(), started_by: "push", joined_by: ["foreground", "background", "future_trigger2"],
  started_at: new Date(now().getTime() - 1500).toISOString(), app_at_start: "just_started", app_now: "on_screen",
  process_age_s: 2, app: "1.1.0 (102)",
};

function phone(t) {
  const { home, transport, pairing } = setup(t);
  const id = keys.dev1.member_id;
  const receive = async (seq, inner, options) => createThinInbound({ home, transport, self, now })
    .receive(await delivery(transport, seq, { v: 1, type: "sync", ...(inner.run && { scope }), ...inner }, options));
  return {
    home, receive, revoke: () => pairing.revoke(id),
    member: () => readHomeState(home).members[id],
    status: () => localStatus(home, { status: () => ({}) }).members.find(m => m.member_id === id),
    inbox: () => readInbox(home, { type: "sync" }).records,
  };
}

test("a late sync cannot roll back status, and a newer message after a sequence reset still updates it", async t => {
  const { receive, member, status, inbox } = phone(t);
  assert.equal(status().last_sync, undefined);
  await receive(1, { run });
  const latest = { started_by: "future_start", started_at: run.started_at,
    app_at_start: "background", app_now: "background", process_age_s: 12 };
  await receive(5, { run: latest }, { msgId: "01a1ab94-8601-7000-8000-000000000005" });
  await receive(4, { run, actions: [] });
  const saved = { ...latest, received_at: inbox().find(r => r.seq === 5).received_at };
  assert.deepEqual(member().last_sync, saved);
  assert.deepEqual(status().last_sync, saved);
  assert.deepEqual(inbox().find(r => r.seq === 4).inner.run, run);
  await receive(2, { run }, { msgId: "01a1ab94-8602-7000-8000-000000000002" });
  assert.deepEqual(status().last_sync, { ...run, received_at: now().toISOString() });
});

test("bad or missing run data neither drops a sync nor replaces the last valid run", async t => {
  const { receive, member, inbox } = phone(t);
  await receive(1, { run });
  const saved = member().last_sync;
  assert.ok(saved);
  let seq = 1;
  for (const invalid of [undefined, null, { ...run, push_sent_at: null }, { ...run, push_sent_at: now().getTime() },
    { ...run, push_sent_at: "2026-02-30T00:00:00Z" }, { ...run, push_sent_at: "2026-11-05T13:00:00+01:00" },
    { ...run, started_by: "bad-name" },
    { ...run, joined_by: ["push"] }, { ...run, joined_by: ["widget", "widget"] },
    { ...run, joined_by: Array.from({ length: 9 }, (_, i) => "cause" + i) },
    { ...run, started_at: "2026-02-30T00:00:00Z" }, { ...run, app_now: "just_started" },
    { ...run, process_age_s: 1.5 }, { ...run, process_age_s: 31536001 }, { ...run, app: "x".repeat(41) }]) {
    assert.equal((await receive(++seq, { run: invalid, actions: [] })).status, "stored");
    assert.deepEqual(member().last_sync, saved);
  }
  assert.equal(member().actions_seq, seq);
  assert.equal(inbox().length, seq);
});

test("a field added by a later app does not hide the run and is not kept", async t => {
  const { receive, member, inbox } = phone(t);
  await receive(1, { run: { ...run, later_field: "x" } });
  assert.deepEqual(member().last_sync, { ...run, received_at: inbox()[0].received_at });
});

test("unpair clears run data and a delayed sync cannot restore it", async t => {
  const { receive, member, status } = phone(t);
  await receive(1, { run });
  assert.ok(member().last_sync);
  await receive(3, { type: "unpair", reason: "user" });
  assert.equal(member().last_sync, undefined);
  await receive(2, { run });
  assert.equal(member().last_sync, undefined);
  assert.equal(member().last_sync_seq, undefined);
  assert.equal(member().last_sync_msg_id, undefined);
  assert.equal(status().last_sync, undefined);
});

for (const [event, change] of [
  ["unpair", state => { state.members[keys.dev1.member_id].unpair_reason = "user"; }],
  ["revocation", state => { state.members[keys.dev1.member_id].state = "revoked"; }],
  ["hub deletion", state => { state.transport.hub_deleted = "1"; }],
]) test(`a run left by an older agent after ${event} is hidden immediately and erased on the next write`, async t => {
  const { home, receive, member, status } = phone(t);
  await receive(1, { run });
  const diskMember = () => older.readHomeState(home).members[keys.dev1.member_id];
  older.updateHomeState(home, change);
  assert.equal(status().last_sync, undefined);
  const saved = diskMember(), current = member();
  for (const key of ["last_sync", "last_sync_seq", "last_sync_msg_id"]) {
    assert.ok(Object.hasOwn(saved, key));
    assert.equal(current[key], undefined);
  }
  updateHomeState(home, () => {});
  const written = diskMember();
  assert.equal(written.last_sync, undefined);
  assert.equal(written.last_sync_seq, undefined);
  assert.equal(written.last_sync_msg_id, undefined);
});

test("revoking a phone without an unpair message clears its saved run", async t => {
  const { receive, member, revoke } = phone(t);
  await receive(1, { run });
  assert.ok(member().last_sync);
  revoke();
  assert.equal(member().last_sync, undefined);
});

test("a confirmed relay departure clears the run when the unpair notice expired", async t => {
  const { home, transport } = setup(t);
  const id = keys.dev1.member_id;
  const member = () => readHomeState(home).members[id];
  const relay = { listMembers: async () => ({ members: [] }) };
  let at = now().getTime();
  const inbound = createThinInbound({ home, transport, self, relay, now: () => new Date(at) });
  await inbound.receive(await delivery(transport, 1, { v: 1, type: "sync", scope, run }));
  const notice = await delivery(transport, 2, { v: 1, type: "unpair", reason: "user" });
  at += INBOX_SEEN_RETENTION_MS + INBOX_SEEN_CLOCK_SKEW_MS + 1;
  assert.equal((await inbound.receive(notice)).code, "expired");
  assert.ok(member().last_sync);
  await inbound.receive({ seq: 3, kind: "system", event: "member_revoked", body: { member_id: id, self: true } });
  assert.equal(member().state, "revoked");
  assert.equal(member().last_sync, undefined);
  assert.equal(member().last_sync_seq, undefined);
  assert.equal(member().last_sync_msg_id, undefined);
});

for (const flag of ["hub_deleted", "hub_revoked"]) test(`${flag} clears the saved run even while the phone remains confirmed`, async t => {
  const { home, receive, member, status } = phone(t);
  await receive(1, { run });
  assert.ok(status().last_sync);
  updateHomeState(home, state => { state.transport[flag] = true; });
  assert.equal(member().state, "confirmed");
  assert.equal(member().last_sync, undefined);
  assert.equal(member().last_sync_seq, undefined);
  assert.equal(member().last_sync_msg_id, undefined);
  assert.equal(status().last_sync, undefined);
});

test("forget removes the sync from the inbox after revocation clears the working copy", async t => {
  const { home, receive, member, revoke, inbox } = phone(t);
  await receive(1, { run });
  revoke();
  assert.deepEqual(inbox()[0].inner.run, run);
  forgetThinMember(home, keys.dev1.member_id, { yes: true });
  assert.equal(member().last_sync, undefined);
  assert.deepEqual(inbox(), []);
});

test("MCP shows the current app state in status while preserving both packets from one run in the inbox", async t => {
  const { home, receive } = phone(t);
  const later = { ...run, app_now: "background" };
  await receive(1, { run });
  await receive(2, { run: later });
  const server = createMcpServer({ handlers: {
    syncky_status: () => localStatus(home, { status: () => ({}) }),
    syncky_inbox: args => readInbox(home, args),
  } });
  const call = async name => (await server.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name } })).result.structuredContent;
  const device = (await call("syncky_status")).members.find(m => m.member_id === keys.dev1.member_id);
  assert.deepEqual(device.last_sync, { ...later, received_at: now().toISOString() });
  assert.deepEqual((await call("syncky_inbox")).records.map(record => record.inner.run), [run, later]);
});
