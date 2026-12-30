import { commandConfirmNumbers, confirmNumber } from './confirm-number.js';
import { join } from "node:path";
import Ajv from "ajv/dist/2020.js";
import { LocalStateError } from "./config.js";
import { b64uDecode, formatTimestamp, parseTimestamp, toHex } from "./encoding.js";
import { hmacSha256, randomBytes } from './crypto.js';
import { uuidv7 } from './ids.js';
import { cipherEntries, readHomeState, createCipherFiles, recordCardRemovals, updateHomeState } from "./home-state.js";
import { actionKindOf, cardSignalProblem, LEGACY_CONTROL_ENVELOPE_BYTES, parseRawInner } from "./thin-transport.js";
import { retryHomeLock } from "./thin-lock.js";
import { accessRequestFits, normalizeAccessRequest, nonWritableAccessTypes, scopeReleaseProblem, validateAccessScope } from './access-scope.js';
import { recordScopeRelease } from './scope-release.js';
import { allowedItems, coveredReads, localAccessReply, recordLocalAnswers } from './local-answers.js';
import { v1AccessMember, V1_ACCESS_TTL_MS } from './pairing-access.js';
import { ACCESS_SIZE_HINT, CLIPBOARD_REQUEST_WAITS, DIAGNOSTICS_TTL_HINT, errorHint, homeActionHint, safeErrorCode } from './error-guidance.js';
import { privateStat } from './protected-files.js';

import { responseCorrelations, responseWaitKey } from "./response-waits.js";
import { LARGE_WIDGET_FALLBACK, cardByteLimit, hasNonFiniteNumber, homeActionCheck, homeStackChangeProblem, isHomeAction, lacksHomeStacks, liveCardProblem, withoutLargeWidgets } from './home-cards.js';
import { homeSkillSchemas } from './home-skill-document.js';
import { invalidCardField, unknownCardFields } from './card-fields.js';
import { askQuickConnection } from './quick-connection.js';

export { normalizeAccessRequest } from './access-scope.js';

function invalidAccessRequest(detail, types) {
  return new LocalStateError("schema_invalid", detail === 'too_large' ? ACCESS_SIZE_HINT : `invalid access request: ${detail}`,
    { detail, ...(detail === 'not_writable' && { types }) });
}

function validateAccessRequest(inner) {
  if (inner.type !== "access_request") return;
  const created = parseTimestamp(inner.created_at), expires = parseTimestamp(inner.expires_at);
  const ttl = created === null || expires === null ? NaN : expires - created;
  const scope = validateAccessScope(inner, { request: inner });
  const detail = !Number.isFinite(ttl) || ttl <= 0 || ttl > 86400000 ? 'ttl' : !scope.ok ? scope.detail
    : accessRequestFits(scope.value, inner) ? null : 'too_large';
  if (detail) throw invalidAccessRequest(detail, scope.types);
}

function validateDiagnosticsRequest(inner) {
  if (inner.type !== "diagnostics_request") return;
  const created = parseTimestamp(inner.created_at), expires = parseTimestamp(inner.expires_at);
  const fraction = timestamp => (timestamp.match(/\.(\d+)/)?.[1] ?? "").padEnd(9, "0");
  if (created === null || expires === null || expires - created !== 86400000
    || fraction(inner.created_at) !== fraction(inner.expires_at)) {
    throw new LocalStateError("schema_invalid", DIAGNOSTICS_TTL_HINT, { detail: "diagnostics_ttl" });
  }
}

function validateScopeRelease(inner) {
  if (inner.type !== "scope_release") return;
  const detail = scopeReleaseProblem(inner);
  if (detail) throw new LocalStateError("schema_invalid", `invalid scope release: ${detail}`, { detail });
}

