import fs from 'node:fs';
import { homeBootstrapBase64 } from './embedded-skill.js';
import { MAX_ENVELOPE_BYTES, parseDocumentJSON, validateSkillPayload } from './skill-document.js';

let document;
export function homeSkillDocument() {
  if (document) return document;
  const envelope = homeBootstrapBase64 === null
    ? fs.readFileSync(new URL('../skills/syncky-home/bootstrap.json', import.meta.url))
    : Buffer.from(homeBootstrapBase64, 'base64');
  document = validateSkillPayload(Buffer.from(parseDocumentJSON(envelope, MAX_ENVELOPE_BYTES).payload, 'base64'));
  return document;
}

export const homeSkillSchemas = () => Object.values(homeSkillDocument().schemas).map(text => JSON.parse(text));
