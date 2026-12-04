import { LocalStateError } from '../../../src/config.js';
import { isHubId, isMemberId, isPairingId, isUuidV7 } from '../../../src/ids.js';
import { isB64u } from '../../../src/encoding.js';
import { isPairChoice } from '../../../src/pair-code.js';
import { validInboxReplay } from '../../../src/inbox.js';
import { validPairingAccess, validV1Intent } from '../../../src/pairing-access.js';
import { validScopeRelease } from '../../../src/scope-release.js';
import { isRequestRef } from '../../../src/access-scope.js';

const RESPONSE_WAIT_MS = 900000;
const object = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const time = v => Number.isSafeInteger(v) && v >= 0;
const commandId = v => typeof v === 'string' && /^[A-Za-z0-9_.:-]{1,64}$/.test(v);
const version = v => Number.isSafeInteger(v) && v > 0;
const names = v => Array.isArray(v) && v.every((n, i) => typeof n === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(n) && (!i || v[i - 1] < n));
const responseWaitKey = w => JSON.stringify([w.kind, w.member_id, w.public_key, w.request_ref ?? w.command_id, w.version ?? null]);

function validResponseCorrelation(w) {
  if (!object(w) || !['access', 'diagnostics', 'command'].includes(w.kind) || !isMemberId(w.member_id) || !w.member_id.startsWith('m_dev_')
    || !isB64u(w.public_key, { length: 32 }) || !time(w.opened_at) || (w.inbox_after !== undefined && (!Number.isSafeInteger(w.inbox_after) || w.inbox_after < -1))) return false;
  if (w.kind === 'command') return commandId(w.command_id) && version(w.version) && w.expires_at === null
    && Object.keys(w).every(k => ['kind', 'member_id', 'public_key', 'opened_at', 'expires_at', 'inbox_after', 'command_id', 'version'].includes(k));
  return isRequestRef(w.request_ref) && time(w.expires_at) && (w.kind !== 'access' || (names(w.read) && names(w.write)
    && (w.large_access === undefined || w.large_access === true) && (w.pairing_id === undefined || isPairingId(w.pairing_id))
    && (w.msg_id === undefined || isUuidV7(w.msg_id))))
    && Object.keys(w).every(k => ['kind', 'member_id', 'public_key', 'opened_at', 'expires_at', 'inbox_after', 'request_ref',
      ...(w.kind === 'access' ? ['read', 'write', 'large_access', 'pairing_id', 'msg_id'] : [])].includes(k));
}


function validResponseWaits(waits) {
  return waits === undefined || (object(waits) && Object.entries(waits).every(([key, w]) => {
    if (!object(w) || !time(w.expires_at) || !['queued', 'sent'].includes(w.state)
      || (w.completed_at !== undefined && !time(w.completed_at))) return false;
    if (w.kind === 'pairing') return key === `pairing:${w.pairing_id}` && isPairingId(w.pairing_id) && time(w.opened_at)
      && isRequestRef(w.request_ref) && ((w.member_id === null && w.public_key === null) || (isMemberId(w.member_id) && isB64u(w.public_key, { length: 32 })))
      && Object.keys(w).every(k => ['kind', 'pairing_id', 'request_ref', 'member_id', 'public_key', 'state', 'opened_at', 'expires_at'].includes(k));
    const { state, completed_at, merged_into, ...correlation } = w;
    return (merged_into === undefined || (w.kind === 'access' && isRequestRef(merged_into) && merged_into !== w.request_ref))
      && key === responseWaitKey(w) && validResponseCorrelation({ ...correlation, expires_at: w.kind === 'command' ? null : w.expires_at });
  }));
}

function validCommandWaitDeadlines(deadlines) {
  return deadlines === undefined || (object(deadlines) && Object.entries(deadlines).every(([key, w]) =>
    object(w) && w.kind === 'command' && key === responseWaitKey(w) && time(w.expires_at)
    && w.expires_at === w.opened_at + RESPONSE_WAIT_MS && validResponseCorrelation({ ...w, expires_at: null })));
}

const corrupt = () => new LocalStateError("corrupt_state", "invalid thin home state");

