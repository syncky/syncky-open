import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { generateKeyPairSync, sign } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { TOOLS } from "../../src/mcp.js";
import { commandNames } from "../../src/cli.js";
import { saveConfig } from "../../src/config.js";
import { saveSecrets } from "../../src/secrets.js";
import { createLocalValidator } from '../../src/send.js';
import { loadSchemas, loadVectors } from '../../src/protocol-files.js';
import { skillExample } from '../support/skill-examples.js';
import { runCli, tempHome } from '../support/helpers.js';
import { fences } from '../../scripts/published-docs.mjs';
import { identity, keys, now, setup } from '../support/thin-transport.js';

const AGENT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const SKILL_DIR = join(AGENT_DIR, "skills/syncky");
const SKILL = readFileSync(join(SKILL_DIR, "SKILL.md"), "utf8");
const POINTER = readFileSync(join(AGENT_DIR, "skills/pointer.md"), "utf8");
const LIGHT_SKILL_DIR = join(AGENT_DIR, "clawhub");
const LIGHT_SKILL = readFileSync(join(LIGHT_SKILL_DIR, "SKILL.md"), "utf8");
const SKILLS = [SKILL];
const ONBOARDING = SKILL.split("## Pairing and receiving\n")[1].split("\n## ")[0];
const AGENT_VERSION = JSON.parse(readFileSync(join(AGENT_DIR, "package.json"), "utf8")).version;
const DOC_SHELL_TIMEOUT_MS = 60_000;
const reapPause = new Int32Array(new SharedArrayBuffer(4));

// Darwin answers EPERM for a process or group that is only an unreaped zombie; only ESRCH means it is gone.
function exited(target) {
  for (let check = 0; check <= 500; check++) {
    try {
      process.kill(target, 0);
    } catch (error) {
      if (error.code === "ESRCH") return true;
      if (error.code !== "EPERM") throw error;
    }
    Atomics.wait(reapPause, 0, 0, 10);
  }
  return false;
}

function killProcessGroup(pgid) {
  try {
    process.kill(-pgid, "SIGKILL");
  } catch (error) {
    if (error.code !== "ESRCH" && error.code !== "EPERM") throw error;
  }
  if (!exited(-pgid)) throw new Error(`process group ${pgid} survived SIGKILL`);
}

function runDocShell(script, env, timeout = DOC_SHELL_TIMEOUT_MS) {
  const result = spawnSync("/bin/sh", ["-c", script], { env, encoding: "utf8", timeout, killSignal: "SIGKILL", detached: true });
  if (result.pid > 0) killProcessGroup(result.pid);
  assert.equal(result.error, undefined, "a documented shell block did not finish within the bound");
  assert.equal(result.signal, null);
  return result;
}
const notificationExample = () => {
  const guide = readFileSync(join(AGENT_DIR, "docs/actions/notification.md"), "utf8");
  return JSON.parse(/```json\n([\s\S]+?)\n```/.exec(guide)[1]);
};

function frontmatter(text) {
  const match = /^---\n([\s\S]*?)\n---\n/.exec(text);
  assert.ok(match, "SKILL.md has no frontmatter");
  return Object.fromEntries(
    match[1].split("\n").map((line) => {
      const at = line.indexOf(": ");
      return [line.slice(0, at), line.slice(at + 2)];
    }),
  );
}

it("a documented shell block that never finishes fails instead of hanging the suite", () => {
  assert.throws(() => runDocShell("while :; do :; done", { PATH: "/usr/bin:/bin" }, 500), { code: "ERR_ASSERTION" });
});

it("a background process a documented shell block starts does not outlive the block, whether it finishes or times out", t => {
  const root = mkdtempSync(join(tmpdir(), "syncky doc shell "));
  const unchecked = new Set();
  t.after(() => {
    for (const pid of unchecked) if (!exited(pid)) process.kill(pid, "SIGKILL");
    rmSync(root, { recursive: true, force: true });
  });
  const pidFile = join(root, "child.pid"), env = { PATH: "/usr/bin:/bin", PID_FILE: pidFile };
  const finished = runDocShell('nohup sleep 300 </dev/null >/dev/null 2>&1 &\necho $!', env);
  const started = [Number(finished.stdout.trim())];
  started.forEach(pid => unchecked.add(pid));
  assert.throws(() => runDocShell('sleep 300 >/dev/null 2>&1 &\necho $! > "$PID_FILE"\nwhile :; do :; done', env, 500), { code: "ERR_ASSERTION" });
  started.push(Number(readFileSync(pidFile, "utf8").trim()));
  unchecked.add(started[1]);
  for (const pid of started) {
    assert.ok(Number.isSafeInteger(pid) && pid > 0, "the block did not report its background process");
    const survived = !exited(pid);
    if (survived) process.kill(pid, "SIGKILL");
    unchecked.delete(pid);
    assert.equal(survived, false, `background process ${pid} outlived its block`);
  }
});

