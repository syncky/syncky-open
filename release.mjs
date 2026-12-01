import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { checksumEntries, ensure, prepareRegistry, readJSON, registryAsset, registryDraft, REPOSITORY, sha256 } from "./prepare-registry.mjs";

const ROOT = fileURLToPath(new URL("./", import.meta.url));
export const MCP_PUBLISHER = Object.freeze({ version: "v1.8.7", asset: "mcp-publisher_linux_amd64.tar.gz",
  checksums: "registry_1.8.7_checksums.txt", sha256: "00b21004149a4ce66f0782508ae4a2bce67d1bea395a8da0bd8028159fb59579" });
export const ASSETS = ["syncky-agent.mjs", "syncky-agent.mjs.sha256", "syncky-health.mcpb", "syncky-health.mcpb.sha256", "SHA256SUMS", "server.json",
  ...["claude-code", "codex", "clawhub", "clawhub-light", "skills"].map((name) => `syncky-agent-${name}.tar.gz`)].sort();
const INVENTORY = ["LICENSE", "NOTICE", "README.md", "dist/syncky-agent.mjs", "dist/syncky-agent.mjs.sha256", "package.json"].map((name) => `package/${name}`).sort();
const digest = (path) => sha256(readFileSync(path));
const NPM_REGISTRY = "https://registry.npmjs.org";
const PACKAGE_PATH = /^\/(?:-\/package\/)?@syncky\/agent(?:\/dist-tags(?:\/(?:latest|next))?)?$/;

// npm's prose can carry registry messages, auth URLs, OTPs and account details, so only fixed fields leave the log.
export function npmDiagnostic(stderr, stdout) {
  let response = null;
  try { response = JSON.parse(stdout); } catch {}
  const npmLines = String(stderr ?? "").split(/\r?\n/).filter((line) => /^npm (?:error|ERR!) /.test(line)).map((line) => line.replace(/^npm (?:error|ERR!) /, "").trim());
  const lines = [...npmLines, ...[response?.error?.summary, response?.error?.detail].filter((value) => typeof value === "string").flatMap((value) => value.split(/\r?\n/)).map((line) => line.trim())];
  const valid = (value) => typeof value === "string" && /^E(?:\d{3}|[A-Z][A-Z_]{1,23})$/.test(value);
  const code = [npmLines.map((line) => /^code (\S+)$/.exec(line)?.[1]).find(Boolean), response?.error?.code].find(valid);
  let status, endpoint;
  for (const line of lines) {
    const request = /^(\d{3})\b.*?\b(GET|PUT|POST|DELETE|PATCH) (\S+)/.exec(line);
    status ??= request?.[1] ?? /^(\d{3}) [A-Z]/.exec(line)?.[1];
    if (!request || endpoint) continue;
    let url, path = "";
    try { url = new URL(request[3]); path = decodeURIComponent(url.pathname); } catch { continue; }
    if (url.origin === NPM_REGISTRY) endpoint = `${request[2]} ${NPM_REGISTRY}${PACKAGE_PATH.test(path) ? path : ""}`;
  }
  return [code && `npm error code ${code}`, status && `npm error HTTP ${status}`, endpoint && `npm error ${endpoint}`].filter(Boolean);
}

const execute = (command, args, cwd, stdio = ["ignore", "pipe", "pipe"], encoding = "utf8") => {
  try { return execFileSync(command, args, { cwd, encoding, stdio, maxBuffer: 8 * 1024 * 1024, timeout: 120_000 }); }
  catch (error) {
    const program = basename(command);
    const subcommand = { npm: ["pack", "view", "publish", "dist-tag"], gh: ["api", "release"], "mcp-publisher": ["login", "publish"] }[program]?.includes(args[0]) ? ` ${args[0]}` : "";
    const reason = error.code === "ETIMEDOUT" ? "timed out" : error.signal ? `signal ${error.signal}` : Number.isInteger(error.status) ? `exit ${error.status}` : "";
    const details = program === "npm" ? npmDiagnostic(error.stderr, error.stdout) : [];
    if (program === "npm" && args[0] === "dist-tag" && process.env.ACTIONS_ID_TOKEN_REQUEST_URL)
      details.push("hint: trusted publisher may lack 'Allow npm dist-tag'; check the package's trusted publishing settings on npmjs.com");
    error.message = [`local command failed: ${program}${subcommand}${reason ? ` (${reason})` : ""}`, ...details].join("\n  ");
    throw error;
  }
};

