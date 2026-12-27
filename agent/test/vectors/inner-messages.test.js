import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadVectors } from '../../src/protocol-files.js';
import { parseRawInner } from '../../src/thin-transport.js';
import { createValidator } from '../support/validator.js';

const { cases } = loadVectors('inner-messages');
const validator = await createValidator();
test('notification vectors distinguish raw forwarding, schema validation and phone outcomes', () => {
  const valid = cases.find(c => c.name === 'commands_notification_action');
  const malformed = cases.find(c => c.name === 'commands_notification_malformed_fields_kept');
  const outcomes = cases.find(c => c.name === 'sync_ack_notification_outcomes');
  const file = 'inner-commands.schema.json';
  assert.equal(validator.validate(file, 'commands', parseRawInner(valid.json).inner).ok, true);
  const { inner, innerText } = parseRawInner(malformed.json);
  assert.equal(innerText, malformed.json);
  assert.deepEqual(malformed.dropped, []);
  assert.deepEqual(malformed.normalized, inner);
  assert.equal(validator.validate(file, 'commands', inner).ok, false);
  assert.deepEqual(parseRawInner(outcomes.json).inner.acks, [
    { command_id: 'notice', version: 1, status: 'rejected', reason: 'type_not_allowed', detail: 'action_off' },
    { command_id: 'notice', version: 2, status: 'applied' },
  ]);
});

test('generated access replies cover filtering, amendments, canonical unions and both caps', () => {
  for (const name of ['filtered', 'filtered_write', 'merged_empty', 'merged_filtered', 'resolved_filtered',
    'resolved_merged', 'resolved_old_refusal', 'expired_merged', 'daily_ceiling', 'amendment_limit', 'pending_limit']) {
    assert.ok(cases.some(c => c.name === `system_access_reply_${name}` && c.normalized), name);
  }
});
for (const c of cases) test(`raw inner transport: ${c.name}`, () => {
  let json;
  try { json = JSON.parse(c.json); } catch {}
  if (!json || Array.isArray(json) || typeof json.type !== 'string') {
    assert.throws(() => parseRawInner(c.json), { code: 'inner_invalid' }); return;
  }
  const result = parseRawInner(c.json);
  assert.deepEqual(result.inner, json); assert.equal(result.innerText, c.json);
  if (c.normalized) {
    const type = c.normalized.type;
    const schema = type === 'sync' ? 'inner-sync.schema.json' : type === 'commands' ? 'inner-commands.schema.json' : type === 'diagnostics' ? 'inner-diagnostics.schema.json' : 'inner-system.schema.json';
    if ((type === 'sync' && typeof c.normalized.device === 'string') || type === 'diagnostics' || (c.kind === 'control' && type !== 'future_notice')) assert.equal(validator.validate(schema, type, c.normalized).ok, true, c.name);
  }
});
