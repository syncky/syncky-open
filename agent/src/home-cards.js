import { isDeepStrictEqual } from 'node:util';
import tileSizes from '../card-tile-sizes.json' with { type: 'json' };
import { isActionTargetName, isActionTargetToken, validCardLimitsCapability, validCardPagesCapability } from './action-availability.js';
import { exceedsJsonDepth, isB64u, MAX_COMMAND_DEPTH, parseTimestamp, printable } from './encoding.js';
import { WEBHOOK_SECRET_RE } from './ids.js';
import { CARD_LIVE_BLOCKS, CARD_TILE_CHART_POINTS, CARD_TILE_CHART_SERIES, CARD_TILE_LINKS, CARD_TILE_MAP_ALT, CARD_TILE_MAP_LABEL, CARD_TILE_MAP_PLACES, CARD_TILE_MAP_ROUTE_POINTS, CARD_TILE_PAGES, HOME_STACK_EXCLUDED_WIDGETS, HOME_STACK_INTERVALS, HOME_STACK_WIDGET_SIZES, MAX_CARD_BYTES, MAX_HOME_CHANGES, MAX_HOME_STACK_SHOW_REASON, MAX_HOME_STACK_SHOW_SECONDS, MIN_CARD_STALE_MINUTES, MIN_HOME_STACK_SHOW_SECONDS } from './home-limits.generated.js';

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
  'saturated_fat', 'sugar', 'fiber', 'caffeine', 'water', 'agent_status',
  'overnight', 'daytime', 'heart_rate', 'resting_heart_rate', 'hrv', 'recovery_hrv', 'cardio_recovery', 'cardio_fitness',
  'sleep', 'calendar', 'reminders', 'map',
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
export const LARGE_WIDGET_FALLBACK = 'Syncky on this phone has not reported support for large built-in widgets, so the request uses the expanded size.';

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

export function withoutLargeWidgets(changes, phone) {
  if (phone.home_stacks?.large_widgets === true || !Array.isArray(changes)) return { changes, fallback: false };
  let fallback = false;
  const fitted = changes.map(change => {
    if (!['add', 'resize'].includes(change?.op) || change.size !== 'large' || isLargeCard(change)
        || !supportsLargeHomeWidget(change.widget)) return change;
    fallback = true;
    return { ...change, size: 'expanded' };
  });
  return { changes: fallback ? fitted : changes, fallback };
}

const isHomeStackOperation = op => op === 'stack_set' || op === 'stack_remove' || op === 'stack_show';
export function lacksHomeStacks(command, stacks) {
  const ops = Array.isArray(command.changes) ? command.changes.map(change => change?.op) : [];
  return !stacks && (Object.hasOwn(command, 'accepts') || ops.some(isHomeStackOperation))
    || stacks?.show !== true && ops.includes('stack_show');
}

const stackOrders = ['in_turn', 'smart'];
const stackWidgets = (values, isWidget) => Array.isArray(values) && values.length >= 2 && values.every(isWidget)
  && new Set(values).size === values.length;
const stackSizes = id => HOME_STACK_WIDGET_SIZES[id.startsWith('card:') ? 'card' : id] ?? HOME_STACK_WIDGET_SIZES.default;
export const supportsLargeHomeWidget = id => widget(id) && stackSizes(id).includes('large');

const notOneLine = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\ud800-\udfff]/u;
function stackShowProblem(change) {
  if (!only(change, ['op', 'stack', 'widget', 'reason', 'for_s']) || !cardId(change.stack)) return 'unknown_change';
  if (!widget(change.widget)) return 'unknown_widget';
  const { reason, for_s: seconds } = change;
  const valid = (!Object.hasOwn(change, 'reason') || typeof reason === 'string'
      && [...reason].length <= MAX_HOME_STACK_SHOW_REASON && !notOneLine.test(reason))
    && (!Object.hasOwn(change, 'for_s') || Number.isSafeInteger(seconds)
      && seconds >= MIN_HOME_STACK_SHOW_SECONDS && seconds <= MAX_HOME_STACK_SHOW_SECONDS);
  return valid ? undefined : 'unknown_change';
}

export function homeStackChangeProblem(change, phone = {}) {
  if (change.op === 'stack_show') return stackShowProblem(change);
  if (change.op === 'stack_remove') return exact(change, ['op', 'stack']) && cardId(change.stack) ? undefined : 'unknown_change';
  if (!only(change, ['op', 'stack', 'widgets', 'size', 'interval_s', 'order', 'allow_show'])
      || (Object.hasOwn(change, 'stack') && !cardId(change.stack)) || !Array.isArray(change.widgets)) return 'unknown_change';
  if (!change.widgets.every(widget)) return 'unknown_widget';
  if (!stackWidgets(change.widgets, widget) || (phone !== null && change.widgets.length > (phone.home_stacks?.max_widgets ?? 8))) return 'unknown_change';
  if (change.widgets.some(id => HOME_STACK_EXCLUDED_WIDGETS.includes(id))) return 'cannot_stack';
  if (Object.hasOwn(change, 'size') && !change.widgets.every(id => stackSizes(id).includes(change.size))) return 'invalid_size';
  const valid = (!Object.hasOwn(change, 'interval_s') || HOME_STACK_INTERVALS.includes(change.interval_s))
    && (!Object.hasOwn(change, 'order') || stackOrders.includes(change.order))
    && (!Object.hasOwn(change, 'allow_show') || change.allow_show === true);
  return valid ? undefined : 'unknown_change';
}

function validAccepts(accepts) {
  return Array.isArray(accepts) && accepts.length <= 16 && accepts.every(cardId) && new Set(accepts).size === accepts.length;
}

