import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readProblem } from '../../src/read-actions.js';

test('a calendar read far in the past or future is sent while the period stays within 92 days', () => {
  const start = Math.floor(Date.parse('2031-06-01T00:00:00Z') / 1000);
  assert.equal(readProblem({ kind: 'calendar', from: start, until: start + 7 * 86400 }), null);
  assert.equal(readProblem({ kind: 'busy', from: 86400, until: 2 * 86400 }), null);
  assert.equal(readProblem({ kind: 'calendar', from: start, until: start + 93 * 86400 }), 'bad_range');
});
