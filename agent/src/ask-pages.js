import { buttonBlocks, cardByteLimit, cardCheck, documentButtons, hasCalls, hasVars, opensDocuments, repeatsField, tooDeep, withoutCalls, withoutDocuments, withoutVars } from './home-cards.js';
import { currentResult, phoneFor, sendHomeAction } from './home-action-results.js';
import { MAX_REPLY_TEXT_BYTES, MIN_CARD_STALE_MINUTES } from './home-limits.generated.js';
import { safeErrorCode } from './error-guidance.js';
import { formatTimestamp, MAX_COMMAND_DEPTH, printable } from './encoding.js';
import { readHomeState } from './home-state.js';
import { htmlText } from './html-tags.js';
import { isUuidV7, uuidv7Timestamp } from './ids.js';
import { PageError, pageButtons, parsePages, readPages, withEncodedLinks } from './pages.js';
import { receiverLockHeld } from './protected-files.js';
import { retryHomeLock } from './thin-lock.js';
import { abortableSleep } from './transport-time.js';

export const CARD_TAKEN_WAIT_MS = 60000;
const NOT_SENT = {
  cards_off: 'this phone takes no cards from this agent now',
  documents_unsupported: 'Syncky on this phone does not report support for pages; it may need an update',
  vars_unsupported: 'Syncky on this phone does not report support for variables of a card; it may need an update',
  call_unsupported: 'Syncky on this phone does not report support for buttons that call a server; it may need an update',
};
const shownIds = ids => ids.map(id => String(id).slice(0, 80)).join(', ');
const VARS_NOTE = `vars not sent (vars_unsupported): ${NOT_SENT.vars_unsupported}. The card goes with the blocks that the first values show.`;

// The phone remembers only the last 64 removed card IDs. Sixteen reused IDs keep room for the cards the agent makes itself.
export const questionCard = commandId => ({ id: `ask-page-${commandId.at(-1)}`, revision: Math.floor(uuidv7Timestamp(commandId) / 1000) });

// A page can also be opened from another page.
function reachedPages(first, buttons) {
  const reached = new Set(first);
  for (const id of reached) for (const { kind, value } of buttons.get(id) ?? []) if (kind === 'page') reached.add(value);
  return reached;
}

const allPageButtons = (card, sources = new Map()) => new Map((Array.isArray(card.documents) ? card.documents : [])
  .map(document => [document?.id, pageButtons(document?.text, sources.get(document?.id) ?? `Page ${document?.id}`)]));

function checkButtons(card, sources, options) {
  const buttons = allPageButtons(card, sources), named = documentButtons(card), reached = reachedPages(named, buttons), blocks = buttonBlocks(card);
  const fail = hint => { throw new PageError(hint, { detail: 'bad_page' }); }, shown = name => String(name).slice(0, 80);
  const missing = named.find(name => !buttons.has(name));
  if (missing !== undefined) fail(`A button of the card names the page ${shown(missing)}, but there is no page with this name.`);
  for (const [id, targets] of buttons) for (const { kind, value } of targets) {
    const source = sources.get(id) ?? `Page ${id}`;
    if (kind === 'page' && !buttons.has(value)) fail(`${source}: a button names the page ${shown(value)}, but there is no page with this name.`);
    if (kind === 'press' && !blocks.has(value)) fail(`${source}: a button presses ${shown(value)}, but this card has no "button" block with this id.`);
    if (kind !== 'answer') continue;
    if (options ? value > options.length : card.answers === undefined) {
      fail(`${source}: a button gives the answer ${value}, but ${options ? `the question has ${options.length} option(s)` : 'this card has no question'}.`);
    }
  }
  const unused = [...buttons.keys()].find(id => typeof id === 'string' && !reached.has(id));
  if (unused) fail(`No button leads to the page ${shown(unused)}. Add a link or a list item with "document": "${shown(unused)}" to the card, or a button to a page that opens.`);
}

