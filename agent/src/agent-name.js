import { join } from 'node:path';
import { CONFIG_FILE, LocalStateError, loadConfigFile, writeFileAtomic } from './config.js';
import { parseRawInner } from './thin-transport.js';

const MAX_UNITS = 64;
const RESERVED = new Set(['syncky', 'relay', 'apple', 'applehealth', 'health']);
const JOINERS = /[\u200c\u200d]/gu;
const REFUSED = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Co}\p{Cn}\p{Cs}\u{e0000}-\u{e0fff}]/u;
const BLANK = /[\s\p{Mn}\p{Me}\u034f\u115f\u1160\u2800\u3164\uffa0]/gu;
const RESEND_MIN_MS = 3_600_000, RESEND_MAX_MS = 86_400_000;

export const isNameRevision = value => Number.isSafeInteger(value) && value > 0;

export function normalizeAgentName(value) {
  const name = typeof value === 'string' ? value.normalize('NFC').trim() : '', plain = name.replace(JOINERS, '');
  const refuse = message => { throw new LocalStateError('invalid_input', message, { detail: 'agent_name' }); };
  if (!name || name.length > MAX_UNITS || REFUSED.test(plain) || !plain.replace(BLANK, '')) refuse('the name needs 1 to 64 visible characters');
  if (RESERVED.has(plain.replace(BLANK, '').toLowerCase())) refuse('this name is reserved');
  return name;
}

export function renameRequest({ type, inner, innerText }) {
  if (type !== 'agent_name') return undefined;
  const body = inner ?? parseRawInner(innerText).inner;
  if (body?.type !== type || ('v' in body && body.v !== 1) || Object.keys(body).some(key => !['v', 'type', 'name'].includes(key))) {
    throw new LocalStateError('invalid_input', 'agent_name takes a name', { detail: 'agent_name' });
  }
  return normalizeAgentName(body.name);
}

export function isAgentNameRequest(body) {
  if (body?.type !== 'agent_name' || body.v !== 1 || Object.keys(body).length !== 4 || !isNameRevision(body.rev)) return false;
  try { return normalizeAgentName(body.name) === body.name; } catch { return false; }
}

export const validPendingAgentName = request => isAgentNameRequest({ v: 1, type: 'agent_name', ...request }) && Object.keys(request).length === 2;

export function savedAgentName(home, options) {
  const { name, name_rev: rev } = loadConfigFile(home, options);
  return typeof name === 'string' && isNameRevision(rev) ? { name, rev } : { name };
}

export function saveAgentName(home, value, { now = Date.now(), environmentName, requestedRevision, ...options } = {}) {
  const name = normalizeAgentName(value), file = loadConfigFile(home, options);
  const saved = isNameRevision(file.name_rev) ? file.name_rev : 0;
  if (requestedRevision === undefined && name === file.name && (saved > 0 || (environmentName ?? name) === name)) return false;
  const rev = requestedRevision ?? Math.max(now, saved + 1);
  writeFileAtomic(join(home, CONFIG_FILE), `${JSON.stringify({ ...file, name, name_rev: rev }, null, 2)}\n`, options);
  return true;
}

export const shownNameRevision = value => value !== null && typeof value === 'object' && typeof value.name === 'string' && isNameRevision(value.rev) ? value.rev : undefined;

export const nameDue = (member, rev, at) => member.agent_name_shown !== rev
  && (member.agent_name_sent?.rev !== rev || at >= member.agent_name_sent.next_at);

export const validNameSent = sent => sent !== null && typeof sent === 'object' && isNameRevision(sent.rev)
  && Number.isSafeInteger(sent.tries) && sent.tries > 0 && Number.isSafeInteger(sent.next_at);

export function nameSent(member, rev, at) {
  const tries = member.agent_name_sent?.rev === rev ? member.agent_name_sent.tries + 1 : 1;
  return { rev, tries, next_at: at + Math.min(RESEND_MAX_MS, RESEND_MIN_MS * 2 ** Math.min(tries - 1, 10)) };
}
