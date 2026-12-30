import { ACCESS_RELAY_HINT, agentErrorCode, errorHint, LARGE_ACCESS_ACCEPTED_NOTICE } from './error-guidance.js';
import { RELAY_ERROR_CODES, RELAY_CLIENT_ERROR_CODES } from './relay-client.js';
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { cipherEntries, createCipherFiles, readHomeState, updateHomeState } from "./home-state.js";
import { retryHomeLock } from "./thin-lock.js";
import { privateStat, removePrivateFile, syncDirectory, withHomeLock } from "./protected-files.js";
import { iterateInbox, committedInboxRecord } from "./inbox.js";
import { activateResponseWaits, completeResponseWaits, RESPONSE_WAIT_MS } from "./response-waits.js";
import { isAccessEnvelope, LEGACY_CONTROL_ENVELOPE_BYTES, MAX_ACCESS_ENVELOPE_BYTES, MAX_CONTROL_ENVELOPE_BYTES } from './thin-transport.js';
import { v1AccessMember } from './pairing-access.js';
import { isTimestamp } from './encoding.js';
import { isHomeAction } from './home-cards.js';
import { savedAgentName } from './agent-name.js';
import { MAX_RETRY_AFTER_S, oversizedRetryDeadline, clearOversizedRetryDeadlines } from './transport-time.js';

const relayCodes = new Set([...RELAY_ERROR_CODES, ...RELAY_CLIENT_ERROR_CODES]);
const relayCause = error => ({
  relay_code: relayCodes.has(agentErrorCode(error.code)) ? agentErrorCode(error.code) : 'relay_error',
  relay_status: Number.isInteger(error.status) && (error.status === 0 || error.status >= 100 && error.status <= 599) ? error.status : 0,
});

export function sendReceipt(entry) {
  const receipt = Object.fromEntries(["msg_id", "kind", "type", "to", "state", "seq", "attempts", "next_attempt_at", "retry_after_until", "code"].filter(k => entry[k] !== undefined).map(k => [k, entry[k]]));
  if (receipt.code) receipt.code = agentErrorCode(receipt.code);
  const access = ['access_request', 'access_reply'].includes(entry.type) && typeof entry.body === 'string' && isAccessEnvelope(JSON.parse(entry.body));
  const bytes = access ? Buffer.byteLength(entry.body) : 0;
  if (access) receipt.envelope_bytes = bytes;
  if (entry.state === 'sent' && entry.type === 'access_request' && bytes > LEGACY_CONTROL_ENVELOPE_BYTES) receipt.notice = LARGE_ACCESS_ACCEPTED_NOTICE;
  if (['pending', 'failed'].includes(entry.state) && entry.code) {
    if (entry.code !== 'target_revoked' && (entry.relay_code != null || entry.relay_status != null)) Object.assign(receipt, relayCause({ code: entry.relay_code, status: entry.relay_status }));
    if (entry.state === 'failed' && receipt.relay_code === 'feature_off') {
      if (isTimestamp(entry.not_before)) receipt.not_before = entry.not_before;
      if (entry.invited === true) receipt.invited = true;
      if (isTimestamp(entry.invite_after)) receipt.invite_after = entry.invite_after;
    }
    const hint = receipt.relay_status === 413 && bytes > LEGACY_CONTROL_ENVELOPE_BYTES ? ACCESS_RELAY_HINT : errorHint(receipt.relay_code ?? entry.code);
    receipt.hint = (entry.state === 'pending' ? 'Queued; the receiver retries after the receipt deadline. ' : 'Terminal receipt; this send will not retry. ') + hint;
  }
  return receipt;
}

