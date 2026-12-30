import Ajv from 'ajv/dist/2020.js';
import { homeSkillSchemas } from './home-skill-document.js';

const MAX_UNKNOWN = 8;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const selectors = ['t', 'kind'];

let defs;
const cardDefs = () => defs ??= homeSkillSchemas().find(doc => doc.$defs?.command_action_card).$defs;

function resolved(schema) {
  while (schema?.$ref) schema = cardDefs()[schema.$ref.slice('#/$defs/'.length)];
  return schema;
}

const selected = (schema, value) => selectors.map(key => {
  const expected = schema.properties?.[key]?.const;
  return expected === undefined || value[key] === undefined ? null : value[key] === expected;
}).find(match => match !== null) ?? null;

function parts(input, value, holds, sure = true) {
  const schema = resolved(input);
  if (!object(schema)) return [];
  const own = [{ schema, sure }];
  for (const part of schema.allOf ?? []) own.push(...parts(part, value, holds, sure));
  const branches = [...(schema.oneOf ?? []), ...(schema.anyOf ?? [])]
    .map(branch => ({ branch, match: object(value) ? selected(resolved(branch), value) : null }));
  const matched = branches.some(({ match }) => match === true);
  for (const { branch, match } of branches) if (match === true || (match === null && !matched)) {
    own.push(...parts(branch, value, holds, match === true));
  }
  if (schema.then) {
    const applies = holds?.(schema.if, value);
    if (applies !== false) own.push(...parts(schema.then, value, holds, applies === true));
  }
  return own;
}

const child = (path, key) => path ? `${path}.${key}` : key;
const shownKey = key => /^[A-Za-z_][A-Za-z0-9_-]{0,39}$/.test(key) ? key : JSON.stringify(key.slice(0, 40));

function knownFields(active) {
  const fields = new Map();
  for (const { schema } of active) for (const [key, field] of Object.entries(schema.properties ?? {})) {
    fields.set(key, [...(fields.get(key) ?? []), ...(object(field) ? [field] : [])]);
  }
  return fields;
}

const blockKinds = () => cardDefs().card_leaf.oneOf.at(-1).properties.t.not.enum;

const cardSchema = [{ $ref: '#/$defs/card_body' }];

export function unknownCardFields(card) {
  const found = [];
  function visit(value, schemas, path) {
    if (Array.isArray(value)) {
      const items = schemas.flatMap(schema => parts(schema, value)).map(({ schema }) => schema.items).filter(object);
      if (items.length) value.forEach((item, index) => visit(item, items, `${path}[${index}]`));
      return;
    }
    if (!object(value)) return;
    const fields = knownFields(schemas.flatMap(schema => parts(schema, value)));
    if (!fields.size || (fields.has('t') && !blockKinds().includes(value.t))) return;
    for (const [key, item] of Object.entries(value)) {
      if (fields.has(key)) visit(item, fields.get(key), child(path, key));
      else found.push(`${child(path, shownKey(key))}: unknown field, the phone ignores it. Known here: ${[...fields.keys()].join(', ')}`);
    }
  }
  visit(card, cardSchema, '');
  return found.length <= MAX_UNKNOWN ? found
    : [...found.slice(0, MAX_UNKNOWN), `${found.length - MAX_UNKNOWN} more unknown fields`];
}

const validators = new Map();
let ajv;
function holds(schema, value) {
  if (!validators.has(schema)) {
    ajv ??= new Ajv({ strict: false, validateFormats: false });
    validators.set(schema, ajv.compile({ ...schema, $defs: cardDefs() }));
  }
  return validators.get(schema)(value);
}

export function invalidCardField(card) {
  function visit(value, schemas, path) {
    if (schemas.every(schema => holds(schema, value))) return;
    const active = schemas.flatMap(schema => parts(schema, value, holds));
    if (Array.isArray(value)) {
      const items = active.map(({ schema }) => schema.items).filter(object);
      for (const [index, item] of items.length ? value.entries() : []) {
        const issue = visit(item, items, `${path}[${index}]`);
        if (issue) return issue;
      }
    } else if (object(value)) {
      const known = knownFields(active), selector = selectors.find(key => known.has(key) && !Object.hasOwn(value, key));
      if (selector) return child(path, selector);
      for (const { schema, sure } of active) {
        const missing = sure && schema.required?.find(key => !Object.hasOwn(value, key));
        if (missing) return child(path, missing);
      }
      for (const [key, fields] of known) {
        if (!Object.hasOwn(value, key)) continue;
        const issue = visit(value[key], fields, child(path, key));
        if (issue) return issue;
      }
    }
    return path || undefined;
  }
  return visit(card, cardSchema, '');
}
