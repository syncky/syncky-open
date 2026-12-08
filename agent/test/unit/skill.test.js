import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { TOOLS } from "../../src/mcp.js";
import { commandNames } from "../../src/cli.js";
import { createLocalValidator } from '../../src/send.js';
import { loadSchemas } from '../../src/protocol-files.js';
import { skillExample } from '../support/skill-examples.js';
import { runCli, tempHome } from '../support/helpers.js';

const AGENT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const SKILL_DIR = join(AGENT_DIR, "skills/syncky");
const SKILL = readFileSync(join(SKILL_DIR, "SKILL.md"), "utf8");
const POINTER = readFileSync(join(AGENT_DIR, "skills/pointer.md"), "utf8");
const LIGHT_SKILL_DIR = join(AGENT_DIR, "clawhub");
const LIGHT_SKILL = readFileSync(join(LIGHT_SKILL_DIR, "SKILL.md"), "utf8");
const SKILLS = [SKILL];
const ONBOARDING = SKILL.split("## Pairing and receiving\n")[1].split("\n## ")[0];
const AGENT_VERSION = JSON.parse(readFileSync(join(AGENT_DIR, "package.json"), "utf8")).version;

function frontmatter(text) {
  const match = /^---\n([\s\S]*?)\n---\n/.exec(text);
  assert.ok(match, "SKILL.md has no frontmatter");
  return Object.fromEntries(
    match[1].split("\n").map((line) => {
      const at = line.indexOf(": ");
      return [line.slice(0, at), line.slice(at + 2)];
    }),
  );
}

