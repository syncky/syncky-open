import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { acquireHomeLock, receiverLockHeld } from "../../src/protected-files.js";
import { fixture } from "../support/thin-home.js";

const moduleUrl = new URL("../../src/protected-files.js", import.meta.url);
const childArgs = (home, script) => ["--input-type=module", "-e", `
  import fs from "node:fs";
  import { acquireHomeLock } from "${moduleUrl}";
  const home = process.argv[1];
  ${script}
`, home];
const tmp = (pid, writer = pid) => `.${pid}-${"a".repeat(24)}.json.${writer}.${"b".repeat(24)}.tmp`;
const later = () => 1800000020000;
function age(dir) {
  for (const path of [dir, ...fs.readdirSync(dir).map(name => join(dir, name))]) {
    fs.utimesSync(path, 1800000000, 1800000000);
  }
}

for (const [name, point] of [["state", "chmodSync"], ["receiver", "renameSync"]]) {
  test(`SIGKILL before ${point} leaves a recoverable ${name} lock after the grace period`, t => {
    const home = fixture(t), dir = join(home, `.${name}.lock`);
    const killed = spawnSync(process.execPath, childArgs(home, `
      acquireHomeLock(home, "${name}", { fs: { ...fs, ${point}() { process.kill(process.pid, "SIGKILL"); } } });
    `));
    assert.equal(killed.signal, "SIGKILL");
    const files = fs.readdirSync(dir);
    if (name === "state") assert.deepEqual(files, []);
    else {
      assert.equal(files.length, 1);
      assert.ok(files[0].endsWith(".tmp"));
    }
    age(dir);
    const now = () => 1800000010000;
    assert.throws(() => acquireHomeLock(home, name, { now }), { code: "home_locked" });
    if (name === "receiver") {
      assert.equal(receiverLockHeld(home, { now }), true);
      assert.equal(receiverLockHeld(home, { now: later }), false);
    }
    assert.deepEqual(fs.readdirSync(dir), files);
    const next = spawnSync(process.execPath, childArgs(home, `
      acquireHomeLock(home, "${name}", { now: ${later} }).release();
    `));
    assert.equal(next.status, 0, next.stderr.toString());
    assert.equal(fs.existsSync(dir), false);
  });
}

function remainder(t, names) {
  const home = fixture(t), dir = join(home, ".receiver.lock");
  fs.mkdirSync(dir, { mode: 0o700 });
  for (const name of names) fs.writeFileSync(join(dir, name), "", { mode: 0o600 });
  age(dir);
  return { home, dir };
}

test("a live writer or uncertain PID reuse keeps its temporary lock", t => {
  const { home, dir } = remainder(t, [tmp(process.ppid)]);
  const mtime = fs.statSync(join(dir, tmp(process.ppid))).mtimeMs;
  const options = { now: later, uptime: () => 60, processIdentity: () => ({}) };
  assert.throws(() => acquireHomeLock(home, "receiver", options), { code: "home_locked" });
  options.kill = () => { throw Object.assign(new Error(), { code: "EPERM" }); };
  for (const identity of [{ startTimeSource: "linux-proc", startedAtMs: mtime + 3000 },
    { startTimeSource: "macos-ps", startedAtMs: mtime + 2000 }]) {
    options.processIdentity = () => identity;
    assert.throws(() => acquireHomeLock(home, "receiver", options), { code: "home_locked" });
  }
  options.processIdentity = () => ({ startTimeSource: "macos-ps", startedAtMs: mtime + 2001 });
  acquireHomeLock(home, "receiver", options).release();
});

test("a live Linux PID permits recovery only with a different boot ID from the same source", t => {
  const pid = process.ppid, { home, dir } = remainder(t, [tmp(pid)]);
  const options = { now: later, uptime: () => 1,
    kill() { throw Object.assign(new Error(), { code: "EPERM" }); },
    processIdentity: () => ({ bootId: "current", startTimeSource: "linux-proc" }) };
  function write(bootId, startTimeSource) {
    fs.writeFileSync(join(dir, tmp(pid)), JSON.stringify({ pid, bootId, startTimeSource }));
    age(dir);
  }
  write("current", "linux-proc");
  assert.throws(() => acquireHomeLock(home, "receiver", options), { code: "home_locked" });
  write("previous", "macos-ps");
  assert.throws(() => acquireHomeLock(home, "receiver", options), { code: "home_locked" });
  write("previous", "linux-proc");
  options.uptime = () => 60;
  assert.equal(receiverLockHeld(home, options), false);
  acquireHomeLock(home, "receiver", options).release();
});

