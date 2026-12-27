import { readFileSync } from 'node:fs';
import Ajv from 'ajv/dist/2020.js';
import { isB64u, isTimestamp } from '../../../src/encoding.js';
import { isMemberId, isPairingId, isUuidV7 } from '../../../src/ids.js';
import { isRequestRef } from '../../../src/access-scope.js';
import { loadJson } from '../../../src/protocol-files.js';
import { errorHint, LARGE_ACCESS_EXPIRED_NOTICE, V1_ACCESS_EXPIRED_NOTICE } from '../../../src/error-guidance.js';

export const RESPONSE_WAIT_MS = 900000;
const AWAITING_USER_MS = 86400000 + 600000;
export const requestWaitExpiry = (original, phone) => Math.min(original, phone) + 600000;
const requestKind = { access_request: 'access', diagnostics_request: 'diagnostics' };
const ACCESS_OUTCOME_RETENTION_MS = 7 * 86400000;
const keepsAccessOutcome = w => w.kind === 'access' && (w.large_access || w.pairing_id);
const retainsExpiredWait = (w, at) => keepsAccessOutcome(w) && w.expires_at + ACCESS_OUTCOME_RETENTION_MS > at;
const object = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const time = v => Number.isSafeInteger(v) && v >= 0;
const commandId = v => typeof v === 'string' && /^[A-Za-z0-9_.:-]{1,64}$/.test(v);
const version = v => Number.isSafeInteger(v) && v > 0;
const names = v => Array.isArray(v) && v.every((n, i) => typeof n === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(n) && (!i || v[i - 1] < n));
export const responseWaitKey = w => JSON.stringify([w.kind, w.member_id, w.public_key, w.request_ref ?? w.command_id, w.version ?? null]);

