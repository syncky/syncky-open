import { isActionTargetToken } from './action-availability.js';
import { LocalStateError } from './config.js';
import { printable } from './encoding.js';
import { HOME_INVITED_HINT, homeActionHint, homeInviteAfterHint, waitFault } from './error-guidance.js';
import { cipherEntries, readHomeState } from './home-state.js';
import { LARGE_CARD_FALLBACK, LARGE_WIDGET_FALLBACK, cardDiagnosticLines, cardPageCount, cardPagesWarning, hasNonFiniteNumber, homeSourceKind, isHomeCommandId, lacksHomeStacks, largerTileLines, withoutLargeCards, withoutLargeWidgets } from './home-cards.js';
import { isMemberId, uuidv7 } from './ids.js';
import { createInbox } from './inbox.js';
import { sendReceipt } from './outbox.js';
import { receiverLockHeld } from './protected-files.js';
import { commandResult, responseWaitKey } from './response-waits.js';
import { retryHomeLock } from './thin-lock.js';
import { abortableSleep } from './transport-time.js';

export function phoneFor(state, to) {
  if ([true, '1'].some(value => state.transport.hub_revoked === value || state.transport.hub_deleted === value)) {
    throw new LocalStateError('target_not_confirmed', 'the pairing is inactive');
  }
  const phones = Object.values(state.members).filter(member => member.role === 'device' && member.state === 'confirmed'
    && !member.unpair_reason && (to === undefined || member.member_id === to));
  if (phones.length > 1) throw new LocalStateError('ambiguous_target', 'select one confirmed phone');
  if (phones.length === 0) throw new LocalStateError('target_not_confirmed', 'select a confirmed phone');
  return phones[0];
}

export function actionsUnknown(phone) {
  return phone !== undefined && phone.actions === undefined;
}

function sourceChange(phone, { widget, names }) {
  if (!phone.actions?.includes('home')) {
    const options = { actionsUnknown: actionsUnknown(phone) };
    const error = new LocalStateError('action_unavailable', homeActionHint('home', 'action_off', options), { detail: 'action_off' });
    error.actionsUnknown = options.actionsUnknown;
    throw error;
  }
  const { field, read, write } = homeSourceKind(widget);
  const grants = [[write, phone.action_targets?.[write]], [read, phone.read_targets?.[read]]];
  const known = (action, grant, name) => grant.allowed.filter(allowed => allowed === name).length === 1
    || phone.target_ids?.[action]?.some(({ id }) => id === name);
  const match = grants.find(([action, grant]) => phone.actions.includes(action) && isActionTargetToken(grant?.set)
    && Array.isArray(grant.allowed) && names.every(name => known(action, grant, name)));
  if (!match) {
    const detail = widget === 'calendar' ? 'bad_calendar' : 'bad_list';
    throw new LocalStateError('invalid_input', homeActionHint('home', detail), { detail });
  }
  return { op: 'source', widget, [field]: names, target_set: match[1].set };
}

const requestCard = request => request.rawCard === undefined ? request.body.card : JSON.parse(request.rawCard);

export function currentResult(runtime, kind, id, to, card) {
  return retryHomeLock(() => {
    const state = readHomeState(runtime.home), phone = phoneFor(state, to);
    const result = commandResult(state.transport, phone, { type: kind, command_id: id, version: 1 }, createInbox(runtime.home));
    if (result) return present(kind, id, phone, result, card && largerTileLines(card, phone, result));
    const queued = cipherEntries(runtime.home, 'outbox').find(entry => entry.response_waits?.some(wait => wait.kind === 'command'
      && wait.action === kind && wait.command_id === id && wait.version === 1
      && wait.member_id === phone.member_id && wait.public_key === phone.public_key));
    if (!queued) {
      const key = responseWaitKey({ kind: 'command', command_id: id, version: 1, member_id: phone.member_id, public_key: phone.public_key });
      const deadline = state.transport.command_wait_deadlines?.[key];
      return present(kind, id, phone, { state: deadline?.action === kind ? 'sent' : 'unknown' });
    }
    const receipt = sendReceipt(queued);
    return present(kind, id, phone, {
      state: receipt.state === 'failed' ? 'refused' : receipt.state === 'sent' ? 'sent' : 'pending',
      receipt,
    });
  });
}

