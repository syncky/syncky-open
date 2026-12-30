import { LocalStateError } from './config.js';
import { cipherEntries, readHomeState } from './home-state.js';
import { COMMAND_ID_RE, uuidv7 } from './ids.js';
import { createInbox } from './inbox.js';
import { RESPONSE_WAIT_MS, responseWaitKey } from './response-waits.js';
import { errorHint, READ_HINTS } from './error-guidance.js';

export const READ_KINDS = Object.freeze({
  busy: Object.freeze({ action: 'calendar_busy', permission: 'calendar_read', answer: 'calendar_busy', items: 'busy', name: 'calendar' }),
  calendar: Object.freeze({ action: 'calendar_read', answer: 'calendar_events', items: 'events', name: 'calendar' }),
  reminders: Object.freeze({ action: 'reminder_read', answer: 'reminders', items: 'reminders', name: 'list' }),
});
const DAY_S = 86400;
const MAX_PERIOD_S = 92 * DAY_S;
const MAX_PARTS = 6;
const COMPLETED = ['no', 'only', 'all'];

export function parseReadTime(value) {
  if (Number.isSafeInteger(value) && value >= 0) return value;
  if (typeof value !== 'string') return NaN;
  if (/^\d{1,16}$/.test(value)) return Number.isSafeInteger(Number(value)) ? Number(value) : NaN;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/i.test(value)) return NaN;
  const [year, month, day] = value.slice(0, 10).split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return NaN;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && ms >= 0 ? Math.floor(ms / 1000) : NaN;
}

const validPeriod = (from, until) => Number.isSafeInteger(from) && Number.isSafeInteger(until) && until > from && until - from <= MAX_PERIOD_S;

export function readProblem({ kind, from, until, completed, name, command_id, version }) {
  if (!Object.hasOwn(READ_KINDS, kind)) return 'bad_kind';
  if (name !== undefined && (typeof name !== 'string' || !name.length)) return 'not_readable';
  if (command_id !== undefined && (typeof command_id !== 'string' || !COMMAND_ID_RE.test(command_id))) return 'bad_command_id';
  if (version !== undefined && (!Number.isSafeInteger(version) || version < 1)) return 'bad_version';
  const start = from === undefined ? undefined : parseReadTime(from), end = until === undefined ? undefined : parseReadTime(until);
  if (kind !== 'reminders') {
    if (completed !== undefined) return 'bad_completed';
    return validPeriod(start, end) ? null : 'bad_range';
  }
  if (completed !== undefined && !COMPLETED.includes(completed)) return 'bad_completed';
  if ((completed ?? 'no') === 'no') return start === undefined && end === undefined ? null : 'bad_completed';
  return validPeriod(start, end) ? null : 'bad_range';
}

function invalid(detail) {
  return new LocalStateError('invalid_input', errorHint('invalid_input', detail), { detail });
}

const usable = m => m?.role === 'device' && m.state === 'confirmed' && m.unpair_reason == null;
export const confirmedPhones = state => Object.values(state.members).filter(usable);

export function targetPhone(state, to) {
  const phones = to === undefined ? confirmedPhones(state) : [state.members[to]];
  if (to === undefined && phones.length !== 1) throw new LocalStateError('ambiguous_target', 'select one confirmed phone');
  if (!usable(phones[0])) throw new LocalStateError('target_not_confirmed', 'target is not confirmed');
  return phones[0];
}

function targetsOf(member, spec) {
  const kind = spec.permission ?? spec.action, target = member.read_targets?.[kind], ids = target && member.target_ids?.[kind];
  return { readable: member.actions?.includes(spec.action) === true, allowed: target?.allowed ?? [], ...(target && { set: target.set }), ...(ids && { ids }) };
}

export function readTargets(home, { to } = {}) {
  const member = targetPhone(readHomeState(home), to);
  return { member_id: member.member_id, ...Object.fromEntries(Object.entries(READ_KINDS).map(([kind, spec]) => [kind, targetsOf(member, spec)])) };
}

export async function sendRead({ home, send, now = () => new Date(), newId = uuidv7 }, args) {
  const problem = readProblem(args);
  if (problem) throw invalid(problem);
  const spec = READ_KINDS[args.kind], member = targetPhone(readHomeState(home), args.to), targets = targetsOf(member, spec);
  if (!targets.readable) {
    const detail = spec.permission && member.actions?.includes(spec.permission) ? 'busy_unsupported' : 'read_off';
    throw new LocalStateError('action_unavailable', errorHint('action_unavailable', detail), { detail });
  }
  if (args.name !== undefined && !targets.set) throw invalid('no_read_names');
  if (args.name !== undefined && !targets.allowed.includes(args.name) && !targets.ids?.some(({ id }) => id === args.name)) throw invalid('not_readable');
  const command = {
    command_id: args.command_id ?? `read_${newId()}`, version: args.version ?? 1, op: 'action', type: spec.action,
    ...(args.kind !== 'reminders'
      ? { from: parseReadTime(args.from), to: parseReadTime(args.until) }
      : { ...(args.completed !== undefined && { completed: args.completed }),
        ...(args.from !== undefined && { completed_from: parseReadTime(args.from), completed_to: parseReadTime(args.until) }) }),
    ...(args.name !== undefined && { [spec.name]: args.name, target_set: targets.set }),
  };
  const receipt = await send({ type: 'commands', inner: { v: 1, type: 'commands', commands: [command] }, to: member.member_id });
  const refused = receipt.state === 'failed' && receipt.relay_code === 'feature_off';
  return { command_id: command.command_id, version: command.version, ...receipt, ...(refused && { hint: errorHint('feature_off', 'read_off') }) };
}

