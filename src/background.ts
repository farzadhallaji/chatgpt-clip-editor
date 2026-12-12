/**
 * Background service worker.
 *
 * Three jobs:
 *  - `ClipRequest` from a content script: validate every clip, write them all under
 *    `${CLIP_KEY_PREFIX}${clip.id}` in ONE chrome.storage.local.set call, then make sure an editor
 *    tab exists (created in the background so clipping never steals focus from the chat).
 *  - `FocusEditorRequest` from a second editor tab, and clicks on the toolbar action: bring the
 *    existing editor tab (and its window) to the front, or open one.
 *  - `FetchImageRequest` from a content script: an image whose host the content script may not
 *    read. The worker holds the optional host permission the user granted, so it fetches the bytes
 *    and answers with a data URL.
 *  - `runtime.onInstalled`: inject content.js into chatgpt.com tabs that were already open, since a
 *    freshly installed or updated extension does not run in them until they reload.
 *
 * The editor tab is found with chrome.runtime.getContexts (Chrome 116+, MV3), which lists this
 * extension's own running contexts and needs no permission. chrome.tabs.query with a
 * chrome-extension:// URL filter would need the broad "tabs" permission instead.
 */

import { describeError } from './errorText';
import { parseClip } from './model';
import type { Clip } from './model';
import { CHAT_TAB_PATTERN, CLIP_KEY_PREFIX, EDITOR_PAGE, IMAGE_MAX_BYTES } from './protocol';
import type { ClipResponse, FetchImageResponse, FocusEditorResponse } from './protocol';

const CONTENT_SCRIPT_FILE = 'content.js';

/** The image types a picture in a clip may carry; anything else is not a picture. */
const IMAGE_CONTENT_TYPE_PREFIX = 'image/';

/**
 * How long the worker waits for one image.
 *
 * The chat tab disables its buttons while it inlines the images of a clip, one after another, so a
 * host that never answers has to end in a failure the user is told about rather than in a wait with
 * no end.
 */
const FETCH_IMAGE_TIMEOUT_MS = 15000;

/**
 * base64 is built in chunks: `String.fromCharCode(...bytes)` overflows the call stack on a large
 * image. A service worker has no FileReader-based shortcut it can rely on, so the bytes are encoded
 * here.
 */
const BASE64_CHUNK_BYTES = 0x1000;

type EditorTab = { tabId: number; windowId: number };

/** The editor-tab check and creation in flight, so two clips at once cannot open two tabs. */
let editorTabWork: Promise<void> = Promise.resolve();

chrome.runtime.onMessage.addListener(onMessage);
chrome.action.onClicked.addListener(onActionClicked);
chrome.runtime.onInstalled.addListener(onInstalled);

/**
 * Returning the literal `true` keeps the message channel open until sendResponse runs, which is
 * what both handlers need (they await storage and tab calls).
 */
function onMessage(
  message: unknown,
  sender: chrome.runtime.MessageSender,
  sendResponse: (response: ClipResponse | FocusEditorResponse | FetchImageResponse) => void,
): true | undefined {
  const type = messageType(message);
  if (type === 'clip') {
    storeClips(message).then(sendResponse, (error: unknown) => {
      sendResponse({ ok: false, error: describeError(error) });
    });
    return true;
  }
  if (type === 'fetchImage') {
    fetchImage(message).then(sendResponse, (error: unknown) => {
      sendResponse({ ok: false, reason: 'failed', error: describeError(error) });
    });
    return true;
  }
  if (type === 'focusEditor') {
    // The asking tab is itself an editor tab (the second one), so it is never the answer.
    focusEditorTab({ exceptTabId: sender.tab === undefined ? undefined : sender.tab.id }).then(
      () => {
        sendResponse({ ok: true });
      },
      (error: unknown) => {
        sendResponse({ ok: false, error: describeError(error) });
      },
    );
    return true;
  }
  return undefined;
}

function onActionClicked(): void {
  focusEditorTab({ exceptTabId: undefined }).catch((error: unknown) => {
    console.error('chatgpt-clip-editor: could not open the editor tab', error);
  });
}

