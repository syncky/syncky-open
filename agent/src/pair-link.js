import { createHash } from "node:crypto";
import { relayOrigin } from "./config.js";
import { pairingSite } from "./url-scheme.js";

const SHORT_URI = /^https:\/\/([^/?#]+)\/pair#v=3([A-Za-z0-9_-]{22})$/;

export function linkFingerprint({ agentPublicKey, hubId, pairingId, salt, agentName }) {
  return createHash("sha256").update(`syncky-link-v3|${agentPublicKey}|${hubId}|${pairingId}|${salt}|${agentName}`, "utf8")
    .digest().subarray(0, 16).toString("base64url");
}

export function shortLinkSite(relayBase) {
  let url;
  try { url = new URL(relayOrigin(relayBase)); } catch { return null; }
  if (url.protocol !== "https:" || url.port) return null;
  const site = pairingSite(url.hostname);
  return url.hostname === "relay.syncky.app" || site !== "syncky.app" ? site : null;
}

export function isShortName(name) {
  return typeof name === "string" && name.length >= 1 && name.length <= 64 && name.isWellFormed() && !/[\u0000-\u001f\u007f-\u009f]/u.test(name);
}

export function buildShortPairUri(site, fingerprint) {
  const uri = `https://${site}/pair#v=3${fingerprint}`;
  if (!isShortPairUri(uri)) throw new TypeError("invalid short pairing link");
  return uri;
}

export function parseShortPairUri(uri) {
  const match = typeof uri === "string" && SHORT_URI.exec(uri);
  if (!match) return undefined;
  const [, site, fingerprint] = match;
  if (!/[AQgw]$/.test(fingerprint) || (site !== "syncky.app" && pairingSite(`relay-${site}`) !== site)) {
    return { ok: false, code: "invalid_uri", param: "link" };
  }
  return { ok: true, value: { short: true, site, fingerprint } };
}

export function isShortPairUri(uri) {
  return parseShortPairUri(uri)?.ok === true;
}
