#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createHash, getRandomValues, randomInt } from "node:crypto";
import { chmodSync, linkSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { CipherSuite, HkdfSha256 } from "@hpke/core";
import { DhkemX25519HkdfSha256 } from "@hpke/dhkem-x25519";
import { Chacha20Poly1305 } from "@hpke/chacha20poly1305";
import QRCode from "qrcode-terminal/vendor/QRCode/index.js";
import QRErrorCorrectLevel from "qrcode-terminal/vendor/QRCode/QRErrorCorrectLevel.js";
const USAGE = `usage: agent.mjs <command> [options]
  init --relay <url> [--name <name>]
  pair [--wait <seconds>]
  poll [--once]
  send-water <liters> --to <member_id>
  status
state: $SYNCKY_HOME/state.json (default ./.syncky-minimal)
exit codes: 0 ok, 1 relay/protocol error, 2 bad arguments, 3 not initialized`;
const MEMBER_ID_RE = /^m_(agent|dev)_[1-9][0-9]{0,5}$/;
const exitError = (exit, message) => Object.assign(new Error(message), { exit });
const usage = (message) => exitError(2, `${message}\n${USAGE}`);
export function loadState(home) {
  const file = join(home, "state.json");
  try { if (statSync(file).mode & 0o077) throw new Error("state.json must be private (chmod 600)"); } catch (err) { if (err.code === "ENOENT") return null; throw err; }
  let state; try { state = JSON.parse(readFileSync(file, "utf8")); } catch {}
  if (!state || typeof state !== "object" || Array.isArray(state)) throw new Error("The private state file is unreadable. Stop, keep this home, and tell the owner so they can restore it from a trusted backup.");
  return state;
}
export function saveState(home, state) {
  mkdirSync(home, { recursive: true, mode: 0o700 }); chmodSync(home, 0o700);
  const file = join(home, "state.json"), tmp = `${file}.${process.pid}.tmp`; writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600); renameSync(tmp, file);
}
// poll may run beside pair or send-water, so each change re-reads state.json under state.lock, which holds its owner's pid and when that process started: a pid alone outlives its process, because a later process or boot can reuse it. An owner whose start cannot be read counts as running. Only the waiter holding state.lock.claim may remove a lock whose owner is gone; a claim whose owner is gone is left for the user, because two waiters removing it could each delete the other's fresh claim.
export const lockOwner = (pid) => { try { if (process.platform !== "linux") return `${pid} ${execFileSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, LC_ALL: "C", TZ: "UTC" } }).trim()}`; const stat = readFileSync(`/proc/${pid}/stat`, "utf8"); return `${pid} ${readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()}:${stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]}`; } catch { return `${pid} `; } };
export function updateState(home, change) {
  const lock = join(home, "state.lock"), claim = `${lock}.claim`, me = (updateState.me ??= lockOwner(process.pid)), mine = `${lock}.${process.pid}`, running = {};
  const dead = (file) => {
    const owner = readFileSync(file, "utf8"), pid = owner.split(" ")[0];
    try { if (pid === String(process.pid) || !process.kill(Number(pid), 0)) return true; } catch (err) { if (err.code !== "EPERM") return err.code === "ESRCH"; }
    if (owner.length < pid.length + 2 || performance.now() < running[owner]) return false;
    return ![`${pid} `, owner].includes(lockOwner(pid)) || !(running[owner] = performance.now() + 1000);
  };
  const take = (file) => { try { return linkSync(mine, file), true; } catch (err) { if (err.code === "EEXIST") return false; throw err; } };
  writeFileSync(mine, me, { mode: 0o600 });
  try {
    for (; !take(lock); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10)) try {
      if (!dead(lock)) continue;
      if (!take(claim)) { if (dead(claim)) throw new Error(`${claim} was left by a process that is no longer running; remove it and retry`); continue; }
      try { if (dead(lock)) unlinkSync(lock); } finally { unlinkSync(claim); }
    } catch (err) { if (err.code !== "ENOENT") throw err; }
  } finally { unlinkSync(mine); }
  try { const state = loadState(home); change(state); saveState(home, state); return state; } finally { try { if (readFileSync(lock, "utf8") === me) unlinkSync(lock); } catch {} }
}
const fail = (code, message) => Object.assign(new Error(message), { code });
const utf8 = (text) => new TextEncoder().encode(text);
const randomBytes = (n) => getRandomValues(new Uint8Array(n));
const nowText = () => new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
const clean = (text) => String(text).slice(0, 64).replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g, "?");
export const b64u = (bytes) => Buffer.from(bytes).toString("base64url");
export function unb64u(text, length) {
  const bytes = typeof text === "string" && /^[A-Za-z0-9_-]*$/.test(text) ? new Uint8Array(Buffer.from(text, "base64url")) : null;
  if (!bytes || b64u(bytes) !== text || (length !== undefined && bytes.length !== length)) throw fail("malformed", `not base64url${length === undefined ? "" : ` of ${length} bytes`}`);
  return bytes;
}
const suite = new CipherSuite({ kem: new DhkemX25519HkdfSha256(), kdf: new HkdfSha256(), aead: new Chacha20Poly1305() });
const importPrivate = (sk) => suite.kem.deserializePrivateKey(unb64u(sk, 32));
const importPublic = (pk) => suite.kem.deserializePublicKey(unb64u(pk, 32));
export async function generateKeys() {
  const { privateKey, publicKey } = await suite.kem.generateKeyPair(), raw = async (bytes) => b64u(new Uint8Array(await bytes));
  return { sk: await raw(suite.kem.serializePrivateKey(privateKey)), pk: await raw(suite.kem.serializePublicKey(publicKey)) };
}
export function uuidv7(now = Date.now()) {
  const b = randomBytes(16);
  b.set(Buffer.from(now.toString(16).padStart(12, "0"), "hex"));
  [b[6], b[8]] = [0x70 | (b[6] & 0x0f), 0x80 | (b[8] & 0x3f)];
  const h = Buffer.from(b).toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
export function publicPairCode(hubId, pairingId, agentPk) {
  const digest = createHash("sha256").update(`syncky-code-v3|${hubId}|${pairingId}|${agentPk}`).digest();
  const pad = n => String(n % 1000).padStart(3, "0");
  const first = 1 + digest.readUInt16BE(6) % 999;
  let second = 1 + digest.readUInt16BE(8) % 998;
  if (second >= first) second++;
  return { shown: `${pad(digest.readUInt16BE(0))} ${pad(digest.readUInt16BE(2))}`, choices: [0, first, second].map(offset => pad(digest.readUInt16BE(4) + offset)).sort() };
}
const CEK_INFO = utf8("syncky-cek-v1");
export const envelopeAad = (hubId, msgId, from, kind = "data", ...markers) => `syncky-v1|${hubId}|${msgId}|${from}${kind === "control" ? "|control" : ""}${["diagnostics", "access", "feature", "wake"].map((k, i) => markers[i] === undefined ? "" : `|${k}=${markers[i]}`).join("")}`;
const actionKinds = ["notification", "reminder", "calendar_event", "alarm", "clipboard", "location_request", "find_phone"];
function validMarker(e) {
  const has = k => Object.hasOwn(e, k), access = has("access"), diagnostics = has("diagnostics");
  if (has("feature")) return e.kind === "data" && !access && !diagnostics && actionKinds.includes(e.feature) && (e.feature === "find_phone" ? e.wake === "urgent" : !has("wake"));
  return !has("wake") && (!access || !diagnostics && e.kind === "control" && ["request", "reply"].includes(e.access)) && (!diagnostics || (e.diagnostics === "archive" ? e.kind === "data" : ["request", "reply"].includes(e.diagnostics) && e.kind === "control"));
}
const diagnosticsType = { archive: "diagnostics", request: "diagnostics_request", reply: "diagnostics_reply" };
const envelopeCap = (e) => e.kind === "data" ? 262_144 : Object.hasOwn(e, "access") ? 131_072 : 4_096;
function submittedEnvelopeBytes({ v, msg_id, kind, access, diagnostics, feature, wake, from, created_at, recipients, nonce, ciphertext }) {
  const entries = recipients.map((r) => ({ member_id: r?.member_id, enc: r?.enc, wrapped_key: r?.wrapped_key }));
  return Buffer.byteLength(JSON.stringify({ v, msg_id, kind, access, diagnostics, feature, wake, from, created_at, recipients: entries, nonce, ciphertext }));
}
export async function sealEnvelope({ hubId, from, sk, recipients, plaintext, msgId = uuidv7(), kind = "data", diagnostics, access }) {
  const markers = { ...(access === undefined ? {} : { access }), ...(diagnostics === undefined ? {} : { diagnostics }) };
  if (!["data", "control"].includes(kind)) throw fail("invalid_input", "invalid envelope kind");
  if (!validMarker({ kind, ...markers })) throw fail("invalid_input", "invalid marker");
  const aad = utf8(envelopeAad(hubId, msgId, from, kind, diagnostics, access));
  const [cek, nonce] = [randomBytes(32), randomBytes(12)];
  const senderKey = await importPrivate(sk), sealed = [];
  for (const r of recipients) {
    const ctx = await suite.createSenderContext({ recipientPublicKey: await importPublic(r.pk), senderKey, info: CEK_INFO });
    const wrapped = new Uint8Array(await ctx.seal(cek, aad));
    sealed.push({ member_id: r.member_id, enc: b64u(new Uint8Array(ctx.enc)), wrapped_key: b64u(wrapped) });
  }
  const ciphertext = new Uint8Array(await new Chacha20Poly1305().createEncryptionContext(cek).seal(nonce, utf8(plaintext), aad));
  cek.fill(0); const envelope = { v: 1, msg_id: msgId, kind, ...markers, from, created_at: nowText(), recipients: sealed, nonce: b64u(nonce), ciphertext: b64u(ciphertext) };
  if (submittedEnvelopeBytes(envelope) > envelopeCap(envelope)) throw fail("invalid_input", "envelope too large");
  return envelope;
}
export async function openEnvelope(e, { hubId, memberId, sk, registry, kind = "data" }) {
  if (e?.v !== 1 || !["data", "control"].includes(kind) || !validMarker(e) || e.kind !== kind || typeof e.msg_id !== "string" || typeof e.from !== "string") throw fail("malformed", "not an envelope");
  if (!Array.isArray(e.recipients) || e.recipients.length < 1) throw fail("malformed", "no recipients");
  if (submittedEnvelopeBytes(e) > envelopeCap(e)) throw fail("malformed", "envelope too large");
  const mine = e.recipients.find((r) => r?.member_id === memberId);
  if (!mine) throw fail("not_a_recipient", "this member is not a recipient");
  if (!Object.hasOwn(registry, e.from)) throw fail("unknown_sender", "sender is not a confirmed member");
  const [enc, wrapped, nonce, ciphertext] = [unb64u(mine.enc, 32), unb64u(mine.wrapped_key, 48), unb64u(e.nonce, 12), unb64u(e.ciphertext)];
  if (ciphertext.length < 16) throw fail("malformed", "ciphertext shorter than the tag");
  const aad = utf8(envelopeAad(hubId, e.msg_id, e.from, kind, e.diagnostics, e.access, e.feature, e.wake));
  let cek;
  try {
    const senderPublicKey = await importPublic(registry[e.from]);
    const ctx = await suite.createRecipientContext({ recipientKey: await importPrivate(sk), enc, info: CEK_INFO, senderPublicKey });
    cek = new Uint8Array(await ctx.open(wrapped, aad));
  } catch { throw fail("hpke_open_failed", "cannot unwrap the content key"); }
  try {
    const plain = await new Chacha20Poly1305().createEncryptionContext(cek).open(nonce, ciphertext, aad);
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(plain);
    const markedType = Object.hasOwn(e, "access") ? `access_${e.access}` : diagnosticsType[e.diagnostics];
    let inner; try { inner = JSON.parse(text); } catch { if (markedType) throw fail("inner_invalid", "invalid marked inner"); }
    if (markedType ? inner?.v !== 1 || inner.type !== markedType : ["access_request", "access_reply"].includes(inner?.type)) throw fail("inner_invalid", "invalid marked inner");
    if (e.feature && !(inner?.v === 1 && inner.type === "commands" && inner.commands?.length && inner.commands.every?.(c => c?.op === "action" && (c.type === e.feature || (c.type === "question" && e.feature === "notification"))))) throw fail("inner_invalid", "invalid marked inner");
    return text;
  } catch (err) {
    if (err.code === "inner_invalid") throw err;
    throw fail("aead_failed", "cannot decrypt the payload");
  } finally { cek.fill(0); }
}
const PAIR_SCHEME = /^syncky(?:-[a-z][a-z0-9]*(?:-[a-z0-9]+)*)?$/;
const isPairSchemeAllowed = (scheme, host) => scheme === "syncky" || !/(?:^|\.)syncky\.app\.?$/i.test(host) || host.toLowerCase() === `relay-${scheme.slice(7)}.syncky.app`;
const PAIR_KEYS = new Set("vrhpkns");
const LEGACY_PAIR_KEYS = ["t", "c", "a", "request_ref", "read", "write"];
const PAIRING_ID_RE = /^p_[A-Za-z0-9_-]{22}$/;
const isB64u = (v, length) => { try { return !!unb64u(v, length); } catch { return false; } };
const RELAY_RE = /^(?:[A-Za-z0-9.-]{1,253}|\[[0-9A-Fa-f:.]{2,45}\])(?::([1-9][0-9]{0,4}))?$/;
const PAIR_CHECKS = {
  r: (v) => { const m = RELAY_RE.exec(v); return !!m && (m[1] === undefined || Number(m[1]) <= 65535); },
  h: (v) => /^hub_[A-Za-z0-9_-]{22}$/.test(v),
  p: (v) => PAIRING_ID_RE.test(v), k: (v) => isB64u(v, 32),
  n: (v) => v.length >= 1 && v.length <= 64,
};
const pctEncode = (v) => encodeURIComponent(String(v).toWellFormed()).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
const pairingSite = (host) => /^relay-[a-z][a-z0-9]*(?:-[a-z0-9]+)*\.syncky\.app$/.test(host) ? host.slice(6) : "syncky.app";
function pairValue(raw) {
  try { if (raw?.isWellFormed()) return decodeURIComponent(raw); } catch {}
}
export function parsePairUri(uri, allowInsecure = false) {
  const bad = (param) => ({ ok: false, error: "invalid_uri", param });
  if (typeof uri !== "string") return bad("scheme");
  let payload, legacyScheme;
  if (uri.startsWith("https://")) {
    const [, site, path, delimiter, body] = /^https:\/\/([^/?#]*)([^?#]*)([?#]?)(.*)$/s.exec(uri);
    const relay = pairValue(/(?:^|&)r=([^&]*)/.exec(uri.slice(uri.indexOf("#") + 1))?.[1] ?? "");
    if (site !== "syncky.app" && (!PAIR_CHECKS.r(relay) || site !== pairingSite(relay.split(":")[0].toLowerCase()))) return bad("host");
    if (path !== "/pair") return bad("path");
    if (delimiter === "?") return bad("query");
    payload = body;
  } else {
    const legacy = /^(syncky(?:-[a-z][a-z0-9]*(?:-[a-z0-9]+)*)?):\/\/([^?#]*)\??(.*)$/s.exec(uri);
    if (!legacy) return bad("scheme");
    if (legacy[2] !== "pair") return bad("host");
    if (legacy[3].includes("#")) return bad("fragment");
    [, legacyScheme, , payload] = legacy;
  }
  const segments = payload.split("&").filter(Boolean).map(segment => segment.split(/=(.*)/s, 2));
  const version = segments.find(([key, raw]) => key === "v" && raw !== undefined);
  if (["1", "2"].includes(pairValue(version?.[1]))) return { ok: false, error: "unsupported_version" };
  const p = Object.create(null);
  for (const [key, raw] of segments) {
    if (raw === undefined && key === "a") return bad(key);
    if (key === "p" || raw === undefined || !(PAIR_KEYS.has(key) || LEGACY_PAIR_KEYS.includes(key))) continue;
    if (Object.hasOwn(p, key)) return bad(key);
    p[key] = pairValue(raw);
    if (p[key] === undefined) return bad(key === "a" ? key : "encoding");
  }
  if (p.v !== "3") return p.v === undefined ? bad("v") : { ok: false, error: "unsupported_version" };
  const ids = segments.filter(([key]) => key === "p");
  if (ids.length && (ids.length !== 1 || ids[0][1] === undefined || (p.p = pairValue(ids[0][1])) === undefined)) return bad("p");
  for (const key of Object.keys(PAIR_CHECKS)) if (p[key] === undefined) return bad(key);
  for (const key of LEGACY_PAIR_KEYS) if (segments.some(([name]) => name === key)) return bad(key);
  for (const [key] of segments) if (!PAIR_KEYS.has(key)) return bad(key);
  if (!PAIR_CHECKS.r(p.r)) return bad("r");
  if (legacyScheme && !isPairSchemeAllowed(legacyScheme, p.r.split(":")[0])) return bad("scheme");
  for (const key of ["h", "p", "k", "n"]) if (!PAIR_CHECKS[key](p[key])) return bad(key);
  if (p.s !== undefined && p.s !== "http") return bad("s");
  if (p.s !== undefined && !allowInsecure) return { ok: false, error: "insecure_relay" };
  return { ok: true, relay_base: `${p.s ? "http" : "https"}://${p.r}`, hub_id: p.h, pairing_id: p.p, agent_public_key: p.k, agent_name: p.n };
}
export function buildPairUri({ relay_base, hub_id, pairing_id, agent_public_key, agent_name, url_scheme = null }) {
  if (!PAIRING_ID_RE.test(pairing_id)) throw fail("invalid_input", "a v3 pairing id is required");
  if (url_scheme !== null && !(typeof url_scheme === "string" && PAIR_SCHEME.test(url_scheme))) throw fail("invalid_url_scheme", "unsupported URL scheme");
  const query = { r: relay_base.replace(/^https?:\/\//, ""), h: hub_id, p: pairing_id, k: agent_public_key, n: agent_name };
  const relayHost = query.r.split(":")[0].toLowerCase();
  const site = url_scheme === null ? pairingSite(relayHost) : url_scheme === "syncky" ? "syncky.app" : `${url_scheme.slice(7)}.syncky.app`;
  if (url_scheme !== null && !isPairSchemeAllowed(url_scheme, relayHost)) throw fail("invalid_url_scheme", "unsupported URL scheme");
  const params = Object.entries(query).map(([key, value]) => `&${key}=${pctEncode(value)}`).join("");
  return `https://${site}/pair#v=3${params}${relay_base.startsWith("http://") ? "&s=http" : ""}`;
}
export async function buildDisplayPairUri(input, token, drawSalt = () => b64u(randomBytes(16))) {
  const longUri = buildPairUri(input), relay = new URL(input.relay_base), site = pairingSite(relay.hostname);
  const { hub_id, pairing_id, agent_public_key, agent_name } = input;
  if (relay.protocol !== "https:" || relay.port || (site === "syncky.app" && relay.hostname !== "relay.syncky.app")) return longUri;
  if (new URL(longUri).hostname !== site || typeof agent_name !== "string" || !PAIR_CHECKS.n(agent_name) || !agent_name.isWellFormed() || /[\u0000-\u001f\u007f-\u009f]/u.test(agent_name)) return longUri;
  const salt = drawSalt();
  const fingerprint = b64u(createHash("sha256").update(`syncky-link-v3|${agent_public_key}|${hub_id}|${pairing_id}|${salt}|${agent_name}`).digest().subarray(0, 16));
  const stored = await createPairLink(relay.origin, token, { pairing_id, agent_name, salt, fingerprint });
  return stored ? `https://${site}/pair#v=3${fingerprint}` : longUri;
}
async function createPairLink(relay, token, record) {
  try {
    const response = await fetch(`${relay}/v1/pair-links`, { method: "POST", redirect: "error",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(record), signal: AbortSignal.timeout(5000),
    });
    void response.body?.cancel().catch(() => {});
    return response.status === 201;
  } catch { return false; }
}
function renderTerminalQr(uri) {
  const qr = new QRCode(-1, QRErrorCorrectLevel.L);
  qr.addData(uri); qr.make();
  const margin = 2, size = qr.modules.length + 2 * margin;
  const halves = ["█▀", "▄ "];
  const dark = (x, y) => Number(qr.modules[y - margin]?.[x - margin] === true);
  const row = (y) => Array.from({ length: size }, (_, x) => halves[dark(x, y)][dark(x, y + 1)]).join("");
  return Array.from({ length: Math.ceil(size / 2) }, (_, i) => row(i * 2)).join("\n");
}
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
export async function relayCall(state, method, path, { body, headers = {} } = {}) {
  const init = { method, body, redirect: "error", headers: { Accept: "application/json", ...headers } };
  if (state.token) init.headers.Authorization = `Bearer ${state.token}`;
  if (body !== undefined) init.headers["Content-Type"] = "application/json; charset=utf-8";
  for (let attempt = 1; ; attempt++) {
    const limit = AbortSignal.timeout(15_000), res = await fetch(`${state.relay}${path}`, { ...init, signal: limit }).catch((err) => { throw fail("network_error", `relay unreachable: ${err.cause?.code ?? err.name}`); });
    const reader = res.body?.getReader(), decoder = new TextDecoder(), cap = (method === "GET" && /^\/v1\/messages(?:\?|$)/.test(path) ? 9 : 1) * 1024 * 1024;
    let text = "", size = 0, json; const stopped = new Promise((stop) => limit.addEventListener("abort", () => stop({ done: true })));
    try {
      for (; reader;) {
        const { done, value } = await Promise.race([reader.read(), stopped]);
        if (done) { limit.throwIfAborted(); break; }
        if ((size += value.byteLength) > cap) throw fail("invalid_response", "relay response exceeds byte limit");
        text += decoder.decode(value, { stream: true });
      }
      try { json = res.status === 204 ? null : JSON.parse(text + decoder.decode()); } catch {}
    } catch (err) { throw err.code === "invalid_response" ? err : fail("network_error", "relay body could not be read"); } finally { if (reader) { await reader.cancel().catch(() => {}); reader.releaseLock(); } }
    if (res.ok) { if (json !== undefined) return json; throw fail("invalid_response", `relay ${res.status}: the body is not JSON`); }
    const header = res.headers.get("retry-after") ?? "", wait = /^[0-9]{1,5}$/.test(header) ? Number(header) : 1;
    if (attempt === 1 && (res.status === 429 || res.status >= 500) && wait <= 60) { await sleep(wait * 1000); continue; }
    const code = typeof json?.error === "string" ? clean(json.error) : "relay_error";
    if (code === "invalid_invite") throw fail("registration_refused", "The relay refused registration. Tell the owner and stop; do not retry.");
    const hint = code === "invalid_token" ? " (The relay refused this identity. Stop, keep this home and tell the owner.)" : "";
    throw Object.assign(fail(code, `relay ${res.status} ${code}: ${clean(json?.message ?? "no message")}${hint}`), { status: res.status, details: json?.details });
  }
}
async function init(home, { relay, invite = process.env.SYNCKY_INVITE, name }) {
  const keys = await generateKeys(), reg = await relayCall({ relay }, "POST", "/v1/agents/register", { body: JSON.stringify({ name, public_key: keys.pk }), headers: invite ? { "X-Syncky-Invite": invite } : {} });
  if (!(/^hub_[\w-]{22}$/.test(reg?.hub_id) && MEMBER_ID_RE.test(reg.member_id) && typeof reg.token === "string" && /^sk_(hub_[\w-]{22})_[\w-]{40}$/.exec(reg.token)?.[1] === reg.hub_id)) throw fail("invalid_response", "the relay returned a malformed registration");
  const { hub_id, member_id, token } = reg;
  saveState(home, { relay, name, hub_id, member_id, token, sk: keys.sk, pk: keys.pk, webhook_url: null, last_seq: 0, acked_seq: 0, members: {}, commands: {} });
  console.log(`Registered ${member_id} in ${hub_id}. Next: pair`);
}
const PAIRING_REPLY_MS = 900_000;
async function waitForPhone(home, state, deadline) {
  const p = await relayCall(state, "POST", "/v1/pairings", { body: '{"public":true}' }), limit = Date.now() + 86_400_000;
  if (p?.public_join !== true) throw fail("pairing_public_unsupported", "This relay does not support public pairing links. Update the relay.");
  const expires = new Date(typeof p.expires_at === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/.test(p.expires_at) ? p.expires_at : NaN);
  if (!PAIRING_ID_RE.test(p.pairing_id) || p.hub_id !== state.hub_id || !Number.isFinite(expires.getTime()) || expires.toISOString().slice(0, 19) !== p.expires_at.slice(0, 19)) throw fail("invalid_response", "malformed pairing");
  const expiry = expires.getTime() > limit ? new Date(Math.floor(limit / 1000) * 1000) : expires, uri = await buildDisplayPairUri({ relay_base: state.relay, hub_id: state.hub_id, pairing_id: p.pairing_id, agent_public_key: state.pk, agent_name: state.name }, state.token);
  const { shown, choices } = publicPairCode(state.hub_id, p.pairing_id, state.pk), answer = choices[randomInt(3)];
  updateState(home, (s) => {
    for (const m of Object.values(s.members)) if (m.state === "joined") delete m.answer;
    s.active_pairing = p.pairing_id;
  });
  console.log(`\`\`\`text\n${renderTerminalQr(uri)}\n\`\`\`\n${uri}\nPairing code (for the owner: show it in this chat, they pick it on the iPhone): ${shown} ${answer}\nLink expires_at: ${expiry.toISOString().replace(".000Z", "Z")}\nKeep this pair session running. As soon as the QR prints, start or reuse one background poll for the same home unless the owner chose on-request receiving. Check whether the background poll is running, then send the pairing details and tell the owner whether a background poll is running for this home. If they chose on-request receiving, say the pair session is still running to finish pairing.`);
  for (; ; await sleep(2000)) {
    const s = await relayCall(state, "GET", `/v1/pairings/${p.pairing_id}`);
    if (s?.status === "completed") {
      if (!MEMBER_ID_RE.test(s.member_id) || !PAIR_CHECKS.k(s.public_key)) throw fail("invalid_response", "malformed pairing status");
      return [s.member_id, { name: clean(s.device_name ?? "phone"), pk: s.public_key, state: "joined" }, { answer, pick_until: expiry.getTime() + PAIRING_REPLY_MS }, p.pairing_id];
    }
    if (s?.status !== "pending") throw fail("pairing_expired", "the pairing expired; run pair again");
    if (Date.now() >= deadline) throw fail("timeout", "the pair session ended before a phone joined. Run pair again.");
  }
}
async function finishPick(home, state, id, tag = "pairing") {
  const m = state.members[id];
  if (m?.state !== "joined" || (!m.pick && m.pick_until !== undefined && m.answer && Date.now() <= m.pick_until)) return;
  let outcome = "rejected";
  if (m.pick === "ok") {
    const envelope = await sealEnvelope({ hubId: state.hub_id, from: state.member_id, sk: state.sk, recipients: [{ member_id: id, pk: m.pk }], plaintext: '{"v":1,"type":"confirmed"}', kind: "control" });
    outcome = await relayCall(state, "POST", "/v1/messages", { body: JSON.stringify(envelope) }).then(() => "confirmed", err => err.code === "unknown_recipient" ? "revoked" : Promise.reject(err));
  } else {
    await relayCall(state, "DELETE", `/v1/members/${id}`).catch((err) => err.code === "not_found" || Promise.reject(err));
  }
  const updated = updateState(home, ({ members: { [id]: current } }) => { if (current.state === "joined") Object.assign(current, { state: outcome, answer: undefined }); });
  if (m.pick) console.log(`${tag}: ${id} ${outcome === "confirmed" ? "picked the right code; confirmed" : outcome === "rejected" ? "picked the wrong code or picked too late; revoked" : "left before confirming"}`);
  return updated;
}
async function finishPicks(home, state, discardOlder = false) {
  const joined = Object.entries(state.members).filter(([, m]) => m.state === "joined");
  for (const [id, m] of joined) if (m.pick) await finishPick(home, loadState(home), id);
  const unfinished = joined.filter(([, m]) => !m.pick && m.pick_until === undefined);
  if (unfinished.length) console.log("This home has an unfinished pairing from an older version. Run pair again.");
  if (discardOlder) for (const [id] of unfinished) await finishPick(home, loadState(home), id);
}
export async function pair(home, state, { wait = "600" }) {
  const deadline = Date.now() + Number(wait) * 1000;
  await finishPicks(home, state, true);
  const [id, joined, pick, pairingId] = await waitForPhone(home, state, deadline);
  updateState(home, (s) => {
    if (Object.hasOwn(s.members, id) && s.members[id].pk !== joined.pk) throw fail("key_conflict", `${id} is known with another key`);
    const m = s.members[id] ??= joined;
    if (m.state !== "joined" || m.pick) return;
    m.pick_until = pick.pick_until;
    if (s.active_pairing === pairingId) m.answer = pick.answer;
  });
  console.log(`Device "${joined.name}" (${id}) joined. Waiting for it to pick the code...`);
  for (; ; await sleep(2000)) {
    await pollOnce(home);
    const m = loadState(home).members[id];
    if (m.state === "confirmed") return console.log(`Confirmed ${id}.`);
    if (m.pick === "wrong") throw fail("pair_pick_wrong", `${id} picked the wrong code or picked too late and was revoked; run pair again`);
    if (m.state !== "joined") throw fail("member_revoked", `${id} left before confirming; run pair again`);
    if (Date.now() >= Math.min(deadline, m.pick_until)) throw fail("timeout", `${id} has not picked the code. Keep this pairing while its pick window is open. If no poller is running, use poll --once within that window. Start a replacement only after this pairing can no longer finish.`);
  }
}
export async function handleMessage(home, state, msg) {
  const tag = `seq ${msg.seq}`, sender = Object.hasOwn(state.members, msg.from) ? state.members[msg.from] : null;
  const pickCheck = msg.kind === "control" && sender?.state === "joined" && sender.pick_until !== undefined && !sender.pick;
  if (!validMarker(msg)) return console.log(`${tag}: skipped (malformed)`);
  if (msg.kind === "control" && !pickCheck && !Object.hasOwn(msg, "access") && (sender?.state !== "confirmed" || Object.hasOwn(msg, "diagnostics"))) return console.log(`${tag}: skipped (control message)`);
  let inner;
  if (msg.kind !== "system") {
    const registry = pickCheck ? { [msg.from]: sender.pk } : Object.fromEntries(Object.entries(state.members).filter(([, m]) => m.state === "confirmed").map(([id, m]) => [id, m.pk]));
    inner = await openEnvelope(msg, { hubId: state.hub_id, memberId: state.member_id, sk: state.sk, registry, kind: msg.kind }).then(JSON.parse).catch((err) => err);
    if (inner instanceof Error) return console.log(`${tag}: skipped (${msg.kind === "control" && !pickCheck && !Object.hasOwn(msg, "access") ? "control message" : inner.code ?? "inner_invalid"})`);
    if (pickCheck && !Object.hasOwn(msg, "access")) return checkPick(home, msg.from, sender.pk, inner, tag);
    if (msg.kind === "control" && inner?.v === 1 && inner.type === "request_status" && inner.status === "awaiting_user" && ["access_request", "diagnostics_request"].includes(inner.request) && /^[a-f0-9]{32}$/.test(inner.request_ref)) return console.log(`${tag}: ${inner.request} ${inner.request_ref}: awaiting_user`);
    if (msg.kind === "control") return console.log(`${tag}: skipped (control message)`);
    if (inner?.v !== 1 || inner.type !== "sync" || inner.device !== msg.from) return console.log(`${tag}: skipped (${Number.isInteger(inner?.v) && inner.v !== 1 ? "unsupported_version" : "inner_invalid"})`);
  }
  const members = msg.kind === "system" && msg.event === "member_revoked" ? (await relayCall(state, "GET", "/v1/members"))?.members : [];
  if (!Array.isArray(members) || !members.every((m) => MEMBER_ID_RE.test(m?.member_id))) throw fail("invalid_response", "malformed member list");
  updateState(home, (state) => {
    if (msg.kind === "system") {
      const b = msg.body ?? {}, known = Object.hasOwn(state.members, b.member_id) ? state.members[b.member_id] : null;
      if (msg.event === "member_joined" && !known && MEMBER_ID_RE.test(b.member_id) && PAIR_CHECKS.k(b.public_key)) {
        state.members[b.member_id] = { name: clean(b.device_name ?? "phone"), pk: b.public_key, state: "joined" };
        if (state.active_pairing && PAIRING_ID_RE.test(b.pairing_id) && b.pairing_id !== state.active_pairing) state.members[b.member_id].pick_until = 0;
      }
      if (msg.event === "member_revoked" && known && !members.some((m) => m.member_id === b.member_id)) Object.assign(known, { state: "revoked", answer: undefined });
      for (const c of Object.values(state.commands)) if (msg.event === "message_expired" && c.msg_id === b.msg_id && ["pending", "sent"].includes(c.state) && !c.awaiting_user) c.state = "expired";
      return console.log(`${tag}: ${clean(msg.event)}${typeof b.member_id === "string" ? ` ${clean(b.member_id)}` : ""}`);
    }
    const list = (x) => (Array.isArray(x) ? x : []), types = list(inner.samples).map((s) => (/^[a-z0-9_]{1,64}$/.test(s?.type) ? s.type : "unknown"));
    for (const a of list(inner.acks)) {
      const c = Object.hasOwn(state.commands, a?.command_id) ? state.commands[a.command_id] : null;
      if (c?.to !== msg.from || (a.version ?? 1) !== c.version || !(["pending", "sent", "expired"].includes(c.state) || (c.state === "applied" && a.status === "deleted_by_user"))) continue;
      if (a.status === "awaiting_user" && a.reason === undefined && a.detail === undefined) Object.assign(c, { state: "sent", awaiting_user: true }); else if (["applied", "rejected", "deleted_by_user"].includes(a.status)) { c.state = a.status; delete c.awaiting_user; delete c.reason; delete c.detail; }
      if (a.status === "rejected") c.reason = /^[a-z_]{1,32}$/.test(a.reason) ? a.reason : "unknown";
      if (a.status === "rejected" && typeof a.detail === "string" && /^[a-z_]{1,32}$/.test(a.detail)) c.detail = a.detail;
    }
    const counts = [...new Set(types)].map((t) => `${t}=${types.filter((x) => x === t).length}`).join(" ") || "none";
    console.log(`${tag}: sync from ${msg.from}: samples ${counts}; deleted ${list(inner.deleted).length}; acks ${list(inner.acks).length}${list(inner.summaries).length ? `; summaries ${list(inner.summaries).length}` : ""}`);
  });
}
async function checkPick(home, id, pk, inner, tag) {
  if (inner?.v !== 1 || inner.type !== "pair_pick" || typeof inner.choice !== "string" || !/^[0-9]{3}$/.test(inner.choice) || Object.keys(inner).length !== 3) return console.log(`${tag}: skipped (control message)`);
  const state = updateState(home, (s) => {
    const m = s.members[id];
    if (m?.state !== "joined" || m.pk !== pk || m.pick || m.pick_until === undefined) return;
    m.pick = inner.choice === m.answer && Date.now() <= m.pick_until ? "ok" : "wrong";
    delete m.answer;
  });
  if (state.members[id]?.pick) await finishPick(home, state, id, tag);
}
export const MAX_MESSAGE_SEQ = 1_000_000_000_000;
const isSeq = n => Number.isSafeInteger(n) && n >= 0 && n <= MAX_MESSAGE_SEQ;
async function acknowledge(home, state, seq) {
  try { await relayCall(state, "POST", "/v1/acks", { body: JSON.stringify({ up_to_seq: seq }) }); }
  catch (err) {
    if (err.status !== 400 || err.code !== "invalid_request" || err.details?.field !== "up_to_seq") throw err;
    updateState(home, s => { s.last_seq = s.acked_seq = 0; }); return false;
  }
  updateState(home, s => (s.acked_seq = seq)); return true;
}
export async function pollOnce(home) {
  await finishPicks(home, loadState(home));
  for (let after; ;) {
    const state = loadState(home), page = await relayCall(state, "GET", `/v1/messages?${after === undefined ? "" : `after=${after}&`}limit=100`);
    if (!Array.isArray(page?.messages) || !(page.next_after === undefined && !page.messages.length || isSeq(page.next_after))) throw fail("invalid_response", "malformed message page");
    let previous = after ?? -1, done, waiting = null;
    for (const msg of page.messages) { if (!isSeq(msg?.seq) || msg.seq <= previous) throw fail("invalid_response", "message without an ascending seq"); previous = msg.seq; }
    if (page.messages.length && page.next_after !== previous) throw fail("invalid_response", "malformed message page");
    for (const msg of page.messages) {
      let fresh = loadState(home); const m = Object.hasOwn(fresh.members, msg.from) ? fresh.members[msg.from] : null;
      if (m?.state === "joined" && (msg.kind === "data" || m.pick_until === undefined)) {
        fresh = m.pick_until === undefined ? undefined : await finishPick(home, fresh, msg.from);
        if (!fresh) { waiting = msg.from; break; }
      }
      if (!fresh.seen?.includes(msg.msg_id)) await handleMessage(home, fresh, msg); done = msg.seq;
    }
    if (done !== undefined) {
      const ids = page.messages.filter(m => m.seq <= done && typeof m.msg_id === "string" && m.msg_id.length <= 64).map(m => m.msg_id);
      updateState(home, s => { s.seen = [...new Set([...(s.seen ?? []), ...ids])].slice(-500); s.last_seq = done; s.acked_seq = Math.min(s.acked_seq ?? 0, Math.max(0, page.messages[0].seq - 1)); });
      if (!await acknowledge(home, state, done)) return;
    } else if (!waiting) updateState(home, s => { if (page.next_after !== undefined) s.last_seq = Math.min(s.last_seq, page.next_after); s.acked_seq = s.last_seq; });
    if (waiting) return console.log(`Holding messages from ${waiting} until it picks the code pair shows. Keep this pairing while its pick window is open. If no poller is running, use poll --once within that window. Start a replacement only after this pairing can no longer finish.`);
    if (page.has_more !== true || done === undefined) return; after = done;
  }
}
export const pollDue = (state, tick, at = Date.now()) => tick % 6 === 0 || Object.values(state.commands).some((c) => ["pending", "sent"].includes(c.state) && at - parseInt(c.msg_id.replace("-", "").slice(0, 12), 16) < 900_000);
async function poll(home, once) {
  if (once) return pollOnce(home);
  for (let tick = 0; ; tick++, await sleep(300_000)) {
    if (!pollDue(loadState(home), tick)) continue;
    try { await pollOnce(home); } catch (err) { if (err.code === "invalid_token") throw err; console.error(`poll failed: ${err.message}`); }
  }
}
async function sendWater(home, state, { liters, to }) {
  const target = Object.hasOwn(state.members, to) ? state.members[to] : null;
  if (target?.state !== "confirmed") throw exitError(2, `send-water: ${to} is not a confirmed device; run pair first`);
  const msgId = uuidv7(); let command_id;
  updateState(home, (s) => {
    command_id = `c_${Object.keys(s.commands).length + 1}`;
    s.commands[command_id] = { to, version: 1, msg_id: msgId, state: "pending" };
  });
  const at = nowText(), plaintext = JSON.stringify({ v: 1, type: "commands", commands: [{ command_id, version: 1, op: "write", type: "dietary_water", value: liters, unit: "L", start: at, end: at }] });
  const envelope = await sealEnvelope({ hubId: state.hub_id, from: state.member_id, sk: state.sk, recipients: [{ member_id: to, pk: target.pk }], plaintext, msgId });
  const res = await relayCall(state, "POST", "/v1/messages", { body: JSON.stringify(envelope) });
  updateState(home, ({ commands: { [command_id]: c } }) => (c.state === "pending" || c.awaiting_user) && Object.assign(c, { state: "sent", seq: res?.seq }));
  console.log(`Sent ${command_id} to ${to}. Poll for the phone's acknowledgment.`);
}
const COMMANDS = {
  init: { options: { relay: { type: "string" }, invite: { type: "string" }, name: { type: "string" } } },
  pair: { options: { wait: { type: "string" } } },
  poll: { options: { once: { type: "boolean" } } },
  "send-water": { options: { to: { type: "string" } }, positionals: 1 },
  status: { options: {} },
};
export function parseCommand(argv) {
  const [name, ...rest] = argv, spec = COMMANDS[name];
  if (!spec) throw usage(name ? `unknown command: ${name}` : "missing command");
  let parsed;
  try { parsed = parseArgs({ args: rest, options: spec.options, allowPositionals: true, strict: true }); } catch (err) { throw usage(err.message); }
  const { values, positionals } = parsed;
  if (positionals.length !== (spec.positionals ?? 0)) throw usage(`${name}: unexpected arguments`);
  if (name === "init") {
    if (!values.relay) throw usage("init: --relay is required");
    const url = URL.parse(values.relay); if (!/^https?:$/.test(url?.protocol)) throw usage("init: --relay must be an http(s) URL");
    values.relay = url.origin; values.name ??= "Syncky minimal agent";
    if (values.name.trim() === "" || values.name.length > 64 || /[\u0000-\u001f\u007f]/.test(values.name)) throw usage("init: --name must be 1 to 64 characters without control characters");
  }
  if (name === "pair" && values.wait !== undefined && !/^[1-9][0-9]{0,4}$/.test(values.wait)) throw usage("pair: --wait must be a whole number of seconds");
  if (name === "send-water") {
    const liters = Number(positionals[0]);
    if (!/^[0-9]+(\.[0-9]+)?$/.test(positionals[0]) || !Number.isFinite(liters)) throw usage("send-water: <liters> must be a decimal number, 0 or more");
    if (!MEMBER_ID_RE.test(values.to ?? "")) throw usage("send-water: --to <member_id> is required (m_dev_N)");
    values.liters = liters;
  }
  return { name, values };
}
async function main(argv) {
  const { name, values } = parseCommand(argv), home = resolve(process.env.SYNCKY_HOME || ".syncky-minimal"), state = loadState(home);
  if (name === "init" && state) throw exitError(2, `already initialized (${join(home, "state.json")}); reuse it`);
  if (name === "init") return init(home, values);
  if (!state) throw exitError(3, `not initialized: run init first (state: ${join(home, "state.json")})`);
  if (name === "pair") return pair(home, state, values);
  if (name === "poll") return poll(home, values.once);
  if (name === "send-water") return sendWater(home, state, values);
  console.log(`relay ${state.relay}\nhub ${state.hub_id}, this agent ${state.member_id} "${clean(state.name)}"\nlast seq ${state.last_seq}`);
  for (const [id, m] of Object.entries(state.members)) console.log(`member ${id} "${clean(m.name)}": ${m.state === "joined" ? "not confirmed" : m.state}`);
  for (const [id, c] of Object.entries(state.commands)) console.log(`command ${id} v${c.version} dietary_water to ${c.to}: ${c.state}${c.awaiting_user ? ` (awaiting_user) confirm_number ${String(createHash("sha256").update(`syncky-confirm-v1|${state.hub_id}|${state.member_id}|${id}|${c.version}`).digest().readUInt32BE(0) % 10000).padStart(4, "0")}` : ""}${c.reason ? ` (${c.reason}${c.detail ? `/${c.detail}` : ""})` : ""}`);
}
if (process.argv[1] && realpathSync(process.argv[1]) === import.meta.filename) {
  process.umask(0o077);
  try { await main(process.argv.slice(2)); } catch (err) {
    process.exitCode = err.exit ?? 1; console.error(err.exit ? err.message : `error: ${err.message}`);
  }
}
