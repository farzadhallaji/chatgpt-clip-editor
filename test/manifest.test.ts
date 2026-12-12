/**
 * The shipped manifest against the code that has to agree with it.
 *
 * `CHAT_TAB_PATTERN` in src/protocol.ts is what the background worker and the editor's tab drawer
 * pass to `chrome.tabs.query`; static/manifest.json is what actually decides where the content
 * script runs and which host the extension may read. A change to one of them without the other
 * would leave the drawer looking for tabs the clipper is not in, so this test ties them together.
 */

import { describe, expect, it } from 'vitest';

import { CHAT_TAB_PATTERN, EDITOR_PAGE, OTHER_SITE_IMAGE_ORIGINS } from '../src/protocol';

/** Built at runtime so that TypeScript does not try to resolve Vite's `?raw` query. */
const MANIFEST_FILE = 'manifest';
const MANIFEST_TEXT = ((await import(`../static/${MANIFEST_FILE}.json?raw`)) as { default: string })
  .default;

type Manifest = {
  manifest_version: number;
  permissions: string[];
  host_permissions: string[];
  optional_host_permissions: string[];
  content_scripts: { matches: string[]; js: string[] }[];
  action: Record<string, unknown>;
  background: { service_worker: string };
};

const manifest = JSON.parse(MANIFEST_TEXT) as Manifest;

describe('static/manifest.json', () => {
  it('declares the chat pages with exactly the pattern the code queries for', () => {
    expect(manifest.content_scripts.map((script) => script.matches)).toEqual([[CHAT_TAB_PATTERN]]);
    expect(manifest.host_permissions).toEqual([CHAT_TAB_PATTERN]);
  });

  it('is the MV3 manifest the build expects', () => {
    expect(manifest.manifest_version).toBe(3);
    expect(manifest.background.service_worker).toBe('background.js');
    expect(manifest.content_scripts[0]?.js).toEqual(['content.js']);
    // The editor page the background worker opens, and the file the build writes it to.
    expect(EDITOR_PAGE).toBe('editor.html');
  });

  it('asks for storage, unlimitedStorage and scripting, and nothing else', () => {
    // unlimitedStorage: a clip carries its images as data URLs, which pushes a workspace past the
    // 10 MB quota of chrome.storage.local. scripting: injecting into chatgpt.com tabs already open.
    expect([...manifest.permissions].sort()).toEqual(['scripting', 'storage', 'unlimitedStorage']);
  });

  /**
   * Images ChatGPT serves from another host can only be fetched once the user grants that host, so
   * the grant has to be offered: the editor's Settings panel calls
   * `chrome.permissions.request({ origins: ['https://*\/*'] })` and the background worker checks
   * `chrome.permissions.contains` before it fetches. A request Chrome has not been told about in
   * `optional_host_permissions` is refused, so this key is what makes that button work.
   */
  it('offers every https host as an optional permission, granted only on request', () => {
    expect(manifest.optional_host_permissions).toEqual(['https://*/*']);
    // The Settings button requests exactly what the manifest offers; anything else Chrome refuses.
    expect(OTHER_SITE_IMAGE_ORIGINS).toEqual(manifest.optional_host_permissions);
    // Still optional: nothing beyond chatgpt.com is granted at install time.
    expect(manifest.host_permissions).not.toContain('https://*/*');
  });
});
