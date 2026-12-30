import { startLegacyPairing } from '../support/legacy-pairing.js';
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";

import { agentBin } from "../support/agent-bin.js";
import { createFakePhone, deterministicUuid } from "../support/fake-phone.js";
import { tempHome, waitFor } from "../support/helpers.js";
import { waitForSend } from "../support/send-receipt.js";

const RELAY = process.env.SYNCKY_E2E_RELAY;
const INVITE = process.env.SYNCKY_E2E_INVITE || "dev-invite";
const INTERVAL_S = Number(process.env.SYNCKY_E2E_SEND_INTERVAL_S);
const BURST = Number(process.env.SYNCKY_E2E_SEND_BURST);
if (process.env.SYNCKY_E2E_SEND_INTERVAL_S !== undefined) {
  assert.ok(Number.isInteger(BURST) && BURST > 0, "SYNCKY_E2E_SEND_BURST must be a positive integer when SYNCKY_E2E_SEND_INTERVAL_S is set");
}
const BIN = process.env.SYNCKY_E2E_AGENT_BIN || agentBin();
const agentSpawn = (args) => (/\.m?js$/.test(BIN) ? [process.execPath, [BIN, ...args]] : [BIN, args]);
const RECEIVE_FIXTURE = fileURLToPath(new URL('../support/receive-fixture.js', import.meta.url));
const TEST_TIMEOUT_MS = 60_000 + INTERVAL_S * 5000;
const WAIT = { timeoutMs: 30_000, intervalMs: 250 };

const SKIP = RELAY && INTERVAL_S > 0 ? false : "SYNCKY_E2E_RELAY and SYNCKY_E2E_SEND_INTERVAL_S are not set";

