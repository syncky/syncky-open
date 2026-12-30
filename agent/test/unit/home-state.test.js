import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { test } from "node:test";
import { acquireHomeLock, atomicPrivateWrite, openPrivateAppend, privateDirectory, privateStat, receiverLockHeld, removePrivateFile } from "../../src/protected-files.js";
import { createProcessIdentity } from "../../src/process-identity.js";
import { createHomeState, readHomeState, updateHomeState, detectLegacyFiles, cipherEntries, createCipherFiles, forgetThinMember } from "../../src/home-state.js";
import { createInbox } from "../../src/inbox.js";
import { errorDetail } from "../../src/config.js";
import { errorHint } from "../../src/error-guidance.js";
import { fixture, identity, keys, messageId, diskFailure, syncTrace } from "../support/thin-home.js";
import { setup } from '../support/thin-transport.js';
import { scopedRequest, pairingId } from '../support/pairing-scope.js';

test('optional pairing scope and outcomes validate on restore while old homes remain unchanged', t => {
  const { home } = setup(t), before = readHomeState(home);
  assert.equal(before.pairings[pairingId], undefined); scopedRequest(home);
  const original = readHomeState(home).pairings[pairingId];
  for (const change of [
    p => { p.requested_scope.request_ref = 'A'.repeat(32); },
    p => { p.requested_scope.read = ['steps', 'steps']; },
    p => { p.requested_scope.write = ['workout']; },
    p => { p.requested_scope.read = []; p.requested_scope.write = []; },
    p => { p.access.deadline_at = 'bad'; }, p => { p.access.state = 'unknown'; },
    p => { p.public_key = 'invalid'; },
    p => { p.public_key = keys.dev2.pk; },
    p => { p.requested_scope.extra = 'PRIVATE'; },
    p => { p.access.deadline_at = '9999-12-31T23:59:59Z'; },
    p => { p.access.state = 'resolved'; p.access.outcomes = { read: [], write: [] }; },
  ]) {
    assert.throws(() => updateHomeState(home, s => change(s.pairings[pairingId])), { code: 'corrupt_state' });
    assert.deepEqual(readHomeState(home).pairings[pairingId], original);
  }
});

test("atomic state reloads, refuses async mutations and keeps the last durable state on failure", (t) => {
  const home = fixture(t);
  createHomeState(home, identity);
  updateHomeState(home, s => { s.transport.cursor = 3; });
  assert.equal(readHomeState(home).transport.cursor, 3);
  assert.throws(() => updateHomeState(home, async () => {}), { code: "tx_async" });
  for (const op of ["writeSync", "fsyncSync", "renameSync"]) {
    assert.throws(() => updateHomeState(home, s => { s.transport.cursor = 4; }, { fs: diskFailure(op, 1, /\.state\.json\./) }), { code: "ENOSPC" });
    assert.equal(readHomeState(home).transport.cursor, 3);
  }
  assert.equal(fs.statSync(join(home, "state.json")).mode & 0o777, 0o600);
  assert.throws(() => createHomeState(home, identity), { code: "already_initialized" });
});

test("a home from the first-sync prototype drops its obsolete dial state", t => {
  const { home } = setup(t);
  const path = join(home, "state.json");
  const state = readHomeState(home);
  state.transport.first_sync = { confirmed: true };
  fs.writeFileSync(path, JSON.stringify(state));
  assert.equal(readHomeState(home).transport.first_sync, undefined);
  updateHomeState(home, s => { s.transport.cursor = 1; });
  assert.equal(Object.hasOwn(JSON.parse(fs.readFileSync(path, "utf8")).transport, "first_sync"), false);
});

test("missing legacy export, corrupt state and mismatched identity fail closed", (t) => {
  const home = fixture(t);
  fs.writeFileSync(join(home, "agent.db-wal"), "fixture", { mode: 0o400 });
  assert.deepEqual(detectLegacyFiles(home), ["agent.db-wal"]);
  assert.throws(() => readHomeState(home), { code: "migration_required" });
  assert.throws(() => createHomeState(home, identity), { code: "migration_required" });
  fs.unlinkSync(join(home, "agent.db-wal"));
  createHomeState(home, identity);
  assert.throws(() => updateHomeState(home, s => { s.identity.public_key = keys.dev1.pk; }), { code: "key_mismatch" });
  for (const change of [s => { s.transport.pending_ack = { up_to_seq: 999 }; }, s => { s.members.m_dev_1 = { member_id: "m_dev_1", public_key: keys.dev1.pk, role: "device", state: "invalid" }; }]) {
    assert.throws(() => updateHomeState(home, change), { code: "corrupt_state" });
  }
  fs.writeFileSync(join(home, "state.json"), '{"private":"canary"');
  assert.throws(() => readHomeState(home), e => e.code === "corrupt_state" && !e.message.includes("canary"));
});

test("pending confirmation state validates its envelope id and timestamp before recovery", t => {
  const home = fixture(t); createHomeState(home, identity);
  updateHomeState(home, s => { s.members.m_dev_1 = { member_id: "m_dev_1", public_key: keys.dev1.pk, role: "device", state: "confirmed" }; });
  for (const confirmation of [[], { msg_id: "../state", created_at: "2026-11-05T12:00:00Z" }, { msg_id: messageId(1), created_at: "invalid" }]) {
    assert.throws(() => updateHomeState(home, s => { s.members.m_dev_1.confirmation = confirmation; }), { code: "corrupt_state" });
    assert.equal(readHomeState(home).members.m_dev_1.confirmation, undefined);
  }
  const confirmation = { msg_id: messageId(1), created_at: "2026-11-05T12:00:00Z" };
  updateHomeState(home, s => { s.members.m_dev_1.confirmation = confirmation; });
  assert.deepEqual(readHomeState(home).members.m_dev_1.confirmation, confirmation);
});

test("protected paths reject symlinks, hard links and broad or unreadable permissions without chmod", (t) => {
  const home = fixture(t), outside = fixture(t);
  createHomeState(home, identity);
  const path = join(home, "state.json"), original = fs.readFileSync(path);
  for (const mode of [0o644, 0o000]) {
    fs.chmodSync(path, mode);
    assert.throws(() => readHomeState(home), { code: "insecure_permissions" });
    assert.equal(fs.statSync(path).mode & 0o777, mode);
  }
  fs.chmodSync(path, 0o600);
  fs.renameSync(path, join(outside, "target"));
  fs.symlinkSync(join(outside, "target"), path);
  assert.throws(() => atomicPrivateWrite(path, "changed"), { code: "insecure_permissions" });
  assert.ok(fs.readFileSync(join(outside, "target")).equals(original));
  fs.unlinkSync(path);
  fs.linkSync(join(outside, "target"), path);
  assert.throws(() => readHomeState(home), { code: "insecure_permissions" });
  fs.unlinkSync(path);
  fs.symlinkSync(outside, join(home, "held"));
  assert.throws(() => createCipherFiles(home, "held").list(), { code: "insecure_permissions" });
  const link = join(outside, "home-link");
  fs.symlinkSync(home, link);
  assert.throws(() => readHomeState(link), { code: "insecure_permissions" });
});