export function createLocalValidator(schemas = []) {
  const ajv = new Ajv({ strict: false, validateFormats: false }), definitions = new Map(), compiled = new Map();
  const documents = structuredClone(schemas);
  function discover(node, root, pointer) {
    if (!node || typeof node !== "object") return;
    const type = node.properties?.type?.const;
    if (typeof type === "string") definitions.set(type, [...(definitions.get(type) ?? []), { root, pointer }]);
    for (const [key, child] of Object.entries(node)) discover(child, root, `${pointer}/${key.replaceAll("~", "~0").replaceAll("/", "~1")}`);
  }
  documents.forEach((doc, i) => {
    const root = doc.$id ?? `urn:syncky:local:${i}`; doc.$id = root;
    discover(doc, root, "");
  });
  return inner => {
    normalizeAccessRequest(inner);
    validateAccessRequest(inner);
    validateDiagnosticsRequest(inner);
    validateScopeRelease(inner);
    const matches = definitions.get(inner.type);
    if (!matches) return;
    try {
      if (!compiled.has(inner.type)) {
        for (const doc of documents) if (!ajv.getSchema(doc.$id)) ajv.addSchema(doc);
        compiled.set(inner.type, matches.map(({ root, pointer }) => ajv.compile({ $ref: `${root}#${pointer}` })));
      }
      if (!compiled.get(inner.type).some(validate => validate(inner))) throw new Error();
    } catch { throw new LocalStateError("schema_invalid", "local schema validation failed"); }
  };
}

function sendInner(type, innerText) {
  const { inner } = parseRawInner(innerText);
  if (inner.type !== type) throw new LocalStateError("invalid_input", "send type must match input type");
  let feature;
  try { feature = actionKindOf(inner); }
  catch (error) {
    if (error.code === "action_mixed") throw new LocalStateError("schema_invalid", errorHint("schema_invalid", error.code), { detail: error.code });
    throw new LocalStateError("schema_invalid", "local schema validation failed");
  }
  if (feature === "find_phone" && inner.commands.some(command => Object.hasOwn(command, "message"))) {
    throw new LocalStateError("schema_invalid", "local schema validation failed", { detail: "unexpected_field" });
  }
  return { inner, feature };
}

function countedSchemas(schemas) {
  const home = homeSkillSchemas().find(doc => doc.$defs?.command_action_card && doc.$defs?.command_action_home);
  if (!home) throw new LocalStateError("schema_invalid", "Home command schema is unavailable");
  return [...schemas.filter(doc => doc.$id !== home.$id), home];
}

function validateCountedAction(validate, feature, inner, innerText, config, phone) {
  if (hasNonFiniteNumber(inner)) throw new LocalStateError("schema_invalid", "local schema validation failed");
  const card = feature === 'card' ? inner.commands?.[0]?.card : undefined;
  let check;
  try { check = homeActionCheck(feature, inner, innerText, config, phone); }
  catch { throw new LocalStateError("schema_invalid", "local schema validation failed"); }
  try { validate(check.schemaInner ?? inner); }
  catch (error) {
    if (!check.max_frames && !['too_many_changes', 'bad_sources', 'too_large'].includes(check.problem)) {
      const field = card && invalidCardField(card);
      throw field ? new LocalStateError("schema_invalid", "local schema validation failed", { detail: "card_invalid", field }) : error;
    }
  }
  if (check.problem) {
    const cardBytes = feature === 'card' && check.problem === 'too_large' ? cardByteLimit(phone) : undefined;
    const limits = { card_bytes: cardBytes, max_frames: check.max_frames, ...(check.problem === 'card_invalid' && !check.max_frames && { field: check.field }) };
    throw new LocalStateError("schema_invalid", cardBytes === undefined && !check.max_frames ? "local schema validation failed"
      : homeActionHint('card', check.problem, limits), { detail: check.problem, ...limits });
  }
  return card ? [...check.warnings, ...unknownCardFields(card)] : check.warnings;
}

// Keyed, because a card ID such as "daily" can be guessed from a plain hash in the queue file.
function orderKeys(inner, memberId, privateKey) {
  if (!Array.isArray(inner.commands)) return [];
  const objects = inner.commands.flatMap(command => {
    if (command?.op !== "action") return [];
    const { type, card, remove, changes, item } = command;
    if (type === "card") return [[type, (remove ?? card).id]];
    if (type === "home") return changes.every(change => change.op === "status") ? [] : [[type]];
    return typeof item === "string" ? [[type, item]] : [];
  });
  return [...new Set(objects.map(object => toHex(hmacSha256(privateKey,
    new TextEncoder().encode(JSON.stringify(["syncky-order-v1", memberId, ...object]))).subarray(0, 16))))];
}

const isCardSignal = inner => inner.type === "commands" && inner.commands?.[0]?.type === "card_signal";

