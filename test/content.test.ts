// @vitest-environment jsdom
/**
 * Tests the logic the content script owns: image inlining, button placement, the invalidated-context
 * check, the toast wording, the per-part checkboxes and their action bar, and the overlay's own
 * lifecycle (boot, message listener, takeover by a second injection). The DOM -> Markdown conversion
 * belongs to src/capture/domToMarkdown.ts and is replaced here by a stub, so these tests describe
 * the content script alone.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { FIRST_RUN_SETTINGS } from '../src/model';
import { SETTINGS_KEY, settingsFromStorage } from '../src/protocol';
import type { ListMessagesResponse } from '../src/protocol';

const HOST_ID = 'chatgpt-clip-editor-overlay';
const DISPOSE_EVENT = 'chatgpt-clip-editor:dispose';

type RuntimeListener = (
  message: unknown,
  sender: chrome.runtime.MessageSender,
  sendResponse: (response: ListMessagesResponse) => void,
) => true | undefined;

type StorageListener = (
  changes: Record<string, chrome.storage.StorageChange>,
  areaName: string,
) => void;

/** One intersection observer the content script created, as the stub records it. */
type Visibility = {
  callback: (entries: { target: Element; isIntersecting: boolean }[]) => void;
  observed: Element[];
  live: boolean;
};

/** The chat the tests' page shows; its address is set before the content script loads. */
const CHAT_ID = '0b9e2f4a-6c1d-4e8b-9f3a-2d7c5e1a8b60';
const TEST_ACCESS_TOKEN = 'test-access-token';

/**
 * What the fake chatgpt.com answers when the content script asks for this chat's data (see
 * src/capture/chatData.ts): its messages, or a failure. A test that has the script ask must say which;
 * one that does not is failed by the asking.
 */
type ChatDataAnswer =
  | { kind: 'messages'; shown: string[]; branch: string[] }
  | { kind: 'status'; status: number }
  | { kind: 'not asked for' };
let chatData: ChatDataAnswer = { kind: 'not asked for' };
const unexpectedChatDataRequests: string[] = [];

/** The data of a chat whose branch on screen is `branch`, of which `shown` are drawn as messages. */
function conversationData(input: { shown: string[]; branch: string[] }): Record<string, unknown> {
  const mapping: Record<string, unknown> = { root: { id: 'root', message: null, parent: null, children: [] } };
  let parent = 'root';
  for (const id of input.branch) {
    const drawn = input.shown.includes(id);
    mapping[id] = {
      id,
      parent,
      children: [],
      message: {
        id,
        author: { role: 'assistant' },
        recipient: 'all',
        channel: drawn ? 'final' : 'commentary',
        content: { content_type: 'text', parts: [`text of ${id}`] },
        metadata: drawn ? {} : { is_thinking_preamble_message: true },
      },
    };
    parent = id;
  }
  return { current_node: parent, mapping };
}

function answerChatData(url: string, init: { headers: Record<string, string> }): Promise<Response> {
  if (url === `${location.origin}/api/auth/session`) {
    return Promise.resolve(Response.json({ accessToken: TEST_ACCESS_TOKEN }));
  }
  if (url !== `${location.origin}/backend-api/conversation/${CHAT_ID}`) {
    return Promise.reject(new Error(`the fake chatgpt.com has nothing at ${url}`));
  }
  if (init.headers.Authorization !== `Bearer ${TEST_ACCESS_TOKEN}`) {
    return Promise.resolve(new Response('', { status: 401 }));
  }
  if (chatData.kind === 'messages') {
    return Promise.resolve(Response.json(conversationData(chatData)));
  }
  if (chatData.kind === 'status') {
    return Promise.resolve(new Response('', { status: chatData.status }));
  }
  unexpectedChatDataRequests.push(url);
  return Promise.reject(new Error('this test does not have the content script ask for the chat data'));
}

const listeners: RuntimeListener[] = [];
const storageListeners: StorageListener[] = [];
const visibilities: Visibility[] = [];
/** Every message the content script sent to the background worker. */
const sent: unknown[] = [];
/** Every conversion the stub was asked for: how the clip of each message was scoped. */
const conversions: { messageId: string; scope: unknown }[] = [];
/** What `chrome.storage.local.get` answers with. */
let storedItems: Record<string, unknown> = {};

/**
 * The conversion itself belongs to src/capture/domToMarkdown.ts and is stubbed here. The stub reads
 * `data-stub-throws` on the element it is given, so a message unit this version cannot read — the
 * body, the id or the role is missing — can be driven from a test. `[data-stub-message]` elements
 * of the test document are the conversation, and their `[data-stub-part]` descendants its parts.
 */
vi.mock('../src/capture/domToMarkdown', () => ({
  findMessageElements: () => [...document.querySelectorAll('[data-stub-message]')],
  messageElementAt: (target: Element) => target.closest('[data-stub-message]'),
  messagesInRange: () => [],
  messageParts: (element: Element) => {
    if (element.getAttribute('data-stub-throws') === 'parts') throw new Error('no body element found');
    return [...element.querySelectorAll('[data-stub-part]')];
  },
  messageRole: (element: Element) => {
    if (element.getAttribute('data-stub-throws') === 'role') throw new Error('role unknown');
    return 'assistant';
  },
  messageIdOf: (element: Element) => {
    if (element.getAttribute('data-stub-throws') === 'id') throw new Error('no message id');
    const id = element.getAttribute('data-stub-id');
    return id === null ? 'stub-message-id' : id;
  },
  messageIdsListedBy: (element: Element) => {
    if (element.getAttribute('data-stub-throws') === 'id') return [];
    const id = element.getAttribute('data-stub-id');
    return [id === null ? 'stub-message-id' : id];
  },
  messageToMarkdown: (element: Element, scope: unknown) => {
    if (element.getAttribute('data-stub-throws') === 'body') throw new Error('no body element found');
    const id = element.getAttribute('data-stub-id');
    conversions.push({ messageId: id === null ? 'stub-message-id' : id, scope });
    const markdown = element.getAttribute('data-stub-markdown');
    return { markdown: markdown === null ? '' : markdown, imageUrls: [], unreadableVisuals: 0 };
  },
}));

let content: typeof import('../src/capture/content');

afterEach(() => {
  chatData = { kind: 'not asked for' };
  expect(unexpectedChatDataRequests.splice(0)).toEqual([]);
});

function overlayHost(): HTMLElement {
  const host = document.getElementById(HOST_ID);
  if (host === null) {
    throw new Error(`the content script did not create #${HOST_ID}`);
  }
  return host;
}

function overlayRoot(): ShadowRoot {
  const root = overlayHost().shadowRoot;
  if (root === null) {
    throw new Error('the overlay host has no shadow root');
  }
  return root;
}

beforeAll(async () => {
  // jsdom has no IntersectionObserver; the stub hands the test the callback the script registered.
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      private readonly entry: Visibility;

      constructor(callback: (entries: { target: Element; isIntersecting: boolean }[]) => void) {
        this.entry = { callback, observed: [], live: true };
        visibilities.push(this.entry);
      }

      observe(element: Element): void {
        if (!this.entry.observed.includes(element)) this.entry.observed.push(element);
      }

      unobserve(element: Element): void {
        const at = this.entry.observed.indexOf(element);
        if (at !== -1) this.entry.observed.splice(at, 1);
      }

      disconnect(): void {
        this.entry.observed.length = 0;
        this.entry.live = false;
      }
    },
  );
  vi.stubGlobal('chrome', {
    runtime: {
      id: 'clip-editor-test-id',
      onMessage: {
        addListener: (listener: RuntimeListener) => {
          listeners.push(listener);
        },
        removeListener: (listener: RuntimeListener) => {
          const at = listeners.indexOf(listener);
          if (at !== -1) {
            listeners.splice(at, 1);
          }
        },
      },
      sendMessage: (message: unknown) => {
        sent.push(message);
        const clips = (message as { clips?: unknown[] }).clips;
        return Promise.resolve({ ok: true, stored: clips === undefined ? 1 : clips.length });
      },
    },
    storage: {
      local: {
        get: () => Promise.resolve({ ...storedItems }),
      },
      onChanged: {
        addListener: (listener: StorageListener) => {
          storageListeners.push(listener);
        },
        removeListener: (listener: StorageListener) => {
          const at = storageListeners.indexOf(listener);
          if (at !== -1) {
            storageListeners.splice(at, 1);
          }
        },
      },
    },
  });
  vi.stubGlobal('fetch', answerChatData);
  history.replaceState(null, '', `/c/${CHAT_ID}`);
  content = await import('../src/capture/content');
});

describe('overlay', () => {
  it('adds one host with a shadow root to <html> and nothing else', () => {
    const host = overlayHost();
    expect(host.parentElement).toBe(document.documentElement);
    expect(document.querySelectorAll(`#${HOST_ID}`)).toHaveLength(1);
    const root = host.shadowRoot;
    if (root === null) {
      throw new Error('the overlay host has no shadow root');
    }
    const labels = [...root.querySelectorAll('button.cde-button')].map((button) => button.textContent);
    expect(labels).toEqual(['Send to editor', 'Clip']);
    for (const button of root.querySelectorAll<HTMLButtonElement>('button.cde-button')) {
      expect(button.hidden).toBe(true);
    }
    // The action bar of the per-part checkboxes is hidden until a part is ticked; its own buttons
    // carry `cde-action`, so the two `cde-button` locators above stay unique.
    const bar = root.querySelector<HTMLElement>('.cde-action-bar');
    if (bar === null) {
      throw new Error('the overlay has no action bar');
    }
    expect(bar.hidden).toBe(true);
    expect([...bar.querySelectorAll('button.cde-action')].map((button) => button.textContent)).toEqual([
      'Send to editor',
      'Clear',
    ]);
    expect(root.querySelector('.cde-part-outline')?.hasAttribute('hidden')).toBe(true);
    // One owner for the checkbox size: the stylesheet is drawn from the constant the positioning
    // measures against (16px, as the partBoxLeft/partBoxTop expectations below show). The
    // select-all box of a response shares the rule, since it is positioned against the same size.
    const css = root.querySelector('style')?.textContent;
    expect(css).toContain('.cde-part-box,\n.cde-response-box {');
    expect(css).toContain('width: 16px;');
    expect(css).not.toContain('${');
  });

  it('registers one runtime message listener', () => {
    expect(listeners).toHaveLength(1);
  });
});

describe('replaceImageSource', () => {
  it('inlines image targets and leaves links to the same URL alone', () => {
    const markdown = '![a cat](https://files/cat.png) see [the file](https://files/cat.png)';
    expect(
      content.replaceImageSource({
        markdown,
        url: 'https://files/cat.png',
        dataUrl: 'data:image/png;base64,AAAA',
      }),
    ).toBe('![a cat](data:image/png;base64,AAAA) see [the file](https://files/cat.png)');
  });

  it('inlines every occurrence and keeps the rest of the document', () => {
    const markdown = '# t\n\n![](https://files/a.png)\n\ntext\n\n![again](https://files/a.png)\n';
    expect(
      content.replaceImageSource({ markdown, url: 'https://files/a.png', dataUrl: 'data:x,1' }),
    ).toBe('# t\n\n![](data:x,1)\n\ntext\n\n![again](data:x,1)\n');
  });

  it('returns the markdown unchanged when the URL is not there', () => {
    const markdown = '![a](https://files/a.png)';
    expect(
      content.replaceImageSource({ markdown, url: 'https://files/b.png', dataUrl: 'data:x,1' }),
    ).toBe(markdown);
  });

  /**
   * The capture step escapes a literal `]` of a message, so the alt text of a real image can hold
   * `\]` — and prose can spell an image out with one. Only the real image is inlined.
   */
  it('inlines an image whose alt text holds an escaped bracket', () => {
    expect(
      content.replaceImageSource({
        markdown: '![Fig \\[2\\] of bids](https://files/a.png)',
        url: 'https://files/a.png',
        dataUrl: 'data:x,1',
      }),
    ).toBe('![Fig \\[2\\] of bids](data:x,1)');
  });

  it('leaves image syntax the page showed as text alone', () => {
    expect(
      content.replaceImageSource({
        markdown: '![plot](https://files/a.png) and the page prints ![plot\\](https://files/a.png)',
        url: 'https://files/a.png',
        dataUrl: 'data:x,1',
      }),
    ).toBe('![plot](data:x,1) and the page prints ![plot\\](https://files/a.png)');
  });

  it('inlines an image whose alt text holds a bracket pair', () => {
    expect(
      content.replaceImageSource({
        markdown: '![a [b] c](https://files/a.png)',
        url: 'https://files/a.png',
        dataUrl: 'data:x,1',
      }),
    ).toBe('![a [b] c](data:x,1)');
  });
});

