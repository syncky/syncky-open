import { readFile } from 'node:fs/promises';
import { maintainResponseWaits, responseWaitView } from "./response-waits.js";
import { deferredReceipt, safeErrorCode } from './error-guidance.js';
import { LocalStateError, loadConfig, PRODUCTION_RELAY_URL, relayOrigin, skillUpdatesEnabled } from './config.js';
import { loadSecrets } from './secrets.js';
import { readHomeState, detectLegacyFiles, cipherEntries } from './home-state.js';
import { createInbox } from './inbox.js';
import { createThinTransport, parseRawInner } from './thin-transport.js';
import { createThinInbound } from './thin-inbound.js';
import { createThinPoller } from './thin-poller.js';
import { createGenericSender, queueV1Access, validateSendInput } from './send.js';
import { createPairingService } from "./pairing.js";
import { createOutbox, sendReceipt } from './outbox.js';
import { createSkillUpdater, isNewerVersion } from './skill-update.js';
import { createSelfUpdater } from './self-update.js';
import { createRelayClient } from './relay-client.js';
import { createRelaySocket } from './relay-socket.js';
import { createHubObserver } from './hub-state.js';
import { activeServiceNotice, claimServiceNotice } from './service-notices.js';
import { retryHomeLock, retryHomeLockSync } from './thin-lock.js';
import metadata from '../package.json' with { type: 'json' };
import { maintainPairingAccess, pairingAccessView } from './pairing-access.js';
import { scopeReleaseView } from './scope-release.js';
import { deviceName } from './encoding.js';
import { withConfirmNumbers } from './confirm-number.js';
import { renameRequest, saveAgentName, savedAgentName } from './agent-name.js';
import { withHomeLock } from './protected-files.js';
import { homeSkill } from './embedded-skill.js';
import { clearOversizedRetryDeadlines, oversizedRetryDeadline } from './transport-time.js';

export const AGENT_VERSION = metadata.version;
export const INBOX_MAX_BYTES = 1048576;
export const INBOX_MAX_LIMIT = 1000;

function serviceNoticeMessage(id, relayUrl) {
  return relayUrl && relayOrigin(relayUrl) === relayOrigin(PRODUCTION_RELAY_URL)
    ? `Syncky has published a service notice (${id}). Ask the owner to open Syncky on their iPhone to read it. This pointer contains no notice text and does not mean the owner has read or accepted the notice.`
    : `Your relay reports a service notice (${id}) for the phone app. Ask the owner to open the app on their iPhone.`;
}

async function localSchemas(updater) {
  return Object.values((await retryHomeLock(() => updater.read())).document.schemas).map(text => JSON.parse(text));
}

export async function validateSend(home, { type, inner, innerText = JSON.stringify(inner), to }, { env = process.env } = {}) {
  if (renameRequest({ type, inner, innerText }) !== undefined) return { valid: true };
  let phone;
  const commands = type === 'commands' ? parseRawInner(innerText).inner.commands : undefined;
  if (Array.isArray(commands) && commands.some(command => command?.op === 'action' && command.type === 'card')) {
    try {
      const state = await retryHomeLock(() => readHomeState(home));
      const candidates = to === undefined ? Object.values(state.members) : [state.members[to]];
      const targets = candidates.filter(target => target?.role === 'device' && target.state === 'confirmed' && target.unpair_reason == null);
      if (targets.length === 1 && ![true, '1'].includes(state.transport.hub_revoked)
          && ![true, '1'].includes(state.transport.hub_deleted)) phone = targets[0];
    } catch (error) {
      if (!['ENOENT', 'not_initialized', 'migration_required'].includes(error.code)) throw error;
    }
  }
  return validateSendInput({ type, innerText, phone }, await localSchemas(createSkillUpdater({ home, enabled: skillUpdatesEnabled(home, { env }) })));
}

export async function readSkill(updater, { diff = false } = {}) {
  const { document, previous } = await retryHomeLock(() => updater.read());
  const skill = document.skill;
  if (!diff) return { skill_version: document.skill_version, skill };
  const before = previous?.document.skill ?? '';
  const oldLines = before.split('\n'), newLines = skill.split('\n');
  let start = 0;
  while (start < oldLines.length && start < newLines.length && oldLines[start] === newLines[start]) start++;
  let end = 0;
  while (end < oldLines.length - start && end < newLines.length - start && oldLines.at(-1 - end) === newLines.at(-1 - end)) end++;
  const changed = before === skill ? '' : ['--- previous','+++ current', ...oldLines.slice(start, end ? -end : undefined).map(s => '-' + s), ...newLines.slice(start, end ? -end : undefined).map(s => '+' + s)].join('\n');
  return { skill_version: document.skill_version, previous_version: previous?.document.skill_version ?? null, diff: changed };
}

