/**
 * The ZIP files the editor writes. The workspace export: `workspace.json` (the re-importable
 * payload), one Markdown file per document under `documents/`, and `workspace.html` (the same
 * standalone file as the HTML export). The LaTeX export of a document with pictures: its `.tex` file
 * beside the picture files it includes.
 */

import JSZip from 'jszip';
import type { Doc, Workspace } from '../model';
import { buildStandaloneHtml, safeFileName, type StandaloneHtmlInput } from './exportHtml';
import { documentMarkdown } from './exportMarkdown';

/** The input is that of the `workspace.html` inside the archive; `title` is its <title>. */
export function buildZip(input: StandaloneHtmlInput): Promise<Blob> {
  const workspace: Workspace = input.workspace;
  const zip = new JSZip();
  zip.file('workspace.json', JSON.stringify(workspace, null, 2));
  workspace.docs.forEach((doc, index) => {
    zip.file(`documents/${documentFileName(doc, index)}`, documentMarkdown(doc));
  });
  zip.file('workspace.html', buildStandaloneHtml(input));
  return zip.generateAsync({ type: 'blob', compression: 'DEFLATE' });
}

/**
 * `<NN>-<title>.md`, NN being the position of the document in the workspace.
 *
 * A title that holds nothing a file name can keep (empty, or only `/ \ : * ? " < > |`, dots, spaces or
 * control characters) is NOT replaced by a shared word such as `document`: every such document would
 * then read as the same name apart from its number. The name carries the start of the document id
 * instead, so the entry can be traced back to its document in `workspace.json`. Only the characters an
 * id may put into a path are kept; an id made of nothing else yields `NN-untitled-.md`, which the NN
 * prefix still keeps unique.
 */
function documentFileName(doc: Doc, index: number): string {
  const order = String(index + 1).padStart(2, '0');
  try {
    return `${order}-${safeFileName(doc.title)}.md`;
  } catch {
    return `${order}-untitled-${doc.id.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 8)}.md`;
  }
}

/** A `.tex` file named `texFileName` and its pictures, each at the path the LaTeX includes it from. */
export function buildLatexZip(input: { texFileName: string; latex: string; pictures: readonly { path: string; blob: Blob }[] }): Promise<Blob> {
  const zip = new JSZip();
  zip.file(input.texFileName, input.latex);
  for (const picture of input.pictures) zip.file(picture.path, picture.blob);
  return zip.generateAsync({ type: 'blob', compression: 'DEFLATE' });
}
