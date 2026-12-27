import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { b64u, buildPairUri, envelopeAad, generateKeys, openEnvelope, publicPairCode, sealEnvelope, shortPairLink, unb64u, uuidTime, uuidv7 } from "../src/protocol.mjs";

const vectors = (name) => JSON.parse(readFileSync(new URL(`../../../protocol/test-vectors/${name}.json`, import.meta.url), "utf8"));
const keys = vectors("keys");
const HUB = "hub_AAAAAAAAAAAAAAAAAAAAAA";
const registryOf = (...names) => Object.fromEntries(names.map((n) => [keys[n].member_id, keys[n].pk]));

async function rejects(promise, code) {
  await assert.rejects(promise, (err) => {
    assert.equal(err.code, code, err.message);
    return true;
  });
}

describe("envelopes.json", () => {
  const { cases } = vectors("envelopes");
  it("binds the feature when sealing a labelled data envelope", async () => {
    const c = cases.find(({ envelope }) => envelope.feature && !envelope.wake);
    const { from, feature, msg_id: msgId } = c.envelope;
    const [{ member_id, key }] = c.recipients;
    const options = { hubId: c.hub_id, from, feature, msgId, sk: keys[c.sender].sk, plaintext: c.plaintext, recipients: [{ member_id, pk: keys[key].pk }] };
    const envelope = await sealEnvelope(options);
    assert.equal(envelopeAad(c.hub_id, msgId, from, envelope.kind, undefined, undefined, envelope.feature), c.aad);
    const receiver = { hubId: c.hub_id, memberId: member_id, sk: keys[key].sk, registry: registryOf(c.sender) };
    assert.equal(await openEnvelope(envelope, receiver), c.plaintext);
    await rejects(openEnvelope({ ...envelope, feature: "home" }, receiver), "hpke_open_failed");
    await rejects(sealEnvelope({ ...options, kind: "control" }), "invalid_input");
  });

  for (const c of cases) {
    it(`${c.name}: every recipient opens it to the exact inner bytes`, async () => {
      assert.equal(envelopeAad(c.hub_id, c.envelope.msg_id, c.envelope.from, c.envelope.kind, c.envelope.diagnostics, c.envelope.access, c.envelope.feature, c.envelope.wake), c.aad);
      for (const r of c.recipients) {
        const text = await openEnvelope(c.envelope, { hubId: c.hub_id, memberId: r.member_id, sk: keys[r.key].sk, registry: registryOf(c.sender), kind: c.envelope.kind });
        assert.equal(text, c.plaintext);
      }
    });
  }
});

describe("envelopes-negative.json", () => {
  const { cases } = vectors("envelopes-negative");
  it("has cases", () => assert.ok(cases.length >= 16));
  for (const c of cases) {
    it(`${c.name}: rejected with ${c.expect}`, async () => {
      await rejects(openEnvelope(c.envelope, { hubId: c.hub_id, memberId: keys[c.receiver].member_id, sk: keys[c.receiver].sk, registry: c.registry, kind: c.envelope.kind }), c.expect);
    });
  }
});

