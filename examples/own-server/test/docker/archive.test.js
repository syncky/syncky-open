import { it } from "node:test";
import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { gzipSync } from "node:zlib";
import { existsSync, readdirSync } from "node:fs";
import { dockerRuntime } from "../support/docker-runtime.js";
import { client } from "../support/runtime.js";

const PART = 8_388_608;
const sha = bytes => createHash("sha256").update(bytes).digest("hex");

async function phone(t, options) {
  const runtime = await dockerRuntime(t, options), b = client(runtime);
  await b.login();
  const base = { Authorization: "Bearer " + b.token, "X-Syncky-Destination": b.message.delivery.destination };
  const signed = (path, value, headers = base) => {
    const body = JSON.stringify(value), timestamp = String(runtime.now());
    const signature = "v1=" + createHmac("sha256", b.hmac).update(timestamp + "." + body).digest("hex");
    return b.send(path, { method: "POST", headers: { ...headers, "Content-Type": "application/json", "X-Syncky-Timestamp": timestamp, "X-Syncky-Signature": signature }, body });
  };
  const pack = (samples, summaries = [], pad = 0, padLast = false) => {
    const padding = pad ? { pad: randomBytes(pad).toString("base64") } : {};
    const raw = Buffer.from(JSON.stringify({ v: 1, type: "sync", ...(padLast ? {} : padding), samples, summaries, ...(padLast ? padding : {}), deleted: [], acks: [], more: false }));
    const packed = gzipSync(raw);
    const parts = Array.from({ length: Math.ceil(packed.length / PART) }, (_, i) => packed.subarray(i * PART, (i + 1) * PART));
    return { raw, packed, parts, request: { v: 1, device: b.message.device, format: "native", bytes: packed.length, raw_bytes: raw.length, parts: parts.length, part_bytes: PART } };
  };
  const create = async archive => {
    const response = await signed("/server/archive", archive.request);
    assert.equal(response.status, 201);
    return response.json();
  };
  const put = (upload, part, bytes, headers = {}) => b.send(`/server/archive/${upload.id}/${part}`, { method: "PUT", headers: { ...base, "X-Syncky-Archive-Token": upload.token, "X-Syncky-Content-SHA256": sha(bytes), ...headers }, body: bytes });
  const status = async upload => (await b.send("/server/archive/" + upload.id, { headers: { ...base, "X-Syncky-Archive-Token": upload.token } }));
  const complete = (upload, archive, checksum = sha(archive.packed)) => signed(`/server/archive/${upload.id}/complete`, { v: 1, id: upload.id, sha256: checksum }, { ...base, "X-Syncky-Archive-Token": upload.token });
  const remove = (upload, token = upload.token) => b.send("/server/archive/" + upload.id, { method: "DELETE", headers: { ...base, "X-Syncky-Archive-Token": token } });
  const rows = table => runtime.all(`SELECT * FROM ${table}`).length;
  return { runtime, b, base, signed, pack, create, put, status, complete, remove, rows };
}

it("Check connection advertises the archive limits", async t => {
  const p = await phone(t);
  const { response } = await p.b.upload({ delivery: { test: true } });
  const reply = await response.json();
  assert.equal(response.status, 200);
  assert.equal(reply.archive.max_bytes, 2 * 1024 ** 3);
  assert.ok(Number.isSafeInteger(reply.archive.free_bytes) && reply.archive.free_bytes > 0);
});

it("a two-part archive is stored once, resumes from the missing part and answers a repeated complete", async t => {
  const p = await phone(t);
  const day = "2026-11-01T00:00:00Z", next = "2026-11-02T00:00:00Z";
  const samples = Array.from({ length: 700 }, () => p.b.sample());
  const archive = p.pack(samples, [{ type: "steps", unit: "count", start: day, end: next, stat: "sum", value: 4200 }], 9_000_000);
  assert.equal(archive.parts.length, 2);
  const upload = await p.create(archive);
  assert.equal((await p.put(upload, 1, archive.parts[1])).status, 204);
  assert.deepEqual(await (await p.status(upload)).json(), { state: "uploading", parts: [{ part: 1, sha256: sha(archive.parts[1]) }] });
  const early = await p.complete(upload, archive);
  assert.equal(early.status, 409);
  assert.deepEqual(await early.json(), { ok: false, code: "incomplete", missing: [0] });
  assert.equal(p.rows("samples"), 0);
  assert.equal((await p.put(upload, 0, archive.parts[0])).status, 204);
  const done = await p.complete(upload, archive);
  assert.equal(done.status, 200);
  assert.deepEqual(await done.json(), { ok: true, samples: 700, summaries: 1 });
  assert.equal(done.headers.get("x-syncky-signature"), null);
  assert.equal(p.rows("samples"), 700);
  assert.equal(p.rows("summaries"), 1);
  assert.deepEqual(await (await p.complete(upload, archive)).json(), { ok: true, samples: 700, summaries: 1 });
  assert.deepEqual(await (await p.status(upload)).json(), { state: "complete", parts: [], samples: 700, summaries: 1 });
  assert.equal(p.rows("samples"), 700);
});

