import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createThinInbound } from "../../src/thin-inbound.js";
import { cipherEntries, readHomeState } from "../../src/home-state.js";
import { createNpmInstaller, createSelfUpdater, verifiedProvenance, standardInstall, UPDATE_SOURCE, updateAttestationsUrl, UPDATE_TAGS_URL } from "../../src/self-update.js";
import { openEnvelope } from "../support/envelope.js";
import { b64uDecode } from "../../src/encoding.js";
import { delivery, identity, keys, now, self, setup } from "../support/thin-transport.js";
import { fixture } from "../support/thin-home.js";

const REF = "0123456789abcdef0123456789abcdef";
const INTEGRITY = `sha512-${Buffer.alloc(64, 7).toString("base64")}`;

function attestations({ repository = UPDATE_SOURCE.repository, workflow = UPDATE_SOURCE.workflow, digest = Buffer.alloc(64, 7).toString("hex"), version = "9.0.0",
  signer = `${UPDATE_SOURCE.repository}/${UPDATE_SOURCE.workflow}@refs/tags/v9.0.0`, signed = true } = {}) {
  const statement = { predicateType: "https://slsa.dev/provenance/v1", subject: [{ name: `pkg:npm/%40syncky/agent@${version}`, digest: { sha512: digest } }],
    predicate: { buildDefinition: { externalParameters: { workflow: { repository, path: workflow, ref: "refs/tags/v9.0.0" } } } } };
  return { attestations: [{ predicateType: "https://slsa.dev/provenance/v1", bundle: { signer, signed, dsseEnvelope: { payload: Buffer.from(JSON.stringify(statement)).toString("base64") } } }] };
}

const checker = { verify: async (bundle, options) => { assert.equal(options.certificateIssuer, UPDATE_SOURCE.issuer); if (!bundle.signed) throw new Error("bad signature"); },
  signer: bundle => bundle.signer };

async function requested(t, options = {}) {
  const f = setup(t), relay = {};
  const inbound = createThinInbound({ home: f.home, transport: f.transport, self, relay, now });
  await inbound.receive(await delivery(f.transport, 1, { v: 1, type: "agent_update", request_ref: REF }, { kind: "control" }), {});
  const calls = [], installed = [];
  const installer = { latest: async () => options.latest ?? "9.0.0",
    verify: async (prefix, version) => { calls.push(`verify ${version}`); return options.verify ?? { status: "verified", stage: "/prefix/.update-1" }; },
    install: async (prefix, stage) => { calls.push(`install ${stage}`); return options.install ?? true; } };
  const updater = createSelfUpdater({ home: f.home, config: { self_update: "switch" in options ? options.switch : "on" }, transport: f.transport, self, now, version: "1.0.0",
    installer, locate: () => options.prefix === undefined ? "/prefix" : options.prefix, onInstalled: version => installed.push(version) });
  const replies = async () => Promise.all(cipherEntries(f.home, "outbox").filter(e => e.type === "agent_update_reply").map(async entry => {
    const plaintext = await openEnvelope({ envelope: JSON.parse(entry.body), hubId: identity.hub_id,
      self: { memberId: keys.dev1.member_id, privateKey: b64uDecode(keys.dev1.sk) }, senderKeyOf: () => b64uDecode(keys.agent.pk) });
    return JSON.parse(Buffer.from(plaintext).toString("utf8"));
  }));
  return { ...f, updater, calls, installed, replies };
}

test("the owner's update command installs a verified newer release, answers started and asks for a restart", async t => {
  const f = await requested(t);
  assert.equal(readHomeState(f.home).members[keys.dev1.member_id].update_request.state, "requested");
  await f.updater.tick();
  assert.deepEqual(f.calls, ["verify 9.0.0", "install /prefix/.update-1"]);
  assert.deepEqual(f.installed, ["9.0.0"]);
  assert.deepEqual(await f.replies(), [{ v: 1, type: "agent_update_reply", request_ref: REF, status: "started" }]);
  await f.updater.tick();
  assert.deepEqual(f.installed, ["9.0.0"], "one command must not install twice");
});

test("a release that fails verification is not installed and the phone hears failed", async t => {
  const f = await requested(t, { verify: { status: "failed" } });
  await f.updater.tick();
  assert.deepEqual(f.calls, ["verify 9.0.0"]);
  assert.deepEqual(f.installed, []);
  assert.deepEqual((await f.replies()).map(r => r.status), ["failed"]);
});

test("an install that did not land the verified bytes reports failed after started and does not restart", async t => {
  const f = await requested(t, { install: false });
  await f.updater.tick();
  assert.deepEqual(f.installed, []);
  assert.deepEqual((await f.replies()).map(r => r.status).sort(), ["failed", "started"]);
});

for (const [name, options, status] of [
  ["a pinned or carried install", { prefix: null }, "manual"],
  ["an operator who switched self-update off", { switch: "off" }, "manual"],
  ["a home set up before the switch existed", { switch: undefined }, "manual"],
  ["an agent that already runs the latest release", { latest: "1.0.0" }, "current"],
]) test(`${name} answers ${status} and installs nothing`, async t => {
  const f = await requested(t, options);
  await f.updater.tick();
  assert.deepEqual(f.calls, []);
  assert.deepEqual((await f.replies()).map(r => r.status), [status]);
});

