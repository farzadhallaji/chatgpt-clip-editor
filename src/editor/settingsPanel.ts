/**
 * The toolbar's Settings panel: whether chat tabs start with their clipping tools shown, the part
 * checkboxes they draw, whether blocks show where they came from, how wide the document is, and the
 * optional permission that lets the extension copy pictures ChatGPT serves from other sites. The
 * keyboard shortcuts, in the same panel, are ./shortcutSettings.ts.
 *
 * The caption switch and the width are the editor's own display settings (see `DisplaySettings`),
 * written together as one value. They are read before the editor is first shown, so nothing jumps
 * once it is: the caption switch puts one class on the document area that static/editor.css hides
 * every caption under, on screen and in print, and the width is named on the document area for
 * static/document.css, which is also where an export reads it (`documentWidthShownIn`).
 *
 * The two chat-tab switches write the whole `Settings` value under SETTINGS_KEY (parseSettings
 * refuses a partial one), and every open chat tab follows chrome.storage.onChanged, so its tools
 * come and go at once.
 * The image button asks Chrome inside the click itself, because Chrome grants an optional permission
 * only from a user gesture; the panel then shows whatever Chrome reports.
 */

import { describeError } from '../errorText';
import type { DisplaySettings, DocumentWidth, Settings } from '../model';
import { DOCUMENT_WIDTHS, FIRST_RUN_DISPLAY_SETTINGS, parseDisplaySettings, parseDocumentWidth } from '../model';
import { ALLOW_OTHER_SITE_IMAGES_LABEL, SETTINGS_KEY, UNREADABLE_SETTINGS, settingsFromStorage } from '../protocol';
import { installPopupMenu } from './popupMenu';
import type { EditorStorage } from './storage';
import type { ToastHost } from './toast';

export type SettingsElements = {
  button: HTMLButtonElement;
  panel: HTMLElement;
  chatTools: HTMLInputElement;
  partCheckboxes: HTMLInputElement;
  originCaptions: HTMLInputElement;
  documentWidth: HTMLSelectElement;
  imageStatus: HTMLElement;
  imageButton: HTMLButtonElement;
};

type SettingsPanelConfig = {
  elements: SettingsElements;
  storage: EditorStorage;
  toasts: ToastHost;
  /** The display settings as `readDisplaySettings` found them before the editor was shown. */
  display: DisplaySettingsRead;
  /** The element that holds the document: every block's origin caption, and the column's width. */
  documentArea: HTMLElement;
  /** The optional host permission the image button requests and removes. */
  imageOrigins: string[];
};

/** The key the editor's display settings are kept under in chrome.storage.local; only this panel writes it. */
export const DISPLAY_SETTINGS_KEY = 'displaySettings';

/** On the document area, hides every origin caption (see static/editor.css). */
const HIDE_ORIGINS_CLASS = 'ed-hide-origins';

/** What each document width is called in the panel. */
const DOCUMENT_WIDTH_LABELS: Record<DocumentWidth, string> = {
  narrow: 'Narrow',
  normal: 'Normal',
  wide: 'Wide',
  'extra-wide': 'Extra wide',
  full: 'Full window',
};

/** What the stored display settings turned out to be. */
export type DisplaySettingsRead = { ok: true; settings: DisplaySettings } | { ok: false; error: string };

const STOP_IMAGES_LABEL = 'Stop allowing images from other sites';
const IMAGES_ALLOWED_TEXT = 'Allowed: pictures ChatGPT shows from other sites are copied into your clips.';
const IMAGES_NOT_ALLOWED_TEXT = 'Not allowed: such pictures keep their web link instead of being copied.';

/**
 * The stored display settings. A key never written means an editor that has stored none, which runs
 * on FIRST_RUN_DISPLAY_SETTINGS; a value this version cannot parse, or a read that fails, is
 * reported by the panel.
 */
export async function readDisplaySettings(storage: EditorStorage): Promise<DisplaySettingsRead> {
  let stored: Record<string, unknown>;
  try {
    stored = await storage.readKeys([DISPLAY_SETTINGS_KEY]);
  } catch (error) {
    return { ok: false, error: describeError(error) };
  }
  if (!(DISPLAY_SETTINGS_KEY in stored)) return { ok: true, settings: FIRST_RUN_DISPLAY_SETTINGS };
  try {
    return { ok: true, settings: parseDisplaySettings(stored[DISPLAY_SETTINGS_KEY]) };
  } catch (error) {
    return { ok: false, error: describeError(error) };
  }
}

/** The document width the document area shows, as the panel put it there. */
export function documentWidthShownIn(documentArea: HTMLElement): DocumentWidth {
  return parseDocumentWidth(documentArea.dataset.docWidth, 'the document area\'s data-doc-width');
}

/**
 * Starts the panel. Everything up to the first `await` runs at once, which is how the display
 * settings are in force before the caller shows the editor.
 */
