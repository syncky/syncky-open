import { join } from 'node:path';
import { LocalStateError } from './config.js';
import { readHomeState } from './home-state.js';
import { phoneFor, waitSeconds } from './home-action-results.js';
import { uuidv7 } from './ids.js';
import { createInbox } from './inbox.js';
import { ASK_GAP_MS, askQuickConnection, quickConnectionOff } from './quick-connection.js';
import { atomicPrivateWrite, parsePrivateJson, readPrivateFile, receiverLockHeld, withHomeLock } from './protected-files.js';
import { isCardId } from './thin-transport.js';
import { retryHomeLock } from './thin-lock.js';
import { abortableSleep } from './transport-time.js';

const EVENT_LOOKBACK_MS = 60 * 60 * 1000;

function takeEvents(home, records, now) {
  return withHomeLock(home, () => {
    const at = now().getTime();
    const path = join(home, '.card-events.json'), saved = readPrivateFile(path, { optional: true });
    const read = (saved ? parsePrivateJson(saved).read : []).filter(([, expiresAt]) => expiresAt * 1000 + EVENT_LOOKBACK_MS > at);
    const seen = new Set(read.map(([cursor]) => cursor));
    // The phone repeats a press that may not have arrived under the same event_id.
    const acted = new Set(read.map(([, , id]) => id)), eventKey = ({ from, inner }) => `${from} ${inner.event_id}`;
    const fresh = records.filter(record => {
      if (seen.has(record.cursor ?? record.seq) || record.inner.expires_at * 1000 <= at || acted.has(eventKey(record))) return false;
      acted.add(eventKey(record));
      return true;
    });
    // Marked before printing: a press that is lost is safer than one that runs twice.
    if (fresh.length) {
      const taken = fresh.map(record => [record.cursor ?? record.seq, record.inner.expires_at, eventKey(record)]);
      atomicPrivateWrite(path, JSON.stringify({ read: [...read, ...taken] }) + '\n');
    }
    return fresh.map(({ from, received_at, inner: { v, type, ...event } }) => ({ ...event, from, received_at }));
  });
}

async function newEvents(home, flags, now) {
  const at = now().getTime();
  const { members } = await retryHomeLock(() => readHomeState(home));
  const usable = ({ from, public_key, dropped, inner }) => !dropped && inner.expires_at * 1000 > at
    && (flags.card === undefined || inner.card === flags.card)
    && members[from]?.state === 'confirmed' && !members[from].unpair_reason && members[from].public_key === public_key;
  const inbox = createInbox(home), records = [], since = new Date(at - EVENT_LOOKBACK_MS).toISOString();
  for (let afterSeq = -1, more = true; more;) {
    const page = await retryHomeLock(() => inbox.readPage({ type: 'card_event', since, afterSeq }, { snapshot: true }));
    records.push(...page.records.filter(usable));
    more = page.next_after_seq > afterSeq && (page.has_more || page.records.length > 0);
    afterSeq = page.next_after_seq;
  }
  return records.length ? retryHomeLock(() => takeEvents(home, records, now)) : [];
}

async function askWhileWaiting(home, now) {
  const state = await retryHomeLock(() => readHomeState(home)), asked = state.transport.quick_connection_asks?.wait ?? -Infinity;
  if (quickConnectionOff(state) && Math.abs(now().getTime() - asked) >= ASK_GAP_MS) await askQuickConnection(home, 'wait', now);
}

export async function cardEvents(runtime, flags, { now, sleep, signal }) {
  const seconds = waitSeconds(flags), deadline = now().getTime() + seconds * 1000;
  if (flags.card !== undefined && !isCardId(flags.card)) throw new LocalStateError('invalid_input', 'invalid card id');
  for (;;) {
    signal?.throwIfAborted();
    const events = await newEvents(runtime.home, flags, now);
    if (events.length || now().getTime() >= deadline) return events;
    if (receiverLockHeld(runtime.home)) await askWhileWaiting(runtime.home, now).catch(() => {});
    else {
      try { await runtime.poller.once({ signal, deadline, operator: false, yieldToReceiver: true }); }
      catch (error) {
        signal?.throwIfAborted();
        if (error.name !== 'AbortError' && !(error.status >= 500) && !['home_locked', 'network_error', 'timeout', 'rate_limited'].includes(error.code)) throw error;
      }
      const received = await newEvents(runtime.home, flags, now);
      if (received.length) return received;
    }
    const left = deadline - now().getTime();
    if (left > 0) await abortableSleep(Math.min(2000, left), sleep, signal);
  }
}

export async function sendCardSignal(runtime, signal, flags, { now }) {
  const phone = await retryHomeLock(() => phoneFor(readHomeState(runtime.home), flags.to));
  const command = { command_id: uuidv7({ now: () => now().getTime() }), version: 1, op: 'action', type: 'card_signal', signal };
  const receipt = await runtime.send({ type: 'commands', inner: { v: 1, type: 'commands', commands: [command] }, to: phone.member_id, validate: true });
  return { ...receipt, command_id: command.command_id, version: 1 };
}