function present(kind, command_id, phone, result, larger = []) {
  const options = { actionsUnknown: actionsUnknown(phone) };
  const { outcome, receipt: sendReceipt, result: reply, layout_request, status_request, warnings: ackWarnings, ...view } = result;
  const { warnings: localWarnings = [], ...receipt } = sendReceipt ?? {};
  const warnings = [...localWarnings, ...(kind === 'card' ? cardDiagnosticLines({ clipped: view.clipped, warnings: ackWarnings }) : []), ...larger];
  const { home, ...replyFields } = reply ?? {};
  const detail = outcome?.detail ?? reply?.failed?.reason ?? receipt?.relay_code ?? receipt?.code;
  const not_before = receipt?.not_before;
  const invited = kind === 'home' && receipt?.invited === true ? true : undefined;
  const invite_after = kind === 'home' ? receipt?.invite_after : undefined;
  const reasons = reply?.failures?.map(failure => failure.reason) ?? [reply?.failed?.reason];
  const hints = [...new Set(reasons)].map(reason => homeActionHint(kind, reason === 'rate_limited' ? 'show_rate_limited' : reason, options)).filter(Boolean);
  const inviteHint = invited ? HOME_INVITED_HINT : invite_after ? homeInviteAfterHint(invite_after) : undefined;
  const hint = not_before ? undefined : inviteHint ?? (hints.join('\n') || homeActionHint(kind, detail, { ...options, layoutRequest: layout_request, statusRequest: status_request }));
  return { command_id, version: 1, ...view, ...(outcome && { outcome }), ...(sendReceipt && { receipt }),
    ...(warnings.length && { warnings }),
    ...(reply && { result: replyFields }), ...(home && { home }),
    ...(hint && { hint }),
    ...(not_before && { not_before }),
    ...(invited && { invited }), ...(invite_after && { invite_after }),
    ...(result.state === 'refused' && detail && { detail }),
  };
}

function validateTarget(flags) {
  if (flags.to !== undefined && (!isMemberId(flags.to) || !flags.to.startsWith('m_dev_'))) {
    throw new LocalStateError('invalid_input', 'invalid destination');
  }
}

export async function runHomeAction(runtime, kind, request, flags, options) {
  if (request.resultId !== undefined) {
    validateTarget(flags);
    if (!isHomeCommandId(request.resultId)) throw new LocalStateError('invalid_input', 'invalid command id');
    return currentResult(runtime, kind, request.resultId, flags.to);
  }
  const seconds = waitSeconds(flags);
  const initial = await sendHomeAction(runtime, kind, request, flags.to, options);
  return seconds ? waitHomeAction(runtime, kind, initial, options.now().getTime() + seconds * 1000, options, request) : initial;
}

export function waitSeconds(flags) {
  validateTarget(flags);
  const seconds = flags.wait === undefined ? 0 : /^\d+$/.test(flags.wait) ? Number(flags.wait) : NaN;
  if (flags.wait !== undefined && (!Number.isSafeInteger(seconds) || seconds < 1 || seconds > 86400)) {
    throw new LocalStateError('invalid_input', 'invalid wait in seconds');
  }
  return seconds;
}

export async function sendHomeAction(runtime, kind, request, to, { now }, dependsOn) {
  let { body } = request;
  if (request.source) {
    const phone = await retryHomeLock(() => phoneFor(readHomeState(runtime.home), to));
    body = { changes: [sourceChange(phone, request.source)],
      ...(request.if_revision !== undefined && { if_revision: request.if_revision }) };
    to = phone.member_id;
  }
  const notes = [];
  if (kind === 'home') {
    const phone = await retryHomeLock(() => phoneFor(readHomeState(runtime.home), to));
    if (lacksHomeStacks(body, phone.home_stacks)) {
      throw new LocalStateError('action_unavailable', homeActionHint('home', 'stacks_unsupported'), { detail: 'stacks_unsupported' });
    }
    const cards = withoutLargeCards(body.changes, phone);
    const widgets = withoutLargeWidgets(cards.changes, phone);
    if (cards.fallback) notes.push(LARGE_CARD_FALLBACK);
    if (widgets.fallback) notes.push(LARGE_WIDGET_FALLBACK);
    body = { ...body, changes: widgets.changes, ...(phone.home_stacks && { accepts: ['stacks'] }) };
  }
  if (kind === 'card') {
    const card = requestCard(request);
    const pages = cardPageCount(card);
    const warning = pages ? cardPagesWarning(pages, await retryHomeLock(() => phoneFor(readHomeState(runtime.home), to))) : undefined;
    if (warning) notes.push(warning);
  }
  const noted = result => notes.length ? { ...result, warnings: [...(result.warnings ?? []), ...notes] } : result;
  if (hasNonFiniteNumber(body)) throw new LocalStateError('schema_invalid', 'local schema validation failed');
  const id = request.commandId ?? uuidv7({ now: () => now().getTime() });
  const command = { command_id: id, version: 1, op: 'action', type: kind, ...body };
  const innerText = request.rawCard === undefined ? undefined
    : `{"v":1,"type":"commands","commands":[${JSON.stringify(command).slice(0, -1)},"card":${request.rawCard}}]}`;
  const receipt = await runtime.send({ type: 'commands', inner: { v: 1, type: 'commands', commands: [command] },
    innerText, to, validate: true, ...(dependsOn && { dependsOn }) });
  const phone = await retryHomeLock(() => readHomeState(runtime.home).members[receipt.to[0]]).catch(() => undefined);
  const statusRequest = kind === 'home' && body.changes?.length === 1 && body.changes[0]?.op === 'status';
  if (receipt.state === 'failed') return noted(present(kind, id, phone, { state: 'refused', receipt, status_request: statusRequest }));
  return noted(present(kind, id, phone, { state: receipt.state, receipt }));
}

