#!/usr/bin/env node
import { existsSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const POLL_TIMING = ['last_poll_at', 'next_poll_at', 'last_ack_at', 'poll_retry_at', 'ack_retry_at', 'heartbeat_day', 'poll_retry_after_until', 'fast_poll'];

export function observableStatus(status) {
  const transport = Object.fromEntries(Object.entries(status.transport ?? {}).filter(([key]) => !POLL_TIMING.includes(key)));
  return JSON.stringify({ ...status, transport });
}

export async function createFixtureRuntime({ home, agentBin, clockStepMs, pollIntervalMs = 1000, useConfiguredCadence = false, onCycle, ...options }) {
  if (!Number.isSafeInteger(pollIntervalMs) || pollIntervalMs < 1 || pollIntervalMs > 1000) throw Error('invalid fixture poll interval');
  let offset = 0;
  if (clockStepMs !== undefined) {
    if (!Number.isSafeInteger(clockStepMs) || clockStepMs < 0) throw Error('invalid fixture clock step');
    options.now = () => new Date(Date.now() + offset);
    options.sleep = async ms => { await delay(Math.min(ms, 1000)); offset += clockStepMs; };
  }
  const bin = resolve(agentBin);
  const modules = bin.endsWith('.js')
    ? { 'runtime.js': await import(pathToFileURL(join(dirname(bin), '../src/runtime.js'))),
      'thin-poller.js': await import(pathToFileURL(join(dirname(bin), '../src/thin-poller.js'))) }
    : (await import(pathToFileURL(bin.endsWith('.mjs') ? bin : join(dirname(bin), 'syncky-agent.mjs')))).modules;
  const runtime = modules['runtime.js'].createRuntime({ ...options, home, flags: useConfiguredCadence ? {} : { 'poll-interval': '300' },
    createPoller: settings => modules['thin-poller.js'].createThinPoller({ ...settings,
      ...(!useConfiguredCadence && { schedulePoll: at => at + pollIntervalMs }),
      relay: { ...settings.relay, async getMessages(query, context) {
        onCycle?.();
        const requested = join(home, '.e2e-receive-pause'), paused = join(home, '.e2e-receive-paused');
        try {
          while (existsSync(requested)) {
            let nonce;
            try { nonce = readFileSync(requested); }
            catch (error) { if (error.code === 'ENOENT') break; throw error; }
            writeFileSync(paused, nonce, { mode: 0o600 });
            await delay(25, undefined, { signal: context?.signal });
          }
        } finally { rmSync(paused, { force: true }); }
        return settings.relay.getMessages(query, context);
      } } }) });
  if (new URL(runtime.config.relay_url).hostname !== '127.0.0.1') throw Error('receiver fixture requires loopback relay');
  return runtime;
}

async function main() {
  process.umask(0o077);
  const { values } = parseArgs({ options: { home: { type: 'string' }, 'agent-bin': { type: 'string' }, once: { type: 'boolean' }, 'clock-step-ms': { type: 'string' } } });
  let runtime, observed;
  process.stdout.on('error', error => { if (error.code !== 'EPIPE') throw error; });
  // One stdout line per observable change lets a waiting test wake on the agent instead of polling it.
  const onCycle = () => {
    const current = observableStatus(runtime.status());
    if (current !== observed) { observed = current; process.stdout.write('{"event":"changed"}\n'); }
  };
  runtime = await createFixtureRuntime({ home: values.home, agentBin: values['agent-bin'], onCycle,
    pollIntervalMs: process.env.SYNCKY_E2E_RECEIVE_POLL_MS === undefined ? undefined : Number(process.env.SYNCKY_E2E_RECEIVE_POLL_MS),
    clockStepMs: values['clock-step-ms'] === undefined ? undefined : Number(values['clock-step-ms']) });
  if (values.once) { await runtime.poller.once(); return; }
  const receiver = runtime.poller.start();
  const stop = () => { receiver.stop(); };
  process.once('SIGTERM', stop); process.once('SIGINT', stop);
  process.stderr.write(JSON.stringify({ event: 'receive_ready', hub_id: runtime.status().hub_id }) + '\n');
  try { process.exitCode = (await receiver.done).reason === 'invalid_token' ? 3 : 0; }
  finally { process.off('SIGTERM', stop); process.off('SIGINT', stop); }
}

export async function runFixture() {
  try { await main(); } catch (error) { process.stderr.write(JSON.stringify({ event: 'receiver_fixture_failed', code: error.code ?? error.name }) + '\n'); process.exitCode = 1; }
  process.exit(process.exitCode ?? 0);
}

if (process.argv[1] && existsSync(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  await runFixture();
}
