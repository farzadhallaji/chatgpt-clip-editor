# ChatGPT Clip Editor

A Chrome / Brave extension that copies ChatGPT answers — LaTeX, SVG diagrams, code, tables and
images included — out of any open `chatgpt.com` tab into an editor page of its own. There you
rewrite them as Markdown + LaTeX and save the result as one self-contained HTML file, or print it
to PDF.

![The editor showing a document with rendered LaTeX and an SVG diagram](examples/editor-light.png)

- **Clip live, from any open ChatGPT tab.** Select text and press **Send to editor**, press **Clip**
  on a whole message, or tick the checkboxes beside the parts you want — or the one box that takes a
  whole reply, or the **☑** tab that takes the whole chat. The editor's **From open tabs** drawer
  pulls messages from every open conversation too.
- **Math stays math.** Formulas arrive as their TeX source and are rendered with bundled KaTeX
  (fonts inlined, nothing fetched).
- **Diagrams follow the theme.** ChatGPT's SVG diagrams arrive as editable ```` ```svg ```` blocks
  with the dark-theme text colour taken out. Their labels are dark in the Light theme and on paper,
  and in the Night theme they take the colour of the text around them, straight on the dark page.
  The small icons ChatGPT puts in a reply, such as the arrows of a flow chart, stay small pictures
  where they stood, in the same colours.
- **Cards keep their layout.** A reply ChatGPT lays out as a card — framed and shaded boxes, grids
  of columns, rows side by side, a box painted a colour of its own — arrives as that card, in the
  Light and Night themes, on paper and in the LaTeX, and stays editable as Markdown fenced divs.
- **Images survive.** Pictures are embedded as `data:` URLs, so a clip outlives ChatGPT's expiring
  image links.
- **Edit with a live preview.** Each block opens its source next to the rendered result. Paste or
  drop a picture into it, or paste one straight onto the page as a block of its own.
- **Resize pictures and diagrams** by dragging their corner.
- **Split a long answer** into smaller blocks with one press: by its headings first, then finer.
- **Undo and redo everything**, many steps back, typing and block changes alike, with **Ctrl+Z** and
  **Ctrl+Y** or keys of your own.
- **Lay out the document:** put blocks, or whole groups, side by side in equal columns, group blocks
  into a framed section that moves and collapses as one, and choose how wide the text runs.
- **Save it your way.** One HTML file that renders offline and can be imported again, a ZIP of
  everything, a Markdown file, LaTeX for pdfLaTeX (with its pictures as files), or **Print / PDF**.
- **Copy a block** as Markdown or as LaTeX from its copy tool, to paste into notes or a paper of
  your own.
- **Light and Night themes**, and a printed page that is always light.
- **Local only.** No server, no account, no tracking: the only site the extension touches is
  `chatgpt.com`, unless you allow images from other sites in **Settings**.

## Example

[`examples/`](examples/) holds one document, written in the editor and saved with it:

| File | What it is |
| --- | --- |
| [`scaled-dot-product-attention.html`](examples/scaled-dot-product-attention.html) | **Export → This document (HTML)**. Download it and open it in any browser (it renders with no network), or **Import** it into the editor to keep editing. |
| [`scaled-dot-product-attention.pdf`](examples/scaled-dot-product-attention.pdf) | The same document printed to PDF. |