export async function waitHomeAction(runtime, kind, initial, deadline, { now, sleep, signal }, request) {
  if (initial.state === 'refused' || initial.receipt.local_code) return initial;
  const { receipt, command_id: id, warnings: sent = [] } = initial;
  const withSent = result => sent.length ? { ...result, warnings: [...sent, ...(result.warnings ?? []).filter(line => !sent.includes(line))] } : result;
  const card = kind === 'card' && request ? requestCard(request) : undefined;
  let latest = initial;
  const checkResult = async () => {
    signal?.throwIfAborted();
    const result = await currentResult(runtime, kind, id, receipt.to[0], card);
    if (result.state === 'unknown') return false;
    if (result.receipt && result.receipt.msg_id === receipt.msg_id && receipt.confirm_number !== undefined) {
      result.receipt.confirm_number = receipt.confirm_number;
    }
    latest = withSent(result);
    return !['sent', 'pending', 'result_pending'].includes(result.state)
      && !(!result.result && (result.outcome?.detail === 'conflict' || kind === 'home' && result.outcome?.detail === 'refused'));
  };
  try {
    while (now().getTime() < deadline) {
      if (await checkResult()) return latest;
      if (now().getTime() >= deadline) break;
      if (!receiverLockHeld(runtime.home)) {
        try { await runtime.poller.once({ signal, deadline, operator: false, yieldToReceiver: true }); }
        catch (error) {
          signal?.throwIfAborted();
          if (error.name !== 'AbortError' && !(error.status >= 500) && !['home_locked', 'network_error', 'timeout', 'rate_limited'].includes(error.code)) throw error;
        }
        if (await checkResult()) return latest;
      }
      const left = deadline - now().getTime();
      if (left > 0) await abortableSleep(Math.min(2000, left), sleep, signal);
    }
    await checkResult();
  } catch (error) {
    signal?.throwIfAborted();
    if (error.name === 'AbortError') throw error;
    return { ...latest, ...waitFault(error) };
  }
  return latest;
}

export function homeActionOutput(result) {
  if (result.state === 'result_pending') return `succeeded, result pending ${result.command_id}\n`;
  const { state, command_id, detail, outcome, result: reply, home, clipped, partial, slow_down, hint, receipt, local_code, not_before, invited, invite_after, warnings } = result;
  const diagnostics = { ...(clipped && { clipped }), ...(partial && { partial }), ...(slow_down && { slow_down }) };
  const fields = { ...(outcome && { outcome }), ...(reply && { result: reply }), ...(home && { home }), ...diagnostics, ...(local_code && { local_code }), ...(hint && { hint }),
    ...(state === 'pending' && { receipt }), ...(not_before && { not_before }), ...(invited && { invited }), ...(invite_after && { invite_after }) };
  const display = (key, value) => (key === 'path' || key === 'reason') && typeof value === 'string' ? printable(value) : value;
  return `${state}${state === 'refused' && detail ? ` ${detail}` : ''} ${command_id}${Object.keys(fields).length ? ' ' + JSON.stringify(fields, display) : ''}\n`
    + (warnings ?? []).map(line => `warning: ${printable(line)}\n`).join('');
}
