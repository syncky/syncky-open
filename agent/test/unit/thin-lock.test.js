import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { acquireHomeLock } from "../../src/protected-files.js";
import { retryHomeLock } from "../../src/thin-lock.js";
import { fixture } from "../support/thin-home.js";

test("only the receiver waits out a young remainder and still gives up promptly on a live owner", async t => {
  const home = fixture(t), dir = join(home, ".state.lock");
  fs.mkdirSync(dir, { mode: 0o700 });
  fs.utimesSync(dir, 1800000000, 1800000000);
  let waited = 0;
  const sleep = async ms => { waited += ms; }, monotonic = () => waited;
  const acquire = () => acquireHomeLock(home, "state", { now: () => 1800000000000 + waited, processIdentity: () => ({}) });
  await assert.rejects(retryHomeLock(acquire, { sleep, monotonic }), { code: "home_locked" });
  const short = waited;
  waited = 0;
  const lease = await retryHomeLock(acquire, { receiver: true, sleep, monotonic });
  assert.ok(waited > 10000 && waited < 12000);
  const late = join(dir, `.${process.pid}-${"a".repeat(24)}.json.${process.pid}.${"b".repeat(24)}.tmp`);
  fs.writeFileSync(late, "", { mode: 0o600 });
  for (const path of [dir, late]) fs.utimesSync(path, 1800000000, 1800000000);
  waited = 0;
  await assert.rejects(retryHomeLock(acquire, { receiver: true, sleep, monotonic }), { code: "home_locked" });
  assert.equal(waited, short);
  fs.unlinkSync(late);
  lease.release();
});

function receiverWait(probe) {
  let elapsed = 0;
  return retryHomeLock(() => {
    const lock = probe(elapsed, ms => { elapsed += ms; });
    if (lock) throw Object.assign(new Error(), { code: "home_locked", lock });
    return elapsed;
  }, { receiver: true, monotonic: () => elapsed, sleep: async ms => { elapsed += ms; } });
}

test("a receiver can outwait a fresh remainder after a long live owner and vice versa", async () => {
  await receiverWait(ms => ms < 2150 ? { pid: 1 } : ms < 12160 ? {} : null);
  await receiverWait(ms => ms < 10000 ? {} : ms < 11000 ? { pid: 1 } : null);
});

test("slow probes count toward the remainder timeout and alternating owners cannot extend the overall wait", async () => {
  for (const [limit, alternating] of [[12000, false], [30000, true]]) {
    let elapsed;
    await assert.rejects(receiverWait((ms, advance) => {
      elapsed = ms + 1000;
      advance(1000);
      if (ms >= limit) return null;
      return alternating && Math.floor(ms / 1000) % 2 ? { pid: 1 } : {};
    }), { code: "home_locked" });
    assert.ok(elapsed >= limit && elapsed < limit + 1000);
  }
});
