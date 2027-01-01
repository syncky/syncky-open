import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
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
      -p)
        if [ "$2" = 4243 ] && [ -n "$TEST_LOCK_ARGS" ]; then
          printf '%s\n' "$TEST_LOCK_ARGS"
        elif [ -n "$running" ] && [ "$2" = "$running" ]; then
          if [ -n "$TEST_VISIBLE_AFTER" ]; then
            checks=$(cat "$TEST_STATE/alive-checks" 2>/dev/null)
            [ -n "$checks" ] || checks=0
            checks=$((checks + 1))
            printf '%s\n' "$checks" >"$TEST_STATE/alive-checks"
            [ "$checks" -ge "$TEST_VISIBLE_AFTER" ] || exit 1
          fi
          printf '%s\n' "$TEST_PROCESS_ARGS"
        fi ;;
    esac ;;
  nohup|setsid) exec "$@" ;;
  timeout) [ "$1" = 30 ] || exit 2; shift; exec "$@" ;;
  sleep)
    root=$(dirname "$(dirname "$0")")
    wait_for_exit() {
      case "$1" in ''|*[!0-9]*|0) return ;; esac
      polls=0
      while kill -0 "$1" 2>/dev/null; do
        read -r status args <<EOF
$(LC_ALL=C /bin/ps -ww -p "$1" -o stat= -o args= 2>/dev/null)
EOF
        case "$status" in Z*) return ;; esac
        case "$args" in
          ''|*"$root/"*) ;;
          *[[:space:]]*) return ;;
          '('?*')') ;; # macOS ps can show just (sh) during exec.
          *) return ;;
        esac
        polls=$((polls + 1))
        [ "$polls" -lt 500 ] || return
        /bin/sleep 0.01
      done
    }
    wait_for_exit "$(cat "$SYNCKY_AGENT_HOME/receive.pid" 2>/dev/null)"
    owner=$(cat "$TEST_LOCK/pid" 2>/dev/null)
    [ "$owner" = "$PPID" ] || wait_for_exit "$owner" ;;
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
  if (jobs.length) {
    const listed = path.join(state, "listed-after-add");
    const first = !fs.existsSync(listed);
    fs.writeFileSync(listed, "");
    if (process.env.TEST_FAILURE === "receiver-then-list" && !first) process.exit(1);
    if (["first-list-after-add", "add-after-register-then-list"].includes(process.env.TEST_FAILURE) && first) process.exit(1);
  }
  process.stdout.write(JSON.stringify({ jobs, total: jobs.length, hasMore: false }));
} else if (down) {
  process.exit(1);
} else if (tool === "openclaw" && args[1] === "add") {
  if (process.env.TEST_FAILURE === "add" || flag("--every") !== "1m" || !args.includes("--no-deliver")) process.exit(1);
  const job = jobs.find(item => item.declarationKey === flag("--declaration-key"));
  if (job) job.payload = { kind: "command", argv: JSON.parse(flag("--command-argv")) };
  else jobs.push({ id: "job-" + (jobs.length + 1), name: flag("--name"), declarationKey: flag("--declaration-key"), payload: { kind: "command", argv: JSON.parse(flag("--command-argv")) } });
  save();
  if (["add-after-register", "add-after-register-then-list"].includes(process.env.TEST_FAILURE)) process.exit(124);
} else if (tool === "hermes" && args[1] === "create") {
  if (process.env.TEST_FAILURE === "add" || args[2] !== "every 1m" || !args.includes("--no-agent") || flag("--deliver") !== "local") process.exit(1);
  if (process.env.TEST_SLOW_ADD === "1") Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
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
  const lock = join(home, ".config/syncky-agent", name + ".lock");
  const value = "https://recipe.invalid/quote'backslash\\\nnext='literal'\n";
  const env = {
    PATH: bin, HOME: home, SYNCKY_RUNNER: join(bin, "runner"), SYNCKY_RELAY_URL: value, TEST_STATE: state, TEST_LOCK: lock,
    TEST_PROCESS_ARGS: `${join(bin, "runner")} --home ${agent} receive`,
    ...(customHome ? { SYNCKY_AGENT_HOME: agent } : {}),
  };
  const read = key => existsSync(join(state, key)) ? readFileSync(join(state, key), "utf8") : "";
  const args = (mode = "install") => ["-c", script, join(root, "syncky-scheduler"), mode];
  const options = overrides => ({ env: { ...env, ...overrides } });
  function assertQuietExit(result) {
    assert.equal(result.status, 0, "the script must exit successfully for each result");
    assert.ok(!result.stdout.includes("recipe.invalid") && result.stderr === "", "the script exposed a setting or command diagnostic");
  }
  function run(expected, { mode, overrides, pathOnly } = {}) {
    const command = args(mode);
    if (pathOnly) command[1] = script.replace(/for dir in \/opt\/homebrew.*; do/, "for dir in; do");
    const result = spawnSync("/bin/sh", command, { ...options(overrides), encoding: "utf8" });
    assert.equal(result.error, undefined);
    assertQuietExit(result);
    assert.equal(result.stdout, expected ? expected + "\n" : "", `expected exactly one result line (${expected})`);
  }
  async function installAsync(overrides) {
    const result = await new Promise((resolve, reject) => {
      const child = spawn("/bin/sh", args(), options(overrides));
      let stdout = "", stderr = "";
      child.stdout.setEncoding("utf8").on("data", data => { stdout += data; });
      child.stderr.setEncoding("utf8").on("data", data => { stderr += data; });
      child.on("error", reject);
      child.on("close", status => resolve({ status, stdout, stderr }));
    });
    assertQuietExit(result);
    return result.stdout;
  }
  const tick = overrides => {
    // Wait for all tick children because ps can lose arguments during exec.
    const result = spawnSync("/bin/sh", ["-c", 'trap "wait" EXIT; . "$0"', jobScript], {
      env: { PATH: bin, HOME: home, TEST_STATE: state, TEST_PROCESS_ARGS: env.TEST_PROCESS_ARGS, ...overrides },
      encoding: "utf8", timeout: 10_000, killSignal: "SIGKILL",
    });
    assert.equal(result.error, undefined);
    return result;
  };
  const jobsFile = host === "hermes" ? join(home, ".hermes/cron/jobs.json") : join(state, "jobs.json");
  const jobs = () => existsSync(jobsFile) ? JSON.parse(readFileSync(jobsFile, "utf8")).jobs : [];
  const setJobs = list => { mkdirSync(join(jobsFile, ".."), { recursive: true }); writeFileSync(jobsFile, JSON.stringify({ jobs: list })); };
  return {
    home, agent, bin, state, script: jobScript, settings, lock, value, name, jobs, setJobs, tick, read, installAsync,
    install: (expected, options) => run(expected, options),
    refresh: () => run("", { mode: "refresh" }),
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
    assert.ok(f.starts() === 2 && existsSync(join(f.state, "running")), "a tick must restart a stopped receiver");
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

  test(`${host}: reuse refreshes a watchdog that predates receiver lock adoption`, t => {
    const f = fixture(t, { host });
    f.install(`scheduler-installed ${host}`);
    const oldScript = readFileSync(f.script, "utf8").replace(/^if \[ -d "\$SYNCKY_AGENT_HOME\/\.receiver\.lock" \][\s\S]*?^fi\n/m, "");
    assert.ok(!oldScript.includes(".receiver.lock"), "the old watchdog fixture still contains the receiver lock check");
    writeFileSync(f.script, oldScript);

    f.install(`scheduler-reused ${host}`);
    assert.equal(f.jobs().length, 1, "refreshing the watchdog must leave a single scheduled job");
    const addCalls = host === "hermes" ? /^hermes cron create /gm : /^openclaw cron add /gm;
    assert.equal(f.calls().match(addCalls)?.length, 1, "refreshing the watchdog must not register the job again");
    assert.ok(readFileSync(f.script, "utf8").includes(".receiver.lock"), "the reused watchdog still lacks the receiver lock check");
    assert.equal(statSync(f.script).mode & 0o777, 0o700, "refreshing the watchdog must preserve its private executable mode");
  });

  test(`${host}: turning it off removes the job, the script and the settings but leaves the receiver`, t => {
    const f = fixture(t, { host });
    f.install(`scheduler-installed ${host}`);
    f.remove(`scheduler-removed ${host}`);
    assert.deepEqual(f.jobs(), []);
    assert.ok(!existsSync(f.script) && !existsSync(f.settings));
    assert.ok(existsSync(join(f.state, "running")), "the request decides whether to stop the receiver");
    assert.ok(!existsSync(f.lock), "turn-off must release the scheduler lock so a later install can proceed");
    f.remove(`scheduler-not-found ${host}`);
  });
}

test("reuse keeps the existing watchdog when the requested runner cannot be resolved", t => {
  const f = fixture(t);
  f.install("scheduler-installed openclaw");
  const existingScript = readFileSync(f.script, "utf8") + ":\n";
  writeFileSync(f.script, existingScript);

  f.install("scheduler-reused openclaw", { overrides: { SYNCKY_RUNNER: join(f.state, "missing-runner") } });
  assert.equal(readFileSync(f.script, "utf8"), existingScript, "reuse replaced a working watchdog with one whose runner is missing");
});

test("remove can read jobs with only an old Node on PATH", t => {
  const f = fixture(t);
  f.install("scheduler-installed openclaw");
  const node = join(f.bin, "node");
  rmSync(node);
  writeFileSync(node, `#!/bin/sh
case "$2" in *process.versions.node*) exit 1 ;; esac
exec "${process.execPath}" "$@"
`, { mode: 0o700 });
  f.install("scheduler-unavailable none", { pathOnly: true });
  f.verify("scheduler-registered openclaw", { pathOnly: true });
  f.remove("scheduler-removed openclaw", { pathOnly: true });
  assert.equal(f.jobs().length, 0);
});

test("refresh skips a locked scheduler and preserves the header when unlocked", t => {
  const f = fixture(t);
  const dist = join(f.home, ".local/share/syncky-agent/node_modules/@syncky/agent/dist");
  mkdirSync(dist, { recursive: true });
  writeFileSync(join(dist, "syncky-agent.mjs"), "");
  f.running();
  f.install("scheduler-installed openclaw", { overrides: { SYNCKY_RUNNER: "" } });
  const expected = readFileSync(f.script, "utf8").replace("export PATH=", "export HTTPS_PROXY=proxy\nexport PATH=");
  writeFileSync(f.script, expected + ":\n");
  rmSync(join(f.bin, "node"));
  mkdirSync(f.lock);
  f.refresh();
  assert.equal(readFileSync(f.script, "utf8"), expected + ":\n");
  assert.deepEqual(readdirSync(f.lock), []);
  rmSync(f.lock, { recursive: true });
  f.refresh();
  assert.equal(readFileSync(f.script, "utf8"), expected);
  assert.ok(!existsSync(f.lock));
});

function installGatewayReceiver(f) {
  const dist = join(f.home, ".local/share/syncky-agent/node_modules/@syncky/agent/dist");
  mkdirSync(dist, { recursive: true });
  writeFileSync(join(dist, "syncky-agent.mjs"), `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(join(f.state, "started"))}, JSON.stringify(process.argv.slice(2)));
`);
  f.running();
  f.install("scheduler-installed openclaw", { pathOnly: true, overrides: { SYNCKY_RUNNER: "" } });
  rmSync(join(f.state, "running"));
}

function checkGatewayReceiver(f) {
  assert.equal(f.read("started"), "");
  const tick = f.tick({ HOME: undefined, PATH: "/usr/bin:/bin" });
  assert.equal(tick.status, 0);
  assert.ok(f.read("started"), "gateway job did not start the installed receiver");
  assert.deepEqual(JSON.parse(f.read("started")), ["--home", f.agent, "receive"]);
}

test("scheduler install and tick accept Node in a world-writable PATH directory", t => {
  const f = fixture(t);
  chmodSync(f.bin, 0o777);
  installGatewayReceiver(f);
  checkGatewayReceiver(f);
});

test("the gateway job restarts the installed receiver after Node moves to nvm", t => {
  const f = fixture(t);
  installGatewayReceiver(f);
  rmSync(join(f.bin, "node"));
  const nvm = join(f.home, ".nvm/versions/node/v24.1.0/bin");
  mkdirSync(nvm, { recursive: true });
  const node = process.execPath.replaceAll("'", "'\\''");
  writeFileSync(join(nvm, "node"), `#!/bin/sh\nexec '${node}' "$@"\n`, { mode: 0o700 });
  checkGatewayReceiver(f);
});

test("concurrent Hermes installs add one job and start one receiver", async t => {
  const f = fixture(t, { host: "hermes" });
  const overrides = { TEST_SLOW_ADD: "1" };
  const results = await Promise.all([f.installAsync(overrides), f.installAsync(overrides)]);
  assert.deepEqual(results.sort(), ["scheduler-installed hermes\n", "scheduler-reused hermes\n"], "the second install must reuse the registration made by the first");
  assert.equal(f.calls().match(/^hermes cron create /gm)?.length, 1, "overlapping installs must not both create a Hermes registration");
  assert.equal(f.jobs().length, 1, "duplicate Hermes jobs would tick every minute");
  assert.equal(f.starts(), 1, "overlapping installs must not start a second receiver");
  assert.ok(!existsSync(f.lock), "both installs must release the scheduler lock after exiting");
});

test("install recovers a scheduler lock whose owner exited", t => {
  const f = fixture(t);
  mkdirSync(f.lock, { recursive: true });
  writeFileSync(join(f.lock, "pid"), "999999\n");
  f.install("scheduler-installed openclaw");
  assert.equal(f.jobs().length, 1, "a dead lock owner must not block a new job registration");
  assert.ok(!existsSync(f.lock), "install must release the lock it took after recovering the stale lock");
});

for (const [description, pid, age] of [
  ["a missing PID file", undefined, 10],
  ["an empty PID file", "", 10],
  ["an invalid PID file", "invalid\n", 10],
  ["a live PID past the scheduler deadline", process.pid + "\n", 400],
]) {
  test(`install recovers a stale scheduler lock with ${description}`, t => {
    const f = fixture(t);
    mkdirSync(f.lock, { recursive: true });
    if (pid !== undefined) writeFileSync(join(f.lock, "pid"), pid);
    const modified = new Date(Date.now() - age * 1000);
    utimesSync(f.lock, modified, modified);
    f.install("scheduler-installed openclaw");
    assert.equal(f.jobs().length, 1, `a stale lock with ${description} must not block job registration`);
    assert.ok(!existsSync(f.lock), "install must release the lock it took after clearing the stale one");
  });
}

test("fresh and reused installs accept a receiver visible on the twelfth liveness check", t => {
  const f = fixture(t);
  const options = { overrides: { TEST_VISIBLE_AFTER: "12" } };
  f.install("scheduler-installed openclaw", options);
  assert.equal(f.read("alive-checks").trim(), "12", "fresh install must wait for the slow receiver before reporting success");
  rmSync(join(f.state, "alive-checks"));
  f.install("scheduler-reused openclaw", options);
  assert.equal(f.read("alive-checks").trim(), "12", "reuse must wait past the previous ten-check limit");
  assert.equal(f.starts(), 1, "reuse must keep the existing receiver while its liveness checks catch up");
});

test("install and later ticks adopt a receiver lock owner without a --home argument", t => {
  const f = fixture(t);
  const dir = join(f.agent, ".receiver.lock");
  const pidFile = join(f.agent, "receive.pid");
  mkdirSync(dir);
  writeFileSync(join(dir, "4243-0123456789abcdef01234567.json"), JSON.stringify({ pid: 4243, role: "receiver" }));
  const overrides = { TEST_LOCK_ARGS: "runner receive" };
  f.install("scheduler-installed openclaw", { overrides });
  assert.equal(f.starts(), 0, "install must adopt the lock owner without launching a duplicate receiver");
  assert.equal(readFileSync(pidFile, "utf8"), "4243\n", "install must record the receiver lock owner's PID");
  rmSync(pidFile);
  for (let i = 0; i < 3; i++) {
    const tick = f.tick(overrides);
    assert.equal(tick.status, 0, "adopting the receiver lock owner must complete the tick");
    assert.equal(tick.stdout + tick.stderr, "", "a receiver adopted by the watchdog must not produce a chat message");
  }
  assert.equal(f.starts(), 0, "ticks must not launch a receiver while the lock owner is still running");
  assert.equal(readFileSync(pidFile, "utf8"), "4243\n", "ticks must restore receive.pid from the lock owner");
});

test("install starts its own receiver when a receiver lock owner names another home", t => {
  const f = fixture(t);
  const dir = join(f.agent, ".receiver.lock");
  mkdirSync(dir);
  writeFileSync(join(dir, "4243-0123456789abcdef01234567.json"), JSON.stringify({ pid: 4243, role: "receiver" }));
  f.install("scheduler-installed openclaw", { overrides: { TEST_LOCK_ARGS: "runner --home /other/home receive" } });
  assert.equal(f.starts(), 1, "install adopted the receiver lock owner from another home instead of starting this home's receiver");
});

for (const [role, args] of [["once", "runner receive"], ["receiver", "runner receive --once"]]) {
  test(`the watchdog rejects a one-shot lock owner with role ${role} and args ${args}`, t => {
    const f = fixture(t);
    f.install("scheduler-installed openclaw");
    rmSync(join(f.state, "running"));
    const dir = join(f.agent, ".receiver.lock");
    mkdirSync(dir);
    writeFileSync(join(dir, "4243-0123456789abcdef01234567.json"), JSON.stringify({ pid: 4243, role }));
    f.tick({ TEST_LOCK_ARGS: args });
    assert.ok(f.starts() === 2, "the watchdog adopted a one-shot lock owner instead of starting a persistent receiver");
  });
}

test("a verified background job for this home is adopted instead of starting a second receiver", t => {
  const f = fixture(t);
  f.running();
  f.install("scheduler-installed openclaw");
  assert.equal(f.starts(), 0);
});

test("the watchdog starts a persistent receiver when the process list shows a one-shot receiver for this home", t => {
  const f = fixture(t);
  f.install("scheduler-installed openclaw");
  f.tick({ TEST_PROCESS_ARGS: `runner --once --home ${f.agent} receive` });
  assert.ok(f.starts() === 2,
    "the watchdog adopted the one-shot process from the process list instead of starting a persistent receiver");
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

test("OpenClaw rolls back a registered job when the first lookup fails after add succeeds or times out", t => {
  for (const failure of ["first-list-after-add", "add-after-register-then-list"]) {
    const f = fixture(t);
    f.install("scheduler-unavailable openclaw", { overrides: { TEST_FAILURE: failure } });
    assert.deepEqual(f.jobs(), [], `${failure}: a failed first lookup must not leave the registered job ticking a deleted script`);
    assert.ok(!existsSync(f.script) && !existsSync(f.settings), `${failure}: rollback must remove the script and settings written for the failed install`);
    assert.ok(!existsSync(f.lock), `${failure}: rollback must release the scheduler lock`);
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
  assert.ok(!existsSync(f.script) && !existsSync(f.settings), "a failed Hermes status check must roll back the script and settings");
});

test("a tick empties a receiver log over 1 MB before restarting the receiver", t => {
  const f = fixture(t);
  f.install("scheduler-installed openclaw");
  const log = join(f.agent, "receive.stderr.log");
  writeFileSync(log, "x".repeat(1048577));
  rmSync(join(f.state, "running"));
  f.tick();
  assert.ok(f.starts() === 2, "the tick must restart the receiver");
  assert.ok(statSync(log).size < 1024, "a receiver restarting every minute must not grow its log without bound");
  writeFileSync(log, "y".repeat(1000));
  rmSync(join(f.state, "running"));
  f.tick();
  assert.ok(f.starts() === 3, "the tick must restart the receiver");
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
  f.remove("scheduler-removed openclaw hermes");
  assert.deepEqual(f.jobs(), []);
  assert.deepEqual(JSON.parse(readFileSync(hermesJobs, "utf8")).jobs, [], "the job in the second gateway would keep restarting the receiver");
  assert.ok(!existsSync(f.script) && !existsSync(hermesScript) && !existsSync(f.settings));
  f.remove("scheduler-not-found openclaw");
});

test("verify reports whether this home's job is registered without adding, removing or starting anything", t => {
  const f = fixture(t);
  f.verify("scheduler-not-found openclaw");
  assert.ok(!existsSync(join(f.settings, "..")), "verify must leave the settings directory absent on a clean home");
  f.remove("scheduler-not-found openclaw");
  f.install("scheduler-installed openclaw");
  const calls = f.calls().length, starts = f.starts();
  mkdirSync(f.lock);
  const lockOwner = join(f.lock, "pid");
  writeFileSync(lockOwner, process.pid + "\n");
  f.verify("scheduler-registered openclaw");
  assert.equal(readFileSync(lockOwner, "utf8"), process.pid + "\n", "verify must leave an active scheduler lock untouched");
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
