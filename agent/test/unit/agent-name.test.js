import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { normalizeAgentName, renameRequest, saveAgentName, savedAgentName } from "../../src/agent-name.js";
import { loadConfigFile, resolveConfig, saveSelfUpdate } from "../../src/config.js";
import { b64uDecode } from "../../src/encoding.js";
import { createCipherFiles, readHomeState } from "../../src/home-state.js";
import { createOutbox } from "../../src/outbox.js";
import { createThinPoller } from "../../src/thin-poller.js";
import { createThinInbound } from "../../src/thin-inbound.js";
import { delivery, identity, keys, self, setup } from "../support/thin-transport.js";

const start = Date.parse("2026-11-05T12:00:00Z"), hour = 3_600_000;

function named(t) {
  const fixture = setup(t), { home, transport } = fixture;
  fs.writeFileSync(join(home, "config.json"), JSON.stringify({ name: "Claude agent" }), { mode: 0o600 });
  const clock = { at: start }, now = () => new Date(clock.at);
  const inbound = () => createThinInbound({ home, transport, self, now });
  const queued = async () => Promise.all(createCipherFiles(home, "outbox").list().filter(e => e.type === "agent_name").map(async e => ({ state: e.state,
    ...(await transport.receive({ envelope: JSON.parse(e.body), hubId: identity.hub_id,
      self: { memberId: keys.dev1.member_id, privateKey: b64uDecode(keys.dev1.sk) }, senderKeyOf: () => b64uDecode(keys.agent.pk) })).inner })));
  return { ...fixture, clock, inbound, queued };
}

test("a new name survives a restart whose environment still carries the old one", t => {
  const { home } = named(t), env = { SYNCKY_AGENT_NAME: "Claude agent" };
  assert.equal(saveAgentName(home, " Otto ", { now: start }), true);
  saveSelfUpdate(home, "off");
  assert.equal(resolveConfig({ env, file: loadConfigFile(home) }).name, "Otto");
  assert.equal(saveAgentName(home, "Otto", { now: start + 1 }), false);
  assert.deepEqual(savedAgentName(home), { name: "Otto", rev: start });
  saveAgentName(home, "Max", { now: start - hour });
  assert.equal(savedAgentName(home).rev, start + 1);
});

test("names that hide characters or pass for Syncky or Apple are refused", () => {
  const hidden = String.fromCodePoint(0x202e);
  for (const name of ["", "   ", "Apple  Health", "SYNCKY", `Ot${hidden}to`, "a\nb", "x".repeat(65), undefined, String.fromCodePoint(0xfe0f), `Syn${String.fromCodePoint(0x34f)}cky`]) {
    assert.throws(() => normalizeAgentName(name), { code: "invalid_input", detail: "agent_name" });
  }
  assert.equal(normalizeAgentName("Otto 🦊"), "Otto 🦊");
});

for (const name of ["Claude agent", "Max"]) test(`a first rename to ${name} is kept and sent when the environment names the agent differently`, async t => {
  const { home, inbound, queued } = named(t), environmentName = "Max";
  assert.equal(saveAgentName(home, name, { now: start, environmentName }), true);
  assert.equal(saveAgentName(home, name, { now: start + 1, environmentName }), false);
  for (const env of [{}, { SYNCKY_AGENT_NAME: environmentName }]) assert.equal(resolveConfig({ env, file: loadConfigFile(home) }).name, name);
  await inbound().releaseHeld();
  assert.deepEqual((await queued()).map(e => e.name), [name]);
});

test("a rename for another protocol version is refused", () => {
  const inner = { v: 2, type: "agent_name", name: "Otto" };
  assert.throws(() => renameRequest({ type: "agent_name", inner }), { code: "invalid_input" });
  assert.equal(renameRequest({ type: "agent_name", inner: { ...inner, v: 1 } }), "Otto");
});

