import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { serviceScript } from "../../src/service.js";

const script = serviceScript("scheduler");

const shellStub = String.raw`#!/bin/sh
tool=$(basename "$0")
printf '%s %s\n' "$tool" "$*" >>"$TEST_STATE/calls"
case "$tool" in
  ps)
    running=$(cat "$TEST_STATE/running" 2>/dev/null)
    case "$1" in
      -e) [ -z "$running" ] || printf '  1 /bin/sh %s\n%6s %s\n' "$TEST_STATE/other" "$running" "$TEST_PROCESS_ARGS" ;;
      -p) [ -n "$running" ] && [ "$2" = "$running" ] && printf '%s\n' "$TEST_PROCESS_ARGS" ;;
    esac ;;
  nohup|setsid) exec "$@" ;;
  timeout) [ "$1" = 30 ] || exit 2; shift; exec "$@" ;;
  sleep) exec /bin/sleep 0.1 ;;
  runner)
    [ "$1" = --home ] && [ "$2" = "$SYNCKY_AGENT_HOME" ] && [ "$3" = receive ] || exit 2
    printf '%s' "$SYNCKY_RELAY_URL" >"$TEST_STATE/received-value"
    printf 'started\n' >>"$TEST_STATE/starts"
    case "$TEST_FAILURE" in receiver|receiver-then-list) ;; *) printf '%s\n' "$$" >"$TEST_STATE/running" ;; esac
    printf 'runner output\n'
    printf 'runner diagnostic\n' >&2 ;;
  *) exit 2 ;;
esac
`;

const hostStub = node => `#!${node}
const fs = require("node:fs"), path = require("node:path");
const state = process.env.TEST_STATE, tool = path.basename(process.argv[1]);
const file = tool === "hermes" ? path.join(process.env.HERMES_HOME || path.join(process.env.HOME, ".hermes"), "cron/jobs.json") : path.join(state, "jobs.json");
const args = process.argv.slice(2);
fs.appendFileSync(path.join(state, "calls"), tool + " " + args.join(" ") + "\\n");
const jobs = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")).jobs : [];
const save = () => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify({ jobs, updated_at: "now" })); };
const flag = name => args[args.indexOf(name) + 1];
const down = process.env.TEST_GATEWAY === "down";
if (args[0] !== "cron") process.exit(2);
if (tool === "hermes" && args[1] === "status") {
  const served = !down && !(process.env.TEST_FAILURE === "unserved-after-create" && jobs.length);
  process.stdout.write("\\u26a0 install out of sync (pnpm)\\n" + (!served ? "\\u2717 No scheduler is serving profile 'default'\\n" : "\\u2713 Gateway is running \\u2014 cron jobs will fire automatically\\n"));
} else if (tool === "hermes" && down) {
  process.exit(1);
} else if (tool === "openclaw" && args[1] === "list") {
  if (!args.includes("--json")) process.exit(2);
  if (down) { process.stdout.write(JSON.stringify({ ok: false, error: {} })); process.exit(1); }
  if (process.env.TEST_FAILURE === "receiver-then-list" && jobs.length && fs.existsSync(path.join(state, "listed-after-add"))) process.exit(1);
  if (jobs.length) fs.writeFileSync(path.join(state, "listed-after-add"), "");
  process.stdout.write(JSON.stringify({ jobs, total: jobs.length, hasMore: false }));
} else if (down) {
  process.exit(1);
} else if (tool === "openclaw" && args[1] === "add") {
  if (process.env.TEST_FAILURE === "add" || flag("--every") !== "1m" || !args.includes("--no-deliver")) process.exit(1);
  const job = jobs.find(item => item.declarationKey === flag("--declaration-key"));
  if (job) job.payload = { kind: "command", argv: JSON.parse(flag("--command-argv")) };
  else jobs.push({ id: "job-" + (jobs.length + 1), name: flag("--name"), declarationKey: flag("--declaration-key"), payload: { kind: "command", argv: JSON.parse(flag("--command-argv")) } });
  save();
  if (process.env.TEST_FAILURE === "add-after-register") process.exit(124);
} else if (tool === "hermes" && args[1] === "create") {
  if (process.env.TEST_FAILURE === "add" || args[2] !== "every 1m" || !args.includes("--no-agent") || flag("--deliver") !== "local") process.exit(1);
  jobs.push({ id: "job-" + (jobs.length + 1), name: flag("--name"), script: flag("--script") }); save();
  if (process.env.TEST_FAILURE === "add-after-register") process.exit(124);
} else if ((tool === "openclaw" && args[1] === "rm") || (tool === "hermes" && args[1] === "remove")) {
  const index = jobs.findIndex(job => job.id === args[2]);
  if (index < 0) process.exit(1);
  jobs.splice(index, 1); save();
} else process.exit(2);
`;

