/**
 * One whole document as HTML: the shape the editor's print view and the standalone HTML export
 * both rely on. It holds the blocks alone: the title names a document, it is not part of its text.
 * Blocks side by side (see `docRows`) share one `.cd-row`; a whole group beside something stands in it
 * as one `.cd-column` holding its own blocks and rows, and a group on a line of its own has no element
 * at all. The look of every class used here lives in static/document.css.
 */

import type { BlockRun, Doc } from '../model';
import { docRows } from '../model';
import { renderMarkdown } from './markdown';

export function renderDocumentHtml(doc: Doc): string {
  const blocksOf = (run: BlockRun): string[] =>
    doc.blocks
      .slice(run.start, run.end + 1)
      .map((block) => `<div class="cd-block"><div class="cd-content">${renderMarkdown(block.markdown)}</div></div>`);
  const parts = ['<article class="cd-doc">'];
  for (const row of docRows(doc.blocks)) {
    const columns = row.items.map((item) => {
      const itemRows = item.rows.map((itemRow) => rowHtml(blocksOf(itemRow))).join('\n');
      return item.groupId !== null && row.items.length > 1 ? `<div class="cd-column">\n${itemRows}\n</div>` : itemRows;
    });
    parts.push(rowHtml(columns));
  }
  parts.push('</article>');
  return parts.join('\n');
}

/** One column alone on its line as it is, or columns side by side in a `.cd-row`. */
function rowHtml(columns: readonly string[]): string {
  return columns.length === 1 ? columns.join('') : `<div class="cd-row">\n${columns.join('\n')}\n</div>`;
}