describe("seal and open", () => {
  it("round-trips data and control envelopes and binds the kind", async () => {
    for (const kind of ["data", "control"]) {
      const plaintext = kind === "data" ? '{"v":1,"type":"commands","commands":[]}' : '{"v":1,"type":"confirmed"}';
      const e = await sealEnvelope({ hubId: HUB, from: "m_agent_1", sk: keys.agent.sk, recipients: [{ member_id: keys.dev1.member_id, pk: keys.dev1.pk }], plaintext, kind });
      assert.deepEqual(Object.keys(e), ["v", "msg_id", "kind", "from", "created_at", "recipients", "nonce", "ciphertext"]);
      assert.match(e.created_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
      const me = { hubId: HUB, memberId: keys.dev1.member_id, sk: keys.dev1.sk, registry: registryOf("agent") };
      assert.equal(await openEnvelope(e, { ...me, kind }), plaintext);
      assert.equal(await openEnvelope({ ...e, seq: 42, future: true }, { ...me, kind }), plaintext);
      await rejects(openEnvelope({ ...e, kind: kind === "data" ? "control" : "data" }, { ...me, kind: kind === "data" ? "control" : "data" }), "hpke_open_failed");
    }
  });

  for (const [diagnostics, kind, type] of [["request", "control", "diagnostics_request"], ["reply", "control", "diagnostics_reply"], ["archive", "data", "diagnostics"]]) {
    it(`round-trips ${diagnostics} with canonical fields and ordered AAD suffixes`, async () => {
      const plaintext = JSON.stringify({ v: 1, type });
      const e = await sealEnvelope({ hubId: HUB, from: keys.agent.member_id, sk: keys.agent.sk, recipients: [{ member_id: keys.dev1.member_id, pk: keys.dev1.pk }], plaintext, kind, diagnostics });
      assert.deepEqual(Object.keys(e), ["v", "msg_id", "kind", "diagnostics", "from", "created_at", "recipients", "nonce", "ciphertext"]);
      assert.equal(e.diagnostics, diagnostics);
      assert.equal(envelopeAad(HUB, e.msg_id, e.from, kind, diagnostics), `syncky-v1|${HUB}|${e.msg_id}|${e.from}${kind === "control" ? "|control" : ""}|diagnostics=${diagnostics}`);
      const me = { hubId: HUB, memberId: keys.dev1.member_id, sk: keys.dev1.sk, registry: registryOf("agent"), kind };
      assert.equal(await openEnvelope(e, me), plaintext);
      const delivered = { ...e, seq: 42, future: {}, recipients: e.recipients.map(r => ({ ...r, future: true })) };
      assert.equal(await openEnvelope(delivered, me), plaintext);
      const stripped = { ...e };
      delete stripped.diagnostics;
      await rejects(openEnvelope(stripped, me), "hpke_open_failed");
    });

    it(`rejects authenticated ${diagnostics} with a mismatched or invalid inner`, async () => {
      for (const plaintext of ['{"v":1,"type":"sync"}', JSON.stringify({ v: 2, type }), "null", "not json"]) {
        const e = await sealEnvelope({ hubId: HUB, from: keys.agent.member_id, sk: keys.agent.sk, recipients: [{ member_id: keys.dev1.member_id, pk: keys.dev1.pk }], plaintext, kind, diagnostics });
        await rejects(openEnvelope(e, { hubId: HUB, memberId: keys.dev1.member_id, sk: keys.dev1.sk, registry: registryOf("agent"), kind }), "inner_invalid");
      }
    });
  }

  it("rejects invalid marker values and kind combinations before opening or sealing", async () => {
    for (const kind of ["data", "control"]) {
      const e = vectors("envelopes").cases.find(c => c.envelope.kind === kind && !Object.hasOwn(c.envelope, "diagnostics")).envelope;
      for (const diagnostics of [undefined, null, "", "unknown", true, 1, [], {}, ...(kind === "data" ? ["request", "reply"] : ["archive"])]) {
        await rejects(openEnvelope({ ...e, diagnostics }, { kind }), "malformed");
        if (diagnostics !== undefined) await rejects(sealEnvelope({ kind, diagnostics }), "invalid_input");
      }
    }
    for (const kind of ["system", "", null]) {
      await rejects(openEnvelope({ v: 1, kind, msg_id: "m", from: "f" }, { kind }), "malformed");
      await rejects(sealEnvelope({ kind }), "invalid_input");
    }
  });

  it("generates distinct 32-byte keys", async () => {
    const [a, b] = [await generateKeys(), await generateKeys()];
    assert.equal(unb64u(a.sk, 32).length, 32);
    assert.notEqual(a.pk, b.pk);
  });
});

describe("pair-codes.json", () => {
  const cases = vectors("pair-codes").cases.filter((c) => c.version === 3);
  it("has v3 cases", () => assert.ok(cases.length >= 3));
  for (const c of cases) {
    it(`${c.name}: shown groups and the three choices`, async () => {
      assert.deepEqual(await publicPairCode(c.hub_id, c.pairing_id, c.agent_public_key), { shown: c.shown, choices: c.choices });
    });
  }
});

const v3Input = vectors("pair-uris").cases.find((c) => c.name === "build_v3_https").input;

describe("pair-links.json", () => {
  for (const c of vectors("pair-links").cases) {
    it(`${c.name}: ${c.fingerprint === undefined ? "no short link" : "short link and record"}`, async () => {
      const agent_name = Array.isArray(c.agent_name) ? String.fromCharCode(...c.agent_name) : c.agent_name;
      const relay_base = c.site === undefined || c.site === "syncky.app" ? "https://relay.syncky.app" : `https://relay-${c.site.replace(/\.syncky\.app$/, "")}.syncky.app`;
      const link = await shortPairLink({ ...c, relay_base, agent_name }, c.salt);
      if (c.fingerprint === undefined) return assert.equal(link, null);
      assert.deepEqual(link, { uri: c.uri, record: { pairing_id: c.pairing_id, agent_name, salt: c.salt, fingerprint: c.fingerprint } });
    });
  }
  for (const relay_base of ["http://relay.syncky.app", "https://relay.syncky.app:9443", "https://relay.example.test", "http://127.0.0.1:8790"]) {
    it(`${relay_base} gets no short link`, async () => assert.equal(await shortPairLink({ ...v3Input, relay_base }), null));
  }
});

describe("pair-uris.json", () => {
  const cases = vectors("pair-uris").cases.filter((c) => c.input && c.name.startsWith("build_v3"));
  it("has v3 build cases", () => assert.ok(cases.length >= 1));
  for (const c of cases.filter((c) => c.input.url_scheme == null)) it(`build ${c.name}`, () => assert.equal(buildPairUri(c.input), c.uri));
  it("refuses to build a link without a v3 pairing id", () => {
    assert.throws(() => buildPairUri({ ...v3Input, pairing_id: undefined }), { code: "invalid_input" });
  });
  for (const [relay_base, site] of [
    ["https://relay.syncky.app", "syncky.app"],
    ["https://RELAY-ALPHA.SYNCKY.APP:443", "alpha.syncky.app"],
    ["http://relay-beta.syncky.app:8790", "beta.syncky.app"],
    ["https://relay-alpha.syncky.app.example", "syncky.app"],
    ["http://127.0.0.1:8790", "syncky.app"],
  ]) it(`${relay_base} pairs on ${site} with no credential in the link`, () => {
    const url = new URL(buildPairUri({ ...v3Input, relay_base }));
    assert.equal(url.origin, `https://${site}`); assert.equal(url.pathname, "/pair"); assert.equal(url.search, "");
    const params = new URLSearchParams(url.hash.slice(1));
    assert.deepEqual([...params.keys()], ["v", "r", "h", "p", "k", "n", ...(relay_base.startsWith("http://") ? ["s"] : [])]);
    assert.equal(params.get("v"), "3");
    assert.equal(params.get("r"), relay_base.replace(/^https?:\/\//, ""));
  });
});

describe("encodings", () => {
  it("base64url is strict", () => {
    const bytes = Uint8Array.from({ length: 33 }, (_, i) => i * 7);
    assert.deepEqual(unb64u(b64u(bytes)), bytes);
    for (const bad of ["AAA=", "A", "AB", "AA+A", "AA/A", "A A", 7]) assert.throws(() => unb64u(bad), { code: "malformed" });
    assert.throws(() => unb64u(b64u(bytes), 32), { code: "malformed" });
  });

  it("uuidv7 carries the time and the version bits", () => {
    const id = uuidv7(1_700_000_000_123);
    assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.equal(uuidTime(id), 1_700_000_000_123);
  });
});


describe("access marker authentication", () => {
  for (const access of ["request", "reply"]) it(`authenticates ${access}, rejects tampering, dual markers and mismatched inners`, async () => {
    const plaintext = JSON.stringify({ v: 1, type: `access_${access}` });
    const make = extra => sealEnvelope({ hubId: HUB, from: keys.agent.member_id, sk: keys.agent.sk, recipients: [{ member_id: keys.dev1.member_id, pk: keys.dev1.pk }], kind: "control", access, plaintext, ...extra });
    const me = { hubId: HUB, memberId: keys.dev1.member_id, sk: keys.dev1.sk, registry: { [keys.agent.member_id]: keys.agent.pk }, kind: "control" };
    const e = await make();
    assert.equal(await openEnvelope({ ...e, seq: 1, future: {} }, me), plaintext);
    assert.ok(envelopeAad(HUB, e.msg_id, e.from, "control", undefined, access).endsWith(`|control|access=${access}`));
    const stripped = { ...e }; delete stripped.access;
    await rejects(openEnvelope(stripped, me), "hpke_open_failed");
    await rejects(openEnvelope({ ...e, access: access === "request" ? "reply" : "request" }, me), "hpke_open_failed");
    const legacy = await make({ access: undefined });
    await rejects(openEnvelope({ ...legacy, access }, me), "hpke_open_failed");
    await rejects(openEnvelope(legacy, me), "inner_invalid");
    for (const bad of [null, "archive", "", true, [], {}]) {
      await rejects(openEnvelope({ ...e, access: bad }, me), "malformed");
      await rejects(make({ access: bad }), "invalid_input");
    }
    await rejects(openEnvelope({ ...e, diagnostics: "reply" }, me), "malformed");
    await rejects(make({ diagnostics: "reply" }), "invalid_input");
    await rejects(make({ kind: "data" }), "invalid_input");
    for (const plaintext of ['{"v":1,"type":"pair_proof"}', '{"v":2,"type":"access_reply"}', 'null', 'bad']) await rejects(openEnvelope(await make({ plaintext }), me), "inner_invalid");
  });
});
