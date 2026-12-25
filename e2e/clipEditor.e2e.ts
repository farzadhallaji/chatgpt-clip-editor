/**
 * The extension driven end to end in a real browser, against the fake chatgpt.com pages of
 * ./chatPages.ts, served by ./extensionRun.ts.
 *
 * Eleven stories, each in its own browser profile so that one failure cannot make the next story lie:
 *   1. capture — a selection through a display formula, then a whole message of each ChatGPT DOM
 *      shape (legacy and 2026-10);
 *   2. the "From open tabs" drawer, editing a block and reloading the editor;
 *   3. export (document HTML, everything HTML, everything ZIP), the exported file opened offline
 *      from file://, importing both files back, and print; then copying a block as Markdown and as
 *      LaTeX, and the document exported as Markdown and as LaTeX in a ZIP with its picture files;
 *   4. the order of the blocks a selection across two messages produces;
 *   5. a second editor tab;
 *   6. the Night theme — in the editor across a reload (the choice in force at the first painted
 *      frame), on paper, in an exported file read under a dark and under a light OS, and in the
 *      pieces the dark palette has to carry alone: a floating menu, a failure toast, the prompt of
 *      an empty field, a picture on a transparent canvas and the caption on an arrival highlight;
 *   7. a ChatGPT diagram widget on a dark-theme chat page — readable labels, its caption apart, no
 *      citation favicon — and a picture from another site, which asks for the Settings permission;
 *   8. part checkboxes — ticking parts of two messages, sending them, and switching the feature off
 *      and on from the editor's Settings while the chat tab is open;
 *   9. a classic reply and a reply in the 2026-12 block layout — a box per block in both, each
 *      reply's select-all box clear of them, ticking a reply whole, the mixed state, the ☑ tab
 *      ticking the whole chat with a turn far off the screen (and saying it could not check the chat
 *      against ChatGPT's list, which a page with no saved chat's address has none of), and display
 *      formulas of both arriving as display math;
 *  10. a long chat that, like chatgpt.com, keeps only the turns in view in the page and puts them in
 *      some time after a scroll, seconds after it while the machine is busy — ☑ ticking every
 *      message of ChatGPT's list of the chat and putting the reader back, ticks kept on a turn drawn
 *      anew, Send to editor reading the ticked turns out of the page, and the drawer listing what
 *      the page holds without scrolling the chat;
 *  11. a reply ChatGPT laid out as a card — its boxes side by side in their grid, its arrows small
 *      pictures, its painted box painted (its link in the box's ink), a row's text wrapping beside its
 *      icons, a box outside the card spaced as a paragraph, in Light, in Night and on paper, a row's
 *      icon resized with its corner handle as a share of the row, pictures in rows (very wide, alone
 *      and in text, kept inside; linked and drawn at their share, the drawing's source kept out; a
 *      squeezed one stepped by the arrow keys from its stored share), and the whole card resized
 *      with the corner handle, the exported file drawing it at the same width.
 *
 * Every TeX string, code body and SVG source asserted here is the text the fake pages hold, so the
 * assertions are about what the product carried through rather than about what it happened to
 * produce. Screenshots and PDFs go to the run directory (see ./paths.ts).
 */

import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import JSZip from 'jszip';
import {
  CARD_ALONE_TEXT,
  CARD_FIRST_BOXES,
  CARD_INTRO_ID,
  CARD_INTRO_TEXT,
  CARD_LINK_TEXT,
  CARD_OUTRO_TEXT,
  CARD_PAGE,
  CARD_PAINT_HEX,
  CARD_PAINT_RGB,
  CARD_RESULT_TEXT,
  CARD_ROW_TEXT,
  LAYOUT_BLOCKS_DISPLAY_TEX,
  LAYOUT_BLOCKS_FIRST_TEXT,
  LAYOUT_BLOCKS_LAST_TEXT,
  LAYOUT_BLOCKS_MESSAGE_ID,
  LAYOUT_CLASSIC_DISPLAY_TEX,
  LAYOUT_CLASSIC_MESSAGE_ID,
  LAYOUT_PAGE,
  LEGACY_ASSISTANT_MESSAGE_ID,
  LEGACY_DISPLAY_TEX,
  LEGACY_INLINE_TEX,
  LEGACY_PAGE,
  LEGACY_PARAGRAPH_ID,
  LEGACY_PYTHON_CODE,
  LEGACY_SELECTION_WORD,
  LEGACY_SVG_SOURCE,
  LONG_BUSY_MOUNT_MS,
  LONG_CHAT_DATA_URL,
  LONG_PAGE,
  LONG_TURNS,
  OTHER_SITE_IMAGE_ALT,
  OTHER_SITE_IMAGE_URL,
  UNIT_DISPLAY_TEX,
  UNIT_INLINE_TEX,
  UNIT_PAGE,
  UNIT_PYTHON_CODE,
  WIDGET_CAPTION,
  WIDGET_FIRST_LABEL_BOX,
  WIDGET_INTRO_ID,
  WIDGET_PAGE,
  WIDGET_SVG,
  WIDGET_TITLE,
  WIDGET_VIEWBOX,
  longMessageId,
} from './chatPages';
import type { ExtensionRun } from './extensionRun';
import { editorPages, launchExtension, openChatPage } from './extensionRun';
import { ARTIFACT_ROOT, DOWNLOAD_DIR } from './paths';

/** The title the export stories give their document: the name of its files, and nowhere in its text. */
const DOC_TITLE = 'Autumn notebook';
const EDITED_BLOCK_TEX = 'a^2 + b^2 = c^2';
const EDITED_BLOCK_MARKDOWN = `Edited in the browser.\n\n$$${EDITED_BLOCK_TEX}$$`;
/** A block far taller than the screen: forty one-line paragraphs. */
const LONG_BLOCK_MARKDOWN = Array.from(
  { length: 40 },
  (_, at) => `Paragraph ${String(at + 1)} of a long answer.`,
).join('\n\n');

/**
 * `\|x\|_2` as the capture step writes it inside a GFM table cell: a raw `|` would end the cell, so
 * `\|` becomes `\Vert ` (same math, no pipe). Asserted as the product's documented table rule.
 */
const LEGACY_TABLE_TEX_IN_CELL = '\\Vert x\\Vert _2';
/** A response of an intro and two sections, one holding a fence with a `#` line: split in step f2b. */
const SPLIT_RESPONSE_MARKDOWN = [
  'An intro.',
  '## First section',
  '```sh\n# not a heading\n\nrun\n```',
  '$$\nE = mc^2\n$$',
  '## Second section',
  'Its text.',
  '1. one\n2. two',
].join('\n\n');
const THIRD_BLOCK_TEXT = 'A third block, outside the group.';
/** A 1×1 PNG: the picture pasted, picked and pasted again in step f4. */
const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const PNG_DATA_URL = `data:image/png;base64,${PNG_BASE64}`;
/** A 3×2 GIF: a picture LaTeX cannot include as it is, drawn into a PNG of its own size in step i. */
const GIF_DATA_URL = 'data:image/gif;base64,R0lGODdhAwACAIEAACh4yAAAAAAAAAAAACwAAAAAAwACAAAIBgABCBwYEAA7';

const TEX_ANNOTATION = 'annotation[encoding="application/x-tex"]';
const OVERLAY_BUTTON = '#chatgpt-clip-editor-overlay .cde-button';
const TOOLS_HANDLE = '#chatgpt-clip-editor-overlay button.cde-tools-handle';
const CHAT_TOAST = '#chatgpt-clip-editor-overlay .cde-toast';
const EDITOR_TOAST = '#ed-toasts .ed-toast';
/** A 300×150 drawing in currentColor, so it comes as one copy per theme: resized in step f5. */
const RESIZE_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="150" viewBox="0 0 300 150"><rect x="2" y="2" width="296" height="146" fill="none" stroke="currentColor" stroke-width="4"/></svg>';
/** A paragraph long enough to wrap over several lines at every document width: step f7. */
const LONG_PARAGRAPH = Array.from({ length: 14 }, (_, at) => `Sentence ${String(at + 1)} of a long paragraph that wraps.`).join(' ');
const BLOCKS = '#ed-doc-area .cd-block';
/**
 * The picture of a Markdown image — the shape a clipped image arrives in — as opposed to the
 * `.cd-svg` figure an `svg` block renders. The editor page and an exported file hold the same shape.
 */
const DRAWN_PICTURE = '.cd-content > p > img';
const SENT_ONE_CLIP = 'Sent 1 clip to the editor';
/** The chat tab's part checkboxes and their action bar, inside the overlay's open shadow root. */
const PART_BOX = '#chatgpt-clip-editor-overlay input.cde-part-box';
const RESPONSE_BOX = '#chatgpt-clip-editor-overlay input.cde-response-box';
const ACTION_BAR = '#chatgpt-clip-editor-overlay .cde-action-bar';
const CHAT_SELECT = '#chatgpt-clip-editor-overlay button.cde-chat-select';
const PART_ACTION = '#chatgpt-clip-editor-overlay button.cde-action';
/**
 * A label pixel with at least this WCAG contrast against what the diagram is drawn on is ink a
 * reader can see.
 */
const INK_CONTRAST = 3;
/**
 * "x = 1" covers far more pixels than this in its box; a label in the colour of what it sits on —
 * ChatGPT's baked near-white on a light page, black on a dark one — covers none.
 */
const LABEL_INK_PIXELS = 30;
/** The two copies of a picture drawn in currentColor: one for Light and paper, one for Night. */
const LIGHT_INK_COPY = 'img.cd-light-ink';
const NIGHT_INK_COPY = 'img.cd-night-ink';

/** Toasts live for six seconds; waiting them out keeps one step's toast out of the next. */
const TOAST_EXPIRY_TIMEOUT_MS = 12_000;

type StoredOrigin =
  | { kind: 'manual' }
  | { kind: 'chatgpt'; role: 'assistant' | 'user'; messageId: string; conversationUrl: string };
type StoredBlock = { markdown: string; origin: StoredOrigin; groupId: string | null; beside: boolean };
type StoredDoc = { id: string; title: string; blocks: StoredBlock[] };
type StoredWorkspace = { docs: StoredDoc[]; activeDocId: string };

let run: ExtensionRun;

/** Where this run saves the exported files, so later steps can open and re-import them. */
const exported = {
  docHtml: `${DOWNLOAD_DIR}/document.html`,
  allHtml: `${DOWNLOAD_DIR}/everything.html`,
  allZip: `${DOWNLOAD_DIR}/everything.zip`,
  severalHtml: `${DOWNLOAD_DIR}/everything-with-several-documents.html`,
  nightHtml: `${DOWNLOAD_DIR}/exported-while-on-night.html`,
  cardHtml: `${DOWNLOAD_DIR}/card-resized.html`,
  markdown: `${DOWNLOAD_DIR}/document.md`,
  latexZip: `${DOWNLOAD_DIR}/document-latex.zip`,
};
/** Where step i unpacks the LaTeX export, ready for pdflatex. */
const LATEX_DIR = `${ARTIFACT_ROOT}/latex`;

/**
 * How bright a colour has to be to count as light, and how dark to count as dark, on the 0 (black)
 * to 1 (white) scale of `brightnessOf`. The palettes are nowhere near this gap.
 */
const LIGHT_ABOVE = 0.8;
const DARK_BELOW = 0.3;

/** What WCAG 2.2 AA asks of text this size (under 18.7px, or under 14px bold): 4.5 to 1. */
const READABLE_CONTRAST = 4.5;

/**
 * How far a layer floating above the chrome has to stand out from it by fill alone, on the same
 * brightness scale. Light separates those layers with a shadow; a shadow is invisible on a dark
 * page, so in Night the fill is the whole of the separation and has to carry it.
 */
const RAISED_STEP = 0.03;

/** A picture a user wrote into a block: dark strokes on a transparent canvas, as a data URL. */
const DRAWN_PICTURE_MARKDOWN =
  '![diagram](data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSIyNDAiIGhlaWdodD0iNjAiPjxyZWN0IHg9IjIiIHk9IjIiIHdpZHRoPSIyMzYiIGhlaWdodD0iNTYiIGZpbGw9Im5vbmUiIHN0cm9rZT0iIzAwMCIvPjx0ZXh0IHg9IjE2IiB5PSIzOCIgZm9udC1zaXplPSIyMCI+dHJhbnNwYXJlbnQ8L3RleHQ+PC9zdmc+)';

test.beforeEach(async ({}, testInfo) => {
  run = await launchExtension({ profileName: profileNameFor(testInfo.title) });
});

test.afterEach(async () => {
  // Nothing may reach the real network: the fake conversations are fulfilled from memory and every
  // other http(s) request is aborted, so this list staying empty is part of each story's result.
  const reachedOut = [...run.blockedRequests];
  await run.context.close();
  expect(reachedOut).toEqual([]);
});

test('capture: selection and whole-message clips from both ChatGPT DOM shapes', async () => {
  const legacyChat = await openChatPage(run, LEGACY_PAGE);
  const unitChat = await openChatPage(run, UNIT_PAGE);

  // The step hands back the editor tab the extension opened; the next steps clip into it.
  const editorPage = await test.step(
    'a) a selection through a display formula clips exactly the selected part',
    async (): Promise<Page> => {
      const sendButton = legacyChat.locator(OVERLAY_BUTTON, { hasText: 'Send to editor' });
      await expect(sendButton).toBeHidden();
      await selectFromWordThroughDisplayMath(legacyChat);

      // The content script listens for selectionchange, which the browser fires for the change above.
      await expect(sendButton).toBeVisible();
      await legacyChat.screenshot({ path: `${ARTIFACT_ROOT}/a1-selection-button.png`, fullPage: true });

      const editorOpened = run.context.waitForEvent('page');
      await sendButton.click();
      await expect(legacyChat.locator(CHAT_TOAST, { hasText: SENT_ONE_CLIP })).toBeVisible();
      await legacyChat.screenshot({ path: `${ARTIFACT_ROOT}/a2-chat-toast.png`, fullPage: true });

      const opened = await editorOpened;
      await opened.waitForLoadState('domcontentloaded');
      expect(opened.url()).toBe(run.editorUrl);
      expect(editorPages(run)).toHaveLength(1);
      await opened.bringToFront();

      await expect(opened.locator(BLOCKS)).toHaveCount(1);
      await expect(opened.locator(EDITOR_TOAST, { hasText: 'Added 1 clip from ChatGPT' })).toBeVisible();

      const block = opened.locator(BLOCKS).first();
      expect(await block.locator(TEX_ANNOTATION).allTextContents()).toEqual([
        LEGACY_INLINE_TEX,
        LEGACY_DISPLAY_TEX,
      ]);

      const text = await block.locator('.cd-content').innerText();
      expect(text).toContain(LEGACY_SELECTION_WORD);
      expect(text).not.toContain('Every auction announces');
      expect(text).not.toContain('Ranking the sealed bids');

      await expect(block.locator('.ed-origin')).toContainText('assistant');
      await expect(block.locator('.ed-origin-link')).toHaveAttribute('href', LEGACY_PAGE.url);
      // The conversation's own name, without the " - ChatGPT" the page title carries: the capture
      // step strips one such suffix (DOM_RESEARCH.md, "Other").
      expect(LEGACY_PAGE.title).toBe('Reserve price study - ChatGPT');
      await expect(block.locator('.ed-origin-link')).toHaveText('Reserve price study');

      // The editor itself renders math from the KaTeX bundled in the extension, with no network.
      await opened.evaluate(() => document.fonts.ready);
      expect(await opened.evaluate(() => document.fonts.check('16px "KaTeX_Main"'))).toBe(true);
      await opened.screenshot({ path: `${ARTIFACT_ROOT}/a3-editor-first-block.png`, fullPage: true });
      return opened;
    },
  );

  await test.step('b) hovering a legacy message clips all of it, SVG drawn and code kept', async () => {
    await clearSelection(legacyChat);
    await waitForToastsToExpire(legacyChat, CHAT_TOAST);
    await waitForToastsToExpire(editorPage, EDITOR_TOAST);

    await legacyChat.locator(`[data-message-id="${LEGACY_ASSISTANT_MESSAGE_ID}"] h2`).hover();
    const clipButton = legacyChat.locator(OVERLAY_BUTTON, { hasText: 'Clip' });
    await expect(clipButton).toBeVisible();
    await legacyChat.screenshot({ path: `${ARTIFACT_ROOT}/b1-hover-clip-button.png`, fullPage: true });
    await clipButton.click();
    await expect(legacyChat.locator(CHAT_TOAST, { hasText: SENT_ONE_CLIP })).toBeVisible();

    await expect(editorPage.locator(BLOCKS)).toHaveCount(2);
    const block = editorPage.locator(BLOCKS).nth(1);

    const drawn = await svgImageFacts(block.locator('.cd-svg img'));
    expect(drawn.isSvgDataUrl).toBe(true);
    expect(drawn.complete).toBe(true);
    expect(drawn.naturalWidth).toBeGreaterThan(0);
    expect(drawn.naturalHeight).toBeGreaterThan(0);
    await expect(block.locator('.cd-svg-source code')).toHaveText(LEGACY_SVG_SOURCE);

    const python = block.locator('pre code.language-python');
    await expect(python).toHaveCount(1);
    expect((await python.innerText()).trimEnd()).toBe(LEGACY_PYTHON_CODE);

    expect(await block.locator(TEX_ANNOTATION).allTextContents()).toEqual([
      LEGACY_INLINE_TEX,
      LEGACY_DISPLAY_TEX,
      LEGACY_TABLE_TEX_IN_CELL,
    ]);
    await expect(block.locator('table tbody tr')).toHaveCount(2);
    await expect(block.locator('.cd-content')).toContainText('Every auction announces');
    await block.scrollIntoViewIfNeeded();
    await editorPage.screenshot({
      path: `${ARTIFACT_ROOT}/b2-editor-whole-message.png`,
      fullPage: true,
    });
  });

  await test.step('c) hovering an assistant unit of the 2026-10 shape clips its math and code', async () => {
    await waitForToastsToExpire(unitChat, CHAT_TOAST);
    await waitForToastsToExpire(editorPage, EDITOR_TOAST);

    await unitChat.locator('[data-markdown-text-style] p').first().hover();
    const clipButton = unitChat.locator(OVERLAY_BUTTON, { hasText: 'Clip' });
    await expect(clipButton).toBeVisible();
    await unitChat.screenshot({ path: `${ARTIFACT_ROOT}/c1-unit-hover-clip.png`, fullPage: true });
    await clipButton.click();
    await expect(unitChat.locator(CHAT_TOAST, { hasText: SENT_ONE_CLIP })).toBeVisible();

    await expect(editorPage.locator(BLOCKS)).toHaveCount(3);
    const block = editorPage.locator(BLOCKS).nth(2);
    expect(await block.locator(TEX_ANNOTATION).allTextContents()).toEqual([
      UNIT_INLINE_TEX,
      UNIT_DISPLAY_TEX,
    ]);
    const python = block.locator('pre code.language-python');
    await expect(python).toHaveCount(1);
    expect((await python.innerText()).trimEnd()).toBe(UNIT_PYTHON_CODE);
    await expect(block.locator('.cd-content')).not.toContainText('Thought for 6s');
    await expect(block.locator('.ed-origin-link')).toHaveAttribute('href', UNIT_PAGE.url);
    await block.scrollIntoViewIfNeeded();
    await editorPage.screenshot({
      path: `${ARTIFACT_ROOT}/c2-editor-unit-block.png`,
      fullPage: true,
    });
  });
});