test("private stat treats zero-link regular files as absent", t => {
  const home = fixture(t), path = join(home, "private.json");
  fs.writeFileSync(path, "fixture", { mode: 0o600 });
  const io = { ...fs, lstatSync(name, ...args) {
    const st = fs.lstatSync(name, ...args);
    if (name === path) st.nlink = 0;
    return st;
  } };
  assert.equal(privateStat(path, { fs: io, optional: true }), null);
  assert.throws(() => privateStat(path, { fs: io }), error => error.constructor === Error && error.code === "ENOENT");
  assert.throws(() => privateStat(path, { fs: io, directory: true }), { code: "insecure_permissions" });
});

test("a state read that catches the inode an atomic replace just unlinked reads the replacement", t => {
  const home = fixture(t), path = join(home, "state.json");
  const state = createHomeState(home, identity);
  let raced = 0;
  const io = { ...fs, lstatSync(name, ...args) {
    const st = fs.lstatSync(name, ...args);
    if (name === path && raced++ === 0) st.nlink = 0;
    return st;
  } };
  assert.deepEqual(readHomeState(home, { fs: io }), state);
  assert.ok(raced > 1);
  const stuck = { ...fs, lstatSync(name, ...args) {
    const st = fs.lstatSync(name, ...args);
    if (name === path) st.nlink = 0;
    return st;
  } };
  assert.throws(() => readHomeState(home, { fs: stuck }), { code: "home_locked" });
  fs.unlinkSync(path);
  assert.throws(() => readHomeState(home, { fs: io }), { code: "not_initialized" });
});

test("private stat still rejects hard links and public files", t => {
  const home = fixture(t), path = join(home, "private.json"), link = join(home, "linked.json");
  fs.writeFileSync(path, "fixture", { mode: 0o600 });
  fs.linkSync(path, link);
  assert.equal(fs.lstatSync(path).nlink, 2);
  for (const optional of [false, true]) assert.throws(() => privateStat(path, { optional }), { code: "insecure_permissions" });
  fs.unlinkSync(link);
  fs.chmodSync(path, 0o644);
  for (const optional of [false, true]) assert.throws(() => privateStat(path, { optional }), { code: "insecure_permissions" });
});

test("receiver lease excludes another receiver while state locks serialize other writers; dead owners recover", (t) => {
  const home = fixture(t);
  const receiver = acquireHomeLock(home, "receiver");
  assert.throws(() => acquireHomeLock(home, "receiver"), { code: "home_locked" });
  const state = acquireHomeLock(home, "state");
  assert.throws(() => acquireHomeLock(home, "state"), { code: "home_locked" });
  state.release(); receiver.release(); receiver.release();
  const module = new URL("../../src/protected-files.js", import.meta.url).href;
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", `import { acquireHomeLock } from ${JSON.stringify(module)}; acquireHomeLock(process.argv[1], 'receiver');`, home]);
  assert.equal(child.status, 0);
  acquireHomeLock(home, "receiver").release();
  const locked = acquireHomeLock(home, "state");
  const refused = spawnSync(process.execPath, ["--input-type=module", "-e", `import { acquireHomeLock } from ${JSON.stringify(module)}; try { acquireHomeLock(process.argv[1], 'state'); process.exit(9); } catch(e) { process.exit(e.code === 'home_locked' ? 0 : 8); }`, home]);
  assert.equal(refused.status, 0); locked.release();
  fs.mkdirSync(join(home, ".state.lock"), { mode: 0o700 });
  fs.utimesSync(join(home, ".state.lock"), 1800000000, 1800000000);
  assert.throws(() => acquireHomeLock(home, "state", { now: () => 1800000000000 }), { code: "home_locked" });
  fs.rmdirSync(join(home, ".state.lock"));
});

for (const name of ["receiver", "state"]) test(`${name} lock probes its own identity before creating the lock directory`, t => {
  const home = fixture(t), directory = join(home, `.${name}.lock`), calls = [];
  const current = { bootId: "boot", startTime: 10000, startTimeSource: "linux-proc" };
  const lease = acquireHomeLock(home, name, { processIdentity(pid) {
    calls.push({ pid, exists: fs.existsSync(directory) });
    return current;
  } });
  try {
    assert.deepEqual(calls, [{ pid: process.pid, exists: false }]);
    const owner = JSON.parse(fs.readFileSync(join(directory, fs.readdirSync(directory)[0])));
    assert.deepEqual(owner, { pid: process.pid, role: name, ...current });
  } finally { lease.release(); }
});

function identityLock(t, owner, mtimeMs = 1800000000000, name = "receiver") {
  const home = fixture(t), directory = join(home, `.${name}.lock`);
  fs.mkdirSync(directory, { mode: 0o700 });
  const file = join(directory, `${process.pid}-${"a".repeat(24)}.json`);
  fs.writeFileSync(file, JSON.stringify({ pid: process.pid, role: name, ...owner }), { mode: 0o600 });
  fs.utimesSync(file, mtimeMs / 1000, mtimeMs / 1000);
  return { home, file, directory };
}

for (const [label, owner, current] of [
  ["earlier boot", { bootId: "old-boot", startTime: 10000 }, { bootId: "new-boot", startTime: 10000 }],
  ["reused pid start time", { bootId: "boot", startTime: 10000 }, { bootId: "boot", startTime: 12001 }],
  ["legacy owner predating the process", {}, { startedAtMs: 1800000002001, startTimeSource: "macos-ps" }],
  ["Linux pid start differing by one tick", { bootId: "boot", startTime: 10000, startTimeSource: "linux-proc" }, { bootId: "boot", startTime: 10010, startTimeSource: "linux-proc" }],
  ["Linux pid start differing by one tick without a recorded source", { bootId: "boot", startTime: 10000 }, { bootId: "boot", startTime: 10010, startTimeSource: "linux-proc" }],
  ["macOS start beyond one-second precision", { bootId: "boot", startTime: 10000, startTimeSource: "macos-ps" }, { bootId: "boot", startTime: 11001, startTimeSource: "macos-ps" }],
  ["uncomparable recorded identity predating the process", { bootId: "boot", startTime: 10000 }, { startedAtMs: 1800000002001, startTimeSource: "macos-ps" }],
]) test(`lock from ${label} is observed as stale without repair and reclaimed by a writer`, t => {
  const { home, file, directory } = identityLock(t, owner);
  const before = fs.readFileSync(file), stat = fs.statSync(file);
  const options = { processIdentity: () => current, kill(pid, signal) { assert.equal(pid, process.pid); assert.equal(signal, 0); } };
  assert.equal(receiverLockHeld(home, options), false);
  assert.deepEqual(fs.readdirSync(directory), [file.split("/").at(-1)]);
  assert.deepEqual(fs.readFileSync(file), before);
  assert.equal(fs.statSync(file).mtimeMs, stat.mtimeMs);
  const lease = acquireHomeLock(home, "receiver", options);
  assert.equal(fs.existsSync(file), false);
  const replacement = JSON.parse(fs.readFileSync(join(directory, fs.readdirSync(directory)[0])));
  const recorded = { ...current };
  delete recorded.startedAtMs;
  assert.deepEqual(replacement, { pid: process.pid, role: "receiver", ...recorded });
  lease.release();
});

