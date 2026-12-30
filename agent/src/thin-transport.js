import { readFileSync } from "node:fs";
import { aeadOpen, aeadSeal, hpkeOpenAuth, hpkeSealAuth, randomBytes } from "./crypto.js";
import { b64uDecode, b64uEncode, exceedsJsonDepth, formatTimestamp, isB64u, isSafeInt, isTimestamp, MAX_COMMAND_DEPTH, utf8, utf8Decode } from "./encoding.js";
import { isCommandId, isHubId, isMemberId, isUuidV7, uuidv7 } from "./ids.js";
import { validHomeResult } from './home-cards.js';

export const MAX_CONTROL_ENVELOPE_BYTES = 16384;
export const LEGACY_CONTROL_ENVELOPE_BYTES = 4096;
export const MAX_MEMBERS = 32;
const LEGACY_MAX_RECIPIENTS = 7;
export { MAX_REPLY_TEXT_BYTES as MAX_ANSWER_BYTES } from './home-limits.generated.js';
import { MAX_REPLY_TEXT_BYTES as MAX_ANSWER_BYTES } from './home-limits.generated.js';
export const MAX_ACCESS_ENVELOPE_BYTES = 131072;
export const isAccessEnvelope = e => e?.kind === 'control' && ['request', 'reply'].includes(e.access) && !Object.hasOwn(e, 'diagnostics');

export class EnvelopeError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "EnvelopeError";
    this.code = code;
  }
}

const object = v => v !== null && typeof v === "object" && !Array.isArray(v);
const own = (v, k) => Object.hasOwn(v, k);
const selectFields = (v, names) => object(v) ? Object.fromEntries(names.filter(k => own(v, k)).map(k => [k, v[k]])) : v;
const fields = ["v", "msg_id", "kind", "from", "created_at", "recipients", "nonce", "ciphertext"];
const recipientFields = ["member_id", "enc", "wrapped_key"];
const error = code => new EnvelopeError(code, "encrypted transport rejected input");
const sameSet = (a, b) => Array.isArray(a) && a.length === b.length && new Set(a).size === a.length && b.every(v => a.includes(v));
const validClipboard = inner => inner.v === 1 && Object.keys(inner).length === (own(inner, "source") ? 6 : 3) && typeof inner.text === "string"
  && (!own(inner, "source") || (inner.source === "request" && isCommandId(inner.command_id) && isSafeInt(inner.version)))
  && inner.text.length > 0 && !/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\ud800-\udfff]/u.test(inner.text) && utf8(inner.text).length <= MAX_ANSWER_BYTES;

function validAnswer(inner) {
  if (inner.v !== 1 || !isCommandId(inner.command_id) || !Number.isSafeInteger(inner.version) || inner.version < 1
    || !Number.isSafeInteger(inner.answered_at)) return false;
  const { option, text } = inner;
  if (object(option)) return Object.keys(inner).length === 6 && Object.keys(option).length === 2
    && Number.isSafeInteger(option.index) && option.index >= 1 && typeof option.label === 'string' && option.label.trim().length > 0
    && !/[\u0000-\u001f\u007f-\u009f\ud800-\udfff]/u.test(option.label);
  return typeof text === 'string' && text.length > 0 && utf8(text).length <= MAX_ANSWER_BYTES
    && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\ud800-\udfff]/u.test(text)
    && Object.keys(inner).length === (inner.text_truncated === true ? 7 : 6);
}

const MAX_CARD_DATA_BYTES = 12000;
const MAX_CARD_SIGNAL_BYTES = 16384;
// The phone drops a command that nests deeper, counted from the command object.
const isCardToken = value => typeof value === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(value);
export const isCardId = value => typeof value === "string" && /^[a-z0-9_-]{1,40}$/.test(value);
const onlyKeys = (value, keys) => Object.keys(value).every(key => keys.includes(key));
const cardDataFits = data => utf8(JSON.stringify(data)).length <= MAX_CARD_DATA_BYTES;

