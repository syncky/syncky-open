import { CONFIRM_NUMBERS_NOTICE, confirmNumber } from './confirm-number.js';
import Ajv from 'ajv/dist/2020.js';
import { isB64u, isTimestamp } from './encoding.js';
import { isMemberId, isPairingId, isUuidV7 } from './ids.js';
import { isRequestRef } from './access-scope.js';
import { loadJson } from './protocol-files.js';
import { errorHint, LARGE_ACCESS_EXPIRED_NOTICE, V1_ACCESS_EXPIRED_NOTICE } from './error-guidance.js';
import { isHomeAction, isHomeLayoutOperation, validCardDiagnostics, validHomeResult } from './home-cards.js';

export const RESPONSE_WAIT_MS = 900000;
const PHONE_REPLY_GRACE_MS = 600000;
const AWAITING_USER_MS = 86400000 + PHONE_REPLY_GRACE_MS;
const MAX_COMMAND_HOLD_MS = 31 * 86400000;
export const commandWaitExpiry = (awaitingUserAt, heldUntil) =>
  heldUntil === undefined ? awaitingUserAt + AWAITING_USER_MS : heldUntil + PHONE_REPLY_GRACE_MS;
export const requestWaitExpiry = (original, phone) => Math.min(original, phone) + PHONE_REPLY_GRACE_MS;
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
    && (w.action === undefined || isHomeAction(w.action))
    && (w.status_request === undefined || w.action === 'home' && w.status_request === true)
    && (w.layout_request === undefined || w.action === 'home' && w.layout_request === true)
    && Object.keys(w).every(k => ['kind', 'member_id', 'public_key', 'opened_at', 'expires_at', 'inbox_after',
      'command_id', 'version', 'action', 'layout_request', 'status_request'].includes(k));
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
    const { awaiting_user_at, original_expires_at, phone_expires_at, state, completed_at, merged_into, outcome, held_until, ...correlation } = w;
    const requestHeld = w.kind !== 'command' && state === 'awaiting_user';
    if (requestHeld
      ? !time(awaiting_user_at) || !time(original_expires_at) || !time(phone_expires_at) || w.expires_at !== requestWaitExpiry(original_expires_at, phone_expires_at)
      : awaiting_user_at !== undefined || original_expires_at !== undefined || phone_expires_at !== undefined) return false;
    if (held_until !== undefined && (w.kind !== 'command' || state !== 'awaiting_user'
      || !Number.isSafeInteger(held_until) || w.expires_at !== commandWaitExpiry(undefined, held_until))) return false;
    return (merged_into === undefined || (w.kind === 'access' && isRequestRef(merged_into) && merged_into !== w.request_ref))
      && key === responseWaitKey(w) && validResponseCorrelation({ ...correlation, expires_at: w.kind === 'command' ? null : w.expires_at })
      && validCommandOutcome(w);
  }));
}

export function validCommandWaitDeadlines(deadlines) {
  return deadlines === undefined || (object(deadlines) && Object.entries(deadlines).every(([key, w]) => {
    if (!object(w) || w.kind !== 'command' || key !== responseWaitKey(w)) return false;
    const { awaiting_user_at, completed_at, outcome, held_until, ...correlation } = w;
    if ((awaiting_user_at !== undefined && !time(awaiting_user_at)) || (completed_at !== undefined && !time(completed_at))
      || (held_until !== undefined && (awaiting_user_at === undefined || !Number.isSafeInteger(held_until)))
      || !Number.isSafeInteger(w.expires_at)) return false;
    return w.expires_at === (awaiting_user_at === undefined ? w.opened_at + RESPONSE_WAIT_MS : commandWaitExpiry(awaiting_user_at, held_until))
      && validResponseCorrelation({ ...correlation, expires_at: null }) && validCommandOutcome(w);
  }));
}