function fixture(t, { host = "openclaw", customHome = false, setsid = false, timeout = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), "syncky-scheduler-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "user's home & \" % $");
  const agent = join(home, customHome ? "custom paired home" : ".syncky-agent");
  const bin = join(root, "bin"), state = join(root, "state");
  for (const dir of [agent, bin, state]) mkdirSync(dir, { recursive: true });
  for (const file of ["awk", "basename", "cat", "chmod", "cksum", "grep", "mkdir", "rm", "sed", "sh", "wc"]) {
    const path = ["/usr/bin", "/bin"].map(dir => join(dir, file)).find(existsSync);
    assert.ok(path, "missing shell utility " + file);
    symlinkSync(path, join(bin, file));
  }
  symlinkSync(process.execPath, join(bin, "node"));
  for (const file of ["ps", "nohup", "sleep", "runner", ...(setsid ? ["setsid"] : []), ...(timeout ? ["timeout"] : [])]) writeFileSync(join(bin, file), shellStub, { mode: 0o700 });
  if (host === "hermes" || host === "both") mkdirSync(join(home, ".hermes/cron"), { recursive: true });
  for (const file of host === "both" ? ["openclaw", "hermes"] : host === "none" ? [] : [host]) writeFileSync(join(bin, file), hostStub(process.execPath), { mode: 0o700 });
  const checksum = execFileSync("cksum", { input: agent, encoding: "utf8" }).split(" ")[0];
  const name = "syncky-receiver" + (customHome ? "-" + checksum : "");
  const scriptDir = host === "hermes" ? join(home, ".hermes/scripts") : join(home, ".openclaw");
  const jobScript = join(scriptDir, name + ".sh");
  const settings = join(home, ".config/syncky-agent", name + ".env");
  const value = "https://recipe.invalid/quote'backslash\\\nnext='literal'\n";
  const env = {
    PATH: bin, HOME: home, SYNCKY_RUNNER: join(bin, "runner"), SYNCKY_RELAY_URL: value, TEST_STATE: state,
    TEST_PROCESS_ARGS: `${join(bin, "runner")} --home ${agent} receive`,
    ...(customHome ? { SYNCKY_AGENT_HOME: agent } : {}),
  };
  const read = key => existsSync(join(state, key)) ? readFileSync(join(state, key), "utf8") : "";
  function run(expected, { mode, overrides } = {}) {
    const result = spawnSync("/bin/sh", ["-c", script, "syncky-scheduler", mode ?? "install"], { env: { ...env, ...overrides }, encoding: "utf8", timeout: 15000 });
    assert.equal(result.error, undefined);
    assert.equal(result.status, 0, "the script must exit successfully for each result");
    assert.ok(!result.stdout.includes("recipe.invalid") && result.stderr === "", "the script exposed a setting or command diagnostic");
    assert.equal(result.stdout, expected + "\n", `expected exactly one result line (${expected})`);
  }
  const tick = () => spawnSync("/bin/sh", [jobScript], { env: { PATH: bin, HOME: home, TEST_STATE: state, TEST_PROCESS_ARGS: env.TEST_PROCESS_ARGS }, encoding: "utf8" });
  const jobsFile = host === "hermes" ? join(home, ".hermes/cron/jobs.json") : join(state, "jobs.json");
  const jobs = () => existsSync(jobsFile) ? JSON.parse(readFileSync(jobsFile, "utf8")).jobs : [];
  const setJobs = list => { mkdirSync(join(jobsFile, ".."), { recursive: true }); writeFileSync(jobsFile, JSON.stringify({ jobs: list })); };
  const waitFor = (check, label) => {
    for (let i = 0; i < 50 && !check(); i++) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    assert.ok(check(), label);
  };
  return {
    home, agent, state, script: jobScript, settings, value, name, jobs, setJobs, tick, read, waitFor,
    install: (expected, options) => run(expected, options),
    verify: (expected, options) => run(expected, { ...options, mode: "verify" }),
    remove: (expected, options) => run(expected, { ...options, mode: "remove" }),
    starts: () => read("starts").split("\n").filter(Boolean).length,
    running: () => { writeFileSync(join(agent, "receive.pid"), "4242\n"); writeFileSync(join(state, "running"), "4242\n"); },
    calls: () => read("calls"),
  };
}

