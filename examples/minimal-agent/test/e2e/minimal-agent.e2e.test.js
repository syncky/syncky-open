import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

import { publicPairCode } from "../../../../agent/src/pair-code.js";
import { createFakePhone, sevenDaysOfStepsAndHeartRate } from "../../../../agent/test/support/fake-phone.js";
import { tempHome, waitFor } from "../../../../agent/test/support/helpers.js";
import { buildPairUri, generateKeys, loadState, sealEnvelope, unb64u } from "../../agent.mjs";

const RELAY = process.env.SYNCKY_E2E_RELAY;
const AGENT = fileURLToPath(new URL("../../agent.mjs", import.meta.url));
const TEST_TIMEOUT_MS = 120_000;
const WAIT = { timeoutMs: 60_000, intervalMs: 200 };
const DAY_END = new Date("2026-10-12T10:00:00Z");
const MARKER_VALUE = 73.123457;

const RELAY_ORIGIN = RELAY ? new URL(RELAY).origin : null;
const SYNCKY_RELAY = RELAY_ORIGIN !== null && /^https:\/\/relay(?:-[a-z][a-z0-9]*(?:-[a-z0-9]+)*)?\.syncky\.app$/.test(RELAY_ORIGIN);
const SKIP = RELAY ? false : "SYNCKY_E2E_RELAY is not set; point it at a relay to run these tests";

