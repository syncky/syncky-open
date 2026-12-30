import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { claimServiceNotice, recordServiceNotice } from '../../src/service-notices.js';
import { setup, now } from '../support/thin-transport.js';

const notice = { kind: 'terms', id: 'terms-1' };

test('a service notice is announced once and an idle check takes no home lock', t => {
  const { home } = setup(t), locks = t.mock.method(fs, 'mkdirSync');
  assert.equal(claimServiceNotice(home), undefined);
  assert.equal(locks.mock.callCount(), 0);
  recordServiceNotice(home, notice, now().toISOString());
  assert.equal(claimServiceNotice(home), notice.id);
  locks.mock.resetCalls();
  assert.equal(claimServiceNotice(home), undefined);
  assert.equal(locks.mock.callCount(), 0);
});

test('a service notice that another process announces just before the lock is not announced again', t => {
  const { home } = setup(t), mkdir = fs.mkdirSync;
  recordServiceNotice(home, notice, now().toISOString());
  let other;
  t.mock.method(fs, 'mkdirSync', (...args) => {
    if (other === undefined) { other = null; other = claimServiceNotice(home); }
    return mkdir(...args);
  });
  assert.equal(claimServiceNotice(home), undefined);
  assert.equal(other, notice.id);
});

test('an idle check still reports a corrupt notice file', t => {
  const { home } = setup(t);
  fs.writeFileSync(`${home}/service-notices.json`, '{"announced":1}', { mode: 0o600 });
  assert.throws(() => claimServiceNotice(home), { code: 'corrupt_state' });
});
