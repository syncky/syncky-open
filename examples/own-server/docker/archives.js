import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, readFile, readdir, rename, rm, stat, statfs, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createGunzip } from "node:zlib";

const fail = (code, status = 400, extra = {}) => Object.assign(new Error(code), { code, status, ...extra });
const DAY = 86_400;
const WEEK = 7 * DAY;
const BATCH = 500;
const RECORD_BYTES = 64 * 1024 ** 2;
const RAW_FACTOR = 64;
const OPEN_UPLOADS = 4;
const RESERVE_BYTES = 1024 ** 3;
// Unpacked JSON and its database rows need several times the packed size.
const UNPACKED_FACTOR = 8;
const digest = value => createHash("sha256").update(value).digest();

// Emits each object of the top-level "samples" and "summaries" arrays without holding the document in memory.
function recordScanner(onRecord) {
  let depth = 0, inString = false, escaped = false, name = [], last = "", array = null, start = -1, pending = [], held = 0;
  return {
    write(chunk) {
      if (start >= 0) start = 0;
      for (let i = 0; i < chunk.length; i++) {
        const byte = chunk[i];
        if (inString) {
          if (escaped) escaped = false;
          else if (byte === 0x5c) escaped = true;
          else if (byte === 0x22) { inString = false; if (depth === 1) last = Buffer.from(name).toString("utf8"); }
          else if (depth === 1 && name.length < 64) name.push(byte);
        } else if (byte === 0x22) { inString = true; name = []; }
        else if (byte === 0x7b || byte === 0x5b) {
          if (depth === 1 && byte === 0x5b) array = last;
          if (depth === 2 && byte === 0x7b && array !== null) { start = i; pending = []; held = 0; }
          depth++;
        } else if (byte === 0x7d || byte === 0x5d) {
          depth--;
          if (depth < 0) throw fail("invalid_archive", 422);
          if (depth === 1) array = null;
          if (depth === 2 && start >= 0) {
            pending.push(chunk.subarray(start, i + 1));
            start = -1;
            let record;
            try { record = JSON.parse(Buffer.concat(pending).toString("utf8")); } catch { throw fail("invalid_archive", 422); }
            onRecord(array, record);
          }
        }
      }
      if (start >= 0) {
        pending.push(chunk.subarray(start));
        held += chunk.length - start;
        if (held > RECORD_BYTES) throw fail("invalid_archive", 422);
      }
    },
    end() { if (depth !== 0 || inString) throw fail("invalid_archive", 422); },
  };
}

