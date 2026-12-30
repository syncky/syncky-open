import { checkReplies, isFinalAnswer, LATE_ANSWER_MS } from './ask.js';
import { removeQuestionCard } from './ask-pages.js';
import { LocalStateError } from './config.js';
import { ASK_HINTS, errorHint, waitFault } from './error-guidance.js';
import { readHomeState } from './home-state.js';
import { isCommandId } from './ids.js';
import { createInbox } from './inbox.js';
import { commandSend, confirmedPhones, targetPhone } from './read-actions.js';
import { knownQuestion, RESPONSE_WAIT_MS, responseWaitKey } from './response-waits.js';
import { retryHomeLock } from './thin-lock.js';

const VERSION = 1;
const PAGE = 1000;

function findAnswer(home, member, commandId) {
  const inbox = createInbox(home);
  for (let after = -1; ;) {
    const page = inbox.readPage({ member: member.member_id, type: 'question_answer', afterSeq: after, limit: PAGE }, { snapshot: true });
    const record = page.records.find(({ public_key, inner }) => (public_key === undefined || public_key === member.public_key)
      && inner.command_id === commandId && inner.version === VERSION);
    if (record) return record.inner;
    if ((!page.has_more && page.records.length < PAGE) || page.next_after_seq <= after) return;
    after = page.next_after_seq;
  }
}

function phoneResult(home, transport, member, commandId, at) {
  const base = { command_id: commandId, version: VERSION, member_id: member.member_id };
  const sent = commandSend(home, member, commandId, VERSION)?.entry;
  const ended = (state, fields) => ({ ...base, state, ...fields, ...(ASK_HINTS[state] && { hint: ASK_HINTS[state] }) });
  const key = responseWaitKey({ kind: 'command', member_id: member.member_id, public_key: member.public_key, command_id: commandId, version: VERSION });
  const open = transport.response_waits?.[key], wait = transport.command_wait_deadlines?.[key] ?? open;
  const question = transport.questions?.[key] ?? (sent?.question && knownQuestion(transport, sent.question, member));
  if (question?.card) base.had_card = true;
  const outcome = open?.outcome ?? wait?.outcome, answer = findAnswer(home, member, commandId);
  if (answer) return ended('answered', { answer, ...(outcome && { outcome }) });
  if (!question) return ended('unknown');
  if (sent?.state === 'failed') return ended('failed', sent.relay_code && { relay_code: sent.relay_code });
  if (sent?.state === 'pending') return ended('pending');
  if (outcome && outcome.status !== 'applied') return ended(outcome.detail === 'expired' ? 'expired' : 'refused', { outcome });
  // The answer and the final ack are separate messages; the answer can arrive second.
  if (outcome && wait.completed_at + RESPONSE_WAIT_MS > at) return ended('waiting');
  if (wait?.completed_at !== undefined) return ended('no_answer');
  const end = question.expires_at * 1000 + LATE_ANSWER_MS;
  const until = wait?.held_until === undefined ? end : Math.min(end, wait.expires_at);
  return ended(until > at ? 'waiting' : 'no_answer');
}

// Replies stay in the inbox after the phone has left.
function formerPhoneAnswer(home, state, commandId, to) {
  const present = new Set(confirmedPhones(state));
  for (const member of Object.values(state.members)) {
    if (member.role !== 'device' || !member.public_key || present.has(member) || (to !== undefined && member.member_id !== to)) continue;
    const answer = findAnswer(home, member, commandId);
    if (answer) return { command_id: commandId, version: VERSION, member_id: member.member_id, state: 'answered', answer };
  }
}

function questionResult(home, commandId, to, at) {
  const state = readHomeState(home), former = formerPhoneAnswer(home, state, commandId, to);
  if (former) return former;
  const phones = to === undefined ? confirmedPhones(state) : [targetPhone(state, to)];
  if (!phones.length) targetPhone(state, to);
  const results = phones.map(member => phoneResult(home, state.transport, member, commandId, at));
  return results.find(result => result.state !== 'unknown')
    ?? (results.length === 1 ? results[0] : { command_id: commandId, version: VERSION, state: 'unknown', hint: ASK_HINTS.unknown });
}

export async function askResult(runtime, commandId, { to } = {}, { now = () => new Date(), signal, note = () => {} } = {}) {
  const { had_card, ...result } = await findResult(runtime, commandId, to, { now, signal });
  if (had_card && isFinalAnswer(result)) await removeQuestionCard(runtime, commandId, result.member_id, { now, note });
  return result;
}

async function findResult(runtime, commandId, to, { now, signal }) {
  if (!isCommandId(commandId)) throw new LocalStateError('invalid_input', errorHint('invalid_input', 'bad_command_id'), { detail: 'bad_command_id' });
  const look = () => retryHomeLock(() => questionResult(runtime.home, commandId, to, now().getTime()));
  const known = await look();
  if (['answered', 'expired', 'refused', 'failed'].includes(known.state)) return known;
  let fault;
  try { await checkReplies(runtime, { signal }); }
  catch (error) {
    signal?.throwIfAborted();
    if (known.state === 'unknown') throw error;
    fault = waitFault(error);
  }
  const result = await look();
  return { ...result, ...(result.state !== 'answered' && fault) };
}