export function validResponseCorrelation(w) {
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

export function validResponseWaits(waits) {
  return waits === undefined || (object(waits) && Object.entries(waits).every(([key, w]) => {
    if (!object(w) || !time(w.expires_at) || (w.completed_at !== undefined && !time(w.completed_at))) return false;
    if (!['queued', 'sent', 'awaiting_user'].includes(w.state) || (w.state === 'awaiting_user' && w.completed_at !== undefined)) return false;
    if (w.kind === 'pairing') return key === `pairing:${w.pairing_id}` && isPairingId(w.pairing_id) && time(w.opened_at)
      && isRequestRef(w.request_ref) && ((w.member_id === null && w.public_key === null) || (isMemberId(w.member_id) && isB64u(w.public_key, { length: 32 })))
      && w.state !== 'awaiting_user'
      && Object.keys(w).every(k => ['kind', 'pairing_id', 'request_ref', 'member_id', 'public_key', 'state', 'opened_at', 'expires_at'].includes(k));
    const { awaiting_user_at, original_expires_at, phone_expires_at, state, completed_at, merged_into, outcome, ...correlation } = w;
    const requestHeld = w.kind !== 'command' && state === 'awaiting_user';
    if (requestHeld
      ? !time(awaiting_user_at) || !time(original_expires_at) || !time(phone_expires_at) || w.expires_at !== requestWaitExpiry(original_expires_at, phone_expires_at)
      : awaiting_user_at !== undefined || original_expires_at !== undefined || phone_expires_at !== undefined) return false;
    return (merged_into === undefined || (w.kind === 'access' && isRequestRef(merged_into) && merged_into !== w.request_ref))
      && key === responseWaitKey(w) && validResponseCorrelation({ ...correlation, expires_at: w.kind === 'command' ? null : w.expires_at })
      && validCommandOutcome(w);
  }));
}

export function validCommandWaitDeadlines(deadlines) {
  return deadlines === undefined || (object(deadlines) && Object.entries(deadlines).every(([key, w]) => {
    if (!object(w) || w.kind !== 'command' || key !== responseWaitKey(w)) return false;
    const { awaiting_user_at, completed_at, outcome, ...correlation } = w;
    return (awaiting_user_at === undefined || time(awaiting_user_at)) && (completed_at === undefined || time(completed_at))
      && time(w.expires_at) && w.expires_at === (awaiting_user_at === undefined ? w.opened_at + RESPONSE_WAIT_MS : awaiting_user_at + AWAITING_USER_MS)
      && validResponseCorrelation({ ...correlation, expires_at: null }) && validCommandOutcome(w);
  }));
}

export function responseCorrelations(inner, member, at, { largeAccess, pairingId, msgId } = {}) {
  const base = { member_id: member.member_id, public_key: member.public_key, opened_at: at };
  if (inner.v !== 1) return [];
  if (inner.type === 'commands' && Array.isArray(inner.commands)) return [...new Map(inner.commands.filter(c => commandId(c?.command_id) && version(c?.version))
    .map(c => { const w = { ...base, kind: 'command', command_id: c.command_id, version: c.version, expires_at: null }; return [responseWaitKey(w), w]; })).values()];
  if (!['access_request', 'diagnostics_request'].includes(inner.type) || !isRequestRef(inner.request_ref) || !isTimestamp(inner.expires_at) || !isTimestamp(inner.created_at)) return [];
  const w = { ...base, kind: inner.type === 'access_request' ? 'access' : 'diagnostics', request_ref: inner.request_ref, expires_at: Date.parse(inner.expires_at),
    ...(inner.type === 'access_request' && { read: inner.read, write: inner.write,
      ...(largeAccess && { large_access: true }), ...(pairingId && { pairing_id: pairingId }), ...((largeAccess || pairingId) && { msg_id: msgId }) }) };
  return validResponseCorrelation(w) ? [w] : [];
}

export function maintainResponseWaits(state, at) {
  const before = JSON.stringify(state.transport.response_waits), previous = state.transport.response_waits ?? {}, waits = state.transport.response_waits ?? {};
  const deadlinesBefore = JSON.stringify(state.transport.command_wait_deadlines);
  const pairingOpened = Object.fromEntries(Object.entries(previous).filter(([, w]) => w.kind === 'pairing').map(([key, w]) => [key, w.opened_at]));
  const hubGone = [true, '1'].includes(state.transport.hub_revoked) || [true, '1'].includes(state.transport.hub_deleted);
  for (const [key, w] of Object.entries(waits)) {
    const m = state.members[w.member_id];
    if (w.kind === 'pairing' || (w.expires_at <= at && !retainsExpiredWait(w, at)) || hubGone || !m
      || m.public_key !== w.public_key || m.state !== 'confirmed' || m.unpair_reason != null
      || (w.pairing_id && (m.pairing_id !== w.pairing_id || state.pairings[w.pairing_id]?.v1_cancelled))) delete waits[key];
  }
  const expired = Object.entries(waits).filter(([, w]) => w.expires_at <= at).sort(([, a], [, b]) => b.expires_at - a.expires_at);
  for (const [key] of expired.slice(100)) delete waits[key];
  for (const [key, w] of Object.entries(state.transport.command_wait_deadlines ?? {})) {
    const m = state.members[w.member_id];
    if (hubGone || !m || m.public_key !== w.public_key || m.state !== 'confirmed' || m.unpair_reason) delete state.transport.command_wait_deadlines[key];
    else if (w.outcome && !waits[key]) delete w.outcome;
  }
  for (const row of Object.values(state.pairings)) {
    if (hubGone || row.access?.state !== 'awaiting' || Date.parse(row.access.deadline_at) <= at) continue;
    const m = state.members[row.member_id];
    if (row.member_id && (!m || m.public_key !== row.public_key || !['joined', 'confirmed'].includes(m.state) || m.unpair_reason)) continue;
    waits[`pairing:${row.pairing_id}`] = { kind: 'pairing', pairing_id: row.pairing_id, request_ref: row.requested_scope.request_ref,
      member_id: row.member_id ?? null, public_key: row.public_key ?? null, state: row.member_id ? 'sent' : 'queued',
      opened_at: pairingOpened[`pairing:${row.pairing_id}`] ?? at, expires_at: Date.parse(row.access.deadline_at) };
  }
  if (before !== undefined || Object.keys(waits).length) state.transport.response_waits = waits;
  return before !== JSON.stringify(state.transport.response_waits) || deadlinesBefore !== JSON.stringify(state.transport.command_wait_deadlines);
}

export function activateResponseWaits(state, entries, at) {
  const seen = new Set(), activated = [];
  for (const entry of entries.filter(e => e.state === 'sent').sort((a, b) => Date.parse(a.sent_at) - Date.parse(b.sent_at))) {
    const sentAt = Date.parse(entry.sent_at);
    if (!time(sentAt)) continue;
    for (const correlation of entry.response_waits ?? []) {
      const key = responseWaitKey(correlation);
      if (seen.has(key)) continue;
      seen.add(key);
      let opened_at = sentAt, expires_at = correlation.expires_at ?? sentAt + RESPONSE_WAIT_MS, waitState = 'sent';
      if (correlation.kind === 'command') {
        const deadlines = state.transport.command_wait_deadlines ??= {}, prior = state.transport.response_waits?.[key];
        if (!deadlines[key]) {
          const related = Object.entries({ ...state.transport.response_waits, ...deadlines }).filter(([, w]) => sameCommand(correlation, w));
          opened_at = prior?.opened_at ?? sentAt;
          const deadline = deadlines[key] = { ...correlation, opened_at, expires_at: opened_at + RESPONSE_WAIT_MS };
          if (related.some(([, w]) => w.version > correlation.version)) {
            deadline.completed_at = at;
            delete state.transport.response_waits?.[key];
            continue;
          }
          for (const [olderKey, w] of related) {
            if (w.version >= correlation.version) continue;
            if (deadlines[olderKey]) deadlines[olderKey].completed_at ??= at;
            delete state.transport.response_waits?.[olderKey];
          }
          if (prior?.completed_at !== undefined) deadline.completed_at = prior.completed_at;
          if (!prior) activated.push(correlation);
        }
        const deadline = deadlines[key];
        if (deadline.completed_at !== undefined) continue;
        ({ opened_at, expires_at } = deadline);
        if (deadline.awaiting_user_at !== undefined) waitState = 'awaiting_user';
      }
      state.transport.response_waits ??= {};
      if ((expires_at > at || retainsExpiredWait({ ...correlation, expires_at }, at)) && !state.transport.response_waits[key]) {
        state.transport.response_waits[key] = { ...correlation, state: waitState, opened_at, expires_at };
        if (correlation.kind !== 'command') activated.push(correlation);
      }
    }
  }
  maintainResponseWaits(state, at);
  return activated;
}

let validators;
function valid(type, inner) {
  if (!validators) {
    const ajv = new Ajv({ strict: false, validateFormats: false });
    const system = loadJson('schemas/inner-system.schema.json');
    ajv.addSchema(system);
    ajv.addSchema(loadJson('schemas/inner-diagnostics.schema.json'));
    ajv.addSchema(JSON.parse(readFileSync(new URL('inner-sync.schema.json', import.meta.url), 'utf8')));
    const ref = (file, def) => ajv.compile({ $ref: `https://syncky.app/protocol/schemas/${file}.schema.json#/$defs/${def}` });
    validators = { access_reply: ref('inner-system', 'access_reply'), diagnostics_reply: ref('inner-system', 'diagnostics_reply'),
      request_status: system.$defs?.request_status ? ref('inner-system', 'request_status') : undefined,
      diagnostics: ref('inner-diagnostics', 'diagnostics'), ack: ref('inner-sync', 'ack') };
  }
  return validators[type]?.(inner) ?? false;
}

function validCommandOutcome({ kind, command_id, version, completed_at, outcome }) {
  return outcome === undefined || (kind === 'command' && completed_at !== undefined && object(outcome)
    && outcome.status !== 'awaiting_user' && Object.keys(outcome).every(k => ['status', 'reason', 'detail'].includes(k))
    && valid('ack', { command_id, version, ...outcome }));
}

const sameCommand = (a, b) => a.command_id === b.command_id && a.member_id === b.member_id && a.public_key === b.public_key;
const beforeSend = (w, record) => record && ((record.public_key !== undefined && record.public_key !== w.public_key)
  || (w.inbox_after !== undefined ? (record.cursor ?? record.seq) <= w.inbox_after
    : (record.accepted_at ?? Date.parse(record.received_at)) < w.opened_at));

function completeCommandWaits(state, memberId, publicKey, acks, at, record) {
  const latest = new Map();
  for (const ack of acks) {
    if (!version(ack?.version) || !valid('ack', ack)) continue;
    const previous = latest.get(ack.command_id);
    if (!previous || ack.version > previous.version || (ack.version === previous.version && ack.status !== 'awaiting_user')) {
      latest.set(ack.command_id, ack);
    }
  }
  if (!latest.size) return;
  const waits = state.transport.response_waits ?? {}, deadlines = state.transport.command_wait_deadlines ?? {};
  for (const [key, w] of Object.entries({ ...deadlines, ...waits })) {
    if (w.kind !== 'command' || w.member_id !== memberId || w.public_key !== publicKey || beforeSend(w, record)) continue;
    const ack = latest.get(w.command_id);
    if (!ack || ack.version < w.version) continue;
    if (ack.version === w.version && (w.completed_at !== undefined || deadlines[key]?.completed_at !== undefined)) continue;
    const { state: waitState, completed_at, outcome, awaiting_user_at, ...correlation } = w;
    const deadline = deadlines[key] ??= { ...correlation, expires_at: w.opened_at + RESPONSE_WAIT_MS };
    state.transport.command_wait_deadlines = deadlines;
    if (ack.version > w.version) {
      deadline.completed_at ??= at;
      delete waits[key];
    } else if (ack.status !== 'awaiting_user') {
      deadline.completed_at = at;
      const originalExpiry = w.opened_at + RESPONSE_WAIT_MS;
      const wasAwaiting = deadline.awaiting_user_at !== undefined || waitState === 'awaiting_user';
      const expires_at = wasAwaiting ? Math.max(originalExpiry, at + RESPONSE_WAIT_MS) : originalExpiry;
      if (expires_at > at) {
        const { status, reason, detail } = ack;
        deadline.outcome = { status, ...(reason !== undefined && { reason }), ...(detail !== undefined && { detail }) };
        Object.assign(waits[key] ??= correlation, { state: 'sent', expires_at, completed_at: at, outcome: deadline.outcome });
        state.transport.response_waits = waits;
      }
    } else {
      deadline.awaiting_user_at ??= record?.accepted_at ?? at;
      deadline.expires_at = deadline.awaiting_user_at + AWAITING_USER_MS;
      if (deadline.expires_at > at) {
        const { awaiting_user_at, ...held } = deadline;
        waits[key] = { ...held, state: 'awaiting_user' };
        state.transport.response_waits = waits;
      }
    }
  }
}

function markRequestAwaiting(state, memberId, publicKey, inner, at, record) {
  if (record?.kind !== undefined && record.kind !== 'control') return;
  if (inner.status !== 'awaiting_user' || !isTimestamp(inner.expires_at) || !valid('request_status', inner)) return;
  const key = responseWaitKey({ kind: requestKind[inner.request], member_id: memberId, public_key: publicKey, request_ref: inner.request_ref });
  const wait = state.transport.response_waits?.[key];
  if (wait?.state !== 'sent' || wait.completed_at !== undefined || wait.merged_into || beforeSend(wait, record)) return;
  const phoneExpiry = Date.parse(inner.expires_at);
  const expiresAt = requestWaitExpiry(wait.expires_at, phoneExpiry);
  const receivedAt = record?.accepted_at ?? at;
  if (expiresAt <= receivedAt) return;
  Object.assign(wait, { state: 'awaiting_user', awaiting_user_at: receivedAt,
    original_expires_at: wait.expires_at, phone_expires_at: phoneExpiry, expires_at: expiresAt });
}

function finishRequestWait(wait) {
  if (wait.state !== 'awaiting_user') return;
  wait.state = 'sent';
  delete wait.awaiting_user_at;
  delete wait.original_expires_at;
  delete wait.phone_expires_at;
}

export function completeResponseWaits(state, memberId, publicKey, inner, at, record) {
  if (state.members[memberId]?.state !== 'confirmed' || state.members[memberId].public_key !== publicKey || inner.v !== 1) return;
  if (inner.type === 'request_status') {
    markRequestAwaiting(state, memberId, publicKey, inner, at, record);
    return;
  }
  if (inner.type === 'sync' && Array.isArray(inner.acks)) completeCommandWaits(state, memberId, publicKey, inner.acks, at, record);
  const waits = Object.values(state.transport.response_waits ?? {});
  const accessReply = inner.type === 'access_reply' && valid(inner.type, inner);
  for (const w of waits) {
    if (w.kind === 'pairing' || w.kind === 'command' || w.member_id !== memberId || w.public_key !== publicKey || !unanswered(w)
      || ((w.state === 'awaiting_user' || keepsAccessOutcome(w)) && (record?.accepted_at ?? at) >= w.expires_at)) continue;
    if (beforeSend(w, record)) continue;
    let matched = false;
    if (w.kind === 'access' && accessReply) {
      if (inner.outcome === 'merged' && inner.request_ref === w.request_ref) {
        const root = waits.find(r => r.kind === 'access' && r.member_id === memberId && r.public_key === publicKey && r.request_ref === inner.merged_into);
        if (inner.merged_into === w.request_ref || (w.merged_into && w.merged_into !== inner.merged_into) || root?.merged_into
          || waits.some(r => r.kind === 'access' && r.member_id === memberId && r.public_key === publicKey && r.merged_into === w.request_ref)
          || Object.values(state.pairings).some(p => p.requested_scope?.request_ref === inner.merged_into)
          || !['read', 'write'].every(side => inner[side].every(item => w[side].includes(item.type)))) continue;
        w.merged_into = inner.merged_into;
        const originalExpiry = w.original_expires_at ?? w.expires_at;
        w.expires_at = Math.min(originalExpiry, root?.expires_at ?? originalExpiry);
        finishRequestWait(w);
        if (root?.completed_at !== undefined) w.completed_at = root.completed_at;
        continue;
      }
      const terminal = ['resolved', 'expired'].includes(inner.outcome);
      const own = inner.request_ref === w.request_ref && !w.merged_into;
      const alias = terminal && inner.merged_refs?.includes(w.request_ref) && (!w.merged_into || w.merged_into === inner.request_ref);
      matched = inner.outcome !== 'merged' && (own || alias);
      if (matched && ['resolved', 'filtered'].includes(inner.outcome)) matched = ['read', 'write'].every(side =>
        w[side].every(type => inner[side].some(item => item.type === type))
        && (inner.merged_refs?.length || inner[side].length === w[side].length));
    }
    if (w.kind === 'diagnostics' && ['diagnostics', 'diagnostics_reply'].includes(inner.type) && inner.request_ref === w.request_ref) matched = valid(inner.type, inner);
    // Recovery must not reopen a completed correlation before its original expiry.
    if (matched) {
      finishRequestWait(w);
      w.completed_at = at;
    }
  }
  maintainResponseWaits(state, at);
}

const unanswered = w => w.completed_at === undefined && (w.state === 'sent' || w.state === 'awaiting_user' || w.kind === 'pairing');
export const hasResponseWait = (state, at = 0) => Object.values(state.transport.response_waits ?? {}).some(w => w.expires_at > at && unanswered(w));

export function latestFastPollWaitStart(state, at) {
  const dataSent = state.transport.last_data_send_at;
  let latest = -1;
  for (const wait of Object.values(state.transport.response_waits ?? {})) {
    if (wait.kind === 'pairing' || wait.opened_at > at || wait.expires_at <= at || !unanswered(wait)) continue;
    const sent = wait.kind === 'command' ? wait.opened_at : dataSent;
    if (sent <= at && at < sent + RESPONSE_WAIT_MS) latest = Math.max(latest, sent);
  }
  return latest;
}

export function responseWaitUntil(state) {
  let until = 0;
  for (const wait of Object.values(state.transport.response_waits ?? {})) {
    if (!unanswered(wait)) continue;
    const sent = wait.kind === 'command' ? wait.opened_at : state.transport.last_data_send_at ?? -Infinity;
    const expires = wait.kind === 'pairing' ? wait.expires_at : Math.min(wait.expires_at, sent + RESPONSE_WAIT_MS);
    until = Math.max(until, expires);
  }
  return until;
}

export function responseWaitView(w, at) {
  const view = Object.fromEntries(['kind', 'member_id', 'msg_id', 'state', 'opened_at', 'expires_at', 'completed_at', 'command_id', 'version', 'outcome']
    .filter(k => w[k] !== undefined).map(k => [k, w[k]]));
  if (w.outcome?.detail === 'unsupported_on_device') view.notice = errorHint(w.outcome.reason, w.outcome.detail);
  if (keepsAccessOutcome(w) && unanswered(w) && w.expires_at <= at) {
    view.state = 'no_reply';
    view.notice = w.large_access ? LARGE_ACCESS_EXPIRED_NOTICE : V1_ACCESS_EXPIRED_NOTICE;
    if (w.large_access && w.pairing_id) view.follow_up = 'This access request was sent after fingerprint confirmation. Ask for explicit owner approval before sending another request.';
  }
  return view;
}