function validateCardSignal(inner, innerText) {
  const detail = cardSignalProblem(inner, innerText);
  if (detail) throw new LocalStateError("schema_invalid", "invalid card signal", { detail });
}

export function validateSendInput({ type, innerText, phone }, schemas = []) {
  const { inner, feature } = sendInner(type, innerText);
  if (isCardSignal(inner)) { validateCardSignal(inner, innerText); return { valid: true }; }
  const warnings = isHomeAction(feature) ? validateCountedAction(createLocalValidator(countedSchemas(schemas)), feature, inner, innerText, undefined, feature === "card" ? phone : null) : [];
  if (!isHomeAction(feature)) createLocalValidator(schemas)(inner);
  return { valid: true, ...(warnings.length && { warnings }) };
}

function ifFreeCommands(inner, feature, target) {
  if (feature !== "calendar_event") return [];
  const commands = inner.commands.filter(c => c.if_free === true || c.if_free === "calendar");
  if (commands.length && target.actions?.includes("calendar_busy") === false) {
    const detail = target.actions.includes("calendar_read") ? "busy_unsupported" : "read_off";
    throw new LocalStateError("action_unavailable", errorHint("action_unavailable", detail), { detail });
  }
  return commands;
}

export function createGenericSender({ home, transport, self, now = () => new Date(), fs, schemas = [], homeLinkConfig, onDeferred = () => {} }) {
  const validateLocal = createLocalValidator(schemas), outbox = createCipherFiles(home, "outbox", { fs });
  // The queue sends every file it finds, also one whose save reported a fault after the rename.
  const isQueued = (id, error) => {
    try { return privateStat(join(home, "outbox", `${id}.json`), { fs, optional: true }) !== null; }
    catch { throw new LocalStateError(safeErrorCode(error), "the outbox cannot be read", { detail: "save_unknown" }); }
  };
  let validateCounted;
  return async ({ type, innerText, to, validate = false, dependsOn, onQueued, questionCard }, intent) => {
    const { inner, feature } = sendInner(type, innerText);
    normalizeAccessRequest(inner);
    // The phone never answers a release, so a malformed one would vanish without a trace.
    let warnings = [];
    if (isCardSignal(inner)) validateCardSignal(inner, innerText);
    else if (feature === "home") warnings = validateCountedAction(validateCounted ??= createLocalValidator(countedSchemas(schemas)), feature, inner, innerText, homeLinkConfig, null);
    else if (feature !== "card") {
      if (validate || inner.type === "scope_release") validateLocal(inner);
      else validateDiagnosticsRequest(inner);
    }
    if (!validate && inner.type === 'access_request') {
      const names = value => Array.isArray(value) ? value.filter(name => typeof name === 'string') : [];
      const scope = { request_ref: inner.request_ref, read: names(inner.read), write: names(inner.write) };
      const readOnly = nonWritableAccessTypes(scope.write);
      if (readOnly.length) throw invalidAccessRequest('not_writable', readOnly);
      if (!accessRequestFits(scope, inner)) throw invalidAccessRequest('too_large');
    }
    if (["access_request", "scope_release"].includes(inner.type)) innerText = JSON.stringify(inner);
    const state = readHomeState(home, { fs });
    const allowedIntent = current => {
      const row = current.pairings[intent.pairing_id];
      return v1AccessMember(current, row)?.member_id === to && row.v1_request?.msg_id === intent.msg_id
        && !row.v1_request.queued && Date.parse(row.v1_request.expires_at) > now().getTime();
    };
    if (intent && !allowedIntent(state)) return null;
    const targets = to === undefined ? Object.values(state.members).filter(m => m.role === "device" && m.state === "confirmed" && m.unpair_reason == null) : [state.members[to]];
    if (to === undefined && targets.length !== 1) throw new LocalStateError("ambiguous_target", "select one confirmed phone");
    if (!targets[0] || targets[0].state !== "confirmed" || targets[0].unpair_reason != null || [true, "1"].includes(state.transport.hub_revoked) || [true, "1"].includes(state.transport.hub_deleted)) throw new LocalStateError("target_not_confirmed", "target is not confirmed");
    const target = targets[0], at = now().getTime(), findPhone = feature === "find_phone";
    if (feature === "card" && !isCardSignal(inner)) {
      warnings = validateCountedAction(validateCounted ??= createLocalValidator(countedSchemas(schemas)), feature, inner, innerText, homeLinkConfig, target);
    }
    if (feature === "home" && inner.commands.some(command => lacksHomeStacks(command, target.home_stacks))) {
      throw new LocalStateError("action_unavailable", homeActionHint("home", "stacks_unsupported"), { detail: "stacks_unsupported" });
    }
    if (feature === "home") {
      const command = inner.commands[0];
      const problem = command.changes.filter(change => change.op === 'stack_set').map(change => homeStackChangeProblem(change, target)).find(Boolean);
      if (problem) throw new LocalStateError("schema_invalid", "local schema validation failed", { detail: problem });
      const fitted = withoutLargeWidgets(command.changes, target);
      if (fitted.fallback) {
        command.changes = fitted.changes;
        innerText = JSON.stringify(inner);
        warnings.push(LARGE_WIDGET_FALLBACK);
      }
    }
    const liveProblem = Array.isArray(inner.commands) ? inner.commands.map(command => liveCardProblem(target, command, warnings)).find(Boolean) : undefined;
    if (liveProblem?.code === 'quick_connection_required') await askQuickConnection(home, 'send', now, { fs }).catch(() => {});
    if (liveProblem) throw new LocalStateError(liveProblem.code, errorHint(liveProblem.code, liveProblem.detail), { detail: liveProblem.detail });
    const checkedEvents = ifFreeCommands(inner, feature, target);
    let warning;
    if (feature === "notification" && !target.actions?.includes("question")) {
      if (inner.commands.some(command => command.type === "question")) {
        throw new LocalStateError("action_unavailable", errorHint("action_unavailable", "question_off"), { detail: "question_off" });
      }
      for (const command of inner.commands) {
        if (command.type !== "notification" || !Object.hasOwn(command, "expires_at")) continue;
        delete command.expires_at;
        warning = "The phone has not reported deadline support. The notification has no deadline.";
      }
      if (warning) innerText = JSON.stringify(inner);
    }
    if (findPhone && (target.role !== "device" || !target.actions?.includes("find_phone"))) {
      throw new LocalStateError("action_unavailable", errorHint("action_unavailable"));
    }
    if (feature === "clipboard_read" && !target.actions?.includes("clipboard_read")) {
      throw new LocalStateError("action_unavailable", errorHint("action_unavailable", "clipboard_request_off"), { detail: "clipboard_request_off" });
    }
    if (feature === "clipboard_read") warning = CLIPBOARD_REQUEST_WAITS;
    const covered = !intent && inner.type === 'access_request' ? coveredReads(inner, target, at) : [];
    if (covered.length) {
      await retryHomeLock(() => updateHomeState(home, s => {
        if (s.members[target.member_id]) recordLocalAnswers(s.members[target.member_id], covered, at);
      }, { fs }));
      inner.read = inner.read.filter(name => !covered.includes(name));
      if (!inner.read.length && !inner.write.length) {
        return { type, to: [target.member_id], state: 'answered_locally', access_reply: localAccessReply({ ...inner }, covered, at) };
      }
      innerText = JSON.stringify(inner);
    }
    const envelope = await retryHomeLock(() => transport.sealMessage({ hubId: state.identity.hub_id, from: self.memberId, senderPrivateKey: self.privateKey,
      recipients: [{ memberId: target.member_id, publicKey: b64uDecode(target.public_key) }], innerText,
      ...(feature && { feature }), ...(findPhone && { wake: "urgent" }),
      createdAt: intent?.created_at ?? now().toISOString(), ...(intent && { msgId: intent.msg_id }) }));
    const entry = await retryHomeLock(() => ({ msg_id: envelope.msg_id, kind: envelope.kind, type, to: [target.member_id], lane: transport.lane(envelope), body: transport.serialize(envelope), state: "pending", attempts: 0, next_attempt_at: 0 }));
    if (dependsOn !== undefined) entry.depends_on = dependsOn;
    const keys = orderKeys(inner, target.member_id, self.privateKey);
    if (keys.length) entry.order_keys = keys;
    const question = feature === "notification" && inner.commands.length === 1 && inner.commands[0].type === "question" ? inner.commands[0] : undefined;
    if (question) entry.question = { expires_at: question.expires_at, ...(questionCard && { card: questionCard }) };
    if (intent) entry.pairing_id = intent.pairing_id;
    const waits = responseCorrelations(inner, target, now().getTime(), {
      largeAccess: type === 'access_request' && Buffer.byteLength(entry.body) > LEGACY_CONTROL_ENVELOPE_BYTES,
      pairingId: intent?.pairing_id, msgId: entry.msg_id,
    });
    if (waits.length) entry.response_waits = waits;
    if (checkedEvents.length) {
      const checked = responseCorrelations({ ...inner, commands: checkedEvents }, target, at);
      entry.if_free_waits = Object.fromEntries(checked.map(w => [responseWaitKey(w), true]));
    }
    let saved;
    try { saved = await retryHomeLock(() => outbox.put(entry, { pairingGuard: intent && allowedIntent })); }
    catch (error) {
      if (intent || !isQueued(entry.msg_id, error)) throw error;
      onDeferred(error);
    }
    if (intent && !saved) return null;
    onQueued?.();
    if (feature === "card" && !isCardSignal(inner) && (target.removed_cards || inner.commands.some(command => command.remove))) {
      await retryHomeLock(() => updateHomeState(home, s => {
        if (s.members[target.member_id]) recordCardRemovals(s, s.members[target.member_id], inner.commands);
      }, { fs })).catch(onDeferred);
    }
    if (inner.type === "scope_release") await retryHomeLock(() => updateHomeState(home, s => {
      if (s.members[target.member_id]) recordScopeRelease(s.members[target.member_id], inner, entry.msg_id, now().getTime(), cipherEntries(home, "outbox", { fs }));
    }, { fs })).catch(onDeferred);
    return { msg_id: entry.msg_id, kind: entry.kind, type, to: entry.to, state: entry.state,
      ...(inner.type === 'commands' && waits.length === 1 && waits[0].kind === 'command' && { confirm_number: confirmNumber({
        hubId: state.identity.hub_id, from: self.memberId, commandId: waits[0].command_id, version: waits[0].version }) }),
      ...(inner.type === 'commands' && waits.length > 1 && { confirm_numbers: commandConfirmNumbers(waits.filter(w => w.kind === 'command'),
        { hub_id: state.identity.hub_id, member_id: self.memberId }) }),
      ...(warning && { warning }), ...(warnings.length && { warnings }),
      ...(covered.length && { answered_locally: { read: allowedItems(covered), write: [] } }) };
  };
}

