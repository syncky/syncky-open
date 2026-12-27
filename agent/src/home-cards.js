import { isActionTargetName, isActionTargetToken } from './action-availability.js';
import { isB64u, parseTimestamp, printable } from './encoding.js';
import { CARD_TILE_CHART_POINTS, CARD_TILE_CHART_SERIES, MAX_CARD_BYTES, MAX_HOME_CHANGES, MIN_CARD_STALE_MINUTES } from './home-limits.generated.js';

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const exact = (value, names) => object(value) && Object.keys(value).length === names.length && names.every(key => Object.hasOwn(value, key));
export const isHomeCommandId = value => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,64}(?![\s\S])/.test(value);
const positiveInt = value => Number.isSafeInteger(value) && value > 0;
export const validHomeChangeCount = count => count >= 1 && count <= MAX_HOME_CHANGES;
const cardId = value => typeof value === 'string' && /^[a-z0-9_-]{1,40}(?![\s\S])/.test(value);
const widgetNames = new Set([
  'connections', 'today', 'recent_activity', 'whats_new', 'files', 'plan_info', 'feature_guide',
  'activity', 'activity_rings', 'active_energy', 'resting_energy', 'steps', 'daylight',
  'weight', 'body_composition', 'nutrition', 'calories', 'protein', 'fat', 'carbs', 'cholesterol',
  'saturated_fat', 'sugar', 'fiber', 'caffeine',
  'overnight', 'daytime', 'heart_rate', 'resting_heart_rate', 'hrv', 'cardio_recovery', 'sleep', 'calendar', 'reminders',
]);
const widget = value => widgetNames.has(value) || (typeof value === 'string' && value.startsWith('card:') && cardId(value.slice(5)));
const resultWidget = value => typeof value === 'string' && cardId(value.startsWith('card:') ? value.slice(5) : value);
const sourceKinds = new Map([
  ['calendar', { flag: 'calendar', field: 'calendars', read: 'calendar_read', write: 'calendar_event' }],
  ['reminders', { flag: 'list', field: 'lists', read: 'reminder_read', write: 'reminder' }],
]);
export const homeSourceKind = widget => sourceKinds.get(widget);
export const homeSourceNamesProblem = names => {
  if (!Array.isArray(names) || !names.every(isActionTargetName)) return 'unknown_change';
  return names.length >= 1 && new Set(names).size === names.length ? undefined : 'bad_sources';
};
const anchors = ['after', 'before', 'first', 'last'];
const anchorValue = (key, value, isWidget = widget) => key === 'after' || key === 'before' ? isWidget(value) : value === true;
const goalUnits = new Map(Object.entries({
  weight: 'kg', active_energy: 'kcal', nutrition: 'kcal', calories: 'kcal', protein: 'g', fat: 'g',
  carbs: 'g', cholesterol: 'mg', saturated_fat: 'g', sugar: 'g', fiber: 'g', caffeine: 'mg', steps: 'count', daylight: 'min', sleep: 'h',
}));
const dailyGoalKinds = ['minimum', 'limit'];
const goalKindsByWidget = new Map(Object.entries({
  steps: ['minimum'], daylight: ['minimum'], active_energy: ['minimum'], sleep: ['minimum'],
  calories: dailyGoalKinds, nutrition: dailyGoalKinds, protein: dailyGoalKinds, fat: dailyGoalKinds, carbs: dailyGoalKinds,
  cholesterol: dailyGoalKinds, saturated_fat: dailyGoalKinds, sugar: dailyGoalKinds, fiber: dailyGoalKinds, caffeine: ['limit'],
  weight: ['journey'],
}));
const goalKinds = new Set([...dailyGoalKinds, 'journey']);
const units = new Set(goalUnits.values());
const safeNumber = value => typeof value === 'number' && Number.isFinite(value) && value > 0;
const goalValueKeys = ['value', 'unit', 'kind', 'start', 'start_date'];
const validGoalOptions = goal => (!Object.hasOwn(goal, 'kind') || goalKinds.has(goal.kind))
  && (!Object.hasOwn(goal, 'start') || goal.kind === 'journey' && safeNumber(goal.start))
  && (!Object.hasOwn(goal, 'start_date') || Object.hasOwn(goal, 'start') && typeof goal.start_date === 'string'
    && goal.start_date.length === 10 && parseTimestamp(`${goal.start_date}T00:00:00Z`) !== null);