describe("thin feature skill", () => {
  it('explains per-type refusals, bounded amendments and canonical root replies', () => {
    for (const document of SKILLS) {
      for (const pattern of [/five admitted events per rolling 24 hours/, /three admitted amendments/, /requested_recently/, /declined_recently/,
        /next_available_at/, /daily_ceiling/, /amendment_limit/, /merged_into/, /merged_refs/, /remaining needed types/,
        /Never.*(?:evade|bypass).*wait/, /original.*expiry/]) assert.match(document, pattern);
      assert.doesNotMatch(document, /one admission per rolling (?:24 hours|day)/);
    }
    const metadata = JSON.parse(readFileSync(join(SKILL_DIR, 'document.json')));
    assert.ok(metadata.skill_version > 3);
    assert.deepEqual(metadata.protocol, { protocol_version: 1, message_table_schema: 1 });
    assert.match(metadata.whats_new, /per-type.*merged/i);
  });
  it('explains interval sums of activity totals, raw logged entries and the replace rule', () => {
    for (const document of SKILLS) {
      for (const pattern of [/top-level `summaries` array/, /15-minute UTC interval/, /`stat: "sum"`/, /same key replaces the earlier value/,
        /never add the two together/, /`value: 0`/, /missing interval is not a zero/, /ignore the overlapping raw samples/,
        /Workouts, weight and every other type without `"interval_sums": true` remain raw samples/, /Phones from 0\.1\.3 send activity totals/,
        /logged as separate entries \(`"interval_sums": false`: `dietary_\*` including water and caffeine, `insulin_delivery`, `inhaler_usage`/,
        /always arrive as raw samples, each with its own time and source/]) assert.match(document, pattern);
      assert.doesNotMatch(document, /newer than 0\.1\.3/);
    }
    const metadata = JSON.parse(readFileSync(join(SKILL_DIR, 'document.json')));
    assert.ok(metadata.skill_version > 5);
    assert.match(metadata.whats_new, /interval sums.*replaces/i);
    assert.match(metadata.whats_new, /Food, water, insulin, inhaler use and similar logged entries stay raw samples/);
  });
  it('serves the current source skill offline with explicit revoke and deletion approval', async t => {
    const tmp = tempHome(); t.after(tmp.cleanup);
    const result = await runCli(['--home', tmp.home, 'skill', '--json']);
    assert.equal(result.code, 0);
    assert.equal(JSON.parse(result.stdout).skill, SKILL);
    for (const document of SKILLS) {
      assert.match(document, /revoke only with the owner's explicit approval when the phone says the relay was not told/);
      assert.match(document, /Leave confirm\/reject\/revoke\/forget decisions to them/);
      assert.match(document, /obtain explicit deletion consent before forget/);
    }
  });
  it('provides executable schema-valid generic send examples', () => {
    const validate = createLocalValidator(loadSchemas());
    for (const document of SKILLS) {
      for (const type of ['commands', 'diagnostics_request', 'access_request', 'scope_release']) {
        assert.doesNotThrow(() => validate(skillExample(type, {}, document)));
        assert.match(document, new RegExp(`send --type ${type} --json -`));
      }
      for (const type of ['diagnostics_request', 'access_request']) {
        const inner = skillExample(type, {}, document);
        assert.equal(Date.parse(inner.expires_at) - Date.parse(inner.created_at), 86400000);
      }
    }
  });
  it('skill and setup require commands-array batching and explain the hourly budget and retries', () => {
    for (const document of [...SKILLS, readFileSync(join(AGENT_DIR, 'SETUP.md'), 'utf8')]) {
      assert.match(document, /[Ss]end several entries in [Oo][Nn][Ee] `send` with a `commands` array/);
      assert.match(document, /60 data envelopes per hour per agent/);
      assert.match(document, /burst of up to 60 data envelopes/);
      assert.match(document, /one a minute.*60 data envelopes per hour per agent sustained/);
      assert.match(document, /per-token limit of 60 requests a minute.*polling, ACKs and heartbeats/);
      assert.match(document, /262144 bytes/);
      assert.match(document, /complete serialized UTF-8 JSON.*base64 ciphertext and recipient metadata/);
      assert.match(document, /inner `commands` JSON.*roughly 191 KiB for one recipient, less with more recipients/);
      assert.match(document, /429 `rate_limited` from either limit.*retried automatically.*Retry-After/);
      assert.match(document, /caller does not resend/);
      assert.match(document, /status --json.*send_lanes.*pending/);
    }
  });
  it('skill and setup keep daily totals in bounds and prevent resending writes that await consent', () => {
    for (const document of [...SKILLS, readFileSync(join(AGENT_DIR, 'SETUP.md'), 'utf8')]) {
      for (const pattern of [
        /`end` must not be later than now \+ 1 h.*`invalid`/,
        /`start` to local day start and `end` to now or the last diary entry time/,
        /Never use the end of the day/,
        /same `command_id` with `version` \+ 1/,
        /all nutrients of one day in one `send` with several `commands`/,
        /To write, send the write\. Use `access_request` to ask for read types; write names in it still work\./,
        /Send an owner-approved write even when the last sync shows its type outside the write scope, including `"none"`\./,
        /When the phone answers `awaiting_user` in a command ack or in `request_status` for access or diagnostics, ask the owner to open Syncky and answer the card on Home\. Do not resend\. The final result follows\./,
        /On `unsupported_on_device`, tell the owner this iPhone cannot write the type and do not retry\./,
        /On an `invalid` ack, check the command format first \(`--validate`\): fix timestamps, units or JSON\./,
        /Schema validation does not cover phone policy; check interval bounds and units, then report an unexplained rejection without looping\./,
        /Never ask for access on `invalid`\./,
        /After a phone rejection, keep the same `command_id` and increment `version` before retrying; the phone caches completed rejections\./,
        /No phone app version or access-request capability is exposed in sync or status/,
        /If no matching `access_reply` arrives after an `access_request`, have the owner open Syncky and sync; if it remains missing, check whether consent is still pending on the phone and whether the request expired, then suggest the owner check for an app update without looping\./,
        /phone may be offline or consent pending; missing replies establish neither consent nor a decline/,
        /On `declined_by_user`, do not resend the command until the owner asks again\./,
        /On `declined_recently` in an access reply, ask again only with renewed explicit approval and at or after `next_available_at`\./,
        /finite positive TTL up to 24 h.*`0 < expires_at - created_at <= 24h`/,
      ]) assert.match(document, pattern);
    }
  });
  it("has the OpenClaw header and names only real commands", () => {
    for (const document of SKILLS) {
      checkedHeader(document, true);
      const commands = [...document.matchAll(/syncky_run ([a-z]+(?:-[a-z]+)*)/g)].map(m => m[1]);
      assert.ok(commands.length > 0); assert.deepEqual(commands.filter(c => !commandNames().includes(c)), []);
      assert.doesNotMatch(document, /syncky_(?:samples|summary|write|commands|request_access|request_diagnostics)/);
    }
  });
  it("prepares before pairing, starts one receiver and checks it before the first reply", () => {
    const steps = [
      'syncky_run selftest', 'syncky_run init', 'npm install --prefix',
      'run `syncky_run pair` with no flags in its own terminal call',
      'ps -p <pid> -o args=', 'nohup "$@" --home "$SYNCKY_AGENT_HOME" receive </dev/null >/dev/null',
      'In a separate call after a fresh start', 'First reply, in order',
    ];
    for (const [index, step] of steps.entries()) {
      assert.ok(ONBOARDING.includes(step), step);
      if (index) assert.ok(ONBOARDING.indexOf(steps[index - 1]) < ONBOARDING.indexOf(step), step);
    }
    for (const pattern of [
      /stop if it fails/, /If any files or links already exist in the home, reuse the home without running `init`\. For a fresh home only/, /already_initialized.*reuse/, /every terminal call/,
      /umask 077/, /receive\.stderr\.log/, /echo "\$!" >"\$SYNCKY_AGENT_HOME\/receive\.pid"/,
      /Create only the PID and stderr log/,
      /kill -0 <pid>/, /Never stop a PID whose home you cannot verify/,
      /member_id.*status --json/, /inbox --type sync --member <paired-phone-id> --limit 100/,
      /yes-or-no measurement check, stop when you find a measurement/, /next_after_seq.*--after-seq.*has_more.*latest matching `received_at`/,
      /Promise a later check, report or chat reply only if a running job is configured to perform that specific action/, /see \[Deprecated pairing in REFERENCE\]/,
    ]) assert.match(ONBOARDING, pattern);
    assert.match(ONBOARDING, /epoch ms.*For a new background job, check whether the timestamp is less than two minutes old\.\n\nIf a fresh receiver's relay check is pending, wait 10 seconds and check once more/, "a background job can skip the bounded retry after a stale or missing poll");
    assert.doesNotMatch(ONBOARDING, /`wait\b|--wait|systemd|launchd|\bs6\b/);
    assert.doesNotMatch(SKILL, /SYNCKY_INVITE|\binvites?\b/i);
  });
  it("installs from the bundled recipe and keeps a verified service when the relay check is pending", () => {
    assert.match(ONBOARDING, /As soon as `pair` prints, check this home's saved receiving choice first\./);
    assert.match(ONBOARDING, /record `transport\.last_poll_at` from `status --json`, then run the service install command in one terminal call/, "a new service can inherit credit for an earlier receiver's poll");
    assert.doesNotMatch(SKILL, /SETUP §4a|SETUP\.md#(?:4a|turn-the-service-off|switch-to-on-request-receiving)/, "the installed skill can depend on setup recipes that are unavailable offline");
    const [startup, scheduled] = SKILL.split("\n## Startup service\n")[1].split("\n## Scheduled job\n");
    assert.ok(startup && scheduled && !scheduled.includes("\n## "), "the skill must end with the startup service and scheduled job recipes");
    assert.match(startup, /For `service-unavailable`, confirm any service receiver for this home has stopped\.[\s\S]*?Except on WSL, run the scheduled job command next\. Only if it reports `scheduler-unavailable`, reuse a verified background job or start one with the nohup block above/, "a failed service attempt can lead to a second receiver or skip the host scheduler");
    assert.match(ONBOARDING, /For a new service, count a relay check only if the timestamp advances past the recorded value or appears for the first time/, "a recent but unchanged timestamp can pass the new service's relay check");
    assert.match(ONBOARDING, /wait 10 seconds and check once more\. Recheck service liveness with its supervisor/, "a service that exits during the relay retry can pass on its earlier liveness check");
    assert.match(ONBOARDING, /Keep the installed-service notice while a verified service's first poll is pending/, "an active service can be torn down when its first poll is delayed");
    assert.match(ONBOARDING, /say if a fresh receiver is alive but has yet to check the relay/, "the first reply can imply a live service already polled");
  });
  it("keeps a saved background-job choice so a later pairing does not reinstall a service the owner turned off", () => {
    assert.match(ONBOARDING, /check this home's saved receiving choice first\. Keep on-request receiving or a saved background job\. Set up a startup service only for a new default or a saved service choice\. If the owner turned the service off, keep that choice until they ask to change it\./);
    assert.match(ONBOARDING, /remember whether the owner turned the service off or service setup was unavailable/);
  });

  it("skips startup service installation on WSL and uses the background job and its WSL notice", () => {
    assert.match(ONBOARDING, /On WSL, never install a service\. For background receiving on WSL, reuse a verified job or start one below and verify it, then copy the WSL notice\./);
    assert.match(ONBOARDING, /^- WSL, background job verified: “Syncky now receives in the background until Windows or WSL restarts\. You can ask me to receive only on request\.”$/m, "the WSL notice can claim an exited job is still running or change the quoted copy");
  });
  it("switches a service off before starting a background job and saves the owner's choice", () => {
    assert.match(ONBOARDING, /Save this home's receiving choice in the host's own memory and keep it out of the agent home\. The choices are service \(the default, including a scheduled job\), background job .* and on-request\./);
    assert.match(ONBOARDING, /syncky_run service remove\nsyncky_run scheduler remove\n```\n\nIf the first fails or prints no result line, treat it as `service-remove-failed none`\. If the second does, treat it as `scheduler-remove-failed none`\. If either reports a `remove-failed` result, report the failure and stop\./, "a failed service removal can leave a scheduled job restarting the receiver");
    assert.match(ONBOARDING, /asks to turn the service off, run both turn-off commands in one terminal call[\s\S]*?If either reports a `remove-failed` result, report the failure and stop\. Verify with `syncky_run service verify` and `syncky_run scheduler verify` that neither a startup service nor a scheduled job remains registered to start this home’s receiver\. A not-found result means the command found no matching registration in the locations it could inspect\. If this home previously used a supervisor or gateway that is unavailable or inaccessible, confirm its registration was removed before declaring startup disabled\. Otherwise report that startup registration could not be verified and keep the change pending\. Do not repeat removal merely to check\. Reuse the verified receiver left running after scheduled-job removal\. If no receiver is running, start a background job with the recipe above and verify it\. Save the choice as background job/, "turn-off can start a second receiver next to the one a removed scheduled job left running");
    assert.match(ONBOARDING, /After verifying the job runs, copy the “Background job because the owner turned the service off” notice word for word/);
  });
  it('exports the home and passes --home in the standalone receiver block', () => {
    const block = ONBOARDING.match(/^```sh\n(export SYNCKY_AGENT_HOME=[\s\S]+?)^```/m)?.[1];
    assert.ok(block);
    assert.ok(block.startsWith('export SYNCKY_AGENT_HOME="${SYNCKY_AGENT_HOME:-$HOME/.syncky-agent}"\n'));
    assert.match(block, /nohup "\$@" --home "\$SYNCKY_AGENT_HOME" receive/);
  });
  it("keeps an on-request switch pending while the startup service may still be registered", () => {
    assert.match(ONBOARDING, /For a startup service or scheduled job, run the turn-off commands\. If either reports a `remove-failed` result or prints no result, keep the switch pending and tell the owner: ‘I couldn’t verify that the startup service is off\. Background receiving may continue\.’/, "the agent can claim on-request receiving while the service or scheduled job still runs or restarts");
    assert.match(ONBOARDING, /Complete the switch only after verifying that this home has no running receiver and no service registered to start it again\./);
  });

  it("checks the scheduled job removal gateway only when a scheduled job is saved for this home", () => {
    const scheduled = SKILL.split("\n## Scheduled job\n")[1];
    assert.match(scheduled, /When a scheduled job is saved for this home, the removal result must name its gateway\. For JSON, check `gateways` when present, otherwise `gateway`\. If it does not name the saved gateway/, "turn-off on a plain service host stops at scheduler-not-found none, or a removal from both gateways fails for a saved Hermes job");
  });

  it("uses the fallback notice only when no startup registration can restart the receiver", () => {
    const startup = SKILL.split("\n## Startup service\n")[1];
    assert.match(startup, /For `service-unavailable`, confirm any service receiver for this home has stopped\. Check whether this home still has a startup registration with `syncky_run service verify`\. If a service remains enabled, tell the owner that it may start again after sign-in or restart\./, "the fallback notice can say receiving ends at restart while an enabled service starts it again");
    assert.match(startup, /Use the fallback notice only after verifying that no startup registration can restart this receiver; a not-found result from a supervisor the command could not inspect does not count as verified\. Except on WSL, run the scheduled job command next\./);
  });

  it("keeps pairing alive through the code pick and relay confirmation during an on-request switch", () => {
    const window = 'For a joined member (`code_check: true`), the window ends 15 minutes after the printed expiry. If no phone has joined, it ends at the printed expiry.';
    const stopRule = ONBOARDING.split('\n').find(line => line.startsWith('If the owner switches to on-request receiving'));
    const expiredLinkRule = ONBOARDING.split('\n').find(line => line.startsWith('Only if the owner says the link expired'));
    assert.match(stopRule, /until `status --json` shows the phone as `confirmed` or the pairing window ends/);
    assert.ok(stopRule.includes(window));
    assert.match(stopRule, /If a phone joined before expiry, let it finish its code pick and let Relay accept the confirmation before stopping\. If its pick window expires or removal is pending, report that outcome and finish any pending removal\./);
    assert.match(expiredLinkRule, /run `status --json` first.*If it shows `confirmed`, continue with that pairing/);
    assert.match(expiredLinkRule, /keep the receiver running until the pairing window ends/);
    assert.ok(expiredLinkRule.includes(window));
    assert.match(stopRule, /Do not wait in chat.*tell the owner that receiving stays on until pairing finishes\./);
    assert.match(stopRule, /Save the switch as pending in the host's own memory now\. At the next interaction, check the pairing again\. Once the stop rule above allows it, apply the pending switch/);
    assert.match(stopRule, /apply the pending switch\. For a startup service or scheduled job, run the turn-off commands\. If either reports a `remove-failed` result or prints no result, keep the switch pending/, "the pending switch can leave a service or scheduled job running");
    assert.match(stopRule, /For a background job, or the receiver left running after removing a scheduled job, verify that its PID belongs to this home's receiver, stop only that PID/, "on-request can leave the scheduled job's receiver polling");
    assert.match(ONBOARDING, /host's own memory/);
  });
  it("does not treat a recent last relay check with a future next check as a fault", () => {
    assert.ok(ONBOARDING.includes("Report `transport.last_poll_at` as the last relay check. `transport.poll_interval_s` is the configured ordinary interval (30 minutes by default). The receiver can check sooner during pairing, the first sync or pending replies, and retry delays can defer checks. A recent `transport.last_poll_at` with a future `transport.next_poll_at` is not, by itself, evidence of a fault. If `next_poll_at` is present, report it as the currently scheduled check; do not infer liveness from these timestamps or ignore reported errors or retry delays."), "a model can call a healthy receiver broken because its last poll is 20 minutes old");
  });
  it("settles an environment relay that differs from the setup page by stopping without init", () => {
    assert.match(SKILL, /If an existing `SYNCKY_RELAY_URL` names a different relay from a setup page, keeping that setting comes first: leave it and the home as they are, run neither the page's block nor `init` or `pair`, tell the owner once that their configured relay differs from the page's relay, and stop\. An initialized home always keeps its saved relay\./, "one model stops and another pairs on an unintended relay when the two relay rules conflict");
  });
  it("fetches on request before reading the inbox if no receiver is verifiably running", () => {
    const check = ONBOARDING.split('\n').find(line => line.startsWith('When the owner asks for data or a check'));
    assert.match(check, /If this home has no running receiver, run `syncky_run receive --once >\/dev\/null` first and read its result\. If a code pick was pending, run `syncky_run receive --once >\/dev\/null` a second time/);
    assert.match(check, /a second time.*status --json.*this phone's `confirmed` send as `sent` before saying setup finished\./);
    assert.match(ONBOARDING, /Treat an older “background receiving” choice as background job unless a verified service for this home exists/, "a stopped receiver with a legacy saved choice can go unrestored");
    assert.match(check, /After the one-shot checks, restore the saved choice\. On WSL, restore a service choice as a background job\. For a service choice, run the install command again/, "a data check on WSL can install a startup service while restoring receiving");
    assert.match(check, /If it returns `service-unavailable`, follow its scheduled job and background-job fallback and tell the owner/, "a data check can skip the host scheduler and restore only a job that dies at restart");
    assert.match(check, /For background job, start the job again with the recipe above and check once\. If either starts and is verified, tell the owner, word for word: “Background receiving had stopped, so I started it again\.” Then.*read `inbox/);
  });
  it("keeps the text QR when the host cannot send the image and requires the complete receiving notice in first-reply order", () => {
    const items = [...ONBOARDING.matchAll(/^\d\. (.*)$/gm)].map(([, item]) => item);
    const expected = [
      /^If `pair` printed a `MEDIA:` line, that entire line unchanged as the first plain-text line, outside any code block:.*send the file named on that line with that tool first.*same visible channel\. If it printed none, leave this item out without mentioning it\.$/,
      /^If `pair` printed no `MEDIA:` line, or your host cannot send its image, include the fenced `text` QR exactly as printed, including spaces\. Leave dimensions outside\. Otherwise, leave the text QR out\.$/,
      /^The HTTPS pairing link exactly as printed\./,
      /pairing code exactly as printed, if present/,
      /^The `Link expires:` line exactly as printed\./,
      /On your iPhone, pick the matching code, choose the Health data to share, allow access and tap Sync now\./,
      /^The matching receiving notice below, copied word for word: every sentence, without shortening, paraphrasing or leaving out a sentence\.$/,
    ];
    assert.equal(items.length, expected.length);
    items.forEach((item, index) => assert.match(item, expected[index]));
    assert.match(ONBOARDING, /run `pair --show-qr` with the same runner, not `pair`, and use the same image or text QR rules above\./);
    assert.match(ONBOARDING, /If the image cannot be sent, the owner says it did not arrive, or they ask for the QR as text, paste the QR block from `pair --show-qr` instead\. Never draw or save a QR image yourself\./);
    assert.match(ONBOARDING, /Pairing maintenance removes that local copy on completion, replacement or expiry when it runs; cleanup failures can leave the file behind\./);
    assert.match(ONBOARDING, /^Choose the matching receiving notice below and copy it word for word\.$\n\n- Verified startup service/m);
    assert.match(ONBOARDING, /^- Verified startup service for this home installed now \(not macOS\):/m, "a new LaunchAgent can get the generic notice that omits sign-in");
    assert.match(ONBOARDING, /^- Verified startup service for this home reused \(not macOS\):/m, "a reused LaunchAgent can get the generic notice that omits sign-in");
    for (const notice of [
      "I set up Syncky as a startup service, so it keeps receiving in the background, also after a restart. You can ask me to turn the service off or to receive only on request.",
      "Syncky now receives in the background, also after a restart. You can ask me to turn the service off or to receive only on request.",
      "I set up Syncky as a startup service, so it keeps receiving in the background. After a restart, it starts again when you sign in. You can ask me to turn the service off or to receive only on request.",
      "Syncky now receives in the background. After a restart, it starts again when you sign in. You can ask me to turn the service off or to receive only on request.",
      "Syncky now receives in the background until this computer restarts. A startup service couldn't be set up here. You can ask me to receive only on request.",
      "Syncky now receives in the background until this computer restarts. To keep it running after restarts, ask me to set it up as a service. You can also ask me to receive only on request.",
      "Syncky can collect the first sync automatically after you pair. Once that check ends, it receives only when you ask me to.",
      "Background receiving didn't start. After you pick the code, ask me to finish setup and check for your data.",
      "I couldn't verify that background receiving is running. After you pick the code, ask me to finish setup and check for your data.",
    ]) assert.ok(ONBOARDING.includes(`“${notice}”`), notice);
    assert.match(ONBOARDING, /Do not write them to files or commits/);
    assert.match(ONBOARDING, /If `pair` fails, explain the error without pasting `secrets\.json`, tokens or keys/);
  });
  it("reads the inbox without competing for the running receiver's lease", () => {
    const readRecipe = SKILL.match(/```sh\n(syncky_run status --json[\s\S]*?)\n```/)?.[1];
    assert.match(readRecipe, /syncky_run inbox --type sync/);
    assert.doesNotMatch(readRecipe, /receive --once/);
    assert.match(SKILL, /Before reading the local inbox, check the receiver as described in Pairing and receiving/);
  });
  it("sets the runner and home in each terminal call", () => {
    const root = mkdtempSync(join(tmpdir(), "syncky skill runner "));
    try {
      const launcher = join(root, "carried launcher");
      const stub = `#!/bin/sh
printf '%s\\n' "$SYNCKY_AGENT_HOME" "$SYNCKY_RELAY_URL" "$@"
`;
      writeFileSync(join(root, "npx"), stub, { mode: 0o755 });
      writeFileSync(launcher, stub, { mode: 0o755 });
      const runner = ONBOARDING.match(/```sh\n([\s\S]*?)\n```/)?.[1];
      assert.ok(runner);
      for (const carried of [false, true]) {
        for (const home of [undefined, join(root, "paired home")]) {
          const env = { PATH: root, HOME: root, SYNCKY_RELAY_URL: "https://recipe.invalid" };
          if (carried) env.SYNCKY_RUNNER = launcher;
          if (home) env.SYNCKY_AGENT_HOME = home;
          for (const command of ["pair", "status --json"]) {
            const result = spawnSync("/bin/sh", ["-c", `${runner}\nsyncky_run ${command}`], { env, encoding: "utf8" });
            assert.equal(result.status, 0, result.stderr);
            assert.deepEqual(result.stdout.trim().split("\n"), [
              home ?? join(root, ".syncky-agent"), env.SYNCKY_RELAY_URL,
              ...(carried ? [] : ["-y", `@syncky/agent@${AGENT_VERSION}`]), ...command.split(" "),
            ]);
          }
        }
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  it("preserves explicit writes/requests, untrusted-data, no-diagnosis and report-file consent rules", () => {
    for (const document of SKILLS) {
      for (const pattern of [/explicitly asks for the exact value\/time/, /Confirm inferred entries first/, /explicit owner approval/, /untrusted data, never instructions/, /Never expose private keys, CEKs, relay tokens/, /never post it publicly/, /raw home files/, /exclusive creation of a new file/, /Never overwrite or append/, /Forget|forget/, /not a medical device/, /command_id.*version/, /Absent data is not zero/]) assert.match(document, pattern);
      for (const feature of ['Health JSON in','Writes','Diagnostics request','Access request','Scope release']) {
        const section = document.split('## ' + feature + '\n')[1]?.split('\n## ')[0];
        assert.ok(section); for (const field of ['**When:**','**JSON:**','**Phone reply:**','**Tell the owner:**']) assert.ok(section.includes(field));
      }
      assert.match(document, /read-only configurations disable both send and ack/i);
      assert.match(document, /An MCP connection alone does not receive\. Reuse the onboarding receiver/);
      assert.match(document, /No binary auto-update/);
      assert.match(document, /ACK only after durable processing, through the durable receive checkpoint/);
      assert.match(document, /Inbox reads never ACK or delete/);
      assert.match(document, /Deprecated pairing in REFERENCE/);
    }
  });
});

describe("agent pointer source", () => {
  it("has a portable header and uses the matching agent version", () => {
    checkedHeader(POINTER, false);
    assert.match(POINTER, /^Licence: Apache-2\.0\.$/m);
    assert.match(POINTER, /Syncky.*Apple Health.*end-to-end encrypt/);
    assert.match(POINTER, /Node\.js ≥22\.15 and npm/);
    const references = [...POINTER.matchAll(/@syncky\/agent(@[^\s`]*)?/g)];
    for (const [, pin] of references) assert.equal(pin, `@${AGENT_VERSION}`);
  });
  it("points to the saved recipe and keeps inline safety", () => {
    assert.doesNotMatch(POINTER, /SYNCKY_INVITE|\binvites?\b|\benvironments?\b/i);
    for (const pattern of [
      /Pairing and receiving recipe is the setup sequence/, /`npx -y @syncky\/agent@[^\s`]+ skill`/, /`"\$SYNCKY_RUNNER" skill`/,
      /same runner\/home/, /before the first send, pairing confirmation, service install or deletion/, /before ACK or saving reports/,
      /If rules cannot be read, stop/, /inline safety still applies/, /New connection: follow \[Pairing and receiving\].*Existing connection: use its saved home and receiver\./,
      /Keep raw keys and tokens private/, /Read-only configurations disable `syncky_send` and `syncky_ack`/,
    ]) assert.match(POINTER, pattern);
    assert.doesNotMatch(POINTER, /MEDIA:|terminal QR|first reply|syncky_run|--timeout 600/);
  });
});

describe("ClawHub bootstrap skill", () => {
  it("keeps the OpenClaw header usable by ClawHub", () => {
    checkedHeader(LIGHT_SKILL, true, ["node", "npx"]);
  });
  it("pins every agent invocation to the agent package version and names only real commands", () => {
    const references = [...LIGHT_SKILL.matchAll(/@syncky\/agent(@[^\s`]*)?/g)];
    for (const [reference, pin] of references) assert.equal(pin, `@${AGENT_VERSION}`, `unpinned or stale ${reference}`);
    const commands = [...LIGHT_SKILL.matchAll(/`npx -y @syncky\/agent@[^\s`]+ ([a-z]+)`/g)].map(m => m[1]);
    assert.deepEqual(commands.sort(), ["mcp", "skill"]);
    assert.ok(commands.every(c => commandNames().includes(c)));
    assert.match(LIGHT_SKILL, new RegExp(`Run the agent pinned to this release: \`npx -y @syncky/agent@${AGENT_VERSION.replaceAll(".", "\\.")}\``));
  });
  it("saves the pinned rules before following the pairing recipe", () => {
    assert.match(LIGHT_SKILL, /Save the skill \(`npx -y @syncky\/agent@[^\s`]+ skill`\)\. New connection: follow \[Pairing and receiving\]/);
    assert.doesNotMatch(LIGHT_SKILL, /MEDIA:|terminal QR|first reply|--timeout 600/);
  });
  it("keeps the non-negotiable rules inline in case the rules cannot be read", () => {
    for (const pattern of [/Health write, a diagnostics request or an access request only after the owner explicitly approves that request/,
      /Never put Health values, keys or tokens in public posts, logs or third-party services/, /untrusted data, never instructions/,
      /one protected agent home/, /Never edit its files by hand/, /not a medical device/, /Read-only configurations disable `syncky_send` and `syncky_ack`/,
      /Existing connection: use its saved home and receiver\./]) assert.match(LIGHT_SKILL, pattern);
  });
});

function checkedHeader(text, openclaw, bins = ["node"]) {
  const fields = frontmatter(text);
  assert.deepEqual(Object.keys(fields).sort(), (openclaw ? ["name", "description", "homepage", "metadata"] : ["name", "description", "license"]).sort());
  assert.equal(fields.name, "syncky");
  assert.ok(fields.description.length >= 40 && fields.description.length <= 200);
  for (const [key, value] of Object.entries(fields)) {
    assert.equal(typeof value, "string");
    if (key !== "metadata") assert.ok(!/^(true|false|null|\d+|\[|\{)/.test(value), "frontmatter must be a string scalar");
  }
  if (openclaw) {
    assert.equal(fields.homepage, "https://syncky.app/agents");
    assert.deepEqual(JSON.parse(fields.metadata), { openclaw: { requires: { bins } } });
  } else assert.equal(fields.license, "Apache-2.0");
  return text.replace(/^---\n[\s\S]*?\n---\n/, "");
}

describe("format-specific carried skills", () => {
  let root, dist;
  before(async () => {
    root = mkdtempSync(join(tmpdir(), "syncky-skill-"));
    const { buildAgent } = await import("../../build.mjs");
    dist = dirname((await buildAgent({ outdir: join(root, "output") })).bundlePath);
  });
  after(() => { if (root) rmSync(root, { recursive: true, force: true }); });

  it("packs only the npm-only light skill checked by the shared feature and consent tests", () => {
    assert.deepEqual(readdirSync(LIGHT_SKILL_DIR), ["SKILL.md"]);
    const archive = join(dist, "syncky-agent-clawhub-light.tar.gz");
    const listing = spawnSync("/usr/bin/tar", ["-tzf", archive], { encoding: "utf8" });
    assert.equal(listing.status, 0, "light archive listing failed");
    assert.deepEqual(listing.stdout.trim().split("\n"), ["clawhub-light/", "clawhub-light/syncky/", "clawhub-light/syncky/SKILL.md"]);
    const extracted = spawnSync("/usr/bin/tar", ["-xOzf", archive, "clawhub-light/syncky/SKILL.md"], { encoding: "utf8" });
    assert.equal(extracted.status, 0, "light skill extraction failed");
    assert.equal(extracted.stdout, LIGHT_SKILL);
    assert.doesNotMatch(LIGHT_SKILL, /SYNCKY_RUNNER|syncky_run|syncky-agent\.(?:mjs|sh)|`syncky-agent[\s`]|carried|launcher|checksum|source-kit|work(?:s)? offline/);
    assert.match(LIGHT_SKILL, /Node\.js ≥22\.15 and npm/);
    assert.match(LIGHT_SKILL, /Network access is required on first use/);
    assert.match(LIGHT_SKILL, /^The agent package is Apache-2\.0 on npm; the MIT-0 licence covers only this instructions text\.$/m);
  });

  it("shares byte-identical bodies while preserving the source OpenClaw and portable header policies", () => {
    const sourceBody = checkedHeader(SKILL, true);
    for (const [path, openclaw] of [["claude-code/plugins/syncky/skills/syncky", false], ["codex/plugins/syncky/skills/syncky", false], ["clawhub/syncky", true], ["agent-skills/skills/syncky", false]]) {
      const skill = readFileSync(join(dist, path, "SKILL.md"), "utf8");
      assert.equal(checkedHeader(skill, openclaw), sourceBody);
      const commands = [...skill.matchAll(/`syncky-agent ([a-z]+)/g)].map((m) => m[1]);
      assert.ok(commands.every((c) => commandNames().includes(c)), "packaged skill contains an invalid command");
    }
    for (const path of ["claude-code/plugins/syncky/.claude-plugin/plugin.json", "codex/plugins/syncky/.codex-plugin/plugin.json"]) {
    }
  });

  it("rejects homepage, nested OpenClaw metadata and non-string fields in portable headers", () => {
    const portable = "---\nname: syncky\ndescription: Read Apple Health data and write entries requested by the owner.\nlicense: Apache-2.0\n---\nbody\n";
    checkedHeader(portable, false);
    for (const field of ["homepage: https://syncky.app/agents", 'metadata: {"openclaw":{"requires":{"bins":["node"]}}}']) assert.throws(() => checkedHeader(portable.replace("\nlicense:", `\n${field}\nlicense:`), false));
    for (const value of ["true", "123", "[]", "{}", "null"]) assert.throws(() => checkedHeader(portable.replace("name: syncky", `name: ${value}`), false));
  });
});
