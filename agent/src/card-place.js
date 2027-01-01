import { LocalStateError, errorDetail } from './config.js';
import { errorHint, homeActionHint, safeErrorCode } from './error-guidance.js';
import { currentResult, homeActionOutput, phoneFor, actionsUnknown, runHomeAction, sendHomeAction, waitHomeAction, waitSeconds } from './home-action-results.js';
import { isCardId, isHomeWidget, validHomeResult } from './home-cards.js';
import { readHomeState } from './home-state.js';
import { committedInboxRecord, iterateInbox } from './inbox.js';
import { retryHomeLock } from './thin-lock.js';

function placementOptions(card, { place, size, 'save-layout': layout }) {
  const invalid = () => new LocalStateError('invalid_input', 'invalid card placement');
  if (!isCardId(card?.id) || (layout !== undefined && !isCardId(layout))
      || (size !== undefined && !['compact', 'expanded', 'large'].includes(size))) throw invalid();
  const widget = `card:${card.id}`;
  if (place === 'first' || place === 'last') return { widget, size, layout, anchor: { [place]: true } };
  const match = /^(after|before):([\s\S]+)$/.exec(place);
  if (!match || !isHomeWidget(match[2]) || match[2] === widget) throw invalid();
  return { widget, size, layout, anchor: { [match[1]]: match[2] } };
}

function lastSnapshot(home, to) {
  const state = readHomeState(home), phone = phoneFor(state, to);
  let latest;
  for (const { record } of iterateInbox(home, { snapshot: true })) {
    if (record.from === phone.member_id && record.kind === 'data' && record.type === 'home_result'
        && record.public_key === phone.public_key && committedInboxRecord(record, state)
        && record.inner?.home && validHomeResult(record.inner)) latest = record;
  }
  return { to: phone.member_id, actionsUnknown: actionsUnknown(phone), snapshot: latest?.inner.home, removed: phone.removed_cards ?? [] };
}

async function destination(runtime, to, id) {
  const { removed, ...found } = await retryHomeLock(() => lastSnapshot(runtime.home, to));
  const removal = removed.find(row => row.id === id);
  if (!found.snapshot || !removal) return found;
  const refused = async id => (await currentResult(runtime, 'card', id, found.to)).state === 'refused';
  const allRefused = async ids => {
    for (const id of ids) if (!await refused(id)) return false;
    return true;
  };
  if (await allRefused(removal.removals) || !await allRefused(removal.sent_again)) return found;
  return { ...found, snapshot: { ...found.snapshot, tiles: found.snapshot.tiles.filter(tile => tile.widget !== `card:${id}`) } };
}

const revisionReason = reason => reason === 'revision_required' || reason === 'home_changed';

function placementRequest({ widget, anchor, size, layout }, snapshot, reason) {
  const move = reason === 'already_on_home' || (reason !== 'not_on_home' && snapshot?.tiles.some(tile => tile.widget === widget));
  const changes = move ? [{ op: 'move', widget, ...anchor }] : [{ op: 'add', widget, ...anchor, ...(size && { size }) }];
  if (move && size) changes.push({ op: 'resize', widget, size });
  const saved = snapshot?.layouts.find(row => row.layout === layout);
  if (layout) changes.push({ op: 'layout_save', layout, name: saved?.name ?? layout });
  const needsRevision = saved || (layout && snapshot?.truncated) || revisionReason(reason);
  return { body: { changes, ...(needsRevision && { if_revision: snapshot.revision }) } };
}