function validCardEvent(inner) {
  const { kind } = inner, live = ["live_offer", "live_ice", "live_end"].includes(kind);
  return inner.v === 1 && onlyKeys(inner, ["v", "type", "event_id", "card", "revision", "block", "kind", "value", "session", "data", "sent_at", "expires_at"])
    && isCardToken(inner.event_id) && isCardId(inner.card) && isCardId(inner.block)
    && Number.isSafeInteger(inner.revision) && inner.revision >= 0
    && (live || kind === "press" || kind === "toggle")
    && (kind === "toggle" ? typeof inner.value === "boolean" : !own(inner, "value"))
    && (live ? isCardToken(inner.session) : !own(inner, "session"))
    && (!own(inner, "data") || (live && object(inner.data) && cardDataFits(inner.data)))
    && Number.isSafeInteger(inner.sent_at) && inner.sent_at >= 0 && Number.isSafeInteger(inner.expires_at)
    && inner.expires_at > inner.sent_at && inner.expires_at - inner.sent_at <= 900;
}

export function cardSignalProblem(inner, innerText) {
  if (!Array.isArray(inner.commands)) return "signal_invalid";
  const [command, ...others] = inner.commands;
  if (others.length) return "not_single";
  if (inner.v !== 1 || !onlyKeys(inner, ["v", "type", "commands"]) || !object(command) || !isCommandId(command.command_id) || command.version !== 1
    || command.op !== "action" || command.type !== "card_signal" || exceedsJsonDepth(command, MAX_COMMAND_DEPTH)
    || !onlyKeys(command, ["command_id", "version", "op", "type", "signal"])) return "signal_invalid";
  const { signal } = command;
  if (!object(signal) || !onlyKeys(signal, ["card", "block", "kind", "session", "data"])
    || !isCardId(signal.card) || !isCardId(signal.block) || (own(signal, "data") && !object(signal.data))) return "signal_invalid";
  const { kind, data } = signal;
  if (utf8(innerText).length > MAX_CARD_SIGNAL_BYTES || (data && !cardDataFits(data))) return "too_large";
  if (["live_answer", "live_ice", "live_end"].includes(kind)) return isCardToken(signal.session) ? undefined : "signal_invalid";
  const valid = kind === "event_result" && !own(signal, "session") && data && onlyKeys(data, ["event_id", "ok", "text"])
    && isCardToken(data.event_id) && typeof data.ok === "boolean"
    && (!own(data, "text") || (typeof data.text === "string" && [...data.text].length <= 80 && !/[\u0000-\u001f\u007f-\u009f\ud800-\udfff]/u.test(data.text)));
  return valid ? undefined : "signal_invalid";
}

function validLocation(inner) {
  const reply = inner.source === "request";
  return inner.v === 1 && (reply || inner.source === "significant_change") && Object.keys(inner).length === (reply ? 9 : 7)
    && Number.isFinite(inner.latitude) && Math.abs(inner.latitude) <= 90
    && Number.isFinite(inner.longitude) && Math.abs(inner.longitude) <= 180
    && Number.isFinite(inner.horizontal_accuracy) && inner.horizontal_accuracy >= 0
    && isTimestamp(inner.timestamp) && inner.timestamp[10] === "T" && inner.timestamp.endsWith("Z")
    && (!reply || (isCommandId(inner.command_id) && !/\s/.test(inner.command_id) && isSafeInt(inner.version)));
}

const actionKinds = new Set(["notification", "reminder", "calendar_event", "alarm", "clipboard", "location_request", "find_phone", "calendar_read", "reminder_read", "clipboard_read", "card", "home"]);

export function actionKindOf(inner) {
  if (inner.type !== "commands" || !Array.isArray(inner.commands)) return null;
  const action = inner.commands.find(command => command?.op === "action");
  if (!action) return null;
  if (!inner.commands.every(command => command?.op === "action" && command.type === action.type)) throw error("action_mixed");
  if (action.type === "question") return "notification";
  if (action.type === "calendar_busy") return "calendar_read";
  if (action.type === "card_signal") return "card";
  if (!actionKinds.has(action.type)) throw error("inner_invalid");
  return action.type;
}

