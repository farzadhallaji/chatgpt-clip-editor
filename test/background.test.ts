/**
 * The background worker against fake chrome APIs: what it stores, how it answers, and which tab it
 * opens or focuses.
 *
 * The worker is a module with side effects (it registers its listeners on import), so the fakes are
 * installed first and the module is imported once; every test then drives the listeners it left.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { Clip } from '../src/model';
import { CLIP_KEY_PREFIX, EDITOR_PAGE } from '../src/protocol';

const EXTENSION_ORIGIN = 'chrome-extension://clip-editor-test-id';

type MessageListener = (
  message: unknown,
  sender: chrome.runtime.MessageSender,
  sendResponse: (response: unknown) => void,
) => true | undefined;

type EditorContext = { documentUrl: string; tabId: number; windowId: number };

/** One image the fake network serves, or the failure it answers with. */
type ImageAnswer =
  | {
      status: number;
      statusText: string;
      contentType: string | null;
      /** What the `content-length` header says, or null when the server sends none. */
      contentLength: string | null;
      body: Uint8Array;
    }
  | { throws: string }
  /**
   * A host that never answers: the worker's own deadline ends the wait, and the test states which
   * name Chrome aborts it under — `TimeoutError` from Chrome 124, `AbortError` in 120 to 123, which
   * `minimum_chrome_version` still admits.
   */
  | { timesOutAs: 'TimeoutError' | 'AbortError' };

const messageListeners: MessageListener[] = [];
const created: { url: string; active: boolean }[] = [];
const updatedTabs: { tabId: number; active: boolean }[] = [];
const focusedWindows: number[] = [];
const stored: Record<string, unknown> = {};
const setCalls: Record<string, unknown>[] = [];
let editorContexts: EditorContext[] = [];
/** Resolved by the test: a `tabs.create` that is still in flight, as it is in a real worker. */
let finishTabCreate: () => void = () => undefined;
/** The origins the user has granted, as `chrome.permissions.contains` reports them. */
let grantedOrigins: string[] = [];
/** Every fetch the worker made, and what the fake network answers. */
const fetched: { url: string; credentials: string | undefined; hasDeadline: boolean }[] = [];
/** The URLs whose body the worker actually read: a refusal has to come before the bytes do. */
const bodiesRead: string[] = [];
let imageAnswer: ImageAnswer = { throws: 'no image was prepared for this test' };

function clip(parts: { id: string; sequence: number }): Clip {
  return {
    id: parts.id,
    markdown: `clip ${parts.id}`,
    sequence: parts.sequence,
    origin: {
      kind: 'chatgpt',
      conversationUrl: 'https://chatgpt.com/c/abc',
      conversationTitle: 'Reserve prices',
      messageId: `msg-${parts.id}`,
      role: 'assistant',
      capturedAt: '2026-03-01T10:00:00.000Z',
    },
  };
}

const chromeFake = {
  runtime: {
    id: 'clip-editor-test-id',
    getURL: (path: string) => `${EXTENSION_ORIGIN}/${path}`,
    getContexts: () => Promise.resolve(editorContexts),
    onMessage: {
      addListener: (listener: MessageListener) => {
        messageListeners.push(listener);
      },
    },
    onInstalled: { addListener: () => undefined },
  },
  action: { onClicked: { addListener: () => undefined } },
  storage: {
    local: {
      set: (items: Record<string, unknown>) => {
        setCalls.push(items);
        Object.assign(stored, items);
        return Promise.resolve();
      },
    },
  },
  tabs: {
    create: (options: { url: string; active: boolean }) => {
      created.push(options);
      return new Promise((resolve) => {
        finishTabCreate = () => {
          resolve({ id: 100 + created.length });
        };
      });
    },
    update: (tabId: number, options: { active: boolean }) => {
      updatedTabs.push({ tabId, active: options.active });
      return Promise.resolve({});
    },
    query: () => Promise.resolve([]),
  },
  windows: {
    update: (windowId: number) => {
      focusedWindows.push(windowId);
      return Promise.resolve({});
    },
  },
  permissions: {
    contains: (permissions: { origins: string[] }) =>
      Promise.resolve(permissions.origins.every((origin) => grantedOrigins.includes(origin))),
  },
};

