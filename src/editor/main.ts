/**
 * Boot: hold the single-editor lock, load the stored workspace, then hand the page to ./app.ts.
 *
 * Every value the editor runs on is decided here — the clock, the id source, the save delay, the
 * names used for exports, the theme of a first run — and passed explicitly to the modules that use
 * it.
 */

import { describeError } from '../errorText';
import { FIRST_RUN_SHORTCUTS, newId } from '../model';
import { CHAT_TAB_PATTERN, IMAGE_MAX_BYTES, OTHER_SITE_IMAGE_ORIGINS } from '../protocol';
import type { FocusEditorRequest, FocusEditorResponse } from '../protocol';
import type { ExportAssets } from '../transfer/exportHtml';
import type { ShellElements } from './app';
import { startApp } from './app';
import type { DocViewElements } from './docView';
import { downloadFile } from './download';
import type { HistoryLimits } from './history';
import type { SettingsElements } from './settingsPanel';
import { documentWidthShownIn, readDisplaySettings, startSettingsPanel } from './settingsPanel';
import type { ShortcutSettingsElements } from './shortcutSettings';
import { startShortcutSettings } from './shortcutSettings';
import { ShortcutKeys, readShortcuts } from './shortcuts';
import type { SidebarElements } from './sidebar';
import { readSidebarCollapsed, startSidebar } from './sidebar';
import { chromeLocalStorage } from './storage';
import type { DrawerElements } from './tabsDrawer';
import type { ThemeChoice } from './theme';
import { THEME_STORAGE_KEY, pageLocalStorage, startTheme } from './theme';
import type { ToastHost } from './toast';
import { createToastHost } from './toast';
import type { TransferElements } from './transferActions';
import { loadWorkspace } from './workspaceStore';

/** One editor tab writes the workspace; a second tab holds no lock and only offers to focus the first. */
const LOCK_NAME = 'chatgpt-clip-editor/editor';
const TOAST_TIMEOUT_MS = 6000;
const TYPING_SAVE_DELAY_MS = 400;
/**
 * The undo history. A pasted picture is kept in its block's text, up to 11 million characters of it,
 * so each change of such a block holds that much; the limit keeps those from filling the tab's memory.
 */
const HISTORY_LIMITS: HistoryLimits = { steps: 200, characters: 128 * 1024 * 1024, burstPauseMs: 1000 };
const FIRST_DOC_TITLE = 'Clips';
/** A document from the New button starts untitled, so the title input invites a name right away. */
const NEW_DOC_TITLE = '';
const UNTITLED_LABEL = 'Untitled document';
const PREVIEW_CHARS = 110;
const RELOAD_WAIT_MS = 15_000;
const EVERYTHING_TITLE = 'ChatGPT clips';
const EVERYTHING_FILE_STEM = 'chatgpt-clips';
const STORED_JSON_FILE_NAME = 'chatgpt-clip-editor-stored-data.json';
/** The theme of a first run, and the one put back in place of a stored value that is not a choice. */
const FIRST_RUN_THEME: ThemeChoice = 'system';
/** The sidebar of a first run, and of a stored state that cannot be read. */
const FIRST_RUN_SIDEBAR_COLLAPSED = false;

type ScreenElements = {
  screen: HTMLElement;
  heading: HTMLElement;
  message: HTMLElement;
  actions: HTMLElement;
};

type EditorPage = {
  app: HTMLElement;
  screens: ScreenElements;
  toasts: HTMLElement;
  themeSelect: HTMLSelectElement;
  shell: ShellElements;
  docView: DocViewElements;
  drawer: DrawerElements;
  transfer: TransferElements;
  settings: SettingsElements;
  shortcuts: ShortcutSettingsElements;
  sidebar: SidebarElements;
};

main();

