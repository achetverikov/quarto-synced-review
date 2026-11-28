// Which version of the .qmd an HTML file was rendered from, and how its landmarks map to
// the text now in the editor. A render started by another process reads the file as it
// was saved then, which may differ from what is in the editor by the time the HTML lands.
// Pure functions, so they can be tested without VS Code.
const { readHeadings, alnum } = require('./headings');

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
const decode = text => text
  .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
  .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)))
  .replace(/&([a-z]+);/gi, (all, name) => ENTITIES[name.toLowerCase()] ?? all);

// The first letters and digits of every paragraph of a rendered page.
function paragraphOpenings(html) {
  const openings = [];
  for (const match of html.matchAll(/<p[ >][\s\S]*?<\/p>/g)) {
    const text = alnum(decode(match[0].replace(/<[^>]*>/g, ''))).slice(0, 80);
    if (text) openings.push(text);
  }
  return openings;
}

// How many paragraphs of a source version open the way a paragraph of the page does.
function score(text, openings) {
  return readHeadings(text).filter(
    h => h.kind === 'p' && h.label && openings.some(opening => opening.startsWith(h.label))
  ).length;
}

// candidates: source texts, oldest first. The best-matching version wins, the newest on
// a tie. Returns { text, index, score, total }.
function chooseSnapshot(html, candidates) {
  const openings = paragraphOpenings(html);
  let best = { index: -1, score: -1 };
  candidates.forEach((text, index) => {
    const points = score(text, openings);
    if (points >= best.score) best = { index, score: points };
  });
  const total = readHeadings(candidates[best.index]).filter(h => h.kind === 'p' && h.label).length;
  return { text: candidates[best.index], index: best.index, score: best.score, total };
}

// The landmarks of the current text, with the id of the rendered landmark each one
// corresponds to (so ids from the page stay valid). Headings and figures pair by id,
// paragraphs by their opening words in order, and a gap where the numbers of unpaired
// paragraphs agree is paired in order. Unpaired ones get a "~" id that matches nothing.
function remapHeadings(current, rendered) {
  const ids = new Map();
  const renderedIds = new Set(rendered.filter(h => h.kind !== 'p').map(h => h.id));
  const used = new Set();
  current.forEach((h, i) => {
    if (h.kind !== 'p' && renderedIds.has(h.id) && !used.has(h.id)) {
      ids.set(i, h.id);
      used.add(h.id);
    }
  });
  const before = rendered.filter(h => h.kind === 'p');
  const after = current.map((h, i) => [h, i]).filter(([h]) => h.kind === 'p');
  const pair = new Array(before.length).fill(-1);
  let from = 0;
  before.forEach((h, i) => {
    if (!h.label) return;
    for (let k = from; k < after.length; k++) {
      // The same opening, or the same opening once tracked changes are rejected.
      if (after[k][0].label === h.label || (h.rlabel && after[k][0].rlabel === h.rlabel)) {
        pair[i] = k;
        from = k + 1;
        break;
      }
    }
  });
  for (let i = 0; i < before.length;) {
    if (pair[i] !== -1) {
      i++;
      continue;
    }
    let end = i;
    while (end < before.length && pair[end] === -1) end++;
    const low = i > 0 ? pair[i - 1] : -1;
    const high = end < before.length ? pair[end] : after.length;
    if (high - low - 1 === end - i) for (let k = 0; k < end - i; k++) pair[i + k] = low + 1 + k;
    i = end;
  }
  pair.forEach((k, i) => { if (k !== -1) ids.set(after[k][1], before[i].id); });
  return current.map((h, i) => ({ ...h, id: ids.get(i) ?? '~' + h.id }));
}

module.exports = { chooseSnapshot, remapHeadings, paragraphOpenings };