/** The network the worker sees: one prepared answer, and a record of what it asked for. */
function fetchFake(url: string, init: { credentials?: string; signal?: AbortSignal }): Promise<Response> {
  fetched.push({ url, credentials: init.credentials, hasDeadline: init.signal !== undefined });
  if ('throws' in imageAnswer) return Promise.reject(new Error(imageAnswer.throws));
  if ('timesOutAs' in imageAnswer) {
    // What Chrome's fetch rejects with once the signal of AbortSignal.timeout fires.
    return Promise.reject(new DOMException('signal timed out', imageAnswer.timesOutAs));
  }
  const answer = imageAnswer;
  return Promise.resolve({
    ok: answer.status >= 200 && answer.status < 300,
    status: answer.status,
    statusText: answer.statusText,
    headers: {
      get: (name: string) => {
        if (name === 'content-type') return answer.contentType;
        if (name === 'content-length') return answer.contentLength;
        return null;
      },
    },
    arrayBuffer: () => {
      bodiesRead.push(url);
      return Promise.resolve(answer.body.buffer);
    },
  } as unknown as Response);
}

Object.defineProperty(globalThis, 'chrome', { configurable: true, value: chromeFake });
Object.defineProperty(globalThis, 'fetch', { configurable: true, value: fetchFake });
await import('../src/background');

function listener(): MessageListener {
  const first = messageListeners[0];
  if (first === undefined) throw new Error('the background worker registered no message listener');
  return first;
}

function send(message: unknown, sender: chrome.runtime.MessageSender): Promise<unknown> {
  return new Promise((resolve) => {
    const kept = listener()(message, sender, resolve);
    expect(kept).toBe(true);
  });
}

/** Waits until the worker has asked for a tab, then lets that `tabs.create` finish. */
async function finishTheTabItOpens(): Promise<void> {
  await vi.waitFor(() => {
    expect(created.length).toBeGreaterThan(0);
  });
  finishTabCreate();
}

function editorTab(tabId: number, windowId: number): EditorContext {
  return { documentUrl: `${EXTENSION_ORIGIN}/${EDITOR_PAGE}`, tabId, windowId };
}

beforeEach(() => {
  messageListeners.length = 1;
  created.length = 0;
  updatedTabs.length = 0;
  focusedWindows.length = 0;
  setCalls.length = 0;
  for (const key of Object.keys(stored)) delete stored[key];
  editorContexts = [];
  finishTabCreate = () => undefined;
  grantedOrigins = [];
  fetched.length = 0;
  bodiesRead.length = 0;
  imageAnswer = { throws: 'no image was prepared for this test' };
});

