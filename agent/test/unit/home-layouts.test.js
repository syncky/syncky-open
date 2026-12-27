import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseArgs } from '../../src/cli.js';
import { homeActionHint } from '../../src/error-guidance.js';
import { homeActionOutput, runHomeAction } from '../../src/home-action-results.js';
import { validHomeResult } from '../../src/home-cards.js';
import { homeCommand } from '../../src/home-command.js';
import { MAX_HOME_CHANGES } from '../../src/home-limits.generated.js';
import { updateHomeState } from '../../src/home-state.js';
import { createInbox } from '../../src/inbox.js';
import { activateResponseWaits, completeResponseWaits, responseCorrelations } from '../../src/response-waits.js';
import { validateSendInput } from '../../src/send.js';
import { keys, now, setup } from '../support/thin-transport.js';

const revision = 'A'.repeat(22);
const makeRequest = (args, readInput) => {
  const { positionals, flags } = parseArgs(['home', ...args]);
  return homeCommand(positionals, flags, readInput);
};
const commands = body => ({
  v: 1, type: 'commands', commands: [{ command_id: 'home-test', version: 1, op: 'action', type: 'home', ...body }],
});

test('Home commands submit the corresponding wire objects with an explicit request revision', async () => {
  const layoutName = 'é'.repeat(120) + ' '.repeat(20_000) + 'Focus';
  const cases = [
    [['layout', 'save', 'focus', '--name', layoutName], { op: 'layout_save', layout: 'focus', name: layoutName }],
    [['layout', 'set', 'focus', '--name', 'Focus', '--widgets', 'calendar:large,card:daily:expanded,card:status'],
      { op: 'layout_set', layout: 'focus', name: 'Focus',
        widgets: [{ widget: 'calendar', size: 'large' }, { widget: 'card:daily', size: 'expanded' }, { widget: 'card:status' }] }],
    [['layout', 'remove', 'focus'], { op: 'layout_remove', layout: 'focus' }],
    [['rule', 'set', 'morning', '--layout', 'focus', '--from', '07:00', '--days', 'mon,tue'],
      { op: 'rule_set', rule: 'morning', layout: 'focus', from: '07:00', days: ['mon', 'tue'] }],
    [['rule', 'remove', 'morning'], { op: 'rule_remove', rule: 'morning' }],
    [['schedule', 'on', '--default', 'focus'], { op: 'schedule', on: true, default: 'focus' }],
    [['schedule', 'off'], { op: 'schedule', on: false }],
    [['schedule', '--default', 'focus'], { op: 'schedule', default: 'focus' }],
    [['status'], { op: 'status' }],
  ];
  for (const [args, change] of cases) {
    const request = await makeRequest([...args, '--if-revision', revision, '--json']);
    assert.deepEqual(request.body, { changes: [change], if_revision: revision });
    assert.deepEqual(validateSendInput({ type: 'commands', innerText: JSON.stringify(commands(request.body)) }), { valid: true });
  }
  const body = { changes: cases.slice(0, 3).map(([, change]) => change), if_revision: revision };
  assert.deepEqual((await makeRequest(['apply', '--json', '-'], () => JSON.stringify(body))).body, body);
  assert.deepEqual((await makeRequest(['status'])).body, { changes: [{ op: 'status' }] });
});

test('a name made only of format characters and whitespace cannot be submitted as a layout name', async () => {
  for (const name of ['\uFEFF', '\u200F\u200B\u{E0001}\u00A0']) {
    await assert.rejects(makeRequest(['layout', 'save', 'focus', '--name', name]), { code: 'invalid_input' });
  }
});

test('both Home command forms report repeated source picks', async () => {
  for (const names of [['Family', 'Family']]) {
    const expected = { code: 'schema_invalid', detail: 'bad_sources' };
    await assert.rejects(makeRequest(['source', 'calendar', ...names.flatMap(name => ['--calendar', name])]), expected);
    const changes = [{ op: 'source', widget: 'calendar', calendars: names, target_set: '0'.repeat(32) }];
    for (const input of [changes, { changes }]) {
      const request = await makeRequest(['apply', '--json', '-'], () => JSON.stringify(input));
      assert.throws(() => validateSendInput({ type: 'commands', innerText: JSON.stringify(commands(request.body)) }), expected);
    }
  }
});

