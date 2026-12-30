import nodeFs from "node:fs";
import { uptime as nodeUptime } from "node:os";
import { basename, dirname, join } from "node:path";
import { randomBytes } from "node:crypto";
import { LocalStateError } from "./config.js";
import { processIdentity as nodeProcessIdentity } from "./process-identity.js";

const unsafe = () => new LocalStateError("insecure_permissions", "thin home requires private regular files and directories");
export function privateStat(path, { fs = nodeFs, directory = false, optional = false } = {}) {
  let st;
  try { st = fs.lstatSync(path); }
  catch (e) { if (optional && e.code === "ENOENT") return null; throw e; }
  if (!directory && st.isFile() && st.nlink === 0) {
    if (optional) return null;
    throw Object.assign(new Error("private file no longer exists"), { code: "ENOENT", unlinked: true });
  }
  if (st.isSymbolicLink() || (directory ? !st.isDirectory() : !st.isFile() || st.nlink !== 1)
    || (directory ? (st.mode & 0o7777) !== 0o700 : ![0o400, 0o600].includes(st.mode & 0o7777))
    || (process.getuid && st.uid !== process.getuid())) throw unsafe();
  return st;
}

export function syncDirectory(path, { fs = nodeFs } = {}) {
  const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

export function privateDirectory(path, { fs = nodeFs } = {}) {
  privateStat(dirname(path), { fs, directory: true });
  if (!privateStat(path, { fs, directory: true, optional: true })) {
    fs.mkdirSync(path, { mode: 0o700 });
    fs.chmodSync(path, 0o700);
  }
  privateStat(path, { fs, directory: true });
  syncDirectory(path, { fs });
  syncDirectory(dirname(path), { fs });
  return path;
}

function readPrivateSnapshot(path, { fs = nodeFs, optional = false } = {}) {
  for (let attempt = 0; attempt < 3; attempt++) {
    privateStat(dirname(path), { fs, directory: true });
    let st;
    try { st = privateStat(path, { fs }); }
    catch (error) {
      // lstat can return the inode an atomic rename just replaced; the name still resolves, so it is not absent.
      if (error.unlinked) continue;
      if (optional && error.code === "ENOENT") return null;
      throw error;
    }
    const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      const opened = fs.fstatSync(fd);
      if (st.ino !== opened.ino || st.dev !== opened.dev || opened.nlink === 0) {
        privateStat(path, { fs, optional: true });
        continue;
      }
      if (!opened.isFile() || opened.nlink !== 1 || ![0o400, 0o600].includes(opened.mode & 0o7777)
        || (process.getuid && opened.uid !== process.getuid())) throw unsafe();
      return { bytes: fs.readFileSync(fd), stat: opened };
    } finally { fs.closeSync(fd); }
  }
  throw new LocalStateError("home_locked", "thin file changed during read");
}

export function readPrivateFile(path, options = {}) {
  return readPrivateSnapshot(path, options)?.bytes ?? null;
}

export function syncPrivateFile(path, { fs = nodeFs } = {}) {
  privateStat(dirname(path), { fs, directory: true });
  const st = privateStat(path, { fs });
  const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const opened = fs.fstatSync(fd);
    if (st.ino !== opened.ino || st.dev !== opened.dev || opened.nlink !== 1) throw unsafe();
    fs.fsyncSync(fd);
    syncDirectory(dirname(path), { fs });
  } finally { fs.closeSync(fd); }
}

export function parsePrivateJson(bytes) {
  try {
    const doc = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    if (!doc || typeof doc !== "object" || Array.isArray(doc)) throw new Error();
    return doc;
  } catch { throw new LocalStateError("corrupt_state", "invalid thin file state"); }
}

export function writeAll(fd, bytes, { fs = nodeFs } = {}) {
  const data = Buffer.from(bytes);
  for (let offset = 0; offset < data.length;) {
    const written = fs.writeSync(fd, data, offset, data.length - offset);
    if (!(written > 0)) throw new LocalStateError("invalid_state", "thin file write made no progress");
    offset += written;
  }
}