export async function queueV1Access({ home, send, now, fs }) {
  const options = { fs }, state = await retryHomeLock(() => readHomeState(home, options));
  const candidates = Object.values(state.pairings).filter(row => v1AccessMember(state, row) && !row.v1_request?.queued);
  if (!candidates.length) return false;
  const accepted = new Set((await retryHomeLock(() => cipherEntries(home, 'outbox', options)))
    .filter(entry => entry.type === 'confirmed' && entry.state === 'sent').map(entry => entry.msg_id));
  let queued = false;
  for (const candidate of candidates) {
    if (!candidate.v1_request && !accepted.has(candidate.v1_confirmation)) continue;
    const next = await retryHomeLock(() => updateHomeState(home, current => {
      const row = current.pairings[candidate.pairing_id], member = v1AccessMember(current, row), at = now();
      if (!member || row.v1_request?.queued || (!row.v1_request && !accepted.has(row.v1_confirmation))) return null;
      row.v1_request ??= { msg_id: uuidv7({ now: () => at.getTime() }), request_ref: toHex(randomBytes(16)),
        created_at: formatTimestamp(at), expires_at: formatTimestamp(at.getTime() + V1_ACCESS_TTL_MS) };
      const { msg_id, request_ref, created_at, expires_at } = row.v1_request;
      if (Date.parse(expires_at) <= at.getTime()) { row.v1_cancelled = true; return null; }
      return { pairing_id: row.pairing_id, msg_id, created_at, to: member.member_id,
        inner: { v: 1, type: 'access_request', request_ref, created_at, expires_at, ...row.v1_scope } };
    }, options));
    if (!next || !await send({ type: 'access_request', innerText: JSON.stringify(next.inner), to: next.to, validate: true }, next)) continue;
    await retryHomeLock(() => updateHomeState(home, current => {
      const request = current.pairings[next.pairing_id]?.v1_request;
      if (request?.msg_id === next.msg_id) request.queued = true;
    }, options));
    queued = true;
  }
  return queued;
}
