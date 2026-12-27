import assert from 'node:assert/strict';
import { test } from 'node:test';
import { freeSlots, slotOptions } from '../../src/calendar-slots.js';

const from = Date.parse('2027-01-04T08:00:00Z') / 1000;
const window = { tz: 'Europe/Vienna', from, to: from + 7200, truncated: false, busy: [], all_day: [] };
const options = flags => slotOptions({ hours: '09:00-11:00', duration: '30m', ...flags });

test('New York slot starts parse to the intended instant', () => {
  const start = Date.parse('2027-01-04T14:00:00Z');
  const answer = { ...window, tz: 'America/New_York', from: start / 1000, to: start / 1000 + 3600 };
  assert.equal(Date.parse(freeSlots(answer, options()).slots[0].start), start);
});

test('both buffers must fit inside the window the phone checked', () => {
  const answer = { ...window, to: from + 3600 };
  const result = freeSlots(answer, options({ buffer: '10m' }));
  assert.deepEqual(result.slots.map(s => s.start), ['2027-01-04T09:15:00+01:00']);
});

test('falling back into working hours cannot make a late start bookable', () => {
  const start = Date.parse('2027-10-31T02:45:00+02:00') / 1000;
  const answer = { ...window, from: start, to: start + 1800 };
  assert.deepEqual(freeSlots(answer, options({ hours: '02:00-02:30' })).slots, []);
});

test('slots and buffers may touch either rounded edge but cannot overlap', () => {
  const answer = { ...window, busy: [{ start_at: from + 2700, end_at: from + 3600, kind: 'busy' }] };
  assert.deepEqual(freeSlots(answer, options()).slots.map(s => s.start), [
    '2027-01-04T09:00:00+01:00', '2027-01-04T09:15:00+01:00', '2027-01-04T10:00:00+01:00',
    '2027-01-04T10:15:00+01:00', '2027-01-04T10:30:00+01:00',
  ]);
  const wider = { ...answer, from: from - 1800 };
  assert.deepEqual(freeSlots(wider, options({ buffer: '15m' })).slots.map(s => s.start), [
    '2027-01-04T09:00:00+01:00', '2027-01-04T10:15:00+01:00',
  ]);
  assert.deepEqual(freeSlots(wider, options({ buffer: '16m' })).slots, []);
});

test('exact busy times from an older phone are searched as sent, not rounded again', () => {
  const answer = { ...window, busy: [{ start_at: from + 1500, end_at: from + 2400, kind: 'busy' }] };
  assert.deepEqual(freeSlots(answer, options({ duration: '20m' })).slots.map(s => s.start), [
    '2027-01-04T09:00:00+01:00', '2027-01-04T09:45:00+01:00', '2027-01-04T10:00:00+01:00',
    '2027-01-04T10:15:00+01:00', '2027-01-04T10:30:00+01:00',
  ]);
});

test('working hours use the phone zone and buffer both sides of timed events', () => {
  const answer = { ...window, to: window.to + 600, busy: [{ start_at: from + 1800, end_at: from + 3600, kind: 'busy' }] };
  const result = freeSlots(answer, options({ buffer: '10m', weekdays: true }));
  assert.deepEqual(result.slots.map(s => s.start), ['2027-01-04T10:15:00+01:00', '2027-01-04T10:30:00+01:00']);
  assert.equal(freeSlots(answer, options({ hours: '12:00-15:00' })).empty_reason, 'outside_hours');
  assert.throws(() => options({ hours: undefined }));
});

test('tentative time needs an explicit override and unavailable days always block', () => {
  const answer = { ...window, busy: [{ start_at: from, end_at: window.to, kind: 'tentative' }] };
  assert.equal(freeSlots(answer, options()).empty_reason, 'window_full');
  const result = freeSlots(answer, options({ 'allow-tentative': true }));
  assert.equal(result.slots.length, 5);
  assert.ok(result.slots.every(s => s.over_tentative));
  const day = { date: '2027-01-04', end_date: '2027-01-05', kind: 'busy' };
  const allDay = { ...window, all_day: [day] };
  assert.equal(freeSlots(allDay, options()).slots.length, 5);
  assert.equal(freeSlots(allDay, options({ 'all-day-blocks': true })).empty_reason, 'window_full');
  day.kind = 'unavailable';
  assert.equal(freeSlots(allDay, options()).empty_reason, 'window_full');
  assert.deepEqual(freeSlots({ ...window, truncated: true }, options()).slots, []);
});

test('read free returns more slots than the default when --max asks for them and refuses a non-positive --max', () => {
  const day = { ...window, to: from + 10 * 3600 };
  const hours = '09:00-19:00';
  assert.equal(freeSlots(day, options({ hours })).slots.length, 5);
  assert.equal(freeSlots(day, options({ hours, max: '30' })).slots.length, 30);
  for (const max of ['0', '-1', 'many']) assert.throws(() => options({ max }), { detail: 'bad_hours' });
});
