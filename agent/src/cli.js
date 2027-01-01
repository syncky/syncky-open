import fs from 'node:fs';
import { spawn as nodeSpawn } from 'node:child_process';
import os from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { errorHint, homeActionHint, safeErrorCode, savedFaultLine, waitFault } from './error-guidance.js';
import { LocalStateError, POLL_INTERVAL_MIN_S, agentHome, errorDetail, loadConfigFile, resolveConfig, saveSelfUpdate, skillUpdatesEnabled } from './config.js';
import { LEVELS, createLogger } from './log.js';
import { createRuntime, readHomeSkill, readSkill, validateSend, AGENT_VERSION, INBOX_MAX_LIMIT } from './runtime.js';
import { createSkillUpdater } from './skill-update.js';
import { UPDATE_RESTART_EXIT_CODE } from './self-update.js';
import { SELF_UPDATE_NOTICE, registerAgent } from './register.js';
import { createPairingService, readPairingFile } from './pairing.js';
import { hermesRoot, hostMediaDirective, isInsideDirectory } from './pair-qr.js';
import { pairOutput } from './pair-output.js';
import { readHomeState, updateHomeState } from './home-state.js';
import { loadSecrets } from './secrets.js';
import { runMcp } from './mcp.js';
import { ask, remind } from './ask.js';
import { fitCardPages } from './ask-pages.js';
import { askResult } from './ask-result.js';
import { cardPlaceOutput, runCardPlace } from './card-place.js';
import { cardCommand } from './card-command.js';
import { cardEvents, sendCardSignal } from './card-events.js';
import { checkBlobSize, putBlob } from './blob.js';
import { homeCommand } from './home-command.js';
import { homeActionOutput, runHomeAction } from './home-action-results.js';
import { ratingProblem, sendRating } from './rate-workout.js';
import { freeSlots, slotOptions } from './calendar-slots.js';
import { PageError } from './pages.js';
import { parseRawInner } from './thin-transport.js';
import { readResult, readTargets, sendRead } from './read-actions.js';
import { runSelftest } from './selftest.js';
import { protocolDir } from './protocol-files.js';
import { DEFAULT_TIMEOUT_MS, RelayError } from './relay-client.js';
import { isMemberId, isPairingId, isUuidV7 } from './ids.js';
import { isPairUriName } from './pair-uri.js';
import { abortableSleep } from './transport-time.js';
import { retryHomeLock, retryReceiverLock } from './thin-lock.js';
import { openPrivateAppend, receiverLockHeld, withHomeLock } from './protected-files.js';
import { pairingAccessView, PAIRING_REPLY_MS } from './pairing-access.js';
import { commands, globalFlags } from './cli-commands.js';
import { runServiceScript, SERVICE_MODES } from './service.js';
export { commandNames } from './cli-commands.js';

export const EXIT = Object.freeze({ ok: 0, usage: 1, relay: 2, invalidToken: 3, local: 4 });
export class UsageError extends Error { constructor(message) { super(message); this.name = 'UsageError'; this.code = 'invalid_arguments'; } }
const internalCommands = { 'pair-waiter': { max: 1 } };
const PAIR_WAITER_GRACE_MS = 60000;
const PAIR_WAITER_COLLECTION_MS = 30 * 60_000;
const CLI_ENTRY = fileURLToPath(typeof __SYNCKY_AGENT_BUNDLE__ === 'undefined'
  ? new URL('../bin/syncky-agent.js', import.meta.url) : import.meta.url);
