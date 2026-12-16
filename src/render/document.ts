/**
 * One whole document as HTML: the shape the editor's print view and the standalone HTML export
 * both rely on. It holds the blocks alone: the title names a document, it is not part of its text.
 * Blocks side by side (see `blockRows`) share one `.cd-row`. The look of every class used here lives
 * in static/document.css.
 */

import type { Doc } from '../model';
import { blockRows } from '../model';
import { renderMarkdown } from './markdown';

export function renderDocumentHtml(doc: Doc): string {
  const parts = ['<article class="cd-doc">'];
  for (const row of blockRows(doc.blocks)) {
    const blocks = doc.blocks
      .slice(row.start, row.end + 1)
      .map((block) => `<div class="cd-block"><div class="cd-content">${renderMarkdown(block.markdown)}</div></div>`);
    parts.push(blocks.length === 1 ? blocks.join('') : `<div class="cd-row">\n${blocks.join('\n')}\n</div>`);
  }
  parts.push('</article>');
  return parts.join('\n');
}
