// @vitest-environment jsdom
/**
 * The theme module on its own: what it offers, what it reads, what it refuses, what it stores and
 * what it puts on the page.
 *
 * Then the two shipped stylesheets, which have to agree with it: the night palette may only be
 * switched in under `@media screen` — that, and nothing else, is what makes printing always light —
 * and every property it switches must exist in the light palette on `:root`. The renderer paints
 * the night copy of a picture in the night text colour, so that colour has to match the palette's.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ThemeChoice, ThemeStorage } from '../src/editor/theme';
import { NIGHT_TEXT_INK } from '../src/render/markdown';
import { CARD_FRAME_COLOR, CARD_SURFACE_COLOR } from '../src/render/latex';
import {
  THEME_ATTRIBUTE,
  THEME_CHOICES,
  THEME_LABELS,
  THEME_STORAGE_KEY,
  applyStoredTheme,
  asThemeChoice,
  startTheme,
} from '../src/editor/theme';

/** Built at runtime so that TypeScript does not try to resolve Vite's `?raw` query. */
const DOCUMENT_FILE = 'document';
const EDITOR_FILE = 'editor';
const DOCUMENT_CSS = ((await import(`../static/${DOCUMENT_FILE}.css?raw`)) as { default: string })
  .default;
const EDITOR_CSS = ((await import(`../static/${EDITOR_FILE}.css?raw`)) as { default: string }).default;
const EDITOR_HTML = ((await import(`../static/${EDITOR_FILE}.html?raw`)) as { default: string })
  .default;
const BUILD_FILE = 'build';
const BUILD_SCRIPT = ((await import(`../${BUILD_FILE}.mjs?raw`)) as { default: string }).default;

const STORAGE_KEY = 'test/theme';

type Harness = {
  select: HTMLSelectElement;
  root: HTMLElement;
  storage: ThemeStorage;
  /** What the store holds, so a test can read what was written. */
  held: Map<string, string>;
  reported: string[];
};

function harness(stored: string | null): Harness {
  const held = new Map<string, string>();
  if (stored !== null) held.set(STORAGE_KEY, stored);
  const select = document.createElement('select');
  const root = document.createElement('html');
  document.body.replaceChildren(select);
  return {
    select,
    root,
    held,
    reported: [],
    storage: {
      read(key: string): string | null {
        const value = held.get(key);
        return value === undefined ? null : value;
      },
      write(key: string, value: string): void {
        held.set(key, value);
      },
    },
  };
}

function start(input: { on: Harness; firstRunChoice: ThemeChoice }): void {
  startTheme({
    select: input.on.select,
    root: input.on.root,
    storage: input.on.storage,
    storageKey: STORAGE_KEY,
    firstRunChoice: input.firstRunChoice,
    report: (message) => {
      input.on.reported.push(message);
    },
  });
}