export function parseRawInner(input, { maxBytes = 262144 } = {}) {
  try {
    const bytes = typeof input === "string" ? utf8(input) : input;
    if (!(bytes instanceof Uint8Array) || bytes.length > maxBytes) throw error("inner_invalid");
    const innerText = utf8Decode(bytes), inner = JSON.parse(innerText);
    if (!object(inner) || typeof inner.type !== "string" || exceedsJsonDepth(inner)) throw error("inner_invalid");
    return { inner, innerText };
  } catch { throw error("inner_invalid"); }
}

export function validateMessageTable(input) {
  try {
    const t = structuredClone(input), l = t.limits;
    if (t.schema_version !== 1 || t.protocol_version !== 1 || !sameSet(t.kinds, ["data", "control"])
      || !object(t.messages) || !object(t.markers) || !object(l)
      || t.aad.base !== "syncky-v1|<hub_id>|<msg_id>|<from>" || t.aad.marker_template !== "|<field>=<value>"
      || t.aad.kind_suffixes.data !== "" || t.aad.kind_suffixes.control !== "|control"
      || !sameSet(t.aad.uses, ["hpke_auth", "payload_aead"])
      || !sameSet(t.aad.marker_order, Object.keys(t.markers))
      || !sameSet(t.canonical.envelope_fields, [...fields, ...Object.keys(t.markers)])
      || !sameSet(t.canonical.recipient_fields, recipientFields)
      || l.cek_bytes !== 32 || l.nonce_bytes !== 12 || l.enc_bytes !== 32 || l.wrapped_key_bytes !== 48 || l.tag_bytes !== 16
      || l.max_markers !== 1 || ![LEGACY_MAX_RECIPIENTS, MAX_MEMBERS - 1].includes(l.max_recipients) || l.max_member_id_length !== 64
      || l.max_envelope_bytes !== 262144 || ![LEGACY_CONTROL_ENVELOPE_BYTES, MAX_CONTROL_ENVELOPE_BYTES].includes(l.max_control_envelope_bytes)
      || (own(l, 'max_access_envelope_bytes') && l.max_access_envelope_bytes !== MAX_ACCESS_ENVELOPE_BYTES)
      || !sameSet(t.markers.access, ['request', 'reply'])
      || t.default.kind !== "control" || t.default.marker !== undefined || t.default.max_envelope_bytes !== l.max_control_envelope_bytes) throw error("protocol_incompatible");
    for (const [field, values] of Object.entries(t.markers)) {
      if (!/^[a-z][a-z_]*$/.test(field) || fields.includes(field) || !Array.isArray(values) || !values.length
        || new Set(values).size !== values.length || !values.every(v => typeof v === "string" && /^[a-z][a-z_]*$/.test(v))) throw error("protocol_incompatible");
    }
    for (const [type, r] of Object.entries(t.messages)) {
      if (!object(r) || !t.kinds.includes(r.kind) || !Number.isSafeInteger(r.max_envelope_bytes) || r.max_envelope_bytes < 1
        || r.max_envelope_bytes > (r.kind === "control" ? l.max_control_envelope_bytes : l.max_envelope_bytes)
        || (r.max_inner_bytes !== undefined && (!Number.isSafeInteger(r.max_inner_bytes) || r.max_inner_bytes < 1 || r.max_inner_bytes > l.max_envelope_bytes))
        || (r.marker && (!object(r.marker) || !t.markers[r.marker.field]?.includes(r.marker.value)))) throw error("protocol_incompatible");
      if (['access_request', 'access_reply'].includes(type) || r.marker?.field === 'access') {
        if (r.kind !== 'control' || r.marker?.field !== 'access' || type !== `access_${r.marker.value}`) throw error('protocol_incompatible');
      }
    }
    if (!own(t.messages, 'access_request') || !own(t.messages, 'access_reply')) throw error('protocol_incompatible');
    for (const [field, values] of Object.entries(t.markers)) for (const value of values) {
      const rules = Object.values(t.messages).filter(r => r.marker?.field === field && r.marker.value === value);
      if (!rules.length || new Set(rules.map(r => r.kind)).size !== 1) throw error("protocol_incompatible");
    }
    return t;
  } catch { throw error("protocol_incompatible"); }
}