describe('conversationTitleOf', () => {
  it('removes one ChatGPT suffix from the tab title', () => {
    expect(content.conversationTitleOf('Reserve price study - ChatGPT')).toBe('Reserve price study');
    expect(content.conversationTitleOf('Reserve price study | ChatGPT')).toBe('Reserve price study');
  });

  it('keeps a title that does not carry the suffix', () => {
    expect(content.conversationTitleOf('ChatGPT')).toBe('ChatGPT');
    expect(content.conversationTitleOf('Notes on ChatGPT behaviour')).toBe('Notes on ChatGPT behaviour');
    expect(content.conversationTitleOf('A - ChatGPT - B')).toBe('A - ChatGPT - B');
  });
});

describe('readMessages', () => {
  function target(attributes: Record<string, string>): {
    element: Element;
    scope: { kind: 'whole' };
  } {
    const element = document.createElement('div');
    for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
    document.body.append(element);
    return { element, scope: { kind: 'whole' } };
  }

  it('reads every message of the batch', () => {
    const read = content.readMessages([
      target({ 'data-stub-id': 'u-1', 'data-stub-markdown': 'question' }),
      target({ 'data-stub-id': 'a-1', 'data-stub-markdown': 'answer' }),
    ]);
    expect(read.skipped).toBe(0);
    expect(read.messages.map((message) => [message.messageId, message.markdown])).toEqual([
      ['u-1', 'question'],
      ['a-1', 'answer'],
    ]);
  });

  /**
   * An image-only turn, a tool-activity unit and a shape this version does not know all throw in the
   * converter. One of them must not cost the user the rest of the conversation.
   */
  it('skips and counts a message it cannot read, and keeps the others in order', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const read = content.readMessages([
      target({ 'data-stub-id': 'u-1', 'data-stub-markdown': 'question' }),
      target({ 'data-stub-throws': 'body' }),
      target({ 'data-stub-throws': 'role' }),
      target({ 'data-stub-throws': 'id' }),
      target({ 'data-stub-id': 'a-2', 'data-stub-markdown': 'second answer' }),
    ]);
    expect(read.skipped).toBe(3);
    expect(read.messages.map((message) => message.markdown)).toEqual(['question', 'second answer']);
    expect(warn).toHaveBeenCalledTimes(3);
    warn.mockRestore();
  });

  it('names how many messages were left out', () => {
    expect(content.skippedMessagesText(1)).toBe('1 message could not be read and was left out.');
    expect(content.skippedMessagesText(4)).toBe('4 messages could not be read and were left out.');
  });
});

describe('inlineImages', () => {
  it('inlines each distinct URL once, skips data URLs and separates the two failures', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const requested: string[] = [];
    const result = await content.inlineImages({
      markdown:
        '![one](https://files/1.png) ![two](https://files/2.png) ![three](data:text/plain,kept) ![four](https://other/4.png)',
      imageUrls: [
        'https://files/1.png',
        'https://files/2.png',
        'data:text/plain,kept',
        'https://files/1.png',
        'https://other/4.png',
      ],
      fetchImage: (url) => {
        requested.push(url);
        if (url === 'https://files/2.png') {
          return Promise.resolve({ ok: false, reason: 'failed', error: '403 Forbidden' });
        }
        if (url === 'https://other/4.png') {
          return Promise.resolve({ ok: false, reason: 'permission', error: 'not granted' });
        }
        return Promise.resolve({ ok: true, dataUrl: `data:text/plain,${url}` });
      },
    });
    expect(requested).toEqual([
      'https://files/1.png',
      'https://files/2.png',
      'https://other/4.png',
    ]);
    expect(result.failedUrls).toEqual(['https://files/2.png']);
    expect(result.permissionUrls).toEqual(['https://other/4.png']);
    expect(result.markdown).toBe(
      '![one](data:text/plain,https://files/1.png) ![two](https://files/2.png) ![three](data:text/plain,kept) ![four](https://other/4.png)',
    );
    expect(warn).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });

  it('reports no failure when there are no images', async () => {
    const result = await content.inlineImages({
      markdown: 'plain text',
      imageUrls: [],
      fetchImage: () => Promise.reject(new Error('must not be called')),
    });
    expect(result).toEqual({ markdown: 'plain text', failedUrls: [], permissionUrls: [] });
  });
});

describe('clampToViewport', () => {
  const size = { width: 120, height: 28 };
  const viewport = { width: 1000, height: 720 };

  it('keeps the requested spot when it fits', () => {
    expect(
      content.clampToViewport({ desired: { left: 400, top: 300 }, size, viewport, margin: 8 }),
    ).toEqual({ left: 400, top: 300 });
  });

  it('pulls the button back inside the right and bottom edges', () => {
    expect(
      content.clampToViewport({ desired: { left: 990, top: 700 }, size, viewport, margin: 8 }),
    ).toEqual({ left: 872, top: 684 });
  });

  it('pushes the button inside the top and left edges', () => {
    expect(
      content.clampToViewport({ desired: { left: -40, top: -10 }, size, viewport, margin: 8 }),
    ).toEqual({ left: 8, top: 8 });
  });
});

describe('describesDeadContext', () => {
  it('recognises the error Chrome throws after the extension is reloaded', () => {
    expect(content.describesDeadContext(new Error('Extension context invalidated.'))).toBe(true);
    expect(content.describesDeadContext('Uncaught Error: Extension context invalidated')).toBe(
      true,
    );
  });

  it('does not claim every error is a dead context', () => {
    expect(content.describesDeadContext(new Error('Failed to fetch'))).toBe(false);
    expect(content.describesDeadContext(undefined)).toBe(false);
  });
});

describe('toast wording', () => {
  it('counts clips', () => {
    expect(content.sentClipsText(1)).toBe('Sent 1 clip to the editor');
    expect(content.sentClipsText(2)).toBe('Sent 2 clips to the editor');
  });

  it('names how many images failed', () => {
    expect(content.failedImagesText(1)).toBe('1 image could not be inlined; its link was kept.');
    expect(content.failedImagesText(3)).toBe(
      '3 images could not be inlined; their links were kept.',
    );
  });

  /** The answer to a missing permission is a button in the editor, so the toast has to say so. */
  it('tells the user where to grant the images it may not fetch', () => {
    expect(content.permissionImagesText(1)).toBe(
      "1 image needs permission — open the editor's Settings → Allow images from other sites.",
    );
    expect(content.permissionImagesText(3)).toBe(
      "3 images need permission — open the editor's Settings → Allow images from other sites.",
    );
  });

  it('names how many pictures could not be read', () => {
    expect(content.unreadableVisualsText(1)).toBe('1 picture could not be read and was left out.');
    expect(content.unreadableVisualsText(2)).toBe('2 pictures could not be read and were left out.');
  });

  it('names how many ticked parts have changed since they were ticked', () => {
    expect(content.changedTickedText(1)).toBe('1 ticked part has changed since it was ticked and was left out.');
    expect(content.changedTickedText(2)).toBe('2 ticked parts have changed since they were ticked and were left out.');
  });

  it('names how many ticked messages are no longer in the chat', () => {
    expect(content.missingTickedText(1)).toBe('1 ticked message is no longer in this chat and was left out.');
    expect(content.missingTickedText(3)).toBe('3 ticked messages are no longer in this chat and were left out.');
  });

  it("names how many messages of ChatGPT's list a walk could not reach, and why it could not check", () => {
    expect(content.unreachedMessagesText(1)).toBe(
      '1 message of this chat could not be reached in its page and was left out. Scroll to it and try again.',
    );
    expect(content.unreachedMessagesText(2)).toBe(
      '2 messages of this chat could not be reached in its page and were left out. Scroll to them and try again.',
    );
    expect(content.unreadChatListText('ChatGPT answered HTTP 401 for this chat.')).toBe(
      "Could not read this chat's list of messages from ChatGPT, so it could not be checked that every message was reached. ChatGPT answered HTTP 401 for this chat.",
    );
  });

  it('counts the parts the user has ticked', () => {
    expect(content.partsSelectedText(1)).toBe('1 part selected');
    expect(content.partsSelectedText(4)).toBe('4 parts selected');
  });

  it('names how many code blocks are longer than their box', () => {
    expect(content.scrolledCodeText(1)).toBe(
      'A code block is longer than its box. ChatGPT only keeps the lines in view, so check that block in the editor.',
    );
    expect(content.scrolledCodeText(2)).toBe(
      '2 code blocks are longer than their boxes. ChatGPT only keeps the lines in view, so check them in the editor.',
    );
  });
});

describe('scrolledCodeViewerCount', () => {
  /** jsdom reports every box as 0 high, so each viewer states its own scroll and client height. */
  function viewer(parent: Element, heights: { scroll: number; client: number }): Element {
    const element = document.createElement('div');
    element.className = 'cm-scroller';
    Object.defineProperty(element, 'scrollHeight', { value: heights.scroll });
    Object.defineProperty(element, 'clientHeight', { value: heights.client });
    parent.append(element);
    return element;
  }

  function message(): Element {
    const element = document.createElement('div');
    element.setAttribute('data-message-author-role', 'assistant');
    document.body.append(element);
    return element;
  }

  it('counts only the viewers whose code does not fit', () => {
    const element = message();
    viewer(element, { scroll: 1200, client: 300 });
    viewer(element, { scroll: 180, client: 180 });
    expect(content.scrolledCodeViewerCount({ element, scope: { kind: 'whole' } })).toBe(1);
  });

  it('counts none when every code block fits', () => {
    const element = message();
    viewer(element, { scroll: 180, client: 180 });
    expect(content.scrolledCodeViewerCount({ element, scope: { kind: 'whole' } })).toBe(0);
  });

  it('ignores a viewer the selection does not touch', () => {
    const element = message();
    const inside = document.createElement('p');
    inside.textContent = 'selected text';
    element.append(inside);
    viewer(element, { scroll: 1200, client: 300 });
    const range = document.createRange();
    range.selectNodeContents(inside);
    expect(content.scrolledCodeViewerCount({ element, scope: { kind: 'range', range } })).toBe(0);
  });
});

describe('runtime messages', () => {
  const sender = {} as chrome.runtime.MessageSender;

  function listener(): RuntimeListener {
    const first = listeners[0];
    if (first === undefined) {
      throw new Error('the content script registered no message listener');
    }
    return first;
  }

  it('ignores messages it does not handle', () => {
    expect(listener()({ type: 'focusEditor' }, sender, () => {})).toBeUndefined();
    expect(listener()(undefined, sender, () => {})).toBeUndefined();
  });

  it('keeps the channel open for listMessages and answers with the conversation', async () => {
    const answered = new Promise<ListMessagesResponse>((resolve) => {
      expect(listener()({ type: 'listMessages' }, sender, resolve)).toBe(true);
    });
    expect(await answered).toEqual({
      ok: true,
      conversationUrl: location.href,
      conversationTitle: content.conversationTitleOf(document.title),
      messages: [],
      skipped: 0,
    });
  });
});

