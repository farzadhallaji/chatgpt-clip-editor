/**
 * A document as one Markdown file: the Markdown of every block as the editor holds it, without the
 * document's title — the same file the ZIP export writes per document. Pictures stay `data:` pictures
 * inside it, `{width=NN%}` stays as written (Pandoc reads it too), and blocks or whole groups side by
 * side follow one another, as Markdown has no rows.
 */

import type { Doc } from '../model';

export function documentMarkdown(doc: Doc): string {
  return `${doc.blocks.map((block) => block.markdown).join('\n\n')}\n`;
}
