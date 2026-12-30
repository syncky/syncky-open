import assert from 'node:assert/strict';
import { truncateSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { MAX_BLOB_CLEAR_BYTES, openBlob, putBlob, sealBlob } from '../../src/blob.js';
import { main } from '../../src/cli.js';
import { createRelayClient } from '../../src/relay-client.js';
import { setup } from '../support/thin-transport.js';

const clear = Buffer.from('a short clip');

test('an uploaded blob opens with the key of its card object and the relay gets no clear bytes', async () => {
  let sent;
  const fetch = async (url, init) => {
    sent = { url: String(url), method: init.method, headers: new Headers(init.headers), body: Buffer.from(init.body) };
    return Response.json({ id: 'blob1', size: sent.body.length, expires_at: 1 }, { status: 201 });
  };
  const client = createRelayClient({ baseUrl: 'https://relay.example', token: 'test', fetch });
  const blob = await putBlob(client, clear, { ttlS: 3600 });
  assert.deepEqual([sent.method, sent.url], ['POST', 'https://relay.example/v1/blobs?ttl_s=3600']);
  assert.equal(sent.headers.get('content-type'), 'application/octet-stream');
  assert.equal(sent.body.includes(clear), false);
  assert.deepEqual([blob.id, blob.size], ['blob1', sent.body.length]);
  assert.deepEqual(openBlob(sent.body, blob.key), clear);
});

test('a changed byte or another key does not open', () => {
  const { ciphertext, key } = sealBlob(clear);
  for (const index of [0, 12, ciphertext.length - 1]) {
    const changed = Buffer.from(ciphertext);
    changed[index] ^= 1;
    assert.throws(() => openBlob(changed, key));
  }
  assert.throws(() => openBlob(ciphertext, sealBlob(clear).key));
});

test('blob put refuses a file over the relay limit before it sends anything', async t => {
  const { home } = setup(t), path = join(home, 'large.mp4');
  writeFileSync(path, '');
  truncateSync(path, MAX_BLOB_CLEAR_BYTES + 1);
  let requests = 0, out = '', err = '';
  const code = await main(['blob', 'put', path, '--home', home], {
    env: {}, stdout: { write: text => { out += text; } }, stderr: { write: text => { err += text; } },
    fetch: async () => { requests += 1; throw new Error('no network'); },
  });
  assert.deepEqual([code, requests, out, JSON.parse(err).error], [4, 0, '', 'invalid_input']);
});

test('a malformed relay blob id cannot be returned for a card attachment', async () => {
  const client = createRelayClient({ baseUrl: 'https://relay.example', token: 'test',
    fetch: async () => Response.json({ id: 'blob\ninvalid' }, { status: 201 }) });
  await assert.rejects(putBlob(client, clear), { code: 'invalid_response' });
});
