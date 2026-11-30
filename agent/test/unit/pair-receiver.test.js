import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { readHomeState } from '../../src/home-state.js';
import { readPairingFile } from '../../src/pairing.js';
import { createFakePhone, sevenDaysOfStepsAndHeartRate } from '../support/fake-phone.js';
import { runCli, tempHome, waitFor } from '../support/helpers.js';
import { startRelayDouble } from '../support/relay-double.js';

test('a receiver started after default v3 pair confirms the phone and stores its first sync', { timeout: 10000 }, async t => {
  const { home, cleanup } = tempHome();
  let at = Date.now();
  const relay = await startRelayDouble({ inProcess: true, invite: null, pairLinks: true, now: () => at });
  t.after(() => { relay.stop(); cleanup(); });
  const run = (args, options) => runCli(['--home', home, ...args], { now: () => new Date(at), fetch: relay.fetch, ...options });
  assert.equal((await run(['init', '--name', 'Test agent', '--relay', relay.url])).code, 0);

  let waiterArgs;
  const pair = await run(['pair'], { spawn: (_node, args) => {
    waiterArgs = args.slice(3);
    return { once() {}, unref() {} };
  } });
  assert.equal(pair.code, 0);
  const pending = readPairingFile(home);
  assert.equal(new URLSearchParams(new URL(pending.uri).hash.slice(1)).get('v'), '3');
  assert.ok(pair.stdout.includes(pending.short_uri));
  const code = pair.stdout.match(/^Pairing code .*: (.+)$/m)[1].split(' ').at(-1);

  const controller = new AbortController();
  const firstPoll = relay.gateNext('getMessages');
  const receiver = run(['receive'], { signal: controller.signal, sleep: async ms => {
    at += ms;
    await delay(1);
  } });
  try {
    await Promise.race([firstPoll.entered, receiver.then(() => assert.fail('receiver stopped before its first poll'))]);
    assert.deepEqual(waiterArgs, ['pair-waiter', pending.pairing_id]);
    const waiter = await run(waiterArgs);
    assert.equal(waiter.code, 0);
    assert.equal(waiter.stderr, '');

    const phone = createFakePhone({ relayUrl: relay.url, fetch: relay.fetch });
    await phone.pair(pending.short_uri);
    await phone.sendPairPick(code);
    firstPoll.release();
    await waitFor(async () => {
      await phone.fetchCommands();
      return phone.controlReceived.some(message => message.type === 'confirmed');
    }, { what: 'the receiver to confirm the phone' });
    assert.equal(readHomeState(home).members[phone.memberId].confirmation_method, 'pick');

    const [sample] = sevenDaysOfStepsAndHeartRate({ now: new Date(at), days: 1 });
    await phone.sendSync({ samples: [sample] });
    await waitFor(async () => {
      const inbox = await run(['inbox', '--type', 'sync', '--member', phone.memberId, '--limit', '1']);
      assert.equal(inbox.code, 0, inbox.stderr);
      return JSON.parse(inbox.stdout).records[0]?.inner.samples[0]?.uuid === sample.uuid;
    }, { what: "the phone's first Health record in the inbox" });
  } finally {
    firstPoll.release();
    controller.abort();
    assert.equal((await receiver).code, 0);
  }
});