function onInstalled(): void {
  injectIntoOpenChatTabs().catch((error: unknown) => {
    console.error('chatgpt-clip-editor: could not list open chatgpt.com tabs', error);
  });
}

async function storeClips(message: unknown): Promise<ClipResponse> {
  const clips = parseClipRequest(message);
  const items: Record<string, Clip> = {};
  for (const clip of clips) {
    items[`${CLIP_KEY_PREFIX}${clip.id}`] = clip;
  }
  await chrome.storage.local.set(items);
  await ensureEditorTab();
  return { ok: true, stored: clips.length };
}

/**
 * One image from a host the content script may not read itself.
 *
 * The permission is checked first and reported as its own reason, because the answer the user needs
 * then is not "this failed" but "grant the permission in the editor's Settings". Page cookies are
 * deliberately not sent: a picture of another site needs none, and the worker has no business
 * replaying the user's credentials to third parties.
 *
 * The request carries an explicit deadline and the answer an explicit byte budget, so one slow or
 * enormous third-party picture cannot leave the chat tab waiting or blow the size of the clip.
 */
async function fetchImage(message: unknown): Promise<FetchImageResponse> {
  const url = parseFetchImageRequest(message);
  const origin = originPatternOf(url);
  if (!(await chrome.permissions.contains({ origins: [origin] }))) {
    return { ok: false, reason: 'permission', error: `the extension may not read ${origin}` };
  }
  let response: Response;
  try {
    response = await fetch(url, {
      credentials: 'omit',
      signal: AbortSignal.timeout(FETCH_IMAGE_TIMEOUT_MS),
    });
  } catch (error) {
    if (!isTimeout(error)) throw error;
    return { ok: false, reason: 'failed', error: `no answer within ${FETCH_IMAGE_TIMEOUT_MS} ms` };
  }
  if (!response.ok) {
    return { ok: false, reason: 'failed', error: `${response.status} ${response.statusText}` };
  }
  const contentType = response.headers.get('content-type');
  if (contentType === null || !contentType.startsWith(IMAGE_CONTENT_TYPE_PREFIX)) {
    return {
      ok: false,
      reason: 'failed',
      error: `the answer is ${contentType === null ? 'of no stated type' : contentType}, not an image`,
    };
  }
  // On the header first, so a picture past the budget costs no memory at all; a server that states
  // no length is caught by the second check, once the body is in.
  const declared = contentLengthOf(response);
  if (declared !== null && declared > IMAGE_MAX_BYTES) {
    return tooBigAnswer(declared);
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.length > IMAGE_MAX_BYTES) {
    return tooBigAnswer(bytes.length);
  }
  return { ok: true, dataUrl: `data:${contentType};base64,${base64Of(bytes)}` };
}

/**
 * What `fetch` rejects with once the signal of `AbortSignal.timeout` fires.
 *
 * Chrome aborts such a signal with a `TimeoutError` from version 124 on; 120 to 123 — which
 * `minimum_chrome_version` still admits — abort the very same timeout with an `AbortError`
 * (MDN browser-compat-data, api/AbortSignal.json). This worker aborts a request for no other
 * reason, so either name means the deadline passed.
 */
function isTimeout(error: unknown): boolean {
  if (!(error instanceof DOMException)) return false;
  return error.name === 'TimeoutError' || error.name === 'AbortError';
}

/** The byte count the answer states, or null when it states none or states nonsense. */
function contentLengthOf(response: Response): number | null {
  const header = response.headers.get('content-length');
  if (header === null) return null;
  const bytes = Number(header);
  if (!Number.isInteger(bytes) || bytes < 0) return null;
  return bytes;
}

function tooBigAnswer(bytes: number): FetchImageResponse {
  return {
    ok: false,
    reason: 'failed',
    error: `the image is ${bytes} bytes, more than the ${IMAGE_MAX_BYTES} this extension inlines`,
  };
}

