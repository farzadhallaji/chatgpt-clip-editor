/**
 * Starts the real extension in a real browser and serves the fake chatgpt.com pages to it.
 *
 * Chrome extensions need a persistent context, and branded Chrome no longer accepts
 * `--load-extension`, so the suite runs Playwright's own Chromium (`channel: 'chromium'`) with a
 * fresh user data directory. The extension id comes from the URL of its service worker, which is the
 * background worker of `dist/`.
 *
 * Every http(s) request of the run is answered here: the six fake conversations are fulfilled
 * with the HTML from ./chatPages.ts (so the content script declared for `https://chatgpt.com/*`
 * really injects), the pictures they load with the bytes listed there, and the requests for a chat's
 * data with what `CHAT_DATA` lists, if they carry its access token; anything else is aborted
 * and recorded, which is how the suite can state that an exported file loads with no network at
 * all.
 */

import { chromium } from '@playwright/test';
import type { BrowserContext, Page, Route, Worker } from '@playwright/test';
import { mkdirSync, rmSync } from 'node:fs';
import type { ChatPage } from './chatPages';
import { CARD_PAGE, CHAT_DATA, LAYOUT_PAGE, LEGACY_PAGE, LONG_PAGE, PAGE_ASSETS, UNIT_PAGE, WIDGET_PAGE } from './chatPages';
import { ARTIFACT_ROOT, DIST_DIR, DOWNLOAD_DIR, PROFILE_DIR } from './paths';

export type ExtensionRun = {
  context: BrowserContext;
  /** `chrome-extension://<id>/editor.html`, the page the extension opens for the editor. */
  editorUrl: string;
  /** Every http(s) URL the run refused to let out to the network, in request order. */
  blockedRequests: string[];
  /** Every request for a chat's data (see `CHAT_DATA`), in request order, and whether it carried the access token. */
  chatDataRequests: { url: string; authorized: boolean }[];
};

const FAKE_PAGES: readonly ChatPage[] = [LEGACY_PAGE, UNIT_PAGE, WIDGET_PAGE, LAYOUT_PAGE, CARD_PAGE, LONG_PAGE];

const VIEWPORT = { width: 1360, height: 900 };
const SERVICE_WORKER_TIMEOUT_MS = 20_000;

/** `profileName` separates the stories: each gets its own, freshly wiped, user data directory. */
export async function launchExtension(input: { profileName: string }): Promise<ExtensionRun> {
  for (const directory of [ARTIFACT_ROOT, DOWNLOAD_DIR]) {
    mkdirSync(directory, { recursive: true });
  }
  const profileDir = `${PROFILE_DIR}/${input.profileName}`;
  rmSync(profileDir, { recursive: true, force: true });
  mkdirSync(profileDir, { recursive: true });

  const context = await chromium.launchPersistentContext(profileDir, {
    channel: 'chromium',
    headless: true,
    viewport: VIEWPORT,
    acceptDownloads: true,
    downloadsPath: DOWNLOAD_DIR,
    args: [`--disable-extensions-except=${DIST_DIR}`, `--load-extension=${DIST_DIR}`],
  });

  const blockedRequests: string[] = [];
  const chatDataRequests: { url: string; authorized: boolean }[] = [];
  const answer = async (route: Route): Promise<void> => {
    const url = route.request().url();
    const fake = FAKE_PAGES.find((candidate) => candidate.url === url);
    if (fake !== undefined) {
      await route.fulfill({
        status: 200,
        contentType: 'text/html; charset=utf-8',
        body: fake.html,
      });
      return;
    }
    const asset = PAGE_ASSETS.find((candidate) => candidate.url === url);
    if (asset !== undefined) {
      await route.fulfill({ status: 200, contentType: asset.contentType, body: asset.body });
      return;
    }
    const data = CHAT_DATA.find((candidate) => candidate.url === url);
    if (data !== undefined) {
      const headers = await route.request().allHeaders();
      const authorized = data.bearer === null || headers.authorization === `Bearer ${data.bearer}`;
      chatDataRequests.push({ url, authorized });
      await route.fulfill(authorized ? { status: 200, json: data.json } : { status: 401, json: { detail: 'Unauthorized' } });
      return;
    }
    blockedRequests.push(url);
    await route.abort('blockedbyclient');
  };
  await context.route('http://**/*', answer);
  await context.route('https://**/*', answer);

  const worker = await serviceWorker(context);
  const extensionId = new URL(worker.url()).host;
  return { context, editorUrl: `chrome-extension://${extensionId}/editor.html`, blockedRequests, chatDataRequests };
}

/** The extension's background worker, whose URL carries the id Chrome gave the extension. */
async function serviceWorker(context: BrowserContext): Promise<Worker> {
  const running = context.serviceWorkers();
  const first = running[0];
  if (first !== undefined) return first;
  return context.waitForEvent('serviceworker', { timeout: SERVICE_WORKER_TIMEOUT_MS });
}

/** Opens one fake conversation and waits until the content script has built its overlay. */
export async function openChatPage(run: ExtensionRun, chat: ChatPage): Promise<Page> {
  const page = await run.context.newPage();
  await page.goto(chat.url, { waitUntil: 'load' });
  await page.locator('#chatgpt-clip-editor-overlay').waitFor({ state: 'attached' });
  return page;
}

/** The editor tabs currently open, in the order the browser reports them. */
export function editorPages(run: ExtensionRun): Page[] {
  return run.context.pages().filter((page) => page.url().startsWith(run.editorUrl));
}