export function createThinTransport({ table, tablePath } = {}) {
  if (table === undefined) {
    if (tablePath === undefined) throw error("protocol_incompatible");
    try { table = JSON.parse(readFileSync(tablePath, "utf8")); } catch { throw error("protocol_incompatible"); }
  }
  const t = validateMessageTable(table), markers = t.aad.marker_order;
  const l = { ...t.limits, max_control_envelope_bytes: MAX_CONTROL_ENVELOPE_BYTES, max_recipients: MAX_MEMBERS - 1 };
  // Keep the signed table compatible with agents that predate action labels.
  const envelopeFields = t.canonical.envelope_fields.flatMap(field => field === "from" ? ["feature", "wake", field] : [field]);
  const accessCap = l.max_access_envelope_bytes ?? MAX_ACCESS_ENVELOPE_BYTES;
  const rule = type => {
    const r = structuredClone(own(t.messages, type) ? t.messages[type] : t.default);
    if (r.marker?.field === 'access') r.max_envelope_bytes = accessCap;
    else if (r.kind === 'control' && r.max_envelope_bytes === t.limits.max_control_envelope_bytes) r.max_envelope_bytes = l.max_control_envelope_bytes;
    return r;
  };
  const serialize = envelope => JSON.stringify(Object.fromEntries(envelopeFields.filter(k => own(envelope, k)).map(k => [k, k === "recipients"
    ? envelope[k].map(r => Object.fromEntries(t.canonical.recipient_fields.map(f => [f, r[f]]))) : envelope[k]])));
  const aad = (hubId, e) => `syncky-v1|${hubId}|${e.msg_id}|${e.from}${t.aad.kind_suffixes[e.kind]}${[...markers, "feature", "wake"].filter(f => own(e, f)).map(f => `|${f}=${e[f]}`).join("")}`;
  const validFeature = e => !own(e, "feature") || (actionKinds.has(e.feature) && e.kind === "data" && !markers.some(f => own(e, f)));
  const validWake = e => e.feature === "find_phone" ? e.wake === "urgent" : !own(e, "wake");
  const invalid = field => { throw { field }; };
  function keySet(obj, required, optional = [], prefix = "") {
    for (const k of Object.keys(obj)) if (!required.includes(k) && !optional.includes(k)) invalid(`${prefix}/${k.replaceAll("~", "~0").replaceAll("/", "~1")}`);
    for (const k of required) if (!own(obj, k)) invalid(`${prefix}/${k}`);
  }
  function shape(e, caller) {
    if (!object(e) || exceedsJsonDepth(e)) invalid("");
    keySet(e, fields, [...markers, "feature", "wake"]);
    if (e.v !== 1) invalid("/v");
    if (!isUuidV7(e.msg_id)) invalid("/msg_id");
    if (!t.kinds.includes(e.kind)) invalid("/kind");
    let count = 0;
    for (const f of markers) if (own(e, f)) {
      if (++count > l.max_markers || !Object.values(t.messages).some(r => r.kind === e.kind && r.marker?.field === f && r.marker.value === e[f])) invalid(`/${f}`);
    }
    if (!validFeature(e)) invalid("/feature");
    if (!validWake(e)) invalid("/wake");
    if (typeof e.from !== "string" || !e.from.length || e.from !== caller) invalid("/from");
    if (!isTimestamp(e.created_at)) invalid("/created_at");
    if (!Array.isArray(e.recipients) || e.recipients.length < 1 || e.recipients.length > l.max_recipients) invalid("/recipients");
    const seen = new Set();
    e.recipients.forEach((r, i) => {
      const p = `/recipients/${i}`;
      if (!object(r)) invalid(p);
      keySet(r, recipientFields, [], p);
      if (typeof r.member_id !== "string" || !r.member_id.length || r.member_id.length > l.max_member_id_length || r.member_id === e.from || seen.has(r.member_id)) invalid(`${p}/member_id`);
      seen.add(r.member_id);
      if (!isB64u(r.enc, { length: l.enc_bytes })) invalid(`${p}/enc`);
      if (!isB64u(r.wrapped_key, { length: l.wrapped_key_bytes })) invalid(`${p}/wrapped_key`);
    });
    if (!isB64u(e.nonce, { length: l.nonce_bytes })) invalid("/nonce");
    if (!isB64u(e.ciphertext) || b64uDecode(e.ciphertext).length < l.tag_bytes) invalid("/ciphertext");
    return [...seen];
  }
  function validateShape(e, { caller, activeMembers, bytes, allowUnknown = false } = {}) {
    if (allowUnknown) {
      e = selectFields(e, envelopeFields);
      if (Array.isArray(e?.recipients)) e.recipients = e.recipients.map(r => selectFields(r, t.canonical.recipient_fields));
    }
    let ids;
    try { ids = shape(e, caller); }
    catch (err) { if (typeof err.field === "string") return { status: 400, error: "invalid_envelope", field: err.field }; throw err; }
    const size = bytes ?? utf8(serialize(e)).length;
    if (size > l.max_envelope_bytes || (e.kind === "control" && size > (isAccessEnvelope(e) ? accessCap : l.max_control_envelope_bytes))) return { status: 413, error: "payload_too_large" };
    const active = new Set(activeMembers ?? ids), unknown = ids.filter(id => !active.has(id));
    return unknown.length ? { status: 404, error: "unknown_recipient", member_ids: unknown } : { status: 201 };
  }
  function validateText(input, options) {
    try {
      const raw = typeof input === "string" ? utf8(input) : input;
      if (raw.length > l.max_envelope_bytes) return { status: 413, error: "payload_too_large" };
      return validateShape(JSON.parse(utf8Decode(raw)), { ...options, bytes: raw.length });
    } catch { return { status: 400, error: "invalid_envelope", field: "" }; }
  }
  function checkedInner(e, plaintext, receiving = false) {
    const parsed = parseRawInner(plaintext, { maxBytes: l.max_envelope_bytes }), r = rule(parsed.inner.type);
    if (own(e, "feature") && actionKindOf(parsed.inner) !== e.feature) throw error("inner_invalid");
    if (parsed.inner.type === "location" && (e.kind !== "control" || markers.some(f => own(e, f))
      || !isMemberId(e.from) || !e.from.startsWith("m_dev_") || !validLocation(parsed.inner))) throw error("inner_invalid");
    if (parsed.inner.type === "home_result" && (e.kind !== "data" || markers.some(f => own(e, f))
      || !isMemberId(e.from) || !e.from.startsWith("m_dev_") || !validHomeResult(parsed.inner))) throw error("inner_invalid");
    if (receiving && !own(t.messages, parsed.inner.type)) {
      if (markers.some(f => own(e, f))) throw error("inner_invalid");
      return parsed;
    }
    // Legacy diagnostics authenticate without a marker; stripped marked ciphertext fails in open.
    const legacy = receiving && r.marker?.field === "diagnostics" && !markers.some(f => own(e, f));
    if (e.kind !== r.kind || utf8(serialize(e)).length > r.max_envelope_bytes
      || (r.max_inner_bytes && plaintext.length > r.max_inner_bytes)
      || markers.some(f => r.marker?.field === f ? !legacy && e[f] !== r.marker.value : own(e, f))) throw error("inner_invalid");
    if (parsed.inner.type === "question_answer" && (e.kind !== "control" || !isMemberId(e.from)
      || !e.from.startsWith("m_dev_") || !validAnswer(parsed.inner))) throw error("inner_invalid");
    if (parsed.inner.type === "card_event" && (e.kind !== "control" || !isMemberId(e.from)
      || !e.from.startsWith("m_dev_") || !validCardEvent(parsed.inner))) throw error("inner_invalid");
    if (parsed.inner.type === "clipboard" && (!isMemberId(e.from) || !e.from.startsWith("m_dev_") || !validClipboard(parsed.inner))) {
      throw error("inner_invalid");
    }
    return parsed;
  }
  async function seal({ hubId, from, recipients, senderPrivateKey, plaintext, kind = "data", msgId = uuidv7(), createdAt = formatTimestamp(new Date()), random, ekmFor, feature, wake, ...extra }) {
    if (!isHubId(hubId) || !isMemberId(from) || !(senderPrivateKey instanceof Uint8Array) || senderPrivateKey.length !== 32
      || !isUuidV7(msgId) || !isTimestamp(createdAt) || !t.kinds.includes(kind)
      || !Array.isArray(recipients) || recipients.length < 1 || recipients.length > l.max_recipients
      || new Set(recipients.map(r => r?.memberId)).size !== recipients.length
      || recipients.some(r => !isMemberId(r?.memberId) || r.memberId === from || !(r.publicKey instanceof Uint8Array) || r.publicKey.length !== 32)) throw error("invalid_input");
    const bytes = typeof plaintext === "string" ? utf8(plaintext) : plaintext;
    if (!(bytes instanceof Uint8Array) || bytes.length > l.max_envelope_bytes) throw error("invalid_input");
    const e = { v: 1, msg_id: msgId, kind, ...Object.fromEntries(markers.filter(f => extra[f] !== undefined).map(f => [f, extra[f]])),
      ...(feature !== undefined && { feature }), ...(wake !== undefined && { wake }), from, created_at: createdAt };
    if (!validFeature(e) || !validWake(e) || markers.filter(f => own(e, f)).length > l.max_markers || markers.some(f => own(e, f)
      && !Object.values(t.messages).some(r => r.kind === kind && r.marker?.field === f && r.marker.value === e[f]))) throw error("invalid_input");
    const associated = utf8(aad(hubId, e)), cek = randomBytes(l.cek_bytes, random), nonce = randomBytes(l.nonce_bytes, random);
    try {
      e.recipients = [];
      for (const r of recipients) {
        const wrapped = await hpkeSealAuth({ recipientPublicKey: r.publicKey, senderPrivateKey, info: utf8("syncky-cek-v1"), aad: associated, plaintext: cek, ekm: ekmFor?.(r.memberId) });
        e.recipients.push({ member_id: r.memberId, enc: b64uEncode(wrapped.enc), wrapped_key: b64uEncode(wrapped.ciphertext) });
      }
      e.nonce = b64uEncode(nonce); e.ciphertext = b64uEncode(await aeadSeal(cek, nonce, associated, bytes));
      if (validateShape(e, { caller: from }).status !== 201) throw error("invalid_input");
      return JSON.parse(serialize(e));
    } catch (err) { throw err instanceof EnvelopeError ? err : error(err.code ?? "malformed"); }
    finally { cek.fill(0); }
  }
  async function open({ envelope: e, hubId, self, senderKeyOf }) {
    if (validateShape(e, { caller: e?.from, allowUnknown: true }).status !== 201) throw error("malformed");
    const mine = e.recipients.find(r => r.member_id === self.memberId);
    if (!mine) throw error("not_a_recipient");
    const key = senderKeyOf(e.from);
    if (key == null) throw error("unknown_sender");
    const associated = utf8(aad(hubId, e)); let cek;
    try {
      cek = await hpkeOpenAuth({ enc: b64uDecode(mine.enc), recipientPrivateKey: self.privateKey, senderPublicKey: key, info: utf8("syncky-cek-v1"), aad: associated, ciphertext: b64uDecode(mine.wrapped_key) });
      if (cek.length !== l.cek_bytes) throw error("hpke_open_failed");
      return await aeadOpen(cek, b64uDecode(e.nonce), associated, b64uDecode(e.ciphertext));
    } catch (err) { throw error(["malformed", "hpke_open_failed", "aead_failed"].includes(err.code) ? err.code : "malformed"); }
    finally { cek?.fill(0); }
  }
  return {
    rule, serialize, aad, validateShape, validateText, seal, open,
    async sealMessage({ innerText, ...options }) {
      const { inner } = parseRawInner(innerText), r = rule(inner.type);
      const envelope = await seal({ ...options, plaintext: innerText, kind: r.kind, ...(r.marker ? { [r.marker.field]: r.marker.value } : {}) });
      checkedInner(envelope, utf8(innerText)); return envelope;
    },
    async receive(options) {
      const plaintext = await open(options);
      try { return checkedInner(options.envelope, plaintext, true); } finally { plaintext.fill(0); }
    },
    lane(envelope) { const marker = markers.find(f => own(envelope, f)); return marker ? `marker:${marker}` : envelope.kind; },
    hasMarker: envelope => own(envelope, "feature") || own(envelope, "wake") || markers.some(f => own(envelope, f)),
  };
}