export function installPublisher(root, installDir, env = process.env, publisher = MCP_PUBLISHER) {
  const output = resolve(installDir);
  ensure(!existsSync(output), "publisher directory must be fresh");
  mkdirSync(output, { recursive: true });
  const base = `https://github.com/modelcontextprotocol/registry/releases/download/${publisher.version}`;
  for (const file of [publisher.asset, publisher.checksums]) {
    try {
      execute("curl", ["--fail", "--silent", "--show-error", "--location", "--max-time", "90", "--output", join(output, file), `${base}/${file}`], root);
    } catch (error) { throw new Error(`publisher download failed: ${file}: curl${Number.isInteger(error.status) ? ` (exit ${error.status})` : ""}`); }
  }
  const entries = readFileSync(join(output, publisher.checksums), "utf8").split(/\r?\n/).filter((line) => line.endsWith(`  ${publisher.asset}`));
  ensure(entries.length === 1 && entries[0] === `${publisher.sha256}  ${publisher.asset}`, "publisher checksum entry mismatch");
  const archive = join(output, publisher.asset);
  ensure(digest(archive) === publisher.sha256, "publisher archive hash mismatch");
  execute("tar", ["-xzf", archive, "-C", output, "mcp-publisher"], root);
  chmodSync(join(output, "mcp-publisher"), 0o755);
  if (env.GITHUB_PATH) appendFileSync(env.GITHUB_PATH, `${output}\n`);
}

export function releaseChannel(env, pkg) {
  if (env.GITHUB_REF_TYPE === "branch" && env.GITHUB_REF_NAME === "next") return "next";
  ensure(env.GITHUB_REF_TYPE === "tag", "release requires a version tag or the next branch");
  ensure(env.GITHUB_REF_NAME === `v${pkg.version}`, "tag/package version mismatch");
  return "latest";
}

export function validateManifests(root, env) {
  ensure(env.GITHUB_REPOSITORY === REPOSITORY, "release repository mismatch");
  const pkg = readJSON(join(root, "agent/package.json"));
  releaseChannel(env, pkg);
  ensure(pkg.repository?.type === "git" && pkg.repository.url === `git+https://github.com/${REPOSITORY}.git` && pkg.repository.directory === "agent", "package repository mismatch");
  ensure(pkg.private === undefined && pkg.license === "Apache-2.0", "package publication metadata mismatch");
  const lock = readJSON(join(root, "agent/package-lock.json"));
  ensure(lock.name === pkg.name && lock.packages[""].name === pkg.name && lock.version === pkg.version && lock.packages[""].version === pkg.version, "package lock mismatch");
  registryDraft(readJSON(join(root, "server.json")), pkg);
  for (const file of ["plugins/syncky/.claude-plugin/plugin.json", "gemini-extension.json"]) {
    const manifest = readJSON(join(root, file));
    ensure(manifest.name === "syncky" && manifest.version === pkg.version, `${file} version mismatch`);
  }
  return pkg;
}