export function generalHelp() { return `usage: syncky-agent <command> [options]\n\n${Object.values(commands).filter(c => c.listed !== false).map(c => '  ' + c.usage).join('\n')}\n\nGlobal: --home <dir> --relay <url> --url-scheme <scheme> --log-level <level> --help --version\n--url-scheme selects the HTTPS pairing site: syncky uses syncky.app, syncky-<label> uses <label>.syncky.app; on a syncky.app relay the label must match relay-<label>, otherwise invalid_url_scheme. The app accepts a labelled site only with its matching relay; for other relays use syncky or add no scheme setting. Keep any scheme setting that is already set.\nJSON output: --json (send instead requires --json <file|-> as input).\nExit: 0 success, 1 usage, 2 relay, 3 invalid_token, 4 local state, 75 a continuously running receive installed an update and must be started again.\n`; }
export function commandHelp(command) { return `usage: syncky-agent ${commands[command]?.usage ?? '<command>'}\n${commands[command]?.details ? '\n' + commands[command].details + '\n' : ''}`; }
export function parseArgs(argv) {
  const command = argv.find((arg, i) => !arg.startsWith('-') && (i === 0 || !['--home','--relay','--url-scheme','--log-level'].includes(argv[i - 1])));
  const spec = commands[command], modeArgs = argv.slice(argv.indexOf(command) + 1);
  const mode = spec?.inputJsonMode && modeArgs.find((arg, index) => ['set', 'signal', 'events', 'remove', 'result', 'add', 'move', 'resize', 'goal', 'source', 'layout', 'rule', 'schedule', 'status', 'apply'].includes(arg)
    && !['string', 'repeat'].includes((spec.flags[modeArgs[index - 1]?.slice(2)] ?? globalFlags[modeArgs[index - 1]?.slice(2)])));
  const jsonInput = command === 'send' || Boolean(spec?.inputJsonMode?.includes(mode));
  const types = { ...globalFlags, ...spec?.flags, json: jsonInput ? 'string' : 'boolean' };
  const flags = {}, positionals = []; let found = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') { positionals.push(...argv.slice(i + 1)); break; }
    if (arg === '-h') { flags.help = true; continue; }
    if (arg.startsWith('--')) {
      const [name, ...tail] = arg.slice(2).split('='), type = types[name];
      if (!type) throw new UsageError('unknown option');
      if (name === 'prune' && Object.hasOwn(flags, name)) throw new UsageError('inbox --prune can only be specified once');
      if (type === 'boolean') { if (tail.length) throw new UsageError('boolean option takes no value'); flags[name] = true; }
      else if (type === 'repeat') {
        const value = tail.length ? tail.join('=') : argv[++i];
        if (!value || value.startsWith('--')) throw new UsageError('option needs a value');
        (flags[name] ??= []).push(value);
      }
      else if (type === 'optional-string') {
        const next = argv[i + 1];
        const value = tail.length ? tail.join('=') : next !== undefined && !next.startsWith('-') && (found || next !== command) ? argv[++i] : true;
        if (value === '') throw new UsageError('option needs a value');
        flags[name] = value;
      }
      else { const value = tail.length ? tail.join('=') : argv[++i]; if (value === undefined || value.startsWith('--')) throw new UsageError('option needs a value'); flags[name] = value; }
    } else if (!found && arg === command) found = true;
    else if (arg.startsWith('-') && arg !== '-') throw new UsageError('unknown option');
    else positionals.push(arg);
  }
  return { command: command ?? null, flags, positionals };
}
const integer = (value, min, max) => {
  if (typeof value !== 'string' || !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) < min || Number(value) > max) throw new UsageError('invalid integer option');
  return Number(value);
};
function inboxArgs(flags) {
  if (flags.member !== undefined && !isMemberId(flags.member)) throw new UsageError('invalid member');
  for (const date of [flags.since, flags.until]) if (date !== undefined && (!/^\d{4}-\d\d-\d\d(?:T.*Z)?$/.test(date) || !Number.isFinite(Date.parse(date)))) throw new UsageError('invalid inbox date');
  if (flags.since && flags.until && Date.parse(flags.since) > Date.parse(flags.until)) throw new UsageError('inbox dates are reversed');
  return { member: flags.member, type: flags.type, after_seq: flags['after-seq'] === undefined ? -1 : integer(flags['after-seq'], 0, Number.MAX_SAFE_INTEGER), since: flags.since, until: flags.until,
    limit: flags.limit === undefined ? 100 : integer(flags.limit, 1, INBOX_MAX_LIMIT) };
}
async function inputText(path, input) {
  let bytes;
  if (path === '-') {
    const chunks = []; let size = 0;
    for await (const chunk of input) { const b = Buffer.from(chunk); size += b.length; if (size > 262144) throw new LocalStateError('invalid_input','JSON input exceeds limit'); chunks.push(b); }
    bytes = Buffer.concat(chunks);
  } else {
    if (fs.statSync(path).size > 262144) throw new LocalStateError('invalid_input','JSON input exceeds limit');
    bytes = fs.readFileSync(path);
  }
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { throw new LocalStateError('invalid_input','JSON input must be UTF-8'); }
}
const confirmationReceipt = (runtime, id) => runtime.outbox.receipts().find(e => e.type === 'confirmed' && e.to?.includes(id));
async function waitPair(runtime, pairing, started, { timeout = 900, signal, sleep, now, deadline = now().getTime() + timeout * 1000, deadlineOf, isCurrent, retryRelayErrors = false, collectionOptions }) {
  let outcome, completedResult, failures = 0;
  const until = () => deadlineOf?.() ?? deadline;
  let end = deadline, wakePending = false, hinted = false, sleeping, collection, socketEnd, firstSyncInterrupted = false;
  const connection = runtime.pairingSocket?.({ signal,
    canConnect(retrying) {
      if (now().getTime() >= end || receiverLockHeld(runtime.home)) return false;
      if (collection) return now().getTime() < collection.joinUntil;
      if (!retrying) return true;
      try { return isCurrent ? isCurrent() : pairing.currentPairing({ includeCompleted: true, includeExpired: true })?.pairing_id === started.pairing_id; }
      catch { return false; }
    },
    onWake(event, reason) {
      wakePending = true;
      hinted = event !== 'failure';
      socketEnd = reason;
      if (reason === 'first_sync_interrupted') firstSyncInterrupted = true;
      else if (reason) collection?.finish(reason);
      sleeping?.abort();
    },
  });
  const hints = { pending: () => hinted && connection.healthy, consume: () => { hinted = false; },
    hasWindow: () => connection.firstSync || Boolean(collection && now().getTime() < collection.joinUntil) };
  const onRetryAfter = at => connection?.deferRetriesUntil(at);
  async function pause(ms, interruptible, waitSignal = signal) {
    if (!interruptible || !connection) return abortableSleep(ms, sleep, waitSignal);
    if (wakePending) return;
    const wake = new AbortController();
    sleeping = wake;
    try { await abortableSleep(ms, sleep, waitSignal ? AbortSignal.any([waitSignal, wake.signal]) : wake.signal); }
    catch (error) { if (!wake.signal.aborted || waitSignal?.aborted) throw error; }
    finally { sleeping = undefined; }
  }
  async function collect(member, joinUntil) {
    const { begin, timers } = collectionOptions;
    const at = now().getTime();
    end = (Date.parse(member.confirmed_at) || at) + PAIR_WAITER_COLLECTION_MS;
    const controller = new AbortController(), collectSignal = AbortSignal.any([signal, controller.signal]);
    let reason;
    collection = { joinUntil, finish(why) { reason ??= why; controller.abort(); } };
    begin();
    const timer = timers.setTimeout(() => collection.finish('window_cap'), Math.max(0, end - at));
    let pollAt = 0, blockedUntil = 0, pollingAfterDrop = false;
    try {
      while (!collectSignal.aborted) {
        const at = now().getTime();
        if (receiverLockHeld(runtime.home)) return 'receiver';
        if (at >= end) return 'window_cap';
        if (!firstSyncInterrupted && !connection.firstSync && at >= joinUntil) return 'join_window_ended';
        if (firstSyncInterrupted && !pollingAfterDrop) {
          pollingAfterDrop = true;
          pollAt = 0;
        }
        if ((connection.healthy || firstSyncInterrupted) && at >= blockedUntil && (hinted || at >= pollAt)) {
          wakePending = false;
          try {
            const result = await runtime.poller.once({ signal: collectSignal, deadline: end, operator: pollingAfterDrop, hints, yieldToReceiver: true });
            pollAt = result?.capped ? at : result?.next_poll_at ?? (pollingAfterDrop ? at + 1000 : Infinity);
            blockedUntil = ['cadence', 'poll_floor'].includes(result?.reason) ? 0 : result?.next_poll_at ?? 0;
            if (result?.reason === 'retry_after') onRetryAfter(blockedUntil);
          } catch (error) {
            if (collectSignal.aborted) break;
            if (error.code === 'invalid_token') return 'invalid_token';
            const delay = Number.isFinite(error.retryAfterS) ? Math.max(1000, error.retryAfterS * 1000) : 1000;
            pollAt = blockedUntil = now().getTime() + delay;
            if (Number.isFinite(error.retryAfterS)) onRetryAfter(blockedUntil);
          }
          continue;
        }
        wakePending = false;
        await pause(Math.min(1000, end - at), true, collectSignal);
      }
    } catch (error) {
      if (!collectSignal.aborted) throw error;
    } finally {
      timers.clearTimeout(timer);
    }
    return reason ?? 'stopped';
  }
  function pendingRemoval(state = readHomeState(runtime.home)) {
    const row = state.pairings[started.pairing_id];
    if (row?.pick_result !== 'wrong') return false;
    const failed = state.members[row.member_id];
    if (failed?.state !== 'joined') throw new LocalStateError('pair_pick_wrong', errorHint('pair_pick_wrong'));
    outcome ??= { status: 'completed', member: { member_id: failed.member_id } };
    return true;
  }
  function confirmation() {
    const state = readHomeState(runtime.home), row = state.pairings[started.pairing_id];
    if (pendingRemoval(state) || !outcome) return;
    const member = state.members[outcome.member.member_id];
    if (member?.role !== 'device' || member.pairing_id !== started.pairing_id || row?.status !== 'completed' || row.member_id !== member.member_id
      || (row.public_key !== undefined && row.public_key !== member.public_key) || member.unpair_reason != null
      || [true, '1'].includes(state.transport.hub_revoked) || [true, '1'].includes(state.transport.hub_deleted)) throw new LocalStateError('invalid_transition','phone binding is no longer current');
    if (member?.state === 'confirmed') return { ...outcome, member: { ...outcome.member, state: 'confirmed' } };
    if (member?.proof_invalidated) throw new LocalStateError('pair_proof_invalid','compare the fingerprint with the phone before confirming');
    if (member?.state !== 'joined') throw new LocalStateError('invalid_transition','phone is no longer joined');
  }
  const withAccess = (confirmed, row, ended = false) => row?.requested_scope
    ? { ...confirmed, member: { ...confirmed.member, pairing_access: pairingAccessView(row, { ended }) } } : confirmed;
  try {
    if (started.version === 3) {
      const state = await retryHomeLock(() => readHomeState(runtime.home));
      const row = state.pairings[started.pairing_id];
      pendingRemoval(state);
      if (!retryRelayErrors && now().getTime() >= until() && state.members[row?.member_id]?.state === 'confirmed') {
        const result = await pairing.refreshPairing(started.pairing_id, { signal, deadline: until() });
        if (result.status === 'completed') {
          outcome = result;
          if (confirmation()) {
            await runtime.inbound.releaseHeld({ signal, deadline: now().getTime() + DEFAULT_TIMEOUT_MS });
            await runtime.outbox.flush({ signal });
            const completed = confirmation();
            if (!completed) throw new LocalStateError('invalid_transition', 'phone is no longer confirmed');
            return completed;
          }
        }
      }
    }
    while (now().getTime() < (end = until())) {
      signal?.throwIfAborted();
      if (isCurrent && !await retryHomeLock(isCurrent)) return;
      connection?.start();
      wakePending = false;
      let delayMs = 2000, interruptible = true;
      try {
        if (!outcome) {
          const result = await pairing.refreshPairing(started.pairing_id, { signal, deadline: until(), onRetryAfter });
          if (result.status === 'expired') throw new LocalStateError('pairing_expired','pairing expired');
          if (result.status === 'completed') outcome = result;
        }
        if (outcome) {
          if (isCurrent && !await retryHomeLock(isCurrent)) return;
          let row = readHomeState(runtime.home).pairings[started.pairing_id];
          const confirmed = confirmation();
          if (!confirmed && (started.version === 1 || (started.version === 2 && !retryRelayErrors && Date.parse(started.expires_at) <= now().getTime()))) return outcome;
          if (!confirmed || row?.access?.state === 'awaiting') {
            const cycle = await runtime.poller.once({ signal, deadline: until(), operator: false, ...(connection && { hints }) });
            if (cycle?.reason === 'retry_after') connection?.deferRetriesUntil(cycle.next_poll_at);
            if (cycle?.deferred && started.version === 3 && pendingRemoval()) {
              delayMs = Math.max(delayMs, cycle.next_poll_at - now().getTime());
              interruptible = false;
            }
          }
          if (confirmation()) {
            await runtime.inbound.releaseHeld({ signal, deadline: until() });
            await runtime.outbox.flush({ signal });
            const completed = confirmation();
            if (!completed) throw new LocalStateError('invalid_transition', 'phone is no longer confirmed');
            row = readHomeState(runtime.home).pairings[started.pairing_id];
            const result = withAccess(completed, row);
            completedResult = result;
            if (!retryRelayErrors && row?.access?.state !== 'awaiting') return result;
            const receipt = confirmationReceipt(runtime, outcome.member.member_id);
            if (receipt?.state === 'sent' && collectionOptions) {
              const state = await retryHomeLock(() => readHomeState(runtime.home));
              const member = state.members[outcome.member.member_id];
              const joinUntil = member?.join_grace_until ?? 0;
              if (member && (firstSyncInterrupted || (connection?.healthy && (connection.firstSync || joinUntil > now().getTime())))) {
                return { collectionReason: await collect(member, joinUntil) };
              }
              if (socketEnd && row?.access?.state !== 'awaiting') return { collectionReason: socketEnd };
            }
            if (receipt?.state === 'sent' && row?.access?.state !== 'awaiting') return result;
            if (receipt?.state === 'failed') throw new LocalStateError('invalid_transition', 'pairing confirmation delivery failed');
            const receiptDue = typeof receipt?.next_attempt_at === 'string' ? Date.parse(receipt.next_attempt_at) : receipt?.next_attempt_at ?? 0;
            if (receiptDue > now().getTime()) {
              delayMs = Math.max(delayMs, receiptDue - now().getTime());
              interruptible = false;
            }
            if (receipt?.state === 'sent' && row?.access?.state === 'awaiting') {
              const transport = readHomeState(runtime.home).transport;
              delayMs = Math.max(delayMs, Math.min(30000, Math.max(transport.next_poll_at ?? 0, transport.poll_retry_at ?? 0) - now().getTime()));
            }
          }
        }
        failures = 0;
      } catch (err) {
        if (!signal?.aborted && now().getTime() >= until()) break;
        const recoverable = err.status === 0 || err.status === 429 || err.status >= 500 || err.name === 'AbortError' || ['network_error', 'timeout'].includes(err.code);
        const removing = !signal?.aborted && started.version === 3 && await retryHomeLock(() => pendingRemoval());
        const retry = recoverable && (retryRelayErrors || removing);
        if (signal?.aborted || (err.code !== 'home_locked' && err.status !== 429 && !retry)) throw err;
        interruptible = false;
        if (retry) delayMs = Math.min(30000, 1000 * 2 ** Math.min(++failures, 5));
        if ((err.status === 429 || retry) && Number.isFinite(err.retryAfterS) && err.retryAfterS >= 0) {
          delayMs = Math.max(1000, err.retryAfterS * 1000);
          connection?.deferRetriesUntil(now().getTime() + delayMs);
        }
      }
      if (interruptible && connection?.healthy) delayMs = 30000;
      await pause(Math.min(delayMs, Math.max(0, (end = until()) - now().getTime())), interruptible);
    }
    if (started.version === 3 && await retryHomeLock(() => pendingRemoval())) {
      const removalDeadline = now().getTime() + DEFAULT_TIMEOUT_MS;
      await runtime.inbound.removeFailedPicks({ signal, deadline: removalDeadline }).catch(() => {});
      await retryHomeLock(() => pendingRemoval());
      throw new LocalStateError('pair_pick_wrong', errorHint('pair_pick_wrong', 'removal_pending'), { detail: 'removal_pending' });
    }
    if (outcome && ((!retryRelayErrors && completedResult) || confirmationReceipt(runtime, outcome.member.member_id)?.state === 'sent') && confirmation()) {
      await retryHomeLock(() => pairing.currentPairing({ includeCompleted: true, includeExpired: true }));
      return withAccess(confirmation(), readHomeState(runtime.home).pairings[started.pairing_id], true);
    }
    throw new LocalStateError('timeout','pairing wait timed out; receive can continue automatic code-proof confirmation');
  } finally { connection?.stop(); }
}
function spawnPairWaiter(home, id, { spawn, env, logger, flags }) {
  if (receiverLockHeld(home)) return;
  let fd;
  try {
    fd = openPrivateAppend(join(home, 'pair-waiter.log'), { maxBytes: 256 * 1024 });
    const overrides = ['relay', 'url-scheme'].flatMap(key => flags[key] === undefined ? [] : [`--${key}`, flags[key]]);
    const child = spawn(process.execPath, [CLI_ENTRY, '--home', resolve(home), ...overrides, 'pair-waiter', id], {
      detached: true, stdio: ['ignore', 'ignore', fd], windowsHide: true, env,
    });
    child.once('error', () => logger.warn('pair_waiter_spawn_failed'));
    child.unref();
  } catch { logger.warn('pair_waiter_spawn_failed'); }
  finally { if (fd !== undefined) { try { fs.closeSync(fd); } catch { logger.warn('pair_waiter_spawn_failed'); } } }
}
function pairingErrorHint(error, { command, home, id }) {
  const forget = command === 'forget' && error instanceof LocalStateError && error.code === 'invalid_transition';
  const reject = command === 'reject' && error instanceof RelayError;
  if (!forget && !reject) return;
  try {
    const member = readHomeState(home).members[id];
    if (member?.role !== 'device') return;
    if (forget && ['joined', 'confirmed'].includes(member.state)) return 'Run revoke <member_id> with the same runner to remove the phone on the relay first, then retry forget.';
    if (reject && member.state === 'rejected') return 'The phone is already rejected locally. Run revoke <member_id> with the same runner after the relay is reachable or the token is fixed to finish relay revocation. After invalid_token, stop and tell the owner.';
  } catch {}
}
export async function main(argv, { env = process.env, stdout = process.stdout, stderr = process.stderr, stdin = process.stdin, fetch = globalThis.fetch, WebSocket, now = () => new Date(), sleep, random, signal, spawn = nodeSpawn, createPoller, selfUpdateInstaller, timers = globalThis } = {}) {
  const print = text => stdout.write(text);
  const warnSaved = result => { const line = savedFaultLine(result); if (line) stderr.write(line + '\n'); return result; };
  const json = value => { print(JSON.stringify(value) + '\n'); warnSaved(value); };
  const note = line => stderr.write((parsed?.flags.json === true ? JSON.stringify({ note: line }) : line) + '\n');
  let parsed, hint;
  try {
    parsed = parseArgs(argv);
    const { command, flags, positionals } = parsed;
    if (!command && flags.version) { print(AGENT_VERSION + '\n'); return 0; }
    if ((!command && flags.help) || command === 'help') { const topic = positionals[0]; if (topic && !commands[topic]) throw new UsageError('unknown command'); print(topic ? commandHelp(topic) : generalHelp()); return 0; }
    const spec = Object.hasOwn(commands, command ?? '') ? commands[command] : Object.hasOwn(internalCommands, command ?? '') ? internalCommands[command] : undefined;
    if (!spec) throw new UsageError('unknown command');
    if (positionals.length > (spec.max ?? 0)) throw new UsageError('unexpected argument');
    if (flags.help) { print(commandHelp(command)); return 0; }
    if (flags['show-qr'] && (flags.read !== undefined || flags.write !== undefined)) throw new UsageError('--show-qr cannot change pairing scope');
    const level = flags['log-level'] ?? env.SYNCKY_LOG_LEVEL ?? 'info';
    if (!Object.hasOwn(LEVELS, level)) throw new UsageError('unknown log level');
    const logger = createLogger({ level, sink: line => stderr.write(line + '\n'), name: 'syncky-agent' });
    const home = agentHome({ flags, env });
    if (command === 'pair-waiter') {
      if (!isPairingId(positionals[0])) throw new UsageError('pairing id required');
      if (receiverLockHeld(home)) return 0;
      readPairingFile(home);
    }
    if (command === 'init') {
      const config = resolveConfig({ env, flags: { relay_url: flags.relay, url_scheme: flags['url-scheme'], name: flags.name } });
      if (!isPairUriName(config.name)) throw new UsageError('init requires a name that fits the pairing URI');
      json({ ...await registerAgent({ home, relayUrl: config.relay_url, name: config.name, invite: flags.invite ?? (env.SYNCKY_INVITE || undefined), urlScheme: config.url_scheme, selfUpdate: env.SYNCKY_SELF_UPDATE === 'off' ? 'off' : 'on', fetch, now, sleep, random, logger, timers }), home }); return 0;
    }
    if (command === 'self-update') {
      const value = positionals[0];
      if (value !== undefined && value !== 'on' && value !== 'off') throw new UsageError('self-update takes on or off');
      loadSecrets(home);
      if (value) await retryHomeLock(() => withHomeLock(home, () => saveSelfUpdate(home, value)));
      const file = loadConfigFile(home), effective = resolveConfig({ env, file }).self_update;
      json({ self_update: file.self_update ?? 'off', effective, ...(value && { restart_required: true }), ...(value === 'on' && effective === 'on' && { self_update_notice: SELF_UPDATE_NOTICE }) });
      return 0;
    }
    const localSkill = () => createSkillUpdater({ home, enabled: skillUpdatesEnabled(home, { env }) });
    if (command === 'skill') {
      if (positionals.length) {
        if (positionals[0] !== 'home' || flags.diff) throw new UsageError('use skill [--diff] or skill home');
        const result = await readHomeSkill();
        if (flags.json) json(result); else print(result.skill);
        return 0;
      }
      const result = await readSkill(localSkill(), { diff: flags.diff });
      if (flags.json) json(result); else print((flags.diff ? result.diff : result.skill) + '\n'); return 0;
    }
    if (command === 'service' || command === 'scheduler') {
      if (!SERVICE_MODES.includes(positionals[0])) throw new UsageError(`${command} requires install, verify or remove`);
      if (!isAbsolute(home)) throw new UsageError(`${command} requires an absolute agent home`);
      const path = command === 'service' && env.PATH ? { PATH: `${env.PATH}:${dirname(process.execPath)}` } : {};
      const outcome = await runServiceScript(command, positionals[0], { env: { ...env, ...path, SYNCKY_AGENT_HOME: home } });
      if (flags.json) json(outcome); else print(`${outcome.result} ${outcome.gateways?.join(' ') ?? outcome.supervisor ?? outcome.gateway}\n`);
      return 0;
    }
    if (command === 'selftest') { const result = await runSelftest({ dir: protocolDir(env) }); json(result); return result.ok ? 0 : 4; }
    const onRecord = command === 'receive' && flags['emit-records']
      ? record => json(['clipboard', 'question_answer', 'card_event'].includes(record.type) ? { ...record, inner: undefined } : record) : undefined;
    const updated = {};
    const makeRuntime = () => createRuntime({ home, flags, env, selfUpdate: command === 'receive', selfUpdateInstaller,
      onAgentUpdated: version => { updated.version = version; updated.stop?.(); }, fetch, WebSocket, now, sleep, random, logger, outboxMaxAttempts: command === 'pair-waiter' ? Infinity : undefined, createPoller, timers, onRecord,
      onServiceNotice: command === 'receive' ? message => stderr.write(message + '\n') : undefined });
    if (command === 'mcp') {
      const homeAction = (kind, request, to) => runHomeAction(makeRuntime(), kind, request, { to }, { now, sleep, signal });
      await runMcp({ input: stdin, write: print, version: AGENT_VERSION, logger, homeActions: flags['home-actions'], handlers: {
        syncky_status: () => { const current = makeRuntime(); return retryHomeLock(() => current.status()); },
        syncky_inbox: args => { const current = makeRuntime(); return retryHomeLock(() => current.inbox(args)); },
        syncky_send: ({ validate, ...args }) => validate ? validateSend(home, args, { env })
          : makeRuntime().send({ ...args, validate: ['access_request', 'scope_release'].includes(args.type) }),
        syncky_ack: args => makeRuntime().poller.ack(args.up_to_seq), syncky_skill: args => readSkill(localSkill(), args),
        syncky_card_set: ({ card, to, place, no_place, size, save_layout }) =>
          runCardPlace(makeRuntime(), { body: { card } }, { to, place, 'no-place': no_place, size, 'save-layout': save_layout }, { now, sleep, signal }),
        syncky_card_remove: ({ id, revision, to }) => homeAction('card', { body: { remove: { id, revision } } }, to),
        syncky_home_apply: ({ to, ...body }) => homeAction('home', { body }, to),
        syncky_home_status: ({ to }) => homeAction('home', { body: { changes: [{ op: 'status' }] } }, to),
        syncky_home_result: ({ command_id, to }) => homeAction('home', { resultId: command_id }, to),
        syncky_skill_home: readHomeSkill,
      } }); return 0;
    }
    if (command === 'name') { json(await makeRuntime().rename(positionals[0])); return 0; }
    if (command === 'send') {
      if (!flags.type || !flags.json || (flags.to !== undefined && !isMemberId(flags.to))) throw new UsageError('send requires type and JSON input path');
      const args = { type: flags.type, innerText: await inputText(flags.json, stdin), to: flags.to };
      if (flags['if-free'] !== undefined) {
        const scope = flags['if-free'], { inner } = parseRawInner(args.innerText);
        if (![true, 'all', 'calendar'].includes(scope) || args.type !== 'commands' || inner.type !== 'commands'
          || !Array.isArray(inner.commands) || !inner.commands.length || inner.commands.some(c => c?.op !== 'action'
            || c.type !== 'calendar_event' || Object.hasOwn(c, 'remove') || Object.hasOwn(c, 'if_free'))) {
          throw new UsageError('invalid --if-free');
        }
        for (const command of inner.commands) command.if_free = scope === 'calendar' ? 'calendar' : true;
        args.innerText = JSON.stringify(inner);
      }
      if (flags.validate) {
        json(await validateSend(home, args, { env }));
        stderr.write('validated only; nothing sent\n');
      } else json(await makeRuntime().send({ ...args, validate: args.type === 'access_request' }));
      return 0;
    }
    if (command === 'remind') {
      json(await remind(makeRuntime(), positionals[0], flags, { now, sleep, signal }));
      return 0;
    }
    if (command === 'turn') {
      if (positionals[0] !== 'credentials') throw new UsageError('turn takes credentials');
      json(await makeRuntime().relay.turnCredentials({ signal }));
      return 0;
    }
    if (command === 'blob') {
      const [mode, target] = positionals;
      if (!target || !['put', 'delete'].includes(mode) || (mode === 'delete' && flags.ttl !== undefined)) throw new UsageError('blob takes put <file> or delete <id>');
      if (mode === 'delete') {
        await makeRuntime().relay.deleteBlob(target);
        json({ deleted: target });
        return 0;
      }
      const ttlS = flags.ttl === undefined ? undefined : integer(flags.ttl, 3600, 604800);
      checkBlobSize(fs.statSync(target).size);
      json(await putBlob(makeRuntime().relay, fs.readFileSync(target), { ttlS }));
      return 0;
    }
    if (command === 'card' || command === 'home') {
      if (command === 'card' && flags['no-place'] && (positionals[0] !== 'set' || flags.place !== undefined)) {
        throw new UsageError('--no-place is for card set without --place');
      }
      const request = await (command === 'card' ? cardCommand : homeCommand)(positionals, flags, path => inputText(path, stdin));
      if (request.events) {
        for (const event of await cardEvents(makeRuntime(), flags, { now, sleep, signal })) json(event);
        return 0;
      }
      if (request.signal !== undefined) {
        json(await sendCardSignal(makeRuntime(), request.signal, flags, { now }));
        return 0;
      }
      if (command === 'card' && flags.page !== undefined && positionals[0] !== 'set') throw new UsageError('--page is for card set');
      if (command === 'card' && positionals[0] === 'set') {
        await fitCardPages(home, request, flags, note);
        print(cardPlaceOutput(warnSaved(await runCardPlace(makeRuntime(), request, flags, { now, sleep, signal }))));
        return 0;
      }
      const result = await runHomeAction(makeRuntime(), command, request, flags, { now, sleep, signal });
      if (flags.json === true) json(result);
      else print(homeActionOutput(warnSaved(result)));
      return 0;
    }
    if (command === 'ask') {
      if (flags.result !== undefined && (positionals.length || ['option', 'text', 'body', 'expires-in', 'wait', 'page', 'card'].some(name => flags[name] !== undefined))) {
        throw new UsageError('ask --result takes one command ID and no question');
      }
      const onQueued = queued => stderr.write(flags.json ? JSON.stringify(queued) + '\n' : `command_id: ${queued.command_id}\n`);
      const result = flags.result === undefined ? await ask(makeRuntime(), positionals[0], flags, { now, sleep, signal, onQueued, note, readInput: path => inputText(path, stdin) })
        : await askResult(makeRuntime(), flags.result, flags, { now, signal, note });
      if (!flags.json && result.answer) {
        const { option, text, text_truncated } = result.answer;
        print(option ? `answer: option ${option.index} ${JSON.stringify(option.label)}\n`
          : `answer: text ${JSON.stringify(text)}${text_truncated ? ' (truncated)' : ''}\n`);
      } else if (!flags.json && result.state === 'expired') print('expired\n');
      else json(result);
      return 0;
    }
    if (command === 'rate-workout') {
      const decimal = value => /^\d+$/.test(value) ? Number(value) : NaN;
      const args = { workout_id: flags.workout, score: decimal(flags.score), activity_id: flags.activity, replace: flags.replace === true,
        command_id: flags['command-id'], version: flags.version === undefined ? undefined : decimal(flags.version), to: flags.to };
      const problem = ratingProblem(args);
      if (problem || (flags.to !== undefined && !isMemberId(flags.to))) {
        hint = `rate-workout: invalid --${problem ?? 'to'}`;
        throw new UsageError(hint);
      }
      json(await sendRating(makeRuntime().send, args));
      return 0;
    }
    if (command === 'read') {
      const [mode, id] = positionals, decimal = value => value === undefined ? undefined : /^\d+$/.test(value) ? Number(value) : NaN;
      const busy = mode === 'free' || mode === 'busy';
      const timeTo = busy && flags.to !== undefined && !isMemberId(flags.to);
      const to = timeTo ? flags.member : flags.to ?? flags.member;
      if ((to !== undefined && !isMemberId(to)) || (timeTo && flags.until !== undefined)
        || (!timeTo && flags.to && flags.member) || (!busy && flags.member)) throw new UsageError('invalid read destination');
      if (mode !== 'free' && ['duration', 'hours', 'weekdays', 'buffer', 'all-day-blocks', 'allow-tentative', 'result', 'max']
        .some(key => flags[key] !== undefined)) throw new UsageError('unexpected search options');
      const options = mode === 'free' ? slotOptions(flags) : null;
      const search = async (command_id, version) => {
        const result = await retryHomeLock(() => readResult(home, { command_id, version, to }, { now }));
        if (result.state !== 'answered') return result;
        if (result.type !== 'calendar_busy') throw new UsageError('expected busy answer');
        return { command_id, version: result.version, member_id: result.member_id, state: result.state,
          tz: result.tz, truncated: result.truncated, ...freeSlots(result, options) };
      };
      if (flags.result !== undefined) {
        if (id || timeTo || ['from', 'until', 'calendar', 'list', 'command-id', 'completed'].some(key => flags[key] !== undefined)) {
          throw new UsageError('unexpected result options');
        }
        json(await search(flags.result, decimal(flags.version)));
        return 0;
      }
      if (mode === 'targets' && id === undefined) { json(await retryHomeLock(() => readTargets(home, { to: flags.to }))); return 0; }
      if (mode === 'result' && id !== undefined) {
        json(await retryHomeLock(() => readResult(home, { command_id: id, version: decimal(flags.version), to: flags.to }, { now }))); return 0;
      }
      if ((!busy && mode !== 'calendar' && mode !== 'reminders') || id !== undefined || flags[mode === 'reminders' ? 'calendar' : 'list'] !== undefined) {
        throw new UsageError('read takes targets, calendar, busy, free, reminders or result <command_id>');
      }
      const runtime = makeRuntime();
      const receipt = await sendRead({ home, send: runtime.send, now }, { kind: busy ? 'busy' : mode, from: flags.from, until: timeTo ? flags.to : flags.until, completed: flags.completed,
        name: flags.calendar ?? flags.list, command_id: flags['command-id'], version: decimal(flags.version), to });
      if (options && receipt.state === 'sent') {
        for (let attempt = 0; attempt < 30 && receiverLockHeld(home); attempt++) {
          await abortableSleep(1000, sleep, signal);
          let result;
          try { result = await search(receipt.command_id, receipt.version); }
          catch (error) { json({ ...receipt, ...waitFault(error) }); return 0; }
          if (result.state !== 'waiting') { json(result); return 0; }
        }
      }
      json(receipt);
      return 0;
    }
    const runtime = makeRuntime();
    if (command === 'status') { json(await retryHomeLock(() => runtime.status())); return 0; }
    if (command === 'inbox') {
      if (flags.prune !== undefined) {
        if (!isUuidV7(flags.prune) || Object.keys(commands.inbox.flags).some(name => name !== 'prune' && flags[name] !== undefined)) {
          throw new UsageError('inbox --prune requires one clipboard message ID and no inbox filters');
        }
        json({ pruned: await retryHomeLock(() => runtime.pruneClipboard(flags.prune)) });
      } else json(await retryHomeLock(() => runtime.inbox(inboxArgs(flags))));
      return 0;
    }
    if (command === 'ack') { json(await runtime.poller.ack(integer(flags['up-to-seq'], 0, Number.MAX_SAFE_INTEGER))); return 0; }
    if (command === 'receive') {
      if (flags.once) {
        const result = await runtime.poller.once({ signal });
        logger.info('receive_cycle', { ...result, limits: { poll_floor_s: POLL_INTERVAL_MIN_S } });
        return 0;
      }
      const controller = new AbortController();
      let receiver, terminated = false;
      const stop = () => { controller.abort(); receiver?.stop(); };
      const terminate = () => { terminated = true; stop(); };
      process.on('SIGINT', stop); process.on('SIGTERM', terminate); signal?.addEventListener('abort', stop, { once: true });
      try {
        if (signal?.aborted) stop();
        receiver = await retryReceiverLock(() => runtime.poller.start(), { signal: controller.signal, sleep });
        updated.stop = stop;
        const wait = ms => abortableSleep(ms, sleep, controller.signal);
        await retryHomeLock(() => updateHomeState(home, state => { state.transport.receiver_version = AGENT_VERSION; }), { receiver: true, sleep: wait });
        logger.info('receive_ready', { hub_id: (await retryHomeLock(() => readHomeState(home), { sleep: wait })).identity.hub_id, member_id: runtime.self.memberId });
        const refresh = async kind => runServiceScript(kind, 'refresh', { env: { ...env, HOME: env.HOME || os.homedir() || os.userInfo().homedir, SYNCKY_AGENT_HOME: home, RECEIVER_NODE_DIR: dirname(process.execPath) }, timeoutMs: 5000 });
        const [result] = await Promise.all([receiver.done, Promise.allSettled(['service', 'scheduler'].map(refresh))]);
        return result.reason === 'invalid_token' ? 3 : updated.version ? UPDATE_RESTART_EXIT_CODE : terminated ? 143 : 0;
      } catch (error) {
        if (!controller.signal.aborted) throw error;
        await receiver?.done;
        return updated.version ? UPDATE_RESTART_EXIT_CODE : terminated ? 143 : 0;
      } finally {
        process.off('SIGINT', stop); process.off('SIGTERM', terminate); signal?.removeEventListener('abort', stop);
      }
    }
    const pairing = createPairingService({ home, relay: runtime.relay, publicKey: loadSecrets(home).public_key, agentName: runtime.config.name, urlScheme: runtime.config.url_scheme, now });
    if (command === 'pair-waiter') {
      const current = () => pairing.currentPairing({ includeCompleted: true, graceMs: PAIR_WAITER_GRACE_MS });
      const started = await retryHomeLock(current);
      if (!started || started.pairing_id !== positionals[0] || ![2, 3].includes(started.version)) return 0;
      const isCurrent = () => {
        if (receiverLockHeld(home)) return false;
        if (current()?.pairing_id !== started.pairing_id) return false;
        const state = readHomeState(home), member = state.members[state.pairings[started.pairing_id]?.member_id];
        if (member?.state === 'confirmed') {
          const receipt = confirmationReceipt(runtime, member.member_id);
          return Boolean(state.pairings[started.pairing_id]?.access?.state === 'awaiting' || member.confirmation || (receipt && receipt.state !== 'sent'));
        }
        return !member || (member.state === 'joined' && !member.proof_invalidated);
      };
      const deadline = Date.parse(started.expires_at) + (started.version === 3 ? PAIRING_REPLY_MS : PAIR_WAITER_GRACE_MS);
      const controller = new AbortController();
      const scoped = Boolean(readHomeState(home).pairings[started.pairing_id]?.requested_scope);
      const deadlineOf = () => {
        const access = readHomeState(home).pairings[started.pairing_id]?.access;
        return access?.state === 'awaiting' && access.joined_at ? Date.parse(access.deadline_at) : deadline;
      };
      const waiterSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
      const timer = timers.setTimeout(() => controller.abort(), Math.max(0, deadline + (scoped ? PAIRING_REPLY_MS * 2 : 0) - now().getTime()));
      logger.info('pair_waiter_started', { pid: process.pid });
      try {
        const result = await waitPair(runtime, pairing, started, {
          now, sleep, signal: waiterSignal, deadline, ...(scoped && { deadlineOf }), isCurrent, retryRelayErrors: true,
          collectionOptions: { timers, begin() { timers.clearTimeout(timer); logger.info('pair_waiter_collecting'); } },
        });
        logger.info('pair_waiter_finished', { reason: result?.collectionReason ?? 'pairing_finished' });
      } catch { logger.info('pair_waiter_stopped'); }
      finally {
        timers.clearTimeout(timer);
        await retryHomeLock(() => pairing.currentPairing({ includeCompleted: true }));
      }
      return 0;
    }
    if (['confirm','reject','revoke','forget'].includes(command)) {
      const [id, ...fingerprint] = positionals;
      if (!isMemberId(id)) throw new UsageError('phone member id required');
      if (command === 'confirm') {
        if (!fingerprint.length) throw new UsageError('fingerprint required');
        const result = await retryHomeLock(() => pairing.confirmWithFingerprint(id, fingerprint.join(' ')));
        await runtime.inbound.releaseHeld(); await runtime.outbox.flush();
        const receipt = await retryHomeLock(() => {
          const request = readHomeState(home).pairings[result.member.pairing_id]?.v1_request;
          return request && runtime.outbox.receipts().find(entry => entry.msg_id === request.msg_id);
        });
        json({ ...result, ...(receipt && { access_request: receipt }) });
      }
      try {
        if (command === 'reject') json(await pairing.rejectMember(id));
        if (command === 'revoke') json(await pairing.revokeMember(id));
        if (command === 'forget') json(await retryHomeLock(() => pairing.forgetMember(id, { yes: flags.yes === true })));
      } catch (error) { hint = pairingErrorHint(error, { command, home, id }); throw error; }
      return 0;
    }
    if (typeof flags['qr-png'] === 'string') {
      if (!isAbsolute(flags['qr-png']) || isInsideDirectory(home, flags['qr-png'])) throw new UsageError('a QR PNG path must be absolute and outside the agent home');
    }
    if (flags['qr-png'] !== undefined && flags['no-qr-png']) throw new UsageError('--qr-png and --no-qr-png cannot be combined');
    const defaultPng = command === 'pair' && flags['qr-png'] === undefined && !flags['no-qr-png'];
    const images = { qrPng: flags['qr-png'], qrSvg: flags['qr-svg'], defaultPng, hermesRoot: command === 'pair' ? hermesRoot(env, { fs }) : null };
    const started = command === 'pair' ? flags['show-qr'] ? await retryHomeLock(() => pairing.showPairing(images)) : await pairing.startPairing({ ...images,
      ...(flags.read !== undefined && { read: flags.read.split(',') }), ...(flags.write !== undefined && { write: flags.write.split(',') }) }) : await retryHomeLock(() => pairing.currentPairing({ includeCompleted: true }));
    if (!started) throw new LocalStateError('pairing_expired','no pending pairing');
    if (command === 'pair') {
      if (flags['no-qr-png']) delete started.qr_png;
      const pngRequested = typeof flags['qr-png'] === 'string';
      const media = started.version === 3 && !flags['no-qr-png'] && !pngRequested && hostMediaDirective(env, { fs })
        && started.qr_png === resolve(home, 'pairing-qr', `${started.pairing_id}.png`);
      print(pairOutput(started, { json: flags.json, noQr: flags['no-qr'], noQrPng: flags['no-qr-png'], pngRequested, media }));
    }
    if (command === 'pair' && !flags.wait) {
      if (!flags['show-qr'] && [2, 3].includes(started.version)) spawnPairWaiter(home, started.pairing_id, { spawn, env, logger, flags });
      return 0;
    }
    try {
      const timeout = flags.timeout === undefined ? undefined : integer(flags.timeout, 1, 86400);
      const deadline = started.version === 3
        ? Math.min(Date.parse(started.expires_at) + PAIRING_REPLY_MS, timeout === undefined ? Infinity : now().getTime() + timeout * 1000)
        : undefined;
      json(await waitPair(runtime, pairing, started, { timeout, deadline, now, sleep, signal }));
    }
    finally { await retryHomeLock(() => pairing.currentPairing({ includeCompleted: true, includeExpired: true })); }
    return 0;
  } catch (error) {
    const usage = error instanceof UsageError, relay = error instanceof RelayError;
    const code = usage ? 'invalid_arguments' : safeErrorCode(error);
    const details = errorDetail(error);
    const actionHint = ['card', 'home'].includes(parsed?.command) && homeActionHint(parsed.command, details.detail ?? code, { ...details, actionsUnknown: error?.actionsUnknown });
    stderr.write(JSON.stringify({ error: code, ...details, ...(code === 'not_initialized' && { agent_version: AGENT_VERSION }), hint: hint ?? (error instanceof PageError ? error.hint : actionHint || errorHint(code, details.detail, details)), ...(usage && parsed?.command && commands[parsed.command] ? { usage: commandHelp(parsed.command).trim() } : {}) }) + '\n');
    return usage ? 1 : relay ? error.code === 'invalid_token' ? 3 : 2 : 4;
  }
}
