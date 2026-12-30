import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import jsQR from "jsqr";

import { sealEnvelope as sealMarkedEnvelope } from '../../../agent/test/support/envelope.js';
import { b64uDecode } from '../../../agent/src/encoding.js';
import { PAIRING_REPLY_MS } from "../../../agent/src/pairing-access.js";
import { diagnosticsFixture } from "../../../agent/test/support/diagnostics.js";
import { tempDir, tempHome } from "../../../agent/test/support/helpers.js";
import { textModules } from "../../../agent/test/support/qr-decode.js";
import { b64u, buildPairUri, generateKeys, handleMessage, loadState, lockOwner, openEnvelope, pair, parsePairUri, publicPairCode, saveState, sealEnvelope, unb64u, updateState, uuidv7 } from "../agent.mjs";

const AGENT = fileURLToPath(new URL("../agent.mjs", import.meta.url));
const HUB = "hub_AAAAAAAAAAAAAAAAAAAAAA";
const TOKEN = `sk_${HUB}_${"T".repeat(40)}`;
const INVITE = "invite-secret-value";
const PAIRING_ID = "p_BBBBBBBBBBBBBBBBBBBBBB";
const STEPS = 81234;
const HEART = 61.75;

async function startRelay(t, handler) {
  const requests = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const request = { method: req.method, url: req.url, headers: req.headers, body, at: Date.now() };
    requests.push(request);
    const reply = (await handler(request, requests)) ?? { status: 404, json: { error: "not_found", message: "no route" } };
    res.writeHead(reply.status, { ...(reply.json === undefined ? {} : { "content-type": "application/json" }), ...reply.headers });
    res.end(reply.json === undefined ? "" : JSON.stringify(reply.json));
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => new Promise((done) => server.close(done)));
  return { url: `http://127.0.0.1:${server.address().port}`, requests };
}

function withHome(t) {
  const h = tempHome();
  t.after(h.cleanup);
  return h;
}

function mockHome(t) {
  const { dir, cleanup } = tempDir();
  t.after(cleanup);
  return { home: join(dir, "home") };
}

const secretsSeen = [];

function run(args, { home, input = "", env = {} }) {
  return new Promise((resolve, reject) => {
    const base = { ...process.env };
    delete base.SYNCKY_INVITE;
    const child = spawn(process.execPath, [AGENT, ...args], { env: { ...base, SYNCKY_HOME: home, ...env } });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
    child.stdin.end(input);
  }).then((r) => {
    const state = existsSync(join(home, "state.json")) ? loadState(home) : null;
    for (const secret of [TOKEN, INVITE, state?.sk, ...secretsSeen].filter(Boolean)) {
      assert.ok(!(r.stdout + r.stderr).includes(secret), "output leaks a secret");
    }
    for (const value of [String(STEPS), String(HEART)]) assert.ok(!(r.stdout + r.stderr).includes(value), "output leaks a health value");
    return r;
  });
}

function runWithReplies(args, home, replies) {
  const stub = `const replies = ${JSON.stringify(replies)};
    globalThis.fetch = async url => {
      const reply = replies[new URL(url).pathname] ?? { status: 404, json: {} };
      return Response.json(reply.json, { status: reply.status });
    };`;
  const module = `data:text/javascript;base64,${Buffer.from(stub).toString("base64")}`;
  return run(args, { home, env: { NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --import=${module}` } });
}

const json = (status, body, headers) => ({ status, json: body, headers });
const created = (status, expires_at) => json(200, { pairing_id: PAIRING_ID, status, expires_at });

async function seeded(t, relayUrl, { deviceState = "confirmed", commands = {}, fixture = withHome } = {}) {
  const h = fixture(t);
  const agent = await generateKeys();
  const device = await generateKeys();
  secretsSeen.push(device.sk);
  const members = { m_dev_1: { name: "Test iPhone", pk: device.pk, state: deviceState } };
  saveState(h.home, { relay: relayUrl, name: "agent", hub_id: HUB, member_id: "m_agent_1", token: TOKEN, ...agent, webhook_url: null, last_seq: 0, members, commands });
  return { home: h.home, agent, device };
}

async function syncFrom(device, agent, seq, inner, from = "m_dev_1") {
  const plaintext = JSON.stringify({ v: 1, type: "sync", device: from, samples: [], deleted: [], acks: [], more: false, ...inner });
  const envelope = await sealEnvelope({ hubId: HUB, from, sk: device.sk, recipients: [{ member_id: "m_agent_1", pk: agent.pk }], plaintext });
  return { ...envelope, seq };
}

async function controlFrom(device, agent, seq, inner, from = "m_dev_1") {
  const envelope = await sealEnvelope({ hubId: HUB, from, sk: device.sk, recipients: [{ member_id: "m_agent_1", pk: agent.pk }], plaintext: JSON.stringify(inner), kind: "control" });
  return { ...envelope, seq };
}

const system = (seq, event, body) => ({ v: 1, kind: "system", msg_id: uuidv7(), from: "relay", created_at: "2026-10-13T08:00:00Z", event, body, seq });
const sample = (type, value, unit) => ({ uuid: uuidv7().toUpperCase(), type, value, unit, start: "2026-10-13T07:00:00Z", end: "2026-10-13T07:15:00Z", source: { app: "com.apple.health", device: null } });
const page = (messages, has_more = false) => json(200, { messages, next_after: messages.at(-1)?.seq ?? 0, has_more });
const ackRequests = (requests) => requests.filter((r) => r.url === "/v1/acks").map((r) => JSON.parse(r.body).up_to_seq);

function assertQr(stdout, uri, { rows, columns }) {
  const lines = stdout.split("\n");
  const uriRow = lines.indexOf(uri);
  assert.ok(uriRow > 0, "the QR block immediately precedes the link");
  assert.equal(lines[0], '```text');
  assert.equal(lines[uriRow - 1], '```');
  const block = lines.slice(1, uriRow - 1);
  assert.equal(block.length, rows);
  for (const row of block) {
    assert.match(row, /^[█▄▀ ]+$/);
    assert.equal(row.length, columns);
  }
  const matrix = textModules(block, { keepMargin: true });
  const scale = 8, width = columns * scale, height = matrix.length * scale;
  const rgba = new Uint8ClampedArray(width * height * 4).fill(255);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (!matrix[Math.floor(y / scale)][Math.floor(x / scale)]) continue;
      const offset = (y * width + x) * 4;
      rgba.fill(0, offset, offset + 3);
    }
  }
  assert.equal(jsQR(rgba, width, height, { inversionAttempts: "dontInvert" })?.data, uri);
}

describe("init (E1)", () => {
  it("registers with the invite header, no webhook_url, and saves the state with mode 600", async (t) => {
    const relay = await startRelay(t, (r) =>
      r.url === "/v1/agents/register" ? json(201, { hub_id: HUB, member_id: "m_agent_1", token: TOKEN, webhook_secret: `whsec_${"W".repeat(43)}` }) : null,
    );
    const h = withHome(t);
    const r = await run(["init", "--relay", `${relay.url}/ignored/path`, "--invite", INVITE, "--name", "Kitchen agent"], { home: h.home });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(relay.requests.length, 1);
    const [req] = relay.requests;
    assert.equal(req.method, "POST");
    assert.equal(req.headers["x-syncky-invite"], INVITE);
    assert.equal(req.headers["content-type"], "application/json; charset=utf-8");
    assert.equal(req.headers.authorization, undefined);
    const body = JSON.parse(req.body);
    assert.deepEqual(Object.keys(body).sort(), ["name", "public_key"]);
    assert.equal(body.name, "Kitchen agent");
    const state = loadState(h.home);
    assert.equal(body.public_key, state.pk);
    assert.deepEqual(
      { relay: state.relay, hub_id: state.hub_id, member_id: state.member_id, token: state.token, last_seq: state.last_seq, webhook_url: state.webhook_url },
      { relay: relay.url, hub_id: HUB, member_id: "m_agent_1", token: TOKEN, last_seq: 0, webhook_url: null },
    );
    assert.equal(statSync(join(h.home, "state.json")).mode & 0o777, 0o600);
    assert.match(r.stdout, /Registered m_agent_1 in hub_A+/);
  });

  it("registers without an invite header when --invite is not given", async (t) => {
    const relay = await startRelay(t, () => json(201, { hub_id: HUB, member_id: "m_agent_1", token: TOKEN, webhook_secret: "x" }));
    const h = withHome(t);
    const r = await run(["init", "--relay", relay.url], { home: h.home });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(relay.requests[0].headers["x-syncky-invite"], undefined);
  });

  it("takes the invite from SYNCKY_INVITE when --invite is not given, and --invite wins over it", async (t) => {
    const relay = await startRelay(t, () => json(201, { hub_id: HUB, member_id: "m_agent_1", token: TOKEN, webhook_secret: "x" }));
    const fromEnv = withHome(t);
    assert.equal((await run(["init", "--relay", relay.url], { home: fromEnv.home, env: { SYNCKY_INVITE: INVITE } })).status, 0);
    assert.equal(relay.requests[0].headers["x-syncky-invite"], INVITE);
    const fromFlag = withHome(t);
    assert.equal((await run(["init", "--relay", relay.url, "--invite", "flag-invite"], { home: fromFlag.home, env: { SYNCKY_INVITE: INVITE } })).status, 0);
    assert.equal(relay.requests[1].headers["x-syncky-invite"], "flag-invite");
  });

  it("uses a default name", async (t) => {
    const relay = await startRelay(t, () => json(201, { hub_id: HUB, member_id: "m_agent_1", token: TOKEN, webhook_secret: "x" }));
    const h = withHome(t);
    assert.equal((await run(["init", "--relay", relay.url, "--invite", INVITE], { home: h.home })).status, 0);
    assert.equal(JSON.parse(relay.requests[0].body).name, "Syncky minimal agent");
  });

  it("refused registration exits 1, gives neutral guidance and saves nothing", async (t) => {
    const relay = await startRelay(t, () => json(403, { error: "invalid_invite", message: "invite is missing or wrong" }));
    const h = withHome(t);
    const r = await run(["init", "--relay", relay.url, "--invite", INVITE], { home: h.home });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /^error: The relay refused registration\. Tell the owner and stop; do not retry\./);
    assert.doesNotMatch(r.stderr, /\binvites?\b/i);
    assert.equal(relay.requests.length, 1, "4xx is not retried");
    assert.equal(existsSync(h.home), false);
  });

  it("a malformed registration exits 1 and saves nothing", async (t) => {
    const relay = await startRelay(t, () => json(201, { hub_id: HUB, member_id: "m_agent_1", token: "sk_other" }));
    const h = withHome(t);
    const r = await run(["init", "--relay", relay.url, "--invite", INVITE], { home: h.home });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /malformed registration/);
    assert.equal(existsSync(h.home), false);
  });

  it("refuses a registration token that cannot be used as a bearer header", async t => {
    const token = `${TOKEN}\ninvalid`;
    const { home } = mockHome(t);
    const result = await runWithReplies(["init", "--relay", "https://relay.example"], home,
      { "/v1/agents/register": json(201, { hub_id: HUB, member_id: "m_agent_1", token }) });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.ok(!result.stderr.includes(token));
    assert.equal(loadState(home), null);
  });

  it("refuses to overwrite an existing registration", async (t) => {
    const relay = await startRelay(t, () => null);
    const s = await seeded(t, relay.url);
    const file = join(s.home, "state.json");
    const before = readFileSync(file);
    const r = await run(["init", "--relay", relay.url, "--invite", INVITE], { home: s.home });
    assert.equal(r.status, 2);
    assert.match(r.stderr, /already initialized.*reuse it/);
    assert.equal(relay.requests.length, 0);
    assert.deepEqual(readFileSync(file), before);
  });

  it("an unreachable relay exits 1", async (t) => {
    const h = withHome(t);
    const r = await run(["init", "--relay", "http://127.0.0.1:9", "--invite", INVITE], { home: h.home });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /relay unreachable/);
  });
});