function main(): void {
  const page = queryPage();
  const toasts = createToastHost({ container: page.toasts, timeoutMs: TOAST_TIMEOUT_MS });
  // The choice is already on <html>: ./themeBoot.ts put it there before the page was parsed. This
  // fills the control, says so when the stored value is not one of the choices, and stores a new one.
  startTheme({
    select: page.themeSelect,
    root: document.documentElement,
    storage: pageLocalStorage,
    storageKey: THEME_STORAGE_KEY,
    firstRunChoice: FIRST_RUN_THEME,
    report: (message) => {
      toasts.show({ message, kind: 'error' });
    },
  });
  void start(page, toasts).catch((error: unknown) => {
    showScreen(page, {
      heading: 'The editor could not start',
      message: describeError(error),
      actions: [],
    });
  });
}

async function start(page: EditorPage, toasts: ToastHost): Promise<void> {
  const held = await holdSingleInstanceLock(LOCK_NAME);
  if (!held) {
    showScreen(page, {
      heading: 'The editor is already open',
      message:
        'Another tab holds this editor, and your clips are going there. Only one tab writes the saved documents. This tab takes over by itself if that one is closed.',
      actions: [
        screenButton({
          label: 'Go to that tab',
          run: () => {
            void focusOtherEditorTab().catch((error: unknown) => {
              toasts.show({ message: describeError(error), kind: 'error' });
            });
          },
        }),
      ],
    });
    // Queue for the lock instead of staying inert for the rest of this tab's life: the background
    // worker treats every editor tab as the editor, so a tab that never retries would swallow every
    // clip once the tab holding the lock is gone. The rest of this function then runs as usual and
    // replaces the screen with the editor.
    await holdLockWhenFree(LOCK_NAME);
  }

  const load = await loadWorkspace({
    storage: chromeLocalStorage,
    makeId: newId,
    now: isoNow,
    firstDocTitle: FIRST_DOC_TITLE,
  });
  if (load.kind === 'unreadable') {
    const rawJson = load.rawJson;
    showScreen(page, {
      heading: 'The saved documents could not be read',
      message: `${load.message}. Nothing has been changed or overwritten. Download the stored data to keep a copy of it.`,
      actions: [
        screenButton({
          label: 'Download stored data',
          run: () => {
            downloadFile({
              blob: new Blob([rawJson], { type: 'application/json' }),
              fileName: STORED_JSON_FILE_NAME,
            });
          },
        }),
      ],
    });
    return;
  }

  // Read before the editor is shown, so a caption the user hid never flashes in.
  const display = await readDisplaySettings(chromeLocalStorage);
  const shortcuts = await readShortcuts(chromeLocalStorage);
  if (!shortcuts.ok) {
    toasts.show({
      message: `The saved keyboard shortcuts could not be read (${shortcuts.error}), so the original ones are in use. Changing one in Settings saves new ones.`,
      kind: 'error',
    });
  }
  const shortcutKeys = new ShortcutKeys({
    storage: chromeLocalStorage,
    shortcuts: shortcuts.ok ? shortcuts.shortcuts : FIRST_RUN_SHORTCUTS,
  });
  const sidebar = await readSidebarCollapsed({ storage: chromeLocalStorage, firstRun: FIRST_RUN_SIDEBAR_COLLAPSED });
  if (!sidebar.ok) {
    toasts.show({
      message: `Whether the sidebar was collapsed could not be read (${sidebar.error}), so it is expanded.`,
      kind: 'error',
    });
  }
  startSidebar({
    elements: page.sidebar,
    storage: chromeLocalStorage,
    toasts,
    collapsed: sidebar.ok ? sidebar.collapsed : FIRST_RUN_SIDEBAR_COLLAPSED,
  });
  startApp({
    shell: page.shell,
    docViewElements: page.docView,
    drawerElements: page.drawer,
    transferElements: page.transfer,
    storage: chromeLocalStorage,
    workspace: load.workspace,
    toasts,
    loadAssets: loadExportAssets,
    documentWidth: () => documentWidthShownIn(page.docView.docArea),
    makeId: newId,
    now: isoNow,
    today: todayStamp,
    typingSaveDelayMs: TYPING_SAVE_DELAY_MS,
    historyLimits: HISTORY_LIMITS,
    shortcutKeys,
    newDocTitle: NEW_DOC_TITLE,
    untitledLabel: UNTITLED_LABEL,
    previewChars: PREVIEW_CHARS,
    imageMaxBytes: IMAGE_MAX_BYTES,
    reloadWaitMs: RELOAD_WAIT_MS,
    chatTabUrlPattern: CHAT_TAB_PATTERN,
    everythingTitle: EVERYTHING_TITLE,
    everythingFileStem: EVERYTHING_FILE_STEM,
  });

  startShortcutSettings({ elements: page.shortcuts, keys: shortcutKeys, toasts });

  // Only the tab holding the lock gets here, so the settings have one writer too. A failure is
  // reported and leaves the rest of the editor working.
  void startSettingsPanel({
    elements: page.settings,
    storage: chromeLocalStorage,
    toasts,
    display,
    documentArea: page.docView.docArea,
    imageOrigins: OTHER_SITE_IMAGE_ORIGINS,
  }).catch((error: unknown) => {
    toasts.show({ message: `Settings could not be read: ${describeError(error)}`, kind: 'error' });
  });

  page.screens.screen.hidden = true;
  page.app.hidden = false;
}

