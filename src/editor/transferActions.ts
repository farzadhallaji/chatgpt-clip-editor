/**
 * The toolbar's export menu, the import picker and the Print / PDF button.
 *
 * Export and print both start by finishing an open edit, so what leaves the editor is what the user
 * last typed. The document's own CSS comes from the caller (the extension bundle) and is inlined by
 * the exporters, so every exported file renders and prints offline.
 *
 * The active document also leaves as Markdown (./exportMarkdown.ts) and as LaTeX for pdfLaTeX
 * (src/render/latex.ts): a `.tex` file, or, when the document has pictures, a ZIP of the `.tex` file
 * and the picture files it includes.
 */

import { describeError } from '../errorText';
import type { Doc, DocumentWidth } from '../model';
import { documentLatexDraft, unsupportedCharactersNote } from '../render/latex';
import type { ExportAssets } from '../transfer/exportHtml';
import { buildStandaloneHtml, safeFileName } from '../transfer/exportHtml';
import { documentMarkdown } from '../transfer/exportMarkdown';
import { buildLatexZip, buildZip } from '../transfer/exportZip';
import { mergeWorkspaces, readWorkspaceFile } from '../transfer/importFile';
import { downloadFile } from './download';
import { finishLatex } from './latexOutput';
import { installPopupMenu } from './popupMenu';
import type { ToastHost } from './toast';
import type { WorkspaceStore } from './workspaceStore';

export type TransferElements = {
  exportButton: HTMLButtonElement;
  exportMenu: HTMLElement;
  exportDocHtmlButton: HTMLButtonElement;
  exportDocMarkdownButton: HTMLButtonElement;
  exportDocLatexButton: HTMLButtonElement;
  exportAllHtmlButton: HTMLButtonElement;
  exportAllZipButton: HTMLButtonElement;
  importButton: HTMLButtonElement;
  importInput: HTMLInputElement;
  printButton: HTMLButtonElement;
};

type TransferActionsConfig = {
  elements: TransferElements;
  store: WorkspaceStore;
  toasts: ToastHost;
  /** Reads document.css and katex-embedded.css out of the extension bundle. */
  loadAssets: () => Promise<ExportAssets>;
  /** Closes an open block editor before the document leaves the page. */
  finishEditing: () => void;
  /** The document width the editor shows now, which an exported file shows too. */
  documentWidth: () => DocumentWidth;
  /** Today as YYYY-MM-DD, for the name of a whole-workspace export. */
  today: () => string;
  /** <title> of a whole-workspace export. */
  everythingTitle: string;
  /** File name of a whole-workspace export, before the date and the extension. */
  everythingFileStem: string;
  /** What a document is called outside the page: its title, or the name that stands for none. */
  documentName: (doc: Doc) => string;
};

const HTML_MIME = 'text/html;charset=utf-8';
const MARKDOWN_MIME = 'text/markdown;charset=utf-8';
const TEX_MIME = 'text/x-tex;charset=utf-8';
const ZIP_MIME = 'application/zip';

