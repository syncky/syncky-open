import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const SETUP = readFileSync(new URL("../../SETUP.md", import.meta.url), "utf8");
const SKILL = readFileSync(new URL("../../skills/syncky/SKILL.md", import.meta.url), "utf8");
const REFERENCE = readFileSync(new URL("../../docs/REFERENCE.md", import.meta.url), "utf8");
const CONTINUOUS = SETUP.split("\n## 4. Background receive\n")[1].split("\n## 5.")[0];
const startupLink = /\[Startup service\]\(skills\/syncky\/SKILL\.md#startup-service\)/;

describe("setup startup service pointers", () => {
  it("uses Linux Node inside WSL and points Windows users to the verified background-job path", () => {
    for (const doc of [SETUP, SKILL, REFERENCE]) {
      assert.match(doc, /On Windows, run setup, receiving and MCP with Linux Node inside WSL.*Linux filesystem.*same POSIX recipe/);
      assert.match(doc, /Native Windows Node cannot pass the agent's home permission checks/);
      assert.doesNotMatch(doc, /node\.exe|PowerShell|Task Scheduler/i);
    }
    assert.match(CONTINUOUS, /On WSL the skill uses the background job instead\./);
    assert.match(SKILL, /^- WSL, background job verified: “.+”$/m);
  });

  it("keeps the §4a anchor and points to the canonical offline recipe instead of duplicating service setup", () => {
    assert.match(CONTINUOUS, /^## 4a\. Keep it running after a restart$/m);
    assert.match(CONTINUOUS, startupLink);
    assert.match(CONTINUOUS, /systemd user service with linger, a macOS LaunchAgent and s6-overlay with `\/etc\/services\.d`/);
    assert.doesNotMatch(CONTINUOUS, /^```|enable --now|launchctl bootstrap|nohup "\$@"/m);
    assert.match(SKILL, /^## Startup service$/m);
  });

  it("keeps bounded supervisor diagnostics and directs invalid tokens to the recovery anchor", () => {
    assert.match(CONTINUOUS, /journalctl --user -u <name> -n 30 --no-pager/);
    assert.ok(CONTINUOUS.includes("`launchctl print gui/$(id -u)/<name> | grep -E '^[[:space:]]*(state|last exit code) = '`"));
    assert.match(CONTINUOUS, /s6-svstat \/run\/service\/<name>/);
    assert.match(CONTINUOUS, /Exit 1 means usage\. Exit 3 means `invalid_token`\./);
    assert.match(CONTINUOUS, /\[recovery section\]\(#recover-when-invalid_token-arrives-before-any-phone-joined\)/);
    assert.match(SETUP, /^### Recover when `invalid_token` arrives before any phone joined$/m);
  });

  it("tells the operator how to remove the service and points on-request receiving to the pairing stop rule", () => {
    const turnOff = CONTINUOUS.split("\n### Turn the service off\n")[1].split("\n### ")[0];
    const onRequest = CONTINUOUS.split("\n### Switch to on-request receiving\n")[1];
    assert.match(turnOff, /`syncky service remove` and `syncky scheduler remove`/);
    assert.match(turnOff, /switching to a background job/);
    assert.match(onRequest, /`syncky service remove` and `syncky scheduler remove`/);
    assert.match(onRequest, /\[Pairing and receiving\]\(skills\/syncky\/SKILL\.md#pairing-and-receiving\) stop rule/);
    assert.doesNotMatch(onRequest, /background job/);
  });
});
