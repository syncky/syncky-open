import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { createFakePhone } from "../support/fake-phone.js";
import { startLegacyPairing } from "../support/legacy-pairing.js";
import { startRelayDouble } from "../support/relay-double.js";

const SANDBOX = "/usr/bin/sandbox-exec";
// Each command runs in its own sandbox instance, so the processes may not signal each other or read start times.
const profile = '(version 1)(allow default)(deny signal)(allow signal (target same-sandbox))(deny process-exec (literal "/bin/ps"))';
const available = process.platform === "darwin" && spawnSync(SANDBOX, ["-p", profile, "/usr/bin/true"]).status === 0;
const bin = fileURLToPath(new URL("../../bin/syncky-agent.js", import.meta.url));

test("commands beside a receiver in separate sandboxes succeed and the receiver survives", { skip: !available && "needs macOS sandbox-exec", timeout: 120000 }, async t => {
  const work = mkdtempSync(join(tmpdir(), "sandbox-lock-")), home = join(work, "home");
  const relay = await startRelayDouble({ invite: null });
  const start = args => spawn(SANDBOX, ["-p", profile, process.execPath, bin, "--home", home, ...args], { env: { PATH: process.env.PATH, HOME: work }, stdio: ["pipe", "pipe", "pipe"] });
  const run = (args, input = "") => new Promise(resolve => {
    const child = start(args); let stdout = "", stderr = "";
    child.stdout.on("data", chunk => { stdout += chunk; }); child.stderr.on("data", chunk => { stderr += chunk; });
    child.stdin.on("error", () => {}); child.stdin.end(input);
    child.on("close", code => resolve({ code, stdout, stderr }));
  });
  let receiver, closed;
  t.after(async () => { receiver?.kill("SIGTERM"); await closed; await relay.stop(); rmSync(work, { recursive: true, force: true }); });
  const ok = async (...args) => { const result = await run(...args); assert.equal(result.code, 0, result.stderr); return result; };
  await ok(["init", "--relay", relay.url, "--name", "Sandbox agent"]);
  const phone = createFakePhone({ relayUrl: relay.url });
  await phone.pair((await startLegacyPairing(home, { v1: true })).uri);
  await ok(["receive", "--once"]); await ok(["confirm", phone.memberId, phone.fingerprint()]);
  let ready, log = "";
  const started = new Promise(resolve => { ready = resolve; });
  receiver = start(["receive"]);
  closed = new Promise(resolve => receiver.on("close", resolve));
  receiver.stderr.on("data", chunk => { log += chunk; if (log.includes("receive_ready")) ready(); });
  await Promise.race([started, closed]);
  const rounds = 6, commands = [];
  for (let i = 0; i < rounds; i++) commands.push(...await Promise.all(["a", "b"].map(name => run(["send", "--type", "commands", "--json", "-"],
    JSON.stringify({ v: 1, type: "commands", commands: [{ command_id: `note-${name}-${i}`, version: 1, op: "action", type: "notification", title: "T", body: "B" }] })))));
  assert.deepEqual(commands.filter(result => result.code !== 0).map(result => result.stderr), []);
  assert.equal(receiver.exitCode, null, log);
  // The receiver can still be posting an entry that a command left pending.
  for (let i = 0, pending = true; pending; i++) {
    assert.ok(i < 100, "requests stayed in the outbox");
    pending = JSON.parse((await ok(["status", "--json"])).stdout).outbox.pending > 0;
  }
  assert.equal(new Set((await phone.fetchCommands()).map(command => command.command_id)).size, 2 * rounds);
});