function liveNeeds(card, phone) {
  const limits = cardCountLimits(phone);
  const needs = { blocks: new Set(), images: new Set(), video: new Set() };
  const visit = block => {
    if (!object(block)) return;
    if (block.t === 'image') {
      const blob = Object.hasOwn(block, 'blob');
      needs.blocks.add(blob ? 'image_blob' : 'image');
      needs.images.add(blob ? 'blob' : 'data');
    } else if (block.t === 'video') {
      needs.blocks.add(`video_${block.source?.kind}`);
      needs.video.add(block.source?.kind);
      if (object(block.poster) && Object.hasOwn(block.poster, 'blob')) needs.blocks.add('image_blob');
    } else if (CARD_LIVE_BLOCKS.includes(block.t)) needs.blocks.add(block.t);
    if (block.t === 'row') block.items?.forEach?.(visit);
    if (block.t === 'frames' || block.t === 'pages') keptParts(block, limits).forEach(part => part.forEach(visit));
    if (block.t === 'if' && phone?.card_vars) ifParts(block).forEach(part => part.forEach(visit));
  };
  for (const key of ['compact', 'expanded', 'large', 'detail']) {
    const blocks = card?.[key];
    const first = Array.isArray(blocks) ? blocks.findIndex(isPages) : -1;
    blocks?.forEach?.((block, index) => { if (!limits.trims || !isPages(block) || index === first) visit(block); });
  }
  return needs;
}

// A phone that has reported nothing yet decides for itself.
export function liveCardProblem(phone, command, warnings = []) {
  const isSignal = command?.type === 'card_signal', isVideoSignal = isSignal && command.signal?.kind?.startsWith('live_');
  const needs = isSignal ? { blocks: new Set(), images: new Set(), video: new Set(isVideoSignal ? ['webrtc'] : []) } : liveNeeds(command?.card, phone);
  if (!(isSignal || needs.blocks.size) || !phone.actions?.includes('card')) return;
  const report = phone.card_live;
  if (!report) return { code: 'action_unavailable', detail: 'live_cards_unsupported' };
  if (report.state === 'quick_connection_off') {
    const allowed = validCardLimitsCapability(phone.card_limits) ? phone.card_limits.without_quick_connection : [];
    if (isSignal || [...needs.blocks].some(block => !allowed.includes(block))) return { code: 'quick_connection_required' };
    const controls = ['button', 'toggle'].filter(block => needs.blocks.has(block));
    if (controls.length) warnings.push(`${controls.join(', ')}: Needs Quick connection`);
    return;
  }
  if (report.state === 'not_covered') return { code: 'agent_toolkit_required' };
  const missing = (names, reported) => reported !== undefined && [...names].some(name => !reported.includes(name));
  if (needs.video.has('webrtc') && missing(['webrtc'], report.video)) return { code: 'action_unavailable', detail: 'live_video_off' };
  if (missing(needs.images, report.images) || missing(needs.video, report.video)) return { code: 'action_unavailable', detail: 'stored_media_off' };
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

export const isLinkLabel = label => typeof label === 'string' && Boolean(label.trim()) && !unsafe.test(label) && !/[\u{d800}-\u{dfff}]/u.test(label);
export const isDocumentId = value => cardId(value);
const DOCUMENT_FORMATS = ['html'];
const refusedDocumentText = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u{d800}-\u{dfff}]/u;
export const isDocumentText = text => typeof text === 'string' && text !== '' && !refusedDocumentText.test(text);
export const opensDocuments = phone => Boolean(phone?.card_documents?.formats.some(format => DOCUMENT_FORMATS.includes(format)));

function readDocuments(documents, check) {
  const ids = new Set();
  const refuse = path => { check.field = path; return false; };
  if (!Array.isArray(documents)) return refuse('documents');
  for (const [index, document] of documents.entries()) {
    const path = `documents[${index}]`;
    if (!object(document) || !isDocumentId(document.id) || ids.has(document.id)) return refuse(path);
    ids.add(document.id);
    if (typeof document.format !== 'string') return refuse(`${path}.format`);
    if (!DOCUMENT_FORMATS.includes(document.format) || document.text === undefined) continue;
    if (!isDocumentText(document.text)) return refuse(`${path}.text`);
    check.documents.add(document.id);
  }
  return true;
}

const opensDocument = (target, check) => {
  if (Object.hasOwn(target, 'url') || !check.documents.has(target.document)) return false;
  check.opened.add(target.document);
  return true;
};

const cardSurfaces = ['compact', 'expanded', 'large', 'detail'];
const controlKinds = ['button', 'toggle', 'video', 'call'];

export function documentButtons(card) {
  const names = value => Array.isArray(value) ? value.flatMap(names) : !object(value) ? []
    : [...(value.t === 'list' && Array.isArray(value.items) ? value.items.filter(item => object(item) && Object.hasOwn(item, 'document')).map(item => item.document) : []),
      ...Object.values(value).flatMap(names)];
  return [...(Array.isArray(card.links) ? card.links : []).filter(link => object(link) && Object.hasOwn(link, 'document')).map(link => link.document),
    ...['compact', 'expanded', 'large', 'detail'].flatMap(key => names(card[key]))];
}

export function buttonBlocks(card) {
  const ids = value => Array.isArray(value) ? value.flatMap(ids) : !object(value) ? []
    : [...(value.t === 'button' ? [value.id] : []), ...Object.entries(value).flatMap(([key, held]) => key === 'set' ? [] : ids(held))];
  return new Set(['compact', 'expanded', 'large', 'detail'].flatMap(key => ids(card[key])));
}

export function withoutDocuments(card) {
  const copy = structuredClone(card);
  const strip = value => {
    if (Array.isArray(value)) value.forEach(strip);
    else if (object(value)) {
      if (value.t === 'list' && Array.isArray(value.items)) for (const item of value.items) if (object(item)) delete item.document;
      Object.values(value).forEach(strip);
    }
  };
  for (const key of ['compact', 'expanded', 'large', 'detail']) strip(copy[key]);
  delete copy.documents;
  if (Array.isArray(copy.links)) copy.links = copy.links.filter(link => !object(link) || !Object.hasOwn(link, 'document'));
  return copy;
}