test("legacy Linux owner remains held when computed wall-clock start postdates its mtime", t => {
  const { home, file } = identityLock(t, { role: undefined });
  const processIdentity = createProcessIdentity({ platform: "linux", fs: { readFileSync(path) {
    if (path === "/proc/sys/kernel/random/boot_id") return "01234567-89ab-cdef-0123-456789abcdef";
    if (path === "/proc/stat") return "btime 1800000060\n";
    return `${process.pid} (receiver) S ${Array(18).fill("0").join(" ")} 1000 0\n`;
  } } });
  const current = processIdentity(process.pid), before = fs.readFileSync(file);
  assert.deepEqual(JSON.parse(before), { pid: process.pid });
  assert.equal(current.startTimeSource, "linux-proc");
  assert.ok(current.startedAtMs > fs.statSync(file).mtimeMs + 2000);
  const options = { processIdentity, kill() {} };
  assert.equal(receiverLockHeld(home, options), true);
  assert.throws(() => acquireHomeLock(home, "receiver", options), { code: "home_locked" });
  assert.deepEqual(fs.readFileSync(file), before);
});

for (const platform of ["linux", "darwin"]) for (const missing of ["boot", "start"]) test(`${platform} lock writes recover after a failed own ${missing} lookup`, t => {
  const home = fixture(t), directory = join(home, ".receiver.lock"), bootId = "01234567-89ab-cdef-0123-456789abcdef";
  let failed = true;
  function lookup(path) {
    const isBoot = ["/proc/sys/kernel/random/boot_id", "/usr/sbin/sysctl"].includes(path);
    if (failed && (missing === "boot" ? isBoot : !isBoot && path !== "/proc/stat")) throw new Error("unavailable");
    if (isBoot) return bootId;
    if (path === "/proc/stat") return "btime 1800000000\n";
    return platform === "linux" ? `${process.pid} (receiver) S ${Array(18).fill("0").join(" ")} 1000 0\n` : "Mon Nov  9 06:31:35 2026";
  }
  const options = { processIdentity: createProcessIdentity({ platform, fs: { readFileSync: lookup }, execFileSync: lookup }) };
  const owner = () => JSON.parse(fs.readFileSync(join(directory, fs.readdirSync(directory)[0])));
  const first = acquireHomeLock(home, "receiver", options);
  assert.equal(owner()[missing === "boot" ? "bootId" : "startTime"], undefined);
  first.release(); failed = false;
  const recovered = acquireHomeLock(home, "receiver", options);
  assert.deepEqual(owner(), { pid: process.pid, role: "receiver", bootId,
    startTime: platform === "linux" ? 10000 : Date.UTC(2026, 10, 9, 6, 31, 35), startTimeSource: platform === "linux" ? "linux-proc" : "macos-ps" });
  recovered.release();
});

test("state locks share the receiver's boot identity judgment", t => {
  const { home, file } = identityLock(t, { bootId: "old-boot" }, undefined, "state");
  const lease = acquireHomeLock(home, "state", { processIdentity: () => ({ bootId: "new-boot" }), kill() {} });
  assert.equal(fs.existsSync(file), false); lease.release();
});

test("ESRCH proves a lock stale even when identity cannot be read", t => {
  const { home, file } = identityLock(t, {});
  const options = { kill() { throw Object.assign(new Error("probe"), { code: "ESRCH" }); }, processIdentity() { throw new Error("identity unavailable"); } };
  assert.equal(receiverLockHeld(home, options), false);
  assert.equal(fs.existsSync(file), true);
  acquireHomeLock(home, "receiver", options).release();
  assert.equal(fs.existsSync(file), false);
});

for (const [label, owner, provider, kill] of [
  ["same boot and start", { bootId: "boot", startTime: 10000 }, () => ({ bootId: "boot", startTime: 10000 }), () => {}],
  ["matching identity overrides earlier mtime", { bootId: "boot", startTime: 10000 }, () => ({ bootId: "boot", startTime: 10000, startedAtMs: 1800000002001, startTimeSource: "macos-ps" }), () => {}],
  ["one-second start precision", { startTime: 10000, startTimeSource: "macos-ps" }, () => ({ startTime: 11000, startTimeSource: "macos-ps" }), () => {}],
  ["conflicting start sources", { bootId: "boot", startTime: 10000, startTimeSource: "linux-proc" }, () => ({ bootId: "boot", startTime: 20000, startedAtMs: 1800000002001, startTimeSource: "macos-ps" }), () => {}],
  ["legacy mtime skew margin", {}, () => ({ startedAtMs: 1800000002000, startTimeSource: "macos-ps" }), () => {}],
  ["unknown start source predating the process", {}, () => ({ startedAtMs: 1800000002001 }), () => {}],
  ["missing identity", { bootId: "boot", startTime: 10000 }, () => null, () => {}],
  ["unreadable identity", { bootId: "boot", startTime: 10000 }, () => { throw new Error("unreadable"); }, () => {}],
  ["malformed current identity", { bootId: "boot", startTime: 10000 }, () => ({ bootId: 7, startTime: "20000", startedAtMs: NaN }), () => {}],
  ["malformed recorded identity", { bootId: [], startTime: "10000" }, () => ({ bootId: "boot", startTime: 20000 }), () => {}],
  ["negative recorded start", { bootId: "", startTime: -1 }, () => ({ bootId: "boot", startTime: 20000 }), () => {}],
  ["unknown signal failure", { bootId: "boot" }, () => ({ bootId: "boot" }), () => { throw Object.assign(new Error("probe"), { code: "EIO" }); }],
]) test(`lock remains held for ${label}`, t => {
  const { home, file } = identityLock(t, owner), before = fs.readFileSync(file);
  const options = { processIdentity: provider, kill };
  assert.equal(receiverLockHeld(home, options), true);
  assert.throws(() => acquireHomeLock(home, "receiver", options), { code: "home_locked" });
  assert.deepEqual(fs.readFileSync(file), before);
});

