import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, cpSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { buildAgent } from '../../build.mjs';
import { createLocalValidator } from '../../src/send.js';
import { loadSchemas } from '../../src/protocol-files.js';
import { TOOLS } from '../../src/mcp.js';

test('feature skill examples validate against local schemas', () => {
  const skill = readFileSync(new URL('../../skills/syncky/SKILL.md', import.meta.url), 'utf8');
  const validate = createLocalValidator(loadSchemas());
  const examples = [...skill.matchAll(/<<'JSON'\n([^]*?)\nJSON/g)].map(m => JSON.parse(m[1]));
  assert.deepEqual(examples.map(e => e.type), ['commands','diagnostics_request','access_request','scope_release']);
  for (const example of examples) validate(example);
});

test('extracted runtime and every carried launcher work offline without SQLite or retired modules', async t => {
  const root = mkdtempSync(join(tmpdir(),'thin-artifacts-')); t.after(() => rmSync(root,{recursive:true,force:true}));
  const built = await buildAgent({ outdir: join(root,'build') });
  const { modules } = await import(pathToFileURL(built.bundlePath));
  for (const file of ['envelope.js','store.js','serve.js','web-ui.js','webhook-server.js','webhook-signature.js','commands.js','command-versions.js','protocol.js','series.js','summary.js','access-store.js','diagnostics.js','diagnostics-request.js']) assert.ok(!Object.hasOwn(modules,file), file);
  assert.deepEqual(modules['mcp.js'].TOOLS.map(t => t.name), TOOLS.map(t => t.name));
  for (const output of Object.values(built.metafile.outputs)) assert.ok(!output.imports.some(i => i.path === 'node:sqlite'));
  const bundle = readFileSync(built.bundlePath,'utf8'); assert.ok(!bundle.includes('node:sqlite'));
  const cwd = join(root,'outside source'); mkdirSync(cwd);
  const env = { PATH: process.env.PATH, HOME: root, SYNCKY_AGENT_HOME: join(root,'uninitialized') };
  const run = (cmd,args,input='') => {
    const r = spawnSync(cmd,args,{cwd,env,input,encoding:'utf8',timeout:20000});
    assert.equal(r.status,0, r.stderr || 'runtime failed'); return r.stdout;
  };
  assert.match(run(process.execPath,[built.bundlePath,'skill']),/Health JSON in/);
  const { homeSkill } = modules['embedded-skill.js'];
  assert.ok(homeSkill);
  assert.equal(run(process.execPath, [built.bundlePath, 'skill', 'home']), homeSkill);
  const validate = [built.bundlePath, 'send', '--type', 'commands', '--json', '-', '--validate'];
  const removal = extra => JSON.stringify({ v: 1, type: 'commands', commands: [{ command_id: 'rm-1', version: 1, op: 'action', type: 'card', remove: { id: 'daily', revision: 2 }, ...extra }] });
  assert.deepEqual(JSON.parse(run(process.execPath, validate, removal({}))), { valid: true });
  const refused = spawnSync(process.execPath, validate, { cwd, env, input: removal({ note: 'kept' }), encoding: 'utf8', timeout: 20000 });
  assert.equal(JSON.parse(refused.stderr).error, 'schema_invalid');
  assert.equal(JSON.parse(run(process.execPath,[built.bundlePath,'selftest'])).ok,true);
  for (const [archive, leaf] of [
    ['syncky-agent-claude-code.tar.gz','claude-code/plugins/syncky/skills/syncky'],
    ['syncky-agent-codex.tar.gz','codex/plugins/syncky/skills/syncky'],
    ['syncky-agent-clawhub.tar.gz','clawhub/syncky'],
    ['syncky-agent-skills.tar.gz','agent-skills/skills/syncky'],
  ]) {
    const dest = join(root,archive); mkdirSync(dest);
    const tarball = join(root, 'build', archive);
    const entries = run('/usr/bin/tar', ['-tzf', tarball]).trim().split('\n');
    assert.ok(entries.includes(join(dirname(leaf), 'syncky-home', 'SKILL.md')));
    run('/usr/bin/tar',['-xzf',tarball,'-C',dest]);
    const launcher = join(dest,leaf,'syncky-agent');
    assert.match(run(launcher,['skill']),/Health JSON in/);
    assert.equal(run(launcher, ['skill', 'home']), homeSkill);
    const request = JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/list'})+'\n';
    const tools = JSON.parse(run(launcher,['mcp'],request)).result.tools;
    assert.deepEqual(tools.map(t => t.name),TOOLS.map(t => t.name));
  }
});