describe('settingsFromStorage', () => {
  it('runs a fresh install on the first-run decision', () => {
    expect(settingsFromStorage({})).toEqual({ ok: true, settings: FIRST_RUN_SETTINGS });
    expect(FIRST_RUN_SETTINGS).toEqual({ chatTools: true, partCheckboxes: true });
  });

  it('takes a stored value as it is', () => {
    expect(settingsFromStorage({ [SETTINGS_KEY]: { chatTools: false, partCheckboxes: true } })).toEqual({
      ok: true,
      settings: { chatTools: false, partCheckboxes: true },
    });
  });

  it('reads a value from before the tools could be hidden as tools shown', () => {
    expect(settingsFromStorage({ [SETTINGS_KEY]: { partCheckboxes: false } })).toEqual({
      ok: true,
      settings: { chatTools: true, partCheckboxes: false },
    });
  });

  it('refuses a value with a missing, unknown or wrongly typed key', () => {
    for (const [value, problem] of [
      [{}, 'missing key "partCheckboxes"'],
      [{ chatTools: true }, 'missing key "partCheckboxes"'],
      [{ partCheckboxes: true, theme: 'dark' }, 'unknown key "theme"'],
      [{ chatTools: true, partCheckboxes: true, theme: 'dark' }, 'unknown key "theme"'],
      [{ partCheckboxes: 'yes' }, 'expected true or false'],
      [{ chatTools: 'yes', partCheckboxes: true }, 'settings.chatTools: expected true or false'],
      ['on', 'expected an object'],
      [['partCheckboxes'], 'expected an object'],
    ] as const) {
      const read = settingsFromStorage({ [SETTINGS_KEY]: value });
      expect(read.ok).toBe(false);
      if (read.ok) throw new Error('the parser accepted a value it must refuse');
      expect(read.error).toContain(problem);
    }
  });
});

describe('partBoxLeft', () => {
  const box = { size: 16, gap: 6, minGutter: 36, inset: 4 };

  it('puts the box in the gutter left of the part', () => {
    expect(content.partBoxLeft({ partLeft: 200, ...box })).toBe(178);
  });

  it('puts the box inside the part when the gutter is too narrow', () => {
    expect(content.partBoxLeft({ partLeft: 35, ...box })).toBe(39);
    expect(content.partBoxLeft({ partLeft: 0, ...box })).toBe(4);
  });
});

describe('partBoxTop', () => {
  const box = { size: 16, offset: 2, margin: 8, viewportHeight: 768 };

  it('sits at the top edge of a part that fits on screen', () => {
    expect(content.partBoxTop({ partTop: 100, partBottom: 130, ...box })).toBe(102);
  });

  /** A code block or a widget can be taller than the window; its box has to stay reachable. */
  it('keeps the box on screen while the part’s top edge is scrolled past', () => {
    expect(content.partBoxTop({ partTop: -500, partBottom: 400, ...box })).toBe(8);
    expect(content.partBoxTop({ partTop: -2000, partBottom: 3000, ...box })).toBe(8);
  });

  it('never leaves the part it belongs to', () => {
    // Only the top 40px of this part are on screen, so the box stays inside those.
    expect(content.partBoxTop({ partTop: 740, partBottom: 1600, ...box })).toBe(742);
    // A part scrolled almost out of sight has no room for a box at all.
    expect(content.partBoxTop({ partTop: -900, partBottom: 10, ...box })).toBeNull();
  });
});

describe('responseBoxLeft', () => {
  const box = { size: 16, gap: 6, margin: 8 };

  it('puts the select-all box one column further out than the part boxes', () => {
    expect(content.responseBoxLeft({ partColumnLeft: 178, ...box })).toBe(156);
  });

  it('gives no spot when that column would leave the viewport', () => {
    expect(content.responseBoxLeft({ partColumnLeft: 30, ...box })).toBe(8);
    expect(content.responseBoxLeft({ partColumnLeft: 29, ...box })).toBeNull();
  });
});

describe('responseBoxState', () => {
  it('is empty with no part ticked, mixed with some, ticked with all', () => {
    expect(content.responseBoxState({ ticked: 0, total: 3 })).toEqual({ checked: false, indeterminate: false });
    expect(content.responseBoxState({ ticked: 2, total: 3 })).toEqual({ checked: false, indeterminate: true });
    expect(content.responseBoxState({ ticked: 3, total: 3 })).toEqual({ checked: true, indeterminate: false });
  });
});

