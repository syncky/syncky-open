import { formatTimestamp, parseTimestamp } from './encoding.js';
import { isRequestRef } from './access-scope.js';

const strings = value => Array.isArray(value) && value.every(name => typeof name === 'string');

export const LOCAL_ANSWER_REPEAT_MS = 3600000;
const FUTURE_TOLERANCE_MS = 300000;

// Only a read list is taken as granted: the phone can refuse a write type its scope still lists. The list can also
// name a type the owner's Health selection no longer has, so a repeat within the hour goes to the phone.
export function coveredReads(inner, member, at) {
  const granted = member.scope?.read, created = parseTimestamp(inner.created_at), expires = parseTimestamp(inner.expires_at);
  if (inner.v !== 1 || !isRequestRef(inner.request_ref) || !strings(inner.read) || !strings(inner.write) || !Array.isArray(granted)
    || created === null || created > at + FUTURE_TOLERANCE_MS || expires === null || expires <= at) return [];
  const releasing = ['pending', 'not_supported'].includes(member.scope_release?.state) ? member.scope_release.read : [];
  const recent = member.local_read_answers ?? {};
  return inner.read.filter(name => granted.includes(name) && !releasing.includes(name) && !(recent[name] > at - LOCAL_ANSWER_REPEAT_MS));
}

export function recordLocalAnswers(member, names, at) {
  const kept = Object.entries(member.local_read_answers ?? {}).filter(([, answered]) => answered > at - LOCAL_ANSWER_REPEAT_MS);
  member.local_read_answers = Object.fromEntries([...kept, ...names.map(name => [name, at])]);
}

export const allowedItems = names => names.map(type => ({ type, outcome: 'allowed' }));

export function localAccessReply(inner, covered, at) {
  return { v: 1, type: 'access_reply', request_ref: inner.request_ref, decided_at: formatTimestamp(at), outcome: 'resolved',
    read: allowedItems(covered), write: [] };
}
