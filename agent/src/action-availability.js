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

const readKinds = ["calendar_read", "reminder_read"];

export function validReadTargets(targets) {
  if (targets === null || typeof targets !== "object" || Array.isArray(targets)) return false;
  const entries = Object.entries(targets);
  return entries.length > 0 && entries.every(([kind, target]) => readKinds.includes(kind) && target !== null && typeof target === "object"
    && Object.keys(target).length === 2 && isActionTargetToken(target.set)
    && Array.isArray(target.allowed) && target.allowed.length >= 1
    && target.allowed.every(isActionTargetName) && new Set(target.allowed).size === target.allowed.length);
}