export function addDocuments(card, pages, options) {
  if (card === null || typeof card !== 'object' || Array.isArray(card)) throw new PageError('The card file must hold one card object.', { detail: 'card_invalid' });
  const sources = new Map(pages.map(({ document, files }) => [document.id, files.join(', ')]));
  const joined = pages.length ? { ...card, documents: [...(Array.isArray(card.documents) ? card.documents : []), ...pages.map(({ document }) => document)] } : { ...card };
  if (Array.isArray(joined.documents)) joined.documents = joined.documents.map(document => typeof document?.text !== 'string' ? document
    : { ...document, text: withEncodedLinks(document.text, sources.get(document.id) ?? `Page ${document.id}`) });
  checkButtons(joined, sources, options);
  return joined;
}

function openPages(card, phone, bytes) {
  const { problem, field, opened, blockWarnings } = cardCheck(card, { bytes, phone, maxBytes: cardByteLimit(phone) });
  if (problem) throw new PageError(`The card is not valid${field ? ` at ${field}` : ''}. Nothing was sent.`, { code: 'schema_invalid', detail: 'card_invalid' });
  // A page without text or in a later format costs only its buttons on the phone.
  const pages = (card.documents ?? []).filter(({ format, text }) => format === 'html' && text);
  if (!pages.length) return { reached: new Set(), blockWarnings };
  const reached = reachedPages(opened, allPageButtons(card));
  const closed = pages.find(({ id }) => !reached.has(id));
  if (closed) throw new PageError(`The phone would drop every button of the page ${closed.id}. Give the button a label and only "document", no "url".`, { detail: 'bad_page' });
  return { reached, blockWarnings };
}

export function checkCard(card, phone) {
  const bytes = Buffer.byteLength(JSON.stringify(card)), max = cardByteLimit(phone);
  if (bytes > max) {
    const sizes = (card.documents ?? []).map(({ id, text }) => ({ id, bytes: Buffer.byteLength(JSON.stringify(text ?? '')) })).sort((a, b) => b.bytes - a.bytes);
    throw new PageError(`The card is ${bytes - max} bytes too large: it has ${bytes} bytes and the phone takes ${max}. Nothing was sent.${sizes.length ? ` Pages: ${sizes.map(row => `${row.id} ${row.bytes} bytes`).join(', ')}.` : ''} Make the pictures smaller, or save them with fewer colours or as JPEG, then send again.`, { code: 'schema_invalid', detail: 'too_large' });
  }
  openPages(card, phone, bytes);
  return { card_bytes: bytes, card_bytes_limit: max, card_bytes_left: max - bytes };
}

function dropVars(card, phone, before) {
  const repeated = new Set(), kept = withoutVars(card, phone, repeated), notes = [VARS_NOTE];
  if (repeated.size) notes.push(`repeated controls not sent (vars_unsupported): ${shownIds([...repeated])}. This phone takes each one once in a size and gets the first.`);
  if (!before.size || !opensDocuments(phone)) return { card: kept, notes };
  const after = reachedPages(cardCheck(kept, { bytes: 0, phone }).opened, allPageButtons(kept)), closed = [...before].filter(id => !after.has(id));
  if (closed.length) {
    kept.documents = kept.documents.filter(({ id }) => !closed.includes(id));
    if (!kept.documents.length) delete kept.documents;
    notes.push(`pages not sent (vars_unsupported): ${shownIds(closed)}. Only blocks that this phone does not get open them.`);
  }
  const blocks = buttonBlocks(kept);
  const dead = [...allPageButtons(kept).values()].flat().filter(({ kind, value }) => kind === 'press' && !blocks.has(value)).map(({ value }) => value);
  if (dead.length) notes.push(`page buttons without effect (vars_unsupported): press ${shownIds([...new Set(dead)])}. This phone does not get these buttons.`);
  return { card: kept, notes };
}

function dropCalls(card) {
  const removed = new Set(), kept = withoutCalls(card, removed);
  return { card: kept, notes: [`calls not sent (call_unsupported): ${shownIds([...removed])}. ${NOT_SENT.call_unsupported}. The card goes without these buttons.`] };
}