function validateBuild(root, pkg, dist = join(root, "agent/dist")) {
  const sums = checksumEntries(dist);
  const names = ASSETS.filter((name) => name.endsWith(".tar.gz") || name.endsWith(".mcpb") || name.endsWith(".mjs"));
  ensure(JSON.stringify([...sums.keys()].sort()) === JSON.stringify(names.sort()), "build checksum inventory mismatch");
  for (const name of names) ensure(sums.get(name) === digest(join(dist, name)), `${name} build hash mismatch`);
  for (const name of ["syncky-agent.mjs", "syncky-health.mcpb"]) ensure(readFileSync(join(dist, `${name}.sha256`), "utf8") === `${sums.get(name)}  ${name}\n`, `${name} sidecar mismatch`);
  const mcpb = JSON.parse(execute("unzip", ["-p", join(dist, "syncky-health.mcpb"), "manifest.json"], root));
  ensure(mcpb.version === pkg.version, "built MCPB version mismatch");
  for (const [tree, host] of [["claude-code", "claude"], ["codex", "codex"]]) {
    const manifest = JSON.parse(execute("tar", ["-xOzf", join(dist, `syncky-agent-${tree}.tar.gz`), `${tree}/plugins/syncky/.${host}-plugin/plugin.json`], root));
    ensure(manifest.version === pkg.version, "built plugin version mismatch");
  }
  return dist;
}

function validateTarball(root, tarball, pkg, dist, runSelftest = false) {
  const listing = execute("tar", ["-tzf", tarball], root).trim().split("\n").sort();
  ensure(JSON.stringify(listing) === JSON.stringify(INVENTORY), "npm tarball inventory mismatch");
  const packed = JSON.parse(execute("tar", ["-xOzf", tarball, "package/package.json"], root));
  ensure(JSON.stringify(packed) === JSON.stringify(pkg), "packed package metadata/repository mismatch");
  for (const name of INVENTORY.filter((name) => name !== "package/package.json")) {
    const bytes = execute("tar", ["-xOzf", tarball, name], root, undefined, null);
    const reference = name.startsWith("package/dist/") ? join(dist, name.slice("package/dist/".length)) : join(root, "agent", name.slice(8));
    ensure(bytes.equals(readFileSync(reference)), "packed bytes differ from tested source/build");
  }
  if (!runSelftest) return;
  const runtime = mkdtempSync(join(tmpdir(), "syncky-packed-release-"));
  try {
    execute("tar", ["-xzf", tarball, "-C", runtime], root);
    const result = JSON.parse(execute(process.execPath, [join(runtime, "package/dist/syncky-agent.mjs"), "selftest", "--json"], runtime));
    ensure(result.ok === true, "packed runtime selftest failed");
  } finally { rmSync(runtime, { recursive: true, force: true }); }
}

export function prepareRelease(root, releaseDir, env = process.env) {
  const pkg = validateManifests(root, env);
  const dist = validateBuild(root, pkg);
  const output = resolve(releaseDir);
  ensure(!existsSync(output), "release directory must be fresh");
  mkdirSync(dirname(output), { recursive: true });
  const parent = realpathSync(dirname(output));
  ensure(relative(realpathSync(dist), parent).startsWith(".."), "release directory must be outside the build directory");
  mkdirSync(output);
  prepareRegistry(join(root, "server.json"), join(root, "agent/package.json"), dist, join(output, "server.json"));
  const cache = mkdtempSync(join(tmpdir(), "syncky-release-pack-cache-"));
  let report;
  try {
    report = JSON.parse(execute("npm", ["pack", "--offline", "--ignore-scripts", "--json", "--pack-destination", output, "--cache", cache], join(root, "agent")));
  } finally { rmSync(cache, { recursive: true, force: true }); }
  ensure(report.length === 1, "expected one npm tarball");
  const tarball = report[0].filename;
  ensure(tarball === `syncky-agent-${pkg.version}.tgz`, "npm tarball filename mismatch");
  validateTarball(root, join(output, tarball), pkg, dist, true);
  for (const name of ASSETS.filter((name) => name !== "server.json")) copyFileSync(join(dist, name), join(output, name));
  const receipt = { version: pkg.version, repository: REPOSITORY, tarball, tarballSha256: digest(join(output, tarball)),
    assets: Object.fromEntries(ASSETS.map((name) => [name, digest(join(output, name))])) };
  writeFileSync(join(output, "release.json"), `${JSON.stringify(receipt, null, 2)}\n`);
  verifyRelease(root, output, env);
  return receipt;
}