function inForce(on: Harness): { attribute: string | null; control: string } {
  return { attribute: on.root.getAttribute(THEME_ATTRIBUTE), control: on.select.value };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('the three choices', () => {
  it('are system, light and dark, shown as System, Light and Night', () => {
    expect(THEME_CHOICES).toEqual(['system', 'light', 'dark']);
    expect(THEME_LABELS).toEqual({ system: 'System', light: 'Light', dark: 'Night' });
  });

  it('are the only values asThemeChoice accepts', () => {
    expect(THEME_CHOICES.map((choice) => asThemeChoice(choice))).toEqual([...THEME_CHOICES]);
    for (const other of ['', ' ', 'Dark', 'night', 'DARK', 'system light', 'null']) {
      expect(asThemeChoice(other)).toBeNull();
    }
  });

  it('fill the control, in that order', () => {
    const on = harness(null);
    start({ on, firstRunChoice: 'system' });

    expect([...on.select.options].map((option) => option.value)).toEqual(['system', 'light', 'dark']);
    expect([...on.select.options].map((option) => option.textContent)).toEqual([
      'System theme',
      'Light theme',
      'Night theme',
    ]);
  });

  /**
   * The options belong to the page the caller named, not to whatever document happens to be global:
   * the module takes its `select` and `root` from its config and must take nothing else from the
   * environment. With no global `document` at all, building them may only go through the control.
   */
  it('are built in the document the caller named, not in an ambient one', () => {
    const page = document.implementation.createHTMLDocument('another page');
    const on = harness(null);
    on.select = page.createElement('select');
    on.root = page.documentElement;
    vi.stubGlobal('document', undefined);

    start({ on, firstRunChoice: 'system' });

    expect([...on.select.options].map((option) => option.ownerDocument)).toEqual([page, page, page]);
    expect(on.select.options).toHaveLength(THEME_CHOICES.length);
  });
});

/**
 * What the boot script runs before the page is parsed (src/editor/themeBoot.ts): the stored choice
 * and nothing else. It never writes, never reports and never touches a control, because at that
 * point there is no page to report into — that is startTheme's half of the job.
 */
describe('applying the stored theme before the page exists', () => {
  function rootWithShippedTheme(): HTMLElement {
    const root = document.createElement('html');
    root.setAttribute(THEME_ATTRIBUTE, 'system');
    return root;
  }

  it('is kept under the one key both entry points state', () => {
    expect(THEME_STORAGE_KEY).toBe('chatgpt-clip-editor/theme');
  });

  it('puts a stored choice in force without writing anything', () => {
    for (const stored of THEME_CHOICES) {
      const on = harness(stored);
      const root = rootWithShippedTheme();

      applyStoredTheme({ root, storage: on.storage, storageKey: STORAGE_KEY });

      expect(root.getAttribute(THEME_ATTRIBUTE)).toBe(stored);
      expect([...on.held]).toEqual([[STORAGE_KEY, stored]]);
    }
  });

  it('leaves the theme the page ships with in place when nothing is stored', () => {
    const on = harness(null);
    const root = rootWithShippedTheme();

    applyStoredTheme({ root, storage: on.storage, storageKey: STORAGE_KEY });

    expect(root.getAttribute(THEME_ATTRIBUTE)).toBe('system');
    expect([...on.held]).toEqual([]);
  });

  /** A value it cannot read is startTheme's to report, so this leaves the page as it shipped. */
  it('leaves it in place for a stored value that is not one of the choices', () => {
    const on = harness('neon');
    const root = rootWithShippedTheme();

    applyStoredTheme({ root, storage: on.storage, storageKey: STORAGE_KEY });

    expect(root.getAttribute(THEME_ATTRIBUTE)).toBe('system');
    expect(on.held.get(STORAGE_KEY)).toBe('neon');
  });
});

describe('starting the theme', () => {
  it('uses the first-run choice its caller states when nothing is stored', () => {
    const on = harness(null);
    start({ on, firstRunChoice: 'system' });

    expect(inForce(on)).toEqual({ attribute: 'system', control: 'system' });
    expect(on.reported).toEqual([]);
    // Nothing is written before the user chooses, so "nothing stored" keeps meaning a first run.
    expect([...on.held]).toEqual([]);
  });

  /** The same module with another first-run choice: it is the caller's value, not the module's. */
  it('uses light when that is the first-run choice', () => {
    const on = harness(null);
    start({ on, firstRunChoice: 'light' });

    expect(inForce(on)).toEqual({ attribute: 'light', control: 'light' });
  });

  it('puts a stored choice in force without writing anything', () => {
    for (const stored of THEME_CHOICES) {
      const on = harness(stored);
      start({ on, firstRunChoice: 'system' });

      expect(inForce(on)).toEqual({ attribute: stored, control: stored });
      expect(on.reported).toEqual([]);
      expect([...on.held]).toEqual([[STORAGE_KEY, stored]]);
    }
  });

  it('reports a stored value that is not a choice and replaces it with the first-run choice', () => {
    const on = harness('neon');
    start({ on, firstRunChoice: 'system' });

    expect(on.reported).toEqual([
      '"neon" is not one of the three themes (System, Light, Night), so the theme is System again.',
    ]);
    expect(inForce(on)).toEqual({ attribute: 'system', control: 'system' });
    expect(on.held.get(STORAGE_KEY)).toBe('system');
  });
});

describe('choosing in the control', () => {
  it('puts the choice in force and stores it', () => {
    const on = harness(null);
    start({ on, firstRunChoice: 'system' });

    for (const picked of ['dark', 'light', 'system']) {
      on.select.value = picked;
      on.select.dispatchEvent(new Event('change'));

      expect(inForce(on)).toEqual({ attribute: picked, control: picked });
      expect(on.held.get(STORAGE_KEY)).toBe(picked);
    }
    expect(on.reported).toEqual([]);
  });

  /**
   * The guard on the way back out of the control. Only the three options above can be picked, so
   * this takes a fourth one added from outside — which is the only way the control can disagree
   * with this module, and must be reported rather than guessed at.
   */
  it('reports a value that is not a choice instead of applying it', () => {
    const on = harness(null);
    start({ on, firstRunChoice: 'system' });
    on.select.value = 'dark';
    on.select.dispatchEvent(new Event('change'));

    const smuggled = document.createElement('option');
    smuggled.value = 'neon';
    on.select.append(smuggled);
    on.select.value = 'neon';
    on.select.dispatchEvent(new Event('change'));

    expect(on.reported).toEqual([
      '"neon" is not one of the three themes (System, Light, Night), so the theme is System again.',
    ]);
    expect(on.root.getAttribute(THEME_ATTRIBUTE)).toBe('system');
    expect(on.held.get(STORAGE_KEY)).toBe('system');
  });
});

describe('static/editor.html', () => {
  it('ships the system theme on its root element, before any script runs', () => {
    expect(EDITOR_HTML).toMatch(/<html[^>]*\sdata-theme="system"/);
  });

  it('ships the theme control empty, for the module to fill', () => {
    expect(EDITOR_HTML).toMatch(/<select class="ed-select" id="ed-theme" aria-label="Theme"><\/select>/);
  });

  /**
   * The whole point of keeping the choice in a synchronous store: the boot script has to run before
   * the browser can paint, which it only does as a plain parser-blocking script ahead of everything
   * else. `defer` on it would put it back after the document is parsed — where editor.js runs, and
   * where a frame of the shipped `data-theme="system"` can already have reached the screen.
   */
  it('loads the theme boot script first, without defer, ahead of the styles and of editor.js', () => {
    const scripts = [...EDITOR_HTML.matchAll(/<script\b[^>]*>/g)].map((match) => match[0]);
    expect(scripts).toEqual([
      '<script src="theme-boot.js">',
      '<script src="editor.js" defer>',
    ]);

    const bootAt = EDITOR_HTML.indexOf('theme-boot.js');
    const firstStyleAt = EDITOR_HTML.indexOf('<link rel="stylesheet"');
    const bodyAt = EDITOR_HTML.indexOf('<body');
    expect(bootAt).toBeGreaterThan(-1);
    expect(bootAt).toBeLessThan(firstStyleAt);
    expect(firstStyleAt).toBeLessThan(bodyAt);
  });

  /** A script the build does not write is a 404 in the page and a light first paint again. */
  it('loads only scripts build.mjs bundles', () => {
    const loaded = [...EDITOR_HTML.matchAll(/<script src="([^"]+)\.js"/g)].map((match) => match[1]);
    expect(loaded).toEqual(['theme-boot', 'editor']);

    const bundled = [...BUILD_SCRIPT.matchAll(/^\s+'?([a-z-]+)'?: '(src\/[^']+\.ts)',$/gm)].map(
      (match) => match[1],
    );
    expect(bundled).toContain('editor');
    expect(loaded.filter((name) => !bundled.includes(name))).toEqual([]);
  });
});

