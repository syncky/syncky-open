import { authorized, initializedCredentials, verifySignature } from "./crypto.js";
import { readBody, parseBody, badRequest, validateRecords } from "./upload.js";

export const PART_BYTES = 8_388_608;
const idPattern = /^[A-Za-z0-9_-]{43}$/;
const destinationId = /^wh_[A-Za-z0-9_-]{22}$/;
const deviceId = /^d_[A-Za-z0-9_-]{22}$/;
const sha256 = /^[0-9a-f]{64}$/;
const count = (v, min = 0) => Number.isSafeInteger(v) && v >= min;
const json = (status, value) => Response.json(value, { status, headers: { "Cache-Control": "no-store" } });
const none = () => new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });

async function signedJson(request, credentials, now) {
  const body = await readBody(request, 16_384);
  if (credentials.hmac !== null) {
    const signature = request.headers.get("x-syncky-signature");
    const verdict = signature === null ? "unsigned" : await verifySignature({ secret: credentials.hmac, timestamp: request.headers.get("x-syncky-timestamp"), signature, body, now });
    if (verdict !== "valid") throw badRequest(verdict, 401);
  }
  if (request.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase() !== "application/json") throw badRequest("unsupported_media_type", 415);
  const value = parseBody(body);
  if (value === null || typeof value !== "object" || Array.isArray(value) || value.v !== 1) throw badRequest("invalid_archive_request");
  return value;
}

function creation(m, destination) {
  if (!deviceId.test(m.device ?? "") || typeof m.format !== "string" || !count(m.bytes, 1) || !count(m.raw_bytes, 1) || !count(m.parts, 1)
    || m.part_bytes !== PART_BYTES || m.parts !== Math.ceil(m.bytes / m.part_bytes)) throw badRequest("invalid_archive_request");
  if (m.format !== "native") throw badRequest("unsupported_format", 415);
  return { device: m.device, destination, format: m.format, bytes: m.bytes, raw_bytes: m.raw_bytes, parts: m.parts, part_bytes: m.part_bytes };
}

export async function archive(request, { store, archives, now }) {
  try {
    if (!archives) throw badRequest("not_found", 404);
    const credentials = store.credentials();
    if (!initializedCredentials(credentials)) throw badRequest("not_initialized", 503);
    if (!await authorized(request.headers, credentials)) throw badRequest("unauthorized", 401);
    const destination = request.headers.get("x-syncky-destination") ?? "";
    if (!destinationId.test(destination)) throw badRequest("invalid_target");
    const [id, tail, extra] = new URL(request.url).pathname.split("/").slice(3);
    const method = request.method;
    await archives.prune(now());
    if (id === undefined) {
      if (method !== "POST") throw badRequest("method_not_allowed", 405);
      return json(201, await archives.create(creation(await signedJson(request, credentials, now()), destination), now()));
    }
    const token = request.headers.get("x-syncky-archive-token") ?? "";
    if (!idPattern.test(id) || !idPattern.test(token) || extra !== undefined) throw badRequest("unknown_archive", 404);
    const key = { id, destination, token };
    if (tail === undefined && method === "DELETE") { await archives.remove(key); return none(); }
    if (tail === undefined && method === "GET") return json(200, await archives.status(key));
    if (tail === "complete" && method === "POST") {
      const message = await signedJson(request, credentials, now());
      if (!sha256.test(message.sha256 ?? "") || message.id !== id) throw badRequest("invalid_archive_request");
      const ingest = (meta, records) => store.ingest({ device: meta.device, delivery: { destination: meta.destination }, deleted: [], ...records }, now());
      return json(200, { ok: true, ...await archives.complete(key, message.sha256, now(), validateRecords, ingest) });
    }
    if (tail !== undefined && /^(0|[1-9][0-9]{0,6})$/.test(tail) && method === "PUT") {
      const hash = request.headers.get("x-syncky-content-sha256") ?? "";
      if (!sha256.test(hash)) throw badRequest("invalid_archive_request");
      await archives.put(key, Number(tail), await readBody(request, PART_BYTES), hash, now());
      return none();
    }
    throw badRequest("method_not_allowed", 405);
  } catch (failure) {
    if (typeof failure?.code !== "string" || !Number.isInteger(failure.status)) throw failure;
    return json(failure.status, { ok: false, code: failure.code, ...(failure.missing ? { missing: failure.missing } : {}) });
  }
}
