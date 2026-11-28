import { createServer } from "node:http";
import { once } from "node:events";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { pathToFileURL } from "node:url";
import { openSqlite } from "./sql.js";
import { createStore } from "../src/store.js";
import { handle } from "../src/handler.js";
import { canonicalOrigin } from "../src/security.js";
import { PART_BYTES } from "../src/archive.js";
import { authorized, initializedCredentials } from "../src/crypto.js";
import { createArchives } from "./archives.js";
import { dirname, join } from "node:path";

const reject = (status, code) => Response.json({ ok: false, code }, { status, headers: { "Cache-Control": "no-store" } });
const invalid = () => { throw new Error("invalid_configuration"); };

function publicOrigin(value) {
  try {
    const parsed = new URL(value);
    if (parsed.pathname !== "/" || parsed.search || parsed.hash) return invalid();
    return canonicalOrigin(value);
  } catch { return invalid(); }
}

async function bodyOf(incoming, cap) {
  const length = incoming.headers["content-length"];
  if (length !== undefined && !/^[0-9]+$/.test(length)) throw Object.assign(new Error(), { status: 400, code: "invalid_content_length" });
  if (Number(length) > cap) throw Object.assign(new Error(), { status: 413, code: "payload_too_large" });
  let size = 0;
  const chunks = [];
  for await (const chunk of incoming.iterator({ destroyOnReturn: false })) {
    size += chunk.byteLength;
    if (size > cap) throw Object.assign(new Error(), { status: 413, code: "payload_too_large" });
    chunks.push(chunk);
  }
  return chunks.length ? Buffer.concat(chunks, size) : undefined;
}

async function writeResponse(response, outgoing) {
  outgoing.writeHead(response.status, Object.fromEntries(response.headers));
  if (response.body) await pipeline(Readable.fromWeb(response.body), outgoing);
  else outgoing.end();
}

export async function startServer(options = {}) {
  const origin = publicOrigin(options.publicUrl);
  if (typeof options.adminPassword !== "string" || !options.adminPassword || Buffer.byteLength(options.adminPassword) > 1024) invalid();
  const port = options.port ?? 3000;
  if (!Number.isInteger(port) || port < 0 || port > 65535) invalid();
  const databasePath = options.databasePath ?? "/data/own-server.sqlite";
  const sql = openSqlite(databasePath);
  const archives = createArchives({ directory: options.archiveDirectory ?? join(dirname(databasePath), "archives"), ...(options.archiveMaxBytes ? { maxBytes: options.archiveMaxBytes } : {}) });
  let store;
  try { store = createStore(sql); } catch { sql.close(); throw new Error("storage_unavailable"); }
  const server = createServer({ requestTimeout: 660_000, headersTimeout: 10_000, keepAliveTimeout: 5_000 }, async (incoming, outgoing) => {
    let response;
    try {
      if (!incoming.url?.startsWith("/") || incoming.url.startsWith("//")) {
        response = reject(400, "invalid_target");
      } else {
        const url = new URL(origin + incoming.url);
        const part = incoming.method === "PUT" && url.pathname.startsWith("/server/archive/");
        const cap = url.pathname === "/server" ? 1_000_000 : url.pathname === "/mcp" ? 65_536 : part ? PART_BYTES : 16_384;
        const credentials = part ? store.credentials() : null;
        const admitted = !part || initializedCredentials(credentials) && await authorized(new Headers(incoming.headers), credentials);
        const body = admitted ? await bodyOf(incoming, cap) : undefined;
        const request = new Request(url, { method: incoming.method, headers: incoming.headers, body });
        response = await handle(request, { store, archives, adminPassword: options.adminPassword, publicUrl: origin, ...(options.now ? { now: options.now } : {}) });
      }
    } catch (error) {
      response = ["payload_too_large", "invalid_content_length"].includes(error?.code) ? reject(error.status, error.code) : reject(400, "invalid_body");
    }
    if (outgoing.destroyed) return;
    if (!incoming.complete || response.status === 413 || response.status === 400) {
      incoming.pause();
      outgoing.shouldKeepAlive = false;
      response.headers.set("Connection", "close");
    }
    try { await writeResponse(response, outgoing); } catch { outgoing.destroy(); }
  });
  server.on("clientError", (_error, socket) => { socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"); });
  try {
    server.listen(port, options.host ?? "0.0.0.0");
    await once(server, "listening");
  } catch { sql.close(); throw new Error("listener_unavailable"); }
  const clock = options.now ?? (() => Math.floor(Date.now() / 1000));
  await archives.prune(clock());
  const pruning = setInterval(() => { archives.prune(clock()).catch(() => {}); }, options.pruneIntervalMs ?? 3_600_000).unref();
  let closing;
  return {
    server, sql, archives, port: server.address().port,
    close() {
      closing ??= new Promise((resolve, rejectClose) => {
        clearInterval(pruning);
        server.close(error => {
          try { sql.close(); } catch { rejectClose(new Error("storage_unavailable")); return; }
          if (error) rejectClose(new Error("shutdown_failed")); else resolve();
        });
        server.closeIdleConnections();
      });
      return closing;
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const port = process.env.PORT === undefined ? 3000 : Number(process.env.PORT);
    const runtime = await startServer({ publicUrl: process.env.PUBLIC_URL, adminPassword: process.env.ADMIN_PASSWORD, databasePath: process.env.DATABASE_PATH ?? "/data/own-server.sqlite", port,
      ...(process.env.ARCHIVE_MAX_BYTES === undefined ? {} : { archiveMaxBytes: /^[1-9][0-9]{0,15}$/.test(process.env.ARCHIVE_MAX_BYTES) ? Number(process.env.ARCHIVE_MAX_BYTES) : invalid() }) });
    const shutdown = () => { runtime.close().catch(() => { process.exitCode = 1; }); };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  } catch {
    process.stderr.write("Server could not start.\n");
    process.exitCode = 1;
  }
}
