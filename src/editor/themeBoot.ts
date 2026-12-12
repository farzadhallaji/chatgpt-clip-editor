/**
 * The editor page's first script: it puts the stored theme on <html> before the body is parsed.
 *
 * static/editor.html loads it in <head>, without `defer` and ahead of the stylesheets, because that
 * is the only way the attribute is in force at the first paint: `editor.js` is deferred and runs
 * after the document has been parsed, by which time the browser may already have painted a frame of
 * the shipped `data-theme="system"` — a white one for a Night user on a light desktop. MV3 forbids
 * an inline script, so this is a bundle of its own (see build.mjs).
 *
 * It does no more than that. The control, a stored value that is no longer one of the choices, and
 * writing a new one belong to src/editor/main.ts, which calls `startTheme` once the page exists.
 */

import { THEME_STORAGE_KEY, applyStoredTheme, pageLocalStorage } from './theme';

applyStoredTheme({
  root: document.documentElement,
  storage: pageLocalStorage,
  storageKey: THEME_STORAGE_KEY,
});