describe("pair (E2, E3, E9, the pair_pick check)", () => {
  const miss = (answer) => answer === "000" ? "001" : "000";
  async function pairingRelay(t, device, { statuses = ["completed"], revoke = 204, choose = answer => answer, messages, onPairing, publicJoin = true, expiresAt = new Date(Date.now() + 600_000).toISOString() } = {}) {
    let polls = 0, delivery;
    const ctx = { home: null, agent: null, choose, post: 201, revoke };
    const relay = await startRelay(t, async (r) => {
      if (r.method === "POST" && r.url === "/v1/pairings") return json(201, { pairing_id: PAIRING_ID, public_join: publicJoin, expires_at: expiresAt, hub_id: HUB });
      if (r.method === "GET" && r.url === `/v1/pairings/${PAIRING_ID}`) {
        const status = statuses[Math.min(polls++, statuses.length - 1)];
        onPairing?.(ctx, status);
        if (status !== "completed") return created(status, expiresAt);
        return json(200, { ...created("completed", expiresAt).json, completed_at: "2026-10-13T08:01:00Z", member_id: "m_dev_1", device_name: "Test\u0007 iPhone\u202e\u2066", public_key: device.pk });
      }
      if (r.method === "GET" && r.url.startsWith("/v1/messages?")) {
        const after = Number(new URLSearchParams(r.url.split("?")[1]).get("after") ?? loadState(ctx.home)?.acked_seq ?? 0);
        if (messages) return messages(after);
        if (!delivery && ctx.choose) {
          const member = loadState(ctx.home).members.m_dev_1;
          if (member?.state !== "joined" || member.answer === undefined) return page([]);
          ctx.answer = member.answer;
          delivery = await controlFrom(device, ctx.agent, after + 1, { v: 1, type: "pair_pick", choice: ctx.choose(member.answer) });
        }
        return delivery?.seq > after ? page([delivery]) : json(200, { messages: [], next_after: after, has_more: false });
      }
      if (r.method === "POST" && r.url === "/v1/messages") {
        return ctx.post === 201 ? json(201, { seq: 99, msg_id: JSON.parse(r.body).msg_id }) : json(ctx.post, { error: "invalid_envelope", message: "no" });
      }
      if (r.method === "POST" && r.url === "/v1/acks") return json(200, { acked: 1, cursor: JSON.parse(r.body).up_to_seq });
      if (r.method === "GET" && r.url === "/v1/members") return json(200, { members: [] });
      if (r.method === "DELETE" && /^\/v1\/members\/m_dev_[12]$/.test(r.url)) return ctx.revoke === 204 ? { status: 204 } : json(ctx.revoke, { error: ctx.revoke === 404 ? "not_found" : "forbidden", message: "no" });
      return null;
    });
    return { ...relay, ctx };
  }

  async function agentFor(t, relay, options) {
    const s = await seeded(t, relay.url, options);
    if (!options) {
      const state = loadState(s.home);
      state.members = {};
      saveState(s.home, state);
    }
    Object.assign(relay.ctx, { home: s.home, agent: s.agent });
    return s;
  }

  const uriOf = (stdout) => {
    const uri = stdout.match(/^https:\/\/syncky\.app\/pair#v=3&\S+$/m)?.[0];
    assert.ok(uri, "missing HTTPS pairing URI");
    return uri;
  };
  const posts = (relay) => relay.requests.filter((q) => q.method === "POST" && q.url === "/v1/messages").map((q) => JSON.parse(q.body));

  async function printPairing(t, relay, linkStatus) {
    const { home } = await seeded(t, relay);
    const state = loadState(home);
    const expires_at = new Date(Date.now() + 600_000).toISOString();
    const request = t.mock.method(globalThis, "fetch", async (url) => {
      switch (new URL(url).pathname) {
        case "/v1/pairings": return Response.json({ pairing_id: PAIRING_ID, public_join: true, expires_at, hub_id: HUB }, { status: 201 });
        case "/v1/pair-links": return Response.json(linkStatus === 201 ? { expires_at } : { error: "not_found" }, { status: linkStatus });
        case `/v1/pairings/${PAIRING_ID}`: return Response.json({ status: "expired" });
        default: throw new Error("unexpected relay request");
      }
    });
    const print = t.mock.method(console, "log", () => {});
    await assert.rejects(pair(home, state, {}), { code: "pairing_expired" });
    const requests = request.mock.calls.map(call => call.arguments);
    assert.deepEqual(requests.map(([url, init]) => [init.method, url]), [
      ["POST", `${relay}/v1/pairings`], ["POST", `${relay}/v1/pair-links`], ["GET", `${relay}/v1/pairings/${PAIRING_ID}`],
    ]);
    const options = requests[1][1];
    assert.equal(options.headers.Authorization, `Bearer ${TOKEN}`);
    assert.equal(options.redirect, "error");
    const record = JSON.parse(options.body);
    assert.deepEqual(Object.keys(record).sort(), ["agent_name", "fingerprint", "pairing_id", "salt"]);
    assert.equal(record.agent_name, state.name);
    assert.equal(record.pairing_id, PAIRING_ID);
    unb64u(record.salt, 16);
    return { stdout: print.mock.calls.map(call => call.arguments[0]).join("\n"), state, fingerprint: record.fingerprint };
  }

  it("refuses malformed expiry dates before showing or saving the pairing", async t => {
    const { home } = await seeded(t, "https://relay.example", { fixture: mockHome });
    const state = loadState(home);
    const valid = new Date(Date.UTC(2030, 1, 28, 12));
    const inputs = [`${valid.toUTCString()} (untrusted\ncomment)`, valid.toUTCString(), valid.toISOString().replace("-28T", "-31T")];
    let expires_at;
    const request = t.mock.method(globalThis, "fetch", async () => Response.json({ pairing_id: PAIRING_ID, hub_id: HUB, public_join: true, expires_at, status: "expired" }));
    const print = t.mock.method(console, "log", () => {});
    for (expires_at of inputs) {
      await assert.rejects(pair(home, state, {}), { code: "invalid_response" });
      assert.equal(print.mock.callCount(), 0);
      assert.deepEqual(loadState(home), state);
    }
    assert.equal(request.mock.callCount(), inputs.length);
  });

  it("normalizes valid whole-second and fractional expiry times and confirms the phone", async t => {
    for (const fraction of [null, 0, 123]) {
      await t.test(fraction === null ? "whole second" : `fraction ${fraction}`, async t => {
        const { home, agent, device } = await seeded(t, "https://relay.example", { fixture: mockHome });
        saveState(home, { ...loadState(home), members: {} });
        const expiry = new Date(Date.now() + 600_000);
        expiry.setUTCMilliseconds(fraction ?? 0);
        const normalized = expiry.toISOString().replace(".000Z", "Z");
        const expires_at = fraction === null ? normalized : expiry.toISOString().replace("Z", fraction === 0 ? "000Z" : "400Z");
        let picked;
        t.mock.method(globalThis, "fetch", async (url, init) => {
          switch (new URL(url).pathname) {
            case "/v1/pairings": return Response.json({ pairing_id: PAIRING_ID, hub_id: HUB, public_join: true, expires_at }, { status: 201 });
            case `/v1/pairings/${PAIRING_ID}`: return Response.json({ status: "completed", member_id: "m_dev_1", public_key: device.pk });
            case "/v1/messages": {
              if (init.method === "POST") return Response.json({ seq: 2 }, { status: 201 });
              const member = loadState(home).members.m_dev_1;
              picked = member.pick_until;
              const msg = await controlFrom(device, agent, 1, { v: 1, type: "pair_pick", choice: member.answer });
              return Response.json({ messages: [msg], next_after: 1, has_more: false });
            }
            case "/v1/acks": return Response.json({});
            default: assert.fail("unexpected relay request");
          }
        });
        const print = t.mock.method(console, "log", () => {});
        await pair(home, loadState(home), {});
        assert.ok(print.mock.calls.some(call => call.arguments[0].split("\n").some(line => line.endsWith(normalized))));
        if (fraction !== null) assert.ok(!print.mock.calls.some(call => call.arguments[0].includes(expires_at)));
        assert.equal(picked, expiry.getTime() + PAIRING_REPLY_MS);
        assert.equal(loadState(home).members.m_dev_1.state, "confirmed");
      });
    }
  });

  it("caps the displayed expiry and saved pick window when a relay returns a years-long pairing", async t => {
    const dayMs = 24 * 60 * 60 * 1000;
    for (const [label, offset] of [["years ahead", 5 * 365 * dayMs], ["at the limit", 0], ["inside the limit", -600_000]]) {
      await t.test(label, async t => {
        const { home, agent, device } = await seeded(t, "https://relay.example", { fixture: mockHome });
        saveState(home, { ...loadState(home), members: {} });
        let at = Date.UTC(2026, 11, 25, 12);
        const answerAt = at + 1123;
        const expires_at = new Date(answerAt + dayMs + offset).toISOString();
        const expected = new Date(offset > 0 ? Math.floor((answerAt + dayMs) / 1000) * 1000 : Date.parse(expires_at));
        t.mock.method(Date, "now", () => at);
        t.mock.method(globalThis, "fetch", async (url, init) => {
          switch (new URL(url).pathname) {
            case "/v1/pairings":
              at = answerAt;
              return Response.json({ pairing_id: PAIRING_ID, hub_id: HUB, public_join: true, expires_at }, { status: 201 });
            case `/v1/pairings/${PAIRING_ID}`: return Response.json({ status: "completed", member_id: "m_dev_1", public_key: device.pk, expires_at });
            case "/v1/messages": {
              if (init.method === "POST") return Response.json({ seq: 2 }, { status: 201 });
              const member = loadState(home).members.m_dev_1;
              const msg = await controlFrom(device, agent, 1, { v: 1, type: "pair_pick", choice: member.answer });
              return Response.json({ messages: [msg], next_after: 1, has_more: false });
            }
            case "/v1/acks": return Response.json({});
            default: assert.fail("unexpected relay request");
          }
        });
        const print = t.mock.method(console, "log", () => {});
        await pair(home, loadState(home), {});
        const displayed = expected.toISOString().replace(".000Z", "Z");
        assert.ok(print.mock.calls.some(call => call.arguments[0].split("\n").some(line => line.endsWith(displayed))));
        const member = loadState(home).members.m_dev_1;
        assert.equal(member.pick_until, expected.getTime() + PAIRING_REPLY_MS);
        assert.equal(member.state, "confirmed");
      });
    }
  });

  it("prints the short link and a 17x33 QR that decodes to it when the relay stores the record", async (t) => {
    const { stdout, fingerprint } = await printPairing(t, "https://relay.syncky.app", 201);
    unb64u(fingerprint, 16);
    assertQr(stdout, `https://syncky.app/pair#v=3${fingerprint}`, { rows: 17, columns: 33 });
  });

  it("prints the long link when the relay has no link endpoint", async (t) => {
    const { stdout, state } = await printPairing(t, "https://relay-lab.syncky.app", 404);
    const uri = buildPairUri({ relay_base: state.relay, hub_id: HUB, pairing_id: PAIRING_ID, agent_public_key: state.pk, agent_name: state.name });
    assertQr(stdout, uri, { rows: 27, columns: 53 });
  });

  it("prints a v3 URI, the QR and the code, confirms on a matching pair_pick", async (t) => {
    const device = await generateKeys();
    const expiresAt = new Date(Date.now() + 600_000).toISOString().replace(/\.\d{3}Z$/, "Z");
    const relay = await pairingRelay(t, device, { expiresAt });
    const s = await agentFor(t, relay);
    const r = await run(["pair"], { home: s.home });
    assert.equal(r.status, 0, r.stderr);
    const [create, status] = relay.requests;
    assert.deepEqual(JSON.parse(create.body), { public: true });
    assert.equal(create.headers.authorization, `Bearer ${TOKEN}`);
    assert.equal(create.headers["content-type"], "application/json; charset=utf-8");
    assert.equal(status.method, "GET");
    assert.equal(status.headers.authorization, `Bearer ${TOKEN}`);
    assert.equal(status.headers["content-type"], undefined, "a request without a body has no content type");
    const uri = uriOf(r.stdout);
    assert.deepEqual(parsePairUri(uri, true), { ok: true, relay_base: relay.url, hub_id: HUB, pairing_id: PAIRING_ID, agent_public_key: s.agent.pk, agent_name: "agent" });
    assertQr(r.stdout, uri, { rows: 27, columns: 53 });
    const { shown, choices } = publicPairCode(HUB, PAIRING_ID, s.agent.pk);
    assert.ok(choices.includes(relay.ctx.answer));
    assert.ok(r.stdout.includes(`\nPairing code (for the owner: show it in this chat, they pick it on the iPhone): ${shown} ${relay.ctx.answer}\n`));
    assert.ok(r.stdout.includes(`\nLink expires_at: ${expiresAt}\n`));
    assert.doesNotMatch(r.stdout, /[&#][tca]=|"choice":/);
    assert.ok(r.stdout.includes('Device "Test? iPhone??" (m_dev_1) joined'), "control and bidi characters in the device name are neutralized");
    assert.match(r.stdout, /seq 1: m_dev_1 picked the right code; confirmed\n/);
    assert.ok(r.stdout.includes(`\nLink expires_at: ${expiresAt}\nKeep this pair session running. As soon as the QR prints, start or reuse one background poll for the same home`));
    assert.match(r.stdout, /Confirmed m_dev_1\.\n$/);
    assert.doesNotMatch(r.stdout, /\[y\/N\]|Fingerprint/);
    const [confirmed, ...more] = posts(relay);
    assert.deepEqual(more, []);
    assert.equal(confirmed.kind, "control");
    assert.deepEqual(confirmed.recipients.map((x) => x.member_id), ["m_dev_1"]);
    const opened = await openEnvelope(confirmed, { hubId: HUB, memberId: "m_dev_1", sk: device.sk, registry: { m_agent_1: s.agent.pk }, kind: "control" });
    assert.equal(opened, '{"v":1,"type":"confirmed"}');
    assert.deepEqual(ackRequests(relay.requests), [1]);
    assert.equal(relay.requests.some((q) => q.method === "DELETE"), false);
    const member = loadState(s.home).members.m_dev_1;
    assert.equal(member.state, "confirmed");
    assert.equal(member.answer, undefined);
  });

  it("keeps polling E3 while the pairing is pending", async (t) => {
    const device = await generateKeys();
    const relay = await pairingRelay(t, device, { statuses: ["pending", "completed"] });
    const s = await agentFor(t, relay);
    const r = await run(["pair"], { home: s.home });
    assert.equal(r.status, 0, r.stderr);
    const polls = relay.requests.filter((q) => q.method === "GET" && q.url.startsWith("/v1/pairings/"));
    assert.equal(polls.length, 2);
    assert.ok(polls[1].at - polls[0].at >= 1500, "E3 is polled with a pause");
  });

  it("revokes the phone on a correctly sealed wrong pick", async (t) => {
    const relay = await pairingRelay(t, await generateKeys(), { choose: miss });
    const s = await agentFor(t, relay);
    const r = await run(["pair"], { home: s.home });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /picked the wrong code or picked too late and was revoked/);
    const del = relay.requests.find((q) => q.method === "DELETE");
    assert.equal(del.url, "/v1/members/m_dev_1");
    assert.equal(del.headers.authorization, `Bearer ${TOKEN}`);
    assert.deepEqual(posts(relay), []);
    assert.deepEqual(ackRequests(relay.requests), [1]);
    const member = loadState(s.home).members.m_dev_1;
    assert.equal(member.state, "rejected");
    assert.equal(member.pick, "wrong");
    assert.equal(member.answer, undefined);
  });

  it("a second pick after a miss does not confirm", async (t) => {
    const device = await generateKeys();
    let wrong, right;
    const relay = await pairingRelay(t, device, {
      revoke: 403,
      messages: async (after) => {
        if (!wrong) {
          const { answer } = loadState(relay.ctx.home).members.m_dev_1;
          wrong = await controlFrom(device, relay.ctx.agent, 1, { v: 1, type: "pair_pick", choice: miss(answer) });
          right = await controlFrom(device, relay.ctx.agent, 2, { v: 1, type: "pair_pick", choice: answer });
        }
        return page([wrong, right].filter(m => m.seq > after));
      },
    });
    const s = await agentFor(t, relay);
    const r = await run(["pair"], { home: s.home });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /relay 403 forbidden/);
    const decided = loadState(s.home).members.m_dev_1;
    assert.equal(decided.state, "joined");
    assert.equal(decided.pick, "wrong");
    assert.equal(decided.answer, undefined);
    assert.deepEqual(ackRequests(relay.requests), []);

    relay.ctx.revoke = 404;
    const polled = await run(["poll", "--once"], { home: s.home });
    assert.equal(polled.status, 0, polled.stderr);
    assert.equal(relay.requests.filter(q => q.method === "DELETE").length, 2);
    assert.equal(loadState(s.home).members.m_dev_1.state, "rejected");
    assert.deepEqual(posts(relay), []);
    assert.deepEqual(ackRequests(relay.requests), [2]);
  });

  it("a decided pick whose confirmed post failed is finished by the next poll", async (t) => {
    const relay = await pairingRelay(t, await generateKeys());
    const s = await agentFor(t, relay);
    relay.ctx.post = 400;
    const r = await run(["pair"], { home: s.home });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /relay 400 invalid_envelope/);
    const decided = loadState(s.home).members.m_dev_1;
    assert.equal(decided.state, "joined");
    assert.equal(decided.pick, "ok");
    assert.equal(decided.answer, undefined);
    assert.deepEqual(ackRequests(relay.requests), []);

    relay.ctx.post = 201;
    const before = relay.requests.length;
    const polled = await run(["poll", "--once"], { home: s.home });
    assert.equal(polled.status, 0, polled.stderr);
    assert.equal(relay.requests[before].method, "POST", "finishes the decision before fetching the inbox");
    assert.equal(posts(relay).length, 2);
    assert.equal(loadState(s.home).members.m_dev_1.state, "confirmed");
    assert.deepEqual(ackRequests(relay.requests), [1]);
  });

  it("prints no link if the relay does not support public pairing", async (t) => {
    const relay = await pairingRelay(t, await generateKeys(), { publicJoin: false });
    const s = await agentFor(t, relay);
    const r = await run(["pair"], { home: s.home });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /does not support public pairing links/);
    assert.equal(r.stdout, "");
    assert.equal(relay.requests.length, 1);
  });

  it("revokes a matching pick received after expiry plus 15 minutes", async (t) => {
    const relay = await pairingRelay(t, await generateKeys(), { expiresAt: new Date(Date.now() - 901_000).toISOString() });
    const s = await agentFor(t, relay);
    const r = await run(["pair"], { home: s.home });
    assert.equal(r.status, 1);
    assert.equal(loadState(s.home).members.m_dev_1.state, "rejected");
    assert.deepEqual(posts(relay), []);
  });

  it("an expired pairing exits 1", async (t) => {
    const device = await generateKeys();
    const relay = await pairingRelay(t, device, { statuses: ["expired"] });
    const s = await agentFor(t, relay);
    const r = await run(["pair"], { home: s.home });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /pairing expired/);
    assert.deepEqual(loadState(s.home).members, {});
  });

  it("gives up after --wait seconds when no phone joins", async (t) => {
    const device = await generateKeys();
    const relay = await pairingRelay(t, device, { statuses: ["pending"] });
    const s = await agentFor(t, relay);
    const r = await run(["pair", "--wait", "1"], { home: s.home });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /the pair session ended before a phone joined\. Run pair again\./);
  });

  it("gives up after --wait seconds when the phone joined but made no pick; a later poll confirms it", async (t) => {
    const device = await generateKeys();
    const relay = await pairingRelay(t, device, { choose: null });
    const s = await agentFor(t, relay);
    const r = await run(["pair", "--wait", "3"], { home: s.home });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /m_dev_1 has not picked the code\. Keep this pairing while its pick window is open\. If no poller is running, use poll --once within that window\./);
    const joined = loadState(s.home).members.m_dev_1;
    assert.equal(joined.state, "joined");
    assert.ok(r.stdout.match(/^Pairing code \(for the owner: show it in this chat, they pick it on the iPhone\): \d{3} \d{3} (\d{3})$/m)?.[1] === joined.answer);
    relay.ctx.choose = answer => answer;
    const polled = await run(["poll", "--once"], { home: s.home });
    assert.equal(polled.status, 0, polled.stderr);
    assert.equal(loadState(s.home).members.m_dev_1.state, "confirmed");
    assert.equal(posts(relay).length, 1);
    assert.deepEqual(ackRequests(relay.requests), [1]);
  });

  it("ends with exit 1 when the phone leaves while pair waits for its pick", async (t) => {
    const device = await generateKeys();
    const relay = await pairingRelay(t, device, { messages: (after) => page(after ? [] : [system(1, "member_revoked", { member_id: "m_dev_1", self: true })]) });
    const s = await agentFor(t, relay);
    const r = await run(["pair"], { home: s.home });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /m_dev_1 left before confirming; run pair again/);
    assert.equal(loadState(s.home).members.m_dev_1.state, "revoked");
    assert.deepEqual(ackRequests(relay.requests), [1]);
  });

  it("a pairing that completes with a known member id and another key is a key_conflict", async (t) => {
    const intruder = await generateKeys();
    const relay = await pairingRelay(t, intruder);
    const s = await agentFor(t, relay, {});
    const before = loadState(s.home);
    const r = await run(["pair"], { home: s.home });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /m_dev_1 is known with another key/);
    assert.deepEqual(loadState(s.home), { ...before, active_pairing: PAIRING_ID });
    assert.equal(relay.requests.some((q) => q.method === "DELETE"), false);
    assert.equal(existsSync(join(s.home, "state.lock")), false);
  });

  it("keeps what poll saved while pair was waiting for the phone", async (t) => {
    const device = await generateKeys();
    const relay = await pairingRelay(t, device, {
      statuses: ["pending", "completed"],
      onPairing: (ctx, status) => {
        if (status !== "pending") return;
        const state = loadState(ctx.home);
        saveState(ctx.home, { ...state, last_seq: 9, acked_seq: 9, commands: { c_1: { to: "m_dev_9", version: 1, msg_id: uuidv7(), state: "applied" } } });
      },
    });
    const s = await agentFor(t, relay);
    const r = await run(["pair"], { home: s.home });
    assert.equal(r.status, 0, r.stderr);
    const state = loadState(s.home);
    assert.equal(state.last_seq, 10);
    assert.equal(state.acked_seq, 10);
    assert.equal(state.commands.c_1.state, "applied");
    assert.equal(state.members.m_dev_1.state, "confirmed");
  });

  it("stores the answer on the row a concurrent poll created for the joining phone, without replacing it", async (t) => {
    const device = await generateKeys();
    let seen;
    const relay = await pairingRelay(t, device, {
      statuses: ["pending", "completed"],
      onPairing: (ctx, status) => {
        if (status !== "pending") return;
        const state = loadState(ctx.home);
        state.members.m_dev_1 = { name: "Seen by poll", pk: device.pk, state: "joined" };
        saveState(ctx.home, state);
      },
      choose: answer => {
        seen = loadState(s.home).members.m_dev_1;
        return answer;
      },
    });
    const s = await agentFor(t, relay);
    const r = await run(["pair"], { home: s.home });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(seen.name, "Seen by poll");
    assert.ok(seen.answer === relay.ctx.answer);
    assert.equal(loadState(s.home).members.m_dev_1.state, "confirmed");
    assert.equal(loadState(s.home).members.m_dev_1.name, "Seen by poll");
  });

  it("a pick for a superseded link revokes that phone and leaves the new phone free to confirm", async (t) => {
    const device = await generateKeys();
    const stale = await generateKeys();
    const relay = await pairingRelay(t, device, {
      messages: async (after) => {
        const { home, agent } = relay.ctx;
        const all = [
          system(1, "member_joined", { member_id: "m_dev_2", role: "device", device_name: "Old phone", public_key: stale.pk, pairing_id: "p_CCCCCCCCCCCCCCCCCCCCCC" }),
          await controlFrom(stale, agent, 2, { v: 1, type: "pair_pick", choice: "000" }, "m_dev_2"),
          await controlFrom(device, agent, 3, { v: 1, type: "pair_pick", choice: loadState(home).members.m_dev_1?.answer }),
        ];
        return page(all.filter((m) => m.seq > after));
      },
    });
    const s = await agentFor(t, relay);
    const r = await run(["pair", "--wait", "20"], { home: s.home });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(relay.requests.filter((q) => q.method === "DELETE").map((q) => q.url), ["/v1/members/m_dev_2"]);
    assert.match(r.stdout, /seq 3: m_dev_1 picked the right code; confirmed\n/);
    assert.deepEqual(ackRequests(relay.requests), [3]);
    const { members } = loadState(s.home);
    assert.deepEqual([members.m_dev_1.state, members.m_dev_2.state], ["confirmed", "rejected"]);
  });

  it("a superseded phone's data ahead of both picks does not block the new phone's confirmation", async (t) => {
    const device = await generateKeys();
    const stale = await generateKeys();
    const relay = await pairingRelay(t, device, {
      messages: async (after) => {
        const { home, agent } = relay.ctx;
        const all = [
          await syncFrom(stale, agent, 1, {}, "m_dev_2"),
          await controlFrom(stale, agent, 2, { v: 1, type: "pair_pick", choice: "000" }, "m_dev_2"),
          await controlFrom(device, agent, 3, { v: 1, type: "pair_pick", choice: loadState(home).members.m_dev_1.answer }),
        ];
        return page(all.filter((m) => m.seq > after));
      },
    });
    const s = await agentFor(t, relay);
    updateState(s.home, state => {
      state.members.m_dev_2 = { name: "Old phone", pk: stale.pk, state: "joined", answer: "000", pick_until: Date.now() + 900_000 };
    });

    const r = await run(["pair", "--wait", "3"], { home: s.home });

    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(relay.requests.filter((q) => q.method === "DELETE").map((q) => q.url), ["/v1/members/m_dev_2"]);
    assert.deepEqual(ackRequests(relay.requests), [3]);
    assert.doesNotMatch(r.stdout, /sync from m_dev_2/);
    const { members } = loadState(s.home);
    assert.deepEqual([members.m_dev_1.state, members.m_dev_2.state], ["confirmed", "rejected"]);
  });

  it("warns on both pair and poll about an unfinished older pairing", async (t) => {
    const relay = await pairingRelay(t, await generateKeys(), { statuses: ["expired"] });
    const s = await agentFor(t, relay, { deviceState: "joined" });
    updateState(s.home, state => { state.members.m_dev_1.proof = "old-proof"; });
    const polled = await run(["poll", "--once"], { home: s.home });
    assert.match(polled.stdout, /This home has an unfinished pairing from an older version\. Run pair again\./);
    assert.equal(loadState(s.home).members.m_dev_1.state, "joined");
    const paired = await run(["pair"], { home: s.home });
    assert.match(paired.stdout, /This home has an unfinished pairing from an older version\. Run pair again\./);
    assert.equal(loadState(s.home).members.m_dev_1.state, "rejected");
    assert.deepEqual(posts(relay), []);
  });
});