export function responseCorrelations(inner, member, at, { largeAccess, pairingId, msgId } = {}) {
  const base = { member_id: member.member_id, public_key: member.public_key, opened_at: at };
  if (inner.v !== 1) return [];
  if (inner.type === 'commands' && Array.isArray(inner.commands)) return [...new Map(inner.commands.filter(c => commandId(c?.command_id) && version(c?.version))
    .map(c => {
      const action = c.op === 'action' && isHomeAction(c.type) ? c.type : undefined;
      const layoutRequest = action === 'home' && Array.isArray(c.changes) && c.changes.some(change => isHomeLayoutOperation(change?.op));
      const statusRequest = layoutRequest && c.changes.length === 1 && c.changes[0]?.op === 'status';
      const wait = { ...base, kind: 'command', command_id: c.command_id, version: c.version, expires_at: null,
        ...(action && { action }), ...(layoutRequest && { layout_request: true }), ...(statusRequest && { status_request: true }) };
      return [responseWaitKey(wait), wait];
    })).values()];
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
    else if (w.outcome && !waits[key] && !isHomeAction(w.action)) delete w.outcome;
  }
  const questions = state.transport.questions;
  if (questions) {
    for (const key of Object.keys(questions)) if (!state.transport.command_wait_deadlines?.[key]) delete questions[key];
    if (!Object.keys(questions).length) delete state.transport.questions;
  }
  const checked = state.transport.if_free_waits;
  if (checked) {
    for (const key of Object.keys(checked)) if (!waits[key]) delete checked[key];
    if (!Object.keys(checked).length) delete state.transport.if_free_waits;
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

// A card that the phone refused is not there, and removing it could take the card of another question with the same ID.
export function knownQuestion(transport, { card, ...question }, { member_id, public_key }) {
  const key = responseWaitKey({ kind: 'command', command_id: card, version: 1, member_id, public_key });
  const outcome = transport.command_wait_deadlines?.[key]?.outcome ?? transport.response_waits?.[key]?.outcome;
  return { ...question, ...(card && (outcome === undefined || outcome.status === 'applied') && { card }) };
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
      let held_until;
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
        // Beside the wait, because an older agent refuses a wait with a field it does not know.
        if (entry.question) (state.transport.questions ??= {})[key] ??= knownQuestion(state.transport, entry.question, correlation);
        const deadline = deadlines[key];
        if (correlation.action && deadline.action === undefined && deadline.opened_at === sentAt && deadline.inbox_after === correlation.inbox_after) {
          deadline.action = correlation.action;
          if (prior) prior.action = correlation.action;
        }
        if (deadline.completed_at !== undefined) continue;
        ({ opened_at, expires_at, held_until } = deadline);
        if (deadline.awaiting_user_at !== undefined) waitState = 'awaiting_user';
      }
      state.transport.response_waits ??= {};
      if ((expires_at > at || retainsExpiredWait({ ...correlation, expires_at }, at)) && !state.transport.response_waits[key]) {
        state.transport.response_waits[key] = { ...correlation, state: waitState, opened_at, expires_at, ...(held_until !== undefined && { held_until }) };
        if (entry.if_free_waits?.[key]) (state.transport.if_free_waits ??= {})[key] = true;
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
    for (const name of ['inner-sync', 'inner-diagnostics']) ajv.addSchema(loadJson(`schemas/${name}.schema.json`));
    const ref = (file, def) => ajv.compile({ $ref: `https://syncky.app/protocol/schemas/${file}.schema.json#/$defs/${def}` });
    validators = { access_reply: ref('inner-system', 'access_reply'), diagnostics_reply: ref('inner-system', 'diagnostics_reply'),
      request_status: system.$defs?.request_status ? ref('inner-system', 'request_status') : undefined,
      diagnostics: ref('inner-diagnostics', 'diagnostics'), ack: ref('inner-sync', 'ack') };
  }
  return validators[type]?.(inner) ?? false;
}

function validCommandOutcome({ kind, action, command_id, version, completed_at, outcome }) {
  if (outcome === undefined) return true;
  if (kind !== 'command' || completed_at === undefined || !object(outcome)
      || outcome.status === 'awaiting_user' || Object.keys(outcome).some(k => !['status', 'reason', 'detail', 'card'].includes(k))) return false;
  const { card, ...ack } = outcome;
  return valid('ack', { command_id, version, ...ack })
    && (card === undefined || (action === 'card' && validCardDiagnostics(card, ack.status)));
}

const sameCommand = (a, b) => a.command_id === b.command_id && a.member_id === b.member_id && a.public_key === b.public_key;
const beforeSend = (w, record) => record && ((record.public_key !== undefined && record.public_key !== w.public_key)
  || (w.inbox_after !== undefined ? (record.cursor ?? record.seq) <= w.inbox_after
    : (record.accepted_at ?? Date.parse(record.received_at)) < w.opened_at));

export function sentCommand(transport, member, { command_id, version }, outboxEntries) {
  const key = responseWaitKey({ kind: 'command', command_id, version, member_id: member.member_id, public_key: member.public_key });
  // The relay can have taken a request whose outbox entry is still pending or has failed.
  return transport.command_wait_deadlines?.[key] !== undefined || transport.response_waits?.[key] !== undefined
    || outboxEntries().some(entry => entry.response_waits?.some(wait => responseWaitKey(wait) === key));
}

