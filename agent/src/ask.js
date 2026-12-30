import { LocalStateError } from './config.js';
import { cardWatcher, preparePages, questionRefused, removeQuestionCard, sendQuestionCard } from './ask-pages.js';
import { errorHint, waitFault } from './error-guidance.js';
import { MAX_REPLY_TEXT_BYTES } from './home-limits.generated.js';
import { cipherEntries, readHomeState } from './home-state.js';
import { isMemberId, uuidv7 } from './ids.js';
import { createInbox } from './inbox.js';
import { sendReceipt } from './outbox.js';
import { receiverLockHeld } from './protected-files.js';
import { commandResult } from './response-waits.js';
import { retryHomeLock } from './thin-lock.js';
import { abortableSleep } from './transport-time.js';

export const MAX_QUESTION_S = 604800;
export const LATE_ANSWER_MS = 600000;

function question(title, flags, at) {
  const duration = /^([1-9]\d*)([smhd])$/.exec(flags['expires-in'] ?? '24h');
  const seconds = duration && Number(duration[1]) * { s: 1, m: 60, h: 3600, d: 86400 }[duration[2]];
  const options = flags.option ?? [];
  const label = value => typeof value === 'string' && value.trim()
    && !/[\u0000-\u001f\u007f-\u009f\ud800-\udfff]/u.test(value);
  if (!label(title) || !seconds || seconds > MAX_QUESTION_S || (!options.length && !flags.text)
    || !options.every(value => label(value) && Buffer.byteLength(value) <= MAX_REPLY_TEXT_BYTES)
    || new Set(options).size !== options.length
    || (flags.to !== undefined && !isMemberId(flags.to))) {
    throw new LocalStateError('invalid_input', errorHint('invalid_input', 'bad_question'), { detail: 'bad_question' });
  }
  return { op: 'action', type: 'question', command_id: uuidv7({ now: () => at }), version: 1, title,
    ...(flags.body !== undefined && { body: flags.body }), options, text_reply: Boolean(flags.text), expires_at: Math.floor(at / 1000) + seconds };
}

export async function ask(runtime, title, flags, { now, sleep, signal, onQueued, note = () => {}, readInput }) {
  let command = question(title, flags, now().getTime());
  const { command_id, version } = command, deadline = flags.wait && command.expires_at * 1000 + LATE_ANSWER_MS;
  const options = { now, sleep, signal, note };
  let prepared, cardCommandId;
  if (flags.page !== undefined || flags.card !== undefined) {
    prepared = await preparePages(runtime, command, flags, { now, readInput });
    command = prepared.command;
    flags = { ...flags, to: prepared.to };
    prepared.blockNotes?.forEach(line => note(line));
    if (prepared.note) note(prepared.note);
    if (prepared.card) cardCommandId = await sendQuestionCard(runtime, prepared, options);
  }
  const queued = () => onQueued({ command_id, version, ...(prepared && { pages: prepared.pages }) });
  const watch = cardCommandId && cardWatcher(runtime, cardCommandId, flags.to, note);
  let result;
  try {
    result = await sendAndWait(runtime, command, flags, { ...options, ...(flags.wait && onQueued && { onQueued: queued }),
      ...(cardCommandId && { onLook: watch, questionCard: cardCommandId }) }, deadline);
  } catch (error) {
    // Nothing will ever answer a question that was not saved, so its card must not stay behind.
    if (cardCommandId && error instanceof LocalStateError && error.detail !== 'save_unknown') await removeQuestionCard(runtime, command_id, flags.to, options);
    throw error;
  }
  if (cardCommandId && (flags.wait || result.state === 'failed')) {
    // The refusal of the card can come together with the answer, which ends the wait first.
    const cardRefused = await watch().catch(() => false);
    if ((result.state === 'failed' || isFinalAnswer(result)) && !cardRefused) await removeQuestionCard(runtime, command_id, flags.to, options);
  }
  if (cardCommandId && result.state === 'failed') questionRefused(result);
  return result;
}

export const isFinalAnswer = ({ state, local_code }) => local_code === undefined && ['answered', 'expired', 'refused', 'failed', 'no_answer'].includes(state);

export const REMINDER_WAIT_MS = 10 * 60 * 1000;

export async function remind(runtime, title, flags, options) {
  const at = options.now().getTime();
  const command = { op: 'action', type: 'reminder', command_id: uuidv7({ now: () => at }), version: 1, title,
    ...(flags['due-at'] !== undefined && { due_at: Number(flags['due-at']) }),
    ...(flags['due-date'] !== undefined && { due_date: flags['due-date'] }) };
  return sendAndWait(runtime, command, flags, options, at + REMINDER_WAIT_MS);
}

export async function checkReplies(runtime, { signal, deadline } = {}) {
  if (receiverLockHeld(runtime.home)) return;
  try { await runtime.poller.once({ signal, deadline, operator: false, yieldToReceiver: true }); }
  catch (error) {
    signal?.throwIfAborted();
    if (error.name !== 'AbortError' && !(error.status >= 500) && !['home_locked', 'network_error', 'timeout', 'rate_limited'].includes(error.code)) throw error;
  }
}

async function sendAndWait(runtime, command, flags, { now, sleep, signal, onQueued, onLook, questionCard }, deadline) {
  const receipt = await runtime.send({ type: 'commands', inner: { v: 1, type: 'commands', commands: [command] }, to: flags.to, validate: true, onQueued, ...(questionCard && { questionCard }) });
  const result = { ...receipt, command_id: command.command_id, version: command.version };
  if (!deadline || receipt.state === 'failed') return result;
  if (receipt.local_code) return { ...result, state: 'no_answer' };
  const inbox = createInbox(runtime.home);
  let sent = receipt.state === 'sent';
  const look = () => retryHomeLock(() => {
    if (!sent) {
      const current = cipherEntries(runtime.home, 'outbox').find(({ msg_id }) => msg_id === receipt.msg_id);
      if (current?.state === 'failed') return sendReceipt(current);
      sent = current?.state === 'sent';
    }
    const { members, transport } = readHomeState(runtime.home);
    const phone = members[receipt.to[0]];
    if (phone?.state !== 'confirmed' || phone.unpair_reason) return { state: 'unpaired' };
    return commandResult(transport, phone, command, inbox);
  });
  try {
    while (now().getTime() < deadline) {
      signal?.throwIfAborted();
      const response = await look();
      if (response) return { ...result, ...response };
      await onLook?.();
      await checkReplies(runtime, { signal, deadline });
      const left = deadline - now().getTime();
      if (left > 0) await abortableSleep(Math.min(2000, left), sleep, signal);
    }
    const last = await look();
    if (last) return { ...result, ...last };
  } catch (error) {
    signal?.throwIfAborted();
    if (error.name === 'AbortError') throw error;
    return { ...result, state: 'no_answer', ...waitFault(error) };
  }
  return { ...result, state: 'no_answer' };
}