for (const host of ["openclaw", "hermes"]) {
  test(`${host}: a fresh install registers one job whose tick starts this home's receiver silently, with settings from a private file`, t => {
    const f = fixture(t, { host });
    f.install(`scheduler-installed ${host}`);
    const [job, ...extra] = f.jobs();
    assert.equal(extra.length, 0);
    assert.equal(job.name, "syncky-receiver");
    if (host === "openclaw") assert.deepEqual(job.payload.argv, ["/bin/sh", f.script]);
    else assert.equal(job.script, "syncky-receiver.sh", "Hermes resolves --script inside its scripts directory");
    assert.equal(statSync(f.script).mode & 0o777, 0o700);
    assert.equal(statSync(f.settings).mode & 0o777, 0o600);
    assert.equal(f.starts(), 1, "setup must start the receiver now, not one tick later");
    assert.equal(f.read("received-value"), f.value, "the receiver must get the exported settings");
    rmSync(join(f.state, "running"));
    const tick = f.tick();
    assert.equal(tick.stdout + tick.stderr, "", "any tick output is delivered to the owner's chat");
    f.waitFor(() => f.starts() === 2 && existsSync(join(f.state, "running")), "a tick must restart a stopped receiver");
    assert.equal(f.read("received-value"), f.value, "a scheduler tick has none of the setup shell's settings");
    f.tick();
    assert.equal(f.starts(), 2, "a tick must not start a second receiver for this home");
  });

  test(`${host}: running setup again reuses this home's job and receiver`, t => {
    const f = fixture(t, { host });
    f.install(`scheduler-installed ${host}`);
    f.install(`scheduler-reused ${host}`);
    assert.equal(f.jobs().length, 1);
    assert.equal(f.starts(), 1);
  });

  test(`${host}: turning it off removes the job, the script and the settings but leaves the receiver`, t => {
    const f = fixture(t, { host });
    f.install(`scheduler-installed ${host}`);
    f.remove(`scheduler-removed ${host}`);
    assert.deepEqual(f.jobs(), []);
    assert.ok(!existsSync(f.script) && !existsSync(f.settings));
    assert.ok(existsSync(join(f.state, "running")), "the request decides whether to stop the receiver");
    f.remove(`scheduler-not-found ${host}`);
  });
}

test("a verified background job for this home is adopted instead of starting a second receiver", t => {
  const f = fixture(t);
  f.running();
  f.install("scheduler-installed openclaw");
  assert.equal(f.starts(), 0);
});