for (const unavailable of [false, true]) test(`unchanged foreign macOS owner needs one ps probe across 201 retries${unavailable ? " after lookup failure" : ""}`, t => {
  const bootId = "01234567-89ab-cdef-0123-456789abcdef", pid = process.pid + 1;
  const { home, file } = identityLock(t, { pid, bootId, startTime: Date.UTC(2026, 10, 9, 6, 31, 35), startTimeSource: "macos-ps" });
  const before = fs.readFileSync(file);
  let psCalls = 0, ownPsCalls = 0, bootCalls = 0, killCalls = 0, at = 0;
  const processIdentity = createProcessIdentity({ platform: "darwin", execFileSync(path, args) {
    if (path === "/usr/sbin/sysctl") { bootCalls++; return bootId; }
    if (args.at(-1) === String(process.pid)) { ownPsCalls++; return "Mon Nov  9 06:31:35 2026"; }
    psCalls++;
    if (unavailable) throw new Error("unreadable");
    return "Mon Nov  9 06:31:35 2026";
  } });
  const options = { processIdentity, now: () => at, kill(ownerPid, signal) { killCalls++; assert.equal(ownerPid, pid); assert.equal(signal, 0); } };
  for (let attempt = 0; attempt < 201; attempt++) {
    at = attempt * 11;
    assert.equal(receiverLockHeld(home, options), true);
    assert.throws(() => acquireHomeLock(home, "receiver", options), { code: "home_locked" });
  }
  assert.equal(psCalls, 1); assert.equal(ownPsCalls, 1); assert.equal(bootCalls, 1); assert.equal(killCalls, 402);
  assert.deepEqual(fs.readFileSync(file), before);
  for (const [time, expected] of [[5000, 2], [9999, 2], [10000, 3]]) {
    at = time;
    assert.equal(receiverLockHeld(home, options), true);
    assert.equal(psCalls, expected); assert.equal(bootCalls, 1);
  }
});

for (const name of ["receiver", "state"]) test(`${name} held cache expires so a reused pid can be reclaimed`, t => {
  const pid = process.pid + 1;
  const { home, file } = identityLock(t, { pid, bootId: "boot", startTime: 10000 }, undefined, name);
  let at = 0, startTime = 10000, reads = 0;
  const options = { now: () => at, processIdentity(ownerPid) {
    if (ownerPid === pid) reads++;
    return { bootId: "boot", startTime };
  }, kill() {} };
  assert.throws(() => acquireHomeLock(home, name, options), { code: "home_locked" });
  startTime = 20000;
  for (at = 1000; at < 5000; at += 1000) {
    if (name === "receiver") assert.equal(receiverLockHeld(home, options), true);
    assert.throws(() => acquireHomeLock(home, name, options), { code: "home_locked" });
  }
  assert.equal(reads, 1); assert.equal(fs.existsSync(file), true);
  if (name === "receiver") {
    assert.equal(receiverLockHeld(home, options), false);
    assert.equal(reads, 2); assert.equal(fs.existsSync(file), true);
  }
  const lease = acquireHomeLock(home, name, options);
  assert.equal(reads, name === "receiver" ? 3 : 2);
  assert.equal(fs.existsSync(file), false);
  lease.release();
});

test("cached held owners clear immediately after ESRCH before reading identity", t => {
  const { home, file } = identityLock(t, { bootId: "boot", startTime: 10000 });
  let signalError, reads = 0, startTime = 10000;
  const options = { now: () => 0, processIdentity() { reads++; return { bootId: "boot", startTime }; },
    kill() { if (signalError) throw Object.assign(new Error("probe"), { code: signalError }); },
  };
  assert.equal(receiverLockHeld(home, options), true);
  signalError = "ESRCH";
  assert.equal(receiverLockHeld(home, options), false);
  assert.equal(reads, 1); assert.equal(fs.existsSync(file), true);
  signalError = undefined; startTime = 20000;
  assert.equal(receiverLockHeld(home, options), false);
  assert.equal(reads, 2); assert.equal(fs.existsSync(file), true);
  acquireHomeLock(home, "receiver", options).release();
  assert.equal(fs.existsSync(file), false);
});

const refuseSignal = () => { throw Object.assign(new Error("probe"), { code: "EPERM" }); };
for (const [label, processIdentity, held] of [
  ["the same process", () => ({ bootId: "boot", startTime: 10000 }), true],
  ["an unreadable start time", () => ({ bootId: "boot" }), true],
  ["no readable identity", () => { throw new Error("unreadable"); }, true],
  ["an earlier boot without a start time", () => ({ bootId: "new-boot" }), false],
  ["a reused pid", () => ({ bootId: "boot", startTime: 20000 }), false],
]) for (const name of ["receiver", "state"]) test(`a refused signal to the ${name} lock owner decides by identity: ${label}`, t => {
  const { home, file } = identityLock(t, { bootId: "boot", startTime: 10000 }, undefined, name);
  const options = { kill: refuseSignal, processIdentity };
  if (name === "receiver") assert.equal(receiverLockHeld(home, options), held);
  if (held) assert.throws(() => acquireHomeLock(home, name, options), { code: "home_locked" });
  else acquireHomeLock(home, name, options).release();
  assert.equal(fs.existsSync(file), held);
});

test("releasing a lock that another process reclaimed succeeds and keeps the next owner", t => {
  const home = fixture(t), directory = join(home, ".state.lock");
  const lost = acquireHomeLock(home, "state");
  fs.unlinkSync(join(directory, fs.readdirSync(directory)[0])); fs.rmdirSync(directory);
  const next = acquireHomeLock(home, "state"), owners = fs.readdirSync(directory);
  lost.release();
  assert.deepEqual(fs.readdirSync(directory), owners);
  assert.throws(() => acquireHomeLock(home, "state"), { code: "home_locked" });
  next.release(); lost.release();
  assert.equal(fs.existsSync(directory), false);
});

test("a failed release other than a missing owner file is still reported", t => {
  const home = fixture(t);
  const io = { ...fs, unlinkSync(path) { if (/\.state\.lock\/\d+-[a-f0-9]+\.json$/.test(path)) throw Object.assign(new Error("disk"), { code: "EIO" }); return fs.unlinkSync(path); } };
  const lease = acquireHomeLock(home, "state", { fs: io });
  assert.throws(() => lease.release(), { code: "EIO" });
});