test("provenance counts only when its verified signer is our release workflow and it names the exact installed bytes", async () => {
  const ok = proof => verifiedProvenance(checker, proof, "9.0.0", INTEGRITY);
  assert.equal(await ok(attestations()), true);
  assert.equal(await ok(attestations({ signed: false })), false, "an unverified statement that claims our repository must not count");
  assert.equal(await ok(attestations({ signer: "https://github.com/someone/else/.github/workflows/release.yml@refs/tags/v9.0.0" })), false,
    "another repository's workflow can sign a statement that names ours");
  assert.equal(await ok(attestations({ signer: `${UPDATE_SOURCE.repository}/${UPDATE_SOURCE.workflow}@refs/heads/feature` })), false,
    "our workflow run from another branch is not a release");
  assert.equal(await ok(attestations({ repository: "https://github.com/someone/else" })), false);
  assert.equal(await ok(attestations({ workflow: ".github/workflows/other.yml" })), false);
  assert.equal(await ok(attestations({ digest: "00".repeat(64) })), false);
  assert.equal(await ok(attestations({ version: "9.0.1" })), false);
  assert.equal(await ok({ attestations: [] }), false);
  assert.equal(await ok(null), false);
});

test("the npm installer keeps only a fully checked tree and then makes that tree the installation", async t => {
  const prefix = fixture(t);
  const tree = (dir, version) => {
    fs.mkdirSync(join(dir, "node_modules"), { recursive: true });
    fs.writeFileSync(join(dir, "node_modules", "marker"), version);
    fs.writeFileSync(join(dir, "package.json"), JSON.stringify({ dependencies: { "@syncky/agent": version } }));
    fs.writeFileSync(join(dir, "package-lock.json"), JSON.stringify({ packages: { "node_modules/@syncky/agent": { version, integrity: INTEGRITY } } }));
  };
  tree(prefix, "1.0.0");
  const run = async ({ audit = { invalid: [], missing: [] }, proof = attestations(), verifier = async () => checker } = {}) => {
    const npm = async (args, { cwd } = {}) => {
      if (args[0] === "install") { assert.ok(args.includes("--ignore-scripts")); tree(args[args.indexOf("--prefix") + 1], "9.0.0"); return { ok: true, stdout: "" }; }
      assert.deepEqual(args, ["audit", "signatures", "--json"]); assert.ok(cwd.startsWith(prefix));
      return { ok: true, stdout: JSON.stringify(audit) };
    };
    const fetch = async url => url === UPDATE_TAGS_URL ? Response.json({ latest: "9.0.0" })
      : url === updateAttestationsUrl("9.0.0") && proof ? Response.json(proof) : new Response("", { status: 404 });
    const installer = createNpmInstaller({ env: {}, fetch, npm, verifier });
    assert.equal(await installer.latest(), "9.0.0");
    return { installer, result: await installer.verify(prefix, "9.0.0") };
  };
  const leftovers = () => fs.readdirSync(prefix).filter(name => name.startsWith("."));
  for (const [options, status] of [[{ proof: null }, "failed"], [{ proof: attestations({ signed: false }) }, "failed"], [{ verifier: async () => null }, "manual"],
    [{ audit: { invalid: [{ name: "@syncky/agent" }], missing: [] } }, "failed"], [{ audit: { invalid: [], missing: [{ name: "@syncky/agent" }] } }, "failed"]]) {
    assert.deepEqual((await run(options)).result, { status });
    assert.deepEqual(leftovers(), [], "a refused release must leave nothing behind");
    assert.equal(fs.readFileSync(join(prefix, "node_modules", "marker"), "utf8"), "1.0.0");
  }
  const other = join(prefix, ".update-other"), abandoned = join(prefix, ".update-abandoned");
  fs.mkdirSync(other); fs.mkdirSync(abandoned);
  fs.utimesSync(abandoned, new Date(Date.now() - 7_200_000), new Date(Date.now() - 7_200_000));
  const { installer, result } = await run();
  assert.equal(result.status, "verified");
  assert.equal(fs.existsSync(other), true, "a second home updating the same installation must keep the tree it is checking");
  assert.equal(fs.existsSync(abandoned), false);
  fs.rmSync(other, { recursive: true });
  assert.equal(installer.install(prefix, result.stage), true);
  assert.equal(fs.readFileSync(join(prefix, "node_modules", "marker"), "utf8"), "9.0.0");
  assert.equal(JSON.parse(fs.readFileSync(join(prefix, "package-lock.json"), "utf8")).packages["node_modules/@syncky/agent"].version, "9.0.0");
  assert.deepEqual(leftovers(), []);

  const again = await run();
  fs.rmSync(join(again.result.stage, "package-lock.json"));
  fs.writeFileSync(join(again.result.stage, "node_modules", "marker"), "half");
  assert.equal(again.installer.install(prefix, again.result.stage), false);
  assert.equal(fs.readFileSync(join(prefix, "node_modules", "marker"), "utf8"), "9.0.0", "a failed switch must put the running tree back");
  assert.deepEqual(leftovers(), []);
});

test("only the standard prefix install with no pinned runner may update itself", t => {
  const home = fixture(t), dist = join(home, ".local/share/syncky-agent/node_modules/@syncky/agent/dist");
  fs.mkdirSync(dist, { recursive: true });
  const script = join(dist, "syncky-agent.mjs"); fs.writeFileSync(script, "");
  const elsewhere = join(home, "syncky-agent.mjs"); fs.writeFileSync(elsewhere, "");
  assert.equal(standardInstall({ env: { HOME: home }, script }), join(home, ".local/share/syncky-agent"));
  assert.equal(standardInstall({ env: { HOME: home, SYNCKY_RUNNER: "/opt/syncky" }, script }), null);
  assert.equal(standardInstall({ env: { HOME: home }, script: elsewhere }), null);
});
