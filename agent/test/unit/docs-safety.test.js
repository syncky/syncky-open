import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { Readable } from 'node:stream';
import { commandNames, parseArgs } from '../../src/cli.js';
import { agentHome, LOCAL_STATE_ERROR_CODES, loadConfig, PRODUCTION_RELAY_URL, relayOrigin } from '../../src/config.js';
import { ERROR_GUIDANCE } from '../../src/error-guidance.js';
import { HOME_TOOLS, MCP_ERROR_CODES, TOOLS } from '../../src/mcp.js';
import { loadJson, loadSchemas, loadVectors } from '../../src/protocol-files.js';
import { createLocalValidator } from '../../src/send.js';
import { bundledSkillPaths, commandLines, exampleClock, expectedDisabledTools, fragmentCount, offlineSkill, readAgentFile, readOnlyConfigFindings,
  referencedCommands, referencedTools, safetyFragment, sections, sendPayloads, shellWords, tableRows } from '../../scripts/published-docs.mjs';
import { runCli, tempHome } from '../support/helpers.js';
import { startRelayDouble } from '../support/relay-double.js';

const root = fileURLToPath(new URL('../../', import.meta.url));
const markdown = dir => readdirSync(join(root, dir)).filter(name => name.endsWith('.md')).map(name => join(dir, name));
const docs = Object.fromEntries([...['.', 'docs', 'cookbook', 'skills'].flatMap(markdown), ...bundledSkillPaths]
  .map(name => [name, readAgentFile(name)]));
const recipes = Object.entries(docs).filter(([name]) => name.startsWith('cookbook/'));

test('agent documents never contain credentials or vector private keys', () => {
  const material = Object.values(loadVectors('keys')).flatMap(v => [v?.sk, v?.ikm]).filter(v => typeof v === 'string');
  assert.ok(material.length >= 4);
  assert.ok(Object.keys(docs).includes('SETUP.md') && recipes.length > 0);
  for (const [name, text] of Object.entries(docs)) {
    assert.doesNotMatch(text, /sk_hub_[\w-]{22}_[\w-]{40}|whsec_[\w-]{43}|pt_[\w-]{43}|(?<![a-f0-9])[a-f0-9]{64}(?![a-f0-9])/i, name);
    for (const key of material) assert.ok(!text.includes(key), name);
  }
});

test('every JSON payload a recipe tells an agent to send passes the local schema check', () => {
  const validate = createLocalValidator(loadSchemas());
  let checked = 0;
  for (const [name, text] of recipes) {
    for (const match of text.matchAll(/syncky send --type (\w+) --json - <<'JSON'\n([^]*?)\nJSON/g)) {
      const payload = JSON.parse(match[2]);
      validate(payload);
      assert.equal(payload.type, match[1], name);
      if (name === 'cookbook/leave-on-time.md') for (const command of payload.commands) assert.equal(command.op, 'action', name);
      checked++;
    }
  }
  assert.ok(checked > recipes.length, `${checked} payloads`);
});

const SKILL_PATH = 'skills/syncky/SKILL.md';
const sourceSkill = docs[SKILL_PATH];
const sorted = list => [...list].sort();
const sameSet = (a, b) => JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));

test('the read-only MCP configuration in SETUP leaves no state-changing tool enabled', () => {
  const setup = docs['SETUP.md'], disabled = expectedDisabledTools();
  assert.ok(disabled.length > 0);
  assert.deepEqual(readOnlyConfigFindings(setup), []);
  for (const tool of disabled) {
    const loosened = setup.replace(/^(disabled_tools = ).*$/m, (_, key) => key + JSON.stringify(disabled.filter(name => name !== tool)));
    assert.notEqual(loosened, setup);
    assert.notDeepEqual(readOnlyConfigFindings(loosened), [], `${tool} enabled`);
  }
  const relativeHome = [setup, '```toml', '[mcp_servers.syncky.env]', 'SYNCKY_AGENT_HOME = "~/.syncky-agent"', '```', ''].join('\n');
  assert.notDeepEqual(readOnlyConfigFindings(relativeHome), [], 'custom home that the client will not expand');
  const newMutatingTool = [...TOOLS, { name: 'syncky_forget', annotations: { readOnlyHint: false } }];
  assert.notDeepEqual(readOnlyConfigFindings(setup, { tools: newMutatingTool }), [], 'a new state-changing tool left enabled');
});