// The agent and relay unit tests each fake the other side.
describe("retries against a real relay lose and repeat nothing (wrangler dev)", { skip: SKIP }, () => {
  const homes = [];

  after(() => {
    for (const home of homes) home.cleanup();
  });

  function run(home, args, input) {
    const env = { ...process.env, SYNCKY_INVITE: INVITE, SYNCKY_LOG_LEVEL: "info" };
    for (const key of ["SYNCKY_AGENT_HOME", "SYNCKY_E2E_RELAY", "SYNCKY_E2E_INVITE", "SYNCKY_RELAY_URL", "SYNCKY_LOG_LEVEL"]) delete env[key];
    return new Promise((resolve, reject) => {
      const command = args[0] === "receive"
        ? [process.execPath, [RECEIVE_FIXTURE, "--agent-bin", BIN, "--home", home, "--once"]]
        : agentSpawn(["--home", home, ...args, ...(args[0] === "send" ? [] : ["--json"])]);
      const child = spawn(...command, { env, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"] });
      if (input !== undefined) { child.stdin.on("error", () => {}); child.stdin.end(input); }
      const timer = setTimeout(() => child.kill("SIGKILL"), 60_000);
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (c) => (stdout += c));
      child.stderr.on("data", (c) => (stderr += c));
      child.on("error", reject);
      child.on("close", (code) => {
        clearTimeout(timer);
        if (code !== 0) {
          const lastLine = stderr.split(/\r?\n/).filter(line => line.trim()).at(-1);
          return reject(new Error(`agent ${args[0]} exited ${code}${lastLine ? `: ${lastLine}` : ""}`));
        }
        resolve(args[0] === "receive" ? {} : JSON.parse(stdout));
      });
    });
  }

  async function lossyRelay(t) {
    const state = { ackFault: null, gets: [], lostAcks: [] };
    const server = createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const isAck = req.method === "POST" && req.url === "/v1/acks";
      const lose = (status) => {
        state.lostAcks.push({ up_to_seq: JSON.parse(Buffer.concat(chunks)).up_to_seq, status });
        req.socket.destroy();
      };
      if (isAck && state.ackFault === "lost request") return lose(null);
      const { host, connection, "content-length": length, ...headers } = req.headers;
      const answer = await fetch(new URL(req.url, RELAY), { method: req.method, headers, body: chunks.length ? Buffer.concat(chunks) : undefined }).catch(() => null);
      const body = answer && Buffer.from(await answer.arrayBuffer());
      if (!answer) return req.socket.destroy();
      if (isAck && state.ackFault === "lost answer") return lose(answer.status);
      if (req.method === "GET" && req.url.startsWith("/v1/messages")) state.gets.push({ after: new URL(req.url, RELAY).searchParams.get("after"), rows: JSON.parse(body).messages?.length });
      const { "content-encoding": encoding, "content-length": size, "transfer-encoding": transfer, ...sent } = Object.fromEntries(answer.headers);
      res.writeHead(answer.status, sent).end(body);
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    t.after(() => { server.closeAllConnections(); server.close(); });
    return Object.assign(state, { url: `http://127.0.0.1:${server.address().port}` });
  }

  async function pairedAgent(name, relay = RELAY) {
    const t = tempHome();
    homes.push(t);
    await run(t.home, ["init", "--relay", relay, "--name", name]);
    const pairing = await startLegacyPairing(t.home);
    assert.equal(pairing.version, 2);
    const phone = createFakePhone({ relayUrl: relay, name: `${name} iPhone` });
    await phone.pair(pairing.uri);
    return { home: t.home, phone };
  }

  async function confirmByProof(home, phone) {
    await phone.sendPairProof();
    await run(home, ["receive", "--once"]);
    await waitFor(async () => {
      await run(home, ["receive", "--once"]);
      return (await run(home, ["status"])).members.some(m => m.member_id === phone.memberId && m.state === "confirmed");
    }, { ...WAIT, what: "phone proof confirmation" });
    await waitFor(async () => {
      await run(home, ["receive", "--once"]);
      await phone.fetchCommands();
      return phone.controlReceived.some(m => m.type === "confirmed");
    }, { ...WAIT, what: "phone confirmation delivery" });
  }

  for (const fault of ["lost request", "lost answer"]) it(`a page whose acknowledgement fails with a ${fault} is received once`, { timeout: TEST_TIMEOUT_MS }, async t => {
    const relay = await lossyRelay(t), { home, phone } = await pairedAgent("Lost acknowledgement agent", relay.url);
    await confirmByProof(home, phone);
    const sample = (uuid, value) => ({ uuid, type: "steps", value, unit: "count", start: "2026-11-05T12:00:00Z", end: "2026-11-05T12:15:00Z", source: { app: "com.apple.Health", device: null } });
    const first = deterministicUuid("first"), second = deterministicUuid("second");
    const received = async () => (await run(home, ["inbox", "--type", "sync", "--limit", "1000"])).records.flatMap(r => (r.inner.samples ?? []).map(s => s.uuid));
    await phone.sendSync({ samples: [sample(first, 1)] });
    relay.ackFault = fault;
    await waitFor(async () => {
      const failed = await run(home, ["receive", "--once"]).then(() => false, () => true);
      assert.equal(relay.lostAcks.length, failed ? 1 : 0);
      return failed;
    }, { ...WAIT, what: "the lost acknowledgement" });
    assert.equal(relay.lostAcks[0].status, fault === "lost request" ? null : 200);
    assert.deepEqual(await received(), [first]);
    relay.ackFault = null; relay.gets.length = 0;
    await phone.sendSync({ samples: [sample(second, 2)] });
    await waitFor(async () => {
      await run(home, ["receive", "--once"]);
      return (await received()).includes(second);
    }, { ...WAIT, what: "the message after the failed acknowledgement" });
    assert.deepEqual(await received(), [first, second]);
    assert.deepEqual(relay.gets[0], { after: null, rows: fault === "lost request" ? 2 : 1 });
    await waitFor(async () => {
      await run(home, ["receive", "--once"]);
      return relay.gets.at(-1).rows === 0;
    }, { ...WAIT, what: "an empty queue" });
    assert.deepEqual(await received(), [first, second]);
  });

  it("caller batches stay explicit and rate-limited ciphertext is retried without changing command versions", { timeout: TEST_TIMEOUT_MS }, async () => {
    const { home, phone } = await pairedAgent("Ciphertext retry agent");
    await confirmByProof(home, phone);
    const commands = Array.from({ length: BURST + 1 }, (_, i) => (i + 1) / (BURST + 1)).map((value, i) => ({ command_id: `budget_${i}`, version: 1, op: "write", type: "dietary_water", value, unit: "L", start: "2026-11-05T12:00:00Z", end: "2026-11-05T12:00:00Z" }));
    const receipts = [];
    for (const command of commands) receipts.push(await run(home, ["send", "--type", "commands", "--to", phone.memberId, "--json", "-"], JSON.stringify({ v: 1, type: "commands", commands: [command] })));
    const limited = receipts.filter(r => r.state === "pending" && r.relay_status === 429);
    assert.ok(limited.length >= 1, "the relay's send budget deferred at least one ciphertext with a 429");
    assert.ok(limited.every(r => r.retry_after_until > 0), "a rate-limited ciphertext waits for the relay's retry time");
    assert.equal(new Set(receipts.map(r => r.msg_id)).size, commands.length);
    const deadline = Date.now() + INTERVAL_S * 5000;
    for (const receipt of receipts) await waitForSend(receipt, async () => {
      await run(home, ["receive", "--once"]);
      return run(home, ["status"]);
    }, { ...WAIT, timeoutMs: Math.max(0, deadline - Date.now()) });
    const delivered = await phone.fetchCommands();
    assert.deepEqual(delivered.map(c => [c.command_id, c.version, c.value]), commands.map(c => [c.command_id, c.version, c.value]));
    await phone.answer(delivered);
    await waitFor(async () => {
      await run(home, ["receive", "--once"]);
      const records = (await run(home, ["inbox", "--type", "sync", "--limit", "1000"])).records;
      const acks = records.flatMap(r => r.inner.acks ?? []);
      return commands.every(c => acks.some(a => a.command_id === c.command_id && a.version === 1 && a.status === "applied"));
    }, { ...WAIT, timeoutMs: 60_000, what: "raw phone outcomes" });
    assert.equal(phone.applyCount, commands.length);
  });
});