export function atomicPrivateWrite(path, bytes, { fs = nodeFs } = {}) {
  privateStat(dirname(path), { fs, directory: true });
  privateStat(path, { fs, optional: true });
  const tmp = join(dirname(path), `.${basename(path)}.${process.pid}.${randomBytes(12).toString("hex")}.tmp`);
  let fd;
  try {
    fd = fs.openSync(tmp, "wx", 0o600);
    fs.fchmodSync(fd, 0o600);
    writeAll(fd, bytes, { fs }); fs.fsyncSync(fd); fs.closeSync(fd); fd = undefined;
    privateStat(path, { fs, optional: true });
    fs.renameSync(tmp, path);
    syncDirectory(dirname(path), { fs });
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    try { fs.unlinkSync(tmp); } catch (e) { if (e.code !== "ENOENT") throw e; }
  }
}

export function removePrivateFile(path, { fs = nodeFs } = {}) {
  privateStat(dirname(path), { fs, directory: true });
  const exists = !!privateStat(path, { fs, optional: true });
  if (exists) fs.unlinkSync(path);
  syncDirectory(dirname(path), { fs });
  return exists;
}

export function openPrivateAppend(path, { fs = nodeFs, maxBytes = Infinity } = {}) {
  privateStat(dirname(path), { fs, directory: true });
  const prior = privateStat(path, { fs, optional: true });
  const fd = fs.openSync(path, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND | fs.constants.O_NOFOLLOW, 0o600);
  try {
    if (!prior) fs.fchmodSync(fd, 0o600);
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.nlink !== 1 || (opened.mode & 0o7777) !== 0o600
      || (process.getuid && opened.uid !== process.getuid())
      || (prior && (prior.ino !== opened.ino || prior.dev !== opened.dev))) throw unsafe();
    if (opened.size > maxBytes) fs.ftruncateSync(fd, 0);
    return fd;
  } catch (error) { fs.closeSync(fd); throw error; }
}

function heldLock(message, { pid, role, mtimeMs }) {
  return new LocalStateError("home_locked", message, { detail: "lock_held", lock: { pid, role, since: new Date(mtimeMs).toISOString() } });
}

const temporaryOwner = /^\.([1-9]\d{0,9})-[a-f0-9]{24}\.json\.\1\.[a-f0-9]{24}\.tmp$/;
const finishedOwner = /^[1-9]\d*-[a-f0-9]{24}\.json$/;

function recognizedOwner(name) {
  return finishedOwner.test(name) || Number(temporaryOwner.exec(name)?.[1]) <= 0x7fffffff;
}

function readOwner(file, fs) {
  const snapshot = readPrivateSnapshot(file, { fs });
  const old = parsePrivateJson(snapshot.bytes);
  if (!Number.isSafeInteger(old.pid) || old.pid <= 0) throw heldLock("invalid home lock owner", { mtimeMs: snapshot.stat.mtimeMs });
  return { ...old, file, mtimeMs: snapshot.stat.mtimeMs,
    snapshotKey: JSON.stringify([file, snapshot.stat.dev, snapshot.stat.ino, snapshot.stat.mtimeMs, snapshot.stat.ctimeMs, snapshot.bytes.toString("base64")]),
  };
}