test("a tick finds this home's running receiver even when receive.pid names a lost race, instead of starting one per minute", t => {
  const f = fixture(t);
  f.install("scheduler-installed openclaw");
  writeFileSync(join(f.agent, "receive.pid"), "999\n");
  for (let i = 0; i < 3; i++) f.tick();
  assert.equal(f.starts(), 1);
  assert.equal(readFileSync(join(f.agent, "receive.pid"), "utf8").trim(), f.read("running").trim(), "receive.pid must name the receiver that runs");
});

test("a paused or redirected job is not reported as reused, and turn-off still removes it", t => {
  for (const host of ["openclaw", "hermes"]) {
    for (const change of [{ enabled: false }, host === "openclaw" ? { payload: { kind: "command", argv: ["/bin/sh", "/elsewhere.sh"] } } : { script: "other.sh" }]) {
      const f = fixture(t, { host });
      f.install(`scheduler-installed ${host}`);
      f.setJobs(f.jobs().map(job => ({ ...job, ...change })));
      f.install(`scheduler-unavailable ${host}`);
      assert.equal(f.jobs().length, 1, "an existing job is left for turn-off");
      f.remove(`scheduler-removed ${host}`);
      assert.deepEqual(f.jobs(), []);
    }
  }
});

test("a job with this name for another home stays untouched", t => {
  const f = fixture(t);
  mkdirSync(join(f.script, ".."), { recursive: true });
  writeFileSync(f.script, "#!/bin/sh\nexport SYNCKY_AGENT_HOME='/elsewhere'\n");
  f.setJobs([{ id: "job-1", name: "syncky-receiver", payload: { kind: "command", argv: ["/bin/sh", f.script] } }]);
  f.install("scheduler-unavailable openclaw");
  f.remove("scheduler-remove-failed openclaw");
  assert.equal(f.jobs().length, 1);
  assert.equal(readFileSync(f.script, "utf8"), "#!/bin/sh\nexport SYNCKY_AGENT_HOME='/elsewhere'\n");
  assert.equal(f.starts(), 0);
});

test("without a reachable gateway nothing is written and the background-job fallback applies", t => {
  for (const host of ["openclaw", "none"]) {
    const f = fixture(t, { host });
    f.install("scheduler-unavailable none", { overrides: { TEST_GATEWAY: "down" } });
    assert.ok(!existsSync(f.script) && !existsSync(f.settings));
    assert.equal(f.starts(), 0);
  }
});

test("a job that cannot be added, times out after registering, or whose receiver does not start leaves nothing behind", t => {
  for (const timeout of [false, true]) {
    for (const host of ["openclaw", "hermes"]) {
      for (const failure of ["add", "add-after-register", "receiver", ...(host === "openclaw" ? ["receiver-then-list"] : [])]) {
        const f = fixture(t, { host, timeout });
        f.install(`scheduler-unavailable ${host}`, { overrides: { TEST_FAILURE: failure } });
        assert.deepEqual(f.jobs(), [], `${host} ${failure}: a half-installed job would run a deleted script every minute`);
        assert.ok(!existsSync(f.script) && !existsSync(f.settings), `${host} ${failure}`);
      }
    }
  }
});

test("detection works without a timeout command, and Hermes without its cron folder is unavailable", t => {
  const f = fixture(t, { timeout: false });
  f.install("scheduler-installed openclaw");
  const h = fixture(t, { host: "hermes" });
  rmSync(join(h.script, "../../cron"), { recursive: true });
  h.install("scheduler-unavailable none");
  assert.ok(!existsSync(h.script) && !existsSync(h.settings));
});

test("hermes: turn-off removes every job with this home's name, since Hermes allows duplicate names", t => {
  const f = fixture(t, { host: "hermes" });
  f.install("scheduler-installed hermes");
  f.setJobs([...f.jobs(), { id: "job-9", name: "syncky-receiver", script: "syncky-receiver.sh" }]);
  f.remove("scheduler-removed hermes");
  assert.deepEqual(f.jobs(), []);
});

