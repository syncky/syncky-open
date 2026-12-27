import { LocalStateError } from './config.js';
import { homeActionOutput, phoneFor, sendHomeAction, waitHomeAction, waitSeconds } from './home-action-results.js';
import { isCardId, isHomeWidget, validHomeResult } from './home-cards.js';
import { readHomeState } from './home-state.js';
import { committedInboxRecord, iterateInbox } from './inbox.js';
import { retryHomeLock } from './thin-lock.js';

function placementOptions(request, { place, size, 'save-layout': layout }) {
  const card = request.rawCard === undefined ? request.body.card : JSON.parse(request.rawCard);
  const invalid = () => new LocalStateError('invalid_input', 'invalid card placement');
  if (!isCardId(card?.id) || (layout !== undefined && !isCardId(layout))
      || (size !== undefined && !['compact', 'expanded', 'large'].includes(size))) throw invalid();
  const widget = `card:${card.id}`;
  if (place === 'first' || place === 'last') return { widget, size, layout, anchor: { [place]: true } };
  const match = /^(after|before):([\s\S]+)$/.exec(place);
  if (!match || !isHomeWidget(match[2]) || match[2] === widget) throw invalid();
  return { widget, size, layout, anchor: { [match[1]]: match[2] } };
}

function destination(home, to) {
  const state = readHomeState(home), phone = phoneFor(state, to);
  let latest;
  for (const { record } of iterateInbox(home, { snapshot: true })) {
    if (record.from === phone.member_id && record.kind === 'data' && record.type === 'home_result'
        && record.public_key === phone.public_key && committedInboxRecord(record, state)
        && (!latest || record.seq > latest.seq) && record.inner?.home && validHomeResult(record.inner)) latest = record;
  }
  return { to: phone.member_id, snapshot: latest?.inner.home };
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
  const seconds = waitSeconds(flags), placement = placementOptions(request, flags);
  const { to, snapshot } = await retryHomeLock(() => destination(runtime.home, flags.to));
  const original = placementRequest(placement, snapshot);
  const send = (homeRequest, dependency) => sendHomeAction(runtime, 'home', homeRequest, to, options, dependency);
  const card = await sendHomeAction(runtime, 'card', request, to, options);
  if (card.state === 'refused') return { ...card, placement: { state: 'not_sent' } };
  const initial = await send(original, card.receipt.state === 'pending' ? card.receipt.msg_id : undefined);
  if (!seconds) return { ...card, placement: initial };

  const deadline = options.now().getTime() + seconds * 1000;
  const wait = result => waitHomeAction(runtime, 'home', result, deadline, options);
  const inTime = () => options.now().getTime() < deadline;
  const first = await wait(initial);
  const reason = retryableFailure(first, original, placement.widget);
  const waitCard = () => waitHomeAction(runtime, 'card', card, deadline, options);
  const finish = async (placement, cardResult) => ({ ...(cardResult ?? await waitCard()), placement });
  if (!reason || !inTime()) return finish(first);
  if (reason === 'unknown_widget') {
    const cardResult = await waitCard();
    if (cardResult.outcome?.status !== 'applied' || !inTime()) return finish(first, cardResult);
    return finish(await wait(await send(original)), cardResult);
  }

  let fresh = first.home;
  if (revisionReason(reason) && !fresh) {
    const status = await wait(await send({ body: { changes: [{ op: 'status' }] } }));
    if (!status.home || !['applied', 'allowed'].includes(status.state) || !inTime()) return finish(first);
    fresh = status.home;
  }
  const retry = placementRequest(placement, fresh, reason);
  return finish(await wait(await send(retry)));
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
  const home = placement.state === 'not_sent' ? 'not sent\n' : homeActionOutput(placement);
  return `card ${homeActionOutput(card)}Home ${home}${summary(card, placement)}\n`;
}