type CssRule = {
  selector: string;
  body: string;
  /** The preludes of the at-rules this rule sits inside, outermost first. */
  atRules: string[];
};

/**
 * The style rules of a stylesheet with the at-rules they sit inside. Enough for these files, which
 * nest nothing but plain rules inside `@media` and `@keyframes`.
 */
function rulesOf(css: string): CssRule[] {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const rules: CssRule[] = [];
  const open: { prelude: string; bodyStart: number }[] = [];
  let preludeStart = 0;
  for (let at = 0; at < text.length; at += 1) {
    const character = text[at];
    if (character === '{') {
      open.push({ prelude: text.slice(preludeStart, at).trim(), bodyStart: at + 1 });
      preludeStart = at + 1;
      continue;
    }
    if (character !== '}') continue;
    const closing = open.pop();
    if (closing === undefined) throw new Error(`a } at ${String(at)} closes nothing`);
    if (!closing.prelude.startsWith('@')) {
      rules.push({
        selector: closing.prelude,
        body: text.slice(closing.bodyStart, at),
        atRules: open.map((entry) => entry.prelude),
      });
    }
    preludeStart = at + 1;
  }
  if (open.length > 0) throw new Error(`${String(open.length)} block(s) are never closed`);
  return rules;
}

/** The custom properties a rule body assigns, in order. */
function propertiesSetIn(body: string): string[] {
  const names: string[] = [];
  for (const match of body.matchAll(/(--[a-z0-9-]+)\s*:/g)) {
    const name = match[1];
    if (name !== undefined) names.push(name);
  }
  return names;
}

