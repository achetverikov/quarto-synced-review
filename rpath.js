// Quarto's knitr engine runs Rscript, found through PATH. VS Code often starts without R
// on PATH, so work out which folder to add. Plain Node, so it can be tested on its own.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const hasRscript = dir => ['Rscript.exe', 'Rscript'].some(name => fs.existsSync(path.join(dir, name)));
const newestFirst = (a, b) => b.localeCompare(a, undefined, { numeric: true });
const isFile = file => fs.existsSync(file) && fs.statSync(file).isFile();

// ${userHome} and ${env:NAME}, as VS Code settings may contain them.
const expand = (value, env) => value
  .replace(/\$\{userHome\}/g, os.homedir())
  .replace(/\$\{env:([^}]+)\}/g, (_, name) => env[name] || '');

// The folder with Rscript to put in front of PATH, as { dir, pathKey, source }, or
// undefined when none is needed or found. `candidates` are [{ source, value }] from VS Code
// settings in order of preference (this extension's rPath, then the R extension's
// r.rpath / r.rterm / r.executablePath); a value may be a folder or the R, Rterm or
// Rscript file, and the first that leads to an Rscript wins. Without a usable setting, R
// is looked for in the usual Windows install folders, but only if PATH has none.
function findRBin(env, candidates = []) {
  const pathKey = Object.keys(env).find(key => key.toUpperCase() === 'PATH') || 'PATH';
  for (const { source, value } of candidates) {
    if (!value || !value.trim()) continue;
    const given = path.normalize(expand(value.trim(), env));
    const dir = isFile(given) ? path.dirname(given) : given;
    if (hasRscript(dir)) return { dir, pathKey, source };
  }
  if ((env[pathKey] || '').split(path.delimiter).filter(Boolean).some(hasRscript)) return undefined;
  if (process.platform !== 'win32') return undefined;
  const roots = [path.join(env.LOCALAPPDATA || '', 'Programs', 'R'), path.join(env.ProgramFiles || '', 'R')];
  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    const versions = fs.readdirSync(root).filter(name => /^R-\d/.test(name)).sort(newestFirst);
    for (const version of versions) {
      for (const bin of ['bin\\x64', 'bin']) {
        const dir = path.join(root, version, bin);
        if (hasRscript(dir)) return { dir, pathKey, source: 'install folder search' };
      }
    }
  }
  return undefined;
}

module.exports = { findRBin };