| Night theme | Editing a block |
| --- | --- |
| ![The example document in the Night theme](examples/editor-night.png) | ![A block's Markdown and LaTeX source next to its live preview](examples/editing.png) |

A block is plain Markdown with LaTeX. This is the source of the first block of the example:

```markdown
## The formula

Every query $q_i \in \mathbb{R}^{d_k}$ is compared with every key $k_j$. The scores are divided by $\sqrt{d_k}$ so that their spread does not grow with the dimension, and a softmax turns each row into weights:

$$
\operatorname{Attention}(Q, K, V) = \operatorname{softmax}\!\left(\frac{QK^{\top}}{\sqrt{d_k}}\right) V
$$

Written out for one query over $m$ keys:

\[
\alpha_{ij} = \frac{\exp\big(q_i \cdot k_j / \sqrt{d_k}\big)}{\sum_{l=1}^{m} \exp\big(q_i \cdot k_l / \sqrt{d_k}\big)},
\qquad \sum_{j=1}^{m} \alpha_{ij} = 1 .
\]
```

and the diagram is an SVG document in a fence, shown as a picture with its code folded away below
it:

````markdown
```svg
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 210" font-size="15">
  <rect x="20" y="24" width="56" height="34" rx="6" fill="#fff4e6" stroke="#e8590c"/>
  <text x="48" y="46" text-anchor="middle" font-style="italic">Q</text>
  …
</svg>
```
````

## Install

Needs Node.js 22 or newer to build, and Chrome 120 or newer (or Brave built on Chromium 120 or newer) to run.

```sh
npm ci
npm run build
```

Then open `chrome://extensions` (in Brave: `brave://extensions`), turn on **Developer mode**, press
**Load unpacked** and pick the `dist/` directory the build wrote.

After rebuilding, press the reload button on the extension's card and reload the editor tab. A
`chatgpt.com` tab that was already open when you installed or updated the extension gets the
content script injected by the service worker; if a tab still does not answer, the editor's **From
open tabs** drawer offers a **Reload tab** button for it.

## Usage

### In a ChatGPT tab

- **Select** text inside one or more responses. A **Send to editor** button appears at the end of
  the selection; it sends one block per message the selection touches, holding only the selected
  part. A table is the one exception: every row the selection touches comes along whole, together
  with the header row.
- **Hover** a message and press **Clip** at its top-right to send the whole message.
- **Tick** the checkboxes to the left of the parts you want — a paragraph, a heading, a list item, a
  table, a code block, a picture, or a whole diagram with its title and caption — in one or more
  messages. A bar at the bottom counts them; **Send to editor** sends one block per message holding
  only the ticked parts (a list keeps its numbering), and **Clear** unticks them. The checkboxes are
  on from the start and can be turned off in the editor's **Settings**; open ChatGPT tabs follow the
  change at once.
- Every reply gets the same boxes, one per block, in normal and Pro sessions alike and whichever
  layout ChatGPT drew the reply in. A reply written in one-sentence paragraphs therefore gets a box
  per sentence.
- **Select all** of one reply with the box one column further left, the one with a green ring: it
  ticks every part of that reply, shows a dash when only some of them are ticked, and a click on it
  when all are unticks them all. It stays in view while you scroll through a long reply, and pointing
  at it outlines the whole reply. Untick a few parts afterwards to leave them out.
- **Select the whole chat** with **☑**, the tab under ✂ at the right edge of the tab: it ticks every
  part of every message of the conversation — your prompts as well as the replies. ChatGPT keeps only
  the messages near the screen in the page, so ☑ first asks ChatGPT for the chat's list of messages,
  then scrolls the tab through the whole chat until it has met every message on that list (older
  history loads on the way), then puts you back where you were reading; keep the tab in front and its
  window uncovered while it does, as the browser draws nothing in a hidden tab, and Brave nothing in a
  covered window. When ChatGPT is slow to draw a stretch of
  the chat, as on a busy computer, ☑ waits for it, and goes through the chat again, waiting longer,
  for any message it missed; a message it still could not reach is left out and the toast says how
  many were. When the list cannot be read, ☑ ticks what the scroll reached and says it could not
  check the chat. Untick what you want to leave out, or press **Clear**; **Send to editor** sends one
  block per message, in the order of the conversation, and scrolls through the chat again for ticked
  messages that are no longer near the screen. ☑ is there whenever the part checkboxes are.
- A tick stays with its part when you scroll it far away and back, when a reply that is still being
  written grows, and when a long code block shows other lines of its code. A ticked part that now
  says something else loses its tick. A ticked message that is no longer in the conversation (a
  regenerated reply, say) is left out, and so is a ticked part that **Send to editor** finds changed;
  the toast says how many were. A ticked message ChatGPT still has but the scroll could not reach, or
  one that could not be read, is counted apart.
  Ticks belong to the chat's address: when it changes — another chat, or a new chat getting its
  address after its first reply — they are dropped.
- Blocks arrive in the order of the conversation, even when one selection spans several messages.
- A small toast reports what happened: how many clips were sent, and anything that needs a look —
  messages that could not be read, images that could not be fetched (their links are kept), images
  from other sites that need the permission in **Settings**, and code blocks longer than their box
  (see [Known limits](#known-limits)).
- **✂** at the right edge of the tab hides every clipping tool there — the boxes, **☑**, **Clip**,
  **Send to editor** — so you can read a reply without them, and shows them again. It acts on that tab
  alone and is not remembered. To have tabs start without the tools, turn off **Clipping tools in
  ChatGPT tabs** in the editor's **Settings**; ✂ then shows them in a tab for as long as you need
  them.
- The extension's toolbar button opens the editor tab, or brings it to the front. Only one editor
  tab writes; a second one says so and takes over by itself if the first is closed.

### In the editor

- The first clip opens the editor tab in the background. Clips are appended to the active document
  and flash when they arrive.
- **From open tabs** lists every open `chatgpt.com` tab with its messages: **Add** takes one message,
  **Add all responses** takes every assistant message of that conversation.
- The sidebar switches documents, **New** adds one, **×** deletes one (never the last one, and with a
  confirmation). The button at its top left collapses it to a narrow strip and expands it again; it
  stays as you left it. The title field names the active document in the sidebar and the files
  saved from it; the title is never written above the blocks, and without one the name is “Untitled
  document”. **+ Text block** adds a block of your own.
- A block's hover tools are **▾** (collapse), **Edit**, the copy tool (two overlapping squares),
  **↑**, **↓**, **+** (insert a text block below), **Beside**, **Group**, **Split** and **Delete**
  (the last two with an **Undo** toast, until the next change). Double-clicking a block edits it too.
- **Undo** and **Redo** are the two arrows left of the theme control, and **Ctrl+Z** and **Ctrl+Y** (or
  **Ctrl+Shift+Z**; Cmd on a Mac). They step through every change in the order you made them: typing,
  pictures, clips that arrived, moving, grouping, splitting and deleting blocks, renaming, adding and
  deleting documents, and imports. Pointing at an arrow says what it would undo or redo. Typing goes
  back a line at a time, or to the last pause of a second. The change is scrolled into view, also when
  it was in another document. A new change ends what can be redone. The last 200 steps are kept, fewer
  when they hold very large pictures, until the editor tab is closed or reloaded. Settings and
  collapsing are not steps.
- The copy tool opens **Copy as Markdown** (the block's source, as you would edit it) and **Copy as
  LaTeX** (the block as LaTeX for pdfLaTeX, without a preamble; see
  [LaTeX](#latex)). A block with pictures copies the `\includegraphics` lines that name them; the
  picture files themselves come with **Export → This document (LaTeX)**, under the same names.
- While a block is being edited, **Ctrl+Enter** (Cmd on a Mac), **Esc** or **Done** finishes. Typing is
  saved after a short pause, also while the block stays open.
- **Pictures:** while a block is being edited, paste a picture into its source (**Ctrl/Cmd+V**),
  drop an image file on it, or pick files with **Image…**; each goes in at the cursor as a
  `data:` picture of its own paragraph. A picture pasted on the page while nothing is being edited
  becomes a new block at the end. PNG, JPEG, GIF, WebP, AVIF, BMP, ICO and SVG are accepted, up to
  8 MiB each, the same limit a clipped picture has.
- **Picture size:** hover a picture or SVG drawing and drag the handle on its bottom right corner;
  it shows the width as you drag, as a share of the column (for a picture that is a part of a card's
  row by itself, linked or not, such as an icon beside text, a share of the row). While the handle has
  focus, **←** / **→** change the width the block's source gives it 5% at a time; double-clicking it
  gives the picture its natural size back. The width is written into the block's source, so it is
  saved, printed and exported with it (see
  [Writing math and SVG](#writing-math-and-svg)). A drawing written as a bare `<svg …>` becomes an
  ```` ```svg ```` fence the first time it is resized.
- **▾** collapses a long block to its first few lines, fading out, so you can scroll past it; **▸**
  opens it again. Collapsing only changes how this editor tab shows the block: printing and every
  export still include the whole block, and reloading the editor opens every block again.
- **Beside** puts a block next to the block or the group before it, in a row of equal columns; more
  blocks can join the row the same way, and **Below** puts one back on a line of its own. In a row,
  **←** / **→** move a block along it and **↑** / **↓** move the whole row. Rows are saved, printed
  and exported side by side.
- **Group** joins a block and the one below it into a group: a framed section whose header has its
  own **▾** (collapse the group to its first block's first lines), **↑** / **↓** (move the whole
  group past its neighbour), **Beside** / **Below** and **Ungroup**. **Beside** in the header puts the
  whole group next to the block or group before it, as one column of a row, so two groups can stand
  side by side; there **←** / **→** move the group along the row and **↑** / **↓** move the whole
  row. **Group** on a group's last block takes in the block below it, which merges two groups. Inside
  a group, **↑** / **↓** reorder its blocks and rows, **Beside** makes rows of its own blocks, and
  **+** adds a block to it; a block outside moves past a whole group in one step. Groups do not go
  inside groups, so a row that holds a group beside something is not grouped further. Where **Group**
  is greyed out, pointing at it says why. **Ungroup** on a group beside something puts its blocks on
  lines of their own, keeping its inner rows. Groups are saved and exported; paper and an exported
  file show the blocks without the frame.
- **Split** cuts a block into smaller ones. Each is a block of its own: **Group** on one joins it and
  the next. The first press cuts at the highest headings that divide the block, or, without any, at
  every paragraph, list, table, formula, code block and picture. A heading stays with the part after it,
  unless those two are the whole block, and a block that is one list is cut into its items, which
  keep their numbers. Press **Split** again on a piece to cut that one finer. Nothing is cut in the
  middle of a formula, a table or a code block. The pieces of a block that was in a group stay in
  that group. A block in a row has to go on a line of its own first.
- A caption under each block says where it came from and links to the conversation. It is printed
  too, unless you turn it off; exported files leave it out.
- **Settings** has four switches: **Clipping tools in ChatGPT tabs** (whether a tab starts with
  them; see ✂ above), **Checkboxes for each part of a reply**, **Show where each block came from**
  (the caption, on screen and on paper), and **Allow images from other sites**, which asks the
  browser for permission to download the pictures a reply shows from hosts other than
  `chatgpt.com`. Once allowed, later clips embed them.
- **Document width** in **Settings** sets how wide the text runs on screen: **Narrow**, **Normal**,
  **Wide**, **Extra wide** or **Full window**. Wider text takes fewer lines. Exported files open at
  the width you chose; printing always uses the width of the page.
- **Keyboard shortcuts** in **Settings** lists the keys of **Undo**, **Redo** and **Finish editing**,
  up to two for each. Press a box, then the new keys: Ctrl or Alt with another key, or a function
  key. **Backspace** leaves the box empty, **Esc** keeps it as it was, and keys another command has
  are refused. Keys the browser keeps for itself, such as **Ctrl+T**, never reach the page. **Use the
  original keys** puts all of them back.
- The **theme** control offers **System theme** (follow the operating system), **Light theme** and
  **Night theme**, and remembers your choice.

### Writing math and SVG

| You write | You get |
| --- | --- |
| `$x$` or `\(x\)` | inline math |
| `$$x$$` or `\[x\]` | display math (`\[…\]` works on its own lines and inside a paragraph, the way ChatGPT writes it) |
| a ```` ```svg ```` fence, or any fence or raw block holding an `<svg …>` document | the drawing as a picture, with its source in a collapsed **SVG source** (in a card's row, the picture alone) |
| `![alt](picture){width=40%}`, or ```` ```svg {width=40%} ```` | the picture or drawing at 40% of the column's width, or of the row's when it is a part of a card's row by itself (1% to 100%; the corner handle writes this for you) |
| `::: {.box .border}` … `:::` (a Pandoc fenced div; nest them, an outer fence may be longer) | a part of a card: `.card`, `.grid` with `columns=N` (1 to 12), `.box`, or `.row` (its parts side by side), dressed with `.border`, `.surface` (shaded), `.center`, or `fill="#rrggbb"` and `.dark` (light ink on a dark paint); a card also takes `width=NN%`, which its corner handle writes; any other div is just its contents |
| anything else | Markdown: headings, lists, tables, code fences, links, images |

An SVG's scripts never run and its styles never leak into the page. An SVG that paints in
`currentColor`, as every ChatGPT diagram does for its labels, follows the theme: in the Night theme
that colour is the Night text colour. An SVG whose colours are all fixed keeps them, and in the Night
theme it gets a light sheet under it so dark strokes stay visible. A literal square bracket in a
captured message stays a bracket: the capture escapes its `]` (as `\]`), so prose such as `a[i]` or
`see [1]` stays text instead of becoming a link or a formula.

### Export, import and print

| Export | What you get |
| --- | --- |
| This document (HTML) | One file for the active document, named after its title. |
| This document (Markdown) | `<title>.md`: every block's source, pictures as `data:` pictures. |
| This document (LaTeX) | `<title>.tex` for pdfLaTeX; with pictures, `<title>.zip` holding the `.tex` and `pictures/picture-N.png` (or `.jpg`) beside it, ready to compile or upload to Overleaf. |
| Everything (HTML) | `chatgpt-clips-<YYYY-MM-DD>.html` with every document, and a table of contents when there is more than one. |
| Everything (ZIP) | `chatgpt-clips-<YYYY-MM-DD>.zip`: `workspace.json`, `documents/NN-<title>.md`, `workspace.html`. |

- An exported HTML file inlines its stylesheets and the KaTeX fonts, so it renders and prints with no
  network access. It runs no script: the workspace travels in an inert
  `<script type="application/json" id="chatgpt-clip-editor-data">` element, which is what makes it
  importable again. It follows the operating system's light or dark setting, and is always light on
  paper. In a multi-document file a line divides the documents, and each starts on a new printed
  page.
- **Import** accepts `.html` / `.htm` (it reads that embedded JSON) and `.zip` (it reads
  `workspace.json`); the type is decided by the content, not the file name. Import never
  overwrites: the incoming documents are appended after yours, and an id already in use gets a
  fresh one, so importing the same file twice gives two copies.
- **Print / PDF** prints the active document alone, with its title as the tab title and every piece
  of editor chrome hidden; choose **Save as PDF** in the print dialog.

### LaTeX

The LaTeX export and **Copy as LaTeX** write what pdfLaTeX compiles as it is: an `article` on A4,
11 pt, 25 mm margins, with its preamble of standard TeX Live packages.

- Formulas are written as typed, so their TeX is yours to keep; `\N`, `\R` and `\Z`, which KaTeX
  knows and LaTeX does not, are defined in the preamble. A display that is already an `align`,
  `gather`, `multline`, `flalign`, `alignat` or `equation` environment is written as it is.
- Headings keep their ranks as unnumbered `\section*`, `\subsection*` and so on; lists, quotes, code
  (`alltt`), tables (`tabularx` + `booktabs`), links (`\href`), bold, italic and strikethrough
  carry over. Blocks side by side become a row of top-aligned minipages; a whole group beside
  something is one of them, holding its own rows. A card's framed, shaded and painted boxes, and a
  card with a width, become `tcolorbox` boxes that break across pages, so a long card goes on over
  the page; a grid becomes rows of equal minipages, a row one line of them. Only a box on the page
  itself breaks: one inside another box, or in a column of a grid or row, is kept on one page, and a
  part taller than a page is cut off at its foot. A list item that starts with a box, centred text
  or columns, also inside a plain card or another div around them, has its marker level with their
  first line, and the page does not break between the
  two, except for an item just after a heading, which a box short of room can leave behind with its
  marker at the foot of the page. A block with a card copied as LaTeX needs
  `tcolorbox` with its `skins` and `breakable` libraries in your preamble.
- A picture becomes `\includegraphics` at the width it has in the editor: its `{width=NN%}`, or its
  natural size, at most the text width (in a card, the width of its column; a row's own picture takes
  its share of the row, at most its part of it). PNG and JPEG pictures keep their bytes; an SVG drawing is
  drawn into a PNG three times finer than its size on screen, any other picture into a PNG of its
  own size. A picture on the web, not embedded, becomes a link.
- Characters pdfLaTeX has a form for are kept or written as the command that draws them (`α` in a
  formula becomes `\alpha`, `✔` becomes `\ding{52}`). One it has no form
  for, such as an emoji, is written as its code, like `[U+1F600]`, and a message lists them.

## Privacy and permissions

Everything stays in your browser, in `chrome.storage.local`. The extension has no server of its
own and sends your clips nowhere.

To check that it reached every message of a chat (☑, and **Send to editor** for ticked messages out of the page), the
content script asks `chatgpt.com` for the list of messages of the chat open in that tab, as
ChatGPT's own page does: `/api/auth/session` for the tab's signed-in session, then
`/backend-api/conversation/<id>` with the access token from it. The token is used for that one
request and kept nowhere; nothing of it, or of the list, leaves the tab.

| Permission | Why |
| --- | --- |
| `https://chatgpt.com/*` | the content script that clips, and the only site the extension reads |
| `storage`, `unlimitedStorage` | the workspace lives in local storage, and inline images outgrow the 10 MB default quota |
| `scripting` | injecting the content script into ChatGPT tabs that were open before install or update |
| `https://*/*` (optional) | only when you press **Allow images from other sites** in **Settings**, to embed pictures a reply shows from other hosts |

## Development

```sh
npm run typecheck   # tsc --noEmit over src/ and test/, then over e2e/ and the tool configs
npm test            # vitest: the unit and page tests under test/
npm run build       # writes dist/
npm run e2e         # builds dist/, then drives it in Playwright's Chromium against fake chatgpt.com pages
```

`npm run e2e` needs Playwright's Chromium (`npx playwright install chromium`). It covers capture
from two ChatGPT DOM shapes, the open-tabs drawer, editing and reload, collapsing a long block
(measured on screen and in print), a group (its frame, moving, collapsing, print without the frame),
two groups side by side (their frames apart, on screen and on paper),
splitting a response into its sections, parts and list items and undoing it, undo and redo of typing
and block changes with keys changed in Settings, the collapsed sidebar,
the caption switch on screen, on paper and across a reload, pictures pasted into a block, picked from
a file and pasted on the page, resizing a drawing with its corner handle (drag, arrow keys,
double-click), blocks side by side (on screen, in a collapsed group and on paper), the document width
(line length, print, reload), every export, the exported file opened from `file://` with no
network, import, print, copying a block as Markdown and as LaTeX (read back from the clipboard), the
Markdown and LaTeX exports (the ZIP's picture files checked byte for byte and by pixel size), clip order, a second editor tab, the Night theme (editor, paper, exported
file under a dark and a light OS), ChatGPT diagrams (label ink measured in the drawn picture against
what it sits on, in Light, in Night and in print, also for an older clip that still has the colour
baked in), the part checkboxes, the ✂ handle and the setting that starts tabs without the tools,
a classic reply beside one in ChatGPT's newer block layout (a
box per block in both, the select-all box of a reply, **☑** ticking the whole chat with a turn far
off the screen and sending all four messages in order, and display formulas of both arriving as
display math), a long chat that keeps only the turns in view in the page and puts them in 400 ms
after a scroll, and 2.5 s after it while **☑** walks it (**☑** reading ChatGPT's list of the chat, with its
access token checked, ticking every part of all ten turns and putting the reader back, ticks kept on
a turn drawn anew, **Send to editor** reading the ticked turns out of the page and sending all twenty
messages in order, and the drawer listing what the page holds without scrolling the chat), and a reply laid out as a card (its boxes side by side, its arrows small pictures, its
painted box painted and its link in the paint's ink, a row's text wrapping beside its icons, a box
outside the card spaced from the paragraph after it, in Light, in Night and on a page printed without
backgrounds, a row's icon resized with its corner handle as a share of the row, a very wide picture in
a row kept inside it alone and in a line of text, a linked picture and a drawing at their share of a
row with the drawing's source kept out of it, the arrow keys stepping a squeezed picture from the
share its source gives it, and the whole card resized with its corner handle,
the exported file drawing it at the same width).
Screenshots, PDFs, downloads and the browser profile go to the directory named in
`CDE_E2E_ARTIFACTS` (the script sets `$PWD/e2e-artifacts`); the suite fails if it is unset.

`dist/` and `e2e-artifacts/` are generated and can be deleted at any time.

<details>
<summary>Project layout</summary>

```
.gitignore                     keeps node_modules/, dist/ and e2e-artifacts/ out of git
build.mjs                      bundles the four entry points into dist/, copies static/, inlines the KaTeX fonts
package.json                   dependencies and the build / typecheck / test / e2e scripts
package-lock.json              the exact dependency versions `npm ci` installs
tsconfig.json                  strict TypeScript settings for src/ and test/
tsconfig.e2e.json              the same settings with Node types, for e2e/, playwright.config.ts and vitest.config.ts
playwright.config.ts           the end-to-end suite: which files, one worker, no retries
vitest.config.ts               one setting: let the unit tests read the two stylesheets as text
examples/                      the example document: exported HTML, its PDF, and the screenshots above
src/model.ts                   Workspace / Doc / Block / Clip types and the parsers that validate them
src/protocol.ts                storage keys (workspace, clip:<id>, settings), the settings reader, the chatgpt.com match
                               pattern, the optional image permission, and the message types the three contexts exchange
src/errorText.ts               the one place that turns an unknown throw into text for the user
src/diagramSvg.ts              ChatGPT's diagram SVG: read out of a data: URL, its baked theme colour taken out,
                               and a drawing's currentColor painted in the night text colour
src/background.ts              service worker: stores clips, opens and focuses the editor tab, injects into open tabs,
                               fetches other-site images once their permission is granted
src/capture/domToMarkdown.ts   ChatGPT's rendered DOM (whole message or a selection) -> Markdown
src/capture/content.ts         the in-page overlay: selection button, hover button, part checkboxes and their bar,
                               the ☑ tab that ticks the whole chat, the ✂ handle that hides them, toasts,
                               image inlining, conversation listing
src/capture/threadWalk.ts      scrolls a ChatGPT thread that keeps only the turns near the screen through every
                               message, again for messages of ChatGPT's list it missed, and back to where the
                               reader was
src/capture/chatData.ts        ChatGPT's own list of the messages of the open chat, and their order
src/render/markdown.ts         Markdown + math + SVG + cards (fenced divs) -> sanitized HTML (markdown-it, KaTeX,
                               DOMPurify), and picture widths
src/render/split.ts            one block's Markdown cut into smaller pieces at its headings, parts or list items
src/render/document.ts         one whole document as HTML, the shape print and export share
src/render/latex.ts            a document or one block as LaTeX for pdfLaTeX, from the same parse as the HTML
src/transfer/exportHtml.ts     the standalone HTML file, its table of contents and the embedded workspace JSON
src/transfer/exportMarkdown.ts a document as one Markdown file
src/transfer/exportZip.ts      the ZIP archives: workspace.json, one .md per document and workspace.html; and a .tex
                               file with its pictures
src/transfer/importFile.ts     reads a workspace back out of an exported file and merges it without overwriting
src/editor/main.ts             editor entry point: single-tab lock, workspace loading, every value the page runs on
src/editor/app.ts              the shell: document list, toolbar, and the redraw each store change needs
src/editor/workspaceStore.ts   the only writer of the workspace: every change, its persistence, the clip inbox
src/editor/history.ts          the steps undo and redo go through, how many are kept, and where a step changed things
src/editor/docView.ts          the active document: blocks, rows, groups, hover tools, source-and-preview editing
src/editor/pictureHandle.ts    the corner handle that resizes a picture of a block
src/editor/pastedImages.ts     pictures pasted, dropped or picked into the editor, as Markdown data: pictures
src/editor/latexOutput.ts      the picture files a LaTeX output includes, and their natural widths
src/editor/tabsDrawer.ts       the "From open tabs" drawer
src/editor/transferActions.ts  the export menu (HTML, Markdown, LaTeX, ZIP), the import picker and the Print / PDF button
src/editor/popupMenu.ts        a toolbar button that opens a panel (Export, Settings); one open at a time
src/editor/settingsPanel.ts    the Settings panel: the chat-tab tools and part checkboxes, captions, document width,
                               the image permission
src/editor/shortcuts.ts        the keyboard shortcuts: read, stored, named, and run when their keys are pressed
src/editor/shortcutSettings.ts the rows of the Settings panel that change them
src/editor/sidebar.ts          the button that collapses the documents sidebar, and the stored state
src/editor/storage.ts          the editor's only door to chrome.storage.local
src/editor/toast.ts            transient messages, including the one-click Undo of the latest change
src/editor/theme.ts            the System / Light / Night choice: read, validated, stored, put on <html>
src/editor/themeBoot.ts        the page's first script: the stored theme on <html> before the body is parsed
src/editor/download.ts         handing a built file to the browser's download flow
static/manifest.json           MV3 manifest: one content script, storage + unlimitedStorage + scripting, chatgpt.com only,
                               every https host as an optional permission granted from Settings
static/editor.html             the editor page: the theme boot script first, then the styles, then editor.js
static/editor.css              the editor's own chrome (and what print hides), light and night palettes
static/document.css            the look of a rendered document: screen and print, editor and export alike,
                               light and night palettes, and the one place `color-scheme` is set
test/domToMarkdown.test.ts     capture: every DOM shape, selections, escaping
test/fixtures/chatgpt-*.html   synthetic ChatGPT markup (2025, 2026, 2026-10 and the 2026-12 block layout) for those tests
test/render.test.ts            rendering: math delimiters, SVG handling, picture sizes, sanitizing, cards, document HTML
test/split.test.ts             splitting: where it cuts and never cuts, list numbers, shared link definitions
test/latex.test.ts             LaTeX: escaping, characters, math, code, tables, pictures, cards, rows, the whole document
test/transfer.test.ts          export/import: HTML and ZIP round trips, the Markdown file, the LaTeX ZIP, file names,
                               merging, error messages
test/content.test.ts           the content script's own logic: overlay lifecycle, image inlining, toasts, ticks
                               that outlast a message leaving the page, and the messages it has to skip
test/threadWalk.test.ts        scrolling a thread that keeps only the turns near the screen: order, turns put in late,
                               history loading, steps back, putting the reader back, giving up when nothing is drawn,
                               no end comes or it loses its place, and walking again until ChatGPT's list is met
test/chatData.test.ts          reading ChatGPT's list of a chat: the chat's address, which messages the page draws,
                               the branch on screen, the token's one request, and putting walks back in order
test/background.test.ts        the service worker: storing clips, opening and focusing one editor tab
test/editor.test.ts            the store: documents, blocks, groups, rows, splitting, saving, the clip inbox
test/history.test.ts           undo and redo of every kind of change in random order, the history's limits, stored shortcuts
test/editorPage.test.ts        the shipped editor.html driven end to end against fake chrome APIs
test/roundtrip.test.ts         page -> Markdown -> HTML -> exported file -> workspace, in one chain
test/manifest.test.ts          the shipped manifest against the pattern and page name the code uses
test/theme.test.ts             the theme module, and the stylesheets that have to agree with it
e2e/clipEditor.e2e.ts          the eleven end-to-end stories, driven in a real browser
e2e/chatPages.ts               the six fake chatgpt.com pages (legacy, 2026-10, a dark-theme diagram reply, a
                               classic reply beside a block-layout one, a reply laid out as a card, and a long
                               chat that keeps only the turns in view in the page) the suite serves, and the
                               pictures they load
e2e/extensionRun.ts            starts dist/ in Playwright's Chromium and answers every request from memory
e2e/paths.ts                   every path the suite writes to, from CDE_E2E_ARTIFACTS
```

</details>

## Known limits

- Capture reads ChatGPT's rendered page. It is tested against synthetic pages rebuilt from observed
  ChatGPT markup, not against the live site; if ChatGPT changes its page structure again, capture
  may need a new shape.
- A message part this version cannot convert — an image-only turn, a tool-activity unit, a shape
  ChatGPT has changed — is left out rather than failing the whole clip, and the toast and the
  drawer say how many were left out.
- A card keeps what its parts say about layout and paint, not ChatGPT's exact spacing: gaps and
  corners are the editor's own, a grid item spanning several columns takes one, and a box tinted
  with a see-through or theme colour other than ChatGPT's shaded surface, or with a colour written
  other than in hex or `rgb()` (a name such as `green`, `oklch()`, `color-mix()`), arrives unshaded.
- ChatGPT's code viewer keeps only the lines around the part you can see, so a very long code block
  can be clipped incomplete. Nothing is invented to fill the gap, and the toast says which clips to
  check; ChatGPT's own **Copy** button gives the full code to paste into the block.
- Images from hosts other than `chatgpt.com` are embedded only after you allow them in **Settings**;
  until then they keep their link. One image is fetched for at most 15 seconds and up to 8 MiB. The
  browser's permission prompt itself is not driven by `npm run e2e`; the granted path is covered by
  the unit tests only.
- A diagram ChatGPT serves as a separate `.svg` file, rather than inside the page, is embedded as it
  is: its baked-in theme colour is not removed, so its labels can be pale.
- The LaTeX targets pdfLaTeX only, and was checked with TeX Live 2022. A formula is written as typed,
  so a KaTeX command LaTeX has no definition for (beyond `\N`, `\R` and `\Z`) stops the compile
  until you define it. SVG drawings arrive as PNG pictures, not as vectors. Raw HTML in a block
  becomes its plain text.
- On a window too narrow to leave a gutter beside the replies, a reply's select-all box has no room
  and is not drawn; the part boxes and the **Clip** button still work there.
- Reaching the whole of a long chat means scrolling the tab through it, which takes a few seconds (a
  minute or more on a long chat heavy with formulas, which ChatGPT draws slowly) and needs the tab
  drawn: in a tab hidden behind others, ☑ stops within about a second and says to bring the tab to
  the front. A window covered by another window still says it is visible, so there ☑ waits up to 15
  seconds, not counting time ChatGPT keeps the page busy, for the window to be uncovered, and goes on
  if it is. A text selection, and **Clip** on a message, take only what ChatGPT has in the page.
- The chat's list of messages comes from ChatGPT's own data, read as ChatGPT's page reads it in a
  personal account. A page without a saved chat's address (a new chat before its first reply, a
  temporary chat) has no list, and a chat in a team workspace may need the workspace's account,
  which this version does not send; there ☑ ticks what the scroll reached and the toast says it could
  not check the chat.

## Disclaimer

This is an independent project, not affiliated with or endorsed by OpenAI. ChatGPT is a trademark of
OpenAI.