export function validateHomeState(state) {
  if (!object(state) || state.version !== 1 || !object(state.identity) || !isHubId(state.identity.hub_id)
    || !isMemberId(state.identity.member_id) || !state.identity.member_id.startsWith("m_agent_")
    || !isB64u(state.identity.public_key, { length: 32 }) || !object(state.members) || !object(state.pairings) || !object(state.transport)) throw corrupt();
  if (Object.keys(state.identity).some(k => !["hub_id", "member_id", "public_key"].includes(k))) throw corrupt();
  const self = Object.hasOwn(state.members, state.identity.member_id) ? state.members[state.identity.member_id] : null;
  if (!self || self.state !== "self" || self.public_key !== state.identity.public_key || self.role !== "agent") throw corrupt();
  for (const [id, member] of Object.entries(state.members)) {
    if (!isMemberId(id) || !object(member) || member.member_id !== id || !isB64u(member.public_key, { length: 32 })
      || !["self", "joined", "confirmed", "rejected", "revoked"].includes(member.state)
      || !["device", "agent"].includes(member.role) || (member.state === "self" && id !== state.identity.member_id)
      || (member.pairing_id != null && !isPairingId(member.pairing_id))
      || (member.pick_failed !== undefined && member.pick_failed !== true)
      || (member.pair_proof != null && !isB64u(member.pair_proof, { length: 32 }))) throw corrupt();
    if (!validScopeRelease(member.scope_release)) throw corrupt();
    if (member.confirmation != null && (!object(member.confirmation) || !isUuidV7(member.confirmation.msg_id)
      || typeof member.confirmation.created_at !== "string" || !Number.isFinite(Date.parse(member.confirmation.created_at)))) throw corrupt();
  }
  for (const [id, pairing] of Object.entries(state.pairings)) {
    if (!isPairingId(id) || !object(pairing) || pairing.pairing_id !== id || !["pending", "completed", "expired"].includes(pairing.status)
      || !Number.isFinite(Date.parse(pairing.expires_at)) || !validPairingAccess(pairing) || !validV1Intent(pairing)
      || (pairing.version !== undefined && ![1, 2, 3].includes(pairing.version))
      || (pairing.pick_answer !== undefined && (pairing.version !== 3 || !isPairChoice(pairing.pick_answer)))
      || (pairing.pick_result !== undefined && (pairing.version !== 3 || pairing.pick_result !== "wrong"))) throw corrupt();
    if (pairing.requested_scope && pairing.member_id && (state.members[pairing.member_id]?.role !== 'device'
      || state.members[pairing.member_id].public_key !== pairing.public_key)) throw corrupt();
  }
  for (const key of ["cursor", "acked_seq"]) if (!Number.isSafeInteger(state.transport[key]) || state.transport[key] < 0) throw corrupt();
  if (state.transport.acked_seq > state.transport.cursor) throw corrupt();
  for (const pending of [state.transport.pending_ack, state.transport.poll_progress?.pending_ack]) {
    if (pending != null && (!object(pending) || !Number.isSafeInteger(pending.up_to_seq) || pending.up_to_seq < 0 || pending.up_to_seq > state.transport.cursor)) throw corrupt();
  }
  if (state.transport.poll_progress != null && !object(state.transport.poll_progress)) throw corrupt();
  for (const key of ["tracking_started_at", "last_poll_at", "last_ack_at", "retry_after_until", "retry_at", "next_poll_at"]) {
    const value = state.transport.poll_progress?.[key];
    if (value != null && (!Number.isSafeInteger(value) || value < 0)) throw corrupt();
  }
  if (!validInboxReplay(state.transport)) throw corrupt();
  if (!validResponseWaits(state.transport.response_waits) || !validCommandWaitDeadlines(state.transport.command_wait_deadlines)) throw corrupt();
  for (const w of Object.values(state.transport.response_waits ?? {})) {
    if (w.kind === 'pairing') {
      const row = state.pairings[w.pairing_id];
      if (!row?.requested_scope || row.requested_scope.request_ref !== w.request_ref || (row.member_id ?? null) !== w.member_id || (row.public_key ?? null) !== w.public_key) throw corrupt();
    }
  }
  for (const key of ['poll_retry_after_until', 'ack_retry_after_until', 'poll_attempt_at']) {
    const value = state.transport[key];
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) throw corrupt();
  }
  if (state.transport.poll_retry_due !== undefined && state.transport.poll_retry_due !== true) throw corrupt();
  const retry = state.transport.poll_retry_checkpoint;
  if (retry !== undefined && (!object(retry) || !Number.isSafeInteger(retry.attempted_at) || retry.attempted_at < 0
    || !['poll_floor', 'transient'].includes(retry.reason))) throw corrupt();
  if (state.migration != null && (!object(state.migration) || !/^[a-f0-9]{64}$/.test(state.migration.source_hash))) throw corrupt();
  delete state.transport.first_sync;
  return state;
}
