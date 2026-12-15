/**
 * The editor shell: the document list, the toolbar, and the one place that turns a store event into
 * the smallest redraw that shows it.
 *
 * `startApp` owns the store and the three views, so the workspace has exactly one writer and every
 * view reads from it.
 */

import { describeError } from '../errorText';
import type { DocumentWidth, Workspace } from '../model';
import type { ExportAssets } from '../transfer/exportHtml';
import type { DocViewElements } from './docView';
import { DocView } from './docView';
import type { HistoryLimits } from './history';
import { endOfChange } from './history';
import type { ShortcutKeys } from './shortcuts';
import { listenForShortcuts } from './shortcuts';
import type { EditorStorage } from './storage';
import type { DrawerElements } from './tabsDrawer';
import { TabsDrawer } from './tabsDrawer';
import type { ToastHost } from './toast';
import type { TransferElements } from './transferActions';
import { installTransferActions } from './transferActions';
import type { StoreEvent } from './workspaceStore';
import { WorkspaceStore } from './workspaceStore';

export type ShellElements = {
  docList: HTMLElement;
  newDocButton: HTMLButtonElement;
  titleInput: HTMLInputElement;
  addTextButton: HTMLButtonElement;
  openTabsButton: HTMLButtonElement;
  undoButton: HTMLButtonElement;
  redoButton: HTMLButtonElement;
};

type AppConfig = {
  shell: ShellElements;
  docViewElements: DocViewElements;
  drawerElements: DrawerElements;
  transferElements: TransferElements;
  storage: EditorStorage;
  workspace: Workspace;
  toasts: ToastHost;
  loadAssets: () => Promise<ExportAssets>;
  /** The document width the editor shows now (see ./settingsPanel.ts), for exported files. */
  documentWidth: () => DocumentWidth;
  makeId: () => string;
  /** The current time as an ISO 8601 string. */
  now: () => string;
  /** Today as YYYY-MM-DD. */
  today: () => string;
  typingSaveDelayMs: number;
  /** How much the undo history keeps. */
  historyLimits: HistoryLimits;
  /** The keyboard shortcuts in force, which the Settings panel changes. */
  shortcutKeys: ShortcutKeys;
  /** Title given to a document created with the New button. */
  newDocTitle: string;
  /** Shown instead of an empty title in the document list, the document heading and the print title. */
  untitledLabel: string;
  /** Length of the plain-text preview of a message in the open-tabs drawer. */
  previewChars: number;
  /** The most bytes one pasted, dropped or picked picture may have. */
  imageMaxBytes: number;
  reloadWaitMs: number;
  chatTabUrlPattern: string;
  everythingTitle: string;
  everythingFileStem: string;
};