export function commandSend(home, member, commandId, version) {
  let match;
  for (const entry of cipherEntries(home, 'outbox')) {
    for (const wait of entry.response_waits ?? []) {
      if (wait.kind === 'command' && wait.member_id === member.member_id && wait.command_id === commandId
        && (version === undefined || wait.version === version) && (!match || wait.version >= match.version)) {
        match = { entry, version: wait.version };
      }
    }
  }
  return match;
}

function answerParts(home, member, spec, commandId, version) {
  const inbox = createInbox(home), parts = new Map();
  const limit = 1000;
  let after = -1, more = true;
  while (more) {
    const page = inbox.readPage({ member: member.member_id, type: spec.answer, afterSeq: after, limit }, { snapshot: true });
    for (const record of page.records) {
      const inner = record.inner;
      if (record.public_key !== undefined && record.public_key !== member.public_key) continue;
      if (inner?.command_id !== commandId || inner.version !== version) continue;
      if (spec === READ_KINDS.busy) {
        parts.set(1, inner);
        continue;
      }
      if (!Number.isSafeInteger(inner.part)
        || inner.part < 1 || inner.part > MAX_PARTS || !Array.isArray(inner[spec.items])) continue;
      parts.set(inner.part, inner);
    }
    more = (page.has_more || page.records.length >= limit) && page.next_after_seq > after;
    after = page.next_after_seq;
  }
  return parts;
}

function joined(parts) {
  const last = [...parts.values()].find(p => p.more === false);
  if (!last) return null;
  for (let part = 1; part <= last.part; part++) if (!parts.has(part) || (part < last.part && parts.get(part).more !== true)) return null;
  return [...Array(last.part).keys()].map(i => parts.get(i + 1));
}

export function readResult(home, { command_id, version, to } = {}, { now = () => new Date() } = {}) {
  if (typeof command_id !== 'string' || !COMMAND_ID_RE.test(command_id)) throw invalid('bad_command_id');
  if (version !== undefined && (!Number.isSafeInteger(version) || version < 1)) throw invalid('bad_version');
  const state = readHomeState(home), member = targetPhone(state, to), transport = state.transport;
  const match = commandSend(home, member, command_id, version), sent = match?.entry;
  const feature = sent ? JSON.parse(sent.body).feature : undefined;
  const specs = Object.values(READ_KINDS).filter(spec => !sent || (spec.permission ?? spec.action) === feature);
  if (!specs.length) throw invalid('not_a_read');
  const waits = Object.values({ ...transport.command_wait_deadlines, ...transport.response_waits })
    .filter(w => w.kind === 'command' && w.member_id === member.member_id && w.public_key === member.public_key && w.command_id === command_id);
  const v = version ?? match?.version ?? (waits.length ? Math.max(...waits.map(w => w.version)) : 1);
  const base = { command_id, version: v, member_id: member.member_id };
  if (sent?.state === 'failed') return { ...base, state: 'not_sent', ...(sent.relay_code && { relay_code: sent.relay_code }),
    hint: sent.relay_code === 'feature_off' ? errorHint('feature_off', 'read_off') : READ_HINTS.not_sent };
  if (sent?.state === 'pending') return { ...base, state: 'queued', hint: READ_HINTS.queued };
  const key = responseWaitKey({ kind: 'command', member_id: member.member_id, public_key: member.public_key, command_id, version: v });
  const deadline = transport.command_wait_deadlines?.[key] ?? transport.response_waits?.[key], outcome = deadline?.outcome;
  if (outcome && outcome.status !== 'applied') return { ...base, state: 'refused', outcome, hint: refusalHint(outcome) };
  let received = 0;
  for (const spec of specs) {
    const parts = answerParts(home, member, spec, command_id, v), answer = joined(parts);
    received += parts.size;
    if (spec === READ_KINDS.busy && parts.has(1)) {
      const { tz, from, to, busy, all_day, calendars, truncated } = parts.get(1);
      return { ...base, state: 'answered', type: spec.answer, tz, from, to, busy, all_day, calendars, truncated };
    }
    if (answer) return { ...base, state: 'answered', type: spec.answer, parts: answer.length, truncated: answer.at(-1).truncated === true,
      [spec.items]: answer.flatMap(p => p[spec.items]) };
  }
  if (!sent && !deadline && !received) return { ...base, state: 'unknown', hint: READ_HINTS.unknown };
  const expiresAt = deadline?.expires_at ?? (sent?.state === 'sent' ? Date.parse(sent.sent_at) + RESPONSE_WAIT_MS : Infinity);
  if (outcome?.status === 'applied' || expiresAt <= now().getTime()) {
    return { ...base, state: 'no_answer', received_parts: received, hint: READ_HINTS.no_answer };
  }
  return { ...base, state: 'waiting', received_parts: received, hint: READ_HINTS.waiting };
}

function refusalHint({ detail }) {
  if (detail === 'paused_flood') return READ_HINTS.paused;
  if (detail === 'bad_calendar' || detail === 'bad_list') return READ_HINTS.bad_name;
  return READ_HINTS.refused;
}
