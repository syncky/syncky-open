import nodeFs from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { randomBytes } from "node:crypto";
import { isUrlScheme } from "./url-scheme.js";

export const CONFIG_FILE = "config.json";
export const DEFAULT_HOME_DIR = ".syncky-agent";

export const PRODUCTION_RELAY_URL = "https://relay.syncky.app";

export const CONFIG_DEFAULTS = Object.freeze({
  relay_url: PRODUCTION_RELAY_URL,
  url_scheme: null,
  name: null,
  poll_interval_s: 1800,
  heartbeat: "on",
  fast_path: "on",
  always_on: "on",
  skill_updates: "off",
  self_update: "off",
});

export const POLL_INTERVAL_MIN_S = 300;
export const POLL_INTERVAL_MAX_S = 86_400;

const LOOPBACK_V4_RE = /^127(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

export function isLoopbackHost(host) {
  const h = String(host ?? "").toLowerCase().replace(/^\[(.*)\]$/, "$1");
  return h === "localhost" || h === "localhost." || h === "::1" || LOOPBACK_V4_RE.test(h);
}

export const CONFIG_ENV = Object.freeze({
  relay_url: "SYNCKY_RELAY_URL",
  url_scheme: "SYNCKY_URL_SCHEME",
  name: "SYNCKY_AGENT_NAME",
  poll_interval_s: "SYNCKY_POLL_INTERVAL_S",
  heartbeat: "SYNCKY_HEARTBEAT",
  fast_path: "SYNCKY_FAST_PATH",
  always_on: "SYNCKY_ALWAYS_ON",
  skill_updates: "SYNCKY_SKILL_UPDATES",
  self_update: "SYNCKY_SELF_UPDATE",
});

export const LOCAL_STATE_ERROR_CODES = Object.freeze([
  "already_initialized",
  "not_initialized",
  "insecure_permissions",
  "invalid_config",
  "invalid_url_scheme",
  "invalid_secrets",
  "key_mismatch",
  "corrupt_state",
  "schema_too_new",
  "migration_failed",
  "migration_required",
  "migration_source_changed",
  "migration_conflict",
  "home_locked",
  "ambiguous_target",
  "target_not_confirmed",
  "schema_invalid",
  "unsafe_ack",
  "invalid_response",
  "invalid_input",
  "invalid_state",
  "invalid_transition",
  "unknown_member",
  "key_conflict",
  "pairing_expired",
  "pairing_public_unsupported",
  "pair_pick_wrong",
  "pair_proof_invalid",
  "fingerprint_mismatch",
  "timeout",
  "tx_async",
  "inbox_scan_limit",
]);


export class LocalStateError extends Error {
  constructor(code, message, { detail, types, card_bytes, max_frames, field, lock } = {}) {
    super(message);
    this.name = "LocalStateError";
    this.code = code;
    if (detail !== undefined) this.detail = detail;
    if (types !== undefined) this.types = types;
    if (card_bytes !== undefined) this.card_bytes = card_bytes;
    if (max_frames !== undefined) this.max_frames = max_frames;
    if (field !== undefined) this.field = field;
    if (lock !== undefined) this.lock = lock;
  }
}

export function errorDetail(error) {
  if (!(error instanceof LocalStateError) || typeof error.detail !== "string" || !/^[a-z_]{1,64}$/.test(error.detail)) return {};
  const types = Array.isArray(error.types) && error.types.every(n => typeof n === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(n)) ? error.types : undefined;
  const card_bytes = error.detail === "too_large" && Number.isSafeInteger(error.card_bytes) && error.card_bytes > 0 ? error.card_bytes : undefined;
  const lock = error.code === "home_locked" && error.lock ? {
    ...(Number.isSafeInteger(error.lock.pid) && { pid: error.lock.pid }),
    ...(["receiver", "once", "state"].includes(error.lock.role) && { role: error.lock.role }), since: error.lock.since,
  } : undefined;
  return { detail: error.detail, ...(lock && { lock }), ...(types && { types }), ...(card_bytes !== undefined && { card_bytes }),
    ...(Number.isSafeInteger(error.max_frames) && { max_frames: error.max_frames }),
    ...(typeof error.field === "string" && error.field.length <= 200 && /^[a-z_]+(?:\[\d+\])?(?:\.[a-z_]+(?:\[\d+\])*)*$/.test(error.field) && { field: error.field }) };
}

export function validateUrlScheme(value, relayUrl) {
  if (!isUrlScheme(value, relayUrl === undefined ? undefined : new URL(relayOrigin(relayUrl)).hostname)) throw new LocalStateError("invalid_url_scheme", "unsupported URL scheme");
  return value;
}

export function agentHome({ flags = {}, env = process.env } = {}) {
  return flags.home ?? (env.SYNCKY_AGENT_HOME || join(homedir(), DEFAULT_HOME_DIR));
}

export function checkHome(home, { fs = nodeFs } = {}) {
  let st;
  try {
    st = fs.statSync(home);
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
    return null;
  }
  if (!st.isDirectory()) throw new LocalStateError("insecure_permissions", `agent home is not a directory: ${home}`);
  if ((st.mode & 0o777) !== 0o700 && fs.readdirSync(home).length > 0) {
    throw new LocalStateError(
      "insecure_permissions",
      `agent home ${home} has mode ${(st.mode & 0o777).toString(8)}; run chmod 700 on it`,
    );
  }
  return st;
}

export function ensureHome(home, { fs = nodeFs } = {}) {
  const st = checkHome(home, { fs });
  if (st === null) {
    fs.mkdirSync(home, { recursive: true, mode: 0o700 });
    fs.chmodSync(home, 0o700);
  } else if ((st.mode & 0o777) !== 0o700) {
    fs.chmodSync(home, 0o700);
  }
  return home;
}

export function writeFileAtomic(path, data, { fs = nodeFs } = {}) {
  const tmp = join(dirname(path), `.${basename(path)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  let fd = null;
  try {
    fd = fs.openSync(tmp, "wx", 0o600);
    fs.fchmodSync(fd, 0o600);
    fs.writeSync(fd, typeof data === "string" ? data : Buffer.from(data));
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmp, path);
  } catch (err) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
    try {
      fs.unlinkSync(tmp);
    } catch {}
    throw err;
  }
}

export function readJsonFile(path, { fs = nodeFs } = {}) {
  let text;
  try {
    text = fs.readFileSync(path, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return null;
    throw err;
  }
  let doc;
  try {
    doc = JSON.parse(text);
  } catch {
    throw new LocalStateError("corrupt_state", `${basename(path)} is not valid JSON`);
  }
  if (doc === null || typeof doc !== "object" || Array.isArray(doc)) {
    throw new LocalStateError("corrupt_state", `${basename(path)} is not a JSON object`);
  }
  return doc;
}

const SWITCH_VALUES = new Map([
  [true, "on"],
  ["on", "on"],
  [false, "off"],
  ["off", "off"],
]);

function coerce(key, value, source) {
  if (key === "url_scheme") {
    return value === null && (source === CONFIG_FILE || source === "config") ? null : validateUrlScheme(value);
  }
  if (key === "heartbeat" || key === "skill_updates") {
    if (!SWITCH_VALUES.has(value)) throw new LocalStateError("invalid_config", `${key} from ${source}: expected "on" or "off"`);
    return SWITCH_VALUES.get(value);
  }
  if (["fast_path", "always_on", "self_update"].includes(key) && value !== "on" && value !== "off") {
    throw new LocalStateError("invalid_config", `${key} from ${source}: expected "on" or "off"`);
  }
  if (key === "poll_interval_s") {
    const n = typeof value === "number" ? value : typeof value === "string" && /^[0-9]+$/.test(value) ? Number(value) : NaN;
    if (!Number.isSafeInteger(n) || n < POLL_INTERVAL_MIN_S || n > POLL_INTERVAL_MAX_S) {
      throw new LocalStateError("invalid_config", `${key} from ${source}: must be at least ${POLL_INTERVAL_MIN_S} and at most ${POLL_INTERVAL_MAX_S} whole seconds`, { detail: key });
    }
    return n;
  }
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") throw new LocalStateError("invalid_config", `${key} from ${source}: expected a string`);
  return value;
}

function pick(obj, key) {
  return obj != null && Object.hasOwn(obj, key) && obj[key] !== undefined ? obj[key] : undefined;
}

export function relayOrigin(value) {
  let url;
  try { url = new URL(value); } catch {}
  if (typeof value !== "string" || !/^https?:\/\//i.test(value) || /[\s\\?#@]/u.test(value) || !url || url.username || url.password
    || !["https:", "http:"].includes(url.protocol)
    || url.pathname !== "/") throw new LocalStateError("invalid_config", "relay requires an HTTP(S) origin without credentials, path, query or fragment");
  return url.origin;
}

function resolveKey(key, { flags = {}, env = process.env, file = {} } = {}) {
  const envValue = env[CONFIG_ENV[key]];
  if (pick(flags, key) !== undefined) return coerce(key, flags[key], "flag");
  if (envValue !== undefined && envValue !== "") return coerce(key, envValue, "env");
  if (pick(file, key) !== undefined) return coerce(key, file[key], CONFIG_FILE);
  return CONFIG_DEFAULTS[key];
}

export function resolveConfig(sources = {}) {
  const config = Object.fromEntries(Object.keys(CONFIG_DEFAULTS).map(key => [key, resolveKey(key, sources)]));
  // name_rev marks a name changed after init; SYNCKY_AGENT_NAME left in a service's environment must not undo it.
  if (Number.isSafeInteger(sources.file?.name_rev) && pick(sources.file, "name") != null) config.name = coerce("name", sources.file.name, CONFIG_FILE);
  // A saved refusal must hold against SYNCKY_SELF_UPDATE=on left in a service's saved environment.
  if (pick(sources.file, "self_update") !== undefined && coerce("self_update", sources.file.self_update, CONFIG_FILE) === "off") config.self_update = "off";
  return config;
}

export function saveSelfUpdate(home, value, { fs = nodeFs } = {}) {
  const doc = { ...loadConfigFile(home, { fs }), self_update: coerce("self_update", value, "config") };
  writeFileAtomic(join(home, CONFIG_FILE), `${JSON.stringify(doc, null, 2)}\n`, { fs });
  return doc.self_update;
}

export function loadConfigFile(home, { fs = nodeFs } = {}) {
  return readJsonFile(join(home, CONFIG_FILE), { fs }) ?? {};
}

export function skillUpdatesEnabled(home, { env = process.env, fs = nodeFs } = {}) {
  let file = {};
  // `skill` must work before init and with an unparseable config.json; a bad skill_updates value still fails below.
  try { file = loadConfigFile(home, { fs }); } catch {}
  return resolveKey("skill_updates", { env, file }) === "on";
}

export function loadConfig(home, { flags = {}, env = process.env, fs = nodeFs, initialized = false } = {}) {
  const file = loadConfigFile(home, { fs });
  const origin = initialized ? relayOrigin(file.relay_url) : null;
  const config = resolveConfig({ flags, env, file });
  config.relay_url = relayOrigin(config.relay_url);
  if (origin && config.relay_url !== origin) {
    throw new LocalStateError("invalid_config", "relay override differs from initialized origin");
  }
  return config;
}

export function saveConfig(home, config, { fs = nodeFs } = {}) {
  const doc = {};
  for (const key of Object.keys(CONFIG_DEFAULTS)) {
    const value = pick(config, key);
    if (value !== undefined) doc[key] = coerce(key, value, "config");
  }
  writeFileAtomic(join(home, CONFIG_FILE), `${JSON.stringify(doc, null, 2)}\n`, { fs });
  return doc;
}
