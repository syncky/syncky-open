import { readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TOOLS } from '../src/mcp.js';

export const AGENT_ROOT = fileURLToPath(new URL('../', import.meta.url));
export const readAgentFile = path => readFileSync(join(AGENT_ROOT, path), 'utf8');
export const bundledSkillPaths = ['skills/syncky/SKILL.md', 'skills/syncky-home/SKILL.md'];

export function expectedDisabledTools(tools = TOOLS) {
  return tools.filter(tool => tool.annotations?.readOnlyHint !== true).map(tool => tool.name).sort();
}

export function fences(markdown, lang) {
  const found = [];
  for (const match of markdown.matchAll(/^([ \t]*)```([\w-]*)[ \t]*\n([\s\S]*?)^[ \t]*```[ \t]*$/gm)) {
    if (lang !== undefined && match[2] !== lang) continue;
    const indent = match[1];
    const body = match[3].split('\n').map(line => line.startsWith(indent) ? line.slice(indent.length) : line).join('\n').replace(/\n$/, '');
    found.push({ lang: match[2], body, index: match.index });
  }
  return found;
}

function tomlValue(text) {
  let json = '', i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      json += text.slice(i, j + 1); i = j + 1; continue;
    }
    if (c === "'") {
      const j = text.indexOf("'", i + 1);
      if (j < 0) throw new Error('unterminated TOML literal string');
      json += JSON.stringify(text.slice(i + 1, j)); i = j + 1; continue;
    }
    if (c === '#') break;
    const key = /^[A-Za-z_][\w-]*(?=\s*=)/.exec(text.slice(i));
    if (key && /[{,]\s*$/.test(json)) { json += JSON.stringify(key[0]); i += key[0].length; const eq = text.indexOf('=', i); json += ':'; i = eq + 1; continue; }
    json += c; i++;
  }
  return JSON.parse(json.replace(/,\s*([\]}])/g, '$1'));
}

export function parseToml(text) {
  const root = {};
  let table = root;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const header = /^\[([A-Za-z0-9_.-]+)\]$/.exec(line);
    if (header) {
      table = root;
      for (const key of header[1].split('.')) {
        if (table[key] !== undefined && (typeof table[key] !== 'object' || Array.isArray(table[key]))) throw new Error(`TOML table ${header[1]} redefines a value`);
        table = table[key] ??= {};
      }
      continue;
    }
    const entry = /^([A-Za-z0-9_-]+|"[^"]*")\s*=\s*(.+)$/.exec(line);
    if (!entry) throw new Error(`unsupported TOML line: ${line}`);
    const key = entry[1].startsWith('"') ? JSON.parse(entry[1]) : entry[1];
    if (Object.hasOwn(table, key)) throw new Error(`duplicate TOML key ${key}`);
    table[key] = tomlValue(entry[2]);
  }
  return root;
}

export function mcpServerConfigs(markdown, name = 'syncky') {
  const bases = [], envTables = [];
  for (const { body, index } of fences(markdown, 'toml')) {
    const server = parseToml(body).mcp_servers?.[name];
    if (!server) continue;
    if (server.command !== undefined) bases.push({ server, index });
    else if (server.env && Object.keys(server).length === 1) envTables.push(server.env);
    else throw new Error(`TOML block at ${index} configures ${name} without a command`);
  }
  const variants = bases.map(({ server, index }) => ({ variant: server.env?.SYNCKY_AGENT_HOME ? 'custom-home' : 'default', index, server }));
  for (const env of envTables) for (const { server, index } of bases) variants.push({ variant: 'custom-home', index, server: { ...server, env: { ...server.env, ...env } } });
  return variants;
}

export function readOnlyFindings(server, tools = TOOLS) {
  const expected = expectedDisabledTools(tools), found = [];
  const disabled = server?.disabled_tools;
  if (!Array.isArray(disabled) || disabled.some(tool => typeof tool !== 'string')) return ['disabled_tools is not a list of tool names'];
  if (new Set(disabled).size !== disabled.length) found.push('disabled_tools repeats a tool');
  for (const tool of expected) if (!disabled.includes(tool)) found.push(`state-changing tool ${tool} stays enabled`);
  for (const tool of disabled) if (!tools.some(t => t.name === tool)) found.push(`disabled_tools names unknown tool ${tool}`);
  for (const tool of disabled) if (tools.some(t => t.name === tool && t.annotations?.readOnlyHint === true)) found.push(`read-only tool ${tool} is disabled`);
  if (server.env !== undefined) {
    if (typeof server.env !== 'object' || Array.isArray(server.env) || Object.values(server.env).some(value => typeof value !== 'string')) found.push('env is not a table of strings');
    else if (server.env.SYNCKY_AGENT_HOME !== undefined && (!isAbsolute(server.env.SYNCKY_AGENT_HOME) || /[~$]/.test(server.env.SYNCKY_AGENT_HOME))) found.push('SYNCKY_AGENT_HOME is not a literal absolute path');
  }
  return found;
}