test("hermes without a serving gateway gets the fallback, because its jobs would never fire", t => {
  const f = fixture(t, { host: "hermes" });
  f.install("scheduler-unavailable none", { overrides: { TEST_GATEWAY: "down" } });
  assert.ok(!existsSync(f.script) && !existsSync(f.settings));
  f.install("scheduler-unavailable hermes", { overrides: { TEST_FAILURE: "unserved-after-create" } });
  assert.deepEqual(f.jobs(), [], "a job created where no scheduler serves it must be removed");
  assert.ok(!existsSync(f.script) && !existsSync(f.settings));
});

test("a tick empties a receiver log over 1 MB before restarting the receiver", t => {
  const f = fixture(t);
  f.install("scheduler-installed openclaw");
  const log = join(f.agent, "receive.stderr.log");
  writeFileSync(log, "x".repeat(1048577));
  rmSync(join(f.state, "running"));
  f.tick();
  f.waitFor(() => f.starts() === 2, "the tick must restart the receiver");
  assert.ok(statSync(log).size < 1024, "a receiver restarting every minute must not grow its log without bound");
  writeFileSync(log, "y".repeat(1000));
  rmSync(join(f.state, "running"));
  f.tick();
  f.waitFor(() => f.starts() === 3, "the tick must restart the receiver");
  assert.ok(readFileSync(log, "utf8").startsWith("y".repeat(1000)), "a small log is kept");
});

test("turn-off reports a failure when the gateway is down but this home's script remains", t => {
  const f = fixture(t);
  f.install("scheduler-installed openclaw");
  f.remove("scheduler-remove-failed none", { overrides: { TEST_GATEWAY: "down" } });
  assert.ok(existsSync(f.script));
});

test("a custom home gets its own job name, and setsid detaches the receiver when present", t => {
  const f = fixture(t, { customHome: true, setsid: true });
  assert.match(f.name, /^syncky-receiver-\d+$/);
  f.install("scheduler-installed openclaw");
  assert.equal(f.jobs()[0].name, f.name);
  assert.match(f.calls(), /^setsid nohup /m);
});

test("a job left without its script by an interrupted setup is replaced instead of blocking setup until turn-off", t => {
  for (const host of ["openclaw", "hermes"]) {
    const f = fixture(t, { host });
    f.install(`scheduler-installed ${host}`);
    rmSync(f.script);
    rmSync(join(f.state, "running"));
    f.install(`scheduler-installed ${host}`);
    assert.equal(f.jobs().length, 1, `${host}: the leftover job must be dropped before the new one is added`);
    assert.ok(existsSync(f.script));
  }
});

test("turn-off removes this home's jobs from both gateways when both are reachable", t => {
  const f = fixture(t, { host: "both" });
  f.install("scheduler-installed openclaw");
  const hermesScript = join(f.home, ".hermes/scripts", f.name + ".sh");
  mkdirSync(join(hermesScript, ".."), { recursive: true });
  writeFileSync(hermesScript, readFileSync(f.script, "utf8"), { mode: 0o700 });
  const hermesJobs = join(f.home, ".hermes/cron/jobs.json");
  writeFileSync(hermesJobs, JSON.stringify({ jobs: [{ id: "job-7", name: f.name, script: f.name + ".sh" }] }));
  f.verify("scheduler-registered openclaw");
  f.remove("scheduler-removed openclaw");
  assert.deepEqual(f.jobs(), []);
  assert.deepEqual(JSON.parse(readFileSync(hermesJobs, "utf8")).jobs, [], "the job in the second gateway would keep restarting the receiver");
  assert.ok(!existsSync(f.script) && !existsSync(hermesScript) && !existsSync(f.settings));
  f.remove("scheduler-not-found openclaw");
});