it("a wrong archive checksum, a corrupt part and a broken document store nothing", async t => {
  const p = await phone(t);
  const archive = p.pack([p.b.sample()]);
  let upload = await p.create(archive);
  const corrupt = await p.put(upload, 0, archive.parts[0], { "X-Syncky-Content-SHA256": sha(Buffer.from("other")) });
  assert.equal(corrupt.status, 422);
  assert.equal((await p.put(upload, 0, archive.parts[0])).status, 204);
  const wrong = await p.complete(upload, archive, sha(Buffer.from("other")));
  assert.equal(wrong.status, 422);
  assert.equal((await wrong.json()).code, "checksum_mismatch");
  const broken = p.pack([{ uuid: "not valid!", type: "steps" }]);
  upload = await p.create(broken);
  await p.put(upload, 0, broken.parts[0]);
  const refused = await p.complete(upload, broken);
  assert.equal(refused.status, 422);
  assert.equal((await refused.json()).code, "invalid_archive");
  assert.equal(p.rows("samples"), 0);
});

it("an archive over the limit, a bad token, a bad signature and a foreign upload token are refused", async t => {
  const p = await phone(t);
  const archive = p.pack([p.b.sample()]);
  const large = await p.signed("/server/archive", { ...archive.request, bytes: 3 * 1024 ** 3, parts: 384 });
  assert.equal(large.status, 413);
  assert.equal((await large.json()).code, "archive_too_large");
  assert.equal((await p.signed("/server/archive", archive.request, { ...p.base, Authorization: "Bearer wrong" })).status, 401);
  const unsigned = await p.b.send("/server/archive", { method: "POST", headers: { ...p.base, "Content-Type": "application/json" }, body: JSON.stringify(archive.request) });
  assert.equal(unsigned.status, 401);
  const upload = await p.create(archive);
  const foreign = { id: upload.id, token: randomBytes(32).toString("base64url") };
  assert.equal((await p.put(foreign, 0, archive.parts[0])).status, 404);
  assert.equal((await p.remove(upload, foreign.token)).status, 404);
  assert.equal((await p.status(upload)).status, 200);
});

it("a part from a caller without the server token is refused before its body is read, and erase removes staged parts", async t => {
  const p = await phone(t);
  const archive = p.pack([p.b.sample()]);
  const upload = await p.create(archive);
  const anonymous = await p.put(upload, 0, archive.parts[0], { Authorization: "Bearer wrong" });
  assert.equal(anonymous.status, 401);
  await p.put(upload, 0, archive.parts[0]);
  const erased = await p.b.post("/admin/erase", { confirm: "erase" });
  assert.equal(erased.status, 200);
  assert.equal((await p.status(upload)).status, 401);
  assert.equal(existsSync(p.runtime.archiveDirectory), false);
});

it("a broken record in a multi-part archive is refused and the upload can still be deleted", async t => {
  const p = await phone(t);
  const archive = p.pack([{ uuid: "not valid!", type: "steps" }, ...Array.from({ length: 50 }, () => p.b.sample())], [], 20_000_000, true);
  assert.ok(archive.parts.length >= 2);
  const upload = await p.create(archive);
  for (const [part, bytes] of archive.parts.entries()) await p.put(upload, part, bytes);
  const refused = await p.complete(upload, archive);
  assert.equal(refused.status, 422);
  assert.equal((await refused.json()).code, "invalid_archive");
  assert.equal(p.rows("samples"), 0);
  assert.equal((await p.remove(upload)).status, 204);
  assert.equal((await p.status(upload)).status, 404);
});

