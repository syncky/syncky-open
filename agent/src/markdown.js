import { MAX_CARD_BYTES } from './home-limits.generated.js';
import { decodeEntities, ENTITY, escapeHtml, HTML_TAG } from './html-tags.js';

const MAX_DEPTH = 50;
const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const RULE = /^ {0,3}(?:-[ ]*-[ ]*-[- ]*|\*[ ]*\*[ ]*\*[* ]*|_[ ]*_[ ]*_[_ ]*)$/;
const HEADING = /^ {0,3}(#{1,6})(?: (.*))?$/;
const QUOTE = /^ {0,3}> ?/;
const ITEM = /^( {0,3})([-*+]|\d{1,9}[.)])( +|$)/;
const HTML_BLOCK = /^ {0,3}<(?:!--|\/?(?:address|article|aside|blockquote|body|br|caption|center|col|colgroup|dd|details|div|dl|dt|figcaption|figure|footer|h[1-6]|head|header|hr|html|li|link|main|meta|nav|ol|p|pre|section|style|summary|svg|table|tbody|td|tfoot|th|thead|title|tr|ul|script|form|input|textarea|select|button|iframe|object|embed|video|audio|base)(?=[\s/>]|$))/i;
const RAW_BLOCK = /^ {0,3}<(?:(!--)|(pre|style|script|textarea|svg)(?=[\s>]|$))/i;
const URL_TEXT = /https?:\/\/[^\s<>"]+/y;
const AUTOLINK = /<([a-z][a-z0-9+.-]{1,31}:[^\s<>]*|[^\s<>@"]+@[^\s<>@"]+)>/iy;
const blank = line => line.trim() === '';

// A row may leave out cells, so a small table can become very large.
const MAX_TABLE_CHARS = MAX_CARD_BYTES;
export class TableTooLarge extends Error {}

export function markdownToHtml(text) {
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
    .map(line => line.replace(/^[ \t]+/, indent => indent.replace(/\t/g, '    ')));
  return blocks(lines, 0);
}

function rowCells(line) {
  const cells = [''];
  const row = line.trim().replace(/^\|/, '');
  for (let i = 0; i < row.length; i++) {
    if (row[i] === '\\' && row[i + 1] === '|') { cells[cells.length - 1] += '|'; i++; }
    else if (row[i] === '|') cells.push('');
    else cells[cells.length - 1] += row[i];
  }
  if (cells.length > 1 && blank(cells.at(-1))) cells.pop();
  return cells.map(cell => cell.trim());
}

function tableAlign(lines, at) {
  if (!lines[at].includes('|') || lines[at + 1] === undefined || !/^[ |:-]+$/.test(lines[at + 1])) return;
  const cells = rowCells(lines[at + 1]);
  if (cells.length !== rowCells(lines[at]).length || !cells.every(cell => /^:?-+:?$/.test(cell))) return;
  return cells.map(cell => cell.endsWith(':') ? cell.startsWith(':') ? 'center' : 'right' : cell.startsWith(':') ? 'left' : undefined);
}

const startsBlock = line => FENCE.test(line) || HEADING.test(line) || RULE.test(line) || QUOTE.test(line) || HTML_BLOCK.test(line)
  || (/^ {0,3}(?:[-*+]|1[.)]) +\S/.test(line));

