import { LocalStateError } from './config.js';

const step = 15 * 60;
export const DEFAULT_SLOTS = 5;
const minutes = value => /^(0|[1-9]\d{0,3})m$/.test(value) ? Number(value.slice(0, -1)) : NaN;
const clock = value => Number(value.slice(0, 2)) * 60 + Number(value.slice(3));

export function slotOptions(flags) {
  const duration = minutes(flags.duration), buffer = minutes(flags.buffer ?? '0m');
  const hours = /^([01]\d|2[0-3]):[0-5]\d-(?:([01]\d|2[0-3]):[0-5]\d|24:00)$/.test(flags.hours)
    ? flags.hours.split('-').map(clock) : [];
  const max = flags.max === undefined ? DEFAULT_SLOTS : /^[1-9]\d*$/.test(flags.max) ? Number(flags.max) : NaN;
  if (!(duration > 0 && duration <= 1440 && buffer >= 0 && buffer <= 1440 && hours[0] < hours[1] && Number.isSafeInteger(max))) {
    throw new LocalStateError('invalid_input', 'Use --duration 30m, --hours 09:00-17:00 and an optional --buffer 10m.', { detail: 'bad_hours' });
  }
  return { duration, buffer, hours, max, weekdays: flags.weekdays, tentative: flags['allow-tentative'], allDay: flags['all-day-blocks'] };
}

function localClock(timeZone) {
  const format = new Intl.DateTimeFormat('sv-SE', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZoneName: 'longOffset' });
  return seconds => {
    const parts = Object.fromEntries(format.formatToParts(seconds * 1000).map(p => [p.type, p.value]));
    const day = [parts.year, parts.month, parts.day].join('-'), time = parts.hour + ':' + parts.minute;
    return { day, minute: clock(time), stamp: day + 'T' + time + ':00' + (parts.timeZoneName.slice(3).replace('\u2212', '-') || 'Z') };
  };
}

export function freeSlots(answer, { duration, buffer, hours, max = DEFAULT_SLOTS, weekdays, tentative, allDay }) {
  const { from, to, tz, busy, all_day: days } = answer;
  if (answer.truncated) return { slots: [], empty_reason: 'truncated' };
  const valid = block => ['busy', 'tentative', 'unavailable'].includes(block?.kind);
  if (answer.truncated !== false || !Number.isSafeInteger(from) || !Number.isSafeInteger(to) || to <= from || to - from > 92 * 86400
    || typeof tz !== 'string' || !Array.isArray(busy) || !Array.isArray(days) || busy.length + days.length > 2000
    || !busy.every(b => valid(b) && Number.isSafeInteger(b.start_at) && Number.isSafeInteger(b.end_at) && b.start_at < b.end_at)
    || !days.every(d => valid(d) && /^\d{4}-\d\d-\d\d$/.test(d.date) && /^\d{4}-\d\d-\d\d$/.test(d.end_date) && d.date < d.end_date)) {
    throw new LocalStateError('inner_invalid', 'Incomplete busy answer.');
  }
  let local;
  try { local = localClock(tz); } catch { throw new LocalStateError('inner_invalid', 'Unknown calendar time zone.'); }
  const slots = [];
  let inHours = false;
  for (let start = Math.ceil(from / step) * step; start + duration * 60 <= to && slots.length < max; start += step) {
    const end = start + duration * 60, a = local(start), last = local(end - 1);
    if (weekdays && [0, 6].includes(new Date(a.day).getUTCDay())) continue;
    if (a.minute < hours[0] || a.minute >= hours[1] || a.day !== last.day || last.minute >= hours[1]) continue;
    inHours = true;
    if (start - buffer * 60 < from || end + buffer * 60 > to) continue;
    const overlaps = busy.filter(b => b.start_at < end + buffer * 60 && b.end_at > start - buffer * 60);
    for (const day of days) {
      if ((allDay || day.kind === 'unavailable') && day.date <= a.day && day.end_date > a.day) overlaps.push(day);
    }
    if (overlaps.some(b => !tentative || b.kind !== 'tentative')) continue;
    slots.push({ start: a.stamp, end: local(end).stamp, ...(overlaps.length && { over_tentative: true }) });
  }
  return slots.length ? { slots } : { slots, empty_reason: inHours ? 'window_full' : 'outside_hours' };
}