test("a held lock names its owner and since when; a lock without an owner file names only the time", t => {
  const { home, directory, file } = identityLock(t, { bootId: "boot", startTime: 10000 });
  const options = { kill() {}, processIdentity: () => ({ bootId: "boot", startTime: 10000 }) };
  const failure = () => { try { acquireHomeLock(home, "receiver", options); } catch (error) { return error; } };
  const since = new Date(1800000000000).toISOString(), held = errorDetail(failure());
  assert.deepEqual(held, { detail: "lock_held", lock: { pid: process.pid, role: "receiver", since } });
  const hint = errorHint("home_locked", held.detail, held);
  assert.ok(hint.includes(String(process.pid)) && hint.includes(since));
  fs.unlinkSync(file); fs.utimesSync(directory, 1800000000, 1800000000);
  options.now = () => Date.parse(since);
  assert.deepEqual(errorDetail(failure()), { detail: "lock_held", lock: { since } });
});

test("processes that may not signal each other lose no state change", { timeout: 60000 }, async t => {
  const { home } = setup(t), rounds = 40, src = new URL("../../src/", import.meta.url).href;
  const script = `import { updateHomeState } from "${src}home-state.js"; import { retryHomeLock } from "${src}thin-lock.js";
    process.kill = () => { throw Object.assign(new Error("refused"), { code: "EPERM" }); };
    for (let i = 0; i < ${rounds}; i++) await retryHomeLock(() => updateHomeState(process.argv[1], s => { s.transport.last_data_send_at = (s.transport.last_data_send_at ?? 0) + 1; }));`;
  const results = await Promise.all(Array.from({ length: 3 }, () => new Promise(resolve => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", script, home], { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = ""; child.stderr.on("data", chunk => { stderr += chunk; });
    child.on("close", code => resolve({ code, stderr }));
  })));
  assert.deepEqual(results, results.map(() => ({ code: 0, stderr: "" })));
  assert.equal(readHomeState(home).transport.last_data_send_at, 3 * rounds);
});

test("stale observations are never cached across probes", t => {
  const pid = process.pid + 1;
  const { home, file } = identityLock(t, { pid, bootId: "boot", startTime: 10000 });
  let startTime = 20000, reads = 0;
  const options = { processIdentity(ownerPid) {
    if (ownerPid === pid) reads++;
    return { bootId: "boot", startTime };
  }, kill() {} };
  assert.equal(receiverLockHeld(home, options), false);
  startTime = 10000;
  assert.equal(receiverLockHeld(home, options), true);
  assert.throws(() => acquireHomeLock(home, "receiver", options), { code: "home_locked" });
  assert.equal(reads, 2); assert.equal(fs.existsSync(file), true);
});

for (const change of ["contents", "inode", "mtime"]) test(`held cache is invalidated by owner ${change} changes`, t => {
  const { home, file } = identityLock(t, change === "mtime" ? {} : { bootId: "boot", startTime: 10000 });
  const before = fs.readFileSync(file), ino = fs.statSync(file).ino;
  let startTime = 10000, reads = 0;
  const options = { processIdentity() { reads++; return { bootId: "boot", startTime, startedAtMs: 1800000001000, startTimeSource: "macos-ps" }; }, kill() {} };
  assert.equal(receiverLockHeld(home, options), true);
  if (change === "contents") {
    startTime = 20000;
    fs.writeFileSync(file, JSON.stringify({ pid: process.pid, role: "receiver", bootId: "boot", startTime }));
  } else if (change === "inode") {
    startTime = 20000;
    atomicPrivateWrite(file, before);
    assert.notEqual(fs.statSync(file).ino, ino);
  } else fs.utimesSync(file, 1799999996, 1799999996);
  const updated = fs.readFileSync(file);
  assert.equal(receiverLockHeld(home, options), change === "contents");
  assert.equal(reads, 2); assert.deepEqual(fs.readFileSync(file), updated);
});

test("an unavailable process identity leaves only PID and role in the owner file", t => {
  const home = fixture(t), options = { role: "once", processIdentity() { throw new Error("unsupported"); } };
  const lease = acquireHomeLock(home, "receiver", options), directory = join(home, ".receiver.lock");
  const owner = JSON.parse(fs.readFileSync(join(directory, fs.readdirSync(directory)[0])));
  assert.deepEqual(owner, { pid: process.pid, role: "once" });
  lease.release();
});

test('receiver probe observes live and dead owners without creating, deleting or taking a lease', t => {
  const home = fixture(t), directory = join(home, '.receiver.lock');
  assert.equal(receiverLockHeld(home), false); assert.equal(fs.existsSync(directory), false);
  const receiver = acquireHomeLock(home, 'receiver');
  assert.equal(receiverLockHeld(home), true); receiver.release();
  const module = new URL('../../src/protected-files.js', import.meta.url).href;
  const dead = spawnSync(process.execPath, ['--input-type=module', '-e', `import { acquireHomeLock } from ${JSON.stringify(module)}; acquireHomeLock(process.argv[1], 'receiver');`, home]);
  assert.equal(dead.status, 0);
  const files = fs.readdirSync(directory);
  assert.equal(receiverLockHeld(home), false); assert.deepEqual(fs.readdirSync(directory), files);
  const live = acquireHomeLock(home, 'receiver'); live.release();
  fs.mkdirSync(directory, { mode: 0o700 });
  fs.utimesSync(directory, 1800000000, 1800000000);
  assert.equal(receiverLockHeld(home, { now: () => 1800000000000 }), true);
  fs.rmdirSync(directory);
  fs.mkdirSync(directory, { mode: 0o700 });
  assert.equal(receiverLockHeld(home, { fs: { ...fs, readdirSync() { throw Object.assign(Error('unreadable'), { code: 'EACCES' }); } } }), true);
  fs.rmdirSync(directory);
});

test('short receiver leases remain exclusive without suppressing pair waiters, and dead owners recover', t => {
  const home = fixture(t), directory = join(home, '.receiver.lock');
  const short = acquireHomeLock(home, 'receiver', { role: 'once' });
  assert.equal(receiverLockHeld(home), false);
  assert.throws(() => acquireHomeLock(home, 'receiver'), { code: 'home_locked' });
  short.release();
  const module = new URL('../../src/protected-files.js', import.meta.url).href;
  const dead = spawnSync(process.execPath, ['--input-type=module', '-e', `import { acquireHomeLock } from ${JSON.stringify(module)}; acquireHomeLock(process.argv[1], 'receiver', { role: 'once' });`, home]);
  assert.equal(dead.status, 0);
  const files = fs.readdirSync(directory);
  assert.equal(receiverLockHeld(home), false); assert.deepEqual(fs.readdirSync(directory), files);
  const receiver = acquireHomeLock(home, 'receiver');
  assert.equal(receiverLockHeld(home), true);
  const ownerPath = join(directory, fs.readdirSync(directory)[0]);
  fs.writeFileSync(ownerPath, JSON.stringify({ pid: process.pid }));
  assert.equal(receiverLockHeld(home), true);
  receiver.release();
});