export function installTransferActions(config: TransferActionsConfig): void {
  const elements = config.elements;

  const menu = installPopupMenu({ button: elements.exportButton, panel: elements.exportMenu });

  function report(error: unknown): void {
    config.toasts.show({ message: describeError(error), kind: 'error' });
  }

  /**
   * The name an export of `doc` is saved under, before its extension; null, said so, for a title of
   * nothing but characters a file name cannot hold.
   */
  function fileStem(doc: Doc): string | null {
    try {
      return safeFileName(config.documentName(doc));
    } catch {
      config.toasts.show({ message: 'This title cannot name a file: put a letter or a digit in it first', kind: 'error' });
      return null;
    }
  }

  elements.exportDocHtmlButton.addEventListener('click', () => {
    menu.close();
    config.finishEditing();
    const doc = config.store.activeDoc();
    const stem = fileStem(doc);
    if (stem === null) return;
    const fileName = `${stem}.html`;
    void (async () => {
      try {
        const assets = await config.loadAssets();
        const workspace = { ...config.store.getWorkspace(), docs: [doc], activeDocId: doc.id };
        const html = buildStandaloneHtml({
          workspace,
          title: config.documentName(doc),
          assets,
          documentWidth: config.documentWidth(),
        });
        downloadFile({ blob: new Blob([html], { type: HTML_MIME }), fileName });
      } catch (error) {
        report(error);
      }
    })();
  });

  elements.exportDocMarkdownButton.addEventListener('click', () => {
    menu.close();
    config.finishEditing();
    const doc = config.store.activeDoc();
    const stem = fileStem(doc);
    if (stem === null) return;
    downloadFile({ blob: new Blob([documentMarkdown(doc)], { type: MARKDOWN_MIME }), fileName: `${stem}.md` });
  });

  elements.exportDocLatexButton.addEventListener('click', () => {
    menu.close();
    config.finishEditing();
    const doc = config.store.activeDoc();
    const stem = fileStem(doc);
    if (stem === null) return;
    void (async () => {
      try {
        const { output, pictures } = await finishLatex(documentLatexDraft(doc));
        const texFileName = `${stem}.tex`;
        if (pictures.length === 0) {
          downloadFile({ blob: new Blob([output.latex], { type: TEX_MIME }), fileName: texFileName });
        } else {
          const zip = await buildLatexZip({ texFileName, latex: output.latex, pictures });
          downloadFile({ blob: new Blob([zip], { type: ZIP_MIME }), fileName: `${stem}.zip` });
        }
        if (output.unsupportedCharacters.length > 0) {
          config.toasts.show({ message: unsupportedCharactersNote(output.unsupportedCharacters), kind: 'info' });
        }
      } catch (error) {
        report(error);
      }
    })();
  });

  elements.exportAllHtmlButton.addEventListener('click', () => {
    menu.close();
    config.finishEditing();
    void (async () => {
      try {
        const assets = await config.loadAssets();
        const html = buildStandaloneHtml({
          workspace: config.store.getWorkspace(),
          title: config.everythingTitle,
          assets,
          documentWidth: config.documentWidth(),
        });
        downloadFile({
          blob: new Blob([html], { type: HTML_MIME }),
          fileName: `${config.everythingFileStem}-${config.today()}.html`,
        });
      } catch (error) {
        report(error);
      }
    })();
  });

  elements.exportAllZipButton.addEventListener('click', () => {
    menu.close();
    config.finishEditing();
    void (async () => {
      try {
        const assets = await config.loadAssets();
        const zip = await buildZip({
          workspace: config.store.getWorkspace(),
          title: config.everythingTitle,
          assets,
          documentWidth: config.documentWidth(),
        });
        downloadFile({
          blob: new Blob([zip], { type: ZIP_MIME }),
          fileName: `${config.everythingFileStem}-${config.today()}.zip`,
        });
      } catch (error) {
        report(error);
      }
    })();
  });

  elements.importButton.addEventListener('click', () => {
    elements.importInput.click();
  });

  elements.importInput.addEventListener('change', () => {
    const files = elements.importInput.files;
    if (files === null) return;
    const file = files[0];
    if (file === undefined) return;
    // Clearing the input lets the same file be picked again later; the File above stays readable.
    elements.importInput.value = '';
    void (async () => {
      try {
        const incoming = await readWorkspaceFile(file.name, new Uint8Array(await file.arrayBuffer()));
        const merged = mergeWorkspaces(config.store.getWorkspace(), incoming);
        config.store.replaceWorkspace(merged.workspace);
        config.toasts.show({
          message:
            merged.addedDocs === 1 ? 'Imported 1 document' : `Imported ${merged.addedDocs} documents`,
          kind: 'info',
        });
      } catch (error) {
        report(error);
      }
    })();
  });

  elements.printButton.addEventListener('click', () => {
    config.finishEditing();
    const doc = config.store.activeDoc();
    const pageTitle = document.title;
    document.title = config.documentName(doc);
    window.addEventListener(
      'afterprint',
      () => {
        document.title = pageTitle;
      },
      { once: true },
    );
    window.print();
  });
}