export function commandResult(transport, member, command, inbox) {
  const { command_id, version } = command;
  const key = responseWaitKey({ kind: 'command', command_id, version, member_id: member.member_id, public_key: member.public_key });
  const deadline = transport.command_wait_deadlines?.[key];
  const wait = transport.response_waits?.[key] ?? deadline;
  if (isHomeAction(command.type)) return countedActionResult(wait, member, command, inbox, deadline?.awaiting_user_at !== undefined);
  if (!wait?.outcome) return;
  if (wait.outcome.status !== 'applied') {
    return { state: wait.outcome.detail === 'expired' ? 'expired' : 'refused', outcome: wait.outcome };
  }
  if (command.type === 'reminder') return { state: 'applied', outcome: wait.outcome };
  let afterSeq = wait.inbox_after ?? -1;
  for (;;) {
    const page = inbox.readPage({ member: member.member_id, type: 'question_answer', afterSeq, limit: 1000 }, { snapshot: true });
    for (const record of page.records) {
      const answer = record.inner;
      if (beforeSend(wait, record) || answer.command_id !== command_id || answer.version !== version) continue;
      if (answer.option ? command.options?.[answer.option.index - 1] !== answer.option.label : !command.text_reply) continue;
      return { state: 'answered', answer, outcome: wait.outcome };
    }
    if (!page.has_more || page.next_after_seq <= afterSeq) return;
    afterSeq = page.next_after_seq;
  }
}

function countedActionResult(wait, member, command, inbox, wasAwaiting) {
  if (wait?.action !== command.type) return;
  if (!wait.outcome) return wait.state === 'awaiting_user' ? { state: 'waiting' } : undefined;
  const { outcome } = wait;
  if (command.type === 'card') {
    const state = outcome.status !== 'applied' ? 'refused' : outcome.card?.clipped?.length ? 'clipped'
      : outcome.card?.partial ? 'partial' : 'ok';
    const { clipped, warnings, partial, slow_down } = outcome.card ?? {};
    return { state, outcome, ...(clipped && { clipped }), ...(warnings && { warnings }), ...(partial && { partial }), ...(slow_down && { slow_down }) };
  }
  const finalDetail = ['declined', 'expired', 'conflict', 'withdrawn', 'replaced', 'closed'].includes(outcome.detail);
  const state = outcome.status === 'applied' ? 'result_pending' : finalDetail ? outcome.detail : 'refused';
  if (outcome.status !== 'applied' && !['refused', 'conflict'].includes(outcome.detail)) {
    return { state, outcome,
      ...(outcome.detail === 'unknown_change' && wait.layout_request && { layout_request: true }),
      ...(outcome.detail === 'paused' && wait.status_request && { status_request: true }) };
  }
  let afterSeq = wait.inbox_after ?? -1;
  for (;;) {
    const page = inbox.readPage({ member: member.member_id, type: 'home_result', afterSeq, limit: 1000 }, { snapshot: true });
    for (const record of page.records) {
      const result = record.inner;
      if (record.kind !== 'data' || record.from !== member.member_id || record.public_key !== member.public_key
          || beforeSend(wait, record) || result?.command_id !== command.command_id || result.version !== command.version
          || !validHomeResult(result)) continue;
      if (outcome.status === 'applied' && result.decided) {
        return { state: result.decided === 'user' ? 'allowed' : 'applied', outcome, result };
      }
      if (outcome.status === 'rejected' && result.failed && (outcome.detail === 'conflict') === (result.revision !== undefined)) {
        return { state, outcome, result, ...(wasAwaiting && { was_awaiting_user: true }) };
      }
    }
    if (!page.has_more || page.next_after_seq <= afterSeq) return { state, outcome };
    afterSeq = page.next_after_seq;
  }
}