const RECIPE_SCOPES = {
  'cookbook/weight.md': { read: ['body_mass'], write: ['body_mass'], sends: ['access_request'], commands: [] },
  'cookbook/calories.md': { read: ['active_energy_burned', 'dietary_carbohydrates', 'dietary_energy_consumed', 'dietary_fat_total', 'dietary_protein'],
    write: ['dietary_carbohydrates', 'dietary_energy_consumed', 'dietary_fat_total', 'dietary_protein'], sends: ['access_request', 'commands'],
    commands: ['dietary_carbohydrates', 'dietary_energy_consumed', 'dietary_fat_total', 'dietary_protein'] },
  'cookbook/workouts.md': { read: ['heart_rate', 'heart_rate_variability_sdnn', 'resting_heart_rate', 'workout'], write: [], sends: ['access_request'], commands: [] },
  'cookbook/workout-effort.md': { read: ['workout', 'workout_effort_score'], write: ['workout_effort_score'], sends: ['access_request', 'commands'], commands: ['workout_effort_score'] },
  'cookbook/leave-on-time.md': { read: [], write: [], actions: ['location_request', 'notification', 'question'], sends: ['commands'],
    commands: ['location_request', 'notification', 'question'] },
};
const catalog = loadJson('types.json'), unitFamilies = loadJson('units.json').families;
const catalogType = name => name === 'workout' ? { name, ...catalog.workout } : catalog.types.find(type => type.name === name);
const inBase = (value, unit) => {
  for (const family of unitFamilies) {
    const entry = family.units.find(candidate => candidate.unit === unit);
    if (entry) return { family: family.name, value: value * entry.factor + entry.offset };
  }
  return null;
};

function recipeFindings(text, scope) {
  const found = [], validate = createLocalValidator(loadSchemas());
  const rows = tableRows(text).filter(row => row.length === 4 && /^`[a-z_]+`$/.test(row[0]));
  const typeOf = row => row[0].slice(1, -1), yes = cell => /^Yes\b/.test(cell);
  if (!sameSet(rows.filter(row => yes(row[1])).map(typeOf), scope.read)) found.push('readable types in the table differ from the recipe scope');
  if (!sameSet(rows.filter(row => yes(row[2])).map(typeOf), scope.write)) found.push('written types in the table differ from the recipe scope');
  for (const row of rows) {
    const type = catalogType(typeOf(row));
    if (!type) { found.push(`${typeOf(row)} is not in the catalog`); continue; }
    if (yes(row[2]) && type.write !== true) found.push(`${type.name} is not writable in the catalog`);
    if (type.unit && row[3] !== '`' + type.unit + '`') found.push(`${type.name} unit differs from the catalog`);
  }
  const payloads = sendPayloads(text);
  if (!sameSet([...new Set(payloads.map(({ type }) => type))], scope.sends)) found.push('the recipe lacks an example it needs or sends an unexpected kind');
  const commandTypes = payloads.filter(({ type }) => type === 'commands').flatMap(({ payload }) => payload.commands.map(command => command.type));
  if (!sameSet(commandTypes, scope.commands)) found.push('the command examples differ from the recipe\'s complete command set');
  const requests = [];
  for (const { type, payload } of payloads) {
    try { validate(payload); } catch { found.push(`${type} example fails the local schema`); }
    if (type !== 'access_request') continue;
    for (const side of ['read', 'write']) if (JSON.stringify(payload[side]) !== JSON.stringify(sorted(new Set(payload[side])))) found.push(`${side} list is not sorted and unique`);
    const ttl = Date.parse(payload.expires_at) - Date.parse(payload.created_at);
    if (!(ttl > 0 && ttl <= 86400000)) found.push('access request lifetime outside (0, 24 h]');
    requests.push(JSON.stringify({ read: sorted(payload.read), write: sorted(payload.write) }));
  }
  const wanted = !scope.sends.includes('access_request') ? []
    : [{ read: sorted(scope.read), write: [] }, ...(scope.write.length ? [{ read: sorted(scope.read), write: sorted(scope.write) }] : [])].map(item => JSON.stringify(item));
  if (!sameSet(requests, wanted)) found.push('access requests differ from one read-only request plus one exact writing request');
  const clock = exampleClock(text), ids = new Set();
  const calendar = commandLines(text).map(line => parseArgs(shellWords(line).slice(1))).find(({ command, positionals }) => command === 'read' && positionals[0] === 'calendar');
  const window = calendar && { from: Date.parse(calendar.flags.from), until: Date.parse(calendar.flags.until) };
  if (clock?.dayStart !== undefined && !(clock.dayStart <= clock.now && clock.now < clock.dayEnd)) found.push('the example now lies outside its own day');
  for (const { type, payload } of payloads) {
    if (type !== 'commands') continue;
    for (const command of payload.commands) {
      if (ids.has(command.command_id)) found.push(`duplicate command_id ${command.command_id}`);
      ids.add(command.command_id);
      if (command.op === 'action') {
        if (!scope.actions?.includes(command.type)) found.push(`action ${command.type} outside the recipe scope`);
        if (command.deliver_at !== undefined && !(command.deliver_at < command.expires_at)) found.push(`${command.command_id} expires before delivery`);
        if (command.deliver_at !== undefined && window && !(window.from <= command.deliver_at * 1000 && command.expires_at * 1000 <= window.until)) found.push(`${command.command_id} falls outside the example day`);
        continue;
      }
      if (!scope.write.includes(command.type)) found.push(`writes ${command.type} outside the recipe scope`);
      const type = catalogType(command.type);
      if (type?.write !== true) { found.push(`${command.type} is not writable in the catalog`); continue; }
      const value = inBase(command.value, command.unit ?? type.unit), min = inBase(type.min, type.unit), max = inBase(type.max, type.unit);
      if (!value || value.family !== min?.family) found.push(`${command.command_id} unit is outside the catalog unit family`);
      else if (value.value < min.value || value.value > max.value) found.push(`${command.command_id} value is outside the catalog bounds`);
      if (command.start === undefined && command.end === undefined) continue;
      const start = Date.parse(command.start), end = Date.parse(command.end);
      if (!clock) { found.push(`${command.command_id} has times but the recipe states no example now`); continue; }
      if (!(start <= end)) found.push(`${command.command_id} ends before it starts`);
      if (end > clock.now) found.push(`${command.command_id} ends after the example now`);
      if (end - start > type.max_span_s * 1000) found.push(`${command.command_id} spans more than the catalog allows`);
      if (clock.dayStart !== undefined && (start < clock.dayStart || end >= clock.dayEnd)) found.push(`${command.command_id} leaves the example day`);
    }
  }
  return found;
}

