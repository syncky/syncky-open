import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cardCommand } from '../../src/card-command.js';
import { cardEvents, sendCardSignal } from '../../src/card-events.js';
import { parseArgs } from '../../src/cli.js';
import { createCipherFiles, updateHomeState } from '../../src/home-state.js';
import { createInbox } from '../../src/inbox.js';
import { CARD_TILE_MAP_PLACES, CARD_TRIMS, CARD_WITHOUT_QUICK_CONNECTION, MAX_CARD_BYTES } from '../../src/home-limits.generated.js';
import { loadSchemas } from '../../src/protocol-files.js';
import { createGenericSender } from '../../src/send.js';
import { createThinInbound } from '../../src/thin-inbound.js';
import { createThinTransport } from '../../src/thin-transport.js';
import { delivery, now, self, setup, tablePath } from '../support/thin-transport.js';

const sentAt = Math.floor(now().getTime() / 1000);
const press = (event_id, fields) => ({ v: 1, type: 'card_event', event_id, card: 'home', revision: 3, block: 'evening', kind: 'press',
  sent_at: sentAt, expires_at: sentAt + 30, ...fields });

function fixture(t, clock = now) {
  const { home, transport } = setup(t);
  const inbound = createThinInbound({ home, transport, self, now: clock });
  let seq = 1;
  const arrive = async inner => inbound.receive(await delivery(transport, ++seq, inner));
  const sender = createGenericSender({ home, transport, self, now, schemas: loadSchemas() });
  const runtime = { home, send: ({ inner, ...options }) => sender({ ...options, innerText: JSON.stringify(inner) }), poller: { async once() {} } };
  return { home, arrive, runtime };
}

test('an event is printed once, with a card filter that leaves the other cards unread', async t => {
  const { arrive, runtime } = fixture(t);
  await arrive(press('e-1'));
  await arrive(press('e-2', { card: 'door', kind: 'toggle', value: true, block: 'lock' }));
  const door = await cardEvents(runtime, { card: 'door' }, { now });
  assert.deepEqual(door.map(event => [event.event_id, event.block, event.value]), [['e-2', 'lock', true]]);
  assert.deepEqual((await cardEvents(runtime, {}, { now })).map(event => event.event_id), ['e-1']);
  assert.deepEqual(await cardEvents(runtime, {}, { now }), []);
});

test('a press that the phone sends again under the same id ten minutes later is handed out once', async t => {
  const { arrive, runtime } = fixture(t);
  await arrive(press('e-1'));
  assert.equal((await cardEvents(runtime, {}, { now })).length, 1);
  const later = () => new Date((sentAt + 599) * 1000), restarted = { ...runtime };
  await arrive(press('e-1', { sent_at: sentAt + 599, expires_at: sentAt + 629 }));
  await arrive(press('e-2', { sent_at: sentAt + 599, expires_at: sentAt + 629 }));
  assert.deepEqual((await cardEvents(restarted, {}, { now: later })).map(event => event.event_id), ['e-2']);
});

test('waiting returns as soon as an event arrives', async t => {
  const { arrive, runtime } = fixture(t);
  let polls = 0;
  runtime.poller.once = async () => { if (++polls === 2) await arrive(press('e-1')); };
  const events = await cardEvents(runtime, { wait: '60' }, { now, sleep: async () => {} });
  assert.deepEqual(events.map(event => event.event_id), ['e-1']);
  assert.equal(polls, 2);
});

test('an event that arrives late is recorded as dropped and never handed out', async t => {
  const { home, arrive, runtime } = fixture(t, () => new Date((sentAt + 30) * 1000));
  await arrive(press('e-1'));
  const [record] = createInbox(home).read({ type: 'card_event' });
  assert.equal(record.dropped, 'expired');
  assert.equal(record.inner.event_id, 'e-1');
  assert.deepEqual(await cardEvents(runtime, {}, { now }), []);
});

test('an event that expires while it is unread is not handed out', async t => {
  const { arrive, runtime } = fixture(t);
  await arrive(press('e-1'));
  assert.deepEqual(await cardEvents(runtime, {}, { now: () => new Date((sentAt + 30) * 1000) }), []);
});

