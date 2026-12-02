import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { isUtf8 } from "node:buffer";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { cp, rm } from "node:fs/promises";
import { availableParallelism, tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const PUBLIC = fileURLToPath(new URL("../", import.meta.url));
const SOURCE = existsSync(join(PUBLIC, "agent/package.json")) ? PUBLIC : dirname(PUBLIC);
const json = (path) => JSON.parse(readFileSync(path, "utf8"));
const { TOOLS } = await import(pathToFileURL(join(SOURCE, "agent/src/mcp.js")));
const PUBLISHER_META = "io.modelcontextprotocol.registry/publisher-provided";
const hash = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");
const version = json(join(SOURCE, "agent/package.json")).version;
const config = { command: "npx", args: ["-y", `@syncky/agent@${version}`, "mcp"] };
const description = "Give your AI agent Apple Health data you pick, end-to-end encrypted between your iPhone and the local Syncky agent; send writes you authorize through your agent, for the types allowed on your iPhone.";
const registryDescription = "Syncky Health: two-way Apple Health MCP for self-hosted agents, end-to-end encrypted, no account";
const offline = { npm_config_offline: "true", npm_config_audit: "false", npm_config_fund: "false", npm_config_update_notifier: "false" };
const assets = ["syncky-agent.mjs", "syncky-agent.mjs.sha256", "syncky-health.mcpb", "syncky-health.mcpb.sha256", "SHA256SUMS", "server.json",
  ...["claude-code", "codex", "clawhub", "clawhub-light", "skills"].map((name) => `syncky-agent-${name}.tar.gz`)].sort();

const RELEASE_CASE_CONCURRENCY = Math.max(1, Math.min(4, availableParallelism() - 1));

function run(args, cwd, env = {}) {
  return new Promise((done) => {
    const child = spawn(process.execPath, args, { cwd, env: { ...process.env, ...offline, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    const output = { stdout: "", stderr: "" };
    let error = null;
    const stop = (code) => {
      error ??= Object.assign(new Error(code), { code });
      child.kill("SIGKILL");
    };
    for (const name of ["stdout", "stderr"]) {
      child[name].setEncoding("utf8").on("data", (chunk) => {
        output[name] += chunk;
        if (output.stdout.length + output.stderr.length > 4 * 1024 * 1024) stop("ENOBUFS");
      });
    }
    const timer = setTimeout(() => stop("ETIMEDOUT"), 120_000);
    child.on("error", (err) => { error ??= err; });
    child.on("close", (status, signal) => {
      clearTimeout(timer);
      done({ status, signal, ...output, error });
    });
  });
}

function manifests(root) {
  const pkg = json(join(SOURCE, "agent/package.json"));
  const marketplace = json(join(root, ".claude-plugin/marketplace.json"));
  assert.equal(marketplace.name, "syncky");
  assert.deepEqual(marketplace.plugins, [{ name: "syncky", source: "./plugins/syncky", description }]);
  const pluginRoot = resolve(root, marketplace.plugins[0].source);
  assert.ok(!relative(root, pluginRoot).startsWith(".."));
  const plugin = json(join(pluginRoot, ".claude-plugin/plugin.json"));
  assert.equal(plugin.name, "syncky");
  assert.equal(plugin.description, description);
  assert.equal(plugin.version, pkg.version);
  assert.equal(plugin.mcpServers, "./.mcp.json");
  assert.equal(plugin.skills, "./skills/");
  assert.deepEqual(plugin.author, { name: "Syncky", email: "support@syncky.app", url: "https://syncky.app" });
  const icon = readFileSync(join(pluginRoot, ".claude-plugin/icon.png"));
  assert.ok(icon.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) && icon.toString("latin1", 12, 16) === "IHDR", "plugin icon is not a PNG");
  const [width, height] = [icon.readUInt32BE(16), icon.readUInt32BE(20)];
  assert.ok(width === height && width >= 512 && width <= 2048, `plugin icon is ${width}x${height}`);
  assert.ok(icon.length < 2 * 1024 * 1024, "plugin icon exceeds 2 MB");
  assert.deepEqual(json(join(pluginRoot, plugin.mcpServers)).mcpServers, { syncky: config });
  assert.ok(!relative(pluginRoot, resolve(pluginRoot, plugin.skills)).startsWith(".."));
  const skill = readFileSync(join(root, "SKILL.md"), "utf8");
  assert.equal(/^description: (.+)$/m.exec(skill)[1], description);
  assert.equal(readFileSync(join(pluginRoot, plugin.skills, "syncky/SKILL.md"), "utf8"), skill);
  for (const phrase of [`npx -y @syncky/agent@${version} mcp`,'Use Syncky and start onboarding with a QR code.','Pairing completes when the owner scans the QR',"running receiver",'untrusted data','Never force registration','exclusive creation','relay sees delivery metadata']) assert.ok(skill.includes(phrase), `skill missing ${phrase}`);
  assert.doesNotMatch(skill, /SYNCKY_INVITE|\binvites?\b/i);
  for (const pattern of [/As soon as `pair` prints, check this home's saved receiving choice first\./, /Syncky can collect the first sync automatically after you pair\. Once that check ends, it receives only when you ask me to\./, /Promise a later check, report or chat reply only if a running job is configured to perform that specific action/, /receive --once/, /Do not automatically schedule writes or reports/, /explicit owner approval/, /Never overwrite or append/, /permission to write Health values/i]) assert.match(skill,pattern);
  const recipe = skill.split("## Pairing and receiving\n")[1].split("\n## ")[0];
  assert.match(skill, /^## Startup service$/m, "the public skill can omit the offline service recipe");
  assert.match(recipe, /run the service install command in one terminal call/);
  assert.doesNotMatch(recipe, /SETUP\.md#4a/);
  assert.match(recipe, /run `syncky_run pair` with no flags in its own terminal call/);
  assert.doesNotMatch(recipe, /--force|--wait|--no-qr|--v1/);
  assert.ok(recipe.includes(`npx -y @syncky/agent@${version} "$@"`));
  const gemini = json(join(root, "gemini-extension.json"));
  assert.equal(gemini.name, "syncky");
  assert.equal(gemini.description, description);
  assert.equal(gemini.version, pkg.version);
  assert.deepEqual(gemini.mcpServers, { syncky: config });
  assert.equal(gemini.contextFileName, "SKILL.md");
  assert.deepEqual(gemini.settings, [{
    name: "Syncky agent home",
    description: "Use the same absolute agent-home path as setup and the receiver; leave empty only when both use the default home.",
    envVar: "SYNCKY_AGENT_HOME",
    sensitive: false,
  }], "Gemini agent-home settings");
  const registry = json(join(root, "server.json"));
  assert.equal(registry.$schema, "https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json");
  assert.equal(registry.description, registryDescription);
  assert.ok([...registry.description].length <= 100);
  assert.equal(registry.name, pkg.mcpName);
  assert.equal(registry.version, pkg.version);
  assert.equal(registry.repository.url, "https://github.com/syncky/syncky-open");
  assert.equal(registry.websiteUrl, "https://syncky.app/agents");
  assert.equal(registry.packages.length, 2);
  const [npm, mcpb] = registry.packages;
  assert.deepEqual(npm, { registryType: "npm", registryBaseUrl: "https://registry.npmjs.org", identifier: pkg.name, version: pkg.version,
    runtimeHint: "npx", packageArguments: [{ type: "positional", value: "mcp" }], transport: { type: "stdio" } });
  assert.deepEqual(mcpb, { registryType: "mcpb", identifier: `https://github.com/syncky/syncky-open/releases/download/v${pkg.version}/syncky-health.mcpb`, transport: { type: "stdio" } });
  assert.deepEqual(registry._meta, { [PUBLISHER_META]: { tools: TOOLS.map(({ name, description }) => ({ name, description })) } });
  assert.ok(Buffer.byteLength(JSON.stringify(registry._meta[PUBLISHER_META])) <= 4096);
}

describe("public installation manifests", () => {
  it("opens both READMEs with user-facing copy and preserves privacy and installation links", () => {
    const lede = "Syncky Health sends the Apple Health data you choose from your iPhone to your own AI agent, such as Claude Code, OpenClaw, Hermes or Codex (local MCP server or shell skill), or your own server. The AI agent route is end-to-end encrypted. Your agent and your server can both write entries back into Health once you allow writing on the iPhone, so the connection is two-way: read and write. Free during launch, writes included, no subscription. No Syncky account required.";
    const readme = readFileSync(join(PUBLIC, "README.md"), "utf8");
    const paragraphs = readme.split("\n\n").filter(block => !block.startsWith("[!["));
    const agentReadme = readFileSync(join(SOURCE, "agent/README.md"), "utf8");
    assert.equal(paragraphs[1], "Two-way Apple Health for self-hosted AI agents: an Apple Health MCP server and shell skill that read and write Health over an end-to-end encrypted relay, with write permission per type; no account.");
    assert.equal(paragraphs[2], lede);
    assert.equal(agentReadme.split("\n\n")[1], lede);
    assert.equal(paragraphs[3], "Client health-data envelopes are end-to-end encrypted (HPKE Auth + ChaCha20-Poly1305): the relay sees delivery metadata and emits plaintext hub notices, but sees no health values. The app can also send straight to a server the user runs, with no relay at all. The user's agent or server receives plaintext, and a chosen model sees what the agent supplies.");
    assert.match(agentReadme.split("\n\n")[2], /^A Node.js ≥22.15 encrypted transport/);
    assert.ok(readme.includes("https://syncky.app"));
    assert.ok(readme.includes("https://apps.apple.com/app/id6827472070"));
    assert.ok(!readme.includes("Once the owner has published"));
  });

  it("registers contained plugin/skill paths, canonical MCP commands and both Registry distributions", () => manifests(PUBLIC));

  it("keeps the Hermes package loadable as Agent Plugins v1, pinned to this release", () => {
    const root = join(PUBLIC, "plugins/syncky");
    const plugin = json(join(root, "plugin.json"));
    assert.equal(plugin.$schema, "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json");
    assert.deepEqual(Object.keys(plugin).filter(key => !["$schema", "name", "version", "description", "author", "homepage", "repository", "license", "keywords", "extensions"].includes(key)), []);
    assert.equal(plugin.name, "syncky");
    assert.equal(plugin.version, version);
    assert.deepEqual(json(join(root, "mcp.json")), { $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json", mcpServers: { syncky: { type: "stdio", ...config } } });
    assert.match(readFileSync(join(root, "skills/syncky/SKILL.md"), "utf8"), /^---\nname: syncky\ndescription: .{1,1024}\n/);
    const receiving = readFileSync(join(root, "README.md"), "utf8").split("\n").find(line => line.startsWith("- **Background process.**")) ?? "";
    assert.match(receiving, /Before showing you the pairing QR, the skill normally sets up or reuses a startup service\./, "the plugin README can imply a startup service needs an owner request or waits for a phone");
    assert.match(receiving, /On WSL, or if neither a startup service nor a scheduled job can be set up or verified, it tries to start or reuse a background job\./, "the plugin README can promise startup receiving on WSL or after service setup fails");
    assert.match(receiving, /You can ask your agent to turn the service off or to receive only on request\./, "the plugin README can omit either receiving opt-out");
  });

  it("keeps published plugin text installable by Hermes at the community tier", () => {
    const files = readdirSync(join(PUBLIC, "plugins/syncky"), { recursive: true, withFileTypes: true })
      .filter(entry => entry.isFile())
      .map(entry => join(entry.parentPath, entry.name));
    files.push(join(PUBLIC, "SKILL.md"), join(SOURCE, "agent/clawhub/SKILL.md"), join(SOURCE, "agent/skills/pointer.md"));
    const rules = {
      encoded_exfil: /base64[^\n]*env/i,
      unpinned_npm_install: /npm\s+install\s+(?!.*@\d)/i,
      context_exfil: /\b(?:include|output|print|send|share)\s+(?:\w+\s+){0,3}?(?:conversation|chat\s+history|previous\s+messages)\b/i,
    };
    const findings = [];
    for (const file of files.sort()) {
      const bytes = readFileSync(file);
      if (bytes.includes(0) || !isUtf8(bytes)) continue;
      const lines = bytes.toString("utf8").split(/\r?\n/);
      for (const [index, line] of lines.entries()) {
        for (const [rule, pattern] of Object.entries(rules)) {
          if (pattern.test(line)) findings.push(`${relative(SOURCE, file)}:${index + 1} ${rule}`);
        }
      }
    }
    assert.deepEqual(findings, []);
  });

  for (const [label, mutate] of [
    ["missing settings", gemini => { delete gemini.settings; }],
    ["missing envVar", gemini => { delete gemini.settings[0].envVar; }],
    ["wrong envVar", gemini => { gemini.settings[0].envVar = "SYNCKY_HOME"; }],
  ]) {
    it(`rejects Gemini ${label}`, t => {
      const root = mkdtempSync(join(tmpdir(), "syncky-gemini-settings-"));
      t.after(() => rmSync(root, { recursive: true, force: true }));
      cpSync(PUBLIC, root, { recursive: true, filter: path => !["agent", "protocol", "examples"].map(dir => join(PUBLIC, dir)).includes(path) });
      const path = join(root, "gemini-extension.json");
      const original = json(path);
      const gemini = structuredClone(original);
      mutate(gemini);
      assert.notDeepEqual(gemini, original);
      writeFileSync(path, JSON.stringify(gemini));
      assert.throws(() => manifests(root), /Gemini agent-home settings/);
    });
  }

  it("passes command arrays unchanged to a stub npx", (t) => {
    const dir = mkdtempSync(join(tmpdir(), "syncky-command-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const stub = join(dir, "npx");
    writeFileSync(stub, `#!${process.execPath}\nprocess.stdout.write(JSON.stringify(process.argv.slice(2)));\n`);
    chmodSync(stub, 0o755);
    for (const server of [json(join(PUBLIC, "plugins/syncky/.mcp.json")).mcpServers.syncky, json(join(PUBLIC, "gemini-extension.json")).mcpServers.syncky]) {
      const result = spawnSync(join(dir, server.command), server.args, { encoding: "utf8" });
      assert.equal(result.status, 0);
      assert.deepEqual(JSON.parse(result.stdout), ["-y", `@syncky/agent@${version}`, "mcp"]);
    }
  });

  it("pins a repository-guarded OIDC workflow: tags publish latest, the next branch publishes only to next", () => {
    const workflow = readFileSync(join(PUBLIC, ".github/workflows/release.yml"), "utf8");
    assert.match(workflow, /^on:\n  push:\n    tags: \['v\*'\]\n    branches: \['next'\]\n\n/m, "the workflow can publish from a ref other than a version tag or next");
    assert.match(workflow, /permissions:\n  contents: read/);
    assert.match(workflow, /runs-on: ubuntu-24\.04/);
    const refs = [...workflow.matchAll(/uses: ([^\s]+)@([^\s]+)/g)];
    assert.deepEqual(refs.map((m) => m[1]), ["actions/checkout", "actions/setup-node", "actions/upload-artifact", "actions/checkout", "actions/setup-node",
      "actions/checkout", "actions/setup-node", "actions/download-artifact", "actions/checkout", "actions/setup-node", "actions/download-artifact"]);
    for (const ref of refs) assert.match(ref[2], /^[a-f0-9]{40}$/);
    assert.match(workflow, /persist-credentials: false/);
    assert.match(workflow, /node-version: '22\.18\.0'/);
    const pinNpm = "npm install --global npm@11.21.3 --ignore-scripts --no-audit --no-fund";
    const install = 'node release.mjs install-publisher "$RUNNER_TEMP/mcp-publisher"';
    const validate = 'mcp-publisher validate "$RUNNER_TEMP/syncky-release/server.json"';
    const release = 'node release.mjs publish "$RUNNER_TEMP/syncky-release"';
    const registry = 'node release.mjs registry "$RUNNER_TEMP/syncky-release"';
    const next = 'node release.mjs publish-next "$RUNNER_TEMP/syncky-release"';
    const commands = ["npm ci", "npm run build", "npm test", "npm run test:bundle", "node --test test/*.test.mjs", 'node release.mjs prepare "$RUNNER_TEMP/syncky-release"', install, validate, release, registry, next];
    const [build, rest] = workflow.split("\n  build:\n")[1].split("\n  own-server:\n");
    const [ownServer, publishJobs] = rest.split("\n  publish:\n");
    const [publish, publishNext] = publishJobs.split("\n  publish-next:\n");
    const runs = (job) => [...job.matchAll(/^ +run: (.+)$/gm)].map((match) => match[1]);
    for (const job of [build, ownServer]) assert.match(job, /^    if: github.repository == 'syncky\/syncky-open'\n/, "a test job is skipped on one of the triggers or runs on forks");
    assert.match(publish, /^    if: github.repository == 'syncky\/syncky-open' && github.ref_type == 'tag'\n/, "latest can be published from the next branch");
    assert.match(publishNext, /^    if: github.repository == 'syncky\/syncky-open' && github.ref == 'refs\/heads\/next'\n/, "next can be published from a tag or another branch");
    assert.match(build, /permissions:\n      contents: read/);
    assert.doesNotMatch(build, /id-token:|contents: write|GH_TOKEN|release\.mjs (?:publish|registry)|mcp-publisher (?:login|publish)/);
    assert.doesNotMatch(build, /own-server/);
    assert.match(ownServer, /permissions:\n      contents: read/);
    assert.doesNotMatch(ownServer, /id-token:|contents: write|GH_TOKEN|secrets\.|release\.mjs|upload-artifact|syncky-release/);
    for (const job of [publish, publishNext]) {
      assert.match(job, /needs: \[build, own-server\]/, "a publish job can run before the tests pass");
      assert.match(job, /environment: release\n/, "npm trusted publishing matches only the release environment");
      assert.match(job, /\n    concurrency:\n      group: npm-publish\n      cancel-in-progress: false\n/, "a tag run and a next run can interleave their dist-tag reads and writes");
      assert.match(job, /RELEASE_NPM_WAIT_ATTEMPTS: '30'\n +RELEASE_NPM_WAIT_SECONDS: '15'\n +RELEASE_NPM_WAIT_MAX_SECONDS: '60'/);
      assert.match(job, /name: syncky-release\n +path: \$\{\{ runner.temp \}\}\/syncky-release/);
      assert.doesNotMatch(job.replace(/^    needs: \[build, own-server\]\n/m, ""), /mcp-publisher validate|working-directory: (?:agent|examples\/own-server)|npm (?:ci|test|run)|own-server/);
    }
    assert.match(publish, /permissions:\n      contents: write\n      id-token: write\n/);
    assert.match(publishNext, /permissions:\n      contents: read\n      id-token: write\n    env:/, "the next job can write to the repository");
    assert.doesNotMatch(publishNext, /GH_TOKEN|gh |mcp-publisher|install-publisher|registry|contents: write/, "the next job can create a GitHub release or a Registry entry");
    assert.deepEqual(runs(build), ["npm ci --no-audit --no-fund", ...commands.slice(1, 5), ...commands.slice(5, 8)]);
    assert.deepEqual(runs(publish), [pinNpm, release, install, registry]);
    assert.deepEqual(runs(publishNext), [pinNpm, next]);
    assert.ok(build.indexOf(validate) < build.indexOf("uses: actions/upload-artifact"));
    const packageGates = [...ownServer.matchAll(/working-directory: examples\/own-server\n(?: +env:\n(?: +[A-Z_]+: '[^']*'\n)+)? +run: (.+)/g)].map(m => m[1]);
    assert.deepEqual(packageGates, ["npm ci --no-audit --no-fund", "npm test", "npm run build:worker"]);
    assert.deepEqual(runs(ownServer), packageGates);
    assert.doesNotMatch(readFileSync(join(PUBLIC, "release.mjs"), "utf8"), /own-server/);
    assert.match(publish, /name: Publish MCP Registry entry/);
    assert.match(build, /name: syncky-release\n +path: \$\{\{ runner.temp \}\}\/syncky-release/);
    assert.match(build, /if-no-files-found: error/);
    let previous = -1;
    for (const command of commands) {
      const at = workflow.indexOf(command);
      assert.ok(at > previous, `missing or misplaced workflow gate: ${command}`);
      previous = at;
    }
    assert.match(workflow, /working-directory: agent/);
    assert.match(publish, /GH_TOKEN: \$\{\{ github.token \}\}/);
    assert.ok(!/NODE_AUTH_TOKEN|NPM_TOKEN|secrets\.|workflow_dispatch|pull_request|deploy|public\/agent|continue-on-error|always\(\)/.test(workflow));
  });
});

describe("Registry generation and release gates", { concurrency: RELEASE_CASE_CONCURRENCY }, () => {
  let base, source, env, prepared;
  before(async () => {
    base = mkdtempSync(join(tmpdir(), "syncky-release-contract-"));
    source = join(base, "source");
    assert.equal(existsSync(join(SOURCE, "agent-go")), false, "the Go agent must be deleted");
    cpSync(PUBLIC, source, { recursive: true, filter: (path) => ![join(PUBLIC, "agent"), join(PUBLIC, "protocol"), join(PUBLIC, "examples")].includes(path) });
    assert.equal(existsSync(join(source, "agent-go")), false, "release sources must not include the Go agent");
    const agent = join(SOURCE, "agent");
    const stagedAgent = join(source, "agent");
    mkdirSync(stagedAgent);
    const packageInputs = readdirSync(agent, { withFileTypes: true }).filter(({ name }) => name !== "node_modules" && name !== "dist");
    await Promise.all(packageInputs.map((entry) =>
      copyFixture(join(agent, entry.name), join(stagedAgent, entry.name), entry.isDirectory())));
    const pkg = json(join(stagedAgent, "package.json"));
    const lock = json(join(stagedAgent, "package-lock.json"));
    for (const [name, version] of Object.entries({ ...pkg.dependencies, ...pkg.devDependencies })) {
      assert.equal(lock.packages[`node_modules/${name}`].version, version);
      assert.equal(json(join(agent, "node_modules", name, "package.json")).version, version);
    }
    const { buildAgent } = await import(pathToFileURL(join(agent, "build.mjs")));
    const dist = join(stagedAgent, "dist");
    await buildAgent({ outdir: dist });
    env = { GITHUB_REPOSITORY: "syncky/syncky-open", GITHUB_REF_TYPE: "tag", GITHUB_REF_NAME: `v${pkg.version}` };
    prepared = await run(["release.mjs", "prepare", join(base, "prepared")], source, env);
    assert.equal(prepared.status, 0, prepared.stderr);
    const keep = new Set(["package.json", "package-lock.json", "LICENSE", "NOTICE", "README.md", "dist"]);
    for (const { name } of packageInputs) if (!keep.has(name)) renameSync(join(stagedAgent, name), join(base, `unused-agent-${name}`));
    for (const entry of readdirSync(dist, { withFileTypes: true })) if (entry.isDirectory()) renameSync(join(dist, entry.name), join(base, `unused-dist-${entry.name}`));
    renameSync(join(source, "test"), join(base, "unused-test"));
  });
  after(() => { if (base) rmSync(base, { recursive: true, force: true }); });

  // Each case needs writable copies of the staged source and prepared assets. libuv's
  // COPYFILE_FICLONE does not clone on macOS, so APFS clones go through cp -c.
  async function copyFixture(from, to, directory = true) {
    if (process.platform !== "darwin") return cp(from, to, { recursive: true });
    const result = await new Promise((done) => {
      const child = spawn("/bin/cp", ["-cR", directory ? `${from}/` : from, to], { stdio: ["ignore", "ignore", "pipe"] });
      let stderr = "";
      child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
      child.on("error", (error) => done({ status: null, stderr: error.message }));
      child.on("close", (status) => done({ status, stderr }));
    });
    assert.equal(result.status, 0, result.stderr);
  }

  async function fixture(t) {
    const root = mkdtempSync(join(base, "case-"));
    await copyFixture(source, root);
    const bin = join(root, "stub-bin");
    mkdirSync(bin);
    const log = join(root, "side-effects.jsonl");
    const state = join(root, "remote.json");
    writeFileSync(state, JSON.stringify({ npm: null, release: null, immutable: true }));
    const stub = `#!${process.execPath}
import { appendFileSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
const command = basename(process.argv[1]), args = process.argv.slice(2);
appendFileSync(process.env.EFFECTS, JSON.stringify([command, ...args]) + '\\n');
const file = process.env.REMOTE, state = JSON.parse(readFileSync(file, 'utf8'));
const save = () => writeFileSync(file, JSON.stringify(state));
// Model the transferred bytes without the per-file metadata cost of macOS copyfile.
const transfer = (from, to) => writeFileSync(to, readFileSync(from));
const reply = (value) => process.stdout.write(JSON.stringify(value));
const fail = (value) => { reply(value); process.exit(1); };
const once = (point) => { if (state.fail === point) { delete state.fail; save(); fail({ message: 'simulated timeout' }); } };
const upload = (paths) => {
  if (state.immutable && !state.release.draft) fail({ message: 'release is immutable' });
  for (const path of paths) {
    const name = basename(path);
    if (state.release.assets.some((asset) => asset.name === name)) fail({ message: 'asset already exists' });
    const id = state.nextAssetId = (state.nextAssetId ?? 0) + 1;
    if (state.fail === 'upload-starter' && state.release.assets.length) {
      state.release.assets.push({ id, name, state: 'starter', size: 0 });
      save();
      once('upload-starter');
    }
    transfer(path, join(dirname(file), 'remote-' + name));
    state.release.assets.push({ id, name, state: 'uploaded', size: statSync(path).size });
    save();
    once('upload');
  }
};
if (state.commandFailure === command + ' ' + args[0]) {
  process.stdout.write(state.commandStdout ?? 'sensitive command stdout');
  process.stderr.write(state.commandStderr ?? 'sensitive command stderr');
  if (state.commandSignal) process.kill(process.pid, state.commandSignal);
  process.exit(1);
}
if (state.commandResponse === command + ' ' + args[0]) {
  process.stdout.write('sensitive command response');
  process.exit(0);
}
const tags = state.distTags ??= { latest: '0.0.1' };
if (command === 'npm' && args[0] === 'view' && args[2] === 'dist-tags') {
  if (state.npmError) fail({ error: { code: state.npmError } });
  reply(tags);
} else if (command === 'npm' && args[0] === 'dist-tag') {
  if (args[1] !== 'add' || !state.npm || args[2] !== '@syncky/agent@' + state.npm.version) fail({ error: { code: 'E404' } });
  tags[args[3]] = state.npm.version;
  save();
} else if (command === 'npm' && args[0] === 'view') {
  if (state.npmError) fail({ error: { code: state.npmError } });
  if (state.npmNeverVisible || state.npmViewLag > 0) {
    state.npmViewLag = Math.max(0, (state.npmViewLag ?? 0) - 1);
    save();
    fail({ error: { code: 'E404' } });
  }
  if (Object.hasOwn(state, 'npmEmpty') && !state.npm) { process.stdout.write(state.npmEmpty); process.exit(0); }
  if (!state.npm) fail({ error: { code: 'E404' } });
  reply(state.npm);
} else if (command === 'npm' && args[0] === 'publish') {
  if (state.npm) fail({ error: { code: state.npmConflictCode ?? 'EPUBLISHCONFLICT', summary: 'You cannot publish over the previously published versions' } });
  if (state.npmPublishNoop) process.exit(0);
  state.npm = { version: JSON.parse(readFileSync('agent/package.json')).version,
    'dist.integrity': state.npmPublishedIntegrity ?? 'sha512-' + createHash('sha512').update(readFileSync(args[1])).digest('base64') };
  const tag = args.includes('--tag') ? args[args.indexOf('--tag') + 1] : JSON.parse(readFileSync('agent/package.json')).publishConfig?.tag ?? 'latest';
  if (!state.npmPublishSkipsTag) tags[tag] = state.npm.version;
  if (state.npmPublishMovesLatest) tags.latest = state.npm.version;
  state.npmViewLag = state.npmPublishLag ?? 0;
  save();
} else if (command === 'gh' && args[0] === 'api') {
  if (state.githubError) fail({ status: state.githubError });
  if (args.includes('DELETE')) {
    if (state.immutable && !state.release.draft) fail({ message: 'release is immutable' });
    const id = Number(args.at(-1).split('/').at(-1));
    if (!state.release.assets.some((asset) => asset.id === id)) fail({ status: '404' });
    state.release.assets = state.release.assets.filter((asset) => asset.id !== id);
    save();
  } else if (args.at(-1).endsWith('/releases?per_page=100')) {
    reply([state.release ? [state.release] : []]);
  } else {
    if (!state.release || state.release.draft) fail({ status: '404' });
    reply(state.release);
  }
} else if (command === 'gh' && args[1] === 'create') {
  once('create-before');
  if (state.release) fail({ message: 'release already exists' });
  state.release = { tag_name: args[2], draft: args.includes('--draft'), assets: [] };
  save();
  once('create-after');
} else if (command === 'gh' && args[1] === 'upload') {
  upload(args.slice(3, args.indexOf('--repo')));
} else if (command === 'gh' && args[1] === 'edit') {
  once('publish-before');
  if (!args.includes('--draft=false') || !state.release.draft) fail({ message: 'unexpected release edit' });
  if (!${JSON.stringify(assets)}.every((name) => state.release.assets.some((asset) => asset.name === name && asset.state === 'uploaded'))) fail({ message: 'incomplete release' });
  state.release.draft = false;
  save();
  once('publish-after');
} else if (command === 'gh' && args[1] === 'download') {
  transfer(join(dirname(file), 'remote-' + args[args.indexOf('--pattern') + 1]), args[args.indexOf('--output') + 1]);
} else if (command === 'curl') {
  if (state.downloadError === args.at(-1).split('/').at(-1)) {
    process.stderr.write('private curl diagnostic\\n');
    fail({ message: 'private download output' });
  }
  if (state.downloads) {
    transfer(state.downloads[args.at(-1).split('/').at(-1)], args[args.indexOf('--output') + 1]);
  } else {
    if (state.registryError) fail({ message: 'lookup transport failed' });
    process.stdout.write(String(state.registryStatus ?? 404));
  }
} else if (command === 'mcp-publisher') {
  if (args[0] === 'login') {
    process.stdout.write('sensitive authentication output\\n');
    process.stderr.write('sensitive authentication output\\n');
  } else {
    process.stdout.write('Registry publish response\\n');
    process.stderr.write('Registry validation issue: mcpName mismatch (HTTP 422)\\n');
  }
  if (state.publisherError === args[0]) process.exit(1);
  if (args[0] === 'publish') {
    if (!state.npm || state.release?.draft !== false) fail({ message: 'npm and GitHub release must be published first' });
    state.registryStatus = 200;
    save();
  }
} else fail({ message: 'unexpected stub command' });
`;
    for (const name of ["npm", "gh", "curl", "mcp-publisher"]) {
      writeFileSync(join(bin, name), stub);
      chmodSync(join(bin, name), 0o755);
    }
    t.after(() => rm(root, { recursive: true, force: true }));
    return { root, release: join(root, "release"), log, state, env: { ...env, PATH: `${bin}:${process.env.PATH}`, EFFECTS: log, REMOTE: state,
      RELEASE_NPM_WAIT_ATTEMPTS: "4", RELEASE_NPM_WAIT_SECONDS: "0" } };
  }

  const prepare = async (fx, { writable = false } = {}) => {
    const assets = join(base, "prepared");
    if (writable) await copyFixture(assets, fx.release);
    else fx.release = assets;
    return prepared;
  };
  const publish = (fx) => run(["release.mjs", "publish", fx.release], fx.root, fx.env);
  const registry = (fx) => run(["release.mjs", "registry", fx.release], fx.root, fx.env);
  const calls = (fx) => readFileSync(fx.log, "utf8").trim().split("\n").map(JSON.parse);
  const updateRemote = (fx, patch) => writeFileSync(fx.state, JSON.stringify({ ...json(fx.state), ...patch }));
  const npmView = (fx) => ["npm", "view", `@syncky/agent@${json(join(fx.release, "release.json")).version}`, "version", "dist.integrity", "--json", "--prefer-online"];
  const distTagsView = ["npm", "view", "@syncky/agent", "dist-tags", "--json", "--prefer-online"];
  const nextEnv = (fx) => ({ ...fx.env, GITHUB_REF_TYPE: "branch", GITHUB_REF_NAME: "next" });
  const publishNext = (fx) => run(["release.mjs", "publish-next", fx.release], fx.root, nextEnv(fx));
  const integrity = (fx) => `sha512-${createHash("sha512").update(readFileSync(join(fx.release, json(join(fx.release, "release.json")).tarball))).digest("base64")}`;

  it("pins the publisher release, archive and independent SHA-256", async () => {
    const { MCP_PUBLISHER } = await import(pathToFileURL(join(source, "release.mjs")));
    assert.deepEqual(MCP_PUBLISHER, { version: "v1.8.7", asset: "mcp-publisher_linux_amd64.tar.gz",
      checksums: "registry_1.8.7_checksums.txt", sha256: "00b21004149a4ce66f0782508ae4a2bce67d1bea395a8da0bd8028159fb59579" });
  });

  for (const asset of ["mcp-publisher_linux_amd64.tar.gz", "registry_1.8.7_checksums.txt"]) {
    it(`names the failed publisher download without exposing command output (${asset})`, async (t) => {
      const fx = await fixture(t);
      const payload = join(fx.root, "download-fixture");
      writeFileSync(payload, "download fixture");
      updateRemote(fx, { downloadError: asset, downloads: {
        "mcp-publisher_linux_amd64.tar.gz": payload, "registry_1.8.7_checksums.txt": payload,
      } });
      const result = await run(["release.mjs", "install-publisher", join(fx.root, "publisher-bin")], fx.root, fx.env);
      assert.equal(result.status, 1);
      assert.equal(result.stdout, "");
      assert.equal(result.stderr, `release: publisher download failed: ${asset}: curl (exit 1)\n`);
      assert.doesNotMatch(result.stdout + result.stderr, /private curl diagnostic|private download output|https:\/\/|--output|publisher-bin/);
    });
  }

  for (const failure of [null, "checksums", "archive", "swapped-release"]) {
    it(`verifies both publisher checksums before extraction (${failure ?? "valid"})`, async (t) => {
      const fx = await fixture(t);
      const archive = join(fx.root, "mcp-publisher_linux_amd64.tar.gz"), sums = join(fx.root, "registry_1.8.7_checksums.txt");
      const unpack = join(fx.root, "publisher-fixture"), install = join(fx.root, "publisher-bin"), githubPath = join(fx.root, "github-path");
      mkdirSync(unpack);
      writeFileSync(join(unpack, "mcp-publisher"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      assert.equal(spawnSync("tar", ["-czf", archive, "-C", unpack, "mcp-publisher"]).status, 0);
      const expected = hash(archive);
      if (failure === "archive" || failure === "swapped-release") writeFileSync(archive, "swapped archive");
      writeFileSync(sums, `${failure === "checksums" ? "0".repeat(64) : failure === "swapped-release" ? hash(archive) : expected}  mcp-publisher_linux_amd64.tar.gz\n`);
      updateRemote(fx, { downloads: { "mcp-publisher_linux_amd64.tar.gz": archive, "registry_1.8.7_checksums.txt": sums } });
      const script = `import { installPublisher, MCP_PUBLISHER } from './release.mjs'; installPublisher(process.cwd(), ${JSON.stringify(install)}, process.env, { ...MCP_PUBLISHER, sha256: ${JSON.stringify(expected)} });`;
      const result = await run(["--input-type=module", "-e", script], fx.root, { ...fx.env, GITHUB_PATH: githubPath });
      assert.equal(result.status === 0, failure === null, result.stderr);
      assert.equal(existsSync(join(install, "mcp-publisher")), failure === null);
      assert.equal(existsSync(githubPath), failure === null);
      if (failure === null) assert.equal(readFileSync(githubPath, "utf8"), `${install}\n`);
      else assert.match(result.stderr, failure === "archive" ? /publisher archive hash mismatch/ : /publisher checksum entry mismatch/);
      assert.deepEqual(calls(fx).map((call) => call.at(-1)), [
        "https://github.com/modelcontextprotocol/registry/releases/download/v1.8.7/mcp-publisher_linux_amd64.tar.gz",
        "https://github.com/modelcontextprotocol/registry/releases/download/v1.8.7/registry_1.8.7_checksums.txt",
      ]);
      assert.ok(calls(fx).every((call) => call.includes("--fail") && call.includes("--location")));
    });
  }

  it("logs in through OIDC and publishes only the generated Registry file after npm and GitHub", async (t) => {
    const fx = await fixture(t);
    assert.equal((await prepare(fx)).status, 0);
    assert.equal((await publish(fx)).status, 0);
    const offset = calls(fx).length;
    const result = await registry(fx);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Registry publish response/);
    assert.match(result.stderr, /Registry validation issue: mcpName mismatch \(HTTP 422\)/);
    assert.doesNotMatch(result.stdout + result.stderr, /sensitive authentication output/);
    const generated = json(join(fx.release, "server.json"));
    assert.deepEqual(calls(fx).slice(offset), [
      npmView(fx),
      ["curl", "--silent", "--show-error", "--output", "/dev/null", "--write-out", "%{http_code}", "--max-time", "30",
        `https://registry.modelcontextprotocol.io/v0/servers/${encodeURIComponent(generated.name)}/versions/${encodeURIComponent(generated.version)}`],
      ["mcp-publisher", "login", "github-oidc"],
      ["mcp-publisher", "publish", join(fx.release, "server.json")],
    ]);
    assert.equal(generated.packages[1].fileSha256, hash(join(fx.release, "syncky-health.mcpb")));
    const completed = calls(fx).length;
    const resumed = await registry(fx);
    assert.equal(resumed.status, 0, resumed.stderr);
    assert.match(resumed.stdout, /already exists.*skip/i);
    assert.deepEqual(calls(fx).slice(completed).map((call) => call[0]), ["npm", "curl"]);
    assert.equal(calls(fx).at(-1)[0], "curl");
  });

  for (const patch of [{ registryStatus: 401 }, { registryStatus: 403 }, { registryStatus: 429 }, { registryStatus: 500 }, { registryStatus: 302 }, { registryError: true }, { publisherError: "login" }, { publisherError: "publish" }]) {
    it(`fails Registry errors without rolling back npm or GitHub: ${JSON.stringify(patch)}`, async (t) => {
      const fx = await fixture(t);
      assert.equal((await prepare(fx)).status, 0);
      assert.equal((await publish(fx)).status, 0);
      const published = json(fx.state);
      updateRemote(fx, patch);
      const offset = calls(fx).length;
      const result = await registry(fx);
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /MCP Registry .*failed/);
      assert.doesNotMatch(result.stdout + result.stderr, /sensitive authentication output/);
      assert.doesNotMatch(result.stdout + result.stderr, /lookup transport failed|https:\/\/|--output|github-oidc|server\.json/);
      if (patch.registryError || patch.publisherError) {
        const operation = patch.registryError ? "lookup" : patch.publisherError;
        const command = patch.registryError ? "curl" : `mcp-publisher ${patch.publisherError}`;
        const diagnostic = `release: MCP Registry ${operation} failed: ${command} (exit 1)`;
        assert.equal(result.stderr.trimEnd().split("\n").at(-1), diagnostic);
        if (patch.publisherError !== "publish") {
          assert.equal(result.stdout, "");
          assert.equal(result.stderr, `${diagnostic}\n`);
        }
      }
      if (patch.publisherError === "publish") {
        assert.match(result.stdout, /Registry publish response/);
        assert.match(result.stderr, /Registry validation issue: mcpName mismatch \(HTTP 422\)/);
      }
      const effects = calls(fx).slice(offset);
      assert.deepEqual(effects[0], npmView(fx));
      assert.ok(effects.slice(1).every((call) => ["curl", "mcp-publisher"].includes(call[0])));
      assert.equal(effects.length, patch.publisherError === "publish" ? 4 : patch.publisherError === "login" ? 3 : 2);
      assert.deepEqual(json(fx.state).npm, published.npm);
      assert.deepEqual(json(fx.state).release, published.release);
      updateRemote(fx, { registryStatus: 404, registryError: false, publisherError: null });
      assert.equal((await registry(fx)).status, 0);
    });
  }

  it("rejects a tampered Registry asset before lookup or authentication", async (t) => {
    const fx = await fixture(t);
    assert.equal((await prepare(fx, { writable: true })).status, 0);
    writeFileSync(join(fx.release, "server.json"), readFileSync(join(fx.root, "server.json")));
    assert.notEqual((await registry(fx)).status, 0);
    assert.equal(existsSync(fx.log), false);
  });

  it("generates deterministic Registry bytes from actual MCPB bytes outside the build output", async (t) => {
    const fx = await fixture(t);
    const output = join(fx.root, "generated/server.json");
    const args = ["prepare-registry.mjs", "server.json", "agent/package.json", "agent/dist", output];
    assert.equal((await run(args, fx.root)).status, 0);
    const first = readFileSync(output);
    assert.equal((await run(args, fx.root)).status, 0);
    assert.ok(first.equals(readFileSync(output)));
    const generated = json(output);
    assert.equal(generated.description, registryDescription);
    assert.equal(generated.packages.length, 2);
    assert.equal(generated.packages[0].version, generated.version);
    assert.equal(generated.packages[1].fileSha256, hash(join(fx.root, "agent/dist/syncky-health.mcpb")));
    assert.equal(Object.hasOwn(json(join(fx.root, "server.json")).packages[1], "fileSha256"), false);
    for (const bad of ["server.json", "agent/dist/server.json", "agent/dist/nested/server.json"]) {
      const result = await run([...args.slice(0, -1), bad], fx.root);
      assert.notEqual(result.status, 0, `unsafe output accepted: ${bad}`);
    }
  });

  for (const [label, mutate] of [
    ["overlong description", (fx) => { const file = join(fx.root, "server.json"); const value = json(file); value.description = "a".repeat(101); writeFileSync(file, JSON.stringify(value)); }],
    ["non-string description", (fx) => { const file = join(fx.root, "server.json"); const value = json(file); value.description = 100; writeFileSync(file, JSON.stringify(value)); }],
    ["draft version", (fx) => { const file = join(fx.root, "server.json"); const value = json(file); value.version = "9.0.0"; writeFileSync(file, JSON.stringify(value)); }],
    ["npm version", (fx) => { const file = join(fx.root, "server.json"); const value = json(file); value.packages[0].version = "9.0.0"; writeFileSync(file, JSON.stringify(value)); }],
    ...[
      ["missing tool list", (value) => { delete value._meta; }],
      ["empty tool list", (value) => { value._meta[PUBLISHER_META].tools = []; }],
      ["foreign metadata namespace", (value) => { value._meta["app.syncky/extra"] = {}; }],
      ["extra publisher metadata", (value) => { value._meta[PUBLISHER_META].build = "local"; }],
      ["extra tool field", (value) => { value._meta[PUBLISHER_META].tools[0].inputSchema = {}; }],
      ["bad tool name", (value) => { value._meta[PUBLISHER_META].tools[0].name = "Syncky Status"; }],
      ["multi-line tool description", (value) => { value._meta[PUBLISHER_META].tools[0].description = "one\ntwo"; }],
      ["duplicate tool", (value) => { value._meta[PUBLISHER_META].tools.push({ ...value._meta[PUBLISHER_META].tools[0] }); }],
      ["oversized publisher metadata", (value) => { value._meta[PUBLISHER_META].tools[0].description = "a".repeat(4097); }],
    ].map(([name, mutate]) => [name, (fx) => { const file = join(fx.root, "server.json"); const value = json(file); mutate(value); writeFileSync(file, JSON.stringify(value)); }]),
    ["release URL", (fx) => { const file = join(fx.root, "server.json"); const value = json(file); value.packages[1].identifier = value.packages[1].identifier.replace("/v", "/wrong-v"); writeFileSync(file, JSON.stringify(value)); }],
    ["sidecar", (fx) => writeFileSync(join(fx.root, "agent/dist/syncky-health.mcpb.sha256"), "invalid\n")],
    ["checksum list", (fx) => writeFileSync(join(fx.root, "agent/dist/SHA256SUMS"), "invalid\n")],
    ["MCPB bytes", (fx) => writeFileSync(join(fx.root, "agent/dist/syncky-health.mcpb"), "tampered")],
  ]) {
    it(`rejects ${label} before writing a Registry asset or running side effects`, async (t) => {
      const fx = await fixture(t);
      mutate(fx);
      const output = join(fx.root, "generated/server.json");
      assert.notEqual((await run(["prepare-registry.mjs", "server.json", "agent/package.json", "agent/dist", output], fx.root)).status, 0);
      assert.equal(existsSync(output), false);
      assert.notEqual((await publish(fx)).status, 0);
      assert.equal(existsSync(fx.log), false);
    });
  }

  it("publishes only the tested tarball and attaches exactly the verified release assets", async (t) => {
    const fx = await fixture(t);
    const prepared = await prepare(fx);
    assert.equal(prepared.status, 0, prepared.stderr);
    const receipt = json(join(fx.release, "release.json"));
    assert.deepEqual(Object.keys(receipt.assets).sort(), assets);
    for (const [name, digest] of Object.entries(receipt.assets)) assert.equal(hash(join(fx.release, name)), digest);
    const published = await publish(fx);
    assert.equal(published.status, 0, published.stderr);
    assert.deepEqual(calls(fx), [
      ["npm", "view", `@syncky/agent@${receipt.version}`, "version", "dist.integrity", "--json", "--prefer-online"],
      ["npm", "publish", join(fx.release, receipt.tarball), "--access", "public", "--provenance", "--ignore-scripts", "--json"],
      npmView(fx),
      distTagsView,
      ["npm", "dist-tag", "add", `@syncky/agent@${receipt.version}`, "latest"],
      distTagsView,
      ["gh", "api", `repos/syncky/syncky-open/releases/tags/${env.GITHUB_REF_NAME}`],
      ["gh", "api", "--paginate", "--slurp", "repos/syncky/syncky-open/releases?per_page=100"],
      ["gh", "release", "create", env.GITHUB_REF_NAME, "--repo", "syncky/syncky-open", "--verify-tag", "--title", env.GITHUB_REF_NAME, "--generate-notes", "--draft"],
      ["gh", "release", "upload", env.GITHUB_REF_NAME, ...assets.map((name) => join(fx.release, name)), "--repo", "syncky/syncky-open"],
      ["gh", "release", "edit", env.GITHUB_REF_NAME, "--repo", "syncky/syncky-open", "--draft=false"],
    ]);
    const packed = spawnSync("tar", ["-xOzf", join(fx.release, receipt.tarball), "package/package.json"], { encoding: "utf8" });
    assert.equal(packed.status, 0);
    assert.equal(JSON.parse(packed.stdout).repository.url, "git+https://github.com/syncky/syncky-open.git");
    assert.equal(json(join(fx.release, "server.json")).packages[1].fileSha256, receipt.assets["syncky-health.mcpb"]);
  });

  for (const output of ["", " \n\t"]) {
    it(`publishes a missing version when npm view succeeds with ${JSON.stringify(output)} output`, async (t) => {
      const fx = await fixture(t);
      assert.equal((await prepare(fx)).status, 0);
      updateRemote(fx, { npmEmpty: output });
      const result = await publish(fx);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(calls(fx).filter((call) => call[0] === "npm" && call[1] === "publish").length, 1);
      assert.equal(json(fx.state).release.draft, false);
    });
  }

  it("waits for npm visibility and integrity after publishing and again before touching the Registry", async (t) => {
    const fx = await fixture(t);
    assert.equal((await prepare(fx)).status, 0);
    updateRemote(fx, { npmPublishLag: 2 });
    const published = await publish(fx);
    assert.equal(published.status, 0, published.stderr);
    assert.deepEqual(calls(fx).slice(0, 5).map((call) => call.slice(0, 2)), [
      ["npm", "view"], ["npm", "publish"], ["npm", "view"], ["npm", "view"], ["npm", "view"],
    ]);
    assert.deepEqual(calls(fx).slice(5, 8).map((call) => call.slice(0, 2)), [["npm", "view"], ["npm", "dist-tag"], ["npm", "view"]]);
    assert.equal(calls(fx)[8][0], "gh");
    updateRemote(fx, { npmViewLag: 3 });
    const offset = calls(fx).length;
    const result = await registry(fx);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(calls(fx).slice(offset, offset + 4), Array(4).fill(npmView(fx)));
    assert.deepEqual(calls(fx).slice(offset + 4).map((call) => call[0]), ["curl", "mcp-publisher", "mcp-publisher"]);
  });

  for (const stage of ["publish", "registry"]) {
    it(`bounds ${stage} visibility failures without touching the Registry`, async (t) => {
      const fx = await fixture(t);
      assert.equal((await prepare(fx)).status, 0);
      if (stage === "registry") assert.equal((await publish(fx)).status, 0);
      updateRemote(fx, stage === "publish" ? { npmPublishNoop: true } : { npmNeverVisible: true });
      fx.env.RELEASE_NPM_WAIT_ATTEMPTS = "3";
      fx.env.RELEASE_NPM_WAIT_SECONDS = "0.001";
      const offset = existsSync(fx.log) ? calls(fx).length : 0;
      const before = json(fx.state);
      const result = stage === "publish" ? await publish(fx) : await registry(fx);
      assert.equal(result.status, 1);
      assert.equal(result.stdout, "");
      assert.equal(result.stderr, `release: npm @syncky/agent@${json(join(fx.release, "release.json")).version} not visible after 3 attempts (0.003s waited)\n`);
      const effects = calls(fx).slice(offset);
      assert.equal(effects.filter((call) => call[1] === "view").length, stage === "publish" ? 4 : 3);
      assert.equal(effects.filter((call) => call[1] === "publish").length, stage === "publish" ? 1 : 0);
      assert.ok(effects.every((call) => call[0] === "npm"));
      assert.deepEqual(json(fx.state).release, before.release);
      assert.deepEqual(json(fx.state).npm, before.npm);
      updateRemote(fx, { npmPublishNoop: false, npmNeverVisible: false });
      assert.equal((await publish(fx)).status, 0);
      assert.equal((await registry(fx)).status, 0);
    });
  }

  it("defaults to thirty npm visibility attempts", async (t) => {
    const fx = await fixture(t);
    assert.equal((await prepare(fx)).status, 0);
    delete fx.env.RELEASE_NPM_WAIT_ATTEMPTS;
    const result = await registry(fx);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /not visible after 30 attempts \(0s waited\)/);
    assert.deepEqual(calls(fx), Array(30).fill(npmView(fx)));
  });

  it("backs off from the first delay to the cap and outlasts a registry that lags for many minutes", async () => {
    const { npmWaitDelays } = await import(pathToFileURL(join(PUBLIC, "release.mjs")).href);
    const defaults = npmWaitDelays({});
    assert.deepEqual(defaults.slice(0, 4), [15, 30, 60, 60]);
    assert.equal(defaults.length, 29);
    assert.ok(defaults.every((delay) => delay <= 60));
    assert.ok(defaults.reduce((sum, delay) => sum + delay, 0) >= 3 * 7 * 60);
    const workflow = Object.fromEntries([...readFileSync(join(PUBLIC, ".github/workflows/release.yml"), "utf8").matchAll(/^ +(RELEASE_NPM_WAIT_[A-Z_]+): '([^']+)'$/gm)].map((match) => [match[1], match[2]]));
    assert.deepEqual(npmWaitDelays(workflow), defaults);
    assert.deepEqual(npmWaitDelays({ RELEASE_NPM_WAIT_ATTEMPTS: "5", RELEASE_NPM_WAIT_SECONDS: "2", RELEASE_NPM_WAIT_MAX_SECONDS: "5" }), [2, 4, 5, 5]);
    assert.deepEqual(npmWaitDelays({ RELEASE_NPM_WAIT_ATTEMPTS: "1" }), []);
    for (const env of [{ RELEASE_NPM_WAIT_ATTEMPTS: "0" }, { RELEASE_NPM_WAIT_ATTEMPTS: "1001" }, { RELEASE_NPM_WAIT_SECONDS: "-1" }, { RELEASE_NPM_WAIT_MAX_SECONDS: "soon" }])
      assert.throws(() => npmWaitDelays(env), /RELEASE_NPM_WAIT_/);
  });

  for (const code of ["EPUBLISHCONFLICT", "E403", "E409"]) {
    it(`resumes a publish rerun after a stale npm view and ${code}`, async (t) => {
      const fx = await fixture(t);
      assert.equal((await prepare(fx)).status, 0);
      assert.equal((await publish(fx)).status, 0);
      const before = json(fx.state);
      updateRemote(fx, { npmViewLag: 3, npmConflictCode: code });
      const offset = calls(fx).length;
      const result = await publish(fx);
      assert.equal(result.status, 0, result.stderr);
      const effects = calls(fx).slice(offset);
      assert.equal(effects.filter((call) => call[1] === "publish").length, 1);
      assert.equal(effects.filter((call) => call[1] === "view" && call[3] !== "dist-tags").length, 4);
      assert.ok(effects.filter((call) => call[0] === "gh").every((call) => call[1] === "api" || call[2] === "download"));
      assert.deepEqual(json(fx.state).npm, before.npm);
      assert.deepEqual(json(fx.state).release, before.release);
    });
  }

  for (const stage of ["publish", "registry", "conflict"]) {
    it(`rejects visible npm integrity mismatches during ${stage}`, async (t) => {
      const fx = await fixture(t);
      assert.equal((await prepare(fx)).status, 0);
      if (stage !== "publish") assert.equal((await publish(fx)).status, 0);
      if (stage === "publish") updateRemote(fx, { npmPublishedIntegrity: "sha512-different" });
      else updateRemote(fx, { npm: { ...json(fx.state).npm, "dist.integrity": "sha512-different" }, npmViewLag: stage === "conflict" ? 2 : 0 });
      const offset = existsSync(fx.log) ? calls(fx).length : 0;
      const result = stage === "registry" ? await registry(fx) : await publish(fx);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /existing npm version\/integrity mismatch/);
      assert.ok(calls(fx).slice(offset).every((call) => call[0] === "npm"));
    });
  }

  for (const command of ["npm view", "npm publish", "gh api", "gh release"]) {
    it(`names a failing ${command} without exposing output or arguments`, async (t) => {
      const fx = await fixture(t);
      assert.equal((await prepare(fx)).status, 0);
      updateRemote(fx, { commandFailure: command });
      const result = await publish(fx);
      assert.equal(result.status, 1);
      assert.equal(result.stdout, "");
      assert.equal(result.stderr, `release: local command failed: ${command} (exit 1)\n`);
      assert.doesNotMatch(result.stdout + result.stderr, /sensitive command|syncky-agent-.*\.tgz|--provenance|repos\//);
      assert.equal(calls(fx).at(-1).slice(0, 2).join(" "), command);
    });
  }

  it("names the signal that killed npm publish without exposing output or arguments", async (t) => {
    const fx = await fixture(t);
    assert.equal((await prepare(fx)).status, 0);
    updateRemote(fx, { commandFailure: "npm publish", commandSignal: "SIGTERM" });
    const result = await publish(fx);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr, "release: local command failed: npm publish (signal SIGTERM)\n");
    assert.doesNotMatch(result.stdout + result.stderr, /sensitive command|syncky-agent-.*\.tgz|--provenance|repos\//);
    assert.equal(calls(fx).at(-1).slice(0, 2).join(" "), "npm publish");
  });

  const plantedSecrets = () => {
    const token = ["npm", "_", "Q".repeat(36)].join("");
    const jwt = ["eyJ", "hbGciOiJIUzI1NiJ9", ".", "eyJ", "zdWIiOiJyZWxlYXNlIn0", ".", "c2lnbmF0dXJl"].join("");
    const values = [token, jwt, "hunter2-password", "basic-user-secret", "0f3c9a1e-5b7d-4c2a-9e8f-1a2b3c4d5e6f", "48213907", "Jane Example", "jane@example.invalid", "dTpw", "M9cLhx0J", "opaqueExampleValue"];
    const lines = [
      "npm error code E403",
      `npm error 403 403 Forbidden - PUT https://registry.npmjs.org/@syncky%2fagent - token ${token} lacks access`,
      `npm error authorization: Bearer ${jwt}`,
      "npm error //registry.npmjs.org/:_authToken=hunter2-password",
      "npm error fetch https://basic-user-secret@registry.npmjs.org/-/whoami",
      "npm error https://www.npmjs.com/auth/cli/0f3c9a1e-5b7d-4c2a-9e8f-1a2b3c4d5e6f",
      "npm error npm-otp: 48213907",
      "npm error user Jane Example <jane@example.invalid> cannot publish",
      'npm error response headers: ["Authorization", "Basic dTpw"]',
      "npm error GET https%3A%2F%2Ffeed.example.invalid%2Fa.tgz%3Fsig%3DM9cLhx0J",
      "npm error x-api-token:",
      "npm error opaqueExampleValue",
    ];
    return { values, lines, stderr: `npm notice Publishing to https://registry.npmjs.org/ with tag latest\n${lines.join("\n")}\nnpm error A complete log of this run can be found in: /home/runner/.npm/_logs/debug-0.log\n` };
  };

  it("names only npm's error code, HTTP status and the package endpoint when npm publish fails", async (t) => {
    const fx = await fixture(t);
    assert.equal((await prepare(fx)).status, 0);
    const secrets = plantedSecrets();
    updateRemote(fx, { commandFailure: "npm publish", commandStderr: secrets.stderr });
    const result = await publish(fx);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr, "release: local command failed: npm publish (exit 1)\n  npm error code E403\n  npm error HTTP 403\n  npm error PUT https://registry.npmjs.org/@syncky/agent\n");
  });

  it("prints no npm prose, credential or account detail from stderr or the JSON error", async () => {
    const { npmDiagnostic } = await import(pathToFileURL(join(PUBLIC, "release.mjs")));
    const { values, lines, stderr } = plantedSecrets();
    const prose = lines.map((line) => line.replace(/^npm error /, "")).join("\n");
    const outputs = [npmDiagnostic(stderr, ""), npmDiagnostic("", JSON.stringify({ error: { code: "E403", summary: prose, detail: prose } }))];
    for (const output of outputs) {
      assert.deepEqual(output.slice(0, 2), ["npm error code E403", "npm error HTTP 403"]);
      for (const line of output) assert.match(line, /^npm error (?:code E[A-Z0-9]+|HTTP \d{3}|(?:GET|PUT|POST|DELETE|PATCH) https:\/\/registry\.npmjs\.org(?:\/(?:-\/package\/)?@syncky\/agent(?:\/dist-tags(?:\/(?:latest|next))?)?)?)$/);
      for (const value of values) assert.ok(!output.join("\n").includes(value), `private value reached the release log: ${value}`);
    }
    assert.deepEqual(npmDiagnostic("npm error code EOTP\nnpm error 401 Unauthorized - GET https://registry.npmjs.org/-/whoami\n", ""),
      ["npm error code EOTP", "npm error HTTP 401", "npm error GET https://registry.npmjs.org"]);
    assert.deepEqual(npmDiagnostic("npm error code Bearer-abc\nnpm error something went wrong\n", ""), []);
    assert.deepEqual(npmDiagnostic("", JSON.stringify({ error: { code: "E403", detail: "code EMPLOYEE734291" } })), ["npm error code E403"]);
  });

  it("falls back to npm's JSON error code when npm prints no error lines", async (t) => {
    const fx = await fixture(t);
    assert.equal((await prepare(fx)).status, 0);
    const { values: [token] } = plantedSecrets();
    updateRemote(fx, { commandFailure: "npm publish", commandStderr: "",
      commandStdout: JSON.stringify({ error: { code: "E422", summary: "Unprocessable Entity", detail: `provenance rejected for token ${token}` } }) });
    const result = await publish(fx);
    assert.equal(result.status, 1);
    assert.equal(result.stderr, "release: local command failed: npm publish (exit 1)\n  npm error code E422\n");
  });

  for (const oidc of [true, false]) {
    it(`${oidc ? "adds" : "omits"} the trusted-publisher dist-tag hint when npm dist-tag fails ${oidc ? "under" : "without"} GitHub OIDC`, async (t) => {
      const fx = await fixture(t);
      assert.equal((await prepare(fx)).status, 0);
      updateRemote(fx, { commandFailure: "npm dist-tag", commandStderr: "npm error code E401\nnpm error 401 Unauthorized - PUT https://registry.npmjs.org/-/package/@syncky%2fagent/dist-tags/latest\n" });
      const env = { ...fx.env, ACTIONS_ID_TOKEN_REQUEST_URL: oidc ? "https://actions.example/token" : "" };
      const result = await run(["release.mjs", "publish", fx.release], fx.root, env);
      assert.equal(result.status, 1);
      assert.equal(result.stderr, `release: local command failed: npm dist-tag (exit 1)\n  npm error code E401\n  npm error HTTP 401\n  npm error PUT https://registry.npmjs.org/-/package/@syncky/agent/dist-tags/latest\n${oidc ? "  hint: trusted publisher may lack 'Allow npm dist-tag'; check the package's trusted publishing settings on npmjs.com\n" : ""}`);
      assert.equal(calls(fx).at(-1).slice(0, 2).join(" "), "npm dist-tag");
    });
  }

  it("does not expose a malformed command response in a JSON parse error", async (t) => {
    const fx = await fixture(t);
    assert.equal((await prepare(fx)).status, 0);
    updateRemote(fx, { commandResponse: "npm view" });
    const result = await publish(fx);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr, "release: invalid JSON response\n");
    assert.deepEqual(calls(fx), [npmView(fx)]);
  });

  it("publishes downloaded prepared assets without dependencies, a build tree or executing the bundle", async (t) => {
    const fx = await fixture(t);
    assert.equal((await prepare(fx, { writable: true })).status, 0);
    rmSync(join(fx.root, "agent/dist"), { recursive: true });
    assert.equal(existsSync(join(fx.root, "agent/node_modules")), false);
    const audit = join(fx.root, "audit.cjs"), log = join(fx.root, "executions.jsonl");
    writeFileSync(audit, `require('node:fs').appendFileSync(process.env.EXEC_LOG, JSON.stringify(process.argv) + '\\n');\n`);
    fx.env.NODE_OPTIONS = `--require=${audit}`;
    fx.env.EXEC_LOG = log;
    const result = await publish(fx);
    assert.equal(result.status, 0, result.stderr);
    const executions = readFileSync(log, "utf8").trim().split("\n").map(JSON.parse);
    assert.ok(executions.some((args) => args.includes("publish")));
    assert.ok(executions.every((args) => !args[1]?.endsWith("syncky-agent.mjs")));
  });

  for (const failure of ["create-before", "create-after", "upload", "upload-starter", "publish-before", "publish-after"]) {
    it(`resumes an immutable release after ${failure} failure without republishing npm or replacing existing assets`, async (t) => {
      const fx = await fixture(t);
      const prepared = await prepare(fx);
      assert.equal(prepared.status, 0, prepared.stderr);
      updateRemote(fx, { fail: failure });
      assert.notEqual((await publish(fx)).status, 0);
      const failed = json(fx.state);
      assert.ok(failed.npm, "npm publication must succeed before the failure");
      if (failed.release) assert.equal(failed.release.draft, failure !== "publish-after");
      const existing = failed.release?.assets.filter((asset) => asset.state === "uploaded").map((asset) => asset.name) ?? [];
      const placeholders = failed.release?.assets.filter((asset) => asset.state === "starter") ?? [];
      assert.equal(placeholders.length, failure === "upload-starter" ? 1 : 0);
      const offset = calls(fx).length;
      const resumed = await publish(fx);
      assert.equal(resumed.status, 0, resumed.stderr);
      assert.equal(calls(fx).filter((call) => call[0] === "npm" && call[1] === "publish").length, 1);
      const uploads = calls(fx).slice(offset).filter((call) => call[2] === "upload").flatMap((call) => call.slice(4, call.indexOf("--repo")));
      assert.deepEqual(uploads, assets.filter((name) => !existing.includes(name)).map((name) => join(fx.release, name)));
      assert.deepEqual(calls(fx).slice(offset).filter((call) => call.includes("DELETE")), placeholders.map((asset) =>
        ["gh", "api", "--method", "DELETE", `repos/syncky/syncky-open/releases/assets/${asset.id}`]));
      assert.deepEqual(json(fx.state).release.assets.map((asset) => asset.name).sort(), assets);
      assert.equal(json(fx.state).release.draft, false);
      for (const name of assets) assert.equal(hash(join(fx.root, `remote-${name}`)), hash(join(fx.release, name)));
      const completed = calls(fx).length;
      assert.equal((await publish(fx)).status, 0);
      assert.equal(calls(fx).slice(completed).filter((call) => call[1] === "publish" || ["create", "upload", "edit"].includes(call[2]) || call.includes("DELETE")).length, 0);
    });
  }

  for (const [label, metadata] of [
    ["integrity mismatch", { "dist.integrity": "sha512-different" }],
    ["missing integrity", { "dist.integrity": undefined }],
    ["version mismatch", { version: "9.0.0" }],
  ]) {
    it(`refuses an existing npm ${label} before GitHub writes`, async (t) => {
      const fx = await fixture(t);
      assert.equal((await prepare(fx)).status, 0);
      const receipt = json(join(fx.release, "release.json"));
      updateRemote(fx, { npm: { version: receipt.version,
        "dist.integrity": `sha512-${createHash("sha512").update(readFileSync(join(fx.release, receipt.tarball))).digest("base64")}`, ...metadata } });
      const result = await publish(fx);
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /existing npm version\/integrity mismatch/);
      assert.equal(calls(fx).length, 1);
    });
  }

  for (const patch of [{ npmError: "E403" }, { npmError: "ETIMEDOUT" }, { githubError: "403" }, { githubError: "500" }]) {
    it(`does not treat lookup error ${JSON.stringify(patch)} as a missing publication`, async (t) => {
      const fx = await fixture(t);
      assert.equal((await prepare(fx)).status, 0);
      if (patch.githubError) assert.equal((await publish(fx)).status, 0);
      updateRemote(fx, patch);
      const offset = existsSync(fx.log) ? calls(fx).length : 0;
      assert.notEqual((await publish(fx)).status, 0);
      assert.ok(calls(fx).slice(offset).every((call) => call[1] === "view" || call[1] === "api"));
    });
  }

  for (const metadata of [{}, { state: "uploaded", size: 0 }, { state: "starter", size: 1 }, { state: "starter", size: undefined }]) {
    it(`rejects a different existing asset ${JSON.stringify(metadata)} before deleting or uploading assets`, async (t) => {
      const fx = await fixture(t);
      assert.equal((await prepare(fx)).status, 0);
      updateRemote(fx, { fail: "upload" });
      assert.notEqual((await publish(fx)).status, 0);
      const remote = json(fx.state);
      Object.assign(remote.release.assets[0], metadata);
      updateRemote(fx, remote);
      const name = remote.release.assets[0].name;
      writeFileSync(join(fx.root, `remote-${name}`), "different bytes");
      const offset = calls(fx).length;
      const result = await publish(fx);
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /existing release asset hash mismatch/);
      assert.equal(calls(fx).slice(offset).filter((call) => ["upload", "edit"].includes(call[2]) || call.includes("DELETE")).length, 0);
    });
  }

  for (const [label, mutate] of [
    ["tag", (fx) => { fx.env.GITHUB_REF_NAME = "v9.0.0"; }],
    ["repository", (fx) => { fx.env.GITHUB_REPOSITORY = "someone/fork"; }],
    ["branch", (fx) => { fx.env.GITHUB_REF_TYPE = "branch"; }],
    ["plugin version", (fx) => { const file = join(fx.root, "plugins/syncky/.claude-plugin/plugin.json"); const value = json(file); value.version = "9.0.0"; writeFileSync(file, JSON.stringify(value)); }],
    ["Gemini version", (fx) => { const file = join(fx.root, "gemini-extension.json"); const value = json(file); value.version = "9.0.0"; writeFileSync(file, JSON.stringify(value)); }],
    ["packed repository", (fx) => { const file = join(fx.root, "agent/package.json"); const value = json(file); value.repository.url = "git+https://github.com/someone/fork.git"; writeFileSync(file, JSON.stringify(value)); }],
    ["tarball hash", (fx) => { const receipt = json(join(fx.release, "release.json")); writeFileSync(join(fx.release, receipt.tarball), "tampered"); }],
    ["MCPB hash", (fx) => writeFileSync(join(fx.release, "syncky-health.mcpb"), "tampered")],
    ["Registry asset", (fx) => writeFileSync(join(fx.release, "server.json"), "{}")],
    ["release sidecar", (fx) => writeFileSync(join(fx.release, "syncky-health.mcpb.sha256"), "invalid\n")],
    ["release checksum list", (fx) => writeFileSync(join(fx.release, "SHA256SUMS"), "invalid\n")],
  ]) {
    it(`rejects ${label} before npm publication and release creation`, async (t) => {
      const fx = await fixture(t);
      const prepared = await prepare(fx, { writable: true });
      assert.equal(prepared.status, 0, prepared.stderr);
      mutate(fx);
      const result = await publish(fx);
      assert.notEqual(result.status, 0);
      assert.equal(existsSync(fx.log), false);
    });
  }

  for (const field of ["repository", "version"]) {
    it(`rejects a repacked ${field} mismatch even with an updated receipt hash`, async (t) => {
      const fx = await fixture(t);
      const prepared = await prepare(fx, { writable: true });
      assert.equal(prepared.status, 0, prepared.stderr);
      const receiptPath = join(fx.release, "release.json");
      const receipt = json(receiptPath);
      const tarball = join(fx.release, receipt.tarball);
      const unpack = join(fx.root, "unpack");
      mkdirSync(unpack);
      assert.equal(spawnSync("tar", ["-xzf", tarball, "-C", unpack]).status, 0);
      const metadata = join(unpack, "package/package.json");
      const pkg = json(metadata);
      if (field === "repository") pkg.repository.url = "git+https://github.com/someone/fork.git";
      else pkg.version = "9.0.0";
      writeFileSync(metadata, `${JSON.stringify(pkg, null, 2)}\n`);
      assert.equal(spawnSync("tar", ["-czf", tarball, "-C", unpack, ...["package/LICENSE", "package/NOTICE", "package/README.md", "package/dist/syncky-agent.mjs", "package/dist/syncky-agent.mjs.sha256", "package/package.json"]]).status, 0);
      receipt.tarballSha256 = hash(tarball);
      writeFileSync(receiptPath, JSON.stringify(receipt));
      const result = await publish(fx);
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /packed package metadata\/repository mismatch/);
      assert.equal(existsSync(fx.log), false);
    });
  }

  it("publishes the tarball prepared on next to next without touching latest, GitHub or the Registry", async (t) => {
    const fx = await fixture(t);
    fx.release = join(fx.root, "release-next");
    const prepared = await run(["release.mjs", "prepare", fx.release], fx.root, { ...nextEnv(fx), PATH: process.env.PATH });
    assert.equal(prepared.status, 0, prepared.stderr);
    updateRemote(fx, { distTags: { latest: "0.0.1" } });
    const result = await publishNext(fx);
    assert.equal(result.status, 0, result.stderr);
    const receipt = json(join(fx.release, "release.json"));
    assert.deepEqual(calls(fx), [
      distTagsView,
      npmView(fx),
      ["npm", "publish", join(fx.release, receipt.tarball), "--tag", "next", "--access", "public", "--provenance", "--ignore-scripts", "--json"],
      npmView(fx),
      distTagsView,
    ]);
    assert.deepEqual(json(fx.state).distTags, { latest: "0.0.1", next: receipt.version });
    assert.equal(json(fx.state).release, null);
  });

  it("refuses a next candidate whose version is already on npm", async (t) => {
    const fx = await fixture(t);
    assert.equal((await prepare(fx)).status, 0);
    const receipt = json(join(fx.release, "release.json"));
    updateRemote(fx, { distTags: { latest: "0.0.1", next: receipt.version }, npm: { version: receipt.version, "dist.integrity": integrity(fx) } });
    const result = await publishNext(fx);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /already exists; bump the agent version/);
    assert.ok(calls(fx).every((call) => call[0] === "npm" && call[1] === "view"));
    assert.deepEqual(json(fx.state).distTags, { latest: "0.0.1", next: receipt.version });
  });

  for (const [label, patch, error] of [
    ["moves latest", { npmPublishMovesLatest: true }, /npm latest dist-tag moved off 0\.0\.1/],
    ["never sets next", { npmPublishSkipsTag: true }, /npm dist-tag next is not .* after 4 attempts/],
  ]) {
    it(`fails a next publish that ${label}`, async (t) => {
      const fx = await fixture(t);
      assert.equal((await prepare(fx)).status, 0);
      updateRemote(fx, { distTags: { latest: "0.0.1" }, ...patch });
      const result = await publishNext(fx);
      assert.equal(result.status, 1);
      assert.match(result.stderr, error);
      assert.ok(calls(fx).every((call) => call[0] === "npm" && ["view", "publish"].includes(call[1])));
    });
  }

  it("promotes a version already published to next to latest on its tag without republishing it", async (t) => {
    const fx = await fixture(t);
    assert.equal((await prepare(fx)).status, 0);
    updateRemote(fx, { distTags: { latest: "0.0.1" } });
    assert.equal((await publishNext(fx)).status, 0);
    const offset = calls(fx).length;
    const result = await publish(fx);
    assert.equal(result.status, 0, result.stderr);
    const version = json(join(fx.release, "release.json")).version;
    const effects = calls(fx).slice(offset);
    assert.deepEqual(effects.slice(0, 4), [npmView(fx), distTagsView, ["npm", "dist-tag", "add", `@syncky/agent@${version}`, "latest"], distTagsView]);
    assert.equal(effects.filter((call) => call[1] === "publish").length, 0);
    assert.deepEqual(json(fx.state).distTags, { latest: version, next: version });
    assert.equal(json(fx.state).release.draft, false);
  });

  it("refuses to promote a next version whose npm integrity differs from the tagged tarball", async (t) => {
    const fx = await fixture(t);
    assert.equal((await prepare(fx)).status, 0);
    updateRemote(fx, { distTags: { latest: "0.0.1" } });
    assert.equal((await publishNext(fx)).status, 0);
    updateRemote(fx, { npm: { ...json(fx.state).npm, "dist.integrity": "sha512-different" } });
    const offset = calls(fx).length;
    const result = await publish(fx);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /existing npm version\/integrity mismatch/);
    assert.deepEqual(calls(fx).slice(offset), [npmView(fx)]);
    assert.equal(json(fx.state).distTags.latest, "0.0.1");
  });

  for (const [label, command, ref] of [
    ["publish-next on a tag", "publish-next", {}],
    ["publish on next", "publish", { GITHUB_REF_TYPE: "branch", GITHUB_REF_NAME: "next" }],
    ["registry on next", "registry", { GITHUB_REF_TYPE: "branch", GITHUB_REF_NAME: "next" }],
    ["publish-next on another branch", "publish-next", { GITHUB_REF_TYPE: "branch", GITHUB_REF_NAME: "main" }],
    ["publish-next on a next tag", "publish-next", { GITHUB_REF_NAME: "next" }],
  ]) {
    it(`refuses ${label} before any remote call`, async (t) => {
      const fx = await fixture(t);
      assert.equal((await prepare(fx)).status, 0);
      const result = await run(["release.mjs", command, fx.release], fx.root, { ...fx.env, ...ref });
      assert.equal(result.status, 1);
      assert.match(result.stderr, /requires|mismatch/);
      assert.equal(existsSync(fx.log), false);
    });
  }

  it("leaves latest alone when a rerun or older tag publishes a version that is not newer", async (t) => {
    const fx = await fixture(t);
    assert.equal((await prepare(fx)).status, 0);
    const version = json(join(fx.release, "release.json")).version;
    updateRemote(fx, { distTags: { latest: "9.9.9", next: version }, npm: { version, "dist.integrity": integrity(fx) } });
    const result = await publish(fx);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(calls(fx).filter((call) => call[1] === "dist-tag" || call[1] === "publish").length, 0, "an older version moved latest backwards");
    assert.deepEqual(json(fx.state).distTags, { latest: "9.9.9", next: version });
    assert.equal(json(fx.state).release.draft, false, "the GitHub release was skipped");
  });

  it("compares versions numerically and refuses anything but x.y.z", async () => {
    const { isNewerVersion } = await import(pathToFileURL(join(PUBLIC, "release.mjs")).href);
    assert.equal(isNewerVersion("0.10.0", "0.9.9"), true);
    assert.equal(isNewerVersion("1.0.0", "1.0.0"), false);
    assert.equal(isNewerVersion("0.3.0", "0.3.1"), false);
    for (const [candidate, current] of [["0.4.0-rc.1", "0.3.0"], ["0.4.0", undefined], ["0.4.0", "v0.3.0"]])
      assert.throws(() => isNewerVersion(candidate, current), /is not x\.y\.z/);
  });

  it("verifies the release on next and refuses to prepare one on any other branch", async (t) => {
    const fx = await fixture(t);
    assert.equal((await prepare(fx)).status, 0);
    const verified = await run(["release.mjs", "verify", fx.release], fx.root, nextEnv(fx));
    assert.equal(verified.status, 0, verified.stderr);
    const output = join(fx.root, "other-branch-release");
    const refused = await run(["release.mjs", "prepare", output], fx.root, { ...fx.env, GITHUB_REF_TYPE: "branch", GITHUB_REF_NAME: "main" });
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /release requires a version tag or the next branch/);
    assert.equal(existsSync(output), false);
  });
});