describe("poll (E11, E12)", () => {
  function pagedRelay(t, pages, members = () => json(200, { members: [] })) {
    let next = 0;
    return startRelay(t, (r) => {
      if (r.method === "GET" && r.url.startsWith("/v1/messages")) return pages[Math.min(next++, pages.length - 1)];
      if (r.method === "POST" && r.url === "/v1/acks") return json(200, { acked: 1, cursor: JSON.parse(r.body).up_to_seq });
      if (r.method === "GET" && r.url === "/v1/members") return members();
      return null;
    });
  }

  it("follows has_more, prints type counts only and acks each page", async (t) => {
    const pages = [];
    const r2 = await pagedRelay(t, pages);
    const s = await seeded(t, r2.url);
    pages.push(
      page(
        [
          await syncFrom(s.device, s.agent, 3, { samples: [sample("steps", STEPS, "count"), sample("steps", 12, "count")], more: true }),
          await syncFrom(s.device, s.agent, 5, {
            samples: [sample("heart_rate", HEART, "count/min")], deleted: [{ uuid: "A93B", type: "steps" }],
            summaries: [
              { type: "steps", unit: "count", start: "2026-10-11T08:00:00Z", end: "2026-10-11T08:15:00Z", stat: "sum", value: STEPS },
              { type: "steps", unit: "count", start: "2026-10-11T08:00:00Z", end: "2026-10-11T08:15:00Z", stat: "sum", value: 0 },
            ],
          }),
        ],
        true,
      ),
      page([await syncFrom(s.device, s.agent, 6, { samples: [] })]),
    );
    const r = await run(["poll", "--once"], { home: s.home });
    assert.equal(r.status, 0, r.stderr);
    const gets = r2.requests.filter((q) => q.method === "GET").map((q) => q.url);
    assert.deepEqual(gets, ["/v1/messages?limit=100", "/v1/messages?after=5&limit=100"]);
    assert.ok(r2.requests.every((q) => q.headers.authorization === `Bearer ${TOKEN}`));
    assert.deepEqual(ackRequests(r2.requests), [5, 6]);
    assert.equal(r2.requests.find((q) => q.url === "/v1/acks").headers["content-type"], "application/json; charset=utf-8");
    assert.match(r.stdout, /seq 3: sync from m_dev_1: samples steps=2; deleted 0; acks 0/);
    assert.match(r.stdout, /seq 3: sync from m_dev_1: samples steps=2; deleted 0; acks 0\n/);
    assert.match(r.stdout, /seq 5: sync from m_dev_1: samples heart_rate=1; deleted 1; acks 0; summaries 2\n/);
    assert.match(r.stdout, /seq 6: sync from m_dev_1: samples none/);
    assert.equal(loadState(s.home).last_seq, 6);
  });

  it("an empty page sends no ack", async (t) => {
    const relay = await pagedRelay(t, [page([])]);
    const s = await seeded(t, relay.url);
    const r = await run(["poll", "--once"], { home: s.home });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(ackRequests(relay.requests), []);
    assert.equal(relay.requests.length, 1);
  });

  it("records member_joined, then holds that member's data unacked and stops", async (t) => {
    const pages = [];
    const relay = await pagedRelay(t, pages);
    const s = await seeded(t, relay.url);
    const other = await generateKeys();
    pages.push(
      page(
        [
          system(1, "member_joined", { member_id: "m_dev_2", role: "device", device_name: "Second phone", public_key: other.pk, pairing_id: PAIRING_ID }),
          await syncFrom(s.device, s.agent, 2, { samples: [sample("steps", STEPS, "count")] }),
          await syncFrom(other, s.agent, 3, { samples: [sample("steps", STEPS, "count")] }, "m_dev_2"),
          await syncFrom(s.device, s.agent, 4, {}),
        ],
        true,
      ),
    );
    const r = await run(["poll", "--once"], { home: s.home });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(ackRequests(relay.requests), [2], "acks stop before the unconfirmed member's data");
    assert.equal(relay.requests.filter((q) => q.method === "GET").length, 1, "no further pages are fetched");
    assert.match(r.stdout, /seq 1: member_joined m_dev_2/);
    assert.match(r.stdout, /seq 2: sync from m_dev_1/);
    assert.doesNotMatch(r.stdout, /seq [34]:/);
    assert.match(r.stdout, /Holding messages from m_dev_2 until it picks the code pair shows\. Keep this pairing while its pick window is open\./);
    const state = loadState(s.home);
    assert.equal(state.last_seq, 2);
    assert.deepEqual(state.members.m_dev_2, { name: "Second phone", pk: other.pk, state: "joined" });
  });

  it("skips malformed and unrelated controls from a confirmed phone and still reports a waiting request", async (t) => {
    const pages = [];
    const relay = await pagedRelay(t, pages);
    const s = await seeded(t, relay.url, { commands: { c_kept: { to: "m_dev_1", version: 1, msg_id: uuidv7(), state: "sent" } } });
    const before = loadState(s.home);
    const control = { ...(await syncFrom(s.device, s.agent, 1, {})), kind: "control", ciphertext: "not-even-base64" };
    const pick = await controlFrom(s.device, s.agent, 2, { v: 1, type: "pair_pick", choice: "012" });
    const unpair = await controlFrom(s.device, s.agent, 3, { v: 1, type: "unpair", reason: "delete_relay_data" });
    const requestRef = "a".repeat(32);
    const waiting = await controlFrom(s.device, s.agent, 4, {
      v: 1, type: "request_status", request: "diagnostics_request", request_ref: requestRef,
      status: "awaiting_user", expires_at: "2026-12-05T10:00:00Z",
    });
    pages.push(page([control, pick, unpair, waiting]));
    const r = await run(["poll", "--once"], { home: s.home });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(ackRequests(relay.requests), [4]);
    assert.match(r.stdout, /seq 1: skipped \(control message\)/);
    assert.match(r.stdout, /seq 2: skipped \(control message\)/);
    assert.match(r.stdout, /seq 3: skipped \(control message\)/);
    assert.ok(r.stdout.includes(`seq 4: diagnostics_request ${requestRef}: awaiting_user`));
    const after = loadState(s.home);
    assert.equal(after.last_seq, 4);
    assert.equal(after.acked_seq, 4);
    assert.deepEqual(after.members, before.members);
    assert.deepEqual(after.commands, before.commands);
    assert.equal(after.members.m_dev_1.state, "confirmed");
    assert.equal(relay.requests.some((q) => q.method === "DELETE" || (q.method === "POST" && q.url === "/v1/messages")), false);
  });

  it("holds a control envelope from a joined phone whose answer pair has not stored yet", async (t) => {
    const pages = [];
    const relay = await pagedRelay(t, pages);
    const s = await seeded(t, relay.url, { deviceState: "joined" });
    pages.push(page([await controlFrom(s.device, s.agent, 1, { v: 1, type: "pair_pick", choice: "012" })]));
    const r = await run(["poll", "--once"], { home: s.home });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(ackRequests(relay.requests), []);
    assert.match(r.stdout, /Holding messages from m_dev_1/);
    assert.equal(loadState(s.home).members.m_dev_1.state, "joined");
  });

  it("acks malformed picks and other controls without consuming the answer", async (t) => {
    const pages = [];
    const relay = await pagedRelay(t, pages);
    const s = await seeded(t, relay.url, { deviceState: "joined" });
    const state = loadState(s.home);
    Object.assign(state.members.m_dev_1, { answer: "012", pick_until: Date.now() + 900_000 });
    saveState(s.home, state);
    const garbage = { ...(await controlFrom(s.device, s.agent, 1, {})), ciphertext: "not-even-base64" };
    const relabelled = { ...(await syncFrom(s.device, s.agent, 2, {})), kind: "control" };
    const unpair = await controlFrom(s.device, s.agent, 3, { v: 1, type: "unpair", reason: "user" });
    const future = await controlFrom(s.device, s.agent, 4, { v: 2, type: "pair_pick", choice: "012" });
    const extra = await controlFrom(s.device, s.agent, 5, { v: 1, type: "pair_pick", choice: "012", extra: true });
    pages.push(page([garbage, relabelled, unpair, future, extra]));
    const r = await run(["poll", "--once"], { home: s.home });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /seq 1: skipped \(malformed\)/);
    assert.match(r.stdout, /seq 2: skipped \(hpke_open_failed\)/);
    assert.match(r.stdout, /seq 3: skipped \(control message\)/);
    assert.match(r.stdout, /seq 4: skipped \(control message\)/);
    assert.match(r.stdout, /seq 5: skipped \(control message\)/);
    assert.deepEqual(ackRequests(relay.requests), [5]);
    assert.deepEqual(loadState(s.home).members.m_dev_1, state.members.m_dev_1);
  });

  it("a pair_pick sealed by another key than the one the phone joined with does not open and confirms nothing", async (t) => {
    const pages = [];
    const relay = await pagedRelay(t, pages);
    const s = await seeded(t, relay.url, { deviceState: "joined" });
    const state = loadState(s.home);
    Object.assign(state.members.m_dev_1, { answer: "012", pick_until: Date.now() + 900_000 });
    saveState(s.home, state);
    const swapped = await generateKeys();
    pages.push(page([await controlFrom(swapped, s.agent, 1, { v: 1, type: "pair_pick", choice: "012" })]));
    const r = await run(["poll", "--once"], { home: s.home });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /seq 1: skipped \(hpke_open_failed\)/);
    assert.deepEqual(loadState(s.home).members.m_dev_1, state.members.m_dev_1);
    assert.equal(relay.requests.some((q) => q.method !== "GET" && q.url !== "/v1/acks"), false);
  });

  it("held data is acked nowhere when it is the first message", async (t) => {
    const pages = [];
    const relay = await pagedRelay(t, pages);
    const s = await seeded(t, relay.url, { deviceState: "joined" });
    pages.push(page([await syncFrom(s.device, s.agent, 1, {})]));
    const r = await run(["poll", "--once"], { home: s.home });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(ackRequests(relay.requests), []);
    assert.equal(loadState(s.home).last_seq, 0);
  });

  it("member_joined never downgrades a known member or replaces its key", async (t) => {
    const pages = [];
    const relay = await pagedRelay(t, pages);
    const s = await seeded(t, relay.url);
    const intruder = await generateKeys();
    pages.push(page([system(1, "member_joined", { member_id: "m_dev_1", role: "device", device_name: "x", public_key: intruder.pk, pairing_id: PAIRING_ID })]));
    const r = await run(["poll", "--once"], { home: s.home });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(loadState(s.home).members.m_dev_1, { name: "Test iPhone", pk: s.device.pk, state: "confirmed" });
    assert.deepEqual(ackRequests(relay.requests), [1]);
  });

  it("acks undecryptable, unknown-sender and invalid inner messages after reporting their codes", async (t) => {
    const pages = [];
    const relay = await pagedRelay(t, pages);
    const s = await seeded(t, relay.url);
    const stranger = await generateKeys();
    const tampered = await syncFrom(s.device, s.agent, 2, {});
    tampered.msg_id = uuidv7();
    const plain = async (seq, text) => ({
      ...(await sealEnvelope({ hubId: HUB, from: "m_dev_1", sk: s.device.sk, recipients: [{ member_id: "m_agent_1", pk: s.agent.pk }], plaintext: text })),
      seq,
    });
    pages.push(
      page([
        { seq: 1, v: 1, kind: "data", from: "m_dev_1", garbage: true },
        tampered,
        await syncFrom(stranger, s.agent, 3, {}, "m_dev_9"),
        await plain(4, JSON.stringify({ v: 2, type: "sync", device: "m_dev_1" })),
        await plain(5, JSON.stringify({ v: 1, type: "sync", device: "m_dev_2" })),
        await plain(6, "not json"),
        await plain(7, JSON.stringify({ v: 1, type: "commands", commands: [] })),
      ]),
    );
    const r = await run(["poll", "--once"], { home: s.home });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /seq 1: skipped \(malformed\)/);
    assert.match(r.stdout, /seq 2: skipped \(hpke_open_failed\)/);
    assert.match(r.stdout, /seq 3: skipped \(unknown_sender\)/);
    assert.match(r.stdout, /seq 4: skipped \(unsupported_version\)/);
    assert.match(r.stdout, /seq 5: skipped \(inner_invalid\)/);
    assert.match(r.stdout, /seq 6: skipped \(inner_invalid\)/);
    assert.match(r.stdout, /seq 7: skipped \(inner_invalid\)/);
    assert.deepEqual(ackRequests(relay.requests), [7]);
  });

  it("status gives the number the phone shows for a held command", async (t) => {
    const phone = JSON.parse(readFileSync(new URL("../../../agent/test/fixtures/confirm-number.json", import.meta.url), "utf8")).cases.find((c) => c.command_id === "water-2026-12-15" && c.version === 2);
    const s = await seeded(t, "http://127.0.0.1:9", { commands: { [phone.command_id]: { to: "m_dev_1", version: phone.version, msg_id: uuidv7(), state: "sent", awaiting_user: true } } });
    saveState(s.home, { ...loadState(s.home), hub_id: phone.hub_id, member_id: phone.from });
    const status = await run(["status"], { home: s.home });
    assert.match(status.stdout, new RegExp(`command ${phone.command_id} v2 dietary_water to m_dev_1: sent \\(awaiting_user\\) confirm_number ${phone.confirm_number}\n`), "the owner's phone shows a different number");
  });

  it("awaiting_user keeps sent and applied follows", async (t) => {
    const pages = [];
    const relay = await pagedRelay(t, pages);
    const commands = { c_1: { to: "m_dev_1", version: 1, msg_id: uuidv7(), state: "sent" } };
    const s = await seeded(t, relay.url, { commands });
    pages.push(page([await syncFrom(s.device, s.agent, 1, { acks: [{ command_id: "c_1", version: 1, status: "awaiting_user" }] })]));
    const interim = await run(["poll", "--once"], { home: s.home });
    assert.equal(interim.status, 0, interim.stderr);
    assert.deepEqual(loadState(s.home).commands.c_1, { ...commands.c_1, awaiting_user: true });
    const waiting = await run(["status"], { home: s.home });
    assert.match(waiting.stdout, /command c_1 v1 dietary_water to m_dev_1: sent \(awaiting_user\)/);
    pages.push(page([await syncFrom(s.device, s.agent, 2, { acks: [{ command_id: "c_1", version: 1, status: "applied" }] })]));
    const applied = await run(["poll", "--once"], { home: s.home });
    assert.equal(applied.status, 0, applied.stderr);
    assert.deepEqual(loadState(s.home).commands.c_1, { ...commands.c_1, state: "applied" });
    assert.deepEqual(ackRequests(relay.requests), [1, 2]);
  });

  it("applies app acks to sent commands and ignores acks from the wrong sender or version", async (t) => {
    const pages = [];
    const relay = await pagedRelay(t, pages);
    const commands = {
      c_1: { to: "m_dev_1", version: 1, msg_id: uuidv7(), state: "sent" },
      c_2: { to: "m_dev_1", version: 1, msg_id: uuidv7(), state: "sent" },
      c_3: { to: "m_dev_2", version: 1, msg_id: uuidv7(), state: "sent" },
      c_4: { to: "m_dev_1", version: 1, msg_id: uuidv7(), state: "sent" },
      c_5: { to: "m_dev_1", version: 1, msg_id: uuidv7(), state: "applied" },
    };
    const s = await seeded(t, relay.url, { commands });
    const acks = [
      { command_id: "c_1", version: 1, status: "applied" },
      { command_id: "c_2", version: 1, status: "rejected", reason: "healthkit_denied" },
      { command_id: "c_3", version: 1, status: "applied" },
      { command_id: "c_4", version: 2, status: "applied" },
      { command_id: "c_5", version: 1, status: "rejected", reason: "invalid" },
      { command_id: "__proto__", status: "applied" },
    ];
    pages.push(page([await syncFrom(s.device, s.agent, 1, { acks })]));
    const r = await run(["poll", "--once"], { home: s.home });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /acks 6/);
    const state = loadState(s.home);
    assert.deepEqual(
      Object.fromEntries(Object.entries(state.commands).map(([id, c]) => [id, [c.state, c.reason ?? null]])),
      { c_1: ["applied", null], c_2: ["rejected", "healthkit_denied"], c_3: ["sent", null], c_4: ["sent", null], c_5: ["applied", null] },
    );
    const st = await run(["status"], { home: s.home });
    assert.match(st.stdout, /command c_1 v1 dietary_water to m_dev_1: applied/);
    assert.match(st.stdout, /command c_2 v1 dietary_water to m_dev_1: rejected \(healthkit_denied\)/);
  });

  it("ignores the phone's scope and records a type_not_in_scope rejection", async (t) => {
    const pages = [];
    const relay = await pagedRelay(t, pages);
    const commands = { c_1: { to: "m_dev_1", version: 1, msg_id: uuidv7(), state: "sent" } };
    const s = await seeded(t, relay.url, { commands });
    const inner = {
      samples: [sample("steps", 120, "count")],
      acks: [{ command_id: "c_1", version: 1, status: "rejected", reason: "type_not_in_scope" }],
      scope: { read: ["steps"], write: ["body_mass"] },
    };
    pages.push(page([await syncFrom(s.device, s.agent, 1, inner)]));
    const r = await run(["poll", "--once"], { home: s.home });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /samples steps=1; deleted 0; acks 1/);
    assert.deepEqual(ackRequests(relay.requests), [1]);
    const c = loadState(s.home).commands.c_1;
    assert.deepEqual([c.state, c.reason], ["rejected", "type_not_in_scope"]);
    const st = await run(["status"], { home: s.home });
    assert.match(st.stdout, /command c_1 v1 dietary_water to m_dev_1: rejected \(type_not_in_scope\)/);
  });

  it("a deleted_by_user ack moves an applied command for its version; terminal states absorb later acks", async (t) => {
    const pages = [];
    const relay = await pagedRelay(t, pages);
    const commands = {
      c_1: { to: "m_dev_1", version: 1, msg_id: uuidv7(), state: "applied" },
      c_2: { to: "m_dev_1", version: 1, msg_id: uuidv7(), state: "rejected", reason: "healthkit_denied" },
      c_3: { to: "m_dev_1", version: 1, msg_id: uuidv7(), state: "pending" },
      c_4: { to: "m_dev_1", version: 1, msg_id: uuidv7(), state: "sent" },
      c_5: { to: "m_dev_1", version: 2, msg_id: uuidv7(), state: "applied" },
      c_6: { to: "m_dev_2", version: 1, msg_id: uuidv7(), state: "applied" },
    };
    const s = await seeded(t, relay.url, { commands });
    const acks = [
      { command_id: "c_1", version: 1, status: "deleted_by_user" },
      { command_id: "c_1", version: 1, status: "applied" },
      { command_id: "c_1", version: 1, status: "rejected", reason: "invalid" },
      { command_id: "c_2", version: 1, status: "deleted_by_user" },
      { command_id: "c_2", version: 1, status: "applied" },
      { command_id: "c_3", version: 1, status: "deleted_by_user" },
      { command_id: "c_4", version: 1, status: "deleted_by_user" },
      { command_id: "c_5", version: 1, status: "deleted_by_user" },
      { command_id: "c_6", version: 1, status: "deleted_by_user" },
    ];
    pages.push(page([await syncFrom(s.device, s.agent, 1, { acks })]));
    const r = await run(["poll", "--once"], { home: s.home });
    assert.equal(r.status, 0, r.stderr);
    const state = loadState(s.home);
    assert.deepEqual(Object.fromEntries(Object.entries(state.commands).map(([id, c]) => [id, [c.state, c.reason ?? null]])), {
      c_1: ["deleted_by_user", null],
      c_2: ["rejected", "healthkit_denied"],
      c_3: ["deleted_by_user", null],
      c_4: ["deleted_by_user", null],
      c_5: ["applied", null],
      c_6: ["applied", null],
    });
    const st = await run(["status"], { home: s.home });
    assert.match(st.stdout, /command c_1 v1 dietary_water to m_dev_1: deleted_by_user/);
  });

  it("message_expired expires the sent command and member_revoked marks the member", async (t) => {
    const pages = [];
    const relay = await pagedRelay(t, pages);
    const msgId = uuidv7();
    const s = await seeded(t, relay.url, { commands: { c_1: { to: "m_dev_1", version: 1, msg_id: msgId, state: "sent" } } });
    pages.push(
      page([
        system(1, "message_expired", { msg_id: msgId, seq: 1, undelivered_to: ["m_dev_1"] }),
        system(2, "member_revoked", { member_id: "m_dev_1", revoked_by: "m_dev_1", self: true }),
        system(3, "something_new", {}),
      ]),
    );
    const r = await run(["poll", "--once"], { home: s.home });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /seq 2: member_revoked m_dev_1/);
    assert.match(r.stdout, /seq 3: something_new/);
    const state = loadState(s.home);
    assert.equal(state.commands.c_1.state, "expired");
    assert.equal(state.members.m_dev_1.state, "revoked");
    assert.deepEqual(ackRequests(relay.requests), [3]);
  });

  it("member_revoked for a member the relay still lists changes nothing", async (t) => {
    const revoked = system(1, "member_revoked", { member_id: "m_dev_1", revoked_by: "m_dev_1", self: true });
    const relay = await pagedRelay(t, [page([revoked])], () => json(200, { members: [{ member_id: "m_agent_1" }, { member_id: "m_dev_1" }] }));
    const s = await seeded(t, relay.url);
    const r = await run(["poll", "--once"], { home: s.home });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(loadState(s.home).members.m_dev_1.state, "confirmed");
    assert.deepEqual(ackRequests(relay.requests), [1]);
  });

  it("member_revoked waits while the member list is unavailable or malformed", async (t) => {
    const replies = [
      json(503, { error: "unavailable", message: "down" }, { "retry-after": "0" }),
      json(200, {}),
      json(200, { members: null }),
      json(200, { members: [{}] }),
      json(200, { members: [null] }),
    ];
    for (const reply of replies) {
      const revoked = system(1, "member_revoked", { member_id: "m_dev_1", revoked_by: "m_dev_1", self: true });
      const relay = await pagedRelay(t, [page([revoked])], () => reply);
      const s = await seeded(t, relay.url);
      const r = await run(["poll", "--once"], { home: s.home });
      assert.notEqual(r.status, 0, JSON.stringify(reply.json));
      assert.match(r.stderr, reply.status === 503 ? /relay 503 unavailable/ : /malformed member list/);
      assert.equal(loadState(s.home).members.m_dev_1.state, "confirmed");
      assert.deepEqual(ackRequests(relay.requests), []);
    }
  });

  it("the phone's ack after message_expired wins", async (t) => {
    const pages = [];
    const relay = await pagedRelay(t, pages);
    const commands = {
      c_1: { to: "m_dev_1", version: 1, msg_id: uuidv7(), state: "expired" },
      c_2: { to: "m_dev_1", version: 1, msg_id: uuidv7(), state: "expired" },
      c_3: { to: "m_dev_1", version: 1, msg_id: uuidv7(), state: "expired" },
      c_4: { to: "m_dev_1", version: 2, msg_id: uuidv7(), state: "expired" },
    };
    const s = await seeded(t, relay.url, { commands });
    const acks = [
      { command_id: "c_1", version: 1, status: "applied" },
      { command_id: "c_2", version: 1, status: "rejected", reason: "healthkit_denied" },
      { command_id: "c_3", version: 1, status: "deleted_by_user" },
      { command_id: "c_4", version: 1, status: "applied" },
    ];
    pages.push(page([await syncFrom(s.device, s.agent, 1, { acks })]));
    const r = await run(["poll", "--once"], { home: s.home });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(Object.fromEntries(Object.entries(loadState(s.home).commands).map(([id, c]) => [id, [c.state, c.reason ?? null]])), {
      c_1: ["applied", null],
      c_2: ["rejected", "healthkit_denied"],
      c_3: ["deleted_by_user", null],
      c_4: ["expired", null],
    });
  });

  it("a failed ack keeps the cursor and is sent again after the next page", async (t) => {
    const pages = [];
    let acksFail = true;
    const relay = await startRelay(t, (r) => {
      if (r.method === "GET") return pages[0] ?? json(200, { messages: [], next_after: 2, has_more: false });
      if (r.url === "/v1/acks" && !acksFail) pages.length = 0;
      if (r.url === "/v1/acks") return acksFail ? json(500, { error: "internal_error", message: "boom" }, { "retry-after": "0" }) : json(200, { acked: 2, cursor: 2 });
      return null;
    });
    const s = await seeded(t, relay.url);
    pages.push(page([await syncFrom(s.device, s.agent, 1, {}), await syncFrom(s.device, s.agent, 2, {})]));
    const failed = await run(["poll", "--once"], { home: s.home });
    assert.equal(failed.status, 1);
    assert.match(failed.stderr, /relay 500 internal_error/);
    assert.deepEqual(ackRequests(relay.requests), [2, 2]);
    assert.equal(loadState(s.home).last_seq, 2);
    assert.equal(loadState(s.home).acked_seq ?? 0, 0);
    acksFail = false;
    const resent = await run(["poll", "--once"], { home: s.home });
    assert.equal(resent.status, 0, resent.stderr);
    assert.deepEqual(ackRequests(relay.requests), [2, 2, 2]);
    assert.equal(loadState(s.home).acked_seq, 2);
    assert.equal((await run(["poll", "--once"], { home: s.home })).status, 0);
    assert.deepEqual(ackRequests(relay.requests), [2, 2, 2], "an acked cursor is not acked again");
  });

  for (const deviceState of ["rejected", "revoked"]) {
    it(`skips and acks data from a ${deviceState} member as unknown_sender`, async (t) => {
      const pages = [];
      const relay = await pagedRelay(t, pages);
      const s = await seeded(t, relay.url, { deviceState });
      pages.push(page([await syncFrom(s.device, s.agent, 1, { samples: [sample("steps", STEPS, "count")] })]));
      const r = await run(["poll", "--once"], { home: s.home });
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /seq 1: skipped \(unknown_sender\)/);
      assert.deepEqual(ackRequests(relay.requests), [1]);
    });
  }

  for (const seqs of [[2, 2], [3, 1], [1, null]]) {
    it(`a page with seqs ${JSON.stringify(seqs)} exits 1 without acking`, async (t) => {
      const relay = await pagedRelay(t, [page(seqs.map((seq) => system(seq, "something_new", {})))]);
      const s = await seeded(t, relay.url);
      const r = await run(["poll", "--once"], { home: s.home });
      assert.equal(r.status, 1);
      assert.match(r.stderr, /message without an ascending seq/);
      assert.deepEqual(ackRequests(relay.requests), []);
      assert.equal(loadState(s.home).last_seq, 0);
    });
  }

  it("an empty page with has_more stops instead of looping", async (t) => {
    const relay = await pagedRelay(t, [page([], true)]);
    const s = await seeded(t, relay.url);
    const r = await run(["poll", "--once"], { home: s.home });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(relay.requests.length, 1);
  });

  it("member_joined with a malformed id or key stores nothing", async (t) => {
    const relay = await pagedRelay(t, [
      page([
        system(1, "member_joined", { member_id: "m_dev_2", device_name: "x", public_key: "x" }),
        system(2, "member_joined", { member_id: "m_dev_x", device_name: "x", public_key: (await generateKeys()).pk }),
      ]),
    ]);
    const s = await seeded(t, relay.url);
    const r = await run(["poll", "--once"], { home: s.home });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(Object.keys(loadState(s.home).members), ["m_dev_1"]);
    assert.deepEqual(ackRequests(relay.requests), [2]);
  });

  it("message_expired leaves a command the phone already answered alone", async (t) => {
    const msgId = uuidv7();
    const relay = await pagedRelay(t, [page([system(1, "message_expired", { msg_id: msgId, seq: 1, undelivered_to: ["m_dev_1"] })])]);
    const s = await seeded(t, relay.url, { commands: { c_1: { to: "m_dev_1", version: 1, msg_id: msgId, state: "applied" } } });
    assert.equal((await run(["poll", "--once"], { home: s.home })).status, 0);
    assert.equal(loadState(s.home).commands.c_1.state, "applied");
  });

  it("message_expired expires a command left pending by a failed E10 the relay had stored", async (t) => {
    const msgId = uuidv7();
    const relay = await pagedRelay(t, [page([system(1, "message_expired", { msg_id: msgId, seq: 1, undelivered_to: ["m_dev_1"] })])]);
    const s = await seeded(t, relay.url, { commands: { c_1: { to: "m_dev_1", version: 1, msg_id: msgId, state: "pending" } } });
    assert.equal((await run(["poll", "--once"], { home: s.home })).status, 0);
    assert.equal(loadState(s.home).commands.c_1.state, "expired");
  });

  it("a held pair_pick is processed by the first poll after pair stored the answer: it confirms, sends confirmed, then opens the phone's data", async (t) => {
    const pages = [];
    const posted = [];
    const relay = await startRelay(t, (r) => {
      if (r.method === "GET") return pages.shift() ?? page([]);
      if (r.url === "/v1/acks") return json(200, { acked: 1, cursor: JSON.parse(r.body).up_to_seq });
      if (r.url === "/v1/messages") return posted.push(JSON.parse(r.body)), json(201, { seq: 9, msg_id: JSON.parse(r.body).msg_id });
      return null;
    });
    const s = await seeded(t, relay.url);
    const other = await generateKeys();
    const pick = await controlFrom(other, s.agent, 2, { v: 1, type: "pair_pick", choice: "012" }, "m_dev_2");
    const data = await syncFrom(other, s.agent, 3, { samples: [sample("steps", STEPS, "count")] }, "m_dev_2");
    pages.push(page([system(1, "member_joined", { member_id: "m_dev_2", device_name: "Second phone", public_key: other.pk }), pick]), page([pick, data]));
    assert.equal((await run(["poll", "--once"], { home: s.home })).status, 0);
    assert.deepEqual(ackRequests(relay.requests), [1]);
    updateState(s.home, state => Object.assign(state.members.m_dev_2, { answer: "012", pick_until: Date.now() + 900_000 }));
    const r = await run(["poll", "--once"], { home: s.home });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /seq 2: m_dev_2 picked the right code; confirmed\nseq 3: sync from m_dev_2: samples steps=1/);
    assert.deepEqual(ackRequests(relay.requests), [1, 3]);
    assert.equal(relay.requests.filter((q) => q.method === "GET").at(-1).url, "/v1/messages?limit=100");
    assert.deepEqual(posted.map((e) => [e.kind, e.recipients.map((x) => x.member_id)]), [["control", ["m_dev_2"]]]);
    assert.equal(await openEnvelope(posted[0], { hubId: HUB, memberId: "m_dev_2", sk: other.sk, registry: { m_agent_1: s.agent.pk }, kind: "control" }), '{"v":1,"type":"confirmed"}');
    assert.equal(loadState(s.home).members.m_dev_2.state, "confirmed");
    assert.equal(loadState(s.home).members.m_dev_2.answer, undefined);
  });

  it("uses and keeps a confirmation that pair saved while the page was being fetched", async (t) => {
    const other = await generateKeys();
    let s;
    let pending;
    const relay = await startRelay(t, (r) => {
      if (r.url === "/v1/acks") return json(200, { acked: 1, cursor: 1 });
      const state = loadState(s.home);
      state.members.m_dev_2.state = "confirmed";
      saveState(s.home, state);
      return page([pending]);
    });
    s = await seeded(t, relay.url);
    const state = loadState(s.home);
    state.members.m_dev_2 = { name: "Second phone", pk: other.pk, state: "joined" };
    saveState(s.home, state);
    pending = await syncFrom(other, s.agent, 1, {}, "m_dev_2");
    const r = await run(["poll", "--once"], { home: s.home });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /seq 1: sync from m_dev_2/);
    assert.deepEqual(ackRequests(relay.requests), [1]);
    assert.equal(loadState(s.home).members.m_dev_2.state, "confirmed");
  });

  it("keeps what pair and send-water saved while a message was being decrypted", async (t) => {
    const commands = { c_1: { to: "m_dev_1", version: 1, msg_id: uuidv7(), state: "sent" } };
    const s = await seeded(t, "http://127.0.0.1:9", { commands });
    const other = await generateKeys();
    const msg = await syncFrom(s.device, s.agent, 1, { acks: [{ command_id: "c_1", version: 1, status: "applied" }] });
    const handled = handleMessage(s.home, loadState(s.home), msg);
    const concurrent = loadState(s.home);
    concurrent.members.m_dev_2 = { name: "Second phone", pk: other.pk, state: "confirmed" };
    concurrent.commands.c_2 = { to: "m_dev_1", version: 1, msg_id: uuidv7(), state: "pending" };
    saveState(s.home, concurrent);
    await handled;
    const state = loadState(s.home);
    assert.equal(state.commands.c_1.state, "applied");
    assert.equal(state.commands.c_2?.state, "pending");
    assert.equal(state.members.m_dev_2?.state, "confirmed");
  });

  it("a malformed page exits 1 without acking", async (t) => {
    const relay = await pagedRelay(t, [json(200, { nope: true })]);
    const s = await seeded(t, relay.url);
    const r = await run(["poll", "--once"], { home: s.home });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /malformed message page/);
    assert.deepEqual(ackRequests(relay.requests), []);
  });

  it("a refused token exits 1 and preserves state.json", async (t) => {
    const relay = await pagedRelay(t, [json(401, { error: "invalid_token", message: "token is not valid" })]);
    const s = await seeded(t, relay.url);
    const file = join(s.home, "state.json");
    const before = readFileSync(file);
    const r = await run(["poll"], { home: s.home });
    assert.equal(r.status, 1);
    assert.deepEqual(readFileSync(file), before);
    assert.match(r.stderr, /invalid_token.*The relay refused this identity\. Stop, keep this home and tell the owner\./);
    assert.equal(relay.requests.length, 1);
  });
});