/** The custom properties a rule body reads through `var()`, in order. */
function propertiesReadIn(body: string): string[] {
  const names: string[] = [];
  for (const match of body.matchAll(/var\(\s*(--[a-z0-9-]+)/g)) {
    const name = match[1];
    if (name !== undefined) names.push(name);
  }
  return names;
}

describe('static/document.css and the night copy of a picture', () => {
  const rules = rulesOf(DOCUMENT_CSS);
  const rootRule = rules.find((rule) => rule.selector === ':root' && rule.atRules.length === 0);
  const nightRules = rules.filter((rule) => rule.selector.includes('data-theme'));

  /** The value a rule body assigns to one custom property, or null when it assigns none. */
  function valueIn(body: string, name: string): string | null {
    const match = new RegExp(`${name}\\s*:\\s*([^;]+);`).exec(body);
    return match === null || match[1] === undefined ? null : match[1].trim();
  }

  it('paints it in the night text colour of the palette', () => {
    if (rootRule === undefined) throw new Error('the stylesheet has no :root rule of its own');
    expect(valueIn(rootRule.body, '--cd-night-text')).toBe(NIGHT_TEXT_INK);
  });

  it("draws a card in the LaTeX in the light palette's frame and shade", () => {
    if (rootRule === undefined) throw new Error('the stylesheet has no :root rule of its own');
    expect([valueIn(rootRule.body, '--cd-rule'), valueIn(rootRule.body, '--cd-card-surface')]).toEqual([CARD_FRAME_COLOR, CARD_SURFACE_COLOR]);
  });

  it('shows the light-ink copy under the light palette and the night-ink copy under the night one', () => {
    if (rootRule === undefined) throw new Error('the stylesheet has no :root rule of its own');
    expect([valueIn(rootRule.body, '--cd-light-ink-display'), valueIn(rootRule.body, '--cd-night-ink-display')]).toEqual(['inline', 'none']);
    expect(nightRules).toHaveLength(2);
    for (const rule of nightRules) {
      expect([valueIn(rule.body, '--cd-light-ink-display'), valueIn(rule.body, '--cd-night-ink-display')]).toEqual(['none', 'inline']);
    }
    const display = (selector: string): string | null => {
      const rule = rules.find((candidate) => candidate.selector === selector && candidate.atRules.length === 0);
      return rule === undefined ? null : valueIn(rule.body, 'display');
    };
    expect(display('.cd-content img.cd-light-ink')).toBe('var(--cd-light-ink-display)');
    expect(display('.cd-content img.cd-night-ink')).toBe('var(--cd-night-ink-display)');
  });
});

describe.each([
  { file: 'static/document.css', css: DOCUMENT_CSS, prefix: '--cd-' },
  { file: 'static/editor.css', css: EDITOR_CSS, prefix: '--ed-' },
])('$file', ({ css, prefix }) => {
  const rules = rulesOf(css);
  const rootRules = rules.filter((rule) => rule.selector === ':root' && rule.atRules.length === 0);
  const nightRules = rules.filter((rule) => rule.selector.includes('data-theme'));

  it('switches to the night palette for data-theme="dark" and for a dark OS under "system"', () => {
    expect(nightRules.map((rule) => rule.selector)).toEqual([
      ':root[data-theme="dark"]',
      ':root[data-theme="system"]',
    ]);
    expect(nightRules[1]?.atRules).toEqual(['@media screen and (prefers-color-scheme: dark)']);
  });

  /** Print never sees the night palette, which is the whole mechanism behind "print is light". */
  it('switches it in under @media screen only, and never touches the palette in print', () => {
    for (const rule of nightRules) {
      expect([rule.selector, rule.atRules.length]).toEqual([rule.selector, 1]);
      expect(rule.atRules[0]?.startsWith('@media screen')).toBe(true);
    }
    const inPrint = rules.filter((rule) => rule.atRules.some((atRule) => atRule.includes('print')));
    expect(inPrint.length).toBeGreaterThan(0);
    expect(inPrint.flatMap((rule) => propertiesSetIn(rule.body))).toEqual([]);
  });

  it('declares every property the night palette uses, light values and night values alike', () => {
    expect(rootRules).toHaveLength(1);
    const rootRule = rootRules[0];
    if (rootRule === undefined) throw new Error('the stylesheet has no :root rule of its own');
    const declared = propertiesSetIn(rootRule.body);
    expect(declared.filter((name) => !name.startsWith(prefix))).toEqual([]);

    const switchedLists = nightRules.map((rule) => propertiesSetIn(rule.body));
    for (const switched of switchedLists) {
      expect(switched.length).toBeGreaterThan(0);
      // Both night rules switch the same properties, each has a light value on :root, and each
      // night value they read is declared there too — so none can quietly resolve to nothing.
      expect(switched).toEqual(switchedLists[0]);
      expect(switched.filter((name) => !declared.includes(name))).toEqual([]);
    }
    for (const rule of nightRules) {
      expect(propertiesReadIn(rule.body).filter((name) => !declared.includes(name))).toEqual([]);
    }
  });

  it('leaves no colour literal outside the palette on :root', () => {
    const outside = rules
      .filter((rule) => !(rule.selector === ':root' && rule.atRules.length === 0))
      .flatMap((rule) => [...rule.body.matchAll(/#[0-9a-fA-F]{3,8}\b/g)].map((match) => match[0]));
    // The one exception: the white paper the editor's print rules put under the printed document.
    expect(outside.filter((literal) => literal !== '#fff')).toEqual([]);
  });
});