test('private append keeps existing logs and refuses symlinks, hardlinks and public files', t => {
  const home = fixture(t), path = join(home, 'pair-waiter.log');
  let fd = openPrivateAppend(path); fs.writeSync(fd, 'first\n'); fs.closeSync(fd);
  fd = openPrivateAppend(path); fs.writeSync(fd, 'second\n'); fs.closeSync(fd);
  assert.equal(fs.readFileSync(path, 'utf8'), 'first\nsecond\n'); assert.equal(fs.statSync(path).mode & 0o777, 0o600);
  fs.chmodSync(path, 0o644); assert.throws(() => openPrivateAppend(path), { code: 'insecure_permissions' }); fs.chmodSync(path, 0o600);
  const other = join(home, 'other.log');
  fs.linkSync(path, other); assert.throws(() => openPrivateAppend(path), { code: 'insecure_permissions' }); fs.unlinkSync(other);
  fs.renameSync(path, other); fs.symlinkSync(other, path);
  assert.throws(() => openPrivateAppend(path), { code: 'insecure_permissions' }); assert.equal(fs.readFileSync(other, 'utf8'), 'first\nsecond\n');
});

test('private append truncates oversized logs only after checking the opened file', t => {
  const home = fixture(t), path = join(home, 'pair-waiter.log'), maxBytes = 256 * 1024;
  fs.writeFileSync(path, Buffer.alloc(maxBytes, 120), { mode: 0o600 });
  fs.closeSync(openPrivateAppend(path, { maxBytes }));
  assert.equal(fs.statSync(path).size, maxBytes);
  fs.appendFileSync(path, 'x');
  const fd = openPrivateAppend(path, { maxBytes });
  assert.equal(fs.fstatSync(fd).size, 0); fs.writeSync(fd, 'metadata\n'); fs.closeSync(fd);
  assert.equal(fs.readFileSync(path, 'utf8'), 'metadata\n');
  assert.equal(fs.statSync(path).mode & 0o777, 0o600);
  const other = join(home, 'other.log');
  fs.renameSync(path, other); fs.symlinkSync(other, path);
  assert.throws(() => openPrivateAppend(path, { maxBytes: 0 }), { code: 'insecure_permissions' });
  assert.equal(fs.readFileSync(other, 'utf8'), 'metadata\n');
  fs.unlinkSync(path); fs.linkSync(other, path);
  assert.throws(() => openPrivateAppend(path, { maxBytes: 0 }), { code: 'insecure_permissions' });
  assert.equal(fs.readFileSync(other, 'utf8'), 'metadata\n');
  fs.unlinkSync(path); fs.renameSync(other, path); fs.chmodSync(path, 0o644);
  assert.throws(() => openPrivateAppend(path, { maxBytes: 0 }), { code: 'insecure_permissions' });
  assert.equal(fs.readFileSync(path, 'utf8'), 'metadata\n');
});

test("only held migration metadata can transition while ciphertext stays immutable", t => {
  const home = fixture(t); createHomeState(home, identity);
  const entry = { msg_id: messageId(1), seq: 1, from: "m_dev_1", kind: "data", body: "encrypted fixture", legacy_state: "new" };
  const held = createCipherFiles(home, "held"), outbox = createCipherFiles(home, "outbox");
  held.put(entry); outbox.put(entry);
  assert.throws(() => held.update(entry.msg_id, { legacy_state: "new" }), { code: "invalid_input" });
  assert.throws(() => outbox.update(entry.msg_id, { legacy_state: "held" }), { code: "invalid_input" });
  assert.throws(() => held.update(entry.msg_id, { body: "different", legacy_state: "held" }), { code: "invalid_input" });
  held.update(entry.msg_id, { legacy_state: "held" });
  assert.deepEqual(held.list(), [{ ...entry, legacy_state: "held" }]);
});

test("sealed ciphertext retries stay exact, and explicit forget retains a revocation tombstone and legacy bytes", (t) => {
  const home = fixture(t);
  createHomeState(home, identity);
  updateHomeState(home, s => { s.members.m_dev_1 = { member_id: "m_dev_1", role: "device", state: "revoked", public_key: keys.dev1.pk }; });
  const outbox = createCipherFiles(home, "outbox"), held = createCipherFiles(home, "held");
  const entry = { msg_id: messageId(1), from: "m_dev_1", to: ["m_dev_1"], kind: "control", lane: "control", body: ' {"ciphertext":"fixture"} ', state: "pending", attempts: 0 };
  outbox.put(entry); held.put({ ...entry, seq: 1 });
  outbox.update(entry.msg_id, { attempts: 2, next_attempt_at: 12345 });
  assert.ok(outbox.list()[0].body === entry.body);
  assert.throws(() => outbox.update(entry.msg_id, { body: "different" }), { code: "invalid_input" });
  const inbox = createInbox(home);
  inbox.append({ seq: 1, from: "m_dev_1", kind: "data", type: "sync", received_at: "2026-11-05T00:00:00Z", inner: { type: "sync" } });
  fs.writeFileSync(join(home, "agent.db"), "legacy", { mode: 0o400 });
  assert.equal(forgetThinMember(home, "m_dev_1").inbox, 1);
  assert.equal(inbox.read().length, 1);
  forgetThinMember(home, "m_dev_1", { yes: true });
  assert.equal(inbox.read().length + outbox.list().length + held.list().length, 0);
  assert.equal(readHomeState(home).members.m_dev_1.state, "revoked");
  assert.equal(fs.readFileSync(join(home, "agent.db"), "utf8"), "legacy");
  assert.equal(fs.statSync(join(home, "agent.db")).mode & 0o777, 0o400);
});

test("forget retries finish ciphertext deletion syncs with empty or unrelated queues", t => {
  for (const area of ["held", "outbox"]) for (const remaining of [false, true]) {
    const home = fixture(t); createHomeState(home, identity);
    updateHomeState(home, s => { s.members.m_dev_1 = { member_id: "m_dev_1", role: "device", state: "revoked", public_key: keys.dev1.pk }; });
    const queue = createCipherFiles(home, area), dir = join(home, area), path = join(dir, `${messageId(1)}.json`);
    queue.put({ msg_id: messageId(1), seq: 1, from: "m_dev_1", kind: "control", body: "sealed" });
    if (remaining) queue.put({ msg_id: messageId(2), seq: 2, from: "m_dev_2", kind: "control", body: "unrelated" });
    const failing = () => ({ yes: true, fs: diskFailure("fsyncSync", 1, new RegExp(`/${area}$`)) });
    assert.throws(() => forgetThinMember(home, "m_dev_1", failing()), { code: "ENOSPC" });
    assert.equal(fs.existsSync(path), false);
    const retained = queue.list();
    assert.throws(() => forgetThinMember(home, "m_dev_1", failing()), { code: "ENOSPC" });
    const retry = syncTrace();
    assert.deepEqual(forgetThinMember(home, "m_dev_1", { yes: true, ...retry }), { inbox: 0, held: 0, outbox: 0 });
    assert.ok(retry.synced.includes(dir));
    assert.deepEqual(queue.list(), retained);
    assert.equal(readHomeState(home).members.m_dev_1.state, "revoked");
  }
});