describe("retries", () => {
  function flaky(t, replies) {
    let i = 0;
    return startRelay(t, (r) => (r.url.startsWith("/v1/messages") ? (replies[i++] ?? page([])) : null));
  }

  it("retries a 429 once after Retry-After seconds", async (t) => {
    const relay = await flaky(t, [json(429, { error: "rate_limited", message: "slow down" }, { "retry-after": "1" }), page([])]);
    const s = await seeded(t, relay.url);
    const r = await run(["poll", "--once"], { home: s.home });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(relay.requests.length, 2);
    assert.ok(relay.requests[1].at - relay.requests[0].at >= 950, "waited for Retry-After");
  });

  it("Retry-After: 0 retries at once", async (t) => {
    const relay = await flaky(t, [json(503, { error: "internal_error", message: "x" }, { "retry-after": "0" }), page([])]);
    const s = await seeded(t, relay.url);
    assert.equal((await run(["poll", "--once"], { home: s.home })).status, 0);
    assert.equal(relay.requests.length, 2);
    assert.ok(relay.requests[1].at - relay.requests[0].at < 900);
  });

  it("waits 1 s when Retry-After is missing", async (t) => {
    const relay = await flaky(t, [json(429, { error: "rate_limited", message: "x", details: { retry_after_s: 0 } }), page([])]);
    const s = await seeded(t, relay.url);
    assert.equal((await run(["poll", "--once"], { home: s.home })).status, 0);
    assert.equal(relay.requests.length, 2);
    assert.ok(relay.requests[1].at - relay.requests[0].at >= 950);
  });

  it("retries only once", async (t) => {
    const busy = json(500, { error: "internal_error", message: "boom" }, { "retry-after": "0" });
    const relay = await flaky(t, [busy, busy, page([])]);
    const s = await seeded(t, relay.url);
    const r = await run(["poll", "--once"], { home: s.home });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /relay 500 internal_error: boom/);
    assert.equal(relay.requests.length, 2);
  });

  it("does not wait for a Retry-After above 60 s", async (t) => {
    const relay = await flaky(t, [json(429, { error: "rate_limited", message: "later" }, { "retry-after": "120" }), page([])]);
    const s = await seeded(t, relay.url);
    assert.equal((await run(["poll", "--once"], { home: s.home })).status, 1);
    assert.equal(relay.requests.length, 1);
  });

  it("does not retry an invalid poll request even with Retry-After", async (t) => {
    const relay = await flaky(t, [json(400, { error: "invalid_request", message: "no" }, { "retry-after": "0" }), page([])]);
    const s = await seeded(t, relay.url);
    assert.equal((await run(["poll", "--once"], { home: s.home })).status, 1);
    assert.equal(relay.requests.length, 1);
  });

  it("a 2xx that is not JSON is an error", async (t) => {
    const relay = await startRelay(t, () => ({ status: 200, json: undefined, headers: { "content-type": "text/plain" } }));
    const s = await seeded(t, relay.url);
    const r = await run(["poll", "--once"], { home: s.home });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /not JSON/);
  });
});

