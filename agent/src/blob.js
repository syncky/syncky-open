import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { LocalStateError } from './config.js';
import { b64uDecode, b64uEncode } from './encoding.js';

const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const ASSOCIATED_DATA = Buffer.from('syncky.blob.v1', 'ascii');
const MAX_BLOB_BYTES = 8_388_608;
export const MAX_BLOB_CLEAR_BYTES = MAX_BLOB_BYTES - NONCE_BYTES - TAG_BYTES;

export function checkBlobSize(size) {
  if (size < 1 || size > MAX_BLOB_CLEAR_BYTES) {
    throw new LocalStateError('invalid_input', `a blob must have 1 to ${MAX_BLOB_CLEAR_BYTES} bytes`);
  }
}

export function sealBlob(bytes) {
  const key = randomBytes(32), nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: TAG_BYTES }).setAAD(ASSOCIATED_DATA);
  return { ciphertext: Buffer.concat([nonce, cipher.update(bytes), cipher.final(), cipher.getAuthTag()]), key };
}

export function openBlob(ciphertext, key) {
  const nonce = ciphertext.subarray(0, NONCE_BYTES), tag = ciphertext.subarray(-TAG_BYTES);
  const decipher = createDecipheriv('aes-256-gcm', typeof key === 'string' ? b64uDecode(key, { length: 32 }) : key, nonce, { authTagLength: TAG_BYTES })
    .setAAD(ASSOCIATED_DATA).setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext.subarray(NONCE_BYTES, -TAG_BYTES)), decipher.final()]);
}

export async function putBlob(client, bytes, { ttlS } = {}) {
  checkBlobSize(bytes.length);
  const { ciphertext, key } = sealBlob(bytes);
  const { id } = await client.postBlob(ciphertext, { ttlS }) ?? {};
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(id)) throw new LocalStateError('invalid_response', 'malformed blob receipt');
  return { id, key: b64uEncode(key), size: ciphertext.length };
}