function blocks(lines, depth, tight = false) {
  if (depth > MAX_DEPTH) return escapeHtml(lines.join('\n'));
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (blank(line)) { i++; continue; }
    const fence = FENCE.exec(line);
    if (fence && !(fence[1][0] === '`' && fence[2].includes('`'))) {
      const body = [], close = new RegExp('^ {0,3}' + fence[1][0] + '{' + fence[1].length + ',} *$'), indent = /^ */.exec(line)[0].length;
      for (i++; i < lines.length && !close.test(lines[i]); i++) body.push(lines[i].replace(new RegExp('^ {0,' + indent + '}'), ''));
      i++;
      out.push('<pre><code>' + escapeHtml(body.join('\n')) + '\n</code></pre>');
      continue;
    }
    if (/^ {4}/.test(line)) {
      const body = [];
      for (; i < lines.length && (/^ {4}/.test(lines[i]) || blank(lines[i])); i++) body.push(lines[i].slice(4));
      out.push('<pre><code>' + escapeHtml(body.join('\n').trimEnd()) + '\n</code></pre>');
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) {
      const level = heading[1].length, title = (heading[2] ?? '').trim().replace(/(?:^| )#+$/, '');
      out.push('<h' + level + '>' + inline(title.trim(), depth) + '</h' + level + '>');
      i++;
      continue;
    }
    if (RULE.test(line)) { out.push('<hr>'); i++; continue; }
    if (QUOTE.test(line)) {
      const body = [];
      for (; i < lines.length && !blank(lines[i]) && (QUOTE.test(lines[i]) || !startsBlock(lines[i])); i++) body.push(lines[i].replace(QUOTE, ''));
      out.push('<blockquote>\n' + blocks(body, depth + 1) + '\n</blockquote>');
      continue;
    }
    if (ITEM.test(line)) {
      const list = readList(lines, i, depth);
      out.push(list.html);
      i = list.next;
      continue;
    }
    if (HTML_BLOCK.test(line)) {
      const raw = RAW_BLOCK.exec(line), body = [];
      const end = raw && (raw[1] ? '-->' : '</' + raw[2].toLowerCase());
      for (; i < lines.length; i++) {
        if (!end && blank(lines[i])) break;
        body.push(lines[i]);
        if (end && lines[i].toLowerCase().includes(end)) { i++; break; }
      }
      out.push(body.join('\n'));
      continue;
    }
    const align = tableAlign(lines, i);
    if (align) {
      const row = (cells, tag) => '<tr>' + align.map((side, at) => '<' + tag + (side ? ' style="text-align:' + side + '"' : '') + '>'
        + inline(cells[at] ?? '', depth) + '</' + tag + '>').join('') + '</tr>';
      const head = row(rowCells(line), 'th'), body = [];
      let size = head.length;
      for (i += 2; i < lines.length && !blank(lines[i]) && !startsBlock(lines[i]); i++) {
        body.push(row(rowCells(lines[i]), 'td'));
        size += body.at(-1).length;
        if (size > MAX_TABLE_CHARS) throw new TableTooLarge();
      }
      out.push('<table>\n<thead>' + head + '</thead>\n<tbody>' + body.join('\n') + '</tbody>\n</table>');
      continue;
    }
    const body = [];
    let level;
    for (; i < lines.length && !blank(lines[i]); i++) {
      if (body.length && /^ {0,3}(?:=+|-+) *$/.test(lines[i])) { level = lines[i].includes('=') ? 1 : 2; i++; break; }
      if (body.length && (startsBlock(lines[i]) || tableAlign(lines, i))) break;
      body.push(lines[i].trimStart());
    }
    const content = inline(body.join('\n').trimEnd(), depth);
    out.push(level ? '<h' + level + '>' + content + '</h' + level + '>' : tight ? content : '<p>' + content + '</p>');
  }
  return out.join('\n');
}

function readList(lines, at, depth) {
  const first = ITEM.exec(lines[at])[2], ordered = /\d/.test(first), kind = first.at(-1), items = [];
  let i = at, loose = false;
  while (i < lines.length) {
    const marker = ITEM.exec(lines[i]);
    if (!marker || marker[2].at(-1) !== kind || /\d/.test(marker[2]) !== ordered || RULE.test(lines[i])) break;
    const spaces = marker[3].length > 4 || marker[3].length === 0 ? 1 : marker[3].length;
    const width = marker[1].length + marker[2].length + spaces, body = [lines[i].slice(width)];
    let gap = false;
    for (i++; i < lines.length; i++) {
      if (blank(lines[i])) { gap = true; body.push(''); continue; }
      const indented = /^ */.exec(lines[i])[0].length >= width;
      if (!indented && (gap || startsBlock(lines[i]) || ITEM.test(lines[i]))) break;
      if (indented && gap) loose = true;
      gap = false;
      body.push(indented ? lines[i].slice(width) : lines[i]);
    }
    if (gap && i < lines.length && ITEM.exec(lines[i])?.[2].at(-1) === kind) loose = true;
    items.push(body);
  }
  const start = ordered ? Number.parseInt(first, 10) : 1, tag = ordered ? 'ol' : 'ul';
  return { next: i, html: '<' + tag + (start !== 1 ? ' start="' + start + '"' : '') + '>\n'
    + items.map(body => '<li>' + blocks(body, depth + 1, !loose) + '</li>').join('\n') + '\n</' + tag + '>' };
}

