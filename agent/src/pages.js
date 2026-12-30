import fs from 'node:fs';
import { dirname, extname, relative, resolve, isAbsolute, sep } from 'node:path';
import { LocalStateError } from './config.js';
import { isDocumentId, isDocumentText, validateCardLink } from './home-cards.js';
import { decodeEntities, escapeHtml, htmlTags } from './html-tags.js';
import { markdownToHtml, TableTooLarge } from './markdown.js';

const PICTURE_TYPES = [
  { mime: 'image/png', magic: '89504e470d0a1a0a' },
  { mime: 'image/jpeg', magic: 'ffd8ff' },
];
const NEVER_WORKS = new Set(['script', 'form', 'input', 'textarea', 'select', 'button', 'iframe', 'object', 'embed', 'video', 'audio', 'base']);

export class PageError extends LocalStateError {
  constructor(hint, { code = 'invalid_input', detail } = {}) {
    super(code, hint, { detail });
    this.hint = hint;
  }
}
const badPage = hint => new PageError(hint, { detail: 'bad_page' });

export function parsePages(values = []) {
  const names = new Set();
  return values.map(value => {
    const at = value.indexOf('='), name = value.slice(0, Math.max(at, 0)), files = value.slice(at + 1).split(',');
    if (!isDocumentId(name) || files.some(path => !path)) {
      throw badPage('Use --page <name>=<file>[,<file>...]. A name has 1 to 40 characters: a to z, 0 to 9, _ or -.');
    }
    if (names.has(name)) throw badPage(`Two pages have the name ${name}. Put several files of one page into one --page, with commas.`);
    names.add(name);
    return { name, files };
  });
}

export const readPages = pages => pages.map(({ name, files }) => ({ files, document: { id: name, format: 'html', text: files.map(readPart).join('\n') } }));

const asciiOnly = text => text.replace(/[\t\n\r]/g, '').replace(/[^!-~]+/g, part => encodeURIComponent(part.toWellFormed()));

// The phone opens a link only as it is written, and an address with a space or a letter such as ö is no address there.
export function withEncodedLinks(html, source) {
  const parts = [];
  let at = 0;
  for (const { name, closing, attributes } of htmlTags(html)) {
    const link = closing || !['a', 'syncky-button'].includes(name) ? undefined : attributes.find(attribute => attribute.name === 'href');
    if (!link) continue;
    const quoted = /["']/.test(html[link.from] ?? ''), from = link.from + (quoted ? 1 : 0), to = link.to - (quoted ? 1 : 0);
    const written = html.slice(from, to).trim(), host = /^https:\/\/(?:&#?\w+;|[^/?#])*/i.exec(written)?.[0];
    if (host === undefined) continue;
    const rest = written.slice(host.length).replace(/&#?\w+;|[^!-~]+/g, part => {
      if (!part.startsWith('&')) return asciiOnly(part);
      const text = decodeEntities(part);
      if (text === part) throw badPage(`${source}: the link ${written.slice(0, 200)} holds ${part}. Write the character itself, or &amp; for a plain &.`);
      return /^[!-~]$/.test(text) ? part : asciiOnly(text);
    });
    if (host + rest === html.slice(from, to)) continue;
    parts.push(html.slice(at, from), host, rest);
    at = to;
  }
  return parts.join('') + html.slice(at);
}

const BUTTON_TARGETS = ['answer', 'page', 'href', 'press'];

export function pageButtons(text, source) {
  if (typeof text !== 'string') return [];
  return [...htmlTags(text)].filter(({ name, closing }) => name === 'syncky-button' && !closing).map(({ attributes }) => {
    const targets = attributes.filter(({ name }) => BUTTON_TARGETS.includes(name));
    if (targets.length !== 1) throw badPage(`${source}: a <syncky-button> takes exactly one of answer, page, href and press.`);
    const [{ name: kind, value = '' }] = targets;
    if (kind === 'answer' && !/^[1-9]\d{0,3}$/.test(value)) throw badPage(`${source}: answer takes the number of an option, counted from 1.`);
    if (kind === 'href' && (!/^https:/i.test(value) || validateCardLink({ label: 'Open', url: value }).outcome !== 'accepted')) {
      throw badPage(`${source}: href of a <syncky-button> takes a full https address.`);
    }
    return { kind, value: kind === 'answer' ? Number(value) : value };
  });
}

function readBytes(path, shown = path) {
  try { return fs.readFileSync(path); }
  catch (error) { throw badPage(`${shown} cannot be read (${error.code ?? 'unknown error'}).`); }
}

function readPart(path) {
  const type = extname(path).toLowerCase();
  if (!['.html', '.md'].includes(type)) throw badPage(`${path}: a page is made of .html and .md files.`);
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(readBytes(path)); }
  catch (error) { throw error instanceof PageError ? error : badPage(`${path} is not UTF-8 text.`); }
  if (!text.trim()) throw badPage(`${path} is empty.`);
  if (!isDocumentText(text)) throw badPage(`${path} has control characters that a page cannot hold.`);
  let html = text;
  if (type === '.md') {
    try { html = markdownToHtml(text); }
    catch (error) { throw error instanceof TableTooLarge ? badPage(`${path}: a table is larger than a whole card can be. Shorten it.`) : error; }
  }
  return withPictures(html, path);
}

function withPictures(html, path) {
  const parts = [];
  let at = 0, count = 0;
  for (const { name, closing, attributes } of htmlTags(html)) {
    if (closing) continue;
    const value = key => attributes.find(attribute => attribute.name === key)?.value;
    if (NEVER_WORKS.has(name) || (name === 'link' && /(?:^|\s)stylesheet(?:\s|$)/i.test(value('rel') ?? '')) || (name === 'meta' && value('http-equiv') !== undefined)) {
      throw badPage(`${path}: <${name}> never works in a page on the phone. Remove it.`);
    }
    if (name === 'img') count++;
    const source = name === 'img' ? attributes.find(attribute => attribute.name === 'src') : undefined;
    if (!source || /^\s*data:/i.test(source.value)) continue;
    parts.push(html.slice(at, source.from), '"', escapeHtml(picture(source.value.trim(), path, count)), '"');
    at = source.to;
  }
  return parts.join('') + html.slice(at);
}

function picture(address, page, number) {
  if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(address)) {
    throw badPage(`${page}: picture ${number} has a web address. The phone loads nothing from the network. Save the picture next to the page and name the file.`);
  }
  let name;
  try { name = decodeURIComponent(address.replace(/[?#].*$/s, '')); } catch { name = address; }
  let folder, file;
  try {
    folder = fs.realpathSync(dirname(resolve(page)));
    file = fs.realpathSync(resolve(folder, name));
  } catch (error) { throw badPage(`${page}: the picture ${name} cannot be read (${error.code ?? 'unknown error'}).`); }
  const inside = relative(folder, file);
  if (!inside || inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
    throw badPage(`${page}: the picture ${name} is outside the folder of the page. Put it into that folder.`);
  }
  const bytes = readBytes(file, `${page}: the picture ${name}`), start = bytes.subarray(0, 8).toString('hex');
  const type = PICTURE_TYPES.find(({ magic }) => start.startsWith(magic));
  if (!type) throw badPage(`${page}: the picture ${name} is not PNG or JPEG.`);
  return `data:${type.mime};base64,${bytes.toString('base64')}`;
}
