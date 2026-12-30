import { setTimeout as delay } from "node:timers/promises";
import { parseTimestamp } from "./encoding.js";

export const JOIN_GRACE_MS = 900_000;
export const RETRY_POLICY = Object.freeze({ baseMs: 1000, factor: 2, capMs: 60_000, maxAttempts: 5 });
export const MAX_RETRY_AFTER_S = 86400;
export const MAX_MESSAGE_SEQ = 1_000_000_000_000;
export const isMessageSeq = value => Number.isSafeInteger(value) && value >= 0 && value <= MAX_MESSAGE_SEQ;
export const validPageNumbers = page => Array.isArray(page?.messages)
  && (page.next_after === undefined && !page.messages.length || isMessageSeq(page.next_after))
  && !page.messages.some(row => row != null && (Object.hasOwn(row, "seq") || Object.hasOwn(row, "msg_id")) && !isMessageSeq(row.seq));

export function oversizedRetryDeadline(value, now) {
  return value > now + MAX_RETRY_AFTER_S * 1000 + 300_000;
}

export function clearOversizedRetryDeadlines(record, keys, now) {
  let changed = false;
  for (const key of keys) {
    if (oversizedRetryDeadline(record[key], now)) {
      record[key] = 0;
      changed = true;
    }
  }
  return changed;
}

export async function abortableSleep(ms, sleep, signal) {
  signal?.throwIfAborted();
  if (!sleep) return delay(ms, undefined, { signal });
  let abort;
  const stopped = new Promise((_, reject) => {
    abort = () => reject(signal.reason);
    signal?.addEventListener("abort", abort, { once: true });
  });
  try {
    await Promise.race([sleep(ms), stopped]);
  } finally {
    signal?.removeEventListener("abort", abort);
  }
}

export function joinGraceUntil(completedAt, now = Date.now()) {
  const at = typeof completedAt === "string" ? parseTimestamp(completedAt) : null;
  return at !== null ? Math.min(at, now) + JOIN_GRACE_MS : 0;
}