function closingBracket(text, at) {
  let open = 0;
  for (let i = at; i < text.length; i++) {
    if (text[i] === '\\') i++;
    else if (text[i] === '[') open++;
    else if (text[i] === ']' && --open === 0) return i;
  }
  return -1;
}

function destination(text, at) {
  if (text[at] !== '(') return;
  let i = at + 1, url = '';
  while (/\s/.test(text[i] ?? '')) i++;
  if (text[i] === '<') {
    const end = text.indexOf('>', i);
    if (end < 0 || text.slice(i, end).includes('\n')) return;
    url = text.slice(i + 1, end);
    i = end + 1;
  } else {
    let open = 0;
    for (; i < text.length && !/\s/.test(text[i]); i++) {
      if (text[i] === '\\' && /[()\\]/.test(text[i + 1] ?? '')) { url += text[++i]; continue; }
      if (text[i] === '(') open++;
      if (text[i] === ')' && open-- === 0) break;
      url += text[i];
    }
  }
  const rest = /\s*(?:"((?:[^"\\]|\\[\s\S])*)"|'((?:[^'\\]|\\[\s\S])*)')?\s*\)/y;
  rest.lastIndex = i;
  const match = rest.exec(text);
  return match ? { url: decodeEntities(url), title: match[1] ?? match[2], end: rest.lastIndex } : undefined;
}

const sticky = (pattern, text, at) => { pattern.lastIndex = at; return pattern.exec(text); };
const plainText = html => decodeEntities(html.replace(/<[^>]*>/g, ''));

