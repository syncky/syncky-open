import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { waterCard } from "../src/actions.mjs";
import { DemoSession, HUB_STATE_MS, MAX_SAMPLES, PICK_WAIT_MS, POLL_MS } from "../src/session.mjs";
import { RELAY, stubRelay, until } from "./support/stub-relay.mjs";

const PICK_WINDOW_MS = 600_000 + 15 * 60_000;
const json = (status, body, headers = {}) => () => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });

const live = new Set();
afterEach(() => {
  for (const session of live) session.finish();
  live.clear();
});

async function started(options = {}, sessionOptions = {}) {
  const relay = await stubRelay(options);
  const sleeps = [];
  const session = new DemoSession({
    relay: RELAY,
    fetch: relay.fetch,
    sleep: (ms) => {
      sleeps.push(ms);
      return new Promise((done) => setImmediate(done));
    },
    onChange: (s) => {
      if (s.pairing?.uri) Object.assign(relay, { lastUri: s.pairing.uri, lastCode: s.pairing.code });
    },
    ...sessionOptions,
  });
  live.add(session);
  const running = session.start();
  return { relay, session, sleeps, running };
}

async function confirmed(options, sessionOptions) {
  const ctx = await started(options, sessionOptions);
  await until(() => ctx.session.state.phase === "confirmed", "confirmation");
  return ctx;
}

const sync = (extra) => ({ v: 1, type: "sync", device: "m_dev_1", samples: [], deleted: [], acks: [], more: false, ...extra });

describe('access control tolerance', () => {
  for (const access of ['request', 'reply']) it(`authenticates/skips ${access} and continues cursor/ACK/sync without content output`, async () => {
    const { relay, session } = await confirmed();
    await relay.phoneSends({ v: 1, type: `access_${access}`, reason: 'PRIVATE', read: ['PRIVATE'] }, 'control', { access });
    const seq = relay.seq;
    await until(() => relay.acked >= seq, 'access ACK');
    assert.equal(JSON.stringify(session.state).includes('PRIVATE'), false);
    await relay.phoneSends(sync({ samples: [{ uuid: 'after-access', type: 'steps', value: 1 }] }));
    await until(() => relay.acked >= seq + 1, 'later sync');
    assert.ok(session.state.samples.some(s => s.uuid === 'after-access'));
    await session.end();
  });
});

describe("DemoSession countdown", () => {
  for (const skew of [-86_400_000, 86_400_000]) {
    it(`ticks every second from the relay's expiry with client skew ${skew}`, async t => {
      t.mock.timers.enable({ apis: ["setInterval"] });
      const serverAt = Date.parse("2026-10-29T12:00:00Z");
      const expiresAt = serverAt + 3_552_000;
      let at = serverAt + skew;
      const { session } = await confirmed({ demoEndsAt: new Date(expiresAt).toISOString(), demoRemainingS: (expiresAt - serverAt) / 1000 }, { now: () => at });
      assert.equal(session.state.countdown, "Demo ends in 59:12");
      at += 1000;
      t.mock.timers.tick(1000);
      assert.equal(session.state.countdown, "Demo ends in 59:11");
      at += 71_000;
      t.mock.timers.tick(1000);
      assert.equal(session.state.countdown, "Demo ends in 58:00");
      await session.end();
    });
  }

  it("at 0:00 stops polling and clears secrets and samples into the End demo state, even offline", async t => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    let at = 0;
    const manual = await confirmed();
    await manual.session.end();
    const { relay, session, running } = await confirmed({ demoRemainingS: 1 }, { now: () => at });
    session.state.samples.push({ uuid: "sample" });
    session.state.commands.push({ id: "command" });
    relay.failOn["GET /v1/messages"] = [() => { throw new TypeError("offline"); }];
    await until(() => session.state.error !== null, "offline poll");
    at = 1000;
    t.mock.timers.tick(1000);
    assert.equal(session.state.countdown, "Demo ends in 00:00");
    assert.equal(session.state.phase, manual.session.state.phase);
    assert.equal(session.state.notice, manual.session.state.notice);
    assert.deepEqual(session.state.samples, []);
    assert.deepEqual(session.state.commands, []);
    assert.equal(session.state.phone, null);
    assert.equal(session.state.pairing, null);
    assert.equal(session.state.error, null);
    assert.equal(session.keys, null);
    assert.equal(session.token, null);
    await running;
    const calls = relay.calls.length;
    at += 60_000;
    t.mock.timers.tick(60_000);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(relay.calls.length, calls);
    assert.ok(!relay.calls.some(c => c.method === "DELETE"));
  });

  it("ignores an in-flight pairing response after 0:00", async t => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    let at = 0;
    let respond;
    const { session, running } = await started({ demoRemainingS: 1, failOn: {
      "GET /v1/pairings/p_BBBBBBBBBBBBBBBBBBBBBB": [() => new Promise(resolve => { respond = resolve; })],
    } }, { now: () => at });
    await until(() => respond !== undefined, "pending pairing");
    at = 1000;
    t.mock.timers.tick(1000);
    respond(json(200, { status: "completed", member_id: "m_dev_1" })());
    await running;
    assert.equal(session.state.phase, "ended");
    assert.equal(session.state.phone, null);
    assert.equal(session.keys, null);
  });

  it("still ends at 0:00 after a terminal polling error", async t => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    let at = 0;
    const { relay, session, running } = await confirmed({ demoRemainingS: 1 }, { now: () => at });
    relay.failOn["GET /v1/messages"] = [json(400, { error: "invalid_request" })];
    await until(() => session.state.phase === "error", "poll error");
    await running;
    assert.deepEqual(relay.calls.find(c => c.method === "DELETE" && c.path === "/v1/members/me")?.body, { purge: true });
    assert.equal(relay.agentGone, true);
    assert.ok(session.keys === null && session.token === null);
    at = 1000;
    t.mock.timers.tick(1000);
    assert.equal(session.state.phase, "ended");
    assert.equal(session.state.countdown, "Demo ends in 00:00");
    assert.equal(session.state.error, null);
    assert.equal(session.keys, null);
    assert.equal(session.token, null);
  });

  it("expires credentials after End during registration followed by a failed leave", async t => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    let at = 0;
    let respond;
    const relay = await stubRelay({ demoRemainingS: 1, failOn: {
      "DELETE /v1/members/me": [json(503, { error: "unavailable" })],
    } });
    const session = new DemoSession({ relay: RELAY, now: () => at, fetch: async (url, init) => {
      const response = await relay.fetch(url, init);
      return new URL(url).pathname === "/v1/agents/register" ? new Promise(resolve => { respond = () => resolve(response); }) : response;
    } });
    live.add(session);
    const running = session.start();
    await until(() => respond !== undefined, "pending registration");
    const ending = session.end();
    respond();
    await Promise.all([running, ending]);
    assert.equal(session.state.phase, "leave_failed");
    assert.ok(session.keys && session.token);
    assert.equal(relay.agentGone, false);
    assert.equal(session.state.countdown, "Demo ends in 00:01");
    assert.deepEqual(relay.calls.map(c => `${c.method} ${c.path}`), ["POST /v1/agents/register", "DELETE /v1/members/me"]);
    const calls = relay.calls.length;
    at = 1000;
    t.mock.timers.tick(1000);
    assert.equal(session.state.phase, "ended");
    assert.equal(session.state.countdown, "Demo ends in 00:00");
    assert.equal(session.state.error, null);
    assert.equal(session.keys, null);
    assert.equal(session.token, null);
    at += 60_000;
    t.mock.timers.tick(60_000);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(relay.calls.length, calls);
  });
});