export async function readHomeSkill() {
  const skill = homeSkill ?? await readFile(new URL('../skills/syncky-home/SKILL.md', import.meta.url), 'utf8');
  return { skill };
}

export function readInbox(home, { member, type, after_seq = -1, since, until, limit = 100 } = {}, identity) {
  const scanned = createInbox(home).readPage({ member, type, afterSeq: after_seq, since, until, limit: limit + 1 }, { snapshot: true });
  const records = scanned.records.map(record => withConfirmNumbers(record, identity));
  const page = []; let size = 128;
  for (const record of records.slice(0, limit)) {
    const bytes = Buffer.byteLength(JSON.stringify(record)) + 1;
    if (size + bytes > INBOX_MAX_BYTES) break;
    page.push(record); size += bytes;
  }
  return { records: page, next_after_seq: records.length > page.length ? page.at(-1)?.cursor ?? page.at(-1)?.seq ?? after_seq : scanned.next_after_seq,
    has_more: records.length > page.length || scanned.has_more };
}

export function localStatus(home, updater, at = Date.now(), { heartbeat = 'on', relayUrl } = {}) {
  const state = readHomeState(home), entries = cipherEntries(home, 'outbox'), transport = state.transport;
  maintainPairingAccess(state, at);
  maintainResponseWaits(state, at);
  clearOversizedRetryDeadlines(transport, ['poll_retry_at', 'poll_retry_after_until', 'ack_retry_at', 'commands_retry_at'], at);
  const sendLanes = { ...transport.send_lanes };
  clearOversizedRetryDeadlines(sendLanes, Object.keys(sendLanes), at);
  if (Number(transport.commands_retry_at) > 0) sendLanes.data = Math.max(sendLanes.data ?? 0, Number(transport.commands_retry_at));
  for (const entry of entries) {
    const nextAttempt = typeof entry.next_attempt_at === 'string' ? Date.parse(entry.next_attempt_at) : entry.next_attempt_at;
    if (oversizedRetryDeadline(nextAttempt, at)) entry.next_attempt_at = 0;
    clearOversizedRetryDeadlines(entry, ['retry_after_until'], at);
  }
  const members = Object.values(state.members).map(m => ({ member_id: m.member_id, role: m.role, name: deviceName(m.name ?? m.device_name),
    state: m.state, fingerprint: m.fingerprint ?? null, confirmation_method: m.confirmation_method ?? null,
    code_check: Boolean(m.pair_proof) || m.proof_invalidated === true || (m.state === 'joined' && Boolean(state.pairings[m.pairing_id]?.pick_answer)),
    pairing_id: m.pairing_id ?? null, scope: m.scope ?? null, unpair_reason: m.unpair_reason ?? null,
    ...(m.last_sync && { last_sync: m.last_sync }),
    ...(m.state === 'confirmed' && !m.unpair_reason && m.actions !== undefined && { actions: m.actions, ...(m.action_targets && { action_targets: m.action_targets }), ...(m.read_targets && { read_targets: m.read_targets }), ...(m.target_ids && { target_ids: m.target_ids }), ...(m.cards && { cards: m.cards }), ...(m.card_live && { card_live: m.card_live }), ...(m.card_pages && { card_pages: m.card_pages }), ...(m.card_documents && { card_documents: m.card_documents }), ...(m.card_vars && { card_vars: m.card_vars }), ...(m.card_call && { card_call: m.card_call }), ...(m.card_limits && { card_limits: m.card_limits }), ...(m.home_stacks && { home_stacks: m.home_stacks }) }),
    ...(m.pick_failed && { pick_failed: true }),
    ...(m.scope_release && { scope_release: scopeReleaseView(m, entries) }),
    ...(Object.hasOwn(state.pairings, m.pairing_id) && state.pairings[m.pairing_id]?.requested_scope && { pairing_access: pairingAccessView(state.pairings[m.pairing_id]) }) }));
  const responseWaits = transport.response_waits === undefined ? {} : { response_waits: Object.entries(transport.response_waits)
    .map(([key, w]) => responseWaitView(w, at, transport.if_free_waits?.[key], state.identity)) };
  const notice = activeServiceNotice(home);
  return { ...state.identity, members, transport: { ...Object.fromEntries(['cursor','acked_seq','pending_ack','last_poll_at','last_ack_at','next_poll_at','poll_interval_s','poll_retry_at','ack_retry_at','heartbeat_day','hub_revoked','hub_deleted','hub_state','hub_state_error','fast_poll','poll_retry_after_until'].filter(k => transport[k] !== undefined && (k !== 'next_poll_at' || transport[k] > at)).map(k => [k, transport[k]])), ...responseWaits, send_lanes: sendLanes },
    operator_notice: transport.hub_revoked ? 'Relay identity refused; tell the owner and retain local history.' :
      transport.hub_state?.state === 'unpaid' ? 'Choose a relay plan on the phone before sending data.' :
      transport.hub_state?.state === 'suspended' ? 'Relay data is paused; review the plan and retention deadline on the phone.' : null,
    ...(notice && { service_notice: { ...notice, message: serviceNoticeMessage(notice.id, relayUrl) } }),
    held: cipherEntries(home, 'held').length,
    outbox: Object.fromEntries(['pending','sent','failed'].map(s => [s, entries.filter(e => e.state === s).length])),
    sends: entries.filter((e, i) => e.state === 'pending' || i >= entries.length - 100).map(sendReceipt),
    pairings: Object.values(state.pairings).filter(p => p.requested_scope).map(p => ({ pairing_id: p.pairing_id, member_id: p.member_id ?? null, ...pairingAccessView(p) })),
    skill: updater.status(), legacy_files: detectLegacyFiles(home), agent_version: AGENT_VERSION,
    ...(typeof transport.receiver_version === 'string' && { receiver_version: transport.receiver_version }), ...agentUpdate(updater, heartbeat, transport.receiver_version) };
}

