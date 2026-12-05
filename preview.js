function syncedReview(renderId, options = {}) {
  const vscode = acquireVsCodeApi();
  let anchors = [];
  let scrollAnchors = [];
  let lastHeadings = [];
  let say = () => {}; // short message in the toolbar, set once the page has loaded
  let lastKey;
  let ignoreScrollUntil = 0;
  let framePending = false;
  let linked = options.linked !== false; // scroll together with the source editor
  let view = options.view || 'all'; // CriticMarkup shown (all), changes accepted (final) or rejected (original)
  const offset = 24;

  function normalize(text) {
    return text.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
  }

  // Same normalization as alnum() in headings.js (this function runs inside the webview).
  function alnum(text) {
    return text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  }

  const top = element => element.getBoundingClientRect().top + window.scrollY;

  // Where the source text of a caption paired with landmark id starts, after the prefix
  // Quarto adds ("Figure S5. "): a character offset in its text, 0 for other blocks.
  function captionStart(block, id) {
    const label = block.tagName === 'FIGCAPTION' && lastHeadings.find(heading => heading.id === id)?.label;
    const text = block.textContent;
    const at = label ? alnum(text).indexOf(label) : -1;
    for (let i = 0, n = 0; at > 0 && i < text.length; i++) {
      if (!alnum(text[i])) continue;
      if (n === at) return i;
      n++;
    }
    return 0;
  }

  function matchHeadings(headings) {
    lastHeadings = headings;
    const article = document.querySelector('#quarto-document-content, main') || document.body;
    const rendered = Array.from(article.querySelectorAll(
      'h1:not(.title), h2, h3, h4, h5, h6, p > strong:first-child'
    )).filter(element => {
      if (element.closest('nav, .quarto-title-block')) return false;
      if (element.tagName !== 'STRONG') return true;
      return /^\d+(?:\.\d+)+\.?\s+/.test(element.textContent.trim()) &&
        !element.previousSibling?.textContent.trim();
    });
    const labels = rendered.map(element => {
      const copy = element.cloneNode(true);
      copy.querySelectorAll('.header-section-number, .anchorjs-link')
        .forEach(node => node.remove());
      return normalize(copy.textContent);
    });
    // Text paragraphs only: an image wrapped in <p> has no source paragraph to pair with.
    // A float's caption is one block: the caption paragraph at the end of a figure div
    // (::: {#fig-x}) is paired with it, so the image and a long caption scroll separately.
    const paragraphs = Array.from(article.querySelectorAll('p, figcaption')).filter(element =>
      (element.tagName === 'FIGCAPTION' || !element.closest('figcaption')) &&
      !element.closest('nav, table, .quarto-title-block, .callout') && alnum(element.textContent)
    );
    const paragraphKeys = paragraphs.map(element => alnum(element.textContent));
    // A caption starts with its prefix ("Figure S5. "), which is not in the source.
    const opensWith = (i, label) => {
      const at = paragraphKeys[i].indexOf(label);
      return at === 0 || (at > 0 && at <= 30 && paragraphs[i].tagName === 'FIGCAPTION');
    };
    const used = new Set();
    const matches = new Map();

    // Pass 1: ids, headings by id or text, paragraphs by opening text. Paragraphs are
    // matched in order, so a paragraph that cannot be matched never shifts the others.
    let nextParagraph = 0;
    const matchedParagraph = new Map();
    for (const heading of headings) {
      if (heading.kind === 'id' || heading.kind === 'equation') {
        const element = document.getElementById(heading.id);
        if (element && article.contains(element)) {
          matches.set(heading.id, heading.kind === 'equation'
            ? element.querySelector('.math.display, mjx-container[display="true"]') || element
            : element);
        }
      } else if (heading.kind === 'p') {
        if (!heading.label) continue;
        const index = paragraphKeys.findIndex((key, i) => i >= nextParagraph && opensWith(i, heading.label));
        if (index === -1) continue;
        nextParagraph = index + 1;
        matchedParagraph.set(heading.id, index);
        matches.set(heading.id, paragraphs[index]);
      } else {
        let index = rendered.findIndex((element, i) => !used.has(i) && (
          element.id === heading.id ||
          (element.parentElement.matches('section') && element.parentElement.id === heading.id)
        ));
        if (index === -1) {
          index = labels.findIndex((label, i) => !used.has(i) && label === normalize(heading.label));
        }
        if (index === -1) continue;
        used.add(index);
        matches.set(heading.id, rendered[index]);
      }
    }

    // Pass 2: between two matched paragraphs, pair the remaining source paragraphs with
    // the remaining rendered ones by order, but only when the counts agree. Captions are
    // left out: most come from a chunk's fig-cap, which has no source paragraph.
    const claimed = new Set(matches.values());
    const sourceParagraphs = headings.filter(heading => heading.kind === 'p');
    for (let start = 0; start < sourceParagraphs.length;) {
      if (matchedParagraph.has(sourceParagraphs[start].id)) {
        start++;
        continue;
      }
      let end = start;
      while (end < sourceParagraphs.length && !matchedParagraph.has(sourceParagraphs[end].id)) end++;
      const from = start > 0 ? matchedParagraph.get(sourceParagraphs[start - 1].id) : -1;
      const to = end < sourceParagraphs.length
        ? matchedParagraph.get(sourceParagraphs[end].id) : paragraphs.length;
      const free = [];
      for (let i = from + 1; i < to; i++) {
        if (paragraphs[i].tagName !== 'FIGCAPTION' && !claimed.has(paragraphs[i]) &&
          !claimed.has(paragraphs[i].firstElementChild)) free.push(i);
      }
      if (free.length === end - start) {
        free.forEach((index, k) => matches.set(sourceParagraphs[start + k].id, paragraphs[index]));
      }
      start = end;
    }

    // Keep anchors in source order, dropping any that would run backwards in the page.
    scrollAnchors = [];
    for (const heading of headings) {
      const element = matches.get(heading.id);
      const previous = scrollAnchors.at(-1)?.element;
      if (element && (!previous ||
          previous.compareDocumentPosition(element) & Node.DOCUMENT_POSITION_FOLLOWING)) {
        scrollAnchors.push({ id: heading.id, kind: heading.kind, element });
      }
    }
    anchors = scrollAnchors.filter(anchor => anchor.kind !== 'equation');
    vscode.postMessage({ type: 'anchors', renderId, ids: scrollAnchors.map(anchor => anchor.id) });
  }

  // The end of the document: as the source nears its end, move towards the end of the page
  // (bottom, from 0 to 1; see endZone in extension.js). Here, over the last screen, or half the
  // scroll range in a short page.
  const maxScroll = () => document.documentElement.scrollHeight - window.innerHeight;
  function nearEnd() {
    const zone = Math.min(window.innerHeight, maxScroll() / 2);
    const bottom = zone > 0 ? Math.max(0, Math.min(1, 1 - (maxScroll() - window.scrollY) / zone)) : 0;
    return Math.round(bottom * 100) / 100;
  }

  function reveal({ id, nextId, fraction = 0, bottom = 0 }) {
    const index = id ? scrollAnchors.findIndex(anchor => anchor.id === id) : -1;
    if (id && index === -1) return;
    const next = scrollAnchors[index + 1];
    let y = 0;
    if (index !== -1) {
      y = top(scrollAnchors[index].element);
      if (next && next.id === nextId) y += fraction * (top(next.element) - y);
      y -= offset;
    }
    if (bottom > 0) y += Math.min(1, bottom) * (maxScroll() - y);
    lastKey = (id || '') + ':' + fraction + ':' + bottom;
    ignoreScrollUntil = performance.now() + 160;
    window.scrollTo({ top: y, behavior: 'instant' });
  }

  // Hover a paragraph or heading: an arrow appears beside it; clicking it makes the source
  // editor jump to that place.
  function enableJump() {
    const article = document.querySelector('#quarto-document-content, main') || document.body;
    const arrow = document.createElement('button');
    arrow.type = 'button';
    arrow.textContent = '\u2190';
    arrow.title = 'Show this in the source';
    arrow.style.cssText = 'position:fixed;display:none;z-index:2147483647;padding:0 7px;' +
      'font:15px/20px system-ui,sans-serif;color:#222;background:#eef3ff;border:1px solid #4a7fd4;' +
      'border-radius:4px;cursor:pointer;opacity:.9';
    document.body.append(arrow);
    let target;
    let hideTimer;
    const hide = () => { target = undefined; arrow.style.display = 'none'; };
    const hideSoon = () => { clearTimeout(hideTimer); hideTimer = setTimeout(hide, 600); };
    // The landmark for a block: its own, the figure it is part of, or the one just before it.
    const anchorFor = block => {
      const own = anchors.find(a => a.element === block || a.element.parentElement === block);
      if (own) return own;
      const around = anchors.filter(a => a.element.contains(block));
      if (around.length) return around[around.length - 1];
      const before = anchors.filter(a => a.element.compareDocumentPosition(block) &
        Node.DOCUMENT_POSITION_FOLLOWING);
      return before[before.length - 1];
    };
    function place() {
      if (!target) return;
      const rect = target.getBoundingClientRect();
      arrow.style.display = 'block';
      arrow.style.left = Math.max(2, rect.left - 30) + 'px';
      arrow.style.top = Math.max(2, rect.top) + 'px';
    }
    document.addEventListener('mouseover', event => {
      if (event.target === arrow) return;
      if (document.querySelector('[contenteditable]')) return hide();
      const block = event.target.closest?.('p, h1, h2, h3, h4, h5, h6, figcaption');
      if (block && article.contains(block) && anchorFor(block)) {
        clearTimeout(hideTimer);
        target = block;
        place();
      } else hideSoon(); // leave time to move the pointer onto the arrow
    });
    arrow.onmouseenter = () => clearTimeout(hideTimer);
    arrow.onmouseleave = hideSoon;
    arrow.onclick = () => {
      const anchor = target && anchorFor(target);
      if (anchor) vscode.postMessage({ type: 'goto', renderId, id: anchor.id });
    };
    window.addEventListener('scroll', place, { passive: true });
  }

  // Select text, click Edit, change it, press Enter. Or edit a whole paragraph. We send the
  // paragraph's text before and after; the extension turns the difference into
  // {~~old~>new~~}, {--deleted--} and {++added++} in the source.
  function enableEditing(addTool) {
    const article = document.querySelector('#quarto-document-content, main') || document.body;
    const base = 'position:fixed;display:none;z-index:2147483647;font:12px system-ui,sans-serif;' +
      'color:#222;background:#eef3ff;border:1px solid #4a7fd4;border-radius:4px;';
    const bar = document.createElement('div');
    bar.style.cssText = base + 'padding:3px 6px;box-shadow:0 1px 4px rgba(0,0,0,.3);white-space:nowrap';
    const apply = document.createElement('button');
    const cancel = document.createElement('button');
    [[apply, '✓ Apply'], [cancel, '✕ Cancel']].forEach(([item, label]) => {
      item.type = 'button';
      item.textContent = label;
      item.style.cssText = 'margin-left:6px;padding:1px 7px;cursor:pointer;font:inherit';
      item.onmousedown = event => event.preventDefault(); // keep the caret
    });
    bar.append('Enter applies, Esc cancels', apply, cancel);
    document.body.append(bar);
    let editing;
    let editMode = false;
    let outlined;
    const tool = addTool('✎ Edit', 'Select a sentence (or any text) and click here to edit just that; or click here, then click a paragraph to edit all of it');
    function setMode(on) {
      editMode = on;
      tool.style.background = on ? '#cfe0ff' : '';
      if (!on && outlined) outlined.style.outline = '';
      if (on) say('Click the paragraph you want to edit');
    }

    const isEditable = block => block.tagName === 'P' &&
      anchors.some(a => a.element === block || a.element.parentElement === block);

    function place() {
      if (!editing) return;
      const rect = editing.field.getBoundingClientRect();
      bar.style.display = 'block';
      bar.style.left = Math.max(4, rect.left) + 'px';
      bar.style.top = (rect.top > 34 ? rect.top - 30 : rect.bottom + 4) + 'px';
    }

    function stop() {
      const { block, field, saved } = editing;
      field.removeAttribute('contenteditable');
      field.style.outline = '';
      field.style.background = '';
      block.replaceChildren(...saved);
      editing = undefined;
      bar.style.display = 'none';
      matchHeadings(lastHeadings); // the restored copies replace the old child nodes
    }

    function commit() {
      const { block, field, original, blockId, selStart, selEnd } = editing;
      const text = field === block ? block.textContent
        : original.slice(0, selStart) + field.textContent + original.slice(selEnd);
      stop();
      if (text !== original) vscode.postMessage({ type: 'edit', renderId, blockId, original, text });
      vscode.postMessage({ type: 'editing', renderId, value: false }); // after the edit: a waiting reload may follow
    }

    function cancelEdit() {
      stop();
      vscode.postMessage({ type: 'editing', renderId, value: false });
    }

    // Edit a paragraph, or with "range" only that selected part of it (a sentence, say):
    // the part becomes an editable span, and the whole paragraph's before/after text is sent.
    function start(block, range) {
      const blockId = anchors.find(a => a.element === block || a.element.parentElement === block).id;
      const original = block.textContent;
      const saved = Array.from(block.childNodes).map(node => node.cloneNode(true));
      let field = block;
      let selStart = 0;
      let selEnd = 0;
      if (range) {
        const before = document.createRange();
        before.selectNodeContents(block);
        before.setEnd(range.startContainer, range.startOffset);
        const inside = range.cloneRange();
        if (!block.contains(range.endContainer)) inside.setEnd(block, block.childNodes.length);
        selStart = before.toString().length;
        selEnd = selStart + inside.toString().length;
        field = document.createElement('span');
        field.append(inside.extractContents());
        inside.insertNode(field);
      }
      editing = { block, field, original, saved, selStart, selEnd, blockId };
      vscode.postMessage({ type: 'editing', renderId, value: true }); // the extension holds off reloading
      window.getSelection().removeAllRanges();
      field.setAttribute('contenteditable', 'plaintext-only');
      if (!field.isContentEditable) field.setAttribute('contenteditable', 'true');
      field.style.outline = '2px solid #4a7fd4';
      field.style.background = 'rgba(74,127,212,.08)';
      field.focus();
      if (range) {
        const sel = window.getSelection();
        sel.selectAllChildren(field);
        sel.collapseToEnd();
      }
      place();
      field.onkeydown = event => {
        if (event.key === 'Enter' && !event.shiftKey) {
          event.preventDefault();
          commit();
        } else if (event.key === 'Escape') {
          event.preventDefault();
          cancelEdit();
        }
      };
    }

    // The Final and Original views only hide text, which would still be in the paragraph.
    const markupHidden = () => {
      if (view !== 'all') say('Switch the view to All markup to edit');
      return view !== 'all';
    };

    // The selected text of a linked paragraph becomes the editable part.
    function editSelection() {
      const sel = window.getSelection();
      if (editing || !sel || sel.isCollapsed || !sel.rangeCount || !sel.toString().trim()) return false;
      if (markupHidden()) return true;
      const range = sel.getRangeAt(0);
      const from = range.startContainer.nodeType === 1 ? range.startContainer : range.startContainer.parentElement;
      const block = from?.closest('p');
      if (!block || !article.contains(block) || !isEditable(block)) return false;
      start(block, range);
      return true;
    }

    tool.onclick = () => {
      if (editing) return;
      if (markupHidden()) return setMode(false);
      const sel = window.getSelection();
      if (sel && !sel.isCollapsed && sel.toString().trim()) {
        if (!editSelection()) say('That text is not in a paragraph linked to the source, so it cannot be edited here');
      } else if (!anchors.length) say('Not linked to the source yet; rebuild the HTML first');
      else setMode(!editMode);
    };
    document.addEventListener('click', event => {
      if (!editMode || editing) return;
      const block = event.target.closest?.('p');
      if (!block || !article.contains(block)) return;
      event.preventDefault();
      if (isEditable(block)) {
        setMode(false);
        if (!markupHidden()) start(block);
      } else say('This paragraph is not linked to the source and cannot be edited here');
    }, true);
    apply.onclick = () => commit();
    cancel.onclick = () => cancelEdit();
    // In edit mode the paragraph under the pointer is outlined.
    document.addEventListener('mouseover', event => {
      if (!editMode || editing) return;
      const block = event.target.closest?.('p');
      if (outlined && outlined !== block) outlined.style.outline = '';
      if (block && article.contains(block) && isEditable(block)) {
        outlined = block;
        block.style.outline = '1px dashed #4a7fd4';
      }
    });
    window.addEventListener('scroll', place, { passive: true });
    return { editSelection };
  }

  // Selecting text shows a Comment button; the extension turns the selection into
  // {==text==}{>>comment<<} in the source. We only describe where the selection is.
  function enableComments(addTool, editApi) {
    const article = document.querySelector('#quarto-document-content, main') || document.body;
    const blocks = 'p, li, h1, h2, h3, h4, h5, h6, td, th, figcaption, blockquote, dt, dd';
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = '💬 Comment';
    const look = 'padding:3px 9px;font:12px system-ui,sans-serif;color:#222;background:#fff8c5;' +
      'border:1px solid #c9a800;border-radius:4px;cursor:pointer;box-shadow:0 1px 4px rgba(0,0,0,.3)';
    button.style.cssText = look;
    const bubble = document.createElement('div');
    bubble.style.cssText = 'position:fixed;display:none;z-index:2147483647;gap:4px';
    bubble.onmousedown = event => event.preventDefault(); // keep the selection
    bubble.append(button);
    if (editApi) {
      const edit = document.createElement('button');
      edit.type = 'button';
      edit.textContent = '\u270E Edit';
      edit.title = 'Edit just the selected text';
      edit.style.cssText = look.replace('#fff8c5', '#eef3ff').replace('#c9a800', '#4a7fd4');
      edit.onclick = () => { if (!editApi.editSelection()) say('That text is not in a paragraph linked to the source, so it cannot be edited here'); };
      bubble.append(edit);
    }
    document.body.append(bubble);
    const tool = addTool('💬 Comment', 'Select text in the page, then click here to comment on it');
    tool.onclick = () => { if (!send()) say('Select some text first, then click Comment'); };

    function selection() {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || sel.rangeCount === 0 || !sel.toString().trim()) return;
      const range = sel.getRangeAt(0);
      const parent = range.startContainer.nodeType === 1
        ? range.startContainer : range.startContainer.parentElement;
      return parent && article.contains(parent) && !bubble.contains(parent) && !parent.isContentEditable
        ? { range, parent } : undefined;
    }

    function update() {
      const found = selection();
      if (!found) {
        bubble.style.display = 'none';
        return;
      }
      const rect = found.range.getBoundingClientRect();
      bubble.style.display = 'flex';
      bubble.style.left = Math.max(4, Math.min(rect.left, window.innerWidth - 190)) + 'px';
      bubble.style.top = (rect.top > 36 ? rect.top - 32 : rect.bottom + 6) + 'px';
    }

    function send() {
      const found = selection();
      if (!found) return false;
      const { range, parent } = found;
      const block = parent.closest(blocks) || article;
      // Only the part of the selection inside the first block can be placed in the source.
      const inside = range.cloneRange();
      if (!block.contains(range.endContainer)) inside.setEnd(block, block.childNodes.length);
      const preceding = document.createRange();
      preceding.selectNodeContents(block);
      preceding.setEnd(range.startContainer, range.startOffset);
      const exact = anchors.find(a => a.element === block || a.element.parentElement === block);
      const earlier = anchors.filter(a => a.element.compareDocumentPosition(block) &
        Node.DOCUMENT_POSITION_FOLLOWING);
      // A caption's text as in the source: without its prefix ("Figure S5. ").
      const cut = exact ? captionStart(block, exact.id) : 0;
      const full = block.textContent.slice(cut);
      vscode.postMessage({
        type: 'comment', renderId,
        text: inside.toString(), before: preceding.toString().slice(-60),
        blockText: full.slice(0, 80), blockFull: full,
        selStart: Math.max(0, preceding.toString().length - cut),
        selEnd: Math.max(0, preceding.toString().length + inside.toString().length - cut),
        blockId: exact?.id, afterId: earlier[earlier.length - 1]?.id
      });
      window.getSelection().removeAllRanges();
      bubble.style.display = 'none';
      return true;
    }
    button.onclick = send;

    document.addEventListener('mouseup', () => setTimeout(update, 0));
    document.addEventListener('keyup', event => { if (event.key.startsWith('Arrow') || event.shiftKey) update(); });
    window.addEventListener('scroll', update, { passive: true });
  }

  function enableReview(addTool) {
    const tool = addTool('Review edits', 'Accept or reject tracked edits in the source');
    const panel = document.createElement('div');
    panel.hidden = true;
    panel.setAttribute('role', 'region');
    panel.setAttribute('aria-label', 'Review tracked edits');
    panel.style.cssText = 'position:absolute;top:calc(100% + 6px);right:0;width:min(350px,calc(100vw - 16px));' +
      'box-sizing:border-box;padding:10px;background:#fff;color:#222;border:1px solid #aaa;' +
      'border-radius:4px;box-shadow:0 1px 4px rgba(0,0,0,.3);';
    tool.parentElement.append(panel);
    const title = document.createElement('strong');
    const status = document.createElement('p');
    status.setAttribute('role', 'status');
    status.style.margin = '6px 0 0';
    const words = document.createElement('div');
    words.style.cssText = 'max-height:45vh;overflow:auto;overflow-wrap:anywhere;';
    const field = (label, color) => {
      const row = document.createElement('div');
      const content = document.createElement('div');
      content.style.cssText = 'white-space:pre-wrap;background:' + color + ';padding:3px 6px;margin-bottom:6px;';
      row.append(label, content);
      words.append(row);
      return { row, content };
    };
    const before = field('Before', '#fce8e8');
    const after = field('After', '#e7f5e7');
    const buttons = document.createElement('div');
    buttons.style.cssText = 'display:flex;flex-wrap:wrap;gap:5px;margin-top:6px';
    const button = label => {
      const element = document.createElement('button');
      element.type = 'button';
      element.textContent = label;
      buttons.append(element);
      return element;
    };
    const previous = button('Previous');
    const next = button('Next');
    const accept = button('Accept');
    const reject = button('Reject');
    panel.append(title, words, buttons, status);
    let changes = [];
    let version;
    let index = 0;
    let note = ''; // whether the page could show the last accepted or rejected change
    let marked = [];

    // The rendered spans of each change in a paragraph, in order: [deleted, added] for a
    // substitution (criticmarkup.lua marks both with cm-sub; with another filter, a deletion
    // right before an addition counts as one), [span] for an addition or a deletion. Changes
    // inside other markup are not counted, as in trackedChanges() in edits.js.
    function changesIn(block) {
      const spans = Array.from(block.querySelectorAll('.cm-add, .cm-del'))
        .filter(span => !span.parentElement.closest('.cm-add, .cm-del, .cm-hl, .cm-note'));
      const marksSubs = Boolean(document.querySelector('.cm-sub'));
      const groups = [];
      for (let i = 0; i < spans.length; i++) {
        const [span, following] = [spans[i], spans[i + 1]];
        const pair = span.classList.contains('cm-del') && following?.classList.contains('cm-add') &&
          (marksSubs ? span.classList.contains('cm-sub') && following.classList.contains('cm-sub')
            : span.nextSibling === following);
        groups.push(pair ? [span, following] : [span]);
        if (pair) i++;
      }
      return groups;
    }
    // The spans of a change sent by the extension, if the page has them as the source says.
    function spansOf(change) {
      const block = change && scrollAnchors.find(anchor => anchor.id === change.id)?.element;
      const group = block && changesIn(block)[change.ordinal];
      if (!group) return undefined;
      const text = kind => alnum(group.filter(span => span.classList.contains(kind))
        .map(span => span.textContent).join(''));
      return text('cm-del') === alnum(change.before) && text('cm-add') === alnum(change.after) ? group : undefined;
    }

    function mark(group) {
      marked.forEach(span => { span.style.outline = ''; });
      marked = group || [];
      marked.forEach(span => { span.style.outline = '2px solid #e8590c'; span.style.outlineOffset = '1px'; });
    }

    function display() {
      const change = changes[index];
      title.textContent = change ? 'Edit ' + (index + 1) + ' of ' + changes.length + ' · line ' + change.line
        : 'No pending tracked edits in paragraphs';
      for (const [side, value] of [[before, change?.before], [after, change?.after]]) {
        side.row.hidden = !value;
        side.content.textContent = value ?? '';
      }
      previous.disabled = !change || index === 0;
      next.disabled = !change || index >= changes.length - 1;
      accept.disabled = reject.disabled = !change;
      buttons.hidden = !change;
      // Show the change on the page (the source follows when linked) and select it in the source.
      const group = spansOf(change);
      mark(group);
      if (group) {
        // In the Final or Original view one half (or all) of the change is hidden.
        const shownSpan = group.find(span => span.getClientRects().length) || group[0].parentElement;
        const box = shownSpan.getBoundingClientRect();
        if (box.top < 60 || box.bottom > window.innerHeight - 40) {
          window.scrollTo({ top: window.scrollY + box.top - window.innerHeight / 3, behavior: 'instant' });
        }
      }
      vscode.postMessage({ type: 'reviewFocus', renderId, version, index: change ? index : -1, shown: Boolean(group) });
    }

    function toggle(open) {
      panel.hidden = !open;
      tool.setAttribute('aria-expanded', String(open));
      if (!open) {
        vscode.postMessage({ type: 'reviewFocus', renderId, index: -1 });
        return mark();
      }
      title.textContent = 'Loading tracked edits…';
      words.hidden = buttons.hidden = true;
      status.textContent = '';
      vscode.postMessage({ type: 'review', renderId });
    }
    tool.setAttribute('aria-expanded', 'false');
    tool.onclick = () => toggle(panel.hidden);
    panel.addEventListener('keydown', event => {
      if (event.key === 'Escape') {
        toggle(false);
        tool.focus();
      }
    });
    previous.onclick = () => { index--; display(); };
    next.onclick = () => { index++; display(); };
    function resolve(keepEdit) {
      accept.disabled = reject.disabled = previous.disabled = next.disabled = true;
      vscode.postMessage({ type: 'resolveChange', renderId, version, index, accept: keepEdit });
    }
    accept.onclick = () => resolve(true);
    reject.onclick = () => resolve(false);
    window.addEventListener('message', ({ data }) => {
      if (data?.renderId !== renderId || panel.hidden) return;
      // An accepted change keeps its added text and loses its deleted text; a rejected one
      // the other way round. The page matches the source until the next render replaces it.
      if (data.type === 'resolved') {
        const group = spansOf(data);
        if (group) {
          mark();
          group.forEach(span => {
            if (span.classList.contains(data.accept ? 'cm-add' : 'cm-del')) span.replaceWith(...span.childNodes);
            else span.remove();
          });
        }
        note = group ? 'Save the source to keep it.' : 'Rebuild HTML to show it in the preview.';
      }
      if (data.type !== 'review') return;
      changes = data.changes;
      version = data.version;
      index = Math.max(0, Math.min(data.index, changes.length - 1));
      words.hidden = false;
      status.textContent = [data.status, data.status && note].filter(Boolean).join(' ');
      note = '';
      display();
    });
  }

  // Like Word's markup views: All markup; Final, the text with every change accepted; Original,
  // with every change rejected. Both hide comments. Works on the spans criticmarkup.lua writes.
  function enableViews(toolbar) {
    if (!document.querySelector('.cm-add, .cm-del, .cm-hl, .cm-note')) return;
    const style = document.createElement('style');
    style.textContent = 'html[data-cm-view] .cm-note, html[data-cm-view] .cm-gap,' +
      'html[data-cm-view=final] .cm-del, html[data-cm-view=original] .cm-add { display: none }' +
      'html[data-cm-view] :is(.cm-add, .cm-del, .cm-hl) ' +
      '{ color: inherit; background: none; text-decoration: none }';
    document.head.append(style);
    const select = document.createElement('select');
    select.title = 'Show the tracked changes and comments, the text with all changes accepted, ' +
      'or the text before the changes';
    select.style.cssText = 'padding:2px 4px;font:inherit;color:#222;background:#f3f3f3;' +
      'border:1px solid #aaa;border-radius:4px;cursor:pointer;opacity:.85';
    [['all', 'All markup'], ['final', 'Final'], ['original', 'Original']].forEach(([value, label]) =>
      select.append(new Option(label, value)));
    const show = () => {
      if (view === 'all') delete document.documentElement.dataset.cmView;
      else document.documentElement.dataset.cmView = view;
    };
    select.value = view;
    show();
    select.onchange = () => {
      // Keep the landmark at the top of the window where it is while the text reflows.
      const keep = scrollAnchors.findLast(a => top(a.element) <= window.scrollY + offset) ?? scrollAnchors[0];
      const shift = keep && top(keep.element) - window.scrollY;
      view = select.value;
      show();
      if (keep) {
        ignoreScrollUntil = performance.now() + 160;
        window.scrollTo({ top: top(keep.element) - shift, behavior: 'instant' });
      }
      vscode.postMessage({ type: 'view', renderId, value: view });
    };
    toolbar.append(select);
  }

  window.addEventListener('message', event => {
    const message = event.data;
    if (message?.renderId !== renderId) return;
    if (message.type === 'headings') matchHeadings(message.headings);
    if (message.type === 'say') say(message.text);
    if (message.type === 'reveal' && linked) reveal(message);
  });

  window.addEventListener('scroll', () => {
    if (!linked || framePending || performance.now() < ignoreScrollUntil) return;
    framePending = true;
    requestAnimationFrame(() => {
      framePending = false;
      if (performance.now() < ignoreScrollUntil || scrollAnchors.length === 0) return;
      let index = -1;
      let fraction = 0;
      if (window.scrollY > 2) {
        const atBottom = window.scrollY + window.innerHeight >=
          document.documentElement.scrollHeight - 2;
        const position = window.scrollY + offset;
        index = atBottom ? scrollAnchors.length - 1 :
          scrollAnchors.findLastIndex(anchor => top(anchor.element) <= position + 8);
        const next = scrollAnchors[index + 1];
        if (index !== -1 && next && !atBottom) {
          const start = top(scrollAnchors[index].element);
          const span = top(next.element) - start;
          if (span > 0) fraction = Math.min(1, Math.max(0, (position - start) / span));
        }
      }
      fraction = Math.round(fraction * 100) / 100;
      const id = index === -1 ? '' : scrollAnchors[index].id;
      const bottom = nearEnd();
      const key = id + ':' + fraction + ':' + bottom;
      if (key === lastKey) return;
      lastKey = key;
      vscode.postMessage({
        type: 'section', renderId, id, nextId: scrollAnchors[index + 1]?.id, fraction, bottom
      });
    });
  }, { passive: true });

  document.addEventListener('DOMContentLoaded', () => {
    const toolbar = document.createElement('div');
    toolbar.style.cssText = 'position:fixed;top:8px;right:8px;z-index:2147483647;display:flex;' +
      'align-items:center;gap:6px;font:12px system-ui,sans-serif';
    const status = document.createElement('span');
    status.style.cssText = 'display:none;padding:3px 8px;color:#222;background:#fff8c5;' +
      'border:1px solid #c9a800;border-radius:4px';
    let timer;
    say = text => {
      status.textContent = text;
      status.style.display = 'inline';
      clearTimeout(timer);
      timer = setTimeout(() => { status.style.display = 'none'; }, 3500);
    };
    const addTool = (label, title) => {
      const tool = document.createElement('button');
      tool.type = 'button';
      tool.textContent = label;
      tool.title = title;
      tool.style.cssText = 'padding:3px 9px;font:inherit;color:#222;background:#f3f3f3;' +
        'border:1px solid #aaa;border-radius:4px;cursor:pointer;opacity:.85';
      tool.onmousedown = event => event.preventDefault(); // keep the text selection
      toolbar.append(tool);
      return tool;
    };
    toolbar.append(status);
    enableJump();
    const editApi = options.edit ? enableEditing(addTool) : undefined;
    if (editApi) enableReview(addTool);
    if (options.comments) enableComments(addTool, editApi);
    enableViews(toolbar);
    const link = addTool('', '');
    const showLink = () => {
      link.textContent = linked ? '🔗 Unlink' : '🔗 Link';
      link.title = linked ? 'Stop scrolling the preview and the source together'
        : 'Scroll the preview and the source together again';
    };
    showLink();
    link.onclick = () => {
      linked = !linked;
      lastKey = undefined;
      showLink();
      vscode.postMessage({ type: 'link', renderId, value: linked });
    };
    let watching = Boolean(options.watch);
    const watch = addTool('', '');
    const showWatch = () => {
      watch.textContent = watching ? '👁 Stop watching' : '👁 Watch';
      watch.title = watching ? 'Stop rendering the document again whenever it changes on disk'
        : 'Render the document again (with quarto preview) whenever it is saved';
    };
    showWatch();
    watch.onclick = () => vscode.postMessage({ type: 'watch', renderId, value: !watching });
    window.addEventListener('message', event => {
      if (event.data?.renderId !== renderId || event.data.type !== 'watch') return;
      watching = event.data.value;
      showWatch();
    });
    const rebuild = addTool('↻ Rebuild HTML', 'Render the document again');
    rebuild.onclick = () => {
      rebuild.disabled = true;
      rebuild.textContent = 'Rendering…';
      vscode.postMessage({ type: 'rebuild', renderId });
    };
    const stop = addTool('■ Stop', 'Stop rendering');
    stop.style.display = 'none';
    stop.onclick = () => vscode.postMessage({ type: 'stop', renderId });
    document.body.append(toolbar);
    if (options.notice) say(options.notice);
    window.addEventListener('message', event => {
      if (event.data?.renderId !== renderId || event.data.type !== 'rendering') return;
      rebuild.disabled = event.data.value;
      rebuild.textContent = event.data.value ? (event.data.label || 'Rendering…') : '↻ Rebuild HTML';
      stop.style.display = event.data.value ? '' : 'none';
    });
    vscode.postMessage({ type: 'ready', renderId });
  }, { once: true });
}