test('an event that expires during the inbox scan is not handed out', async t => {
  const { arrive, runtime } = fixture(t);
  await arrive(press('e-1'));
  let elapsed = -16;
  const slow = () => new Date((sentAt + (elapsed += 16)) * 1000);
  assert.deepEqual(await cardEvents(runtime, {}, { now: slow }), []);
});

test('the envelope check refuses malformed events', async t => {
  const { arrive } = fixture(t);
  for (const fields of [{ kind: 'toggle' }, { value: true }, { data: {} }, { expires_at: sentAt + 901 }, { kind: 'live_ice' }]) {
    await assert.rejects(arrive(press('e-1', fields)), { code: 'inner_invalid' }, JSON.stringify(Object.keys(fields)));
  }
});

test('a signal is queued under the card permission', async t => {
  const { home, runtime } = fixture(t);
  const { flags, positionals } = parseArgs(['card', 'signal', '--json', '-']);
  const text = JSON.stringify({ card: 'home', block: 'evening', kind: 'event_result', data: { event_id: 'e-1', ok: true, text: 'Done' } });
  const { signal } = await cardCommand(positionals, flags, async () => text);
  const receipt = await sendCardSignal(runtime, signal, flags, { now });
  const [entry] = createCipherFiles(home, 'outbox').list();
  assert.equal(JSON.parse(entry.body).feature, 'card');
  assert.equal(entry.response_waits[0].command_id, receipt.command_id);
});

test('a raw signal must have the size, depth and command shape the phone accepts', async t => {
  const { home } = fixture(t);
  const send = createGenericSender({ home, transport: createThinTransport({ tablePath }), self, now, schemas: loadSchemas() });
  const nested = depth => depth ? { a: nested(depth - 1) } : {};
  const text = (data, fields) => JSON.stringify({ v: 1, type: 'commands', commands: [{ command_id: 'c-1', version: 1, op: 'action', type: 'card_signal',
    signal: { card: 'home', block: 'cam', kind: 'live_ice', session: 's-1', data }, ...fields }] });
  for (const [innerText, detail] of [
    [text({}) + ' '.repeat(16384), 'too_large'],
    [text(nested(30)), 'signal_invalid'],
    [text({}, { op: undefined }), 'signal_invalid'],
    [text({}, { op: 'write' }), 'signal_invalid'],
  ]) await assert.rejects(send({ type: 'commands', innerText }), { code: 'schema_invalid', detail });
  assert.equal((await send({ type: 'commands', innerText: text(nested(29)) })).state, 'pending');
});

test('a signal the phone would refuse is not queued', async t => {
  const { home, runtime } = fixture(t);
  const live = { card: 'home', block: 'cam', kind: 'live_ice', session: 's-1' };
  for (const [signal, detail] of [
    [{ ...live, session: undefined }, 'signal_invalid'],
    [{ ...live, data: { c: 'x'.repeat(12000) } }, 'too_large'],
    [{ card: 'home', block: 'cam', kind: 'event_result', data: { event_id: 'e-1' } }, 'signal_invalid'],
    [{ card: 'home', block: 'cam', kind: 'event_result', data: { event_id: 'e-1', ok: true, text: 'x'.repeat(81) } }, 'signal_invalid'],
  ]) await assert.rejects(sendCardSignal(runtime, JSON.parse(JSON.stringify(signal)), {}, { now }), { code: 'schema_invalid', detail });
  assert.equal(createCipherFiles(home, 'outbox').list().length, 0);
});