test("a cut temporary owner requires both timestamps more than ten seconds before boot", t => {
  const { home, dir } = remainder(t, [tmp(process.ppid)]);
  const file = join(dir, tmp(process.ppid));
  fs.writeFileSync(file, '{"pid":');
  const options = { now: () => 200000, uptime: () => 100, kill() {}, processIdentity: () => ({}) };
  for (const [folderTime, fileTime] of [[80, 120], [90, 80]]) {
    fs.utimesSync(file, fileTime, fileTime);
    fs.utimesSync(dir, folderTime, folderTime);
    assert.throws(() => acquireHomeLock(home, "receiver", options), { code: "home_locked" });
  }
  fs.utimesSync(dir, 80, 80);
  acquireHomeLock(home, "receiver", options).release();
});

test("a restarted process with the same PID can recover only an old private temporary file", t => {
  const { home, dir } = remainder(t, [tmp(process.pid)]);
  const file = join(dir, tmp(process.pid)), options = { now: later };
  const future = new Date(later() + 60000);
  for (const path of [dir, file]) {
    fs.utimesSync(path, future, future);
    assert.throws(() => acquireHomeLock(home, "receiver", options), { code: "home_locked" });
    age(dir);
  }
  fs.chmodSync(file, 0o644);
  assert.throws(() => acquireHomeLock(home, "receiver", options), { code: "home_locked" });
  fs.chmodSync(file, 0o600);
  acquireHomeLock(home, "receiver", options).release();
});

test("foreign, mismatched and additional files survive recovery", t => {
  for (const files of [["foreign"], [tmp(process.pid, process.ppid)], [tmp(process.pid), "foreign"]]) {
    const { home, dir } = remainder(t, files);
    assert.throws(() => acquireHomeLock(home, "receiver", { now: later }), { code: "home_locked" });
    assert.deepEqual(fs.readdirSync(dir).sort(), files.sort());
  }
});

test("simultaneous starters recover an abandoned directory with one exclusive holder", async t => {
  const { home, dir } = remainder(t, []);
  fs.utimesSync(dir, 1, 1);
  const children = Array.from({ length: 5 }, () => spawn(process.execPath, childArgs(home, `
    process.once("message", () => {
      try {
        const lease = acquireHomeLock(home, "receiver", { now: () => 200000 });
        process.once("message", () => { lease.release(); process.disconnect(); });
        process.send("held");
      } catch (error) { process.send(error.code); process.disconnect(); }
    });
    process.send("ready");
  `), { stdio: ["ignore", "ignore", "inherit", "ipc"] }));
  const exits = children.map(child => once(child, "exit"));
  try {
    await Promise.all(children.map(child => once(child, "message")));
    const replies = children.map(child => once(child, "message"));
    for (const child of children) child.send("start");
    const results = (await Promise.all(replies)).map(([result]) => result);
    assert.ok(results.every(result => result === "held" || result === "home_locked"));
    assert.ok(results.filter(result => result === "held").length <= 1);
    const winner = children[results.indexOf("held")];
    const retry = winner ? null : acquireHomeLock(home, "receiver", { now: () => Date.now() + 20000 });
    assert.equal(fs.readdirSync(dir).length, 1);
    assert.throws(() => acquireHomeLock(home, "receiver"), { code: "home_locked" });
    if (winner) winner.send("release");
    else retry.release();
    for (const [code] of await Promise.all(exits)) assert.equal(code, 0);
    assert.equal(fs.existsSync(dir), false);
  } finally {
    for (const child of children) if (child.exitCode === null && !child.signalCode) child.kill();
    await Promise.all(exits);
  }
});