describe("thin feature skill", () => {
  it('serves the current source skill offline', async t => {
    const tmp = tempHome(); t.after(tmp.cleanup);
    const result = await runCli(['--home', tmp.home, 'skill', '--json']);
    assert.equal(result.code, 0);
    assert.equal(JSON.parse(result.stdout).skill, SKILL);
  });
  it('provides executable schema-valid generic send examples', () => {
    const validate = createLocalValidator(loadSchemas());
    for (const document of SKILLS) {
      for (const type of ['commands', 'diagnostics_request', 'access_request', 'scope_release']) {
        assert.doesNotThrow(() => validate(skillExample(type, {}, document)));
      }
      for (const type of ['diagnostics_request', 'access_request']) {
        const inner = skillExample(type, {}, document);
        assert.equal(Date.parse(inner.expires_at) - Date.parse(inner.created_at), 86400000);
      }
    }
  });
  it('documents a schema-valid notification action', () => {
    const inner = notificationExample();
    assert.doesNotThrow(() => createLocalValidator(loadSchemas())(inner));
    assert.equal(inner.commands[0].op, 'action');
    assert.equal(inner.commands[0].type, 'notification');
  });
  it("has the OpenClaw header and names only real commands", () => {
    for (const document of SKILLS) {
      checkedHeader(document, true);
      const commands = [...document.matchAll(/syncky_run ([a-z]+(?:-[a-z]+)*)/g)].map(m => m[1]);
      assert.ok(commands.length > 0); assert.deepEqual(commands.filter(c => !commandNames().includes(c)), []);
    }
  });
  it("sets the runner and home in each terminal call", () => {
    const root = mkdtempSync(join(tmpdir(), "syncky skill runner "));
    try {
      const launcher = join(root, "carried launcher");
      const stub = `#!/bin/sh
printf '%s\\n' "$SYNCKY_AGENT_HOME" "$SYNCKY_RELAY_URL" "$@"
`;
      writeFileSync(join(root, "npx"), stub, { mode: 0o755 });
      writeFileSync(launcher, stub, { mode: 0o755 });
      const runner = ONBOARDING.match(/```sh\n([\s\S]*?)\n```/)?.[1];
      assert.ok(runner);
      for (const carried of [false, true]) {
        for (const home of [undefined, join(root, "paired home")]) {
          const env = { PATH: root, HOME: root, SYNCKY_RELAY_URL: "https://recipe.invalid" };
          if (carried) env.SYNCKY_RUNNER = launcher;
          if (home) env.SYNCKY_AGENT_HOME = home;
          for (const command of ["pair", "status --json"]) {
            const result = runDocShell(`${runner}\nsyncky_run ${command}`, env);
            assert.equal(result.status, 0, result.stderr);
            assert.deepEqual(result.stdout.trim().split("\n"), [
              home ?? join(root, ".syncky-agent"), env.SYNCKY_RELAY_URL,
              ...(carried ? [] : ["-y", `@syncky/agent@${AGENT_VERSION}`]), ...command.split(" "),
            ]);
          }
        }
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe("onboarding receiver recipe", () => {
  it("runs init, the background receiver and MCP on one home from the installed package, keeping an inherited relay setting", () => {
    const root = mkdtempSync(join(tmpdir(), "syncky skill receiver "));
    try {
      const log = join(root, "calls.log"), launcher = join(root, "carried launcher");
      const stub = `#!/bin/sh\n{ printf '%s|%s|%s|' "$(basename "$0")" "$SYNCKY_AGENT_HOME" "$SYNCKY_RELAY_URL"; printf '%s\\t' "$@"; echo; } >>"$CALL_LOG"\n`;
      for (const name of ["npx", "npm", "node"]) writeFileSync(join(root, name), stub, { mode: 0o755 });
      writeFileSync(launcher, stub, { mode: 0o755 });
      const blocks = fences(ONBOARDING, "sh").map(({ body }) => body);
      const runner = blocks.find(body => /^syncky_run\(\)/m.test(body)), install = blocks.find(body => /^npm install\b/m.test(body));
      const receiver = blocks.find(body => /\bnohup\b/.test(body));
      assert.ok(runner && install && receiver);
      for (const carried of [false, true]) {
        for (const home of [undefined, join(root, `paired home ${carried}`)]) {
          rmSync(log, { force: true });
          const env = { PATH: `${root}:/usr/bin:/bin`, HOME: root, CALL_LOG: log, SYNCKY_RELAY_URL: "https://owner-relay.invalid" };
          if (carried) env.SYNCKY_RUNNER = launcher;
          if (home) env.SYNCKY_AGENT_HOME = home;
          const expectedHome = home ?? join(root, ".syncky-agent");
          mkdirSync(expectedHome, { recursive: true });
          const script = [runner, carried ? "" : install, "syncky_run init --name Lab", receiver, "wait", "syncky_run mcp"].join("\n");
          const result = runDocShell(script, env);
          assert.equal(result.status, 0, result.stderr);
          const calls = readFileSync(log, "utf8").split("\n").filter(Boolean).map(line => line.split("|")).map(([program, callHome, relay, args]) => [program, callHome, relay, args.split("\t").slice(0, -1)]);
          for (const [, callHome, relay] of calls) {
            assert.equal(callHome, expectedHome, "a step ran on another home");
            assert.equal(relay, env.SYNCKY_RELAY_URL, "a step dropped or replaced the inherited relay setting");
          }
          const steps = calls.filter(([program]) => program !== "npm").map(([program, , , args]) => {
            if (program === "npx") {
              assert.deepEqual(args.slice(0, 2), ["-y", `@syncky/agent@${AGENT_VERSION}`]);
              return args.slice(2);
            }
            if (program === "node") {
              const npm = calls.find(([name]) => name === "npm")[3];
              assert.equal(args[0], join(npm[npm.indexOf("--prefix") + 1], "node_modules/@syncky/agent/dist/syncky-agent.mjs"), "the receiver does not run the copy installed before pairing");
              assert.equal(npm.at(-1), `@syncky/agent@${AGENT_VERSION}`);
              return args.slice(1);
            }
            return args;
          });
          assert.deepEqual(steps, [["init", "--name", "Lab"], ["--home", expectedHome, "receive"], ["mcp"]]);
          assert.ok(existsSync(join(expectedHome, "receive.pid")), "the receiver PID is not recorded in its home");
        }
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe("agent pointer source", () => {
  it("has a portable header and uses the matching agent version", () => {
    checkedHeader(POINTER, false);
    const references = [...POINTER.matchAll(/@syncky\/agent(@[^\s`]*)?/g)];
    for (const [, pin] of references) assert.equal(pin, `@${AGENT_VERSION}`);
  });
});

describe("ClawHub bootstrap skill", () => {
  it("keeps the OpenClaw header usable by ClawHub", () => {
    checkedHeader(LIGHT_SKILL, true, ["node", "npx"]);
  });
  it("pins every agent invocation to the agent package version and names only real commands", () => {
    const references = [...LIGHT_SKILL.matchAll(/@syncky\/agent(@[^\s`]*)?/g)];
    for (const [reference, pin] of references) assert.equal(pin, `@${AGENT_VERSION}`, `unpinned or stale ${reference}`);
    const commands = [...LIGHT_SKILL.matchAll(/`npx -y @syncky\/agent@[^\s`]+ ([a-z]+)`/g)].map(m => m[1]);
    assert.deepEqual(commands.sort(), ["mcp", "skill"]);
    assert.ok(commands.every(c => commandNames().includes(c)));
  });
});

function checkedHeader(text, openclaw, bins = ["node"], name = "syncky") {
  const fields = frontmatter(text);
  assert.deepEqual(Object.keys(fields).sort(), (openclaw ? ["name", "description", "homepage", "metadata"] : ["name", "description", "license"]).sort());
  assert.equal(fields.name, name);
  assert.ok(fields.description.length >= 40 && fields.description.length <= 200);
  for (const [key, value] of Object.entries(fields)) {
    assert.equal(typeof value, "string");
    if (key !== "metadata") assert.ok(!/^(true|false|null|\d+|\[|\{)/.test(value), "frontmatter must be a string scalar");
  }
  if (openclaw) {
    assert.equal(fields.homepage, "https://syncky.app/agents");
    assert.deepEqual(JSON.parse(fields.metadata), { openclaw: { requires: { bins } } });
  } else assert.equal(fields.license, "Apache-2.0");
  return text.replace(/^---\n[\s\S]*?\n---\n/, "");
}

describe("format-specific carried skills", () => {
  let root, dist;
  before(async () => {
    root = mkdtempSync(join(tmpdir(), "syncky-skill-"));
    const { buildAgent } = await import("../../build.mjs");
    dist = dirname((await buildAgent({ outdir: join(root, "output") })).bundlePath);
  });
  after(() => { if (root) rmSync(root, { recursive: true, force: true }); });

  it("embeds the Home skill served by the offline source CLI", async t => {
    const tmp = tempHome();
    t.after(tmp.cleanup);
    const args = ["--home", tmp.home, "skill", "home"];
    const plain = await runCli(args);
    assert.equal(plain.code, 0);
    const json = await runCli([...args, "--json"]);
    assert.equal(json.code, 0);
    assert.deepEqual(JSON.parse(json.stdout), { skill: plain.stdout });
    checkedHeader(plain.stdout, true, ["node"], "syncky-home");

    const { modules } = await import(pathToFileURL(join(dist, "syncky-agent.mjs")));
    assert.equal(modules["embedded-skill.js"].homeSkill, plain.stdout);

    const examples = fences(plain.stdout, "json").map(({ body }) => JSON.parse(body))
      .filter(example => example.id?.startsWith("sample-"));
    const expected = loadVectors("card-format").cases
      .filter(example => example.name.startsWith("skill_") && example.outcome === "accepted")
      .map(example => example.card);
    assert.deepEqual(examples, expected);
  });

  it("the same thin binary validates notifications after a signed schema update", async t => {
    const file = 'inner-commands.schema.json';
    const bootstrap = readFileSync(join(SKILL_DIR, 'bootstrap.json'));
    const updated = JSON.parse(Buffer.from(JSON.parse(bootstrap).payload, 'base64'));
    const old = structuredClone(updated);
    old.skill_version--;
    const oldSchema = JSON.parse(old.schemas[file]);
    oldSchema.title += '. Unknown fields are allowed';
    oldSchema.$defs.commands.properties.commands.items.oneOf = [
      { $ref: '#/$defs/command_write' }, { $ref: '#/$defs/command_delete' },
    ];
    delete oldSchema.$defs.command_action_notification;
    delete oldSchema.$defs.command_action_reminder;
    delete oldSchema.$defs.command_action_calendar_event;
    old.schemas[file] = JSON.stringify(oldSchema);
    const pair = generateKeyPairSync('ed25519');
    const pin = Buffer.from(pair.publicKey.export({ format: 'jwk' }).x, 'base64url').toString('base64');
    const payload = Buffer.from(JSON.stringify(updated));
    const feed = JSON.stringify({ payload: payload.toString('base64'), signature: sign(null, payload, pair.privateKey).toString('base64') });
    const oldEnvelope = Buffer.from(JSON.stringify({ payload: Buffer.from(JSON.stringify(old)).toString('base64') })).toString('base64');
    const binary = readFileSync(join(dist, 'syncky-agent.mjs'), 'utf8');
    const encoded = bootstrap.toString('base64');
    assert.equal(binary.split(encoded).length, 2);
    assert.equal(binary.split('SKILL_PUBLIC_KEY = ""').length, 2);
    const path = join(root, 'old-schema-agent.mjs');
    writeFileSync(path, binary.replace(encoded, oldEnvelope).replace('SKILL_PUBLIC_KEY = ""', 'SKILL_PUBLIC_KEY = ' + JSON.stringify(pin)));
    const { modules } = await import(pathToFileURL(path));
    const { home } = setup(t);
    saveSecrets(home, { private_key: keys.agent.sk, public_key: keys.agent.pk,
      token: 'sk_' + identity.hub_id + '_' + 'T'.repeat(40), webhook_secret: 'whsec_' + 'W'.repeat(43) });
    saveConfig(home, { relay_url: 'https://syncky.app', name: 'Test' });
    const url = 'https://syncky.app/agent-skill.json';
    let posts = 0;
    const runtime = modules['runtime.js'].createRuntime({ home, now, env: { SYNCKY_SKILL_UPDATES: 'on' }, fetch: async (target, options) => {
      if (String(target) === url) return new Response(feed);
      assert.equal(options.method, 'POST');
      return new Response(JSON.stringify({ seq: ++posts }), { status: 201 });
    } });
    const request = { type: 'commands', inner: notificationExample(), validate: true };
    assert.equal(runtime.updater.read().document.skill_version, old.skill_version);
    await assert.rejects(runtime.send(request), { code: 'schema_invalid' });
    assert.equal(posts, 0);
    const delivered = await runtime.send({ ...request, validate: false });
    assert.equal(delivered.state, 'sent');
    assert.equal(delivered.confirm_number?.length, 4);
    runtime.updater.observeHeartbeat({ skill_update: { skill_version: updated.skill_version, url } });
    assert.equal((await runtime.updater.tick()).state, 'applied');
    assert.equal(runtime.updater.read().document.schemas[file], updated.schemas[file]);
    assert.equal((await runtime.send(request)).state, 'sent');
    const malformed = structuredClone(request);
    malformed.inner.commands[0].body = null;
    await assert.rejects(runtime.send(malformed), { code: 'schema_invalid' });
    assert.equal(posts, 2);
  });

  it("packs only the npm-only light skill checked by the shared feature and consent tests", () => {
    assert.deepEqual(readdirSync(LIGHT_SKILL_DIR), ["SKILL.md"]);
    const archive = join(dist, "syncky-agent-clawhub-light.tar.gz");
    const listing = spawnSync("/usr/bin/tar", ["-tzf", archive], { encoding: "utf8" });
    assert.equal(listing.status, 0, "light archive listing failed");
    assert.deepEqual(listing.stdout.trim().split("\n"), ["clawhub-light/", "clawhub-light/syncky/", "clawhub-light/syncky/SKILL.md"]);
    const extracted = spawnSync("/usr/bin/tar", ["-xOzf", archive, "clawhub-light/syncky/SKILL.md"], { encoding: "utf8" });
    assert.equal(extracted.status, 0, "light skill extraction failed");
    assert.equal(extracted.stdout, LIGHT_SKILL);
  });

  it("shares byte-identical bodies while preserving the source OpenClaw and portable header policies", () => {
    const sourceBody = checkedHeader(SKILL, true);
    for (const [path, openclaw] of [["claude-code/plugins/syncky/skills/syncky", false], ["codex/plugins/syncky/skills/syncky", false], ["clawhub/syncky", true], ["agent-skills/skills/syncky", false]]) {
      const skill = readFileSync(join(dist, path, "SKILL.md"), "utf8");
      assert.equal(checkedHeader(skill, openclaw), sourceBody);
      const commands = [...skill.matchAll(/`syncky-agent ([a-z]+)/g)].map((m) => m[1]);
      assert.ok(commands.every((c) => commandNames().includes(c)), "packaged skill contains an invalid command");
    }
    for (const path of ["claude-code/plugins/syncky/.claude-plugin/plugin.json", "codex/plugins/syncky/.codex-plugin/plugin.json"]) {
    }
  });

  it("rejects homepage, nested OpenClaw metadata and non-string fields in portable headers", () => {
    const portable = "---\nname: syncky\ndescription: Read Apple Health data and write entries requested by the owner.\nlicense: Apache-2.0\n---\nbody\n";
    checkedHeader(portable, false);
    for (const field of ["homepage: https://syncky.app/agents", 'metadata: {"openclaw":{"requires":{"bins":["node"]}}}']) assert.throws(() => checkedHeader(portable.replace("\nlicense:", `\n${field}\nlicense:`), false));
    for (const value of ["true", "123", "[]", "{}", "null"]) assert.throws(() => checkedHeader(portable.replace("name: syncky", `name: ${value}`), false));
  });
});