export function createArchives({ directory, maxBytes = 2 * 1024 ** 3 }) {
  const busy = new Map();
  const queues = new Map();
  let epoch = 0;
  // Serializes meta.json read-modify-write per archive, and create's admission as a whole.
  function locked(key, work) {
    const run = (queues.get(key) ?? Promise.resolve()).then(work, work);
    const tail = run.catch(() => {}).finally(() => { if (queues.get(key) === tail) queues.delete(key); });
    queues.set(key, tail);
    return run;
  }
  const home = id => join(directory, id);
  const metaPath = id => join(home(id), "meta.json");
  const partPath = (id, part) => join(home(id), "p" + part);

  async function read(id) {
    try { return JSON.parse(await readFile(metaPath(id), "utf8")); } catch { return null; }
  }
  async function load({ id, destination, token }) {
    const meta = await read(id);
    if (!meta || meta.destination !== destination || !timingSafeEqual(digest(token), Buffer.from(meta.token_sha256, "hex"))) throw fail("unknown_archive", 404);
    return meta;
  }
  // Readers never see a half-written meta.json: a 404 from a torn read would make the phone drop its upload token.
  async function save(id, meta) {
    await writeFile(metaPath(id) + ".tmp", JSON.stringify(meta), { mode: 0o600 });
    await rename(metaPath(id) + ".tmp", metaPath(id));
  }
  const drop = async (id, stale) => !busy.has(id) && locked(id, async () => {
    if (busy.has(id)) return false;
    const meta = await read(id);
    if (stale && !stale(meta)) return false;
    await rm(home(id), { recursive: true, force: true });
    return true;
  });
  const stored = meta => Object.keys(meta.hashes).map(Number).sort((a, b) => a - b).map(part => ({ part, sha256: meta.hashes[part] }));
  async function ids() {
    try { return (await readdir(directory, { withFileTypes: true })).filter(e => e.isDirectory()).map(e => e.name); } catch { return []; }
  }
  async function open() {
    const metas = [];
    for (const id of await ids()) {
      const meta = await read(id);
      if (meta?.state === "uploading") metas.push({ id, ...meta });
    }
    return metas;
  }
  async function available(skip) {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const fs = await statfs(directory);
    const reserved = (await open()).filter(meta => meta.destination !== skip || busy.has(meta.id)).reduce((sum, meta) => sum + needed(meta), 0);
    return Math.max(0, fs.bavail * fs.bsize - RESERVE_BYTES - reserved);
  }
  const needed = request => Math.max(request.bytes * UNPACKED_FACTOR, Math.ceil(request.raw_bytes * 1.5));
  const capability = async skip => ({ max_bytes: maxBytes, free_bytes: Math.floor(await available(skip) / UNPACKED_FACTOR) });
  async function scan(id, meta, onRecord) {
    const gunzip = createGunzip();
    const scanner = recordScanner(onRecord);
    let raw = 0;
    const feed = (async () => {
      for (let part = 0; part < meta.parts; part++) {
        for await (const chunk of createReadStream(partPath(id, part))) {
          if (gunzip.destroyed) return;
          if (!gunzip.write(chunk)) await new Promise(resolve => {
            const done = () => { gunzip.off("drain", done); gunzip.off("close", done); resolve(); };
            gunzip.once("drain", done);
            gunzip.once("close", done);
          });
        }
      }
      if (!gunzip.destroyed) gunzip.end();
    })();
    try {
      for await (const chunk of gunzip) {
        raw += chunk.length;
        if (raw > meta.raw_bytes) throw fail("invalid_archive", 422);
        scanner.write(chunk);
      }
      await feed;
      if (raw !== meta.raw_bytes) throw fail("invalid_archive", 422);
      scanner.end();
    } catch (error) {
      gunzip.destroy();
      await feed.catch(() => {});
      throw error?.code === "invalid_archive" || error?.code === "invalid_sample" || error?.code === "invalid_summary" ? fail("invalid_archive", 422) : error;
    }
  }

  const api = {
    capability: () => capability(),
    create: (request, now) => locked("create", async () => {
      if (request.bytes > maxBytes || request.raw_bytes > maxBytes * RAW_FACTOR) throw fail("archive_too_large", 413);
      let others = 0;
      for (const meta of await open()) {
        if (meta.destination !== request.destination || !await drop(meta.id, current => current?.state === "uploading")) others += 1;
      }
      if (others >= OPEN_UPLOADS) throw fail("too_many_archives", 429);
      if (needed(request) > await available(request.destination)) throw fail("no_space", 507);
      const id = randomBytes(32).toString("base64url"), token = randomBytes(32).toString("base64url");
      await mkdir(home(id), { mode: 0o700 });
      await save(id, { ...request, token_sha256: digest(token).toString("hex"), hashes: {}, state: "uploading", created: now, touched: now });
      return { id, token };
    }),
    put: async (key, part, bytes, hash, now) => {
      await load(key);
      if (busy.has(key.id)) throw fail("archive_closed", 409);
      return api.store(key, part, bytes, hash, now);
    },
    store: (key, part, bytes, hash, now) => locked(key.id, async () => {
      const { id } = key, meta = await load(key);
      if (meta.state !== "uploading") throw fail("archive_closed", 409);
      const expected = part === meta.parts - 1 ? meta.bytes - meta.part_bytes * (meta.parts - 1) : meta.part_bytes;
      if (part >= meta.parts || bytes.length !== expected) throw fail("invalid_part");
      if (createHash("sha256").update(bytes).digest("hex") !== hash) throw fail("checksum_mismatch", 422);
      const temporary = partPath(id, part) + ".tmp";
      await writeFile(temporary, bytes, { mode: 0o600 });
      await rename(temporary, partPath(id, part));
      await save(id, { ...meta, hashes: { ...meta.hashes, [part]: hash }, touched: now });
    }),
    async status(key) {
      const meta = await load(key);
      return meta.state === "complete" ? { state: "complete", parts: [], ...meta.result } : { state: "uploading", parts: stored(meta) };
    },
    async complete(key, sha256, now, validate, ingest) {
      const { id } = key;
      await load(key);
      const running = busy.get(id);
      if (running) return running;
      const completion = locked(id, () => api.finish(key, sha256, now, validate, ingest)).finally(() => busy.delete(id));
      busy.set(id, completion);
      return completion;
    },
    async finish(key, sha256, now, validate, ingest) {
      const { id } = key, meta = await load(key);
      if (meta.state === "complete") return meta.result;
      {
        const started = epoch;
        const present = new Set(stored(meta).map(entry => entry.part));
        const missing = Array.from({ length: meta.parts }, (_, part) => part).filter(part => !present.has(part));
        if (missing.length) throw fail("incomplete", 409, { missing });
        const hash = createHash("sha256");
        for (let part = 0; part < meta.parts; part++) for await (const chunk of createReadStream(partPath(id, part))) hash.update(chunk);
        if (hash.digest("hex") !== sha256) throw fail("checksum_mismatch", 422);
        await scan(id, meta, (array, record) => validate(array === "summaries" ? { summaries: [record] } : { samples: [record] }));
        const result = { samples: 0, summaries: 0 };
        let batch = { samples: [], summaries: [] };
        const flush = () => {
          if (epoch !== started) throw fail("archive_closed", 409);
          ingest(meta, batch);
          batch = { samples: [], summaries: [] };
        };
        await scan(id, meta, (array, record) => {
          batch[array].push(record);
          result[array] += 1;
          if (batch.samples.length + batch.summaries.length >= BATCH) flush();
        });
        flush();
        await save(id, { ...meta, state: "complete", result, touched: now });
        for (let part = 0; part < meta.parts; part++) await rm(partPath(id, part), { force: true });
        return result;
      }
    },
    async remove(key) {
      await load(key);
      if (busy.has(key.id)) throw fail("archive_closed", 409);
      await locked(key.id, () => rm(home(key.id), { recursive: true, force: true }));
    },
    async prune(now) {
      for (const id of await ids()) {
        const mtime = Math.floor((await stat(home(id)).catch(() => ({ mtimeMs: 0 }))).mtimeMs / 1000);
        await drop(id, meta => !((meta?.touched ?? mtime) + DAY > now) || meta?.state === "uploading" && !(meta.created + WEEK > now));
      }
    },
    invalidate() { epoch += 1; },
    async clear() {
      epoch += 1;
      await rm(directory, { recursive: true, force: true });
    },
  };
  return api;
}
