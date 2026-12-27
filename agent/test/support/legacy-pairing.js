import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { validateAccessScope } from '../../src/access-scope.js';
import { pairCode } from '../../src/pair-code.js';
import { createPairingQrFiles, cleanupPairingQr } from '../../src/pair-qr.js';
import { sealPairingScope } from '../../src/pairing-scope-blob.js';
import { buildPairUri } from '../../src/pair-uri.js';
import { readHomeState, updateHomeState } from '../../src/home-state.js';
import { maintainResponseWaits } from '../../src/response-waits.js';
import { cancelPairingAccess, v1AccessMember } from '../../src/pairing-access.js';
import { atomicPrivateWrite } from '../../src/protected-files.js';
import { createRuntime } from '../../src/runtime.js';
import { retryHomeLock } from '../../src/thin-lock.js';

export async function startLegacyPairing(home, { v1 = false, read, write, qrPng, qrSvg, runtime, now = () => new Date(), ...options } = {}) {
  const { relay, config } = runtime ?? createRuntime({ home, env: {}, now, ...options });
  const { identity } = readHomeState(home);
  const pairSecret = v1 ? undefined : randomBytes(16).toString('base64url');
  const scope = read || write ? validateAccessScope({ request_ref: randomBytes(16).toString('hex'), read: read ?? [], write: write ?? [] }, { normalize: true }).value : undefined;
  const blob = scope && !v1 ? await sealPairingScope(scope, { pairSecret, hubId: identity.hub_id, agentPublicKey: identity.public_key }) : undefined;
  const { pairing_id, pairing_token, expires_at } = await relay.createPairing(blob);
  const uri = buildPairUri({ relayBase: relay.baseUrl, hubId: identity.hub_id, pairingToken: pairing_token,
    agentPublicKey: identity.public_key, agentName: config.name, pairSecret, scopeOnRelay: blob !== undefined, urlScheme: config.url_scheme });
  const v1Scope = v1 && scope ? { read: scope.read, write: scope.write } : undefined;
  const scopeFields = { ...(v1Scope && { v1_scope: v1Scope }), ...(blob && { requested_scope: scope }) };
  const doc = { pairing_id, pairing_token, expires_at, uri, ...(pairSecret && { pair_secret: pairSecret }), ...scopeFields };
  const version = v1 ? 1 : 2;
  await retryHomeLock(() => updateHomeState(home, state => {
    for (const row of Object.values(state.pairings)) {
      if (row.version !== 3 || !v1AccessMember(state, row)) cancelPairingAccess(row);
      if (row.version === 3 && state.members[row.member_id]?.state !== 'confirmed') delete row.pick_answer;
    }
    state.pairings[pairing_id] = { pairing_id, expires_at, version, status: 'pending', ...scopeFields,
      ...(blob && { access: { state: 'awaiting', deadline_at: expires_at } }) };
    maintainResponseWaits(state, now().getTime());
    atomicPrivateWrite(join(home, 'pairing.json'), JSON.stringify(doc));
  }));
  cleanupPairingQr(home, pairing_id);
  const images = createPairingQrFiles(home, doc, uri, { qrPng, qrSvg });
  return { pairing_id, version, uri, expires_at, ...(pairSecret && { code: pairCode(pairSecret) }), ...images };
}