function fitBlocks(card, phone) {
  const drops = [[hasCalls, phone.card_call, dropCalls], [hasVars, phone.card_vars, dropVars]].filter(([holds, report]) => !report && holds(card));
  if (!drops.length) return { card, notes: [] };
  // The whole card has to be valid, but only what this phone gets has to fit its limits.
  // A block that stays gets its warning when the card is sent.
  const { reached, blockWarnings } = openPages(card, undefined, 0), dropped = drops.map(([, , drop]) => drop);
  const notes = blockWarnings.filter(({ call }) => dropped.includes(call ? dropCalls : dropVars)).map(({ line }) => `warning: ${printable(line)}`);
  for (const [, , drop] of drops) {
    const rest = drop(card, phone, reached);
    card = rest.card;
    notes.push(...rest.notes);
  }
  return { card, notes };
}

const sizeNote = ({ card_bytes, card_bytes_limit, card_bytes_left }) => `card size: ${card_bytes} of ${card_bytes_limit} bytes, ${card_bytes_left} bytes left on this phone.`;

function pageText(documents) {
  const text = documents.map(document => typeof document?.text === 'string' ? htmlText(document.text) : '').filter(Boolean).join('\n\n').replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f\u{d800}-\u{dfff}]/gu, ' ');
  let end = 0, bytes = 0;
  for (const c of text) {
    bytes += Buffer.byteLength(c);
    if (bytes > MAX_REPLY_TEXT_BYTES) break;
    end += c.length;
  }
  return text.slice(0, end);
}

function requireShallow(card) {
  if (tooDeep(card)) throw new PageError(`The card nests more than ${MAX_COMMAND_DEPTH - 1} objects and lists in each other, for example with if blocks. The phone drops such a card. Nothing was sent.`, { code: 'schema_invalid', detail: 'card_invalid' });
}

// JSON.parse keeps only the last of two equal fields.
function requireSingleFields(text) {
  if (repeatsField(text)) throw new PageError('The card file has the same field twice in one object. Nothing was sent.', { code: 'schema_invalid', detail: 'card_invalid' });
}

export async function preparePages(runtime, command, flags, { now, readInput }) {
  const pages = readPages(parsePages(flags.page)), documents = pages.map(({ document }) => document);
  let card;
  if (flags.card === undefined) {
    const summary = flags.body ?? command.title, text = [{ t: 'text', text: summary }];
    card = { title: command.title, summary, compact: text, detail: text,
      links: documents.map(({ id }) => ({ label: id, document: id })) };
  } else {
    const text = await readInput(flags.card);
    try { card = JSON.parse(text); }
    catch (error) { throw error instanceof SyntaxError ? new PageError('The card file is not valid JSON.', { detail: 'card_invalid' }) : error; }
    requireShallow(card);
    requireSingleFields(text);
  }
  const at = now().getTime(), minutes = Math.max(MIN_CARD_STALE_MINUTES, Math.ceil((command.expires_at * 1000 - at) / 60000));
  card = { schema: 1, ...addDocuments(card, pages, command.options), generated_at: formatTimestamp(at), ...questionCard(command.command_id),
    answers: { question: command.command_id, version: command.version }, stale_after: `PT${minutes}M` };
  const phone = await retryHomeLock(() => phoneFor(readHomeState(runtime.home), flags.to));
  const reason = !phone.actions?.includes('card') ? 'cards_off' : card.documents?.length && !opensDocuments(phone) ? 'documents_unsupported' : undefined;
  if (reason) {
    const body = flags.body ?? pageText(Array.isArray(card.documents) ? card.documents : []);
    return { command: body ? { ...command, body } : command, to: phone.member_id, pages: { state: 'not_sent', reason }, note: `pages not sent (${reason}): ${NOT_SENT[reason]}. The question goes alone.` };
  }
  const fitted = fitBlocks(card, phone), size = checkCard(fitted.card, phone);
  return { command, to: phone.member_id, card: fitted.card, pages: { state: 'sent', ...size }, note: sizeNote(size), blockNotes: fitted.notes };
}

