import { isTimestamp } from './encoding.js';
import { readHomeState, updateHomeState } from './home-state.js';
import { retryHomeLock } from './thin-lock.js';
import { recordServiceNotice } from './service-notices.js';
import { MAX_RETRY_AFTER_S, clearOversizedRetryDeadlines } from './transport-time.js';

export function createHubObserver({ home, relay, now = () => new Date() }) {
  let active = false;
  return async ({ signal, deadline } = {}) => {
    let before = (await retryHomeLock(() => readHomeState(home))).transport;
    const at = now().getTime();
    if (clearOversizedRetryDeadlines(before, ['hub_state_retry_at'], at)) {
      before = await retryHomeLock(() => updateHomeState(home, s => {
        clearOversizedRetryDeadlines(s.transport, ['hub_state_retry_at'], at);
        return s.transport;
      }));
    }
    if (active || before.hub_revoked || at < (before.hub_state_retry_at ?? 0) ||
      (!before.hub_state_refresh && at < (before.hub_state_checked_at ?? -Infinity) + 300000)) return;
    active = true;
    const mutate = change => retryHomeLock(() => updateHomeState(home, change));
    try {
      let body;
      try {
        body = await relay.getHubState({ attempts: 1, quiet: true, signal, deadline });
        if (!body || !['unpaid', 'active', 'suspended'].includes(body.state)) throw { code: 'invalid_response' };
      } catch (err) {
        if (signal?.aborted) return;
        await mutate(s => {
          if (observationSuperseded(s.transport)) return;
          s.transport.hub_state_error = ['invalid_token', 'invalid_response', 'timeout', 'rate_limited'].includes(err.code) ? err.code : 'relay_error';
          s.transport.hub_state_retry_at = at + Math.max(300000, Number.isFinite(err.retryAfterS) ? Math.min(MAX_RETRY_AFTER_S, err.retryAfterS) * 1000 : 0);
          if (err.code === 'invalid_token') s.transport.hub_revoked = true;
        });
        return;
      }
      const metadata = { state: body.state, reason: typeof body.reason === 'string' && /^[a-z_]{1,32}$/.test(body.reason) ? body.reason : null,
        expires_at: isTimestamp(body.expires_at) ? body.expires_at : null, deleting_at: isTimestamp(body.deleting_at) ? body.deleting_at : null, at: now().toISOString() };
      await mutate(s => {
        if (signal?.aborted || observationSuperseded(s.transport)) return;
        recordServiceNotice(home, body.service_notice, metadata.at);
        Object.assign(s.transport, { hub_state: metadata, hub_state_refresh: false, hub_state_checked_at: at, hub_state_retry_at: 0 });
        delete s.transport.hub_state_error;
      });
    } finally { active = false; }

    function observationSuperseded(current) {
      return current.hub_revoked || (current.hub_state_revision ?? 0) !== (before.hub_state_revision ?? 0) ||
        (current.hub_state_checked_at !== before.hub_state_checked_at && current.hub_state_checked_at >= at);
    }
  };
}