test('a Home source change naming many calendars is sent without a local count limit', async () => {
  const changes = [{ op: 'source', widget: 'calendar', calendars: Array.from({ length: 40 }, (_, i) => `Calendar ${i}`), target_set: '0'.repeat(32) }];
  const request = await makeRequest(['apply', '--json', '-'], () => JSON.stringify({ changes }));
  assert.deepEqual(validateSendInput({ type: 'commands', innerText: JSON.stringify(commands(request.body)) }), { valid: true });
});

test('a layout with more widgets than earlier phones allowed is sent', async () => {
  const widgets = Array.from({ length: 60 }, (_, i) => `card:tile-${i}`).join(',');
  const request = await makeRequest(['layout', 'set', 'focus', '--name', 'Focus', '--widgets', widgets, '--if-revision', revision]);
  assert.equal(request.body.changes[0].widgets.length, 60);
  assert.deepEqual(validateSendInput({ type: 'commands', innerText: JSON.stringify(commands(request.body)) }), { valid: true });
});

test('rule set refuses an out-of-range clock before sending', async () => {
  await assert.rejects(makeRequest(['rule', 'set', 'morning', '--layout', 'focus', '--from', '25:00']),
    { code: 'invalid_input' });
});

test('a later unknown_change ack uses the phone-update guidance for a layout request', async t => {
  const { home } = setup(t);
  const { member_id, pk: public_key } = keys.dev1;
  const request = await makeRequest(['layout', 'remove', 'focus', '--if-revision', revision]);
  const sent = commands(request.body);
  const at = now().getTime();
  updateHomeState(home, state => {
    const response_waits = responseCorrelations(sent, { member_id, public_key }, at);
    activateResponseWaits(state, [{ state: 'sent', sent_at: now().toISOString(), response_waits }], at);
  });
  updateHomeState(home, state => {
    completeResponseWaits(state, member_id, public_key, { v: 1, type: 'sync', acks: [{
      command_id: 'home-test', version: 1, status: 'rejected', reason: 'invalid', detail: 'unknown_change',
    }] }, at);
  });
  const result = await runHomeAction({ home }, 'home', { resultId: 'home-test' }, {}, { now });
  assert.equal(result.state, 'refused');
  assert.equal(result.hint, homeActionHint('home', 'unknown_change', { layoutRequest: true }));
  assert.notEqual(result.hint, homeActionHint('home', 'unknown_change'));
});

test('the status result exposes the snapshot and revision with zero change rows', () => {
  const home = { revision, tiles: [], showing: null, schedule: { on: false, default: null, rules: [] }, layouts: [] };
  const result = { v: 1, type: 'home_result', command_id: 'home-test', version: 1, decided: 'auto', results: [] };
  assert.equal(validHomeResult(result), false);
  assert.equal(validHomeResult({ ...result, home }), true);
  assert.equal(validHomeResult({ ...result, home: { ...home, goals: {} } }), false);
  const output = homeActionOutput({ state: 'applied', command_id: result.command_id, result, home });
  assert.deepEqual(JSON.parse(output.slice(output.indexOf('{'))).home, home);
});

test('a status snapshot accepts the truncated layout ID used in place of a legacy blank name', () => {
  const layout = 'layout'.repeat(6);
  const home = { revision, tiles: [], showing: null, schedule: { on: false, default: null, rules: [] },
    layouts: [{ layout, name: layout.slice(0, 24), widgets: [] }] };
  const result = { v: 1, type: 'home_result', command_id: 'home-test', version: 1, decided: 'auto', results: [], home };
  assert.equal(validHomeResult(result), true);
  for (const name of ['\uFEFF', '\u200B\u{E0001}\u00A0']) {
    assert.equal(validHomeResult({ ...result, home: { ...home, layouts: [{ layout, name, widgets: [] }] } }), false);
  }
});

