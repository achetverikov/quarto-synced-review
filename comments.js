// Turns "comment on this selected text of the rendered page" into a CriticMarkup edit
// of the .qmd: {==selected text==}{>>JC: comment<<}, the form criticmarkup.lua renders.
// Pure text in, edit out, so it can be tested without VS Code.
const { alnum } = require('./headings');

const FENCE = /^ {0,3}(\x60{3,}|~{3,})(.*)$/;

function lineTable(text) {
  const lines = [];
  const eol = /\r\n|\n|\r/g;
  let start = 0;
  for (let match; (match = eol.exec(text));) {
    lines.push({ start, end: match.index, text: text.slice(start, match.index) });
    start = eol.lastIndex;
  }
  lines.push({ start, end: text.length, text: text.slice(start) });
  return lines;
}

// For every line: the index of the closing fence of the code chunk it belongs to, if any.
function fenceClose(lines) {
  const close = new Array(lines.length);
  let open;
  let marker;
  lines.forEach((line, i) => {
    const match = line.text.match(FENCE);
    if (open === undefined) {
      if (match) {
        open = i;
        marker = match[1];
      }
    } else if (match && match[1][0] === marker[0] && match[1].length >= marker.length &&
        !match[2].trim()) {
      for (let k = open; k <= i; k++) close[k] = i;
      open = undefined;
    }
  });
  return close;
}

function blockEnd(lines, close, from) {
  let end = from;
  while (end + 1 < lines.length && lines[end + 1].text.trim() && close[end + 1] === undefined &&
      !FENCE.test(lines[end + 1].text) && !/^:{3,}/.test(lines[end + 1].text)) end++;
  return end;
}

// The last line inside the ::: div that opens on line `from` (divs may nest).
function divEnd(lines, close, from) {
  let depth = 1;
  for (let i = from + 1; i < lines.length; i++) {
    if (close[i] !== undefined) continue;
    if (/^:{3,}\s*$/.test(lines[i].text)) depth--;
    else if (/^:{3,}\s*\S/.test(lines[i].text)) depth++;
    if (!depth) return i - 1;
  }
  return lines.length - 1;
}

// Letters and digits of the region's prose, each with its offset in the text. Code chunks,
// inline code and existing {>>comments<<} are left out: the rendered page shows none of
// them as the text a reader would select.
function proseStream(text, lines, close, from, to) {
  let chars = '';
  const offsets = [];
  for (let i = from; i <= to; i++) {
    if (close[i] !== undefined) continue;
    const { start, text: line } = lines[i];
    for (let k = 0; k < line.length;) {
      if (line[k] === '\x60') {
        const run = line.slice(k).match(/^\x60+/)[0];
        const end = line.indexOf(run, k + run.length);
        k = end === -1 ? k + run.length : end + run.length;
      } else if (line.startsWith('{>>', k)) {
        const end = line.indexOf('<<}', k);
        k = end === -1 ? k + 3 : end + 3;
      } else {
        const char = String.fromCodePoint(line.codePointAt(k));
        for (const letter of alnum(char)) {
          chars += letter;
          offsets.push(start + k);
        }
        k += char.length;
      }
    }
  }
  return { chars, offsets };
}

// Keep emphasis markers balanced when the selection cuts through *italic* or **bold**.
function balance(text, s, e, marker) {
  const count = (from, to) => text.slice(from, to).split(marker).length - 1;
  if (count(s, e) % 2 === 0) return [s, e];
  let end = e;
  while (text[end] === marker) end++;
  if (end > e && count(s, end) % 2 === 0) return [s, end];
  let start = s;
  while (text[start - 1] === marker) start--;
  if (start < s && count(start, e) % 2 === 0) return [start, e];
  return [s, e];
}

function snippet(text) {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > 40 ? flat.slice(0, 40) + '…' : flat;
}

// request: { blockId | afterId, text, before }, as sent by the preview. Returns the edit
// { start, end, text, placed } in character offsets of the source text.
function planComment(text, headings, request, who, comment) {
  const lines = lineTable(text);
  const close = fenceClose(lines);
  const anchorIndex = headings.findIndex(item => item.id === (request.blockId || request.afterId));
  if (anchorIndex === -1) {
    throw new Error('The source has changed since the preview was rendered. Rebuild the HTML and try again.');
  }
  const anchor = headings[anchorIndex];
  if (request.blockId && request.blockText && anchor.label &&
      !alnum(request.blockText).startsWith(anchor.kind === 'p' ? anchor.label : alnum(anchor.label))) {
    throw new Error('The preview is out of date: this paragraph differs from the source. Rebuild the HTML and try again.');
  }
  const first = anchor.line;
  const last = request.blockId ? blockEnd(lines, close, first)
    : /^:{3,}\s*\{#/.test(lines[first].text) ? divEnd(lines, close, first)
      : Math.max(first, (headings[anchorIndex + 1]?.line ?? lines.length) - 1);
  const open = '{>>' + (who ? who + ': ' : '');
  const body = comment.replace(/\s*[\r\n]+\s*/g, ' ').replace(/<<\}/g, '<< }');

  const { chars, offsets } = proseStream(text, lines, close, first, last);
  const target = alnum(request.text);
  const hits = [];
  for (let i = target ? chars.indexOf(target) : -1; i !== -1; i = chars.indexOf(target, i + 1)) hits.push(i);
  if (hits.length) {
    const before = alnum(request.before || '');
    const overlap = hit => {
      let n = 0;
      while (n < before.length && n < hit && chars[hit - 1 - n] === before[before.length - 1 - n]) n++;
      return n;
    };
    const hit = hits.reduce((best, item) => overlap(item) > overlap(best) ? item : best);
    let s = offsets[hit];
    let e = offsets[hit + target.length - 1] + 1;
    if (/[\uD800-\uDBFF]/.test(text[e - 1])) e++;
    [s, e] = balance(text, s, e, '*');
    [s, e] = balance(text, s, e, '_');
    const selected = text.slice(s, e);
    if (selected.split('{').length === selected.split('}').length) {
      return { start: s, end: e, text: '{==' + selected + '==}' + open + body + '<<}', placed: 'selection' };
    }
  }

  const markup = open + 're “' + snippet(request.text) + '”: ' + body + '<<}';
  let at = last;
  while (at > first && (!lines[at].text.trim() || /^:{3,}\s*$/.test(lines[at].text))) at--;
  if (close[at] !== undefined) {
    // Output of a code chunk (a figure or table): a comment paragraph right after the chunk.
    const end = lines[close[at]].end;
    const eol = text.includes('\r\n') ? '\r\n' : '\n';
    return { start: end, end, text: eol + eol + markup, placed: 'after-chunk' };
  }
  const end = lines[at].start + lines[at].text.replace(/\s+$/, '').length;
  return { start: end, end, text: ' ' + markup, placed: 'paragraph-end' };
}

module.exports = { planComment, snippet, lineTable, fenceClose, blockEnd };