describe("DemoSession hub state", () => {
  const reads = (relay) => relay.calls.filter((c) => c.path === "/v1/hub/state");

  it("reads E14 after registration and shows its state, reason, deadlines and complete notice in one line", async () => {
    const notice = `Maintenance: ${"x".repeat(480)}`;
    const { relay, session } = await started({ hubState: { state: "suspended", reason: "launch_ended", expires_at: "2026-11-01T00:00:00Z", deleting_at: "2026-12-01T00:00:00Z", notice, future_key: "ignored" } });
    await until(() => session.state.phase === "pairing", "pairing");
    assert.equal(relay.calls[1].method, "GET");
    assert.equal(relay.calls[1].path, "/v1/hub/state");
    assert.equal(relay.calls[1].headers.Authorization, relay.calls[2].headers.Authorization);
    assert.equal(session.state.hubState, `state: suspended · reason: launch_ended · expires_at: 2026-11-01T00:00:00Z · deleting_at: 2026-12-01T00:00:00Z · notice: ${notice}`);
    assert.equal(session.state.notice, null);
    await until(() => session.state.phase === "confirmed", "confirmation");
    await session.end();
  });

  it("refreshes once a minute while connected, independently of the 5 s message poll, and stops on End demo", async () => {
    let at = 0;
    const { relay, session, sleeps, running } = await confirmed({}, { now: () => at });
    assert.equal(reads(relay).length, 1);
    assert.equal(session.state.hubState, "state: active · reason: launch");
    relay.hubState = { state: "active", notice: "Updated notice" };
    for (at = POLL_MS; at < HUB_STATE_MS; at += POLL_MS) {
      const count = sleeps.length;
      await until(() => sleeps.length > count, "message poll");
      assert.equal(reads(relay).length, 1);
    }
    await until(() => session.state.hubState === "state: active · notice: Updated notice", "hub refresh");
    assert.equal(reads(relay).length, 2);
    await session.end();
    await running;
    at += HUB_STATE_MS;
    await session.checkHubState();
    assert.equal(reads(relay).length, 2);
  });

  it("ignores an E14 response arriving after End demo without creating a pairing", async () => {
    let respond;
    const { relay, session, running } = await started({ failOn: { "GET /v1/hub/state": [() => new Promise((resolve) => { respond = resolve; })] } });
    await until(() => respond !== undefined, "hub state request");
    await session.end();
    respond(json(200, { state: "active", reason: "launch" })());
    await running;
    assert.equal(session.state.phase, "ended");
    assert.equal(session.state.hubState, null);
    assert.ok(!relay.calls.some((c) => c.path === "/v1/pairings"));
  });

  for (const [label, hubState, expected] of [
    ["unknown values and keys", { state: "future_state", reason: "future_plan", new_key: "ignored" }, "state: future_state · reason: future_plan"],
    ["absent keys", {}, null],
    ["null response", null, null],
    ["wrong types and unset deadlines", { state: 7, reason: {}, expires_at: null, deleting_at: false, notice: [] }, null],
    ["multiline notice", { notice: "Update\nwith\u2028a\u202enotice" }, "notice: Update with a notice"],
  ]) {
    it(`tolerates ${label}`, async () => {
      const { session } = await confirmed({ hubState });
      assert.equal(session.state.hubState, expected);
      assert.equal(session.state.error, null);
      await session.end();
    });
  }

  for (const [label, failure] of [
    ["401", json(401, { error: "invalid_token" })],
    ["429", json(429, { error: "rate_limited" }, { "Retry-After": "7200" })],
    ["503", json(503, { error: "unavailable" })],
    ["invalid JSON", () => new Response("bad JSON", { status: 200 })],
    ["network error", () => Promise.reject(new TypeError("offline"))],
  ]) {
    it(`keeps pairing, polling and writes working through E14 ${label} at startup and on refresh`, async () => {
      let at = 0;
      const { relay, session, sleeps, running } = await confirmed({ failOn: { "GET /v1/hub/state": [failure] } }, { now: () => at });
      assert.equal(session.state.hubState, label === "429" ? "state: active · reason: launch" : null);
      if (label === "429") assert.ok(sleeps.includes(7_200_000));
      at = HUB_STATE_MS;
      await until(() => session.state.hubState === "state: active · reason: launch", "hub recovery");
      relay.failOn["GET /v1/hub/state"].push(failure);
      const count = sleeps.length;
      at += HUB_STATE_MS;
      await until(() => reads(relay).length === 3 && sleeps.length > count, "failed refresh");
      assert.equal(session.state.phase, "confirmed");
      if (label === "429") await until(() => session.state.error === null, "rate-limit recovery");
      assert.equal(session.state.error, null);
      assert.equal(session.state.hubState, "state: active · reason: launch");
      await session.write("water");
      await relay.phoneSends(sync({ acks: [{ command_id: "c_1", version: 1, status: "applied" }] }));
      await until(() => session.state.commands[0].state === "applied", "write acknowledgement");
      relay.hubState = { state: "active", reason: null, expires_at: null, deleting_at: null };
      at += HUB_STATE_MS;
      await until(() => session.state.hubState === "state: active", "later hub recovery");
      await session.end();
      await running;
    });
  }

  for (const startup of [true, false]) {
    for (const [label, header, details, ms] of [
      ["seconds", "7200", undefined, 7_200_000],
      ["HTTP-date", new Date(7_250_000).toUTCString(), undefined, 7_250_000],
      ["details", undefined, { retry_after_s: 7300 }, 7_300_000],
      ["fallback", "bad", undefined, POLL_MS],
    ]) {
      it(`honours E14 429 ${label} at ${startup ? "startup" : "refresh"} before any more pairing or message polls`, async () => {
        let at = 0;
        const waits = [];
        const retryAfter = label === "HTTP-date" ? new Date((startup ? 0 : HUB_STATE_MS) + ms).toUTCString() : header;
        const failure = json(429, { error: "rate_limited", details }, retryAfter === undefined ? {} : { "Retry-After": retryAfter });
        const { relay, session, running } = await started({ failOn: { "GET /v1/hub/state": startup ? [failure] : [] } }, {
          now: () => at,
          sleep: ms => new Promise(resolve => waits.push({ ms, resolve })),
        });
        let index = 0;
        if (!startup) {
          while (session.state.phase !== "confirmed") {
            await until(() => waits.length > index, "pairing wait");
            waits[index++].resolve();
          }
          await until(() => waits.length > index, "confirmed wait");
          at = HUB_STATE_MS;
          relay.failOn["GET /v1/hub/state"].push(failure);
          waits[index++].resolve();
        }
        await until(() => waits.length > index, "E14 retry wait");
        assert.equal(waits[index].ms, ms);
        assert.match(session.state.error ?? "", /asked to wait/);
        if (startup) assert.ok(!relay.calls.some(c => c.path.startsWith("/v1/pairings") || c.path.startsWith("/v1/messages")));
        const count = relay.calls.length;
        at += ms - 1;
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(relay.calls.length, count);
        if (startup) {
          at++;
          waits[index++].resolve();
          await until(() => waits.length > index, "resumed pairing");
          assert.equal(relay.calls.filter(c => c.path === "/v1/hub/state").length, 2);
          assert.equal(session.state.phase, "pairing");
        }
        await session.end();
        const endedCalls = relay.calls.length;
        waits[index].resolve();
        await running;
        assert.equal(relay.calls.length, endedCalls);
      });
    }
  }
});