export function createOutbox({ home, relay, fs, now = () => new Date(), maxAttempts = 5, timeoutMs = 15000, timers = globalThis }) {
  const queue = createCipherFiles(home, "outbox", { fs }), active = new Map();
  const owner = `${process.pid}:${randomUUID()}`;
  const laneOf = entry => {
    const e = JSON.parse(entry.body);
    if (Object.hasOwn(e, "feature")) return isHomeAction(e.feature) ? "home" : entry.kind;
    const marker = Object.keys(e).find(k => !["v", "msg_id", "kind", "from", "created_at", "recipients", "nonce", "ciphertext"].includes(k));
    return marker ? `marker:${marker}` : entry.kind;
  };
  const candidates = () => retryHomeLock(() => cipherEntries(home, "outbox", { fs }));
  const change = (id, patch, when) => retryHomeLock(() => queue.update(id, patch, { when }));
  const nextAttemptAt = entry => typeof entry.next_attempt_at === "string" ? Date.parse(entry.next_attempt_at) : entry.next_attempt_at ?? 0;
  function clearLaneWaits(transport, at) {
    const changed = clearOversizedRetryDeadlines(transport, ["commands_retry_at"], at);
    const lanes = transport.send_lanes;
    return (lanes && clearOversizedRetryDeadlines(lanes, Object.keys(lanes), at)) || changed;
  }
  async function recoverRetryDeadlines() {
    const at = now().getTime(), state = await retryHomeLock(() => readHomeState(home, { fs }));
    if (clearLaneWaits(state.transport, at)) await retryHomeLock(() => updateHomeState(home, s => clearLaneWaits(s.transport, at), { fs }));
    for (const entry of await candidates()) {
      try {
        if (oversizedRetryDeadline(nextAttemptAt(entry), at)) {
          await change(entry.msg_id, { next_attempt_at: 0 }, e => oversizedRetryDeadline(nextAttemptAt(e), at));
        }
        if (oversizedRetryDeadline(entry.retry_after_until, at)) {
          await change(entry.msg_id, { retry_after_until: 0 }, e => oversizedRetryDeadline(e.retry_after_until, at));
        }
      } catch (err) {
        if (err.code !== "ENOENT" || privateStat(join(home, "outbox", `${entry.msg_id}.json`), { fs, optional: true })) throw err;
      }
    }
  }
  const liveV1Request = (state, entry, at) => {
    const row = state.pairings[entry.pairing_id], wait = entry.response_waits[0];
    return v1AccessMember(state, row)?.member_id === wait.member_id && row.public_key === wait.public_key
      && row.v1_request?.msg_id === entry.msg_id && row.v1_request.request_ref === wait.request_ref
      && Date.parse(row.v1_request.expires_at) > at;
  };
  const oldName = entry => entry.type === "agent_name" && entry.name_rev !== savedAgentName(home, { fs }).rev;
  const prune = async () => {
    const recovered = new Set((await recoverWaits()).map(e => e.msg_id));
    await retryHomeLock(() => withHomeLock(home, () => {
      const state = readHomeState(home, { fs });
      const protectedConfirmations = new Set(Object.values(state.pairings)
        .filter(row => v1AccessMember(state, row) && !row.v1_request?.queued).map(row => row.v1_confirmation));
      const entries = cipherEntries(home, "outbox", { fs });
      const dependencies = new Set(entries.filter(e => e.state === "pending").map(e => e.depends_on));
      const receipts = entries.filter(e => ["sent", "failed"].includes(e.state)).sort((a, b) => a.msg_id.localeCompare(b.msg_id));
      for (const entry of receipts.slice(0, -100)) {
        if (dependencies.has(entry.msg_id) || protectedConfirmations.has(entry.msg_id) || (entry.pairing_id && liveV1Request(state, entry, now().getTime())
          && !state.pairings[entry.pairing_id].v1_request.queued)) continue;
        // ask --result still has to find it, to say that it failed and to take its card back.
        if (entry.state === "failed" && entry.question?.card && entry.question.expires_at * 1000 > now().getTime()) continue;
        if (entry.state === "sent" && entry.response_waits?.length && !recovered.has(entry.msg_id)) continue;
        removePrivateFile(join(home, "outbox", `${entry.msg_id}.json`), { fs });
      }
    }, { fs }));
  };
  async function lane(laneId, signal) {
    const pending = (await candidates()).filter(e => e.state === "pending" && laneOf(e) === laneId);
    const failDependent = entry => change(entry.msg_id, { state: "failed", code: "send_failed" }, e => e.state === "pending");
    // Another process can save an earlier entry after the list above was read.
    const overtakes = entry => cipherEntries(home, "outbox", { fs }).some(e => e.state === "pending" && e.msg_id < entry.msg_id
      && e.order_keys?.some(key => entry.order_keys.includes(key)));
    const heldKeys = new Set();
    const hold = entry => { for (const key of entry.order_keys ?? []) heldKeys.add(key); };
    for (const entry of pending) {
      signal?.throwIfAborted();
      if (entry.depends_on) {
        const card = (await candidates()).find(e => e.msg_id === entry.depends_on);
        if (card?.state === "pending") { hold(entry); continue; }
        if (card?.state !== "sent") {
          await failDependent(entry);
          continue;
        }
      }
      const state = await retryHomeLock(() => readHomeState(home, { fs }));
      if (Math.max(state.transport.send_lanes?.[laneId] ?? 0, laneId === "data" ? Number(state.transport.commands_retry_at) || 0 : 0) > now().getTime()) break;
      if (entry.to?.some(id => state.members[id]?.state !== "confirmed" || state.members[id]?.unpair_reason != null) || [true, "1"].includes(state.transport.hub_deleted) || [true, "1"].includes(state.transport.hub_revoked)) {
        await change(entry.msg_id, { state: "failed", code: "target_revoked", relay_code: null, relay_status: null }, e => e.state === "pending"); continue;
      }
      const at = now().getTime();
      if (entry.pairing_id && !liveV1Request(state, entry, at)) {
        await change(entry.msg_id, { state: 'failed', code: 'pairing_access_cancelled', relay_code: null, relay_status: null }, e => e.state === 'pending'); continue;
      }
      if (oldName(entry)) {
        await change(entry.msg_id, { state: "failed", code: "send_failed" }, e => e.state === "pending" && (e.lease_until ?? 0) <= at); continue;
      }
      const bytes = Buffer.byteLength(entry.body), envelope = JSON.parse(entry.body);
      const cap = entry.kind === 'control' || envelope?.kind === 'control'
        ? isAccessEnvelope(envelope) ? MAX_ACCESS_ENVELOPE_BYTES : MAX_CONTROL_ENVELOPE_BYTES : 262144;
      if (bytes > cap) {
        await change(entry.msg_id, { state: 'failed', code: 'payload_too_large', relay_code: null, relay_status: null }, e => e.state === 'pending'); continue;
      }
      if (entry.order_keys?.some(key => heldKeys.has(key))) { hold(entry); continue; }
      let waiting;
      const claimed = await change(entry.msg_id, { lease_owner: owner, lease_until: at + timeoutMs + 15000, attempts: (entry.attempts ?? 0) + 1 }, e => {
        waiting = e.state === "pending";
        return waiting && nextAttemptAt(e) <= at
          && (e.retry_after_until ?? 0) <= at && (e.lease_until ?? 0) <= at && !oldName(e)
          && (!e.pairing_id || liveV1Request(readHomeState(home, { fs }), e, at))
          && !(e.order_keys && overtakes(e));
      });
      if (!claimed) { if (waiting) hold(entry); continue; }
      const owned = e => e.state === "pending" && e.lease_owner === owner;
      const controller = new AbortController(), timer = timers.setTimeout(() => controller.abort(), timeoutMs);
      let result;
      try {
        const timeout = new Promise((_, reject) => controller.signal.addEventListener("abort", () => reject({ code: "timeout", status: 0 }), { once: true }));
        result = await Promise.race([relay.postMessage(claimed.body, { attempts: 1, signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal, deadline: at + timeoutMs,
          ...(claimed.response_waits?.some(w => w.status_request) && { look: true }) }), timeout]);
        if (!Number.isSafeInteger(result?.seq) || result.seq < 0) throw { code: "invalid_response", status: 0 };
      } catch (err) {
        const limited = err.status === 429, failures = (claimed.failures ?? 0) + (limited ? 0 : 1);
        const retryable = limited || err.status === 0 || err.status >= 500 || ["timeout", "network_error"].includes(err.code) || signal?.aborted;
        const failedAt = now().getTime();
        const retryAt = failedAt + (retryable && Number.isFinite(err.retryAfterS) && err.retryAfterS >= 0 ? Math.min(MAX_RETRY_AFTER_S, err.retryAfterS) * 1000 : Math.min(60000, 1000 * 2 ** Math.min(failures, 10)));
        if (limited) await retryHomeLock(() => updateHomeState(home, s => {
          clearLaneWaits(s.transport, failedAt);
          s.transport.send_lanes ??= {};
          s.transport.send_lanes[laneId] = Math.max(s.transport.send_lanes[laneId] ?? 0, retryAt);
        }, { fs }));
        const failed = await change(entry.msg_id, { state: retryable && failures < maxAttempts ? "pending" : "failed", failures, ...relayCause(err), code: limited ? "rate_limited" : retryable ? "send_retry" : "send_failed",
          not_before: err.code === 'feature_off' && isTimestamp(err.details?.not_before) ? err.details.not_before : undefined,
          invited: err.code === 'feature_off' && err.details?.invited === true ? true : undefined,
          invite_after: err.code === 'feature_off' && isTimestamp(err.details?.invite_after) ? err.details.invite_after : undefined,
          next_attempt_at: retryAt, retry_after_until: limited ? retryAt : 0, lease_owner: null, lease_until: 0 }, owned);
        if (failed?.state === "failed") {
          for (const dependent of pending) if (dependent.depends_on === entry.msg_id) await failDependent(dependent);
        }
        break;
      } finally { timers.clearTimeout(timer); }
      await change(entry.msg_id, { state: "sent", seq: result.seq, sent_at: now().toISOString(), code: null, relay_code: null, relay_status: null,
        lease_owner: null, lease_until: 0, ...(entry.kind === "data" && !result.duplicate && { data_sent_at: at }) }, owned);
      await recoverWaits();
    }
  }
  async function recoverWaits() {
    const at = now().getTime();
    const sent = (await candidates()).filter(e => e.state === "sent" && (e.response_waits?.length || e.data_sent_at > at - RESPONSE_WAIT_MS));
    if (!sent.length) return sent;
    const activate = s => {
      const latestDataSend = Math.max(s.transport.last_data_send_at ?? -1, ...sent.map(e => e.data_sent_at ?? -1));
      if (latestDataSend >= 0) s.transport.last_data_send_at = latestDataSend;
      return activateResponseWaits(s, sent, at);
    };
    // Every pass of the receiver comes here, so an unchanged state must cost no lock and no write.
    const seen = await retryHomeLock(() => readHomeState(home, { fs })), before = JSON.stringify(seen);
    activate(seen);
    if (JSON.stringify(seen) === before) return sent;
    await retryHomeLock(() => updateHomeState(home, s => {
      const activated = activate(s);
      if (!activated.length) return;
      for (const { record } of iterateInbox(home, { fs, afterSeq: Math.min(...activated.map(w => w.inbox_after ?? -1)) })) {
        if (!committedInboxRecord(record, s)) continue;
        const correlations = activated.filter(w => record.from === w.member_id);
        for (const w of correlations) completeResponseWaits(s, w.member_id, w.public_key, record.inner, now().getTime(), record);
      }
    }, { fs }));
    return sent;
  }
  return {
    receipts: () => queue.list().map(sendReceipt),
    async flush({ signal } = {}) {
      await recoverRetryDeadlines();
      await recoverWaits();
      const lanes = [...new Set((await candidates()).filter(e => e.state === "pending").map(laneOf))];
      await Promise.all(lanes.map(id => {
        if (!active.has(id)) active.set(id, lane(id, signal).finally(() => active.delete(id)));
        return active.get(id);
      }));
      if ((await candidates()).filter(e => ["sent", "failed"].includes(e.state)).length > 100) await prune();
      if (privateStat(join(home, "outbox"), { fs, directory: true, optional: true })) syncDirectory(join(home, "outbox"), { fs });
    },
  };
}
