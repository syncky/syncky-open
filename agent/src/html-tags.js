const ATTRIBUTE = String.raw`[\s/]+[^\s/>=][^\s/>=]*(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'>][^\s>]*(?=[\s>])))?`;
export const HTML_TAG = new RegExp(`<!--[\\s\\S]*?-->|</?[a-z][^\\s/>]*(?:${ATTRIBUTE})*[\\s/]*>`, 'iy');
export const ENTITY = /&(?:#\d{1,7}|#x[0-9a-f]{1,6}|[a-z][a-z0-9]{1,31});/iy;

const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
export const escapeHtml = text => text.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
export const decodeEntities = text => text.replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|([a-z]+));/gi, (all, decimal, hex, name) => {
  if (name) return Object.hasOwn(named, name) ? named[name] : all;
  const code = decimal ? Number(decimal) : Number.parseInt(hex, 16);
  return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : all;
});

const RAW_TEXT = new Set(['style', 'script', 'title', 'textarea', 'xmp', 'iframe', 'noembed', 'noframes']);

const FOREIGN = new Set(['svg', 'math']);
const HTML_INSIDE_SVG = new Set(['foreignobject', 'desc', 'title']);

// Inside SVG and MathML a browser reads <title>, <style> and the like as ordinary tags, and <x/> closes itself.
export function* htmlTags(html) {
  const outer = [];
  const start = /<(\/?)([a-z][^\s/>]*)/iy;
  const attribute = /[\s/]*([^\s/>=][^\s/>=]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>][^\s>]*)))?/y;
  for (let at = 0; (at = html.indexOf('<', at)) >= 0;) {
    if (html.startsWith('<!--', at)) {
      const end = html.indexOf('-->', at + 4);
      if (end < 0) return;
      at = end + 3;
      continue;
    }
    start.lastIndex = at;
    const open = start.exec(html);
    if (!open) { at++; continue; }
    const attributes = [];
    let end = start.lastIndex;
    for (;;) {
      attribute.lastIndex = end;
      const match = attribute.exec(html);
      if (!match) break;
      const value = match[2] ?? match[3] ?? match[4];
      const quoted = match[2] !== undefined || match[3] !== undefined;
      const to = attribute.lastIndex, from = value === undefined ? to : to - value.length - (quoted ? 2 : 0);
      attributes.push({ name: match[1].toLowerCase(), value: value === undefined ? '' : decodeEntities(value), from, to });
      end = to;
    }
    const close = html.indexOf('>', end);
    const slash = close > end && html[close - 1] === '/';
    end = close < 0 ? html.length : close + 1;
    const name = open[2].toLowerCase(), closing = open[1] === '/', foreign = FOREIGN.has(outer.at(-1));
    const empty = slash && !closing && (foreign || FOREIGN.has(name));
    yield { name, closing, empty, attributes, start: at, end };
    at = end;
    if (closing && outer.includes(name)) outer.length = outer.lastIndexOf(name);
    else if (!closing && !empty && (FOREIGN.has(name) || (outer.at(-1) === 'svg' && HTML_INSIDE_SVG.has(name)))) outer.push(name);
    if (!closing && !foreign && RAW_TEXT.has(name)) {
      const stop = html.slice(at).search(new RegExp('</' + name + '(?=[\\s/>])', 'i'));
      if (stop < 0) return;
      at += stop;
    }
  }
}

const BLOCKS = new Set(['p', 'div', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'li', 'tr', 'br', 'hr', 'table', 'ul', 'ol', 'pre', 'blockquote', 'section', 'article', 'header', 'footer', 'figure', 'figcaption', 'dt', 'dd']);

export function htmlText(html) {
  let text = '', at = 0, hidden;
  const visible = html.replace(/<!--[\s\S]*?(?:-->|$)/g, '');
  for (const tag of htmlTags(visible)) {
    if (!hidden) text += visible.slice(at, tag.start).replace(/\s+/g, ' ');
    if (hidden && tag.closing && tag.name === hidden) hidden = undefined;
    else if (!hidden && !tag.closing && !tag.empty && ['style', 'script', 'title'].includes(tag.name)) hidden = tag.name;
    if (BLOCKS.has(tag.name)) text += '\n';
    else if (['td', 'th'].includes(tag.name)) text += ' ';
    at = tag.end;
  }
  if (!hidden) text += visible.slice(at).replace(/\s+/g, ' ');
  return decodeEntities(text).split('\n').map(line => line.replace(/ +/g, ' ').trim()).filter(Boolean).join('\n');
}
