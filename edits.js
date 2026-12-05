// Turns a direct edit of a rendered paragraph into CriticMarkup in the .qmd:
//   replaced words  {~~old~>new~~}{>>AB<<}      deleted words  {--old--}{>>AB<<}
//   inserted words  {++new++}{>>AB<<}
// The paragraph's rendered text is lined up with its source; any change that touches text
// that cannot be mapped exactly (inline R output, citations and cross-references, math,
// comments, highlights, text already marked as deleted) is refused, never guessed.
// Pure text in, edits out, so it can be tested without VS Code.
const { lineTable, fenceClose, blockEnd } = require('./comments');
const { readHeadings } = require('./headings');

const OPAQUE = '\uE000';
const DISPLAY_MATH = /^\$\$(?:\\[\s\S]|[^\\$]|\$(?!\$))*?\$\$/;
const INLINE_MATH = /^\$(?![\s$])(?:\\[\s\S]|[^\\$])+?(?<=\S)\$(?!\d)/;
const RAW_CHANGE = /\{(?:\+\+|-|~~|==|>>)|~>/;
const CANON = {
  '\u2019': "'", '\u2018': "'", '\u201C': '"', '\u201D': '"',
  '\u2013': '-', '\u2014': '-', '\u2026': '.'
};
const canon = text => text.replace(/[\u2018\u2019\u201C\u201D\u2013\u2014\u2026]/g, c => CANON[c]);
const collapse = text => text.replace(/\s+/g, ' ').trim();

// The source of one paragraph as the reader sees it: one entry per visible character with
// the span of source characters it came from and what it is (text, add, del, hl, opaque).
function parseBlock(text, from, to, changes) {
  const model = { vis: '', s: [], e: [], kind: [] };
  const push = (char, s, e, kind) => {
    if (char === ' ' && model.vis.endsWith(' ')) return;
    model.vis += char;
    model.s.push(s);
    model.e.push(e);
    model.kind.push(kind);
  };
  const opaque = (s, e) => push(OPAQUE, s, e, 'opaque');
  // A short comment right after a change is its author tag; the filter hides it.
  const afterTag = k => {
    if (!text.startsWith('{>>', k)) return k;
    const end = text.indexOf('<<}', k);
    const tag = end === -1 ? '' : text.slice(k + 3, end);
    return /^[^\s:{}<]+$/.test(tag) && tag.length <= 8 ? end + 3 : k;
  };

  function scan(k, end, kind) {
    while (k < end) {
      const char = text[k];
      const rest = text.slice(k, Math.min(end, k + 3));
      let close;
      if (text.startsWith('<!--', k)) {
        close = text.indexOf('-->', k + 4);
        const next = close === -1 ? end : Math.min(end, close + 3);
        opaque(k, next);
        k = next;
        continue;
      }
      if (char === '{' && /^\{(\+\+|--|~~|==|>>)$/.test(rest)) {
        const delim = rest.slice(1);
        const closer = { '++': '++}', '--': '--}', '~~': '~~}', '==': '==}', '>>': '<<}' }[delim];
        close = text.indexOf(closer, k + 3);
        if (close !== -1 && close + 3 <= end) {
          const start = k;
          const sep = delim === '~~' ? text.indexOf('~>', k + 3) : -1;
          if (delim === '++') scan(k + 3, close, 'add');
          else if (delim === '--') scan(k + 3, close, 'del');
          else if (delim === '~~') {
            if (sep === -1 || sep > close) { scan(k + 3, close, 'del'); } else {
              scan(k + 3, sep, 'del');
              scan(sep + 2, close, 'add');
            }
          } else if (delim === '==') scan(k + 3, close, 'hl');
          if (delim === '>>') {
            opaque(k, close + 3);
            k = close + 3;
          } else {
            k = close + 3;
            if (delim === '==' && text.startsWith('{>>', k)) {
              const note = text.indexOf('<<}', k);
              if (note !== -1) {
                opaque(k, note + 3);
                k = note + 3;
              }
            } else if (delim !== '==') k = afterTag(k);
          }
          // Every change at the paragraph's top level is listed, so that its place among them
          // matches its place among the changes the filter renders; only the simple ones
          // (no markup inside, a substitution with its ~>) can be reviewed.
          if (changes && kind === 'text' && (delim === '++' || delim === '--' || delim === '~~')) {
            const reviewable = (delim !== '~~' || (sep > start && sep < close)) &&
              !/\{(?:\+\+|--|~~|==|>>)/.test(text.slice(start + 3, close));
            const before = delim === '++' ? '' : text.slice(start + 3, delim === '~~' ? sep : close);
            const after = delim === '--' ? '' : text.slice(delim === '~~' ? sep + 2 : start + 3, close);
            changes.push(reviewable ? { start, end: k, before, after, reviewable } : { reviewable });
          }
          continue;
        }
      }
      if (char === '\x60') {
        const run = text.slice(k).match(/^\x60+/)[0];
        close = text.indexOf(run, k + run.length);
        if (close !== -1 && close + run.length <= end) {
          opaque(k, close + run.length);
          k = close + run.length;
          continue;
        }
      }
      if (char === '$') {
        const pattern = text.startsWith('$$', k) ? DISPLAY_MATH : INLINE_MATH;
        const math = text.slice(k, end).match(pattern);
        if (math) {
          opaque(k, k + math[0].length);
          k += math[0].length;
          continue;
        }
      }
      const cite = text.slice(k).match(/^(?:\[-?@[^\]]*\]|@[A-Za-z][\w:-]*)/);
      if (cite && (char === '[' || !/[\p{L}\p{N}]/u.test(text[k - 1] || ' '))) {
        let stop = k + cite[0].length;
        if (/^[A-Z](?![A-Za-z])/.test(text.slice(stop, stop + 2))) stop++; // [@fig-x]A -> "Figure 5A"
        opaque(k, stop);
        k = stop;
        continue;
      }
      if (char === '[') {
        const mid = text.indexOf('](', k);
        const stop = mid === -1 ? -1 : text.indexOf(')', mid + 2);
        if (mid !== -1 && stop !== -1 && stop < end && !text.slice(k + 1, mid).includes('[')) {
          scan(k + 1, mid, kind);
          k = stop + 1;
          continue;
        }
      }
      if (char === '*') {
        k++;
      } else if (char === '_' && (!/[\p{L}\p{N}]/u.test(text[k - 1] || ' ') ||
          !/[\p{L}\p{N}]/u.test(text[k + 1] || ' '))) {
        k++;
      } else if (char === '\\' && k + 1 < end) {
        push(/\s/.test(text[k + 1]) ? ' ' : canon(text[k + 1]), k, k + 2, kind);
        k += 2;
      } else if (/\s/.test(char)) {
        const run = text.slice(k, end).match(/^\s+/)[0];
        push(' ', k, k + run.length, kind);
        k += run.length;
      } else if (text.startsWith('---', k) && kind !== 'x') {
        push('-', k, k + 3, kind);
        k += 3;
      } else if (text.startsWith('--', k)) {
        push('-', k, k + 2, kind);
        k += 2;
      } else if (text.startsWith('...', k)) {
        push('.', k, k + 3, kind);
        k += 3;
      } else {
        push(canon(char), k, k + 1, kind);
        k++;
      }
    }
  }

  scan(from, to, 'text');
  while (model.vis.endsWith(' ')) {
    model.vis = model.vis.slice(0, -1);
    model.s.pop(); model.e.pop(); model.kind.pop();
  }
  return model;
}

function trackedChanges(text) {
  const lines = lineTable(text);
  const close = fenceClose(lines);
  const changes = [];
  for (const { kind, line } of readHeadings(text)) {
    if (kind === 'p' && close[line] === undefined) {
      const found = [];
      parseBlock(text, lines[line].start, lines[blockEnd(lines, close, line)].end, found);
      // paragraph: the line the paragraph starts on; ordinal: the change's place in it
      found.forEach((change, ordinal) => {
        if (change.reviewable) changes.push({ ...change, paragraph: line, ordinal });
      });
    }
  }
  return changes;
}

const acceptOf = model => Array.from(model.vis).filter((_, i) => model.kind[i] !== 'del').join('');
const rejectOf = model => Array.from(model.vis).filter((_, i) => model.kind[i] !== 'add').join('');

// Place the source's text segments (the stretches between opaque items) in the rendered
// text. Placing every segment as far left as possible and again as far right as possible
// brackets all valid placements: a segment is trusted only when the two coincide.
function align(vis, rendered) {
  const fail = () => {
    throw new Error('This paragraph does not line up with its source. If the source changed since the last render, rebuild the HTML and try again; otherwise it uses markup that cannot be edited here.');
  };
  const parts = vis.split(OPAQUE);
  const segments = [];
  let v = 0;
  parts.forEach((part, j) => {
    if (part) segments.push({ v0: v, text: part, first: j === 0, last: j === parts.length - 1 });
    v += part.length + 1;
  });
  let pos = 0;
  for (const seg of segments) {
    if (seg.first && seg.last) seg.left = rendered === seg.text ? 0 : -1;
    else if (seg.first) seg.left = rendered.startsWith(seg.text) ? 0 : -1;
    else if (seg.last) {
      const at = rendered.length - seg.text.length;
      seg.left = at >= pos && rendered.endsWith(seg.text) ? at : -1;
    } else seg.left = rendered.indexOf(seg.text, pos);
    if (seg.left === -1) fail();
    pos = seg.left + seg.text.length;
  }
  let limit = rendered.length;
  for (const seg of [...segments].reverse()) {
    seg.right = seg.first ? seg.left : rendered.lastIndexOf(seg.text, limit - seg.text.length);
    if (seg.right < seg.left) fail();
    limit = seg.right;
  }
  return segments.map(seg => ({
    v0: seg.v0, r0: seg.left, len: seg.text.length, certain: seg.left === seg.right
  }));
}

function alignBlock(model, rendered) {
  try {
    return align(model.vis, rendered);
  } catch (error) {
    if (!RAW_CHANGE.test(rendered)) throw error;
    // Without a CriticMarkup filter, the preview can show delimiters and initials.
    // Mask the marked text for matching, keeping its offsets for source validation.
    const masked = model.vis.split('').map((char, i) =>
      ['add', 'del', 'hl'].includes(model.kind[i]) ? OPAQUE : char
    ).join('');
    if (masked === model.vis) throw error;
    return align(masked, rendered);
  }
}

const TOKEN = /\s+|[\p{L}\p{N}_]+|[^\s\p{L}\p{N}_]/gu;

// Word-level differences between two strings: [{a, b, c, d}] meaning A[a,b) became B[c,d).
function diffHunks(A, B) {
  const x = A.match(TOKEN) || [];
  const y = B.match(TOKEN) || [];
  const table = Array.from({ length: x.length + 1 }, () => new Uint16Array(y.length + 1));
  for (let i = x.length - 1; i >= 0; i--) {
    for (let j = y.length - 1; j >= 0; j--) {
      table[i][j] = x[i] === y[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
    }
  }
  const at = tokens => tokens.reduce((sum, t) => (sum.push(sum[sum.length - 1] + t.length), sum), [0]);
  const ax = at(x);
  const by = at(y);
  const hunks = [];
  let i = 0;
  let j = 0;
  while (i < x.length || j < y.length) {
    if (i < x.length && j < y.length && x[i] === y[j]) {
      i++; j++;
      continue;
    }
    const hunk = { a: ax[i], b: ax[i], c: by[j], d: by[j], eqBefore: x[i - 1], i0: i };
    while ((i < x.length || j < y.length) && !(i < x.length && j < y.length && x[i] === y[j])) {
      if (j >= y.length || (i < x.length && table[i + 1][j] >= table[i][j + 1])) i++;
      else j++;
    }
    hunk.b = ax[i];
    hunk.d = by[j];
    const previous = hunks[hunks.length - 1];
    // Two changes separated by a single space read better as one.
    if (previous && hunk.a - previous.b === 1 && A[previous.b] === ' ') {
      previous.b = hunk.b;
      previous.d = hunk.d;
    } else hunks.push(hunk);
  }
  return hunks.map(({ a, b, c, d }) => ({ a, b, c, d }));
}

// Typographic characters go back to what the source uses (Quarto makes them smart again).
function toSource(text) {
  const plain = text
    .replace(/[\u2018\u2019]/g, "'").replace(/[\u201C\u201D]/g, '"')
    .replace(/\u2014/g, '---').replace(/\u2013/g, '--').replace(/\u2026/g, '...');
  if (/[{}]|~>|~~/.test(plain)) {
    throw new Error('Your text contains CriticMarkup characters ({ } ~~ ~>), which cannot be added here.');
  }
  return plain.replace(/[\\*\x60$[\]]/g, '\\$&').replace(/(^|[^\p{L}\p{N}])_|_(?![\p{L}\p{N}])/gu, m => m.replace('_', '\\_'))
    .replace(/@(?=[A-Za-z])/g, '\\@');
}

// Keep emphasis markers balanced when a change cuts through *italic* or **bold**.
function balanceMarkers(text, s, e, marker) {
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

const REFUSED = {
  opaque: 'inline R output, a citation or cross-reference, math or a comment',
  del: 'text that is already marked as deleted',
  hl: 'highlighted text'
};

// request: { blockId, original, text } as sent by the preview (text of the paragraph
// before and after the edit). Returns { edits: [{start, end, text}], counts }.
function planEdit(text, headings, request, who) {
  const anchor = headings.find(item => item.id === request.blockId);
  if (!anchor) {
    throw new Error('The source has changed since the preview was rendered. Rebuild the HTML and try again.');
  }
  const lines = lineTable(text);
  const close = fenceClose(lines);
  const last = blockEnd(lines, close, anchor.line);
  const model = parseBlock(text, lines[anchor.line].start, lines[last].end);
  const raw = collapse(request.text);
  const A = canon(collapse(request.original));
  const B = canon(raw);
  if (A === B) return { edits: [], counts: {} };
  const placed = alignBlock(model, A);
  const tag = /^[^\s:{}<]{1,8}$/.test(who || '') ? '{>>' + who + '<<}' : '';
  const counts = { replaced: 0, deleted: 0, added: 0, edited: 0 };
  const done = [];

  for (const { a, b, c, d } of diffHunks(A, B)) {
    let [ra, rb, rc, rd] = [a, b, c, d];
    while (ra < rb && rc < rd && A[ra] === ' ' && B[rc] === ' ') { ra++; rc++; }
    while (ra < rb && rc < rd && A[rb - 1] === ' ' && B[rd - 1] === ' ') { rb--; rd--; }
    const segment = placed.find(p => ra >= p.r0 && rb <= p.r0 + p.len);
    const near = A.slice(Math.max(0, ra - 15), rb + 15).trim();
    if (!segment || !segment.certain) {
      throw new Error('Your edit near \u201C' + near + '\u201D touches ' + REFUSED.opaque + ', which cannot be edited here. Nothing was changed.');
    }
    const i = segment.v0 + (ra - segment.r0);
    const j = segment.v0 + (rb - segment.r0);
    const added = toSource(raw.slice(rc, rd));
    const n = model.vis.length;
    let start;
    let end;
    let markup;

    if (rb > ra) {
      const kinds = new Set(model.kind.slice(i, j));
      const kind = [...kinds][0];
      if (kinds.size !== 1 || !['text', 'add'].includes(kind)) {
        const why = REFUSED[kind] || 'text of different kinds (changes or highlights)';
        throw new Error('Your edit near \u201C' + near + '\u201D touches ' + why + '. Nothing was changed.');
      }
      start = model.s[i];
      end = model.e[j - 1];
      if (kind === 'add') {
        markup = added;
        counts.edited++;
      } else {
        [start, end] = balanceMarkers(text, start, end, '*');
        [start, end] = balanceMarkers(text, start, end, '_');
        const old = text.slice(start, end);
        if (old.split('{').length !== old.split('}').length || old.split('[').length !== old.split(']').length) {
          throw new Error('Your edit near \u201C' + near + '\u201D cuts through a link or markup. Nothing was changed.');
        }
        markup = rd > rc ? '{~~' + old + '~>' + added + '~~}' + tag : '{--' + old + '--}' + tag;
        counts[rd > rc ? 'replaced' : 'deleted']++;
      }
      // The old text must read exactly as the preview showed it.
      const shown = parseBlock(text, start, end).vis;
      if (shown !== A.slice(ra, rb).trimEnd()) throw new Error('Internal check failed (old text); nothing was changed.');
    } else {
      const before = i > 0 ? model.kind[i - 1] : undefined;
      const after = i < n ? model.kind[i] : undefined;
      if (before === 'add' && after === 'add' && !/[{}]/.test(text.slice(model.e[i - 1], model.s[i]))) {
        start = end = model.e[i - 1];
        markup = added;
        counts.edited++;
      } else if (before === 'text' || (before === undefined && after === 'text')) {
        start = end = before === 'text' ? model.e[i - 1] : model.s[i];
        markup = '{++' + added + '++}' + tag;
        counts.added++;
      } else if (after === 'text') {
        start = end = model.s[i];
        markup = '{++' + added + '++}' + tag;
        counts.added++;
      } else {
        throw new Error('Your edit near \u201C' + near + '\u201D is next to ' + (REFUSED[before] || REFUSED[after] || 'marked text') + '. Nothing was changed.');
      }
    }
    done.push({ start, end, text: markup, i, j, inserted: canon(raw.slice(rc, rd)) });
  }

  done.sort((p, q) => p.start - q.start);
  done.forEach((edit, k) => {
    if (k && edit.start < done[k - 1].end) throw new Error('Two of your changes overlap in the source. Nothing was changed.');
  });

  // Check the result before offering it: rejecting every change must give back the
  // original paragraph, and accepting them must give the text the user typed.
  let edited = '';
  let cursor = lines[anchor.line].start;
  for (const edit of done) {
    edited += text.slice(cursor, edit.start) + edit.text;
    cursor = edit.end;
  }
  edited += text.slice(cursor, lines[last].end);
  const after = parseBlock(edited, 0, edited.length);
  let expected = '';
  let at = 0;
  const byPosition = [...done].sort((p, q) => p.i - q.i);
  for (const edit of byPosition) {
    for (; at < edit.i; at++) if (model.kind[at] !== 'del') expected += model.vis[at];
    expected += edit.inserted;
    at = edit.j;
  }
  for (; at < model.vis.length; at++) if (model.kind[at] !== 'del') expected += model.vis[at];
  if (rejectOf(after) !== rejectOf(model) || acceptOf(after) !== expected) {
    throw new Error('Internal check failed (result); nothing was changed.');
  }
  return { edits: done.map(({ start, end, text: replacement }) => ({ start, end, text: replacement })), counts };
}

// Index in the source's visible text of the character at position `pos` of the rendered
// text. A position inside computed output (inline R, a citation) maps to its source token,
// when exactly one token stands there.
function visIndexAt(placed, visLength, pos) {
  for (const p of placed) {
    if (pos >= p.r0 && pos < p.r0 + p.len) return p.certain ? p.v0 + (pos - p.r0) : undefined;
  }
  const previous = [...placed].reverse().find(p => p.r0 + p.len <= pos);
  const next = placed.find(p => p.r0 > pos);
  const from = previous ? previous.v0 + previous.len : 0;
  const to = next ? next.v0 : visLength;
  return to - from === 1 ? from : undefined;
}

// Position in the collapsed text for a position in the raw text of an element.
function collapsedIndex(raw, i) {
  const lead = raw.length - raw.trimStart().length;
  return i <= lead ? 0 : raw.slice(lead, i).replace(/\s+/g, ' ').length;
}

// A comment on selected text of the preview, as the CriticMarkup plugin writes it:
// {==selected source text==}{>>AB: comment<<}. request: { blockId, blockFull, selStart,
// selEnd } with the paragraph's rendered text and the selection's offsets in it. Returns
// { start, end, text, placed } or undefined when the selection cannot be mapped exactly
// (the caller then falls back to a note at the end of the paragraph).
function planHighlight(text, headings, request, who, comment) {
  if (!request.blockId || typeof request.blockFull !== 'string' ||
      !Number.isInteger(request.selStart) || !Number.isInteger(request.selEnd)) return undefined;
  const anchor = headings.find(item => item.id === request.blockId);
  if (!anchor) return undefined;
  const lines = lineTable(text);
  const close = fenceClose(lines);
  const model = parseBlock(text, lines[anchor.line].start, lines[blockEnd(lines, close, anchor.line)].end);
  const rendered = canon(collapse(request.blockFull));
  let a = collapsedIndex(request.blockFull, request.selStart);
  let b = collapsedIndex(request.blockFull, request.selEnd);
  while (a < b && rendered[a] === ' ') a++;
  while (b > a && rendered[b - 1] === ' ') b--;
  if (b <= a) return undefined;
  let placed;
  try { placed = alignBlock(model, rendered); } catch { return undefined; }
  const i = visIndexAt(placed, model.vis.length, a);
  const j = visIndexAt(placed, model.vis.length, b - 1);
  if (i === undefined || j === undefined || j < i) return undefined;
  // Not inside a highlight or a tracked change: nesting them is not valid CriticMarkup.
  if (['hl', 'add', 'del'].includes(model.kind[i]) || ['hl', 'add', 'del'].includes(model.kind[j])) return undefined;
  let start = model.s[i];
  let end = model.e[j];
  [start, end] = balanceMarkers(text, start, end, '*');
  [start, end] = balanceMarkers(text, start, end, '_');
  const selected = text.slice(start, end);
  const count = (pattern) => (selected.match(pattern) || []).length;
  const balanced = [[/\{==/g, /==\}/g], [/\{\+\+/g, /\+\+\}/g], [/\{--/g, /--\}/g], [/\{~~/g, /~~\}/g],
    [/\{>>/g, /<<\}/g], [/\[/g, /\]/g]].every(([open, shut]) => count(open) === count(shut));
  // A highlight cannot sit inside another one, and a selection may not cut a change in two.
  if (!balanced || count(/\{==/g) || parseBlock(text, start, end).vis !== model.vis.slice(i, j + 1).replace(/ +$/, '')) {
    return undefined;
  }
  const note = '{>>' + (who ? who + ': ' : '') + comment.replace(/\s*[\r\n]+\s*/g, ' ').replace(/<<\}/g, '<< }') + '<<}';
  return { start, end, text: '{==' + selected + '==}' + note, placed: 'selection' };
}

module.exports = { planHighlight, planEdit, trackedChanges, parseBlock, align, diffHunks, canon, collapse, acceptOf, rejectOf };