describe("minimal agent against a real relay", { skip: SKIP }, () => {
  const homes = [];
  const outputs = [];
  const secrets = [];

  function start(home, args) {
    const env = { ...process.env, SYNCKY_HOME: home };
    for (const key of ["SYNCKY_E2E_RELAY", "SYNCKY_E2E_INVITE"]) delete env[key];
    const child = spawn(process.execPath, [AGENT, ...args], { env, stdio: ["pipe", "pipe", "pipe"] });
    const proc = { child, stdout: "", stderr: "" };
    child.stdout.on("data", (c) => (proc.stdout += c));
    child.stderr.on("data", (c) => (proc.stderr += c));
    proc.exited = new Promise((resolve, reject) => {
      child.on("error", reject);
      child.on("close", (status) => {
        outputs.push({ what: `minimal agent ${args[0]}`, stdout: proc.stdout, stderr: proc.stderr });
        resolve({ status, stdout: proc.stdout, stderr: proc.stderr });
      });
    });
    proc.waitFor = (re, what) => waitFor(() => re.exec(proc.stdout), { ...WAIT, what: `${what} in the output of ${args[0]}` });
    return proc;
  }

  async function run(home, args) {
    const proc = start(home, args);
    proc.child.stdin.end();
    const res = await proc.exited;
    assert.equal(res.status, 0, `${args.join(" ")} exited ${res.status}: ${res.stderr}`);
    return res.stdout;
  }

  async function initAgent(name) {
    const h = tempHome();
    homes.push(h);
    const out = await run(h.home, ["init", "--relay", RELAY, "--name", name]);
    const state = loadState(h.home);
    assert.match(out, new RegExp(`^Registered ${state.member_id} in ${state.hub_id}\\.`));
    secrets.push(["agent token", state.token], ["agent private key", state.sk]);
    return { home: h.home, state };
  }

  async function resolveShortLink(uri) {
    const short = /^https:\/\/((?:[a-z][a-z0-9]*(?:-[a-z0-9]+)*\.)?syncky\.app)\/pair#v=3([A-Za-z0-9_-]{21}[AQgw])$/.exec(uri);
    assert.ok(short, "pair on a Syncky relay must print a short pairing link");
    const [, site, fingerprint] = short;
    assert.equal(site === "syncky.app" ? "https://relay.syncky.app" : `https://relay-${site}`, RELAY_ORIGIN);
    const response = await fetch(`${RELAY_ORIGIN}/v1/pair-links/${fingerprint}`, { redirect: "error", signal: AbortSignal.timeout(10_000) });
    assert.equal(response.status, 200, "the short link must resolve");
    const record = await response.json();
    unb64u(record.salt, 16);
    const binding = `syncky-link-v3|${record.agent_public_key}|${record.hub_id}|${record.pairing_id}|${record.salt}|${record.agent_name}`;
    const resolved = createHash("sha256").update(binding, "utf8").digest().subarray(0, 16).toString("base64url");
    assert.ok(resolved === fingerprint, "resolved pairing details must match the fingerprint");
    return record;
  }

  function longLinkValues(uri) {
    const params = new URLSearchParams(new URL(uri).hash.slice(1));
    assert.deepEqual([...params.keys()], ["v", "r", "h", "p", "k", "n", ...(RELAY.startsWith("http://") ? ["s"] : [])]);
    return { hub_id: params.get("h"), pairing_id: params.get("p"), agent_public_key: params.get("k"), agent_name: params.get("n") };
  }

  async function joinPhone(t, home, phoneName) {
    const proc = start(home, ["pair", "--wait", "60"]);
    t.after(async () => {
      proc.child.kill();
      await proc.exited;
    });
    proc.child.stdin.end();
    const [, uri] = await proc.waitFor(/^(https:\/\/\S+\/pair#v=3\S*)\n/m, "the pairing URI");
    const { hub_id, pairing_id, agent_public_key, agent_name } = SYNCKY_RELAY ? await resolveShortLink(uri) : longLinkValues(uri);
    const [, shown, choice] = await proc.waitFor(/^Pairing code \(for the owner: show it in this chat, they pick it on the iPhone\): (\d{3} \d{3}) (\d{3})\n/m, "the pairing code");
    const expected = publicPairCode(hub_id, pairing_id, agent_public_key);
    assert.equal(shown, expected.shown);
    assert.ok(expected.choices.includes(choice));
    const phone = createFakePhone({ relayUrl: RELAY, name: phoneName });
    await phone.pair(SYNCKY_RELAY ? buildPairUri({ relay_base: RELAY_ORIGIN, hub_id, pairing_id, agent_public_key, agent_name }) : uri);
    secrets.push(["phone token", phone.token]);
    await proc.waitFor(new RegExp(`\\(${phone.memberId}\\) joined\\. Waiting for it to pick the code`), "the join");
    return { proc, phone, choice };
  }

  const agentPending = async (state) => {
    const res = await fetch(`${RELAY}/v1/messages`, { headers: { Authorization: `Bearer ${state.token}`, Accept: "application/json" } });
    assert.equal(res.status, 200);
    return (await res.json()).messages;
  };

  before(async () => {
    const health = await fetch(`${RELAY}/v1/health`);
    assert.equal(health.status, 200, "the relay under SYNCKY_E2E_RELAY is not healthy");
  });

  after(() => homes.forEach((h) => h.cleanup()));

  it("pairs by the phone's pick", { timeout: TEST_TIMEOUT_MS }, async (t) => {
    const { home, state } = await initAgent("E2E minimal agent");
    const { proc, phone, choice } = await joinPhone(t, home, "E2E iPhone");
    await phone.sendPairPick(choice);
    const paired = await proc.exited;
    assert.equal(paired.status, 0, paired.stderr);
    assert.equal(phone.agentMemberId, state.member_id);
    assert.match(paired.stdout, new RegExp(`seq \\d+: member_joined ${phone.memberId}$`, "m"));
    assert.match(paired.stdout, new RegExp(`seq \\d+: ${phone.memberId} picked the right code; confirmed$`, "m"));
    assert.match(paired.stdout, new RegExp(`Confirmed ${phone.memberId}\\.`));
    assert.doesNotMatch(paired.stdout, /\[y\/N\]|Fingerprint/);
    assert.equal(loadState(home).members[phone.memberId].state, "confirmed");
    assert.deepEqual(await phone.fetchCommands(), []);
    assert.deepEqual(phone.openFailures, []);
    assert.deepEqual(phone.controlReceived.map((m) => m.type), ["confirmed"]);
    assert.deepEqual(await agentPending(state), []);

    const marker = { uuid: randomUUID().toUpperCase(), type: "heart_rate", value: MARKER_VALUE, unit: "count/min", start: "2026-10-12T08:00:00Z", end: "2026-10-12T08:00:00Z", source: { app: "com.apple.Health", device: null } };
    secrets.push(["marker sample value", String(MARKER_VALUE)], ["marker sample uuid", marker.uuid]);
    const day = [...sevenDaysOfStepsAndHeartRate({ now: DAY_END, days: 1 }), marker];
    const chunks = await phone.sendSync({ samples: day });
    assert.equal(chunks.length, 1);

    const polled = await run(home, ["poll", "--once"]);
    assert.match(polled, new RegExp(`seq ${chunks[0].seq}: sync from ${phone.memberId}: samples steps=24 heart_rate=145; deleted 0; acks 0`));
    assert.equal(loadState(home).last_seq, chunks[0].seq);
    assert.deepEqual(await agentPending(state), []);

    const sent = await run(home, ["send-water", "0.25", "--to", phone.memberId]);
    assert.match(sent, new RegExp(`^Sent c_1 to ${phone.memberId}\\.`));
    const command = loadState(home).commands.c_1;
    assert.equal(command.state, "sent");
    assert.ok(Number.isSafeInteger(command.seq));

    const commands = await phone.fetchCommands();
    assert.deepEqual(phone.openFailures, []);
    assert.deepEqual(commands.map((c) => [c.command_id, c.version, c.op, c.type, c.value, c.unit]), [["c_1", 1, "write", "dietary_water", 0.25, "L"]]);
    const [ack] = await phone.answer(commands);
    assert.deepEqual(ack, { command_id: "c_1", version: 1, status: "applied" });
    assert.equal(phone.applyCount, 1);

    const acked = await run(home, ["poll", "--once"]);
    assert.match(acked, new RegExp(`sync from ${phone.memberId}: samples none; deleted 0; acks 1`));
    assert.deepEqual(await agentPending(state), []);
    const status = await run(home, ["status"]);
    assert.match(status, new RegExp(`^member ${phone.memberId} "E2E iPhone": confirmed$`, "m"));
    assert.match(status, new RegExp(`^command c_1 v1 dietary_water to ${phone.memberId}: applied$`, "m"));
  });

  it("a pick sealed under another device key leaves the phone joined and unconfirmed", { timeout: TEST_TIMEOUT_MS }, async (t) => {
    const { home, state } = await initAgent("E2E minimal agent (wrong key)");
    const { proc, phone, choice } = await joinPhone(t, home, "E2E unconfirmed iPhone");
    const swapped = await generateKeys();
    secrets.push(["other private key", swapped.sk]);
    const envelope = await sealEnvelope({
      hubId: state.hub_id, from: phone.memberId, sk: swapped.sk, recipients: [{ member_id: state.member_id, pk: state.pk }],
      plaintext: JSON.stringify({ v: 1, type: "pair_pick", choice }), kind: "control",
    });
    const pick = await phone.postEnvelope(envelope);
    await proc.waitFor(new RegExp(`seq ${pick.seq}: skipped \\(hpke_open_failed\\)`), "the unauthenticated pick to be skipped");
    await waitFor(() => loadState(home).acked_seq >= pick.seq, { ...WAIT, what: "the skipped pick to be acked" });
    proc.child.kill();
    await proc.exited;

    const member = loadState(home).members[phone.memberId];
    assert.equal(member.state, "joined");
    assert.equal(member.pick, undefined);
    assert.ok(member.answer === choice, "the pick answer was consumed");
    assert.deepEqual(await phone.fetchCommands(), []);
    assert.deepEqual(phone.controlReceived, []);

    const refused = start(home, ["send-water", "0.25", "--to", phone.memberId]);
    refused.child.stdin.end();
    const res = await refused.exited;
    assert.equal(res.status, 2);
    assert.match(res.stderr, /is not a confirmed device/);
    await run(home, ["poll", "--once"]);
    const status = await run(home, ["status"]);
    assert.match(status, new RegExp(`^member ${phone.memberId} "E2E unconfirmed iPhone": not confirmed$`, "m"));
  });

  it("never prints tokens, private keys or sample values", { timeout: TEST_TIMEOUT_MS }, () => {
    assert.ok(outputs.length >= 10);
    for (const { what, stdout, stderr } of outputs) {
      for (const [label, needle] of secrets) {
        assert.ok(!stderr.includes(needle), `stderr of ${what} contains the ${label}`);
        assert.ok(!stdout.includes(needle), `stdout of ${what} contains the ${label}`);
      }
      assert.doesNotMatch(stdout + stderr, /"type":"(?:sync|pair_pick)"/, `${what} prints inner JSON`);
    }
  });
});
