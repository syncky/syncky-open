import { LocalStateError, POLL_INTERVAL_MIN_S, POLL_INTERVAL_MAX_S } from "./config.js";
import { cipherEntries, readHomeState, updateHomeState } from "./home-state.js";
import { createInbox } from "./inbox.js";
import { acquireHomeLock } from "./protected-files.js";
import { createThinInbound } from "./thin-inbound.js";
import { retryHomeLock, retryReceiverLock } from "./thin-lock.js";
import { startThinFastPoll } from "./thin-pairing.js";
import { abortableSleep, MAX_RETRY_AFTER_S, oversizedRetryDeadline, clearOversizedRetryDeadlines, isMessageSeq, validPageNumbers } from "./transport-time.js";
import { maintainPairingAccess, PAIRING_REPLY_MS } from './pairing-access.js';
import { ASK_GAP_MS, quickConnectionOff } from "./quick-connection.js";
import { hasResponseWait, latestFastPollWaitStart, maintainResponseWaits, responseWaitUntil } from "./response-waits.js";

const MAX_TIMER_MS = 2 ** 31 - 1;
export const FAST_POLL_S = 25;
const PASS_FRAME_LIMIT = 8;
const PASS_ACK_STATUSES = new Set(["stored", "duplicate", "held", "poison", "metadata"]);
const RENEWABLE_RECHECK_MS = 10 * 60_000;
const MAX_RENEWABLE_RECHECK_MS = 60 * 60_000;
const PROMPT_ASKS_MS = 10 * 60_000;
const SLOW_ASK_GAP_MS = 5 * 60_000;
// A queued first sync hints once per envelope; one poll takes up to a page, so a short gap keeps both well under the token limit.
const HINT_POLL_GAP_MS = 3000;
const invalid = () => new LocalStateError("invalid_response", "invalid receive checkpoint");
const lastingRefusal = err => err.status >= 400 && err.status < 500 && err.status !== 429;
const isPollFloor = err => err.status === 429 && err.details?.reason === "agent_poll_floor";
const retryAt = (err, at, floor = 1000) => at + (err.status === 429 && Number.isFinite(err.retryAfterS) && err.retryAfterS >= 0 ? Math.max(1000, Math.min(MAX_RETRY_AFTER_S, err.retryAfterS) * 1000) : floor);
function clearPollWaits(transport, at) {
  let changed = clearOversizedRetryDeadlines(transport, ["poll_retry_at"], at);
  if (changed) delete transport.poll_retry_checkpoint;
  changed = clearOversizedRetryDeadlines(transport, ["poll_retry_after_until", "ack_retry_at", "ack_retry_after_until", "retry_after_until"], at) || changed;
  if (transport.last_poll_at === undefined && oversizedRetryDeadline(transport.next_poll_at, at)) {
    delete transport.next_poll_at;
    changed = true;
  }
  if (transport.poll_progress) changed = clearOversizedRetryDeadlines(transport.poll_progress, ["retry_after_until", "retry_at", "next_poll_at"], at) || changed;
  return changed;
}
function inheritedRetry(transport) {
  // Older homes did not distinguish rate limits from transient retries.
  const legacyPoll = transport.poll_retry_after_until === undefined ? Number(transport.poll_retry_at) || 0 : 0;
  const legacyAck = transport.ack_retry_after_until === undefined ? Number(transport.ack_retry_at) || 0 : 0;
  return Math.max(Number(transport.retry_after_until) || 0, transport.poll_progress?.retry_after_until ?? 0,
    transport.poll_progress?.retry_at ?? 0, transport.poll_retry_after_until ?? 0, transport.ack_retry_after_until ?? 0, legacyPoll, legacyAck);
}
const nextPollAt = transport => transport.next_poll_at ?? transport.poll_progress?.next_poll_at ?? 0;
// A 429 for a poll sent before the join can land after it; the relay admits polls inside join grace.
const joinedSince = ({ members, transport }, attemptedAt, at) => transport.fast_poll?.until > at
  && transport.fast_poll.devices?.some(id => Date.parse(members[id]?.joined_at) >= attemptedAt);
// A 429 without Retry-After refuses a bypass for only a second; keeping the bypass would poll every second.
const retriesEarly = err => err.status === 0 || err.status >= 500
  || (err.status === 429 && Number.isFinite(err.retryAfterS) && err.retryAfterS >= 0);
