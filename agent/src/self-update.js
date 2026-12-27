import { execFile } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { accessSync, constants, copyFileSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { b64uDecode } from "./encoding.js";
import { cipherEntries, createCipherFiles, readHomeState, writeHomeState } from "./home-state.js";
import { uuidv7 } from "./ids.js";
import { atomicPrivateWrite, privateDirectory, withHomeLock } from "./protected-files.js";
import { isNewerVersion } from "./skill-update.js";
import { retryHomeLock } from "./thin-lock.js";
import metadata from "../package.json" with { type: "json" };

export const UPDATE_RESTART_EXIT_CODE = 75;
export const UPDATE_PACKAGE = "@syncky/agent";
export const UPDATE_SOURCE = Object.freeze({ repository: "https://github.com/syncky/syncky-open", workflow: ".github/workflows/release.yml",
  issuer: "https://token.actions.githubusercontent.com" });
export const UPDATE_TAGS_URL = "https://registry.npmjs.org/-/package/@syncky%2fagent/dist-tags";
export const updateAttestationsUrl = version => `https://registry.npmjs.org/-/npm/v1/attestations/@syncky%2fagent@${version}`;
const PROVENANCE = "https://slsa.dev/provenance/v1";
const VERSION_RE = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/;
const REF_RE = /^[0-9a-f]{32}$/;
const STALE_STAGE_MS = 3_600_000;
const NPM_TIMEOUT_MS = 300_000, FETCH_TIMEOUT_MS = 15_000, MAX_BODY_BYTES = 1_048_576;

export const isUpdateRequest = inner => inner?.type === "agent_update" && inner.v === 1 && REF_RE.test(inner.request_ref) && Object.keys(inner).length === 3;

export function standardInstall({ env = process.env, script = process.argv[1] } = {}) {
  if (env.SYNCKY_RUNNER) return null;
  const prefix = join(env.HOME || homedir(), ".local", "share", "syncky-agent");
  const expected = join(prefix, "node_modules", "@syncky", "agent", "dist", "syncky-agent.mjs");
  try {
    if (realpathSync(script) !== realpathSync(expected)) return null;
    accessSync(prefix, constants.W_OK);
    accessSync(join(prefix, "node_modules"), constants.W_OK);
    return prefix;
  } catch { return null; }
}

function runNpm(args, { cwd, env = process.env } = {}) {
  const path = [dirname(process.execPath), env.PATH].filter(Boolean).join(delimiter);
  return new Promise(resolve => execFile("npm", args, { cwd, env: { ...env, PATH: path }, timeout: NPM_TIMEOUT_MS, maxBuffer: 8 * MAX_BODY_BYTES },
    (error, stdout) => resolve({ ok: !error, missing: error?.code === "ENOENT", stdout: String(stdout ?? "") })));
}

async function fetchJson(fetch, url) {
  const response = await fetch(url, { headers: { Accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (response.status !== 200) return null;
  const text = await response.text();
  return text.length > MAX_BODY_BYTES ? null : JSON.parse(text);
}

const lockedIntegrity = prefix => {
  const entry = JSON.parse(readFileSync(join(prefix, "package-lock.json"), "utf8")).packages?.[`node_modules/${UPDATE_PACKAGE}`];
  return typeof entry?.integrity === "string" && entry.integrity.startsWith("sha512-") ? { version: entry.version, integrity: entry.integrity } : null;
};

const signerUri = bundle => {
  const material = bundle?.verificationMaterial;
  const raw = material?.certificate?.rawBytes ?? material?.x509CertificateChain?.certificates?.[0]?.rawBytes;
  const names = new X509Certificate(Buffer.from(raw, "base64")).subjectAltName ?? "";
  return names.split(", ").find(name => name.startsWith("URI:"))?.slice(4) ?? "";
};

// npm ships the sigstore verifier it uses for `npm audit signatures`; the agent carries none of its own.
async function npmVerifier(npm, env) {
  const root = await npm(["root", "-g"], { env });
  if (!root.ok) return null;
  try {
    const { verify } = createRequire(join(root.stdout.trim(), "npm", "package.json"))("sigstore");
    return typeof verify === "function" ? { verify, signer: signerUri } : null;
  } catch { return null; }
}

// A statement counts only after its bundle verified against the public transparency log and its signing
// certificate names our release workflow on a release ref: any workflow, or ours run from another branch, can
// sign a statement that merely claims our repository.
export async function verifiedProvenance({ verify, signer }, attestations, version, integrity) {
  const digest = Buffer.from(integrity.slice("sha512-".length), "base64").toString("hex");
  const refs = ["refs/heads/next", `refs/tags/v${version}`];
  const signers = refs.map(ref => `${UPDATE_SOURCE.repository}/${UPDATE_SOURCE.workflow}@${ref}`);
  for (const entry of attestations?.attestations ?? []) {
    if (entry?.predicateType !== PROVENANCE) continue;
    try {
      await verify(entry.bundle, { certificateIssuer: UPDATE_SOURCE.issuer });
      if (!signers.includes(signer(entry.bundle))) continue;
      const statement = JSON.parse(Buffer.from(entry.bundle.dsseEnvelope.payload, "base64").toString("utf8"));
      const workflow = statement.predicate?.buildDefinition?.externalParameters?.workflow;
      if (statement.predicateType === PROVENANCE && workflow?.repository === UPDATE_SOURCE.repository && workflow?.path === UPDATE_SOURCE.workflow && refs.includes(workflow.ref)
        && statement.subject?.length === 1 && statement.subject[0].name === `pkg:npm/%40syncky/agent@${version}` && statement.subject[0].digest?.sha512 === digest) return true;
    } catch {}
  }
  return false;
}

const TREE_FILES = ["package.json", "package-lock.json"];
const discard = path => { try { rmSync(path, { recursive: true, force: true }); } catch {} };

export function createNpmInstaller({ env = process.env, fetch = globalThis.fetch, npm = runNpm, verifier = () => npmVerifier(npm, env),
  now = Date.now } = {}) {
  return {
    async latest() {
      const latest = (await fetchJson(fetch, UPDATE_TAGS_URL))?.latest;
      return typeof latest === "string" && VERSION_RE.test(latest) ? latest : null;
    },
    async verify(prefix, version) {
      // Another home that shares this installation may be checking its own tree right now.
      for (const name of readdirSync(prefix)) {
        if (name.startsWith(".update-") && now() - statSync(join(prefix, name)).mtimeMs > STALE_STAGE_MS) discard(join(prefix, name));
      }
      const stage = mkdtempSync(join(prefix, ".update-"));
      let result = { status: "failed" };
      try {
        const staged = await npm(["install", "--prefix", stage, "--ignore-scripts", "--no-audit", "--no-fund", `${UPDATE_PACKAGE}@${version}`], { env });
        if (staged.missing) return result = { status: "manual" };
        if (!staged.ok) return result;
        const wanted = Object.keys(JSON.parse(readFileSync(join(stage, "package.json"), "utf8")).dependencies ?? {});
        if (wanted.length !== 1 || wanted[0] !== UPDATE_PACKAGE) return result;
        const audit = await npm(["audit", "signatures", "--json"], { cwd: stage, env });
        const report = audit.ok ? JSON.parse(audit.stdout) : null;
        if (!Array.isArray(report?.invalid) || report.invalid.length || !Array.isArray(report.missing) || report.missing.length) return result;
        const locked = lockedIntegrity(stage);
        if (locked?.version !== version) return result;
        const checker = await verifier();
        if (!checker) return result = { status: "manual" };
        if (!await verifiedProvenance(checker, await fetchJson(fetch, updateAttestationsUrl(version)), version, locked.integrity)) return result;
        return result = { status: "verified", stage };
      } catch { return result = { status: "failed" }; }
      finally { if (result.status !== "verified") discard(stage); }
    },
    // The checked tree itself becomes the installation; nothing is downloaded again.
    install(prefix, stage) {
      const previous = mkdtempSync(join(prefix, ".previous-"));
      let moved = false;
      try {
        for (const file of TREE_FILES) copyFileSync(join(prefix, file), join(previous, file));
        renameSync(join(prefix, "node_modules"), join(previous, "node_modules"));
        moved = true;
        renameSync(join(stage, "node_modules"), join(prefix, "node_modules"));
        for (const file of TREE_FILES) copyFileSync(join(stage, file), join(prefix, file));
        discard(previous);
        discard(stage);
        return true;
      } catch {
        try {
          if (moved) {
            discard(join(prefix, "node_modules"));
            renameSync(join(previous, "node_modules"), join(prefix, "node_modules"));
            for (const file of TREE_FILES) copyFileSync(join(previous, file), join(prefix, file));
          }
          discard(previous);
        } catch {}
        discard(stage);
        return false;
      }
    },
  };
}

export function createSelfUpdater({ home, config, transport, self, env = process.env, script, now = () => new Date(), version = metadata.version,
  installer = createNpmInstaller({ env }), locate = () => standardInstall({ env, script }), flush = async () => {}, onInstalled = () => {}, logger } = {}) {
  const outbox = createCipherFiles(home, "outbox");
  let running = false;
  const pending = state => Object.values(state.members).filter(m => m.role === "device" && m.state === "confirmed" && m.unpair_reason == null
    && m.update_request?.state === "requested" && REF_RE.test(m.update_request.ref));

  async function settle(memberId, ref, status, { send = true, final = true } = {}) {
    const state = await retryHomeLock(() => readHomeState(home)), member = state.members[memberId];
    if (member?.update_request?.ref !== ref) return;
    const at = now();
    const envelope = await transport.sealMessage({ hubId: state.identity.hub_id, from: self.memberId, senderPrivateKey: self.privateKey,
      recipients: [{ memberId, publicKey: b64uDecode(member.public_key) }],
      innerText: JSON.stringify({ v: 1, type: "agent_update_reply", request_ref: ref, status }), msgId: uuidv7({ now: () => at.getTime() }), createdAt: at.toISOString() });
    const entry = { msg_id: envelope.msg_id, kind: envelope.kind, type: "agent_update_reply", to: [memberId], lane: transport.lane(envelope), body: transport.serialize(envelope), state: "pending", attempts: 0, next_attempt_at: 0 };
    await retryHomeLock(() => withHomeLock(home, () => {
      const current = readHomeState(home), target = current.members[memberId];
      if (target?.update_request?.ref !== ref || target.update_request.state !== "requested") return;
      if (send && !cipherEntries(home, "outbox").some(e => e.type === "agent_update_reply" && e.update_ref === ref && e.update_status === status)) {
        privateDirectory(join(home, "outbox"));
        atomicPrivateWrite(join(home, "outbox", `${entry.msg_id}.json`), JSON.stringify({ ...entry, update_ref: ref, update_status: status }) + "\n");
      }
      if (final) target.update_request = { ref, state: "replied", status };
      writeHomeState(home, current);
    }));
  }

  async function outcome() {
    if (config.self_update !== "on") return { status: "manual" };
    const prefix = locate();
    if (!prefix) return { status: "manual" };
    const latest = await installer.latest();
    if (latest === null) return { status: "failed" };
    if (!isNewerVersion(latest, version)) return { status: "current" };
    const verified = await installer.verify(prefix, latest);
    return verified.status === "verified" ? { status: "started", prefix, latest, stage: verified.stage } : { status: verified.status };
  }

  return {
    async tick() {
      if (running) return;
      running = true;
      try {
        const requests = pending(await retryHomeLock(() => readHomeState(home)));
        if (!requests.length) return;
        let result;
        try { result = await outcome(); } catch { result = { status: "failed" }; }
        logger?.info("agent_update", { status: result.status, ...(result.latest && { version: result.latest }) });
        const started = result.status === "started";
        for (const member of requests) await settle(member.member_id, member.update_request.ref, result.status, { final: !started });
        await flush();
        if (!started) return;
        let installed = false;
        try { installed = await installer.install(result.prefix, result.stage); } catch {}
        for (const member of requests) await settle(member.member_id, member.update_request.ref, installed ? "started" : "failed", { send: !installed });
        if (!installed) { logger?.info("agent_update", { status: "failed" }); await flush(); return; }
        onInstalled(result.latest);
      } finally { running = false; }
    },
  };
}