test('workspace: the open-tabs drawer, editing a block, and persistence across a reload', async () => {
  const legacyChat = await openChatPage(run, LEGACY_PAGE);
  await openChatPage(run, UNIT_PAGE);
  const editor = await openEditor(run);

  await test.step('d) the drawer lists both conversations and adds a message', async () => {
    await editor.locator('#ed-open-tabs').click();
    const drawer = editor.locator('#ed-drawer');
    await expect(drawer).toBeVisible();

    const sections = drawer.locator('.ed-tab');
    await expect(sections).toHaveCount(2);
    await expect(drawer).toContainText(LEGACY_PAGE.title);
    await expect(drawer).toContainText(UNIT_PAGE.title);
    await editor.screenshot({ path: `${ARTIFACT_ROOT}/d1-tabs-drawer.png`, fullPage: true });

    // A row is one line of prose: the assistant reply of the 2026-10 conversation starts with inline
    // math, and its TeX source has no business in a preview.
    const unitAnswer = sections
      .filter({ hasText: UNIT_PAGE.title })
      .locator('li.ed-msg')
      .filter({ hasText: 'The stored energy' });
    await expect(unitAnswer.locator('.ed-msg-preview')).toHaveText(
      'The stored energy … grows with the square of the angular speed: … Energy of one flywheel, in code: def energy(…',
    );

    const legacySection = sections.filter({ hasText: LEGACY_PAGE.title });
    const userRow = legacySection.locator('li.ed-msg').filter({ hasText: 'Explain the reserve price' });
    await expect(userRow.locator('.ed-msg-role')).toHaveText('user');
    await userRow.getByRole('button', { name: 'Add', exact: true }).click();

    await expect(editor.locator(EDITOR_TOAST, { hasText: 'Added 1 block' })).toBeVisible();
    await expect(editor.locator(BLOCKS)).toHaveCount(1);
    const added = editor.locator(BLOCKS).first();
    await expect(added.locator('.cd-content')).toContainText(
      'Explain the reserve price, draw the bid badge, and show the ranking code.',
    );
    await expect(added.locator('.ed-origin')).toContainText('user');
    await editor.locator('#ed-drawer-close').click();
    await expect(drawer).toBeHidden();
  });

  await test.step('e) editing a block keeps what was typed after a reload', async () => {
    const block = editor.locator(BLOCKS).first();
    await block.getByRole('button', { name: 'Edit the Markdown and LaTeX source' }).click();
    const source = block.locator('textarea.ed-source');
    await expect(source).toBeVisible();
    await source.fill(EDITED_BLOCK_MARKDOWN);
    await expect(block.locator(`.ed-preview ${TEX_ANNOTATION}`)).toHaveText(EDITED_BLOCK_TEX);
    await editor.screenshot({ path: `${ARTIFACT_ROOT}/e1-editing-block.png`, fullPage: true });
    await block.getByRole('button', { name: 'Finish editing (Ctrl+Enter or Esc)' }).click();
    await expect(source).toHaveCount(0);

    await editor.reload({ waitUntil: 'domcontentloaded' });
    await expect(editor.locator('#ed-app')).toBeVisible();
    await expect(editor.locator(BLOCKS)).toHaveCount(1);
    const reloaded = editor.locator(BLOCKS).first();
    await expect(reloaded.locator('.cd-content')).toContainText('Edited in the browser.');
    await expect(reloaded.locator(TEX_ANNOTATION)).toHaveText(EDITED_BLOCK_TEX);
    await editor.screenshot({ path: `${ARTIFACT_ROOT}/e2-after-reload.png`, fullPage: true });
  });

  await test.step('f) a long block collapses to its first lines, prints whole, and opens again', async () => {
    await editor.locator('#ed-add-text').click();
    await expect(editor.locator(BLOCKS)).toHaveCount(2);
    const long = editor.locator(BLOCKS).nth(1);
    await long.locator('textarea.ed-source').fill(LONG_BLOCK_MARKDOWN);
    await long.getByRole('button', { name: 'Finish editing (Ctrl+Enter or Esc)' }).click();
    const content = long.locator('.cd-content');
    await expect(content).toContainText('Paragraph 40 of a long answer.');
    const whole = await boxHeight(content);
    const lineHeight = await content.evaluate((node: Element) => parseFloat(getComputedStyle(node).lineHeight));
    expect(whole).toBeGreaterThan(20 * lineHeight);

    await long.getByRole('button', { name: 'Collapse this block' }).click();
    await expect(long).toHaveClass(/ed-collapsed/);
    await expect(long.getByRole('button', { name: 'Expand this block' })).toHaveText('▸');
    // About three lines on screen, fading out; everything else is still in the block, clipped.
    expect(await boxHeight(content)).toBeLessThanOrEqual(3 * lineHeight + 2);
    expect(await content.evaluate((node: Element) => getComputedStyle(node).maskImage)).toContain('linear-gradient');
    expect(await content.evaluate((node: Element) => node.scrollHeight)).toBeGreaterThan(whole - 1);
    await editor.screenshot({ path: `${ARTIFACT_ROOT}/f1-collapsed-block.png`, fullPage: true });

    // Paper gets the whole block: nothing clipped, no fade.
    await editor.emulateMedia({ media: 'print' });
    expect(await content.evaluate((node: Element) => node.scrollHeight - node.clientHeight)).toBe(0);
    expect(await content.evaluate((node: Element) => getComputedStyle(node).maskImage)).toBe('none');
    await editor.emulateMedia({ media: 'screen' });

    await long.getByRole('button', { name: 'Expand this block' }).click();
    await expect(long).not.toHaveClass(/ed-collapsed/);
    expect(await boxHeight(content)).toBe(whole);
  });

  await test.step('f2) two blocks group into a framed section that moves whole, collapses and prints bare', async () => {
    await editor.locator('#ed-add-text').click();
    const third = editor.locator(BLOCKS).nth(2);
    await third.locator('textarea.ed-source').fill(THIRD_BLOCK_TEXT);
    await third.getByRole('button', { name: 'Finish editing (Ctrl+Enter or Esc)' }).click();
    const texts = (): Promise<string[]> =>
      editor.locator(`${BLOCKS} .cd-content`).evaluateAll((nodes) => nodes.map((node) => String(node.textContent).trim().slice(0, 22)));
    const before = await texts();

    await editor.locator(BLOCKS).first().getByRole('button', { name: 'Group with the block below' }).click();
    const group = editor.locator('#ed-doc-area .ed-group');
    await expect(group).toHaveCount(1);
    await expect(group.locator('.ed-group-label')).toHaveText('Group · 2 blocks');
    await expect(group.locator('.cd-block')).toHaveCount(2);
    expect(await group.evaluate((node: Element) => getComputedStyle(node).borderTopWidth)).toBe('1px');
    await editor.screenshot({ path: `${ARTIFACT_ROOT}/f2-group.png`, fullPage: true });

    await group.getByRole('button', { name: 'Move this group down' }).click();
    expect(await texts()).toEqual([before[2], before[0], before[1]]);
    await group.getByRole('button', { name: 'Move this group up' }).click();
    expect(await texts()).toEqual(before);

    await group.getByRole('button', { name: 'Collapse this group' }).click();
    await expect(group.locator('.cd-block').nth(1)).toBeHidden();
    await editor.screenshot({ path: `${ARTIFACT_ROOT}/f2-group-collapsed.png`, fullPage: true });

    // Paper gets the blocks as if there were no group: no frame, no header, nothing held back.
    await editor.emulateMedia({ media: 'print' });
    expect(await group.evaluate((node: Element) => getComputedStyle(node).borderTopWidth)).toBe('0px');
    await expect(group.locator('.ed-group-head')).toBeHidden();
    await expect(group.locator('.cd-block').nth(1)).toBeVisible();
    await editor.emulateMedia({ media: 'screen' });

    await group.getByRole('button', { name: 'Take these blocks out of the group' }).click();
    await expect(group).toHaveCount(0);
    expect(await texts()).toEqual(before);
    expect((await storedWorkspace(editor)).docs[0]?.blocks.map((block) => block.groupId)).toEqual([null, null, null]);
  });

  await test.step('f2b) a long response splits beside Group into its sections, which can be grouped, and Undo puts it back', async () => {
    const before = (await storedWorkspace(editor)).docs[0]?.blocks;
    if (before === undefined) throw new Error('the workspace holds no document');
    await editor.locator('#ed-add-text').click();
    const last = editor.locator(BLOCKS).last();
    await last.locator('textarea.ed-source').fill(SPLIT_RESPONSE_MARKDOWN);
    await last.getByRole('button', { name: 'Finish editing (Ctrl+Enter or Esc)' }).click();
    await last.hover();
    const split = last.getByRole('button', { name: 'Split this block into smaller blocks' });
    const groupBox = await last.locator('.ed-tool', { hasText: /^Group$/ }).boundingBox();
    const splitBox = await split.boundingBox();
    if (groupBox === null || splitBox === null) throw new Error('the Group or Split tool is not on screen');
    expect(splitBox.y).toBe(groupBox.y);
    expect(splitBox.x - (groupBox.x + groupBox.width)).toBeLessThan(6);
    await editor.screenshot({ path: `${ARTIFACT_ROOT}/f2b-split-tool.png`, fullPage: true });

    await split.click();
    const group = editor.locator('#ed-doc-area .ed-group');
    const pieces = editor.locator(`${BLOCKS}:nth-of-type(n + ${String(before.length + 1)})`);
    await expect(pieces).toHaveCount(3);
    // The fence and the formula of the first section are whole, its # comment line no heading.
    await expect(pieces.nth(1).locator('pre')).toContainText('# not a heading');
    await expect(pieces.nth(1).locator('.katex-display')).toHaveCount(1);
    await editor.screenshot({ path: `${ARTIFACT_ROOT}/f2b-split.png`, fullPage: true });

    // The second section: its heading with its text, and the list; then the list item by item.
    const second = pieces.nth(2);
    await second.hover();
    await second.getByRole('button', { name: 'Split this block into smaller blocks' }).click();
    await expect(pieces).toHaveCount(4);
    const list = pieces.nth(3);
    await list.hover();
    await list.getByRole('button', { name: 'Split this block into smaller blocks' }).click();
    await expect(pieces).toHaveCount(5);
    expect(await pieces.locator('ol').evaluateAll((nodes) => nodes.map((node) => (node as HTMLOListElement).start))).toEqual([1, 2]);

    // Only the latest change is on offer in a toast; the keys go on from there.
    const undo = editor.locator(EDITOR_TOAST, { hasText: 'Split into' }).getByRole('button', { name: 'Undo' });
    await expect(undo).toHaveCount(1);
    await undo.click();
    await expect(pieces).toHaveCount(4);
    await expect(undo).toHaveCount(0);

    // Any pieces make a group, right after the split: here the two in the middle.
    await expect(group).toHaveCount(0);
    await pieces.nth(1).hover();
    await pieces.nth(1).getByRole('button', { name: 'Group with the block below' }).click();
    await expect(group.locator('.ed-group-label')).toHaveText('Group · 2 blocks');
    await editor.screenshot({ path: `${ARTIFACT_ROOT}/f2b-split-grouped.png`, fullPage: true });
    await editor.keyboard.press('Control+z');
    await expect(group).toHaveCount(0);

    await editor.keyboard.press('Control+z');
    await editor.keyboard.press('Control+z');
    await expect(pieces).toHaveCount(1);
    await expect(editor.locator(BLOCKS).last().locator('h2')).toHaveCount(2);
    await editor.locator(BLOCKS).last().getByRole('button', { name: 'Delete this block' }).click();
    expect((await storedWorkspace(editor)).docs[0]?.blocks).toEqual(before);
  });

  await test.step('f2c) undo and redo step through typing and changes of blocks, with keys that Settings changes', async () => {
    const undoButton = editor.locator('#ed-undo');
    const redoButton = editor.locator('#ed-redo');
    const before = (await storedWorkspace(editor)).docs[0]?.blocks;
    if (before === undefined) throw new Error('the workspace holds no document');
    const sources = async (): Promise<(string | undefined)[] | undefined> =>
      (await storedWorkspace(editor)).docs[0]?.blocks.map((block) => block.markdown);

    const last = editor.locator(BLOCKS).last();
    const lastSource = String(before.at(-1)?.markdown);
    await last.getByRole('button', { name: 'Edit the Markdown and LaTeX source' }).click();
    const area = editor.locator('textarea.ed-source');
    await area.press('Control+End');
    await editor.keyboard.type(' typed');
    await editor.keyboard.press('Enter');
    await editor.keyboard.type('more');
    await expect(undoButton).toHaveAttribute('title', 'Undo typing (Ctrl+Z)');
    await editor.screenshot({ path: `${ARTIFACT_ROOT}/f2c-undo-buttons.png` });

    await editor.keyboard.press('Control+z');
    await expect(area).toHaveValue(`${lastSource} typed`);
    await editor.keyboard.press('Control+z');
    await expect(area).toHaveValue(lastSource);
    await editor.keyboard.press('Control+y');
    await editor.keyboard.press('Control+Shift+Z');
    await expect(area).toHaveValue(`${lastSource} typed\nmore`);
    // The button leaves the caret in the source, so typing goes on where it was.
    await undoButton.click();
    await expect(area).toBeFocused();
    await editor.keyboard.type('!');
    await expect(area).toHaveValue(`${lastSource} typed!`);
    await expect(redoButton).toBeDisabled();

    // In a source taller than the window, undo scrolls to the text it changed.
    await editor.locator(BLOCKS).nth(1).getByRole('button', { name: 'Edit the Markdown and LaTeX source' }).click();
    await area.press('Control+End');
    await editor.keyboard.type(' at the end');
    const docArea = editor.locator('#ed-doc-area');
    const scrolledTo = (): Promise<number> => docArea.evaluate((node: Element) => node.scrollTop);
    const atTheEnd = await scrolledTo();
    expect(atTheEnd).toBeGreaterThan(500);
    await docArea.evaluate((node: Element) => {
      node.scrollTop = 0;
    });
    await editor.keyboard.press('Control+z');
    expect(await scrolledTo()).toBeGreaterThan(500);
    // With the focus on the button, the key that pressed it types nothing into the source.
    await redoButton.focus();
    await editor.keyboard.press('Enter');
    await expect(area).toHaveValue(/ at the end$/);
    await editor.keyboard.press('Control+z');
    await area.focus();
    await editor.keyboard.press('Escape');

    // Undoing what was done before the source was opened redraws the document around it.
    await editor.locator(BLOCKS).first().getByRole('button', { name: 'Group with the block below' }).click();
    await last.getByRole('button', { name: 'Edit the Markdown and LaTeX source' }).click();
    await editor.keyboard.press('Control+z');
    await expect(editor.locator('#ed-doc-area .ed-group')).toHaveCount(0);
    await expect(area).toBeFocused();

    // So does undoing the end of a group that was collapsed, which comes back around the source.
    await editor.keyboard.press('Escape');
    const firstBlock = editor.locator(BLOCKS).first();
    await firstBlock.getByRole('button', { name: 'Group with the block below' }).click();
    await editor.locator('.ed-group').getByRole('button', { name: 'Collapse this group' }).click();
    await editor.locator('.ed-group').getByRole('button', { name: 'Take these blocks out of the group' }).click();
    await editor.locator(BLOCKS).nth(1).getByRole('button', { name: 'Edit the Markdown and LaTeX source' }).click();
    await editor.keyboard.press('Control+z');
    await expect(editor.locator('#ed-doc-area .ed-group')).toHaveCount(1);
    await expect(area).toBeFocused();
    await editor.keyboard.press('Control+z');
    await editor.keyboard.press('Escape');
    await expect(editor.locator('#ed-doc-area .ed-group')).toHaveCount(0);
    await last.getByRole('button', { name: 'Edit the Markdown and LaTeX source' }).click();

    // Other keys for undo: the old ones are the browser's again, whose own undo of the field is the editor's too.
    await editor.locator('#ed-settings').click();
    await editor.locator('#ed-shortcut-rows .ed-key').first().click();
    await editor.keyboard.press('Alt+u');
    await expect(editor.locator('#ed-shortcut-rows .ed-key').first()).toHaveText('Alt+U');
    // The longest names take a second line in their box rather than being cut off.
    const longKeys = editor.locator('#ed-shortcut-rows .ed-key').last();
    await longKeys.click();
    await editor.keyboard.press('Control+Alt+Shift+ArrowRight');
    await expect(longKeys).toHaveText('Ctrl+Alt+Shift+ArrowRight');
    expect(await longKeys.evaluate((node: Element) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(0);
    await editor.screenshot({ path: `${ARTIFACT_ROOT}/f2c-shortcut-settings.png` });
    await editor.keyboard.press('Escape');
    await area.focus();
    await editor.keyboard.type('?');
    await expect(area).toHaveValue(`${lastSource} typed!?`);
    await editor.keyboard.press('Control+z');
    await expect(area).toHaveValue(`${lastSource} typed!`);
    await editor.keyboard.press('Alt+u');
    await expect(area).toHaveValue(`${lastSource} typed`);
    await editor.keyboard.press('Alt+u');
    await expect(area).toHaveValue(lastSource);
    await editor.keyboard.press('Escape');

    // A block that comes back out of sight is scrolled into view.
    await editor.locator(BLOCKS).last().getByRole('button', { name: 'Delete this block' }).click();
    await editor.locator('#ed-doc-area').evaluate((node: Element) => {
      node.scrollTop = 0;
    });
    await editor.keyboard.press('Alt+u');
    await expect(editor.locator(BLOCKS).last()).toBeInViewport();
    await expect.poll(sources).toEqual(before.map((block) => block.markdown));

    // The keys are kept over a reload; the history starts anew.
    await editor.reload({ waitUntil: 'domcontentloaded' });
    await expect(editor.locator('#ed-app')).toBeVisible();
    await expect(undoButton).toBeDisabled();
    await expect(undoButton).toHaveAttribute('title', 'Nothing to undo (Alt+U)');
    await editor.locator('#ed-settings').click();
    await editor.locator('#ed-shortcut-reset').click();
    await editor.keyboard.press('Escape');
    await expect(undoButton).toHaveAttribute('title', 'Nothing to undo (Ctrl+Z)');
    expect((await storedWorkspace(editor)).docs[0]?.blocks).toEqual(before);
  });

  await test.step('f2d) the sidebar collapses to its button, leaves the room to the document, and stays so', async () => {
    const sidebar = editor.locator('#ed-sidebar');
    const toggle = editor.locator('#ed-sidebar-toggle');
    const docArea = editor.locator('#ed-doc-area');
    const boxOf = async (what: Locator): Promise<{ x: number; y: number; width: number }> => {
      const box = await what.boundingBox();
      if (box === null) throw new Error('the element is not on the page');
      return box;
    };
    const open = { sidebar: await boxOf(sidebar), toggle: await boxOf(toggle), docArea: await boxOf(docArea) };

    await toggle.click();
    await expect(editor.locator('#ed-new-doc')).toBeHidden();
    await expect(editor.locator('#ed-doc-list')).toBeHidden();
    const collapsed = await boxOf(sidebar);
    expect(collapsed.width).toBeLessThan(60);
    // The button stays under the pointer, so a second press undoes the first.
    expect(await boxOf(toggle)).toEqual(open.toggle);
    expect((await boxOf(docArea)).width).toBeCloseTo(open.docArea.width + open.sidebar.width - collapsed.width, 0);
    await editor.screenshot({ path: `${ARTIFACT_ROOT}/f2d-sidebar-collapsed.png` });

    await editor.reload({ waitUntil: 'domcontentloaded' });
    await expect(editor.locator('#ed-app')).toBeVisible();
    expect((await boxOf(sidebar)).width).toBe(collapsed.width);
    await toggle.click();
    await expect(editor.locator('#ed-doc-list')).toBeVisible();
    expect((await boxOf(sidebar)).width).toBe(open.sidebar.width);
  });

  await test.step('f3) the caption switch hides where blocks came from, on screen and on paper', async () => {
    const caption = editor.locator(BLOCKS).first().locator('.ed-origin');
    await expect(caption).toBeVisible();
    await editor.emulateMedia({ media: 'print' });
    await expect(caption).toBeVisible();
    await editor.emulateMedia({ media: 'screen' });

    await editor.locator('#ed-settings').click();
    const setting = editor.locator('#ed-setting-origin-captions');
    await expect(setting).toBeChecked();
    await setting.uncheck();
    await expect(caption).toBeHidden();
    await editor.emulateMedia({ media: 'print' });
    await expect(caption).toBeHidden();
    await editor.emulateMedia({ media: 'screen' });

    await editor.reload({ waitUntil: 'domcontentloaded' });
    await expect(editor.locator('#ed-app')).toBeVisible();
    await expect(editor.locator(BLOCKS).first().locator('.ed-origin')).toBeHidden();
    await editor.locator('#ed-settings').click();
    await editor.locator('#ed-setting-origin-captions').check();
    await expect(editor.locator(BLOCKS).first().locator('.ed-origin')).toBeVisible();
    await editor.keyboard.press('Escape');
  });

  await test.step('f4) a picture pasted into a block, picked from a file, or pasted on the page is drawn and kept', async () => {
    await editor.locator('#ed-add-text').click();
    const block = editor.locator(BLOCKS).nth(3);
    const source = block.locator('textarea.ed-source');
    await expect(source).toBeFocused();
    // A real paste event with a picture on its clipboard, as the browser builds it for Ctrl+V.
    await source.evaluate((area: Element, base64: string) => {
      const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
      const clipboard = new DataTransfer();
      clipboard.items.add(new File([bytes], 'pasted.png', { type: 'image/png' }));
      area.dispatchEvent(new ClipboardEvent('paste', { clipboardData: clipboard, bubbles: true, cancelable: true }));
    }, PNG_BASE64);
    await expect(source).toHaveValue(`![pasted](${PNG_DATA_URL})`);
    const previewPicture = block.locator('.ed-preview img');
    await expect(previewPicture).toHaveAttribute('src', PNG_DATA_URL);
    expect(await previewPicture.evaluate((img: HTMLImageElement) => img.decode().then(() => img.naturalWidth))).toBe(1);

    await block.locator('input[type="file"]').setInputFiles({
      name: 'picked.png',
      mimeType: 'image/png',
      buffer: Buffer.from(PNG_BASE64, 'base64'),
    });
    await expect(source).toHaveValue(`![pasted](${PNG_DATA_URL})\n\n![picked](${PNG_DATA_URL})`);
    await block.getByRole('button', { name: 'Finish editing (Ctrl+Enter or Esc)' }).click();
    await expect(block.locator('.cd-content img')).toHaveCount(2);

    // With nothing being edited, a paste on the page makes a block of its own at the end.
    await editor.evaluate((base64: string) => {
      const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
      const clipboard = new DataTransfer();
      clipboard.items.add(new File([bytes], 'screenshot.png', { type: 'image/png' }));
      document.body.dispatchEvent(new ClipboardEvent('paste', { clipboardData: clipboard, bubbles: true, cancelable: true }));
    }, PNG_BASE64);
    await expect(editor.locator(EDITOR_TOAST, { hasText: 'Added the pasted picture as a new block' })).toBeVisible();
    await expect(editor.locator(BLOCKS)).toHaveCount(5);
    await editor.screenshot({ path: `${ARTIFACT_ROOT}/f4-pasted-pictures.png`, fullPage: true });

    await expect
      .poll(async () => (await storedWorkspace(editor)).docs[0]?.blocks.slice(3).map((stored) => stored.markdown))
      .toEqual([`![pasted](${PNG_DATA_URL})\n\n![picked](${PNG_DATA_URL})`, `![screenshot](${PNG_DATA_URL})`]);
  });

  await test.step('f5) the corner handle resizes a drawing, by dragging, by the arrow keys, and back to its natural size', async () => {
    await editor.locator('#ed-add-text').click();
    const block = editor.locator(BLOCKS).nth(5);
    await block.locator('textarea.ed-source').fill(`\`\`\`svg\n${RESIZE_SVG}\n\`\`\``);
    await block.getByRole('button', { name: 'Finish editing (Ctrl+Enter or Esc)' }).click();
    const picture = block.locator('.cd-content img[data-cd-picture="0"]:visible');
    await expect(picture).toHaveCount(1);
    const handle = editor.locator('#ed-doc-area .ed-picture-handle');
    await expect(handle).toBeHidden();

    await picture.hover();
    await expect(handle).toBeVisible();
    const pictureBox = await picture.boundingBox();
    const handleBox = await handle.boundingBox();
    if (pictureBox === null || handleBox === null) throw new Error('the picture or its handle has no box');
    // The handle's bottom right corner sits on the picture's.
    expect(Math.abs(handleBox.x + handleBox.width - (pictureBox.x + pictureBox.width))).toBeLessThan(1.5);
    expect(Math.abs(handleBox.y + handleBox.height - (pictureBox.y + pictureBox.height))).toBeLessThan(1.5);

    const column = await picture.evaluate((img: Element) => {
      const figure = img.closest('figure');
      return figure === null ? 0 : figure.clientWidth;
    });
    expect(pictureBox.width).toBe(300);
    const dx = Math.round(column * 0.5) - 300;
    const expected = Math.round(((300 + dx) / column) * 100);
    await editor.mouse.move(handleBox.x + handleBox.width / 2, handleBox.y + handleBox.height / 2);
    await editor.mouse.down();
    await editor.mouse.move(handleBox.x + handleBox.width / 2 + dx, handleBox.y + handleBox.height / 2, { steps: 5 });
    await expect(handle).toHaveText(`${String(expected)}%`);
    await editor.screenshot({ path: `${ARTIFACT_ROOT}/f5-resizing.png` });
    await editor.mouse.up();

    const storedSource = async (): Promise<string | undefined> => (await storedWorkspace(editor)).docs[0]?.blocks[5]?.markdown;
    await expect.poll(storedSource).toBe(`\`\`\`svg {width=${String(expected)}%}\n${RESIZE_SVG}\n\`\`\``);
    const drawnWidth = async (): Promise<number> => picture.evaluate((img: Element) => img.getBoundingClientRect().width);
    expect(Math.abs((await drawnWidth()) - (column * expected) / 100)).toBeLessThan(1);

    // Grabbing the handle focused it, and it follows the redrawn drawing, whose corner moved away from
    // under the pointer: the keys go on from where the drag left it.
    await expect(handle).toBeVisible();
    await expect(handle).toBeFocused();
    await editor.keyboard.press('ArrowRight');
    await editor.keyboard.press('ArrowRight');
    await expect.poll(storedSource).toBe(`\`\`\`svg {width=${String(expected + 10)}%}\n${RESIZE_SVG}\n\`\`\``);

    await handle.dblclick();
    await expect.poll(storedSource).toBe(`\`\`\`svg\n${RESIZE_SVG}\n\`\`\``);
    expect(await drawnWidth()).toBe(300);

    await editor.emulateMedia({ media: 'print' });
    await expect(handle).toBeHidden();
    await editor.emulateMedia({ media: 'screen' });
  });

  await test.step('f6) a block beside the one before it shares a row, on screen, in a group and on paper', async () => {
    const first = editor.locator(BLOCKS).nth(0);
    const second = editor.locator(BLOCKS).nth(1);
    const firstText = String(await first.locator('.cd-content').textContent());
    await second.getByRole('button', { name: 'Put this block beside the block or group before it' }).click();
    const row = editor.locator('#ed-doc-area .cd-row');
    await expect(row).toHaveCount(1);
    await expect(row.locator(':scope > .cd-block')).toHaveCount(2);

    const sideBySide = async (): Promise<{ sameTop: boolean; leftToRight: boolean; equalWidths: boolean }> => {
      const [a, b] = await row.locator(':scope > .cd-block').evaluateAll((nodes) =>
        nodes.map((node) => {
          const box = node.getBoundingClientRect();
          return { top: box.top, left: box.left, width: box.width };
        }),
      );
      if (a === undefined || b === undefined) throw new Error('the row lost a block');
      return { sameTop: Math.abs(a.top - b.top) < 1, leftToRight: b.left >= a.left + a.width, equalWidths: Math.abs(a.width - b.width) < 1 };
    };
    expect(await sideBySide()).toEqual({ sameTop: true, leftToRight: true, equalWidths: true });

    // In half a column the tools wrap inside the block rather than reach over its neighbour.
    await second.hover();
    const tools = await second.locator('.ed-block-tools').boundingBox();
    const secondBox = await second.boundingBox();
    if (tools === null || secondBox === null) throw new Error('the block or its tools have no box');
    expect(tools.x).toBeGreaterThanOrEqual(secondBox.x);
    await editor.screenshot({ path: `${ARTIFACT_ROOT}/f6-row.png`, fullPage: true });

    await second.getByRole('button', { name: 'Move this block left' }).click();
    await expect(row.locator(':scope > .cd-block').nth(1).locator('.cd-content')).toHaveText(firstText);

    await row.locator(':scope > .cd-block').nth(1).getByRole('button', { name: 'Group with the block below' }).click();
    const group = editor.locator('#ed-doc-area .ed-group');
    await expect(group.locator(':scope > .cd-row')).toHaveCount(1);
    await group.getByRole('button', { name: 'Collapse this group' }).click();
    await expect(group.locator(':scope > .cd-row > .cd-block')).toHaveCount(2);
    await expect(group.locator(':scope > .cd-row > .cd-block').nth(1)).toBeVisible();
    await expect(group.locator(':scope > .cd-block')).toBeHidden();
    await editor.emulateMedia({ media: 'print' });
    await expect(group.locator(':scope > .cd-block')).toBeVisible();
    expect(await sideBySide()).toEqual({ sameTop: true, leftToRight: true, equalWidths: true });
    await editor.emulateMedia({ media: 'screen' });
    await group.getByRole('button', { name: 'Expand this group' }).click();
    await group.getByRole('button', { name: 'Take these blocks out of the group' }).click();

    await row.locator(':scope > .cd-block').nth(0).getByRole('button', { name: 'Move this block right' }).click();
    await expect(row.locator(':scope > .cd-block').nth(0).locator('.cd-content')).toHaveText(firstText);
    await row.locator(':scope > .cd-block').nth(1).getByRole('button', { name: 'Put this block below the one before it, on a line of its own' }).click();
    await expect(row).toHaveCount(0);
    await expect
      .poll(async () => (await storedWorkspace(editor)).docs[0]?.blocks.map((stored) => [stored.beside, stored.groupId]))
      .toEqual(Array.from({ length: 6 }, () => [false, null]));
  });

  await test.step('f6b) two whole groups side by side share a row, their frames apart, on screen and on paper', async () => {
    await editor.locator(BLOCKS).nth(0).getByRole('button', { name: 'Group with the block below' }).click();
    await editor.locator(BLOCKS).nth(2).getByRole('button', { name: 'Group with the block below' }).click();
    const groups = editor.locator('#ed-doc-area > .cd-doc > .ed-group');
    await expect(groups).toHaveCount(2);
    await groups.nth(1).getByRole('button', { name: 'Put this group beside the block or group before it' }).click();
    const row = editor.locator('#ed-doc-area > .cd-doc > .cd-row');
    await expect(row.locator(':scope > .ed-group')).toHaveCount(2);

    const sideBySide = async (): Promise<{ sameTop: boolean; apart: boolean; equalWidths: boolean }> => {
      const [a, b] = await row.locator(':scope > .ed-group').evaluateAll((nodes) =>
        nodes.map((node) => {
          const box = node.getBoundingClientRect();
          return { top: box.top, left: box.left, width: box.width };
        }),
      );
      if (a === undefined || b === undefined) throw new Error('the row lost a group');
      // The row's gap is 1.5rem: the frames keep most of it between them.
      return { sameTop: Math.abs(a.top - b.top) < 1, apart: b.left - (a.left + a.width) > 16, equalWidths: Math.abs(a.width - b.width) < 1 };
    };
    expect(await sideBySide()).toEqual({ sameTop: true, apart: true, equalWidths: true });

    // With a block beside them too, each column is narrower than a group's header on one line: its
    // tools go below the label and stay inside the group's frame, off the column beside it.
    const loose = editor.locator(BLOCKS).nth(4);
    await loose.hover();
    await loose.getByRole('button', { name: 'Put this block beside the block or group before it' }).click();
    await expect(row.locator(':scope > .cd-block')).toHaveCount(1);
    const toolsInsideFrames = await row.locator(':scope > .ed-group').evaluateAll((nodes) =>
      nodes.map((node) => {
        const frame = node.getBoundingClientRect();
        const tools = node.querySelector(':scope > .ed-group-head > .ed-group-tools');
        if (tools === null) throw new Error('a group has no tools');
        const box = tools.getBoundingClientRect();
        return box.left >= frame.left && box.right <= frame.right;
      }),
    );
    expect(toolsInsideFrames).toEqual([true, true]);
    await row.evaluate((node) => {
      node.scrollIntoView({ block: 'start' });
    });
    await editor.screenshot({ path: `${ARTIFACT_ROOT}/f6b-groups.png` });
    await row.locator(':scope > .cd-block').getByRole('button', { name: 'Put this block below the one before it, on a line of its own' }).click();
    await expect(row.locator(':scope > .cd-block')).toHaveCount(0);
    await editor.emulateMedia({ media: 'print' });
    expect(await sideBySide()).toEqual({ sameTop: true, apart: true, equalWidths: true });
    await editor.emulateMedia({ media: 'screen' });

    await row.locator(':scope > .ed-group').nth(1).getByRole('button', { name: 'Put this group below the one before it, on a line of its own' }).click();
    await expect(row).toHaveCount(0);
    for (let left = 2; left > 0; left--) {
      await groups.first().getByRole('button', { name: 'Take these blocks out of the group' }).click();
      await expect(groups).toHaveCount(left - 1);
    }
    await expect
      .poll(async () => (await storedWorkspace(editor)).docs[0]?.blocks.map((stored) => [stored.beside, stored.groupId]))
      .toEqual(Array.from({ length: 6 }, () => [false, null]));
  });

  await test.step('f7) Document width widens every block on screen, keeps the page width on paper, and stays after a reload', async () => {
    await editor.locator('#ed-add-text').click();
    const block = editor.locator(BLOCKS).nth(6);
    await block.locator('textarea.ed-source').fill(LONG_PARAGRAPH);
    await block.getByRole('button', { name: 'Finish editing (Ctrl+Enter or Esc)' }).click();
    const paper = editor.locator('#ed-doc-area > .cd-doc');
    const textWidth = async (): Promise<number> =>
      paper.evaluate((node: Element) => {
        const style = getComputedStyle(node);
        return node.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
      });
    const paragraphHeight = async (): Promise<number> => block.locator('.cd-content p').evaluate((node: Element) => node.getBoundingClientRect().height);
    expect(await textWidth()).toBe(736);
    const normalHeight = await paragraphHeight();

    await editor.locator('#ed-settings').click();
    const control = editor.locator('#ed-setting-doc-width');
    await expect(control).toHaveValue('normal');
    await control.selectOption('narrow');
    expect(await textWidth()).toBe(576);
    expect(await paragraphHeight()).toBeGreaterThan(normalHeight);
    await control.selectOption('wide');
    expect(await textWidth()).toBeGreaterThan(736);
    // Wider text, fewer lines.
    expect(await paragraphHeight()).toBeLessThan(normalHeight);
    await editor.keyboard.press('Escape');
    await editor.screenshot({ path: `${ARTIFACT_ROOT}/f7-wide.png`, fullPage: true });

    await editor.emulateMedia({ media: 'print' });
    const printedWide = await textWidth();
    await editor.emulateMedia({ media: 'screen' });

    await editor.reload({ waitUntil: 'domcontentloaded' });
    await expect(editor.locator('#ed-app')).toBeVisible();
    expect(await textWidth()).toBeGreaterThan(736);
    await editor.locator('#ed-settings').click();
    await expect(control).toHaveValue('wide');
    await control.selectOption('normal');
    await editor.keyboard.press('Escape');
    expect(await textWidth()).toBe(736);
    await editor.emulateMedia({ media: 'print' });
    expect(await textWidth()).toBe(printedWide);
    await editor.emulateMedia({ media: 'screen' });
    await expect
      .poll(async () => storedValue(editor, 'displaySettings'))
      .toEqual({ originCaptions: true, documentWidth: 'normal' });
  });

  // The chat page is still the one the block came from: its origin link still points at it.
  await expect(editor.locator(BLOCKS).first().locator('.ed-origin-link')).toHaveAttribute(
    'href',
    legacyChat.url(),
  );
});

test('transfer: export, offline rendering, import and print', async () => {
  const legacyChat = await openChatPage(run, LEGACY_PAGE);
  const editor = await openEditor(run);

  // One clip of the whole answer gives the document math, a picture, code and a table to carry.
  await legacyChat.locator(`[data-message-id="${LEGACY_ASSISTANT_MESSAGE_ID}"] h2`).hover();
  await legacyChat.locator(OVERLAY_BUTTON, { hasText: 'Clip' }).click();
  await expect(editor.locator(BLOCKS)).toHaveCount(1);
  // The picture, its source block and the origin caption are what print has to hide or keep below.
  expect((await svgImageFacts(editor.locator('.cd-svg img'))).naturalWidth).toBeGreaterThan(0);
  await expect(editor.locator('.cd-svg-source')).toHaveCount(1);

  await test.step('f) every export renders offline, with its math and its picture', async () => {
    await expect(editor.locator('#ed-doc-title')).toHaveValue('');
    await editor.locator('#ed-doc-title').fill(DOC_TITLE);
    await expect(editor.locator('.ed-doc-name')).toHaveText(DOC_TITLE);

    const docHtmlName = await downloadExport(editor, {
      menuItemId: 'ed-export-doc-html',
      saveAs: exported.docHtml,
    });
    expect(docHtmlName).toBe(`${DOC_TITLE}.html`);
    const allHtmlName = await downloadExport(editor, {
      menuItemId: 'ed-export-all-html',
      saveAs: exported.allHtml,
    });
    expect(allHtmlName).toMatch(/^chatgpt-clips-\d{4}-\d{2}-\d{2}\.html$/);
    const allZipName = await downloadExport(editor, {
      menuItemId: 'ed-export-all-zip',
      saveAs: exported.allZip,
    });
    expect(allZipName).toMatch(/^chatgpt-clips-\d{4}-\d{2}-\d{2}\.zip$/);

    expect(readFileSync(exported.docHtml, 'utf8')).toContain(
      '<script type="application/json" id="chatgpt-clip-editor-data">',
    );

    const offline = await run.context.newPage();
    const networkCalls: string[] = [];
    offline.on('request', (request) => {
      if (/^https?:/i.test(request.url())) networkCalls.push(request.url());
    });
    await offline.goto(`file://${exported.allHtml}`, { waitUntil: 'load' });

    const scriptTypes = await offline.evaluate(() =>
      [...document.querySelectorAll('script')].map((script) => script.getAttribute('type')),
    );
    expect(scriptTypes).toEqual(['application/json']);

    await offline.evaluate(() => document.fonts.ready);
    const fonts = await offline.evaluate(() => ({
      loaded: [...document.fonts]
        .filter((face) => face.family.startsWith('KaTeX') && face.status === 'loaded')
        .map((face) => face.family),
      mainAvailable: document.fonts.check('16px "KaTeX_Main"'),
      glyphFontFamily: ((): string => {
        const glyph = document.querySelector('.katex-html .mord');
        if (glyph === null) return 'no KaTeX glyph in the document';
        return getComputedStyle(glyph).fontFamily;
      })(),
    }));
    expect(fonts.loaded.length).toBeGreaterThan(0);
    expect(fonts.mainAvailable).toBe(true);
    expect(fonts.glyphFontFamily).toContain('KaTeX');

    const displayMath = offline.locator('.katex-display').first();
    await expect(displayMath).toBeVisible();
    const mathBox = await displayMath.boundingBox();
    expect(mathBox === null ? 0 : mathBox.width).toBeGreaterThan(0);
    expect(await offline.locator(TEX_ANNOTATION).allTextContents()).toContain(LEGACY_DISPLAY_TEX);

    const drawn = await svgImageFacts(offline.locator('.cd-svg img').first());
    expect(drawn.naturalWidth).toBeGreaterThan(0);
    expect(drawn.naturalHeight).toBeGreaterThan(0);

    await expect(offline.locator('body')).not.toContainText(DOC_TITLE);
    // The file says the width the editor showed, and its own stylesheet turns that into the column.
    expect(await offline.locator('body').getAttribute('data-doc-width')).toBe('normal');
    expect(await offline.locator('article.cd-doc').evaluate((node: Element) => getComputedStyle(node).maxWidth)).toBe('736px');
    await offline.screenshot({
      path: `${ARTIFACT_ROOT}/f1-exported-html-offline.png`,
      fullPage: true,
    });
    expect(networkCalls).toEqual([]);
    await offline.close();

    const zip = await new JSZip().loadAsync(readFileSync(exported.allZip));
    const entries = Object.keys(zip.files).sort();
    expect(entries).toContain('workspace.json');
    expect(entries).toContain('workspace.html');
    expect(entries).toContain(`documents/01-${DOC_TITLE}.md`);
    const zipped = JSON.parse(await zipEntryText(zip, 'workspace.json')) as StoredWorkspace;
    expect(zipped.docs).toHaveLength(1);
    expect(zipped.docs[0]?.blocks).toHaveLength(1);
    const markdown = await zipEntryText(zip, `documents/01-${DOC_TITLE}.md`);
    expect(markdown).not.toContain(DOC_TITLE);
    expect(markdown).toContain(LEGACY_DISPLAY_TEX);
    expect(markdown).toContain('```svg');
    expect(await zipEntryText(zip, 'workspace.html')).toContain('class="cd-svg"');
  });

  await test.step('g) importing the exported HTML and ZIP appends copies of the document', async () => {
    const before = await storedWorkspace(editor);
    expect(before.docs).toHaveLength(1);

    await editor.locator('#ed-import-file').setInputFiles(exported.allHtml);
    await expect(editor.locator(EDITOR_TOAST, { hasText: 'Imported 1 document' })).toBeVisible();
    await expect(editor.locator('.ed-doc-row')).toHaveCount(2);

    await waitForToastsToExpire(editor, EDITOR_TOAST);
    await editor.locator('#ed-import-file').setInputFiles(exported.allZip);
    await expect(editor.locator(EDITOR_TOAST, { hasText: 'Imported 1 document' })).toBeVisible();
    await expect(editor.locator('.ed-doc-row')).toHaveCount(3);

    const after = await storedWorkspace(editor);
    expect(after.docs).toHaveLength(3);
    const original = after.docs[0];
    if (original === undefined) throw new Error('the workspace lost its first document');
    for (const copy of after.docs.slice(1)) {
      expect(copy.title).toBe(original.title);
      expect(copy.blocks.map((block) => block.markdown)).toEqual(
        original.blocks.map((block) => block.markdown),
      );
      expect(copy.id).not.toBe(original.id);
    }
    expect(after.activeDocId).toBe(original.id);
    await editor.screenshot({ path: `${ARTIFACT_ROOT}/g1-after-import.png`, fullPage: true });

    // No title opens a document, so in one file of several a line marks where each next one starts.
    await downloadExport(editor, { menuItemId: 'ed-export-all-html', saveAs: exported.severalHtml });
    const reader = await run.context.newPage();
    await reader.goto(`file://${exported.severalHtml}`, { waitUntil: 'load' });
    const linesAbove = (): Promise<string[]> =>
      reader.locator('article.cd-doc').evaluateAll((docs: Element[]) => docs.map((doc) => getComputedStyle(doc).borderTopWidth));
    expect(await linesAbove()).toEqual(['0px', '1px', '1px']);
    await reader.screenshot({ path: `${ARTIFACT_ROOT}/g2-several-documents.png`, fullPage: true });
    // On paper each starts on a page of its own instead.
    await reader.emulateMedia({ media: 'print' });
    expect(await linesAbove()).toEqual(['0px', '0px', '0px']);
    await reader.close();
  });

  await test.step('h) print media hides the editor chrome, and both PDFs are produced', async () => {
    await editor.locator('#ed-open-tabs').click();
    await expect(editor.locator('#ed-drawer')).toBeVisible();

    await editor.emulateMedia({ media: 'print' });
    // `display: none` rather than "not visible": an empty toast stack has no box to begin with.
    for (const selector of [
      '.ed-sidebar',
      '.ed-toolbar',
      '#ed-drawer',
      '#ed-toasts',
      '.ed-block-tools',
      '.cd-svg-source',
    ]) {
      const element = editor.locator(selector).first();
      await expect(element).toHaveCount(1);
      expect([selector, await displayOf(element)]).toEqual([selector, 'none']);
    }
    // Where a block came from prints while the Settings switch shows it (step f3 turns it off).
    expect(await displayOf(editor.locator('#ed-doc-area .ed-origin').first())).not.toBe('none');
    await expect(editor.locator('#ed-doc-area')).not.toContainText(DOC_TITLE);
    expect(await displayOf(editor.locator('#ed-doc-area .cd-content').first())).not.toBe('none');
    await editor.screenshot({ path: `${ARTIFACT_ROOT}/h1-editor-print-media.png`, fullPage: true });

    // Printed while print media is still emulated: emulateMedia('screen') would otherwise carry
    // into page.pdf() and put the sidebar and the toolbar on paper.
    await editor.pdf({ path: `${ARTIFACT_ROOT}/h2-editor.pdf`, printBackground: true });
    expect(pdfSize(`${ARTIFACT_ROOT}/h2-editor.pdf`)).toBeGreaterThan(1024);

    await editor.emulateMedia({ media: 'screen' });
    await editor.locator('#ed-drawer-close').click();

    // No print dialog can open in this browser, so the title the editor gives the printed page —
    // what the button is responsible for — is read from a recording window.print.
    const printed = await editor.evaluate(() => {
      const scope = window as unknown as { __printedTitle?: string };
      window.print = () => {
        scope.__printedTitle = document.title;
      };
      const button = document.getElementById('ed-print');
      if (button === null) throw new Error('the editor has no #ed-print button');
      (button as HTMLButtonElement).click();
      const seen = scope.__printedTitle;
      if (seen === undefined) throw new Error('clicking "Print / PDF" never called window.print()');
      window.dispatchEvent(new Event('afterprint'));
      return { seen, restored: document.title };
    });
    expect(printed.seen).toBe(DOC_TITLE);
    expect(printed.restored).toBe('ChatGPT Clip Editor');

    const offline = await run.context.newPage();
    await offline.goto(`file://${exported.allHtml}`, { waitUntil: 'load' });
    await offline.evaluate(() => document.fonts.ready);
    await offline.pdf({ path: `${ARTIFACT_ROOT}/h3-exported-document.pdf`, printBackground: true });
    expect(pdfSize(`${ARTIFACT_ROOT}/h3-exported-document.pdf`)).toBeGreaterThan(1024);
    await offline.close();
  });

  await test.step('i) a block copies as Markdown and as LaTeX; the document leaves as Markdown and as LaTeX with its pictures', async () => {
    await run.context.grantPermissions(['clipboard-read', 'clipboard-write']);
    const clipped = editor.locator(BLOCKS).first();
    const clippedMarkdown = (await storedWorkspace(editor)).docs[0]?.blocks[0]?.markdown;
    if (clippedMarkdown === undefined) throw new Error('the document lost its clip');
    const copyAs = async (format: 'Markdown' | 'LaTeX'): Promise<string> => {
      await clipped.hover();
      await clipped.getByRole('button', { name: 'Copy this block' }).click();
      await clipped.getByRole('menuitem', { name: `Copy as ${format}` }).click();
      await expect(editor.locator(EDITOR_TOAST, { hasText: `Copied as ${format}` })).toBeVisible();
      return editor.evaluate(() => navigator.clipboard.readText());
    };

    expect(await copyAs('Markdown')).toBe(clippedMarkdown);
    const copiedLatex = await copyAs('LaTeX');
    expect(copiedLatex).toContain(`$${LEGACY_INLINE_TEX}$`);
    expect(copiedLatex).toContain(`\\[\n${LEGACY_DISPLAY_TEX}\n\\]`);
    expect(copiedLatex).toContain('\\begin{alltt}\ndef rank(bids):\n    return sorted(bids)\n\\end{alltt}');
    expect(copiedLatex).toContain('\\includegraphics[width=0.198\\linewidth]{pictures/picture-1.png}');
    expect(copiedLatex).not.toContain('\\documentclass');
    await expect(
      editor.locator(EDITOR_TOAST, { hasText: 'Its picture, pictures/picture-1.png, comes as a file with Export → This document (LaTeX)' }),
    ).toBeVisible();

    // Pictures beside the clip, a PNG at a set width and a GIF: picture files of their own, in a row.
    const besideMarkdown = `![dot](${PNG_DATA_URL}){width=30%}\n\n![tile](${GIF_DATA_URL})`;
    await editor.locator('#ed-add-text').click();
    const dot = editor.locator(BLOCKS).nth(1);
    await dot.locator('textarea.ed-source').fill(besideMarkdown);
    await dot.getByRole('button', { name: 'Finish editing (Ctrl+Enter or Esc)' }).click();
    await dot.hover();
    await dot.getByRole('button', { name: 'Put this block beside the block or group before it' }).click();
    await expect(editor.locator('#ed-doc-area .cd-row')).toHaveCount(1);
    await clipped.hover();
    await clipped.getByRole('button', { name: 'Copy this block' }).click();
    await editor.screenshot({ path: `${ARTIFACT_ROOT}/i1-copy-menu-row.png`, animations: 'disabled' });
    await editor.keyboard.press('Escape');

    expect(await downloadExport(editor, { menuItemId: 'ed-export-doc-markdown', saveAs: exported.markdown })).toBe(`${DOC_TITLE}.md`);
    expect(readFileSync(exported.markdown, 'utf8')).toBe(
      `${clippedMarkdown}\n\n${besideMarkdown}\n`,
    );

    expect(await downloadExport(editor, { menuItemId: 'ed-export-doc-latex', saveAs: exported.latexZip })).toBe(`${DOC_TITLE}.zip`);
    const zip = await new JSZip().loadAsync(readFileSync(exported.latexZip));
    const entries = Object.keys(zip.files).filter((name) => !name.endsWith('/'));
    expect(entries.sort()).toEqual([
      `${DOC_TITLE}.tex`,
      'pictures/picture-1.png',
      'pictures/picture-2.png',
      'pictures/picture-3.png',
    ]);
    const tex = await zipEntryText(zip, `${DOC_TITLE}.tex`);
    expect(tex).not.toContain(DOC_TITLE);
    expect(tex).toContain('\\begin{minipage}[t]{\\dimexpr(\\linewidth-1.5em*1)/2\\relax}');
    expect(tex).toContain('\\includegraphics[width=0.3\\linewidth]{pictures/picture-2.png}');
    expect(tex).toContain('\\includegraphics[width=0.005\\linewidth]{pictures/picture-3.png}');
    // The drawing is drawn three times finer than its 120×80 on screen, the GIF at its own size; the
    // pasted PNG is its own file.
    const drawn = await zipEntryBytes(zip, 'pictures/picture-1.png');
    expect([...drawn.slice(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    expect(pngSize(drawn)).toEqual({ width: 360, height: 240 });
    expect(Buffer.from(await zipEntryBytes(zip, 'pictures/picture-2.png')).toString('base64')).toBe(PNG_BASE64);
    expect(pngSize(await zipEntryBytes(zip, 'pictures/picture-3.png'))).toEqual({ width: 3, height: 2 });

    mkdirSync(`${LATEX_DIR}/pictures`, { recursive: true });
    for (const name of entries) writeFileSync(`${LATEX_DIR}/${name}`, await zipEntryBytes(zip, name));

    // The menu of a short block reaches over the block below, whose tools come later in the page.
    // While it is open it stays on top and in sight, also with the pointer and the focus elsewhere,
    // or a click on it would land on a hidden tool of that block instead.
    for (const text of ['One line.', 'Another line.']) {
      await editor.locator('#ed-add-text').click();
      const added = editor.locator(BLOCKS).last();
      await added.locator('textarea.ed-source').fill(text);
      await added.getByRole('button', { name: 'Finish editing (Ctrl+Enter or Esc)' }).click();
    }
    const short = editor.locator(BLOCKS).nth(2);
    await short.hover();
    await short.getByRole('button', { name: 'Copy this block' }).click();
    await editor.mouse.move(1, 1);
    await editor.evaluate(() => {
      const focused = document.activeElement;
      if (focused instanceof HTMLElement) focused.blur();
    });
    await expect.poll(() => editor.evaluate(() => document.getAnimations().length)).toBe(0);
    expect(
      await editor.evaluate(() => {
        const item = [...document.querySelectorAll('.ed-copy-menu:not([hidden]) [role="menuitem"]')].find(
          (candidate) => candidate.textContent === 'Copy as LaTeX',
        );
        const tools = item?.closest('.ed-block-tools');
        if (item === undefined || tools === null || tools === undefined) return 'no open copy menu';
        const box = item.getBoundingClientRect();
        const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
        return { hitsTheItem: hit === item, toolsOpacity: getComputedStyle(tools).opacity };
      }),
    ).toEqual({ hitsTheItem: true, toolsOpacity: '1' });
    await short.getByRole('menuitem', { name: 'Copy as LaTeX' }).click();
    await expect.poll(() => editor.evaluate(() => navigator.clipboard.readText())).toBe('One line.\n');
    await expect(editor.locator(BLOCKS)).toHaveCount(4);
  });
});

/**
 * A selection that crosses two messages makes one clip per message, and the two blocks must land in
 * the order the conversation has them: the prompt, then the answer to it.
 *
 * Both clips of one send carry the same `capturedAt` (the content script stamps them in the same
 * millisecond) and the editor breaks that tie with the clip id, which is a random UUID — so the
 * pair's order is a coin toss. Six selections are clipped here: a product that orders them by the
 * conversation passes every time, and the current one passes with probability 1/64.
 */
test('ordering: clips of one multi-message selection keep the order of the conversation', async () => {
  const legacyChat = await openChatPage(run, LEGACY_PAGE);
  const editor = await openEditor(run);
  const rounds = 6;

  for (let round = 0; round < rounds; round += 1) {
    await legacyChat.evaluate((paragraphId: string) => {
      const prompt = document.querySelector('.whitespace-pre-wrap');
      if (prompt === null) throw new Error('the page has no prompt bubble');
      const promptText = prompt.firstChild;
      const paragraph = document.getElementById(paragraphId);
      if (paragraph === null) throw new Error(`the page has no #${paragraphId}`);
      const answerText = paragraph.firstChild;
      if (promptText === null || answerText === null) throw new Error('a message has no text node');
      const range = document.createRange();
      range.setStart(promptText, 0);
      range.setEnd(answerText, 10);
      const selection = window.getSelection();
      if (selection === null) throw new Error('this page has no selection object');
      selection.removeAllRanges();
      selection.addRange(range);
    }, LEGACY_PARAGRAPH_ID);

    const sendButton = legacyChat.locator(OVERLAY_BUTTON, { hasText: 'Send to editor' });
    await expect(sendButton).toBeVisible();
    await sendButton.click();
    if (round === 0) {
      await expect(legacyChat.locator(CHAT_TOAST, { hasText: 'Sent 2 clips to the editor' })).toHaveCount(1);
    }
    await expect(editor.locator(BLOCKS)).toHaveCount((round + 1) * 2);
    await clearSelection(legacyChat);
    await expect(sendButton).toBeHidden();
  }

  const workspace = await storedWorkspace(editor);
  const document_ = workspace.docs[0];
  if (document_ === undefined) throw new Error('the workspace lost its first document');
  const roles = document_.blocks.map((block) =>
    block.origin.kind === 'chatgpt' ? block.origin.role : 'manual',
  );
  expect(roles).toEqual(Array.from({ length: rounds }, () => ['user', 'assistant']).flat());
});

test('i) a second editor tab refuses to write and offers the first one', async () => {
  const first = await openEditor(run);
  await expect(first.locator('#ed-app')).toBeVisible();

  const second = await run.context.newPage();
  await second.goto(run.editorUrl, { waitUntil: 'domcontentloaded' });
  await expect(second.locator('#ed-screen-heading')).toHaveText('The editor is already open');
  await expect(second.locator('#ed-app')).toBeHidden();
  await expect(second.getByRole('button', { name: 'Go to that tab' })).toBeVisible();
  await second.screenshot({ path: `${ARTIFACT_ROOT}/i1-second-editor-tab.png`, fullPage: true });

  // "Go to that tab" asks the background worker to raise the tab that already holds the lock. Which
  // tab the browser puts in front cannot be read back here (headless reports every page visible), so
  // what is asserted is that the worker found that tab: no third editor tab, and no error toast.
  const anotherTabOpened = run.context
    .waitForEvent('page', { timeout: 3_000 })
    .then(() => true)
    .catch(() => false);
  await second.getByRole('button', { name: 'Go to that tab' }).click();
  expect(await anotherTabOpened).toBe(false);
  expect(editorPages(run)).toHaveLength(2);
  await expect(second.locator(EDITOR_TOAST)).toHaveCount(0);
  await expect(first.locator('#ed-app')).toBeVisible();
  await second.close();
});

/**
 * The Night theme, read back from what the browser actually painted rather than from a token name:
 * the editor across a reload, the printed page (always light, Night or not) and an exported file,
 * which carries no script and follows the OS of whoever opens it.
 */
test('night theme: the editor, the printed page and an exported file', async () => {
  const legacyChat = await openChatPage(run, LEGACY_PAGE);
  const editor = await openEditor(run);

  // One clip of the whole answer gives the document a drawing, display math, code and a table —
  // the pieces whose own colours have to hold up in the dark.
  await legacyChat.locator(`[data-message-id="${LEGACY_ASSISTANT_MESSAGE_ID}"] h2`).hover();
  await legacyChat.locator(OVERLAY_BUTTON, { hasText: 'Clip' }).click();
  await expect(editor.locator(BLOCKS)).toHaveCount(1);

  // A picture a user wrote in by hand, beside the one that came from the page: both are dark
  // strokes on a transparent canvas, and both have to stay visible in the dark.
  await editor.locator('#ed-add-text').click();
  await expect(editor.locator(BLOCKS)).toHaveCount(2);
  const written = editor.locator(BLOCKS).nth(1);
  await written.locator('textarea.ed-source').fill(DRAWN_PICTURE_MARKDOWN);
  await written.getByRole('button', { name: 'Finish editing (Ctrl+Enter or Esc)' }).click();
  await expect(editor.locator(DRAWN_PICTURE)).toHaveCount(1);

  await test.step('j) System follows the OS, and Night survives a reload', async () => {
    // The theme control starts on System, so the OS decides; this run says which OS it is.
    await editor.emulateMedia({ colorScheme: 'light' });
    await expect(editor.locator('#ed-theme')).toHaveValue('system');
    expect(await themeAttribute(editor)).toBe('system');
    expect(await brightness(editor, 'html', 'background')).toBeGreaterThan(LIGHT_ABOVE);

    await editor.emulateMedia({ colorScheme: 'dark' });
    expect(await brightness(editor, 'html', 'background')).toBeLessThan(DARK_BELOW);

    // Night is Night whatever the OS says.
    await editor.emulateMedia({ colorScheme: 'light' });
    await editor.locator('#ed-theme').selectOption('dark');
    expect(await themeAttribute(editor)).toBe('dark');
    await assertEditorLooksDark(editor);
    await editor.screenshot({ path: `${ARTIFACT_ROOT}/j1-editor-night.png`, fullPage: true });

    // The stored choice has to be on the root element before the browser can paint, not once the
    // deferred editor script runs: this reads the attribute back at the page's first rendering
    // opportunity, which is the last moment at which a light frame could still reach the screen.
    await editor.addInitScript(() => {
      const probe = window as unknown as { themeAtFirstFrame: Promise<string | null> };
      probe.themeAtFirstFrame = new Promise<string | null>((resolve) => {
        requestAnimationFrame(() => {
          resolve(document.documentElement.getAttribute('data-theme'));
        });
      });
    });
    await editor.reload({ waitUntil: 'domcontentloaded' });
    expect(
      await editor.evaluate(
        () => (window as unknown as { themeAtFirstFrame: Promise<string | null> }).themeAtFirstFrame,
      ),
    ).toBe('dark');

    await expect(editor.locator('#ed-app')).toBeVisible();
    expect(await themeAttribute(editor)).toBe('dark');
    await expect(editor.locator('#ed-theme')).toHaveValue('dark');
    await expect(editor.locator(BLOCKS)).toHaveCount(2);
    await assertEditorLooksDark(editor);
  });

  await test.step('j2) the chrome that has nothing but the dark palette to hold it up', async () => {
    // A floating layer: in Night its own fill is what separates it from the toolbar it covers,
    // because the shadow that does the work in Light cannot be seen on a dark page.
    await editor.locator('#ed-export').click();
    await expect(editor.locator('#ed-export-menu')).toBeVisible();
    const panel = await brightness(editor, '#ed-export-menu', 'background');
    const toolbar = await brightness(editor, '.ed-toolbar', 'background');
    expect(panel - toolbar).toBeGreaterThan(RAISED_STEP);
    await editor.screenshot({ path: `${ARTIFACT_ROOT}/j2-night-export-menu.png`, fullPage: true });
    await editor.keyboard.press('Escape');
    await expect(editor.locator('#ed-export-menu')).toBeHidden();

    // The origin caption while the arrival highlight is under it: the highlight the keyframe starts
    // from, painted on the block the caption belongs to.
    await editor.locator(BLOCKS).first().evaluate((node: Element) => {
      const block = node as HTMLElement;
      block.style.background = getComputedStyle(block).getPropertyValue('--ed-flash');
    });
    expect(
      await paintedContrast(
        editor,
        { selector: `${BLOCKS} .ed-origin`, pseudo: null, property: 'color' },
        { selector: BLOCKS, pseudo: null, property: 'background' },
      ),
    ).toBeGreaterThanOrEqual(READABLE_CONTRAST);
    await editor.screenshot({ path: `${ARTIFACT_ROOT}/j3-night-flash-caption.png`, fullPage: true });
    await editor.locator(BLOCKS).first().evaluate((node: Element) => {
      (node as HTMLElement).style.removeProperty('background');
    });
  });

  await test.step('k) printing while on Night still puts a light page on paper', async () => {
    await editor.emulateMedia({ media: 'print' });
    // The choice is untouched: it is the print palette that is light, not the theme.
    expect(await themeAttribute(editor)).toBe('dark');
    expect(await brightness(editor, 'html', 'background')).toBeGreaterThan(LIGHT_ABOVE);
    expect(await brightness(editor, '.ed-doc-area > .cd-doc', 'background')).toBeGreaterThan(LIGHT_ABOVE);
    expect(await brightness(editor, '#ed-doc-area .cd-content', 'color')).toBeLessThan(DARK_BELOW);
    expect(await brightness(editor, '#ed-doc-area .katex .mord', 'color')).toBeLessThan(DARK_BELOW);
    await editor.screenshot({ path: `${ARTIFACT_ROOT}/k1-night-editor-print-media.png`, fullPage: true });

    await editor.pdf({ path: `${ARTIFACT_ROOT}/k2-night-editor.pdf`, printBackground: true });
    expect(pdfSize(`${ARTIFACT_ROOT}/k2-night-editor.pdf`)).toBeGreaterThan(1024);
    await editor.emulateMedia({ media: 'screen' });
  });

  await test.step('l) an exported file is dark under a dark OS, light under a light one', async () => {
    const fileName = await downloadExport(editor, {
      menuItemId: 'ed-export-doc-html',
      saveAs: exported.nightHtml,
    });
    expect(fileName).toBe('Untitled document.html');
    expect(readFileSync(exported.nightHtml, 'utf8')).toContain('<html data-theme="system">');

    const reader = await run.context.newPage();
    await reader.emulateMedia({ colorScheme: 'dark' });
    await reader.goto(`file://${exported.nightHtml}`, { waitUntil: 'load' });
    await reader.evaluate(() => document.fonts.ready);

    expect(await brightness(reader, 'html', 'background')).toBeLessThan(DARK_BELOW);
    expect(await brightness(reader, '.cd-doc', 'background')).toBeLessThan(DARK_BELOW);
    expect(await brightness(reader, '.cd-content', 'color')).toBeGreaterThan(LIGHT_ABOVE);
    // KaTeX paints with currentColor, so a formula is exactly as readable as the prose around it.
    expect(await brightness(reader, '.katex .mord', 'color')).toBeGreaterThan(LIGHT_ABOVE);
    expect(await brightness(reader, '.cd-content pre', 'background')).toBeLessThan(DARK_BELOW);
    expect(await brightness(reader, '.cd-content thead th', 'background')).toBeLessThan(DARK_BELOW);
    // The drawing is black on a transparent canvas: it keeps a light sheet under it.
    const drawn = await svgImageFacts(reader.locator('.cd-svg img').first());
    expect(drawn.naturalWidth).toBeGreaterThan(0);
    expect(await brightness(reader, '.cd-svg img', 'background')).toBeGreaterThan(LIGHT_ABOVE);
    // And so does a picture that arrived as an image, in the file as much as in the editor.
    expect(await brightness(reader, DRAWN_PICTURE, 'background')).toBeGreaterThan(LIGHT_ABOVE);
    await reader.screenshot({ path: `${ARTIFACT_ROOT}/l1-exported-dark-os.png`, fullPage: true });

    await reader.emulateMedia({ colorScheme: 'light' });
    expect(await brightness(reader, 'html', 'background')).toBeGreaterThan(LIGHT_ABOVE);
    expect(await brightness(reader, '.cd-content', 'color')).toBeLessThan(DARK_BELOW);

    // And on paper it is light even for a reader whose OS is dark.
    await reader.emulateMedia({ colorScheme: 'dark', media: 'print' });
    expect(await brightness(reader, 'html', 'background')).toBeGreaterThan(LIGHT_ABOVE);
    expect(await brightness(reader, '.cd-content', 'color')).toBeLessThan(DARK_BELOW);
    await reader.pdf({ path: `${ARTIFACT_ROOT}/l2-exported-dark-os.pdf`, printBackground: true });
    expect(pdfSize(`${ARTIFACT_ROOT}/l2-exported-dark-os.pdf`)).toBeGreaterThan(1024);
    await reader.close();
  });

  // Last, because it empties the title field: the page's two remaining pieces of text that are not
  // simply light on dark — the message of a failure, and the prompt of an empty field.
  await test.step('m) a failure and an empty title field are readable in the dark', async () => {
    await waitForToastsToExpire(editor, EDITOR_TOAST);
    await editor.locator('#ed-doc-title').fill('');
    expect(
      await paintedContrast(
        editor,
        { selector: '#ed-doc-title', pseudo: '::placeholder', property: 'color' },
        { selector: '.ed-toolbar', pseudo: null, property: 'background' },
      ),
    ).toBeGreaterThanOrEqual(READABLE_CONTRAST);

    // Exporting one document needs a title a file can be named after; any other is reported, in the
    // toast whose fill is the one colour of the page that is not taken from the surrounding chrome.
    await editor.locator('#ed-doc-title').fill('???');
    await editor.locator('#ed-export').click();
    await editor.locator('#ed-export-doc-html').click();
    const failure = editor.locator(`${EDITOR_TOAST}.ed-toast-error`);
    await expect(failure).toContainText('This title cannot name a file');
    expect(await brightness(editor, '.ed-toast-error', 'background')).toBeLessThan(DARK_BELOW);
    expect(
      await paintedContrast(
        editor,
        { selector: '.ed-toast-error .ed-toast-text', pseudo: null, property: 'color' },
        { selector: '.ed-toast-error', pseudo: null, property: 'background' },
      ),
    ).toBeGreaterThanOrEqual(READABLE_CONTRAST);
    await editor.screenshot({ path: `${ARTIFACT_ROOT}/m1-night-error-toast.png`, fullPage: true });
  });
});

/**
 * The user's report: a ChatGPT diagram whose labels came out near-invisible, its caption cut, and a
 * citation favicon leaking into the prose — plus a picture from another site, which needs a
 * permission the user grants in the editor's Settings.
 */
test('diagrams: a ChatGPT widget arrives readable, its caption apart, no favicon, other-site picture kept', async () => {
  const chat = await openChatPage(run, WIDGET_PAGE);
  const editor = await openEditor(run);

  await test.step('clipping the reply reports the picture that needs permission', async () => {
    await chat.locator(`#${WIDGET_INTRO_ID}`).hover();
    const clipButton = chat.locator(OVERLAY_BUTTON, { hasText: 'Clip' });
    await expect(clipButton).toBeVisible();
    await clipButton.click();
    await expect(chat.locator(CHAT_TOAST, { hasText: SENT_ONE_CLIP })).toBeVisible();
    await expect(
      chat.locator(CHAT_TOAST, {
        hasText: "1 image needs permission — open the editor's Settings → Allow images from other sites.",
      }),
    ).toBeVisible();
    // ChatGPT's dark theme under the overlay: its toasts have to stand out from the page.
    await chat.screenshot({ path: `${ARTIFACT_ROOT}/n1-dark-chat-toasts.png` });
  });

  await test.step('the diagram is an svg block without the baked colour, between its title and caption', async () => {
    await expect(editor.locator(BLOCKS)).toHaveCount(1);
    const workspace = await storedWorkspace(editor);
    const markdown = workspace.docs[0]?.blocks[0]?.markdown;
    if (markdown === undefined) throw new Error('the clip did not reach the workspace');
    const clippedSvg = WIDGET_SVG.replace(' style="color:rgb(237, 237, 237)"', '');
    expect(markdown).toContain(`**${WIDGET_TITLE}**\n\n\`\`\`svg\n${clippedSvg}\n\`\`\`\n\n${WIDGET_CAPTION}`);
    expect(markdown).not.toContain('favicons');
    expect(markdown).toContain(`![${OTHER_SITE_IMAGE_ALT}](${OTHER_SITE_IMAGE_URL})`);

    const block = editor.locator(BLOCKS).first();
    // Its labels paint in currentColor, so it comes as two copies, one per theme; Light shows the
    // light-ink one (the night-ink one is checked once Night shows it).
    await expect(block.locator('.cd-svg img')).toHaveCount(2);
    const drawn = await svgImageFacts(block.locator(`.cd-svg ${LIGHT_INK_COPY}`));
    expect(drawn.isSvgDataUrl).toBe(true);
    expect(drawn.naturalWidth).toBeGreaterThan(0);
    await expect(block.locator('.cd-content > p', { hasText: WIDGET_CAPTION })).toHaveText(WIDGET_CAPTION);
    await expect(block.locator('img[src*="favicon"]')).toHaveCount(0);
    await expect(block.locator(`img[src="${OTHER_SITE_IMAGE_URL}"]`)).toHaveCount(1);
  });

  await test.step('the labels follow the theme: dark ink in Light and on paper, light ink in Night', async () => {
    const block = editor.locator(BLOCKS).first();
    const lightCopy = block.locator(`.cd-svg ${LIGHT_INK_COPY}`);
    const nightCopy = block.locator(`.cd-svg ${NIGHT_INK_COPY}`);
    await expect(nightCopy).toBeHidden();
    expect(await brightness(editor, `${BLOCKS} .cd-svg ${LIGHT_INK_COPY}`, 'backdrop')).toBeGreaterThan(LIGHT_ABOVE);
    expect(await labelInkPixels(lightCopy)).toBeGreaterThan(LABEL_INK_PIXELS);
    await block.scrollIntoViewIfNeeded();
    await editor.screenshot({ path: `${ARTIFACT_ROOT}/n2-diagram-light.png`, fullPage: true });

    // Night shows the copy painted in the night text colour, straight on the dark page: no light
    // sheet under it, and labels exactly as light as the prose around them.
    await editor.locator('#ed-theme').selectOption('dark');
    await expect.poll(() => themeAttribute(editor)).toBe('dark');
    await expect(lightCopy).toBeHidden();
    const nightDrawn = await svgImageFacts(nightCopy);
    expect(nightDrawn.isSvgDataUrl).toBe(true);
    expect(nightDrawn.naturalWidth).toBeGreaterThan(0);
    expect(await brightness(editor, `${BLOCKS} .cd-svg ${NIGHT_INK_COPY}`, 'backdrop')).toBeLessThan(DARK_BELOW);
    expect(await labelInkPixels(nightCopy)).toBeGreaterThan(LABEL_INK_PIXELS);
    await editor.screenshot({ path: `${ARTIFACT_ROOT}/n3-diagram-night.png`, fullPage: true });

    // Paper is light whatever the theme, so print takes the light copy back.
    await editor.emulateMedia({ media: 'print' });
    await expect(nightCopy).toBeHidden();
    await expect(lightCopy).toBeVisible();
    expect(await labelInkPixels(lightCopy)).toBeGreaterThan(LABEL_INK_PIXELS);
    await editor.emulateMedia({ media: 'screen' });
  });

  await test.step('a diagram an older clip holds as a picture, colour baked in, is drawn readable', async () => {
    // What a clip taken before the capture step removed the colour holds: the page's own data URL,
    // glued to its caption. The stored text stays as it is; the editor draws it without the colour.
    await editor.locator('#ed-add-text').click();
    await expect(editor.locator(BLOCKS)).toHaveCount(2);
    const older = editor.locator(BLOCKS).nth(1);
    const olderClip = `![](data:image/svg+xml;charset=utf-8,${encodeURIComponent(WIDGET_SVG)})${WIDGET_CAPTION}`;
    await older.locator('textarea.ed-source').fill(olderClip);
    await older.getByRole('button', { name: 'Finish editing (Ctrl+Enter or Esc)' }).click();
    // Still in Night: the copy on screen is the night-ink one, and its labels read on the dark page.
    await expect(older.locator(DRAWN_PICTURE)).toHaveCount(2);
    await expect(older.locator(`${DRAWN_PICTURE}.cd-light-ink`)).toBeHidden();
    expect(await labelInkPixels(older.locator(`${DRAWN_PICTURE}.cd-night-ink`))).toBeGreaterThan(LABEL_INK_PIXELS);
    await older.scrollIntoViewIfNeeded();
    await editor.screenshot({ path: `${ARTIFACT_ROOT}/n5-older-clip-diagram-night.png` });
  });

  await test.step("the editor's Settings offers the permission the chat tab asked for", async () => {
    await editor.locator('#ed-settings').click();
    await expect(editor.locator('#ed-settings-panel')).toBeVisible();
    await expect(editor.locator('#ed-image-permission')).toHaveText('Allow images from other sites');
    await expect(editor.locator('#ed-image-permission-status')).toContainText('Not allowed');
    await editor.screenshot({ path: `${ARTIFACT_ROOT}/n4-settings-night.png` });
  });
});

/**
 * Ticking parts of two messages sends one clip per message, in conversation order, holding only the
 * ticked parts; the editor's Settings turns the checkboxes off and on in an open chat tab at once.
 */
test('part checkboxes: tick parts of two messages, send them, and switch the feature from Settings', async () => {
  const chat = await openChatPage(run, LEGACY_PAGE);
  const editor = await openEditor(run);
  await chat.bringToFront();

  await test.step('ticking the assistant heading, then the prompt, sends both in conversation order', async () => {
    await expect.poll(() => chat.locator(PART_BOX).count()).toBeGreaterThan(0);
    await expect(chat.locator(ACTION_BAR)).toBeHidden();

    await (
      await boxBeside(chat, {
        anchorSelector: `[data-message-id="${LEGACY_ASSISTANT_MESSAGE_ID}"] h2`,
        boxClass: 'cde-part-box',
      })
    ).check();
    await (
      await boxBeside(chat, { anchorSelector: '[data-message-author-role="user"]', boxClass: 'cde-part-box' })
    ).check();
    await expect(chat.locator(ACTION_BAR)).toBeVisible();
    await expect(chat.locator(ACTION_BAR)).toContainText('2 parts selected');
    await chat.screenshot({ path: `${ARTIFACT_ROOT}/o1-two-parts-ticked.png` });

    await chat.locator(PART_ACTION, { hasText: 'Send to editor' }).click();
    await expect(chat.locator(CHAT_TOAST, { hasText: 'Sent 2 clips to the editor' })).toBeVisible();
    await expect(editor.locator(BLOCKS)).toHaveCount(2);

    const firstDoc = (await storedWorkspace(editor)).docs[0];
    if (firstDoc === undefined) throw new Error('the workspace has no document');
    const blocks = firstDoc.blocks;
    expect(blocks.map((block) => (block.origin.kind === 'chatgpt' ? block.origin.role : 'manual'))).toEqual([
      'user',
      'assistant',
    ]);
    expect(blocks[0]?.markdown).toBe(
      'Explain the reserve price, draw the bid badge, and show the ranking code.',
    );
    expect(blocks[1]?.markdown).toBe('## Badge');

    // Sent parts are unticked, and the bar goes away with them.
    await expect(chat.locator(ACTION_BAR)).toBeHidden();
    for (const box of await chat.locator(PART_BOX).all()) {
      expect(await box.isChecked()).toBe(false);
    }
  });

  await test.step("Settings turns the open tab's checkboxes off and back on", async () => {
    await editor.bringToFront();
    await editor.locator('#ed-settings').click();
    const setting = editor.locator('#ed-setting-part-checkboxes');
    await expect(setting).toBeChecked();
    await setting.uncheck();
    await expect(chat.locator(PART_BOX)).toHaveCount(0);
    expect(await storedValue(editor, 'settings')).toEqual({ chatTools: true, partCheckboxes: false });
    await editor.screenshot({ path: `${ARTIFACT_ROOT}/o2-settings-checkboxes-off.png` });

    await setting.check();
    await expect.poll(() => chat.locator(PART_BOX).count()).toBeGreaterThan(0);
    expect(await storedValue(editor, 'settings')).toEqual({ chatTools: true, partCheckboxes: true });

    // A reload of the editor shows the stored choice, not the first-run one.
    await setting.uncheck();
    await expect(chat.locator(PART_BOX)).toHaveCount(0);
    await editor.reload({ waitUntil: 'domcontentloaded' });
    await expect(editor.locator('#ed-app')).toBeVisible();
    await editor.locator('#ed-settings').click();
    await expect(editor.locator('#ed-setting-part-checkboxes')).not.toBeChecked();
    await editor.locator('#ed-setting-part-checkboxes').check();
    await editor.keyboard.press('Escape');
  });

  await test.step('the ✂ handle hides every clipping tool in its tab, and Settings can start tabs without them', async () => {
    await chat.bringToFront();
    const handle = chat.locator(TOOLS_HANDLE);
    const clipButton = chat.locator(OVERLAY_BUTTON, { hasText: 'Clip' });
    const sendButton = chat.locator(OVERLAY_BUTTON, { hasText: 'Send to editor' });
    await expect.poll(() => chat.locator(PART_BOX).count()).toBeGreaterThan(0);
    await expect(handle).toHaveAttribute('aria-pressed', 'true');
    await expect(handle).toHaveAttribute('title', 'Hide the clipping tools in this tab');

    await handle.click();
    await expect(chat.locator(PART_BOX)).toHaveCount(0);
    await chat.locator(`[data-message-id="${LEGACY_ASSISTANT_MESSAGE_ID}"] h2`).hover();
    await expect(clipButton).toBeHidden();
    await selectFromWordThroughDisplayMath(chat);
    await expect(sendButton).toBeHidden();
    await chat.screenshot({ path: `${ARTIFACT_ROOT}/o3-tools-hidden.png` });

    // Pressing the handle keeps the selection, so its button comes straight back with the tools.
    await handle.click();
    await expect(sendButton).toBeVisible();
    await expect.poll(() => chat.locator(PART_BOX).count()).toBeGreaterThan(0);
    await clearSelection(chat);

    await editor.bringToFront();
    await editor.locator('#ed-settings').click();
    await editor.locator('#ed-setting-chat-tools').uncheck();
    expect(await storedValue(editor, 'settings')).toEqual({ chatTools: false, partCheckboxes: true });
    await expect(handle).toHaveAttribute('aria-pressed', 'false');
    await expect(chat.locator(PART_BOX)).toHaveCount(0);

    // A tab opened now starts without them; its handle shows them there for a while, and only there.
    const other = await openChatPage(run, UNIT_PAGE);
    const otherHandle = other.locator(TOOLS_HANDLE);
    await expect(otherHandle).toHaveAttribute('aria-pressed', 'false');
    await expect(other.locator(PART_BOX)).toHaveCount(0);
    await otherHandle.click();
    await expect.poll(() => other.locator(PART_BOX).count()).toBeGreaterThan(0);
    await expect(chat.locator(PART_BOX)).toHaveCount(0);
    await other.screenshot({ path: `${ARTIFACT_ROOT}/o4-tools-shown-for-a-while.png` });
  });
});

test('reply layouts and select-all: both layouts offer every block, a select-all box ticks one whole reply, the ☑ tab the whole chat', async () => {
  const chat = await openChatPage(run, LAYOUT_PAGE);
  const editor = await openEditor(run);
  await chat.bringToFront();
  const classicReply = `[data-chatgpt-search-message-ids~="${LAYOUT_CLASSIC_MESSAGE_ID}"]`;
  const blocksReply = `[data-chatgpt-search-message-ids~="${LAYOUT_BLOCKS_MESSAGE_ID}"]`;

  await test.step('both layouts get a box per block, and each reply a select-all box clear of them', async () => {
    // Two prompts; the classic reply's two paragraphs, formula and two list items; four blocks.
    await expect(chat.locator(PART_BOX)).toHaveCount(11);
    await expect(chat.locator(RESPONSE_BOX)).toHaveCount(2);
    const layout = await chat.evaluate(() => {
      const root = document.getElementById('chatgpt-clip-editor-overlay')?.shadowRoot;
      if (root === null || root === undefined) throw new Error('the overlay has no open shadow root');
      const visible = (selector: string): DOMRect[] =>
        [...root.querySelectorAll<HTMLInputElement>(selector)]
          .filter((box) => !box.hidden)
          .map((box) => box.getBoundingClientRect());
      const parts = visible('input.cde-part-box');
      const responses = visible('input.cde-response-box');
      let overlaps = 0;
      for (const response of responses) {
        for (const part of parts) {
          const apart =
            response.right <= part.left || part.right <= response.left ||
            response.bottom <= part.top || part.bottom <= response.top;
          if (!apart) overlaps++;
        }
      }
      return { overlaps, responses: responses.length, parts: parts.length };
    });
    expect(layout).toEqual({ overlaps: 0, responses: 2, parts: 11 });
  });

  await test.step('the select-all box ticks the block-layout reply whole, shows mixed, and completes it', async () => {
    const replyBox = await boxBeside(chat, { anchorSelector: blocksReply, boxClass: 'cde-response-box' });
    await replyBox.check();
    await expect(chat.locator(ACTION_BAR)).toContainText('4 parts selected');

    const titleBox = await boxBeside(chat, { anchorSelector: `${blocksReply} h2`, boxClass: 'cde-part-box' });
    await titleBox.uncheck();
    await expect(chat.locator(ACTION_BAR)).toContainText('3 parts selected');
    await expect(replyBox).not.toBeChecked();
    expect(await replyBox.evaluate((box) => (box as HTMLInputElement).indeterminate)).toBe(true);

    // A click on the mixed box completes the reply rather than clearing it.
    await replyBox.click();
    await expect(chat.locator(ACTION_BAR)).toContainText('4 parts selected');
    await expect(replyBox).toBeChecked();
    await expect(titleBox).toBeChecked();
  });

  await test.step('with one classic formula ticked too, both arrive, each formula as display math', async () => {
    await (
      await boxBeside(chat, { anchorSelector: `${classicReply} span[data-math-display]`, boxClass: 'cde-part-box' })
    ).check();
    await expect(chat.locator(ACTION_BAR)).toContainText('5 parts selected');
    await chat.screenshot({ path: `${ARTIFACT_ROOT}/p1-select-all.png` });

    await chat.locator(PART_ACTION, { hasText: 'Send to editor' }).click();
    await expect(chat.locator(CHAT_TOAST, { hasText: 'Sent 2 clips to the editor' })).toBeVisible();
    await expect(editor.locator(BLOCKS)).toHaveCount(2);

    const doc = (await storedWorkspace(editor)).docs[0];
    if (doc === undefined) throw new Error('the workspace has no document');
    const [classic, blocks] = doc.blocks.map((block) => block.markdown);
    if (classic === undefined || blocks === undefined) throw new Error('a clip is missing');
    expect(classic).toBe(`$$\n${LAYOUT_CLASSIC_DISPLAY_TEX}\n$$`);
    expect(blocks.startsWith(LAYOUT_BLOCKS_FIRST_TEXT)).toBe(true);
    expect(blocks.endsWith(LAYOUT_BLOCKS_LAST_TEXT)).toBe(true);
    expect(blocks).toContain(`$$\n${LAYOUT_BLOCKS_DISPLAY_TEX}\n$$`);
    expect(blocks).toMatch(/^## /m);

    // The editor draws both formulas as display math, each on a line of its own.
    await expect(editor.locator(BLOCKS).nth(0).locator('.katex-display')).toHaveCount(1);
    await expect(editor.locator(BLOCKS).nth(1).locator('.katex-display')).toHaveCount(1);
    await editor.bringToFront();
    await editor.screenshot({ path: `${ARTIFACT_ROOT}/p2-editor-after-select-all.png` });
  });

  await test.step('the ☑ tab ticks every part of the chat, a turn far off the screen too, and all four messages arrive', async () => {
    await chat.bringToFront();
    // Push the second turn far below the window: its boxes are no longer drawn.
    await chat.evaluate(() => {
      const turn = document.querySelector('[data-turn-key="turn-12"]');
      if (turn === null) throw new Error('the page has no second turn');
      const spacer = document.createElement('div');
      spacer.style.height = '6000px';
      turn.before(spacer);
      window.scrollTo(0, 0);
    });
    await expect(chat.locator(PART_BOX)).toHaveCount(6);
    await expect(chat.locator(ACTION_BAR)).toBeHidden();

    await chat.locator(CHAT_SELECT).click();
    await expect(chat.locator(ACTION_BAR)).toContainText('11 parts selected');
    await expect(chat.locator(CHAT_TOAST, { hasText: "Could not read this chat's list of messages from ChatGPT" })).toContainText(
      'This page shows no saved chat yet.',
    );
    await chat.screenshot({ path: `${ARTIFACT_ROOT}/p3-whole-chat-ticked.png` });

    // The far reply's boxes come ticked when it is scrolled to.
    await expect(await boxBeside(chat, { anchorSelector: `${blocksReply} h2`, boxClass: 'cde-part-box' })).toBeChecked();
    await expect(await boxBeside(chat, { anchorSelector: blocksReply, boxClass: 'cde-response-box' })).toBeChecked();

    await chat.locator(PART_ACTION, { hasText: 'Send to editor' }).click();
    await expect(chat.locator(CHAT_TOAST, { hasText: 'Sent 4 clips to the editor' })).toBeVisible();
    await expect(editor.locator(BLOCKS)).toHaveCount(6);
    await expect(chat.locator(ACTION_BAR)).toBeHidden();

    const doc = (await storedWorkspace(editor)).docs[0];
    if (doc === undefined) throw new Error('the workspace has no document');
    const whole = doc.blocks.slice(2);
    expect(whole.map((block) => (block.origin.kind === 'chatgpt' ? block.origin.role : 'manual'))).toEqual([
      'user',
      'assistant',
      'user',
      'assistant',
    ]);
    const [firstPrompt, classic, secondPrompt, blocks] = whole.map((block) => block.markdown);
    if (firstPrompt === undefined || classic === undefined || secondPrompt === undefined || blocks === undefined) {
      throw new Error('a clip is missing');
    }
    expect(firstPrompt).toBe('Is the scaling map an automorphism?');
    expect(classic.startsWith('Take the map that scales the first coordinate.')).toBe(true);
    expect(classic).toContain(`$$\n${LAYOUT_CLASSIC_DISPLAY_TEX}\n$$`);
    expect(classic).toContain('It fixes the point at infinity.');
    expect(secondPrompt).toBe('Which invariant survives it?');
    expect(blocks.startsWith(LAYOUT_BLOCKS_FIRST_TEXT)).toBe(true);
    expect(blocks.endsWith(LAYOUT_BLOCKS_LAST_TEXT)).toBe(true);
  });
});

/**
 * ChatGPT keeps only the turns near the screen in its page, draws a turn anew when it comes back, and
 * may be slow to draw one. The ☑ tab still ticks every message of ChatGPT's list of the chat, a tick
 * survives its turn leaving the page, and Send to editor reads the ticked turns that are out of the
 * page. The drawer lists what the page holds, as it always did: reading the whole chat is ☑'s alone.
 */
test('long chats: ☑ ticks a chat kept only partly in the page, ticks survive scrolling, and all of it arrives', async () => {
  const chat = await openChatPage(run, LONG_PAGE);
  const editor = await openEditor(run);
  await chat.bringToFront();
  const scroller = chat.locator('.thread-scroll-container');
  const scrollTop = (): Promise<number> => scroller.evaluate((element) => element.scrollTop);
  const totalParts = LONG_TURNS.reduce((sum, turn) => sum + 1 + turn.paragraphs.length, 0);
  const firstPrompt = `[data-chatgpt-search-message-ids="${longMessageId({ role: 'user', turn: 0 })}"]`;
  const firstReply = `[data-chatgpt-search-message-ids="${longMessageId({ role: 'assistant', turn: 0 })}"]`;

  await test.step('the page holds only the turns in view, and ☑ ticks every part of every turn while ChatGPT is slow, then comes back', async () => {
    await expect.poll(() => chat.locator(PART_BOX).count()).toBeGreaterThan(0);
    expect(await chat.locator('[data-turn-key]').count()).toBeLessThan(LONG_TURNS.length);
    await expect(chat.locator(firstPrompt)).toHaveCount(0);
    const start = await scrollTop();
    const normalMountMs = await scroller.getAttribute('data-cde-mount-ms');
    if (normalMountMs === null) throw new Error('the long chat has no data-cde-mount-ms');
    // A busy machine: ChatGPT puts the turns of a new place into the page seconds after a scroll.
    await scroller.evaluate((element, mountMs) => {
      element.setAttribute('data-cde-mount-ms', mountMs);
    }, String(LONG_BUSY_MOUNT_MS));

    await chat.locator(CHAT_SELECT).click();
    await expect(chat.locator(CHAT_SELECT)).toBeEnabled({ timeout: 100_000 });
    await scroller.evaluate((element, mountMs) => {
      element.setAttribute('data-cde-mount-ms', mountMs);
    }, normalMountMs);
    await expect(chat.locator(ACTION_BAR)).toContainText(`${String(totalParts)} parts selected`);
    // ChatGPT's list was read with the tab's access token, and every message on it was met: ☑ shows
    // what it has to say before it comes back, so a warning would be on screen now.
    expect(run.chatDataRequests.filter((request) => request.url === LONG_CHAT_DATA_URL)).toEqual([
      { url: LONG_CHAT_DATA_URL, authorized: true },
    ]);
    expect(await chat.locator(CHAT_TOAST, { hasText: "Could not read this chat's list" }).count()).toBe(0);
    expect(await chat.locator(CHAT_TOAST, { hasText: 'could not be reached' }).count()).toBe(0);
    expect(Math.abs((await scrollTop()) - start)).toBeLessThanOrEqual(2);
    await expect(chat.locator(firstPrompt)).toHaveCount(0);
  });

  await test.step('the first turn comes back ticked when scrolled to, as new elements; one paragraph is unticked', async () => {
    await scroller.evaluate((element) => {
      element.scrollTop = 0;
    });
    await expect(chat.locator(firstPrompt)).toHaveCount(1);
    await expect(await boxBeside(chat, { anchorSelector: firstPrompt, boxClass: 'cde-part-box' })).toBeChecked();
    await expect(await boxBeside(chat, { anchorSelector: firstReply, boxClass: 'cde-response-box' })).toBeChecked();
    await (
      await boxBeside(chat, { anchorSelector: `${firstReply} p:nth-child(2)`, boxClass: 'cde-part-box' })
    ).uncheck();
    await expect(chat.locator(ACTION_BAR)).toContainText(`${String(totalParts - 1)} parts selected`);
    await chat.screenshot({ path: `${ARTIFACT_ROOT}/q1-long-chat-first-turn-ticked.png` });
  });

  await test.step('from the bottom, Send to editor reads the ticked turns out of the page; every message arrives in order', async () => {
    await scroller.evaluate((element) => {
      element.scrollTop = element.scrollHeight;
    });
    await expect(chat.locator(firstPrompt)).toHaveCount(0);
    await expect(chat.locator(ACTION_BAR)).toContainText(`${String(totalParts - 1)} parts selected`);

    await chat.locator(PART_ACTION, { hasText: 'Send to editor' }).click();
    await expect(
      chat.locator(CHAT_TOAST, { hasText: `Sent ${String(LONG_TURNS.length * 2)} clips to the editor` }),
    ).toBeVisible({ timeout: 30_000 });
    await expect(editor.locator(BLOCKS)).toHaveCount(LONG_TURNS.length * 2);
    await expect(chat.locator(ACTION_BAR)).toBeHidden();

    const doc = (await storedWorkspace(editor)).docs[0];
    if (doc === undefined) throw new Error('the workspace has no document');
    const expected = LONG_TURNS.flatMap((turn, index) => [
      turn.prompt,
      (index === 0 ? turn.paragraphs.filter((_paragraph, at) => at !== 1) : turn.paragraphs).join('\n\n'),
    ]);
    expect(doc.blocks.map((block) => block.markdown)).toEqual(expected);
    expect(doc.blocks.map((block) => (block.origin.kind === 'chatgpt' ? block.origin.messageId : 'manual'))).toEqual(
      LONG_TURNS.flatMap((_turn, turn) => [
        longMessageId({ role: 'user', turn }),
        longMessageId({ role: 'assistant', turn }),
      ]),
    );
  });

  await test.step('the open-tabs drawer lists the messages the page holds, at once, without scrolling the chat or asking ChatGPT for it', async () => {
    // The chat stays on screen, as in a window beside the editor's, where a walk through it could run.
    await chat.bringToFront();
    // Whatever turn ChatGPT was still putting in after Send's walk came back has arrived.
    const mountMs = Number(await scroller.getAttribute('data-cde-mount-ms'));
    if (!Number.isFinite(mountMs)) throw new Error('the long chat has no data-cde-mount-ms');
    await chat.waitForTimeout(mountMs * 2);
    const pageIds = (): Promise<string[]> =>
      scroller
        .locator('[data-chatgpt-search-message-ids]')
        .evaluateAll((units) =>
          units.map((unit) => {
            const ids = unit.getAttribute('data-chatgpt-search-message-ids');
            if (ids === null) throw new Error('a message of the long chat lost its ids');
            return ids;
          }),
        );
    const inPage = await pageIds();
    expect(inPage.length).toBeGreaterThan(0);
    expect(inPage.length).toBeLessThan(LONG_TURNS.length * 2);
    const start = await scrollTop();
    const dataRequests = run.chatDataRequests.length;

    await editor.locator('#ed-open-tabs').click();
    const section = editor.locator('.ed-tab').filter({ hasText: LONG_PAGE.title });
    await expect(section.locator('li.ed-msg')).toHaveCount(inPage.length);
    await expect(section.locator('.ed-tab-error')).toHaveCount(0);
    await section.getByRole('button', { name: 'Add all responses' }).click();
    const replies = inPage.filter((id) => LONG_TURNS.some((_turn, turn) => id === longMessageId({ role: 'assistant', turn })));
    await expect(editor.locator(BLOCKS)).toHaveCount(LONG_TURNS.length * 2 + replies.length);
    const doc = (await storedWorkspace(editor)).docs[0];
    if (doc === undefined) throw new Error('the workspace has no document');
    expect(
      doc.blocks
        .slice(LONG_TURNS.length * 2)
        .map((block) => (block.origin.kind === 'chatgpt' ? block.origin.messageId : 'manual')),
    ).toEqual(replies);
    expect(await pageIds()).toEqual(inPage);
    expect(await scrollTop()).toBe(start);
    expect(run.chatDataRequests).toHaveLength(dataRequests);
    expect(await chat.locator(CHAT_TOAST, { hasText: 'Reading the whole chat' }).count()).toBe(0);
  });
});

/**
 * A reply ChatGPT drew as a card of boxes arrives as a card: no SVG block or source view under its
 * arrows, its first two boxes side by side, its painted box painted with the ink that reads on it.
 */
test('cards: a ChatGPT card arrives laid out as on the page, in Light, in Night and on paper, and resizes', async () => {
  const chat = await openChatPage(run, CARD_PAGE);
  const editor = await openEditor(run);
  const card = editor.locator(`${BLOCKS} .cd-card`);
  const painted = card.locator('.cd-card-painted');
  /** The arrows between the boxes, not the one on the painted box. */
  const arrows = card.locator(':scope > .cd-card-box:not(.cd-card-painted)');

  await test.step('clipping the reply brings its card, stored as fenced divs', async () => {
    await chat.bringToFront();
    await chat.locator(`#${CARD_INTRO_ID}`).hover();
    await chat.locator(OVERLAY_BUTTON, { hasText: 'Clip' }).click();
    await expect(chat.locator(CHAT_TOAST, { hasText: SENT_ONE_CLIP })).toBeVisible();
    await editor.bringToFront();
    await expect(editor.locator(BLOCKS)).toHaveCount(1);
    const markdown = (await storedWorkspace(editor)).docs[0]?.blocks[0]?.markdown;
    if (markdown === undefined) throw new Error('the clip did not reach the workspace');
    expect(markdown.startsWith(`${CARD_INTRO_TEXT}\n\n::::: {.card .border}\n:::: {.grid columns=2}\n`)).toBe(true);
    expect(markdown).toContain(`::: {.box .center .dark fill="${CARD_PAINT_HEX}"}`);
    expect(markdown).not.toContain('```svg');
  });

  await test.step('its first two boxes sit side by side, its arrows are small pictures, with no source view', async () => {
    await expect(card).toBeVisible();
    await expect(editor.locator(`${BLOCKS} .cd-svg, ${BLOCKS} .cd-svg-source`)).toHaveCount(0);
    const firstBoxes = card.locator('.cd-card-grid').first().locator(':scope > .cd-card-box');
    await expect(firstBoxes).toHaveCount(2);
    const [left, right] = await Promise.all([firstBoxes.nth(0).boundingBox(), firstBoxes.nth(1).boundingBox()]);
    if (left === null || right === null) throw new Error('a box of the grid is not laid out');
    expect(Math.abs(left.y - right.y)).toBeLessThan(1);
    expect(right.x).toBeGreaterThanOrEqual(left.x + left.width);
    await expect(firstBoxes.nth(0)).toContainText(CARD_FIRST_BOXES[0]);
    await expect(firstBoxes.nth(1)).toContainText(CARD_FIRST_BOXES[1]);
    // The formula in a shaded box is math, not its source in dollars.
    await expect(card.locator('.cd-card-surface .katex')).toHaveCount(1);
    await expect(card).not.toContainText('$');
    // In Light, each arrow shows its light-ink copy at its own 16 px.
    await expect(arrows.locator(LIGHT_INK_COPY)).toHaveCount(2);
    for (const copy of await arrows.locator(LIGHT_INK_COPY).all()) {
      expect((await svgImageFacts(copy)).naturalWidth).toBe(16);
    }
    await expect(arrows.locator(NIGHT_INK_COPY).first()).toBeHidden();
    // A row's text wraps inside the row, beside its icon, and every icon there keeps its 16 px, the one
    // in the text too.
    const row = card.locator('.cd-card-row');
    await expect(row).toContainText(CARD_ROW_TEXT);
    const rowFacts = await row.evaluate((node: Element, sentence: string) => {
      const label = [...node.children].find((child) => child.textContent !== null && child.textContent.includes(sentence));
      if (label === undefined) throw new Error('the row lost its text');
      const box = node.getBoundingClientRect();
      return { overflow: node.scrollWidth - node.clientWidth, labelRight: label.getBoundingClientRect().right, rowRight: box.right, labelHeight: label.getBoundingClientRect().height };
    }, CARD_ROW_TEXT);
    expect(rowFacts.overflow).toBeLessThanOrEqual(0);
    expect(rowFacts.labelRight).toBeLessThanOrEqual(rowFacts.rowRight);
    expect(rowFacts.labelHeight).toBeGreaterThan(30);
    const rowIcons = await row.locator(LIGHT_INK_COPY).all();
    expect(rowIcons).toHaveLength(2);
    for (const rowIcon of rowIcons) {
      const box = await rowIcon.boundingBox();
      if (box === null) throw new Error('an icon of the row is not laid out');
      expect(box.width).toBe(16);
    }
    // A box outside the card is spaced from what follows it as a paragraph is.
    const alone = editor.locator(`${BLOCKS} .cd-content > .cd-card-box`);
    await expect(alone).toHaveText(CARD_ALONE_TEXT);
    const after = editor.locator(`${BLOCKS} .cd-content > p`, { hasText: CARD_OUTRO_TEXT });
    const [aloneBox, afterBox] = await Promise.all([alone.boundingBox(), after.boundingBox()]);
    if (aloneBox === null || afterBox === null) throw new Error('the box or the paragraph after it is not laid out');
    expect(afterBox.y - (aloneBox.y + aloneBox.height)).toBeGreaterThan(10);
    await card.scrollIntoViewIfNeeded();
    await editor.screenshot({ path: `${ARTIFACT_ROOT}/q1-card-light.png`, fullPage: true });
  });

  await test.step('the painted box keeps its paint and draws in light ink, its icon too, whichever the theme', async () => {
    const paintFacts = (): Promise<{ background: string; color: string; linkColor: string; printColorAdjust: string }> =>
      painted.evaluate((node) => {
        const style = getComputedStyle(node);
        const link = node.querySelector('a');
        if (link === null) throw new Error('the painted box lost its link');
        return { background: style.backgroundColor, color: style.color, linkColor: getComputedStyle(link).color, printColorAdjust: style.printColorAdjust };
      });
    const PAINT = { background: CARD_PAINT_RGB, color: 'rgb(255, 255, 255)', linkColor: 'rgb(255, 255, 255)', printColorAdjust: 'exact' };
    await expect(painted).toContainText(CARD_RESULT_TEXT);
    await expect(painted.locator('a')).toHaveText(CARD_LINK_TEXT);
    expect(await paintFacts()).toEqual(PAINT);
    await expect(painted.locator(NIGHT_INK_COPY)).toBeVisible();
    await expect(painted.locator(LIGHT_INK_COPY)).toBeHidden();

    await editor.locator('#ed-theme').selectOption('dark');
    await expect.poll(() => themeAttribute(editor)).toBe('dark');
    expect(await paintFacts()).toEqual(PAINT);
    await expect(painted.locator(NIGHT_INK_COPY)).toBeVisible();
    await expect(arrows.locator(NIGHT_INK_COPY).first()).toBeVisible();
    await expect(arrows.locator(LIGHT_INK_COPY).first()).toBeHidden();
    expect(await brightness(editor, `${BLOCKS} .cd-card-surface`, 'backdrop')).toBeLessThan(DARK_BELOW);
    await editor.screenshot({ path: `${ARTIFACT_ROOT}/q2-card-night.png`, fullPage: true });

    // Paper is light whatever the theme; the painted box keeps its paint there too.
    await editor.emulateMedia({ media: 'print' });
    expect(await paintFacts()).toEqual(PAINT);
    await expect(arrows.locator(LIGHT_INK_COPY).first()).toBeVisible();
    expect(await brightness(editor, `${BLOCKS} .cd-card-surface`, 'backdrop')).toBeGreaterThan(LIGHT_ABOVE);
    // Backgrounds off, as a print dialog starts: the painted box keeps its paint all the same.
    await editor.pdf({ path: `${ARTIFACT_ROOT}/q3-card-print.pdf`, printBackground: false });
    await editor.emulateMedia({ media: 'screen' });
  });

  await test.step('the corner handle resizes the whole card, and a double-click gives it the full width back', async () => {
    const storedSource = async (): Promise<string> => {
      const markdown = (await storedWorkspace(editor)).docs[0]?.blocks[0]?.markdown;
      if (markdown === undefined) throw new Error('the clip left the workspace');
      return markdown;
    };
    const before = await storedSource();
    const handle = editor.locator('#ed-doc-area .ed-picture-handle');
    await card.getByText(CARD_FIRST_BOXES[0], { exact: true }).hover();
    await expect(handle).toBeVisible();
    const [cardBox, handleBox] = await Promise.all([card.boundingBox(), handle.boundingBox()]);
    if (cardBox === null || handleBox === null) throw new Error('the card or its handle has no box');
    // The handle sits on the card's corner, not on a box or an icon inside it.
    expect(Math.abs(handleBox.x + handleBox.width - (cardBox.x + cardBox.width))).toBeLessThan(1.5);
    expect(Math.abs(handleBox.y + handleBox.height - (cardBox.y + cardBox.height))).toBeLessThan(1.5);

    const column = await card.evaluate((node: Element) => {
      const content = node.parentElement;
      if (content === null) return 0;
      const style = getComputedStyle(content);
      return content.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    });
    expect(Math.abs(cardBox.width - column)).toBeLessThan(1);
    const dx = Math.round(column * 0.6) - cardBox.width;
    const expected = Math.round(((cardBox.width + dx) / column) * 100);
    await editor.mouse.move(handleBox.x + handleBox.width / 2, handleBox.y + handleBox.height / 2);
    await editor.mouse.down();
    await editor.mouse.move(handleBox.x + handleBox.width / 2 + dx, handleBox.y + handleBox.height / 2, { steps: 5 });
    await expect(handle).toHaveText(`${String(expected)}%`);
    await editor.mouse.up();

    await expect.poll(storedSource).toBe(before.replace('::::: {.card .border}', `::::: {.card .border width=${String(expected)}%}`));
    const drawnWidth = async (): Promise<number> => card.evaluate((node: Element) => node.getBoundingClientRect().width);
    expect(Math.abs((await drawnWidth()) - (column * expected) / 100)).toBeLessThan(1);
    // Its boxes still sit side by side in the narrower card.
    const firstBoxes = card.locator('.cd-card-grid').first().locator(':scope > .cd-card-box');
    const [left, right] = await Promise.all([firstBoxes.nth(0).boundingBox(), firstBoxes.nth(1).boundingBox()]);
    if (left === null || right === null) throw new Error('a box of the grid is not laid out');
    expect(Math.abs(left.y - right.y)).toBeLessThan(1);
    await editor.screenshot({ path: `${ARTIFACT_ROOT}/q4-card-resized.png`, fullPage: true });
    // Grabbing the handle focused it, and it follows the redrawn card.
    await expect(handle).toBeFocused();

    // The exported file draws the card at the same share of its column, frame and padding included.
    await downloadExport(editor, { menuItemId: 'ed-export-doc-html', saveAs: exported.cardHtml });
    const reader = await run.context.newPage();
    await reader.goto(`file://${exported.cardHtml}`, { waitUntil: 'load' });
    const share = await reader.locator('.cd-card').evaluate((node: Element) => {
      const content = node.parentElement;
      if (content === null) throw new Error('the exported card has no column');
      const style = getComputedStyle(content);
      return node.getBoundingClientRect().width / (content.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight));
    });
    expect(Math.abs(share - expected / 100)).toBeLessThan(0.005);
    await reader.close();
    await editor.bringToFront();

    await card.getByText(CARD_FIRST_BOXES[0], { exact: true }).hover();
    await expect(handle).toBeVisible();
    await handle.dblclick();
    await expect.poll(storedSource).toBe(before);
    expect(Math.abs((await drawnWidth()) - column)).toBeLessThan(1);
  });

  await test.step("a row's own picture is a share of the row: its handle writes that share, and the row keeps its text inside", async () => {
    const storedSource = async (): Promise<string> => {
      const markdown = (await storedWorkspace(editor)).docs[0]?.blocks[0]?.markdown;
      if (markdown === undefined) throw new Error('the clip left the workspace');
      return markdown;
    };
    const rowFacts = (row: Locator): Promise<{ width: number; overflow: number; lastRight: number; right: number }> =>
      row.evaluate((node: Element) => {
        const style = getComputedStyle(node);
        const last = node.lastElementChild;
        if (last === null) throw new Error('the row is empty');
        return {
          width: node.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight),
          overflow: node.scrollWidth - node.clientWidth,
          lastRight: last.getBoundingClientRect().right,
          right: node.getBoundingClientRect().right - parseFloat(style.paddingRight),
        };
      });
    const before = await storedSource();
    const row = card.locator('.cd-card-row');
    // The copy of the icon on screen, whichever theme the story left on.
    const icon = row.locator(':scope > .cd-card-picture > img:visible');
    await expect(icon).toHaveCount(1);
    const handle = editor.locator('#ed-doc-area .ed-picture-handle');
    // The handle comes up over a picture this small, so the pointer is moved without waiting for the
    // icon to be the topmost element under it.
    await icon.hover({ force: true });
    await expect(handle).toBeVisible();
    const [iconBox, handleBox] = await Promise.all([icon.boundingBox(), handle.boundingBox()]);
    if (iconBox === null || handleBox === null) throw new Error('the icon or its handle has no box');
    const { width: rowWidth } = await rowFacts(row);
    const dx = Math.round(rowWidth * 0.2) - iconBox.width;
    const expected = Math.round(((iconBox.width + dx) / rowWidth) * 100);
    await editor.mouse.move(handleBox.x + handleBox.width / 2, handleBox.y + handleBox.height / 2);
    await editor.mouse.down();
    await editor.mouse.move(handleBox.x + handleBox.width / 2 + dx, handleBox.y + handleBox.height / 2, { steps: 5 });
    await expect(handle).toHaveText(`${String(expected)}%`);
    await editor.mouse.up();
    const attribute = `{width=${String(expected)}%}`;
    await expect.poll(storedSource).toContain(attribute);
    expect((await storedSource()).replace(attribute, '')).toBe(before);
    // Drawn at that share of the row, its text still beside it inside the row.
    const drawn = await icon.boundingBox();
    if (drawn === null) throw new Error('the resized icon is not laid out');
    expect(Math.abs(drawn.width - (rowWidth * expected) / 100)).toBeLessThan(1);
    const resized = await rowFacts(row);
    expect(resized.overflow).toBeLessThanOrEqual(0);
    expect(resized.lastRight).toBeLessThanOrEqual(resized.right + 0.5);
    await icon.hover({ force: true });
    await expect(handle).toBeVisible();
    await handle.dblclick();
    await expect.poll(storedSource).toBe(before);
    await expect.poll(async () => (await icon.boundingBox())?.width).toBe(16);

    // Pictures in rows of a block of their own: one wider than the row, alone and in a line of text,
    // drawn no wider than it; a linked picture and a drawing at their share of the row, the drawing's
    // source kept out of the row; and a picture the row squeezes below its share, whose arrow key steps
    // from the share its Markdown gives it.
    const svgUri = (svg: string): string => `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
    const wideDrawing = svgUri('<svg xmlns="http://www.w3.org/2000/svg" width="900" height="60"><rect width="900" height="60" fill="#888"/></svg>');
    const smallDrawing = '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16" fill="#48d"/></svg>';
    await editor.locator('#ed-add-text').click();
    const rowsBlock = editor.locator(BLOCKS).last();
    await rowsBlock
      .locator('textarea.ed-source')
      .fill(
        [
          `::: {.row}\n![wide](${wideDrawing})\n\nText beside a very wide picture.\n:::`,
          `::: {.row}\nAn icon ![wide](${wideDrawing}) in text\n\nText beside it.\n:::`,
          `::: {.row}\n[![linked](${svgUri(smallDrawing)}){width=20%}](https://example.com/)\n\nText beside a linked picture.\n:::`,
          `::: {.row}\n\`\`\`svg {width=20%}\n${smallDrawing}\n\`\`\`\n\nText beside a drawing.\n:::`,
          `::: {.row}\n![squeezed](${wideDrawing}){width=100%}\n\nSupercalifragilistic expialidocious text\n\nAnother pneumonoultramicroscopic part\n:::`,
        ].join('\n\n'),
      );
    await rowsBlock.getByRole('button', { name: 'Finish editing (Ctrl+Enter or Esc)' }).click();
    const rows = rowsBlock.locator('.cd-card-row');
    await expect(rows).toHaveCount(5);
    const drawnIn = async (row: Locator): Promise<{ picture: number; row: { width: number; overflow: number; lastRight: number; right: number } }> => {
      const picture = row.locator('img:visible');
      await expect(picture).toHaveCount(1);
      const box = await picture.boundingBox();
      if (box === null) throw new Error('a picture of a row is not laid out');
      return { picture: box.width, row: await rowFacts(row) };
    };
    for (const at of [0, 1]) {
      const wide = await drawnIn(rows.nth(at));
      expect(wide.row.overflow).toBeLessThanOrEqual(0);
      expect(wide.picture).toBeLessThanOrEqual(wide.row.width);
      expect(wide.row.lastRight).toBeLessThanOrEqual(wide.row.right + 0.5);
    }
    for (const at of [2, 3]) {
      const shared = await drawnIn(rows.nth(at));
      expect(Math.abs(shared.picture - shared.row.width * 0.2)).toBeLessThan(1);
    }
    await expect(rows.nth(3).locator('.cd-svg-source')).toBeHidden();
    const squeezed = await drawnIn(rows.nth(4));
    expect(squeezed.picture).toBeLessThan(squeezed.row.width * 0.9);
    const rowsSource = async (): Promise<string> => {
      const markdown = (await storedWorkspace(editor)).docs[0]?.blocks.at(-1)?.markdown;
      if (markdown === undefined) throw new Error('the block of rows left the workspace');
      return markdown;
    };
    await rows.nth(4).locator('img:visible').hover({ force: true });
    await expect(handle).toBeVisible();
    await handle.focus();
    await editor.keyboard.press('ArrowLeft');
    await expect.poll(rowsSource).toContain(`![squeezed](${wideDrawing}){width=95%}`);
  });
});

function profileNameFor(testTitle: string): string {
  const name = testTitle.replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
  if (name.length === 0) throw new Error(`no profile name can be built from "${testTitle}"`);
  return name;
}

/** The editor page, opened the way the toolbar button opens it: by its extension URL. */
async function openEditor(extension: ExtensionRun): Promise<Page> {
  const page = await extension.context.newPage();
  await page.goto(extension.editorUrl, { waitUntil: 'domcontentloaded' });
  await expect(page.locator('#ed-app')).toBeVisible();
  return page;
}

/** Selects from the middle of the first paragraph to the end of the display formula below it. */
async function selectFromWordThroughDisplayMath(chat: Page): Promise<void> {
  await chat.evaluate(
    (input: { paragraphId: string; word: string }) => {
      const paragraph = document.getElementById(input.paragraphId);
      if (paragraph === null) throw new Error(`the page has no #${input.paragraphId}`);
      const start = paragraph.firstChild;
      if (start === null || start.nodeType !== Node.TEXT_NODE) {
        throw new Error('the paragraph does not start with a text node');
      }
      const text = start.textContent;
      if (text === null) throw new Error('the first text node of the paragraph is empty');
      const at = text.indexOf(input.word);
      if (at === -1) throw new Error(`"${input.word}" is not in the first text node`);
      const display = document.querySelector('.katex-display');
      if (display === null) throw new Error('the page has no display math');
      const range = document.createRange();
      range.setStart(start, at);
      range.setEndAfter(display);
      const selection = window.getSelection();
      if (selection === null) throw new Error('this page has no selection object');
      selection.removeAllRanges();
      selection.addRange(range);
    },
    { paragraphId: LEGACY_PARAGRAPH_ID, word: LEGACY_SELECTION_WORD },
  );
}

async function clearSelection(chat: Page): Promise<void> {
  await chat.evaluate(() => {
    const selection = window.getSelection();
    if (selection === null) throw new Error('this page has no selection object');
    selection.removeAllRanges();
  });
}

/** Bytes of a PDF Chromium wrote, so an empty or missing file cannot pass as "printed". */
function pdfSize(path: string): number {
  const bytes = readFileSync(path);
  if (bytes.subarray(0, 5).toString('latin1') !== '%PDF-') {
    throw new Error(`${path} does not start with the PDF signature`);
  }
  return bytes.length;
}

/** The height the browser laid an element out at, in CSS pixels. */
async function boxHeight(element: Locator): Promise<number> {
  return element.evaluate((node: Element) => node.getBoundingClientRect().height);
}

/** The computed `display` of an element under whatever media the page is emulating. */
async function displayOf(element: ReturnType<Page['locator']>): Promise<string> {
  return element.evaluate((node: Element) => getComputedStyle(node).display);
}

/** What the theme control last put on the root element: "system", "light" or "dark". */
async function themeAttribute(page: Page): Promise<string | null> {
  return page.evaluate(() => document.documentElement.getAttribute('data-theme'));
}

/**
 * How bright the browser painted one property of the first `selector` match, on a scale from 0
 * (black) to 1 (white). Reading it back from the resolved colour is what makes a step's claim about
 * the theme a claim about the page rather than about the name of a custom property.
 */
async function brightness(
  page: Page,
  selector: string,
  property: 'color' | 'background' | 'backdrop',
): Promise<number> {
  if (property === 'backdrop') return brightnessOf(await backdropOf(page.locator(selector).first()));
  return brightnessOf(await paintedColour(page, { selector, pseudo: null, property }));
}

/**
 * The colour actually painted behind an element: its own fill, or that of the nearest ancestor
 * with one. A see-through fill on the way would need blending this does not model, so it fails.
 */
async function backdropOf(element: Locator): Promise<string> {
  await expect(element).toHaveCount(1);
  return element.evaluate(async (node: Element) => {
    // A block that just arrived fades its highlight out over 1.8s; read the page once it settles.
    // Only animations that end are waited for: an endless one fails here instead of hanging.
    const running: Animation[] = [];
    for (let at: Element | null = node; at !== null; at = at.parentElement) {
      for (const animation of at.getAnimations()) {
        const effect = animation.effect;
        if (effect !== null && effect.getComputedTiming().endTime === Number.POSITIVE_INFINITY) {
          throw new Error('an endless animation runs behind the element');
        }
        running.push(animation);
      }
    }
    await Promise.all(running.map((animation) => animation.finished));
    for (let at: Element | null = node; at !== null; at = at.parentElement) {
      const fill = getComputedStyle(at).backgroundColor;
      const alpha = /^rgba\([^)]*[,/]\s*([\d.]+)\)$/.exec(fill);
      if (alpha === null) return fill;
      if (Number(alpha[1]) === 0) continue;
      throw new Error(`a see-through fill ${fill} sits behind the element`);
    }
    throw new Error('nothing behind the element is filled');
  });
}

/** One colour of one element, or of one of its pseudo-elements, as the browser resolved it. */
type ColourReading = {
  selector: string;
  /** A pseudo-element such as `::placeholder`, or null for the element itself. */
  pseudo: string | null;
  property: 'color' | 'background';
};

async function paintedColour(page: Page, reading: ColourReading): Promise<string> {
  const element = page.locator(reading.selector).first();
  await expect(element).toHaveCount(1);
  return element.evaluate((node: Element, which: ColourReading) => {
    const style = getComputedStyle(node, which.pseudo);
    return which.property === 'color' ? style.color : style.backgroundColor;
  }, reading);
}

/**
 * The WCAG contrast, from 1 to 21, between two colours the browser actually painted. Both have to
 * be opaque, so each reading says what the other one is really sitting on.
 */
async function paintedContrast(
  page: Page,
  front: ColourReading,
  back: ColourReading,
): Promise<number> {
  const [frontLuminance, backLuminance] = [
    relativeLuminanceOf(await paintedColour(page, front)),
    relativeLuminanceOf(await paintedColour(page, back)),
  ];
  const lighter = Math.max(frontLuminance, backLuminance);
  const darker = Math.min(frontLuminance, backLuminance);
  return (lighter + 0.05) / (darker + 0.05);
}

/** The brightness of a resolved `rgb()` / `rgba()` colour, by the usual luminance weights. */
function brightnessOf(colour: string): number {
  const [red, green, blue] = channelsOf(colour);
  return (0.2126 * red + 0.7152 * green + 0.0722 * blue) / 255;
}

/** The WCAG relative luminance of a resolved colour: the same weights over linear channels. */
function relativeLuminanceOf(colour: string): number {
  const [red, green, blue] = channelsOf(colour).map((channel) => {
    const unit = channel / 255;
    return unit <= 0.03928 ? unit / 12.92 : ((unit + 0.055) / 1.055) ** 2.4;
  });
  if (red === undefined || green === undefined || blue === undefined) {
    throw new Error(`"${colour}" does not hold three colour channels`);
  }
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

/** The three channels of a resolved `rgb()` / `rgba()` colour, 0 to 255. */
function channelsOf(colour: string): [number, number, number] {
  const inside = /^rgba?\(([^)]+)\)$/.exec(colour);
  const channels = inside === null ? null : inside[1];
  if (channels === undefined || channels === null) {
    throw new Error(`"${colour}" is not a resolved rgb() or rgba() colour`);
  }
  const [red, green, blue, alpha] = channels
    .split(/[\s,/]+/)
    .filter((part) => part.length > 0)
    .map((part) => Number(part));
  if (red === undefined || green === undefined || blue === undefined) {
    throw new Error(`"${colour}" does not hold three colour channels`);
  }
  if (alpha !== undefined && alpha !== 1) {
    // A see-through colour says nothing on its own: the test has to look at what is behind it.
    throw new Error(`"${colour}" is not opaque`);
  }
  return [red, green, blue];
}

/** The editor page in the dark: its canvas, the paper the document sits on, and the text on it. */
async function assertEditorLooksDark(editor: Page): Promise<void> {
  expect(await brightness(editor, 'html', 'background')).toBeLessThan(DARK_BELOW);
  expect(await brightness(editor, 'body', 'background')).toBeLessThan(DARK_BELOW);
  expect(await brightness(editor, '.ed-doc-area > .cd-doc', 'background')).toBeLessThan(DARK_BELOW);
  expect(await brightness(editor, '#ed-doc-area .cd-content', 'color')).toBeGreaterThan(LIGHT_ABOVE);
  expect(await brightness(editor, '#ed-doc-area .katex .mord', 'color')).toBeGreaterThan(LIGHT_ABOVE);
  // A drawing keeps a light sheet under it so black strokes stay visible — the one from an `svg`
  // block, and the one a Markdown image brings, which is the shape a clipped picture arrives in.
  const drawn = await svgImageFacts(editor.locator('.cd-svg img').first());
  expect(drawn.naturalWidth).toBeGreaterThan(0);
  expect(await brightness(editor, '.cd-svg img', 'background')).toBeGreaterThan(LIGHT_ABOVE);
  const written = await svgImageFacts(editor.locator(DRAWN_PICTURE).first());
  expect(written.naturalWidth).toBeGreaterThan(0);
  expect(await brightness(editor, DRAWN_PICTURE, 'background')).toBeGreaterThan(LIGHT_ABOVE);
}

/**
 * Ticks the checkbox drawn beside one part of the chat page: the visible box whose middle lies within
 * the part's own box, nearest its top edge. Boxes are placed on the next frame after a scroll, so the
 * search is polled until one is there (and fails after the poll's timeout if none ever is).
 */
/**
 * The overlay box drawn beside an element of the chat page: of the boxes of the given kind on
 * screen, the one level with the element and nearest its top — a part's own box, or the select-all
 * box of a whole reply. Polls until the overlay has drawn it.
 */
async function boxBeside(
  chat: Page,
  input: { anchorSelector: string; boxClass: 'cde-part-box' | 'cde-response-box' },
): Promise<Locator> {
  await chat.locator(input.anchorSelector).scrollIntoViewIfNeeded();
  const indexBeside = (): Promise<number> =>
    chat.evaluate((args: { anchorSelector: string; boxClass: string }) => {
      const anchor = document.querySelector(args.anchorSelector);
      if (anchor === null) throw new Error(`the page has no ${args.anchorSelector}`);
      const root = document.getElementById('chatgpt-clip-editor-overlay')?.shadowRoot;
      if (root === null || root === undefined) throw new Error('the overlay has no open shadow root');
      const rect = anchor.getBoundingClientRect();
      let best = -1;
      let bestDistance = Number.POSITIVE_INFINITY;
      for (const [at, box] of [...root.querySelectorAll<HTMLInputElement>(`input.${args.boxClass}`)].entries()) {
        if (box.hidden) continue;
        const spot = box.getBoundingClientRect();
        const middle = spot.top + spot.height / 2;
        if (middle < rect.top || middle > rect.bottom) continue;
        const distance = Math.abs(spot.top - rect.top);
        if (distance < bestDistance) {
          best = at;
          bestDistance = distance;
        }
      }
      return best;
    }, input);
  await expect.poll(indexBeside).not.toBe(-1);
  return chat.locator(`#chatgpt-clip-editor-overlay input.${input.boxClass}`).nth(await indexBeside());
}

/**
 * How many pixels of the diagram's first label stand out from what the picture sits on. The
 * picture is painted at its viewBox size onto the colour the page actually paints behind it, then
 * every pixel of its first box, where only the label "x = 1" is drawn, with at least INK_CONTRAST
 * against that colour counts as ink. A label in the colour of its backdrop leaves none.
 */
async function labelInkPixels(image: Locator): Promise<number> {
  await expect(image).toBeVisible();
  const backdrop = await backdropOf(image);
  return image.evaluate(
    async (
      node: Element,
      input: {
        viewBox: { width: number; height: number };
        label: { x: number; y: number; width: number; height: number };
        backdrop: string;
        backdropLuminance: number;
        inkContrast: number;
      },
    ) => {
      const element = node as HTMLImageElement;
      await element.decode();
      const canvas = document.createElement('canvas');
      canvas.width = input.viewBox.width;
      canvas.height = input.viewBox.height;
      const context = canvas.getContext('2d');
      if (context === null) throw new Error('no 2d canvas context');
      context.fillStyle = input.backdrop;
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.drawImage(element, 0, 0, canvas.width, canvas.height);
      const pixels = context.getImageData(input.label.x, input.label.y, input.label.width, input.label.height).data;
      const linear = (channel: number | undefined): number => {
        if (channel === undefined) throw new Error('the canvas returned a short pixel row');
        const value = channel / 255;
        return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
      };
      let ink = 0;
      for (let at = 0; at < pixels.length; at += 4) {
        const luminance =
          0.2126 * linear(pixels[at]) + 0.7152 * linear(pixels[at + 1]) + 0.0722 * linear(pixels[at + 2]);
        const lighter = Math.max(luminance, input.backdropLuminance);
        const darker = Math.min(luminance, input.backdropLuminance);
        if ((lighter + 0.05) / (darker + 0.05) >= input.inkContrast) ink += 1;
      }
      return ink;
    },
    {
      viewBox: WIDGET_VIEWBOX,
      label: WIDGET_FIRST_LABEL_BOX,
      backdrop,
      backdropLuminance: relativeLuminanceOf(backdrop),
      inkContrast: INK_CONTRAST,
    },
  );
}

/** What the extension keeps under `key` in chrome.storage.local. */
async function storedValue(editor: Page, key: string): Promise<unknown> {
  return editor.evaluate(async (wanted: string) => {
    const api = globalThis as unknown as {
      chrome: { storage: { local: { get(key: string): Promise<Record<string, unknown>> } } };
    };
    return (await api.chrome.storage.local.get(wanted))[wanted];
  }, key);
}

async function waitForToastsToExpire(page: Page, selector: string): Promise<void> {
  await expect(page.locator(selector)).toHaveCount(0, { timeout: TOAST_EXPIRY_TIMEOUT_MS });
}

/** Decodes the picture in the browser: a drawn SVG has a natural size, a broken one has none. */
async function svgImageFacts(image: ReturnType<Page['locator']>): Promise<{
  naturalWidth: number;
  naturalHeight: number;
  complete: boolean;
  isSvgDataUrl: boolean;
}> {
  await expect(image).toBeVisible();
  return image.evaluate(async (node: Element) => {
    const element = node as HTMLImageElement;
    await element.decode();
    return {
      naturalWidth: element.naturalWidth,
      naturalHeight: element.naturalHeight,
      complete: element.complete,
      isSvgDataUrl: element.src.startsWith('data:image/svg+xml;base64,'),
    };
  });
}

async function downloadExport(
  editor: Page,
  input: { menuItemId: string; saveAs: string },
): Promise<string> {
  await editor.locator('#ed-export').click();
  const menuItem = editor.locator(`#${input.menuItemId}`);
  await expect(menuItem).toBeVisible();
  const started = editor.waitForEvent('download');
  await menuItem.click();
  const download = await started;
  await download.saveAs(input.saveAs);
  return download.suggestedFilename();
}

async function zipEntryBytes(zip: JSZip, name: string): Promise<Uint8Array> {
  const entry = zip.file(name);
  if (entry === null) throw new Error(`the archive has no ${name}`);
  return entry.async('uint8array');
}

/** A PNG's size, from its IHDR chunk: width and height as 4-byte big-endian numbers at 16 and 20. */
function pngSize(bytes: Uint8Array): { width: number; height: number } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return { width: view.getUint32(16), height: view.getUint32(20) };
}

async function zipEntryText(zip: JSZip, name: string): Promise<string> {
  const entry = zip.file(name);
  if (entry === null) throw new Error(`the archive has no ${name}`);
  return entry.async('string');
}

async function storedWorkspace(editor: Page): Promise<StoredWorkspace> {
  return editor.evaluate(async () => {
    const api = globalThis as unknown as {
      chrome: { storage: { local: { get(key: string): Promise<Record<string, unknown>> } } };
    };
    const stored = await api.chrome.storage.local.get('workspace');
    const workspace = stored['workspace'];
    if (workspace === undefined) throw new Error('chrome.storage.local holds no workspace');
    return workspace as StoredWorkspace;
  });
}