export async function startSettingsPanel(config: SettingsPanelConfig): Promise<void> {
  const elements = config.elements;
  installPopupMenu({ button: elements.button, panel: elements.panel });

  function report(error: unknown): void {
    config.toasts.show({ message: describeError(error), kind: 'error' });
  }

  function showDisplay(display: DisplaySettings): void {
    elements.originCaptions.checked = display.originCaptions;
    config.documentArea.classList.toggle(HIDE_ORIGINS_CLASS, !display.originCaptions);
    elements.documentWidth.value = display.documentWidth;
    config.documentArea.dataset.docWidth = display.documentWidth;
  }
  elements.documentWidth.replaceChildren(
    ...DOCUMENT_WIDTHS.map((width) => new Option(DOCUMENT_WIDTH_LABELS[width], width)),
  );
  if (config.display.ok) {
    showDisplay(config.display.settings);
  } else {
    // Captions hide nothing and only add information, and the normal width is the one the editor
    // has always had, so an unreadable value is shown as a first run would be.
    showDisplay(FIRST_RUN_DISPLAY_SETTINGS);
    config.toasts.show({
      message: `The saved display settings could not be read (${config.display.error}), so blocks show where they came from, at the normal width. Choosing in Settings saves new ones.`,
      kind: 'error',
    });
  }
  /** Shows the display settings the user chose and stores them; a failed write puts back the old ones. */
  function chooseDisplay(wanted: DisplaySettings, before: DisplaySettings): void {
    showDisplay(wanted);
    config.storage.write({ [DISPLAY_SETTINGS_KEY]: wanted }).catch((error: unknown) => {
      showDisplay(before);
      config.toasts.show({ message: `The setting could not be saved: ${describeError(error)}`, kind: 'error' });
    });
  }
  // Each control has its new value when it reports a change; the document area still shows the old
  // one, which is what a failed write goes back to.
  elements.originCaptions.addEventListener('change', () => {
    const documentWidth = documentWidthShownIn(config.documentArea);
    const wanted = elements.originCaptions.checked;
    chooseDisplay({ originCaptions: wanted, documentWidth }, { originCaptions: !wanted, documentWidth });
  });
  elements.documentWidth.addEventListener('change', () => {
    const originCaptions = elements.originCaptions.checked;
    chooseDisplay(
      { originCaptions, documentWidth: parseDocumentWidth(elements.documentWidth.value, 'the chosen document width') },
      { originCaptions, documentWidth: documentWidthShownIn(config.documentArea) },
    );
  });

  const read = settingsFromStorage(await config.storage.readKeys([SETTINGS_KEY]));
  if (read.ok) {
    elements.chatTools.checked = read.settings.chatTools;
    elements.partCheckboxes.checked = read.settings.partCheckboxes;
  } else {
    // The chat tabs read the same value and show their tools without part boxes (see
    // UNREADABLE_SETTINGS in src/protocol.ts); say so, and let a choice here replace it.
    elements.chatTools.checked = UNREADABLE_SETTINGS.chatTools;
    elements.partCheckboxes.checked = UNREADABLE_SETTINGS.partCheckboxes;
    config.toasts.show({
      message: `The saved settings could not be read (${read.error}), so part checkboxes are off. Choosing in Settings saves new ones.`,
      kind: 'error',
    });
  }
  for (const changed of [elements.chatTools, elements.partCheckboxes]) {
    changed.addEventListener('change', () => {
      const wanted = changed.checked;
      const settings: Settings = {
        chatTools: elements.chatTools.checked,
        partCheckboxes: elements.partCheckboxes.checked,
      };
      config.storage.write({ [SETTINGS_KEY]: settings }).catch((error: unknown) => {
        changed.checked = !wanted;
        config.toasts.show({ message: `The setting could not be saved: ${describeError(error)}`, kind: 'error' });
      });
    });
  }

  const permission: chrome.permissions.Permissions = { origins: config.imageOrigins };
  let granted = false;
  function showPermission(isGranted: boolean): void {
    granted = isGranted;
    elements.imageStatus.textContent = isGranted ? IMAGES_ALLOWED_TEXT : IMAGES_NOT_ALLOWED_TEXT;
    elements.imageButton.textContent = isGranted ? STOP_IMAGES_LABEL : ALLOW_OTHER_SITE_IMAGES_LABEL;
  }
  function refreshPermission(): void {
    chrome.permissions.contains(permission).then(showPermission, report);
  }
  elements.imageButton.addEventListener('click', () => {
    // Nothing may be awaited before this call: Chrome refuses a request made outside the click.
    const asked = granted ? chrome.permissions.remove(permission) : chrome.permissions.request(permission);
    asked.then(refreshPermission, report);
  });
  // Chrome's own extension page can grant or withdraw it too.
  chrome.permissions.onAdded.addListener(refreshPermission);
  chrome.permissions.onRemoved.addListener(refreshPermission);
  showPermission(await chrome.permissions.contains(permission));
}
