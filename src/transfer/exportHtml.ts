/**
 * Standalone HTML export: one file that renders every document offline, prints cleanly, and carries
 * the workspace JSON so the same file can be imported again (see ./importFile.ts).
 *
 * The file contains no executable script and no external resource: the CSS the caller passes in is
 * inlined, and the only <script> is the inert `application/json` data island. Its root element says
 * `data-theme="system"`, so the document.css palettes follow the reader's OS and print light, and its
 * body names the document width the editor showed, so text runs as wide on screen as it did there.
 */

import type { Doc, DocumentWidth, Workspace } from '../model';
import { renderDocumentHtml } from '../render/document';
import { escapeHtml } from '../render/markdown';

/** The CSS the exported file inlines. The caller reads it (in the editor: from the extension bundle). */
export type ExportAssets = { documentCss: string; katexCss: string };

/** id of the <script type="application/json"> element that holds the workspace of an exported file. */
export const EMBEDDED_DATA_ID = 'chatgpt-clip-editor-data';

/** Documented start of `renderDocumentHtml` output; the anchor id is inserted right after it. */
const ARTICLE_PREFIX = '<article class="cd-doc"';

/**
 * Keeps exported names short enough for every file system, archive tool and download dialog: at most
 * 80 characters, and at most 200 bytes once encoded, which is what a file system actually counts
 * (the usual limit is 255) and what a title of emoji or CJK characters can otherwise blow past.
 */
const MAX_FILE_NAME_LENGTH = 80;
const MAX_FILE_NAME_BYTES = 200;
const FILE_NAME_ENCODER = new TextEncoder();

/**
 * What one standalone file holds: every document of `workspace`, under `title`, styled by `assets`,
 * its text as wide on screen as `documentWidth` says (see static/document.css).
 */
export type StandaloneHtmlInput = { workspace: Workspace; title: string; assets: ExportAssets; documentWidth: DocumentWidth };

export function buildStandaloneHtml(input: StandaloneHtmlInput): string {
  const { workspace, title, assets } = input;
  rejectStyleEnd(assets.documentCss, 'documentCss');
  rejectStyleEnd(assets.katexCss, 'katexCss');
  const parts = [
    '<!DOCTYPE html>',
    // The file carries no script, so its theme cannot be chosen in it: `system` is what makes the
    // night palette of document.css follow the reader's own OS on screen. Print stays light.
    '<html data-theme="system">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${escapeHtml(title)}</title>`,
    '<style>',
    assets.documentCss,
    assets.katexCss,
    '</style>',
    '</head>',
    `<body data-doc-width="${input.documentWidth}">`,
  ];
  if (workspace.docs.length > 1) parts.push(tableOfContents(workspace.docs));
  for (const doc of workspace.docs) parts.push(anchoredDocument(doc));
  parts.push(
    `<script type="application/json" id="${EMBEDDED_DATA_ID}">`,
    embeddedWorkspaceJson(workspace),
    '</script>',
    '</body>',
    '</html>',
    '',
  );
  return parts.join('\n');
}

/**
 * A file name for `title`, without the extension. Throws when the title holds nothing a file name can
 * keep, so each caller decides what to put in its place.
 */
export function safeFileName(title: string): string {
  const stripped = title
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[/\\:*?"<>|]/g, '')
    .replace(/\s+/g, ' ');
  const name = trimDotsAndSpaces(cutToLimits(trimDotsAndSpaces(stripped)));
  if (name.length === 0) {
    throw new Error(
      `the title ${JSON.stringify(title)} is empty once the characters a file name cannot hold are removed`,
    );
  }
  return name;
}

function trimDotsAndSpaces(text: string): string {
  return text.replace(/^[.\s]+/, '').replace(/[.\s]+$/, '');
}

/**
 * Cuts a name to both limits, one whole character at a time.
 *
 * Iterating the string yields code points, so an astral character — an emoji in a title — is never
 * cut in half: half of one is a lone surrogate, which no file system and no ZIP entry name can hold.
 */
function cutToLimits(text: string): string {
  let characters = 0;
  let bytes = 0;
  let out = '';
  for (const character of text) {
    if (characters === MAX_FILE_NAME_LENGTH) return out;
    const size = FILE_NAME_ENCODER.encode(character).length;
    if (bytes + size > MAX_FILE_NAME_BYTES) return out;
    characters += 1;
    bytes += size;
    out += character;
  }
  return out;
}

/**
 * `renderDocumentHtml` renders `<article class="cd-doc">…`; the anchor id goes on that article rather
 * than on a wrapper so that the print rule `.cd-doc + .cd-doc` in document.css keeps matching.
 */
function anchoredDocument(doc: Doc): string {
  const html = renderDocumentHtml(doc).trim();
  if (!html.startsWith(ARTICLE_PREFIX)) {
    throw new Error(
      `renderDocumentHtml for document "${doc.id}" did not start with ${ARTICLE_PREFIX}, so the export cannot give it the anchor the table of contents links to`,
    );
  }
  return `${ARTICLE_PREFIX} id="${escapeHtml(anchorId(doc.id))}"${html.slice(ARTICLE_PREFIX.length)}`;
}

function tableOfContents(docs: readonly Doc[]): string {
  const items = docs.map((doc) => {
    // A document with no title would otherwise become a link with nothing to click on.
    const label = doc.title.trim().length === 0 ? '(untitled document)' : doc.title;
    return `<li><a href="#${encodeURIComponent(anchorId(doc.id))}">${escapeHtml(label)}</a></li>`;
  });
  return `<nav class="cd-toc"><h2 class="cd-toc-title">Contents</h2><ol class="cd-toc-list">${items.join('')}</ol></nav>`;
}

function anchorId(docId: string): string {
  return `doc-${docId}`;
}

/**
 * JSON for the data island. Every `<` is written as the JSON escape \u003c, so no content — a block
 * whose markdown holds `</script>` included — can close the script element. U+2028 and U+2029 are
 * escaped as well: both are legal inside a JSON string but count as line terminators in JavaScript
 * source before ES2019, so an unescaped one would break a consumer that reads this island as script.
 */
function embeddedWorkspaceJson(workspace: Workspace): string {
  return JSON.stringify(workspace)
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function rejectStyleEnd(css: string, name: string): void {
  if (/<\/style/i.test(css)) {
    throw new Error(`${name} contains "</style", which would end the <style> element of the exported file`);
  }
}