describe('per-part checkboxes', () => {
  /** jsdom has no layout, so every part states the box it is meant to occupy. */
  function withRect(el: Element, rect: { left: number; top: number; width: number; height: number }): void {
    Object.defineProperty(el, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({
        left: rect.left,
        top: rect.top,
        width: rect.width,
        height: rect.height,
        right: rect.left + rect.width,
        bottom: rect.top + rect.height,
      }),
    });
  }

  /** Gives an element the one box a laid-out element has: jsdom lays nothing out. */
  function laidOut(el: Element): void {
    Object.defineProperty(el, 'getClientRects', {
      configurable: true,
      value: () => [el.getBoundingClientRect()],
    });
  }

  /** One message of the fake conversation, with `parts` parts laid out down the page. */
  function message(input: { id: string; top: number; left: number; parts: number }): Element {
    const el = document.createElement('div');
    el.setAttribute('data-stub-message', '');
    el.setAttribute('data-stub-id', input.id);
    el.setAttribute('data-stub-markdown', `markdown of ${input.id}`);
    laidOut(el);
    for (let index = 0; index < input.parts; index++) {
      const part = document.createElement('p');
      part.setAttribute('data-stub-part', '');
      part.textContent = `${input.id} part ${index}`;
      withRect(part, { left: input.left, top: input.top + index * 40, width: 500, height: 30 });
      el.append(part);
    }
    document.body.append(el);
    return el;
  }

  async function liveVisibility(): Promise<Visibility> {
    await vi.waitFor(() => {
      expect(visibilities.filter((entry) => entry.live).length).toBeGreaterThan(0);
    });
    const live = visibilities.filter((entry) => entry.live);
    const last = live[live.length - 1];
    if (last === undefined) throw new Error('the content script created no IntersectionObserver');
    return last;
  }

  /** What the IntersectionObserver reports when those messages come into view. */
  async function comeIntoView(messages: Element[]): Promise<void> {
    const visibility = await liveVisibility();
    visibility.callback(messages.map((target) => ({ target, isIntersecting: true })));
  }

  function partBoxes(): HTMLInputElement[] {
    return [...overlayRoot().querySelectorAll<HTMLInputElement>('input.cde-part-box')];
  }

  async function boxesFor(count: number): Promise<HTMLInputElement[]> {
    await vi.waitFor(() => {
      expect(partBoxes()).toHaveLength(count);
    });
    return partBoxes();
  }

  function actionBar(): HTMLElement {
    const bar = overlayRoot().querySelector<HTMLElement>('.cde-action-bar');
    if (bar === null) throw new Error('the overlay has no action bar');
    return bar;
  }

  function actionButton(label: string): HTMLButtonElement {
    const found = [...overlayRoot().querySelectorAll<HTMLButtonElement>('button.cde-action')].find(
      (button) => button.textContent === label,
    );
    if (found === undefined) throw new Error(`the action bar has no "${label}" button`);
    return found;
  }

  function tick(box: HTMLInputElement): void {
    box.checked = true;
    box.dispatchEvent(new Event('change'));
  }

  /** What a click does to a checkbox: the browser flips it (a mixed box becomes ticked), then reports it. */
  function click(box: HTMLInputElement): void {
    box.checked = box.indeterminate ? true : !box.checked;
    box.indeterminate = false;
    box.dispatchEvent(new Event('change'));
  }

  function responseBoxes(): HTMLInputElement[] {
    return [...overlayRoot().querySelectorAll<HTMLInputElement>('input.cde-response-box')];
  }

  function responseBoxFor(count: number): HTMLInputElement[] {
    expect(responseBoxes()).toHaveLength(count);
    return responseBoxes();
  }

  function settingsChanged(change: chrome.storage.StorageChange): void {
    for (const listener of storageListeners) listener({ [SETTINGS_KEY]: change }, 'local');
  }

  function toastTexts(): (string | null)[] {
    return [...overlayRoot().querySelectorAll('.cde-toast')].map((toast) => toast.textContent);
  }

  afterEach(() => {
    // Off first, so that the first-run settings below are a change of both, which also undoes
    // whatever a test did with the handle.
    settingsChanged({ newValue: { chatTools: false, partCheckboxes: false } });
    for (const el of document.querySelectorAll('[data-stub-message], [data-stub-scroller]')) el.remove();
    for (const toast of overlayRoot().querySelectorAll('.cde-toast')) toast.remove();
    sent.length = 0;
    conversions.length = 0;
    settingsChanged({ newValue: FIRST_RUN_SETTINGS });
  });

  /** Has the fake chatgpt.com answer that this chat shows `ids`, all of them drawn as messages. */
  function serveChat(ids: string[]): void {
    chatData = { kind: 'messages', shown: ids, branch: ids };
  }

  /** Nothing was ever written to the settings key, so the first-run decision is what applies. */
  it('draws a box beside every part of the messages near the screen, and none for the others', async () => {
    const near = message({ id: 'a-1', top: 100, left: 200, parts: 2 });
    message({ id: 'a-2', top: 2000, left: 200, parts: 3 });
    await comeIntoView([near]);

    const boxes = await boxesFor(2);
    expect(boxes.map((box) => [box.style.left, box.style.top])).toEqual([
      ['178px', '102px'],
      ['178px', '142px'],
    ]);
    expect(boxes.every((box) => box.hidden)).toBe(false);
  });

  it('puts the box inside a part that has no gutter to its left', async () => {
    const narrow = message({ id: 'a-3', top: 50, left: 8, parts: 1 });
    await comeIntoView([narrow]);

    const boxes = await boxesFor(1);
    expect(boxes[0]?.style.left).toBe('12px');
  });

  it('counts the ticked parts in the action bar, and Clear empties it', async () => {
    const near = message({ id: 'a-4', top: 100, left: 200, parts: 2 });
    await comeIntoView([near]);
    const boxes = await boxesFor(2);
    expect(actionBar().hidden).toBe(true);

    tick(boxes[0] as HTMLInputElement);
    expect(actionBar().hidden).toBe(false);
    expect(overlayRoot().querySelector('.cde-action-count')?.textContent).toBe('1 part selected');
    tick(boxes[1] as HTMLInputElement);
    expect(overlayRoot().querySelector('.cde-action-count')?.textContent).toBe('2 parts selected');

    actionButton('Clear').click();
    expect(actionBar().hidden).toBe(true);
    expect(partBoxes().map((box) => box.checked)).toEqual([false, false]);
  });

  it('sends one clip per message with ticked parts, in conversation order', async () => {
    const first = message({ id: 'a-5', top: 100, left: 200, parts: 2 });
    const second = message({ id: 'a-6', top: 300, left: 200, parts: 2 });
    await comeIntoView([first, second]);
    const boxes = await boxesFor(4);

    // Ticked bottom-up: the order of the clips is the conversation's, not the user's.
    tick(boxes[3] as HTMLInputElement);
    tick(boxes[1] as HTMLInputElement);
    actionButton('Send to editor').click();

    await vi.waitFor(() => {
      expect(sent).toHaveLength(1);
    });
    const request = sent[0] as { type: string; clips: { markdown: string; sequence: number; origin: { messageId: string } }[] };
    expect(request.type).toBe('clip');
    expect(request.clips.map((clip) => [clip.origin.messageId, clip.sequence])).toEqual([
      ['a-5', 0],
      ['a-6', 1],
    ]);
    // Each message was converted with only its own ticked parts.
    expect(
      conversions.map((call) => [
        call.messageId,
        (call.scope as { kind: string; parts: Element[] }).kind,
        (call.scope as { kind: string; parts: Element[] }).parts.map((part) => part.textContent),
      ]),
    ).toEqual([
      ['a-5', 'parts', ['a-5 part 1']],
      ['a-6', 'parts', ['a-6 part 1']],
    ]);
    // A successful send empties the selection.
    await vi.waitFor(() => {
      expect(actionBar().hidden).toBe(true);
    });
    expect(partBoxes().map((box) => box.checked)).toEqual([false, false, false, false]);
    expect(toastTexts()).toContain('Sent 2 clips to the editor');
  });

  it('takes the boxes away when the setting is turned off, and brings them back', async () => {
    const near = message({ id: 'a-7', top: 100, left: 200, parts: 2 });
    await comeIntoView([near]);
    const boxes = await boxesFor(2);
    tick(boxes[0] as HTMLInputElement);

    settingsChanged({ newValue: { partCheckboxes: false } });
    expect(partBoxes()).toHaveLength(0);
    expect(actionBar().hidden).toBe(true);

    settingsChanged({ newValue: { partCheckboxes: true } });
    await comeIntoView([near]);
    const again = await boxesFor(2);
    // The ticks went with the boxes: nothing is remembered across a turn of the setting.
    expect(again.map((box) => box.checked)).toEqual([false, false]);
  });

  function toolsHandle(): HTMLButtonElement {
    const handle = overlayRoot().querySelector<HTMLButtonElement>('button.cde-tools-handle');
    if (handle === null) throw new Error('the overlay has no tools handle');
    return handle;
  }

  function hoverButton(): HTMLButtonElement {
    const found = [...overlayRoot().querySelectorAll<HTMLButtonElement>('button.cde-button')].find(
      (button) => button.textContent === 'Clip',
    );
    if (found === undefined) throw new Error('the overlay has no Clip button');
    return found;
  }

  /** A message on screen, with the pointer over its first part. */
  function hover(message: Element): void {
    withRect(message, { left: 200, top: 100, width: 500, height: 200 });
    message.firstElementChild?.dispatchEvent(new PointerEvent('pointermove', { bubbles: true }));
  }

  it('hides every clipping tool in this tab with the handle, and shows them again', async () => {
    const near = message({ id: 'h-1', top: 100, left: 200, parts: 2 });
    await comeIntoView([near]);
    tick((await boxesFor(2))[0] as HTMLInputElement);
    hover(near);
    expect(hoverButton().hidden).toBe(false);
    expect(actionBar().hidden).toBe(false);
    expect(toolsHandle().getAttribute('aria-pressed')).toBe('true');
    expect(toolsHandle().title).toBe('Hide the clipping tools in this tab');

    toolsHandle().click();
    expect(partBoxes()).toHaveLength(0);
    expect(actionBar().hidden).toBe(true);
    expect(hoverButton().hidden).toBe(true);
    hover(near);
    expect(hoverButton().hidden).toBe(true);
    expect(toolsHandle().getAttribute('aria-pressed')).toBe('false');
    expect(toolsHandle().title).toBe('Show the clipping tools in this tab');

    toolsHandle().click();
    await comeIntoView([near]);
    expect(await boxesFor(2)).toHaveLength(2);
    hover(near);
    expect(hoverButton().hidden).toBe(false);
  });

  it('starts as the setting says, and only a change of that setting overrules the handle', async () => {
    const near = message({ id: 'h-2', top: 100, left: 200, parts: 1 });
    settingsChanged({ newValue: { chatTools: false, partCheckboxes: true } });
    hover(near);
    expect(hoverButton().hidden).toBe(true);
    expect(partBoxes()).toHaveLength(0);

    // Shown for a while in this tab, with the setting still off.
    toolsHandle().click();
    await comeIntoView([near]);
    await boxesFor(1);

    // Turning part checkboxes off in Settings takes the boxes but leaves the tab's tools shown.
    settingsChanged({ newValue: { chatTools: false, partCheckboxes: false } });
    expect(partBoxes()).toHaveLength(0);
    hover(near);
    expect(hoverButton().hidden).toBe(false);

    settingsChanged({ newValue: { chatTools: true, partCheckboxes: false } });
    expect(toolsHandle().getAttribute('aria-pressed')).toBe('true');
    settingsChanged({ newValue: { chatTools: false, partCheckboxes: false } });
    expect(toolsHandle().getAttribute('aria-pressed')).toBe('false');
    expect(hoverButton().hidden).toBe(true);
  });

  it('removing the settings key leaves the chat tab where a fresh install starts', async () => {
    settingsChanged({ newValue: { partCheckboxes: false } });
    expect(partBoxes()).toHaveLength(0);

    settingsChanged({ oldValue: { partCheckboxes: false } });
    const near = message({ id: 'a-8', top: 100, left: 200, parts: 1 });
    await comeIntoView([near]);
    expect(await boxesFor(1)).toHaveLength(1);
  });

  it('reports a settings value it cannot read and draws no boxes', async () => {
    const near = message({ id: 'a-9', top: 100, left: 200, parts: 1 });
    await comeIntoView([near]);
    await boxesFor(1);

    settingsChanged({ newValue: { partCheckboxes: 'yes' } });
    expect(partBoxes()).toHaveLength(0);
    expect(
      toastTexts().some(
        (text) => text !== null && text.startsWith("The clip editor's settings could not be read"),
      ),
    ).toBe(true);
  });

  /** The part after it takes its place, and its number: the tick must not pass to it. */
  it('drops the tick of a part ChatGPT has taken out of its message', async () => {
    const near = message({ id: 'a-10', top: 100, left: 200, parts: 2 });
    await comeIntoView([near]);
    const boxes = await boxesFor(2);
    tick(boxes[0] as HTMLInputElement);
    expect(actionBar().hidden).toBe(false);

    const parts = [...near.querySelectorAll('[data-stub-part]')];
    parts[0]?.remove();
    await comeIntoView([near]);

    await vi.waitFor(() => {
      expect(actionBar().hidden).toBe(true);
    });
    expect(partBoxes()).toHaveLength(1);
    expect(partBoxes()[0]?.checked).toBe(false);
  });

  /** ChatGPT takes a turn scrolled far away out of the page, and draws it anew when it comes back. */
  it('keeps the ticks of a message ChatGPT takes out of the page and puts back as new elements', async () => {
    const first = message({ id: 'v-1', top: 100, left: 200, parts: 3 });
    await comeIntoView([first]);
    const boxes = await boxesFor(3);
    tick(boxes[1] as HTMLInputElement);
    tick(boxes[2] as HTMLInputElement);

    first.remove();
    await boxesFor(0);
    // Out of the page, the message is still selected.
    expect(overlayRoot().querySelector('.cde-action-count')?.textContent).toBe('2 parts selected');

    const again = message({ id: 'v-1', top: 100, left: 200, parts: 3 });
    await comeIntoView([again]);
    const redrawn = await boxesFor(3);
    expect(redrawn.map((box) => box.checked)).toEqual([false, true, true]);
    expect(overlayRoot().querySelector('.cde-action-count')?.textContent).toBe('2 parts selected');
  });

  it('keeps the tick of a part whose text grows while the reply streams', async () => {
    const streaming = message({ id: 'v-2', top: 100, left: 200, parts: 2 });
    await comeIntoView([streaming]);
    tick((await boxesFor(2))[1] as HTMLInputElement);

    const last = streaming.querySelectorAll('[data-stub-part]')[1];
    if (last === undefined) throw new Error('the message lost its second part');
    last.textContent = `${String(last.textContent)} and more words`;
    await comeIntoView([streaming]);

    await vi.waitFor(() => {
      expect(overlayRoot().querySelector('.cde-action-count')?.textContent).toBe('1 part selected');
    });
    // A refresh after the text grew still finds the tick.
    last.append(' and still more');
    await comeIntoView([streaming]);
    await vi.waitFor(() => {
      expect(partBoxes().map((box) => box.checked)).toEqual([false, true]);
    });
    actionButton('Send to editor').click();
    await vi.waitFor(() => {
      expect(conversions).toHaveLength(1);
    });
    expect((conversions[0]?.scope as { parts: Element[] }).parts).toEqual([last]);
  });

  it('keeps the ticks of two parts that trade places', async () => {
    const reply = message({ id: 'v-3', top: 100, left: 200, parts: 3 });
    await comeIntoView([reply]);
    const boxes = await boxesFor(3);
    tick(boxes[0] as HTMLInputElement);

    const [one, two] = [...reply.querySelectorAll('[data-stub-part]')];
    if (one === undefined || two === undefined) throw new Error('the message lost a part');
    reply.insertBefore(two, one);
    await comeIntoView([reply]);

    // The ticked part is second now and keeps its box and tick; the one that took its place has none.
    await vi.waitFor(() => {
      expect(boxes.map((box) => box.checked)).toEqual([true, false, false]);
    });
    expect(overlayRoot().querySelector('.cde-action-count')?.textContent).toBe('1 part selected');
    actionButton('Send to editor').click();
    await vi.waitFor(() => {
      expect(conversions).toHaveLength(1);
    });
    expect((conversions[0]?.scope as { parts: Element[] }).parts).toEqual([one]);
  });

  /** Two parts that say the same, as two equal formulas: the tick goes with the part, not to its twin. */
  it('keeps a tick with its part when it trades places with a part that says the same', async () => {
    const reply = message({ id: 'v-8', top: 100, left: 200, parts: 2 });
    const [one, two] = [...reply.querySelectorAll('[data-stub-part]')];
    if (one === undefined || two === undefined) throw new Error('the message lost a part');
    one.textContent = 'x = 1';
    two.textContent = 'x = 1';
    await comeIntoView([reply]);
    const boxes = await boxesFor(2);
    tick(boxes[0] as HTMLInputElement);

    reply.insertBefore(two, one);
    await comeIntoView([reply]);

    await vi.waitFor(() => {
      expect(boxes.map((box) => box.checked)).toEqual([true, false]);
    });
    expect(overlayRoot().querySelector('.cde-action-count')?.textContent).toBe('1 part selected');
    actionButton('Send to editor').click();
    await vi.waitFor(() => {
      expect(conversions).toHaveLength(1);
    });
    expect((conversions[0]?.scope as { parts: Element[] }).parts).toEqual([one]);
  });

  /** A reply being written grows while the reader is elsewhere: its ticked part is still the one to send. */
  it('sends a ticked part that grew while its message was away from the screen', async () => {
    const away = message({ id: 'v-9', top: 100, left: 200, parts: 2 });
    await comeIntoView([away]);
    tick((await boxesFor(2))[1] as HTMLInputElement);

    const visibility = await liveVisibility();
    visibility.callback([{ target: away, isIntersecting: false }]);
    await boxesFor(0);
    const last = away.querySelectorAll('[data-stub-part]')[1];
    if (last === undefined) throw new Error('the message lost its second part');
    last.append(' and the rest of the answer');
    actionButton('Send to editor').click();
    await vi.waitFor(() => {
      expect(sent).toHaveLength(1);
    });
    expect((conversions[0]?.scope as { parts: Element[] }).parts).toEqual([last]);
    expect(toastTexts().some((text) => text !== null && text.includes('changed'))).toBe(false);
  });

  /** Off the screen a message is not looked at again until Send reads it, so the read itself must check. */
  it('does not send the part that took the place of a ticked one in a message away from the screen', async () => {
    const away = message({ id: 'v-6', top: 100, left: 200, parts: 2 });
    const near = message({ id: 'v-7', top: 300, left: 200, parts: 1 });
    await comeIntoView([away, near]);
    const boxes = await boxesFor(3);
    tick(boxes[0] as HTMLInputElement);
    tick(boxes[2] as HTMLInputElement);

    const visibility = await liveVisibility();
    visibility.callback([{ target: away, isIntersecting: false }]);
    await boxesFor(1);
    away.querySelector('[data-stub-part]')?.remove();
    actionButton('Send to editor').click();
    await vi.waitFor(() => {
      expect(sent).toHaveLength(1);
    });
    expect(
      conversions.map((call) => [call.messageId, (call.scope as { parts: Element[] }).parts.map((part) => part.textContent)]),
    ).toEqual([['v-7', ['v-7 part 0']]]);
    expect(toastTexts()).toContain('1 ticked part has changed since it was ticked and was left out.');
  });

  it('ticks every box of a reply with its select-all box, also while the reply is still growing', async () => {
    const reply = message({ id: 'z-1', top: 100, left: 200, parts: 2 });
    await comeIntoView([reply]);
    await boxesFor(2);
    const last = reply.querySelectorAll('[data-stub-part]')[1];
    if (last === undefined) throw new Error('the reply lost its second part');
    // The reply grows and gets a new paragraph, and the select-all box is pressed before the boxes
    // are drawn again.
    last.append(' and more words');
    const added = document.createElement('p');
    added.setAttribute('data-stub-part', '');
    added.textContent = 'z-1 part 2';
    withRect(added, { left: 200, top: 180, width: 500, height: 30 });
    reply.append(added);
    responseBoxFor(1)[0]?.click();
    expect(partBoxes().map((box) => box.checked)).toEqual([true, true, true]);
    expect(responseBoxFor(1)[0]?.checked).toBe(true);
    expect(overlayRoot().querySelector('.cde-action-count')?.textContent).toBe('3 parts selected');

    last.append(' and still more');
    await comeIntoView([reply]);
    await vi.waitFor(() => {
      expect(partBoxes().map((box) => box.checked)).toEqual([true, true, true]);
    });
    expect(overlayRoot().querySelector('.cde-action-count')?.textContent).toBe('3 parts selected');
    actionButton('Send to editor').click();
    await vi.waitFor(() => {
      expect(conversions).toHaveLength(1);
    });
    expect((conversions[0]?.scope as { parts: Element[] }).parts).toHaveLength(3);
  });

  /** A regenerated reply is a new message: the ticks of the one it replaced have nothing to send. */
  it('sends the ticks it can still find, and says how many ticked messages are gone', async () => {
    chatData = { kind: 'messages', shown: ['v-5'], branch: ['v-5'] };
    const gone = message({ id: 'v-4', top: 100, left: 200, parts: 2 });
    const kept = message({ id: 'v-5', top: 300, left: 200, parts: 2 });
    await comeIntoView([gone, kept]);
    const boxes = await boxesFor(4);
    tick(boxes[0] as HTMLInputElement);
    tick(boxes[3] as HTMLInputElement);

    gone.remove();
    await boxesFor(2);
    actionButton('Send to editor').click();
    await vi.waitFor(() => {
      expect(sent).toHaveLength(1);
    });
    expect(
      conversions.map((call) => [call.messageId, (call.scope as { parts: Element[] }).parts.map((part) => part.textContent)]),
    ).toEqual([['v-5', ['v-5 part 1']]]);
    expect(toastTexts()).toContain('1 ticked message is no longer in this chat and was left out.');
  });

  it('keeps the tick of a part holding a code viewer when its turn is drawn anew showing other lines of the code', async () => {
    const codeMessage = (lines: string): Element => {
      const el = message({ id: 'v-10', top: 100, left: 200, parts: 2 });
      const part = el.querySelectorAll('[data-stub-part]')[1];
      if (part === undefined) throw new Error('the message has no second part');
      // ChatGPT's code viewer holds only the lines around what can be seen.
      const viewer = document.createElement('div');
      viewer.className = 'cm-scroller';
      viewer.textContent = lines;
      part.append(viewer);
      return el;
    };
    const first = codeMessage('line 1 line 2 line 3');
    await comeIntoView([first]);
    tick((await boxesFor(2))[1] as HTMLInputElement);

    first.remove();
    await boxesFor(0);
    const again = codeMessage('line 40 line 41 line 42');
    await comeIntoView([again]);
    const redrawn = await boxesFor(2);
    expect(redrawn.map((box) => box.checked)).toEqual([false, true]);
    expect(overlayRoot().querySelector('.cde-action-count')?.textContent).toBe('1 part selected');
  });

  it('says a ticked message it can no longer read could not be read, rather than that its parts changed', async () => {
    const unreadable = message({ id: 'v-11', top: 100, left: 200, parts: 2 });
    const kept = message({ id: 'v-12', top: 300, left: 200, parts: 2 });
    await comeIntoView([unreadable, kept]);
    const boxes = await boxesFor(4);
    tick(boxes[0] as HTMLInputElement);
    tick(boxes[3] as HTMLInputElement);

    unreadable.setAttribute('data-stub-throws', 'parts');
    actionButton('Send to editor').click();
    await vi.waitFor(() => {
      expect(sent).toHaveLength(1);
    });
    expect(conversions.map((call) => call.messageId)).toEqual(['v-12']);
    expect(toastTexts()).toContain(content.skippedMessagesText(1));
    expect(toastTexts()).not.toContain(content.changedTickedText(2));
  });

  /** v-6 is on the branch on screen, though ChatGPT's data does not have it as a message the page draws. */
  it('says a ticked message still on the branch of ChatGPT\'s data was not reached, rather than gone', async () => {
    chatData = { kind: 'messages', shown: ['v-7'], branch: ['v-6', 'v-7'] };
    const unreached = message({ id: 'v-6', top: 100, left: 200, parts: 2 });
    const kept = message({ id: 'v-7', top: 300, left: 200, parts: 2 });
    await comeIntoView([unreached, kept]);
    const boxes = await boxesFor(4);
    tick(boxes[0] as HTMLInputElement);
    tick(boxes[3] as HTMLInputElement);

    unreached.remove();
    await boxesFor(2);
    actionButton('Send to editor').click();
    await vi.waitFor(() => {
      expect(sent).toHaveLength(1);
    });
    expect(conversions.map((call) => call.messageId)).toEqual(['v-7']);
    expect(toastTexts()).toContain(content.unreachedMessagesText(1));
    expect(toastTexts()).not.toContain('1 ticked message is no longer in this chat and was left out.');
  });

  it("sends the ticks it can find and says it could not check the rest when ChatGPT's list cannot be read", async () => {
    chatData = { kind: 'status', status: 500 };
    const gone = message({ id: 'v-8', top: 100, left: 200, parts: 2 });
    const kept = message({ id: 'v-9', top: 300, left: 200, parts: 2 });
    await comeIntoView([gone, kept]);
    const boxes = await boxesFor(4);
    tick(boxes[0] as HTMLInputElement);
    tick(boxes[3] as HTMLInputElement);

    gone.remove();
    await boxesFor(2);
    actionButton('Send to editor').click();
    await vi.waitFor(() => {
      expect(sent).toHaveLength(1);
    });
    expect(conversions.map((call) => call.messageId)).toEqual(['v-9']);
    expect(toastTexts()).toContain('1 ticked message is no longer in this chat and was left out.');
    expect(toastTexts()).toContain(content.unreadChatListText('ChatGPT answered HTTP 500 for this chat.'));
  });

  it('outlines the part the pointer is on, over the part’s own box', async () => {
    const near = message({ id: 'a-11', top: 120, left: 200, parts: 1 });
    await comeIntoView([near]);
    const boxes = await boxesFor(1);
    const outline = overlayRoot().querySelector<HTMLElement>('.cde-part-outline');
    if (outline === null) throw new Error('the overlay has no part outline');

    boxes[0]?.dispatchEvent(new Event('pointerenter'));
    expect(outline.hidden).toBe(false);
    expect([outline.style.left, outline.style.top, outline.style.width, outline.style.height]).toEqual([
      '200px',
      '120px',
      '500px',
      '30px',
    ]);

    boxes[0]?.dispatchEvent(new Event('pointerleave'));
    expect(outline.hidden).toBe(true);
  });

  /** The one part of a message, with the rect the test wants instead of the one `message` gave it. */
  function partOf(el: Element, rect: { left: number; top: number; width: number; height: number }): Element {
    const part = el.querySelector('[data-stub-part]');
    if (part === null) throw new Error('the fake message holds no part');
    withRect(part, rect);
    return part;
  }

  it('keeps the box of a part taller than the window inside the viewport', async () => {
    const tall = message({ id: 'a-12', top: 0, left: 200, parts: 1 });
    partOf(tall, { left: 200, top: -500, width: 500, height: 900 });
    await comeIntoView([tall]);

    const boxes = await boxesFor(1);
    await vi.waitFor(() => {
      expect(boxes[0]?.style.top).toBe('8px');
    });
    expect(boxes[0]?.hidden).toBe(false);
  });

  it('hides the box of a part whose visible sliver is smaller than the box', async () => {
    const sliver = message({ id: 'a-13', top: 0, left: 200, parts: 1 });
    partOf(sliver, { left: 200, top: -890, width: 500, height: 900 });
    await comeIntoView([sliver]);

    const boxes = await boxesFor(1);
    await vi.waitFor(() => {
      expect(boxes[0]?.hidden).toBe(true);
    });
  });

  /**
   * Positioning reads the rect of every part and then writes every box, rather than alternating:
   * a write into the overlay invalidates layout, so a read after one costs chatgpt.com a fresh
   * layout of the whole thread — once per part, on every frame of a scroll.
   */
  it('reads the position of every part before it writes any box', async () => {
    const first = message({ id: 'a-14', top: 100, left: 200, parts: 2 });
    const second = message({ id: 'a-15', top: 300, left: 200, parts: 2 });
    await comeIntoView([first, second]);
    // The select-all boxes of both messages are written in the same pass, from the same reads.
    const boxes = [...(await boxesFor(4)), ...responseBoxFor(2)];
    const parts = [...document.querySelectorAll('[data-stub-part]')];
    const order: string[] = [];
    for (const part of parts) {
      const rect = part.getBoundingClientRect();
      Object.defineProperty(part, 'getBoundingClientRect', {
        configurable: true,
        value: () => {
          order.push('read');
          return rect;
        },
      });
    }
    for (const box of boxes) {
      const style = box.style;
      Object.defineProperty(box, 'style', {
        configurable: true,
        value: new Proxy(style, {
          set: (target, key, value) => {
            order.push('write');
            return Reflect.set(target, key, value, target);
          },
        }),
      });
      Object.defineProperty(box, 'hidden', {
        configurable: true,
        get: () => box.hasAttribute('hidden'),
        set: (value: boolean) => {
          order.push('write');
          if (value) box.setAttribute('hidden', '');
          else box.removeAttribute('hidden');
        },
      });
    }

    window.dispatchEvent(new Event('scroll'));
    await vi.waitFor(() => {
      expect(order).toContain('write');
    });
    expect(order.filter((step) => step === 'read')).toHaveLength(4);
    expect(order.slice(order.indexOf('write'))).not.toContain('read');
  });

  it('draws one select-all box per message with several parts, one column further out', async () => {
    const reply = message({ id: 'a-20', top: 100, left: 200, parts: 3 });
    const prompt = message({ id: 'a-21', top: 300, left: 200, parts: 1 });
    await comeIntoView([reply, prompt]);
    await boxesFor(4);

    const [box] = responseBoxFor(1);
    expect(box?.hidden).toBe(false);
    expect([box?.style.left, box?.style.top]).toEqual(['156px', '102px']);
    expect(box?.getAttribute('aria-label')).toBe('Select every part of this response');
  });

  it('ticks every part of its response, shows mixed after one is unticked, and unticks them all', async () => {
    const reply = message({ id: 'a-22', top: 100, left: 200, parts: 3 });
    const other = message({ id: 'a-23', top: 300, left: 200, parts: 2 });
    await comeIntoView([reply, other]);
    const boxes = await boxesFor(5);
    const [replyBox, otherBox] = responseBoxFor(2);
    if (replyBox === undefined || otherBox === undefined) throw new Error('a select-all box is missing');

    click(replyBox);
    expect(boxes.map((box) => box.checked)).toEqual([true, true, true, false, false]);
    expect([replyBox.checked, replyBox.indeterminate]).toEqual([true, false]);
    expect([otherBox.checked, otherBox.indeterminate]).toEqual([false, false]);
    expect(overlayRoot().querySelector('.cde-action-count')?.textContent).toBe('3 parts selected');

    click(boxes[1] as HTMLInputElement);
    expect([replyBox.checked, replyBox.indeterminate]).toEqual([false, true]);
    expect(overlayRoot().querySelector('.cde-action-count')?.textContent).toBe('2 parts selected');

    // Clicking a mixed box completes the selection rather than clearing it.
    click(replyBox);
    expect(boxes.map((box) => box.checked)).toEqual([true, true, true, false, false]);
    expect([replyBox.checked, replyBox.indeterminate]).toEqual([true, false]);

    click(replyBox);
    expect(boxes.map((box) => box.checked)).toEqual([false, false, false, false, false]);
    expect([replyBox.checked, replyBox.indeterminate]).toEqual([false, false]);
    expect(actionBar().hidden).toBe(true);
  });

  it('sends a response selected whole as one clip of all its parts, and empties its box', async () => {
    const reply = message({ id: 'a-24', top: 100, left: 200, parts: 3 });
    await comeIntoView([reply]);
    await boxesFor(3);
    const [replyBox] = responseBoxFor(1);
    if (replyBox === undefined) throw new Error('the select-all box is missing');

    click(replyBox);
    actionButton('Send to editor').click();

    await vi.waitFor(() => {
      expect(sent).toHaveLength(1);
    });
    expect(
      conversions.map((call) => (call.scope as { parts: Element[] }).parts.map((part) => part.textContent)),
    ).toEqual([['a-24 part 0', 'a-24 part 1', 'a-24 part 2']]);
    await vi.waitFor(() => {
      expect(actionBar().hidden).toBe(true);
    });
    expect([replyBox.checked, replyBox.indeterminate]).toEqual([false, false]);
  });

  /** A reply of hundreds of parts is far taller than the window; its box has to stay within reach. */
  it('keeps the select-all box on screen while its response scrolls past', async () => {
    const long = message({ id: 'a-25', top: -500, left: 200, parts: 25 });
    await comeIntoView([long]);
    await boxesFor(25);
    const [box] = responseBoxFor(1);
    await vi.waitFor(() => {
      expect(box?.style.top).toBe('8px');
    });
    expect(box?.hidden).toBe(false);
  });

  it('draws no select-all box where the window leaves no room for a second column', async () => {
    const narrow = message({ id: 'a-26', top: 100, left: 40, parts: 2 });
    await comeIntoView([narrow]);
    await boxesFor(2);
    const [box] = responseBoxFor(1);
    await vi.waitFor(() => {
      expect(box?.hidden).toBe(true);
    });
  });

  it('outlines the whole response while the pointer is on its select-all box', async () => {
    const reply = message({ id: 'a-27', top: 100, left: 200, parts: 2 });
    await comeIntoView([reply]);
    await boxesFor(2);
    const [box] = responseBoxFor(1);
    const outline = overlayRoot().querySelector<HTMLElement>('.cde-part-outline');
    if (outline === null || box === undefined) throw new Error('the overlay lost its outline or box');

    box.dispatchEvent(new Event('pointerenter'));
    expect([outline.style.left, outline.style.top, outline.style.width, outline.style.height]).toEqual([
      '200px',
      '100px',
      '500px',
      '70px',
    ]);
    box.dispatchEvent(new Event('pointerleave'));
    expect(outline.hidden).toBe(true);
  });

  function chatSelectButton(): HTMLButtonElement {
    const button = overlayRoot().querySelector<HTMLButtonElement>('button.cde-chat-select');
    if (button === null) throw new Error('the overlay has no whole-chat button');
    return button;
  }

  /** Height of the view of a chat that scrolls, in pixels. */
  const CHAT_VIEW_HEIGHT = 1000;

  /**
   * A chat that scrolls in its own box and, as ChatGPT does, keeps only the messages in view in the
   * page: each `messageHeight` tall, with `partsEach` parts, put back as new elements on the frame
   * after a scroll. It opens at the bottom. `grow` adds words to a part, as a reply being written
   * does, whether its message is in the page or not. The `hidden` messages stay in the scroller with
   * no box at all, as a chat seen before that ChatGPT keeps in the page. `drawLate` has a message left
   * out of the page until the view has gone past it, as ChatGPT on a busy machine can be late with one.
   */
  function scrollingChat(input: { ids: string[]; partsEach: number; messageHeight: number; hidden: string[] }): {
    scroller: HTMLElement;
    grow: (part: { id: string; index: number; words: string }) => void;
    drawLate: (id: string) => void;
  } {
    const scroller = document.createElement('div');
    scroller.setAttribute('data-stub-scroller', '');
    scroller.style.overflowY = 'auto';
    document.body.append(scroller);
    const total = input.ids.length * input.messageHeight;
    let position = total - CHAT_VIEW_HEIGHT;
    const mounted = new Map<string, Element>();
    const texts = new Map<string, string>();
    const textKey = (id: string, index: number): string => `${id}:${String(index)}`;
    for (const id of input.ids) {
      for (let index = 0; index < input.partsEach; index++) {
        texts.set(textKey(id, index), `${id} part ${index}`);
      }
    }
    const box = (top: number, height: number) => ({
      left: 200,
      top,
      width: 500,
      height,
      right: 700,
      bottom: top + height,
    });
    const build = (id: string, at: number): Element => {
      const el = document.createElement('div');
      el.setAttribute('data-stub-message', '');
      el.setAttribute('data-stub-id', id);
      el.setAttribute('data-stub-markdown', `markdown of ${id}`);
      Object.defineProperty(el, 'getBoundingClientRect', {
        configurable: true,
        value: () => box(at * input.messageHeight - position, input.messageHeight),
      });
      laidOut(el);
      for (let index = 0; index < input.partsEach; index++) {
        const part = document.createElement('p');
        part.setAttribute('data-stub-part', '');
        const text = texts.get(textKey(id, index));
        if (text === undefined) throw new Error(`the chat has no text for ${id} part ${index}`);
        part.textContent = text;
        Object.defineProperty(part, 'getBoundingClientRect', {
          configurable: true,
          value: () => box(at * input.messageHeight - position + index * 40, 30),
        });
        laidOut(part);
        el.append(part);
      }
      return el;
    };
    const hiddenMessages = input.hidden.map((id) => {
      const el = document.createElement('div');
      el.setAttribute('data-stub-message', '');
      el.setAttribute('data-stub-id', id);
      Object.defineProperty(el, 'getClientRects', { configurable: true, value: () => [] });
      for (let index = 0; index < input.partsEach; index++) {
        const part = document.createElement('p');
        part.setAttribute('data-stub-part', '');
        part.textContent = `${id} part ${index}`;
        el.append(part);
      }
      return el;
    });
    const late = new Set<string>();
    const render = (): void => {
      const keep: Element[] = [...hiddenMessages];
      for (const [at, id] of input.ids.entries()) {
        const top = at * input.messageHeight;
        if (late.has(id) && position >= top + input.messageHeight) {
          late.delete(id);
        }
        if (late.has(id) || top + input.messageHeight <= position || top >= position + CHAT_VIEW_HEIGHT) {
          mounted.delete(id);
          continue;
        }
        const existing = mounted.get(id);
        const el = existing === undefined ? build(id, at) : existing;
        mounted.set(id, el);
        keep.push(el);
      }
      scroller.replaceChildren(...keep);
    };
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, get: () => total });
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, get: () => CHAT_VIEW_HEIGHT });
    Object.defineProperty(scroller, 'getBoundingClientRect', { configurable: true, value: () => box(0, CHAT_VIEW_HEIGHT) });
    Object.defineProperty(scroller, 'scrollTop', {
      configurable: true,
      get: () => position,
      set: (value: number) => {
        position = Math.min(Math.max(value, 0), total - CHAT_VIEW_HEIGHT);
        requestAnimationFrame(render);
      },
    });
    render();
    const grow = (part: { id: string; index: number; words: string }): void => {
      const key = textKey(part.id, part.index);
      const text = texts.get(key);
      if (text === undefined) throw new Error(`the chat has no ${key}`);
      texts.set(key, text + part.words);
      const shown = mounted.get(part.id)?.querySelectorAll('[data-stub-part]')[part.index];
      if (shown !== undefined) shown.append(part.words);
    };
    const drawLate = (id: string): void => {
      late.add(id);
    };
    return { scroller, grow, drawLate };
  }

  /** Reading the whole chat is ☑'s alone: the editor's drawer lists what the page holds, at once, as it always did. */
  it("lists for the editor only the messages in the page, neither scrolling the chat nor asking ChatGPT for its list", async () => {
    const { scroller } = scrollingChat({ ids: ['d-1', 'd-2', 'd-3', 'd-4', 'd-5'], partsEach: 2, messageHeight: 900, hidden: [] });
    const start = scroller.scrollTop;
    const listen = listeners[0];
    if (listen === undefined) throw new Error('the content script registered no message listener');

    const answered = await new Promise<ListMessagesResponse>((resolve) => {
      listen({ type: 'listMessages' }, {} as chrome.runtime.MessageSender, resolve);
    });

    if (!answered.ok) throw new Error(answered.error);
    expect(answered.messages.map((listed) => listed.messageId)).toEqual(['d-4', 'd-5']);
    expect(answered.skipped).toBe(0);
    expect(scroller.scrollTop).toBe(start);
    expect(toastTexts()).toEqual([]);
  });

  /** A walk waits at the end of the chat for a late last turn, so it takes a few seconds here. */
  const WALK_MS = 15_000;

  it('walks a chat ChatGPT keeps partly in the page with ☑, with Clear and ✂ waiting until it is done', async () => {
    const ids = ['s-1', 's-2', 's-3', 's-4', 's-5', 's-6'];
    serveChat(ids);
    const { scroller } = scrollingChat({ ids, partsEach: 2, messageHeight: 900, hidden: [] });
    const start = scroller.scrollTop;
    await liveVisibility();
    expect(document.querySelectorAll('[data-stub-message]')).toHaveLength(2);

    chatSelectButton().click();
    expect(chatSelectButton().disabled).toBe(true);
    expect(actionButton('Clear').disabled).toBe(true);
    expect(toolsHandle().disabled).toBe(true);
    await vi.waitFor(
      () => {
        expect(chatSelectButton().disabled).toBe(false);
      },
      { timeout: WALK_MS },
    );
    expect(actionButton('Clear').disabled).toBe(false);
    expect(toolsHandle().disabled).toBe(false);
    expect(overlayRoot().querySelector('.cde-action-count')?.textContent).toBe('12 parts selected');
    expect(scroller.scrollTop).toBe(start);
  }, WALK_MS);

  const NOT_ON_SCREEN_TEXT = 'ChatGPT shows no more of this chat while its tab is not on screen. Bring the tab to the front and try again.';

  /** Waits until ☑ has finished, whichever way it ended. */
  async function chatSelectDone(timeoutMs: number): Promise<void> {
    await vi.waitFor(
      () => {
        expect(chatSelectButton().disabled).toBe(false);
      },
      { timeout: timeoutMs },
    );
  }

  /** Calls `start` once, at the walk's first scroll of the chat: the moment it begins waiting for frames. */
  function onFirstScroll(scroller: HTMLElement, start: () => void): void {
    const position = Object.getOwnPropertyDescriptor(scroller, 'scrollTop');
    const readPosition = position?.get;
    const writePosition = position?.set;
    if (readPosition === undefined || writePosition === undefined) throw new Error('the chat has no scrollTop to wrap');
    let started = false;
    Object.defineProperty(scroller, 'scrollTop', {
      configurable: true,
      get: readPosition,
      set: (value: number) => {
        writePosition.call(scroller, value);
        if (started) return;
        started = true;
        start();
      },
    });
  }

  /** How far apart Brave drew frames while a walk scrolled a chat heavy with formulas, the tab on screen (2026-12). */
  const SLOW_FRAME_MS = 1016;
  /** How long the browser draws that slowly here, from the walk's first scroll. */
  const SLOW_DRAWING_MS = 3 * SLOW_FRAME_MS;

  it('walks the whole chat with ☑ while the browser draws about one frame a second, the page on screen and free', async () => {
    const ids = ['r-1', 'r-2', 'r-3', 'r-4', 'r-5', 'r-6'];
    serveChat(ids);
    const { scroller } = scrollingChat({ ids, partsEach: 2, messageHeight: 900, hidden: [] });
    const start = scroller.scrollTop;
    await liveVisibility();
    let slowUntil: number | null = null;
    onFirstScroll(scroller, () => {
      slowUntil = performance.now() + SLOW_DRAWING_MS;
    });
    const drawFrame = window.requestAnimationFrame.bind(window);
    const frames = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      if (slowUntil === null || performance.now() >= slowUntil) return drawFrame(callback);
      return window.setTimeout(() => drawFrame(callback), SLOW_FRAME_MS);
    });
    try {
      chatSelectButton().click();
      await chatSelectDone(WALK_MS);
    } finally {
      frames.mockRestore();
    }
    expect(slowUntil).not.toBeNull();
    expect(toastTexts()).not.toContain(NOT_ON_SCREEN_TEXT);
    expect(overlayRoot().querySelector('.cde-action-count')?.textContent).toBe('12 parts selected');
    expect(scroller.scrollTop).toBe(start);
  }, WALK_MS);

  /** How far the fake clock moves at a time, in the tests that run on it. */
  const FAKE_CLOCK_STEP_MS = 1000;

  /** How long the page goes without a frame here, ChatGPT busy: longer than a covered window is given. */
  const BUSY_STALL_MS = 20_000;
  /** ChatGPT's work in that stall: busy this long at a time, then free for FREE_BETWEEN_SPELLS_MS. */
  const BUSY_SPELL_MS = 2000;
  const FREE_BETWEEN_SPELLS_MS = 100;
  /** How long, on the fake clock, the busy walk is given before the test calls ☑ stuck. */
  const BUSY_GIVE_UP_MS = 300_000;
  /** How far apart frames come once the page draws again. */
  const FRAME_MS = 16;

  it('keeps waiting while ChatGPT keeps a visible page busy, with no frame, for longer than a covered window is given, and walks on', async () => {
    const ids = ['b-1', 'b-2', 'b-3', 'b-4', 'b-5', 'b-6'];
    serveChat(ids);
    const { scroller } = scrollingChat({ ids, partsEach: 2, messageHeight: 900, hidden: [] });
    const start = scroller.scrollTop;
    await liveVisibility();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const setTimer = window.setTimeout.bind(window);
    let stallStart: number | null = null;
    onFirstScroll(scroller, () => {
      stallStart = performance.now();
    });
    // Nothing else runs while ChatGPT works: a timer due in a busy spell runs when the spell ends.
    const runsAt = (due: number): number => {
      if (stallStart === null || due >= stallStart + BUSY_STALL_MS) return due;
      const intoCycle = (due - stallStart) % (BUSY_SPELL_MS + FREE_BETWEEN_SPELLS_MS);
      return intoCycle < BUSY_SPELL_MS ? due + BUSY_SPELL_MS - intoCycle : due;
    };
    const timers = vi.spyOn(window, 'setTimeout').mockImplementation(((handler: TimerHandler, delay: number | undefined, ...args: unknown[]) => {
      if (delay === undefined) throw new Error('a timer was set with no delay');
      const now = performance.now();
      return setTimer(handler, runsAt(now + delay) - now, ...args);
    }) as typeof window.setTimeout);
    const frames = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      const now = performance.now();
      const drawsAt = stallStart === null ? now + FRAME_MS : Math.max(now + FRAME_MS, stallStart + BUSY_STALL_MS);
      return setTimer(() => {
        callback(performance.now());
      }, drawsAt - now);
    });
    let waitedMs = 0;
    try {
      chatSelectButton().click();
      while (chatSelectButton().disabled && waitedMs < BUSY_GIVE_UP_MS) {
        await vi.advanceTimersByTimeAsync(FAKE_CLOCK_STEP_MS);
        waitedMs += FAKE_CLOCK_STEP_MS;
      }
    } finally {
      frames.mockRestore();
      timers.mockRestore();
      vi.useRealTimers();
    }
    expect(stallStart).not.toBeNull();
    expect(chatSelectButton().disabled).toBe(false);
    expect(waitedMs).toBeGreaterThan(BUSY_STALL_MS);
    expect(toastTexts()).not.toContain(NOT_ON_SCREEN_TEXT);
    expect(overlayRoot().querySelector('.cde-action-count')?.textContent).toBe('12 parts selected');
    expect(scroller.scrollTop).toBe(start);
  });

  /** How long ChatGPT's page, busy with a chat heavy with formulas, runs nothing else: over a second. */
  const PAGE_BUSY_MS = 1300;
  /** How long the reader looks at another tab. */
  const GLANCE_MS = 150;
  /** How long after they are back the browser draws the next frame. */
  const FRAME_AFTER_GLANCE_MS = 100;

  it('goes on with ☑ when the reader looks at another tab for a moment, just as a long ChatGPT task ends', async () => {
    const ids = ['g-1', 'g-2', 'g-3', 'g-4', 'g-5', 'g-6'];
    serveChat(ids);
    const { scroller } = scrollingChat({ ids, partsEach: 2, messageHeight: 900, hidden: [] });
    const start = scroller.scrollTop;
    await liveVisibility();
    let hidden = false;
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (hidden ? 'hidden' : 'visible') });
    const setHidden = (to: boolean): void => {
      hidden = to;
      document.dispatchEvent(new Event('visibilitychange'));
    };
    let busySince: number | null = null;
    onFirstScroll(scroller, () => {
      busySince = performance.now();
      window.setTimeout(() => {
        const until = performance.now() + PAGE_BUSY_MS;
        while (performance.now() < until) {
          // ChatGPT at work: nothing else runs.
        }
        setHidden(true);
        window.setTimeout(() => {
          setHidden(false);
        }, GLANCE_MS);
      }, 0);
    });
    const drawFrame = window.requestAnimationFrame.bind(window);
    const frames = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      const wait = busySince === null ? 0 : busySince + PAGE_BUSY_MS + GLANCE_MS + FRAME_AFTER_GLANCE_MS - performance.now();
      if (wait <= 0) return drawFrame(callback);
      return window.setTimeout(() => drawFrame(callback), wait);
    });
    try {
      chatSelectButton().click();
      await chatSelectDone(WALK_MS);
    } finally {
      frames.mockRestore();
      Reflect.deleteProperty(document, 'visibilityState');
    }
    expect(busySince).not.toBeNull();
    expect(toastTexts()).not.toContain(NOT_ON_SCREEN_TEXT);
    expect(overlayRoot().querySelector('.cde-action-count')?.textContent).toBe('12 parts selected');
    expect(scroller.scrollTop).toBe(start);
  }, WALK_MS);

  /** The longest Brave was seen drawing no frame for a page on screen and free (2026-12). */
  const LONGEST_FREE_STALL_SEEN_MS = 4500;
  /** How long, on the fake clock, the covered window is given before the test calls ☑ stuck. */
  const COVERED_GIVE_UP_MS = 120_000;

  it('waits for a covered window, longer than any stall seen on screen, then stops ☑ saying the tab is not on screen, the chat where it was', async () => {
    const ids = ['c-1', 'c-2', 'c-3', 'c-4', 'c-5'];
    serveChat(ids);
    const { scroller } = scrollingChat({ ids, partsEach: 2, messageHeight: 900, hidden: [] });
    const start = scroller.scrollTop;
    await liveVisibility();
    // Brave draws no frame for a window covered by another, while the page says it is visible.
    const frames = vi.spyOn(window, 'requestAnimationFrame').mockImplementation(() => 0);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    // The walk scrolls away at once; it scrolls the chat back the moment it stops waiting for a frame.
    let waitedMs = 0;
    let scrolledAway = false;
    let gaveUpAfterMs: number | null = null;
    try {
      chatSelectButton().click();
      while (chatSelectButton().disabled && waitedMs < COVERED_GIVE_UP_MS) {
        await vi.advanceTimersByTimeAsync(FAKE_CLOCK_STEP_MS);
        waitedMs += FAKE_CLOCK_STEP_MS;
        if (scroller.scrollTop !== start) scrolledAway = true;
        if (scrolledAway && gaveUpAfterMs === null && scroller.scrollTop === start) gaveUpAfterMs = waitedMs;
      }
    } finally {
      vi.useRealTimers();
      frames.mockRestore();
    }
    expect(chatSelectButton().disabled).toBe(false);
    expect(gaveUpAfterMs).not.toBeNull();
    expect(gaveUpAfterMs).toBeGreaterThan(LONGEST_FREE_STALL_SEEN_MS);
    // Told as soon as the walk stops waiting: putting the chat back does not wait for a frame again.
    expect(waitedMs).toBe(gaveUpAfterMs);
    expect(document.visibilityState).toBe('visible');
    expect(toastTexts()).toContain(NOT_ON_SCREEN_TEXT);
    expect(actionBar().hidden).toBe(true);
    expect(scroller.scrollTop).toBe(start);
  });

  /** How soon a hidden tab is told it is not on screen: its whole walk is two waits for a frame. */
  const HIDDEN_NOTICE_MS = 5000;

  it('tells a hidden tab, whose timers the browser holds back, that it is not on screen within seconds', async () => {
    const ids = ['h-1', 'h-2', 'h-3', 'h-4', 'h-5'];
    serveChat(ids);
    const { scroller } = scrollingChat({ ids, partsEach: 2, messageHeight: 900, hidden: [] });
    const start = scroller.scrollTop;
    await liveVisibility();
    // A hidden tab: no frame, and every timer held back to a second at least, as Chrome holds them.
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    const frames = vi.spyOn(window, 'requestAnimationFrame').mockImplementation(() => 0);
    const setTimer = window.setTimeout.bind(window);
    const timers = vi.spyOn(window, 'setTimeout').mockImplementation(((handler: TimerHandler, delay: number | undefined, ...args: unknown[]) => {
      if (delay === undefined) throw new Error('a timer was set with no delay');
      return setTimer(handler, Math.max(delay, 1000), ...args);
    }) as typeof window.setTimeout);
    try {
      chatSelectButton().click();
      await chatSelectDone(HIDDEN_NOTICE_MS);
    } finally {
      timers.mockRestore();
      frames.mockRestore();
      Reflect.deleteProperty(document, 'visibilityState');
    }
    expect(document.visibilityState).toBe('visible');
    expect(toastTexts()).toContain(NOT_ON_SCREEN_TEXT);
    expect(actionBar().hidden).toBe(true);
    expect(scroller.scrollTop).toBe(start);
  }, WALK_MS);

  it('drops what ☑ ticked when the boxes are switched off in Settings while it walks the chat', async () => {
    serveChat(['t-1', 't-2', 't-3', 't-4', 't-5']);
    scrollingChat({ ids: ['t-1', 't-2', 't-3', 't-4', 't-5'], partsEach: 2, messageHeight: 900, hidden: [] });
    await liveVisibility();
    chatSelectButton().click();
    settingsChanged({ newValue: { chatTools: true, partCheckboxes: false } });
    await vi.waitFor(
      () => {
        expect(toolsHandle().disabled).toBe(false);
      },
      { timeout: WALK_MS },
    );
    expect(actionBar().hidden).toBe(true);

    settingsChanged({ newValue: { chatTools: true, partCheckboxes: true } });
    await liveVisibility();
    await vi.waitFor(() => {
      expect(chatSelectButton().hidden).toBe(false);
    });
    expect(actionBar().hidden).toBe(true);
  }, WALK_MS);

  it('leaves a chat ChatGPT keeps hidden in the page out when ☑ walks the one on screen', async () => {
    serveChat(['k-1', 'k-2', 'k-3', 'k-4']);
    scrollingChat({ ids: ['k-1', 'k-2', 'k-3', 'k-4'], partsEach: 2, messageHeight: 900, hidden: ['old-1'] });
    await liveVisibility();
    chatSelectButton().click();
    await vi.waitFor(
      () => {
        expect(chatSelectButton().disabled).toBe(false);
      },
      { timeout: WALK_MS },
    );
    expect(overlayRoot().querySelector('.cde-action-count')?.textContent).toBe('8 parts selected');
  }, WALK_MS);

  it('ticks every part with ☑ while a reply at the bottom is still being written', async () => {
    const ids = ['g-1', 'g-2', 'g-3', 'g-4', 'g-5'];
    serveChat(ids);
    const chat = scrollingChat({ ids, partsEach: 2, messageHeight: 900, hidden: [] });
    await liveVisibility();
    const writing = setInterval(() => {
      chat.grow({ id: 'g-5', index: 1, words: ' more' });
    }, 40);
    try {
      chatSelectButton().click();
      await vi.waitFor(
        () => {
          expect(chatSelectButton().disabled).toBe(false);
        },
        { timeout: WALK_MS },
      );
    } finally {
      clearInterval(writing);
    }
    expect(overlayRoot().querySelector('.cde-action-count')?.textContent).toBe('10 parts selected');
  }, WALK_MS);

  it('sends what was ticked when Send was pressed, though the boxes are switched off while it walks', async () => {
    const ids = ['w-1', 'w-2', 'w-3', 'w-4', 'w-5'];
    serveChat(ids);
    scrollingChat({ ids, partsEach: 2, messageHeight: 900, hidden: [] });
    await liveVisibility();
    chatSelectButton().click();
    await vi.waitFor(
      () => {
        expect(overlayRoot().querySelector('.cde-action-count')?.textContent).toBe('10 parts selected');
      },
      { timeout: WALK_MS },
    );
    await vi.waitFor(
      () => {
        expect(chatSelectButton().disabled).toBe(false);
      },
      { timeout: WALK_MS },
    );

    actionButton('Send to editor').click();
    settingsChanged({ newValue: { chatTools: true, partCheckboxes: false } });
    await vi.waitFor(
      () => {
        expect(sent).toHaveLength(1);
      },
      { timeout: WALK_MS },
    );
    expect(conversions.map((call) => call.messageId)).toEqual(ids);
  }, 2 * WALK_MS);

  it('sends ticked messages in the order of the conversation, though ChatGPT drew one too late for the first walk', async () => {
    const ids = ['o-1', 'o-2', 'o-3', 'o-4', 'o-5', 'o-6', 'o-7', 'o-8'];
    serveChat(ids);
    const chat = scrollingChat({ ids, partsEach: 2, messageHeight: 400, hidden: [] });
    const bottom = chat.scroller.scrollTop;
    chat.scroller.scrollTop = 0;
    await vi.waitFor(() => {
      expect([...document.querySelectorAll('[data-stub-message]')].map((el) => el.getAttribute('data-stub-id'))).toEqual([
        'o-1',
        'o-2',
        'o-3',
      ]);
    });
    await comeIntoView([...document.querySelectorAll('[data-stub-message]')]);
    const boxes = await boxesFor(6);
    tick(boxes[2] as HTMLInputElement);
    tick(boxes[4] as HTMLInputElement);
    chat.scroller.scrollTop = bottom;
    await vi.waitFor(() => {
      expect(document.querySelector('[data-stub-id="o-2"]')).toBeNull();
    });

    chat.drawLate('o-2');
    actionButton('Send to editor').click();
    await vi.waitFor(
      () => {
        expect(sent).toHaveLength(1);
      },
      { timeout: WALK_MS },
    );
    // The first walk met o-3, a later one o-2: the clips still go in the conversation's order.
    expect(conversions.map((call) => call.messageId)).toEqual(['o-3', 'o-2']);
    const request = sent[0] as { clips: { sequence: number; origin: { messageId: string } }[] };
    expect(request.clips.map((clip) => [clip.origin.messageId, clip.sequence])).toEqual([
      ['o-2', 0],
      ['o-3', 1],
    ]);
    expect(toastTexts()).not.toContain(content.unreachedMessagesText(1));
  }, WALK_MS);

  it('ticks every part of the whole chat, also of a message far off the screen, and sends it all in order', async () => {
    const near = message({ id: 'c-1', top: 100, left: 200, parts: 2 });
    const far = message({ id: 'c-2', top: 3000, left: 200, parts: 3 });
    serveChat(['c-1', 'c-2']);
    await comeIntoView([near]);
    await boxesFor(2);
    expect(chatSelectButton().hidden).toBe(false);
    expect(chatSelectButton().title).toBe('Select every part of the whole chat');

    chatSelectButton().click();
    // The far message has no boxes drawn, yet its three parts are in the count.
    await vi.waitFor(() => {
      expect(overlayRoot().querySelector('.cde-action-count')?.textContent).toBe('5 parts selected');
    });
    expect(partBoxes().map((box) => box.checked)).toEqual([true, true]);
    expect(responseBoxFor(1).map((box) => box.checked)).toEqual([true]);

    // Its boxes come ticked when it comes near the screen.
    await comeIntoView([near, far]);
    const boxes = await boxesFor(5);
    expect(boxes.map((box) => box.checked)).toEqual([true, true, true, true, true]);
    expect(responseBoxFor(2).map((box) => box.checked)).toEqual([true, true]);

    actionButton('Send to editor').click();
    await vi.waitFor(() => {
      expect(sent).toHaveLength(1);
    });
    expect(
      conversions.map((call) => [
        call.messageId,
        (call.scope as { parts: Element[] }).parts.map((part) => part.textContent),
      ]),
    ).toEqual([
      ['c-1', ['c-1 part 0', 'c-1 part 1']],
      ['c-2', ['c-2 part 0', 'c-2 part 1', 'c-2 part 2']],
    ]);
    await vi.waitFor(() => {
      expect(actionBar().hidden).toBe(true);
    });
  });

  it('leaves a message it cannot read out of the whole chat, and says so', async () => {
    const readable = message({ id: 'c-3', top: 100, left: 200, parts: 2 });
    const unreadable = message({ id: 'c-4', top: 3000, left: 200, parts: 2 });
    unreadable.setAttribute('data-stub-throws', 'parts');
    serveChat(['c-3', 'c-4']);
    await comeIntoView([readable]);
    await boxesFor(2);

    chatSelectButton().click();
    await vi.waitFor(() => {
      expect(overlayRoot().querySelector('.cde-action-count')?.textContent).toBe('2 parts selected');
    });
    expect(toastTexts()).toContain('1 message could not be read and was left out.');
  });

  it('says so when the chat has nothing to select yet', async () => {
    serveChat([]);
    await liveVisibility();
    chatSelectButton().click();
    await vi.waitFor(() => {
      expect(toastTexts()).toContain('This chat has nothing to select yet.');
    });
    expect(actionBar().hidden).toBe(true);
  });

  it("says how many messages of ChatGPT's list it could not reach in the page", async () => {
    const near = message({ id: 'c-6', top: 100, left: 200, parts: 2 });
    serveChat(['c-6', 'c-7']);
    await comeIntoView([near]);
    await boxesFor(2);

    chatSelectButton().click();
    await vi.waitFor(() => {
      expect(toastTexts()).toContain(content.unreachedMessagesText(1));
    });
    expect(overlayRoot().querySelector('.cde-action-count')?.textContent).toBe('2 parts selected');
  });

  it("says how many messages of ChatGPT's list it could not reach, not that the chat is empty, when it reached none", async () => {
    serveChat(['c-9']);
    await liveVisibility();
    chatSelectButton().click();
    await vi.waitFor(() => {
      expect(toastTexts()).toContain(content.unreachedMessagesText(1));
    });
    expect(toastTexts()).not.toContain('This chat has nothing to select yet.');
  });

  it("ticks what the page holds, and says it could not check the chat, when ChatGPT's list cannot be read", async () => {
    const near = message({ id: 'c-8', top: 100, left: 200, parts: 2 });
    chatData = { kind: 'status', status: 503 };
    await comeIntoView([near]);
    await boxesFor(2);

    chatSelectButton().click();
    await vi.waitFor(() => {
      expect(toastTexts()).toContain(content.unreadChatListText('ChatGPT answered HTTP 503 for this chat.'));
    });
    expect(overlayRoot().querySelector('.cde-action-count')?.textContent).toBe('2 parts selected');
  });

  it('hides the whole-chat button with the boxes, by the setting and by the handle', async () => {
    const near = message({ id: 'c-5', top: 100, left: 200, parts: 2 });
    await comeIntoView([near]);
    await boxesFor(2);
    expect(chatSelectButton().hidden).toBe(false);

    settingsChanged({ newValue: { chatTools: true, partCheckboxes: false } });
    expect(chatSelectButton().hidden).toBe(true);
    settingsChanged({ newValue: { chatTools: true, partCheckboxes: true } });
    expect(chatSelectButton().hidden).toBe(false);

    toolsHandle().click();
    expect(chatSelectButton().hidden).toBe(true);
    toolsHandle().click();
    expect(chatSelectButton().hidden).toBe(false);
  });

  it('takes the select-all boxes away with the part boxes when the setting is turned off', async () => {
    const reply = message({ id: 'a-28', top: 100, left: 200, parts: 2 });
    await comeIntoView([reply]);
    await boxesFor(2);
    responseBoxFor(1);

    settingsChanged({ newValue: { partCheckboxes: false } });
    await vi.waitFor(() => {
      expect(responseBoxes()).toHaveLength(0);
    });
  });

  it('says so rather than sending nothing when no part is ticked', () => {
    actionButton('Send to editor').click();
    expect(sent).toEqual([]);
    expect(toastTexts()).toContain('Tick the parts you want to send first.');
  });
});