export function readOnlyConfigFindings(markdown, { name = 'syncky', tools = TOOLS } = {}) {
  const configs = mcpServerConfigs(markdown, name);
  if (!configs.length) return [`no TOML configuration for ${name}`];
  return configs.flatMap(({ variant, index, server }) => readOnlyFindings(server, tools).map(finding => `${variant} configuration at ${index}: ${finding}`));
}

export const safetyFragment = () => readAgentFile('skills/safety.md');

export function fragmentCount(text, fragment = safetyFragment()) {
  return text.split(fragment).length - 1;
}

export function offlineSkill() {
  const envelope = JSON.parse(readAgentFile('skills/syncky/bootstrap.json'));
  return JSON.parse(Buffer.from(envelope.payload, 'base64').toString('utf8')).skill;
}

export function sections(markdown, depth = 2) {
  const marker = '#'.repeat(depth) + ' ';
  const out = [];
  let current = null;
  for (const line of markdown.split('\n')) {
    const heading = /^(#{1,6}) (.*)$/.exec(line);
    if (heading && heading[1].length <= depth) {
      current = heading[1].length === depth && line.startsWith(marker) ? { heading: heading[2], body: '' } : null;
      if (current) out.push(current);
      continue;
    }
    if (current) current.body += line + '\n';
  }
  return out;
}

export function sendPayloads(markdown) {
  return [...markdown.matchAll(/syncky send --type (\w+) --json - <<'JSON'\n([\s\S]*?)\nJSON/g)]
    .map(match => ({ type: match[1], payload: JSON.parse(match[2]), index: match.index }));
}

export function tableRows(markdown) {
  return markdown.split('\n').filter(line => /^\|.*\|$/.test(line.trim()) && !/^\|[\s|:-]+\|$/.test(line.trim()))
    .map(line => line.trim().slice(1, -1).split('|').map(cell => cell.trim()));
}

export function shellWords(line) {
  const words = [];
  for (const match of line.matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+)/g)) words.push(match[1] ?? match[2] ?? match[3]);
  return words;
}

export function commandLines(markdown, program = 'syncky') {
  const lines = [];
  const take = text => {
    for (const line of text.split('\n')) {
      const at = line.search(new RegExp(`(?:^|[\\s(])${program} `));
      if (at < 0) continue;
      lines.push(line.slice(at).trimStart().replace(/^\(/, ''));
    }
  };
  for (const { body } of fences(markdown)) take(body);
  for (const match of markdown.replace(/^[ \t]*```[\s\S]*?^[ \t]*```/gm, '').matchAll(/`([^`\n]+)`/g)) take(match[1]);
  return lines;
}

export function referencedCommands(markdown, programs = ['syncky', 'syncky-agent', 'syncky_run', 'npx']) {
  const names = new Set();
  for (const program of programs) {
    for (const line of commandLines(markdown, program)) {
      let words = shellWords(line).slice(1);
      if (program === 'npx') {
        const at = words.findIndex(word => /^@syncky\/agent(?:@|$)/.test(word));
        if (at < 0) continue;
        words = words.slice(at + 1);
      }
      for (let i = 0; i < words.length; i++) {
        if (['--home', '--relay', '--url-scheme', '--log-level'].includes(words[i])) { i++; continue; }
        if (words[i] === '--') break;
        if (words[i].startsWith('-')) continue;
        if (/^[a-z]+(?:-[a-z]+)*$/.test(words[i])) names.add(words[i]);
        break;
      }
    }
  }
  return [...names].sort();
}

export function referencedTools(markdown) {
  return [...new Set([...markdown.matchAll(/\bsyncky_[a-z_]+\b/g)].map(match => match[0]).filter(name => name !== 'syncky_run'))].sort();
}

export function referenceErrorCodes(markdown) {
  return new Set(tableRows(markdown).map(row => /^`([a-z][a-z0-9_]*)`$/.exec(row[0])?.[1]).filter(Boolean));
}

export function exampleClock(markdown) {
  const now = /\bnow: `([^`]+)`/i.exec(markdown)?.[1];
  const bounds = /\bbounds: `([^`]+)` to `([^`]+)`/i.exec(markdown);
  return now === undefined ? null : { now: Date.parse(now), dayStart: bounds ? Date.parse(bounds[1]) : undefined, dayEnd: bounds ? Date.parse(bounds[2]) : undefined };
}

export function fileCommandArgs(path, program, runner) {
  return commandLines(readFileSync(path, 'utf8'), program).map(shellWords).filter(words => runner.test(words[1] ?? '')).map(words => ({ runner: words[1], argv: words.slice(2) }));
}
