import nodeFs from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { LocalStateError } from "./config.js";
import { isHubId, isMemberId, isPairingId, isUuidV7, uuidv7Timestamp } from "./ids.js";
import { validLastSync } from "./sync-run.js";
import { isMessageSeq } from "./transport-time.js";
import { isB64u } from "./encoding.js";
import { isPairChoice } from "./pair-code.js";
import { atomicPrivateWrite, parsePrivateJson, privateDirectory, privateStat, readPrivateFile, removePrivateFile, syncDirectory, syncPrivateFile, withHomeLock } from "./protected-files.js";
import { rewriteInbox, iterateInbox, inboxMetadata, inboxCursor, validInboxReplay } from "./inbox.js";
import { validPairingAccess, validV1Intent } from './pairing-access.js';
import { validScopeRelease } from './scope-release.js';
import { reportedTargetIds, validCardDocumentsCapability, validCardVarsCapability, validCardCallCapability, validCardLive, validCardLimitsCapability, validCardPagesCapability, validCardsCapability, validHomeStacksCapability, validReportedActions } from './action-availability.js';
import { isNameRevision, validNameSent, validPendingAgentName } from './agent-name.js';
import { isCardId, isHomeAction, isHomeCommandId } from './home-cards.js';
import { validResponseCorrelation, validResponseWaits, validCommandWaitDeadlines, maintainResponseWaits, RESPONSE_WAIT_MS, responseWaitKey, commandWaitExpiry, requestWaitExpiry } from "./response-waits.js";

export const STATE_FILE = "state.json";
export const MIGRATION_FILE = "migration.json";
export const LEGACY_FILES = ["agent.db", "diagnostics.db", "access.db"].flatMap(n => [n, `${n}-wal`, `${n}-shm`]);
const object = v => v !== null && typeof v === "object" && !Array.isArray(v);
const corrupt = () => new LocalStateError("corrupt_state", "invalid thin home state");

export function detectLegacyFiles(home, { fs = nodeFs } = {}) {
  privateStat(home, { fs, directory: true });
  return LEGACY_FILES.filter(n => {
    try { fs.lstatSync(join(home, n)); return true; } catch (e) { if (e.code === "ENOENT") return false; throw e; }
  });
}

const phoneReports = {
  actions_msg_id: [null, isUuidV7],
  last_sync: [null, (value, member) => member.role === "device" && validLastSync(value)],
  last_sync_seq: [null, isMessageSeq],
  last_sync_msg_id: [null, isUuidV7],
  cards: ["card", validCardsCapability], card_live: ["card", validCardLive], card_pages: ["card", validCardPagesCapability],
  card_documents: ["card", validCardDocumentsCapability], card_vars: ["card", validCardVarsCapability], card_call: ["card", validCardCallCapability], card_limits: ["card", validCardLimitsCapability],
  home_stacks: ["home", validHomeStacksCapability],
  target_ids: [null, (ids, member) => isDeepStrictEqual(reportedTargetIds(ids, member), ids)],
  removed_cards: [null, rows => Array.isArray(rows) && rows.every(row => object(row) && isCardId(row.id)
    && [row.removals, row.sent_again].every(ids => Array.isArray(ids) && ids.every(isHomeCommandId)))],
  agent_name_shown: [null, value => isNameRevision(value)], agent_name_sent: [null, value => validNameSent(value)],
};
const validPhoneReport = (member, field, [action, valid] = phoneReports[field]) => member[field] === undefined
  || ((action === null || (Array.isArray(member.actions) && member.actions.includes(action))) && valid(member[field], member));

const MAX_REMOVED_CARDS = 100, MAX_CARD_COMMANDS = 10;

// The phone answers a card removal without a Home snapshot, so the last one can still list the tile.
export function recordCardRemovals(state, member, commands) {
  const { member_id, public_key } = member;
  const applied = command_id => state.transport.command_wait_deadlines?.[
    responseWaitKey({ kind: "command", command_id, version: 1, member_id, public_key })]?.outcome?.status === "applied";
  let rows = (member.removed_cards ?? []).filter(row => !row.sent_again.some(applied));
  for (const { op, type, command_id, remove, card } of commands) {
    if (op !== "action" || type !== "card") continue;
    const id = (remove ?? card)?.id, row = rows.find(row => row.id === id);
    if (!row && !remove) continue;
    const { removals = [], sent_again = [] } = row ?? {};
    // The phone refuses a repeated removal of the same revision, so an earlier one still counts.
    const next = !remove ? { id, removals, sent_again: [...sent_again, command_id].slice(-MAX_CARD_COMMANDS) }
      : { id, removals: [...(sent_again.length ? [] : removals), command_id].slice(-MAX_CARD_COMMANDS), sent_again: [] };
    rows = [...rows.filter(other => other !== row), next];
  }
  if (rows.length) member.removed_cards = rows.slice(-MAX_REMOVED_CARDS);
  else delete member.removed_cards;
}

