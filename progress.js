// Render progress from Quarto's stderr. While knitr works through a document it prints
// "N/M" for every block (text and chunks alike) and "N/M [label]" for a chunk; Pandoc
// follows once knitting is done. Plain Node, so it can be tested on its own.

const BLOCK = /^\s*(\d+)\/(\d+)(?:\s+\[([^\]]*)\])?\s*$/;

// Executable chunks in the source: ```{r}, ```{python, ...}. Fences without braces only
// display code.
const countChunks = text => (text.match(/^[ \t]*`{3,}[ \t]*\{[A-Za-z]/gm) || []).length;

// feed(line) returns { label, fraction } when the line changes what is worth showing, else
// undefined. fraction runs 0..1 over knitting and reaches 1 with Pandoc.
function createTracker(sourceText) {
  const total = countChunks(sourceText);
  let chunk = 0;
  let pandoc = false;
  return function feed(line) {
    const block = line.match(BLOCK);
    if (block) {
      if (!block[3] && block[3] !== '') return undefined; // a text block: nothing new to name
      chunk++;
      const of = total >= chunk ? ' of ' + total : '';
      return {
        label: 'Chunk ' + chunk + of + (block[3] ? ' · ' + block[3] : ''),
        fraction: Number(block[1]) / Number(block[2]) * 0.95
      };
    }
    if (!pandoc && /^(output file:|pandoc\b)/.test(line)) {
      pandoc = true; // Quarto prints both lines; announce the phase once
      return { label: 'Running Pandoc…', fraction: 0.97 };
    }
    return undefined;
  };
}

// Calls onLine for each complete line of a stream that may end lines with \r or \r\n.
function lineSplitter(onLine) {
  let rest = '';
  return chunk => {
    const parts = (rest + chunk).split(/\r\n|\r|\n/);
    rest = parts.pop();
    parts.forEach(onLine);
  };
}

module.exports = { createTracker, lineSplitter, countChunks };