describe("send-water (E10)", () => {
  it("seals one dietary_water write for the phone only and records the command", async (t) => {
    const relay = await startRelay(t, (r, all) => (r.url === "/v1/messages" ? json(201, { seq: 40 + all.length, msg_id: JSON.parse(r.body).msg_id }) : null));
    const s = await seeded(t, relay.url);
    const r = await run(["send-water", "0.25", "--to", "m_dev_1"], { home: s.home });
    assert.equal(r.status, 0, r.stderr);
    assert.doesNotMatch(r.stdout, /0\.25/);
    const [req] = relay.requests;
    assert.equal(req.method, "POST");
    assert.equal(req.headers.authorization, `Bearer ${TOKEN}`);
    assert.equal(req.headers["content-type"], "application/json; charset=utf-8");
    const envelope = JSON.parse(req.body);
    assert.deepEqual(Object.keys(envelope).sort(), ["ciphertext", "created_at", "from", "kind", "msg_id", "nonce", "recipients", "v"]);
    assert.match(envelope.msg_id, /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.deepEqual(envelope.recipients.map((x) => x.member_id), ["m_dev_1"]);
    const inner = JSON.parse(await openEnvelope(envelope, { hubId: HUB, memberId: "m_dev_1", sk: s.device.sk, registry: { m_agent_1: s.agent.pk } }));
    const [command] = inner.commands;
    assert.match(command.start, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    assert.deepEqual(inner, {
      v: 1,
      type: "commands",
      commands: [{ command_id: "c_1", version: 1, op: "write", type: "dietary_water", value: 0.25, unit: "L", start: command.start, end: command.start }],
    });
    assert.deepEqual(loadState(s.home).commands.c_1, { to: "m_dev_1", version: 1, msg_id: envelope.msg_id, state: "sent", seq: 41 });
    assert.equal((await run(["send-water", "1", "--to", "m_dev_1"], { home: s.home })).status, 0);
    assert.deepEqual(Object.keys(loadState(s.home).commands), ["c_1", "c_2"]);
    const st = await run(["status"], { home: s.home });
    assert.match(st.stdout, /command c_1 v1 dietary_water to m_dev_1: sent/);
  });

  it("a retried E10 reuses the same envelope and msg_id", async (t) => {
    let calls = 0;
    const relay = await startRelay(t, () => (calls++ === 0 ? json(503, { error: "internal_error", message: "x" }, { "retry-after": "0" }) : json(201, { seq: 7 })));
    const s = await seeded(t, relay.url);
    const r = await run(["send-water", "0.5", "--to", "m_dev_1"], { home: s.home });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(relay.requests.length, 2);
    assert.equal(relay.requests[0].body, relay.requests[1].body);
  });

  it("keeps what poll saved while E10 was in flight", async (t) => {
    let s;
    const relay = await startRelay(t, () => {
      saveState(s.home, { ...loadState(s.home), last_seq: 5, acked_seq: 5 });
      return json(201, { seq: 6 });
    });
    s = await seeded(t, relay.url);
    const r = await run(["send-water", "0.5", "--to", "m_dev_1"], { home: s.home });
    assert.equal(r.status, 0, r.stderr);
    const state = loadState(s.home);
    assert.equal(state.last_seq, 5);
    assert.equal(state.acked_seq, 5);
    assert.equal(state.commands.c_1.state, "sent");
  });

  it("keeps an app ack that poll saved while E10 was in flight", async (t) => {
    let s;
    const relay = await startRelay(t, () => {
      const state = loadState(s.home);
      state.commands.c_1.state = "applied";
      saveState(s.home, state);
      return json(201, { seq: 6 });
    });
    s = await seeded(t, relay.url);
    const r = await run(["send-water", "0.5", "--to", "m_dev_1"], { home: s.home });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(loadState(s.home).commands.c_1.state, "applied");
  });

  it("a failed E10 leaves the command pending and exits 1", async (t) => {
    const relay = await startRelay(t, () => json(404, { error: "unknown_recipient", message: "recipient revoked" }));
    const s = await seeded(t, relay.url);
    const r = await run(["send-water", "0.5", "--to", "m_dev_1"], { home: s.home });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /unknown_recipient/);
    assert.equal(loadState(s.home).commands.c_1.state, "pending");
  });

  for (const deviceState of ["joined", "rejected", "revoked"]) {
    it(`refuses a ${deviceState} target with exit 2 and sends nothing`, async (t) => {
      const relay = await startRelay(t, () => null);
      const s = await seeded(t, relay.url, { deviceState });
      const r = await run(["send-water", "0.5", "--to", "m_dev_1"], { home: s.home });
      assert.equal(r.status, 2);
      assert.match(r.stderr, /m_dev_1 is not a confirmed device/);
      assert.equal(relay.requests.length, 0);
    });
  }

  it("refuses an unknown target", async (t) => {
    const relay = await startRelay(t, () => null);
    const s = await seeded(t, relay.url);
    assert.equal((await run(["send-water", "0.5", "--to", "m_dev_7"], { home: s.home })).status, 2);
  });
});

describe("state lock", () => {
  const sendRelay = (t) => startRelay(t, (r, all) => (r.url === "/v1/messages" ? json(201, { seq: all.length }) : null));
  const held = (file) => {
    writeFileSync(file, String(process.pid));
    const old = new Date(Date.now() - 60_000);
    utimesSync(file, old, old);
  };
  const orphaned = (file) => writeFileSync(file, String(spawnSync(process.execPath, ["-e", ""]).pid));

  it("waits while a running process holds the lock, however old it is, and releases it afterwards", async (t) => {
    const relay = await sendRelay(t);
    const s = await seeded(t, relay.url);
    const lock = join(s.home, "state.lock");
    held(lock);
    const sent = run(["send-water", "0.5", "--to", "m_dev_1"], { home: s.home });
    await new Promise((done) => setTimeout(done, 500));
    assert.equal(relay.requests.length, 0);
    assert.deepEqual(loadState(s.home).commands, {});
    unlinkSync(lock);
    const r = await sent;
    assert.equal(r.status, 0, r.stderr);
    assert.equal(loadState(s.home).commands.c_1.state, "sent");
    assert.deepEqual(readdirSync(s.home), ["state.json"]);
  });

  it("takes over a lock left by a killed process", async (t) => {
    const relay = await sendRelay(t);
    const s = await seeded(t, relay.url);
    orphaned(join(s.home, "state.lock"));
    const r = await run(["send-water", "0.5", "--to", "m_dev_1"], { home: s.home });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(loadState(s.home).commands.c_1.state, "sent");
    assert.deepEqual(readdirSync(s.home), ["state.json"]);
  });

  it("several waiters take over one orphaned lock without deleting each other's fresh lock", async (t) => {
    const relay = await sendRelay(t);
    const s = await seeded(t, relay.url);
    orphaned(join(s.home, "state.lock"));
    const results = await Promise.all(Array.from({ length: 6 }, () => run(["send-water", "0.5", "--to", "m_dev_1"], { home: s.home })));
    for (const r of results) assert.equal(r.status, 0, r.stderr);
    const { commands } = loadState(s.home);
    assert.deepEqual(Object.keys(commands).sort(), ["c_1", "c_2", "c_3", "c_4", "c_5", "c_6"]);
    assert.equal(new Set(Object.values(commands).map((c) => c.msg_id)).size, 6);
    assert.ok(Object.values(commands).every((c) => c.state === "sent"));
    assert.deepEqual(readdirSync(s.home), ["state.json"]);
  });

  it("leaves an orphaned lock alone while another waiter holds the claim on it", async (t) => {
    const relay = await sendRelay(t);
    const s = await seeded(t, relay.url);
    orphaned(join(s.home, "state.lock"));
    held(join(s.home, "state.lock.claim"));
    const sent = run(["send-water", "0.5", "--to", "m_dev_1"], { home: s.home });
    await new Promise((done) => setTimeout(done, 500));
    assert.equal(relay.requests.length, 0);
    assert.ok(existsSync(join(s.home, "state.lock")));
    unlinkSync(join(s.home, "state.lock.claim"));
    const r = await sent;
    assert.equal(r.status, 0, r.stderr);
    assert.equal(loadState(s.home).commands.c_1.state, "sent");
    assert.deepEqual(readdirSync(s.home), ["state.json"]);
  });

  it("fails closed, removing nothing, when a killed waiter left its claim beside the orphaned lock", async (t) => {
    const relay = await sendRelay(t);
    const s = await seeded(t, relay.url);
    orphaned(join(s.home, "state.lock"));
    orphaned(join(s.home, "state.lock.claim"));
    const r = await run(["send-water", "0.5", "--to", "m_dev_1"], { home: s.home });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /state\.lock\.claim was left by a process that is no longer running; remove it and retry/);
    assert.equal(relay.requests.length, 0);
    assert.deepEqual(loadState(s.home).commands, {});
    assert.deepEqual(readdirSync(s.home).sort(), ["state.json", "state.lock", "state.lock.claim"]);
  });

  const REUSED = `${process.pid} Thu Jan  1 00:00:00 1970`;
  const NO_IDENTITY = lockOwner(process.pid).endsWith(" ") && "this platform exposes no process start identity, so a running pid always counts as the owner";

  it("records a start identity beside the pid on platforms that expose one", { skip: !["darwin", "linux"].includes(process.platform) }, async (t) => {
    const s = await seeded(t, "http://127.0.0.1:9");
    const owner = lockOwner(process.pid);
    assert.match(owner, new RegExp(`^${process.pid} \\S`));
    assert.equal(lockOwner(process.pid), owner);
    assert.equal(lockOwner(spawnSync(process.execPath, ["-e", ""]).pid).endsWith(" "), true);
    let written;
    updateState(s.home, () => { written = readFileSync(join(s.home, "state.lock"), "utf8"); });
    assert.equal(written, owner);
    assert.deepEqual(readdirSync(s.home), ["state.json"]);
  });

  it("takes over a lock whose pid now belongs to a running process that started at another time", { skip: NO_IDENTITY }, async (t) => {
    const relay = await sendRelay(t);
    const s = await seeded(t, relay.url);
    writeFileSync(join(s.home, "state.lock"), REUSED);
    const r = await run(["send-water", "0.5", "--to", "m_dev_1"], { home: s.home });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(loadState(s.home).commands.c_1.state, "sent");
    assert.deepEqual(readdirSync(s.home), ["state.json"]);
  });

  for (const [title, owner] of [["a running owner whose start identity matches", () => lockOwner(process.pid)], ["a running owner whose lock records no start identity", () => `${process.pid} `]]) {
    it(`waits for ${title}`, async (t) => {
      const relay = await sendRelay(t);
      const s = await seeded(t, relay.url);
      const lock = join(s.home, "state.lock");
      writeFileSync(lock, owner());
      const sent = run(["send-water", "0.5", "--to", "m_dev_1"], { home: s.home });
      await new Promise((done) => setTimeout(done, 1500));
      assert.equal(relay.requests.length, 0);
      assert.deepEqual(loadState(s.home).commands, {});
      assert.equal(readFileSync(lock, "utf8"), owner());
      unlinkSync(lock);
      const r = await sent;
      assert.equal(r.status, 0, r.stderr);
      assert.equal(loadState(s.home).commands.c_1.state, "sent");
      assert.deepEqual(readdirSync(s.home), ["state.json"]);
    });
  }

  it("fails closed when the claim beside an orphaned lock names a reused pid", { skip: NO_IDENTITY }, async (t) => {
    const relay = await sendRelay(t);
    const s = await seeded(t, relay.url);
    orphaned(join(s.home, "state.lock"));
    writeFileSync(join(s.home, "state.lock.claim"), REUSED);
    const r = await run(["send-water", "0.5", "--to", "m_dev_1"], { home: s.home });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /state\.lock\.claim was left by a process that is no longer running; remove it and retry/);
    assert.equal(relay.requests.length, 0);
    assert.deepEqual(readdirSync(s.home).sort(), ["state.json", "state.lock", "state.lock.claim"]);
  });

  it("a holder whose lock was taken over does not delete the new holder's lock", async (t) => {
    const s = await seeded(t, "http://127.0.0.1:9");
    const lock = join(s.home, "state.lock");
    updateState(s.home, (state) => {
      unlinkSync(lock);
      writeFileSync(lock, "next-holder");
      state.last_seq = 7;
    });
    assert.equal(readFileSync(lock, "utf8"), "next-holder");
    assert.equal(loadState(s.home).last_seq, 7);
  });

  it("parallel send-water runs lose no command", async (t) => {
    const relay = await sendRelay(t);
    const s = await seeded(t, relay.url);
    const results = await Promise.all(Array.from({ length: 6 }, () => run(["send-water", "0.5", "--to", "m_dev_1"], { home: s.home })));
    for (const r of results) assert.equal(r.status, 0, r.stderr);
    const { commands } = loadState(s.home);
    assert.deepEqual(Object.keys(commands).sort(), ["c_1", "c_2", "c_3", "c_4", "c_5", "c_6"]);
    assert.equal(new Set(Object.values(commands).map((c) => c.msg_id)).size, 6);
    assert.ok(Object.values(commands).every((c) => c.state === "sent"));
    assert.deepEqual(readdirSync(s.home), ["state.json"]);
  });
});