function agentUpdate(updater, heartbeat, receiverVersion) {
  if (heartbeat === 'off') return {};
  const latest = updater.latestAgent?.();
  // The receiver can run a newer install than the pinned runner that prints this status.
  const installed = typeof receiverVersion === 'string' && isNewerVersion(receiverVersion, AGENT_VERSION) ? receiverVersion : AGENT_VERSION;
  return latest && isNewerVersion(latest, installed) ? { update: { available: latest } } : {};
}

export function createRuntime({ home, flags = {}, env = process.env, fetch, WebSocket, sleep, random, now = () => new Date(), logger, onRecord, onServiceNotice, outboxMaxAttempts, createPoller = createThinPoller, timers = globalThis, selfUpdate: selfUpdateEnabled = false, selfUpdateInstaller, onAgentUpdated } = {}) {
  const state = retryHomeLockSync(() => readHomeState(home)), secrets = loadSecrets(home);
  if (state.identity.public_key !== secrets.public_key) throw new LocalStateError('key_mismatch', 'home identity and secrets disagree');
  const config = loadConfig(home, { initialized: true, env, flags: { relay_url: flags.relay, url_scheme: flags['url-scheme'], poll_interval_s: flags['poll-interval'] } });
  const updater = createSkillUpdater({ home, relayUrl: config.relay_url, fetch, now: () => now().getTime(), enabled: config.skill_updates === 'on' });
  let active, activeMessages;
  const latest = () => {
    const messages = updater.read().document.messages;
    if (messages !== activeMessages) { active = createThinTransport({ table: JSON.parse(messages) }); activeMessages = messages; }
    return active;
  };
  const transport = new Proxy({}, { get: (_, key) => (...args) => latest()[key](...args) });
  const self = { memberId: state.identity.member_id, privateKey: secrets.privateKeyBytes };
  const relay = createRelayClient({ baseUrl: config.relay_url, token: secrets.token, fetch, WebSocket, sleep, random, now: () => now().getTime(), logger, pollIntervalS: config.poll_interval_s, timers });
  const queue = createOutbox({ home, relay, now, maxAttempts: outboxMaxAttempts, timers });
  const sendV1Access = createGenericSender({ home, transport, self, now });
  let queuingV1;
  const outbox = { ...queue, async flush(options) {
    await queue.flush(options);
    if (options?.signal?.aborted) return;
    queuingV1 ??= queueV1Access({ home, send: sendV1Access, now }).finally(() => { queuingV1 = undefined; });
    if (await queuingV1) await queue.flush(options);
  } };
  const emitRecord = onRecord && (record => onRecord(withConfirmNumbers(record, state.identity)));
  const inbound = createThinInbound({ home, transport, self, relay, now, onRecord: emitRecord });
  const selfUpdate = createSelfUpdater({ home, config, transport, self, env, now, logger, flush: () => outbox.flush(), onInstalled: onAgentUpdated,
    ...(selfUpdateInstaller && { installer: selfUpdateInstaller, locate: selfUpdateInstaller.locate }) });
  const pairing = createPairingService({ home, relay, publicKey: secrets.public_key, agentName: config.name, urlScheme: config.url_scheme, now });
  const pairingSocket = config.fast_path === 'on' && relay.openSocket ? ({ alwaysOn, ...options }) =>
    createRelaySocket({ ...options, alwaysOn, connect: () => relay.openSocket({ alwaysOn }), now: () => now().getTime(), random, timers }) : undefined;
  let checking = false, checkedAt = -Infinity, pairingRetryAt = 0;
  async function watchPairing(context) {
    const at = now().getTime(), { healthy, wake, deferRetriesUntil } = context;
    if (checking || at < pairingRetryAt || (!wake && at - checkedAt < (healthy ? 30000 : 2000))) return;
    checking = true;
    wake?.();
    try {
      const pending = await retryHomeLock(() => pairing.currentPairing({ includeExpired: true }));
      if (!pending) return;
      checkedAt = now().getTime();
      await pairing.refreshPairing(pending.pairing_id, { ...context, onRetryAfter: deferRetriesUntil });
    } catch (err) {
      if (Number.isFinite(err.retryAfterS) && err.retryAfterS >= 0) {
        pairingRetryAt = now().getTime() + Math.max(1000, err.retryAfterS * 1000);
        deferRetriesUntil?.(pairingRetryAt);
      }
      throw err;
    } finally { checking = false; }
  }
  const observeHubState = createHubObserver({ home, relay, now });
  const poller = createPoller({ home, transport, self, relay, now, intervalS: config.poll_interval_s, sleep, onRecord: emitRecord, watchPairing, pairingSocket,
    alwaysOn: config.always_on === 'on', timers,
    observeHubState: onServiceNotice ? async context => {
      await observeHubState(context);
      if (context.signal?.aborted) return;
      const id = await retryHomeLock(() => claimServiceNotice(home));
      if (id !== undefined) onServiceNotice(serviceNoticeMessage(id, config.relay_url));
    } : observeHubState,
    heartbeat: config.heartbeat === 'off' ? undefined : async ({ signal }) => {
      const reply = await relay.heartbeat({ version: AGENT_VERSION, platform: ['darwin','linux','win32'].includes(process.platform) ? process.platform : 'other' }, { signal, attempts: 1 });
      await retryHomeLock(() => updater.observeHeartbeat(reply));
    }, outbox: { flush: options => Promise.all([outbox.flush(options), updater.tick(options), selfUpdateEnabled ? selfUpdate.tick() : undefined]) } });
  async function rename(name) {
    const changed = name !== undefined && await retryHomeLock(() => withHomeLock(home, () => saveAgentName(home, name, { now: now().getTime(), environmentName: config.name })));
    if (name !== undefined) { await inbound.queueAgentName({}); await outbox.flush().catch(error => logger?.warn('send_deferred', { code: safeErrorCode(error) })); }
    return retryHomeLock(() => {
      const { name: saved, rev } = savedAgentName(home);
      const phones = Object.values(readHomeState(home).members).filter(m => m.role === 'device' && m.state === 'confirmed' && m.unpair_reason == null);
      return { name: rev === undefined ? config.name : saved, changed, phones: phones.map(m => ({ member_id: m.member_id, shows_name: rev === undefined || m.agent_name_shown === rev })) };
    });
  }
  const status = () => localStatus(home, updater, now().getTime(), { heartbeat: config.heartbeat, relayUrl: config.relay_url });
  return { home, self, relay, config, updater, transport, inbound, outbox, poller, pairingSocket, status, selfUpdate,
    inbox: args => readInbox(home, args, state.identity),
    pruneClipboard: msgId => createInbox(home).pruneClipboard(msgId),
    skill: args => readSkill(updater, args),
    rename,
    async send({ type, inner, innerText = JSON.stringify(inner), to, validate = false, dependsOn, onQueued, questionCard }) {
      const newName = renameRequest({ type, inner, innerText });
      if (newName !== undefined) return { type, ...await rename(newName) };
      const schemas = await localSchemas(updater);
      const homeLinkConfig = { own_hosts: [new URL(config.relay_url).hostname] };
      let fault;
      const onDeferred = error => { fault ??= error; logger?.warn('send_deferred', { code: safeErrorCode(error) }); };
      const receipt = await createGenericSender({ home, transport, self, now, schemas, homeLinkConfig, onDeferred })({ type, innerText, to, validate, dependsOn, onQueued, questionCard });
      if (receipt.msg_id === undefined) return receipt;
      let delivered = receipt;
      try { await outbox.flush(); } catch (error) { onDeferred(error); }
      try { delivered = (await retryHomeLock(() => outbox.receipts())).find(e => e.msg_id === receipt.msg_id) ?? receipt; } catch (error) { onDeferred(error); }
      if (fault) delivered = deferredReceipt(delivered, fault);
      return { ...delivered, ...(receipt.confirm_number !== undefined && { confirm_number: receipt.confirm_number }),
        ...(receipt.confirm_numbers !== undefined && { confirm_numbers: receipt.confirm_numbers }),
        ...(receipt.warning && { warning: receipt.warning }), ...(receipt.warnings && { warnings: receipt.warnings }),
        ...(receipt.answered_locally && { answered_locally: receipt.answered_locally }) };
    },
  };
}