test("ciphertext writes and retry metadata are crash-safe under disk failure and strict paths", (t) => {
  const home = fixture(t), queue = createCipherFiles(home, "outbox");
  const entry = { msg_id: messageId(1), to: ["m_dev_1"], kind: "control", body: "sealed", state: "pending", attempts: 0 };
  queue.put(entry);
  for (const op of ["writeSync", "fsyncSync", "renameSync"]) {
    const failing = createCipherFiles(home, "outbox", { fs: diskFailure(op, 1, /\.01a1ab94-.*\.tmp$/) });
    assert.throws(() => failing.update(entry.msg_id, { attempts: 1 }), { code: "ENOSPC" });
    assert.equal(queue.list()[0].attempts, 0);
  }
  fs.chmodSync(join(home, "outbox", `${entry.msg_id}.json`), 0o644);
  assert.throws(() => queue.list(), { code: "insecure_permissions" });
  fs.chmodSync(join(home, "outbox", `${entry.msg_id}.json`), 0o600);
  assert.equal(queue.put(entry), false);
  assert.throws(() => queue.put({ ...entry, body: "changed" }), { code: "invalid_state" });
});

test("ciphertext retries after rename require file then parent sync before success", (t) => {
  for (const area of ["held", "outbox"]) {
    const home = fixture(t), dir = join(home, area), entry = { msg_id: messageId(1), seq: 1, kind: "data", body: "sealed" };
    const path = join(dir, `${entry.msg_id}.json`);
    const interrupted = syncTrace(name => {
      if (name === dir && fs.existsSync(path)) throw Object.assign(new Error("fixture disk failure"), { code: "ENOSPC" });
    });
    assert.throws(() => createCipherFiles(home, area, interrupted).put(entry), { code: "ENOSPC" });
    const original = fs.readFileSync(path);
    for (const target of [path, dir]) {
      const failing = syncTrace((name, synced) => {
        if (name === target && (target === path || synced.includes(path))) throw Object.assign(new Error("fixture disk failure"), { code: "ENOSPC" });
      });
      assert.throws(() => createCipherFiles(home, area, failing).put(entry), { code: "ENOSPC" });
      assert.ok(fs.readFileSync(path).equals(original));
    }
    const trace = syncTrace();
    assert.equal(createCipherFiles(home, area, trace).put(entry), false);
    const at = trace.synced.indexOf(path);
    assert.ok(at >= 0); assert.equal(trace.synced[at + 1], dir);
    assert.ok(fs.readFileSync(path).equals(original));
  }
});

test("directory creation and deletion retries sync their parents even when already applied", (t) => {
  const home = fixture(t), dir = join(home, "held"), path = join(dir, "fixture.json");
  assert.throws(() => privateDirectory(dir, { fs: diskFailure("fsyncSync", 1, /thin-home-[^/]+$/) }), { code: "ENOSPC" });
  const creation = syncTrace();
  privateDirectory(dir, creation);
  assert.deepEqual(creation.synced, [dir, home]);
  atomicPrivateWrite(path, "{}");
  assert.throws(() => removePrivateFile(path, { fs: diskFailure("fsyncSync", 1, /\/held$/) }), { code: "ENOSPC" });
  const deletion = syncTrace();
  assert.equal(removePrivateFile(path, deletion), false);
  assert.deepEqual(deletion.synced, [dir]);
});

test("receiver acquisition syncs its home and release retries finish failed directory sync", (t) => {
  const home = fixture(t), acquisition = syncTrace();
  const lease = acquireHomeLock(home, "receiver", acquisition);
  const owner = acquisition.synced.find(path => path.endsWith(".tmp"));
  assert.ok(owner); assert.ok(acquisition.synced.indexOf(home) > acquisition.synced.indexOf(owner));
  lease.release();
  let fail = false;
  const trace = syncTrace(name => {
    if (fail && name === home) { fail = false; throw Object.assign(new Error("fixture disk failure"), { code: "ENOSPC" }); }
  });
  const retry = acquireHomeLock(home, "receiver", trace);
  trace.synced.length = 0; fail = true;
  assert.throws(() => retry.release(), { code: "ENOSPC" });
  retry.release();
  assert.deepEqual(trace.synced, [home]);
});

test("new file primitives have no transitive SQLite or old store import", () => {
  const seen = new Set();
  function visit(url) {
    if (seen.has(url.href)) return;
    seen.add(url.href);
    const source = fs.readFileSync(url, "utf8");
    assert.ok(!/node:sqlite|["']\.\/[^"']*store\.js["']/.test(source), "file primitive imported SQLite/store");
    for (const m of source.matchAll(/(?:from\s*|import\s*)["'](\.\.?\/[^"']+)["']/g)) visit(new URL(m[1], url));
  }
  for (const name of ["protected-files", "home-state", "inbox", "thin-pairing"]) visit(new URL(`../../src/${name}.js`, import.meta.url));
});

test("a restrictive umask still creates 0700 directories and 0600 thin files", (t) => {
  const home = fixture(t), mask = process.umask(0o777);
  try {
    createHomeState(home, identity);
    createCipherFiles(home, "outbox").put({ msg_id: messageId(1), to: ["m_dev_1"], kind: "control", body: "sealed" });
    createInbox(home).append({ seq: 1, from: "m_dev_1", kind: "data", type: "sync", received_at: "2026-11-05T00:00:00Z", inner: { type: "sync" } });
    for (const file of ["state.json", `outbox/${messageId(1)}.json`, "inbox/2026-11-05.jsonl"]) assert.equal(fs.statSync(join(home, file)).mode & 0o777, 0o600);
    for (const dir of ["inbox", "outbox"]) assert.equal(fs.statSync(join(home, dir)).mode & 0o777, 0o700);
  } finally { process.umask(mask); }
});

test("a lock directory fsync failure cleans its own owner and permits retry", (t) => {
  const home = fixture(t);
  assert.throws(() => acquireHomeLock(home, "state", { fs: diskFailure("fsyncSync", 1, /\.state\.lock$/) }), { code: "ENOSPC" });
  acquireHomeLock(home, "state").release();
});