// Homes of 1.1.0 test builds can still hold this field.
function dropCardPlacements(state) {
  for (const member of Object.values(state.members)) delete member.card_placements;
}

// A phone report is only a cache, and another agent version may have written a form that this one does not know. The phone reports again after an agent version change.
function dropUnknownPhoneReports(state) {
  if (!object(state) || !object(state.members)) return state;
  if (object(state.transport) && !validPendingAgentName(state.transport.agent_name_request)) delete state.transport.agent_name_request;
  for (const member of Object.values(state.members).filter(object)) {
    for (const field of Object.keys(phoneReports)) if (!validPhoneReport(member, field)) delete member[field];
  }
  return state;
}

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
    if ((member.actions !== undefined || member.actions_seq !== undefined) &&
      (member.role !== "device" || !validReportedActions(member.actions) || !Number.isSafeInteger(member.actions_seq) || member.actions_seq < 0)) throw corrupt();
    if (Object.keys(phoneReports).some(field => !validPhoneReport(member, field))) throw corrupt();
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
  for (const key of ['poll_retry_after_until', 'ack_retry_after_until', 'poll_attempt_at', 'last_data_send_at']) {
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

export function newHomeState(identity) {
  return validateHomeState({ version: 1, identity: { ...identity }, members: { [identity.member_id]: { member_id: identity.member_id, public_key: identity.public_key, role: "agent", state: "self" } }, pairings: {}, transport: { cursor: 0, acked_seq: 0, pending_ack: null } });
}

const waitFields = ["response_waits", "command_wait_deadlines"];

function restoreCommandWaits(state) {
  const transport = state?.transport, extensions = transport?.command_wait_extensions;
  if (extensions === undefined) return state;
  if (!object(extensions)) throw corrupt();
  for (const field of waitFields) {
    const details = extensions[field], rows = transport[field];
    if (details === undefined) continue;
    if (!object(details) || (rows !== undefined && !object(rows))) throw corrupt();
    for (const [key, extra] of Object.entries(details)) {
      if (!object(extra)) throw corrupt();
      if (!rows || !Object.hasOwn(rows, key)) continue;
      const legacy = rows[key];
      if (!object(legacy) || legacy.kind !== "command") throw corrupt();
      if (extra.state === "awaiting_user" && legacy.completed_at !== undefined) continue;
      rows[key] = { ...legacy, ...extra };
    }
  }
  delete transport.command_wait_extensions;
  return state;
}

function restoreCommandHolds(state) {
  const transport = state?.transport;
  const previousWaits = transport?.command_wait_extensions?.response_waits;
  restoreCommandWaits(state);
  const extensions = transport?.command_hold_extensions;
  if (extensions === undefined) return state;
  if (!object(extensions)) throw corrupt();
  for (const [key, hold] of Object.entries(extensions)) {
    const deadline = transport.command_wait_deadlines?.[key];
    if (!object(hold) || deadline?.kind !== "command" || deadline.awaiting_user_at === undefined || deadline.completed_at !== undefined
      || !Number.isSafeInteger(hold.held_until)
      || !["kind", "member_id", "public_key", "command_id", "version"].every(field => deadline[field] === hold[field])) continue;
    const wait = transport.response_waits?.[key];
    if (wait?.completed_at !== undefined) {
      deadline.completed_at = wait.completed_at;
      continue;
    }
    if (wait === undefined && Object.hasOwn(previousWaits ?? {}, key)) {
      // Older readers that remove the row without updating the extension may have received a final.
      deadline.completed_at = deadline.awaiting_user_at;
      continue;
    }
    const { held_until } = hold;
    const expires_at = commandWaitExpiry(deadline.awaiting_user_at, held_until);
    Object.assign(deadline, { held_until, expires_at });
    if (object(wait)) {
      Object.assign(wait, { held_until, expires_at });
    } else if (wait === undefined && hold.closed !== true && expires_at > deadline.awaiting_user_at) {
      const { awaiting_user_at, ...held } = deadline;
      (transport.response_waits ??= {})[key] = { ...held, state: "awaiting_user" };
    }
  }
  delete transport.command_hold_extensions;
  return state;
}

function restoreRequestWaits(state) {
  const transport = state?.transport, extensions = transport?.request_wait_extensions;
  if (extensions === undefined) return state;
  if (!object(extensions)) throw corrupt();
  for (const [key, extra] of Object.entries(extensions)) {
    const row = transport.response_waits?.[key];
    if (!object(extra) || row?.state !== "sent" || row.completed_at !== undefined || row.merged_into
      || !["access", "diagnostics"].includes(row.kind)
      || !["kind", "member_id", "public_key", "request_ref"].every(field => row[field] === extra[field])) continue;
    Object.assign(row, { state: "awaiting_user", awaiting_user_at: extra.awaiting_user_at,
      original_expires_at: row.expires_at, phone_expires_at: extra.expires_at, expires_at: requestWaitExpiry(row.expires_at, extra.expires_at) });
  }
  delete transport.request_wait_extensions;
  return state;
}

function restoreHomeCommandWaits(state) {
  const transport = state?.transport, extensions = transport?.home_command_waits;
  if (extensions === undefined) return state;
  if (!object(extensions)) throw corrupt();
  for (const field of waitFields) {
    const details = extensions[field];
    if (details === undefined) continue;
    if (!object(details)) throw corrupt();
    for (const [key, extra] of Object.entries(details)) {
      const row = transport[field]?.[key];
      if (row?.kind !== "command") continue;
      if (!object(extra) || !isHomeAction(extra.action)) throw corrupt();
      row.action = extra.action;
      if (extra.outcome !== undefined) row.outcome = extra.outcome;
      if (extra.layout_request !== undefined) row.layout_request = extra.layout_request;
      if (extra.status_request !== undefined) row.status_request = extra.status_request;
    }
  }
  delete transport.home_command_waits;
  return state;
}

function hubEnded(state) {
  return [true, "1"].includes(state.transport?.hub_revoked) || [true, "1"].includes(state.transport?.hub_deleted);
}

function dropStaleSyncRuns(state) {
  const hubGone = hubEnded(state);
  for (const member of Object.values(state.members)) {
    if (hubGone || member.state !== "confirmed" || member.unpair_reason != null || !member.last_sync) {
      delete member.last_sync;
      delete member.last_sync_seq;
      delete member.last_sync_msg_id;
    }
  }
}

export function writeHomeState(home, state, options) {
  validateHomeState(state);
  dropCardPlacements(state);
  dropStaleSyncRuns(state);
  // The names a phone shared must not outlive the hub, whichever path learned that it ended.
  if (hubEnded(state)) {
    for (const member of Object.values(state.members)) {
      delete member.action_targets; delete member.read_targets; delete member.target_ids; delete member.cards; delete member.card_live; delete member.card_pages; delete member.card_documents; delete member.card_vars; delete member.card_call; delete member.card_limits; delete member.home_stacks; delete member.removed_cards;
    }
  }
  const transport = { ...state.transport }, extensions = {}, holdExtensions = {}, requestExtensions = {}, homeWaits = {};
  for (const field of waitFields) {
    const rows = transport[field];
    if (rows === undefined) continue;
    const stored = { ...rows }, details = {}, homeDetails = {};
    for (const [key, wait] of Object.entries(rows)) {
      if (wait.kind !== "command") {
        if (wait.state === "awaiting_user") {
          const { awaiting_user_at, original_expires_at, phone_expires_at, ...legacy } = wait;
          const { kind, member_id, public_key, request_ref } = wait;
          stored[key] = { ...legacy, state: "sent", expires_at: original_expires_at };
          requestExtensions[key] = { kind, member_id, public_key, request_ref, awaiting_user_at, expires_at: phone_expires_at };
        }
        continue;
      }
      const { awaiting_user_at, held_until, outcome, action, layout_request, status_request, ...legacy } = wait;
      const { card, ...compatibleOutcome } = outcome ?? {};
      const extra = { awaiting_user_at, outcome: card === undefined ? outcome : compatibleOutcome };
      if (action !== undefined) homeDetails[key] = { action, outcome, layout_request, status_request };
      if (field === "command_wait_deadlines") {
        extra.completed_at = legacy.completed_at;
        delete legacy.completed_at;
        if (held_until !== undefined && extra.completed_at === undefined) {
          const { kind, member_id, public_key, command_id, version } = wait;
          holdExtensions[key] = { kind, member_id, public_key, command_id, version, held_until,
            ...(state.transport.response_waits?.[key] === undefined && { closed: true }) };
        }
      }
      if (wait.state === "awaiting_user") {
        extra.state = wait.state;
        legacy.state = "sent";
      }
      legacy.expires_at = wait.opened_at + RESPONSE_WAIT_MS;
      const compatibleExpiry = held_until === undefined ? wait.expires_at
        : commandWaitExpiry(awaiting_user_at ?? transport.command_wait_deadlines?.[key]?.awaiting_user_at);
      if (compatibleExpiry !== legacy.expires_at) extra.expires_at = compatibleExpiry;
      if (Object.values(extra).some(value => value !== undefined)) details[key] = extra;
      stored[key] = legacy;
    }
    transport[field] = stored;
    if (Object.keys(details).length) extensions[field] = details;
    if (Object.keys(homeDetails).length) homeWaits[field] = homeDetails;
  }
  if (Object.keys(extensions).length) transport.command_wait_extensions = extensions;
  if (Object.keys(holdExtensions).length) transport.command_hold_extensions = holdExtensions;
  if (Object.keys(requestExtensions).length) transport.request_wait_extensions = requestExtensions;
  if (Object.keys(homeWaits).length) transport.home_command_waits = homeWaits;
  atomicPrivateWrite(join(home, STATE_FILE), JSON.stringify({ ...state, transport }) + "\n", options);
}

export function readHomeState(home, { fs = nodeFs } = {}) {
  if (!privateStat(home, { fs, directory: true, optional: true })) throw new LocalStateError("not_initialized", "agent home does not exist");
  const bytes = readPrivateFile(join(home, STATE_FILE), { fs, optional: true });
  if (!bytes) throw new LocalStateError(detectLegacyFiles(home, { fs }).length ? "migration_required" : "not_initialized", "thin home state is required");
  const state = validateHomeState(dropUnknownPhoneReports(restoreHomeCommandWaits(restoreRequestWaits(restoreCommandHolds(parsePrivateJson(bytes))))));
  dropCardPlacements(state);
  dropStaleSyncRuns(state);
  if (state.migration) {
    const marker = readPrivateFile(join(home, MIGRATION_FILE), { fs, optional: true });
    if (!marker) throw new LocalStateError("migration_required", "offline migration has not activated");
    const doc = parsePrivateJson(marker);
    if (doc.source_hash !== state.migration.source_hash || JSON.stringify(doc.identity) !== JSON.stringify(state.identity)) throw corrupt();
  }
  return state;
}

export function createHomeState(home, identity, { fs = nodeFs } = {}) {
  return withHomeLock(home, () => {
    if (readPrivateFile(join(home, STATE_FILE), { fs, optional: true })) throw new LocalStateError("already_initialized", "thin home is initialized");
    if (detectLegacyFiles(home, { fs }).length) throw new LocalStateError("migration_required", "offline legacy export is required");
    const state = newHomeState(identity);
    writeHomeState(home, state, { fs });
    return state;
  }, { fs });
}

export function updateHomeState(home, change, { fs = nodeFs } = {}) {
  return withHomeLock(home, () => {
    const state = readHomeState(home, { fs }), identity = JSON.stringify(state.identity);
    const result = change(state);
    if (result && typeof result.then === "function") throw new LocalStateError("tx_async", "home mutation must be synchronous");
    if (JSON.stringify(state.identity) !== identity) throw new LocalStateError("key_mismatch", "thin home identity cannot change");
    writeHomeState(home, state, { fs });
    return result;
  }, { fs });
}

function validateCipher(entry, area) {
  if (!object(entry) || !isUuidV7(entry.msg_id) || typeof entry.body !== "string" || entry.body.length === 0
    || !["data", "control", "system"].includes(entry.kind)
    || (area === "held" && (!Number.isSafeInteger(entry.seq) || entry.seq < 0))
    || (entry.from != null && entry.from !== "relay" && !isMemberId(entry.from))
    || (entry.to != null && (!Array.isArray(entry.to) || !entry.to.every(isMemberId)))
    || (entry.state != null && !["pending", "sent", "failed"].includes(entry.state))
    || (entry.attempts != null && (!Number.isSafeInteger(entry.attempts) || entry.attempts < 0))
    || (entry.seq != null && (!Number.isSafeInteger(entry.seq) || entry.seq < 0))) throw corrupt();
  if (entry.response_waits !== undefined && (!Array.isArray(entry.response_waits) || !entry.response_waits.every(validResponseCorrelation)
    || entry.response_waits.some(w => !entry.to?.includes(w.member_id)))) throw corrupt();
  if (entry.depends_on !== undefined && (area !== "outbox" || !isUuidV7(entry.depends_on)
    || entry.response_waits?.[0]?.action !== "home")) throw corrupt();
  if (entry.data_sent_at !== undefined && (area !== "outbox" || entry.kind !== "data" || entry.state !== "sent"
    || !Number.isSafeInteger(entry.data_sent_at) || entry.data_sent_at < 0)) throw corrupt();
  if (entry.pairing_id !== undefined && (area !== 'outbox' || entry.type !== 'access_request' || !isPairingId(entry.pairing_id)
    || entry.response_waits?.length !== 1 || entry.response_waits[0].pairing_id !== entry.pairing_id
    || entry.response_waits[0].msg_id !== entry.msg_id)) throw corrupt();
  return entry;
}

function decodeCipher(bytes, area) {
  const entry = parsePrivateJson(bytes);
  if (!object(entry) || entry.home_action === undefined) return validateCipher(entry, area);
  const { home_action, layout_request, status_request, ...rest } = entry;
  const { response_waits } = rest;
  if (area !== "outbox" || !isHomeAction(home_action) || !Array.isArray(response_waits)
    || response_waits.length !== 1 || response_waits[0]?.kind !== "command" || response_waits[0].action !== undefined) throw corrupt();
  return validateCipher({ ...rest, response_waits: [{ ...response_waits[0], action: home_action,
    ...(layout_request !== undefined && { layout_request }), ...(status_request !== undefined && { status_request }) }] }, area);
}

function encodeCipher(entry, area) {
  if (area !== "outbox" || entry.response_waits?.length !== 1 || entry.response_waits[0].action === undefined) return JSON.stringify(entry);
  const { action, layout_request, status_request, ...correlation } = entry.response_waits[0];
  return JSON.stringify({ ...entry, response_waits: [correlation], home_action: action, layout_request, status_request });
}

export function cipherEntries(home, area, { fs = nodeFs } = {}) {
  const dir = join(home, area);
  privateStat(home, { fs, directory: true });
  if (!privateStat(dir, { fs, directory: true, optional: true })) return [];
  return fs.readdirSync(dir).filter(n => !n.startsWith(".")).sort().map(n => {
    if (!isUuidV7(n.slice(0, -5)) || !n.endsWith(".json")) throw corrupt();
    let bytes;
    try { bytes = readPrivateFile(join(dir, n), { fs, optional: true }); }
    catch (error) { if (error.code === "ENOENT") return null; throw error; }
    if (!bytes) return null;
    const entry = decodeCipher(bytes, area);
    if (`${entry.msg_id}.json` !== n) throw corrupt();
    return entry;
  }).filter(Boolean).sort(area === "held"
    ? (a, b) => (Date.parse(a.received_at) || uuidv7Timestamp(a.msg_id)) - (Date.parse(b.received_at) || uuidv7Timestamp(b.msg_id))
    : (a, b) => (a.seq ?? 0) - (b.seq ?? 0));
}

export function createCipherFiles(home, area, { fs = nodeFs } = {}) {
  if (!["held", "outbox"].includes(area)) throw new LocalStateError("invalid_input", "unknown ciphertext area");
  const options = { fs };
  const filename = id => {
    if (!isUuidV7(id)) throw new LocalStateError("invalid_input", "invalid ciphertext id");
    return join(home, area, `${id}.json`);
  };
  return {
    list: () => withHomeLock(home, () => cipherEntries(home, area, options), options),
    put(entry, { pairingGuard } = {}) {
      return withHomeLock(home, () => {
        if (pairingGuard && !pairingGuard(readHomeState(home, options))) return false;
        validateCipher(entry, area); privateDirectory(join(home, area), options);
        const path = filename(entry.msg_id), prior = readPrivateFile(path, { fs, optional: true });
        if (prior) {
          const saved = decodeCipher(prior, area);
          if (pairingGuard && saved.pairing_id === entry.pairing_id && saved.to[0] === entry.to[0]
            && saved.response_waits[0].request_ref === entry.response_waits[0].request_ref
            && saved.response_waits[0].public_key === entry.response_waits[0].public_key) {
            syncPrivateFile(path, options);
            return true;
          }
          if (area === "outbox" && entry.response_waits?.length) entry = { ...entry, response_waits: entry.response_waits.map((w, i) => {
            const cursor = saved.response_waits?.[i]?.inbox_after;
            return { ...w, ...(cursor !== undefined && { inbox_after: w.inbox_after ?? cursor }) };
          }) };
          if (encodeCipher(saved, area) !== encodeCipher(entry, area)) throw new LocalStateError("invalid_state", "ciphertext id already exists");
          syncPrivateFile(path, options);
          return false;
        }
        if (area === "outbox" && entry.state !== "sent" && entry.response_waits?.length) {
          let cursor = inboxCursor(home, options);
          if (cursor === -1) for (const { index } of inboxMetadata(home, options)) cursor = Math.max(cursor, index.blocks.at(-1)?.last ?? -1);
          entry = { ...entry, response_waits: entry.response_waits.map(w => ({ ...w, inbox_after: w.inbox_after ?? cursor })) };
        }
        atomicPrivateWrite(path, encodeCipher(entry, area) + "\n", options); return true;
      }, options);
    },
    update(id, patch, { when = () => true } = {}) {
      const allowed = ["attempts", "failures", "next_attempt_at", "retry_after_until", "state", "code", "relay_code", "relay_status", "seq",
        "sent_at", "lease_owner", "lease_until", ...(area === "held" ? ["legacy_state"] : ["data_sent_at", "not_before", "invited", "invite_after"])];
      if (!object(patch) || Object.keys(patch).some(k => !allowed.includes(k))) throw new LocalStateError("invalid_input", "sealed ciphertext is immutable");
      if (Object.hasOwn(patch, "legacy_state") && patch.legacy_state !== "held") throw new LocalStateError("invalid_input", "invalid held transition");
      return withHomeLock(home, () => {
        const path = filename(id), prior = decodeCipher(readPrivateFile(path, options), area);
        if (!when(prior)) return null;
        const entry = validateCipher({ ...prior, ...patch }, area);
        atomicPrivateWrite(path, encodeCipher(entry, area) + "\n", options);
        return entry;
      }, options);
    },
    remove(id) { return withHomeLock(home, () => removePrivateFile(filename(id), options), options); },
  };
}

export function forgetThinMember(home, memberId, { yes = false, fs = nodeFs } = {}) {
  return withHomeLock(home, () => {
    const state = readHomeState(home, { fs }), member = state.members[memberId];
    if (!member || member.role !== "device") throw new LocalStateError("unknown_member", "unknown phone member");
    if (!["revoked", "rejected"].includes(member.state)) throw new LocalStateError("invalid_transition", "phone must have left the hub or been rejected; for a confirmed phone, run revoke <member_id>");
    const held = cipherEntries(home, "held", { fs }), outbox = cipherEntries(home, "outbox", { fs });
    const belongs = e => e.from === memberId || e.to?.includes(memberId);
    let inbox = 0;
    for (const { record } of iterateInbox(home, { fs })) if (record.from === memberId) inbox++;
    const counts = { inbox, held: held.filter(belongs).length, outbox: outbox.filter(belongs).length };
    if (!yes) return counts;
    member.state = "revoked"; member.pair_code = null; member.pair_proof = null; delete member.action_targets; delete member.read_targets; delete member.target_ids; delete member.cards; delete member.card_live; delete member.card_pages; delete member.card_documents; delete member.card_vars; delete member.card_call; delete member.card_limits; delete member.home_stacks; delete member.removed_cards;
    maintainResponseWaits(state, Date.now());
    writeHomeState(home, state, { fs });
    rewriteInbox(home, l => l.record.from !== memberId, { fs });
    for (const [area, entries] of [["held", held], ["outbox", outbox]]) {
      for (const e of entries.filter(belongs)) removePrivateFile(join(home, area, `${e.msg_id}.json`), { fs });
      if (privateStat(join(home, area), { fs, directory: true, optional: true })) syncDirectory(join(home, area), { fs });
    }
    return counts;
  }, { fs });
}
