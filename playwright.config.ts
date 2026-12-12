/**
 * End-to-end suite: the built extension (`dist/`) driven in Playwright's Chromium against fake
 * chatgpt.com pages. See e2e/clipEditor.e2e.ts.
 *
 * Run it with `npm run e2e`, which builds `dist/` first and names the run directory in
 * CDE_E2E_ARTIFACTS — the one place that says where screenshots, PDFs, downloaded exports, browser
 * profiles and Playwright's own output go. There is no default for it (see e2e/paths.ts), so the
 * variable has to be set for a bare `npx playwright test` too.
 *
 * Each test drives a whole browser profile of its own, one tab at a time, so the suite runs in a
 * single worker with no retries: a failure is a result, not something to paper over by re-running.
 */

import { defineConfig } from '@playwright/test';
import { PLAYWRIGHT_OUTPUT_DIR } from './e2e/paths';

export default defineConfig({
  testDir: './e2e',
  // `*.e2e.ts`, not the usual `*.spec.ts`: `npm test` (vitest) collects every `*.spec.ts` in the
  // repository, and these tests need a browser and the built extension, not jsdom.
  testMatch: '**/*.e2e.ts',
  outputDir: PLAYWRIGHT_OUTPUT_DIR,
  fullyParallel: false,
  workers: 1,
  retries: 0,
  forbidOnly: true,
  timeout: 120_000,
  expect: { timeout: 15_000 },
  reporter: [['list']],
});
