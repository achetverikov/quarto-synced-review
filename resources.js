const resourceAttributes = new Map([
  ['audio', ['src']],
  ['img', ['src']],
  ['link', ['href']],
  ['script', ['src']],
  ['source', ['src']],
  ['track', ['src']],
  ['video', ['src', 'poster']]
]);

function resolveResources(html, base) {
  // Leave navigation links, comments and inline script/style text alone.
  const elements = /<!--[\s\S]*?-->|<(script|style|title|textarea)(?=[\s>])((?:[^<>"']|"[^"]*"|'[^']*')*)>([\s\S]*?<\/\1\s*>)|<([a-z][\w:-]*)(?=[\s/>])((?:[^<>"']|"[^"]*"|'[^']*')*)>/gi;
  const attributes = /(\s+)([^\s"'<>/=]+)(?:(\s*=\s*)("[^"]*"|'[^']*'|[^\s"'=<>`]+))?/g;
  return html.replace(elements, (element, rawTag, rawAttrs, tail, tag, attrs) => {
    const name = rawTag ?? tag;
    const resourceNames = resourceAttributes.get(name?.toLowerCase());
    if (!resourceNames) return element;

    const rewritten = (rawAttrs ?? attrs).replace(attributes, (attribute, space, key, equals, value) => {
      if (!value || !resourceNames.includes(key.toLowerCase())) return attribute;
      const quoted = value.startsWith('"') || value.startsWith("'");
      const url = (quoted ? value.slice(1, -1) : value).trim();
      if (!url || /^(?:[a-z][a-z\d+.-]*:|[\\/#?])/i.test(url)) return attribute;
      const quote = quoted ? value[0] : '"';
      return space + key + equals + quote + base + url + quote;
    });
    return '<' + name + rewritten + '>' + (tail ?? '');
  });
}

module.exports = { resolveResources };