export async function runCardPlace(runtime, request, flags, options) {
  if (flags.place === undefined) return runHomeAction(runtime, 'card', request, flags, options);
  if (flags['no-place'] === true) throw new LocalStateError('invalid_input', 'choose either --place or --no-place');
  const placement = placementOptions(request.rawCard === undefined ? request.body.card : JSON.parse(request.rawCard), flags);
  const seconds = waitSeconds(flags);
  const { to, snapshot, actionsUnknown } = await destination(runtime, flags.to, placement.widget.slice('card:'.length));
  const card = await sendHomeAction(runtime, 'card', request, to, options);
  if (card.state === 'refused') return { ...card, placement: { state: 'not_sent' } };

  const original = placementRequest(placement, snapshot);
  const send = async (homeRequest, dependency) => {
    try { return await sendHomeAction(runtime, 'home', homeRequest, to, options, dependency); }
    catch (error) {
      if (error.name === 'AbortError') throw error;
      const local_code = safeErrorCode(error), details = errorDetail(error);
      return { state: details.detail === 'save_unknown' ? 'unknown' : 'not_sent', local_code, ...details, hint: homeActionHint('home', details.detail ?? local_code, { ...details, actionsUnknown }) ?? errorHint(local_code, details.detail, details) };
    }
  };
  const initial = await send(original, card.receipt.state === 'pending' ? card.receipt.msg_id : undefined);
  if (!seconds || !initial.receipt) return { ...card, placement: initial };

  const deadline = options.now().getTime() + seconds * 1000;
  const wait = result => result.receipt ? waitHomeAction(runtime, 'home', result, deadline, options) : result;
  const inTime = () => options.now().getTime() < deadline;
  const first = await wait(initial);
  const reason = retryableFailure(first, original, placement.widget);
  const again = async request => {
    const next = await send(request);
    return next.receipt ? wait(next) : { ...first, corrected: next.state, local_code: next.local_code, hint: next.hint };
  };
  const waitCard = () => waitHomeAction(runtime, 'card', card, deadline, options, request);
  const finish = async (placement, cardResult) => ({ ...(cardResult ?? await waitCard()), placement });
  if (!reason || !inTime()) return finish(first);
  if (reason === 'unknown_widget') {
    const cardResult = await waitCard();
    if (cardResult.outcome?.status !== 'applied' || !inTime()) return finish(first, cardResult);
    return finish(await again(original), cardResult);
  }

  let fresh = first.home;
  if (revisionReason(reason) && !fresh) {
    const status = await wait(await send({ body: { changes: [{ op: 'status' }] } }));
    if (!status.home || !['applied', 'allowed'].includes(status.state) || !inTime()) return finish(first);
    fresh = status.home;
  }
  const retry = placementRequest(placement, fresh, reason);
  return finish(await again(retry));
}

function retryableFailure(first, original, widget) {
  const { failed, failures } = first.result ?? {};
  if (!failed || first.was_awaiting_user || !['refused', 'conflict'].includes(first.state)) return;
  if (revisionReason(failed.reason)) return failed.reason;
  if (!['unknown_widget', 'already_on_home', 'not_on_home'].includes(failed.reason)) return;
  if ((failures ?? [failed]).every(row => row.reason === failed.reason
      && original.body.changes[row.index - 1]?.widget === widget)) return failed.reason;
}

function summary(card, home) {
  if (home.local_code && ['not_sent', 'unknown'].includes(home.state)) return `card ${card.state === 'pending' ? 'queued' : card.state}, Home request ${home.state === 'unknown' ? 'may be queued' : 'not sent'} (${home.detail ?? home.local_code}) ${home.hint.replaceAll('\n', ' ')}`;
  if (card.state === 'refused') return home.state === 'not_sent' || home.receipt?.attempts === 0
    ? 'card refused, Home not sent' : 'card refused';
  if (['applied', 'allowed'].includes(home.state)) return 'placed';
  if (home.state === 'waiting' || card.state === 'waiting') return 'waiting for the owner on the phone';
  if (home.state === 'pending' || card.state === 'pending') return 'queued for delivery';
  if (['sent', 'result_pending'].includes(home.state)) return 'sent, no answer from the phone yet';
  const reason = home.result?.failed?.reason ?? home.detail ?? home.state;
  const prefix = card.outcome?.status === 'applied' ? 'card stored, not placed by this command' : 'card sent, Home refused';
  return `${prefix} (${reason})${home.hint ? ' ' + home.hint.replaceAll('\n', ' ') : ''}`;
}

export function cardPlaceOutput({ placement, ...card }) {
  if (!placement) return homeActionOutput(card);
  const home = placement.state === 'not_sent' ? 'not sent\n' : placement.receipt || placement.command_id ? homeActionOutput(placement) : 'state unknown\n';
  return `card ${homeActionOutput(card)}Home ${home}${summary(card, placement)}\n`;
}
