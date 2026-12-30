import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { runCli } from './helpers.js';
import { setup, identity, keys, delivery } from './thin-transport.js';
import { saveSecrets } from '../../src/secrets.js';
import { POLL_INTERVAL_MIN_S, saveConfig } from '../../src/config.js';
import { RESPONSE_WAIT_MS } from '../../src/response-waits.js';
import { FAST_POLL_S } from '../../src/thin-poller.js';
import { formatTimestamp } from '../../src/encoding.js';

export function commandReceiveHome(t, { enforceFloor = false, legacyRelay = false } = {}) {
  const { home, transport } = setup(t);
  saveSecrets(home, { private_key: keys.agent.sk, public_key: keys.agent.pk,
    token: `sk_${identity.hub_id}_${'T'.repeat(40)}`, webhook_secret: `whsec_${'W'.repeat(43)}` });
  saveConfig(home, { relay_url: 'https://relay.example', name: 'Test', fast_path: 'off', heartbeat: 'off' });
  let at = Date.parse('2026-11-05T12:00:00Z'), messages = [], retryAfter, polledAt = -Infinity, lastSendToPhoneAt = -Infinity, ackedSeq = 0, seq = 1;
  const queries = [], posts = [];
  const run = (args, opts) => runCli(['--home', home, ...args], { now: () => new Date(at),
    fetch: async (rawUrl, { method, body }) => {
      const url = new URL(rawUrl);
      if (url.pathname === '/v1/acks') {
        ackedSeq = Math.max(ackedSeq, JSON.parse(body).up_to_seq);
        return Response.json({ acked: 1 });
      }
      if (url.pathname !== '/v1/messages') return Response.json({ state: 'active' });
      if (method === 'POST') {
        const envelope = JSON.parse(body);
        posts.push(envelope);
        if (envelope.kind === 'data' || (!legacyRelay && (envelope.access === 'request' || envelope.diagnostics === 'request'))) lastSendToPhoneAt = at;
        return Response.json({ seq: ++seq }, { status: 201 });
      }
      const commandAck = url.searchParams.get('command_ack');
      queries.push(commandAck);
      const floorDue = polledAt + POLL_INTERVAL_MIN_S * 1000;
      if (enforceFloor && at < floorDue) {
        const ackWindow = commandAck === '1' && Number(url.searchParams.get('after') ?? ackedSeq) === ackedSeq;
        const expiresAt = lastSendToPhoneAt + RESPONSE_WAIT_MS;
        const ackDue = polledAt + FAST_POLL_S * 1000;
        if (!(ackWindow && at < expiresAt && (polledAt < lastSendToPhoneAt || ackDue <= at))) {
          const due = ackWindow && at < ackDue && ackDue < expiresAt ? Math.min(floorDue, ackDue) : floorDue;
          retryAfter = { seconds: Math.ceil((due - at) / 1000), reason: 'agent_poll_floor' };
        }
      }
      if (retryAfter !== undefined) {
        const { seconds, reason } = retryAfter;
        retryAfter = undefined;
        return Response.json({ error: 'rate_limited', details: { retry_after_s: seconds, reason } },
          { status: 429, headers: { 'Retry-After': String(seconds) } });
      }
      polledAt = at;
      return Response.json({ messages, next_after: messages.at(-1)?.seq ?? 0, has_more: false });
    }, ...opts,
  });
  const receive = async () => {
    const result = await run(['receive', '--once']);
    assert.equal(result.code, 0);
    return result.stderr.trim().split('\n').map(line => JSON.parse(line)).find(line => line.event === 'receive_cycle');
  };
  const send = async () => {
    const date = new Date(at).toISOString().replace('.000Z', 'Z');
    const result = await run(['send', '--type', 'commands', '--json', '-'], { stdin: Readable.from([JSON.stringify({
      v: 1, type: 'commands', commands: [{ command_id: 'write-1', version: 1, op: 'write', type: 'dietary_water',
        value: 0.25, unit: 'L', start: date, end: date }],
    })]) });
    assert.equal(result.code, 0);
    assert.equal(JSON.parse(result.stdout).state, 'sent');
  };
  const sendInner = async inner => {
    const result = await run(['send', '--type', inner.type, '--json', '-'], { stdin: Readable.from([JSON.stringify({ v: 1, ...inner })]) });
    assert.equal(result.code, 0);
    assert.equal(JSON.parse(result.stdout).state, 'sent');
  };
  const sendControl = (kind, ref = 'a') => sendInner({ type: `${kind}_request`, request_ref: ref.repeat(32),
    created_at: formatTimestamp(at), expires_at: formatTimestamp(at + 86400000),
    ...(kind === 'access' && { read: ['steps'], write: [] }) });
  const offer = async (seq, inner) => { messages = [await delivery(transport, seq, inner)]; };
  return { home, run, receive, send, sendInner, sendControl, queries, posts, offer, transport, advance: ms => { at += ms; },
    relayPolledAt: () => (polledAt = at),
    limitNextPoll: (seconds, reason) => { retryAfter = { seconds, reason }; },
    deliver: (seq, acks) => offer(seq, { v: 1, type: 'sync', samples: [], acks, more: false }),
    deliverInner: (seq, inner) => offer(seq, inner),
  };
}