const canResumePage = transport => isMessageSeq(transport.pagination_after) && transport.pagination_after === transport.cursor;
const hubUnavailable = transport => [true, "1"].includes(transport.hub_revoked) || [true, "1"].includes(transport.hub_deleted);
const retryDue = ({ transport }) => transport.poll_retry_due === true && !hubUnavailable(transport);
function pickDeadline({ pairings, members }) {
  let until = 0;
  for (const row of Object.values(pairings)) {
    if (row.version === 3 && row.pick_answer !== undefined && members[row.member_id]?.state === "joined") {
      until = Math.max(until, Date.parse(row.expires_at) + PAIRING_REPLY_MS);
    }
  }
  return until;
}
function firstSyncUntil(current) {
  const { pairings, transport } = current;
  if (hubUnavailable(transport)) return 0;
  const fast = transport.fast_poll;
  let until = fast?.devices?.length ? fast.until ?? 0 : 0;
  for (const row of Object.values(pairings)) {
    if (row.status === "pending") until = Math.max(until, Date.parse(row.expires_at));
  }
  return Math.max(until, pickDeadline(current));
}

function connectionUntil(current) {
  return Math.max(firstSyncUntil(current), hubUnavailable(current.transport) ? 0 : responseWaitUntil(current));
}

async function cancellable(work, signal) {
  signal.throwIfAborted();
  let abort;
  const stopped = new Promise((_, reject) => {
    abort = () => reject(signal.reason); signal.addEventListener("abort", abort, { once: true });
  });
  try { return await Promise.race([Promise.resolve().then(work), stopped]); }
  finally { signal.removeEventListener("abort", abort); }
}