describe('clips from a chat tab', () => {
  it('stores every clip of one request in a single set call and opens the editor in the background', async () => {
    const answer = send({ type: 'clip', clips: [clip({ id: 'a', sequence: 0 }), clip({ id: 'b', sequence: 1 })] }, {});
    await finishTheTabItOpens();

    expect(await answer).toEqual({ ok: true, stored: 2 });
    expect(setCalls).toHaveLength(1);
    expect(Object.keys(stored).sort()).toEqual([`${CLIP_KEY_PREFIX}a`, `${CLIP_KEY_PREFIX}b`]);
    expect(created).toEqual([{ url: `${EXTENSION_ORIGIN}/${EDITOR_PAGE}`, active: false }]);
  });

  it('rejects a clip the model does not accept and opens nothing', async () => {
    const answer = await send({ type: 'clip', clips: [{ id: 'a', markdown: 'x' }] }, {});

    expect(answer).toEqual({ ok: false, error: expect.stringContaining('$.clips[0]') });
    expect(created).toEqual([]);
    expect(Object.keys(stored)).toEqual([]);
  });

  /**
   * Two chat tabs can clip at the same moment. Both runs reach the editor-tab check while the first
   * `tabs.create` is still pending, and two editor tabs would mean one of them holds no lock.
   */
  it('opens one editor tab even when two chat tabs clip at the same time', async () => {
    const first = send({ type: 'clip', clips: [clip({ id: 'a', sequence: 0 })] }, {});
    const second = send({ type: 'clip', clips: [clip({ id: 'b', sequence: 0 })] }, {});
    await finishTheTabItOpens();
    // The tab the first request created is a context from now on, as it is in the browser.
    editorContexts = [editorTab(7, 3)];

    expect(await first).toEqual({ ok: true, stored: 1 });
    expect(await second).toEqual({ ok: true, stored: 1 });
    expect(created).toHaveLength(1);
  });
});

describe('focusing the editor', () => {
  it('raises the editor tab and its window', async () => {
    editorContexts = [editorTab(7, 3)];

    expect(await send({ type: 'focusEditor' }, {})).toEqual({ ok: true });
    expect(updatedTabs).toEqual([{ tabId: 7, active: true }]);
    expect(focusedWindows).toEqual([3]);
    expect(created).toEqual([]);
  });

  /** The tab that asks is the second editor tab; focusing it would answer its own question. */
  it('never answers the asking tab with itself', async () => {
    editorContexts = [editorTab(9, 4), editorTab(7, 3)];

    expect(await send({ type: 'focusEditor' }, { tab: { id: 9 } as chrome.tabs.Tab })).toEqual({ ok: true });
    expect(updatedTabs).toEqual([{ tabId: 7, active: true }]);
    expect(focusedWindows).toEqual([3]);
  });

  it('opens an editor tab in front when there is none', async () => {
    const answer = send({ type: 'focusEditor' }, {});
    await finishTheTabItOpens();

    expect(await answer).toEqual({ ok: true });
    expect(created).toEqual([{ url: `${EXTENSION_ORIGIN}/${EDITOR_PAGE}`, active: true }]);
  });

  it('ignores a message it does not handle', () => {
    expect(listener()({ type: 'listMessages' }, {}, () => undefined)).toBeUndefined();
    expect(listener()(undefined, {}, () => undefined)).toBeUndefined();
  });
});

/**
 * An image ChatGPT serves from another host: the content script cannot read it, so the worker does
 * — but only for an origin the user has granted through the editor's Settings panel.
 */