const isSetBlock = block => object(block) && block.t === 'set';
const isCallBlock = block => object(block) && block.t === 'call';
const setters = ['button', 'call'];
const isIfBlock = block => object(block) && block.t === 'if';
const ifParts = block => [block.then, block.else].filter(Array.isArray);

// The phone drops a command that nests deeper without an answer. The command itself is one of the containers.
export const tooDeep = card => object(card) && exceedsJsonDepth(card, MAX_COMMAND_DEPTH - 1);

export const hasVars = card => {
  const holds = blocks => Array.isArray(blocks) && blocks.some(block => isSetBlock(block) || isIfBlock(block)
    || setters.includes(block?.t) && Object.hasOwn(block, 'set')
    || block?.t === 'row' && holds(block.items)
    || ['frames', 'pages'].includes(block?.t) && Array.isArray(block[block.t]) && block[block.t].some(part => holds(part?.blocks)));
  return object(card) && (card.vars !== undefined || card.vars_reset !== undefined || cardSurfaces.some(key => holds(card[key])));
};

// Takes a card that passed the check. replace gives the blocks for one block, or nothing to go on inside it.
// A row needs two children and a pages block two pages, so what is left of a smaller one takes its place.
// With limits, the pages that the phone drops itself stay as they are.
function rebuildCard(card, replace, limits) {
  const copy = { ...card }, trims = limits?.trims;
  for (const key of cardSurfaces) if (Object.hasOwn(copy, key)) {
    let paged = false;
    const rebuild = (blocks, seen = new Set()) => blocks.flatMap(block => {
      const taken = replace(block, rebuild, seen);
      if (taken) return taken;
      if (block.t === 'row') {
        const items = rebuild(block.items, seen);
        return items.length < 2 ? items : [{ ...block, items }];
      }
      if (block.t === 'frames') return [{ ...block, frames: block.frames.map(frame => ({ ...frame, blocks: rebuild(frame.blocks) })) }];
      if (block.t !== 'pages' || trims && paged) return [block];
      paged = true;
      const shown = block.pages.map(() => new Set(seen));
      const pages = block.pages.map((page, index) => trims && index >= limits.pages ? page : { ...page, blocks: rebuild(page.blocks, shown[index]) })
        .filter(page => page.blocks.length);
      shown.forEach(ids => ids.forEach(id => seen.add(id)));
      return pages.length > 1 ? [{ ...block, pages }] : pages[0]?.blocks ?? [];
    });
    copy[key] = rebuild(copy[key]);
  }
  return copy;
}

export function withoutVars(card, phone, repeated = new Set()) {
  const { vars, vars_reset, ...rest } = card, limits = cardCountLimits(phone);
  let again, kept = rebuildCard(rest, (block, rebuild) => {
    if (isSetBlock(block)) return [];
    if (isIfBlock(block)) return rebuild((vars[block.var] === block.is ? block.then : block.else) ?? []);
    if (!setters.includes(block.t)) return;
    const { set, ...button } = block;
    return [button];
  });
  // Two if blocks can show one control, but an older phone takes it only once. A page that ends empty lets the next one count.
  do {
    again = false;
    kept = rebuildCard(kept, (block, _, seen) => {
      if (!controlKinds.includes(block.t)) return;
      if (!seen.has(block.id)) {
        seen.add(block.id);
        return [block];
      }
      repeated.add(block.id);
      again = true;
      return [];
    }, limits);
  } while (again);
  return kept;
}

export function withoutCalls(card, removed = new Set()) {
  return rebuildCard(card, (block, rebuild) => {
    if (isCallBlock(block)) {
      removed.add(block.id);
      return [];
    }
    if (isIfBlock(block)) return [{ ...block, then: rebuild(block.then), ...(Object.hasOwn(block, 'else') && { else: rebuild(block.else) }) }];
  });
}

export function hasCalls(card) {
  const holds = blocks => Array.isArray(blocks) && blocks.some(block => isCallBlock(block) || isIfBlock(block) && ifParts(block).some(holds)
    || block?.t === 'row' && holds(block.items)
    || ['frames', 'pages'].includes(block?.t) && Array.isArray(block[block.t]) && block[block.t].some(part => holds(part?.blocks)));
  return object(card) && cardSurfaces.some(key => holds(card[key]));
}

export function validateCardLink(link, config = {}) {
  if (!object(link)) return removed('invalid');
  const { label, url } = link;
  if (!isLinkLabel(label)) return removed('bad_label', 'label');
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
  document: 'its document is missing, has no text or has an unknown format', message_body: 'SMS links take recipients only', bad_shortcut: 'Shortcuts link not supported', bad_label: 'label blank or not plain text',
};
const dropWarning = (path, reason) => `${path}: the phone will drop this link (${linkProblems[reason] ?? reason})`;
const defaultWarning = path => `${path}: unknown value; the phone will use the default`;