test('each cookbook recipe requests and writes exactly its own Health scope, with catalog units, bounds and times', () => {
  assert.deepEqual(recipes.map(([name]) => name).filter(name => name !== 'cookbook/README.md').sort(), Object.keys(RECIPE_SCOPES).sort(), 'a recipe without a declared scope');
  for (const [name, scope] of Object.entries(RECIPE_SCOPES)) assert.deepEqual(recipeFindings(docs[name], scope), [], name);
});

const sendBlock = /syncky send --type (\w+) --json - <<'JSON'\n([\s\S]*?)\nJSON/g;
const editPayloads = (text, edit) => text.replace(sendBlock, (block, type, json) => {
  const payload = edit(JSON.parse(json), type);
  return payload === null ? '' : `syncky send --type ${type} --json - <<'JSON'\n${JSON.stringify(payload)}\nJSON`;
});
const editCommands = (text, edit) => editPayloads(text, (payload, type) => type === 'commands' ? edit(payload) : payload);
const editRequests = (text, edit) => editPayloads(text, (payload, type) => type === 'access_request' ? edit(payload) : payload);
const unitOf = command => command.unit ?? catalogType(command.type).unit;
const otherFamilyUnit = unit => unitFamilies.find(family => !family.units.some(entry => entry.unit === unit)).units[0].unit;
const unrelatedWritable = name => catalog.types.find(type => type.write === true && !RECIPE_SCOPES[name].read.includes(type.name)).name;
const RECIPE_MUTATIONS = [
  ['cookbook/calories.md', 'table and request widen together', text => text
    .replace(/^(\| `active_energy_burned` \|.*)$/m, '$1\n| `dietary_water` | Yes | Yes | `mL` |').replaceAll('"dietary_protein"]', '"dietary_protein","dietary_water"]')],
  ['cookbook/calories.md', 'duplicate command id', text => editCommands(text, payload => {
    payload.commands[1].command_id = payload.commands[0].command_id;
    return payload;
  })],
  ['cookbook/calories.md', 'daily total ends after the example now', text => editCommands(text, payload => {
    for (const command of payload.commands) command.end = new Date(exampleClock(text).now + 3_600_000).toISOString();
    return payload;
  })],
  ['cookbook/calories.md', 'a nutrient written in another unit family', text => editCommands(text, payload => {
    payload.commands[0].unit = otherFamilyUnit(unitOf(payload.commands[0]));
    return payload;
  })],
  ['cookbook/calories.md', 'the final nutrient write dropped', text => editCommands(text, payload => ({ ...payload, commands: payload.commands.slice(0, -1) }))],
  ['cookbook/calories.md', 'read-only example missing', text => editRequests(text, payload => payload.write.length ? payload : null)],
  ['cookbook/weight.md', 'writing request widened to an unrelated writable type', text => editRequests(text, payload =>
    payload.write.length ? { ...payload, write: sorted([...payload.write, unrelatedWritable('cookbook/weight.md')]) } : payload)],
  ['cookbook/workouts.md', 'read-only recipe asks to write', text => editRequests(text, payload => ({ ...payload, write: [payload.read[0]] }))],
  ['cookbook/workout-effort.md', 'effort score above the catalog bound', text => editCommands(text, payload => {
    for (const command of payload.commands) command.value = catalogType(command.type).max + 1;
    return payload;
  })],
  ['cookbook/leave-on-time.md', 'notice delivered after it expires', text => editCommands(text, payload => {
    for (const command of payload.commands) if (command.deliver_at !== undefined) command.deliver_at = command.expires_at + 1;
    return payload;
  })],
  ['cookbook/leave-on-time.md', 'the question example dropped', text => editCommands(text, payload =>
    payload.commands.some(command => command.type === 'question') ? null : payload)],
];