test("a writer waking after mkdir cannot join a replacement holder", t => {
  const home = fixture(t), dir = join(home, ".state.lock");
  let winner, files;
  const io = { ...fs, chmodSync(path, mode) {
    fs.chmodSync(path, mode);
    fs.rmdirSync(dir);
    winner = acquireHomeLock(home, "state");
    files = fs.readdirSync(dir);
  } };
  assert.throws(() => acquireHomeLock(home, "state", { fs: io }), { code: "home_locked" });
  assert.deepEqual(fs.readdirSync(dir), files);
  winner.release();
});

test("a writer retries if its directory disappears before writing", t => {
  const home = fixture(t);
  let removed = false;
  const io = { ...fs, chmodSync(path, mode) {
    fs.chmodSync(path, mode);
    if (!removed) { fs.rmdirSync(path); removed = true; }
  } };
  acquireHomeLock(home, "state", { fs: io }).release();
  assert.ok(removed);
});

for (const losses of [1, 3]) {
  test(`temporary open loses its directory with EINVAL on ${losses} attempt(s)`, t => {
    const home = fixture(t), dir = join(home, ".receiver.lock");
    let opens = 0;
    const io = { ...fs, openSync(path, flags, mode) {
      if (flags === "wx" && ++opens <= losses) {
        fs.rmdirSync(dir);
        throw Object.assign(new Error("lost directory"), { code: "EINVAL", syscall: "open", path });
      }
      return fs.openSync(path, flags, mode);
    } };
    const start = () => acquireHomeLock(home, "receiver", { fs: io });
    if (losses === 1) {
      const holder = start();
      assert.equal(opens, 2);
      assert.throws(() => acquireHomeLock(home, "receiver"), { code: "home_locked" });
      holder.release();
    } else {
      assert.throws(start, { code: "home_locked" });
      assert.equal(opens, 3);
    }
    assert.equal(fs.existsSync(dir), false);
  });
}

test("a replacement holder survives EINVAL during temporary open", t => {
  const home = fixture(t), dir = join(home, ".receiver.lock");
  let winner;
  const io = { ...fs, openSync(path, flags, mode) {
    if (flags !== "wx") return fs.openSync(path, flags, mode);
    const fd = fs.openSync(dir, "r");
    try {
      fs.rmdirSync(dir);
      winner = acquireHomeLock(home, "receiver");
    } finally { fs.closeSync(fd); }
    throw Object.assign(new Error("lost directory"), { code: "EINVAL", syscall: "open", path });
  } };
  assert.throws(() => acquireHomeLock(home, "receiver", { fs: io }), { code: "home_locked" });
  assert.equal(receiverLockHeld(home), true);
  assert.equal(fs.readdirSync(dir).length, 1);
  winner.release();
});

test("EINVAL on an intact directory, write or fsync is not contention", t => {
  for (const syscall of ["open", "write", "fsync"]) {
    const home = fixture(t);
    const error = Object.assign(new Error("invalid operation"), { code: "EINVAL", syscall });
    const io = { ...fs, [syscall + "Sync"]() { throw error; } };
    assert.throws(() => acquireHomeLock(home, "state", { fs: io }), e => e === error);
  }
});

test("release tolerates a late writer and leaves its file alone", t => {
  const home = fixture(t), dir = join(home, ".state.lock");
  const winner = acquireHomeLock(home, "state");
  const late = tmp(process.pid);
  fs.writeFileSync(join(dir, late), "", { mode: 0o600 });
  winner.release();
  assert.deepEqual(fs.readdirSync(dir), [late]);
});

test("a same-PID writer whose temporary file was reclaimed cannot publish its lock", t => {
  const home = fixture(t), dir = join(home, ".receiver.lock");
  let winner;
  const io = { ...fs, renameSync(from, to) {
    age(dir);
    winner = acquireHomeLock(home, "receiver", { now: later });
    fs.renameSync(from, to);
  } };
  assert.throws(() => acquireHomeLock(home, "receiver", { fs: io }), { code: "home_locked" });
  assert.equal(receiverLockHeld(home), true);
  assert.equal(fs.readdirSync(dir).length, 1);
  winner.release();
});