export function verifyRelease(root, releaseDir, env = process.env) {
  const pkg = validateManifests(root, env);
  const dist = validateBuild(root, pkg, releaseDir);
  const receipt = readJSON(join(releaseDir, "release.json"));
  ensure(receipt.version === pkg.version && receipt.repository === REPOSITORY, "release receipt version/repository mismatch");
  ensure(receipt.tarball === `syncky-agent-${pkg.version}.tgz`, "release tarball path mismatch");
  ensure(JSON.stringify(Object.keys(receipt.assets).sort()) === JSON.stringify(ASSETS), "release asset inventory mismatch");
  ensure(JSON.stringify(readdirSync(releaseDir).sort()) === JSON.stringify([...ASSETS, receipt.tarball, "release.json"].sort()), "unexpected release files");
  for (const name of ASSETS) ensure(digest(join(releaseDir, name)) === receipt.assets[name], `${name} release hash mismatch`);
  ensure(digest(join(releaseDir, receipt.tarball)) === receipt.tarballSha256, "npm tarball hash mismatch");
  validateTarball(root, join(releaseDir, receipt.tarball), pkg, dist);
  ensure(readFileSync(join(releaseDir, "server.json"), "utf8") === registryAsset(join(root, "server.json"), join(root, "agent/package.json"), dist), "generated Registry asset mismatch");
  return receipt;
}

function remoteJSON(command, args, root, missing, emptyIsMissing = false) {
  try {
    const output = execute(command, args, root);
    return emptyIsMissing && !output.trim() ? null : JSON.parse(output);
  }
  catch (error) {
    let response;
    try { response = JSON.parse(error.stdout); } catch { throw error; }
    if (missing(response)) return null;
    throw error;
  }
}

const npmDistTags = (root, pkg) => {
  const tags = remoteJSON("npm", ["view", pkg.name, "dist-tags", "--json", "--prefer-online"], root, () => false);
  ensure(tags !== null && typeof tags === "object" && !Array.isArray(tags), "npm dist-tags response mismatch");
  return tags;
};

const npmVersion = (root, pkg) => remoteJSON("npm", ["view", `${pkg.name}@${pkg.version}`, "version", "dist.integrity", "--json", "--prefer-online"], root, (value) => value.error?.code === "E404", true);

function verifyNpm(published, tarball, pkg) {
  ensure(published.version === pkg.version && published["dist.integrity"] === `sha512-${createHash("sha512").update(readFileSync(tarball)).digest("base64")}`, "existing npm version/integrity mismatch");
}

export function npmWaitDelays(env) {
  const attempts = Number(env.RELEASE_NPM_WAIT_ATTEMPTS ?? 30);
  const seconds = Number(env.RELEASE_NPM_WAIT_SECONDS ?? 15);
  const limit = Number(env.RELEASE_NPM_WAIT_MAX_SECONDS ?? 60);
  ensure(Number.isSafeInteger(attempts) && attempts > 0 && attempts <= 1000, "RELEASE_NPM_WAIT_ATTEMPTS must be a positive integer up to 1000");
  ensure(Number.isFinite(seconds) && seconds >= 0 && seconds * 1000 <= 2_147_483_647, "RELEASE_NPM_WAIT_SECONDS must be a non-negative delay");
  ensure(Number.isFinite(limit) && limit >= 0 && limit * 1000 <= 2_147_483_647, "RELEASE_NPM_WAIT_MAX_SECONDS must be a non-negative delay");
  return Array.from({ length: attempts - 1 }, (_, i) => Math.min(limit, seconds * 2 ** Math.min(i, 30)));
}

const pause = (seconds) => { if (seconds > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, seconds * 1000); };
const waited = (delays) => Number(delays.reduce((sum, delay) => sum + delay, 0).toFixed(3));

function waitForNpm(root, tarball, pkg, env) {
  const delays = npmWaitDelays(env);
  for (let attempt = 0; attempt <= delays.length; attempt++) {
    const published = npmVersion(root, pkg);
    if (published !== null) { verifyNpm(published, tarball, pkg); return; }
    pause(delays[attempt]);
  }
  throw new Error(`npm ${pkg.name}@${pkg.version} not visible after ${delays.length + 1} attempts (${waited(delays)}s waited)`);
}

