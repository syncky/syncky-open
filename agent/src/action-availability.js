export function validReportedActions(actions) {
  return Array.isArray(actions) && actions.length <= 64 && actions.every((kind, index) =>
    typeof kind === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(kind) && (index === 0 || actions[index - 1] < kind));
}

export function validCardsCapability(cards) {
  const names = (values, supported) => Array.isArray(values) && values.length <= supported.length
    && new Set(values).size === values.length && values.every(value => supported.includes(value));
  return cards !== null && typeof cards === "object" && Object.keys(cards).length === (Object.hasOwn(cards, "large") ? 6 : 5) && cards.schema === 1
    && (cards.large === undefined || typeof cards.large === "boolean")
    && typeof cards.links === "boolean" && typeof cards.answers === "boolean"
    && names(cards.blocks, ["value", "text", "list", "row", "gauge", "progress", "chart", "segments", "table"])
    && names(cards.chart_styles, ["line", "area", "bar", "point"]);
}

export function validCardPagesCapability(pages) {
  return pages !== null && typeof pages === "object" && !Array.isArray(pages) && Object.keys(pages).length === 1
    && Number.isInteger(pages.max) && pages.max >= 2 && pages.max <= 0x7fffffff;
}

// Later phones may add formats and fields here; an exact check would make them look like phones without documents.
export function validCardDocumentsCapability(documents) {
  return documents !== null && typeof documents === "object" && !Array.isArray(documents)
    && Array.isArray(documents.formats) && documents.formats.every(name => typeof name === "string");
}

export function validCardVarsCapability(vars) {
  return vars !== null && typeof vars === "object" && !Array.isArray(vars)
    && Number.isInteger(vars.row_buttons) && vars.row_buttons >= 1 && vars.row_buttons <= 0x7fffffff;
}

export function validCardCallCapability(call) {
  return call !== null && typeof call === "object" && !Array.isArray(call)
    && Number.isInteger(call.timeout_s) && call.timeout_s >= 1 && call.timeout_s <= 0x7fffffff;
}

export function validCardLimitsCapability(limits) {
  const count = value => Number.isInteger(value) && value >= 1 && value <= 0x7fffffff;
  return limits !== null && typeof limits === "object" && !Array.isArray(limits) && Object.keys(limits).length === 4
    && count(limits.card_bytes) && count(limits.map_places) && typeof limits.trims === "boolean"
    && Array.isArray(limits.without_quick_connection)
    && new Set(limits.without_quick_connection).size === limits.without_quick_connection.length
    && limits.without_quick_connection.every(name => typeof name === "string" && /^[a-z][a-z0-9_]{0,63}(?![\s\S])/.test(name));
}

export function validHomeStacksCapability(stacks) {
  const list = (values, valid) => Array.isArray(values) && values.length <= 64 && values.every(valid);
  return stacks !== null && typeof stacks === "object" && !Array.isArray(stacks)
    && [stacks.max_widgets, stacks.max_stacks].every(value => Number.isSafeInteger(value) && value > 0)
    && list(stacks.intervals, value => Number.isSafeInteger(value) && value >= 0)
    && list(stacks.orders, value => typeof value === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(value))
    && typeof stacks.show === "boolean"
    && (!Object.hasOwn(stacks, "large_widgets") || typeof stacks.large_widgets === "boolean");
}

// The phone adds names in later versions, so an unknown name or field is not an error here.
export function validCardLive(live) {
  const names = values => values === undefined || (Array.isArray(values) && values.length <= 64
    && values.every(value => typeof value === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(value)));
  return live !== null && typeof live === "object" && !Array.isArray(live)
    && typeof live.state === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(live.state)
    && (live.events === undefined || typeof live.events === "boolean")
    && names(live.blocks) && names(live.images) && names(live.video);
}

export function cardLiveReport({ state, blocks, events, images, video }) {
  return { state, ...(blocks && { blocks }), ...(events !== undefined && { events }), ...(images && { images }), ...(video && { video }) };
}

const targetFields = { calendar_event: "calendar", reminder: "list" };
export const isActionTargetName = name => typeof name === "string" && [...name].length <= 255
  && /[^ \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]/u.test(name)
  && !/[\u0000-\u001f\u007f-\u009f\ud800-\udfff]/u.test(name);
export const isActionTargetToken = token => typeof token === "string" && /^[0-9a-f]{32}(?![\s\S])/.test(token);

export const actionTargetField = kind => targetFields[kind];

export function validActionTargets(targets) {
  if (targets === null || typeof targets !== "object" || Array.isArray(targets)) return false;
  const entries = Object.entries(targets);
  return entries.length > 0 && entries.every(([kind, target]) => kind in targetFields && target !== null && typeof target === "object"
    && Object.keys(target).length === ("set" in target ? 3 : 2) && (!("set" in target) || isActionTargetToken(target.set))
    && Array.isArray(target.allowed) && target.allowed.length >= 1
    && target.allowed.every(isActionTargetName) && new Set(target.allowed).size === target.allowed.length && target.allowed.includes(target.default));
}

export function reportedTargetIds(ids, member) {
  if (ids === null || typeof ids !== "object" || Array.isArray(ids)) return undefined;
  const entries = Object.entries(ids);
  const valid = entries.every(([, list]) => Array.isArray(list) && list.length > 0
    && list.every(item => item !== null && typeof item === "object" && Object.keys(item).length === 2
      && isActionTargetToken(item.id) && isActionTargetName(item.name))
    && new Set(list.map(item => item.id)).size === list.length);
  const kept = valid ? entries.filter(([kind]) => (Object.hasOwn(targetFields, kind) ? member.action_targets : member.read_targets)?.[kind]) : [];
  return kept.length > 0 ? Object.fromEntries(kept) : undefined;
}

const readKinds = ["calendar_read", "reminder_read"];

export function validReadTargets(targets) {
  if (targets === null || typeof targets !== "object" || Array.isArray(targets)) return false;
  const entries = Object.entries(targets);
  return entries.length > 0 && entries.every(([kind, target]) => readKinds.includes(kind) && target !== null && typeof target === "object"
    && Object.keys(target).length === 2 && isActionTargetToken(target.set)
    && Array.isArray(target.allowed) && target.allowed.length >= 1
    && target.allowed.every(isActionTargetName) && new Set(target.allowed).size === target.allowed.length);
}