test("verify reports whether this home's job is registered without adding, removing or starting anything", t => {
  const f = fixture(t);
  f.verify("scheduler-not-found openclaw");
  f.install("scheduler-installed openclaw");
  const calls = f.calls().length, starts = f.starts();
  f.verify("scheduler-registered openclaw");
  f.setJobs(f.jobs().map(job => ({ ...job, enabled: false })));
  f.verify("scheduler-unverified openclaw");
  assert.ok(!/cron (add|rm)/.test(f.calls().slice(calls)));
  assert.equal(f.starts(), starts);
  f.verify("scheduler-unverified none", { overrides: { TEST_GATEWAY: "down" } });
});

test("a job with this home's name that runs something else is never dropped as a leftover", t => {
  for (const argv of [["/bin/sh", "/opt/other/job.sh"], ["/usr/bin/stat", "SCRIPT"]]) {
    const f = fixture(t);
    f.setJobs([{ id: "job-1", name: "syncky-receiver", payload: { kind: "command", argv: argv.map(arg => arg === "SCRIPT" ? f.script : arg) } }]);
    f.install("scheduler-unavailable openclaw");
    assert.deepEqual(f.jobs().map(job => job.id), ["job-1"]);
    assert.ok(!/cron rm/.test(f.calls()));
  }
});

test("with the Hermes gateway down, a stored job for this home makes turn-off and verify report uncertainty", t => {
  const f = fixture(t, { host: "hermes" });
  f.install("scheduler-installed hermes");
  rmSync(f.script);
  const down = { overrides: { TEST_GATEWAY: "down" } };
  f.verify("scheduler-unverified none", down);
  f.remove("scheduler-remove-failed none", down);
  assert.equal(f.jobs().length, 1);
});

test("a failed setup keeps a settings file another gateway's job still reads, and refuses a settings symlink", t => {
  const f = fixture(t);
  mkdirSync(join(f.settings, ".."), { recursive: true });
  writeFileSync(f.settings, "SYNCKY_RELAY_URL='kept'\n", { mode: 0o600 });
  f.install("scheduler-unavailable openclaw", { overrides: { TEST_FAILURE: "add" } });
  assert.equal(readFileSync(f.settings, "utf8"), "SYNCKY_RELAY_URL='kept'\n", "a Hermes job sourcing this file would start with the failed setup's settings or not at all");
  assert.ok(!existsSync(f.settings + ".previous"));
  rmSync(f.settings);
  const target = join(f.state, "target");
  writeFileSync(target, "untouched\n");
  symlinkSync(target, f.settings);
  f.install("scheduler-unavailable openclaw");
  assert.equal(readFileSync(target, "utf8"), "untouched\n");
  assert.deepEqual(f.jobs(), []);
});

test("with the Hermes gateway down and its cron folder unreadable, turn-off and verify report uncertainty", t => {
  const f = fixture(t, { host: "hermes" });
  f.install("scheduler-installed hermes");
  rmSync(f.script);
  const cron = join(f.home, ".hermes/cron");
  chmodSync(cron, 0o000);
  try {
    const down = { overrides: { TEST_GATEWAY: "down" } };
    f.verify("scheduler-unverified none", down);
    f.remove("scheduler-remove-failed none", down);
  } finally {
    chmodSync(cron, 0o700);
  }
});

test("the settings backup never follows a symlink planted at its path", t => {
  const f = fixture(t);
  mkdirSync(join(f.settings, ".."), { recursive: true });
  writeFileSync(f.settings, "SYNCKY_RELAY_URL='kept'\n", { mode: 0o600 });
  const target = join(f.state, "target");
  writeFileSync(target, "untouched\n");
  symlinkSync(target, f.settings + ".previous");
  f.install("scheduler-unavailable openclaw", { overrides: { TEST_FAILURE: "add" } });
  assert.equal(readFileSync(target, "utf8"), "untouched\n");
  assert.equal(readFileSync(f.settings, "utf8"), "SYNCKY_RELAY_URL='kept'\n");
});