describe("status", () => {
  it("shows hub, members with their confirmation state and last seq, without secrets", async (t) => {
    const relay = await startRelay(t, () => null);
    const s = await seeded(t, relay.url);
    const state = loadState(s.home);
    state.members.m_dev_2 = { name: "Other", pk: s.device.pk, state: "joined", proof: b64u(new Uint8Array(32).fill(9)) };
    state.last_seq = 12;
    saveState(s.home, state);
    secretsSeen.push(state.members.m_dev_2.proof);
    const r = await run(["status"], { home: s.home });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, new RegExp(`hub ${HUB}, this agent m_agent_1`));
    assert.match(r.stdout, /member m_dev_1 "Test iPhone": confirmed/);
    assert.match(r.stdout, /member m_dev_2 "Other": not confirmed/);
    assert.match(r.stdout, /last seq 12/);
    assert.equal(relay.requests.length, 0, "status is local");
  });
});

describe('diagnostics transport tolerance', () => {
  for (const diagnostics of [undefined, 'archive']) it(`authenticates and skips ${diagnostics ?? 'legacy'} diagnostics, persists ACK/cursor, then processes sync after reopen`, async t => {
    let message;
    const relay = await startRelay(t, r => {
      if (r.url.startsWith('/v1/messages?')) return page(message ? [message] : []);
      if (r.url === '/v1/acks') return json(200, { acked: 1, cursor: JSON.parse(r.body).up_to_seq });
    });
    const s = await seeded(t, relay.url);
    const marker = 'window_start';
    const envelope = await sealMarkedEnvelope({ hubId: HUB, from: 'm_dev_1', senderPrivateKey: b64uDecode(s.device.sk),
      recipients: [{ memberId: 'm_agent_1', publicKey: b64uDecode(s.agent.pk) }],
      plaintext: JSON.stringify(diagnosticsFixture()), diagnostics });
    message = { ...envelope, seq: 1 };
    const first = await run(['poll', '--once'], { home: s.home });
    assert.equal(first.status, 0);
    assert.match(first.stdout, /seq 1: skipped \(inner_invalid\)/);
    assert.equal((first.stdout + first.stderr).includes(marker), false);
    assert.equal((first.stdout + first.stderr).includes('a'.repeat(32)), false);
    assert.equal(loadState(s.home).last_seq, 1);
    assert.equal(loadState(s.home).acked_seq, 1);
    assert.deepEqual(ackRequests(relay.requests), [1]);
    message = await syncFrom(s.device, s.agent, 2, {});
    const second = await run(['poll', '--once'], { home: s.home });
    assert.equal(second.status, 0);
    assert.match(second.stdout, /seq 2: sync from m_dev_1/);
    assert.equal(loadState(s.home).last_seq, 2);
    assert.equal(loadState(s.home).acked_seq, 2);
    assert.deepEqual(ackRequests(relay.requests), [1, 2]);
    const fetches = relay.requests.filter(r => r.url.startsWith('/v1/messages?'));
    assert.equal(new URL(fetches[1].url, relay.url).searchParams.get('after'), null);
  });
});