test('a live card or signal that the phone would refuse stops before anything is queued, a plain card does not', async t => {
  const { home, runtime } = fixture(t);
  const report = (card_live, card_limits) => updateHomeState(home, state => {
    const phone = Object.values(state.members).find(member => member.role === 'device');
    Object.assign(phone, { actions: ['card'], actions_seq: 1, card_live });
    if (!card_live) delete phone.card_live;
    if (card_limits) phone.card_limits = card_limits;
    else delete phone.card_limits;
  });
  const signal = { card: 'home', block: 'cam', kind: 'live_ice', session: 's-1', data: {} };
  const image = { t: 'image', mime: 'image/jpeg', w: 1, h: 1, alt: 'Door', blob: { id: 'b1', key: 'A'.repeat(43), size: 100 } };
  const send = compact => runtime.send({ type: 'commands', validate: true, inner: { v: 1, type: 'commands', commands: [{ command_id: 'c-1', version: 1, op: 'action', type: 'card',
    card: { schema: 1, id: 'home', revision: 1, generated_at: '2026-12-23T08:00:00Z', title: 'Home', summary: 'Door', compact } }] } });
  const button = [{ t: 'row', items: [{ t: 'button', id: 'open', label: 'Open' }, { t: 'button', id: 'close', label: 'Close' }] }];
  report();
  await assert.rejects(send(button), { code: 'action_unavailable', detail: 'live_cards_unsupported' });
  report({ state: 'quick_connection_off' });
  await assert.rejects(send(button), { code: 'quick_connection_required' });
  await assert.rejects(send([{ t: 'pages', pages: [{ blocks: [{ t: 'text', text: 'Closed' }] }, { blocks: button }] }]), { code: 'quick_connection_required' });
  await assert.rejects(sendCardSignal(runtime, signal, {}, { now }), { code: 'quick_connection_required' });
  assert.equal((await send([{ t: 'text', text: 'Closed' }])).state, 'pending');
  const limits = { card_bytes: MAX_CARD_BYTES, map_places: CARD_TILE_MAP_PLACES, trims: CARD_TRIMS,
    without_quick_connection: CARD_WITHOUT_QUICK_CONNECTION };
  report({ state: 'quick_connection_off' }, limits);
  const hls = { t: 'video', id: 'cam', source: { kind: 'hls', url: 'https://camera.example/index.m3u8' } };
  const webrtc = { ...hls, source: { kind: 'webrtc' } };
  const { blob, ...inlineImage } = image;
  const clip = { ...hls, source: { kind: 'clip', blob, mime: 'video/mp4', duration_s: 5 } };
  inlineImage.mime = 'image/png';
  inlineImage.data = 'iVBORw0KGgoAAAAAAAAAAA==';
  const timer = { t: 'timer', end: '2026-12-24T08:00:00Z' };
  const frames = { t: 'frames', frames: [{ at: timer.end, blocks: [timer] }] };
  for (const block of [hls, inlineImage, timer, frames]) {
    const allowed = await send([block]);
    assert.equal(allowed.state, 'pending');
    assert.equal(allowed.warnings, undefined);
  }
  const toggle = { t: 'toggle', id: 'lamp', label: 'Light', on: true };
  const mixed = [{ t: 'pages', pages: [{ blocks: [toggle] }, { blocks: button }] }];
  const receipt = await send(mixed);
  assert.equal(receipt.state, 'pending');
  assert.equal(receipt.warnings.length, 1);
  for (const blocked of [webrtc, image, clip]) await assert.rejects(send([blocked]), { code: 'quick_connection_required' });
  await assert.rejects(sendCardSignal(runtime, signal, {}, { now }), { code: 'quick_connection_required' });
  const answer = { card: 'home', block: 'open', kind: 'event_result', data: { event_id: 'e-1', ok: true } };
  await assert.rejects(sendCardSignal(runtime, answer, {}, { now }), { code: 'quick_connection_required' });
  report({ state: 'quick_connection_off' }, { ...limits, without_quick_connection: ['button'] });
  await assert.rejects(send(mixed), { code: 'quick_connection_required' });
  report({ state: 'quick_connection_off' });
  await assert.rejects(send([hls]), { code: 'quick_connection_required' });
  report({ state: 'on', images: ['data'], video: ['hls'] });
  await assert.rejects(send([image]), { code: 'action_unavailable', detail: 'stored_media_off' });
  await assert.rejects(send([{ t: 'video', id: 'cam', source: { kind: 'webrtc' } }]), { code: 'action_unavailable', detail: 'live_video_off' });
  await assert.rejects(sendCardSignal(runtime, signal, {}, { now }), { code: 'action_unavailable', detail: 'live_video_off' });
  assert.equal((await sendCardSignal(runtime, answer, {}, { now })).state, 'pending');
  assert.equal((await send(button)).state, 'pending');
});
