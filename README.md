# Quarto Linked Preview

A VS Code extension for working on a Quarto (`.qmd`) or Markdown (`.md`) document beside its rendered HTML. Scroll either pane to follow along in the other. The panes use headings, paragraphs, figures, and numbered equations to line up. You can also jump to the source, edit text, add CriticMarkup comments, and review tracked changes from the preview.

![A manuscript's Methods section: the Quarto source with a figure and a numbered equation on the left, and the same section rendered in the linked preview on the right](docs/media/linked-preview.webp)

## Installation

1. Install VS Code 1.85 or later and the [Quarto CLI](https://quarto.org/docs/get-started/). Check that `quarto --version` works in your terminal.
2. [Download Quarto Linked Preview 0.0.24](https://github.com/achetverikov/vscode_quarto_sideviewer_extension/raw/refs/heads/main/quarto-linked-preview-0.0.24.vsix).
3. In VS Code, press **F1**, choose **Extensions: Install from VSIX…**, and select the downloaded file.

## Open a preview

Open a saved `.qmd` or `.md` file, press **F1**, and choose one of these commands.

- **Quarto Linked Preview: Open to the Side** shows the document's HTML (`report.html` beside `report.md`) next to its source, rendering it first with `quarto render --to html` if it does not exist yet. If the HTML is older than the source, the preview says so. The preview reloads whenever the HTML changes, whoever writes it (this extension, `quarto render` in a terminal, another editor), and loads its figures and other resources from the HTML folder and its subfolders.
- **Quarto Linked Preview: Watch and Render on Save** does the same and also keeps the HTML up to date: it runs `quarto preview --to html --no-serve` in the background, which renders the document when it starts and again whenever the source is saved. Click **👁 Watch** / **👁 Stop watching** in the preview to turn it on and off, or run **Quarto Linked Preview: Stop Watching**. Watching stops when the preview closes.

## Preview controls

**The toolbar** in the top-right corner of the preview has **✎ Edit**, **Review edits**, **💬 Comment**, the markup view list, **🔗 Unlink**, **👁 Watch** and **↻ Rebuild HTML**. Edit: select the text to change and click it (only that text becomes editable), or click it with nothing selected and then click a paragraph to edit all of it. Comment: select text in the page, then click it. The same two actions appear in a bubble next to any selection. Rebuild shows progress while Quarto renders ("Chunk 12 of 38 · label", then "Running Pandoc…"), in the button, in a notification and in the status bar. A message appears next to the toolbar when an action cannot be done, for example when no text is selected.

**Jump to the source.** Hover a paragraph or heading in the preview and an arrow (←) appears beside it; click it and the source editor selects that paragraph (or the figure chunk) and scrolls to it.

**Scroll sync survives edits.** The page's landmarks are matched to the source by their opening words, not by line number, so adding or deleting lines above a paragraph, or tracking a change at the start of one, does not throw the sync off. The extension also keeps the recently saved versions of the source and, when another process rewrites the HTML, uses the version that fits the page best. A paragraph whose opening words were rewritten and cannot be paired with certainty is left out of the sync until the next rebuild. If the HTML is replaced while you are editing in the preview, the reload waits until you finish.

**🔗 Unlink** in the preview stops the preview and the source from scrolling together, so you can read one while working in the other; the arrow from a paragraph to its source still works. **🔗 Link** turns joint scrolling back on and moves the preview to where the source editor is. The choice is kept when the preview reloads, until the preview is closed.

## Rendering

**Rebuild HTML** is available in the preview, the source editor title bar, and the command palette. It saves the source and runs `quarto render --to html`, and the preview reloads once the HTML is written.

**While watching**, renders show the same progress, and a failed render (for example, an error in an R chunk) leaves the previous page in place and reports the error. Quarto re-renders when the document itself changes, not when a file it reads (such as a sourced R script) changes; click **Rebuild HTML** for that. While watching, Rebuild restarts `quarto preview`, so it never runs a second render beside it, and **■ Stop** stops the render and watching. Do not run another renderer on the same document at the same time.

To stop a render, click **■ Stop** in the preview, the stop icon in the source editor title bar, or **Cancel** on the progress notification. You can also run **Quarto Linked Preview: Stop Rendering**. This stops Quarto and any R process it started. Quarto may leave intermediate files such as `*_files` or `.knit.md` beside the document.

Quarto needs R for documents with R chunks, and VS Code often starts without R on PATH. The extension finds it from, in order, **Quarto Linked Preview › R Path**, the R extension's settings (`r.rpath`, `r.rterm`, `r.executablePath`), PATH, and the usual Windows install folders, and the Output panel says which one it used.

If VS Code cannot find Quarto, set **Quarto Linked Preview › Quarto Path** to the full executable path. Render messages appear in **Output → Quarto Linked Preview**. Quarto executes document code according to the project's execution settings.

## Tracked changes and comments

The extension reads and writes [CriticMarkup](https://fletcher.github.io/MultiMarkdown-6/syntax/critic.html): `{++added++}`, `{--deleted--}`, `{~~old~>new~~}`, `{==highlighted==}{>>comment<<}`, and an initials tag such as `{>>AC<<}` after a change.

**CriticMarkup in the HTML.** Pandoc does not know CriticMarkup: it reads `~~…~~` as strikeout and `~…~` as subscript and takes `{~~old~>new~~}` apart. When a document contains CriticMarkup and its YAML does not name a CriticMarkup filter, **Rebuild HTML** and **Watch** render it with the extension's `criticmarkup.lua` and with that strikeout and subscript syntax off (`-M from:markdown-strikeout-subscript -L criticmarkup.lua`; the Output panel shows the arguments). Additions then show in green, deletions in red strikeout, and comments in brackets. A document that sets up its own filter (`filters: [criticmarkup.lua]`) is rendered as its YAML says. The **CriticMarkup** setting turns this off. HTML rendered elsewhere, for example by `quarto render` in a terminal, does not get the filter. While watching, saving the first CriticMarkup into a document restarts `quarto preview` with the filter.

![The abstract and background of a manuscript: substitutions, an addition, a deletion and a highlighted passage with a comment in CriticMarkup in the source, and the same changes in color in the preview](docs/media/tracked-changes.webp)

**Markup views.** When the page has tracked changes or comments, the toolbar has a view list, as in Word: **All markup** shows the changes and comments; **Final** shows the text with every change accepted; **Original** shows the text before the changes. Final and Original hide comments. The view changes at once, without rendering, and is kept when the preview reloads. Comments can be added in every view; switch to All markup to edit.

| View | The same two paragraphs |
|---|---|
| **All markup** | ![An added citation in green, "initially" struck out in red, and a highlighted passage with a comment](docs/media/view-all.webp) |
| **Final** | ![The paragraphs with the citation added, "initially" removed, and no comment](docs/media/view-final.webp) |
| **Original** | ![The paragraphs without the citation, with "initially", and no comment](docs/media/view-original.webp) |

**Comments from the preview.** Select text in the preview and click **Comment**; type the comment in the box that opens. The extension inserts CriticMarkup in the source, `{==selected text==}{>>AB: comment<<}`, the form the Quarto filter and the CriticMarkup VS Code extension use. The selection is mapped back to the source by lining up the paragraph's rendered text with its source, so formatting and punctuation do not matter, and a selection may include citations, cross-references and inline R output: the highlight then simply covers their source (`[@fig-x]B`, `` `r x` ``). It is wrapped like the plugin does, with the whole selected source text inside the highlight. If it cannot be mapped (it starts or ends inside an existing highlight or tracked change, or comes from code-chunk output such as a figure caption), the comment goes at the end of the paragraph, or after the chunk, as `{>>AB: re “start of selection”: comment<<}`. Nothing is saved automatically: look at the edit, save, then rebuild to see the comment in the preview. Your initials are asked once and kept in the **Initials** setting; **Comments** turns the feature off.

![Text selected in the preview, with the Comment and Edit buttons next to the selection](docs/media/comment-select.webp)

![After a rebuild, the new comment appears as a highlight with the comment text in both the source and the preview](docs/media/comment-rendered.webp)

**Editing in the preview.** To edit just a sentence (or any part of a paragraph), select it and click **✎ Edit** in the bubble next to the selection (or on the toolbar): only the selected text becomes editable. To edit a whole paragraph, click **✎ Edit** on the toolbar (with nothing selected) and then the paragraph. Edit the text in place, then press Enter to apply (Esc cancels). The word-level difference is written to the source as tracked changes, in the CriticMarkup VS Code extension's style: `{~~old~>new~~}{>>AB<<}` for replaced words, `{--old--}{>>AB<<}` for deletions, `{++new++}{>>AB<<}` for additions. The paragraph's rendered text is lined up with its source first, and the edit is checked before it is offered (rejecting every change must give back the original paragraph, accepting them must give the text you typed). It is all or nothing, and it refuses, with the reason, any edit that touches inline R output, a citation or cross-reference, math, a comment, a highlight or text already marked as deleted. Changes inside your own pending `{++addition++}` (or the new half of a `{~~substitution~~}`) are made in place. Italic and bold markers around the text are kept, but formatting you type is not (plain text only). The **Editing** setting turns it off. Nothing is saved automatically: look at the edit, save, then rebuild.

![Editing in the preview: the selected words "seemingly is enough" have been retyped as "appears to be enough" in an outlined field with Apply and Cancel buttons](docs/media/edit-in-preview.webp)

![After Apply, the source shows the change as a CriticMarkup substitution of "seemingly is" by "appears to be", and a notification offers to show it or rebuild](docs/media/edit-added.webp)

You can edit prose around inline and display equations. When the HTML shows CriticMarkup delimiters as literal text, select the surrounding prose to edit.

**Accept or reject tracked edits.** Open **Review edits** in the linked preview toolbar. Use **Previous** and **Next** to review individual changes in the source paragraphs. **Accept** keeps the proposed wording and **Reject** restores the original. You can review several edits before clicking **Rebuild HTML** to save the source and refresh the page.

![The Review edits panel showing edit 5 of 6, with the text before and after and the Previous, Next, Accept and Reject buttons](docs/media/review-edits.webp)

## Run from source

From the repository folder, open the extension in a separate VS Code development window.

```powershell
code --new-window --extensionDevelopmentPath="$PWD"
```

## Draft scope

- One open preview at a time. Sync works best in standalone HTML reports; a paragraph whose opening is computed by inline R code is paired with its rendered paragraph by order, when the paragraphs between two text-matched ones agree in number. Generated outputs such as plots stay attached to their section. A caption written as the paragraph at the end of a figure div (`::: {#fig-x}`) is a landmark of its own, so a long caption and its figure scroll separately; a caption given in a chunk's `fig-cap` option is not. A document without headings still renders.
- The preview expects the HTML at the default place, `<name>.html` beside the source; a document whose HTML goes elsewhere (an `output-file`, or a project's `output-dir`) is not supported.
- The extension queues its own renders in each VS Code window. The preview also works with other VS Code windows and render processes, since it only reads the HTML. To pick up changes to supporting files, render the .qmd again.
- Website and book navigation and HTML widgets that depend on a server are outside the draft's scope.

Inspired by the source-to-HTML anchor synchronization in [quarto-sync.nvim](https://github.com/luyiyun/quarto-sync.nvim).
