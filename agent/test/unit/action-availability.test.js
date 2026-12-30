import assert from 'node:assert/strict';
import { test } from 'node:test';
import { validActionTargets, validCardLive, validReadTargets } from '../../src/action-availability.js';

test('a phone that allows more than 32 calendars or lists still has its targets accepted', () => {
  const allowed = Array.from({ length: 40 }, (_, i) => `Calendar ${i}`), set = 'a'.repeat(32);
  assert.equal(validActionTargets({ calendar_event: { allowed, default: allowed[0], set } }), true);
  assert.equal(validReadTargets({ calendar_read: { allowed, set } }), true);
  assert.equal(validReadTargets({ calendar_read: { allowed: [], set } }), false);
});

test('a report with names of a later version is kept, and a broken one is not', () => {
  assert.equal(validCardLive({ state: 'on', blocks: ['image', 'hologram'], events: true, images: ['data'], video: ['rtmp'], later: 1 }), true);
  assert.equal(validCardLive({ state: 'quick_connection_off' }), true);
  assert.equal(validCardLive({ blocks: ['image'] }), false);
  assert.equal(validCardLive({ state: 'on', video: 'hls' }), false);
});
