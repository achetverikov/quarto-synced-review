function plainHeading(text) {
  return text
    .replace(/!?\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/<[^>]+>/g, '')
    .replace(/(\*\*|__|~~)(.+?)\1/g, '$2')
    .replace(/(^|\s)([*_])([^\n]+?)\2(?=\W|$)/g, '$1$3')
    .replace(/[\x60]/g, '')
    .trim();
}

// Letters and digits only, so source Markdown and rendered text compare equal despite
// punctuation, smart quotes and markup. Shared by the extension and the preview bridge.
function alnum(text) {
  return text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
}

// A line that opens a paragraph (not a list, table, quote, heading or div fence).
function opensParagraph(text) {
  return /^ {0,3}(?:\p{L}|[“"'‘(@\x60]|\{[~+\-=>]{2}|[*_]{1,2}\p{L})/u.test(text);
}

// Anchor key of a paragraph: its opening words, cut before the first inline code
// (computed values never match the source) and stripped of CriticMarkup delimiters.
// Empty when too little text remains; the preview then pairs the paragraph by order.
// With `rejected`, the key of the paragraph as it reads with every tracked change rejected
// and comments removed: it stays the same when changes are tracked in the source.
function paragraphKey(text, rejected) {
  const reads = rejected
    ? text.split('\x60')[0]
      .replace(/\{\+\+[\s\S]*?\+\+\}(?:\{>>[^<]*<<\})?/g, '')
      .replace(/\{~~([\s\S]*?)~>[\s\S]*?~~\}(?:\{>>[^<]*<<\})?/g, '$1')
      .replace(/\{--([\s\S]*?)--\}(?:\{>>[^<]*<<\})?/g, '$1')
      .replace(/\{>>[\s\S]*?<<\}/g, '')
    // The filter hides a short initials tag after a change, so the page has no text for it.
    : text.split('\x60')[0].replace(/(\+\+\}|--\}|~~\})\{>>[^\s:{}<]{1,8}<<\}/g, '$1');
  const opening = reads
    .replace(/\{(?:~~|\+\+|--|==|>>)|(?:~~|\+\+|--|==|<<)\}|~>/g, '')
    .replace(/\[@[^\]]*\]|@[\w-]+/g, '');
  const key = alnum(plainHeading(opening)).slice(0, 40);
  return key.length >= 12 ? key : '';
}

function readHeadings(source) {
  const lines = source.replace(/^\uFEFF/, '').split(/\r?\n/);
  const headings = [];
  const usedIds = new Set();
  let frontMatter = lines[0] === '---';
  let fence;
  let fenceLine;
  let equationLine;
  let inComment = false;
  let previousText = '';

  for (let line = 0; line < lines.length; line++) {
    const raw = lines[line];
    if (frontMatter) {
      if (line > 0 && /^(---|\.\.\.)\s*$/.test(raw)) frontMatter = false;
      continue;
    }

    const fenceMarker = raw.match(/^ {0,3}(\x60{3,}|~{3,})(.*)$/);
    if (!inComment && fenceMarker) {
      const [, marker, rest] = fenceMarker;
      if (!fence) {
        fence = marker;
        fenceLine = line;
      } else if (fence[0] === marker[0] && marker.length >= fence.length && !rest.trim()) {
        fence = undefined;
      }
      previousText = '';
      continue;
    }
    if (fence) {
      // A labelled figure/table chunk is anchored at its opening fence.
      const label = raw.match(/^#\|\s*label:\s*([\w-]+)\s*$/)?.[1];
      if (label && /^(?:supp)?(?:fig|tbl)-/.test(label)) headings.push({ id: label, label, line: fenceLine, kind: 'id' });
      continue;
    }
    const divId = raw.match(/^:{3,}\s*\{#([\w-]+)/)?.[1];
    if (divId) headings.push({ id: divId, label: divId, line, kind: 'id' });
    // A paragraph also starts right after a code fence or a div fence (:::).
    const startsBlock = line === 0 || !lines[line - 1].trim() || /^ {0,3}(?:\x60{3,}|~{3,}|:{3,})/.test(lines[line - 1]);

    let text = raw;
    if (inComment) {
      const end = text.indexOf('-->');
      if (end === -1) continue;
      text = text.slice(end + 3);
      inComment = false;
    }
    text = text.replace(/<!--.*?-->/g, '');
    const comment = text.indexOf('<!--');
    if (comment !== -1) {
      inComment = true;
      text = text.slice(0, comment);
    }

    if (!text.trim()) equationLine = undefined;
    const math = text.match(/^ {0,3}\$\$/);
    if (equationLine !== undefined || math) {
      const close = text.indexOf('$$', equationLine === undefined ? math[0].length : 0);
      const start = equationLine ?? line;
      equationLine = close === -1 ? start : undefined;
      if (close !== -1) {
        const label = text.slice(close + 2).match(/^\s*\{#(eq-[\w:-]+)(?:\s[^}]*)?\}\s*$/)?.[1];
        if (label) headings.push({ id: label, label, line: start, kind: 'equation' });
      }
      previousText = '';
      continue;
    }

    const atx = text.match(/^ {0,3}#{1,6}[ \t]+(.+?)\s*$/);
    const runIn = text.match(/^ {0,3}\*\*(\d+(?:\.\d+)+\.?\s+.+?)\*\*(?:\s|$)/);
    const setext = previousText && /^ {0,3}(?:=+|-+)\s*$/.test(text);
    if (!atx && !runIn && !setext) {
      previousText = /^ {0,3}[^>#\s|]/.test(text) ? text.trim() : '';
      if (startsBlock && !divId && opensParagraph(text)) {
        headings.push({ id: 'p:' + line, label: paragraphKey(text), rlabel: paragraphKey(text, true), line, kind: 'p' });
      }
      continue;
    }

    const title = atx ? atx[1].replace(/[ \t]+#+\s*$/, '') : runIn?.[1] ?? previousText;
    const attributes = title.match(/\s+\{((?:[#.]|[\w-]+=)[^{}]*)\}\s*$/);
    const label = plainHeading(attributes ? title.slice(0, attributes.index) : title);
    const explicitId = attributes?.[1].match(/(?:^|\s)#([^\s}]+)/)?.[1];
    const slug = label.toLowerCase()
      .replace(/[^\p{L}\p{N}_.\s-]/gu, '')
      .replace(/\s+/g, '-')
      .replace(/^[^\p{L}]+/u, '') || 'section';
    let id = explicitId || slug;
    if (!explicitId) {
      for (let suffix = 1; usedIds.has(id); suffix++) id = slug + '-' + suffix;
    }
    usedIds.add(id);
    if (label) headings.push({ id, label, line: atx || runIn ? line : line - 1 });
    previousText = '';
  }

  return headings;
}

function headingAtLine(headings, line) {
  for (let index = headings.length - 1; index >= 0; index--) {
    if (headings[index].line <= line) return headings[index];
  }
}

module.exports = { readHeadings, headingAtLine, alnum };
