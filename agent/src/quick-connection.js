import { retryHomeLock } from './thin-lock.js';
import { updateHomeState } from './home-state.js';

export const ASK_GAP_MS = 60_000;

const offPhones = ({ members }) => Object.values(members).filter(member => member.role === 'device' && member.state === 'confirmed'
  && !member.unpair_reason && member.card_live?.state === 'quick_connection_off');

// Names the reports that say so, or undefined when no phone reports it.
export const quickConnectionOff = state => offPhones(state).map(member => member.actions_seq).join() || undefined;

export function askQuickConnection(home, kind, now, options) {
  return retryHomeLock(() => updateHomeState(home, state => {
    if (quickConnectionOff(state)) state.transport.quick_connection_asks = { ...state.transport.quick_connection_asks, [kind]: now().getTime() };
  }, options));
}