test('the recipe checker rejects widened, duplicated, mis-timed and incomplete recipes', () => {
  for (const [name, failure, mutate] of RECIPE_MUTATIONS) {
    const mutated = mutate(docs[name]);
    assert.notDeepEqual(sendPayloads(mutated).map(({ payload }) => payload), sendPayloads(docs[name]).map(({ payload }) => payload), failure);
    assert.notDeepEqual(recipeFindings(mutated, RECIPE_SCOPES[name]), [], failure);
  }
});

test('every published copy of the agent rules opens its section with the shared safety fragment byte for byte', async t => {
  const fragment = safetyFragment(), tmp = tempHome(); t.after(tmp.cleanup);
  const served = await runCli(['--home', tmp.home, 'skill', '--json']);
  assert.equal(served.code, 0);
  const variants = { source: sourceSkill, pointer: docs['skills/pointer.md'], offline: offlineSkill(), served: JSON.parse(served.stdout).skill };
  for (const [name, text] of Object.entries(variants)) {
    assert.equal(fragmentCount(text, fragment), 1, `${name}: fragment missing, changed or repeated`);
    const section = sections(text).find(({ body }) => body.includes(fragment));
    assert.ok(section, `${name}: fragment split across sections`);
    assert.ok(section.body.replace(/^\n+/, '').startsWith(fragment), `${name}: fragment is not first in its section`);
  }
  const dropped = sourceSkill.replace(fragment.split('\n')[1] + '\n', '');
  assert.equal(fragmentCount(dropped, fragment), 0, 'a copy that lost a rule still passes');
});

test('operator guides name only current CLI commands and MCP tools, and the reference explains every error code the agent returns', () => {
  const guides = { ...docs, ...Object.fromEntries(markdown('docs/actions').map(name => [name, readAgentFile(name)])),
    'clawhub/SKILL.md': readAgentFile('clawhub/SKILL.md') };
  const known = commandNames(), tools = [...TOOLS, ...HOME_TOOLS].map(({ name }) => name);
  let referenced = 0;
  for (const [name, text] of Object.entries(guides)) {
    const commands = referencedCommands(text);
    referenced += commands.length;
    assert.deepEqual(commands.filter(command => !known.includes(command)), [], `${name}: retired or unknown CLI command`);
    assert.deepEqual(referencedTools(text).filter(tool => !tools.includes(tool)), [], `${name}: unknown MCP tool`);
  }
  assert.ok(referenced > Object.keys(guides).length);
  const retired = ['Run `syncky samples --limit 5`, then `npx -y @syncky/agent@1.0.0 export`.', 'Call `syncky_write`.'].join('\n');
  assert.deepEqual(referencedCommands(retired), ['export', 'samples']);
  assert.deepEqual(referencedTools(retired), ['syncky_write']);
  const meanings = new Map(tableRows(docs['docs/REFERENCE.md']).map(row => [row[0], row[1]]));
  for (const code of new Set([...Object.keys(ERROR_GUIDANCE), ...MCP_ERROR_CODES, ...LOCAL_STATE_ERROR_CODES])) {
    assert.ok(meanings.get('`' + code + '`'), `${code} has no reference row with a cause and action`);
  }
});