// An older phone would drop the buttons itself, but it would still count the bytes of the pages.
export async function fitCardPages(home, request, flags, note) {
  let card;
  try { card = JSON.parse(request.rawCard); } catch { return; }
  requireShallow(card);
  const pages = readPages(parsePages(flags.page));
  if (pages.length || card?.documents !== undefined) card = addDocuments(card, pages);
  if (card === null || typeof card !== 'object' || Array.isArray(card)) return;
  const newer = hasVars(card) || hasCalls(card);
  if (!newer && card.documents === undefined && !documentButtons(card).length) return;
  requireSingleFields(request.rawCard);
  const phone = await retryHomeLock(() => phoneFor(readHomeState(home), flags.to));
  const takesCards = phone.actions?.includes('card');
  if (takesCards) {
    const fitted = fitBlocks(card, phone);
    card = fitted.card;
    fitted.notes.forEach(line => note(line));
  }
  const fits = !takesCards || opensDocuments(phone) || (card.documents === undefined && !documentButtons(card).length);
  if (!fits) {
    card = withoutDocuments(card);
    note(`pages not sent (documents_unsupported): ${NOT_SENT.documents_unsupported}. The card goes without its pages and their buttons.`);
  } else if (!newer && card.documents === undefined) return;
  const size = checkCard(card, phone);
  if (fits) note(sizeNote(size));
  delete request.rawCard;
  request.body = { card };
}

const refusedByRelay = result => result.state === 'refused' && !result.outcome;
const relayReason = result => result.receipt?.relay_code ?? result.receipt?.code ?? 'relay_error';

export async function sendQuestionCard(runtime, { command, card, to }, { now, sleep, signal, note }) {
  let result = await sendHomeAction(runtime, 'card', { body: { card } }, to, { now });
  for (const line of result.warnings ?? []) note(line);
  const deadline = now().getTime() + CARD_TAKEN_WAIT_MS, { command_id: id } = result;
  while (result.state === 'pending' && now().getTime() < deadline) {
    await abortableSleep(Math.min(1000, deadline - now().getTime()), sleep, signal);
    if (!receiverLockHeld(runtime.home)) await runtime.outbox.flush({ signal }).catch(() => signal?.throwIfAborted());
    result = await currentResult(runtime, 'card', id, to);
  }
  if (result.state !== 'pending' && !refusedByRelay(result)) return id;
  // A card that the relay refused is not on the phone, and its removal could reach the card of another question.
  if (result.state === 'pending') await removeQuestionCard(runtime, command.command_id, to, { now, note });
  const reason = result.state === 'pending' ? 'the relay did not take the card in time' : `the relay refused the card (${relayReason(result)})`;
  throw new PageError(`The question was not sent: ${reason}. Ask again without --page and --card, or later.`, { code: 'relay_error', detail: 'card_not_taken' });
}

export function questionRefused(receipt) {
  throw new PageError(`The relay took the card but refused the question (${receipt.relay_code ?? receipt.code ?? 'relay_error'}). The card does not stay.`, { code: 'relay_error', detail: 'question_refused' });
}

export function cardWatcher(runtime, cardCommandId, to, note) {
  let told = false;
  return async () => {
    if (told) return true;
    const result = await currentResult(runtime, 'card', cardCommandId, to);
    if (result.state !== 'refused') return false;
    told = true;
    note(`the phone refused the card (${result.detail ?? 'refused'}). The question is there without its pages.`);
    return true;
  };
}

export async function removeQuestionCard(runtime, commandId, to, { now, note }) {
  if (!isUuidV7(commandId)) return;
  try {
    const phone = await retryHomeLock(() => phoneFor(readHomeState(runtime.home), to));
    if (!phone.actions?.includes('card')) return;
    const { id, revision } = questionCard(commandId);
    const result = await sendHomeAction(runtime, 'card', { body: { remove: { id, revision: revision + 1 } } }, phone.member_id, { now });
    if (refusedByRelay(result) && relayReason(result) !== 'feature_off') note(`the card of this question could not be removed (${relayReason(result)}).`);
  } catch (error) {
    if (error.name === 'AbortError') throw error;
    note(`the card of this question could not be removed (${safeErrorCode(error)}).`);
  }
}
