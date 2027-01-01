import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { readHomeState } from "../../src/home-state.js";
import { createThinInbound } from "../../src/thin-inbound.js";
import { delivery, keys, now, self, setup } from "../support/thin-transport.js";

const root = process.env.SYNCKY_PACKED_AGENTS;
test("older packed agents still receive and retain a sync with run metadata", {
  skip: root ? false : "Set SYNCKY_PACKED_AGENTS to a folder of agent bundles or npm tarballs",
}, async t => {
  const files = readdirSync(root, { recursive: true }).filter(name => /\.(mjs|tgz)$/.test(name));
  assert.ok(files.length, "No .mjs bundles or .tgz packages found in SYNCKY_PACKED_AGENTS");
  for (const name of files) await t.test(name, async t => {
    const { home, transport } = setup(t);
    let file = join(root, name);
    if (name.endsWith(".tgz")) {
      const bundle = execFileSync("tar", ["-xOf", file, "package/dist/syncky-agent.mjs"], { maxBuffer: 32 * 1024 * 1024 });
      file = join(home, "syncky-agent.mjs");
      writeFileSync(file, bundle, { mode: 0o600 });
    }
    const { modules } = await import(pathToFileURL(file));
    const table = modules["protocol-files.js"].loadJson("messages.json");
    const inner = { v: 1, type: "sync", device: keys.dev1.member_id, actions: [], scope: { read: "all", write: "all" }, run: {
      push_sent_at: new Date(now().getTime() - 1500).toISOString(), started_by: "push", joined_by: ["background"], started_at: now().toISOString(),
      app_at_start: "background", app_now: "on_screen", process_age_s: 12, app: "1.1.0 (102)",
    } };
    const first = { ...inner, run: { ...inner.run, process_age_s: 10 } };
    const current = createThinInbound({ home, transport, self, now });
    assert.equal((await current.receive(await delivery(transport, 1, first))).status, "stored");
    const member = () => readHomeState(home).members[keys.dev1.member_id];
    const saved = member().last_sync;
    assert.ok(saved);
    const older = modules["thin-inbound.js"].createThinInbound({
      home, self, now, transport: modules["thin-transport.js"].createThinTransport({ table }),
    });
    assert.equal((await older.receive(await delivery(transport, 2, inner))).status, "stored");
    const records = modules["runtime.js"].readInbox(home, { type: "sync" }).records;
    assert.deepEqual(records.map(record => record.inner), [first, inner]);
    assert.deepEqual(member().last_sync, saved);
    await older.receive(await delivery(transport, 3, { v: 1, type: "unpair", reason: "user" }));
    assert.equal(member().unpair_reason, "user");
    assert.equal(member().last_sync, undefined);
  });
});