test('the invalid_token recovery recipes register a fresh home on the saved relay and repoint receive and MCP to it despite conflicting settings', async t => {
  const invite = 'recovery-fixture', tmp = tempHome(), relay = await startRelayDouble({ invite });
  t.after(async () => { await relay.stop(); tmp.cleanup(); });
  const outside = [];
  const fetchLocal = (url, options) => {
    if (new URL(url).origin !== relay.url) {
      outside.push(new URL(url).origin);
      throw new Error('request outside the fixture relay');
    }
    return fetch(url, options);
  };
  const old = join(tmp.root, 'old home');
  assert.equal((await runCli(['--home', old, 'init', '--name', 'Old', '--relay', relay.url], { env: { SYNCKY_INVITE: invite }, fetch: fetchLocal })).code, 0);
  const snapshot = () => Object.fromEntries(readdirSync(old, { recursive: true }).sort().filter(file => statSync(join(old, file)).isFile()).map(file => [file, readFileSync(join(old, file)).toString('base64')]));
  const before = snapshot();
  const env = { SYNCKY_AGENT_HOME: old, SYNCKY_RELAY_URL: 'https://conflicting-relay.example', SYNCKY_INVITE: invite, SYNCKY_AGENT_NAME: 'Recovered' };
  const expand = word => word.replace(/\$\{(\w+):-([^}]*)\}/g, (_, name, fallback) => env[name] || fallback);
  const recoveryRuns = (text, fresh) => {
    const fill = line => line.replaceAll('<fresh-absolute-home>', fresh).replaceAll('<same-relay-url>', relay.url).replaceAll('<old-absolute-home>', old);
    const lines = commandLines(text).filter(line => /<(?:fresh|old)-absolute-home>/.test(line));
    return lines.map(line => shellWords(fill(line)).slice(1).map(expand)).map(argv => ({ argv, ...parseArgs(argv) }));
  };
  for (const [index, name] of ['SETUP.md', 'docs/REFERENCE.md'].entries()) {
    const fresh = join(tmp.root, `fresh home ${index}`);
    const runs = recoveryRuns(docs[name], fresh);
    const realRelay = recoveryRuns(docs[name].replaceAll('<same-relay-url>', PRODUCTION_RELAY_URL), join(tmp.root, `real relay ${index}`))[0];
    assert.notEqual(realRelay.flags.relay, relay.url, `${name}: a recovery recipe naming a real relay passes the destination check`);
    assert.notEqual((await runCli(realRelay.argv, { env, fetch: fetchLocal })).code, 0, `${name}: registration outside the fixture succeeded`);
    assert.deepEqual([...new Set(outside.splice(0))], [relayOrigin(PRODUCTION_RELAY_URL)], `${name}: the fetch guard missed a request outside the fixture`);
    assert.deepEqual(runs.map(({ command }) => command), ['init', 'receive', 'mcp', 'inbox'], `${name}: recovery steps`);
    for (const { command, flags } of runs.slice(0, 3)) {
      assert.equal(agentHome({ flags, env }), fresh, `${name}: ${command} uses the inherited home`);
      assert.deepEqual(Object.keys(flags).filter(flag => !['home', 'relay', 'name'].includes(flag)), [], `${name}: ${command} adds a reset or mode flag`);
    }
    const [init, receive, mcp, inbox] = runs;
    assert.equal(init.flags.relay, relay.url, `${name}: recovery registers outside the fixture relay`);
    const created = await runCli(init.argv, { env, fetch: fetchLocal });
    assert.equal(created.code, 0, created.stderr);
    for (const { command, flags } of [receive, mcp]) {
      assert.equal(loadConfig(fresh, { initialized: true, env, flags: { relay_url: flags.relay } }).relay_url, relayOrigin(relay.url), `${name}: ${command} relay`);
    }
    const call = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'syncky_status', arguments: {} } }) + '\n';
    const served = await runCli(mcp.argv, { env, stdin: Readable.from([call]), fetch: fetchLocal });
    assert.equal(served.code, 0, served.stderr);
    assert.equal(JSON.parse(served.stdout).result.structuredContent.hub_id, JSON.parse(created.stdout).hub_id, `${name}: MCP serves another identity`);
    const history = await runCli(inbox.argv, { env: { ...env, SYNCKY_RELAY_URL: relay.url }, fetch: fetchLocal });
    assert.equal(history.code, 0, `${name}: old history unreadable`);
    assert.equal(JSON.parse((await runCli(inbox.argv, { env, fetch: fetchLocal })).stderr.trim().split('\n').at(-1)).error, 'invalid_config', `${name}: old home read through another relay`);
    assert.deepEqual(snapshot(), before, `${name}: recovery changed the old home`);
    assert.deepEqual(outside, [], `${name}: a recovery step contacted another relay`);
  }
});