function checkSymbol(symbol, check, path) {
  if (symbol === undefined) return true;
  if (!object(symbol)) return false;
  const { name, mode = 'monochrome', tints, background, border, label, variable_value: variableValue } = symbol;
  if (typeof name !== 'string' || name.length > 128 || !/^[A-Za-z0-9]+(?:\.[A-Za-z0-9]+)*(?![\s\S])/.test(name)
      || !symbolModes.has(mode)) return false;
  if (tints !== undefined) {
    if (!Array.isArray(tints) || tints.length < 1 || !withinCount(tints.length, mode === 'palette' ? 3 : 1, check, `${path}.tints`)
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

const absentOr = (value, valid) => value === undefined || valid(value);
const refusedText = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\ud800-\udfff]/u;
function withinCount(count, max, check, path, unit = 'items') {
  if (count <= max) return true;
  if (!check?.limits.trims) return false;
  check.warnings.push(`${path}: the phone keeps up to ${max} ${unit}`);
  return true;
}
const textWithin = (min, max, check, path) => value => typeof value === 'string' && value.length >= min
  && !refusedText.test(value) && withinCount([...value].length, max, check, path, 'characters');
function validAlt(alt, max, check, path, decorative = false) {
  if (alt !== undefined) return textWithin(1, max, check, path)(alt);
  if (!decorative && !check.limits.trims) return false;
  if (!decorative) check.warnings.push(`${path}: the phone supplies a description`);
  return true;
}
const intWithin = (min, max) => value => Number.isSafeInteger(value) && value >= min && value <= max;
const oneOf = (...values) => value => values.includes(value);
const imageMagic = {
  'image/jpeg': bytes => bytes.subarray(0, 3).toString('hex') === 'ffd8ff',
  'image/png': bytes => bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a',
  'image/heic': bytes => bytes.toString('latin1', 4, 8) === 'ftyp'
    && ['heic', 'heix', 'mif1', 'msf1', 'hevc'].includes(bytes.toString('latin1', 8, 12)),
};

function validImageData(data, mime) {
  if (typeof data !== 'string') return false;
  const bytes = Buffer.from(data, 'base64');
  return bytes.length >= 16 && bytes.toString('base64') === data && imageMagic[mime](bytes);
}

const validBlob = blob => object(blob) && typeof blob.id === 'string' && /^[A-Za-z0-9_-]{1,64}(?![\s\S])/.test(blob.id)
  && isB64u(blob.key, { length: 32 }) && intWithin(29, 8_388_608)(blob.size);

const validImage = (image, allowBlob, check, path) => object(image) && Object.hasOwn(imageMagic, image.mime)
  && intWithin(1, 4096)(image.w) && intWithin(1, 4096)(image.h) && image.w * image.h <= 16_000_000
  && (Object.hasOwn(image, 'blob') ? allowBlob && !Object.hasOwn(image, 'data') && validBlob(image.blob) : validImageData(image.data, image.mime))
  && absentOr(image.decorative, value => typeof value === 'boolean') && validAlt(image.alt, 200, check, `${path}.alt`, image.decorative === true)
  && absentOr(image.fit, oneOf('cover', 'contain')) && absentOr(image.caption, textWithin(0, 80, check, `${path}.caption`));

function validStreamUrl(url, config) {
  if (typeof url !== 'string') return false;
  if (/^http:\/\//i.test(url)) {
    return !/[^!-~]/.test(url) && ['127.0.0.1', 'localhost'].includes(webHost(/^[^/?#]*/.exec(url.slice(7))[0])?.name);
  }
  return cardUrlTarget(url, config).target?.kind === 'web';
}

function validVideoSource(source, config) {
  if (!object(source)) return false;
  if (source.kind === 'clip') {
    return validBlob(source.blob) && source.mime === 'video/mp4'
      && Number.isFinite(source.duration_s) && source.duration_s > 0 && source.duration_s <= 15;
  }
  return source.kind === 'webrtc' || (source.kind === 'hls' && validStreamUrl(source.url, config));
}

const validWait = block => absentOr(block.wait_s, intWithin(5, 900));
const liveBlocks = {
  image: (block, check, path) => validImage(block, true, check, path),
  button: (block, check, path) => cardId(block.id) && textWithin(1, 40, check, `${path}.label`)(block.label) && checkSymbol(block.symbol, check, `${path}.symbol`)
    && absentOr(block.style, oneOf('plain', 'primary')) && validWait(block),
  toggle: (block, check, path) => cardId(block.id) && textWithin(1, 60, check, `${path}.label`)(block.label) && typeof block.on === 'boolean'
    && absentOr(block.detail, textWithin(0, 60)) && checkSymbol(block.symbol, check, `${path}.symbol`) && validWait(block),
  timer: (block, check, path) => Object.hasOwn(block, 'end') !== Object.hasOwn(block, 'start') && isCanonicalTimestamp(block.end ?? block.start)
    && absentOr(block.label, textWithin(0, 40, check, `${path}.label`)) && absentOr(block.done, textWithin(0, 60)) && absentOr(block.style, oneOf('large', 'inline')),
  video: (block, check, path) => cardId(block.id) && validVideoSource(block.source, check.config)
    && absentOr(block.poster, poster => validImage(poster, false, check, `${path}.poster`)) && absentOr(block.label, textWithin(0, 40, check, `${path}.label`)),
  frames: validFrames,
};

function validZone(zone) {
  if (zone === 'device' || zone === 'UTC') return true;
  if (typeof zone !== 'string' || !/^(?=[^/]*\/)[A-Za-z0-9_+/-]{1,64}(?![\s\S])/.test(zone)) return false;
  try { return Boolean(new Intl.DateTimeFormat(undefined, { timeZone: zone })); } catch { return false; }
}

const MAX_FRAMES = 48, MAX_FRAME_BLOCKS = 12;

function validFrames({ frames, repeat, tz, until, transition }, check, path) {
  if (!Array.isArray(frames) || frames.length < 1 || frames.length > MAX_FRAMES
      || !frames.every((frame, index) => object(frame) && isCanonicalTimestamp(frame.at) && Array.isArray(frame.blocks)
        && withinCount(frame.blocks.length, MAX_FRAME_BLOCKS, check, `${path}.frames[${index}].blocks`)
        && absentOr(frame.label, textWithin(0, Infinity)))) return false;
  const times = frames.map(frame => parseTimestamp(frame.at)), span = times.at(-1) - times[0];
  if (times.some((time, index) => index > 0 && time - times[index - 1] < 5_000)) return false;
  if (!absentOr(tz, validZone)) return false;
  if (repeat === 'daily' ? tz === undefined || 86_400_000 - span < 5_000
    : repeat !== undefined && !(object(repeat) && intWithin(10, 2_147_483_647)(repeat.every_s) && repeat.every_s * 1_000 >= span + 5_000)) return false;
  return absentOr(until, value => isCanonicalTimestamp(value) && parseTimestamp(value) > times[0])
    && absentOr(transition, oneOf('fade', 'slide', 'none'));
}

const keptParts = (block, limits) => (Array.isArray(block[block.t]) ? block[block.t] : [])
  .slice(0, limits.trims && block.t === 'pages' ? limits.pages : Infinity)
  .map(part => (Array.isArray(part?.blocks) ? part.blocks : []).slice(0, limits.trims && block.t === 'frames' ? MAX_FRAME_BLOCKS : Infinity));
// The index of the first block with a control that the phone refuses here, or -1. Pages, frames and the parts of if blocks may repeat a control of each other,
// but no part repeats one that always shows beside it, and none stands both inside and outside an if.
function badControl(blocks, limits, signatures, outside = new Set(), inside = new Set()) {
  let paged = false;
  const visit = block => {
    if (!object(block)) return true;
    if (controlKinds.includes(block.t)) {
      const { id, t, wait_s = 30 } = block, signature = `${t} ${wait_s}`;
      if (outside.has(id) || inside.has(id) || (signatures.get(id) ?? signature) !== signature) return false;
      signatures.set(id, signature);
      outside.add(id);
      return true;
    }
    if (block.t === 'row') return block.items.every(visit);
    if (!['if', 'frames', 'pages'].includes(block.t) || (isPages(block) && paged)) return true;
    paged ||= isPages(block);
    const branch = isIfBlock(block), parts = (branch ? ifParts(block) : keptParts(block, limits))
      .map(part => ({ part, outside: new Set(outside), inside: new Set(branch ? [] : inside) }));
    if (parts.some(({ part, ...shown }) => badControl(part, limits, signatures, shown.outside, shown.inside) >= 0)) return false;
    for (const shown of parts) {
      for (const id of shown.inside) inside.add(id);
      for (const id of shown.outside) if (!branch) outside.add(id); else if (!outside.has(id)) inside.add(id);
    }
    return true;
  };
  return blocks.findIndex(block => !visit(block));
}

function repeatedControl(card, surfaces, limits) {
  const signatures = new Map();
  for (const key of surfaces) {
    const index = badControl(card[key], limits, signatures);
    if (index >= 0) return `${key}[${index}]`;
  }
}

const validCoordinate = (lat, lon) => Number.isFinite(lat) && lat >= -90 && lat <= 90
  && Number.isFinite(lon) && lon >= -180 && lon <= 180;

function validMap({ places, route, alt, fallback }, check, path) {
  return Array.isArray(places) && places.length >= 1 && withinCount(places.length, check.limits.mapPlaces, check, `${path}.places`)
    && places.every((place, index) => object(place) && validCoordinate(place.lat, place.lon)
      && absentOr(place.label, textWithin(0, CARD_TILE_MAP_LABEL, check, `${path}.places[${index}].label`)))
    && absentOr(route, points => Array.isArray(points) && points.length >= 2 && withinCount(points.length, CARD_TILE_MAP_ROUTE_POINTS, check, `${path}.route`)
      && points.every(point => Array.isArray(point) && point.length === 2 && validCoordinate(point[0], point[1])))
    && validAlt(alt, CARD_TILE_MAP_ALT, check, `${path}.alt`) && absentOr(fallback, cardText);
}

function checkBlock(block, path, check, ...where) {
  const issue = blockProblem(block, path, check, ...where);
  if (issue) check.field ??= path;
  return issue;
}

const validVarValue = value => typeof value === 'boolean' || cardId(value);
const declares = (vars, name, value) => typeof name === 'string' && Object.hasOwn(vars, name)
  && validVarValue(value) && typeof value === typeof vars[name];

function validSet(set, check) {
  if (!object(set) || !Object.keys(set).length || !Object.entries(set).every(([name, value]) => declares(check.vars, name, value))) return false;
  for (const [name, value] of Object.entries(set)) check.reached.add(`${name} ${value}`);
  return true;
}

const warnBlock = (check, line, { t } = {}) => {
  check.warnings.push(line);
  check.blockWarnings.push({ line, call: t === 'call' });
};
const noFallback = (block, path, check) => {
  if (Object.hasOwn(block, 'fallback')) warnBlock(check, `${path}.fallback: send none; an older Syncky shows this text in place of the block`, block);
};

function ifProblem(block, path, check, tile, inRow, place) {
  if (place === 'frame' || !declares(check.vars, block.var, block.is) || !Array.isArray(block.then) || !absentOr(block.else, Array.isArray)) return 'card_invalid';
  noFallback(block, path, check);
  check.tests.push({ path, value: `${block.var} ${block.is}` });
  for (const part of ['then', 'else']) for (const [index, item] of (block[part] ?? []).entries()) {
    const issue = checkBlock(item, `${path}.${part}[${index}]`, check, tile, inRow, 'if');
    if (issue) return issue;
  }
}

const notOnSmallTile = (block, path, check) => {
  if (path.startsWith('compact[') && check.tiles) warnBlock(check, `${path}: the small tile does not draw this button`, block);
};
const validFace = (block, path, check) => textWithin(1, 40, check, `${path}.label`)(block.label)
  && checkSymbol(block.symbol, check, `${path}.symbol`) && absentOr(block.style, oneOf('plain', 'primary'));

// A home address or a VPN address means another device on another network, so a call needs a public name.
function validCallUrl(url, config) {
  if (typeof url !== 'string' || url.length > 2048 || !/^(?:[A-Za-z0-9._~:/?@!$&'()*+,;=-]|%[0-9A-Fa-f]{2})+$/.test(url)) return false;
  const { target } = cardUrlTarget(url, config);
  return target?.kind === 'web' && !target.local && /\.[a-z0-9-]*[a-z-][a-z0-9-]*$/.test(target.host)
    && !target.host.split('.').some(label => label.startsWith('0x')) && !inDomain(target.host, 'ts.net');
}

function callProblem(block, path, check) {
  const invalid = field => {
    check.field ??= `${path}.${field}`;
    return 'card_invalid';
  };
  if (!cardId(block.id)) return invalid('id');
  if (!validFace(block, path, check)) return 'card_invalid';
  if (!validCallUrl(block.url, check.config)) return invalid('url');
  if (!absentOr(block.key, key => typeof key === 'string' && WEBHOOK_SECRET_RE.test(key))) return invalid('key');
  if (Object.hasOwn(block, 'set') && !validSet(block.set, check)) return invalid('set');
  noFallback(block, path, check);
  notOnSmallTile(block, path, check);
}

function setProblem(block, path, check) {
  if (!validFace(block, path, check) || !validSet(block.set, check)) return 'card_invalid';
  noFallback(block, path, check);
  notOnSmallTile(block, path, check);
}

// place says what the block stands in: nothing, a page, a frame or an if.
function blockProblem(block, path, check, tile, inRow = false, place = undefined) {
  if (!object(block) || typeof block.t !== 'string' || !block.t.trim()) return 'card_invalid';
  if (block.t === 'pages') return 'card_invalid';
  if (isIfBlock(block)) return ifProblem(block, path, check, tile, inRow, place);
  if (isSetBlock(block)) return setProblem(block, path, check);
  if (isCallBlock(block)) return callProblem(block, path, check);
  if (block.t === 'button' && Object.hasOwn(block, 'set') && !validSet(block.set, check)) return 'card_invalid';
  if (block.t === 'map') return inRow || !validMap(block, check, path) ? 'card_invalid' : undefined;
  if ((block.t === 'row' || block.t === 'value') && !checkSymbol(block.symbol, check, `${path}.symbol`)) return 'card_invalid';
  if (block.t === 'list' && Array.isArray(block.items)) {
    for (const [index, item] of block.items.entries()) {
      if (!checkSymbol(item?.symbol, check, `${path}.items[${index}].symbol`)) return 'card_invalid';
      if (object(item) && Object.hasOwn(item, 'document')) {
        if (opensDocument(item, check)) continue;
        check.warnings.push(dropWarning(`${path}.items`, 'document'));
        delete item.url;
        delete item.document;
      }
      if (!object(item) || !Object.hasOwn(item, 'url')) continue;
      const result = validateCardItemUrl(item.url, check.config);
      if (result.outcome === 'dropped') {
        check.warnings.push(dropWarning(`${path}.items`, result.reason));
        delete item.url;
      }
    }
  }
  if (Object.hasOwn(liveBlocks, block.t)) {
    if (block.t === 'frames' && block.frames?.length > MAX_FRAMES) check.max_frames = MAX_FRAMES;
    if ((inRow && block.t !== 'button') || (place && block.t === 'frames') || !liveBlocks[block.t](block, check, path)) return 'card_invalid';
    for (const [index, frame] of (block.t === 'frames' ? block.frames : []).entries()) {
      for (const [inner, item] of frame.blocks.entries()) {
        const issue = checkBlock(item, `${path}.frames[${index}].blocks[${inner}]`, check, tile, false, 'frame');
        if (issue) return issue;
      }
    }
    return;
  }
  if (block.t === 'table') {
    const cell = value => typeof value === 'string' || Number.isFinite(value);
    const { columns, rows, align } = block;
    if (inRow || !Array.isArray(columns) || columns.length < 2 || !withinCount(columns.length, 4, check, `${path}.columns`) || !columns.every(cell) || !Array.isArray(rows)
        || rows.some(row => !Array.isArray(row) || row.length !== columns.length || !row.every(cell))
        || (align !== undefined && (!Array.isArray(align) || align.length !== columns.length
          || align.some(side => side !== 'start' && side !== 'end')))) return 'card_invalid';
    return;
  }
  if (block.t === 'row') {
    if (inRow || !Array.isArray(block.items) || block.items.length < 2) return 'card_invalid';
    for (const [index, item] of block.items.entries()) {
      const issue = checkBlock(item, `${path}.items[${index}]`, check, tile, true, place);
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

const cardText = value => typeof value === 'string' && !/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\ud800-\udfff]/u.test(value);
const isPages = block => object(block) && block.t === 'pages';

function checkPages(block, path, check, tile) {
  const { pages } = block;
  if (!Array.isArray(pages) || pages.length < 2 || !withinCount(pages.length, check.limits.pages, check, `${path}.pages`)
      || (Object.hasOwn(block, 'fallback') && !cardText(block.fallback))) return 'card_invalid';
  for (const [index, page] of pages.entries()) {
    if (!object(page) || !Array.isArray(page.blocks) || page.blocks.length < 1) return 'card_invalid';
    for (const [inner, item] of page.blocks.entries()) {
      const issue = checkBlock(item, `${path}.pages[${index}].blocks[${inner}]`, check, tile, false, 'page');
      if (issue) return issue;
    }
  }
}

export const CARD_PAGES_FALLBACK = 'Syncky on this phone has not reported support for pages in a card. An older Syncky shows the fallback text of the pages block, or leaves the block out when it has none. Update Syncky on the phone to show the pages.';

const tooManyCardPages = max => `This card has more pages than Syncky on this phone accepts, so the phone refuses the whole card. Send at most ${max} pages.`;

export const cardPageCount = card => object(card) ? Math.max(0, ...['compact', 'expanded', 'large', 'detail']
  .flatMap(key => Array.isArray(card[key]) ? card[key].filter(isPages) : [])
  .map(({ pages }) => Array.isArray(pages) ? pages.length : 0)) : 0;

export function cardPagesWarning(count, phone) {
  const { card_pages } = phone;
  if (!card_pages) return CARD_PAGES_FALLBACK;
  if (cardCountLimits(phone).trims) return;
  if (count > card_pages.max) return tooManyCardPages(card_pages.max);
}

export const LEGACY_CARD_BYTES = 131072;
export const LEGACY_MAP_PLACES = 8;
export const LEGACY_CARD_PAGES = 6;
function cardCountLimits(phone) {
  const trims = phone == null || validCardLimitsCapability(phone.card_limits) && phone.card_limits.trims;
  return { trims, mapPlaces: trims ? phone?.card_limits?.map_places ?? CARD_TILE_MAP_PLACES : LEGACY_MAP_PLACES,
    pages: trims ? (validCardPagesCapability(phone?.card_pages) ? phone.card_pages.max : CARD_TILE_PAGES) : LEGACY_CARD_PAGES };
}
export const cardByteLimit = phone => phone == null ? MAX_CARD_BYTES
  : Math.min(MAX_CARD_BYTES, validCardLimitsCapability(phone.card_limits) ? phone.card_limits.card_bytes : LEGACY_CARD_BYTES);

export function cardCheck(card, { bytes, phone, maxBytes = MAX_CARD_BYTES, ...config } = {}) {
  if (!object(card)) return { problem: 'card_invalid', warnings: [] };
  if (tooDeep(card)) return { problem: 'card_invalid', warnings: [], field: 'card' };
  const check = { config, warnings: [], blockWarnings: [], limits: cardCountLimits(phone), documents: new Set(), opened: new Set(),
    vars: {}, reached: new Set(), tests: [], tiles: Object.hasOwn(card, 'expanded') }, copy = structuredClone(card);
  const result = problem => ({ problem, warnings: problem ? [] : check.limits.trims ? check.warnings.slice(0, 8) : check.warnings, max_frames: check.max_frames, field: check.field, schemaCard: copy, opened: check.opened, blockWarnings: check.blockWarnings });
  if ((bytes ?? Buffer.byteLength(JSON.stringify(card))) > Math.min(maxBytes, MAX_CARD_BYTES)) return result('too_large');
  if (!positiveInt(card.schema) || !cardId(card.id) || !Number.isSafeInteger(card.revision) || card.revision < 0
      || !isCanonicalTimestamp(card.generated_at) || typeof card.title !== 'string' || typeof card.summary !== 'string') return result('card_invalid');
  if (!checkSymbol(copy.symbol, check, 'symbol')) return result('card_invalid');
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
  if (card.documents !== undefined && !readDocuments(card.documents, check)) return result('card_invalid');
  for (const [key, valid] of [['vars', value => object(value) && Object.entries(value).every(([name, first]) => cardId(name) && validVarValue(first))],
    ['vars_reset', value => typeof value === 'boolean']]) {
    if (Object.hasOwn(card, key) && !valid(card[key])) {
      check.field = key;
      return result('card_invalid');
    }
  }
  if (Object.hasOwn(card, 'vars')) check.vars = card.vars;
  for (const [name, first] of Object.entries(check.vars)) check.reached.add(`${name} ${first}`);
  const surfaces = cardSurfaces.filter(key => Object.hasOwn(card, key));
  if ((surfaces.every(key => key === 'large') && !card.answers) || surfaces.some(key => !Array.isArray(card[key]))) return result('card_invalid');
  if (card.stale_after !== undefined) {
    const duration = typeof card.stale_after === 'string' && /^P(?:(\d+)D)?(?:T(?=\d)(?:(\d+)H)?(?:(\d+)M)?)?(?![\s\S])/.exec(card.stale_after);
    const minutes = duration && (1440 * Number(duration[1] ?? 0) + 60 * Number(duration[2] ?? 0) + Number(duration[3] ?? 0));
    if (!duration || minutes < MIN_CARD_STALE_MINUTES) {
      check.field = 'stale_after';
      return result('card_invalid');
    }
  }
  for (const key of surfaces) {
    let pagers = 0;
    for (const [index, block] of copy[key].entries()) {
      if (isPages(block) && ++pagers > 1) {
        if (!check.limits.trims) return result('card_invalid');
        check.warnings.push(`${key}[${index}]: the phone keeps only the first pages block`);
      }
      const issue = (isPages(block) ? checkPages : checkBlock)(block, `${key}[${index}]`, check, key !== 'detail');
      if (issue) {
        check.field ??= `${key}[${index}]`;
        return result(issue);
      }
    }
  }
  for (const { path, value } of check.tests) if (!check.reached.has(value)) {
    warnBlock(check, `${path}: then never shows, because no first value and no button gives ${value.replace(' ', ' the value ')}`);
  }
  const repeat = repeatedControl(card, surfaces, check.limits);
  if (repeat) {
    check.field = repeat;
    return result('card_invalid');
  }
  if (phone?.card_call?.allowed === false && hasCalls(card)) {
    check.warnings.unshift('call: calls to a server are off for this agent on the phone, so a tap asks first and calls nothing until they are allowed; use an ordinary button until then');
  }
  if (card.links !== undefined) {
    if (!Array.isArray(card.links)) return result('card_invalid');
    copy.links = copy.links.filter((link, index) => {
      const outcome = !object(link) || !Object.hasOwn(link, 'document') ? validateCardLink(link, config)
        : !isLinkLabel(link.label) ? removed('bad_label') : opensDocument(link, check) ? { outcome: 'accepted' } : removed('document');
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

export function repeatsField(text) {
  try { rawCardBytes(text); } catch { return true; }
  return false;
}

export function homeActionCheck(kind, inner, raw, config, phone) {
  if (kind === 'card' && inner.v === 1 && inner.commands?.length === 1 && inner.commands[0]?.version === 1
      && isHomeCommandId(inner.commands[0].command_id) && inner.commands[0].remove === undefined) {
    let check;
    try { check = cardCheck(inner.commands[0].card, { ...config, bytes: rawCardBytes(raw), maxBytes: cardByteLimit(phone), phone }); }
    catch { return { problem: 'card_invalid', warnings: [] }; }
    return { ...check, schemaInner: check.problem ? inner : { ...inner, commands: [{ ...inner.commands[0], card: check.schemaCard }] } };
  }
  return { problem: homeActionProblem(kind, inner, raw, config, phone), warnings: [], schemaInner: inner };
}

export function homeActionProblem(kind, inner, raw, config, phone) {
  if (inner.v !== 1 || inner.commands?.length !== 1) return 'not_single';
  const command = inner.commands[0];
  if (command.version !== 1 || !isHomeCommandId(command.command_id)) return 'card_invalid';
  if (kind === 'card') {
    if (command.remove !== undefined) return cardId(command.remove?.id) && Number.isSafeInteger(command.remove.revision)
      && command.remove.revision >= 0 && command.card === undefined ? undefined : 'card_invalid';
    try { return cardProblem(command.card, { ...config, bytes: rawCardBytes(raw), maxBytes: cardByteLimit(phone), phone }); }
    catch { return 'card_invalid'; }
  }
  if (!Array.isArray(command.changes) || !validHomeChangeCount(command.changes.length)) return 'too_many_changes';
  if (Object.hasOwn(command, 'if_revision') && !isHomeRevision(command.if_revision)) return 'unknown_change';
  if (Object.hasOwn(command, 'accepts') && !validAccepts(command.accepts)) return 'unknown_change';
  for (const change of command.changes) {
    if (!object(change)) return 'unknown_change';
    if (isHomeLayoutOperation(change.op)) {
      if (change.op === 'status' && command.changes.length !== 1) return 'unknown_change';
      const detail = homeLayoutChangeProblem(change);
      if (detail) return detail;
      continue;
    }
    if (isHomeStackOperation(change.op)) {
      const detail = homeStackChangeProblem(change, phone);
      if (detail) return detail;
      continue;
    }
    if (!widget(change.widget)) return 'unknown_widget';
    if (['add', 'resize'].includes(change.op) && change.size === 'large' && !supportsLargeHomeWidget(change.widget)) return 'invalid_size';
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
  'unknown_stack', 'too_many_stacks', 'cannot_stack', 'not_in_stack', 'rate_limited',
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
    || exact(row, ['accepted']) && row.accepted === true
    || exact(row, ['layout']) && cardId(row.layout);
}

const validSnapshotStack = stack => exact(stack, ['stack', 'widgets', 'size', 'interval_s', 'order', 'allow_show'])
  && cardId(stack.stack) && stackWidgets(stack.widgets, resultWidget) && layoutSize(stack.size)
  && Number.isSafeInteger(stack.interval_s) && stack.interval_s >= 0 && stackOrders.includes(stack.order) && typeof stack.allow_show === 'boolean';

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
  if (object(home) && Object.hasOwn(home, 'stacks')) {
    if (!Array.isArray(home.stacks) || !home.stacks.every(validSnapshotStack)) return false;
    snapshotKeys.push('stacks');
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

function largeTileHeight(block) {
  const { characters_per_line: line, rows } = tileSizes.tiles.large;
  const height = key => tileSizes.blocks[key].large_height ?? tileSizes.blocks[key].height;
  switch (block.t) {
    case 'text': return height('text_line') * String(block.text).split('\n').reduce((sum, part) => sum + Math.max(1, Math.ceil(part.length / line)), 0);
    case 'value': return height(block.label === undefined && block.change === undefined ? 'value' : 'value_with_label');
    case 'timer': return height(block.style === 'inline' ? 'timer_inline' : block.label === undefined ? 'timer' : 'timer_with_label');
    case 'list': return height('list_row') * Math.min(block.items.length, rows) + (block.title === undefined ? 0 : height('list_title'));
    case 'chart': return height(block.title === undefined ? 'chart' : 'chart_with_title_and_days');
    case 'image': case 'map': case 'button': case 'toggle': return height(block.t);
    case 'set': case 'call': return height('button');
    default: return Infinity;
  }
}

const fitsLargeTile = ({ large, links = [], answers }) => !answers
  && large.reduce((sum, block) => sum + largeTileHeight(block) + tileSizes.block_gap, -tileSizes.block_gap)
    + Math.min(links.length, CARD_TILE_LINKS) * tileSizes.blocks.link.height <= tileSizes.tiles.large.height;

const rowFields = { list: 'items', table: 'rows' };

function holdsBlock(blocks, block) {
  const field = rowFields[block.t];
  return blocks.some(other => {
    if (field === undefined || other.t !== block.t) return isDeepStrictEqual(block, other);
    let next = 0;
    for (const row of other[field]) if (next < block[field].length && isDeepStrictEqual(block[field][next], row)) next += 1;
    return next === block[field].length && isDeepStrictEqual({ ...block, [field]: [] }, { ...other, [field]: [] });
  });
}

export function largerTileLines(card, phone, { clipped = [], warnings = [], partial } = {}) {
  if (partial || phone?.cards?.large !== true || !Array.isArray(card?.large) || [...clipped, ...warnings].some(({ reason }) => reason === 'count')
      || clipped.some(({ path }) => path.startsWith('large'))) return [];
  const cut = new Set(warnings.filter(({ reason }) => reason === 'hidden' || reason === 'truncated').map(({ surface }) => surface));
  if (cut.has('large') || !fitsLargeTile(card)) return [];
  return ['compact', 'expanded'].filter(size => cut.has(size) && Array.isArray(card[size]) && card[size].every(block => holdsBlock(card.large, block)))
    .map(size => `${tileName(size)}: shows more in large`);
}

export { cardId as isCardId, widget as isHomeWidget };