describe("DemoSession pairing", () => {
  it("registers a demo hub, shows a v3 link without credentials and the code, and confirms the phone that picks its last group", async () => {
    const { relay, session } = await started();
    await until(() => session.state.phase === "pairing", "pairing");
    const register = relay.calls[0];
    assert.equal(register.path, "/v1/agents/register");
    assert.equal(register.body.demo, true);
    assert.equal(register.body.name, "Syncky browser demo");
    assert.deepEqual(relay.calls.find((c) => c.path === "/v1/pairings").body, { public: true });
    const { uri, code } = session.state.pairing;
    assert.match(uri, /^https:\/\/syncky\.app\/pair#v=3&r=relay\.example&h=hub_A{22}&p=p_B{22}&k=[\w-]{43}&n=Syncky%20browser%20demo$/);
    assert.match(code, /^\d{3} \d{3} \d{3}$/);
    await until(() => session.state.phase === "joined", "phone joined");
    assert.deepEqual(session.state.pairing, { code });
    assert.equal(session.pairing, null);
    await until(() => session.state.phase === "confirmed", "confirmation");
    assert.equal(session.state.pairing, null);
    assert.deepEqual(session.state.phone, { id: "m_dev_1", pk: relay.phoneKeys.pk, name: "iPhone" });
    assert.deepEqual(relay.phoneMessages, [{ kind: "control", inner: { v: 1, type: "confirmed" } }]);
    assert.ok(relay.acked >= 2, "the member_joined event and the pick are acked");
    assert.equal(relay.choices.length, 3);
    await session.end();
  });

  for (const [relayUrl, site] of [
    ["https://relay-alpha.syncky.app", "alpha.syncky.app"],
    ["https://relay.syncky.app", "syncky.app"],
  ]) it(`shows the short ${site} link once the relay stored its record, and the phone pairs through it`, async () => {
    const { relay, session } = await started({}, { relay: relayUrl });
    await until(() => session.state.phase === "pairing", "pairing");
    const { uri } = session.state.pairing;
    assert.match(uri, new RegExp(`^https://${site.replaceAll(".", "\\.")}/pair#v=3[\\w-]{22}$`));
    const record = relay.calls.find((c) => c.path === "/v1/pair-links").body;
    assert.deepEqual(Object.keys(record).sort(), ["agent_name", "fingerprint", "pairing_id", "salt"]);
    assert.equal(uri.slice(-22), record.fingerprint);
    await until(() => session.state.phase === "confirmed", "confirmation");
    await session.end();
  });

  for (const [label, options, relayUrl] of [
    ["the relay does not answer the short-link request to this origin", { pairLinks: false }, "https://relay-alpha.syncky.app"],
    ["the relay refuses the short-link record", { failOn: { "POST /v1/pair-links": [json(404, { error: "pairing_not_found" })] } }, "https://relay-alpha.syncky.app"],
    ["the relay has a port", {}, "https://relay-alpha.syncky.app:9443"],
    ["the relay is a local one", {}, "http://127.0.0.1:8790"],
  ]) it(`falls back to the long v3 link and still pairs when ${label}`, async () => {
    const { relay, session } = await started(options, { relay: relayUrl });
    await until(() => session.state.phase === "pairing", "pairing");
    const url = new URL(session.state.pairing.uri), params = new URLSearchParams(url.hash.slice(1));
    assert.equal(url.origin, relayUrl.includes("syncky.app") ? "https://alpha.syncky.app" : "https://syncky.app");
    assert.deepEqual([...params.keys()], ["v", "r", "h", "p", "k", "n", ...(relayUrl.startsWith("http://") ? ["s"] : [])]);
    assert.equal(params.get("r"), relayUrl.replace(/^https?:\/\//, ""));
    assert.equal(relay.calls.some((c) => c.path === "/v1/pair-links"), relayUrl === "https://relay-alpha.syncky.app");
    await until(() => session.state.phase === "confirmed", "confirmation");
    await session.end();
  });

  it("removes a phone that picks another code and offers a new pairing", async () => {
    const { relay, session } = await started({ pick: "wrong" });
    await until(() => session.state.phase === "phone_left", "rejection");
    assert.equal(session.state.pairing, null);
    assert.equal(session.state.phone, null);
    assert.ok(relay.calls.some((c) => c.method === "DELETE" && c.path === "/v1/members/m_dev_1"));
    assert.deepEqual(relay.phoneMessages, []);
    assert.match(session.state.notice, /wrong code/);
    await session.pairAgain();
    assert.equal(relay.calls.filter((c) => c.path === "/v1/pairings").length, 2);
    await session.end();
  });

  it("removes a phone whose right pick arrives after the pick window, even with a skewed browser clock", async () => {
    let at = 86_400_000;
    const waits = [];
    const { relay, session } = await started({ pick: "none" }, { now: () => at, sleep: () => new Promise((resolve) => waits.push(resolve)) });
    while (session.state.phase !== "joined") {
      await until(() => waits.length > 0 || session.state.phase === "joined", "poll sleep");
      waits.shift()?.();
    }
    await until(() => waits.length > 0, "poll sleep");
    at += PICK_WINDOW_MS + 1;
    await relay.phonePicks(session.state.pairing.code.slice(-3));
    waits.shift()();
    await until(() => session.state.phase === "phone_left", "late pick");
    assert.ok(relay.calls.some((c) => c.method === "DELETE" && c.path === "/v1/members/m_dev_1"));
    assert.deepEqual(relay.phoneMessages, []);
    assert.match(session.state.notice, /too late/);
    await session.end();
  });

  it("keeps waiting inside the pick window and removes a phone that never picks once it closes", async () => {
    let at = 0;
    const { relay, session } = await started({ pick: "none" }, { now: () => at });
    await until(() => session.state.phase === "joined", "phone joined");
    at = PICK_WINDOW_MS;
    const polls = () => relay.calls.filter((c) => c.path.startsWith("/v1/messages")).length;
    const before = polls();
    await until(() => polls() > before + 1, "polls inside the window");
    assert.equal(session.state.phase, "joined");
    at++;
    await until(() => session.state.phase === "phone_left", "window closed");
    assert.ok(relay.calls.some((c) => c.method === "DELETE" && c.path === "/v1/members/m_dev_1"));
    assert.match(session.state.notice, /did not receive a code pick/);
    assert.equal(session.state.pairing, null);
    await session.end();
  });

  it("confirms a right pick made in time even when sending the confirmation only succeeds after the window closed", async () => {
    let at = 0;
    const { relay, session } = await started({ pick: "none" }, { now: () => at });
    await until(() => session.state.phase === "joined", "phone joined");
    relay.failOn["POST /v1/messages"] = [() => { at = PICK_WINDOW_MS + 1; return json(503, { error: "unavailable" })(); }];
    await relay.phonePicks(session.state.pairing.code.slice(-3));
    await until(() => session.state.phase === "confirmed", "confirmation after the retry");
    assert.ok(!relay.calls.some((c) => c.method === "DELETE" && c.path === "/v1/members/m_dev_1"));
    await session.end();
  });

  it("ignores a malformed pick and confirms on the valid one that follows", async () => {
    const { relay, session } = await started({ pick: "none" });
    await until(() => session.state.phase === "joined", "phone joined");
    const answer = session.state.pairing.code.slice(-3);
    for (const inner of [{ v: 1, type: "pair_pick", choice: Number(answer) }, { v: 1, type: "pair_pick", choice: answer, extra: true }, { v: 1, type: "pair_proof", proof: "x" }]) await relay.phoneSends(inner, "control");
    const seq = relay.seq;
    await until(() => relay.acked >= seq, "malformed picks acked");
    assert.equal(session.state.phase, "joined");
    await relay.phonePicks(answer);
    await until(() => session.state.phase === "confirmed", "confirmation");
    await session.end();
  });

  it("keeps an expired pairing alive across a 429 and pairs on the next press", async () => {
    const { relay, session } = await started({ failOn: { [`GET /v1/pairings/p_${"B".repeat(22)}`]: [json(200, { status: "expired" })] } });
    await until(() => session.state.phase === "expired", "expiry");
    assert.equal(session.state.pairing, null);
    const expired = relay.lastUri;
    relay.failOn["POST /v1/pairings"] = [json(429, { error: "rate_limited" }, { "Retry-After": "17" })];
    await session.pairAgain();
    assert.equal(session.state.phase, "expired");
    assert.match(session.state.error, /17 s/);
    assert.equal(relay.agentGone, false);
    const again = session.pairAgain();
    session.pairAgain();
    await until(() => session.state.phase === "confirmed", "confirmation with the new link");
    assert.notEqual(relay.lastUri, expired);
    assert.equal(relay.calls.filter((c) => c.path === "/v1/pairings").length, 3);
    await session.end();
    await again;
  });

  it("stops with the relay's answer when it cannot make a public pairing", async () => {
    const { session, running } = await started({ failOn: { "POST /v1/pairings": [json(201, { pairing_id: `p_${"B".repeat(22)}`, pairing_token: `pt_${"C".repeat(43)}`, expires_at: "2026-10-28T00:10:00Z", hub_id: "hub_AAAAAAAAAAAAAAAAAAAAAA" })] } });
    await running;
    assert.equal(session.state.phase, "error");
    assert.match(session.state.error, /pairing_public_unsupported/);
  });

  it("holds data from a joined phone that has not picked the code, without acking it", async () => {
    const { relay, session } = await started({ pick: "none" });
    await until(() => session.state.phase === "joined", "phone joined");
    const code = session.state.pairing.code;
    await relay.phoneSends(sync({ samples: [{ uuid: "held", type: "step_count", value: 1, unit: "count" }] }));
    const held = relay.seq;
    const polls = () => relay.calls.filter((c) => c.path.startsWith("/v1/messages")).length;
    const before = polls();
    await until(() => polls() > before + 1, "polls while held");
    assert.ok(relay.acked < held);
    assert.deepEqual(session.state.samples, []);
    assert.equal(session.state.pairing.code, code);
    await session.end();
  });

  it("clears the code when the joined phone leaves before it picks", async () => {
    const { relay, session } = await started({ pick: "none" });
    await until(() => session.state.phase === "joined", "phone joined");
    assert.match(session.state.pairing.code, /^\d{3} \d{3} \d{3}$/);
    relay.queue.push({ seq: ++relay.seq, kind: "system", event: "member_revoked", body: { member_id: "m_dev_1" } });
    relay.joined = false;
    await until(() => session.state.phase === "phone_left", "phone left");
    assert.equal(session.state.pairing, null);
    assert.equal(session.state.phone, null);
    assert.deepEqual(relay.phoneMessages, []);
    await session.end();
  });

  for (const phase of ["expired", "phone_left"]) {
    it(`keeps one poller when New pairing code is clicked during the ${phase} sleep`, async () => {
      const waits = [];
      const { relay, session, running } = await started(phase === "expired" ? {
        failOn: { [`GET /v1/pairings/p_${"B".repeat(22)}`]: [json(200, { status: "expired" })] },
      } : {}, { sleep: ms => new Promise(resolve => waits.push({ ms, resolve })) });
      let index = 0;
      if (phase === "phone_left") {
        while (session.state.phase !== "confirmed") {
          await until(() => waits.length > index, "pairing wait");
          waits[index++].resolve();
        }
        await until(() => waits.length > index, "confirmed wait");
        relay.queue.push({ seq: ++relay.seq, kind: "system", event: "member_revoked", body: { member_id: "m_dev_1" } });
        relay.joined = false;
        waits[index++].resolve();
      }
      await until(() => session.state.phase === phase && waits.length > index, "old runner sleep");
      assert.equal(session.state.pairing, null);
      const polls = () => relay.calls.filter(c => c.method === "GET" && (c.path.startsWith("/v1/pairings/") || c.path.startsWith("/v1/messages"))).length;
      const before = polls();
      const again = session.pairAgain();
      await until(() => session.state.phase === "pairing", "new code");
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(polls(), before);
      assert.equal(waits.length, index + 1);
      for (let step = 1; step <= 3; step++) {
        waits[index++].resolve();
        await until(() => waits.length > index, "single poll");
        assert.equal(polls(), before + step);
      }
      assert.equal(session.state.phase, "confirmed");
      await session.write("water");
      await relay.phoneSends(sync({ samples: [{ uuid: "single", type: "mindful_session", value: "not_applicable" }], acks: [{ command_id: "c_1", status: "applied" }] }));
      const acks = relay.calls.filter(c => c.path === "/v1/acks").length;
      waits[index++].resolve();
      await until(() => waits.length > index, "single data poll");
      assert.equal(polls(), before + 4);
      assert.equal(session.state.samples.length, 1);
      assert.equal(session.state.commands[0].state, "applied");
      assert.equal(relay.calls.filter(c => c.path === "/v1/acks").length, acks + 1);
      await session.end();
      waits[index].resolve();
      await Promise.all([running, again]);
    });
  }
});

describe("DemoSession data and writes", () => {
  it("decrypts samples into rows, newest first, without keeping anything else", async () => {
    const { relay, session } = await confirmed();
    await relay.phoneSends(sync({
      samples: [
        { uuid: "u1", type: "step_count", value: 812, unit: "count", start: "2026-10-28T08:00:00Z", end: "2026-10-28T09:00:00Z", source: { app: "x", device: null } },
        { uuid: "u2", type: "sleep_analysis", value: "asleep_core", start: "2026-10-28T01:00:00Z", end: "2026-10-28T02:00:00Z", source: { app: "x", device: null } },
        { uuid: "u3", type: "workout", activity: "running", duration_s: 1800, start: "2026-10-28T07:00:00Z", end: "2026-10-28T07:30:00Z", source: { app: "x", device: null } },
        { uuid: "u4", type: "Bad Type!", start: 5 },
      ],
    }));
    await until(() => session.state.samples.length === 4, "samples");
    assert.deepEqual(session.state.samples, [
      { uuid: "u4", type: "unknown", time: "", value: "" },
      { uuid: "u3", type: "workout", time: "2026-10-28T07:00:00Z", value: "running, 30 min" },
      { uuid: "u2", type: "sleep_analysis", time: "2026-10-28T01:00:00Z", value: "asleep_core" },
      { uuid: "u1", type: "step_count", time: "2026-10-28T08:00:00Z", value: "812 count" },
    ]);
    await session.end();
  });

  it(`keeps at most ${MAX_SAMPLES} rows`, async () => {
    const { relay, session } = await confirmed();
    const samples = Array.from({ length: MAX_SAMPLES + 20 }, (_, i) => ({ uuid: `u${i}`, type: "step_count", value: i, unit: "count", start: "2026-10-28T08:00:00Z" }));
    await relay.phoneSends(sync({ samples }));
    await until(() => session.state.samples.length > 0, "samples");
    assert.equal(session.state.samples.length, MAX_SAMPLES);
    assert.equal(session.state.samples[0].uuid, `u${MAX_SAMPLES + 19}`);
    await session.end();
  });

  it("ignores a sync whose device is not the sender and an envelope it cannot open", async () => {
    const { relay, session } = await confirmed();
    await relay.phoneSends(sync({ device: "m_dev_2", samples: [{ uuid: "x", type: "step_count", value: 1, unit: "count" }] }));
    relay.queue.push({ seq: ++relay.seq, v: 1, kind: "data", from: "m_dev_1", msg_id: "x", recipients: [], nonce: "", ciphertext: "" });
    await until(() => relay.queue.length === 0, "acks");
    assert.deepEqual(session.state.samples, []);
    await session.end();
  });

  it("sends two quick water writes to the phone and shows applied and rejected acks", async () => {
    const { relay, session } = await confirmed();
    await Promise.all([session.write("water"), session.write("water")]);
    const [water, second] = relay.phoneMessages.slice(1).map((m) => m.inner.commands[0]).sort((a, b) => a.command_id.localeCompare(b.command_id));
    assert.deepEqual({ ...water, start: undefined, end: undefined }, { command_id: "c_1", version: 1, op: "write", type: "dietary_water", value: 0.25, unit: "L", start: undefined, end: undefined });
    assert.equal(water.start, water.end);
    assert.deepEqual(second, { ...water, command_id: "c_2", start: second.start, end: second.start });
    assert.deepEqual(session.state.commands.map((c) => c.state), ["sent", "sent"]);
    await relay.phoneSends(sync({ acks: [{ command_id: "c_1", version: 1, status: "applied" }, { command_id: "c_2", version: 1, status: "rejected", reason: "type_not_in_scope" }] }));
    await until(() => session.state.commands[0].state === "applied", "acks");
    assert.deepEqual(session.state.commands.filter((c) => !c.feature).map(({ state, reason }) => ({ state, reason })), [{ state: "applied", reason: undefined }, { state: "rejected", reason: "type_not_in_scope" }]);
    await session.end();
  });

  it("shows a write the relay refused with its wait, and marks an expired one", async () => {
    const { relay, session } = await confirmed();
    relay.failOn["POST /v1/messages"] = [json(429, { error: "rate_limited", message: "x" }, { "Retry-After": "240" })];
    await session.write("water");
    assert.deepEqual(session.state.commands.map(({ state, reason }) => ({ state, reason })), [{ state: "not_sent", reason: "rate_limited, retry in 240 s" }]);
    await session.write("water");
    const msgId = session.state.commands[1].msgId;
    relay.queue.push({ seq: ++relay.seq, v: 1, kind: "system", from: "relay", msg_id: "y", event: "message_expired", body: { msg_id: msgId, seq: 9, undelivered_to: ["m_dev_1"] } });
    await until(() => session.state.commands[1].state === "expired", "expiry");
    await session.write("nothing");
    assert.equal(session.state.commands.length, 2);
    await session.end();
  });

  for (const status of ["applied", "rejected"]) {
    for (const failure of ["network", "503", "invalid JSON"]) {
      it(`accepts a later ${status} ack after an accepted write loses its ${failure} response`, async () => {
        const { relay, session } = await confirmed();
        const fetch = session.fetchFn;
        session.fetchFn = async (url, init) => {
          const response = await fetch(url, init);
          if (init.method !== "POST" || new URL(url).pathname !== "/v1/messages") return response;
          if (failure === "network") throw new TypeError("offline");
          return failure === "503" ? json(503, { error: "unavailable" })() : new Response("bad JSON", { status: 201 });
        };
        await session.write("water");
        assert.equal(relay.phoneMessages.at(-1).inner.type, "commands");
        assert.equal(session.state.commands[0].state, "uncertain");
        await relay.phoneSends(sync({ acks: [{ command_id: "c_1", status, reason: "type_not_in_scope" }] }));
        await until(() => session.state.commands[0].state === status, "late write ack");
        assert.equal(session.state.commands[0].reason, status === "rejected" ? "type_not_in_scope" : undefined);
        await session.end();
      });
    }
  }

  it("keeps an applied ack that arrives before the lost write response fails", async () => {
    const { relay, session } = await confirmed();
    const fetch = session.fetchFn;
    let reject;
    session.fetchFn = async (url, init) => {
      const response = await fetch(url, init);
      if (init.method === "POST" && new URL(url).pathname === "/v1/messages") return new Promise((_, fail) => { reject = fail; });
      return response;
    };
    const writing = session.write("water");
    await until(() => reject !== undefined, "accepted write");
    await relay.phoneSends(sync({ acks: [{ command_id: "c_1", status: "applied" }] }));
    await until(() => session.state.commands[0].state === "applied", "early write ack");
    reject(new TypeError("offline"));
    await writing;
    assert.equal(session.state.commands[0].state, "applied");
    await session.end();
  });
});

describe("DemoSession polling and ending", () => {
  it("polls at the relay's demo floor once confirmed, faster while waiting for the pick, and honours Retry-After", async () => {
    const { relay, session, sleeps } = await confirmed();
    assert.ok(sleeps.includes(PICK_WAIT_MS));
    sleeps.length = 0;
    await until(() => sleeps.length >= 2, "two polls");
    assert.deepEqual(sleeps.slice(0, 2), [POLL_MS, POLL_MS]);
    relay.failNext.push(json(429, { error: "rate_limited", message: "x" }, { "Retry-After": "3" }));
    await until(() => sleeps.includes(3000), "the relay's wait");
    assert.match(session.state.error ?? "", /wait 3 s/);
    await until(() => session.state.error === null, "recovery");
    await session.end();
  });

  it("retries on a network error or 5xx and stops on any other refusal", async () => {
    const { relay, session, running } = await confirmed();
    relay.failNext.push(() => Promise.reject(new TypeError("offline")), json(503, { error: "unavailable", message: "x" }));
    await until(() => relay.failNext.length === 0 && session.state.error === null, "recovery");
    relay.failNext.push(json(400, { error: "invalid_request", message: "x" }));
    await until(() => session.state.phase === "error", "stop");
    await running;
    assert.equal(session.state.error, "The relay refused the demo (invalid_request).");
    assert.deepEqual(relay.calls.find(c => c.method === "DELETE" && c.path === "/v1/members/me")?.body, { purge: true });
    assert.equal(relay.agentGone, true);
    assert.ok(session.keys === null && session.token === null);
  });

  for (const route of ["GET /v1/messages", "POST /v1/acks"]) {
    for (const status of [400, 403]) {
      it(`leaves with purge after ${route} refuses with ${status}`, async () => {
        const { relay, session, running } = await confirmed();
        relay.failOn[route] = [json(status, { error: "invalid_request" })];
        await relay.phoneSends(sync({}));
        await running;
        assert.equal(session.state.phase, "error");
        const leave = relay.calls.find(c => c.method === "DELETE" && c.path === "/v1/members/me");
        assert.deepEqual(leave?.body, { purge: true });
        assert.equal(leave.keepalive, true);
        assert.equal(relay.agentGone, true);
        assert.ok(session.keys === null && session.token === null);
      });
    }
  }

  for (const registration of [true, false]) {
    it(`leaves after an invalid ${registration ? "registration countdown" : "message page"} response`, async () => {
      const { relay, session, running } = await started(registration ? { demoRemainingS: -1 } : {
        failOn: { "GET /v1/messages": [json(200, { messages: null })] },
      });
      await running;
      assert.equal(session.state.phase, "error");
      assert.match(session.state.error, /invalid_response/);
      assert.deepEqual(relay.calls.find(c => c.method === "DELETE" && c.path === "/v1/members/me")?.body, { purge: true });
      assert.equal(relay.agentGone, true);
      assert.ok(session.keys === null && session.token === null);
    });
  }

  for (const [label, failure] of [
    ["network error", () => Promise.reject(new TypeError("offline"))],
    ["503", json(503, { error: "unavailable" })],
  ]) {
    it(`keeps a terminal error and drops credentials after a best-effort leave fails with ${label}`, async () => {
      const { relay, session, running } = await confirmed();
      let respond;
      const keys = session.keys;
      const token = session.token;
      relay.failOn["DELETE /v1/members/me"] = [() => new Promise(resolve => { respond = () => resolve(failure()); })];
      relay.failOn["GET /v1/messages"] = [json(400, { error: "invalid_request" })];
      await until(() => respond !== undefined, "pending error cleanup");
      assert.equal(session.stopped, true);
      assert.ok(session.keys === keys && session.token === token);
      respond();
      await running;
      assert.equal(session.state.phase, "error");
      assert.equal(session.state.error, "The relay refused the demo (invalid_request).");
      assert.deepEqual(relay.calls.find(c => c.method === "DELETE" && c.path === "/v1/members/me")?.body, { purge: true });
      assert.ok(session.keys === null && session.token === null);
    });
  }

  it("End demo leaves the hub with purge, drops the keys and stops polling", async () => {
    const { relay, session, running } = await confirmed();
    await session.end();
    await running;
    const leave = relay.calls.find((c) => c.method === "DELETE" && c.path === "/v1/members/me");
    assert.deepEqual(leave.body, { purge: true });
    assert.equal(session.state.phase, "ended");
    assert.equal(session.keys, null);
    assert.equal(session.token, null);
    const count = relay.calls.length;
    await new Promise((done) => setTimeout(done, 20));
    assert.equal(relay.calls.length, count);
    await session.end();
    assert.equal(relay.calls.length, count);
  });

  for (const failure of [() => Promise.reject(new TypeError("offline")), json(503, { error: "unavailable" }), json(429, { error: "rate_limited" }, { "Retry-After": "3" })]) {
    it("retains credentials and shows a failed End demo so the user can retry", async () => {
      const { relay, session, running } = await confirmed();
      const keys = session.keys;
      const token = session.token;
      relay.failOn["DELETE /v1/members/me"] = [failure];
      await session.end();
      await running;
      assert.equal(relay.agentGone, false);
      assert.equal(session.state.phase, "leave_failed");
      assert.match(session.state.error, /End demo.*retry/);
      assert.equal(session.state.notice, null);
      assert.ok(session.keys === keys && session.token === token);
      const count = relay.calls.length;
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(relay.calls.length, count);
      await session.end();
      assert.equal(relay.agentGone, true);
      assert.equal(session.state.phase, "ended");
      assert.equal(session.state.error, null);
      assert.equal(session.token, null);
      assert.equal(session.keys, null);
    });
  }

  for (const [leaveFails, demoRemainingS] of [[false, 3600], [true, 3600], [false, -1], [true, -1]]) {
    it(`revokes a late registration after End demo${demoRemainingS < 0 ? " with an invalid countdown" : ""}${leaveFails ? " and retains it if leave fails" : ""}`, async () => {
      const relay = await stubRelay({ demoRemainingS });
      let respond;
      const session = new DemoSession({ relay: RELAY, fetch: async (url, init) => {
        const response = await relay.fetch(url, init);
        return new URL(url).pathname === "/v1/agents/register" ? new Promise(resolve => { respond = () => resolve(response); }) : response;
      } });
      live.add(session);
      const running = session.start();
      await until(() => respond !== undefined, "pending registration");
      if (leaveFails) relay.failOn["DELETE /v1/members/me"] = [json(503, { error: "unavailable" })];
      const ending = session.end();
      assert.equal(session.state.phase, "ending");
      respond();
      await Promise.all([running, ending]);
      assert.equal(relay.calls.filter(c => c.method === "DELETE" && c.path === "/v1/members/me").length, 1);
      assert.ok(!relay.calls.some(c => c.path === "/v1/pairings" || c.path === "/v1/hub/state"));
      if (leaveFails) {
        assert.equal(session.state.phase, "leave_failed");
        assert.ok(session.token && session.keys);
        await session.end();
      }
      assert.equal(relay.agentGone, true);
      assert.equal(session.state.phase, "ended");
      assert.equal(session.token, null);
      assert.equal(session.keys, null);
    });
  }

  for (const stopped of [false, true]) {
    it(`leaves with a keepalive request when the tab goes away${stopped ? " after stopping" : ""}`, async () => {
      const { relay, session } = await confirmed();
      session.stopped = stopped;
      const unloading = session.leaveOnUnload();
      await until(() => relay.agentGone, "leave");
      const leave = relay.calls.find((c) => c.method === "DELETE");
      assert.equal(leave.keepalive, true);
      assert.deepEqual(leave.body, { purge: true });
      session.leaveOnUnload();
      assert.equal(relay.calls.filter((c) => c.method === "DELETE").length, 1);
      await unloading;
      assert.ok(session.token === null);
    });
  }

  for (const [label, failure] of [
    ["429", json(429, { error: "rate_limited" }, { "Retry-After": "3" })],
    ["network error", () => Promise.reject(new TypeError("offline"))],
    ["503", json(503, { error: "unavailable" })],
  ]) {
    it(`finishes End demo when its in-flight registration fails with ${label}`, async () => {
      let respond;
      const { relay, session, running } = await started({ failOn: {
        "POST /v1/agents/register": [() => new Promise(resolve => { respond = () => resolve(failure()); })],
      } });
      await until(() => respond !== undefined, "pending registration");
      const ending = session.end();
      assert.equal(session.state.phase, "ending");
      respond();
      await Promise.all([running, ending]);
      assert.equal(session.state.phase, "ended");
      assert.equal(session.state.error, null);
      assert.ok(session.keys === null && session.token === null);
      assert.deepEqual(relay.calls.map(c => `${c.method} ${c.path}`), ["POST /v1/agents/register"]);
      await session.end();
      assert.equal(session.state.phase, "ended");
      assert.equal(relay.calls.length, 1);
    });
  }

  it("ends when the relay ended the hub (401), and shows that the phone left", async () => {
    const { relay, session } = await confirmed();
    relay.queue.push({ seq: ++relay.seq, v: 1, kind: "system", from: "relay", msg_id: "z", event: "member_revoked", body: { member_id: "m_dev_1", revoked_by: "m_dev_1", self: true } });
    relay.joined = false;
    await until(() => session.state.phase === "phone_left", "phone left");
    relay.agentGone = true;
    await session.pairAgain();
    assert.equal(session.state.phase, "error");
    assert.deepEqual(relay.calls.find(c => c.method === "DELETE" && c.path === "/v1/members/me")?.body, { purge: true });
    assert.ok(session.keys === null && session.token === null);
    const second = await confirmed();
    second.relay.agentGone = true;
    await until(() => second.session.state.phase === "ended", "end");
    assert.match(second.session.state.notice, /Demo ended/);
  });

  it("explains a registration the relay limited", async () => {
    const relay = await stubRelay();
    relay.failNext.push(json(429, { error: "rate_limited", message: "x" }, { "Retry-After": "1800" }));
    const session = new DemoSession({ relay: RELAY, fetch: relay.fetch });
    await session.start();
    assert.equal(session.state.phase, "error");
    assert.equal(session.state.error, "The relay refused the demo (rate_limited). Try again in 30 min.");
  });

  it("sends no cookie and asks the browser not to cache", async () => {
    const { relay, session } = await confirmed();
    await session.end();
    assert.ok(relay.calls.every((c) => c.headers.Cookie === undefined));
  });
});

describe("DemoSession Retry-After deadlines", () => {
  const epoch = Date.parse("2026-10-29T12:00:00Z");
  for (const [label, header, details, seconds] of [
    ["seconds", "7200", undefined, 7200],
    ["long seconds", "100000", undefined, 100000],
    ["HTTP-date", new Date(epoch + 7250_000).toUTCString(), undefined, 7250],
    ["details", undefined, { retry_after_s: 7300 }, 7300],
    ["malformed header with details", "nonsense", { retry_after_s: 7400 }, 7400],
    ["header priority", "7500", { retry_after_s: 1 }, 7500],
  ]) {
    it(`waits the full ${label} deadline and End demo prevents another poll`, async () => {
      let at = epoch;
      let polls = 0;
      const waits = [];
      const session = new DemoSession({ relay: RELAY, now: () => at,
        fetch: async () => {
          polls++;
          return json(429, { error: "rate_limited", details }, header === undefined ? {} : { "Retry-After": header })();
        },
        sleep: ms => new Promise(resolve => waits.push({ ms, resolve })),
      });
      live.add(session);
      session.state.phase = "confirmed";
      const running = session.run();
      await until(() => waits.length === 1, "retry wait");
      assert.equal(waits[0].ms, seconds * 1000);
      at += seconds * 1000 - 1;
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(polls, 1);
      await session.end();
      at++;
      waits[0].resolve();
      await running;
      assert.equal(polls, 1);
    });
  }

  for (const header of [undefined, "nonsense", "-1", "1.5"]) {
    it(`uses bounded increasing backoff for ${header ?? "absent"} Retry-After and resumes after the deadline`, async () => {
      let at = epoch;
      let polls = 0;
      const waits = [];
      const session = new DemoSession({ relay: RELAY, now: () => at,
        fetch: async () => ++polls <= 6
          ? json(429, { error: "rate_limited", details: { retry_after_s: -1 } }, header === undefined ? {} : { "Retry-After": header })()
          : json(200, { messages: [], next_after: 0, has_more: false, undelivered: [], agent_activity: [], agent_activity_as_of: new Date(at).toISOString() })(),
        sleep: ms => new Promise(resolve => waits.push({ ms, resolve })),
      });
      live.add(session);
      session.state.phase = "confirmed";
      const running = session.run();
      for (const [i, ms] of [5000, 10000, 20000, 40000, 60000, 60000].entries()) {
        await until(() => waits.length === i + 1, "backoff");
        assert.equal(waits[i].ms, ms);
        assert.equal(polls, i + 1);
        at += ms;
        waits[i].resolve();
      }
      await until(() => waits.length === 7, "successful page");
      assert.equal(waits[6].ms, POLL_MS);
      assert.equal(session.state.error, null);
      await session.end();
      waits[6].resolve();
      await running;
      assert.equal(polls, 7);
    });
  }

  it("keeps a long Retry-After beyond the browser timer range without an early poll", async t => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: epoch });
    let polls = 0;
    const seconds = 3_000_000;
    const session = new DemoSession({ relay: RELAY,
      fetch: async () => ++polls === 1
        ? json(429, { error: "rate_limited" }, { "Retry-After": String(seconds) })()
        : json(200, { messages: [], has_more: false })(),
    });
    live.add(session);
    session.state.phase = "confirmed";
    const running = session.run();
    await new Promise(resolve => setImmediate(resolve));
    t.mock.timers.tick(2_147_483_647);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(polls, 1);
    t.mock.timers.tick(seconds * 1000 - 2_147_483_647 - 1);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(polls, 1);
    t.mock.timers.tick(1);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(polls, 2);
    await session.end();
    t.mock.timers.tick(POLL_MS);
    await running;
    assert.equal(polls, 2);
  });

  it("accepts E11 activity keys without changing the pick, pagination, acknowledgement or the 5 s cadence", async () => {
    const relay = await stubRelay();
    const baseFetch = relay.fetch;
    relay.fetch = async (url, init) => {
      const response = await baseFetch(url, init);
      if (init.method !== "GET" || new URL(url).pathname !== "/v1/messages" || !response.ok) return response;
      const page = await response.json();
      const messages = page.messages.slice(0, 1);
      return json(200, { ...page, messages, next_after: messages.at(-1)?.seq ?? page.next_after,
        has_more: page.messages.length > 1, undelivered: [], agent_activity: [], agent_activity_as_of: new Date(epoch).toISOString() })();
    };
    const waits = [];
    const session = new DemoSession({ relay: RELAY, fetch: relay.fetch,
      sleep: ms => { waits.push(ms); return new Promise(resolve => setImmediate(resolve)); },
      onChange: state => { if (state.pairing?.uri) Object.assign(relay, { lastUri: state.pairing.uri, lastCode: state.pairing.code }); },
    });
    live.add(session);
    const running = session.start();
    await until(() => session.state.phase === "confirmed" && relay.acked >= 2, "paged pick and acks");
    await until(() => waits.includes(POLL_MS), "demo cadence");
    assert.equal(relay.phoneMessages[0].inner.type, "confirmed");
    assert.ok(relay.calls.filter(call => call.method === "GET" && call.path.startsWith("/v1/messages")).every(call => !call.path.includes("poll_interval_s")));
    await session.end();
    await running;
  });
});