describe('images from other hosts', () => {
  const IMAGE_URL = 'https://cdn.other-site.test/plots/a.png?sig=1';
  const IMAGE_ORIGIN = 'https://cdn.other-site.test/*';

  it('answers "permission" without touching the network when the origin is not granted', async () => {
    expect(await send({ type: 'fetchImage', url: IMAGE_URL }, {})).toEqual({
      ok: false,
      reason: 'permission',
      error: `the extension may not read ${IMAGE_ORIGIN}`,
    });
    expect(fetched).toEqual([]);
  });

  it('fetches a granted origin without the user’s cookies and answers with a data URL', async () => {
    grantedOrigins = [IMAGE_ORIGIN];
    imageAnswer = {
      status: 200,
      statusText: 'OK',
      contentType: 'image/png',
      contentLength: '4',
      body: new Uint8Array([0, 1, 2, 253]),
    };

    expect(await send({ type: 'fetchImage', url: IMAGE_URL }, {})).toEqual({
      ok: true,
      dataUrl: `data:image/png;base64,${btoa('\u0000\u0001\u0002ý')}`,
    });
    // The deadline travels with the request: a host that never answers must not hang the chat tab.
    expect(fetched).toEqual([{ url: IMAGE_URL, credentials: 'omit', hasDeadline: true }]);
  });

  /**
   * Under either name: Chrome aborts a `timeout()` signal with a `TimeoutError` from 124 on, and
   * with an `AbortError` in 120 to 123, which `minimum_chrome_version` still admits. The worker
   * aborts a request for no other reason, so both mean the deadline passed.
   */
  it('gives up on a host that does not answer in time', async () => {
    grantedOrigins = [IMAGE_ORIGIN];
    for (const timesOutAs of ['TimeoutError', 'AbortError'] as const) {
      fetched.length = 0;
      imageAnswer = { timesOutAs };
      expect(await send({ type: 'fetchImage', url: IMAGE_URL }, {})).toEqual({
        ok: false,
        reason: 'failed',
        error: expect.stringMatching(/^no answer within \d+ ms$/),
      });
      expect(fetched).toEqual([{ url: IMAGE_URL, credentials: 'omit', hasDeadline: true }]);
    }
  });

  /**
   * The bytes are base64'd into a runtime message and then into the clip, so an image past the
   * budget is refused — on the header alone, before the worker spends the memory on the body.
   */
  it('refuses an image the content-length declares too big, without reading the body', async () => {
    grantedOrigins = [IMAGE_ORIGIN];
    imageAnswer = {
      status: 200,
      statusText: 'OK',
      contentType: 'image/png',
      contentLength: '99999999',
      body: new Uint8Array([0]),
    };

    expect(await send({ type: 'fetchImage', url: IMAGE_URL }, {})).toEqual({
      ok: false,
      reason: 'failed',
      error: expect.stringMatching(/^the image is 99999999 bytes, more than the \d+ this extension inlines$/),
    });
    expect(bodiesRead).toEqual([]);
  });

  it('refuses a body that turns out bigger than the budget without a content-length', async () => {
    grantedOrigins = [IMAGE_ORIGIN];
    const tooBig = 8 * 1024 * 1024 + 1;
    imageAnswer = {
      status: 200,
      statusText: 'OK',
      contentType: 'image/png',
      contentLength: null,
      body: new Uint8Array(tooBig),
    };

    expect(await send({ type: 'fetchImage', url: IMAGE_URL }, {})).toEqual({
      ok: false,
      reason: 'failed',
      error: `the image is ${tooBig} bytes, more than the ${tooBig - 1} this extension inlines`,
    });
    expect(bodiesRead).toEqual([IMAGE_URL]);
  });

  it('reports the status of an answer that is not ok', async () => {
    grantedOrigins = [IMAGE_ORIGIN];
    imageAnswer = {
      status: 403,
      statusText: 'Forbidden',
      contentType: 'image/png',
      contentLength: null,
      body: new Uint8Array(),
    };

    expect(await send({ type: 'fetchImage', url: IMAGE_URL }, {})).toEqual({
      ok: false,
      reason: 'failed',
      error: '403 Forbidden',
    });
  });

  it('refuses an answer that is not an image', async () => {
    grantedOrigins = [IMAGE_ORIGIN];
    imageAnswer = {
      status: 200,
      statusText: 'OK',
      contentType: 'text/html',
      contentLength: '1',
      body: new Uint8Array([60]),
    };

    expect(await send({ type: 'fetchImage', url: IMAGE_URL }, {})).toEqual({
      ok: false,
      reason: 'failed',
      error: 'the answer is text/html, not an image',
    });
  });

  it('reports a request whose url is missing or unusable', async () => {
    expect(await send({ type: 'fetchImage' }, {})).toEqual({
      ok: false,
      reason: 'failed',
      error: expect.stringContaining('"url" must be a non-empty string'),
    });
    grantedOrigins = ['https://*/*'];
    expect(await send({ type: 'fetchImage', url: 'not-a-url' }, {})).toEqual({
      ok: false,
      reason: 'failed',
      error: expect.stringContaining('not-a-url'),
    });
    expect(fetched).toEqual([]);
  });
});