function lockOwner(path, options) {
  const { fs, now, uptime, probe } = options;
  const directory = privateStat(path, { fs, directory: true, optional: probe });
  if (!directory) return {};
  const files = fs.readdirSync(path);
  const cutoff = Number(now()) - 10000;
  const recovery = heldLock("home lock needs operator recovery", directory);
  if (!files.every(recognizedOwner) || (!files.length && !(directory.mtimeMs < cutoff))) throw recovery;
  // Report a live owner before considering the grace period of a competing writer.
  if (files.length > 1) files.sort((a, b) => Number(finishedOwner.test(b)) - Number(finishedOwner.test(a)));
  const targets = files.map(name => join(path, name));
  for (const file of targets) {
    const temporary = temporaryOwner.exec(basename(file));
    if (!temporary) {
      let owner;
      try { owner = readOwner(file, fs); }
      catch (error) {
        if (files.length > 1 && ["corrupt_state", "insecure_permissions"].includes(error.code)) throw recovery;
        throw error;
      }
      if (!(probe && owner.role === "once") && !staleOwner(owner, options)) return owner;
      continue;
    }
    const pid = Number(temporary[1]);
    let snapshot;
    try { snapshot = readPrivateSnapshot(file, { fs }); }
    catch (error) {
      if (["insecure_permissions", "EACCES", "EPERM"].includes(error.code)) throw recovery;
      throw error;
    }
    const mtimeMs = snapshot.stat.mtimeMs;
    const latest = Math.max(directory.mtimeMs, mtimeMs);
    if (!(latest < cutoff)) throw recovery;
    // A worker sharing our PID still has to rename this unique temp; unlink wins or the rename wins.
    if (pid === process.pid) continue;
    let recorded;
    try { recorded = JSON.parse(snapshot.bytes); } catch {}
    if (recorded !== undefined && recorded?.pid !== pid) throw recovery;
    const { bootId, startTime, startTimeSource } = recorded ?? {};
    if (staleOwner({ pid, file, mtimeMs, bootId, startTime, startTimeSource }, options)) continue;
    if (recorded !== undefined || !(latest < cutoff - uptime() * 1000)) throw recovery;
  }
  return { targets };
}

function lockIdentity(pid, processIdentity) {
  let identity;
  try { identity = processIdentity(pid); } catch {}
  const time = value => Number.isFinite(value) && value >= 0 ? value : undefined;
  return {
    bootId: typeof identity?.bootId === "string" && identity.bootId.length ? identity.bootId : undefined,
    startTime: time(identity?.startTime), startedAtMs: time(identity?.startedAtMs),
    startTimeSource: ["linux-proc", "macos-ps"].includes(identity?.startTimeSource) ? identity.startTimeSource : undefined,
  };
}

// Cache only held decisions: PID reuse may delay recovery, never evict a live owner.
const heldOwners = new WeakMap();

function staleOwner(owner, { processIdentity, kill, now }) {
  let held = heldOwners.get(processIdentity);
  const path = dirname(owner.file);
  try { kill(owner.pid, 0); }
  catch (error) {
    // A sandbox can refuse signals between live processes of one user, so EPERM proves nothing.
    if (error.code === "ESRCH") { held?.delete(path); return true; }
  }
  const cached = held?.get(path), at = Number(now());
  if (cached && cached.snapshotKey === owner.snapshotKey && at >= cached.checkedAt && at - cached.checkedAt < 5000) return false;
  const current = lockIdentity(owner.pid, processIdentity);
  if (!owner.snapshotKey && owner.startTimeSource && owner.startTimeSource !== current.startTimeSource) return false;
  if (typeof owner.bootId === "string" && owner.bootId.length && current.bootId && owner.bootId !== current.bootId) return true;
  const comparable = Number.isFinite(owner.startTime) && owner.startTime >= 0 && current.startTime !== undefined
    && (!owner.startTimeSource || !current.startTimeSource || owner.startTimeSource === current.startTimeSource);
  if (comparable) {
    const tolerance = (current.startTimeSource ?? owner.startTimeSource) === "macos-ps" ? 1000 : 0;
    if (Math.abs(owner.startTime - current.startTime) > tolerance) return true;
  }
  const matching = comparable && owner.bootId === current.bootId && !!current.bootId;
  const sourceConflict = owner.startTimeSource && current.startTimeSource && owner.startTimeSource !== current.startTimeSource;
  if (!matching && !sourceConflict && current.startTimeSource === "macos-ps"
    && current.startedAtMs !== undefined && current.startedAtMs > owner.mtimeMs + 2000) return true;
  if (!owner.snapshotKey) return false;
  if (!held) heldOwners.set(processIdentity, held = new Map());
  held.set(path, { snapshotKey: owner.snapshotKey, checkedAt: at });
  return false;
}