describe('takeover by a second injection', () => {
  /** One nearby message with one ticked part, so the overlay holds elements of the chat page. */
  async function withOneTickedPart(): Promise<ShadowRoot> {
    const el = document.createElement('div');
    el.setAttribute('data-stub-message', '');
    el.setAttribute('data-stub-id', 'a-dispose');
    const part = document.createElement('p');
    part.setAttribute('data-stub-part', '');
    Object.defineProperty(part, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({ left: 200, top: 100, width: 500, height: 30, right: 700, bottom: 130 }),
    });
    el.append(part);
    document.body.append(el);
    const live = visibilities.filter((entry) => entry.live);
    const visibility = live[live.length - 1];
    if (visibility === undefined) throw new Error('the content script created no IntersectionObserver');
    visibility.callback([{ target: el, isIntersecting: true }]);
    const root = overlayRoot();
    await vi.waitFor(() => {
      expect(root.querySelectorAll('input.cde-part-box')).toHaveLength(1);
    });
    const box = root.querySelector<HTMLInputElement>('input.cde-part-box');
    if (box === null) throw new Error('the overlay drew no part checkbox');
    box.checked = true;
    box.dispatchEvent(new Event('change'));
    return root;
  }

  it('removes the host, its listeners and the part selection when its host is told to dispose', async () => {
    const root = await withOneTickedPart();
    expect(root.querySelector<HTMLElement>('.cde-action-bar')?.hidden).toBe(false);

    overlayHost().dispatchEvent(new CustomEvent(DISPOSE_EVENT));
    expect(document.getElementById(HOST_ID)).toBeNull();
    expect(listeners).toHaveLength(0);
    expect(storageListeners).toHaveLength(0);
    // An overlay that has been taken over holds on to nothing of ChatGPT's page.
    expect(root.querySelectorAll('input.cde-part-box')).toHaveLength(0);
    expect(root.querySelector<HTMLElement>('.cde-action-bar')?.hidden).toBe(true);
  });
});
