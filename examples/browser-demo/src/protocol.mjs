import { CipherSuite, HkdfSha256 } from "@hpke/core";
import { DhkemX25519HkdfSha256 } from "@hpke/dhkem-x25519";
import { Chacha20Poly1305 } from "@hpke/chacha20poly1305";

const fail = (code, message) => Object.assign(new Error(message), { code });
export const utf8 = (text) => new TextEncoder().encode(text);
export const randomBytes = (n) => crypto.getRandomValues(new Uint8Array(n));
export const nowText = (ms = Date.now()) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

export function b64u(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// Reject anything that does not re-encode identically: padding, junk and non-canonical trailing bits.
export function unb64u(text, length) {
  let bytes = null;
  if (typeof text === "string" && /^[A-Za-z0-9_-]*$/.test(text) && text.length % 4 !== 1) {
    const binary = atob(text.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (text.length % 4)) % 4));
    bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
  }
  if (!bytes || b64u(bytes) !== text || (length !== undefined && bytes.length !== length)) {
    throw fail("malformed", `not base64url${length === undefined ? "" : ` of ${length} bytes`}`);
  }
  return bytes;
}

const isB64u = (v, length) => {
  try {
    return !!unb64u(v, length);
  } catch {
    return false;
  }
};

const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

export function uuidv7(now = Date.now()) {
  const b = randomBytes(16);
  const ms = now.toString(16).padStart(12, "0");
  for (let i = 0; i < 6; i++) b[i] = parseInt(ms.slice(i * 2, i * 2 + 2), 16);
  [b[6], b[8]] = [0x70 | (b[6] & 0x0f), 0x80 | (b[8] & 0x3f)];
  const h = hex(b);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

export const uuidTime = (id) => parseInt(id.replace("-", "").slice(0, 12), 16);

const suite = new CipherSuite({ kem: new DhkemX25519HkdfSha256(), kdf: new HkdfSha256(), aead: new Chacha20Poly1305() });
const importPrivate = (sk) => suite.kem.deserializePrivateKey(unb64u(sk, 32));
const importPublic = (pk) => suite.kem.deserializePublicKey(unb64u(pk, 32));

export async function generateKeys() {
  const { privateKey, publicKey } = await suite.kem.generateKeyPair();
  const raw = async (bytes) => b64u(new Uint8Array(await bytes));
  return { sk: await raw(suite.kem.serializePrivateKey(privateKey)), pk: await raw(suite.kem.serializePublicKey(publicKey)) };
}

export async function publicPairCode(hubId, pairingId, agentPk) {
  const d = new DataView(await crypto.subtle.digest("SHA-256", utf8(`syncky-code-v3|${hubId}|${pairingId}|${agentPk}`)));
  const pad = (n) => String(n % 1000).padStart(3, "0");
  const first = 1 + (d.getUint16(6) % 999);
  let second = 1 + (d.getUint16(8) % 998);
  if (second >= first) second++;
  return { shown: `${pad(d.getUint16(0))} ${pad(d.getUint16(2))}`, choices: [0, first, second].map((offset) => pad(d.getUint16(4) + offset)).sort() };
}

const CEK_INFO = utf8("syncky-cek-v1");
export const envelopeAad = (hubId, msgId, from, kind = "data", diagnostics, access, feature, wake) => `syncky-v1|${hubId}|${msgId}|${from}${kind === "control" ? "|control" : ""}${diagnostics === undefined ? "" : `|diagnostics=${diagnostics}`}${access === undefined ? "" : `|access=${access}`}${feature === undefined ? "" : `|feature=${feature}`}${wake === undefined ? "" : `|wake=${wake}`}`;
const validAccess = (kind, access) => kind === "control" && ["request", "reply"].includes(access);
const validDiagnostics = (kind, diagnostics) => diagnostics === "archive" ? kind === "data" : ["request", "reply"].includes(diagnostics) && kind === "control";

export async function sealEnvelope({ hubId, from, sk, recipients, plaintext, msgId = uuidv7(), kind = "data", diagnostics, access, feature }) {
  if (!["data", "control"].includes(kind)) throw fail("invalid_input", "kind must be data or control");
  if (diagnostics !== undefined && !validDiagnostics(kind, diagnostics)) throw fail("invalid_input", "invalid diagnostics");
  if (access !== undefined && (!validAccess(kind, access) || diagnostics !== undefined)) throw fail("invalid_input", "invalid access");
  if (feature !== undefined && (kind !== "data" || diagnostics !== undefined || !["card", "home", "notification"].includes(feature))) throw fail("invalid_input", "invalid feature");
  const aad = utf8(envelopeAad(hubId, msgId, from, kind, diagnostics, access, feature));
  const [cek, nonce] = [randomBytes(32), randomBytes(12)];
  const senderKey = await importPrivate(sk);
  const sealed = [];
  for (const r of recipients) {
    const ctx = await suite.createSenderContext({ recipientPublicKey: await importPublic(r.pk), senderKey, info: CEK_INFO });
    const wrapped = new Uint8Array(await ctx.seal(cek, aad));
    sealed.push({ member_id: r.member_id, enc: b64u(new Uint8Array(ctx.enc)), wrapped_key: b64u(wrapped) });
  }
  const ciphertext = new Uint8Array(await new Chacha20Poly1305().createEncryptionContext(cek).seal(nonce, utf8(plaintext), aad));
  cek.fill(0);
  return { v: 1, msg_id: msgId, kind, ...(access === undefined ? {} : { access }), ...(diagnostics === undefined ? {} : { diagnostics }), ...(feature === undefined ? {} : { feature }), from, created_at: nowText(), recipients: sealed, nonce: b64u(nonce), ciphertext: b64u(ciphertext) };
}

// The sender key comes only from `registry` (the confirmed phone, or the joined key for its pair_pick), never from the envelope or the relay.
export async function openEnvelope(e, { hubId, memberId, sk, registry, kind = "data" }) {
  if (e?.v !== 1 || !["data", "control"].includes(kind) || e.kind !== kind || typeof e.msg_id !== "string" || typeof e.from !== "string") throw fail("malformed", "not an envelope");
  if (Object.hasOwn(e, "diagnostics") && !validDiagnostics(e.kind, e.diagnostics)) throw fail("malformed", "invalid diagnostics");
  if (Object.hasOwn(e, "access") && (!validAccess(e.kind, e.access) || Object.hasOwn(e, "diagnostics"))) throw fail("malformed", "invalid access");
  if (!Array.isArray(e.recipients) || e.recipients.length < 1) throw fail("malformed", "no recipients");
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
  } catch {
    throw fail("hpke_open_failed", "cannot unwrap the content key");
  }
  let text;
  try {
    const plain = await new Chacha20Poly1305().createEncryptionContext(cek).open(nonce, ciphertext, aad);
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(plain);
  } catch {
    throw fail("aead_failed", "cannot decrypt the payload");
  } finally {
    cek.fill(0);
  }
  if (Object.hasOwn(e, "diagnostics")) {
    let inner;
    try { inner = JSON.parse(text); } catch { throw fail("inner_invalid", "invalid marked inner"); }
    if (inner?.v !== 1 || inner.type !== ({ request: "diagnostics_request", reply: "diagnostics_reply", archive: "diagnostics" })[e.diagnostics]) throw fail("inner_invalid", "invalid marked inner");
  }
  let accessInner; try { accessInner = JSON.parse(text); } catch { if (Object.hasOwn(e, "access")) throw fail("inner_invalid", "invalid marked inner"); }
  if (Object.hasOwn(e, "access") ? accessInner?.v !== 1 || accessInner.type !== `access_${e.access}` : ["access_request", "access_reply"].includes(accessInner?.type)) throw fail("inner_invalid", "invalid marked inner");
  return text;
}