export function createThinPoller({ home, transport, self, relay, fs, now = () => new Date(), intervalS = 300, heartbeat, outbox, sleep, maxPages = 50, onRecord, watchPairing, observeHubState, pairingSocket, alwaysOn: requestAlwaysOn = false, schedulePoll = (at, interval) => at + interval * 1000, timers = globalThis, setCycleTimer = timers.setTimeout }) {
  if (!Number.isSafeInteger(intervalS) || intervalS < POLL_INTERVAL_MIN_S || intervalS > POLL_INTERVAL_MAX_S) throw new LocalStateError("invalid_input", "invalid polling cadence");
  const retryStateLock = operation => retryHomeLock(operation, activeRole === "receiver" ? { receiver: true, sleep } : undefined);
  const options = { fs }, inbox = createInbox(home, options), inbound = createThinInbound({ home, transport, self, relay, fs, now, onRecord, retryStateLock });
  let inboundTail = Promise.resolve();
  function withInbound(work) {
    const result = inboundTail.then(work);
    inboundTail = result.catch(() => {});
    return result;
  }
  let nameQueued = false;
  async function releaseInbound(context) { if (await inbound.releaseHeld(context)) nameQueued = true; }
  const releaseHeld = context => withInbound(() => releaseInbound(context));
  const receive = (row, context) => withInbound(async () => {
    const result = await inbound.receive(row, context);
    await releaseInbound(context);
    return result;
  });
  const mutate = change => retryStateLock(() => updateHomeState(home, s => {
    clearPollWaits(s.transport, now().getTime());
    return change(s);
  }, options));
  const state = ({ signal, deadline = Infinity } = {}) => retryStateLock(() => {
    signal?.throwIfAborted();
    if (now().getTime() >= deadline) throw new LocalStateError("timeout", "receive deadline reached");
    const current = readHomeState(home, options), at = now().getTime();
    if (clearPollWaits(current.transport, at)) return updateHomeState(home, s => {
      clearPollWaits(s.transport, at);
      return s;
    }, options);
    return current;
  });
  let activeRole, starting = false, scheduledAt, changedAt = -Infinity, hintPolledAt = -Infinity;
  const scheduled = new Map();
  async function heartbeatIfDue(signal) {
    const day = now().toISOString().slice(0, 10);
    if (!heartbeat || (await state({ signal })).transport.heartbeat_day === day) return;
    await mutate(s => { s.transport.heartbeat_day = day; });
    return heartbeat({ signal });
  }
  function fastPollInterval(current, at, last = at) {
    const waitStarted = latestFastPollWaitStart(current, at);
    if (waitStarted >= 0) {
      if (last >= waitStarted) return FAST_POLL_S;
      const dataWaitStarted = latestFastPollWaitStart(current, at, { controlSends: false });
      if (dataWaitStarted > last) return 0;
      // Another control request can extend an open window without restarting the cadence.
      return dataWaitStarted >= 0 || latestFastPollWaitStart(current, last) >= 0 ? FAST_POLL_S : 0;
    }
    const fast = current.transport.fast_poll;
    return fast?.devices?.length && fast.until > at ? FAST_POLL_S : undefined;
  }
  function cadence(current, at = now().getTime(), last = at) {
    return fastPollInterval(current, at, last) ?? (starting || hasResponseWait(current, at) || pickDeadline(current) > at ? POLL_INTERVAL_MIN_S : intervalS);
  }
  function floorAt(current, at = now().getTime()) {
    const t = current.transport, last = t.last_poll_at ?? t.poll_progress?.last_poll_at;
    const attempted = t.poll_attempt_at;
    if (last === undefined && attempted === undefined) return nextPollAt(t);
    const lastActivity = Math.max(last ?? 0, attempted ?? 0);
    return scheduledDue(lastActivity, fastPollInterval(current, at, lastActivity) ?? POLL_INTERVAL_MIN_S);
  }
  function configuredDue(current, at = now().getTime()) {
    const t = current.transport, last = t.last_poll_at ?? t.poll_progress?.last_poll_at;
    return last === undefined ? nextPollAt(t) : scheduledDue(last, cadence(current, at, last));
  }
  function pollBackoffAt(current, at) {
    const t = current.transport, checkpoint = t.poll_retry_checkpoint;
    if (checkpoint && latestFastPollWaitStart(current, at, { controlSends: checkpoint.reason !== "poll_floor" }) > checkpoint.attempted_at) return 0;
    if (checkpoint?.reason === "poll_floor" && joinedSince(current, checkpoint.attempted_at, at)) return 0;
    // Each change hint lets the relay admit one poll below its floor.
    if (checkpoint?.reason === "poll_floor" && changedAt > checkpoint.attempted_at && at >= hintPolledAt + HINT_POLL_GAP_MS) return 0;
    return t.poll_retry_at ?? 0;
  }
  function retryAfterAt(current, at) {
    const t = current.transport;
    const floorRetry = t.poll_retry_checkpoint?.reason === "poll_floor" ? pollBackoffAt(current, at) : 0;
    return Math.max(inheritedRetry(t), floorRetry);
  }
  function pollDue(current) {
    const at = now().getTime();
    return Math.max(configuredDue(current, at), floorAt(current, at));
  }
  function scheduledDue(at, interval) {
    if (scheduledAt !== at) { scheduled.clear(); scheduledAt = at; }
    if (!scheduled.has(interval)) scheduled.set(interval, schedulePoll(at, interval));
    return scheduled.get(interval);
  }
  async function maintain(context) {
    const current = await state(context), at = now().getTime();
    const pairingChanged = maintainPairingAccess(current, at), waitsChanged = maintainResponseWaits(current, at);
    const due = pollDue(current), changedDue = current.transport.last_poll_at !== undefined && current.transport.next_poll_at !== due;
    if (pairingChanged || waitsChanged || changedDue) return mutate(s => {
      maintainPairingAccess(s, at); maintainResponseWaits(s, at);
      if (s.transport.last_poll_at !== undefined) s.transport.next_poll_at = pollDue(s);
      return s;
    });
    return current;
  }
  function maintainAfterReceive() {
    return mutate(s => {
      const at = now().getTime();
      maintainPairingAccess(s, at, { received: true });
      maintainResponseWaits(s, at);
    });
  }
  function retryDeferral(current, at, operatorPoll) {
    const t = current.transport, retry = retryAfterAt(current, at);
    if (retry <= at) return null;
    let due = retry;
    if (operatorPoll && !canResumePage(t)) {
      due = Math.max(retry, floorAt(current, at));
      due = Math.max(due, floorAt(current, due));
    } else if (operatorPoll && t.pending_ack) {
      due = ackBackoffDeferral(current, retry, true)?.next_poll_at ?? retry;
    }
    return { deferred: true, reason: "retry_after", next_poll_at: due };
  }
  function ackBackoffDeferral(current, at, operator) {
    const backoff = Math.max(current.transport.ack_retry_at ?? 0, pollBackoffAt(current, at));
    if (backoff <= at) return null;
    if (operator) {
      const floor = floorAt(current, at);
      if (floor <= at) return null;
      const due = floorAt(current, floor);
      if (due < backoff) return { deferred: true, reason: "poll_floor", next_poll_at: due };
    }
    return { deferred: true, reason: "backoff", next_poll_at: backoff };
  }
  function eligibility(current, { operator = false, ackOnly = false, hinted = false } = {}) {
    const t = current.transport, at = now().getTime();
    const retry = retryDeferral(current, at, operator && !ackOnly);
    if (retry) return retry;
    if (ackOnly) return ackBackoffDeferral(current, at, operator);
    const backoff = pollBackoffAt(current, at);
    if (canResumePage(t) && (operator || backoff <= at)) return null;
    const floor = floorAt(current, at);
    if (!hinted && floor > at) return { deferred: true, reason: "poll_floor", next_poll_at: floor };
    if (!operator) {
      if (backoff > at) return { deferred: true, reason: "backoff", next_poll_at: backoff };
      const due = configuredDue(current, at);
      if (!hinted && due > at) return { deferred: true, reason: "cadence", next_poll_at: due };
    }
    return null;
  }
  function recordRetry(s, err, at, { bypassed = false, attemptedAt, proCatchUp = false } = {}) {
    const t = s.transport;
    const hasRetryAfter = Number.isFinite(err.retryAfterS) && err.retryAfterS >= 0;
    const refusedBypass = bypassed && err.status === 429 && !hasRetryAfter;
    const pollFloor = attemptedAt !== undefined && isPollFloor(err);
    const transientFetch = attemptedAt !== undefined && (err.status === 0 || err.status >= 500);
    const transientCatchUp = proCatchUp && transientFetch;
    t.poll_retry_at = retryAt(err, at, refusedBypass || transientCatchUp ? 1000 : cadence(s) * 1000);
    t.poll_retry_after_until ??= 0;
    if (pollFloor || transientFetch) {
      t.poll_retry_checkpoint = { attempted_at: attemptedAt, reason: pollFloor ? "poll_floor" : "transient" };
    } else {
      delete t.poll_retry_checkpoint;
    }
    if (pollFloor) return;
    if (err.status === 429 && !refusedBypass) t.poll_retry_after_until = Math.max(t.poll_retry_after_until, t.poll_retry_at);
    if (hasRetryAfter) t.poll_retry_after_until = Math.max(t.poll_retry_after_until, at + Math.min(MAX_RETRY_AFTER_S, err.retryAfterS) * 1000);
  }
  function recordRelayPollError(err, attemptedAt, priorAttempt, bypassed = false, page) {
    return mutate(s => {
      recordRetry(s, err, now().getTime(), { bypassed, attemptedAt, proCatchUp: page?.proCatchUp });
      if (page) {
        // A refused page was not served, so its continuation stays valid; a lost response may have used it up.
        if (err.status === 429 && page.after !== undefined) s.transport.pagination_after = page.after;
        if (page.retryDue) s.transport.poll_retry_due = true;
        else if (page.retryDue === false) delete s.transport.poll_retry_due;
      }
      if (err.status !== 429) s.transport.poll_attempt_at = now().getTime();
      else if (priorAttempt === undefined) delete s.transport.poll_attempt_at;
      else s.transport.poll_attempt_at = priorAttempt;
      if (err.code === "invalid_token") s.transport.hub_revoked = true;
      return s.transport.poll_retry_at;
    });
  }
  async function removeFailedPicks(context, priorAttempt) {
    const at = now().getTime();
    try { await inbound.removeFailedPicks(context); }
    catch (err) {
      if (err.status === 0 || err.status >= 400 || err.code === "invalid_token") {
        await recordRelayPollError(err, at, priorAttempt);
      }
      throw err;
    }
  }
  async function ack(seq, { signal, deadline, operator = false } = {}) {
    const context = { signal, deadline };
    signal?.throwIfAborted();
    const current = (await state(context)).transport;
    if (!Number.isSafeInteger(seq) || seq < 0 || seq > current.cursor) throw new LocalStateError("unsafe_ack", "ACK exceeds durable receive checkpoint");
    if (seq <= current.acked_seq && !current.pending_ack) return { acked_up_to: current.acked_seq };
    const deferred = eligibility(await state(context), { ackOnly: true, operator });
    if (deferred) return deferred;
    await mutate(s => {
      if (seq > s.transport.cursor) throw new LocalStateError("unsafe_ack", "ACK exceeds durable receive checkpoint");
      s.transport.pending_ack = { up_to_seq: Math.max(s.transport.pending_ack?.up_to_seq ?? 0, seq) };
    });
    try {
      await relay.ack(seq, { signal, deadline, independent: true });
    } catch (err) {
      if (err.status === 400 && err.code === "invalid_request" && err.details?.field === "up_to_seq") {
        await mutate(s => {
          const t = s.transport;
          if (t.cursor < seq) return;
          t.pending_ack = null; t.cursor = t.acked_seq = t.ack_retry_at = 0;
          if (t.poll_progress) delete t.poll_progress.pending_ack;
          delete t.pagination_after;
        });
        return { acked_up_to: 0, repaired: true };
      }
      await mutate(s => {
        delete s.transport.pagination_after;
        s.transport.ack_retry_at = retryAt(err, now().getTime(), lastingRefusal(err) ? cadence(s) * 1000 : 1000);
        s.transport.ack_retry_after_until ??= 0;
        if (err.status === 429) s.transport.ack_retry_after_until = Math.max(s.transport.ack_retry_after_until, s.transport.ack_retry_at);
        if (Number.isFinite(err.retryAfterS) && err.retryAfterS >= 0) s.transport.ack_retry_after_until = now().getTime() + Math.min(MAX_RETRY_AFTER_S, err.retryAfterS) * 1000;
      });
      throw err;
    }
    await mutate(s => {
      s.transport.acked_seq = Math.min(s.transport.cursor, seq);
      if (s.transport.pending_ack?.up_to_seq <= seq) s.transport.pending_ack = null;
      s.transport.ack_retry_at = 0; s.transport.last_ack_at = now().getTime();
    });
    return { acked_up_to: seq };
  }
  async function cycle(options) {
    try { return await receiveCycle(options); }
    catch (err) {
      if (err.code === "invalid_response") await mutate(s => {
        delete s.transport.pagination_after; delete s.transport.poll_retry_due;
        delete s.transport.poll_retry_checkpoint;
        s.transport.poll_retry_after_until ??= 0;
        s.transport.poll_retry_at = Math.max(s.transport.poll_retry_at ?? 0, now().getTime() + cadence(s) * 1000);
        s.transport.poll_attempt_at = now().getTime();
      });
      throw err;
    }
  }
  async function receiveCycle({ signal, deadline, operator = false, onMaintenance, onPoll, onRenewable, hints } = {}) {
    const context = { signal, deadline, operator };
    signal?.throwIfAborted();
    await inbound.reconcile(context);
    const maintained = await maintain(context);
    onMaintenance?.(maintained);
    const openingState = await state(context), atStart = now().getTime();
    const authoritative = retryDeferral(openingState, atStart, operator);
    if (authoritative) return authoritative;
    const backoff = pollBackoffAt(openingState, atStart);
    if (backoff > atStart && (Object.values(openingState.members).some(m => m.state === "joined" && m.pick_failed)
      || !operator && await inbound.holdsSystemMessage(context))) {
      return { deferred: true, reason: "backoff", next_poll_at: backoff };
    }
    await removeFailedPicks(context, openingState.transport.poll_attempt_at);
    try { await releaseHeld(context); }
    catch (err) {
      if (err.status === 0 || err.status >= 400) await mutate(s => { recordRetry(s, err, now().getTime()); });
      throw err;
    }
    const opening = await state(context), normal = eligibility(opening, context), retrying = retryDue(opening);
    if (opening.transport.pending_ack) {
      const deferred = ackBackoffDeferral(opening, now().getTime(), operator);
      if (deferred) return normal ?? deferred;
    }
    const socketHinted = hints?.pending(opening);
    const hinted = socketHinted || (!operator && retrying);
    const bypassed = hinted && (normal?.reason === "poll_floor" || normal?.reason === "cadence");
    const deferred = bypassed ? eligibility(opening, { ...context, hinted: true }) : normal;
    if (deferred) return deferred;
    onPoll?.(opening);
    const proCatchUp = Boolean(socketHinted) && hints.alwaysOn;
    hints?.consume();
    let pages = 0, fetched = 0, after;
    while (pages < maxPages) {
      signal?.throwIfAborted();
      const current = await state(context), at = now().getTime();
      const { poll_attempt_at } = current.transport;
      await mutate(s => { delete s.transport.pagination_after; s.transport.poll_attempt_at = at; });
      let page;
      try {
        page = await relay.getMessages({ after, limit: 100 }, {
          ...context, independent: true, pollIntervalS: intervalS, commandAck: latestFastPollWaitStart(current, at) >= 0,
        });
      }
      catch (err) {
        if (activeRole === "receiver" && signal?.aborted) starting = true;
        const nextPoll = await recordRelayPollError(err, at, poll_attempt_at, bypassed && pages === 0, { after: canResumePage(current.transport) ? current.transport.pagination_after : after, proCatchUp,
          retryDue: signal?.aborted ? undefined : retriesEarly(err) && (pages > 0 || canResumePage(current.transport) || hinted || retrying) });
        if (socketHinted && pages === 0 && err.status === 429 && Number.isFinite(err.retryAfterS) && err.retryAfterS >= 0) hints.retryAfter?.();
        if (operator && isPollFloor(err)) {
          return { deferred: true, reason: "poll_floor", next_poll_at: nextPoll };
        }
        throw err;
      }
      if (current.transport.poll_retry_due) await mutate(s => { delete s.transport.poll_retry_due; });
      const fetchedAt = now().getTime(), poison = [];
      signal?.throwIfAborted();
      pages++;
      if (!validPageNumbers(page)) throw invalid();
      if (page.renewable_connection === true) onRenewable?.();
      const rows = page.messages.filter(row => isMessageSeq(row?.seq));
      if (page.messages.length && !rows.length) throw invalid();
      let capacityError;
      if (rows.length) {
        let previous = after ?? -1;
        for (const row of rows) {
          if (row.seq <= previous) throw invalid();
          previous = row.seq;
        }
        if (page.next_after !== previous) throw invalid();
        const malformed = page.messages.length - rows.length;
        if (malformed) poison.push({ status: "poison", code: "malformed", count: malformed });
        for (const row of rows) {
          signal?.throwIfAborted();
          let result;
          try { result = await receive(row, context); }
          catch (err) {
            if (err.code === "inbox_seen_limit") { capacityError ??= err; continue; }
            if (err.status === 0 || err.status >= 400) await mutate(s => { recordRetry(s, err, now().getTime()); });
            throw err;
          }
          if (result.status === "poison" || result.status === "metadata") poison.push({ seq: row.seq, status: result.status, code: result.code });
          fetched++;
        }
      }
      await removeFailedPicks(context, poll_attempt_at);
      if (capacityError) throw capacityError;
      signal?.throwIfAborted();
      const wasStarting = starting;
      await mutate(s => {
        if (rows.length) {
          s.transport.cursor = rows.at(-1).seq;
          s.transport.acked_seq = Math.min(s.transport.acked_seq, Math.max(0, rows[0].seq - 1));
          s.transport.pending_ack = { up_to_seq: s.transport.cursor };
          s.transport.ack_retry_at = 0;
          s.transport.events = [...(s.transport.events ?? []), ...poison].slice(-100);
        } else {
          if (page.next_after !== undefined) s.transport.cursor = Math.min(s.transport.cursor, page.next_after);
          s.transport.acked_seq = s.transport.cursor;
          s.transport.pending_ack = null;
          s.transport.ack_retry_at = 0;
          s.transport.ack_retry_after_until = 0;
          if (s.transport.poll_progress) delete s.transport.poll_progress.pending_ack;
        }
        s.transport.acked_seq = Math.min(s.transport.acked_seq, s.transport.cursor);
        if (s.transport.poll_progress?.pending_ack?.up_to_seq > s.transport.cursor) delete s.transport.poll_progress.pending_ack;
        s.transport.last_poll_at = fetchedAt; s.transport.poll_retry_at = 0; s.transport.poll_interval_s = intervalS;
        delete s.transport.poll_retry_checkpoint;
        if (page.has_more === true && rows.length) s.transport.pagination_after = s.transport.cursor;
        else delete s.transport.pagination_after;
        s.transport.poll_attempt_at = fetchedAt;
        starting = false;
        try { s.transport.next_poll_at = pollDue(s); }
        finally { starting = wasStarting; }
      });
      starting = false;
      if (rows.length) {
        await releaseHeld(context);
        const result = await ack(rows.at(-1).seq, context);
        if (result.repaired || result.deferred) break;
      }
      if (!rows.length || page.has_more !== true) break;
      after = rows.at(-1).seq;
    }
    await maintainAfterReceive();
    return { pages, fetched, capped: pages === maxPages, acked_up_to: (await state(context)).transport.acked_seq };
  }
  function acquire(role) {
    if (activeRole) throw new LocalStateError("home_locked", "receiver is already active");
    const lease = acquireHomeLock(home, "receiver", { ...options, role }); activeRole = role;
    return () => { starting = false; activeRole = undefined; lease.release(); };
  }
  return {
    ack,
    startFastPoll(memberId, graceUntil) {
      return mutate(s => startThinFastPoll(s, memberId, graceUntil, now().getTime()));
    },
    async once({ signal, deadline, operator = true, hints, yieldToReceiver = false } = {}) {
      signal?.throwIfAborted();
      const release = yieldToReceiver ? acquire("once") : await retryReceiverLock(() => acquire("once"), { signal, sleep, deadline, now });
      nameQueued = false;
      const controller = new AbortController();
      const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
      deadline = Math.min(deadline ?? Infinity, now().getTime() + 15000);
      const timer = setCycleTimer(() => controller.abort(), Math.max(0, deadline - now().getTime())), tasks = [];
      try {
        await inbound.reconcile({ signal: combined, deadline });
        await retryStateLock(() => inbox.prune(now()));
        if (watchPairing) await watchPairing({ signal: combined, deadline });
        if (observeHubState) tasks.push(cancellable(() => observeHubState({ signal: combined }), combined).catch(() => {}));
        tasks.push(cancellable(() => heartbeatIfDue(combined), combined).catch(() => {}));
        if (outbox) tasks.push(cancellable(() => outbox.flush({ signal: combined }), combined).catch(() => {}));
        const result = await cycle({ signal: combined, deadline, operator, hints: hints && {
          pending: current => !hubUnavailable(current.transport)
            && (hints.hasWindow?.() || connectionUntil(current) > now().getTime()) && hints.pending(),
          consume: () => hints.consume(),
        } });
        await Promise.all(tasks);
        if (outbox) await cancellable(async () => {
          const queued = nameQueued || (await retryStateLock(() => cipherEntries(home, "outbox", options))).some(e => e.type === "confirmed" && e.state === "pending");
          if (queued) await outbox.flush({ signal: combined });
        }, combined).catch(() => {});
        return result;
      } finally { controller.abort(); timers.clearTimeout(timer); await Promise.allSettled(tasks); release(); }
    },
    start() {
      const release = acquire("receiver"), controller = new AbortController(), tasks = new Set();
      starting = true;
      const context = { signal: controller.signal };
      let stopped = false, pruneAt = -Infinity, alwaysOn = requestAlwaysOn;
      let renewableRetryAt = 0, renewableRetryDelay = RENEWABLE_RECHECK_MS, renewableAllowed = false, leftForFirstSync = false, changeHinted = false;
      let refusedAt = now().getTime(), asking = false, waiting = {};
      let connection, windowUntil = 0, windowTimer, pairingRetryAt = 0, sleeping;
      let hintPending = false, pairingWake = false, connectionFailed = false;
      const frames = [], failedSources = new WeakSet(), overflowedSources = new WeakSet();
      let draining, stored = false;
      async function drainEnvelopes() {
        try {
          while (!context.signal.aborted && frames.length) {
            const { text, source, token } = frames[0];
            try {
              if (failedSources.has(token)) continue;
              let row;
              try { row = JSON.parse(text); } catch { continue; }
              if (!isMessageSeq(row?.seq) || typeof row.msg_id !== "string") continue;
              await withInbound(async () => {
                const { status } = await inbound.receive(row, context);
                stored ||= status === "stored";
                if (PASS_ACK_STATUSES.has(status)) source.ack(row.msg_id, token);
                await inbound.releaseHeld(context);
              });
            } catch {
              failedSources.add(token);
              if (!overflowedSources.has(token)) source.refusePass(token);
            } finally { frames.shift(); }
          }
        } finally {
          frames.length = 0;
          draining = undefined;
        }
      }
      function onEnvelope(text, token) {
        if (context.signal.aborted || failedSources.has(token) || overflowedSources.has(token)) return;
        if (frames.length >= PASS_FRAME_LIMIT) {
          overflowedSources.add(token);
          connection.refusePass(token);
          return;
        }
        frames.push({ text, source: connection, token });
        draining ??= Promise.resolve().then(drainEnvelopes);
      }
      const hints = {
        get alwaysOn() { return alwaysOn; },
        pending: current => hintPending && (!changeHinted || now().getTime() >= hintPolledAt + HINT_POLL_GAP_MS) && connection?.healthy && !hubUnavailable(current.transport)
          && (alwaysOn || connection.firstSync || connectionUntil(current) > now().getTime()),
        consume: () => {
          if (hintPending && changeHinted) hintPolledAt = now().getTime();
          hintPending = changeHinted = false;
        },
        retryAfter: () => { if (alwaysOn && connection?.healthy) hintPending = true; },
      };
      function leaveRenewable() {
        refusedAt = now().getTime();
        if (!asking) {
          renewableRetryAt = refusedAt + renewableRetryDelay;
          renewableRetryDelay = Math.min(MAX_RENEWABLE_RECHECK_MS, renewableRetryDelay * 2);
        }
        alwaysOn = leftForFirstSync = asking = false;
        retireConnection();
      }
      // No message reaches a receiver without a connection, so the agent's own need for one is the only early sign that the owner allowed it.
      function agentAsks(current, at) {
        const report = quickConnectionOff(current), asks = current.transport.quick_connection_asks;
        if (!report || !asks) return false;
        const open = asked => asked > refusedAt && asked <= at;
        if (open(asks.send) && at - refusedAt >= ASK_GAP_MS) return true;
        if (!open(asks.wait)) return false;
        if (waiting.report !== report) waiting = { report, since: at };
        return at - refusedAt >= (at - waiting.since < PROMPT_ASKS_MS ? ASK_GAP_MS : SLOW_ASK_GAP_MS);
      }
      function retireConnection() {
        timers.clearTimeout(windowTimer);
        connection?.stop();
        connection = undefined;
        changedAt = -Infinity;
        hintPending = pairingWake = connectionFailed = false;
      }
      function watchWindowEnd() {
        timers.clearTimeout(windowTimer);
        windowTimer = timers.setTimeout(() => {
          if (connection?.firstSync) return;
          if (now().getTime() < windowUntil) return watchWindowEnd();
          let until;
          try { until = connectionUntil(readHomeState(home, options)); }
          catch { windowTimer = timers.setTimeout(watchWindowEnd, 1000); return; }
          if (until <= now().getTime()) retireConnection();
          else { windowUntil = until; watchWindowEnd(); }
        }, Math.min(MAX_TIMER_MS, Math.max(0, windowUntil - now().getTime())));
      }
      function refreshConnection(current, polling = false) {
        if (!pairingSocket) return;
        const at = now().getTime();
        windowUntil = connectionUntil(current);
        if (hubUnavailable(current.transport)) {
          retireConnection();
          return;
        }
        const retryAt = Math.max(inheritedRetry(current.transport), pairingRetryAt);
        // The renewable connection never carries first-sync pass-through, so a joining or first-syncing phone gets a bounded one.
        const firstSync = firstSyncUntil(current) > at;
        if (alwaysOn && firstSync) {
          alwaysOn = false;
          leftForFirstSync = true;
          renewableRetryAt = Math.max(renewableRetryAt, at);
          retireConnection();
        }
        const asked = !alwaysOn && windowUntil <= at && agentAsks(current, at);
        // Leaving for a first sync was not a relay refusal, so the return need not wait for the next scheduled poll.
        if ((polling || renewableAllowed || leftForFirstSync || asked) && requestAlwaysOn && !alwaysOn && !firstSync && !connection?.firstSync && renewableRetryAt > 0
          && at >= Math.max(renewableAllowed || asked ? 0 : renewableRetryAt, retryAt)) {
          retireConnection();
          asking = asked;
          alwaysOn = true;
          renewableAllowed = leftForFirstSync = false;
        }
        if (!alwaysOn && windowUntil <= at && !connection?.firstSync) {
          retireConnection();
          return;
        }
        connection ??= pairingSocket({
          signal: controller.signal,
          onEnvelope,
          alwaysOn,
          reclaimReplaced: true,
          retryFirstSync: true,
          canConnect(retrying) {
            const at = now().getTime();
            if (!alwaysOn && windowUntil <= at && !connection?.firstSync) return false;
            if (!retrying) return true;
            try {
              const current = readHomeState(home, options);
              return !hubUnavailable(current.transport) && (alwaysOn || connection?.firstSync || connectionUntil(current) > at);
            } catch { return false; }
          },
          onWake(event, reason) {
            if (alwaysOn && event === "subscribed") { renewableRetryDelay = RENEWABLE_RECHECK_MS; asking = false; }
            if (alwaysOn && (reason === "polling" || reason === "first_sync_done")) leaveRenewable();
            hintPending = event !== "failure";
            changeHinted = event === "hint";
            if (changeHinted) changedAt = now().getTime();
            else if (!hintPending) changedAt = -Infinity;
            if (!hintPending) connectionFailed = true;
            pairingWake = true;
            sleeping?.abort();
          },
        });
        if (!alwaysOn && windowUntil > at) watchWindowEnd();
        // The poll floor does not limit the hint socket, which reports the join that lifts it.
        connection.deferRetriesUntil(retryAt);
        if (at >= retryAt) connection.start();
      }
      async function pruneIfDue() {
        const at = now();
        if (at.getTime() < pruneAt) return;
        await retryStateLock(() => inbox.prune(at));
        pruneAt = at.getTime() + 86400000;
      }
      function background(work) {
        const pending = cancellable(work, controller.signal).catch(() => {}).finally(() => tasks.delete(pending));
        tasks.add(pending);
      }
      function backgroundWork() {
        if (watchPairing) background(() => watchPairing({
          ...context,
          healthy: connection?.healthy,
          wake: pairingWake ? () => { pairingWake = false; } : undefined,
          deferRetriesUntil(at) {
            pairingRetryAt = Math.max(pairingRetryAt, at);
            connection?.deferRetriesUntil(pairingRetryAt);
          },
        }));
        if (observeHubState) background(() => observeHubState(context));
        if (outbox) background(() => outbox.flush(context));
      }
      async function pause(ms) {
        if (!connection) return abortableSleep(ms, sleep, controller.signal);
        const wake = new AbortController();
        sleeping = wake;
        try { await abortableSleep(ms, sleep, AbortSignal.any([controller.signal, wake.signal])); }
        catch (error) { if (!wake.signal.aborted || controller.signal.aborted) throw error; }
        finally { sleeping = undefined; }
      }
      const done = (async () => {
        try {
          while (!stopped) {
            await inbound.reconcile(context);
            await pruneIfDue();
            connectionFailed = false;
            try {
              await cycle({ ...context, hints, onPoll: current => refreshConnection(current, true), onRenewable() {
                // The poll response, not a timer, says the phone allows the connection again: at most one retry per poll.
                renewableAllowed = requestAlwaysOn && !alwaysOn && renewableRetryAt > 0;
              }, onMaintenance(current) {
                refreshConnection(current);
                backgroundWork();
                background(() => heartbeatIfDue(controller.signal));
              } });
            }
            catch (err) {
              if (stopped) break;
              if (err.code === "invalid_token") return { reason: "invalid_token" };
              await mutate(s => { s.transport.poll_retry_after_until ??= 0; s.transport.poll_retry_at = Math.max(s.transport.poll_retry_at ?? 0, now().getTime() + 1000); });
            }
            if (stopped) break;
            const fallback = now().getTime() + 1000;
            let snapshot = await state(context);
            refreshConnection(snapshot);
            while (!stopped) {
              const current = snapshot.transport, at = now().getTime();
              const next = hints.pending(snapshot) || canResumePage(current) || retryDue(snapshot) ? 0 : pollDue(snapshot) || fallback;
              const due = Math.max(pollBackoffAt(snapshot, at), next, retryAfterAt(snapshot, at), current.pending_ack ? current.ack_retry_at ?? 0 : 0);
              if (connectionFailed || at >= due) break;
              await pause(Math.min(1000, due - at));
              if (stopped) break;
              await pruneIfDue();
              if (stored) { stored = false; await maintainAfterReceive(); }
              snapshot = await maintain(context);
              refreshConnection(snapshot);
              backgroundWork();
            }
          }
          return { reason: "stopped" };
        } catch (err) { if (!stopped) throw err; return { reason: "stopped" }; }
        finally { controller.abort(); changedAt = -Infinity; timers.clearTimeout(windowTimer); await Promise.allSettled([...tasks, draining]); release(); }
      })();
      return { done, stop() { stopped = true; controller.abort(); return done; } };
    },
  };
}
