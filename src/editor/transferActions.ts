/**
 * The toolbar's export menu, the import picker and the Print / PDF button.
 *
 * Export and print both start by finishing an open edit, so what leaves the editor is what the user
 * last typed. The document's own CSS comes from the caller (the extension bundle) and is inlined by
 * the exporters, so every exported file renders and prints offline.
 */

import { describeError } from '../errorText';
import type { DocumentWidth } from '../model';
import type { ExportAssets } from '../transfer/exportHtml';
import { buildStandaloneHtml, safeFileName } from '../transfer/exportHtml';
import { buildZip } from '../transfer/exportZip';
import { mergeWorkspaces, readWorkspaceFile } from '../transfer/importFile';
import { downloadFile } from './download';
import { installPopupMenu } from './popupMenu';
import type { ToastHost } from './toast';
import type { WorkspaceStore } from './workspaceStore';

export type TransferElements = {
  exportButton: HTMLButtonElement;
  exportMenu: HTMLElement;
  exportDocHtmlButton: HTMLButtonElement;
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
  /** Printed instead of an empty document title. */
  untitledPrintTitle: string;
};

const HTML_MIME = 'text/html;charset=utf-8';
const ZIP_MIME = 'application/zip';

export function installTransferActions(config: TransferActionsConfig): void {
  const elements = config.elements;

  const menu = installPopupMenu({ button: elements.exportButton, panel: elements.exportMenu });

  function report(error: unknown): void {
    config.toasts.show({ message: describeError(error), kind: 'error' });
  }

  elements.exportDocHtmlButton.addEventListener('click', () => {
    menu.close();
    config.finishEditing();
    const doc = config.store.activeDoc();
    let fileName: string;
    try {
      fileName = `${safeFileName(doc.title)}.html`;
    } catch {
      config.toasts.show({ message: 'Give the document a title first', kind: 'error' });
      return;
    }
    void (async () => {
      try {
        const assets = await config.loadAssets();
        const workspace = { ...config.store.getWorkspace(), docs: [doc], activeDocId: doc.id };
        const html = buildStandaloneHtml({ workspace, title: doc.title, assets, documentWidth: config.documentWidth() });
        downloadFile({ blob: new Blob([html], { type: HTML_MIME }), fileName });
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
    document.title = doc.title.trim().length === 0 ? config.untitledPrintTitle : doc.title;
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
