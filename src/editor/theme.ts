/**
 * The editor page's theme: System (follow the OS), Light or Night.
 *
 * This module is the only code that reads, validates, writes and applies the choice. It lives in the
 * editor page's own localStorage rather than chrome.storage.local because it has to be read
 * synchronously, before the page is parsed: ./themeBoot.ts is the editor page's first script and
 * calls `applyStoredTheme`, so a Night page never paints light first. ./main.ts then calls
 * `startTheme`, which fills the control, reports a stored value it cannot read and stores a new one.
 *
 * What it applies is `data-theme="system|light|dark"` on the page's root element, which is the
 * attribute static/document.css and static/editor.css switch their palettes on. static/editor.html
 * ships `data-theme="system"`, so the page is already consistent before this runs, and
 * src/transfer/exportHtml.ts writes the same attribute into an exported file — which carries no
 * script and therefore always follows the reader's own OS.
 */

export type ThemeChoice = 'system' | 'light' | 'dark';

/**
 * The localStorage key the choice is kept under. One name for the two entry points that read it,
 * the boot script and the editor itself; each still states it at the call site.
 */
export const THEME_STORAGE_KEY = 'chatgpt-clip-editor/theme';

/** Every choice the control offers, in the order it shows them. */
export const THEME_CHOICES: readonly ThemeChoice[] = ['system', 'light', 'dark'];

/** The attribute on the root element that both stylesheets switch their palettes on. */
export const THEME_ATTRIBUTE = 'data-theme';

/** The words the control and the editor's own messages use. `dark` is "Night" to the user. */
export const THEME_LABELS: Record<ThemeChoice, string> = {
  system: 'System',
  light: 'Light',
  dark: 'Night',
};

/** The synchronous store the choice lives in. */
export type ThemeStorage = {
  read(key: string): string | null;
  write(key: string, value: string): void;
};

/** The editor page's own localStorage, which is what the extension page actually uses. */
export const pageLocalStorage: ThemeStorage = {
  read(key: string): string | null {
    return window.localStorage.getItem(key);
  },
  write(key: string, value: string): void {
    window.localStorage.setItem(key, value);
  },
};

export type StoredThemeConfig = {
  /** The element that carries the theme attribute: the page's <html>. */
  root: HTMLElement;
  storage: ThemeStorage;
  /** The key the choice is stored under. */
  storageKey: string;
};

/**
 * Puts a stored choice in force, and nothing else. This is what the boot script runs before the
 * page is parsed, so that the first paint already has the right palette.
 *
 * Nothing stored, or a value that is not one of the three choices, leaves the attribute the page
 * ships with in place: `startTheme` is what reports such a value and replaces it, once the page it
 * reports into exists.
 */
export function applyStoredTheme(config: StoredThemeConfig): void {
  const stored = config.storage.read(config.storageKey);
  if (stored === null) return;
  const choice = asThemeChoice(stored);
  if (choice === null) return;
  config.root.setAttribute(THEME_ATTRIBUTE, choice);
}

export type ThemeConfig = {
  /** The toolbar's theme control; this module fills it with the three choices. */
  select: HTMLSelectElement;
  /** The element that carries the theme attribute: the page's <html>. */
  root: HTMLElement;
  storage: ThemeStorage;
  /** The key the choice is stored under. */
  storageKey: string;
  /** In force when nothing is stored, and in place of a value that is not one of the choices. */
  firstRunChoice: ThemeChoice;
  /** Told about a stored or selected value that is not one of the three choices. */
  report: (message: string) => void;
};

/**
 * Fills the control, puts the choice in force, and keeps the two in step from then on.
 *
 * Call it before the page builds anything else: it is what decides whether the first paint is light
 * or dark.
 */
export function startTheme(config: ThemeConfig): void {
  fillControl(config.select);

  const stored = config.storage.read(config.storageKey);
  if (stored === null) {
    // A first run: nothing has been chosen yet, and nothing is written until the user chooses.
    showChoice(config, config.firstRunChoice);
  } else {
    const choice = asThemeChoice(stored);
    if (choice === null) {
      replaceUnknown(config, stored);
    } else {
      showChoice(config, choice);
    }
  }

  config.select.addEventListener('change', () => {
    const picked = asThemeChoice(config.select.value);
    if (picked === null) {
      // Only the options filled in above can be picked, so this is the control disagreeing with
      // this module; it is reported and the first-run choice is put back rather than guessed at.
      replaceUnknown(config, config.select.value);
      return;
    }
    showChoice(config, picked);
    config.storage.write(config.storageKey, picked);
  });
}

/** `value` as one of the three choices, or null when it is not one of them. */
export function asThemeChoice(value: string): ThemeChoice | null {
  const found = THEME_CHOICES.find((choice) => choice === value);
  return found === undefined ? null : found;
}

function fillControl(select: HTMLSelectElement): void {
  select.replaceChildren(
    // The control's own document, not an ambient one: every element this module makes belongs to
    // the page its caller named.
    ...THEME_CHOICES.map((choice) => {
      const option = select.ownerDocument.createElement('option');
      option.value = choice;
      option.textContent = `${THEME_LABELS[choice]} theme`;
      return option;
    }),
  );
}

/** Puts `choice` in force on the root element and on the control. It stores nothing. */
function showChoice(config: ThemeConfig, choice: ThemeChoice): void {
  config.root.setAttribute(THEME_ATTRIBUTE, choice);
  config.select.value = choice;
}

/** A value that is none of the three choices: say so, and store the first-run choice in its place. */
function replaceUnknown(config: ThemeConfig, value: string): void {
  const names = THEME_CHOICES.map((choice) => THEME_LABELS[choice]).join(', ');
  config.report(
    `${JSON.stringify(value)} is not one of the three themes (${names}), so the theme is ${THEME_LABELS[config.firstRunChoice]} again.`,
  );
  showChoice(config, config.firstRunChoice);
  config.storage.write(config.storageKey, config.firstRunChoice);
}