test("two dead owners and a dead temporary writer can be reclaimed only together", t => {
  const pid = process.ppid, other = pid + 100;
  const first = `${pid}-${"a".repeat(24)}.json`, second = `${other}-${"c".repeat(24)}.json`;
  const files = [first, second, tmp(pid)], { home, dir } = remainder(t, files);
  const options = { now: later, processIdentity: () => ({}), uptime: () => 60,
    kill(id) { if (id === pid) throw Object.assign(new Error(), { code: "ESRCH" }); } };
  fs.writeFileSync(join(dir, first), JSON.stringify({ pid }));
  fs.writeFileSync(join(dir, second), JSON.stringify({ pid: other }));
  age(dir);
  function blocked() {
    assert.throws(() => acquireHomeLock(home, "receiver", options), { code: "home_locked" });
    assert.deepEqual(fs.readdirSync(dir).sort(), files.sort());
  }
  blocked();
  options.kill = () => { throw Object.assign(new Error(), { code: "ESRCH" }); };
  fs.utimesSync(join(dir, tmp(pid)), later() / 1000, later() / 1000);
  blocked();
  age(dir);
  assert.equal(receiverLockHeld(home, options), false);
  acquireHomeLock(home, "receiver", options).release();
  assert.equal(fs.existsSync(dir), false);
});

test("same-boot Linux PID reuse frees a complete temporary owner", t => {
  const pid = process.ppid, { home, dir } = remainder(t, [tmp(pid)]);
  const identity = { bootId: "boot", startTime: 100, startTimeSource: "linux-proc" };
  fs.writeFileSync(join(dir, tmp(pid)), JSON.stringify({ pid, ...identity }));
  age(dir);
  const options = { now: later, kill() {}, processIdentity: () => identity };
  assert.throws(() => acquireHomeLock(home, "receiver", options), { code: "home_locked" });
  identity.startTime += 10;
  acquireHomeLock(home, "receiver", options).release();
});

test("release reports foreign files even alongside a competing writer", t => {
  const home = fixture(t), dir = join(home, ".state.lock");
  const lease = acquireHomeLock(home, "state");
  for (const name of ["foreign", tmp(process.pid)]) fs.writeFileSync(join(dir, name), "", { mode: 0o600 });
  assert.throws(() => lease.release(), { code: "ENOTEMPTY" });
});

test("a live once owner cannot hide a receiver", t => {
  const { home, dir } = remainder(t, []);
  const names = ["a", "b"].map(c => `${process.pid}-${c.repeat(24)}.json`);
  for (const [i, role] of ["once", "receiver"].entries()) {
    fs.writeFileSync(join(dir, names[i]), JSON.stringify({ pid: process.pid, role }), { mode: 0o600 });
  }
  assert.equal(receiverLockHeld(home, { fs: { ...fs, readdirSync: () => names } }), true);
});

test("the receiver probe rereads vanished entries and treats persistent churn as held", t => {
  const { home } = remainder(t, []);
  const missing = `1-${"a".repeat(24)}.json`;
  let reads = 0;
  const io = { ...fs, readdirSync() { return ++reads === 1 ? [missing] : []; } };
  assert.equal(receiverLockHeld(home, { fs: io, now: later }), false);
  assert.equal(reads, 2);
  reads = 0;
  io.readdirSync = () => { reads++; return [missing]; };
  assert.equal(receiverLockHeld(home, { fs: io }), true);
  assert.equal(reads, 3);
});

test("permission failures on a temporary owner keep the lock while disk errors propagate", t => {
  const { home, dir } = remainder(t, [tmp(process.pid)]);
  for (const code of ["EACCES", "EPERM", "EIO"]) {
    const io = { ...fs, openSync() { throw Object.assign(new Error(), { code }); } };
    assert.throws(() => acquireHomeLock(home, "receiver", { fs: io, now: later }), {
      code: code === "EIO" ? code : "home_locked",
    });
    assert.deepEqual(fs.readdirSync(dir), [tmp(process.pid)]);
  }
});