function inline(text, depth) {
  if (depth > MAX_DEPTH) return escapeHtml(text);
  const parts = [];
  let plain = '', tagEnd = -1;
  const push = part => { if (plain) parts.push(plain); plain = ''; if (part !== undefined) parts.push(part); };
  for (let i = 0; i < text.length;) {
    const c = text[i];
    if (c === '\\') {
      if (text[i + 1] === '\n') { plain += '<br>\n'; i += 2; }
      else if (/[!-/:-@[-`{-~]/.test(text[i + 1] ?? '')) { plain += escapeHtml(text[i + 1]); i += 2; }
      else { plain += c; i++; }
      continue;
    }
    if (c === '`') {
      let run = 1;
      while (text[i + run] === '`') run++;
      let end = -1;
      for (let j = i + run; (j = text.indexOf('`', j)) >= 0;) {
        let width = 1;
        while (text[j + width] === '`') width++;
        if (width === run) { end = j; break; }
        j += width;
      }
      if (end < 0) { plain += text.slice(i, i + run); i += run; continue; }
      const code = text.slice(i + run, end).replace(/\n/g, ' ');
      push('<code>' + escapeHtml(/^ .*\S.* $/.test(code) ? code.slice(1, -1) : code) + '</code>');
      i = end + run;
      continue;
    }
    if (c === '[' || (c === '!' && text[i + 1] === '[')) {
      const picture = c === '!', open = picture ? i + 1 : i, close = closingBracket(text, open);
      const target = close < 0 ? undefined : destination(text, close + 1);
      if (target) {
        const content = inline(text.slice(open + 1, close), depth + 1);
        const title = target.title === undefined ? '' : ' title="' + escapeHtml(decodeEntities(target.title)) + '"';
        const button = picture ? undefined : /^(answer|page|press):(.*)$/i.exec(target.url);
        if (button) push('<syncky-button ' + button[1].toLowerCase() + '="' + escapeHtml(button[2]) + '">' + content + '</syncky-button>');
        else push(picture ? '<img src="' + escapeHtml(target.url) + '" alt="' + escapeHtml(plainText(content)) + '"' + title + '>'
          : '<a href="' + escapeHtml(target.url) + '"' + title + '>' + content + '</a>');
        i = target.end;
        continue;
      }
    }
    if (c === '<') {
      const link = sticky(AUTOLINK, text, i);
      if (link) {
        push('<a href="' + escapeHtml((/^[a-z][a-z0-9+.-]*:/i.test(link[1]) ? '' : 'mailto:') + link[1]) + '">' + escapeHtml(link[1]) + '</a>');
        i = AUTOLINK.lastIndex;
        continue;
      }
      if (tagEnd < i) tagEnd = text.indexOf('>', i) < 0 ? Infinity : text.indexOf('>', i);
      const tag = tagEnd < Infinity && sticky(HTML_TAG, text, i);
      if (tag) { push(tag[0]); i = HTML_TAG.lastIndex; continue; }
    }
    if (c === 'h' && !/[a-z0-9]/i.test(text[i - 1] ?? '')) {
      const link = sticky(URL_TEXT, text, i);
      if (link) {
        let url = link[0].replace(/[?!.,:;*_~'\]]+$/, '');
        while (url.endsWith(')') && url.split(')').length > url.split('(').length) url = url.slice(0, -1);
        push('<a href="' + escapeHtml(url) + '">' + escapeHtml(url) + '</a>');
        i += url.length;
        continue;
      }
    }
    if (c === '&') {
      const entity = sticky(ENTITY, text, i);
      plain += entity ? entity[0] : '&amp;';
      i += entity ? entity[0].length : 1;
      continue;
    }
    if (c === '*' || c === '_' || (c === '~' && text[i + 1] === '~')) {
      let run = 1;
      while (text[i + run] === c) run++;
      const before = text[i - 1] ?? ' ', after = text[i + run] ?? ' ', mark = /[\p{P}\p{S}]/u;
      const left = !/\s/.test(after) && (!mark.test(after) || /\s/.test(before) || mark.test(before));
      const right = !/\s/.test(before) && (!mark.test(before) || /\s/.test(after) || mark.test(after));
      push({ c, run, size: run, open: c === '_' ? left && (!right || mark.test(before)) : left, close: c === '_' ? right && (!left || mark.test(after)) : right });
      i += run;
      continue;
    }
    if (c === '\n') { plain = / {2,}$/.test(plain) ? plain.trimEnd() + '<br>\n' : plain + '\n'; i++; continue; }
    plain += escapeHtml(c);
    i++;
  }
  push();
  return emphasis(parts);
}

function emphasis(parts) {
  const openers = [];
  const before = new Map(), after = new Map();
  const add = (map, at, tag, first) => map.set(at, first ? tag + (map.get(at) ?? '') : (map.get(at) ?? '') + tag);
  parts.forEach((part, at) => {
    if (typeof part === 'string') return;
    if (part.close) for (let k = openers.length - 1; k >= 0 && part.run > 0; k--) {
      const opener = parts[openers[k]];
      if (opener.c !== part.c || ((opener.close || part.open) && (opener.size + part.size) % 3 === 0 && (opener.size % 3 !== 0 || part.size % 3 !== 0))) continue;
      while (opener.run > 0 && part.run > 0) {
        const width = opener.run >= 2 && part.run >= 2 ? 2 : 1;
        if (part.c === '~' && width === 1) break;
        const tag = part.c === '~' ? 'del' : width === 2 ? 'strong' : 'em';
        add(after, openers[k], '<' + tag + '>', true);
        add(before, at, '</' + tag + '>', false);
        opener.run -= width;
        part.run -= width;
      }
      openers.length = opener.run > 0 ? k + 1 : k;
    }
    if (part.open && part.run > 0) openers.push(at);
  });
  return parts.map((part, at) => typeof part === 'string' ? part : (before.get(at) ?? '') + part.c.repeat(part.run) + (after.get(at) ?? '')).join('');
}
