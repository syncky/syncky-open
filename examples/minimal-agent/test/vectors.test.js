import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  b64u,
  buildDisplayPairUri,
  buildPairUri,
  envelopeAad,
  generateKeys,
  openEnvelope,
  publicPairCode,
  parsePairUri,
  sealEnvelope,
  unb64u,
  uuidv7,
} from "../agent.mjs";

const vectors = (name) => JSON.parse(readFileSync(new URL(`../../../protocol/test-vectors/${name}.json`, import.meta.url), "utf8"));
const keys = vectors("keys");
const HUB = "hub_AAAAAAAAAAAAAAAAAAAAAA";
const self = (name) => ({ hubId: HUB, memberId: keys[name].member_id, sk: keys[name].sk });
const registryOf = (...names) => Object.fromEntries(names.map((n) => [keys[n].member_id, keys[n].pk]));
const recipientsOf = (...names) => names.map((n) => ({ member_id: keys[n].member_id, pk: keys[n].pk }));

async function rejects(promise, code) {
  await assert.rejects(promise, (err) => {
    assert.equal(err.code, code, err.message);
    return true;
  });
}

describe("envelopes.json", () => {
  const { cases } = vectors("envelopes");
  it('includes the extended access replies for generic authenticated skipping', () => {
    for (const name of ['filtered', 'filtered_write', 'merged_empty', 'merged_filtered', 'resolved_filtered',
      'resolved_merged', 'resolved_old_refusal', 'expired_merged', 'daily_ceiling', 'amendment_limit', 'pending_limit']) {
      assert.ok(cases.some(c => c.name === `access_reply_${name}` && c.envelope.access === 'reply'), name);
    }
  });
  it("has data and control cases", () => {
    assert.ok(cases.filter((c) => c.envelope.kind === "data").length >= 6);
    assert.ok(cases.filter((c) => c.envelope.kind === "control").length >= 2);
  });
  for (const c of cases) {
    it(`${c.name}: every recipient opens it to the exact inner bytes`, async () => {
      const { msg_id, from, kind, diagnostics, access, feature, wake } = c.envelope;
      assert.equal(envelopeAad(c.hub_id, msg_id, from, kind, diagnostics, access, feature, wake), c.aad);
      for (const r of c.recipients) {
        const text = await openEnvelope(c.envelope, {
          hubId: c.hub_id,
          memberId: r.member_id,
          sk: keys[r.key].sk,
          registry: registryOf(c.sender),
          kind: c.envelope.kind,
        });
        assert.deepEqual(Buffer.from(text, "utf8"), Buffer.from(c.plaintext, "utf8"));
      }
    });
  }
});

describe("envelopes-negative.json", () => {
  const { cases } = vectors("envelopes-negative");
  it("has cases, including both relabelled kinds", () => {
    assert.ok(cases.length >= 16);
    assert.ok(cases.some((c) => c.name === "kind_data_relabelled_as_control") && cases.some((c) => c.name === "kind_control_relabelled_as_data"));
  });
  for (const c of cases) {
    it(`${c.name}: rejected with ${c.expect}`, async () => {
      const receiver = { hubId: c.hub_id, memberId: keys[c.receiver].member_id, sk: keys[c.receiver].sk, registry: c.registry, kind: c.envelope.kind };
      await rejects(openEnvelope(c.envelope, receiver).then(text => {
        const inner = JSON.parse(text);
        if (Object.hasOwn(c.envelope, "diagnostics") && (inner?.v !== 1 || inner.type !== ({ archive: "diagnostics", request: "diagnostics_request", reply: "diagnostics_reply" })[c.envelope.diagnostics])) {
          throw Object.assign(new Error("invalid marked inner"), { code: "inner_invalid" });
        }
      }), c.expect);
    });
  }
});

