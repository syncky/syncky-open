import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const AGENT = fileURLToPath(new URL("../agent.mjs", import.meta.url));
const source = readFileSync(AGENT, "utf8");
const ALLOWED = new Set([
  "@hpke/core", "@hpke/dhkem-x25519", "@hpke/chacha20poly1305", "qrcode-terminal",
  "qrcode-terminal/vendor/QRCode/index.js", "qrcode-terminal/vendor/QRCode/QRErrorCorrectLevel.js",
]);

function specifiers(text) {
  const found = [];
  for (const m of text.matchAll(/^\s*(?:import|export)\b[^;]*?\bfrom\s*["']([^"']+)["']/gms)) found.push(m[1]);
  for (const m of text.matchAll(/^\s*import\s*["']([^"']+)["']/gm)) found.push(m[1]);
  for (const m of text.matchAll(/\bimport\s*\(\s*([^)]*)\)/g)) found.push(m[1].trim().replace(/^["'`]|["'`]$/g, ""));
  for (const m of text.matchAll(/\brequire\s*\(\s*([^)]*)\)/g)) found.push(m[1].trim().replace(/^["'`]|["'`]$/g, ""));
  return found;
}

describe("agent.mjs standalone imports", () => {
  it("is an executable node script", () => {
    assert.equal(source.split("\n")[0], "#!/usr/bin/env node");
  });

  it("stays within 500 lines", () => {
    assert.ok(source.split("\n").length - Number(source.endsWith("\n")) <= 500);
  });

  it("imports only node: built-ins, the three @hpke packages and qrcode-terminal", () => {
    const found = specifiers(source);
    assert.ok(found.includes("node:fs"), "the import scan found nothing; the pattern is broken");
    for (const spec of found) {
      assert.ok(spec.startsWith("node:") || ALLOWED.has(spec), `agent.mjs imports ${spec}`);
    }
  });

  it("never reaches into the full agent", () => {
    assert.doesNotMatch(source, /agent\/src|\.\.\/\.\.\/agent|from\s*["']\.{1,2}\//);
  });

});

it("documents v3 pairing, scope omission and the full-agent fallback", () => {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  assert.match(readme, /⚠️ Requested scope is deliberately not handled/);
  assert.match(readme, /no `--read`\/`--write`, generic `send`/);
  assert.match(readme, /full agent.*agent\/SETUP\.md/);
  assert.match(readme, /The minimal CLI is v3 only/);
  assert.match(readme, /The v3 parser rejects every key outside the v3 link fields/);
  assert.doesNotMatch(source, /requested_scope/);
});
