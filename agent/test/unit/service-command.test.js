import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { main } from "../../src/cli.js";
import { runServiceScript, serviceScript } from "../../src/service.js";

const skill = readFileSync(new URL("../../skills/syncky/SKILL.md", import.meta.url), "utf8");
const script = serviceScript("service");

test("the skill runs the reviewed service and scheduler commands instead of piping shell from its own text", () => {
  assert.ok(!/\| *sh\b/.test(skill), "a signed skill update could run its own shell through a pipe into sh");
  for (const command of ["service install", "service verify", "service remove", "scheduler install", "scheduler verify", "scheduler remove"]) {
    assert.ok(skill.includes("syncky_run " + command), "the skill lacks syncky_run " + command);
  }
});

test("the CLI prints exactly one result line or JSON, rejects other modes and refuses a relative home", async t => {
  const root = mkdtempSync(join(tmpdir(), "syncky-service-cli-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, "bin");
  mkdirSync(bin);
  for (const file of ["cat", "grep", "id", "sed", "sh", "uname", "cksum"]) {
    const path = ["/usr/bin", "/bin"].map(dir => join(dir, file)).find(existsSync);
    symlinkSync(path, join(bin, file));
  }
  symlinkSync(process.execPath, join(bin, "node"));
  const env = { PATH: bin, HOME: root, SYNCKY_RUNNER: join(root, "missing runner") };
  const cli = async (...args) => {
    let stdout = "", stderr = "";
    const code = await main(["--home", join(root, "home"), ...args], { env, stdout: { write: s => { stdout += s; } }, stderr: { write: s => { stderr += s; } } });
    return { code, stdout, stderr };
  };
  assert.deepEqual(await cli("service", "install"), { code: 0, stdout: "service-unavailable none\n", stderr: "" });
  assert.deepEqual(await cli("scheduler", "verify", "--json"), { code: 0, stdout: '{"result":"scheduler-not-found","gateway":"none"}\n', stderr: "" });
  assert.equal((await cli("service", "start")).code, 1);
  assert.equal((await cli("service")).code, 1);
  let stdout = "";
  assert.equal(await main(["--home", "relative-home", "service", "verify"], { env, stdout: { write: s => { stdout += s; } }, stderr: { write: () => {} } }), 1);
  assert.equal(stdout, "");
  assert.deepEqual(readdirSync(root), ["bin"], "a failed install must not create the home or any service file");
});

test("only a clean exit with one known result line counts, and a child holding the output open cannot stall the command", async () => {
  assert.deepEqual(await runServiceScript("service", "install", { env: {}, script: "echo something-else systemd" }), { result: "service-unavailable", supervisor: "none" });
  assert.deepEqual(await runServiceScript("scheduler", "remove", { env: {}, script: "printf 'scheduler-removed hermes\\nextra\\n'" }), { result: "scheduler-remove-failed", gateway: "none" });
  assert.deepEqual(await runServiceScript("service", "install", { env: {}, script: "echo service-installed systemd; exit 1" }), { result: "service-unavailable", supervisor: "none" });
  const started = Date.now();
  assert.deepEqual(await runServiceScript("service", "verify", { env: {}, script: "exec 3>&1 >/dev/null 2>&1; /bin/sleep 5 >&3 & echo service-running s6 >&3" }), { result: "service-running", supervisor: "s6" });
  assert.ok(Date.now() - started < 4000, "a gateway helper left running would hold the agent's terminal call until the timeout");
  assert.deepEqual(await runServiceScript("service", "install", { env: {}, script: "/bin/sleep 5", timeoutMs: 200 }), { result: "service-unavailable", supervisor: "none" });
});

test("the result parser accepts two targets only for scheduler removal in gateway order", async () => {
  const parse = (kind, mode, line) => runServiceScript(kind, mode, { env: {}, script: `printf '%s\\n' '${line}'` });
  assert.deepEqual(await parse("scheduler", "remove", "scheduler-removed openclaw hermes"), {
    result: "scheduler-removed", gateway: "openclaw", gateways: ["openclaw", "hermes"],
  }, "removal from both gateways must keep the primary gateway and name both gateways");
  assert.deepEqual(await parse("scheduler", "remove", "scheduler-removed hermes"), {
    result: "scheduler-removed", gateway: "hermes",
  }, "removal from one gateway must keep its existing result shape");
  const rejected = [
    ["scheduler", "remove", "scheduler-removed hermes openclaw", { result: "scheduler-remove-failed", gateway: "none" }],
    ["scheduler", "remove", "scheduler-removed openclaw openclaw", { result: "scheduler-remove-failed", gateway: "none" }],
    ["scheduler", "remove", "scheduler-not-found openclaw hermes", { result: "scheduler-remove-failed", gateway: "none" }],
    ["scheduler", "install", "scheduler-installed openclaw hermes", { result: "scheduler-unavailable", gateway: "none" }],
    ["scheduler", "install", "scheduler-removed openclaw hermes", { result: "scheduler-unavailable", gateway: "none" }],
    ["scheduler", "verify", "scheduler-registered openclaw hermes", { result: "scheduler-unverified", gateway: "none" }],
    ["service", "remove", "service-removed launchd systemd", { result: "service-remove-failed", supervisor: "none" }],
  ];
  for (const [kind, mode, line, fallback] of rejected) {
    assert.deepEqual(await parse(kind, mode, line), fallback, `${kind} ${mode} would report an invalid two-target result as valid (${line})`);
  }
});

const stub = String.raw`#!/bin/sh
tool=$(basename "$0")
printf '%s %s\n' "$tool" "$1" >>"$TEST_STATE/calls"
case "$tool" in
  uname) [ "$TEST_SUPERVISOR" != launchd ] && printf 'Linux\n' || printf 'Darwin\n' ;;
  systemctl)
    [ "$1" = --user ] || exit 2
    shift
    printf 'systemctl action %s\n' "$1" >>"$TEST_STATE/calls"
    printf '%s\n' "$XDG_RUNTIME_DIR" "$DBUS_SESSION_BUS_ADDRESS" >>"$TEST_STATE/bus"
    case "$1" in
      is-system-running)
        if [ "$TEST_MANAGER" = after-linger ]; then
          grep -Fxq Linger=yes "$TEST_STATE/linger" || exit 1
          if [ ! -e "$TEST_STATE/manager-starting" ]; then
            touch "$TEST_STATE/manager-starting"
            printf 'starting\n'
            exit 1
          fi
          printf 'running\n'
          exit 0
        fi
        printf '%s\n' "$TEST_MANAGER"
        [ "$TEST_MANAGER" = running ] ;;
      show)
        [ "$2" != --property=FragmentPath ] || [ ! -f "$TEST_STATE/fragment" ] || cat "$TEST_STATE/fragment"
        [ "$2" != --property=DropInPaths ] || [ ! -f "$TEST_STATE/dropins" ] || cat "$TEST_STATE/dropins" ;;
      is-active)
        if [ -f "$TEST_STATE/active" ]; then printf 'active\n'
        elif [ -f "$TEST_STATE/activating" ]; then printf 'activating\n'; exit 3
        else printf 'inactive\n'; exit 3; fi ;;
      is-enabled) [ -f "$TEST_STATE/enabled" ] && printf 'enabled\n' ;;
      enable)
        touch "$TEST_STATE/active" "$TEST_STATE/enabled"
        [ "$TEST_FAILURE" != enable ] ;;
      start) touch "$TEST_STATE/active" ;;
      stop) rm -f "$TEST_STATE/active" ;;
      disable) rm -f "$TEST_STATE/active" "$TEST_STATE/enabled" ;;
      daemon-reload) : ;;
      *) exit 2 ;;
    esac ;;
  loginctl)
    case "$*" in
      show-user*) cat "$TEST_STATE/linger" ;;
      '--no-ask-password enable-linger')
        printf 'linger enable without user\n' >>"$TEST_STATE/calls"
        exit 1 ;;
      "--no-ask-password enable-linger $(id -u)")
        printf 'linger enable\n' >>"$TEST_STATE/calls"
        [ "$TEST_FAILURE" != linger ] || exit 1
        printf 'Linger=yes\n' >"$TEST_STATE/linger" ;;
      "--no-ask-password disable-linger $(id -u)")
        printf 'linger disable\n' >>"$TEST_STATE/calls"
        printf 'Linger=no\n' >"$TEST_STATE/linger" ;;
      *) exit 2 ;;
    esac ;;
  timeout)
    case "$1" in
      10) if [ "$TEST_MANAGER" = offline ]; then systemctl --user is-system-running; exit 124; fi ;;
      30) : ;;
      *) exit 2 ;;
    esac
    shift; "$@" ;;
  launchctl)
    case "$1" in
      print)
        [ "$TEST_FAILURE" != launchd-no-gui ] || exit 1
        case "$2" in gui/*/*) ;; *) exit 0 ;; esac
        [ -f "$TEST_STATE/loaded" ] || exit 1
        status=running
        if [ "$TEST_FAILURE" = launchd-waiting ] || [ -f "$TEST_STATE/waiting" ]; then status=waiting; fi
        printf '\tpath = %s\n\tstate = %s\n' "$(cat "$TEST_STATE/loaded")" "$status" ;;
      bootstrap) printf '%s\n' "$3" >"$TEST_STATE/loaded" ;;
      kickstart)
        [ -f "$TEST_STATE/loaded" ] || exit 1
        printf '%s\n' "$2" >"$TEST_STATE/kickstarted"
        rm -f "$TEST_STATE/waiting" ;;
      bootout) rm -f "$TEST_STATE/loaded" ;;
      *) exit 2 ;;
    esac ;;
  plutil)
    if [ "$TEST_REAL_PLUTIL" = 1 ]; then exec /usr/bin/plutil "$@"; fi
    [ "$1" = -extract ] || exit 2
    case "$2" in
      ProgramArguments.0) sed -n 's,.*<array><string>\([^<]*\)</string><string>.*,\1,p' "$6" ;;
      ProgramArguments.1)
        sed -n 's,.*</string><string>\([^<]*\)</string></array>.*,\1,p' "$6" |
          sed 's/\&lt;/</g; s/\&gt;/>/g; s/\&amp;/\&/g' ;;
      EnvironmentVariables.SYNCKY_AGENT_HOME) sed -n 's/^legacy-home=//p' "$6" ;;
      ProgramArguments) sed -n 's/^legacy-args=//p' "$6" ;;
      *) exit 2 ;;
    esac ;;
  ps)
    case "$1" in
      -e) [ "$TEST_SUPERVISOR" = s6 ] && printf '/bin/s6-svscan\n' ;;
      -p) [ "$TEST_FAILURE" != ps ] && printf '%s\n' "$TEST_PROCESS_ARGS" ;;
    esac ;;
  kill)
    case "$1" in
      -0) [ -e "$TEST_STATE/job" ] ;;
      -TERM)
        [ "$TEST_FAILURE" = stuck ] || rm -f "$TEST_STATE/job"
        if [ "$TEST_FAILURE" = pid-replaced ]; then printf '3456\n' >"$SYNCKY_AGENT_HOME/receive.pid"; fi ;;
      *) exit 2 ;;
    esac ;;
  s6-svscanctl) : ;;
  s6-svstat)
    case "$2" in
      up) [ "$TEST_FAILURE" != svstat ] || exit 1; printf 'false\n' ;;
      up,wantedup,normallyup)
        if [ "$TEST_FAILURE" = s6-unwanted ]; then printf 'true false true\n'
        else printf 'true true true\n'
        fi ;;
      *) exit 2 ;;
    esac ;;
  s6-svc|sleep) : ;;
  runner)
    printf '%s' "$SYNCKY_RELAY_URL" >"$TEST_STATE/received-value"
    [ "$1" = --home ] && [ "$2" = "$SYNCKY_AGENT_HOME" ] && [ "$3" = receive ] || exit 2
    touch "$TEST_STATE/received"
    printf 'runner output\n'
    printf 'runner diagnostic\n' >&2 ;;
  *) exit 2 ;;
esac
`;

function fixture(t, { supervisor = "systemd", customHome = false, persistent = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), "syncky-service-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "user's home & \" % $");
  const agent = join(home, customHome ? "custom paired home" : ".syncky-agent");
  const bin = join(root, "bin");
  const state = join(root, "state");
  const boot = join(root, "etc/services.d");
  const scan = join(root, "run/service");
  const hermes = join(root, "run/hermes-service");
  const runner = join(bin, "runner");
  for (const dir of [agent, bin, state, scan, hermes, ...(persistent ? [boot] : [])]) {
    mkdirSync(dir, { recursive: true });
  }
  for (const file of ["awk", "basename", "cat", "chmod", "cksum", "grep", "id", "ln", "mkdir", "rm", "sed", "sh", "touch"]) {
    const path = ["/usr/bin", "/bin"].map(dir => join(dir, file)).find(existsSync);
    assert.ok(path, "missing shell utility " + file);
    symlinkSync(path, join(bin, file));
  }
  const supervisorTools = {
    systemd: ["systemctl", "loginctl", "timeout"],
    launchd: ["launchctl", "plutil"],
    s6: ["s6-svscanctl", "s6-svstat", "s6-svc"],
    none: [],
  };
  for (const file of ["uname", "ps", "kill", "sleep", "runner", ...supervisorTools[supervisor]]) {
    writeFileSync(join(bin, file), stub, { mode: 0o700 });
  }
  const privateDir = join(home, ".config/syncky-agent");
  const checksum = execFileSync("cksum", { input: agent, encoding: "utf8" }).split(" ")[0];
  const name = (supervisor === "launchd" ? "app.syncky.agent" : "syncky-agent") + (customHome ? "-" + checksum : "");
  const definition = supervisor === "launchd" ? join(home, "Library/LaunchAgents", name + ".plist")
    : supervisor === "s6" ? join(boot, name) : join(home, ".config/systemd/user", name + ".service");
  const live = join(scan, name);
  const launcher = join(privateDir, name + ".sh");
  const settings = join(privateDir, name + ".env");
  const value = "https://recipe.invalid/quote'backslash\\\nnext='literal'\n";
  const pidFile = join(agent, "receive.pid");
  const writeState = (key, data = "") => writeFileSync(join(state, key), data);
  const readState = key => readFileSync(join(state, key), "utf8");
  writeState("linger", "Linger=no\n");

  const env = {
    PATH: bin,
    HOME: home,
    SYNCKY_RUNNER: runner,
    SYNCKY_RELAY_URL: value,
    TEST_STATE: state,
    TEST_SUPERVISOR: supervisor,
    TEST_MANAGER: supervisor === "systemd" ? "running" : "offline",
    TEST_PROCESS_ARGS: `runner --home ${agent} receive`,
    ...(customHome ? { SYNCKY_AGENT_HOME: agent } : {}),
  };
  function run(mode, expected, overrides) {
    const body = script.replaceAll("/etc/services.d", boot).replaceAll("/run/service", scan);
    const result = spawnSync("/bin/sh", ["-c", 'kill() { "$TEST_STATE/../bin/kill" "$@"; }\n' + body, "syncky-service", mode], {
      env: { ...env, ...overrides }, encoding: "utf8",
    });
    assert.equal(result.error, undefined);
    assert.equal(result.status, 0, "the script must exit successfully for each result");
    assert.ok(!result.stdout.includes(value) && result.stderr === "", "the script exposed a setting or command diagnostic");
    assert.ok(result.stdout === expected + "\n", `expected exactly one result line (${expected}), got ${JSON.stringify(result.stdout)}`);
  }
  function setDefinition(text) {
    mkdirSync(dirname(definition), { recursive: true });
    writeFileSync(definition, text);
  }
  function backgroundJob() {
    writeFileSync(pidFile, "2345\n");
    writeState("job");
  }
  function healthy() {
    writeState("active");
    writeState("enabled");
    writeState("linger", "Linger=yes\n");
  }
  const calls = () => readState("calls").split("\n").filter(Boolean);
  return {
    home, agent, state, boot, scan, hermes, definition, live, privateDir, launcher, settings, runner, pidFile, value, env,
    install: (expected, overrides) => run("install", expected, overrides),
    verify: (expected, overrides) => run("verify", expected, overrides),
    remove: (expected, overrides) => run("remove", expected, overrides),
    setDefinition, writeState, readState, backgroundJob, healthy, calls,
  };
}

function noDefinition(f) {
  for (const file of [f.definition, f.live, f.launcher, f.settings]) assert.ok(!existsSync(file));
}

test("systemd uses the private launcher and preserves quotes, backslashes and newlines without printing settings", t => {
  const f = fixture(t);
  f.backgroundJob();
  f.install("service-installed systemd");
  const unit = readFileSync(f.definition, "utf8");
  assert.match(unit, /^ExecStart=\/bin\/sh %h\/\.config\/syncky-agent\/syncky-agent\.sh$/m);
  assert.match(unit, /^Restart=on-failure\nRestartPreventExitStatus=1 3\nRestartSec=10$/m);
  assert.match(unit, /^WantedBy=default\.target$/m);
  assert.equal(statSync(f.privateDir).mode & 0o777, 0o700);
  assert.equal(statSync(f.launcher).mode & 0o777, 0o700);
  assert.equal(statSync(f.settings).mode & 0o777, 0o600);
  assert.ok(/^SYNCKY_RELAY_URL='https:\/\/recipe\.invalid/m.test(readFileSync(f.settings, "utf8")));
  assert.equal(f.calls().filter(call => call === "linger enable").length, 1);
  assert.ok(!f.calls().includes("linger enable without user"), "enable-linger without a user fails with no login session, as for an agent started by a daemon");
  assert.ok(f.calls().includes("kill -TERM"));
  assert.ok(!existsSync(f.pidFile));
  const log = join(f.agent, "receive.stderr.log");
  writeFileSync(log, "earlier diagnostic\n");
  const run = spawnSync("/bin/sh", [f.launcher], { env: { TEST_STATE: f.state }, encoding: "utf8" });
  assert.equal(run.status, 0);
  assert.equal(run.stdout + run.stderr, "");
  assert.equal(readFileSync(log, "utf8"), "earlier diagnostic\nrunner diagnostic\n");
  assert.ok(existsSync(join(f.state, "received")));
  assert.ok(f.readState("received-value") === f.value, "the launcher changed the private runtime value");
});

test("a daemon shell with unset or empty user runtime and D-Bus variables gets the defaults before every systemctl call", t => {
  const f = fixture(t);
  assert.equal(f.env.XDG_RUNTIME_DIR, undefined);
  assert.equal(f.env.DBUS_SESSION_BUS_ADDRESS, undefined);
  f.install("service-installed systemd");
  f.remove("service-removed systemd", { XDG_RUNTIME_DIR: "", DBUS_SESSION_BUS_ADDRESS: "" });
  const runtime = "/run/user/" + process.getuid();
  const calls = f.calls().filter(call => call.startsWith("systemctl action ")).length;
  assert.deepEqual(f.readState("bus").trimEnd().split("\n"),
    Array.from({ length: calls }, () => [runtime, "unix:path=" + runtime + "/bus"]).flat());
});

test("systemd enables linger before polling a manager that starts only after linger is enabled", t => {
  const f = fixture(t);
  f.install("service-installed systemd", { TEST_MANAGER: "after-linger" });
  const calls = f.calls();
  assert.ok(calls.indexOf("linger enable") < calls.indexOf("systemctl action is-system-running"));
  assert.equal(calls.filter(call => call === "systemctl action is-system-running").length, 2);
  assert.equal(f.readState("linger"), "Linger=yes\n");
});

test("a successful handoff keeps a replacement PID file", t => {
  const f = fixture(t);
  f.backgroundJob();
  f.install("service-installed systemd", { TEST_FAILURE: "pid-replaced" });
  assert.equal(readFileSync(f.pidFile, "utf8"), "3456\n");
});

test("an existing healthy legacy systemd unit is reused without rewriting its definition or settings", t => {
  const f = fixture(t);
  const unit = '[Service]\nEnvironment="SYNCKY_AGENT_HOME=%h/.syncky-agent"\nExecStart=/usr/bin/node /opt/syncky/syncky-agent.mjs receive\n';
  f.setDefinition(unit);
  f.writeState("fragment", f.definition);
  f.healthy();
  f.install("service-reused systemd", { TEST_MANAGER: "degraded" });
  assert.ok(readFileSync(f.definition, "utf8") === unit);
  assert.ok(!existsSync(f.privateDir));
  assert.ok(!f.calls().some(call => /linger enable|systemctl action (enable|start|daemon-reload)/.test(call)));
});

test("a registered legacy systemd fragment can name the paired home by absolute path", t => {
  const f = fixture(t);
  const agentHome = join(dirname(f.home), "alternate agent home");
  mkdirSync(agentHome);
  const checksum = execFileSync("cksum", { input: agentHome, encoding: "utf8" }).split(" ")[0];
  const fragment = join(f.home, "units", "syncky-agent-" + checksum + ".service");
  mkdirSync(dirname(fragment));
  const unit = '[Service]\nEnvironment="SYNCKY_AGENT_HOME=' + agentHome + '"\nExecStart=/usr/bin/node /opt/syncky/syncky-agent.mjs receive\n';
  writeFileSync(fragment, unit);
  f.writeState("fragment", fragment);
  f.healthy();
  f.install("service-reused systemd", { SYNCKY_AGENT_HOME: agentHome });
  assert.equal(readFileSync(fragment, "utf8"), unit);
  f.remove("service-removed systemd", { SYNCKY_AGENT_HOME: agentHome });
  assert.ok(!existsSync(fragment));
});

test("restoring a stopped systemd service starts its enabled unit without replacing the launcher or toggling linger", t => {
  const f = fixture(t);
  f.install("service-installed systemd");
  const launcher = readFileSync(f.launcher, "utf8");
  rmSync(join(f.state, "active"));
  const before = f.calls().length;
  f.install("service-reused systemd");
  assert.ok(readFileSync(f.launcher, "utf8") === launcher);
  assert.ok(f.calls().slice(before).includes("systemctl action start"));
  assert.ok(!f.calls().slice(before).some(call => /linger enable|systemctl action (enable|daemon-reload)/.test(call)));
});

test("a unit for another home cannot be overwritten, disabled or allowed to stop the recorded job", t => {
  const f = fixture(t);
  const unit = '[Service]\nEnvironment="SYNCKY_AGENT_HOME=%h/other home"\n';
  f.setDefinition(unit);
  f.backgroundJob();
  f.install("service-unavailable systemd");
  f.remove("service-remove-failed systemd");
  assert.ok(readFileSync(f.definition, "utf8") === unit);
  assert.ok(!existsSync(f.privateDir));
  assert.ok(!f.calls().some(call => /kill |systemctl action disable/.test(call)));
});

test("a definition that cannot be read as a unit is untouched", t => {
  const f = fixture(t);
  mkdirSync(f.definition, { recursive: true });
  f.backgroundJob();
  f.install("service-unavailable systemd");
  f.remove("service-remove-failed systemd");
  assert.ok(statSync(f.definition).isDirectory());
  assert.ok(!f.calls().some(call => /kill |systemctl action disable/.test(call)));
});

for (const failure of ["linger", "enable"]) {
  test(`systemd ${failure} failure removes the partial unit and restores the preceding linger state`, t => {
    const f = fixture(t);
    f.backgroundJob();
    f.install("service-unavailable systemd", { TEST_FAILURE: failure });
    noDefinition(f);
    assert.equal(f.readState("linger"), "Linger=no\n");
    assert.ok(!existsSync(join(f.state, "active")));
    assert.equal(f.calls().includes("linger disable"), failure === "enable");
    assert.equal(f.calls().includes("systemctl action disable"), failure === "enable");
    assert.equal(f.calls().includes("systemctl action daemon-reload"), failure === "enable");
    assert.ok(existsSync(f.pidFile));
    assert.equal(f.calls().includes("kill -TERM"), failure === "enable");
  });
}

for (const failure of ["ps", "stuck"]) {
  test(`an unverifiable or unkillable background job (${failure}) keeps its PID and blocks service writes`, t => {
    const f = fixture(t);
    f.backgroundJob();
    f.install("service-unavailable systemd", { TEST_FAILURE: failure });
    noDefinition(f);
    assert.ok(!existsSync(f.privateDir));
    assert.ok(existsSync(f.pidFile));
    assert.equal(f.calls().includes("kill -TERM"), failure === "stuck");
    assert.equal(f.calls().filter(call => call === "sleep 1").length, failure === "stuck" ? 5 : 0);
  });
}

test("systemd offline leaves a live background job alone and creates no files", t => {
  const f = fixture(t);
  f.backgroundJob();
  f.install("service-unavailable none", { TEST_MANAGER: "offline" });
  assert.ok(existsSync(f.pidFile));
  assert.ok(existsSync(join(f.state, "job")));
  assert.ok(!f.calls().some(call => call.startsWith("kill ")));
  assert.deepEqual(readdirSync(f.home), [".syncky-agent"]);
  assert.equal(f.readState("linger"), "Linger=no\n");
  assert.ok(f.calls().includes("linger disable"));
});

test("failed systemd verification leaves pre-existing linger on", t => {
  const f = fixture(t);
  f.writeState("linger", "Linger=yes\n");
  f.install("service-unavailable systemd", { TEST_FAILURE: "enable" });
  noDefinition(f);
  assert.equal(f.readState("linger"), "Linger=yes\n");
  assert.ok(!f.calls().some(call => call.startsWith("linger ")));
});

test("launchd rolls back a job that stays down, then installs and reuses a verified default label", t => {
  const f = fixture(t, { supervisor: "launchd" });
  f.install("service-unavailable launchd", { TEST_FAILURE: "launchd-waiting" });
  noDefinition(f);
  assert.ok(f.calls().includes("launchctl bootout"));
  f.install("service-installed launchd");
  const plist = readFileSync(f.definition, "utf8");
  assert.match(plist, /<key>ProgramArguments<\/key><array><string>\/bin\/sh<\/string><string>/);
  assert.match(plist, /<key>Label<\/key><string>app\.syncky\.agent<\/string>/);
  assert.match(plist, /<key>RunAtLoad<\/key><true\/><key>KeepAlive<\/key>/);
  f.install("service-reused launchd");
});

test("install kickstarts a stopped registered LaunchAgent and reuses its plist and launcher", t => {
  const f = fixture(t, { supervisor: "launchd" });
  f.install("service-installed launchd");
  const plist = readFileSync(f.definition, "utf8");
  const launcher = readFileSync(f.launcher, "utf8");
  f.writeState("waiting");
  const before = f.calls().length;
  f.install("service-reused launchd");
  assert.equal(f.readState("kickstarted"), `gui/${process.getuid()}/app.syncky.agent\n`);
  assert.equal(readFileSync(f.definition, "utf8"), plist);
  assert.equal(readFileSync(f.launcher, "utf8"), launcher);
  assert.ok(!f.calls().slice(before).some(call => /^launchctl (bootstrap|bootout)$/.test(call)));
});

test("turn-off removes an owned LaunchAgent and launcher when the GUI domain is unavailable", t => {
  const f = fixture(t, { supervisor: "launchd" });
  f.install("service-installed launchd");
  const before = f.calls().length;
  f.remove("service-removed launchd", { TEST_FAILURE: "launchd-no-gui" });
  noDefinition(f);
  assert.deepEqual(f.calls().slice(before).filter(call => call.startsWith("launchctl ")), ["launchctl print"]);
});

if (process.platform === "darwin") {
  test("macOS plutil creates a valid launchd plist with a quoted launcher path", t => {
    const f = fixture(t, { supervisor: "launchd" });
    f.install("service-installed launchd", { TEST_REAL_PLUTIL: "1" });
    const plist = spawnSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", f.definition], { encoding: "utf8" });
    assert.equal(plist.status, 0, "the service definition is not a valid property list");
    const parsed = JSON.parse(plist.stdout);
    assert.ok(parsed.ProgramArguments[0] === "/bin/sh" && parsed.ProgramArguments[1] === f.launcher,
      "the plist parser changed the launcher arguments");
    f.remove("service-removed launchd", { TEST_REAL_PLUTIL: "1" });
  });
}

test("launchd reuses the legacy default label only when the plist names this home", t => {
  const f = fixture(t, { supervisor: "launchd" });
  f.writeState("loaded", f.definition);
  f.setDefinition("legacy-home=/another-home\n");
  f.install("service-unavailable launchd");
  f.remove("service-remove-failed launchd");
  assert.equal(readFileSync(f.definition, "utf8"), "legacy-home=/another-home\n");
  f.setDefinition(`legacy-home=${f.agent}\nlegacy-args=["/usr/local/bin/syncky-agent","sync"]\n`);
  f.install("service-unavailable launchd");
  f.setDefinition(`legacy-home=${f.agent}\nlegacy-args=["/usr/local/bin/node","/opt/syncky/syncky-agent.mjs","receive"]\nRunAtLoad=true\n`);
  f.install("service-reused launchd");
  assert.ok(!existsSync(f.privateDir));
  f.remove("service-removed launchd");
});

test("s6 registers an executable receiver at boot and in the live scan directory without a down marker", t => {
  const f = fixture(t, { supervisor: "s6" });
  f.install("service-installed s6");
  assert.deepEqual(readdirSync(f.definition), ["run"]);
  assert.deepEqual(readdirSync(f.live), ["run"]);
  assert.ok(statSync(join(f.definition, "run")).mode & 0o100);
  assert.equal(readFileSync(join(f.definition, "run"), "utf8"), readFileSync(f.launcher, "utf8"));
  assert.ok(f.calls().includes("s6-svscanctl -a"));
  f.install("service-reused s6");
});

test("s6 reuses a matching legacy run script and leaves a foreign live definition alone", t => {
  const f = fixture(t, { supervisor: "s6" });
  const legacy = "#!/bin/sh\nexport SYNCKY_AGENT_HOME='" + f.agent.replaceAll("'", "'\\''") + "'\n";
  mkdirSync(f.definition);
  mkdirSync(f.live);
  writeFileSync(join(f.definition, "run"), legacy);
  writeFileSync(join(f.live, "run"), "export SYNCKY_AGENT_HOME='/another-home'\n");
  f.install("service-unavailable s6");
  f.remove("service-remove-failed s6");
  assert.equal(readFileSync(join(f.live, "run"), "utf8"), "export SYNCKY_AGENT_HOME='/another-home'\n");
  writeFileSync(join(f.live, "run"), legacy);
  f.install("service-reused s6");
  f.remove("service-removed s6");
  noDefinition(f);
});

test("s6 rolls back both directories when the running service is not wanted up", t => {
  const f = fixture(t, { supervisor: "s6" });
  f.install("service-unavailable s6", { TEST_FAILURE: "s6-unwanted" });
  noDefinition(f);
  assert.equal(f.calls().filter(call => call === "sleep 1").length, 10);
  assert.ok(f.calls().includes("s6-svscanctl -an"));
});

test("Hermes without /etc/services.d never treats either writable scan directory as persistent", t => {
  const f = fixture(t, { supervisor: "s6", persistent: false });
  f.install("service-unavailable none");
  assert.ok(!existsSync(f.boot));
  for (const dir of [f.agent, f.scan, f.hermes]) assert.deepEqual(readdirSync(dir), []);
  assert.deepEqual(readdirSync(f.home), [".syncky-agent"]);
  assert.ok(!f.calls().some(call => /^s6-/.test(call)));
});

test("an unsupported host makes no service writes and reports no definition to turn off", t => {
  const f = fixture(t, { supervisor: "none" });
  f.install("service-unavailable none");
  f.remove("service-not-found none");
  noDefinition(f);
  assert.deepEqual(readdirSync(f.home), [".syncky-agent"]);
  for (const dir of [f.agent, f.boot, f.scan, f.hermes]) assert.deepEqual(readdirSync(dir), []);
});

test("turn-off with systemctl but no user manager reports no service unless this home's unit file exists", t => {
  const f = fixture(t);
  f.remove("service-not-found none", { TEST_MANAGER: "offline" });
  mkdirSync(dirname(f.definition), { recursive: true });
  writeFileSync(f.definition, "[Service]\n");
  f.remove("service-remove-failed none", { TEST_MANAGER: "offline" });
  assert.ok(existsSync(f.definition), "a unit the block cannot reach must stay for the owner to see");
});

test("an absent runner produces the fallback result before probing or writing a service", t => {
  const f = fixture(t);
  f.install("service-unavailable none", { SYNCKY_RUNNER: "" });
  f.install("service-unavailable none", { SYNCKY_RUNNER: join(f.home, "missing runner") });
  noDefinition(f);
  assert.ok(!existsSync(join(f.state, "calls")));
});

test("the npm fallback resolves Node and the installed script in the documented prefix", t => {
  const f = fixture(t);
  const node = join(dirname(f.runner), "node");
  const dist = join(f.home, ".local/share/syncky-agent/node_modules/@syncky/agent/dist");
  mkdirSync(dist, { recursive: true });
  writeFileSync(node, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  writeFileSync(join(dist, "syncky-agent.mjs"), "");
  f.install("service-installed systemd", { SYNCKY_RUNNER: "" });
  const launcher = readFileSync(f.launcher, "utf8");
  assert.ok(launcher.includes(node) && launcher.includes("/@syncky/agent/dist/syncky-agent.mjs' --home "));
});

for (const supervisor of ["systemd", "launchd", "s6"]) {
  test(`${supervisor} turn-off matches the checksum name and leaves the default registration and linger alone`, t => {
    const f = fixture(t, { supervisor, customHome: true });
    f.healthy();
    f.remove(`service-not-found ${supervisor}`);
    f.install(`service-installed ${supervisor}`);
    const defaultDefinition = f.definition.replace(/-\d+(?=\.service$|\.plist$|$)/, "");
    if (supervisor === "s6") mkdirSync(defaultDefinition);
    else writeFileSync(defaultDefinition, "");
    f.remove(`service-removed ${supervisor}`);
    f.remove(`service-not-found ${supervisor}`);
    noDefinition(f);
    assert.ok(existsSync(defaultDefinition));
    assert.equal(f.readState("linger"), "Linger=yes\n");
    assert.ok(!f.calls().some(call => call.startsWith("linger ")));
  });
}

test("verify reports this home's service state without starting, enabling or writing anything", t => {
  const f = fixture(t);
  f.verify("service-not-found systemd");
  f.install("service-installed systemd");
  f.verify("service-running systemd");
  rmSync(join(f.state, "active"));
  const before = f.calls().length;
  f.verify("service-stopped systemd");
  assert.ok(!f.calls().slice(before).some(call => /linger (en|dis)able|systemctl action (enable|start|stop|disable|daemon-reload)/.test(call)));
  assert.ok(!existsSync(join(f.state, "active")));
  f.setDefinition('[Service]\nEnvironment="SYNCKY_AGENT_HOME=%h/other home"\nExecStart=/usr/bin/node /opt/syncky/syncky-agent.mjs receive\n');
  f.verify("service-unverified systemd");
  f.verify("service-unverified none", { TEST_MANAGER: "offline" });
});

test("a legacy unit that names this home but runs another command, or any unit with drop-ins, is neither reused nor removed", t => {
  const f = fixture(t);
  f.setDefinition('[Service]\nEnvironment="SYNCKY_AGENT_HOME=%h/.syncky-agent"\nExecStart=/usr/bin/backup-everything\n');
  f.healthy();
  f.install("service-unavailable systemd");
  f.remove("service-remove-failed systemd");
  assert.ok(existsSync(f.definition));
  rmSync(f.definition);
  f.install("service-installed systemd");
  f.writeState("dropins", join(f.home, ".config/systemd/user/syncky-agent.service.d/override.conf"));
  f.verify("service-unverified systemd");
  f.install("service-unavailable systemd");
  f.remove("service-remove-failed systemd");
  assert.ok(existsSync(f.definition), "a drop-in can change the command the unit runs");
});

test("a launcher and settings left by an interrupted install are replaced, while another home's launcher blocks setup", t => {
  const f = fixture(t);
  f.install("service-installed systemd");
  rmSync(f.definition);
  for (const key of ["active", "enabled"]) rmSync(join(f.state, key));
  f.install("service-installed systemd");
  assert.ok(existsSync(f.definition) && existsSync(f.launcher) && existsSync(f.settings));
  f.remove("service-removed systemd");
  writeFileSync(f.settings, "SYNCKY_RELAY_URL='stale'\n");
  f.install("service-installed systemd");
  assert.ok(!readFileSync(f.settings, "utf8").includes("stale"));
  f.remove("service-removed systemd");
  writeFileSync(f.launcher, "#!/bin/sh\nexport SYNCKY_AGENT_HOME='/another-home'\n");
  f.install("service-unavailable systemd");
  assert.equal(readFileSync(f.launcher, "utf8"), "#!/bin/sh\nexport SYNCKY_AGENT_HOME='/another-home'\n");
  assert.ok(!existsSync(f.definition));
});

test("a legacy definition that passes another --home to receive is never treated as this home's service", t => {
  const f = fixture(t);
  f.setDefinition('[Service]\nEnvironment="SYNCKY_AGENT_HOME=%h/.syncky-agent"\nExecStart=/usr/bin/node /opt/syncky/syncky-agent.mjs --home /srv/other receive\n');
  f.healthy();
  f.install("service-unavailable systemd");
  f.remove("service-remove-failed systemd");
  assert.ok(existsSync(f.definition));
  const l = fixture(t, { supervisor: "launchd" });
  l.writeState("loaded", l.definition);
  l.setDefinition(`legacy-home=${l.agent}\nlegacy-args=["/usr/local/bin/node","/opt/syncky/syncky-agent.mjs","--home","/srv/other","receive"]\n`);
  l.install("service-unavailable launchd");
  l.remove("service-remove-failed launchd");
  assert.ok(existsSync(l.definition));
});

test("a fresh systemd install refuses to register under a leftover drop-in that could change the command", t => {
  const f = fixture(t);
  f.writeState("dropins", join(f.home, ".config/systemd/user/syncky-agent.service.d/override.conf"));
  f.install("service-unavailable systemd");
  noDefinition(f);
  assert.ok(!f.calls().some(call => /^systemctl action (enable|disable)$/.test(call)), "rollback must not disable a unit it never enabled");
});

test("verify reports a running unit as running even when linger is off or the unit is disabled", t => {
  const f = fixture(t);
  f.install("service-installed systemd");
  f.writeState("linger", "Linger=no\n");
  rmSync(join(f.state, "enabled"));
  f.verify("service-running systemd");
});

test("an s6 definition left where the agent cannot manage s6 is reported as unverified, not as absent", t => {
  const f = fixture(t, { supervisor: "s6" });
  f.install("service-installed s6");
  const env = { TEST_SUPERVISOR: "none" };
  f.verify("service-unverified none", env);
  f.remove("service-remove-failed none", env);
  assert.ok(existsSync(f.definition));
});

test("a quoted --home in a legacy ExecStart still disqualifies the unit, because systemd strips the quotes", t => {
  const f = fixture(t);
  f.setDefinition('[Service]\nEnvironment="SYNCKY_AGENT_HOME=%h/.syncky-agent"\nExecStart=/usr/bin/node /opt/syncky/syncky-agent.mjs receive "--home" /srv/other\n');
  f.healthy();
  f.install("service-unavailable systemd");
  f.remove("service-remove-failed systemd");
  assert.ok(existsSync(f.definition));
});

test("with systemctl present but no user manager, an s6 definition for this home is not reported as absent", t => {
  const f = fixture(t);
  mkdirSync(join(f.boot, "syncky-agent"));
  f.verify("service-unverified none", { TEST_MANAGER: "offline" });
  f.remove("service-remove-failed none", { TEST_MANAGER: "offline" });
  assert.ok(existsSync(join(f.boot, "syncky-agent")));
});

test("verify reports an unreadable runtime state as unverified rather than stopped", t => {
  const f = fixture(t, { supervisor: "s6" });
  f.install("service-installed s6");
  f.verify("service-stopped s6");
  f.verify("service-unverified s6", { TEST_FAILURE: "svstat" });
});

test("a systemd unit waiting to restart a crashed receiver is neither installed nor reported running", t => {
  const f = fixture(t);
  f.install("service-installed systemd");
  rmSync(join(f.state, "active"));
  f.writeState("activating");
  f.verify("service-unverified systemd");
});

test("a LaunchAgent booted out of a reachable GUI domain is reported stopped, not unverified", t => {
  const f = fixture(t, { supervisor: "launchd" });
  f.install("service-installed launchd");
  rmSync(join(f.state, "loaded"));
  f.verify("service-stopped launchd");
  f.verify("service-unverified launchd", { TEST_FAILURE: "launchd-no-gui" });
});

test("a legacy ExecStart continued on the next line is not trusted, since the hidden part can name another home", t => {
  const f = fixture(t);
  f.setDefinition('[Service]\nEnvironment="SYNCKY_AGENT_HOME=%h/.syncky-agent"\nExecStart=/usr/bin/node /opt/syncky/syncky-agent.mjs receive \\\n  --home /srv/other\n');
  f.healthy();
  f.install("service-unavailable systemd");
  f.remove("service-remove-failed systemd");
});

test("a timed-out setup is stopped with every process it started", async t => {
  const root = mkdtempSync(join(tmpdir(), "syncky-service-timeout-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const childPid = join(root, "child"), stopped = join(root, "stopped");
  const outcome = await runServiceScript("scheduler", "install", { env: {}, timeoutMs: 300, killGraceMs: 2000,
    script: `exec 3>&1 >/dev/null 2>&1; /bin/sh -c 'trap "echo >${stopped}; exit 0" TERM; /bin/sleep 30 & wait' & echo $! >'${childPid}'; wait` });
  assert.deepEqual(outcome, { result: "scheduler-unavailable", gateway: "none" });
  const pid = Number(readFileSync(childPid, "utf8"));
  for (;;) { try { process.kill(pid, 0); } catch { break; } Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10); }
  assert.ok(existsSync(stopped), "a gateway command left running could register a job after setup reported failure");
});