export function receiverLockHeld(home, { fs = nodeFs, processIdentity = nodeProcessIdentity, kill = process.kill, now = Date.now, uptime = nodeUptime } = {}) {
  const options = { fs, processIdentity, kill, now, uptime, probe: true };
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      if (!privateStat(home, { fs, directory: true, optional: true })) return false;
      return !!lockOwner(join(home, ".receiver.lock"), options).pid;
    } catch (error) {
      if (error.code !== "ENOENT") return true;
    }
  }
  return true;
}

export function acquireHomeLock(home, name, { fs = nodeFs, role = name, processIdentity = nodeProcessIdentity, kill = process.kill, now = Date.now, uptime = nodeUptime } = {}) {
  if (!["state", "receiver"].includes(name)) throw new LocalStateError("invalid_input", "unknown home lock");
  privateStat(home, { fs, directory: true });
  const path = join(home, `.${name}.lock`);
  const owner = `${process.pid}-${randomBytes(12).toString("hex")}.json`;
  const { bootId, startTime, startTimeSource } = lockIdentity(process.pid, processIdentity);
  const file = join(path, owner), options = { fs, processIdentity, kill, now, uptime };
  function removeLock(targets, releasing = false) {
    try {
      for (const target of targets) fs.unlinkSync(target);
      fs.rmdirSync(path);
    } catch (error) {
      if (error.code === "ENOENT") return;
      if (error.code !== "ENOTEMPTY") throw error;
      if (releasing) {
        let remaining;
        try { remaining = fs.readdirSync(path); }
        catch (race) { if (race.code === "ENOENT") return; throw race; }
        if (!remaining.every(recognizedOwner)) throw error;
      }
    }
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    try { fs.mkdirSync(path, { mode: 0o700 }); }
    catch (e) {
      if (e.code !== "EEXIST") throw e;
      let old;
      try { old = lockOwner(path, options); }
      catch (race) { if (race.code === "ENOENT") continue; throw race; }
      if (old.pid) throw heldLock("home lock is held", old);
      removeLock(old.targets);
      continue;
    }
    let directory;
    try {
      fs.chmodSync(path, 0o700);
      directory = privateStat(path, { fs, directory: true });
      atomicPrivateWrite(file, JSON.stringify({ pid: process.pid, role, bootId, startTime, startTimeSource }), { fs });
      const files = fs.readdirSync(path);
      if (files.length !== 1 || files[0] !== owner) {
        removeLock([file]);
        continue;
      }
      syncDirectory(home, { fs });
    } catch (error) {
      // On macOS an exclusive open racing rmdir can return EINVAL instead of ENOENT.
      if (directory && error.code === "EINVAL" && error.syscall === "open") {
        const current = privateStat(path, { fs, directory: true, optional: true });
        if (!current || current.dev !== directory.dev || current.ino !== directory.ino) {
          removeLock([file]);
          continue;
        }
      }
      if (error.code === "ENOENT") { removeLock([file]); continue; }
      try { removePrivateFile(file, { fs }); fs.rmdirSync(path); } catch {}
      throw error;
    }
    let released = false;
    return { release() {
      if (!released) {
        // Without our owner file the directory can already belong to the next owner.
        if (privateStat(file, { fs, optional: true })) removeLock([file], true);
        released = true;
      }
      syncDirectory(home, { fs });
    } };
  }
  throw new LocalStateError("home_locked", "home lock is held");
}

export function withHomeLock(home, fn, options = {}) {
  const lock = acquireHomeLock(home, "state", options);
  try {
    const result = fn();
    if (result && typeof result.then === "function") throw new LocalStateError("tx_async", "home mutation must be synchronous");
    return result;
  } finally { lock.release(); }
}