export function startApp(config: AppConfig): void {
  const shell = config.shell;

  const store = new WorkspaceStore({
    storage: config.storage,
    workspace: config.workspace,
    makeId: config.makeId,
    now: config.now,
    typingSaveDelayMs: config.typingSaveDelayMs,
    historyLimits: config.historyLimits,
    onChange: (event) => {
      applyChange(event);
    },
    onError: (message) => {
      config.toasts.show({ message, kind: 'error' });
    },
    onNotice: (message) => {
      config.toasts.show({ message, kind: 'info' });
    },
  });

  const docView = new DocView({
    elements: config.docViewElements,
    store,
    toasts: config.toasts,
    finishEditingKeys: () => config.shortcutKeys.labelOf('finishEditing'),
    untitledHeading: config.untitledLabel,
    imageMaxBytes: config.imageMaxBytes,
  });

  const drawer = new TabsDrawer({
    elements: config.drawerElements,
    store,
    toasts: config.toasts,
    now: config.now,
    tabUrlPattern: config.chatTabUrlPattern,
    previewChars: config.previewChars,
    reloadWaitMs: config.reloadWaitMs,
  });

  installTransferActions({
    elements: config.transferElements,
    store,
    toasts: config.toasts,
    loadAssets: config.loadAssets,
    finishEditing: () => {
      docView.finishEditing();
    },
    documentWidth: config.documentWidth,
    today: config.today,
    everythingTitle: config.everythingTitle,
    everythingFileStem: config.everythingFileStem,
    untitledPrintTitle: config.untitledLabel,
  });

  function run(action: () => void): void {
    try {
      action();
    } catch (error) {
      config.toasts.show({ message: describeError(error), kind: 'error' });
    }
  }

  function renderDocList(): void {
    const workspace = store.getWorkspace();
    const onlyOneLeft = workspace.docs.length === 1;
    const rows = workspace.docs.map((doc) => {
      const row = document.createElement('li');
      row.className = doc.id === workspace.activeDocId ? 'ed-doc-row ed-doc-row-active' : 'ed-doc-row';

      const open = document.createElement('button');
      open.type = 'button';
      open.className = 'ed-doc-open';
      const label = document.createElement('span');
      label.className = 'ed-doc-name';
      label.textContent = doc.title.trim().length === 0 ? config.untitledLabel : doc.title;
      const count = document.createElement('span');
      count.className = 'ed-doc-count';
      count.textContent = doc.blocks.length === 1 ? '1 block' : `${doc.blocks.length} blocks`;
      open.append(label, count);
      open.addEventListener('click', () => {
        run(() => {
          docView.finishEditing();
          store.selectDoc({ docId: doc.id });
        });
      });

      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'ed-doc-delete';
      remove.textContent = '×';
      remove.title = onlyOneLeft ? 'The last document cannot be deleted' : 'Delete this document';
      remove.setAttribute('aria-label', `Delete ${label.textContent}`);
      remove.disabled = onlyOneLeft;
      remove.addEventListener('click', () => {
        const confirmed = window.confirm(`Delete “${String(label.textContent)}” and all of its blocks?`);
        if (!confirmed) return;
        run(() => {
          docView.finishEditing();
          store.deleteDoc({ docId: doc.id });
        });
      });

      row.append(open, remove);
      return row;
    });
    shell.docList.replaceChildren(...rows);
  }

  function syncTitleInput(): void {
    const input = shell.titleInput;
    const title = store.activeDoc().title;
    if (input.value === title) return;
    const caret = endOfChange({ before: input.value, after: title });
    input.value = title;
    input.setSelectionRange(caret, caret);
  }

  /** The Undo and Redo buttons: each names what it would do and its keys, and is off with nothing to do. */
  function syncHistoryButtons(): void {
    const next = store.nextSteps();
    showStep({ button: shell.undoButton, verb: 'Undo', step: next.undo, keys: config.shortcutKeys.labelOf('undo') });
    showStep({ button: shell.redoButton, verb: 'Redo', step: next.redo, keys: config.shortcutKeys.labelOf('redo') });
  }

  function applyChange(event: StoreEvent): void {
    syncHistoryButtons();
    docView.withdrawUndoOffer();
    if (event.kind === 'workspace') {
      renderDocList();
      syncTitleInput();
      docView.render();
      return;
    }
    if (event.kind === 'restored') {
      renderDocList();
      syncTitleInput();
      docView.renderRestored({ before: event.before, switched: event.switched });
      return;
    }
    const active = store.getWorkspace().activeDocId;
    if (event.kind === 'docTitle') {
      renderDocList();
      if (event.docId !== active) return;
      syncTitleInput();
      docView.renderTitle();
      return;
    }
    if (event.kind === 'blocks') {
      renderDocList();
      if (event.docId !== active) return;
      docView.renderBlocks(event.flashBlockIds);
      return;
    }
    if (event.docId !== active) return;
    docView.onBlockMarkdownChanged(event.blockId);
  }

  shell.newDocButton.addEventListener('click', () => {
    run(() => {
      docView.finishEditing();
      store.createDoc({ title: config.newDocTitle });
      shell.titleInput.focus();
      shell.titleInput.select();
    });
  });

  shell.titleInput.addEventListener('input', () => {
    run(() => {
      store.setDocTitle({ docId: store.getWorkspace().activeDocId, title: shell.titleInput.value });
    });
  });

  shell.addTextButton.addEventListener('click', () => {
    run(() => {
      const created = store.appendTextBlock({
        docId: store.getWorkspace().activeDocId,
        markdown: '',
      });
      docView.editBlock(created);
    });
  });

  shell.openTabsButton.addEventListener('click', () => {
    drawer.toggle();
  });

  const undo = (): void => {
    run(() => {
      store.undo();
    });
  };
  const redo = (): void => {
    run(() => {
      store.redo();
    });
  };
  for (const { button, act } of [
    { button: shell.undoButton, act: undo },
    { button: shell.redoButton, act: redo },
  ]) {
    button.addEventListener('click', act);
    // A press does not take the focus, so someone typing in a block goes on typing after it.
    button.addEventListener('mousedown', (event) => {
      event.preventDefault();
    });
  }
  listenForShortcuts({
    page: document,
    keys: config.shortcutKeys,
    commands: {
      // With nothing left to undo, the keys still do not fall through to the browser's own undo.
      undo: () => {
        undo();
        return true;
      },
      redo: () => {
        redo();
        return true;
      },
      finishEditing: () => {
        if (!docView.isEditing()) return false;
        docView.finishEditing();
        return true;
      },
    },
  });
  config.shortcutKeys.onChange(() => {
    syncHistoryButtons();
    docView.showFinishEditingKeys();
  });

  // Text typed in the last few hundred milliseconds is still waiting on the typing debounce. The
  // editor tab is opened in the background, which makes it a candidate for being frozen or
  // discarded, and `beforeunload` does not run then — `pagehide` and the switch to hidden do.
  window.addEventListener('beforeunload', () => {
    store.flushNow();
  });
  window.addEventListener('pagehide', () => {
    store.flushNow();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') store.flushNow();
  });

  renderDocList();
  syncTitleInput();
  syncHistoryButtons();
  docView.render();

  config.storage.watchIncomingClips(() => {
    void store.consumeClips();
  });
  void store.consumeClips();
}

function showStep(spec: { button: HTMLButtonElement; verb: string; step: string | null; keys: string | null }): void {
  const what = spec.step === null ? `Nothing to ${spec.verb.toLowerCase()}` : `${spec.verb} ${spec.step}`;
  const title = spec.keys === null ? what : `${what} (${spec.keys})`;
  spec.button.disabled = spec.step === null;
  spec.button.title = title;
  spec.button.setAttribute('aria-label', title);
}