function waitForDistTag(root, pkg, env, tag, latest = null) {
  const delays = npmWaitDelays(env);
  for (let attempt = 0; attempt <= delays.length; attempt++) {
    const tags = npmDistTags(root, pkg);
    if (latest !== null) ensure(tags.latest === latest, `npm latest dist-tag moved off ${latest}`);
    if (tags[tag] === pkg.version) return;
    pause(delays[attempt]);
  }
  throw new Error(`npm dist-tag ${tag} is not ${pkg.version} after ${delays.length + 1} attempts (${waited(delays)}s waited)`);
}

const plainVersion = (value) => {
  const parts = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(typeof value === "string" ? value : "");
  ensure(parts, `cannot compare npm versions: ${JSON.stringify(value ?? null)} is not x.y.z`);
  return parts.slice(1).map(Number);
};

export function isNewerVersion(candidate, current) {
  const [a, b] = [plainVersion(candidate), plainVersion(current)];
  const index = a.findIndex((part, i) => part !== b[i]);
  return index !== -1 && a[index] > b[index];
}

function promoteLatest(root, pkg, env) {
  const { latest } = npmDistTags(root, pkg);
  if (!isNewerVersion(pkg.version, latest)) {
    process.stdout.write(`npm latest stays at ${latest}; ${pkg.version} is not newer\n`);
    return;
  }
  execute("npm", ["dist-tag", "add", `${pkg.name}@${pkg.version}`, "latest"], root);
  waitForDistTag(root, pkg, env, "latest");
}

export function publishRelease(root, releaseDir, env = process.env) {
  const receipt = verifyRelease(root, releaseDir, env);
  const pkg = readJSON(join(root, "agent/package.json"));
  ensure(releaseChannel(env, pkg) === "latest", "publish requires a version tag");
  const tarball = join(releaseDir, receipt.tarball);
  const published = npmVersion(root, pkg);
  if (published === null) {
    try { execute("npm", ["publish", tarball, "--access", "public", "--provenance", "--ignore-scripts", "--json"], root); }
    catch (error) {
      let response;
      try { response = JSON.parse(error.stdout); } catch { throw error; }
      const conflict = response.error?.code === "EPUBLISHCONFLICT" || response.error?.code === "E409" ||
        (response.error?.code === "E403" && /cannot publish over|already exists/i.test(`${response.error.summary} ${response.error.detail}`));
      if (!conflict) throw error;
    }
    waitForNpm(root, tarball, pkg, env);
  } else verifyNpm(published, tarball, pkg);
  promoteLatest(root, pkg, env);

  const tag = env.GITHUB_REF_NAME;
  let release = remoteJSON("gh", ["api", `repos/${REPOSITORY}/releases/tags/${tag}`], root, (value) => value.status === "404");
  if (release === null) release = JSON.parse(execute("gh", ["api", "--paginate", "--slurp", `repos/${REPOSITORY}/releases?per_page=100`], root))
    .flat().find((value) => value.tag_name === tag) ?? null;
  if (release === null) {
    execute("gh", ["release", "create", tag, "--repo", REPOSITORY, "--verify-tag", "--title", tag, "--generate-notes", "--draft"], root);
    release = { tag_name: tag, draft: true, assets: [] };
  }
  ensure(release.tag_name === tag && Array.isArray(release.assets), "existing release metadata mismatch");
  const existing = new Set(release.assets.map((asset) => asset.name));
  for (const asset of release.assets.filter((asset) => ASSETS.includes(asset.name) && asset.state === "starter" && asset.size === 0)) {
    ensure(Number.isSafeInteger(asset.id) && asset.id > 0, "starter asset ID mismatch");
    execute("gh", ["api", "--method", "DELETE", `repos/${REPOSITORY}/releases/assets/${asset.id}`], root);
    existing.delete(asset.name);
  }
  const downloaded = mkdtempSync(join(tmpdir(), "syncky-release-assets-"));
  try {
    for (const name of ASSETS.filter((name) => existing.has(name))) {
      const path = join(downloaded, name);
      execute("gh", ["release", "download", tag, "--repo", REPOSITORY, "--pattern", name, "--output", path], root);
      ensure(digest(path) === receipt.assets[name], `${name} existing release asset hash mismatch`);
    }
  } finally { rmSync(downloaded, { recursive: true, force: true }); }
  const missing = ASSETS.filter((name) => !existing.has(name));
  if (missing.length) execute("gh", ["release", "upload", tag, ...missing.map((name) => join(releaseDir, name)), "--repo", REPOSITORY], root);
  if (release.draft) execute("gh", ["release", "edit", tag, "--repo", REPOSITORY, "--draft=false"], root);
}