export function homeGoalOptionsProblem(change) {
  if (!validGoalOptions(change)) return 'unknown_change';
  const allowed = goalKindsByWidget.get(change.widget);
  if (allowed && Object.hasOwn(change, 'kind') && !allowed.includes(change.kind)) return 'wrong_goal_kind';
}
const cardTints = new Set(['orange', 'teal', 'violet', 'berry', 'blue', 'amber', 'green', 'slate']);
const cardIcons = new Set(['food', 'run', 'heart', 'moon', 'sun', 'server', 'chart', 'note', 'bell', 'star', 'check', 'bolt']);
const symbolModes = new Set(['monochrome', 'hierarchical', 'palette', 'multicolor']);
const chartStyles = new Set(['line', 'area', 'bar', 'point']);
export const isHomeAction = kind => kind === 'card' || kind === 'home';
export function hasNonFiniteNumber(value) {
  if (typeof value === 'number') return !Number.isFinite(value);
  return value !== null && typeof value === 'object' && Object.values(value).some(hasNonFiniteNumber);
}

const blockedSchemes = new Set(['http', 'javascript', 'data', 'file', 'blob', 'about', 'app-settings', 'workflow', 'itms-services', 'prefs', 'app-prefs', 'telprompt']);
const recipientKinds = new Map([['tel', 'call'], ['facetime', 'facetime'], ['facetime-audio', 'facetime_audio'], ['sms', 'message'], ['mailto', 'email']]);
const unsafe = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;
const unsafeLayout = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;
const layoutOperations = new Set(['layout_save', 'layout_set', 'layout_remove', 'rule_set', 'rule_remove', 'schedule', 'status']);
export const isHomeLayoutOperation = op => layoutOperations.has(op);
export const isHomeRevision = value => typeof value === 'string' && /^[A-Za-z0-9_-]{22}(?![\s\S])/.test(value);
const clock = value => typeof value === 'string' && /^(?:[01][0-9]|2[0-3]):[0-5][0-9](?![\s\S])/.test(value);
const weekdays = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
function layoutName(name) {
  if (typeof name !== 'string' || /[\p{Cc}\p{Cs}\u2028\u2029]/u.test(name)) return false;
  return /\P{White_Space}/u.test(name.replace(/\p{Cf}/gu, ''));
}
const only = (value, names) => object(value) && Object.keys(value).every(key => names.includes(key));
const size = value => value === 'compact' || value === 'expanded';
const layoutSize = value => size(value) || value === 'large';
const isLargeCard = item => item?.size === 'large' && typeof item.widget === 'string' && item.widget.startsWith('card:');
export const LARGE_CARD_FALLBACK = 'Syncky on this phone has not reported support for large cards, so the card is placed in the expanded size. Update Syncky on the phone to use large.';

export function withoutLargeCards(changes, phone) {
  if (phone?.cards?.large === true || !Array.isArray(changes)) return { changes, fallback: false };
  let fallback = false;
  const fit = item => {
    if (!isLargeCard(item)) return item;
    fallback = true;
    return { ...item, size: 'expanded' };
  };
  const fitted = changes.map(change => change?.op === 'layout_set' && Array.isArray(change.widgets)
    ? { ...change, widgets: change.widgets.map(fit) } : fit(change));
  return { changes: fallback ? fitted : changes, fallback };
}
const validDays = days => Array.isArray(days) && days.length >= 1 && days.length <= weekdays.length
  && days.every(day => weekdays.includes(day)) && new Set(days).size === days.length;

function validRule(rule) {
  return cardId(rule.rule) && cardId(rule.layout) && clock(rule.from)
    && (!Object.hasOwn(rule, 'until') || clock(rule.until) && rule.until !== rule.from)
    && (!Object.hasOwn(rule, 'days') || validDays(rule.days));
}

