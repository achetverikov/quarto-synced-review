// The Rscript a setting points to, for Quarto's QUARTO_R. Quarto finds R by itself (QUARTO_R,
// then Rscript on PATH, then on Windows the registry), so this is only needed to pick an R.
// Plain Node, so it can be tested on its own.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// ${userHome} and ${env:NAME}, as VS Code settings may contain them.
const expand = (value, env) => value
  .replace(/\$\{userHome\}/g, os.homedir())
  .replace(/\$\{env:([^}]+)\}/g, (_, name) => env[name] || '');

// `value` may be the R home folder, its bin folder, or the R, Rterm or Rscript file; returns
// that R's Rscript, or undefined when there is none.
function rscriptIn(value, env) {
  const given = path.normalize(expand(value.trim(), env));
  const dir = fs.existsSync(given) && fs.statSync(given).isFile() ? path.dirname(given) : given;
  return ['', path.join('bin', 'x64'), 'bin'].flatMap(sub => ['Rscript.exe', 'Rscript'].map(name => path.join(dir, sub, name)))
    .find(file => fs.existsSync(file));
}

module.exports = { rscriptIn };