/** `message` is already known to be an object whose `type` is "fetchImage". */
function parseFetchImageRequest(message: unknown): string {
  const url = (message as { url?: unknown }).url;
  if (typeof url !== 'string' || url === '') {
    throw new Error('fetchImage request: "url" must be a non-empty string');
  }
  return url;
}

/** The match pattern of a URL's own origin, which is the unit a host permission is granted in. */
function originPatternOf(url: string): string {
  try {
    return `${new URL(url).origin}/*`;
  } catch (error) {
    throw new Error(
      `fetchImage request: ${JSON.stringify(url)} is not a URL (${describeError(error)})`,
    );
  }
}

function base64Of(bytes: Uint8Array): string {
  let binary = '';
  for (let at = 0; at < bytes.length; at += BASE64_CHUNK_BYTES) {
    binary += String.fromCharCode(...bytes.subarray(at, at + BASE64_CHUNK_BYTES));
  }
  return btoa(binary);
}

/** `message` is already known to be an object whose `type` is "clip". */
function parseClipRequest(message: unknown): Clip[] {
  const clips = (message as { clips?: unknown }).clips;
  if (!Array.isArray(clips)) {
    throw new Error('clip request: "clips" must be an array');
  }
  if (clips.length === 0) {
    throw new Error('clip request: "clips" is empty');
  }
  return clips.map((clip, index) => parseClip(clip, `$.clips[${index}]`));
}

/**
 * Makes sure one editor tab exists.
 *
 * Two chat tabs can clip at the same moment, and the two `onMessage` runs would both see no editor
 * tab while the other one's `tabs.create` is still pending, so the check and the creation are
 * serialised through one chain for the lifetime of this worker.
 */
function ensureEditorTab(): Promise<void> {
  editorTabWork = editorTabWork.then(async () => {
    const existing = await findEditorTab({ exceptTabId: undefined });
    if (existing !== undefined) {
      return;
    }
    await chrome.tabs.create({ url: chrome.runtime.getURL(EDITOR_PAGE), active: false });
  });
  return editorTabWork;
}

async function focusEditorTab(input: { exceptTabId: number | undefined }): Promise<void> {
  const existing = await findEditorTab(input);
  if (existing === undefined) {
    await chrome.tabs.create({ url: chrome.runtime.getURL(EDITOR_PAGE), active: true });
    return;
  }
  await chrome.tabs.update(existing.tabId, { active: true });
  if (existing.windowId === -1) {
    return;
  }
  await chrome.windows.update(existing.windowId, { focused: true });
}

/** `exceptTabId` is the tab that must not be the answer, or undefined when every tab may be. */
async function findEditorTab(input: { exceptTabId: number | undefined }): Promise<EditorTab | undefined> {
  const editorUrl = chrome.runtime.getURL(EDITOR_PAGE);
  const contexts = await chrome.runtime.getContexts({ contextTypes: ['TAB'] });
  for (const context of contexts) {
    const documentUrl = context.documentUrl;
    if (documentUrl === undefined) {
      continue;
    }
    if (!documentUrl.startsWith(editorUrl)) {
      continue;
    }
    if (context.tabId === -1 || context.tabId === input.exceptTabId) {
      continue;
    }
    return { tabId: context.tabId, windowId: context.windowId };
  }
  return undefined;
}

async function injectIntoOpenChatTabs(): Promise<void> {
  const tabs = await chrome.tabs.query({ url: CHAT_TAB_PATTERN });
  for (const tab of tabs) {
    const tabId = tab.id;
    if (tabId === undefined) {
      continue;
    }
    try {
      await chrome.scripting.executeScript({ target: { tabId }, files: [CONTENT_SCRIPT_FILE] });
    } catch (error) {
      console.error(
        `chatgpt-clip-editor: could not inject ${CONTENT_SCRIPT_FILE} into tab ${tabId}`,
        error,
      );
    }
  }
}

function messageType(message: unknown): string | undefined {
  if (typeof message !== 'object' || message === null) {
    return undefined;
  }
  const type = (message as { type?: unknown }).type;
  if (typeof type !== 'string') {
    return undefined;
  }
  return type;
}
