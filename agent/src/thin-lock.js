import { setTimeout as delay } from "node:timers/promises";
import { abortableSleep } from "./transport-time.js";

export async function retryReceiverLock(operation, { signal, sleep, deadline = Infinity, now = () => new Date() } = {}) {
  for (let attempt = 0;; attempt++) {
    signal?.throwIfAborted();
    try { return operation(); }
    catch (error) {
      if (error.code !== "home_locked" || attempt >= 200 || now().getTime() >= deadline) throw error;
      await abortableSleep(Math.min(100, deadline - now().getTime()), sleep, signal);
    }
  }
}

export async function retryHomeLock(operation, { receiver = false, sleep = delay, monotonic = () => performance.now() } = {}) {
  let started = monotonic(), remainder = false, attempts = 0;
  const deadline = started + 30000;
  let until = deadline;
  for (;;) {
    try { return operation(); }
    catch (error) {
      if (error.code !== "home_locked") throw error;
      const next = receiver && !!error.lock && !error.lock.pid;
      if (next !== remainder) {
        remainder = next;
        attempts = 0;
        until = remainder ? Math.min(deadline, started + 12000) : deadline;
      }
      const remaining = until - monotonic();
      if (remaining <= 0 || (!remainder && attempts >= 200)) throw error;
      await sleep(Math.min(5 + attempts++ % 13, remaining));
      started = monotonic();
      if (started >= until) throw error;
    }
  }
}

export function retryHomeLockSync(operation) {
  const wait = new Int32Array(new SharedArrayBuffer(4));
  for (let n = 0;; n++) {
    try { return operation(); }
    catch (error) {
      if (error.code !== "home_locked" || n >= 200) throw error;
      Atomics.wait(wait, 0, 0, 5 + n % 13);
    }
  }
}
