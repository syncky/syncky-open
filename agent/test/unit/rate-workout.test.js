import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import Ajv from 'ajv/dist/2020.js';
import { sendRating } from '../../src/rate-workout.js';

const WORKOUT = '6F1D2C3B-4A59-4E68-9B7C-8D9EAFB0C1D2';
const ACTIVITY = '0A1B2C3D-4E5F-4061-8273-8495A6B7C8D9';
const schema = JSON.parse(fs.readFileSync(new URL('../../../protocol/schemas/inner-commands.schema.json', import.meta.url)));
const ajv = new Ajv({ strict: false, validateFormats: false }).addSchema(schema);
const commands = ajv.getSchema(`${schema.$id}#/$defs/commands`);
const serverCommands = ajv.getSchema(`${schema.$id}#/$defs/server_commands`);

test('a rating is one workout_effort_score write aimed at the workout, returned with its command id for the reply', async () => {
  const sends = [];
  const receipt = await sendRating(async args => { sends.push(args); return { msg_id: 'm', state: 'sent' }; },
    { workout_id: WORKOUT, score: 7, to: 'm_dev_1' }, () => 'id-1');

  assert.deepEqual(receipt, { command_id: 'rate_id-1', version: 1, msg_id: 'm', state: 'sent' });
  assert.deepEqual(sends, [{ type: 'commands', to: 'm_dev_1', inner: { v: 1, type: 'commands', commands: [
    { command_id: 'rate_id-1', version: 1, op: 'write', type: 'workout_effort_score', value: 7, workout: WORKOUT },
  ] } }]);
  assert.equal(commands(sends[0].inner), true, JSON.stringify(commands.errors));
});

test('a retry that replaces an earlier rating of one activity keeps the caller command id and version', async () => {
  let inner;
  await sendRating(async args => { inner = args.inner; return {}; },
    { workout_id: WORKOUT, activity_id: ACTIVITY, score: 9, replace: true, command_id: 'rate-run', version: 2 });

  assert.deepEqual(inner.commands[0], { command_id: 'rate-run', version: 2, op: 'write', type: 'workout_effort_score', value: 9,
    workout: WORKOUT, activity: ACTIVITY, replace: true });
  assert.equal(commands(inner), true, JSON.stringify(commands.errors));
});

test('the schema refuses a rating with an interval and keeps ratings out of own-server replies', () => {
  const rating = { command_id: 'c', version: 1, op: 'write', type: 'workout_effort_score', value: 7, workout: WORKOUT };
  const interval = { start: '2026-11-05T12:00:00Z', end: '2026-11-05T12:00:00Z' };
  assert.equal(commands({ v: 1, type: 'commands', commands: [{ ...rating, ...interval }] }), false);
  assert.equal(commands({ v: 1, type: 'commands', commands: [{ ...rating, ...interval, unit: 'appleEffortScore' }] }), false);
  assert.equal(commands({ v: 1, type: 'commands', commands: [{ ...rating, value: 7.5 }] }), false);
  assert.equal(serverCommands({ v: 1, type: 'commands', commands: [rating] }), false);
});