for (const mode of ['added', 'stripped', 'wrong_inner', 'invalid', 'wrong_kind']) it(`diagnostics ${mode} is poison-ACKed without content output`, async t => {
  let message;
  const relay = await startRelay(t, r => {
    if (r.url.startsWith('/v1/messages?')) return page([message]);
    if (r.url === '/v1/acks') return json(200, { cursor: JSON.parse(r.body).up_to_seq });
  });
  const s = await seeded(t, relay.url);
  const body = mode === 'wrong_inner' ? { v: 1, type: 'sync', device: 'm_dev_1', samples: [], deleted: [], acks: [], more: false } : diagnosticsFixture();
  const envelope = await sealMarkedEnvelope({ hubId: HUB, from: 'm_dev_1', senderPrivateKey: b64uDecode(s.device.sk),
    recipients: [{ memberId: 'm_agent_1', publicKey: b64uDecode(s.agent.pk) }], plaintext: JSON.stringify(body), diagnostics: mode === 'added' ? undefined : 'archive' });
  if (mode === 'added') envelope.diagnostics = 'archive';
  if (mode === 'stripped') delete envelope.diagnostics;
  if (mode === 'invalid') envelope.diagnostics = null;
  if (mode === 'wrong_kind') envelope.kind = 'control';
  message = { ...envelope, seq: 1 };
  const result = await run(['poll', '--once'], { home: s.home });
  assert.equal(result.status, 0);
  const code = ['added', 'stripped'].includes(mode) ? 'hpke_open_failed' : mode === 'wrong_inner' ? 'inner_invalid' : 'malformed';
  assert.ok(result.stdout.includes(`seq 1: skipped (${code})`));
  assert.doesNotMatch(result.stdout + result.stderr, /window_start|archive_ref|sync from|aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/);
  assert.deepEqual(ackRequests(relay.requests), [1]);
  assert.equal(loadState(s.home).last_seq, 1);
  assert.equal(loadState(s.home).acked_seq, 1);
});

