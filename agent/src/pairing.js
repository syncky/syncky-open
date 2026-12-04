import { maintainResponseWaits } from "./response-waits.js";
import nodeFs from 'node:fs';
import { randomInt } from 'node:crypto';
import { join, resolve } from 'node:path';
import { LocalStateError, validateUrlScheme } from './config.js';
import { randomBytes } from './crypto.js';
import { b64uEncode, deviceName, isB64u, isTimestamp } from './encoding.js';
import { isHubId, isPairingId, isPairingToken } from './ids.js';
import { pairCode, publicPairCode } from './pair-code.js';
import { buildShortPairUri, isShortName, linkFingerprint, parseShortPairUri, shortLinkSite } from './pair-link.js';
import { buildPairUri, isPairUriName, issuedHttpsPairUri, parseIssuedPairUri, PAIR_SECRET_BYTES } from './pair-uri.js';
import { registerSecret } from './log.js';
import { RelayError } from './relay-client.js';
import { readHomeState, updateHomeState, forgetThinMember, writeHomeState } from './home-state.js';
import { createThinPairing, validateMemberPairing } from './thin-pairing.js';
import { atomicPrivateWrite, parsePrivateJson, privateStat, readPrivateFile, removePrivateFile, withHomeLock } from './protected-files.js';
import { retryHomeLock } from './thin-lock.js';
import { accessRequestFits, isStoredRequestedScope, validateAccessScope } from './access-scope.js';
import { cancelPairingAccess, maintainPairingAccess, PAIRING_REPLY_MS, v1AccessMember, validV1Scope } from './pairing-access.js';
import { cleanupHermesQrCopies, cleanupPairingQr, createHostQrImage, createPairingQrFiles, pairingQr, qrPng as encodeQrPng } from './pair-qr.js';
import { sealPairingScope } from './pairing-scope-blob.js';
import { errorHint, PAIRING_SIZE_HINT } from './error-guidance.js';

export const PAIRING_FILE = 'pairing.json';
export { renderTerminalQr } from './pair-qr.js';

export function readPairingFile(home, { fs = nodeFs } = {}) {
  const doc = (() => { const bytes = readPrivateFile(join(home, PAIRING_FILE), { fs, optional: true }); return bytes ? parsePrivateJson(bytes) : null; })();
  if (doc === null) return null;
  const badSecret = doc.pair_secret !== undefined && !isB64u(doc.pair_secret, { length: PAIR_SECRET_BYTES });
  const publicLink = doc.pairing_token === undefined ? parseIssuedPairUri(doc.uri).value : undefined;
  const validJoin = doc.pairing_token === undefined
    ? publicLink?.pairingId === doc.pairing_id && doc.pair_secret === undefined && doc.requested_scope === undefined
    : isPairingToken(doc.pairing_token);
  const badShort = doc.short_uri !== undefined
    && (!publicLink?.pairingId || parseShortPairUri(doc.short_uri)?.value?.site !== shortLinkSite(publicLink.relayBase));
  if (!isPairingId(doc.pairing_id) || !validJoin || typeof doc.uri !== "string" || badSecret
    || badShort || !isTimestamp(doc.expires_at) || (doc.requested_scope !== undefined && !isStoredRequestedScope(doc.requested_scope))
    || (doc.v1_scope !== undefined && (doc.pair_secret !== undefined || doc.requested_scope !== undefined || !validV1Scope(doc.v1_scope)))) {
    throw new LocalStateError("corrupt_state", `${PAIRING_FILE} is malformed; run syncky-agent pair again`);
  }
  if (doc.pair_secret !== undefined) registerSecret(doc.pair_secret);
  registerSecret(doc.pairing_token); registerSecret(doc.uri); registerSecret(doc.short_uri);
  return doc;
}