export function homeLayoutChangeProblem(change) {
  switch (change.op) {
    case 'layout_save':
      if (exact(change, ['op', 'layout', 'name']) && cardId(change.layout) && layoutName(change.name)) return;
      break;
    case 'layout_set': {
      if (!exact(change, ['op', 'layout', 'name', 'widgets']) || !cardId(change.layout) || !layoutName(change.name)
          || !Array.isArray(change.widgets) || change.widgets.length < 1) break;
      const seen = new Set();
      for (const placement of change.widgets) {
        if (!only(placement, ['widget', 'size'])) return 'unknown_change';
        if (!widget(placement.widget)) return 'unknown_widget';
        if (Object.hasOwn(placement, 'size') && !layoutSize(placement.size)) return 'invalid_size';
        if (seen.has(placement.widget)) return 'unknown_change';
        seen.add(placement.widget);
      }
      return;
    }
    case 'layout_remove':
      if (exact(change, ['op', 'layout']) && cardId(change.layout)) return;
      break;
    case 'rule_set':
      if (only(change, ['op', 'rule', 'layout', 'from', 'until', 'days']) && validRule(change)) return;
      break;
    case 'rule_remove':
      if (exact(change, ['op', 'rule']) && cardId(change.rule)) return;
      break;
    case 'schedule':
      if (only(change, ['op', 'on', 'default']) && Object.keys(change).length > 1
          && (!Object.hasOwn(change, 'on') || typeof change.on === 'boolean')
          && (!Object.hasOwn(change, 'default') || cardId(change.default))) return;
      break;
    case 'status':
      if (exact(change, ['op'])) return;
      break;
  }
  return 'unknown_change';
}
const inDomain = (host, domain) => host === domain || host.endsWith('.' + domain);
const removed = (reason, field = 'url') => ({ outcome: 'dropped', reason, field });
const decode = value => {
  try { return decodeURIComponent(value); } catch { return undefined; }
};
function recipientTarget(kind, values) {
  if (!values?.length || values.some(value => !value.trim() || unsafe.test(value))) return;
  return { kind, recipients: values.map(value => value.trim()) };
}
function isCanonicalTimestamp(value) {
  const ms = parseTimestamp(value);
  const year = ms === null ? NaN : new Date(ms).getUTCFullYear();
  return year >= 0 && year <= 9999;
}
function mailRecipients(body) {
  if (body.includes('#')) return;
  const at = body.indexOf('?'), path = at < 0 ? body : body.slice(0, at), query = at < 0 ? '' : body.slice(at + 1);
  const address = decode(path), recipients = [];
  if (address === undefined) return;
  if (address) recipients.push(...address.split(','));
  if (query) for (const pair of query.split('&')) {
    const equals = pair.indexOf('=');
    if (equals <= 0) return;
    const key = decode(pair.slice(0, equals));
    if (!key?.trim() || unsafe.test(key) || /[\s&=?:,#]/.test(key)) return;
    if (['to', 'cc', 'bcc'].includes(key.toLowerCase())) {
      const value = decode(pair.slice(equals + 1));
      if (value === undefined) return;
      recipients.push(...value.split(','));
    }
  }
  return recipients.some(recipient => recipient.includes('"')) ? undefined : recipients;
}
function shortcutTarget(body) {
  if (/[#+]/.test(body)) return;
  const at = body.indexOf('?');
  if (at < 0) return;
  const action = new Map([['//open-shortcut', 'open'], ['//run-shortcut', 'run']]).get(body.slice(0, at).toLowerCase());
  if (!action) return;
  const fields = new Map();
  for (const field of body.slice(at + 1).split('&')) {
    const equals = field.indexOf('=');
    if (equals <= 0) return;
    const key = decode(field.slice(0, equals))?.toLowerCase(), value = decode(field.slice(equals + 1));
    if (!['name', 'input', 'text'].includes(key) || fields.has(key) || value === undefined) return;
    fields.set(key, value);
  }
  const name = fields.get('name'), input = fields.get('input'), text = fields.get('text');
  if (!name?.trim() || unsafe.test(name)) return;
  if ((input !== undefined || text !== undefined)
      && (action !== 'run' || input?.toLowerCase() !== 'text' || text === undefined || unsafeLayout.test(text))) return;
  return { kind: 'shortcut', action, name, ...(text !== undefined && { input: text }) };
}

export function validateCardLink(link, config = {}) {
  if (!object(link)) return removed('invalid');
  const { label, url } = link;
  if (typeof label !== 'string' || !label.trim() || unsafe.test(label) || /[\ud800-\udfff]/u.test(label)) return removed('bad_label', 'label');
  const result = cardUrlTarget(url, config);
  return result.outcome === 'dropped' ? result : { outcome: 'accepted', normalized: { label, url, target: result.target, link_policy: 1 } };
}

export function validateCardItemUrl(url, config = {}) {
  const result = cardUrlTarget(url, config);
  return result.outcome === 'dropped' ? result : { outcome: 'accepted', normalized: { url, target: result.target, link_policy: 1 } };
}

function webHost(authority) {
  const lowered = authority?.toLowerCase();
  if (!lowered || lowered.includes('@')) return;
  let name, port, local;
  if (lowered.startsWith('[')) {
    const end = lowered.indexOf(']'), rest = lowered.slice(end + 1);
    if (end <= 0 || (rest && !rest.startsWith(':'))) return;
    name = lowered.slice(0, end + 1);
    port = rest ? rest.slice(1) : undefined;
    const address = name.slice(1, -1);
    if (address.length < 2 || address.length > 45 || !address.includes(':') || !/^[0-9a-f:.]+$/.test(address)) return;
    const group = address.startsWith('::') ? '0' : address.slice(0, address.indexOf(':'));
    if (!/^[0-9a-f]{1,4}$/.test(group)) return;
    const first = Number.parseInt(group, 16);
    local = first < 0x2000 || first > 0x3fff;
  } else {
    if (lowered.split(':').length > 2) return;
    [name, port] = lowered.split(':');
    const labels = name.split('.');
    if (!name || name.length > 253 || !labels.every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return;
    if (/^(?:[0-9]+|0x[0-9a-f]*)$/.test(labels.at(-1))) {
      if (labels.length !== 4 || !labels.every(label => /^(?:0|[1-9][0-9]{0,2})$/.test(label) && Number(label) <= 255)) return;
      const [a, b] = labels.map(Number);
      local = [0, 10, 127].includes(a) || (a === 169 && b === 254) || (a === 192 && b === 168)
        || (a === 172 && b >= 16 && b <= 31) || (a === 100 && b >= 64 && b <= 127);
    } else local = labels.length === 1 || ['localhost', 'local', 'lan', 'internal', 'home.arpa'].some(domain => inDomain(name, domain));
  }
  if (port !== undefined && !(/^[1-9][0-9]{0,4}$/.test(port) && Number(port) <= 65535)) return;
  return { name, ...(port !== undefined && { port: Number(port) }), local };
}

function cardUrlTarget(url, { own_schemes = [], own_hosts = [] } = {}) {
  if (typeof url !== 'string') return removed('invalid');
  const match = /^([a-z][a-z0-9+.-]*):/i.exec(url);
  if (!match) return removed('scheme');
  const scheme = match[1].toLowerCase(), body = url.slice(match[0].length);
  const authority = /^\/\/([^/?#]*)/.exec(body)?.[1];
  if (/[^!-~]/.test(url)) return removed(scheme === 'https' && /[^!-~]/.test(authority ?? '') ? 'host' : 'invalid');
  if (blockedSchemes.has(scheme) || scheme.startsWith('x-apple-')) return removed('scheme');
  if (['syncky', ...own_schemes.map(value => value.toLowerCase())].includes(scheme)) return removed('own_app');
  const ownHost = host => ['syncky.app', ...own_hosts].some(domain => inDomain(host, domain.toLowerCase()));
  let target;
  if (scheme === 'https') {
    const host = webHost(authority);
    if (!host) return removed('host');
    if (ownHost(host.name)) return removed('own_domain');
    target = { kind: 'web', host: host.name, ...(host.port !== undefined && { port: host.port }), ...(host.local && { local: true }) };
  } else if (scheme === 'shortcuts') {
    target = shortcutTarget(body);
    if (!target) return removed('bad_shortcut');
  } else if (recipientKinds.has(scheme)) {
    if (body.includes('#')) return removed('bad_recipient');
    const address = body.replace(/^\/\//, ''), decoded = scheme === 'mailto' ? undefined : decode(address);
    if (scheme === 'sms' && (/[?&;]/.test(body) || (decoded !== undefined && /[?&;]/.test(decoded)))) return removed('message_body');
    const recipients = scheme === 'mailto' ? mailRecipients(address)
      : decoded === undefined ? undefined : scheme === 'sms' ? decoded.split(',') : [decoded];
    target = recipientTarget(recipientKinds.get(scheme), recipients);
    if (!target) return removed('bad_recipient');
  } else {
    const host = authority?.split('@').at(-1).split(':')[0].toLowerCase();
    if (host && ownHost(host)) return removed('own_domain');
    target = { kind: 'app', scheme };
  }
  return { outcome: 'accepted', target };
}

const linkProblems = {
  invalid: 'malformed', scheme: 'link scheme not allowed', own_app: 'it opens Syncky', own_domain: 'it points to a Syncky domain',
  host: 'use an ASCII host without a user name or password', bad_recipient: 'recipient not valid',
  message_body: 'SMS links take recipients only', bad_shortcut: 'Shortcuts link not supported', bad_label: 'label blank or not plain text',
};
const dropWarning = (path, reason) => `${path}: the phone will drop this link (${linkProblems[reason] ?? reason})`;
const defaultWarning = path => `${path}: unknown value; the phone will use the default`;

function checkSymbol(symbol) {
  if (symbol === undefined) return true;
  if (!object(symbol)) return false;
  const { name, mode = 'monochrome', tints, background, border, label, variable_value: variableValue } = symbol;
  if (typeof name !== 'string' || name.length > 128 || !/^[A-Za-z0-9]+(?:\.[A-Za-z0-9]+)*(?![\s\S])/.test(name)
      || !symbolModes.has(mode)) return false;
  if (tints !== undefined) {
    if (!Array.isArray(tints) || tints.length < 1 || tints.length > (mode === 'palette' ? 3 : 1)
        || !tints.every(tint => cardTints.has(tint))) return false;
  }
  if (background !== undefined) {
    if (!object(background) || !['circle', 'rounded_square'].includes(background.shape)
        || (background.tint !== undefined && !cardTints.has(background.tint))) return false;
  }
  if (border !== undefined && typeof border !== 'boolean') return false;
  if (label !== undefined && (typeof label !== 'string' || !/\P{White_Space}/u.test(label)
      || /[\u0000-\u001f\u007f-\u009f\u2028\u2029\ud800-\udfff]/u.test(label))) return false;
  return variableValue === undefined || (Number.isFinite(variableValue) && variableValue >= 0 && variableValue <= 1);
}

function checkBlock(block, path, check, tile, inRow = false) {
  if (!object(block) || typeof block.t !== 'string' || !block.t.trim()) return 'card_invalid';
  if ((block.t === 'row' || block.t === 'value') && !checkSymbol(block.symbol)) return 'card_invalid';
  if (block.t === 'list' && Array.isArray(block.items)) {
    for (const item of block.items) {
      if (!checkSymbol(item?.symbol)) return 'card_invalid';
      if (!object(item) || !Object.hasOwn(item, 'url')) continue;
      const result = validateCardItemUrl(item.url, check.config);
      if (result.outcome === 'dropped') {
        check.warnings.push(dropWarning(`${path}.items`, result.reason));
        delete item.url;
      }
    }
  }
  if (block.t === 'table') {
    const cell = value => typeof value === 'string' || Number.isFinite(value);
    const { columns, rows, align } = block;
    if (inRow || !Array.isArray(columns) || columns.length < 2 || columns.length > 4 || !columns.every(cell) || !Array.isArray(rows)
        || rows.some(row => !Array.isArray(row) || row.length !== columns.length || !row.every(cell))
        || (align !== undefined && (!Array.isArray(align) || align.length !== columns.length
          || align.some(side => side !== 'start' && side !== 'end')))) return 'card_invalid';
    return;
  }
  if (block.t === 'row') {
    if (inRow || !Array.isArray(block.items) || block.items.length < 2) return 'card_invalid';
    for (const [index, item] of block.items.entries()) {
      const issue = checkBlock(item, `${path}.items[${index}]`, check, tile, true);
      if (issue) return issue;
    }
    return;
  }
  if (block.t === 'gauge' && (!Array.isArray(block.rings) || !block.rings.length || block.rings.some(ring => !safeNumber(ring?.max)))) return 'card_invalid';
  if (block.t !== 'chart' || !chartStyles.has(block.style)) return;
  const { series, x, band, highlight } = block;
  if (!Array.isArray(series) || series.length < 1) return 'card_invalid';
  const points = series[0]?.values?.length, names = new Set();
  for (const item of series) {
    if (!points || !Array.isArray(item?.values) || item.values.length !== points
        || item.values.some(value => value !== null && (!Number.isFinite(value) || Math.abs(value) > 1e15))) return 'card_invalid';
    if (item.name !== undefined || series.length > 1) {
      const name = typeof item.name === 'string' ? item.name.trim() : '';
      if (!name || names.has(name)) return 'card_invalid';
      names.add(name);
    }
  }
  if ((x !== undefined && (!Array.isArray(x) || x.length !== points))
      || (band !== undefined && !(band.low < band.high))
      || (highlight !== undefined && (!Number.isSafeInteger(highlight) || highlight < 0 || highlight >= points))) return 'card_invalid';
  if ((block.format?.style === 'currency' || block.format?.currency !== undefined)
      && !/^[A-Z]{3}(?![\s\S])/.test(block.format.currency ?? '')) return 'card_invalid';
  if (tile && (series.length > CARD_TILE_CHART_SERIES || points > CARD_TILE_CHART_POINTS)) {
    const shown = series.length > CARD_TILE_CHART_SERIES ? CARD_TILE_CHART_SERIES : `${CARD_TILE_CHART_POINTS} points`;
    check.warnings.push(`${path}.series: the tile shows up to ${shown}; the others only in the detail`);
  }
}

export function cardCheck(card, { bytes, ...config } = {}) {
  if (!object(card)) return { problem: 'card_invalid', warnings: [] };
  const check = { config, warnings: [] }, copy = structuredClone(card);
  const result = problem => ({ problem, warnings: problem ? [] : check.warnings, schemaCard: copy });
  if ((bytes ?? Buffer.byteLength(JSON.stringify(card))) > MAX_CARD_BYTES) return result('too_large');
  if (!positiveInt(card.schema) || !cardId(card.id) || !Number.isSafeInteger(card.revision) || card.revision < 0
      || !isCanonicalTimestamp(card.generated_at) || typeof card.title !== 'string' || typeof card.summary !== 'string') return result('card_invalid');
  if (!checkSymbol(copy.symbol)) return result('card_invalid');
  if (typeof card.tint === 'string' && !cardTints.has(card.tint)) {
    check.warnings.push(defaultWarning('tint'));
    copy.tint = 'slate';
  }
  if (typeof card.icon === 'string' && !cardIcons.has(card.icon)) {
    check.warnings.push(defaultWarning('icon'));
    copy.icon = 'note';
  }
  if (card.answers !== undefined && (!object(card.answers) || !isHomeCommandId(card.answers.question)
      || !positiveInt(card.answers.version))) return result('card_invalid');
  const surfaces = ['compact', 'expanded', 'large', 'detail'].filter(key => Object.hasOwn(card, key));
  if ((surfaces.every(key => key === 'large') && !card.answers) || surfaces.some(key => !Array.isArray(card[key]))) return result('card_invalid');
  if (card.stale_after !== undefined) {
    const duration = typeof card.stale_after === 'string' && /^P(?:(\d+)D)?(?:T(?=\d)(?:(\d+)H)?(?:(\d+)M)?)?(?![\s\S])/.exec(card.stale_after);
    const minutes = duration && (1440 * Number(duration[1] ?? 0) + 60 * Number(duration[2] ?? 0) + Number(duration[3] ?? 0));
    if (!duration || minutes < MIN_CARD_STALE_MINUTES) return result('card_invalid');
  }
  for (const key of surfaces) {
    for (const [index, block] of copy[key].entries()) {
      const issue = checkBlock(block, `${key}[${index}]`, check, key !== 'detail');
      if (issue) return result(issue);
    }
  }
  if (card.links !== undefined) {
    if (!Array.isArray(card.links)) return result('card_invalid');
    copy.links = copy.links.filter((link, index) => {
      const outcome = validateCardLink(link, config);
      if (outcome.outcome === 'accepted') return true;
      check.warnings.push(dropWarning(`links[${index}]`, outcome.reason));
      return false;
    });
  }
  return result();
}

export const cardProblem = (card, options) => cardCheck(card, options).problem;

function rawCardBytes(text) {
  const tokens = [...text.matchAll(/"(?:[^"\\]|\\[\s\S])*"|[\[\]{}:,]|[^\s\[\]{}:,"]+/g)];
  let i = 0, bytes;
  function value(path) {
    const start = tokens[i], token = tokens[i++][0];
    if (token === '{') {
      const keys = new Set();
      while (tokens[i][0] !== '}') {
        const key = JSON.parse(tokens[i++][0]);
        if (keys.has(key)) throw new Error('card_invalid');
        keys.add(key);
        i++;
        value([...path, key]);
        if (tokens[i][0] === ',') i++;
      }
      i++;
    } else if (token === '[') {
      let index = 0;
      while (tokens[i][0] !== ']') {
        value([...path, index++]);
        if (tokens[i][0] === ',') i++;
      }
      i++;
    }
    if (path.length === 3 && path[0] === 'commands' && path[1] === 0 && path[2] === 'card') {
      const end = tokens[i - 1];
      bytes = Buffer.byteLength(text.slice(start.index, end.index + end[0].length));
    }
  }
  value([]);
  return bytes;
}

export function homeActionCheck(kind, inner, raw, config) {
  if (kind === 'card' && inner.v === 1 && inner.commands?.length === 1 && inner.commands[0]?.version === 1
      && isHomeCommandId(inner.commands[0].command_id) && inner.commands[0].remove === undefined) {
    let check;
    try { check = cardCheck(inner.commands[0].card, { ...config, bytes: rawCardBytes(raw) }); }
    catch { return { problem: 'card_invalid', warnings: [] }; }
    return { ...check, schemaInner: check.problem ? inner : { ...inner, commands: [{ ...inner.commands[0], card: check.schemaCard }] } };
  }
  return { problem: homeActionProblem(kind, inner, raw, config), warnings: [], schemaInner: inner };
}

export function homeActionProblem(kind, inner, raw, config) {
  if (inner.v !== 1 || inner.commands?.length !== 1) return 'not_single';
  const command = inner.commands[0];
  if (command.version !== 1 || !isHomeCommandId(command.command_id)) return 'card_invalid';
  if (kind === 'card') {
    if (command.remove !== undefined) return cardId(command.remove?.id) && Number.isSafeInteger(command.remove.revision)
      && command.remove.revision >= 0 && command.card === undefined ? undefined : 'card_invalid';
    try { return cardProblem(command.card, { ...config, bytes: rawCardBytes(raw) }); }
    catch { return 'card_invalid'; }
  }
  if (!Array.isArray(command.changes) || !validHomeChangeCount(command.changes.length)) return 'too_many_changes';
  if (Object.hasOwn(command, 'if_revision') && !isHomeRevision(command.if_revision)) return 'unknown_change';
  for (const change of command.changes) {
    if (!object(change)) return 'unknown_change';
    if (isHomeLayoutOperation(change.op)) {
      if (change.op === 'status' && command.changes.length !== 1) return 'unknown_change';
      const detail = homeLayoutChangeProblem(change);
      if (detail) return detail;
      continue;
    }
    if (!widget(change.widget)) return 'unknown_widget';
    if (change.op === 'source') {
      const source = homeSourceKind(change.widget);
      if (!source) return 'unknown_widget';
      if (!exact(change, ['op', 'widget', source.field, 'target_set']) || !isActionTargetToken(change.target_set)) return 'unknown_change';
      const namesProblem = homeSourceNamesProblem(change[source.field]);
      if (namesProblem) return namesProblem;
      continue;
    }
    const present = anchors.filter(key => Object.hasOwn(change, key));
    if (present.length > 1 || (change.op === 'move' && present.length !== 1)) return 'unknown_change';
    if (present.some(key => !anchorValue(key, change[key]))) return 'unknown_position';
    const sameWidget = value => value === 'nutrition' ? 'calories' : value;
    if (present.some(key => (key === 'before' || key === 'after') && sameWidget(change[key]) === sameWidget(change.widget))) return 'unknown_position';
    if (change.op === 'goal') {
      const expected = goalUnits.get(change.widget);
      if (expected === undefined) return 'no_goal';
      const problem = homeGoalOptionsProblem(change);
      if (problem) return problem;
      if (change.clear !== true && change.unit !== expected) return 'wrong_unit';
    }
  }
}

export const homeFailureReasons = new Set([
  'health_widgets_off', 'cards_off', 'needs_agent_toolkit', 'already_on_home', 'not_on_home',
  'unknown_widget', 'unknown_position', 'invalid_size', 'no_goal', 'goal_out_of_range', 'event_widgets_off', 'bad_calendar', 'bad_list',
  'unknown_layout', 'unknown_rule', 'too_many_layouts', 'too_many_rules', 'id_in_use', 'too_many_widgets', 'revision_required', 'home_changed',
]);
const revisionFailureReasons = new Set(['revision_required', 'home_changed']);
const homeResultKeys = ['v', 'type', 'command_id', 'version'];
const validHomeFailure = failure => exact(failure, ['index', 'reason'])
  && positiveInt(failure.index) && failure.index <= MAX_HOME_CHANGES && homeFailureReasons.has(failure.reason);
function validResultRow(row) {
  if (!object(row)) return false;
  const keys = Object.keys(row);
  if (keys.length === 0) return true;
  if (Object.hasOwn(row, 'position')) return positiveInt(row.position) && keys.length <= 2
    && keys.every(key => key === 'position' || anchors.includes(key) && anchorValue(key, row[key], resultWidget));
  return only(row, goalValueKeys) && safeNumber(row.value) && units.has(row.unit) && validGoalOptions(row)
    || exact(row, ['cleared']) && row.cleared === true
    || exact(row, ['layout']) && cardId(row.layout);
}

function validSnapshot(home) {
  const nullableId = id => id === null || cardId(id);
  const placements = (items, sizeRequired) => Array.isArray(items)
    && items.every(item => only(item, ['widget', 'size', 'hidden']) && resultWidget(item.widget)
      && (!sizeRequired && !Object.hasOwn(item, 'size') || layoutSize(item.size))
      && (!Object.hasOwn(item, 'hidden') || typeof item.hidden === 'boolean'));
  const snapshotKeys = ['revision', 'tiles', 'showing', 'schedule', 'layouts'];
  if (object(home) && Object.hasOwn(home, 'goals')) {
    if (!Array.isArray(home.goals) || !home.goals.every(object)) return false;
    snapshotKeys.push('goals');
  }
  if (object(home) && Object.hasOwn(home, 'truncated')) {
    if (home.truncated !== true) return false;
    snapshotKeys.push('truncated');
  }
  if (!exact(home, snapshotKeys) || !isHomeRevision(home.revision)
      || !placements(home.tiles, true) || !nullableId(home.showing)) return false;
  const { schedule, layouts } = home;
  return exact(schedule, ['on', 'default', 'rules']) && typeof schedule.on === 'boolean' && nullableId(schedule.default)
    && Array.isArray(schedule.rules) && schedule.rules.every(rule =>
      only(rule, ['rule', 'layout', 'from', 'until', 'days', 'enabled']) && Object.hasOwn(rule, 'days')
      && (!Object.hasOwn(rule, 'enabled') || rule.enabled === false) && validRule(rule))
    && Array.isArray(layouts) && layouts.every(layout =>
      only(layout, ['layout', 'name', 'made_by', 'widgets']) && cardId(layout.layout) && layoutName(layout.name)
      && (!Object.hasOwn(layout, 'made_by') || typeof layout.made_by === 'string' && layout.made_by.length >= 1
        && layout.made_by.length <= 64 && !/[\u0000-\u001f\u007f-\u009f\ud800-\udfff]/u.test(layout.made_by))
      && placements(layout.widgets, false));
}

export function validHomeResult(inner) {
  if (!object(inner) || inner.v !== 1 || inner.type !== 'home_result' || !isHomeCommandId(inner.command_id) || !positiveInt(inner.version)) return false;
  const keys = [...homeResultKeys];
  if (Object.hasOwn(inner, 'home')) {
    if (!validSnapshot(inner.home)) return false;
    keys.push('home');
  }
  if (exact(inner, [...keys, 'decided', 'results'])) {
    return ['auto', 'user'].includes(inner.decided) && Array.isArray(inner.results)
      && inner.results.length <= MAX_HOME_CHANGES && (inner.results.length > 0 || Object.hasOwn(inner, 'home'))
      && inner.results.every(validResultRow);
  }
  const hasRevision = Object.hasOwn(inner, 'revision');
  const hasFailures = Object.hasOwn(inner, 'failures');
  if (!exact(inner, [...keys, 'failed', ...(hasRevision ? ['revision'] : []), ...(hasFailures ? ['failures'] : [])])
      || !validHomeFailure(inner.failed)
      || (hasRevision ? !isB64u(inner.revision, { length: 16 }) : inner.failed.reason === 'home_changed')) return false;
  if (!hasFailures) return true;
  const { failed, failures } = inner;
  if (!Array.isArray(failures) || failures.length < 2 || failures.length > MAX_HOME_CHANGES) return false;
  let previous = 0;
  for (const failure of failures) {
    if (!validHomeFailure(failure) || revisionFailureReasons.has(failure.reason) || failure.index <= previous) return false;
    previous = failure.index;
  }
  return failures[0].index === failed.index && failures[0].reason === failed.reason;
}

const issueList = value => value === undefined || (Array.isArray(value)
  && value.every(issue => object(issue) && typeof issue.path === 'string' && typeof issue.reason === 'string'));

export function validCardDiagnostics(card, status) {
  return object(card) && ['applied', 'rejected'].includes(status) && issueList(card.clipped) && issueList(card.warnings)
    && (card.partial === undefined || card.partial === true) && (card.slow_down === undefined || card.slow_down === true);
}

const clippedReasons = {
  ...linkProblems, limit: 'over a phone limit', text: 'text too long', points: 'too many chart points', label_too_long: 'label too long',
};
const tileName = surface => ['compact', 'expanded', 'large'].includes(surface) ? `${surface} tile` : 'tile';

export function cardDiagnosticLines({ clipped = [], warnings = [] } = {}) {
  const lines = [], tiles = new Map();
  for (const { path, reason } of clipped) {
    lines.push(reason === 'count' ? 'more dropped fields were left out' : `${path}: dropped by the phone (${clippedReasons[reason] ?? reason})`);
  }
  for (const { path, reason, surface } of warnings) {
    if (reason === 'hidden' || reason === 'truncated') {
      const key = `${tileName(surface)}|${reason}`;
      tiles.set(key, [...(tiles.get(key) ?? []), path]);
    } else if (reason === 'default') lines.push(`${path}: unknown value; the phone uses the default`);
    else if (reason === 'count') lines.push('more warnings were left out');
    else lines.push(`${path}: ${reason}`);
  }
  for (const [key, paths] of tiles) {
    const [tile, reason] = key.split('|'), list = paths.join(', ');
    lines.push(reason === 'hidden'
      ? `${tile}: ${paths.length} ${paths.length === 1 ? 'part' : 'parts'} hidden (${list}); shown in the detail`
      : `${tile}: text cut in ${list}; full text in the detail`);
  }
  return lines.map(printable);
}

export { cardId as isCardId, widget as isHomeWidget };
