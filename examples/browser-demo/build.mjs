#!/usr/bin/env node
import { copyFileSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { build } from "esbuild";

const HERE = fileURLToPath(new URL(".", import.meta.url));
export const STATIC_FILES = ["index.html", "demo.css"];

export function relayOrigin(value) {
  const url = URL.parse(value ?? "");
  if (!url || !/^https?:$/.test(url.protocol) || url.origin !== value.replace(/\/$/, "")) throw new Error("--relay must be an http(s) origin, for example https://relay.syncky.app");
  return url.origin;
}

export function homeOpensAt(value) {
  if (value === undefined) return null;
  const at = Date.parse(value);
  if (!Number.isFinite(at)) throw new Error("--home-opens must be a date and time, for example 2030-01-01T00:00:00Z");
  return at;
}

export async function buildDemo({ relay = "https://relay.syncky.app", homeOpens, out = join(HERE, "dist") } = {}) {
  const origin = relayOrigin(relay);
  const opensAt = homeOpensAt(homeOpens);
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  await build({
    entryPoints: [join(HERE, "src/main.mjs")],
    outfile: join(out, "demo.js"),
    bundle: true,
    format: "esm",
    platform: "browser",
    target: ["safari17", "chrome120"],
    minify: true,
    legalComments: "eof",
    logLevel: "warning",
    define: { __SYNCKY_RELAY__: JSON.stringify(origin), __SYNCKY_HOME_OPENS__: JSON.stringify(opensAt) },
  });
  for (const file of STATIC_FILES) copyFileSync(join(HERE, file), join(out, file));
  return { out, files: ["demo.js", ...STATIC_FILES], relay: origin, size: readFileSync(join(out, "demo.js")).length };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const { values } = parseArgs({ options: { relay: { type: "string" }, "home-opens": { type: "string" }, out: { type: "string" } }, strict: true });
  try {
    const { "home-opens": homeOpens, ...options } = values;
    const result = await buildDemo({ ...options, homeOpens });
    console.log(`browser demo: ${result.files.join(", ")} in ${result.out} (relay ${result.relay}, demo.js ${result.size} bytes)`);
  } catch (err) {
    console.error(err.message);
    process.exitCode = 2;
  }
}