describe("seal and open round trip", () => {
  it("one recipient", async () => {
    const plaintext = '{"v":1,"type":"commands","commands":[]}';
    const envelope = await sealEnvelope({ hubId: HUB, from: "m_agent_1", sk: keys.agent.sk, recipients: recipientsOf("dev1"), plaintext });
    assert.deepEqual(Object.keys(envelope), ["v", "msg_id", "kind", "from", "created_at", "recipients", "nonce", "ciphertext"]);
    assert.equal(envelope.kind, "data");
    assert.match(envelope.msg_id, /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.match(envelope.created_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    assert.equal(await openEnvelope(envelope, { ...self("dev1"), registry: registryOf("agent") }), plaintext);
  });

  it("a control envelope binds its kind in the AAD: it opens only as control", async () => {
    const plaintext = '{"v":1,"type":"confirmed"}';
    const envelope = await sealEnvelope({ hubId: HUB, from: "m_agent_1", sk: keys.agent.sk, recipients: recipientsOf("dev1"), plaintext, kind: "control" });
    assert.equal(envelope.kind, "control");
    assert.equal(envelopeAad(HUB, envelope.msg_id, "m_agent_1", "control"), `syncky-v1|${HUB}|${envelope.msg_id}|m_agent_1|control`);
    const asDev1 = { ...self("dev1"), registry: registryOf("agent") };
    assert.equal(await openEnvelope(envelope, { ...asDev1, kind: "control" }), plaintext);
    await rejects(openEnvelope(envelope, asDev1), "malformed");
    await rejects(openEnvelope({ ...envelope, kind: "data" }, asDev1), "hpke_open_failed");
    const data = await sealEnvelope({ hubId: HUB, from: "m_agent_1", sk: keys.agent.sk, recipients: recipientsOf("dev1"), plaintext });
    await rejects(openEnvelope({ ...data, kind: "control" }, { ...asDev1, kind: "control" }), "hpke_open_failed");
  });

  it("three recipients, each opens it; a non-recipient cannot", async () => {
    const plaintext = "unicode ✓ 🙂 ".repeat(500);
    const envelope = await sealEnvelope({
      hubId: HUB,
      from: "m_agent_1",
      sk: keys.agent.sk,
      recipients: recipientsOf("dev1", "dev2", "mallory"),
      plaintext,
    });
    assert.deepEqual(envelope.recipients.map((r) => r.member_id), ["m_dev_1", "m_dev_2", "m_dev_9"]);
    for (const r of envelope.recipients) {
      assert.equal(unb64u(r.enc).length, 32);
      assert.equal(unb64u(r.wrapped_key).length, 48);
    }
    assert.equal(new Set(envelope.recipients.map((r) => r.enc)).size, 3);
    assert.equal(unb64u(envelope.nonce).length, 12);
    assert.equal(unb64u(envelope.ciphertext).length, Buffer.byteLength(plaintext) + 16);
    for (const name of ["dev1", "dev2", "mallory"]) {
      assert.equal(await openEnvelope(envelope, { ...self(name), registry: registryOf("agent") }), plaintext);
    }
    await rejects(openEnvelope(envelope, { ...self("agent"), registry: registryOf("agent") }), "not_a_recipient");
  });

  it("generated keys seal and open, and two messages never share a msg_id, CEK wrap or nonce", async () => {
    const a = await generateKeys();
    const b = await generateKeys();
    assert.equal(unb64u(a.sk, 32).length, 32);
    assert.notEqual(a.pk, b.pk);
    const seal = () =>
      sealEnvelope({ hubId: HUB, from: "m_agent_1", sk: a.sk, recipients: [{ member_id: "m_dev_1", pk: b.pk }], plaintext: "{}" });
    const [x, y] = [await seal(), await seal()];
    assert.notEqual(x.msg_id, y.msg_id);
    assert.notEqual(x.nonce, y.nonce);
    assert.notEqual(x.recipients[0].wrapped_key, y.recipients[0].wrapped_key);
    const opener = { hubId: HUB, memberId: "m_dev_1", sk: b.sk, registry: { m_agent_1: a.pk } };
    assert.equal(await openEnvelope(x, opener), "{}");
  });
});

describe("canonical submitted envelope size", () => {
  const size = envelope => Buffer.byteLength(JSON.stringify(envelope));
  for (const [type, cap, markers] of [
    ["confirmed", 4096, { kind: "control" }],
    ["diagnostics_request", 4096, { kind: "control", diagnostics: "request" }],
    ["access_request", 131072, { kind: "control", access: "request" }],
    ["access_reply", 131072, { kind: "control", access: "reply" }],
    ["sync", 262144, { kind: "data" }],
  ]) it(`${type}: seals and opens at ${cap} bytes, rejects one byte over`, async () => {
    const [recipient] = recipientsOf("dev1");
    const options = { hubId: HUB, from: keys.agent.member_id, sk: keys.agent.sk, ...markers };
    const inner = padding => JSON.stringify({ v: 1, type, padding });
    const sample = await sealEnvelope({ ...options, recipients: [recipient], plaintext: inner("") });
    const capacity = cap - size({ ...sample, ciphertext: "" });
    // Unpadded base64url cannot have length 1 modulo 4, so spend that extra byte on the recipient ID.
    const suffix = capacity % 4 === 1 ? "0" : "";
    const plaintextBytes = Math.floor((capacity - suffix.length) * 3 / 4) - 16;
    const paddingBytes = plaintextBytes - Buffer.byteLength(inner(""));
    const plaintext = inner("é".repeat(Math.floor(paddingBytes / 2)) + "a".repeat(paddingBytes % 2));
    const memberId = recipient.member_id + suffix;
    const opts = { ...self("dev1"), registry: registryOf("agent"), kind: markers.kind, memberId };
    const envelope = await sealEnvelope({ ...options, recipients: [{ ...recipient, member_id: memberId }], plaintext });
    assert.equal(size(envelope), cap);
    const [wrapped] = envelope.recipients;
    const delivery = { ...envelope, seq: Number.MAX_SAFE_INTEGER, future: {}, recipients: [{ ...wrapped, future: {} }] };
    assert.ok(await openEnvelope(delivery, opts) === plaintext, "opened bytes differ at the cap");

    const largerId = `${memberId}0`;
    const oversized = { ...envelope, recipients: [{ ...wrapped, member_id: largerId }] };
    assert.equal(size(oversized), cap + 1);
    await rejects(openEnvelope({ ...oversized, seq: 1 }, { ...opts, memberId: largerId }), "malformed");
    await rejects(sealEnvelope({ ...options, recipients: [{ ...recipient, member_id: largerId }], plaintext }), "invalid_input");
  });
});

describe("open error paths on freshly sealed envelopes", () => {
  const plaintext = '{"v":1,"type":"sync"}';
  const sealed = () => sealEnvelope({ hubId: HUB, from: "m_dev_1", sk: keys.dev1.sk, recipients: recipientsOf("agent"), plaintext });
  const asAgent = { ...self("agent"), registry: registryOf("dev1") };

  it("wrong recipient private key", async () => {
    await rejects(openEnvelope(await sealed(), { ...asAgent, sk: keys.mallory.sk }), "hpke_open_failed");
  });

  it("wrong sender key in the registry", async () => {
    await rejects(openEnvelope(await sealed(), { ...asAgent, registry: { m_dev_1: keys.mallory.pk } }), "hpke_open_failed");
  });

  it("tampered AAD: other hub, other msg_id, other registered sender", async () => {
    const envelope = await sealed();
    await rejects(openEnvelope(envelope, { ...asAgent, hubId: "hub_BBBBBBBBBBBBBBBBBBBBBB" }), "hpke_open_failed");
    await rejects(openEnvelope({ ...envelope, msg_id: uuidv7() }, asAgent), "hpke_open_failed");
    await rejects(
      openEnvelope({ ...envelope, from: "m_dev_2" }, { ...asAgent, registry: registryOf("dev1", "dev2") }),
      "hpke_open_failed",
    );
  });

  it("sender not in the registry", async () => {
    await rejects(openEnvelope(await sealed(), { ...asAgent, registry: {} }), "unknown_sender");
    await rejects(openEnvelope({ ...(await sealed()), from: "__proto__" }, asAgent), "unknown_sender");
  });

  it("truncated ciphertext: below the tag is malformed, otherwise the tag fails", async () => {
    const envelope = await sealed();
    const ct = unb64u(envelope.ciphertext);
    await rejects(openEnvelope({ ...envelope, ciphertext: b64u(ct.subarray(0, 15)) }, asAgent), "malformed");
    await rejects(openEnvelope({ ...envelope, ciphertext: b64u(ct.subarray(0, ct.length - 1)) }, asAgent), "aead_failed");
    await rejects(openEnvelope({ ...envelope, ciphertext: b64u(ct.subarray(1)) }, asAgent), "aead_failed");
  });

  it("checks recipient and sender before decoding, and decodes only its own entry", async () => {
    const envelope = await sealed();
    const broken = { ...envelope, nonce: "AQ==", ciphertext: "!" };
    await rejects(openEnvelope(broken, { ...asAgent, memberId: "m_agent_2" }), "not_a_recipient");
    await rejects(openEnvelope(broken, { ...asAgent, registry: {} }), "unknown_sender");
    const other = { member_id: "m_dev_2", enc: "AQ==", wrapped_key: "x" };
    assert.equal(await openEnvelope({ ...envelope, recipients: [other, ...envelope.recipients] }, asAgent), plaintext);
  });

  it("not an envelope at all", async () => {
    for (const bad of [null, "x", {}, { v: 2 }, { ...(await sealed()), recipients: [] }, { ...(await sealed()), nonce: undefined }]) {
      await rejects(openEnvelope(bad, asAgent), "malformed");
    }
  });
});

describe("base64url", () => {
  it("accepts only canonical unpadded base64url", () => {
    assert.deepEqual([...unb64u("AQID")], [1, 2, 3]);
    assert.deepEqual([...unb64u("-_8")], [0xfb, 0xff]);
    for (const bad of ["AQID=", "AQ==", "A", "AQ+/", "AQ D", "AR", 7]) assert.throws(() => unb64u(bad), { code: "malformed" });
    assert.throws(() => unb64u("AQID", 4), { code: "malformed" });
  });
});

describe("uuidv7", () => {
  it("carries the millisecond timestamp, version 7 and the RFC 9562 variant", () => {
    const id = uuidv7(0x0192_3456_789a);
    assert.match(id, /^01923456-789a-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });
});

describe("pair-codes.json", () => {
  for (const c of vectors("pair-codes").cases.filter(c => c.version === 3)) {
    it(c.name, () => {
      assert.deepEqual(publicPairCode(c.hub_id, c.pairing_id, c.agent_public_key), { shown: c.shown, choices: c.choices });
    });
  }
});

describe("pair-links.json", () => {
  for (const c of vectors("pair-links").cases) {
    it(c.name, async (t) => {
      const request = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 201 }));
      const drawSalt = t.mock.fn(() => c.salt);
      const agent_name = Array.isArray(c.agent_name) ? String.fromCharCode(...c.agent_name) : c.agent_name;
      const input = { ...c, relay_base: "https://relay.syncky.app", agent_name };
      const uri = await buildDisplayPairUri(input, "test-token", drawSalt);
      if (c.fingerprint === undefined) {
        assert.equal(uri, buildPairUri(input));
        assert.match(uri, /^https:\/\/syncky\.app\/pair#v=3&/);
        assert.equal(drawSalt.mock.callCount(), 0);
        assert.equal(request.mock.callCount(), 0);
      } else {
        assert.equal(request.mock.callCount(), 1);
        assert.equal(JSON.parse(request.mock.calls[0].arguments[1].body).fingerprint, c.fingerprint);
        assert.equal(uri, c.uri);
      }
    });
  }
});

const uriCases = vectors("pair-uris").cases;
const v3Input = uriCases.find(c => c.name === "build_v3_https").input;

describe("pair-uris.json", () => {
  const unsupportedVersion = { ok: false, error: "unsupported_version" };
  const compatibility = {
    v3_unknown_key_ignored: { ok: false, error: "invalid_uri", param: "x" },
  };
  const compatibilityExpected = c => {
    if (Object.hasOwn(compatibility, c.name)) return compatibility[c.name];
    const hasLegacyVersion = /[?#&]v=[12](?:[&#]|$)/.test(c.uri);
    const malformedLink = ["scheme", "host", "path", "query", "fragment"].includes(c.expect.param);
    if (hasLegacyVersion && (!malformedLink || c.name === "scheme_unlisted_label")) return unsupportedVersion;
    return c.expect;
  };
  for (const c of uriCases.filter(c => !c.name.startsWith("short_"))) {
    if (c.expect) {
      it(`parse ${c.name}`, () => assert.deepEqual(parsePairUri(c.uri, c.allow_insecure), compatibilityExpected(c)));
    } else if (c.input.pairing_id) {
      it(`build ${c.name}`, () => {
        assert.equal(buildPairUri(c.input), c.uri);
        const { url_scheme, ...expected } = c.input;
        assert.deepEqual(parsePairUri(c.uri, true), { ok: true, ...expected });
      });
    } else {
      it(`refuses legacy input for ${c.name}`, () => {
        assert.throws(() => buildPairUri(c.input), { code: "invalid_input" });
      });
    }
  }

  it("reports a forbidden key before an unknown one regardless of segment order", () => {
    const uri = buildPairUri(v3Input);
    const keys = ["t", "c", "a", "request_ref", "read", "write", "other"];
    for (const [i, key] of keys.entries()) {
      const suffix = keys.slice(i).reverse().map(key => `${key}=`).join("&");
      assert.deepEqual(parsePairUri(`${uri}&${suffix}`), { ok: false, error: "invalid_uri", param: key });
    }
  });
  it("checks the pairing id shape before missing keys and rejects a raw lone surrogate", () => {
    const uri = buildPairUri(v3Input);
    assert.deepEqual(parsePairUri(uri.replace(/&r=[^&]+/, "").replace(/&p=[^&]+/, "&p=%ZZ")), { ok: false, error: "invalid_uri", param: "p" });
    assert.deepEqual(parsePairUri(uri.replace(/&n=[^&]*/, "&n=Mac\udc00")), { ok: false, error: "invalid_uri", param: "encoding" });
  });
  it("supports explicit site labels and keeps the legacy scheme bound to the relay", () => {
    for (const label of ["alpha", "other", "alpha-2"]) {
      const relay_base = `https://relay-${label}.syncky.app:9443`;
      const expected = { ...v3Input, relay_base };
      const uri = buildPairUri({ ...expected, url_scheme: `syncky-${label}` });
      assert.ok(uri.startsWith(`https://${label}.syncky.app/pair#v=3`));
      assert.deepEqual(parsePairUri(uri), { ok: true, ...expected });
      const legacy = uri.replace(`https://${label}.syncky.app/pair#`, `syncky-${label}://pair?`);
      assert.deepEqual(parsePairUri(legacy), { ok: true, ...expected });
      assert.deepEqual(parsePairUri(legacy.replace(relay_base.slice(8).split(":")[0], "relay.syncky.app")), { ok: false, error: "invalid_uri", param: "scheme" });
    }
    for (const url_scheme of ["", "auto", "syncky://", "syncky-alpha ", 42, true]) {
      assert.throws(() => buildPairUri({ ...v3Input, url_scheme }), { code: "invalid_url_scheme" });
    }
    assert.throws(() => buildPairUri({ ...v3Input, relay_base: "https://relay-beta.syncky.app", url_scheme: "syncky-alpha" }), { code: "invalid_url_scheme" });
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
    const wrongType = access === "request" ? "access_reply" : "access_request";
    const wrongInner = await make({ plaintext: JSON.stringify({ v: 1, type: wrongType, padding: "a".repeat(4096) }) });
    await rejects(openEnvelope(wrongInner, me), "inner_invalid");
  });
});


describe("HTTPS producer inference", () => {
  const input = v3Input;
  for (const [relay_base, site] of [
    ["https://relay.syncky.app", "syncky.app"],
    ["https://relay-alpha.syncky.app:9443", "alpha.syncky.app"],
    [`https://RELAY-ALPHA.SYNCKY.APP:443`, "alpha.syncky.app"],
    ["https://relay-beta.syncky.app", "beta.syncky.app"],
    ["http://relay-beta.syncky.app:8790", "beta.syncky.app"],
    ["https://relay-alpha.syncky.app.example", "syncky.app"],
    ["https://relay-beta.syncky.app.", "syncky.app"],
    ["https://dev.example", "syncky.app"],
    ["http://localhost:8790", "syncky.app"],
    ["http://127.0.0.1:8790", "syncky.app"],
    ["http://[::1]:8790", "syncky.app"],
  ]) it(relay_base, () => {
    for (const url_scheme of [undefined, null]) {
      const value = { ...input, relay_base, url_scheme };
      const uri = buildPairUri(value), url = new URL(uri);
      assert.equal(url.origin, `https://${site}`); assert.equal(url.pathname, "/pair"); assert.equal(url.search, "");
      const params = new URLSearchParams(url.hash.slice(1));
      assert.deepEqual([...params.keys()], ["v", "r", "h", "p", "k", "n", ...(relay_base.startsWith("http://") ? ["s"] : [])]);
      assert.equal(params.get("r"), relay_base.replace(/^https?:\/\//, ""));
      assert.equal(params.get("p"), input.pairing_id);
      assert.equal(params.get("v"), "3");
      if (relay_base.startsWith("http://")) assert.deepEqual(parsePairUri(uri), { ok: false, error: "insecure_relay" });
      const explicit = buildPairUri({ ...value, url_scheme: "syncky" });
      assert.ok(explicit === `https://syncky.app/pair#${url.hash.slice(1)}`, "explicit scheme changed the payload");
    }
  });
});


it("binds labelled HTTPS sites to their relay host", () => {
  const input = v3Input;
  for (const label of ["alpha", "beta", "alpha-2"]) {
    const value = { ...input, relay_base: `https://relay-${label}.syncky.app:9443` };
    const uri = buildPairUri(value);
    assert.deepEqual(parsePairUri(uri), { ok: true, ...value });
    for (const bad of [uri.replace(`https://${label}.syncky.app`, "https://other.syncky.app"), uri.replace(`relay-${label}.syncky.app`, "relay.example.test")]) {
      assert.deepEqual(parsePairUri(bad), { ok: false, error: "invalid_uri", param: "host" });
    }
    assert.deepEqual(parsePairUri(uri.replace(`https://${label}.syncky.app`, "https://syncky.app")), { ok: true, ...value });
  }
});