export const PAIRING_ID_RE = /^p_[A-Za-z0-9_-]{22}$/;
const pctEncode = (v) => encodeURIComponent(String(v).toWellFormed()).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
const pairingSite = (host) => (/^relay-[a-z][a-z0-9]*(?:-[a-z0-9]+)*\.syncky\.app$/.test(host) ? host.slice(6) : "syncky.app");

export function buildPairUri({ relay_base, hub_id, pairing_id, agent_public_key, agent_name }) {
  if (!PAIRING_ID_RE.test(pairing_id)) throw fail("invalid_input", "a v3 pairing id is required");
  const query = { r: relay_base.replace(/^https?:\/\//, ""), h: hub_id, p: pairing_id, k: agent_public_key, n: agent_name };
  const params = Object.entries(query).map(([key, value]) => `&${key}=${pctEncode(value)}`).join("");
  return `https://${pairingSite(query.r.split(":")[0].toLowerCase())}/pair#v=3${params}${relay_base.startsWith("http://") ? "&s=http" : ""}`;
}

// The short link names a record the relay must store first; null when this relay or name cannot have one, and the caller shows the long link.
export async function shortPairLink({ relay_base, hub_id, pairing_id, agent_public_key, agent_name }, salt = b64u(randomBytes(16))) {
  const relay = new URL(relay_base);
  const site = pairingSite(relay.hostname);
  if (relay.protocol !== "https:" || relay.port || (site === "syncky.app" && relay.hostname !== "relay.syncky.app")) return null;
  if (typeof agent_name !== "string" || agent_name.length < 1 || agent_name.length > 64 || !agent_name.isWellFormed() || /[\u0000-\u001f\u007f-\u009f]/u.test(agent_name)) return null;
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", utf8(`syncky-link-v3|${agent_public_key}|${hub_id}|${pairing_id}|${salt}|${agent_name}`)));
  const fingerprint = b64u(digest.subarray(0, 16));
  return { uri: `https://${site}/pair#v=3${fingerprint}`, record: { pairing_id, agent_name, salt, fingerprint } };
}

export const MEMBER_ID_RE = /^m_(agent|dev)_[1-9][0-9]{0,5}$/;
export const isPublicKey = (v) => isB64u(v, 32);
export const clean = (text) => String(text).slice(0, 64).replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g, "?");
