import { join } from 'node:path';
import { LocalStateError } from './config.js';
import { isTimestamp } from './encoding.js';
import { atomicPrivateWrite, parsePrivateJson, readPrivateFile, withHomeLock } from './protected-files.js';

const filename = home => join(home, 'service-notices.json');
const validId = id => typeof id === 'string' && id.length >= 1 && id.length <= 64 && !/[^A-Za-z0-9._-]/.test(id);

function parseServiceNotice(value) {
  if (value?.kind !== 'terms' || !validId(value.id)) return undefined;
  return { id: value.id, kind: value.kind };
}

function read(home) {
  const bytes = readPrivateFile(filename(home), { optional: true });
  if (!bytes) return { announced: [] };
  const state = parsePrivateJson(bytes);
  if (!Array.isArray(state?.announced) || !state.announced.every(validId) || (state.active !== undefined
    && (!parseServiceNotice(state.active) || !isTimestamp(state.active.first_seen_at) || !isTimestamp(state.active.last_seen_at)))) {
    throw new LocalStateError('corrupt_state', 'invalid service notice state');
  }
  return state;
}

function write(home, state) {
  atomicPrivateWrite(filename(home), JSON.stringify(state) + '\n');
}

export function activeServiceNotice(home) {
  const active = read(home).active;
  if (!active) return undefined;
  const { id, kind, first_seen_at, last_seen_at } = active;
  return { id, kind, first_seen_at, last_seen_at };
}

export function recordServiceNotice(home, value, at) {
  const state = read(home), notice = parseServiceNotice(value);
  if (!notice && !state.active) return;
  if (notice) {
    const previous = state.active?.id === notice.id ? state.active : undefined;
    state.active = { ...notice, first_seen_at: previous?.first_seen_at ?? at,
      last_seen_at: previous && previous.last_seen_at > at ? previous.last_seen_at : at };
  } else delete state.active;
  write(home, state);
}

const unannounced = ({ active, announced }) => active && !announced.includes(active.id) ? active : undefined;

export function claimServiceNotice(home) {
  if (!unannounced(read(home))) return undefined;
  return withHomeLock(home, () => {
    const state = read(home), notice = unannounced(state);
    if (!notice) return undefined;
    state.announced.push(notice.id);
    write(home, state);
    return notice.id;
  });
}