export function publishNext(root, releaseDir, env = process.env) {
  const receipt = verifyRelease(root, releaseDir, env);
  const pkg = readJSON(join(root, "agent/package.json"));
  ensure(releaseChannel(env, pkg) === "next", "publish-next requires the next branch");
  const tarball = join(releaseDir, receipt.tarball);
  const { latest } = npmDistTags(root, pkg);
  ensure(typeof latest === "string", "npm latest dist-tag missing");
  ensure(npmVersion(root, pkg) === null, `npm ${pkg.name}@${pkg.version} already exists; bump the agent version for a new candidate`);
  execute("npm", ["publish", tarball, "--tag", "next", "--access", "public", "--provenance", "--ignore-scripts", "--json"], root);
  waitForNpm(root, tarball, pkg, env);
  waitForDistTag(root, pkg, env, "next", latest);
}

export function publishRegistry(root, releaseDir, env = process.env) {
  const output = resolve(releaseDir);
  const receipt = verifyRelease(root, output, env);
  const pkg = readJSON(join(root, "agent/package.json"));
  ensure(releaseChannel(env, pkg) === "latest", "registry requires a version tag");
  waitForNpm(root, join(output, receipt.tarball), pkg, env);
  const file = join(output, "server.json");
  const { name, version } = readJSON(file);
  const url = `https://registry.modelcontextprotocol.io/v0/servers/${encodeURIComponent(name)}/versions/${encodeURIComponent(version)}`;
  let status;
  try {
    status = execute("curl", ["--silent", "--show-error", "--output", "/dev/null", "--write-out", "%{http_code}", "--max-time", "30", url], root).trim();
  } catch (error) { throw new Error(`MCP Registry lookup failed: curl${Number.isInteger(error.status) ? ` (exit ${error.status})` : ""}`); }
  if (status === "200") {
    process.stdout.write(`MCP Registry ${name}@${version} already exists; skipping publish\n`);
    return;
  }
  ensure(status === "404", `MCP Registry lookup failed (HTTP ${status})`);
  for (const args of [["login", "github-oidc"], ["publish", file]]) {
    try { execute("mcp-publisher", args, root, args[0] === "publish" ? "inherit" : undefined); }
    catch (error) { throw new Error(`MCP Registry ${args[0]} failed: mcp-publisher ${args[0]}${Number.isInteger(error.status) ? ` (exit ${error.status})` : ""}`); }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const [command, output] = process.argv.slice(2);
    ensure(process.argv.length === 4 && ["prepare", "verify", "publish", "publish-next", "install-publisher", "registry"].includes(command), "usage: node release.mjs <prepare|verify|publish|publish-next|install-publisher|registry> <output-dir>");
    ({ prepare: prepareRelease, verify: verifyRelease, publish: publishRelease, "publish-next": publishNext, "install-publisher": installPublisher, registry: publishRegistry })[command](ROOT, resolve(output));
  } catch (error) {
    process.stderr.write(`release: ${error instanceof SyntaxError ? "invalid JSON response" : error.message}\n`);
    process.exitCode = 1;
  }
}