test("an older name left by a crashed sender is never sent after a newer one", async t => {
  const { home, clock, inbound, queued } = named(t), files = createCipherFiles(home, "outbox");
  saveAgentName(home, "Otto", { now: start });
  await inbound().releaseHeld();
  files.update(files.list()[0].msg_id, { lease_owner: "crashed", lease_until: start + 30_000 });
  saveAgentName(home, "Max", { now: start + 1 });
  await inbound().releaseHeld();
  clock.at += 60_000;
  let posts = 0;
  await createOutbox({ home, now: () => new Date(clock.at), relay: { postMessage: async () => ({ seq: ++posts }) } }).flush();
  assert.equal(posts, 1);
  assert.deepEqual((await queued()).map(e => [e.name, e.state]), [["Otto", "failed"], ["Max", "sent"]]);
});

test("a name nobody changed is not sent", async t => {
  const { inbound, queued } = named(t);
  await inbound().releaseHeld();
  assert.deepEqual(await queued(), []);
});

test("a rename is resent with growing pauses until the phone reports it", async t => {
  const { home, transport, clock, inbound, queued } = named(t);
  saveAgentName(home, "Otto", { now: start });
  const message = { state: "pending", v: 1, type: "agent_name", name: "Otto", rev: start };
  await inbound().releaseHeld(); await inbound().releaseHeld();
  assert.deepEqual(await queued(), [message]);
  clock.at += hour;
  await inbound().releaseHeld();
  clock.at += hour;
  await inbound().releaseHeld();
  assert.deepEqual(await queued(), [{ ...message, state: "failed" }, message]);
  await inbound().receive(await delivery(transport, 1, { v: 1, type: "sync", agent_name: { name: "Otto", rev: start } }));
  assert.equal(readHomeState(home).members.m_dev_1.agent_name_shown, start);
  clock.at += 100 * hour;
  await inbound().releaseHeld();
  assert.equal((await queued()).length, 2);
});

test("a second rename replaces the one still waiting to be sent", async t => {
  const { home, inbound, queued } = named(t);
  saveAgentName(home, "Otto", { now: start });
  await inbound().releaseHeld();
  saveAgentName(home, "Max", { now: start + 1 });
  await inbound().releaseHeld();
  assert.deepEqual((await queued()).map(e => [e.name, e.state]), [["Otto", "failed"], ["Max", "pending"]]);
});

const requested = (name, rev) => ({ v: 1, type: "agent_name", name, rev });

test("receive once applies a request durably, reports it, and ignores replay and the receipt", async t => {
  const { home, transport, inbound, clock } = named(t);
  const rename = await delivery(transport, 1, requested("Otto", start + hour));
  const posts = [], emitted = [];
  const relay = {
    getMessages: async () => ({ messages: [rename], next_after: 1 }),
    ack: async () => ({}),
    postMessage: async envelope => { posts.push(envelope); return { seq: 2 }; },
  };
  const now = () => new Date(clock.at);
  await createThinPoller({ home, transport, self, relay, now, outbox: createOutbox({ home, relay, now }), onRecord: r => emitted.push(r) }).once();
  assert.deepEqual(savedAgentName(home), { name: "Otto", rev: start });
  assert.equal(resolveConfig({ env: { SYNCKY_AGENT_NAME: "Claude agent" }, file: loadConfigFile(home) }).name, "Otto");
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].inner, undefined);
  assert.equal(posts.length, 1);
  const report = await transport.receive({ envelope: JSON.parse(posts[0]), hubId: identity.hub_id,
    self: { memberId: keys.dev1.member_id, privateKey: b64uDecode(keys.dev1.sk) }, senderKeyOf: () => b64uDecode(keys.agent.pk) });
  assert.deepEqual(report.inner, requested("Otto", start));
  const receiver = inbound();
  assert.equal((await receiver.receive({ ...rename, seq: 2 })).status, "duplicate");
  await receiver.receive(await delivery(transport, 3, { v: 1, type: "sync", agent_name: { name: "Otto", rev: start } }));
  await receiver.releaseHeld();
  assert.deepEqual(savedAgentName(home), { name: "Otto", rev: start });
  assert.equal(readHomeState(home).transport.agent_name_request, undefined);
  assert.equal(createCipherFiles(home, "outbox").list().filter(e => e.type === "agent_name").length, 1);
});

