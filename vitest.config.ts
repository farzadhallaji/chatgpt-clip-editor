// Vitest settings. Everything else is vitest's own default, including which files it collects.
//
// `css.include`: test/theme.test.ts reads static/document.css and static/editor.css as text (with
// Vite's `?raw`) to check that the night palette can never reach the printed page. Vitest replaces
// every request for a `.css` file with an empty string unless CSS processing is enabled for it, so
// without this the two stylesheets would arrive empty and those assertions would pass on nothing.
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    css: { include: [/static\/(?:document|editor)\.css/] },
  },
});