export function createPairingService({ home, relay, publicKey, agentName, urlScheme, now = () => new Date(), fs = nodeFs }) {
  const options = { fs }, pairing = createThinPairing(home, { fs, now });
  function pairingImages(doc, displayedUri, { qrPng, qrSvg, defaultPng }, publicLink) {
    const explicit = typeof qrPng === 'string';
    const privatePng = publicLink && (qrPng === true || (qrPng === undefined && defaultPng));
    const files = createPairingQrFiles(home, doc, displayedUri, { qrPng: explicit || privatePng ? undefined : qrPng, qrSvg }, options);
    if (explicit) return { ...files, qr_png: createHostQrImage(doc, displayedUri, qrPng, { publicLink, ...options }) ?? undefined };
    if (!privatePng) return files;
    try {
      const directory = resolve(home, 'pairing-qr'), path = join(directory, `${doc.pairing_id}.png`);
      if (privateStat(directory, { ...options, directory: true, optional: true })) {
        const existing = readPrivateFile(path, { ...options, optional: true });
        if (existing?.equals(encodeQrPng(pairingQr(displayedUri)))) return { ...files, qr_png: path };
        if (existing) fs.unlinkSync(path);
      }
      return { ...files, ...createPairingQrFiles(home, doc, displayedUri, { qrPng: true }, options) };
    } catch { return { ...files, qr_png: undefined }; }
  }
  function pendingPairingId() {
    try { return readPairingFile(home, options)?.pairing_id; }
    catch (error) { if (error.code !== 'corrupt_state') throw error; }
  }
  const view = (doc, images = {}, answer) => {
    const directory = resolve(home, 'pairing-qr'), paths = {};
    try {
      if (privateStat(directory, { ...options, directory: true, optional: true })) {
        for (const format of ['png', 'svg']) {
          const path = join(directory, `${doc.pairing_id}.${format}`);
          try { if (privateStat(path, { ...options, optional: true })) paths['qr_' + format] = path; } catch {}
        }
      }
    } catch {}
    const visible = { pairing_id: doc.pairing_id, uri: doc.short_uri ?? doc.uri, link_form: doc.short_uri === undefined ? 'long' : 'short',
      expires_at: doc.expires_at, ...paths, ...images };
    if (doc.pairing_token === undefined) {
      const { hubId, pairingId, agentPublicKey } = parseIssuedPairUri(doc.uri).value;
      return { ...visible, version: 3, ...(answer !== undefined && { code: `${publicPairCode(hubId, pairingId, agentPublicKey).shown} ${answer}` }) };
    }
    return { ...visible,
      ...(doc.pair_secret === undefined ? { version: 1 } : { version: 2, code: pairCode(doc.pair_secret) }) };
  };
  function snapshot() {
    const state = readHomeState(home, options), doc = readPairingFile(home, options);
    cleanupPairingQr(home, doc && state.pairings[doc.pairing_id]?.status === 'pending' && Date.parse(doc.expires_at) > now().getTime() ? doc.pairing_id : null, options);
    return { state, doc };
  }
  const publicMember = m => m && ({ member_id: m.member_id, role: m.role, name: deviceName(m.name ?? m.device_name), state: m.state, fingerprint: m.fingerprint, pairing_id: m.pairing_id });
  const memberView = id => publicMember(readHomeState(home, options).members[id]);
  function completedMember(state, id) {
    const row = Object.hasOwn(state.pairings, id) ? state.pairings[id] : null, member = Object.hasOwn(state.members, row?.member_id) ? state.members[row.member_id] : null;
    if (row?.status !== 'completed' || member?.role !== 'device' || member.pairing_id !== id
      || !['joined', 'confirmed'].includes(member.state) || member.unpair_reason != null
      || (row.public_key !== undefined && row.public_key !== member.public_key)
      || [true, '1'].includes(state.transport.hub_revoked) || [true, '1'].includes(state.transport.hub_deleted)) return null;
    return member;
  }
  const completedResult = id => {
    const member = completedMember(readHomeState(home, options), id);
    return member ? { status: 'completed', member: publicMember(member) } : null;
  };
  function expire(id) {
    withHomeLock(home, () => {
      const state = readHomeState(home, options);
      if (state.pairings[id]?.status === 'completed') return;
      if (state.pairings[id]) { state.pairings[id].status = 'expired'; cancelPairingAccess(state.pairings[id]); }
      maintainResponseWaits(state, now().getTime());
      writeHomeState(home, state, options);
      const doc = readPairingFile(home, options);
      if (doc?.pairing_id === id) { cleanupPairingQr(home, null, options); removePrivateFile(join(home, PAIRING_FILE), options); }
    }, options);
  }
  return {
    async startPairing({ v1 = false, v2 = false, read, write, qrPng, qrSvg, defaultPng, hermesRoot } = {}) {
      if (v1 && v2) throw new LocalStateError('invalid_input', 'choose one pairing version');
      const isPublic = !v1 && !v2;
      const { identity, latestId, pendingId } = await retryHomeLock(() => {
        const state = readHomeState(home, options);
        return { identity: state.identity, latestId: Object.keys(state.pairings).at(-1),
          pendingId: isPublic ? pendingPairingId() : undefined };
      });
      if (urlScheme != null) validateUrlScheme(urlScheme, relay.baseUrl);
      if (!isPairUriName(agentName)) throw new LocalStateError('invalid_config', 'agent name cannot fit pairing URI');
      if (publicKey !== identity.public_key) throw new LocalStateError('key_mismatch', 'home identity and pairing key disagree');
      const pairSecret = v2 ? b64uEncode(randomBytes(PAIR_SECRET_BYTES)) : undefined;
      let requestedScope;
      if (read !== undefined || write !== undefined) {
        const scope = { request_ref: Buffer.from(randomBytes(16)).toString('hex'), read: read ?? [], write: write ?? [] };
        const result = validateAccessScope(scope, { normalize: true });
        if (!result.ok) throw new LocalStateError('invalid_input', result.detail === 'too_large' ? PAIRING_SIZE_HINT : `invalid requested scope: ${result.detail}`, { detail: result.detail, ...(result.detail === 'not_writable' && { types: result.types }) });
        requestedScope = result.value;
        if (!v2 && !accessRequestFits(requestedScope, { v: 1, type: 'access_request', ...requestedScope,
          created_at: '9999-12-30T23:59:59.999Z', expires_at: '9999-12-31T23:59:59.999Z' })) {
          throw new LocalStateError('invalid_input', PAIRING_SIZE_HINT, { detail: 'too_large' });
        }
      }
      let blob;
      if (requestedScope && v2) {
        try { blob = await sealPairingScope(requestedScope, { pairSecret, hubId: identity.hub_id, agentPublicKey: identity.public_key }); }
        catch (error) {
          if (error.detail !== 'too_large') throw error;
          throw new LocalStateError('invalid_input', PAIRING_SIZE_HINT, { detail: 'too_large' });
        }
      }
      const result = isPublic ? await relay.createPairing(undefined, { public: true }) : await relay.createPairing(blob);
      if (isPublic && result?.public_join !== true) throw new LocalStateError('pairing_public_unsupported', errorHint('pairing_public_unsupported'));
      const hubId = result?.hub_id ?? identity.hub_id;
      if (!isHubId(hubId) || hubId !== identity.hub_id || !isPairingId(result?.pairing_id)
        || (!isPublic && !isPairingToken(result.pairing_token)) || !isTimestamp(result.expires_at)) throw new RelayError({ status: 200, code: 'invalid_response', message: 'malformed pairing response' });
      if (blob && result.pairing_scope_stored !== true) throw new LocalStateError('pairing_scope_relay_unsupported', errorHint('pairing_scope_relay_unsupported'));
      const assertSameIdentity = currentIdentity => {
        if (JSON.stringify(currentIdentity) !== JSON.stringify(identity)) throw new LocalStateError('key_mismatch', 'home identity changed during pairing');
      };
      // Let receiver writes finish during the legacy post-response read before taking the state lock.
      if (!isPublic) assertSameIdentity((await retryHomeLock(() => readHomeState(home, options))).identity);
      registerSecret(pairSecret); registerSecret(result.pairing_token);
      const joinKey = isPublic ? { pairingId: result.pairing_id } : { pairingToken: result.pairing_token };
      const uri = buildPairUri({ relayBase: relay.baseUrl, hubId, ...joinKey, agentPublicKey: publicKey, agentName,
        pairSecret, ...(blob !== undefined && { scopeOnRelay: true }), urlScheme: urlScheme == null ? null : validateUrlScheme(urlScheme) });
      const site = isPublic ? shortLinkSite(relay.baseUrl) : null;
      let shortUri;
      if (site && isShortName(agentName) && new URL(uri).hostname === site) {
        const salt = b64uEncode(randomBytes(16));
        const fingerprint = linkFingerprint({ agentPublicKey: publicKey, hubId, pairingId: result.pairing_id, salt, agentName });
        if (await relay.createPairLink?.({ pairingId: result.pairing_id, agentName, salt, fingerprint }) === true) {
          shortUri = buildShortPairUri(site, fingerprint);
          registerSecret(shortUri);
        }
      }
      const answer = isPublic ? publicPairCode(hubId, result.pairing_id, publicKey).choices[randomInt(3)] : undefined;
      const v1Scope = !v2 && requestedScope ? { read: requestedScope.read, write: requestedScope.write } : undefined;
      const doc = { pairing_id: result.pairing_id, ...(!isPublic && { pairing_token: result.pairing_token }), expires_at: result.expires_at, uri,
        ...(shortUri && { short_uri: shortUri }), ...(pairSecret && { pair_secret: pairSecret }),
        ...(v1Scope && { v1_scope: v1Scope }), ...(v2 && requestedScope && { requested_scope: requestedScope }) };
      const images = await retryHomeLock(() => withHomeLock(home, () => {
        const current = readHomeState(home, options);
        assertSameIdentity(current.identity);
        if (isPublic) {
          const currentId = pendingPairingId();
          if (Object.keys(current.pairings).at(-1) !== latestId || (currentId !== undefined && currentId !== pendingId)
            || Object.hasOwn(current.pairings, doc.pairing_id) || Date.parse(doc.expires_at) <= now().getTime()) {
            throw new LocalStateError('pairing_expired', 'pairing expired or was replaced before it could be shown');
          }
        }
        for (const row of Object.values(current.pairings)) {
          if (row.version !== 3 || !v1AccessMember(current, row)) cancelPairingAccess(row);
          if (row.version === 3 && current.members[row.member_id]?.state !== 'confirmed') delete row.pick_answer;
        }
        current.pairings[doc.pairing_id] = { pairing_id: doc.pairing_id, status: 'pending', expires_at: doc.expires_at, version: isPublic ? 3 : v1 ? 1 : 2,
          ...(isPublic && { pick_answer: answer }),
          ...(v1Scope && { v1_scope: v1Scope }), ...(doc.requested_scope && { requested_scope: requestedScope, access: { state: 'awaiting', deadline_at: doc.expires_at } }) };
        maintainResponseWaits(current, now().getTime());
        const writePairing = () => atomicPrivateWrite(join(home, PAIRING_FILE), JSON.stringify(doc) + '\n', options);
        if (!isPublic) writePairing();
        writeHomeState(home, current, options);
        if (isPublic) writePairing();
        cleanupPairingQr(home, doc.pairing_id, options);
        cleanupHermesQrCopies(hermesRoot, Object.keys(current.pairings).filter(id => id !== doc.pairing_id), options);
        return pairingImages(doc, shortUri ?? uri, { qrPng, qrSvg, defaultPng }, isPublic);
      }, options));
      return view(doc, images, answer);
    },
    showPairing({ qrPng, qrSvg, defaultPng, hermesRoot } = {}) {
      const pending = this.currentPairing();
      return withHomeLock(home, () => {
        const { doc, state } = snapshot();
        const row = doc && state.pairings[doc.pairing_id];
        const liveId = row?.status === 'pending' && Date.parse(doc.expires_at) > now().getTime() ? doc.pairing_id : undefined;
        cleanupHermesQrCopies(hermesRoot, Object.keys(state.pairings).filter(id => id !== liveId), options);
        if (!pending) throw new LocalStateError('pairing_expired', 'no live pending pairing; start a new pairing');
        if (liveId !== pending.pairing_id || Date.parse(doc.expires_at) <= now().getTime()
          || (row.version === 3 && row.pick_answer === undefined)) throw new LocalStateError('pairing_expired', 'no live pending pairing');
        const parsed = parseIssuedPairUri(doc.uri);
        if (!parsed.ok) throw new LocalStateError('pairing_expired', 'the pending pairing link cannot be shown; start a new pairing');
        if (parsed.value.requestedScope || (doc.requested_scope && !parsed.value.scopeOnRelay)) {
          throw new LocalStateError('pairing_previous_access_format', errorHint('pairing_previous_access_format'));
        }
        let shown = doc;
        const https = issuedHttpsPairUri(doc.uri);
        if (https !== doc.uri) {
          if (JSON.stringify(parseIssuedPairUri(https)) !== JSON.stringify(parsed)) throw new LocalStateError('pairing_expired', 'the pending pairing link cannot be shown; start a new pairing');
          // Images saved for the custom-scheme form encode the old link; the HTTPS form is kept only once they are gone.
          cleanupPairingQr(home, null, options);
          if (Object.keys(view(doc)).some(key => key.startsWith('qr_'))) throw new LocalStateError('pairing_expired', 'old pairing QR images could not be removed; start a new pairing');
          shown = { ...doc, uri: https };
          atomicPrivateWrite(join(home, PAIRING_FILE), JSON.stringify(shown) + '\n', options);
        }
        return view(shown, pairingImages(shown, shown.short_uri ?? shown.uri, { qrPng, qrSvg, defaultPng }, row.version === 3), row.pick_answer);
      }, options);
    },
    currentPairing({ includeCompleted = false, includeExpired = false, graceMs = 0 } = {}) {
      const original = readHomeState(home, options);
      if (maintainPairingAccess(original, now().getTime())) updateHomeState(home, s => { maintainPairingAccess(s, now().getTime()); }, options);
      let doc = readPairingFile(home, options), qrDirectory = false;
      try { qrDirectory = fs.lstatSync(join(home, 'pairing-qr')).isDirectory(); } catch {}
      if (qrDirectory) ({ doc } = withHomeLock(home, snapshot, options));
      const bound = doc && completedMember(original, doc.pairing_id);
      if (bound) {
        pairing.join(bound, { verified: true });
        doc = null;
      }
      const latest = Object.values(original.pairings).at(-1);
      if (includeCompleted && latest?.version === 3 && latest.pick_result === 'wrong' && (!doc || doc.pairing_id === latest.pairing_id)) {
        return { pairing_id: latest.pairing_id, expires_at: latest.expires_at, version: 3 };
      }
      if (doc && original.pairings[doc.pairing_id]?.status === 'expired') {
        // Keep the current-link guard when removal would expose another phone.
        if (!Object.values(original.pairings).some(row => completedMember(original, row.pairing_id))) expire(doc.pairing_id);
        return null;
      }
      const row = doc && original.pairings[doc.pairing_id];
      const grace = row?.version === 3 && includeCompleted ? PAIRING_REPLY_MS : graceMs;
      if (row?.status === 'pending'
        && (includeExpired || Date.parse(doc.expires_at) + grace > now().getTime())) return view(doc, {}, row.pick_answer);
      if (doc) return null;
      if (includeCompleted) {
        const state = readHomeState(home, options);
        const completed = Object.values(state.pairings).filter(p => completedMember(state, p.pairing_id))
          .sort((a, b) => Date.parse(b.expires_at) - Date.parse(a.expires_at))[0];
        if (completed) return { pairing_id: completed.pairing_id, expires_at: completed.expires_at, version: completed.version ?? 2 };
      }
      return null;
    },
    async refreshPairing(id, { signal, deadline, onRetryAfter } = {}) {
      signal?.throwIfAborted();
      if (!isPairingId(id)) throw new LocalStateError("invalid_input", "invalid pairing id");
      const saved = await retryHomeLock(() => readHomeState(home, options));
      if (completedMember(saved, id)) return await retryHomeLock(() => completedResult(id)) ?? { status: 'expired' };
      let result;
      try { result = await relay.getPairing(id, { signal, deadline, onRetryAfter }); }
      catch (e) { if (e.status !== 404) throw e; await retryHomeLock(() => expire(id)); return await retryHomeLock(() => completedResult(id)) ?? { status: 'expired' }; }
      if (result.status === 'expired') { await retryHomeLock(() => expire(id)); return await retryHomeLock(() => completedResult(id)) ?? result; }
      if (result.status !== 'completed') return { status: 'pending' };
      const listed = await relay.listMembers({ signal, deadline, onRetryAfter });
      const member = listed?.members?.find(m => m.member_id === result.member_id && m.role === 'device' && m.public_key === result.public_key);
      if (!member) throw new LocalStateError('invalid_response', 'pairing requires current relay membership');
      validateMemberPairing(member);
      await retryHomeLock(() => pairing.join({ ...member, pairing_id: id, joined_at: result.completed_at ?? member.joined_at }, { verified: true }));
      const completed = await retryHomeLock(() => completedResult(id));
      return completed ? { ...completed, completed_at: result.completed_at } : { status: 'expired' };
    },
    confirmWithFingerprint(id, fingerprint) { pairing.confirmFingerprint(id, fingerprint); return { member: memberView(id), state: memberView(id).state }; },
    async rejectMember(id) {
      await retryHomeLock(() => pairing.revoke(id, { rejected: true }));
      try { await relay.revokeMember(id); } catch (e) { if (e.status !== 404) throw e; }
      return { member: memberView(id), state: 'rejected' };
    },
    async revokeMember(id) {
      if (memberView(id)?.role !== 'device') throw new LocalStateError('unknown_member', 'unknown phone member');
      let revokedOnRelay = true;
      try { await relay.revokeMember(id); }
      catch (e) { if (e.status !== 404) throw e; revokedOnRelay = false; }
      await retryHomeLock(() => pairing.revoke(id, { rejected: memberView(id).state === 'rejected' }));
      const member = memberView(id);
      return { member, state: member.state, revoked_on_relay: revokedOnRelay };
    },
    forgetMember: (id, options) => ({ counts: forgetThinMember(home, id, options), dry_run: !options?.yes }),
  };
}
