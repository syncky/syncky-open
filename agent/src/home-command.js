import { LocalStateError } from './config.js';
import { homeGoalOptionsProblem, homeLayoutChangeProblem, homeSourceKind, homeSourceNamesProblem, homeStackChangeProblem, isHomeRevision, supportsLargeHomeWidget } from './home-cards.js';

const invalid = () => new LocalStateError('invalid_input', 'invalid Home command');
const anchors = ['after', 'before', 'first', 'last'];
const numeric = /^(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/;
const goalValueFlags = ['unit', 'kind', 'start', 'start-date'];
const layoutFlags = ['name', 'widgets', 'layout', 'from', 'until', 'days', 'default'];
const stackFlags = ['interval', 'order', 'allow-show', 'for'];

function stackShow(stack, widget, flags) {
  const { reason, for: seconds } = flags;
  if (widget === undefined || ['size', 'interval', 'order', 'allow-show', 'if-revision', ...layoutFlags].some(key => flags[key] !== undefined)
      || (seconds !== undefined && !/^\d+$/.test(seconds))) throw invalid();
  return { op: 'stack_show', stack, widget, ...(reason !== undefined && { reason }), ...(seconds !== undefined && { for_s: Number(seconds) }) };
}

function stackChange(subcommand, id, flags, member) {
  if (subcommand === 'show') return stackShow(id, member, flags);
  if (member !== undefined || flags.for !== undefined || flags.reason !== undefined) throw invalid();
  const { widgets, size, interval, order, 'allow-show': allowShow } = flags;
  const allowed = { set: ['widgets'], remove: [] }[subcommand];
  if (!allowed || layoutFlags.some(key => flags[key] !== undefined && !allowed.includes(key))
      || (subcommand === 'remove' && [size, interval, order, allowShow].some(value => value !== undefined))
      || (interval !== undefined && !/^\d+$/.test(interval))) throw invalid();
  if (subcommand === 'remove') return { op: 'stack_remove', stack: id };
  return { op: 'stack_set', ...(id !== undefined && { stack: id }), widgets: widgets?.split(','), ...(size !== undefined && { size }),
    ...(interval !== undefined && { interval_s: Number(interval) }), ...(order !== undefined && { order }), ...(allowShow && { allow_show: true }) };
}

function layoutChange(operation, subcommand, id, flags) {
  const { name, widgets, layout, from, until, days, default: defaultLayout } = flags;
  const op = ['layout', 'rule'].includes(operation) ? `${operation}_${subcommand}` : operation;
  const allowed = {
    layout_save: ['name'], layout_set: ['name', 'widgets'], layout_remove: [],
    rule_set: ['layout', 'from', 'until', 'days'], rule_remove: [], schedule: ['default'], status: [],
  }[op];
  if (!allowed || layoutFlags.some(key => flags[key] !== undefined && !allowed.includes(key))) throw invalid();
  switch (op) {
    case 'layout_save': return { op, layout: id, name };
    case 'layout_set':
      return { op, layout: id, name, widgets: widgets?.split(',').map(entry => {
        const colon = entry.indexOf(':', entry.startsWith('card:') ? 5 : 0);
        return colon < 0 ? { widget: entry } : { widget: entry.slice(0, colon), size: entry.slice(colon + 1) };
      }) };
    case 'layout_remove': return { op, layout: id };
    case 'rule_set':
      return { op, rule: id, layout, from, ...(until !== undefined && { until }), ...(days !== undefined && { days: days.split(',') }) };
    case 'rule_remove': return { op, rule: id };
    case 'schedule':
      if (id !== undefined || (subcommand !== undefined && !['on', 'off'].includes(subcommand))) throw invalid();
      return { op, ...(subcommand !== undefined && { on: subcommand === 'on' }),
        ...(defaultLayout !== undefined && { default: defaultLayout }) };
    case 'status':
      if (subcommand !== undefined || id !== undefined) throw invalid();
      return { op };
  }
}

export async function homeCommand([operation, widget, option, member], flags, readInput) {
  if (member !== undefined && operation !== 'stack') throw invalid();
  const revision = flags['if-revision'];
  if (revision !== undefined && !isHomeRevision(revision)) throw invalid();
  const ifRevision = revision === undefined ? {} : { if_revision: revision };
  const layoutCommand = ['layout', 'rule', 'schedule', 'status'].includes(operation);
  const anchorKeys = anchors.filter(key => flags[key] !== undefined);
  const hasGoalValueFlags = goalValueFlags.some(key => flags[key] !== undefined);
  if (anchorKeys.length > 1 || (anchorKeys.length && !['add', 'move'].includes(operation))
      || (flags.size !== undefined && !['add', 'stack'].includes(operation)) || (flags.reason !== undefined && !['apply', 'stack'].includes(operation))
      || ((hasGoalValueFlags || flags.clear) && operation !== 'goal')
      || ((flags.calendar !== undefined || flags.list !== undefined) && operation !== 'source')
      || (operation !== 'stack' && stackFlags.some(key => flags[key] !== undefined))
      || (!layoutCommand && operation !== 'stack' && layoutFlags.some(key => flags[key] !== undefined))) throw invalid();
  if (operation === 'apply') {
    if (widget !== undefined || typeof flags.json !== 'string') throw invalid();
    const text = await readInput(flags.json);
    let input;
    try { input = JSON.parse(text); } catch { throw invalid(); }
    if (Array.isArray(input)) input = { changes: input };
    if (!input || typeof input !== 'object' || Object.keys(input).some(key => !['changes', 'reason', 'if_revision'].includes(key))
        || !Array.isArray(input.changes) || (input.reason !== undefined && flags.reason !== undefined)
        || (input.if_revision !== undefined && (revision !== undefined || !isHomeRevision(input.if_revision)))) throw invalid();
    return { body: { changes: input.changes, ...(input.reason !== undefined && { reason: input.reason }),
      ...(flags.reason !== undefined && { reason: flags.reason }),
      ...(input.if_revision !== undefined && { if_revision: input.if_revision }), ...ifRevision } };
  }
  if (layoutCommand) {
    if (typeof flags.json === 'string') throw invalid();
    const change = layoutChange(operation, widget, option, flags);
    if (homeLayoutChangeProblem(change)) throw invalid();
    return { body: { changes: [change], ...ifRevision } };
  }
  if (!widget || typeof flags.json === 'string') throw invalid();
  if (operation === 'stack') {
    const change = stackChange(widget, option, flags, member);
    if (homeStackChangeProblem(change, null)) throw invalid();
    return { body: { changes: [change], ...ifRevision } };
  }
  if (operation === 'result') {
    if (option !== undefined || flags.wait !== undefined || revision !== undefined) throw invalid();
    return { resultId: widget };
  }
  if (operation === 'source') {
    const source = homeSourceKind(widget);
    if (!source || option !== undefined || flags[source.flag] === undefined
        || (flags.calendar !== undefined && flags.list !== undefined)) throw invalid();
    const names = flags[source.flag];
    const namesProblem = homeSourceNamesProblem(names);
    if (namesProblem) throw new LocalStateError('schema_invalid', 'invalid Home source names', { detail: namesProblem });
    return { source: { widget, names }, ...ifRevision };
  }
  const anchor = Object.fromEntries(anchorKeys.map(key => [key, flags[key]]));
  let change;
  if (operation === 'add' && option === undefined) {
    change = { op: operation, widget, ...(flags.size !== undefined && { size: flags.size }), ...anchor };
  } else if (operation === 'remove' && option === undefined) {
    change = { op: operation, widget };
  } else if (operation === 'move' && option === undefined && anchorKeys.length === 1) {
    change = { op: operation, widget, ...anchor };
  } else if (operation === 'resize' && (['compact', 'expanded'].includes(option) || (option === 'large' && supportsLargeHomeWidget(widget)))) {
    change = { op: operation, widget, size: option };
  } else if (operation === 'goal') {
    const { unit, kind, start, 'start-date': startDate } = flags;
    if (flags.clear && option === undefined && !hasGoalValueFlags) change = { op: operation, widget, clear: true };
    if (!flags.clear && option !== undefined && numeric.test(option) && unit !== undefined) {
      if (start !== undefined && !numeric.test(start)) throw invalid();
      change = { op: operation, widget, value: Number(option), unit, ...(kind !== undefined && { kind }),
        ...(start !== undefined && { start: Number(start) }), ...(startDate !== undefined && { start_date: startDate }) };
      const detail = homeGoalOptionsProblem(change);
      if (detail) throw new LocalStateError('schema_invalid', 'local schema validation failed', { detail });
    }
  }
  if (!change) throw invalid();
  return { body: { changes: [change], ...ifRevision } };
}