test('a status snapshot keeps every live tile, layout, rule and widget the phone reports', () => {
  const tiles = Array.from({ length: 120 }, (_, i) => ({ widget: `card:tile-${i}`, size: 'expanded' }));
  const rule = { rule: 'morning', layout: 'focus', from: '07:00', days: ['mon'], enabled: false };
  const layouts = [{ layout: 'focus', name: 'Focus', widgets: [{ widget: 'calendar', size: 'large' }] }];
  const home = { revision, tiles, showing: null, schedule: { on: false, default: 'focus', rules: [rule] }, layouts };
  const result = { v: 1, type: 'home_result', command_id: 'home-test', version: 1, decided: 'auto', results: [], home };
  assert.equal(validHomeResult(result), true);
  const manyLayouts = Array.from({ length: 30 }, (_, i) => ({ layout: `l${i}`, name: `Layout ${i}`, widgets: tiles }));
  const manyRules = Array.from({ length: 40 }, (_, i) => ({ ...rule, rule: `r${i}` }));
  assert.equal(validHomeResult({ ...result, home: { ...home, layouts: manyLayouts, schedule: { ...home.schedule, rules: manyRules } } }), true);
  assert.equal(validHomeResult({ ...result, home: { ...home, schedule: { ...home.schedule, rules: [{ ...rule, enabled: true }] } } }), false);
});

test('a paused status read still uses the quota hint when looking up its result later', async t => {
  const { home } = setup(t);
  const { member_id, pk: public_key } = keys.dev1;
  const at = now().getTime();
  updateHomeState(home, state => {
    const sent = commands({ changes: [{ op: 'status' }] });
    const response_waits = responseCorrelations(sent, { member_id, public_key }, at);
    activateResponseWaits(state, [{ state: 'sent', sent_at: now().toISOString(), response_waits }], at);
  });
  updateHomeState(home, state => {
    completeResponseWaits(state, member_id, public_key, { v: 1, type: 'sync', acks: [{
      command_id: 'home-test', version: 1, status: 'rejected', reason: 'type_not_allowed', detail: 'paused',
    }] }, at);
  });
  const result = await runHomeAction({ home }, 'home', { resultId: 'home-test' }, {}, { now });
  assert.equal(result.state, 'refused');
  assert.equal(result.detail, 'paused');
  assert.equal(result.hint, homeActionHint('home', 'paused', { statusRequest: true }));
  assert.notEqual(result.hint, homeActionHint('home', 'paused'));
});

test('a refused batch prints all failed changes and guidance for each distinct reason', async t => {
  const { home } = setup(t);
  const { member_id, pk: public_key } = keys.dev1;
  const at = now().getTime();
  const sent = commands({ changes: [
    { op: 'add', widget: 'today' }, { op: 'move', widget: 'steps', first: true }, { op: 'add', widget: 'calories' },
  ] });
  const failed = { index: 1, reason: 'already_on_home' };
  const failures = [failed, { index: 2, reason: 'not_on_home' }, { index: 3, reason: failed.reason }];
  const reply = { v: 1, type: 'home_result', command_id: 'home-test', version: 1, failed, failures };
  updateHomeState(home, state => {
    const response_waits = responseCorrelations(sent, { member_id, public_key }, at);
    activateResponseWaits(state, [{ state: 'sent', sent_at: now().toISOString(), response_waits }], at);
    completeResponseWaits(state, member_id, public_key, { v: 1, type: 'sync', acks: [{
      command_id: 'home-test', version: 1, status: 'rejected', reason: 'invalid', detail: 'refused',
    }] }, at);
  });
  createInbox(home).append({ seq: 1, from: member_id, public_key, kind: 'data', type: reply.type,
    received_at: now().toISOString(), inner: reply });
  const result = await runHomeAction({ home }, 'home', { resultId: reply.command_id }, {}, { now });
  assert.equal(result.state, 'refused');
  const output = homeActionOutput(result);
  const printed = JSON.parse(output.slice(output.indexOf('{')));
  assert.deepEqual(printed.result, reply);
  assert.deepEqual(printed.hint.split('\n'), ['already_on_home', 'not_on_home'].map(reason => homeActionHint('home', reason)));

  for (const invalid of [
    [failed],
    [failed, { ...failures[1], index: failed.index }],
    [{ ...failed, reason: failures[1].reason }, failures[1]],
    [failed, failures[2], failures[1]],
    [failed, { ...failures[1], index: MAX_HOME_CHANGES + 1 }],
    [failed, { ...failures[1], reason: 'unexpected' }],
    [failed, { ...failures[1], reason: 'revision_required' }],
  ]) {
    assert.equal(validHomeResult({ ...reply, failures: invalid }), false);
  }
});