function isoNow(): string {
  return new Date().toISOString();
}

/** Today in the user's own time zone, as YYYY-MM-DD, for export file names. */
function todayStamp(): string {
  const now = new Date();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${String(now.getFullYear())}-${month}-${day}`;
}

/**
 * Takes the lock and never gives it back: it is released when this page goes away. Resolves false
 * when another editor tab already holds it.
 */
function holdSingleInstanceLock(name: string): Promise<boolean> {
  return new Promise<boolean>((resolve, reject) => {
    navigator.locks
      .request(name, { ifAvailable: true }, (lock) => {
        if (lock === null) {
          resolve(false);
          return Promise.resolve();
        }
        resolve(true);
        return new Promise<void>(() => {
          // Held for the lifetime of this page.
        });
      })
      .catch((error: unknown) => {
        reject(error instanceof Error ? error : new Error(String(error)));
      });
  });
}

/**
 * Waits in the lock's queue and resolves once this page holds it — when the tab that had it is
 * closed or reloaded. Like the request above, it is then held for the lifetime of this page.
 */
function holdLockWhenFree(name: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    navigator.locks
      .request(name, () => {
        resolve();
        return new Promise<void>(() => {
          // Held for the lifetime of this page.
        });
      })
      .catch((error: unknown) => {
        reject(error instanceof Error ? error : new Error(String(error)));
      });
  });
}

async function focusOtherEditorTab(): Promise<void> {
  const request: FocusEditorRequest = { type: 'focusEditor' };
  const response = await chrome.runtime.sendMessage<FocusEditorRequest, FocusEditorResponse>(request);
  if (!response.ok) throw new Error(response.error);
}

/** The CSS an exported file inlines, read out of the extension bundle. */
async function loadExportAssets(): Promise<ExportAssets> {
  const [documentCss, katexCss] = await Promise.all([
    readBundledText('document.css'),
    readBundledText('katex-embedded.css'),
  ]);
  return { documentCss, katexCss };
}

async function readBundledText(path: string): Promise<string> {
  const response = await fetch(chrome.runtime.getURL(path));
  if (!response.ok) {
    throw new Error(`could not read ${path} from the extension: ${String(response.status)} ${response.statusText}`);
  }
  return response.text();
}

function showScreen(
  page: EditorPage,
  view: { heading: string; message: string; actions: HTMLButtonElement[] },
): void {
  page.screens.heading.textContent = view.heading;
  page.screens.message.textContent = view.message;
  page.screens.actions.replaceChildren(...view.actions);
  page.app.hidden = true;
  page.screens.screen.hidden = false;
}

function screenButton(spec: { label: string; run: () => void }): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'ed-button ed-button-primary';
  button.textContent = spec.label;
  button.addEventListener('click', spec.run);
  return button;
}

function queryPage(): EditorPage {
  return {
    app: requireElement('ed-app', HTMLDivElement),
    screens: {
      screen: requireElement('ed-screen', HTMLDivElement),
      heading: requireElement('ed-screen-heading', HTMLHeadingElement),
      message: requireElement('ed-screen-message', HTMLParagraphElement),
      actions: requireElement('ed-screen-actions', HTMLDivElement),
    },
    toasts: requireElement('ed-toasts', HTMLDivElement),
    themeSelect: requireElement('ed-theme', HTMLSelectElement),
    shell: {
      docList: requireElement('ed-doc-list', HTMLUListElement),
      newDocButton: requireElement('ed-new-doc', HTMLButtonElement),
      titleInput: requireElement('ed-doc-title', HTMLInputElement),
      addTextButton: requireElement('ed-add-text', HTMLButtonElement),
      openTabsButton: requireElement('ed-open-tabs', HTMLButtonElement),
      undoButton: requireElement('ed-undo', HTMLButtonElement),
      redoButton: requireElement('ed-redo', HTMLButtonElement),
    },
    docView: { docArea: requireElement('ed-doc-area', HTMLDivElement) },
    drawer: {
      panel: requireElement('ed-drawer', HTMLElement),
      body: requireElement('ed-drawer-body', HTMLDivElement),
      refreshButton: requireElement('ed-drawer-refresh', HTMLButtonElement),
      closeButton: requireElement('ed-drawer-close', HTMLButtonElement),
    },
    transfer: {
      exportButton: requireElement('ed-export', HTMLButtonElement),
      exportMenu: requireElement('ed-export-menu', HTMLDivElement),
      exportDocHtmlButton: requireElement('ed-export-doc-html', HTMLButtonElement),
      exportDocMarkdownButton: requireElement('ed-export-doc-markdown', HTMLButtonElement),
      exportDocLatexButton: requireElement('ed-export-doc-latex', HTMLButtonElement),
      exportAllHtmlButton: requireElement('ed-export-all-html', HTMLButtonElement),
      exportAllZipButton: requireElement('ed-export-all-zip', HTMLButtonElement),
      importButton: requireElement('ed-import', HTMLButtonElement),
      importInput: requireElement('ed-import-file', HTMLInputElement),
      printButton: requireElement('ed-print', HTMLButtonElement),
    },
    settings: {
      button: requireElement('ed-settings', HTMLButtonElement),
      panel: requireElement('ed-settings-panel', HTMLDivElement),
      chatTools: requireElement('ed-setting-chat-tools', HTMLInputElement),
      documentWidth: requireElement('ed-setting-doc-width', HTMLSelectElement),
      partCheckboxes: requireElement('ed-setting-part-checkboxes', HTMLInputElement),
      originCaptions: requireElement('ed-setting-origin-captions', HTMLInputElement),
      imageStatus: requireElement('ed-image-permission-status', HTMLSpanElement),
      imageButton: requireElement('ed-image-permission', HTMLButtonElement),
    },
    shortcuts: {
      rows: requireElement('ed-shortcut-rows', HTMLDivElement),
      note: requireElement('ed-shortcut-note', HTMLSpanElement),
      resetButton: requireElement('ed-shortcut-reset', HTMLButtonElement),
    },
    sidebar: {
      sidebar: requireElement('ed-sidebar', HTMLElement),
      toggleButton: requireElement('ed-sidebar-toggle', HTMLButtonElement),
    },
  };
}

function requireElement<T extends Element>(id: string, kind: new () => T): T {
  const found = document.getElementById(id);
  if (found === null) throw new Error(`editor.html has no element with id "${id}"`);
  if (!(found instanceof kind)) throw new Error(`#${id} in editor.html is not a ${kind.name}`);
  return found;
}