test("a request admitted before a later local rename cannot overwrite it after restart", async t => {
  const { home, inbound, transport, queued } = named(t);
  await inbound().receive(await delivery(transport, 1, requested("Otto", start - 1)));
  assert.equal(readHomeState(home).transport.agent_name_request.name, "Otto");
  saveAgentName(home, "Max", { now: start });
  await inbound().releaseHeld();
  assert.deepEqual(savedAgentName(home), { name: "Max", rev: start });
  assert.deepEqual((await queued()).map(e => e.name), ["Max"]);
});

for (const reverse of [false, true]) {
  test(`two phones: the newest waiting request wins in ${reverse ? "reverse" : "forward"} order and both hear of it`, async t => {
    const { home, inbound, transport, pairing } = named(t);
    pairing.join({ member_id: keys.dev2.member_id, public_key: keys.dev2.pk, role: "device" }, { verified: true });
    pairing.confirmFingerprint(keys.dev2.member_id, readHomeState(home).members[keys.dev2.member_id].fingerprint);
    const first = await delivery(transport, 1, requested("Otto", start - 2 * hour));
    const second = await delivery(transport, 2, requested("Max", start - hour), {
      from: keys.dev2.member_id, senderPrivateKey: b64uDecode(keys.dev2.sk),
    });
    const receiver = inbound();
    for (const [index, envelope] of (reverse ? [second, first] : [first, second]).entries()) await receiver.receive({ ...envelope, seq: index + 1 });
    await receiver.releaseHeld();
    assert.deepEqual(savedAgentName(home), { name: "Max", rev: start - hour });
    const told = createCipherFiles(home, "outbox").list().filter(e => e.type === "agent_name").flatMap(e => e.to);
    assert.deepEqual(told.sort(), [keys.dev1.member_id, keys.dev2.member_id].sort());
  });
}

test("invalid names, revision, version and extra keys stay in the inbox without applying", async t => {
  const { home, inbound, transport } = named(t);
  const receiver = inbound();
  const invalid = [requested("Apple Health", start), requested(" Otto ", start), requested("Otto", 0),
    { ...requested("Otto", start), v: 2 }, { ...requested("Otto", start), extra: true }];
  for (const [index, body] of invalid.entries()) {
    assert.equal((await receiver.receive(await delivery(transport, index + 1, body))).status, "stored");
  }
  await receiver.releaseHeld();
  assert.equal(savedAgentName(home).rev, undefined);
  assert.equal((await receiver.receive(await delivery(transport, 10, requested("Max", start)))).status, "stored");
  await receiver.releaseHeld();
  assert.deepEqual(savedAgentName(home), { name: "Max", rev: start });
});

test("a phone clock far ahead is capped and cannot block a subsequent local rename", async t => {
  const { home, inbound, transport, queued } = named(t);
  saveAgentName(home, "Original", { now: start - 1 });
  await inbound().receive(await delivery(transport, 1, requested("Otto", start + 30 * 24 * hour)));
  await inbound().releaseHeld();
  assert.deepEqual(savedAgentName(home), { name: "Otto", rev: start });
  assert.deepEqual(await queued(), [{ state: "pending", ...requested("Otto", start) }]);
  saveAgentName(home, "Max", { now: start + 1 });
  assert.deepEqual(savedAgentName(home), { name: "Max", rev: start + 1 });
});

test("a behind-clock request with the known revision plus one changes the name", async t => {
  const { home, inbound, transport, queued } = named(t);
  saveAgentName(home, "Original", { now: start - 10 });
  await inbound().receive(await delivery(transport, 1, requested("Otto", start - 9)));
  await inbound().releaseHeld();
  assert.deepEqual(savedAgentName(home), { name: "Otto", rev: start - 9 });
  assert.deepEqual(await queued(), [{ state: "pending", ...requested("Otto", start - 9) }]);
});