it("overlapping parts keep both hashes, a second complete waits for the first and DELETE is refused meanwhile", async t => {
  const p = await phone(t);
  const archive = p.pack(Array.from({ length: 300 }, () => p.b.sample()), [], 9_000_000);
  const upload = await p.create(archive);
  const puts = await Promise.all([p.put(upload, 0, archive.parts[0]), p.put(upload, 1, archive.parts[1]), p.put(upload, 0, archive.parts[0])]);
  assert.deepEqual(puts.map(r => r.status), [204, 204, 204]);
  assert.equal((await (await p.status(upload)).json()).parts.length, 2);
  const late = new Promise(resolve => setTimeout(resolve, 30)).then(() => p.remove(upload));
  const [first, second, removed] = await Promise.all([p.complete(upload, archive), p.complete(upload, archive), late]);
  assert.deepEqual([first.status, second.status], [200, 200]);
  assert.deepEqual(await second.json(), { ok: true, samples: 300, summaries: 0 });
  assert.ok([409, 204].includes(removed.status));
  if (removed.status === 409) assert.equal((await removed.json()).code, "archive_closed");
  assert.equal(p.rows("samples"), 300);
});

it("an idle upload is removed by the periodic sweep without any request", async t => {
  const p = await phone(t, { pruneIntervalMs: 20 });
  const archive = p.pack([p.b.sample()]);
  const start = p.runtime.now();
  p.runtime.setNow(start);
  const idle = await p.create(archive);
  await p.put(idle, 0, archive.parts[0]);
  p.runtime.setNow(start + 86_400);
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.deepEqual(existsSync(p.runtime.archiveDirectory) ? readdirSync(p.runtime.archiveDirectory) : [], []);
});

it("a series is stored under one cut: a complete one survives late parts of another, an incomplete one is replaced", async t => {
  const p = await phone(t);
  const route = (series, part, parts) => ({ ...series, type: "workout_route", part, parts });
  const cuts = () => p.runtime.all("SELECT part, json_extract(payload_json, '$.parts') AS parts FROM samples ORDER BY part").map(row => [row.part, row.parts]);
  const send = async samples => {
    const archive = p.pack(samples);
    const upload = await p.create(archive);
    await p.put(upload, 0, archive.parts[0]);
    assert.equal((await p.complete(upload, archive)).status, 200);
  };
  const whole = p.b.sample();
  await send([route(whole, 0, 2), route(whole, 1, 2)]);
  await p.b.empty({ samples: [route(whole, 2, 3)] });
  await p.b.empty({ samples: [{ ...whole, type: "workout_route" }] });
  assert.deepEqual(cuts(), [[0, 2], [1, 2]]);
  p.runtime.run("DELETE FROM samples");
  const partial = p.b.sample();
  await p.b.empty({ samples: [route(partial, 0, 3), route(partial, 2, 3)] });
  await send([route(partial, 0, 2), route(partial, 1, 2)]);
  assert.deepEqual(cuts(), [[0, 2], [1, 2]]);
  p.runtime.run("DELETE FROM samples");
  const mixed = p.b.sample();
  for (const [part, parts] of [[0, 2], [1, 3], [2, 3]]) {
    p.runtime.run("INSERT INTO samples(device, uuid, part, type, start, end, received_at, payload_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      p.b.message.device, mixed.uuid, part, "workout_route", mixed.start, mixed.end, 0, JSON.stringify(route(mixed, part, parts)));
  }
  await send([0, 1, 2, 3].map(part => route(mixed, part, 4)));
  assert.deepEqual(cuts(), [[0, 4], [1, 4], [2, 4], [3, 4]]);
});

it("DELETE drops an unfinished upload and an idle upload is dropped after 24 hours", async t => {
  const p = await phone(t);
  const archive = p.pack([p.b.sample()]);
  const stopped = await p.create(archive);
  await p.put(stopped, 0, archive.parts[0]);
  assert.equal((await p.remove(stopped)).status, 204);
  assert.equal((await p.status(stopped)).status, 404);
  const start = p.runtime.now();
  p.runtime.setNow(start);
  const idle = await p.create(archive);
  p.runtime.setNow(start + 86_400);
  await p.b.upload({ delivery: { test: true } });
  assert.equal((await p.status(idle)).status, 404);
  assert.equal(p.rows("samples"), 0);
});