describe("Demo actions", () => {
  async function receive(relay, inner) {
    await relay.phoneSends(inner);
    const seq = relay.queue.at(-1).seq;
    await until(() => relay.acked >= seq, "phone reply");
  }

  const ack = (relay, command, status = "applied", detail) => receive(relay, sync({
    acks: [{ command_id: command.command_id, version: 1, status, ...(detail && { reason: "invalid", detail }) }],
  }));

  const result = (relay, command, reason, version = 1) => receive(relay, {
    v: 1, type: "home_result", command_id: command.command_id, version,
    ...(reason ? { failed: { index: 1, reason } } : { decided: "auto", results: [{ position: 1 }] }),
  });

  const snapshot = (relay, command, widgets, truncated = false) => receive(relay, {
    v: 1, type: "home_result", command_id: command.command_id, version: 1, decided: "auto", results: [],
    home: widgets && {
      revision: "a".repeat(22), showing: null, layouts: [], schedule: { on: false, default: null, rules: [] },
      tiles: widgets.map((widget) => ({ widget, size: "compact" })), ...(truncated && { truncated }),
    },
  });

  async function checkHome(relay, index = 1) {
    const command = await sent(relay, index, "home");
    assert.deepEqual(command.changes, [{ op: "status" }]);
    return command;
  }

  async function sent(relay, index, feature) {
    await until(() => relay.phoneMessages[index], "command delivery");
    const { inner, kind, feature: tag } = relay.phoneMessages[index];
    assert.equal(kind, "data");
    assert.equal(tag, feature);
    assert.equal(inner.v, 1);
    assert.equal(inner.type, "commands");
    assert.equal(inner.commands.length, 1);
    const [command] = inner.commands;
    assert.equal(command.version, 1);
    assert.match(command.command_id, /^[A-Za-z0-9_.:-]{1,64}$/);
    assert.equal(command.op, feature ? "action" : "write");
    assert.equal(command.type, feature ?? "dietary_water");
    if (feature === "card") {
      const { card } = command;
      assert.equal(card.schema, 1);
      assert.ok(card.title && card.summary && Number.isSafeInteger(card.revision));
      assert.ok(Number.isFinite(Date.parse(card.generated_at)));
    }
    return command;
  }

  it("confirms first and keeps polling through a 503 until the identical version envelope arrives", async () => {
    const { relay, session } = await started();
    await until(() => session.state.phase === "joined", "join");
    const fetch = session.fetchFn;
    const posts = [];
    session.fetchFn = (url, init) => {
      if (init.method === "POST" && url.endsWith("/v1/messages")) {
        posts.push(init.body);
        if (posts.length === 2) return json(503, { error: "unavailable" })();
      }
      return fetch(url, init);
    };
    await until(() => relay.agentInfo.length, "agent info");
    assert.equal(session.state.phase, "confirmed");
    assert.equal(relay.phoneMessages[0].inner.type, "confirmed");
    assert.equal(posts.length, 3);
    assert.equal(posts[1], posts[2]);
    assert.deepEqual(relay.agentInfo, [{ kind: "control", inner: { v: 1, type: "agent_info", version: "1.0.0" } }]);
    await receive(relay, sync({}));
    assert.equal(posts.length, 3);
  });

  it("keeps the newer value when an earlier message arrives again under a new number", async () => {
    const { relay, session } = await confirmed();
    const steps = { type: "steps", unit: "count", stat: "sum", start: "1970-01-01T00:00:00Z", end: "1970-01-01T00:15:00Z", value: 4 };
    await relay.phoneSends(sync({ samples: [{ uuid: "one", type: "weight", value: 1 }], summaries: [steps] }));
    const earlier = relay.queue.at(-1);
    await until(() => relay.acked >= earlier.seq, "the first message");
    await receive(relay, sync({ summaries: [{ ...steps, value: 6 }] }));
    const repeated = ++relay.seq;
    relay.queue.push({ ...earlier, seq: repeated });
    await until(() => relay.acked >= repeated, "the repeated message");
    assert.equal(session.state.samples.find((row) => row.type === "steps").value, 6);
    assert.equal(session.state.samples.filter((row) => row.uuid === "one").length, 1);
  });

  it("replaces a summary for the same interval, ignores malformed changes and removes only the zeroed row", async () => {
    const { relay, session } = await confirmed();
    const start = new Date(0).toISOString().replace(".000", "");
    const end = new Date(900_000).toISOString().replace(".000", "");
    const steps = { type: "steps", unit: "count", stat: "sum", start, end, value: 4 };
    const energy = { ...steps, type: "active_energy", unit: "kcal" };
    await receive(relay, sync({ summaries: [steps, energy] }));
    await receive(relay, sync({ summaries: [{ ...steps, value: 6 }, { ...steps, value: "bad" }, null, { ...steps, end: "bad" }] }));
    assert.deepEqual(session.state.samples.map(({ key, ...row }) => row), [{ ...steps, value: 6 }, energy]);
    await receive(relay, sync({ summaries: [{ ...steps, value: 0 }, { ...steps, type: "distance", value: 0 }] }));
    assert.deepEqual(session.state.samples.map((row) => row.type), [energy.type]);
  });

  it("rounds progress above the goal without capping the total", () => {
    const [total, progress] = waterCard(Array(9).fill(0)).compact;
    assert.equal(Number(total.value), 2250);
    assert.equal(progress.items[0].value, 113);
  });

  it("counts only applied glasses once and starts a fresh total after re-pairing", async () => {
    const { relay, session } = await confirmed();
    await session.write("water");
    const write = await sent(relay, 1);
    await ack(relay, write, "awaiting_user");
    assert.equal(session.state.commands[0].state, "awaiting_user");
    await session.write("water");
    await ack(relay, await sent(relay, 2), "rejected", "declined");
    await ack(relay, write);
    await ack(relay, write);
    const first = await sent(relay, 3, "card");
    assert.equal(first.card.id, "water");
    assert.equal(first.card.compact.length, 3);
    assert.ok(first.card.expanded.length > first.card.compact.length);
    const { label, ...goal } = first.card.compact[1].items[0];
    assert.equal(typeof label, "string");
    assert.deepEqual(goal, { value: 13, max: 100, unit: "%" });
    assert.equal(Number(first.card.compact[0].value), 250);
    await ack(relay, first);
    await session.write("water");
    await ack(relay, await sent(relay, 4));
    const next = await sent(relay, 5, "card");
    assert.equal(next.card.expanded[1].items[0].value, 25);
    assert.ok(next.card.revision > first.card.revision);
    await ack(relay, next);
    assert.equal(session.state.commands.length, 5);
    relay.joined = false;
    relay.queue.push({ seq: ++relay.seq, kind: "system", event: "member_revoked", body: { member_id: "m_dev_1" } });
    await until(() => session.state.phase === "phone_left", "departure");
    session.pairAgain();
    await until(() => session.state.phase === "confirmed", "next phone");
    await session.write("water");
    const fresh = await sent(relay, 7);
    assert.notEqual(fresh.command_id, write.command_id);
    await ack(relay, fresh);
    const reset = await sent(relay, 8, "card");
    assert.equal(reset.card.compact[1].items[0].value, 13);
    await ack(relay, reset);
    assert.equal(session.state.commands.length, 2);
  });

  it("sends a water card without a second request to place it on Home", async () => {
    const at = Date.parse("2026-10-29T12:00:00Z");
    const { relay, session } = await confirmed({ demoEndsAt: new Date(at + 3_600_000).toISOString() }, { now: () => at });
    await session.write("water");
    await ack(relay, await sent(relay, 1));
    await ack(relay, await sent(relay, 2, "card"));
    assert.deepEqual(session.state.commands.map(c => c.feature), [undefined, "card"]);
    assert.equal(relay.phoneMessages.length, 3);
  });

  it("counts two quick glasses even when the phone applies them in reverse order without a separate placement question", async () => {
    const { relay, session } = await confirmed();
    await Promise.all([session.write("water"), session.write("water")]);
    const writes = session.state.commands.slice().reverse();
    await receive(relay, sync({ acks: writes.map(({ id }) => ({ command_id: id, status: "applied" })) }));
    const cards = await Promise.all([sent(relay, 3, "card"), sent(relay, 4, "card")]);
    assert.ok(cards[1].card.revision > cards[0].card.revision);
    assert.deepEqual(cards.map((c) => c.card.compact[1].items[0].value), [13, 25]);
    await ack(relay, cards[1]);
    await ack(relay, cards[0]);
    assert.equal(session.state.commands.length, 4);
    assert.ok(session.state.commands.every((c) => c.state === "applied"));
  });

  const waitsToRetry = (session, button) => session.state.commands.some((c) => c.button === button && c.state === "queued" && c.retryAt);

  it("retries throttled follow-ups with the current total and no duplicate writes or placements", async () => {
    let now = Date.now();
    const { relay, session } = await confirmed({}, { now: () => now });
    await session.write("water");
    relay.failOn["POST /v1/messages"] = [json(429, { error: "rate_limited" }, { "Retry-After": "12" })];
    await ack(relay, await sent(relay, 1));
    await until(() => waitsToRetry(session, "water"), "queued retry");
    now += 11_999;
    await session.write("water");
    await ack(relay, await sent(relay, 2));
    assert.equal(session.state.commands.length, 3);
    now++;
    const card = await sent(relay, 3, "card");
    assert.equal(card.card.compact[1].items[0].value, 25);
    await ack(relay, card);
    await session.write("demo");
    const demo = await sent(relay, 4, "card");
    relay.failOn["POST /v1/messages"] = [json(429, { error: "rate_limited" }, { "Retry-After": "3" })];
    await ack(relay, demo);
    await until(() => waitsToRetry(session, "demo"), "placement retry");
    await session.write("home");
    now += 3000;
    const placement = await sent(relay, 5, "home");
    assert.equal(placement.changes[0].widget, "card:demo");
    await ack(relay, placement);
    const check = await checkHome(relay, 6);
    relay.failOn["POST /v1/messages"] = [json(429, { error: "rate_limited" }, { "Retry-After": "2" })];
    await snapshot(relay, check, ["steps"]);
    await until(() => waitsToRetry(session, "home"), "Sleep retry");
    now += 2000;
    assert.equal((await sent(relay, 7, "home")).changes[0].widget, "sleep");
    assert.equal(session.state.commands.length, 7);
  });

  it("waits for the earlier Home decision and sends repeated Steps presses only once", async () => {
    const { relay, session } = await confirmed();
    await session.write("demo");
    await ack(relay, await sent(relay, 1, "card"));
    const placement = await sent(relay, 2, "home");
    await session.write("home");
    await ack(relay, placement, "awaiting_user");
    await session.write("home");
    assert.deepEqual(session.state.commands.filter((c) => c.button === "home").map((c) => c.state), ["queued"]);
    assert.equal(relay.phoneMessages.length, 3);
    await ack(relay, placement, "rejected", "declined");
    const check = await checkHome(relay, 3);
    await session.write("home");
    await snapshot(relay, check, []);
    const steps = await sent(relay, 4, "home");
    await session.write("home");
    await ack(relay, steps);
    assert.equal(steps.changes[0].widget, "steps");
    assert.equal(session.state.commands.length, 4);
  });

  it("retries disabled features on valid changes, forgets removed placements and respects declines", async () => {
    const { relay, session } = await confirmed();
    const report = (...actions) => receive(relay, sync({ actions }));
    const placed = () => session.state.commands.filter((c) => c.widget && c.state === "applied" && !c.removed).map((c) => c.widget);
    await report();
    await session.write("water");
    await ack(relay, await sent(relay, 1));
    await ack(relay, await sent(relay, 2, "card"), "rejected", "action_off");
    await report("card");
    await ack(relay, await sent(relay, 3, "card"));
    await session.write("demo");
    await ack(relay, await sent(relay, 4, "card"));
    await ack(relay, await sent(relay, 5, "home"), "rejected", "action_off");
    await report("card", "home");
    await ack(relay, await sent(relay, 6, "home"));
    await report("home", "home");
    assert.deepEqual(placed(), ["card:demo"]);
    await report("home");
    assert.deepEqual(placed(), []);
    await report("card");
    await session.write("demo");
    await ack(relay, await sent(relay, 7, "card"));
    await ack(relay, await sent(relay, 8, "home"), "rejected", "action_off");
    await report("card", "home");
    await ack(relay, await sent(relay, 9, "home"), "rejected", "declined_by_user");
    await report("card");
    await report("card", "home");
    assert.equal(session.state.commands.length, 9);
  });

  it("removes a deleted glass permanently and refreshes the card without a last entry", async () => {
    const { relay, session } = await confirmed();
    await session.write("water");
    const write = await sent(relay, 1);
    await ack(relay, write);
    const first = await sent(relay, 2, "card");
    await ack(relay, write, "deleted_by_user");
    const { card } = await sent(relay, 3, "card");
    assert.ok(card.revision > first.card.revision);
    assert.equal(card.compact[1].items[0].value, 0);
    assert.equal(card.compact.length, 2);
    await ack(relay, write);
    assert.equal(session.state.commands[0].state, "deleted_by_user");
    assert.equal(session.state.commands.length, 3);
  });

  for (const dated of [false, true]) {
    it(`keeps water logged when the relay refuses the card ${dated ? "until opening" : "without a date"}`, async () => {
      const { relay, session } = await confirmed();
      await session.write("water");
      const write = await sent(relay, 1);
      const feature = "card";
      const date = "2027-01-04T00:00:00Z";
      relay.failOn["POST /v1/messages"] = [json(403, { error: "feature_off", details: { feature, ...(dated && { not_before: date }) } })];
      await ack(relay, write);
      await until(() => session.state.commands.at(-1).state === "not_sent", "relay refusal");
      const last = session.state.commands.at(-1);
      assert.equal(last.feature, feature);
      assert.equal(last.reason, "feature_off");
      assert.equal(last.opens, dated ? Date.parse(date) : undefined);
      assert.ok(session.state.commands.slice(0, -1).every((c) => c.state === "applied"));
      await session.write("water");
      assert.equal(session.state.commands.at(-1).state, "sent");
    });
  }

  for (const ackFirst of [true, false]) {
    it(`adds only Sleep when Steps is present (ack first: ${ackFirst})`, async () => {
      const { relay, session } = await confirmed();
      await session.write("home");
      const check = await checkHome(relay);
      if (ackFirst) await ack(relay, check);
      await snapshot(relay, check, ["steps"]);
      const sleep = await sent(relay, 2, "home");
      assert.deepEqual(sleep.changes, [{ op: "add", widget: "sleep", size: "expanded" }]);
      await ack(relay, sleep);
      if (!ackFirst) await ack(relay, check);
      await snapshot(relay, check, ["steps"]);
      assert.equal(session.state.commands.length, 2);
    });
  }

  it("skips placement when both widgets are present", async () => {
    const { relay, session } = await confirmed();
    await session.write("home");
    const check = await checkHome(relay);
    await snapshot(relay, check, ["sleep", "steps"]);
    await ack(relay, check);
    assert.deepEqual(session.state.commands.map((c) => c.state), ["both_present"]);
  });

  it("releases the queue on ack alone and ignores a snapshot after a manual fallback", async () => {
    const { relay, session } = await confirmed();
    await session.write("home");
    const check = await checkHome(relay);
    await session.write("demo");
    await ack(relay, await sent(relay, 2, "card"));
    assert.equal(session.state.commands.at(-1).state, "queued");
    await ack(relay, check);
    const placement = await sent(relay, 3, "home");
    assert.equal(session.state.commands[0].state, "waiting_snapshot");
    await session.write("home");
    await ack(relay, placement);
    const steps = await sent(relay, 4, "home");
    assert.equal(steps.changes[0].widget, "steps");
    await ack(relay, steps);
    await snapshot(relay, check, ["steps"]);
    assert.equal(session.state.commands.length, 4);
  });

  for (const refusal of ["paused", "action_off", "cards_off", "plan_required", "feature_off"]) {
    it(`handles a status refusal with ${refusal}`, async () => {
      const { relay, session } = await confirmed();
      await session.write("home");
      const check = await checkHome(relay);
      await ack(relay, check, "rejected", refusal);
      assert.equal(session.state.commands[0].detail, refusal);
      if (refusal === "paused") {
        assert.equal((await sent(relay, 2, "home")).changes[0].widget, "steps");
      } else {
        assert.equal(session.state.commands.length, 1);
      }
    });
  }

  for (const date of [undefined, "2027-01-04T00:00:00Z"]) {
    it(`stops on a disabled Home check ${date ? "with" : "without"} an opening date`, async () => {
      const { relay, session } = await confirmed();
      relay.failOn["POST /v1/messages"] = [json(403, { error: "feature_off", details: { feature: "home", not_before: date } })];
      await session.write("home");
      assert.equal(session.state.commands.length, 1);
      const [check] = session.state.commands;
      assert.equal(check.state, "not_sent");
      assert.equal(check.reason, "feature_off");
      assert.equal(check.opens, date && Date.parse(date));
    });
  }

  it("retries a throttled check once before adding Steps", async () => {
    let now = Date.now();
    const { relay, session } = await confirmed({}, { now: () => now });
    relay.failOn["POST /v1/messages"] = [json(429, { error: "rate_limited" }, { "Retry-After": "2" })];
    await session.write("home");
    await session.write("home");
    assert.equal(session.state.commands[0].retryAt, now + 2000);
    now += 2000;
    await snapshot(relay, await checkHome(relay), []);
    assert.equal((await sent(relay, 2, "home")).changes[0].widget, "steps");
    assert.equal(session.state.commands.length, 2);
  });

  it("falls back to Steps without a snapshot", async () => {
    const { relay, session } = await confirmed();
    await session.write("home");
    await snapshot(relay, await checkHome(relay));
    assert.equal((await sent(relay, 2, "home")).changes[0].widget, "steps");
  });

  it("tries Sleep once after a refused Steps ack and matching result, even if a late approval prompt arrives", async () => {
    const { relay, session } = await confirmed();
    await session.write("home");
    await snapshot(relay, await checkHome(relay), ["sleep"], true);
    const steps = await sent(relay, 2, "home");
    assert.deepEqual(steps.changes, [{ op: "add", widget: "steps", size: "expanded" }]);
    await ack(relay, steps, "rejected", "refused");
    await result(relay, steps, "already_on_home", 2);
    assert.equal(session.state.commands.length, 2);
    await result(relay, steps, "already_on_home");
    const sleep = await sent(relay, 3, "home");
    assert.deepEqual(sleep.changes, [{ op: "add", widget: "sleep", size: "expanded" }]);
    await result(relay, sleep, "already_on_home");
    await ack(relay, sleep, "awaiting_user");
    await ack(relay, sleep, "rejected", "refused");
    assert.equal(session.state.commands.length, 3);
    assert.equal(session.state.commands[2].detail, "already_on_home");
  });

  for (const ackFirst of [true, false]) {
    it(`places a single compact emoji widget and changes the emoji (ack first: ${ackFirst})`, async () => {
      const { relay, session } = await confirmed();
      await session.write("demo");
      const first = await sent(relay, 1, "card");
      assert.equal(first.card.id, "demo");
      for (const size of ["compact", "expanded"]) assert.deepEqual(first.card[size], [{ t: "value", value: first.card.summary }]);
      await ack(relay, first);
      const home = await sent(relay, 2, "home");
      assert.deepEqual(home.changes, [{ op: "add", widget: "card:demo", first: true, size: "compact" }]);
      if (ackFirst) await ack(relay, home);
      await result(relay, home);
      if (!ackFirst) await ack(relay, home);
      await ack(relay, home, "awaiting_user");
      assert.equal(session.state.commands[1].state, "applied");
      await session.write("demo");
      const next = await sent(relay, 3, "card");
      assert.notEqual(next.card.summary, first.card.summary);
      assert.ok(next.card.revision > first.card.revision);
      await ack(relay, next);
      assert.equal(session.state.commands.length, 3);
    });
  }
});