for (const alreadyShown of [false, true]) {
  test(`a stale request reports the local name again despite ${alreadyShown ? "a receipt" : "resend backoff"}, then a new revision works`, async t => {
    const { home, inbound, transport, queued } = named(t);
    const receiver = inbound();
    const knownRev = start - 10, localRev = start;
    saveAgentName(home, "Original", { now: knownRev });
    saveAgentName(home, "Local", { now: localRev });
    await receiver.releaseHeld();
    assert.equal((await queued()).length, 1);
    if (alreadyShown) {
      await receiver.receive(await delivery(transport, 1, { v: 1, type: "sync", agent_name: { name: "Local", rev: localRev } }));
    }
    await receiver.receive(await delivery(transport, 2, requested("Otto", knownRev + 1)));
    await receiver.releaseHeld();
    assert.deepEqual(savedAgentName(home), { name: "Local", rev: localRev });
    assert.deepEqual((await queued()).map(e => [e.name, e.rev, e.state]),
      [["Local", localRev, "failed"], ["Local", localRev, "pending"]]);
    await receiver.receive(await delivery(transport, 3, requested("Otto", localRev + 1)));
    await receiver.releaseHeld();
    assert.deepEqual(savedAgentName(home), { name: "Otto", rev: localRev + 1 });
    assert.deepEqual((await queued()).at(-1), { state: "pending", ...requested("Otto", localRev + 1) });
  });
}

test("a request left by a crash after the config write is not applied twice", async t => {
  const { home, inbound, transport } = named(t);
  await inbound().receive(await delivery(transport, 1, requested("Otto", start + hour)));
  saveAgentName(home, "Otto", { now: start });
  await inbound().releaseHeld();
  assert.deepEqual(savedAgentName(home), { name: "Otto", rev: start });
  assert.equal(readHomeState(home).transport.agent_name_request, undefined);
});

test("a damaged stored request is discarded without making the home unreadable", t => {
  const { home } = named(t);
  const path = join(home, "state.json"), state = readHomeState(home);
  state.transport.agent_name_request = { ...requested("Otto", start), unknown: true };
  fs.writeFileSync(path, JSON.stringify(state));
  assert.equal(readHomeState(home).transport.agent_name_request, undefined);
});

test("a waiting request from a phone with a fast clock does not overwrite a later local rename", async t => {
  const { home, clock, inbound, transport } = named(t);
  await inbound().receive(await delivery(transport, 1, requested("Otto", start + hour)));
  clock.at += 60_000;
  saveAgentName(home, "Max", { now: clock.at });
  clock.at += 60_000;
  await inbound().releaseHeld();
  assert.equal(savedAgentName(home).name, "Max");
});

test("a config file that cannot be replaced does not stop receiving", async t => {
  const { home, transport, clock } = named(t);
  const locked = { ...fs, renameSync(from, to) {
    if (String(to).endsWith("config.json")) throw Object.assign(new Error("busy"), { code: "EBUSY" });
    return fs.renameSync(from, to);
  } };
  const receiver = createThinInbound({ home, transport, self, fs: locked, now: () => new Date(clock.at) });
  await receiver.receive(await delivery(transport, 1, requested("Otto", start)));
  await receiver.releaseHeld();
  assert.equal(savedAgentName(home).name, "Claude agent");
  assert.equal(readHomeState(home).transport.agent_name_request, undefined);
  assert.equal((await receiver.receive(await delivery(transport, 2, requested("Max", start)))).status, "stored");
});

for (const waiting of [false, true]) test(`the later of two requests with one revision wins, ${waiting ? "both waiting" : "the first already applied"}`, async t => {
  const { home, inbound, transport } = named(t), receiver = inbound();
  saveAgentName(home, "Original", { now: start });
  await receiver.receive(await delivery(transport, 1, requested("Otto", start + 1)));
  if (!waiting) await receiver.releaseHeld();
  await receiver.receive(await delivery(transport, 2, requested("Max", start + 1)));
  await receiver.releaseHeld();
  assert.equal(savedAgentName(home).name, "Max");
});