for (const mode of ['request', 'added', 'stripped', 'wrong_inner', 'invalid', 'dual']) it(`access ${mode} is authenticated/skipped and ACKed; sync works after reopen`, async t => {
  let message;
  const relay = await startRelay(t, r => {
    if (r.url.startsWith('/v1/messages?')) return page([message]);
    if (r.url === '/v1/acks') return json(200, { cursor: JSON.parse(r.body).up_to_seq });
  });
  const s = await seeded(t, relay.url), access = mode === 'request' ? 'request' : 'reply';
  const inner = mode === 'wrong_inner' ? { v: 1, type: 'pair_proof', proof: 'PRIVATE' } : { v: 1, type: `access_${access}`, request_ref: 'PRIVATE', reason: 'PRIVATE reason' };
  const e = await sealMarkedEnvelope({ hubId: HUB, from: 'm_dev_1', senderPrivateKey: b64uDecode(s.device.sk), recipients: [{ memberId: 'm_agent_1', publicKey: b64uDecode(s.agent.pk) }], kind: 'control', plaintext: JSON.stringify(inner), access: mode === 'added' ? undefined : access });
  if (mode === 'added') e.access = access;
  if (mode === 'stripped') delete e.access;
  if (mode === 'invalid') e.access = null;
  if (mode === 'dual') e.diagnostics = 'reply';
  message = { ...e, seq: 1 };
  const first = await run(['poll', '--once'], { home: s.home });
  assert.equal(first.status, 0);
  assert.equal((first.stdout + first.stderr).includes('PRIVATE'), false);
  assert.equal(loadState(s.home).acked_seq, 1);
  message = await syncFrom(s.device, s.agent, 2, {});
  const next = await run(['poll', '--once'], { home: s.home });
  assert.equal(next.status, 0); assert.match(next.stdout, /seq 2: sync from m_dev_1/);
  assert.equal(loadState(s.home).last_seq, 2); assert.deepEqual(ackRequests(relay.requests), [1, 2]);
});

const extendedAccessReply = JSON.parse(readFileSync(new URL('../../../protocol/test-vectors/envelopes.json', import.meta.url))).cases
  .find(c => c.name === 'access_reply_resolved_merged');
it("skips an authenticated extended access reply privately, ACKs and reopens for sync", async t => {
  let message;
  const relay = await startRelay(t, r => {
    if (r.url.startsWith('/v1/messages?')) return page([message]);
    if (r.url === '/v1/acks') return json(200, { cursor: JSON.parse(r.body).up_to_seq });
  });
  const s = await seeded(t, relay.url), before = loadState(s.home);
  const envelope = await sealMarkedEnvelope({ hubId: HUB, from: 'm_dev_1', senderPrivateKey: b64uDecode(s.device.sk),
    recipients: [{ memberId: 'm_agent_1', publicKey: b64uDecode(s.agent.pk) }], kind: 'control', access: 'reply', plaintext: extendedAccessReply.plaintext });
  message = { ...envelope, seq: 1 };
  const first = await run(['poll', '--once'], { home: s.home });
  assert.equal(first.status, 0); assert.doesNotMatch(first.stdout, /request_ref|merged_refs|next_available_at/);
  assert.equal(first.stderr, '');
  assert.equal(loadState(s.home).last_seq, 1); assert.equal(loadState(s.home).acked_seq, 1);
  assert.deepEqual(loadState(s.home).members, before.members); assert.deepEqual(loadState(s.home).commands, {});
  for (const field of ['request_ref', 'merged_into', 'merged_refs', 'next_available_at', 'read', 'write']) {
    assert.equal(Object.hasOwn(loadState(s.home), field), false);
  }
  message = await syncFrom(s.device, s.agent, 2, {});
  const next = await run(['poll', '--once'], { home: s.home });
  assert.equal(next.status, 0); assert.match(next.stdout, /seq 2: sync from m_dev_1/);
  assert.equal(loadState(s.home).last_seq, 2); assert.deepEqual(ackRequests(relay.requests), [1, 2]);
});