for (const released of [true, false]) test(`a zero-link lock owner ${released ? "released during lstat permits acquisition" : "still held produces home_locked"}`, t => {
  const home = fixture(t), owner = acquireHomeLock(home, "state"), directory = join(home, ".state.lock");
  const path = join(directory, fs.readdirSync(directory)[0]);
  let raced = false;
  const io = { ...fs, lstatSync(name, ...args) {
    const st = fs.lstatSync(name, ...args);
    if (name === path && !raced) {
      raced = true;
      if (released) owner.release();
      st.nlink = 0;
    }
    return st;
  } };
  if (released) acquireHomeLock(home, "state", { fs: io }).release();
  else {
    assert.throws(() => acquireHomeLock(home, "state", { fs: io }), { code: "home_locked" });
    owner.release();
  }
  assert.equal(raced, true);
});

test('a lock owner disappearing between open and fstat retries without accepting unsafe files', t => {
  const home = fixture(t), owner = acquireHomeLock(home, 'state');
  const directory = join(home,'.state.lock'), path = join(directory,fs.readdirSync(directory)[0]);
  let watched, raced = false;
  const io = { ...fs,
    openSync(name,...args) { const fd = fs.openSync(name,...args); if (name === path) watched = fd; return fd; },
    fstatSync(fd) { if (fd === watched && !raced) { raced = true; owner.release(); } return fs.fstatSync(fd); },
  };
  const next = acquireHomeLock(home,'state',{ fs:io });
  assert.equal(raced,true); next.release();
  const stable = acquireHomeLock(home,'state'), unsafePath = join(directory,fs.readdirSync(directory)[0]);
  fs.chmodSync(unsafePath,0o644);
  assert.throws(() => acquireHomeLock(home,'state'),{ code:'insecure_permissions' });
  fs.chmodSync(unsafePath,0o600); stable.release();
});

test('a concurrent atomic state replacement is read coherently without bypassing protected paths', t => {
  const home = fixture(t); createHomeState(home,identity);
  const path = join(home,'state.json'); let replaced = false;
  const io = { ...fs, openSync(name,...args) {
    if (name === path && !replaced) { replaced = true; updateHomeState(home,s => { s.transport.cursor = 7; }); }
    return fs.openSync(name,...args);
  } };
  assert.equal(readHomeState(home,{fs:io}).transport.cursor,7);
  assert.equal(replaced,true);
});

test("forget refuses a confirmed phone and says it must leave the hub first", (t) => {
  const home = fixture(t);
  createHomeState(home, identity);
  updateHomeState(home, s => { s.members.m_dev_1 = { member_id: "m_dev_1", role: "device", state: "confirmed", public_key: keys.dev1.pk }; });
  assert.throws(() => forgetThinMember(home, "m_dev_1", { yes: true }), { code: "invalid_transition", message: /must have left the hub.*revoke <member_id>/ });
  assert.equal(readHomeState(home).members.m_dev_1.state, "confirmed");
});

test("ciphertext scans are read-only and tolerate a receipt removed during a scan", t => {
  const home = fixture(t), trace = syncTrace();
  assert.deepEqual(cipherEntries(home, "outbox", trace), []);
  assert.equal(fs.existsSync(join(home, "outbox")), false);
  const entry = { msg_id: messageId(1), kind: "control", body: "sealed" };
  createCipherFiles(home, "outbox").put(entry);
  assert.deepEqual(cipherEntries(home, "outbox", trace), [entry]);
  assert.deepEqual(trace.synced, []);
  const path = join(home, "outbox", `${entry.msg_id}.json`);
  const io = { ...fs, readdirSync(...args) { const names = fs.readdirSync(...args); fs.unlinkSync(path); return names; } };
  assert.deepEqual(cipherEntries(home, "outbox", { fs: io }), []);
  createCipherFiles(home, "outbox").put(entry);
  const opening = { ...fs, openSync(name, ...args) { if (name === path) fs.unlinkSync(path); return fs.openSync(name, ...args); } };
  assert.deepEqual(cipherEntries(home, "outbox", { fs: opening }), []);
});

test("a stored phone report that this version does not know is dropped, and the agent starts", t => {
  const { home } = setup(t), path = join(home, "state.json"), phone = keys.dev1.member_id;
  const valid = { schema: 1, blocks: ["value", "text"], chart_styles: ["line"], links: true, answers: true };
  const load = fields => {
    const state = JSON.parse(fs.readFileSync(path, "utf8"));
    const { cards, card_live, card_pages, card_limits, home_stacks, target_ids, agent_name_shown, agent_name_sent, ...rest } = state.members[phone];
    state.members[phone] = { ...rest, actions: ["card"], actions_seq: 1, ...fields };
    fs.writeFileSync(path, JSON.stringify(state));
    return readHomeState(home).members[phone];
  };
  const prototype = load({ cards: { ...valid, blocks: ["value", "image"], events: true, video: ["webrtc"] }, card_live: { state: "on" } });
  assert.equal(prototype.cards, undefined);
  assert.deepEqual([prototype.state, prototype.actions, prototype.card_live], ["confirmed", ["card"], { state: "on" }]);
  assert.equal(load({ actions_msg_id: messageId(1) }).actions_msg_id, messageId(1));
  assert.equal(load({ actions_msg_id: "invalid" }).actions_msg_id, undefined);
  const damaged = load({ cards: valid, card_live: "on", card_pages: { max: 6, style: "dots" }, card_limits: { card_bytes: "invalid" } });
  assert.deepEqual([damaged.cards, damaged.card_live, damaged.card_pages, damaged.card_limits], [valid, undefined, undefined, undefined]);
  assert.equal(load({ actions: ["home"], cards: valid }).cards, undefined);
  const stacks = { max_widgets: 8, max_stacks: 6, intervals: [0, 10], orders: ["in_turn", "smart"], show: true };
  assert.deepEqual(load({ actions: ["home"], home_stacks: stacks }).home_stacks, stacks);
  assert.equal(load({ actions: ["home"], home_stacks: { ...stacks, show: "yes" } }).home_stacks, undefined);
  assert.equal(load({ actions: ["card"], home_stacks: stacks }).home_stacks, undefined);
  const action_targets = { reminder: { default: "Errands", allowed: ["Errands"] } }, ids = [{ id: "a".repeat(32), name: "Errands" }];
  const sent = { rev: 5, tries: 1, next_at: 10 };
  const named = load({ action_targets, target_ids: { reminder: ids }, agent_name_shown: 5, agent_name_sent: sent });
  assert.deepEqual([named.target_ids, named.agent_name_shown, named.agent_name_sent], [{ reminder: ids }, 5, sent]);
  const later = load({ action_targets, target_ids: { reminder: "a" }, agent_name_shown: "5", agent_name_sent: { rev: 5 } });
  assert.deepEqual([later.action_targets, later.target_ids, later.agent_name_shown, later.agent_name_sent], [action_targets, undefined, undefined, undefined]);
  updateHomeState(home, s => { s.transport.cursor = 1; });
  assert.equal(readHomeState(home).transport.cursor, 1);
  assert.throws(() => load({ actions: "card", cards: valid }), { code: "corrupt_state" });
});
