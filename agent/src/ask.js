import { LocalStateError } from './config.js';
import { errorHint } from './error-guidance.js';
import { MAX_REPLY_TEXT_BYTES } from './home-limits.generated.js';
import { readHomeState } from './home-state.js';
import { isMemberId, uuidv7 } from './ids.js';
import { createInbox } from './inbox.js';
import { receiverLockHeld } from './protected-files.js';
import { commandResult } from './response-waits.js';
import { retryHomeLock } from './thin-lock.js';
import { abortableSleep } from './transport-time.js';

function question(title, flags, at) {
  const duration = /^([1-9]\d*)([smhd])$/.exec(flags['expires-in'] ?? '24h');
  const seconds = duration && Number(duration[1]) * { s: 1, m: 60, h: 3600, d: 86400 }[duration[2]];
  const options = flags.option ?? [];
  const label = value => typeof value === 'string' && value.trim()
    && !/[\u0000-\u001f\u007f-\u009f\ud800-\udfff]/u.test(value);
  if (!label(title) || !seconds || seconds > 604800 || (!options.length && !flags.text)
    || !options.every(value => label(value) && Buffer.byteLength(value) <= MAX_REPLY_TEXT_BYTES)
    || new Set(options).size !== options.length
    || (flags.to !== undefined && !isMemberId(flags.to))) {
    throw new LocalStateError('invalid_input', errorHint('invalid_input', 'bad_question'), { detail: 'bad_question' });
  }
  return { op: 'action', type: 'question', command_id: uuidv7({ now: () => at }), version: 1, title,
    ...(flags.body !== undefined && { body: flags.body }), options, text_reply: Boolean(flags.text), expires_at: Math.floor(at / 1000) + seconds };
}

export async function ask(runtime, title, flags, { now, sleep, signal }) {
  const command = question(title, flags, now().getTime());
  return sendAndWait(runtime, command, flags, { now, sleep, signal }, flags.wait && command.expires_at * 1000 + 600000);
}

export const REMINDER_WAIT_MS = 10 * 60 * 1000;

export async function remind(runtime, title, flags, options) {
  const at = options.now().getTime();
  const command = { op: 'action', type: 'reminder', command_id: uuidv7({ now: () => at }), version: 1, title,
    ...(flags['due-at'] !== undefined && { due_at: Number(flags['due-at']) }),
    ...(flags['due-date'] !== undefined && { due_date: flags['due-date'] }) };
  return sendAndWait(runtime, command, flags, options, at + REMINDER_WAIT_MS);
}

async function sendAndWait(runtime, command, flags, { now, sleep, signal }, deadline) {
  const receipt = await runtime.send({ type: 'commands', inner: { v: 1, type: 'commands', commands: [command] }, to: flags.to, validate: true });
  const result = { ...receipt, command_id: command.command_id, version: command.version };
  if (!deadline || receipt.state === 'failed') return result;
  const inbox = createInbox(runtime.home);
  while (now().getTime() < deadline) {
    signal?.throwIfAborted();
    const response = await retryHomeLock(() => {
      const { members, transport } = readHomeState(runtime.home);
      const phone = members[receipt.to[0]];
      if (phone?.state !== 'confirmed' || phone.unpair_reason) return { state: 'unpaired' };
      return commandResult(transport, phone, command, inbox);
    });
    if (response) return { ...result, ...response };
    if (!receiverLockHeld(runtime.home)) {
      try { await runtime.poller.once({ signal, deadline, operator: false, yieldToReceiver: true }); }
      catch (error) {
        signal?.throwIfAborted();
        if (error.name !== 'AbortError' && !(error.status >= 500) && !['home_locked', 'network_error', 'timeout', 'rate_limited'].includes(error.code)) throw error;
      }
    }
    const left = deadline - now().getTime();
    if (left > 0) await abortableSleep(Math.min(2000, left), sleep, signal);
  }
  return { ...result, state: 'no_answer' };
}