function completeCommandWaits(state, memberId, publicKey, acks, at, record) {
  const latest = new Map();
  for (const ack of acks) {
    if (!object(ack) || !version(ack.version)) continue;
    const { held_until, card, ...rest } = ack;
    if (!valid('ack', rest)) continue;
    const previous = latest.get(rest.command_id)?.ack;
    if (!previous || rest.version > previous.version || (rest.version === previous.version && rest.status !== 'awaiting_user')) {
      latest.set(rest.command_id, { ack: rest, heldUntil: held_until,
        card: validCardDiagnostics(card, rest.status) ? card : undefined });
    }
  }
  if (!latest.size) return;
  const waits = state.transport.response_waits ?? {}, deadlines = state.transport.command_wait_deadlines ?? {};
  for (const [key, w] of Object.entries({ ...deadlines, ...waits })) {
    if (w.kind !== 'command' || w.member_id !== memberId || w.public_key !== publicKey || beforeSend(w, record)) continue;
    const { ack, heldUntil, card } = latest.get(w.command_id) ?? {};
    if (!ack || ack.version < w.version) continue;
    if (ack.version === w.version && (w.completed_at !== undefined || deadlines[key]?.completed_at !== undefined)) continue;
    const { state: waitState, completed_at, outcome, awaiting_user_at, held_until, ...correlation } = w;
    const deadline = deadlines[key] ??= { ...correlation, expires_at: w.opened_at + RESPONSE_WAIT_MS };
    state.transport.command_wait_deadlines = deadlines;
    if (ack.version > w.version) {
      deadline.completed_at ??= at;
      delete waits[key];
    } else if (ack.status !== 'awaiting_user') {
      deadline.completed_at = at;
      if (ack.status !== 'applied') {
        for (const question of Object.values(state.transport.questions ?? {})) if (question.card === w.command_id) delete question.card;
      }
      const originalExpiry = w.opened_at + RESPONSE_WAIT_MS;
      const wasAwaiting = deadline.awaiting_user_at !== undefined || waitState === 'awaiting_user';
      // The first ack of a question can be its last and come hours later; its outcome must still be readable then.
      const expires_at = wasAwaiting || state.transport.questions?.[key] ? Math.max(originalExpiry, at + RESPONSE_WAIT_MS) : originalExpiry;
      if (expires_at > at || isHomeAction(w.action)) {
        const { status, reason, detail } = ack;
        deadline.outcome = { status, ...(reason !== undefined && { reason }), ...(detail !== undefined && { detail }),
          ...(w.action === 'card' && card && { card }) };
      }
      if (expires_at > at) {
        const wait = waits[key] ??= correlation;
        delete wait.held_until;
        Object.assign(wait, { state: 'sent', expires_at, completed_at: at, outcome: deadline.outcome });
        state.transport.response_waits = waits;
      }
    } else {
      deadline.awaiting_user_at ??= record?.accepted_at ?? at;
      if (isTimestamp(heldUntil)) deadline.held_until = Math.min(Date.parse(heldUntil), deadline.awaiting_user_at + MAX_COMMAND_HOLD_MS);
      deadline.expires_at = commandWaitExpiry(deadline.awaiting_user_at, deadline.held_until);
      if (deadline.expires_at > at) {
        const { awaiting_user_at, ...held } = deadline;
        waits[key] = { ...held, state: 'awaiting_user' };
        state.transport.response_waits = waits;
      } else delete waits[key];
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

const fastPollWaitStart = (wait, dataSent) => wait.kind === 'command' ? wait.opened_at : Math.max(wait.opened_at, dataSent ?? -1);

export function latestFastPollWaitStart(state, at, { controlSends = true } = {}) {
  const dataSent = state.transport.last_data_send_at;
  let latest = -1;
  for (const wait of Object.values(state.transport.response_waits ?? {})) {
    if (wait.kind === 'pairing' || wait.opened_at > at || wait.expires_at <= at || !unanswered(wait)) continue;
    const sent = !controlSends && wait.kind !== 'command' ? dataSent : fastPollWaitStart(wait, dataSent);
    if (sent <= at && at < sent + RESPONSE_WAIT_MS) latest = Math.max(latest, sent);
  }
  return latest;
}

export function responseWaitUntil(state) {
  let until = 0;
  for (const wait of Object.values(state.transport.response_waits ?? {})) {
    if (!unanswered(wait)) continue;
    const expires = wait.kind === 'pairing' ? wait.expires_at
      : Math.min(wait.expires_at, fastPollWaitStart(wait, state.transport.last_data_send_at) + RESPONSE_WAIT_MS);
    until = Math.max(until, expires);
  }
  return until;
}

export function responseWaitView(w, at, ifFree = false, identity) {
  const view = Object.fromEntries(['kind', 'member_id', 'msg_id', 'state', 'opened_at', 'expires_at', 'held_until', 'completed_at', 'command_id', 'version', 'outcome']
    .filter(k => w[k] !== undefined).map(k => [k, w[k]]));
  if (w.kind === 'command' && identity?.hub_id && identity.member_id) {
    view.confirm_number = confirmNumber({ hubId: identity.hub_id, from: identity.member_id, commandId: w.command_id, version: w.version });
    if (view.state === 'awaiting_user') view.notice = CONFIRM_NUMBERS_NOTICE;
  }
  if (['unsupported_on_device', 'declined', 'bad_expires_at', 'expired', 'slot_taken', 'read_off', 'empty', 'too_long', 'unsupported_text'].includes(w.outcome?.detail)) view.notice = errorHint(w.outcome.reason, w.outcome.detail);
  if (ifFree && w.outcome?.reason === 'invalid' && w.outcome.detail === 'unexpected_field') {
    view.notice = errorHint('action_unavailable', 'busy_unsupported');
  }
  if (keepsAccessOutcome(w) && unanswered(w) && w.expires_at <= at) {
    view.state = 'no_reply';
    view.notice = w.large_access ? LARGE_ACCESS_EXPIRED_NOTICE : V1_ACCESS_EXPIRED_NOTICE;
    if (w.large_access && w.pairing_id) view.follow_up = 'This access request was sent after fingerprint confirmation. Ask for explicit owner approval before sending another request.';
  }
  return view;
}
