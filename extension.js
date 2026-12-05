const vscode = require('vscode');
const { spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const path = require('node:path');
const { readHeadings } = require('./headings');
const { planComment, snippet, lineTable, fenceClose, blockEnd } = require('./comments');
const { planEdit, planHighlight, trackedChanges } = require('./edits');
const { rscriptIn } = require('./rpath');
const { createTracker, lineSplitter } = require('./progress');
const { chooseSnapshot, remapHeadings } = require('./snapshots');
const { resolveResources } = require('./resources');

function isPreviewSource(document) {
  return document?.uri.scheme === 'file' && !document.isUntitled &&
    /^(?:\.qmd|\.md)$/i.test(path.extname(document.fileName));
}

async function activate(context) {
  const output = vscode.window.createOutputChannel('Quarto Synced Review');
  const bridge = await fs.readFile(path.join(context.extensionPath, 'preview.js'), 'utf8');
  output.appendLine('Quarto Synced Review ' + context.extension.packageJSON.version + ' started.');
  const filter = path.join(context.extensionPath, 'criticmarkup.lua');
  const extraArgs = fileName => criticArgs(fileName, filter);
  let current;
  let renderQueue = Promise.resolve();
  let activeRender; // AbortController of the render now running

  // render(signal): signal is aborted by Stop Rendering.
  function queueRender(render) {
    const result = renderQueue.then(async () => {
      const controller = new AbortController();
      activeRender = controller;
      vscode.commands.executeCommand('setContext', 'quartoSyncedReview.rendering', true);
      try {
        return await render(controller.signal);
      } finally {
        activeRender = undefined;
        vscode.commands.executeCommand('setContext', 'quartoSyncedReview.rendering', false);
      }
    });
    renderQueue = result.catch(() => {});
    return result;
  }

  // Also stops a render by Watch (and with it, watching).
  function stopRender() {
    const watched = current?.stopWatchRender();
    if (activeRender) {
      output.appendLine(stamp() + 'Stopping the render.');
      activeRender.abort();
    } else if (!watched) output.appendLine(stamp() + 'No render is running.');
  }

  // Normal `quarto render --to html`: writes the .html beside the source, as the document's
  // own format options say. Queued so it never overlaps another render from this window.
  // onLabel(text) also receives the progress text, e.g. for the preview's button.
  function rebuildHtml(uri, onLabel) {
    return vscode.window.withProgress({
      location: vscode.ProgressLocation.Notification,
      title: 'Rendering ' + path.basename(uri.fsPath) + ' to HTML',
      cancellable: true
    }, (progress, token) => queueRender(async signal => {
      token.onCancellationRequested(stopRender);
      output.appendLine('Rendering ' + uri.fsPath + ' to HTML');
      let done = 0;
      progress.report({ message: 'Starting Quarto…' });
      onLabel?.('Starting…');
      const args = extraArgs(uri.fsPath);
      if (args.length) output.appendLine('CriticMarkup: rendering with ' + args.join(' '));
      await runQuarto(uri, ['render', uri.fsPath, '--to', 'html', ...args], output, ({ label, fraction }) => {
        progress.report({ message: label, increment: Math.max(0, fraction - done) * 100 });
        done = Math.max(done, fraction);
        onLabel?.(label);
      }, signal);
      output.appendLine('Render finished.');
    }));
  }

  async function rebuildCommand() {
    const editor = vscode.window.activeTextEditor;
    const hasSource = isPreviewSource(editor?.document);
    if (!hasSource && !current) {
      vscode.window.showInformationMessage('Open a saved .qmd or .md file in the source editor first.');
      return;
    }
    const uri = hasSource ? editor.document.uri : current.uri;
    if (current?.uri.toString() === uri.toString()) return current.rebuild();
    if (editor?.document.isDirty) await editor.document.save();
    await rebuildHtml(uri).catch(error => showError(output, error));
  }

  // watch: also start quarto preview, which re-renders the HTML when the source changes.
  function open(watch = false) {
    const editor = vscode.window.activeTextEditor;
    if (!isPreviewSource(editor?.document)) {
      if (watch && current) return current.startWatch(); // e.g. the preview has focus
      vscode.window.showInformationMessage('Open a saved .qmd or .md file in the source editor first.');
      return;
    }
    if (current?.uri.toString() === editor.document.uri.toString()) {
      // Already open: just show it. Rebuild renders again.
      current.panel.reveal(undefined, true);
      if (watch) current.startWatch();
      current.loadIfEmpty();
      return;
    }
    current?.panel.dispose();
    const session = openPreview(editor, bridge, output, rebuildHtml, stopRender, extraArgs);
    current = session;
    session.panel.onDidDispose(() => {
      if (current === session) current = undefined;
    });
    if (watch) session.startWatch();
    session.loadIfEmpty();
  }

  context.subscriptions.push(
    output,
    vscode.commands.registerCommand('quartoSyncedReview.open', () => open()),
    vscode.commands.registerCommand('quartoSyncedReview.rebuild', rebuildCommand),
    vscode.commands.registerCommand('quartoSyncedReview.stop', stopRender),
    vscode.commands.registerCommand('quartoSyncedReview.watch', () => open(true)),
    vscode.commands.registerCommand('quartoSyncedReview.stopWatching', () => current?.stopWatch()),
    { dispose: () => current?.panel.dispose() }
  );
}

// The preview shows the HTML that `quarto render --to html` writes beside the source
// (rendering it first if it is missing) and reloads whenever that file changes.
function openPreview(source, bridge, output, rebuildHtml, stopRender, extraArgs) {
  const { uri, fileName } = source.document;
  const renderedFile = path.join(path.dirname(fileName), path.parse(fileName).name + '.html');
  const resourceRoot = vscode.Uri.file(path.dirname(renderedFile));
  const panel = vscode.window.createWebviewPanel(
    'quartoSyncedReview', path.basename(fileName) + ' • Preview',
    { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
    { enableScripts: true, localResourceRoots: [resourceRoot], retainContextWhenHidden: true }
  );
  const resourceBase = panel.webview.asWebviewUri(resourceRoot).toString().replace(/\/?$/, '/');
  const resourceSource = panel.webview.cspSource + ' ';
  const say = text => '<!doctype html><body><p>' + text + '</p></body>';
  panel.webview.html = say('Opening ' + path.basename(renderedFile) + '…');
  const sourceColumn = source.viewColumn;
  let closed = false;
  let busy = false;
  let queued = false;
  let reloadTimer;
  let rebuilding = false; // our own render is writing the HTML: ignore the file watcher
  let incomplete = 0; // consecutive reads of a file that is still being written
  let renderId = 0;
  let ready = false;
  let sourceHeadings = [];
  let renderedHeadings = [];
  let sourceVersion;
  let matched = new Set();
  let lastKey;
  let ignoreEditorUntil = 0;
  let displayedHtml;
  let renderedText; // the version of the source the page was rendered from
  let pending; // a loaded page waiting for an edit in the preview to finish
  let editingNow = false;
  let review;
  let resolvingChange = false;
  let linked = true; // the Link/Unlink button: scroll the source and the preview together
  let view = 'all'; // the CriticMarkup view: all (markup shown), final or original
  const history = []; // recently saved versions of the source, oldest first
  const remember = text => {
    if (history[history.length - 1] !== text) history.push(text);
    if (history.length > 30) history.shift();
  };
  if (!source.document.isDirty) remember(source.document.getText());
  const config = () => vscode.workspace.getConfiguration('quartoSyncedReview', uri);

  function sourceEditor() {
    const editors = vscode.window.visibleTextEditors.filter(
      editor => editor.document.uri.toString() === uri.toString()
    );
    return editors.find(editor => editor.viewColumn === sourceColumn) || editors[0];
  }

  // Landmarks of the text now in the editor, carrying the ids of the landmarks of the
  // rendered page they correspond to (the page may be from an earlier version of the text).
  function viewHeadings(text) {
    const current = readHeadings(text);
    return renderedText === undefined || text === renderedText
      ? current : remapHeadings(current, renderedHeadings);
  }

  function headingsFor(editor) {
    if (editor.document.version !== sourceVersion) {
      sourceHeadings = viewHeadings(editor.document.getText());
      sourceVersion = editor.document.version;
    }
    return sourceHeadings;
  }

  // Source positions include a fractional line when wrapped text starts the viewport.
  function locate(editor, line) {
    const list = headingsFor(editor).filter(heading => matched.has(heading.id));
    const index = list.findLastIndex(heading => heading.line <= line);
    const current = list[index];
    const next = list[index + 1];
    const fraction = current && next
      ? Math.round((line - current.line) / (next.line - current.line) * 100) / 100 : 0;
    return { current, next, fraction, key: (current?.id || '') + ':' + fraction };
  }

  // The end of the document can take more room in one pane than in the other (a figure is
  // one line in the source), so lining up the tops would leave the end out of view in one of
  // them. Over the last stretch before the end (one screen, or half the scroll range in a short
  // document), both panes blend from lining up their tops towards their own end: `bottom` goes
  // from 0 to 1 when the last line comes into view. The preview does the same on its side.
  function endZone(editor) {
    const ranges = editor.visibleRanges;
    const span = ranges.length ? Math.max(1, ranges.at(-1).end.line - ranges[0].start.line + 1) : 1;
    const maxTop = Math.max(0, editor.document.lineCount - span); // the top line with the last line at the bottom
    return { maxTop, zone: Math.min(span, maxTop / 2) };
  }
  function nearEnd(editor, topLine) {
    const { maxTop, zone } = endZone(editor);
    const bottom = zone > 0 ? Math.max(0, Math.min(1, 1 - (maxTop - topLine) / zone)) : 0;
    return Math.round(bottom * 100) / 100;
  }

  function sendPosition(editor) {
    if (!editor || !ready || !linked || Date.now() < ignoreEditorUntil) return;
    const position = editor.visibleRanges[0]?.start ?? editor.selection.active;
    const line = position.line + position.character / (editor.document.lineAt(position.line).text.length + 1);
    const { current, next, fraction, key } = locate(editor, line);
    const bottom = nearEnd(editor, line);
    if (key + ':' + bottom === lastKey) return;
    lastKey = key + ':' + bottom;
    panel.webview.postMessage({
      type: 'reveal', renderId, id: current?.id || '', nextId: next?.id, fraction, bottom
    });
  }

  const listeners = [
    vscode.workspace.onDidSaveTextDocument(document => {
      if (document.uri.toString() !== uri.toString()) return;
      remember(document.getText());
      // E.g. the first tracked change made from the preview: quarto preview needs the filter now.
      if (watch && extraArgs(fileName).join(' ') !== watch.extra) {
        output.appendLine(stamp() + 'CriticMarkup in the document changed what Quarto needs; restarting quarto preview.');
        stopWatch().then(startWatch);
      }
    }),
    vscode.window.onDidChangeTextEditorVisibleRanges(event => {
      if (event.textEditor === sourceEditor()) sendPosition(event.textEditor);
    }),
    panel.webview.onDidReceiveMessage(message => {
      if (message?.renderId !== renderId) return;
      if (message.type === 'rebuild') rebuild();
      if (message.type === 'stop') stopRender();
      if (message.type === 'watch') message.value ? startWatch() : stopWatch();
      if (message.type === 'comment' && config().get('comments')) addComment(message);
      if (message.type === 'edit' && config().get('editing')) editParagraph(message);
      if (message.type === 'review' && config().get('editing')) return sendReview();
      if (message.type === 'resolveChange' && config().get('editing')) return resolveChange(message);
      if (message.type === 'reviewFocus' && config().get('editing')) return focusChange(message);
      if (message.type === 'goto' && typeof message.id === 'string') goToSource(message.id);
      if (message.type === 'view' && ['all', 'final', 'original'].includes(message.value)) view = message.value;
      if (message.type === 'editing') {
        editingNow = Boolean(message.value);
        if (!editingNow && pending) {
          const page = pending;
          pending = undefined;
          refresh(page);
        }
      }
      const editor = sourceEditor();
      if (message.type === 'link') {
        linked = Boolean(message.value);
        output.appendLine('Scrolling ' + (linked ? 'linked' : 'unlinked') + '.');
        lastKey = undefined;
        sendPosition(editor); // on linking, the preview catches up with the source
      }
      if (message.type === 'ready') {
        ready = true;
        panel.webview.postMessage({ type: 'headings', renderId, headings: renderedHeadings });
        showWatch(); // in case Watch changed while the page was loading
        if (watch?.rendering) setRendering(true, watch.label);
      }
      if (message.type === 'anchors' && Array.isArray(message.ids)) {
        matched = new Set(message.ids);
        output.appendLine('Linked ' + matched.size + ' of ' + renderedHeadings.length + ' anchors.');
        sendPosition(editor);
      }
      if (message.type === 'section' && ready && linked && editor && typeof message.id === 'string') {
        const list = headingsFor(editor);
        const heading = list.find(item => item.id === message.id);
        if (message.id && !heading) return;
        const next = list.find(item => item.id === message.nextId);
        let line = heading?.line ?? 0;
        if (heading && next && next.line > heading.line) {
          line += message.fraction * (next.line - heading.line);
        }
        if (message.bottom > 0) line += Math.min(1, message.bottom) * (endZone(editor).maxTop - line);
        const wraps = editor.visibleRanges[0]?.start.character > 0 ||
          vscode.workspace.getConfiguration('editor', editor.document).get('wordWrap', 'off') !== 'off';
        const topLine = wraps ? Math.floor(line) : Math.round(line);
        const length = editor.document.lineAt(topLine).text.length;
        const column = wraps ? Math.min(length, Math.round((line - topLine) * (length + 1))) : 0;
        lastKey = locate(editor, line).key + ':' + nearEnd(editor, line);
        ignoreEditorUntil = Date.now() + 160;
        // The page at its end: show the last line. (maxTop is counted in lines, which wrap
        // differently in different parts of the document, so it is only close.)
        const last = editor.document.lineCount - 1;
        if (message.bottom >= 1) editor.revealRange(new vscode.Range(last, 0, last, 0), vscode.TextEditorRevealType.Default);
        else editor.revealRange(new vscode.Range(topLine, column, topLine, column), vscode.TextEditorRevealType.AtTop);
      }
    })
  ];
  const watcher = vscode.workspace.createFileSystemWatcher(
    new vscode.RelativePattern(path.dirname(renderedFile), path.basename(renderedFile))
  );
  function reload() {
    if (rebuilding) return; // rebuild() refreshes once the render has finished
    incomplete = 0;
    clearTimeout(reloadTimer);
    reloadTimer = setTimeout(() => {
      output.appendLine(stamp() + 'HTML file updated on disk: ' + renderedFile);
      refresh();
    }, 250);
  }
  listeners.push(watcher, watcher.onDidCreate(reload), watcher.onDidChange(reload));
  panel.onDidDispose(() => {
    closed = true;
    clearTimeout(reloadTimer);
    stopWatch();
    // Let an active render finish so its knitr subprocess can clean up before the next render.
    listeners.forEach(listener => listener.dispose());
  });

  // The HTML on disk, the saved versions of the source it may have been rendered from, and
  // whether it is older than the source file.
  async function loadPage() {
    const [html, htmlStat, sourceStat] = await Promise.all([
      fs.readFile(renderedFile, 'utf8'), fs.stat(renderedFile), fs.stat(fileName)
    ]);
    const now = source.document.getText();
    return {
      html, stale: htmlStat.mtimeMs < sourceStat.mtimeMs,
      candidates: history[history.length - 1] === now ? [...history] : [...history, now]
    };
  }

  function setRendering(value, label) {
    if (!closed && ready) panel.webview.postMessage({ type: 'rendering', renderId, value, label });
  }

  // Watch: `quarto preview` re-renders the document whenever it changes on disk and writes
  // the .html beside it, and the file watcher above reloads the pane.
  let watch; // { child, stopping, rendering, label }
  function showWatch() {
    if (!closed && ready) panel.webview.postMessage({ type: 'watch', renderId, value: Boolean(watch) });
  }

  function startWatch() {
    if (watch || closed) return;
    const extra = extraArgs(fileName);
    if (extra.length) output.appendLine('CriticMarkup: watching with ' + extra.join(' '));
    const child = spawnQuarto(uri, ['preview', fileName, '--to', 'html', '--no-serve', '--no-browser', ...extra], output);
    const state = watch = { child, stopping: false, rendering: false, label: '', extra: extra.join(' ') };
    output.appendLine(stamp() + 'Watching ' + fileName + ' with quarto preview.');
    showWatch();
    let feed, report, finish; // progress of the render now running
    function endRender(failed) {
      if (!state.rendering) return;
      state.rendering = false;
      finish();
      setRendering(false);
      vscode.commands.executeCommand('setContext', 'quartoSyncedReview.rendering', false);
      if (failed && !state.stopping) {
        showError(output, new Error('The render failed; the preview still shows the previous HTML.'));
      }
    }
    // Each render starts with "processing file:" (knitr) or "pandoc" (Markdown) and ends with
    // "Output created:"; a failed knitr render ends with R's "Execution halted".
    const split = lineSplitter(line => {
      if (/^processing file:/.test(line) || (!state.rendering && /^pandoc\b/.test(line))) {
        endRender(false);
        state.rendering = true;
        feed = createTracker(fsSync.readFileSync(fileName, 'utf8'));
        const done = new Promise(resolve => { finish = resolve; });
        vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: 'Quarto' },
          progress => { report = progress; return done; });
        vscode.commands.executeCommand('setContext', 'quartoSyncedReview.rendering', true);
        state.label = 'Starting…';
        setRendering(true, state.label);
      }
      if (!state.rendering) return;
      if (/^Output created:/.test(line)) return endRender(false);
      if (/^(Execution halted|ERROR\b)/.test(line)) return endRender(true);
      const progress = feed(line);
      if (progress) {
        state.label = progress.label;
        report?.report({ message: progress.label });
        setRendering(true, progress.label);
      }
    });
    child.stderr.setEncoding('utf8').on('data', chunk => {
      output.append(chunk);
      split(chunk);
    });
    child.once('error', error => {
      state.stopping = true; // could not start Quarto: no second message on close
      if (watch === state) watch = undefined;
      showError(output, error);
      showWatch();
    });
    child.once('close', code => {
      endRender(false);
      if (watch === state) watch = undefined;
      if (state.stopping) output.appendLine(stamp() + 'Stopped watching.');
      else showError(output, new Error('quarto preview exited' + (code === null ? '' : ' with code ' + code) +
        '; watching stopped.'));
      showWatch();
    });
  }

  function stopWatch() {
    const state = watch;
    if (!state) return Promise.resolve();
    watch = undefined;
    state.stopping = true;
    showWatch();
    return killQuarto(state.child);
  }

  // The Stop button during a render by Watch: stop it, which also stops watching.
  function stopWatchRender() {
    if (!watch?.rendering) return false;
    output.appendLine(stamp() + 'Stopping the render and watching.');
    stopWatch();
    return true;
  }

  // Each change goes with the page landmark of its paragraph and its place among the paragraph's
  // changes, so the preview can show it and, once it is resolved, update the page.
  function sendReview(index = 0, status = '') {
    const { document } = source;
    const text = document.getText();
    const changes = trackedChanges(text);
    const paragraphs = new Map(viewHeadings(text).filter(h => h.kind === 'p').map(h => [h.line, h.id]));
    changes.forEach(change => { change.id = paragraphs.get(change.paragraph); });
    review = { renderId, version: document.version, changes };
    panel.webview.postMessage({
      type: 'review', renderId, version: review.version, index, status,
      changes: changes.map(({ start, before, after, id, ordinal }) => ({
        line: document.positionAt(start).line + 1, before, after, id, ordinal
      }))
    });
  }

  // The change shown in the review panel: outline and select it in the source, and bring it into
  // view unless the preview has scrolled to it and the source follows. An index without a change
  // (the panel closed or no edits left) clears the outline.
  const reviewMark = vscode.window.createTextEditorDecorationType({ outline: '2px solid #e8590c', borderRadius: '3px' });
  listeners.push(reviewMark);
  function focusChange({ index, version, shown }) {
    const { document } = source;
    const change = review?.changes[index];
    const editor = sourceEditor();
    editor?.setDecorations(reviewMark, []);
    if (!change || !editor || version !== review.version || version !== document.version) return;
    const range = new vscode.Range(document.positionAt(change.start), document.positionAt(change.end));
    editor.setDecorations(reviewMark, [range]);
    editor.selection = new vscode.Selection(range.start, range.end);
    if (!shown || !linked) editor.revealRange(range, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
  }

  async function resolveChange(message) {
    const { index, version, accept } = message;
    if (resolvingChange || !Number.isInteger(index) || typeof accept !== 'boolean') return;
    const { document } = source;
    const change = review?.changes[index];
    if (!change || review.renderId !== renderId || version !== review.version || version !== document.version) {
      sendReview(index, 'The source changed. Review the updated edit before applying it.');
      return;
    }
    if (editingNow) {
      sendReview(index, 'Finish editing the paragraph first.');
      return;
    }

    resolvingChange = true;
    try {
      const { start, end, before, after } = change;
      const edit = new vscode.WorkspaceEdit();
      edit.replace(uri, new vscode.Range(document.positionAt(start), document.positionAt(end)), accept ? after : before);
      if (!await vscode.workspace.applyEdit(edit)) throw new Error('VS Code could not update the tracked edit.');
      if (!closed && message.renderId === renderId) {
        // The page applies it too, if it can find the change there.
        panel.webview.postMessage({ type: 'resolved', renderId, id: change.id, ordinal: change.ordinal, before, after, accept });
        sendReview(index, accept ? 'Accepted.' : 'Rejected.');
      }
    } catch (error) {
      if (!closed && message.renderId === renderId) sendReview(index, error.message);
      showError(output, error);
    } finally {
      resolvingChange = false;
    }
  }

  // The arrow in the preview: select that paragraph (or figure chunk) in the source editor.
  async function goToSource(id) {
    const { document } = source;
    const text = document.getText();
    const heading = viewHeadings(text).find(item => item.id === id);
    if (!heading) {
      vscode.window.showInformationMessage('That part of the preview no longer matches the source. Rebuild the HTML first.');
      return;
    }
    const lines = lineTable(text);
    const last = heading.kind === 'id' ? (fenceClose(lines)[heading.line] ?? heading.line)
      : blockEnd(lines, fenceClose(lines), heading.line);
    const range = new vscode.Range(heading.line, 0, last, lines[last].text.length);
    ignoreEditorUntil = Date.now() + 500; // the preview already shows this place
    const shown = await vscode.window.showTextDocument(document, { viewColumn: source.viewColumn, selection: range });
    shown.revealRange(new vscode.Range(heading.line, 0, heading.line, 0), vscode.TextEditorRevealType.AtTop);
  }

  async function getInitials() {
    let who = config().get('initials').trim();
    if (!who) {
      who = (await vscode.window.showInputBox({
        title: 'Your initials for CriticMarkup changes and comments',
        prompt: 'Saved in the quartoSyncedReview.initials setting. Leave empty to continue without initials.',
        ignoreFocusOut: true
      }))?.trim() ?? '';
      if (who) await config().update('initials', who, vscode.ConfigurationTarget.Global);
    }
    return who;
  }

  // A paragraph edited in place in the preview, written into the source as tracked
  // changes. All or nothing: if any change cannot be placed exactly, none is made.
  async function editParagraph(message) {
    if (typeof message.original !== 'string' || typeof message.text !== 'string') return;
    const { document } = source;
    const who = await getInitials();
    try {
      const text = document.getText();
      const { edits, counts } = planEdit(text, viewHeadings(text), message, who);
      if (!edits.length) return;
      const edit = new vscode.WorkspaceEdit();
      edits.forEach(item => edit.replace(
        uri, new vscode.Range(document.positionAt(item.start), document.positionAt(item.end)), item.text));
      await vscode.workspace.applyEdit(edit);
      const line = document.positionAt(edits[0].start).line;
      const summary = Object.entries({
        replaced: counts.replaced, deleted: counts.deleted, added: counts.added,
        'changed in your own addition': counts.edited
      }).filter(([, n]) => n).map(([what, n]) => n + ' ' + what).join(', ');
      output.appendLine('Edited paragraph at line ' + (line + 1) + ': ' + summary + '.');
      const action = await vscode.window.showInformationMessage(
        'Tracked changes added at line ' + (line + 1) + ' (' + summary + '). Save and rebuild to see them.',
        'Show in source', 'Rebuild HTML');
      if (action === 'Rebuild HTML') rebuild();
      if (action === 'Show in source') {
        const shown = await vscode.window.showTextDocument(document, source.viewColumn, true);
        shown.revealRange(new vscode.Range(line, 0, line, 0), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
      }
    } catch (error) {
      showError(output, error);
    }
  }

  // A comment on text selected in the preview, written into the source as CriticMarkup
  // ({==text==}{>>AB: comment<<}). The document is edited but not saved: review it, then
  // save and rebuild to see the comment in the preview.
  async function addComment(message) {
    const { document } = source;
    const quoted = snippet(String(message.text || ''));
    if (!quoted) return;
    const comment = await vscode.window.showInputBox({
      title: 'Comment on the selected text', prompt: '“' + quoted + '”',
      placeHolder: 'Comment (Enter to add, Esc to cancel)', ignoreFocusOut: true
    });
    if (!comment?.trim()) return;
    const who = await getInitials();
    try {
      const text = document.getText();
      const headings = viewHeadings(text);
      // Wrap the selection like the CriticMarkup plugin; a note at the paragraph end if that cannot be placed.
      const plan = planHighlight(text, headings, message, who, comment.trim()) ??
        planComment(text, headings, message, who, comment.trim());
      const edit = new vscode.WorkspaceEdit();
      edit.replace(uri, new vscode.Range(document.positionAt(plan.start), document.positionAt(plan.end)), plan.text);
      await vscode.workspace.applyEdit(edit);
      const line = document.positionAt(plan.start).line;
      output.appendLine('Comment added at line ' + (line + 1) + ' (' + plan.placed + ').');
      const where = { selection: 'on the selected text', 'paragraph-end': 'at the end of its paragraph',
        'after-chunk': 'after the code chunk' }[plan.placed];
      const action = await vscode.window.showInformationMessage(
        'Comment added ' + where + ' (line ' + (line + 1) + '). Save and rebuild to see it.',
        'Show in source', 'Rebuild HTML');
      if (action === 'Rebuild HTML') rebuild();
      if (action === 'Show in source') {
        const shown = await vscode.window.showTextDocument(document, source.viewColumn, true);
        shown.revealRange(new vscode.Range(line, 0, line, 0), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
      }
    } catch (error) {
      showError(output, error);
    }
  }

  // The Rebuild button: render the .html beside the source, then reload the pane.
  async function rebuild() {
    if (closed) return;
    if (watch) {
      // Restart quarto preview, which renders on start: this stops a render in progress
      // and also picks up changes to files the document reads, such as sourced R scripts.
      await stopWatch();
      if (source.document.isDirty) await source.document.save();
      return startWatch();
    }
    if (source.document.isDirty) await source.document.save();
    setRendering(true);
    rebuilding = true;
    try {
      await rebuildHtml(uri, label => setRendering(true, label));
      rebuilding = false;
      refresh();
    } catch (error) {
      showError(output, error);
      if (displayedHtml === undefined && !closed) {
        panel.webview.html = say(error.stopped ? 'Render stopped. Run the Open command again to render.'
          : 'Could not render ' + path.basename(fileName) + '. See Quarto Synced Review in Output.');
      }
    } finally {
      rebuilding = false;
      setRendering(false);
    }
  }

  async function refresh(preloaded) {
    if (closed) return;
    if (busy) {
      queued = true;
      return;
    }
    busy = true;
    try {
      const page = preloaded ?? await loadPage();
      if (closed || queued) return;
      const { html } = page;
      if (!/<\/html>\s*$/i.test(html)) {
        // Another process may still be writing the file; its final write triggers a reload.
        if (incomplete++ < 40) {
          if (incomplete === 1) output.appendLine(stamp() + 'HTML file is still being written; waiting.');
          clearTimeout(reloadTimer);
          reloadTimer = setTimeout(refresh, 500);
          return;
        }
        throw new Error('Quarto did not return a complete HTML page.');
      }
      incomplete = 0;
      if (html === displayedHtml) {
        output.appendLine(stamp() + 'Page unchanged; preview not reloaded.');
        return;
      }
      if (!/<head(?:\s[^>]*)?>/i.test(html)) {
        throw new Error('Quarto did not return an HTML page.');
      }
      if (editingNow) {
        // Do not pull the page out from under an edit in progress.
        pending = page;
        output.appendLine(stamp() + 'Page updated during an edit in the preview; it reloads when you finish editing.');
        panel.webview.postMessage({
          type: 'say', renderId, text: 'The document was updated; the preview reloads when you finish editing'
        });
        return;
      }
      pending = undefined;
      // The page may be from an earlier save: use the saved version of the source that fits it best.
      const choice = chooseSnapshot(html, page.candidates);
      output.appendLine('The page matches saved version ' + (choice.index + 1) + ' of ' +
        page.candidates.length + ' (' + choice.score + ' of ' + choice.total + ' paragraph openings).');
      renderedText = choice.text;
      sourceVersion = undefined; // landmarks have to be mapped again
      renderedHeadings = readHeadings(choice.text);
      lastKey = undefined;
      matched = new Set();
      ignoreEditorUntil = 0;
      ready = false;
      renderId++;
      const notice = page.stale && !watch ? 'The HTML is older than the source; click Rebuild HTML or Watch' : undefined;
      if (notice) output.appendLine(stamp() + path.basename(renderedFile) + ' is older than ' + path.basename(fileName) + '.');
      panel.webview.html = resolveResources(html, resourceBase).replace(/<head(?:\s[^>]*)?>/i, tag =>
        tag +
        '<meta http-equiv="Content-Security-Policy" content="' +
        `default-src 'none'; script-src ${resourceSource}'unsafe-inline' https: data: blob:; ` +
        `style-src ${resourceSource}'unsafe-inline' https: data:; img-src ${resourceSource}https: data: blob:; ` +
        `font-src ${resourceSource}https: data:; media-src ${resourceSource}https: data: blob:; ` +
        'connect-src https:; frame-src https:; worker-src blob:;">' +
        '<script>(' + bridge + ')(' + renderId + ',' +
        JSON.stringify({
          comments: config().get('comments'), edit: config().get('editing'), linked, view, watch: Boolean(watch), notice
        }) +
        ');</script>'
      );
      const firstLoad = displayedHtml === undefined;
      displayedHtml = html;
      output.appendLine(stamp() + 'Preview ' + (firstLoad ? 'loaded' : 'reloaded') + ', showing ' + renderedFile +
        ' (editing ' + (config().get('editing') ? 'on' : 'off') +
        ', comments ' + (config().get('comments') ? 'on' : 'off') + ').');
    } catch (error) {
      if (!closed && !queued) {
        if (error.code === 'ENOENT' && watch) {
          // The file watcher loads the page once quarto preview has written it.
          panel.webview.html = say('Waiting for quarto preview to render ' + path.basename(fileName) + '…');
          return;
        }
        showError(output, error);
        if (!ready) panel.webview.html = say('Could not open the preview. See Quarto Synced Review in Output.');
      }
    } finally {
      busy = false;
      if (queued) {
        queued = false;
        refresh();
      }
    }
  }

  // For a preview with no page yet: load the HTML, rendering it first if it is missing.
  function loadIfEmpty() {
    if (displayedHtml !== undefined || busy || rebuilding) return;
    if (watch || fsSync.existsSync(renderedFile)) return refresh();
    panel.webview.html = say('Rendering ' + path.basename(fileName) + ' to HTML…');
    rebuild();
  }

  return { uri, panel, rebuild, loadIfEmpty, startWatch, stopWatch, stopWatchRender };
}

// For a document with CriticMarkup that does not set up a filter for it itself (none named
// in its YAML): the extension's criticmarkup.lua, with Pandoc's ~~strikeout~~ and ~subscript~
// off, as they would take {~~old~>new~~} apart before the filter sees it. The reader options
// go in as metadata: `--from` on the command line bypasses Quarto's own reader and fails.
function criticArgs(fileName, filter) {
  if (!vscode.workspace.getConfiguration('quartoSyncedReview', vscode.Uri.file(fileName)).get('criticMarkup')) return [];
  const text = fsSync.readFileSync(fileName, 'utf8');
  if (!/\{(?:\+\+|--|~~|==|>>)/.test(text)) return [];
  const yaml = text.match(/^---\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/)?.[1] ?? '';
  if (/critic/i.test(yaml)) return [];
  return [...(/^from:/m.test(yaml) ? [] : ['-M', 'from:markdown-strikeout-subscript']), '-L', filter];
}

// The Quarto to run: this extension's setting, the Quarto extension's, Quarto on PATH, and
// last the copy that Positron ships (VS Code has none).
function quartoCommand(uri) {
  const set = vscode.workspace.getConfiguration('quartoSyncedReview', uri).get('quartoPath').trim() ||
    vscode.workspace.getConfiguration('quarto', uri).get('path', '').trim();
  if (set) return set;
  const exe = process.platform === 'win32' ? 'quarto.exe' : 'quarto';
  const onPath = (process.env.PATH || '').split(path.delimiter).some(dir => dir && fsSync.existsSync(path.join(dir, exe)));
  const bundled = path.join(vscode.env.appRoot, 'quarto', 'bin', exe);
  return !onPath && fsSync.existsSync(bundled) ? bundled : 'quarto';
}

// The R that VS Code settings name, given to Quarto as QUARTO_R: this extension's rPath first,
// then the R extension's. Without one, Quarto finds R itself.
function chooseR(uri, env, output) {
  const platform = { win32: 'windows', darwin: 'mac', linux: 'linux' }[process.platform];
  const r = vscode.workspace.getConfiguration('r', uri);
  const settings = [
    ['quartoSyncedReview.rPath', vscode.workspace.getConfiguration('quartoSyncedReview', uri).get('rPath')],
    ['r.rpath.' + platform, r.get('rpath.' + platform)],
    ['r.rterm.' + platform, r.get('rterm.' + platform)],
    ['r.executablePath', r.get('executablePath')]
  ];
  for (const [source, value] of settings) {
    if (!value?.trim()) continue;
    const rscript = rscriptIn(value, env);
    if (rscript) {
      output.appendLine('Using R from ' + rscript + ' (' + source + ')');
      return rscript;
    }
    output.appendLine('Ignoring ' + source + ': no Rscript at ' + value);
  }
}

// Starts Quarto in the document's folder. Its messages come on stderr.
function spawnQuarto(uri, args, output) {
  const env = { ...process.env };
  const rscript = chooseR(uri, env, output);
  if (rscript) env.QUARTO_R = rscript;
  const quarto = quartoCommand(uri);
  if (quarto !== 'quarto') output.appendLine('Using Quarto from ' + quarto);  // Elsewhere Quarto gets its own process group, so the whole group can be killed.
  const child = spawn(quarto, args, {
    cwd: path.dirname(uri.fsPath), env, windowsHide: true, detached: process.platform !== 'win32'
  });
  child.stdout.resume();
  return child;
}

// Kills Quarto with the R process it started; resolves once it has exited.
function killQuarto(child) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  const exited = new Promise(resolve => child.once('close', resolve));
  if (process.platform === 'win32') spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
  else process.kill(-child.pid, 'SIGTERM');
  return exited;
}

// Runs Quarto, streaming its messages to the output channel.
// onProgress({ label, fraction }) is called as knitr works through the chunks.
// Aborting signal kills Quarto with the R process it started and rejects with error.stopped.
function runQuarto(uri, args, output, onProgress, signal) {
  return new Promise((resolve, reject) => {
    const stopped = () => Object.assign(new Error('Render stopped.'), { stopped: true });
    if (signal?.aborted) return reject(stopped());
    const child = spawnQuarto(uri, args, output);
    signal?.addEventListener('abort', () => killQuarto(child), { once: true });
    let outputFile;
    const feed = createTracker(fsSync.readFileSync(uri.fsPath, 'utf8'));
    const split = lineSplitter(line => {
      const result = line.match(/^Output created: (.+)$/);
      if (result) outputFile = result[1];
      const progress = feed(line);
      if (progress) onProgress?.(progress);
    });
    child.stderr.setEncoding('utf8').on('data', chunk => {
      output.append(chunk);
      split(chunk);
    });
    child.once('error', reject);
    child.once('close', code => {
      if (signal?.aborted) reject(stopped());
      else if (code === 0) resolve(outputFile);
      else reject(new Error('Quarto exited with code ' + code + '.'));
    });
  });
}

const stamp = () => '[' + new Date().toLocaleTimeString() + '] ';

function showError(output, error) {
  output.appendLine(error.message);
  if (error.stopped) return; // the user asked for it
  vscode.window.showErrorMessage('Quarto Synced Review: ' + error.message, 'Show Output')
    .then(action => { if (action) output.show(true); });
}

module.exports = { activate };
