// @vitest-environment jsdom
/**
 * Boots the real editor.html with src/editor/main.ts against fake chrome APIs, and drives the page
 * the way a user does: clips arriving, editing a block, deleting it, exporting and printing.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Clip, Workspace } from '../src/model';
import { FIRST_RUN_SHORTCUTS, WORKSPACE_FORMAT, WORKSPACE_VERSION, parseWorkspace } from '../src/model';
import type { ListMessagesResponse } from '../src/protocol';
import { CLIP_KEY_PREFIX, SETTINGS_KEY, WORKSPACE_KEY } from '../src/protocol';
import { buildStandaloneHtml } from '../src/transfer/exportHtml';
import { readWorkspaceFile } from '../src/transfer/importFile';

/** The page under test is the file the build ships; the specifier is built at runtime so that
 * TypeScript does not try to resolve Vite's `?raw` query. */
const PAGE_FILE = 'editor';
const PAGE_HTML = ((await import(`../static/${PAGE_FILE}.html?raw`)) as { default: string }).default;

type StorageChange = { newValue?: unknown; oldValue?: unknown };
type ChangeListener = (changes: Record<string, StorageChange>, areaName: string) => void;

type Harness = {
  items: Record<string, unknown>;
  sentToBackground: unknown[];
  downloads: { blob: Blob; fileName: string }[];
  printCalls: number;
  deliver(clip: Clip): Promise<void>;
  /** Hands the single-editor lock to the tab waiting in the queue, as closing the first tab does. */
  grantLock(): void;
  /** What chrome.tabs.query reports, and what the content script in those tabs answers. */
  setChatTabs(tabs: { id: number; title: string }[], answer: ListMessagesResponse | null): void;
  /** chrome.permissions as this fake keeps it: the grant, and every request and removal it got. */
  permission: PermissionState;
  /** Grants the permission outside the editor, as Chrome's extensions page does. */
  grantFromChromePage(): void;
  /** The next storage write that carries this key fails with this message. */
  failWriteOf(key: string, message: string): void;
};

type PermissionState = {
  granted: boolean;
  /** What the user answers in Chrome's permission prompt. */
  userAccepts: boolean;
  requests: unknown[];
  removals: unknown[];
};

let harness: Harness;

/**
 * Every test opens the editor in the same jsdom window, so what an editor put on the document and
 * the window outlives its test, and an old editor would answer the next one's keys.
 */
const pageListeners: (() => void)[] = [];
for (const target of [document, window]) {
  const add: EventTarget['addEventListener'] = target.addEventListener.bind(target);
  const remove: EventTarget['removeEventListener'] = target.removeEventListener.bind(target);
  target.addEventListener = (...listener: Parameters<EventTarget['addEventListener']>) => {
    add(...listener);
    pageListeners.push(() => {
      remove(...listener);
    });
  };
}

/** Closes the page as a tab is closed: what still waits to be saved is written, and nothing listens any more. */
function leavePage(): void {
  window.dispatchEvent(new Event('pagehide'));
  for (const remove of pageListeners.splice(0)) remove();
}

function copy<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/**
 * The attributes the shipped page puts on its root element — `lang` and `data-theme="system"`.
 *
 * `document.documentElement.innerHTML` above replaces what is inside <html> and cannot carry them,
 * so they are set here instead: the page under test starts exactly as the file ships, before the
 * editor script has read the stored theme.
 */
function applyRootAttributes(): void {
  const opening = /<html([^>]*)>/.exec(PAGE_HTML);
  const attributes = opening === null ? null : opening[1];
  if (attributes === undefined || attributes === null) {
    throw new Error('editor.html has no <html> tag to take the root attributes from');
  }
  for (const present of [...document.documentElement.attributes]) {
    document.documentElement.removeAttribute(present.name);
  }
  for (const match of attributes.matchAll(/([a-z-]+)="([^"]*)"/g)) {
    const [, name, value] = match;
    if (name === undefined || value === undefined) continue;
    document.documentElement.setAttribute(name, value);
  }
}

function installPage(options: { lockAvailable: boolean; stored: Record<string, unknown> }): Harness {
  document.documentElement.innerHTML = PAGE_HTML.replace(/^[\s\S]*?<html[^>]*>/, '').replace(
    /<\/html>\s*$/,
    '',
  );
  applyRootAttributes();

  const items: Record<string, unknown> = copy(options.stored);
  const changeListeners: ChangeListener[] = [];
  const sentToBackground: unknown[] = [];
  const downloads: { blob: Blob; fileName: string }[] = [];
  const state = { printCalls: 0 };
  const chatTabs: { tabs: { id: number; title: string }[]; answer: ListMessagesResponse | null } = {
    tabs: [],
    answer: null,
  };
  const permission: PermissionState = { granted: false, userAccepts: true, requests: [], removals: [] };
  const permissionAddedListeners: (() => void)[] = [];
  const failingWrites = new Map<string, string>();

  const chromeFake = {
    storage: {
      local: {
        get: (keys: string[] | null) =>
          Promise.resolve(
            copy(keys === null ? items : Object.fromEntries(Object.entries(items).filter(([key]) => keys.includes(key)))),
          ),
        set: (written: Record<string, unknown>) => {
          for (const key of Object.keys(written)) {
            const failure = failingWrites.get(key);
            if (failure === undefined) continue;
            failingWrites.delete(key);
            return Promise.reject(new Error(failure));
          }
          const changes: Record<string, StorageChange> = {};
          for (const [key, value] of Object.entries(written)) {
            changes[key] = { newValue: copy(value) };
            items[key] = copy(value);
          }
          for (const listener of changeListeners) listener(changes, 'local');
          return Promise.resolve();
        },
        remove: (keys: string[]) => {
          const changes: Record<string, StorageChange> = {};
          for (const key of keys) {
            changes[key] = { oldValue: items[key] };
            delete items[key];
          }
          for (const listener of changeListeners) listener(changes, 'local');
          return Promise.resolve();
        },
      },
      onChanged: {
        addListener: (listener: ChangeListener) => {
          changeListeners.push(listener);
        },
      },
    },
    runtime: {
      getURL: (path: string) => `chrome-extension://test/${path}`,
      sendMessage: (message: unknown) => {
        sentToBackground.push(message);
        return Promise.resolve({ ok: true });
      },
    },
    tabs: {
      query: () => Promise.resolve(copy(chatTabs.tabs)),
      sendMessage: () =>
        chatTabs.answer === null
          ? Promise.reject(new Error('Could not establish connection. Receiving end does not exist.'))
          : Promise.resolve(copy(chatTabs.answer)),
      reload: () => Promise.resolve(),
      onUpdated: { addListener: () => undefined, removeListener: () => undefined },
    },
    permissions: {
      contains: () => Promise.resolve(permission.granted),
      request: (asked: unknown) => {
        permission.requests.push(copy(asked));
        if (permission.userAccepts) permission.granted = true;
        return Promise.resolve(permission.userAccepts);
      },
      remove: (asked: unknown) => {
        permission.removals.push(copy(asked));
        permission.granted = false;
        return Promise.resolve(true);
      },
      onAdded: {
        addListener: (listener: () => void) => {
          permissionAddedListeners.push(listener);
        },
      },
      onRemoved: { addListener: () => undefined },
    },
  };
  Object.defineProperty(globalThis, 'chrome', { configurable: true, value: chromeFake });

  // Two call shapes, as the real API has them: `request(name, { ifAvailable: true }, cb)` answers at
  // once with a lock or null, and `request(name, cb)` waits in the queue — here until grantLock().
  const lockQueue: ((lock: unknown) => Promise<unknown>)[] = [];
  Object.defineProperty(window.navigator, 'locks', {
    configurable: true,
    value: {
      request: (
        name: string,
        optionsOrCallback: unknown,
        callback?: (lock: unknown) => Promise<unknown>,
      ): Promise<unknown> => {
        if (typeof optionsOrCallback === 'function') {
          lockQueue.push(optionsOrCallback as (lock: unknown) => Promise<unknown>);
          // Settles when the callback returns, and the editor's callback never does.
          return new Promise<unknown>(() => undefined);
        }
        if (callback === undefined) throw new Error('navigator.locks.request got no callback');
        return callback(options.lockAvailable ? { name, mode: 'exclusive' } : null);
      },
    },
  });

  Object.defineProperty(globalThis, 'fetch', {
    configurable: true,
    value: (url: string) =>
      Promise.resolve({
        ok: true,
        status: 200,
        statusText: 'OK',
        text: () => Promise.resolve(`/* ${url} */`),
      }),
  });

  Element.prototype.scrollIntoView = () => undefined;
  window.print = () => {
    state.printCalls += 1;
  };
  URL.createObjectURL = (blob: Blob) => {
    downloads.push({ blob, fileName: 'pending' });
    return 'blob:test';
  };
  URL.revokeObjectURL = () => undefined;
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    const last = downloads[downloads.length - 1];
    if (last !== undefined) last.fileName = this.download;
  });

  return {
    items,
    sentToBackground,
    downloads,
    get printCalls(): number {
      return state.printCalls;
    },
    deliver(clip: Clip): Promise<void> {
      return chromeFake.storage.local.set({ [`${CLIP_KEY_PREFIX}${clip.id}`]: clip });
    },
    grantLock(): void {
      const waiting = lockQueue.shift();
      if (waiting === undefined) throw new Error('no tab is waiting for the editor lock');
      void waiting({ name: 'granted', mode: 'exclusive' });
    },
    setChatTabs(tabs: { id: number; title: string }[], answer: ListMessagesResponse | null): void {
      chatTabs.tabs = tabs;
      chatTabs.answer = answer;
    },
    permission,
    grantFromChromePage(): void {
      permission.granted = true;
      for (const listener of permissionAddedListeners) listener();
    },
    failWriteOf(key: string, message: string): void {
      failingWrites.set(key, message);
    },
  };
}

async function boot(options: { lockAvailable: boolean; stored: Record<string, unknown> }): Promise<void> {
  harness = installPage(options);
  vi.resetModules();
  await import('../src/editor/main');
}

function element<T extends Element>(id: string, kind: new () => T): T {
  const found = document.getElementById(id);
  if (found === null) throw new Error(`no #${id} in the page`);
  if (!(found instanceof kind)) throw new Error(`#${id} is not a ${kind.name}`);
  return found;
}

function blocks(): HTMLElement[] {
  return [...document.querySelectorAll<HTMLElement>('.ed-doc-area .cd-block')];
}

function toolNamed(block: HTMLElement, label: string): HTMLButtonElement {
  const button = [...block.querySelectorAll<HTMLButtonElement>('button.ed-tool')].find(
    (candidate) => candidate.textContent === label,
  );
  if (button === undefined) throw new Error(`the block has no "${label}" tool`);
  return button;
}

function toastTexts(): string[] {
  return [...document.querySelectorAll('#ed-toasts .ed-toast-text')].map((node) => String(node.textContent));
}

function clickToastAction(label: string): void {
  const button = [...document.querySelectorAll<HTMLButtonElement>('#ed-toasts .ed-toast-action')].find(
    (candidate) => candidate.textContent === label,
  );
  if (button === undefined) throw new Error(`no "${label}" toast action`);
  button.click();
}

function assistantClip(parts: { id: string; markdown: string; capturedAt: string }): Clip {
  return {
    id: parts.id,
    markdown: parts.markdown,
    sequence: 0,
    origin: {
      kind: 'chatgpt',
      conversationUrl: 'https://chatgpt.com/c/abc',
      conversationTitle: 'Reserve prices',
      messageId: `msg-${parts.id}`,
      role: 'assistant',
      capturedAt: parts.capturedAt,
    },
  };
}

/** What storage holds when the only document is called `title` and has no blocks. */
function storedDocument(title: string): Record<string, unknown> {
  const workspace: Workspace = {
    format: WORKSPACE_FORMAT,
    version: WORKSPACE_VERSION,
    docs: [
      {
        id: 'doc-1',
        title,
        blocks: [],
        createdAt: '2026-03-01T09:00:00.000Z',
        updatedAt: '2026-03-01T09:00:00.000Z',
      },
    ],
    activeDocId: 'doc-1',
  };
  return { [WORKSPACE_KEY]: workspace };
}

function docNames(): (string | null)[] {
  return [...document.querySelectorAll('.ed-doc-name')].map((node) => node.textContent);
}

function appIsVisible(): boolean {
  return !element('ed-app', HTMLDivElement).hidden;
}

beforeEach(() => {
  vi.useRealTimers();
  // The theme is the one thing the page keeps in its own localStorage; every test starts with none.
  window.localStorage.clear();
});

afterEach(() => {
  leavePage();
  vi.restoreAllMocks();
});

describe('first run', () => {
  it('shows one empty document without a title and stores it', async () => {
    await boot({ lockAvailable: true, stored: {} });
    await vi.waitFor(() => expect(appIsVisible()).toBe(true));

    expect(element('ed-doc-title', HTMLInputElement).value).toBe('');
    expect(docNames()).toEqual(['Untitled document']);
    expect(blocks()).toHaveLength(0);
    expect(document.querySelector('.ed-doc-hint')).not.toBeNull();
    const stored = parseWorkspace(harness.items[WORKSPACE_KEY]);
    expect(stored.docs).toHaveLength(1);
    expect(stored.docs[0]?.title).toBe('');
  });

  it('keeps the title out of the document: the blocks are all there is in it', async () => {
    await boot({
      lockAvailable: true,
      stored: {
        ...storedDocument('Field notes'),
        [`${CLIP_KEY_PREFIX}clip-1`]: assistantClip({ id: 'clip-1', markdown: 'one', capturedAt: '2026-03-01T10:00:00.000Z' }),
      },
    });
    await vi.waitFor(() => expect(blocks()).toHaveLength(1));
    const children = (): string[] => [...document.querySelectorAll('.ed-doc-area .cd-doc > *')].map((child) => child.className);

    expect(children()).toEqual(blocks().map((block) => block.className));
    const title = element('ed-doc-title', HTMLInputElement);
    title.value = 'Renamed';
    title.dispatchEvent(new Event('input', { bubbles: true }));
    expect(docNames()).toEqual(['Renamed']);
    expect(children()).toEqual(blocks().map((block) => block.className));
    expect(document.querySelector('.ed-doc-area')?.textContent).not.toContain('Renamed');
  });
});

describe('the clip inbox', () => {
  it('turns clips waiting in storage into rendered blocks and clears their keys', async () => {
    const clip = assistantClip({
      id: 'clip-1',
      markdown: 'Reserve price: $p_{\\text{reserv}} = m - \\kappa I$',
      capturedAt: '2026-03-01T10:00:00.000Z',
    });
    await boot({ lockAvailable: true, stored: { [`${CLIP_KEY_PREFIX}clip-1`]: clip } });
    await vi.waitFor(() => expect(blocks()).toHaveLength(1));

    const block = blocks()[0];
    expect(block?.querySelector('.cd-content')?.textContent).toContain('Reserve price');
    expect(block?.querySelector('.ed-origin-role')?.textContent).toBe('assistant');
    expect(block?.querySelector('.ed-origin-link')?.textContent).toBe('Reserve prices');
    expect(Object.keys(harness.items)).toEqual([WORKSPACE_KEY]);
    expect(toastTexts()).toEqual(['Added 1 clip from ChatGPT']);
  });

  it('takes a clip that arrives while the editor is open', async () => {
    await boot({ lockAvailable: true, stored: {} });
    await vi.waitFor(() => expect(appIsVisible()).toBe(true));

    await harness.deliver(
      assistantClip({ id: 'clip-2', markdown: 'later answer', capturedAt: '2026-03-01T11:00:00.000Z' }),
    );
    await vi.waitFor(() => expect(blocks()).toHaveLength(1));

    expect(blocks()[0]?.textContent).toContain('later answer');
    expect(parseWorkspace(harness.items[WORKSPACE_KEY]).docs[0]?.blocks).toHaveLength(1);
  });

  it('reports a clip it cannot read and removes its key', async () => {
    await boot({
      lockAvailable: true,
      stored: { [`${CLIP_KEY_PREFIX}bad`]: { id: 'bad', markdown: 'x' } },
    });
    await vi.waitFor(() => expect(toastTexts()).toHaveLength(1));

    expect(toastTexts()[0]).toContain('could not be read');
    expect(Object.keys(harness.items)).toEqual([WORKSPACE_KEY]);
    expect(blocks()).toHaveLength(0);
  });
});

describe('editing a block', () => {
  it('opens source and preview on double-click, saves what is typed, and closes on Ctrl+Enter', async () => {
    await boot({
      lockAvailable: true,
      stored: {
        [`${CLIP_KEY_PREFIX}clip-3`]: assistantClip({
          id: 'clip-3',
          markdown: 'first draft',
          capturedAt: '2026-03-01T10:00:00.000Z',
        }),
      },
    });
    await vi.waitFor(() => expect(blocks()).toHaveLength(1));

    blocks()[0]?.querySelector('.cd-content')?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    const area = document.querySelector<HTMLTextAreaElement>('.ed-source');
    expect(area).not.toBeNull();
    if (area === null) return;
    expect(area.value).toBe('first draft');
    expect(document.querySelector('.ed-preview')?.textContent).toContain('first draft');

    area.value = '## Heading\n\nsecond draft';
    area.dispatchEvent(new Event('input', { bubbles: true }));
    expect(document.querySelector('.ed-preview h2')?.textContent).toBe('Heading');

    area.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true }));
    expect(document.querySelector('.ed-source')).toBeNull();
    expect(blocks()[0]?.querySelector('.cd-content h2')?.textContent).toBe('Heading');

    await vi.waitFor(() => {
      expect(parseWorkspace(harness.items[WORKSPACE_KEY]).docs[0]?.blocks[0]?.markdown).toBe(
        '## Heading\n\nsecond draft',
      );
    });
  });

  it('adds a text block in edit mode and deletes a block with an undo', async () => {
    await boot({ lockAvailable: true, stored: {} });
    await vi.waitFor(() => expect(appIsVisible()).toBe(true));

    element('ed-add-text', HTMLButtonElement).click();
    expect(blocks()).toHaveLength(1);
    const area = document.querySelector<HTMLTextAreaElement>('.ed-source');
    expect(area).not.toBeNull();
    if (area === null) return;
    area.value = 'written here';
    area.dispatchEvent(new Event('input', { bubbles: true }));
    area.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(blocks()[0]?.querySelector('.ed-origin')?.textContent).toBe('Your text');

    const block = blocks()[0];
    expect(block).not.toBeUndefined();
    if (block === undefined) return;
    toolNamed(block, 'Delete').click();
    expect(blocks()).toHaveLength(0);
    expect(toastTexts()).toContain('Block deleted');

    clickToastAction('Undo');
    expect(blocks()).toHaveLength(1);
    expect(blocks()[0]?.textContent).toContain('written here');
  });
});

describe('collapsing a block', () => {
  async function bootWithTwoClips(): Promise<void> {
    await boot({
      lockAvailable: true,
      stored: {
        [`${CLIP_KEY_PREFIX}clip-a`]: assistantClip({
          id: 'clip-a',
          markdown: 'long answer',
          capturedAt: '2026-03-01T10:00:00.000Z',
        }),
        [`${CLIP_KEY_PREFIX}clip-b`]: assistantClip({
          id: 'clip-b',
          markdown: 'short answer',
          capturedAt: '2026-03-01T10:00:01.000Z',
        }),
      },
    });
    await vi.waitFor(() => expect(blocks()).toHaveLength(2));
  }

  function blockHolding(text: string): HTMLElement {
    const found = blocks().find((block) => contentText(block) === text);
    if (found === undefined) throw new Error(`no block shows "${text}"`);
    return found;
  }

  function contentText(block: HTMLElement): string {
    return String(block.querySelector('.cd-content')?.textContent).trim();
  }

  function collapseState(block: HTMLElement): { collapsed: boolean; tool: string; title: string; expanded: string | null } {
    const tool = block.querySelector<HTMLButtonElement>('button.ed-tool');
    if (tool === null) throw new Error('the block has no tools');
    return {
      collapsed: block.classList.contains('ed-collapsed'),
      tool: String(tool.textContent),
      title: tool.title,
      expanded: tool.getAttribute('aria-expanded'),
    };
  }

  const OPEN = { collapsed: false, tool: '▾', title: 'Collapse this block', expanded: 'true' };
  const SHUT = { collapsed: true, tool: '▸', title: 'Expand this block', expanded: 'false' };

  it('collapses and expands one block from the first of its tools, keeping the focus on it', async () => {
    await bootWithTwoClips();
    const long = blockHolding('long answer');
    expect(collapseState(long)).toEqual(OPEN);

    const tool = toolNamed(long, '▾');
    tool.focus();
    tool.click();
    expect(collapseState(long)).toEqual(SHUT);
    expect(collapseState(blockHolding('short answer'))).toEqual(OPEN);
    // Changed in place: a keyboard user's focus is still on the tool they pressed.
    expect(document.activeElement).toBe(tool);
    expect(tool.isConnected).toBe(true);

    toolNamed(long, '▸').click();
    expect(collapseState(long)).toEqual(OPEN);
  });

  it('keeps a block collapsed through a move, an edit, and a delete undone, and saves none of it', async () => {
    await bootWithTwoClips();
    toolNamed(blockHolding('long answer'), '▾').click();
    const stored = JSON.stringify(harness.items[WORKSPACE_KEY]);

    // A move redraws every block.
    toolNamed(blockHolding('short answer'), '↑').click();
    expect(blocks().map(contentText)).toEqual([
      'short answer',
      'long answer',
    ]);
    expect(collapseState(blockHolding('long answer'))).toEqual(SHUT);

    // The source editor shows the block whole; finishing puts it back the way it was.
    blockHolding('long answer').querySelector('.cd-content')?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    const editing = document.querySelector('.cd-block.ed-editing');
    expect(editing?.classList.contains('ed-collapsed')).toBe(false);
    document.querySelector('.ed-source')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(collapseState(blockHolding('long answer'))).toEqual(SHUT);

    toolNamed(blockHolding('long answer'), 'Delete').click();
    clickToastAction('Undo');
    expect(collapseState(blockHolding('long answer'))).toEqual(SHUT);

    // Collapsing is how this tab shows the document: the stored workspace never mentions it.
    await vi.waitFor(() => {
      expect(parseWorkspace(harness.items[WORKSPACE_KEY]).docs[0]?.blocks.map((block) => block.markdown)).toEqual([
        'short answer',
        'long answer',
      ]);
    });
    expect(JSON.stringify(harness.items[WORKSPACE_KEY])).not.toContain('collapse');
    expect(stored).not.toContain('collapse');
  });
});

describe('groups of blocks', () => {
  async function bootWithClips(texts: string[]): Promise<void> {
    const stored: Record<string, unknown> = {};
    texts.forEach((text, at) => {
      stored[`${CLIP_KEY_PREFIX}clip-${String(at)}`] = assistantClip({
        id: `clip-${String(at)}`,
        markdown: text,
        capturedAt: `2026-03-01T10:00:0${String(at)}.000Z`,
      });
    });
    await boot({ lockAvailable: true, stored });
    await vi.waitFor(() => expect(blocks()).toHaveLength(texts.length));
  }

  function textOf(block: Element): string {
    return String(block.querySelector('.cd-content')?.textContent).trim();
  }

  function blockHolding(text: string): HTMLElement {
    const found = blocks().find((block) => textOf(block) === text);
    if (found === undefined) throw new Error(`no block shows "${text}"`);
    return found;
  }

  type Drawn = string | { head: string; blocks: string[] };

  /** The document as the page draws it: a loose block as its text, a group as its header and texts. */
  function drawn(): Drawn[] {
    const article = document.querySelector('.ed-doc-area .cd-doc');
    if (article === null) throw new Error('no document is drawn');
    return [...article.children].flatMap((child): Drawn[] => {
      if (child.classList.contains('ed-group')) {
        return [
          {
            head: String(child.querySelector('.ed-group-label')?.textContent),
            blocks: [...child.querySelectorAll(':scope > .cd-block')].map(textOf),
          },
        ];
      }
      return child.classList.contains('cd-block') ? [textOf(child)] : [];
    });
  }

  function groupTool(title: string): HTMLButtonElement {
    const button = document.querySelector<HTMLButtonElement>(`.ed-group-tools button[title="${title}"]`);
    if (button === null) throw new Error(`no group tool "${title}"`);
    return button;
  }

  it('frames a block and the one below as a group, which grows from its last block', async () => {
    await bootWithClips(['one', 'two', 'three', 'four']);

    toolNamed(blockHolding('two'), 'Group').click();
    expect(drawn()).toEqual(['one', { head: 'Group · 2 blocks', blocks: ['two', 'three'] }, 'four']);
    // Inside the group a block moves only within it, and the first block is already grouped with the next.
    expect(toolNamed(blockHolding('two'), '↑').disabled).toBe(true);
    expect(toolNamed(blockHolding('two'), 'Group').disabled).toBe(true);
    expect(toolNamed(blockHolding('three'), '↓').disabled).toBe(true);

    toolNamed(blockHolding('three'), 'Group').click();
    expect(drawn()).toEqual(['one', { head: 'Group · 3 blocks', blocks: ['two', 'three', 'four'] }]);
    expect(toolNamed(blockHolding('four'), 'Group').disabled).toBe(true);

    await vi.waitFor(() => {
      const stored = parseWorkspace(harness.items[WORKSPACE_KEY]).docs[0]?.blocks.map((block) => block.groupId !== null);
      expect(stored).toEqual([false, true, true, true]);
    });
  });

  it('moves a group whole, moves a loose block past it, and ungroups in place', async () => {
    await bootWithClips(['one', 'two', 'three', 'four']);
    toolNamed(blockHolding('two'), 'Group').click();

    groupTool('Move this group up').click();
    expect(drawn()).toEqual([{ head: 'Group · 2 blocks', blocks: ['two', 'three'] }, 'one', 'four']);
    expect(groupTool('Move this group up').disabled).toBe(true);

    toolNamed(blockHolding('one'), '↑').click();
    expect(drawn()).toEqual(['one', { head: 'Group · 2 blocks', blocks: ['two', 'three'] }, 'four']);

    groupTool('Take these blocks out of the group').click();
    expect(drawn()).toEqual(['one', 'two', 'three', 'four']);
  });

  it('collapses a group to its first lines and opens it to edit a block out of sight', async () => {
    await bootWithClips(['one', 'two', 'three']);
    toolNamed(blockHolding('one'), 'Group').click();
    const section = (): Element | null => document.querySelector('.ed-group');

    groupTool('Collapse this group').click();
    expect(section()?.classList.contains('ed-group-collapsed')).toBe(true);
    expect(groupTool('Expand this group').getAttribute('aria-expanded')).toBe('false');

    // "+" below the first block adds a block inside the group: it is opened, or the editor would be hidden.
    toolNamed(blockHolding('one'), '+').click();
    expect(document.querySelector('.ed-source')).not.toBeNull();
    expect(section()?.classList.contains('ed-group-collapsed')).toBe(false);
    expect(groupTool('Collapse this group').getAttribute('aria-expanded')).toBe('true');
  });
});

describe('splitting a block', () => {
  const RESPONSE = 'Intro.\n\n## One\n\nFirst.\n\n- a\n- b\n\n## Two\n\nSecond.';

  async function bootWithClip(markdown: string): Promise<void> {
    await boot({
      lockAvailable: true,
      stored: {
        [`${CLIP_KEY_PREFIX}clip-a`]: assistantClip({ id: 'clip-a', markdown, capturedAt: '2026-03-01T10:00:00.000Z' }),
      },
    });
    await vi.waitFor(() => expect(blocks()).toHaveLength(1));
  }

  function blockAt(at: number): HTMLElement {
    const block = blocks()[at];
    if (block === undefined) throw new Error(`no block at ${String(at)}`);
    return block;
  }

  function texts(): string[] {
    return blocks().map((block) => String(block.querySelector('.cd-content')?.textContent).replace(/\s+/g, ' ').trim());
  }

  function groupLabels(): string[] {
    return [...document.querySelectorAll('.ed-group-label')].map((label) => String(label.textContent));
  }

  it('splits a response beside Group into its sections, then a section into its parts, and a list into its items', async () => {
    await bootWithClip(RESPONSE);
    const tools = [...blockAt(0).querySelectorAll('.ed-tool')].map((tool) => tool.textContent);
    expect(tools.indexOf('Split')).toBe(tools.indexOf('Group') + 1);

    toolNamed(blockAt(0), 'Split').click();
    expect(texts()).toEqual(['Intro.', 'One First. a b', 'Two Second.']);
    expect(toastTexts()).toContain('Split into 3 blocks');
    expect(blocks().map((block) => String(block.querySelector('.ed-origin')?.textContent))).toEqual(
      Array.from({ length: 3 }, () => 'assistant · Reserve prices'),
    );

    toolNamed(blockAt(1), 'Split').click();
    expect(texts()).toEqual(['Intro.', 'One First.', 'a b', 'Two Second.']);
    toolNamed(blockAt(2), 'Split').click();
    expect(texts()).toEqual(['Intro.', 'One First.', 'a', 'b', 'Two Second.']);
    expect(groupLabels()).toEqual([]);
    await vi.waitFor(() => {
      expect(parseWorkspace(harness.items[WORKSPACE_KEY]).docs[0]?.blocks.map((block) => block.markdown)).toEqual([
        'Intro.',
        '## One\n\nFirst.',
        '- a',
        '- b',
        '## Two\n\nSecond.',
      ]);
    });
  });

  it('lets the pieces be grouped right after the split, and says why Group is off where it is', async () => {
    await bootWithClip(RESPONSE);
    const NOTHING_BELOW = 'There is no block below to group with';
    const group = (at: number): HTMLButtonElement => toolNamed(blockAt(at), 'Group');
    expect([group(0).disabled, group(0).title]).toEqual([true, NOTHING_BELOW]);

    toolNamed(blockAt(0), 'Split').click();
    expect(blocks().map((_, at) => group(at).disabled)).toEqual([false, false, true]);
    group(0).click();
    expect(groupLabels()).toEqual(['Group · 2 blocks']);
    expect([group(0).disabled, group(0).title]).toEqual([
      true,
      'Already in a group with the next block: press Ungroup first to group them another way',
    ]);
    group(1).click();
    expect(groupLabels()).toEqual(['Group · 3 blocks']);

    document.querySelector<HTMLButtonElement>('.ed-group-tools button[title="Take these blocks out of the group"]')?.click();
    toolNamed(blockAt(1), 'Beside').click();
    expect([group(0).disabled, group(0).title]).toEqual([true, 'Group this row from its last block']);
    // At the end of the document no block of the row can be grouped, so none points to another.
    toolNamed(blockAt(1), '↓').click();
    expect(texts()).toEqual(['Two Second.', 'Intro.', 'One First. a b']);
    expect([1, 2].map((at) => [group(at).disabled, group(at).title])).toEqual([
      [true, NOTHING_BELOW],
      [true, NOTHING_BELOW],
    ]);
    toolNamed(blockAt(1), '↑').click();
    group(1).click();
    expect(groupLabels()).toEqual(['Group · 3 blocks']);
  });

  it('undoes a split from its toast, which is gone once something else was changed', async () => {
    await bootWithClip(RESPONSE);
    toolNamed(blockAt(0), 'Split').click();
    clickToastAction('Undo');
    expect(texts()).toEqual(['Intro. One First. a b Two Second.']);
    expect(groupLabels()).toEqual([]);

    toolNamed(blockAt(0), 'Split').click();
    toolNamed(blockAt(2), '↑').click();
    expect(texts()).toEqual(['Intro.', 'Two Second.', 'One First. a b']);
    // The toast offered to undo the split; the latest change is now the move.
    expect(document.querySelectorAll('#ed-toasts .ed-toast-action')).toHaveLength(0);
  });

  it('shows every piece of a collapsed block open', async () => {
    await bootWithClip(RESPONSE);
    toolNamed(blockAt(0), '▾').click();
    toolNamed(blockAt(0), 'Split').click();
    expect(blocks().map((block) => block.classList.contains('ed-collapsed'))).toEqual([false, false, false]);
  });

  it('is off, saying why, for a block of one part and for a block in a row, and follows an edit', async () => {
    await bootWithClip('One paragraph.');
    expect(toolNamed(blockAt(0), 'Split').disabled).toBe(true);
    expect(toolNamed(blockAt(0), 'Split').title).toContain('only one part');

    toolNamed(blockAt(0), 'Edit').click();
    const area = document.querySelector<HTMLTextAreaElement>('.ed-source');
    if (area === null) throw new Error('the block did not open for editing');
    area.value = 'One paragraph.\n\nAnd another.';
    area.dispatchEvent(new Event('input', { bubbles: true }));
    toolNamed(blockAt(0), 'Done').click();
    expect(toolNamed(blockAt(0), 'Split').disabled).toBe(false);

    toolNamed(blockAt(0), '+').click();
    toolNamed(blockAt(1), 'Done').click();
    toolNamed(blockAt(1), 'Beside').click();
    expect(toolNamed(blockAt(0), 'Split').disabled).toBe(true);
    expect(toolNamed(blockAt(0), 'Split').title).toContain('line of its own');
    toolNamed(blockAt(1), 'Below').click();
    expect(toolNamed(blockAt(0), 'Split').disabled).toBe(false);
  });
});

describe('undo and redo', () => {
  const SHORTCUTS_KEY = 'shortcuts';

  async function bootWithClips(markdowns: string[], stored: Record<string, unknown>): Promise<void> {
    const clips = Object.fromEntries(
      markdowns.map((markdown, at) => [
        `${CLIP_KEY_PREFIX}clip-${String(at)}`,
        assistantClip({ id: `clip-${String(at)}`, markdown, capturedAt: `2026-03-01T10:00:0${String(at)}.000Z` }),
      ]),
    );
    await boot({ lockAvailable: true, stored: { ...stored, ...clips } });
    await vi.waitFor(() => expect(blocks()).toHaveLength(markdowns.length));
    await vi.waitFor(() => expect(element('ed-image-permission', HTMLButtonElement).textContent).not.toBe(''));
  }

  function texts(): string[] {
    return blocks().map((block) => String(block.querySelector('.cd-content')?.textContent).replace(/\s+/g, ' ').trim());
  }

  function blockAt(at: number): HTMLElement {
    const block = blocks()[at];
    if (block === undefined) throw new Error(`no block at ${String(at)}`);
    return block;
  }

  function undoButton(): HTMLButtonElement {
    return element('ed-undo', HTMLButtonElement);
  }

  function redoButton(): HTMLButtonElement {
    return element('ed-redo', HTMLButtonElement);
  }

  function source(): HTMLTextAreaElement {
    const area = document.querySelector<HTMLTextAreaElement>('.ed-source');
    if (area === null) throw new Error('no block is being edited');
    return area;
  }

  type Press = { key: string; code: string; ctrlKey: boolean; shiftKey: boolean; altKey: boolean; modifierAltGraph: boolean };
  const PLAIN: Press = { key: '', code: '', ctrlKey: false, shiftKey: false, altKey: false, modifierAltGraph: false };
  const CTRL_Z: Press = { ...PLAIN, key: 'z', code: 'KeyZ', ctrlKey: true };
  const CTRL_Y: Press = { ...PLAIN, key: 'y', code: 'KeyY', ctrlKey: true };
  const CTRL_SHIFT_Z: Press = { ...PLAIN, key: 'Z', code: 'KeyZ', ctrlKey: true, shiftKey: true };

  /** Presses keys on an element; true when the page took them and the browser does nothing more with them. */
  function press(target: Element, keys: Press): boolean {
    return !target.dispatchEvent(new KeyboardEvent('keydown', { ...keys, bubbles: true, cancelable: true }));
  }

  /** Types at the end of the source, one `input` event per character, as the browser reports typing. */
  function type(text: string): void {
    const area = source();
    for (const character of text) {
      area.value += character;
      const inputType = character === '\n' ? 'insertLineBreak' : 'insertText';
      area.dispatchEvent(new InputEvent('input', { bubbles: true, inputType }));
    }
  }

  it('steps back through every change and forward again, with the keys and with the buttons', async () => {
    await bootWithClips(['one', 'two', 'three'], {});
    toolNamed(blockAt(0), '↓').click();
    toolNamed(blockAt(2), 'Delete').click();
    toolNamed(blockAt(0), 'Group').click();
    const title = element('ed-doc-title', HTMLInputElement);
    title.value = 'Renamed';
    title.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText' }));
    expect(undoButton().title).toBe('Undo renaming the document (Ctrl+Z)');
    expect(redoButton().title).toBe('Nothing to redo (Ctrl+Y)');
    expect(redoButton().disabled).toBe(true);

    expect(press(document.body, CTRL_Z)).toBe(true);
    expect(title.value).toBe('');
    expect(docNames()).toEqual(['Untitled document']);
    expect(document.querySelectorAll('.ed-group')).toHaveLength(1);
    undoButton().click();
    expect(document.querySelectorAll('.ed-group')).toHaveLength(0);
    press(document.body, CTRL_Z);
    expect(texts()).toEqual(['two', 'one', 'three']);
    expect(blockAt(2).classList.contains('ed-flash')).toBe(true);
    press(document.body, CTRL_Z);
    expect(texts()).toEqual(['one', 'two', 'three']);
    expect(undoButton().title).toBe('Undo adding 3 responses (Ctrl+Z)');
    expect(redoButton().title).toBe('Redo moving a block (Ctrl+Y)');

    press(document.body, CTRL_Y);
    press(document.body, CTRL_SHIFT_Z);
    redoButton().click();
    expect(texts()).toEqual(['two', 'one']);
    expect(document.querySelectorAll('.ed-group')).toHaveLength(1);
    press(document.body, CTRL_Y);
    expect(title.value).toBe('Renamed');
    expect(redoButton().disabled).toBe(true);
    await vi.waitFor(() => {
      const stored = parseWorkspace(harness.items[WORKSPACE_KEY]).docs[0];
      expect([stored?.title, stored?.blocks.map((block) => block.markdown)]).toEqual(['Renamed', ['two', 'one']]);
    });
  });

  it('undoes typing in the open source a line at a time, with the caret where the text changed', async () => {
    await bootWithClips(['start end'], {});
    toolNamed(blockAt(0), 'Edit').click();
    const area = source();
    type(' one');
    type('\ntwo');
    expect(area.value).toBe('start end one\ntwo');
    expect(undoButton().title).toBe('Undo typing (Ctrl+Z)');

    expect(press(area, CTRL_Z)).toBe(true);
    expect(source()).toBe(area);
    expect(area.value).toBe('start end one');
    expect(document.querySelector('.ed-preview')?.textContent).toContain('start end one');
    expect(document.activeElement).toBe(area);

    // Text put in the middle: after undo and redo the caret is where the text changed, not at the end.
    press(area, CTRL_Z);
    area.value = 'start middle end';
    area.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertFromPaste' }));
    expect(undoButton().title).toBe('Undo pasting (Ctrl+Z)');
    press(area, CTRL_Z);
    expect([area.value, area.selectionStart]).toEqual(['start end', 'start '.length]);
    press(area, CTRL_Y);
    expect([area.value, area.selectionStart]).toEqual(['start middle end', 'start middle '.length]);

    // With the source closed, the same step is undone in the drawn block.
    press(area, { ...PLAIN, key: 'Escape', code: 'Escape' });
    press(document.body, CTRL_Z);
    expect(texts()).toEqual(['start end']);
    expect(blockAt(0).classList.contains('ed-flash')).toBe(true);
  });

  it('keeps the open source in step when undo changes more than its text, and closes it with its block', async () => {
    await bootWithClips(['Intro.\n\nMore.'], {});
    toolNamed(blockAt(0), 'Split').click();
    toolNamed(blockAt(0), 'Edit').click();
    expect(source().value).toBe('Intro.');

    press(source(), CTRL_Z);
    // The block is whole again, and so is its source: typing on must not write the piece over it.
    expect(source().value).toBe('Intro.\n\nMore.');
    type('!');
    press(source(), { ...PLAIN, key: 'Escape', code: 'Escape' });
    expect(texts()).toEqual(['Intro. More.!']);

    element('ed-add-text', HTMLButtonElement).click();
    expect(source().value).toBe('');
    press(source(), CTRL_Z);
    expect(document.querySelector('.ed-source')).toBeNull();
    expect(texts()).toEqual(['Intro. More.!']);
  });

  it('leaves the rest of the document as it is drawn when only one block reads differently', async () => {
    await bootWithClips(['one', 'two'], {});
    toolNamed(blockAt(0), 'Edit').click();
    type('!');
    press(source(), { ...PLAIN, key: 'Escape', code: 'Escape' });
    const other = blockAt(1);
    press(document.body, CTRL_Z);
    expect(texts()).toEqual(['one', 'two']);
    expect(blockAt(1)).toBe(other);
  });

  it('goes to the document a step was done in, and brings a deleted document back', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    await bootWithClips(['one'], storedDocument('Clips'));
    toolNamed(blockAt(0), 'Delete').click();
    element('ed-new-doc', HTMLButtonElement).click();
    expect(document.querySelectorAll('.ed-doc-row')).toHaveLength(2);
    const title = element('ed-doc-title', HTMLInputElement);

    press(document.body, CTRL_Z);
    expect(document.querySelectorAll('.ed-doc-row')).toHaveLength(1);
    expect(title.value).toBe('Clips');
    press(document.body, CTRL_Y);
    expect(title.value).toBe('');

    document.querySelectorAll<HTMLButtonElement>('.ed-doc-delete')[0]?.click();
    expect(document.querySelectorAll('.ed-doc-row')).toHaveLength(1);
    press(document.body, CTRL_Z);
    expect(title.value).toBe('Clips');
    press(document.body, CTRL_Z);
    press(document.body, CTRL_Z);
    expect(texts()).toEqual(['one']);
  });

  it("takes over the browser's own undo of a field, and keeps the focus when the buttons are pressed", async () => {
    await bootWithClips(['one'], {});
    toolNamed(blockAt(0), 'Edit').click();
    type(' more');
    const area = source();
    const fromMenu = new InputEvent('beforeinput', { bubbles: true, cancelable: true, inputType: 'historyUndo' });
    expect(area.dispatchEvent(fromMenu)).toBe(false);
    expect(area.value).toBe('one');
    expect(area.dispatchEvent(new InputEvent('beforeinput', { bubbles: true, cancelable: true, inputType: 'historyRedo' }))).toBe(false);
    expect(area.value).toBe('one more');

    const pressed = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    expect(undoButton().dispatchEvent(pressed)).toBe(false);
  });

  it('finds the keys on a keyboard without Latin letters, and leaves AltGr and unfinished characters alone', async () => {
    await bootWithClips(['one', 'two'], {});
    toolNamed(blockAt(0), 'Delete').click();
    // A Persian layout: the key that is Z on a Latin one types ظ.
    expect(press(document.body, { ...CTRL_Z, key: 'ظ' })).toBe(true);
    expect(texts()).toEqual(['one', 'two']);
    expect(press(document.body, { ...PLAIN, key: 'z', code: 'KeyZ' })).toBe(false);
    const composing = new KeyboardEvent('keydown', { ...CTRL_Y, bubbles: true, cancelable: true, isComposing: true });
    expect(document.body.dispatchEvent(composing)).toBe(true);
    expect(texts()).toEqual(['one', 'two']);
  });

  it('puts the caret of the title field where an undo or a redo changed the title', async () => {
    await bootWithClips([], storedDocument('Clips'));
    const title = element('ed-doc-title', HTMLInputElement);
    title.focus();
    title.value = 'My Clips';
    title.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText' }));
    press(title, CTRL_Z);
    expect([title.value, title.selectionStart]).toEqual(['Clips', 0]);
    press(title, CTRL_Y);
    expect([title.value, title.selectionStart, title.selectionEnd]).toEqual(['My Clips', 3, 3]);
  });

  it('leaves a sign typed with AltGr, which Windows reports as Ctrl+Alt, to the text', async () => {
    const undo = [{ ctrl: true, alt: true, shift: false, key: 'Q' }, null];
    await boot({ lockAvailable: true, stored: { [SHORTCUTS_KEY]: { ...FIRST_RUN_SHORTCUTS, undo } } });
    await vi.waitFor(() => expect(appIsVisible()).toBe(true));
    const ctrlAltQ: Press = { ...PLAIN, key: 'q', code: 'KeyQ', ctrlKey: true, altKey: true };
    expect(press(document.body, { ...ctrlAltQ, modifierAltGraph: true })).toBe(false);
    expect(press(document.body, ctrlAltQ)).toBe(true);
  });

  describe('the keys in Settings', () => {
    function keyButtons(): HTMLButtonElement[] {
      return [...document.querySelectorAll<HTMLButtonElement>('#ed-shortcut-rows .ed-key')];
    }

    function keyButton(at: number): HTMLButtonElement {
      const button = keyButtons()[at];
      if (button === undefined) throw new Error(`no key button at ${String(at)}`);
      return button;
    }

    function labels(): (string | null)[] {
      return keyButtons().map((button) => button.textContent);
    }

    function note(): string {
      return String(element('ed-shortcut-note', HTMLSpanElement).textContent);
    }

    const ORIGINAL = ['Ctrl+Z', '—', 'Ctrl+Y', 'Ctrl+Shift+Z', 'Ctrl+Enter', '—'];
    const ALT_U: Press = { ...PLAIN, key: 'u', code: 'KeyU', altKey: true };

    it('changes the keys of a command at once, names them on the buttons, and keeps them after a reload', async () => {
      await bootWithClips(['one'], {});
      element('ed-settings', HTMLButtonElement).click();
      expect(labels()).toEqual(ORIGINAL);
      expect([...document.querySelectorAll('.ed-shortcut-name')].map((name) => name.textContent)).toEqual([
        'Undo',
        'Redo',
        'Finish editing',
      ]);

      keyButton(0).click();
      expect(keyButton(0).textContent).toBe('Press keys…');
      expect(press(keyButton(0), { ...PLAIN, key: 'Alt', code: 'AltLeft', altKey: true })).toBe(true);
      press(keyButton(0), ALT_U);
      expect(labels()).toEqual(['Alt+U', ...ORIGINAL.slice(1)]);
      expect(undoButton().title).toBe('Undo adding a response (Alt+U)');

      toolNamed(blockAt(0), 'Delete').click();
      expect(press(document.body, CTRL_Z)).toBe(false);
      expect(blocks()).toHaveLength(0);
      expect(press(document.body, ALT_U)).toBe(true);
      expect(texts()).toEqual(['one']);

      await vi.waitFor(() => expect(harness.items[SHORTCUTS_KEY]).toBeDefined());
      const stored = copy(harness.items);
      leavePage();
      await boot({ lockAvailable: true, stored });
      await vi.waitFor(() => expect(appIsVisible()).toBe(true));
      expect(labels()).toEqual(['Alt+U', ...ORIGINAL.slice(1)]);

      element('ed-shortcut-reset', HTMLButtonElement).click();
      expect(labels()).toEqual(ORIGINAL);
    });

    it('refuses plain keys and keys in use, saying why, while waiting; Backspace empties a box and Escape keeps it', async () => {
      await bootWithClips(['one'], {});
      element('ed-settings', HTMLButtonElement).click();
      keyButton(1).click();
      press(keyButton(1), { ...PLAIN, key: 'u', code: 'KeyU' });
      expect(note()).toContain('Hold Ctrl or Alt');
      // Ctrl+Y is redo everywhere else; here it is an answer, which is refused.
      press(keyButton(1), CTRL_Y);
      expect(note()).toContain('Ctrl+Y is already used for “Redo”');
      expect(keyButton(1).textContent).toBe('Press keys…');
      press(keyButton(1), { ...PLAIN, key: 'F2', code: 'F2' });
      expect(labels()).toEqual(['Ctrl+Z', 'F2', ...ORIGINAL.slice(2)]);

      keyButton(2).click();
      press(keyButton(2), { ...PLAIN, key: 'Escape', code: 'Escape' });
      expect(labels()).toEqual(['Ctrl+Z', 'F2', ...ORIGINAL.slice(2)]);
      expect(element('ed-settings-panel', HTMLDivElement).hidden).toBe(false);

      keyButton(2).click();
      press(keyButton(2), { ...PLAIN, key: 'Backspace', code: 'Backspace' });
      expect(labels()).toEqual(['Ctrl+Z', 'F2', '—', ...ORIGINAL.slice(3)]);
      expect(redoButton().title).toBe('Nothing to redo (Ctrl+Shift+Z)');

      keyButton(4).click();
      keyButton(4).blur();
      expect(labels()).toEqual(['Ctrl+Z', 'F2', '—', ...ORIGINAL.slice(3)]);
      await vi.waitFor(() => {
        expect(harness.items[SHORTCUTS_KEY]).toEqual({
          undo: [{ ctrl: true, alt: false, shift: false, key: 'Z' }, { ctrl: false, alt: false, shift: false, key: 'F2' }],
          redo: [null, { ctrl: true, alt: false, shift: true, key: 'Z' }],
          finishEditing: [{ ctrl: true, alt: false, shift: false, key: 'Enter' }, null],
        });
      });
    });

    it('does not run a command with the keys it was just given while they are still held', async () => {
      await bootWithClips(['one', 'two'], {});
      toolNamed(blockAt(0), 'Delete').click();
      toolNamed(blockAt(0), 'Delete').click();
      keyButton(0).click();
      press(keyButton(0), ALT_U);
      const repeated = (): KeyboardEvent => new KeyboardEvent('keydown', { ...ALT_U, bubbles: true, cancelable: true, repeat: true });
      keyButton(0).dispatchEvent(repeated());
      keyButton(0).dispatchEvent(repeated());
      expect(texts()).toEqual([]);

      // Let go and pressed again, they do what they are for, as often as they repeat.
      keyButton(0).dispatchEvent(new KeyboardEvent('keyup', { ...ALT_U, bubbles: true }));
      press(keyButton(0), ALT_U);
      expect(texts()).toEqual(['two']);
      keyButton(0).dispatchEvent(repeated());
      expect(texts()).toEqual(['one', 'two']);
    });

    it('finishes editing with the chosen keys, which the Done tool names', async () => {
      await bootWithClips(['one'], {});
      toolNamed(blockAt(0), 'Edit').click();
      expect(toolNamed(blockAt(0), 'Done').title).toBe('Finish editing (Ctrl+Enter or Esc)');
      keyButton(4).click();
      press(keyButton(4), { ...PLAIN, key: 's', code: 'KeyS', ctrlKey: true });
      expect(toolNamed(blockAt(0), 'Done').title).toBe('Finish editing (Ctrl+S or Esc)');

      expect(press(source(), { ...PLAIN, key: 'Enter', code: 'Enter', ctrlKey: true })).toBe(false);
      expect(press(source(), { ...PLAIN, key: 's', code: 'KeyS', ctrlKey: true })).toBe(true);
      expect(document.querySelector('.ed-source')).toBeNull();
      // With no block open there is nothing to finish, and the keys are the browser's.
      expect(press(document.body, { ...PLAIN, key: 's', code: 'KeyS', ctrlKey: true })).toBe(false);
    });

    it('puts the keys back and says so when they cannot be saved', async () => {
      await bootWithClips(['one'], {});
      harness.failWriteOf(SHORTCUTS_KEY, 'QUOTA_BYTES quota exceeded');
      keyButton(0).click();
      press(keyButton(0), ALT_U);
      await vi.waitFor(() => expect(labels()).toEqual(ORIGINAL));
      expect(toastTexts()).toContain('The shortcut could not be saved: QUOTA_BYTES quota exceeded');
    });

    it('reports stored shortcuts it cannot read and runs on the original ones', async () => {
      await bootWithClips(['one'], { [SHORTCUTS_KEY]: { undo: [null, null] } });
      expect(toastTexts().join()).toContain('keyboard shortcuts could not be read (shortcuts: missing key "redo")');
      expect(labels()).toEqual(ORIGINAL);
      expect(press(document.body, CTRL_Z)).toBe(true);
      expect(blocks()).toHaveLength(0);
    });
  });
});

describe('blocks side by side', () => {
  async function bootWithClips(texts: string[]): Promise<void> {
    const stored: Record<string, unknown> = {};
    texts.forEach((text, at) => {
      stored[`${CLIP_KEY_PREFIX}clip-${String(at)}`] = assistantClip({
        id: `clip-${String(at)}`,
        markdown: text,
        capturedAt: `2026-03-01T10:00:0${String(at)}.000Z`,
      });
    });
    await boot({ lockAvailable: true, stored });
    await vi.waitFor(() => expect(blocks()).toHaveLength(texts.length));
  }

  function textOf(block: Element): string {
    return String(block.querySelector('.cd-content')?.textContent).trim();
  }

  function blockHolding(text: string): HTMLElement {
    const found = blocks().find((block) => textOf(block) === text);
    if (found === undefined) throw new Error(`no block shows "${text}"`);
    return found;
  }

  /**
   * What the page draws: a block as its text, a row of blocks as `a+b`, a row that holds a group as the
   * list of its columns, a group as its header and children.
   */
  function drawn(): unknown[] {
    const article = document.querySelector('.ed-doc-area .cd-doc');
    if (article === null) throw new Error('no document is drawn');
    const describe = (child: Element): unknown => {
      if (child.classList.contains('cd-row')) {
        const columns = [...child.children].map(describe);
        return columns.every((column) => typeof column === 'string') ? columns.join('+') : columns;
      }
      if (child.classList.contains('ed-group')) {
        return {
          head: String(child.querySelector('.ed-group-label')?.textContent),
          children: [...child.children].filter((part) => !part.classList.contains('ed-group-head')).map(describe),
        };
      }
      return textOf(child);
    };
    return [...article.children].map(describe);
  }

  function storedBeside(): boolean[] {
    return (parseWorkspace(harness.items[WORKSPACE_KEY]).docs[0]?.blocks ?? []).map((block) => block.beside);
  }

  /** The header of the group that holds the block showing `text`, where the group's own tools are. */
  function groupHeadHolding(text: string): HTMLElement {
    const head = blockHolding(text).closest('.ed-group')?.querySelector<HTMLElement>(':scope > .ed-group-head');
    if (head === null || head === undefined) throw new Error(`no group holds "${text}"`);
    return head;
  }

  it('puts a block beside the one before it, moves it along the row, and back below', async () => {
    await bootWithClips(['one', 'two', 'three']);
    expect(toolNamed(blockHolding('one'), 'Beside').disabled).toBe(true);

    toolNamed(blockHolding('two'), 'Beside').click();
    expect(drawn()).toEqual(['one+two', 'three']);
    expect(toolNamed(blockHolding('two'), '←').disabled).toBe(false);
    expect(toolNamed(blockHolding('two'), '→').disabled).toBe(true);
    expect(() => toolNamed(blockHolding('three'), '←')).toThrow('the block has no "←" tool');
    await vi.waitFor(() => expect(storedBeside()).toEqual([false, true, false]));

    toolNamed(blockHolding('one'), '→').click();
    expect(drawn()).toEqual(['two+one', 'three']);
    await vi.waitFor(() => expect(storedBeside()).toEqual([false, true, false]));

    toolNamed(blockHolding('one'), 'Below').click();
    expect(drawn()).toEqual(['two', 'one', 'three']);
  });

  const BESIDE_FIRST_OF_GROUP = 'The first block of a group starts its first row: use Beside on the group to put the whole group beside';

  it('puts a whole group beside the group before it from its header, moves it along the row, and back below', async () => {
    await bootWithClips(['one', 'two', 'three', 'four', 'five']);
    toolNamed(blockHolding('one'), 'Group').click();
    toolNamed(blockHolding('three'), 'Group').click();
    const pair = (first: string, second: string): unknown => ({ head: 'Group · 2 blocks', children: [first, second] });
    expect(drawn()).toEqual([pair('one', 'two'), pair('three', 'four'), 'five']);
    expect(toolNamed(groupHeadHolding('one'), 'Beside').disabled).toBe(true);
    const firstOfGroup = toolNamed(blockHolding('three'), 'Beside');
    expect(firstOfGroup.disabled).toBe(true);
    expect(firstOfGroup.title).toBe(BESIDE_FIRST_OF_GROUP);
    expect(() => toolNamed(groupHeadHolding('three'), '←')).toThrow('the block has no "←" tool');

    toolNamed(groupHeadHolding('three'), 'Beside').click();
    expect(drawn()).toEqual([[pair('one', 'two'), pair('three', 'four')], 'five']);
    // The blocks keep their own tools inside the group: its first block still cannot leave its first
    // row, the other sits on a line of its own in the group until put beside it.
    const firstStill = toolNamed(blockHolding('three'), 'Beside');
    expect([firstStill.disabled, firstStill.title]).toEqual([true, BESIDE_FIRST_OF_GROUP]);
    expect(() => toolNamed(blockHolding('four'), '←')).toThrow('the block has no "←" tool');
    const inner = toolNamed(blockHolding('four'), 'Beside');
    expect([inner.disabled, inner.title]).toEqual([false, 'Put this block beside the one before it']);
    inner.click();
    expect(drawn()).toEqual([[pair('one', 'two'), { head: 'Group · 2 blocks', children: ['three+four'] }], 'five']);
    expect(toolNamed(blockHolding('four'), '←').disabled).toBe(false);
    toolNamed(blockHolding('four'), 'Below').click();
    expect(toolNamed(groupHeadHolding('three'), '↑').title).toBe('Move this row up');
    expect(toolNamed(groupHeadHolding('three'), '→').disabled).toBe(true);
    const group = toolNamed(blockHolding('two'), 'Group');
    expect(group.disabled).toBe(true);
    expect(group.title).toBe(
      'A group stands beside something in this row, and a group cannot go inside a group: put them on lines of their own first',
    );
    await vi.waitFor(() => expect(storedBeside()).toEqual([false, false, true, false, false]));

    toolNamed(groupHeadHolding('three'), '←').click();
    expect(drawn()).toEqual([[pair('three', 'four'), pair('one', 'two')], 'five']);
    await vi.waitFor(() => expect(storedBeside()).toEqual([false, false, true, false, false]));

    toolNamed(groupHeadHolding('one'), 'Below').click();
    expect(drawn()).toEqual([pair('three', 'four'), pair('one', 'two'), 'five']);
  });

  it('puts a block in no group beside the whole group before it', async () => {
    await bootWithClips(['one', 'two', 'three']);
    toolNamed(blockHolding('one'), 'Group').click();
    toolNamed(blockHolding('three'), 'Beside').click();
    expect(drawn()).toEqual([[{ head: 'Group · 2 blocks', children: ['one', 'two'] }, 'three']]);
    expect(toolNamed(blockHolding('three'), '←').disabled).toBe(false);
    expect(toolNamed(blockHolding('three'), 'Split').disabled).toBe(true);
  });

  it('greys out Group above a row that holds a group beside something, and says why', async () => {
    await bootWithClips(['zero', 'one', 'two', 'three']);
    toolNamed(blockHolding('one'), 'Group').click();
    const beside = toolNamed(blockHolding('three'), 'Beside');
    expect(beside.title).toBe('Put this block beside the block or group before it');
    beside.click();
    expect(drawn()).toEqual(['zero', [{ head: 'Group · 2 blocks', children: ['one', 'two'] }, 'three']]);
    const group = toolNamed(blockHolding('zero'), 'Group');
    expect([group.disabled, group.title]).toEqual([
      true,
      'A group stands beside something in the row below, and a group cannot go inside a group',
    ]);
  });

  it('moves a row up and down whole, and groups it from its last block', async () => {
    await bootWithClips(['one', 'two', 'three']);
    toolNamed(blockHolding('three'), 'Beside').click();

    const up = toolNamed(blockHolding('three'), '↑');
    expect(up.title).toBe('Move this row up');
    up.click();
    expect(drawn()).toEqual(['two+three', 'one']);

    expect(toolNamed(blockHolding('two'), 'Group').disabled).toBe(true);
    toolNamed(blockHolding('three'), 'Group').click();
    expect(drawn()).toEqual([{ head: 'Group · 3 blocks', children: ['two+three', 'one'] }]);
  });
});

describe('the picture handle', () => {
  const PNG = 'data:image/png;base64,iVBORw0KGgo=';

  async function bootWithBlock(markdown: string): Promise<void> {
    await boot({
      lockAvailable: true,
      stored: {
        [`${CLIP_KEY_PREFIX}clip-r`]: assistantClip({ id: 'clip-r', markdown, capturedAt: '2026-03-01T10:00:00.000Z' }),
      },
    });
    await vi.waitFor(() => expect(blocks()).toHaveLength(1));
  }

  function handle(): HTMLButtonElement {
    const found = document.querySelector<HTMLButtonElement>('.ed-doc-area .ed-picture-handle');
    if (found === null) throw new Error('the page has no picture handle');
    return found;
  }

  function picture(): HTMLElement {
    const found = blocks()[0]?.querySelector<HTMLElement>(':scope > .cd-content [data-cd-picture="0"]');
    if (found === null || found === undefined) throw new Error('the block shows no picture');
    return found;
  }

  function hover(target: Element): void {
    target.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
  }

  function storedMarkdown(): string | undefined {
    return parseWorkspace(harness.items[WORKSPACE_KEY]).docs[0]?.blocks[0]?.markdown;
  }

  /** jsdom lays nothing out: give the picture `width` px of a column `column` px wide. */
  function layOut(target: HTMLElement, sizes: { width: number; column: number }): void {
    const column = target.parentElement;
    if (column === null) throw new Error('the picture has no parent');
    column.style.padding = '0px';
    Object.defineProperty(column, 'clientWidth', { configurable: true, value: sizes.column });
    target.getBoundingClientRect = () => new DOMRect(0, 0, sizes.width, sizes.width / 2);
  }

  it('shows over a picture of a rendered block, and not over the rest or over the preview of a block being edited', async () => {
    await bootWithBlock(`Text ![a](${PNG}) end.`);
    expect(handle().hidden).toBe(true);

    hover(picture());
    expect(handle().hidden).toBe(false);
    hover(picture().parentElement as HTMLElement);
    expect(handle().hidden).toBe(true);

    blocks()[0]?.querySelector('.cd-content')?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    const preview = document.querySelector('.ed-preview [data-cd-picture="0"]');
    if (preview === null) throw new Error('the preview shows no picture');
    hover(preview);
    expect(handle().hidden).toBe(true);
  });

  it('drags to a width in whole percent of the column, and Escape puts the old width back', async () => {
    await bootWithBlock(`Text ![a](${PNG}) end.`);
    layOut(picture(), { width: 200, column: 400 });
    hover(picture());

    handle().dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 1, clientX: 100 }));
    handle().dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: 1, clientX: 160 }));
    expect(picture().style.width).toBe('65%');
    expect(handle().textContent).toBe('65%');
    handle().dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 1, clientX: 160 }));

    await vi.waitFor(() => expect(storedMarkdown()).toBe(`Text ![a](${PNG}){width=65%} end.`));
    expect(picture().getAttribute('style')).toBe('width:65%');

    layOut(picture(), { width: 260, column: 400 });
    hover(picture());
    handle().dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 1, clientX: 100 }));
    handle().dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: 1, clientX: 0 }));
    expect(picture().style.width).toBe('40%');
    handle().dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Escape' }));
    expect(picture().style.width).toBe('65%');
    handle().dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 1, clientX: 0 }));
    expect(storedMarkdown()).toBe(`Text ![a](${PNG}){width=65%} end.`);
  });

  it('focuses the handle when it is grabbed and keeps it while focused, wherever the pointer goes', async () => {
    await bootWithBlock(`Text ![a](${PNG}) end.`);
    layOut(picture(), { width: 200, column: 400 });
    hover(picture());

    handle().dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 1, clientX: 100 }));
    expect(document.activeElement).toBe(handle());
    handle().dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 1, clientX: 100 }));
    hover(picture().parentElement as HTMLElement);
    expect(handle().hidden).toBe(false);

    handle().blur();
    expect(handle().hidden).toBe(true);
  });

  it('steps the width with the arrow keys and gives the natural size back on a double-click', async () => {
    await bootWithBlock(`![a](${PNG}){width=50%}`);
    layOut(picture(), { width: 200, column: 400 });
    hover(picture());

    handle().dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'ArrowRight' }));
    await vi.waitFor(() => expect(storedMarkdown()).toBe(`![a](${PNG}){width=55%}`));

    hover(picture());
    handle().dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    await vi.waitFor(() => expect(storedMarkdown()).toBe(`![a](${PNG})`));
    expect(picture().hasAttribute('style')).toBe(false);
  });

  it('says how to size a picture it cannot rewrite, and leaves it as it was', async () => {
    const drawing = '- <svg viewBox="0 0 4 4"><circle r="2"/></svg>';
    await bootWithBlock(drawing);
    layOut(picture(), { width: 100, column: 400 });
    hover(picture());

    handle().dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 1, clientX: 0 }));
    handle().dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: 1, clientX: 100 }));
    expect(picture().style.width).toBe('50%');
    handle().dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 1, clientX: 100 }));

    expect(toastTexts()).toContain(
      'The size of an SVG drawing here can only be changed in its source: write it like ```svg {width=50%}',
    );
    expect(picture().style.width).toBe('');
    expect(storedMarkdown()).toBe(drawing);
  });
});

describe('pictures pasted, dropped or picked', () => {
  /** The bytes of a PNG signature: enough to be a file of type image/png. */
  const PNG_BYTES = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const PNG_DATA_URL = 'data:image/png;base64,iVBORw0KGgo=';

  function png(name: string): File {
    return new File([PNG_BYTES], name, { type: 'image/png' });
  }

  /** A paste as the browser delivers it, with only the part of the clipboard the editor reads. */
  function pasteEvent(files: File[]): Event {
    const event = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', { value: { files, types: files.length > 0 ? ['Files'] : ['text/plain'] } });
    return event;
  }

  async function bootWithOneBlock(markdown: string): Promise<HTMLTextAreaElement> {
    await boot({
      lockAvailable: true,
      stored: {
        [`${CLIP_KEY_PREFIX}clip-p`]: assistantClip({ id: 'clip-p', markdown, capturedAt: '2026-03-01T10:00:00.000Z' }),
      },
    });
    await vi.waitFor(() => expect(blocks()).toHaveLength(1));
    blocks()[0]?.querySelector('.cd-content')?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    const area = document.querySelector<HTMLTextAreaElement>('.ed-source');
    if (area === null) throw new Error('the block editor did not open');
    return area;
  }

  function storedMarkdowns(): string[] {
    return (parseWorkspace(harness.items[WORKSPACE_KEY]).docs[0]?.blocks ?? []).map((block) => block.markdown);
  }

  it('puts a picture pasted into the source in as a paragraph at the caret, and saves it', async () => {
    const area = await bootWithOneBlock('before after');
    area.setSelectionRange(6, 7);

    const paste = pasteEvent([png('screen shot.png')]);
    area.dispatchEvent(paste);
    expect(paste.defaultPrevented).toBe(true);

    const expected = `before\n\n![screen shot](${PNG_DATA_URL})\n\nafter`;
    await vi.waitFor(() => expect(area.value).toBe(expected));
    expect(document.querySelector('.ed-preview img')?.getAttribute('src')).toBe(PNG_DATA_URL);
    await vi.waitFor(() => expect(storedMarkdowns()).toEqual([expected]));
  });

  it('leaves a paste that carries no picture to the browser', async () => {
    const area = await bootWithOneBlock('text');
    const paste = pasteEvent([]);
    area.dispatchEvent(paste);
    expect(paste.defaultPrevented).toBe(false);
  });

  it('adds the picture to the end of the block when the editor is closed before it is read', async () => {
    const area = await bootWithOneBlock('words');
    area.dispatchEvent(pasteEvent([png('late.png')]));
    area.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(document.querySelector('.ed-source')).toBeNull();

    await vi.waitFor(() => expect(storedMarkdowns()).toEqual([`words\n\n![late](${PNG_DATA_URL})`]));
  });

  it('makes a picture pasted on the page, outside any field, a new block at the end', async () => {
    await bootWithOneBlock('first');
    document.querySelector<HTMLTextAreaElement>('.ed-source')?.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
    );

    document.body.dispatchEvent(pasteEvent([png('image.png')]));

    await vi.waitFor(() => expect(storedMarkdowns()).toEqual(['first', `![image](${PNG_DATA_URL})`]));
    expect(blocks()[1]?.querySelector('img')?.getAttribute('src')).toBe(PNG_DATA_URL);
    expect(toastTexts()).toContain('Added the pasted picture as a new block');
  });

  it('refuses a picture a block cannot show, or one that is too big, and says why', async () => {
    const area = await bootWithOneBlock('kept');

    area.dispatchEvent(pasteEvent([new File([PNG_BYTES], 'scan.tiff', { type: 'image/tiff' })]));
    await vi.waitFor(() =>
      expect(toastTexts()).toContain(
        '“scan.tiff” is image/tiff, which a block cannot show. Use PNG, JPEG, GIF, WebP, AVIF, BMP, ICO or SVG.',
      ),
    );

    const huge = new File([new Uint8Array(8 * 1024 * 1024 + 1)], 'huge.png', { type: 'image/png' });
    area.dispatchEvent(pasteEvent([huge]));
    await vi.waitFor(() =>
      expect(toastTexts()).toContain('“huge.png” is 8.0 MiB, more than the 8.0 MiB one picture may take.'),
    );
    expect(area.value).toBe('kept');
  });
});

describe('the theme control', () => {
  /** The key src/editor/main.ts states for the choice; a stored theme has to survive under it. */
  const THEME_KEY = 'chatgpt-clip-editor/theme';

  function themeInForce(): { attribute: string | null; control: string } {
    return {
      attribute: document.documentElement.getAttribute('data-theme'),
      control: element('ed-theme', HTMLSelectElement).value,
    };
  }

  it('starts on System, switches to Night, and is still Night after the page is rebooted', async () => {
    await boot({ lockAvailable: true, stored: {} });
    await vi.waitFor(() => expect(appIsVisible()).toBe(true));

    const control = element('ed-theme', HTMLSelectElement);
    expect([...control.options].map((option) => option.value)).toEqual(['system', 'light', 'dark']);
    expect(themeInForce()).toEqual({ attribute: 'system', control: 'system' });
    expect(window.localStorage.getItem(THEME_KEY)).toBeNull();

    control.value = 'dark';
    control.dispatchEvent(new Event('change', { bubbles: true }));
    expect(themeInForce()).toEqual({ attribute: 'dark', control: 'dark' });
    expect(window.localStorage.getItem(THEME_KEY)).toBe('dark');

    // The page again, as a reload or a new editor tab starts it: the shipped file says "system",
    // and the stored choice has to be back on the root element by the time the app is visible.
    const kept = { ...harness.items };
    await boot({ lockAvailable: true, stored: kept });
    await vi.waitFor(() => expect(appIsVisible()).toBe(true));

    expect(themeInForce()).toEqual({ attribute: 'dark', control: 'dark' });
    expect(toastTexts()).toEqual([]);
  });

  it('reports a stored theme it cannot read and goes back to System', async () => {
    window.localStorage.setItem(THEME_KEY, 'neon');
    await boot({ lockAvailable: true, stored: {} });
    await vi.waitFor(() => expect(appIsVisible()).toBe(true));

    expect(toastTexts()).toEqual([
      '"neon" is not one of the three themes (System, Light, Night), so the theme is System again.',
    ]);
    expect(themeInForce()).toEqual({ attribute: 'system', control: 'system' });
    expect(window.localStorage.getItem(THEME_KEY)).toBe('system');
  });
});

describe('the sidebar', () => {
  const SIDEBAR_KEY = 'sidebarCollapsed';

  function toggleButton(): HTMLButtonElement {
    return element('ed-sidebar-toggle', HTMLButtonElement);
  }

  function isCollapsed(): boolean {
    return element('ed-sidebar', HTMLElement).classList.contains('ed-sidebar-collapsed');
  }

  async function bootShown(stored: Record<string, unknown>): Promise<void> {
    await boot({ lockAvailable: true, stored });
    await vi.waitFor(() => expect(appIsVisible()).toBe(true));
  }

  it('collapses and expands with one button, and is as it was left after a reload', async () => {
    await bootShown({});
    expect(isCollapsed()).toBe(false);
    expect(toggleButton().title).toBe('Collapse the sidebar');
    expect(SIDEBAR_KEY in harness.items).toBe(false);

    toggleButton().click();
    expect(isCollapsed()).toBe(true);
    expect(toggleButton().title).toBe('Expand the sidebar');
    expect(toggleButton().getAttribute('aria-expanded')).toBe('false');
    await vi.waitFor(() => expect(harness.items[SIDEBAR_KEY]).toBe(true));

    const stored = copy(harness.items);
    leavePage();
    await bootShown(stored);
    expect(isCollapsed()).toBe(true);
    toggleButton().click();
    expect(isCollapsed()).toBe(false);
    await vi.waitFor(() => expect(harness.items[SIDEBAR_KEY]).toBe(false));
  });

  it('says so when its state cannot be read or saved, and works on', async () => {
    await bootShown({ [SIDEBAR_KEY]: 'yes' });
    expect(isCollapsed()).toBe(false);
    expect(toastTexts()).toEqual([
      'Whether the sidebar was collapsed could not be read (expected true or false, got "yes"), so it is expanded.',
    ]);

    harness.failWriteOf(SIDEBAR_KEY, 'QUOTA_BYTES quota exceeded');
    toggleButton().click();
    await vi.waitFor(() =>
      expect(toastTexts()).toContain('The sidebar’s state could not be saved: QUOTA_BYTES quota exceeded'),
    );
    expect(isCollapsed()).toBe(true);
  });
});

describe('the Settings panel', () => {
  const ALLOW = 'Allow images from other sites';
  const STOP = 'Stop allowing images from other sites';

  function openSettings(): void {
    element('ed-settings', HTMLButtonElement).click();
    expect(element('ed-settings-panel', HTMLDivElement).hidden).toBe(false);
  }

  function partCheckboxes(): HTMLInputElement {
    return element('ed-setting-part-checkboxes', HTMLInputElement);
  }

  function chatTools(): HTMLInputElement {
    return element('ed-setting-chat-tools', HTMLInputElement);
  }

  function imageButton(): HTMLButtonElement {
    return element('ed-image-permission', HTMLButtonElement);
  }

  function imageStatus(): string {
    return String(element('ed-image-permission-status', HTMLSpanElement).textContent);
  }

  function toggle(box: HTMLInputElement): void {
    box.click();
  }

  async function bootReady(stored: Record<string, unknown>): Promise<void> {
    await boot({ lockAvailable: true, stored });
    await vi.waitFor(() => expect(appIsVisible()).toBe(true));
    await vi.waitFor(() => expect(imageButton().textContent).not.toBe(''));
  }

  it('shows a fresh install with part checkboxes on and images not allowed, and writes nothing', async () => {
    await bootReady({});
    openSettings();

    expect(chatTools().checked).toBe(true);
    expect(partCheckboxes().checked).toBe(true);
    expect(imageButton().textContent).toBe(ALLOW);
    expect(imageStatus()).toContain('Not allowed');
    expect(SETTINGS_KEY in harness.items).toBe(false);
    expect(toastTexts()).toEqual([]);
  });

  it('turns either chat-tab switch off and on by writing the whole settings value', async () => {
    await bootReady({});
    openSettings();

    toggle(partCheckboxes());
    await vi.waitFor(() => expect(harness.items[SETTINGS_KEY]).toEqual({ chatTools: true, partCheckboxes: false }));
    toggle(chatTools());
    await vi.waitFor(() => expect(harness.items[SETTINGS_KEY]).toEqual({ chatTools: false, partCheckboxes: false }));
    toggle(partCheckboxes());
    await vi.waitFor(() => expect(harness.items[SETTINGS_KEY]).toEqual({ chatTools: false, partCheckboxes: true }));
  });

  it('shows the stored choice', async () => {
    await bootReady({ [SETTINGS_KEY]: { chatTools: false, partCheckboxes: false } });

    expect(chatTools().checked).toBe(false);
    expect(partCheckboxes().checked).toBe(false);
  });

  it('shows settings saved before the tools could be hidden with the tools on, and keeps that when saving', async () => {
    await bootReady({ [SETTINGS_KEY]: { partCheckboxes: false } });
    expect(chatTools().checked).toBe(true);

    openSettings();
    toggle(partCheckboxes());
    await vi.waitFor(() => expect(harness.items[SETTINGS_KEY]).toEqual({ chatTools: true, partCheckboxes: true }));
  });

  it('reports stored settings it cannot read, shows them off, and leaves them until a choice is made', async () => {
    await bootReady({ [SETTINGS_KEY]: { partCheckboxes: 'yes' } });

    expect(partCheckboxes().checked).toBe(false);
    expect(toastTexts()).toEqual([
      'The saved settings could not be read (settings.partCheckboxes: expected true or false), so part checkboxes are off. Choosing in Settings saves new ones.',
    ]);
    expect(harness.items[SETTINGS_KEY]).toEqual({ partCheckboxes: 'yes' });

    expect(chatTools().checked).toBe(true);
    openSettings();
    toggle(partCheckboxes());
    await vi.waitFor(() => expect(harness.items[SETTINGS_KEY]).toEqual({ chatTools: true, partCheckboxes: true }));
  });

  it('puts the checkbox back and says so when the setting cannot be saved', async () => {
    await bootReady({});
    openSettings();
    harness.failWriteOf(SETTINGS_KEY, 'QUOTA_BYTES quota exceeded');

    toggle(partCheckboxes());

    await vi.waitFor(() => expect(partCheckboxes().checked).toBe(true));
    expect(toastTexts()).toEqual(['The setting could not be saved: QUOTA_BYTES quota exceeded']);
    expect(SETTINGS_KEY in harness.items).toBe(false);
  });

  function originCaptions(): HTMLInputElement {
    return element('ed-setting-origin-captions', HTMLInputElement);
  }

  function captionsHidden(): boolean {
    return element('ed-doc-area', HTMLDivElement).classList.contains('ed-hide-origins');
  }

  const DISPLAY_KEY = 'displaySettings';

  it('shows where each block came from on a fresh install, and writes nothing', async () => {
    await bootReady({});
    openSettings();

    expect(originCaptions().checked).toBe(true);
    expect(captionsHidden()).toBe(false);
    expect(DISPLAY_KEY in harness.items).toBe(false);
    expect(toastTexts()).toEqual([]);
  });

  it('hides and shows the captions at once, storing the whole display value', async () => {
    await bootReady({});
    openSettings();

    toggle(originCaptions());
    expect(captionsHidden()).toBe(true);
    await vi.waitFor(() => expect(harness.items[DISPLAY_KEY]).toEqual({ originCaptions: false, documentWidth: 'normal' }));
    // The part checkboxes keep their own value: one switch never writes the other's key.
    expect(SETTINGS_KEY in harness.items).toBe(false);

    toggle(originCaptions());
    expect(captionsHidden()).toBe(false);
    await vi.waitFor(() => expect(harness.items[DISPLAY_KEY]).toEqual({ originCaptions: true, documentWidth: 'normal' }));
  });

  it('has stored display settings in force before the editor is first shown', async () => {
    harness = installPage({ lockAvailable: true, stored: { [DISPLAY_KEY]: { originCaptions: false, documentWidth: 'full' } } });
    // Whatever the document area looks like at the moment the editor appears is what the user sees.
    // Read inside the very assignment that shows it: an observer would only report after queued work
    // had already run, and a setting applied a moment late would pass unseen.
    const atFirstShow: [boolean, string | undefined][] = [];
    const app = element('ed-app', HTMLDivElement);
    const hiddenProperty = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'hidden');
    if (hiddenProperty === undefined) throw new Error('HTMLElement has no hidden property');
    const getHidden = hiddenProperty.get;
    const setHidden = hiddenProperty.set;
    if (getHidden === undefined || setHidden === undefined) throw new Error('HTMLElement has no hidden accessor');
    Object.defineProperty(app, 'hidden', {
      configurable: true,
      get(this: HTMLElement): unknown {
        return getHidden.call(this);
      },
      set(this: HTMLElement, value: boolean) {
        if (!value && atFirstShow.length === 0) atFirstShow.push([captionsHidden(), shownWidth()]);
        setHidden.call(this, value);
      },
    });
    vi.resetModules();
    await import('../src/editor/main');
    await vi.waitFor(() => expect(appIsVisible()).toBe(true));

    expect(atFirstShow).toEqual([[true, 'full']]);
    expect(originCaptions().checked).toBe(false);
    expect(widthControl().value).toBe('full');
  });

  it('reports stored display settings it cannot read and keeps the captions shown', async () => {
    await bootReady({ [DISPLAY_KEY]: { originCaptions: 'no' } });

    expect(captionsHidden()).toBe(false);
    expect(originCaptions().checked).toBe(true);
    expect(toastTexts()).toEqual([
      'The saved display settings could not be read (displaySettings.originCaptions: expected true or false), so blocks show where they came from, at the normal width. Choosing in Settings saves new ones.',
    ]);
    expect(harness.items[DISPLAY_KEY]).toEqual({ originCaptions: 'no' });
  });

  it('puts the captions back and says so when hiding them cannot be saved', async () => {
    await bootReady({});
    openSettings();
    harness.failWriteOf(DISPLAY_KEY, 'QUOTA_BYTES quota exceeded');

    toggle(originCaptions());

    await vi.waitFor(() => expect(originCaptions().checked).toBe(true));
    expect(captionsHidden()).toBe(false);
    expect(toastTexts()).toEqual(['The setting could not be saved: QUOTA_BYTES quota exceeded']);
  });

  function widthControl(): HTMLSelectElement {
    return element('ed-setting-doc-width', HTMLSelectElement);
  }

  function shownWidth(): string | undefined {
    return element('ed-doc-area', HTMLDivElement).dataset.docWidth;
  }

  function chooseWidth(width: string): void {
    widthControl().value = width;
    widthControl().dispatchEvent(new Event('change', { bubbles: true }));
  }

  it('offers every document width in order and starts at the normal one on a fresh install', async () => {
    await bootReady({});
    openSettings();

    expect([...widthControl().options].map((option) => [option.value, option.textContent])).toEqual([
      ['narrow', 'Narrow'],
      ['normal', 'Normal'],
      ['wide', 'Wide'],
      ['extra-wide', 'Extra wide'],
      ['full', 'Full window'],
    ]);
    expect(widthControl().value).toBe('normal');
    expect(shownWidth()).toBe('normal');
    expect(DISPLAY_KEY in harness.items).toBe(false);
  });

  it('widens the document at once and stores the width together with the captions switch', async () => {
    await bootReady({});
    openSettings();

    chooseWidth('wide');
    expect(shownWidth()).toBe('wide');
    await vi.waitFor(() => expect(harness.items[DISPLAY_KEY]).toEqual({ originCaptions: true, documentWidth: 'wide' }));

    toggle(originCaptions());
    await vi.waitFor(() => expect(harness.items[DISPLAY_KEY]).toEqual({ originCaptions: false, documentWidth: 'wide' }));
    expect(shownWidth()).toBe('wide');
  });

  it('reads display settings saved before the width could be chosen at the normal width', async () => {
    await bootReady({ [DISPLAY_KEY]: { originCaptions: false } });
    openSettings();

    expect(captionsHidden()).toBe(true);
    expect(shownWidth()).toBe('normal');
    expect(toastTexts()).toEqual([]);

    chooseWidth('narrow');
    await vi.waitFor(() => expect(harness.items[DISPLAY_KEY]).toEqual({ originCaptions: false, documentWidth: 'narrow' }));
  });

  it('reports a stored width it does not know and shows the normal one', async () => {
    await bootReady({ [DISPLAY_KEY]: { originCaptions: false, documentWidth: 'huge' } });

    expect(shownWidth()).toBe('normal');
    expect(captionsHidden()).toBe(false);
    expect(toastTexts()).toEqual([
      'The saved display settings could not be read (displaySettings.documentWidth: expected one of narrow, normal, wide, extra-wide, full, got "huge"), so blocks show where they came from, at the normal width. Choosing in Settings saves new ones.',
    ]);
  });

  it('puts the width back and says so when it cannot be saved', async () => {
    await bootReady({});
    openSettings();
    harness.failWriteOf(DISPLAY_KEY, 'QUOTA_BYTES quota exceeded');

    chooseWidth('full');
    expect(shownWidth()).toBe('full');

    await vi.waitFor(() => expect(shownWidth()).toBe('normal'));
    expect(widthControl().value).toBe('normal');
    expect(toastTexts()).toEqual(['The setting could not be saved: QUOTA_BYTES quota exceeded']);
  });

  it('asks Chrome for images from other sites inside the click, then offers to stop', async () => {
    await bootReady({});
    openSettings();

    imageButton().click();
    // Synchronously, inside the click: Chrome refuses a permission request made after an await.
    expect(harness.permission.requests).toEqual([{ origins: ['https://*/*'] }]);
    await vi.waitFor(() => expect(imageButton().textContent).toBe(STOP));
    expect(imageStatus()).toContain('Allowed');

    imageButton().click();
    expect(harness.permission.removals).toEqual([{ origins: ['https://*/*'] }]);
    await vi.waitFor(() => expect(imageButton().textContent).toBe(ALLOW));
    expect(harness.permission.granted).toBe(false);
  });

  it('stays not allowed when the prompt is declined', async () => {
    await bootReady({});
    harness.permission.userAccepts = false;
    openSettings();

    imageButton().click();

    await vi.waitFor(() => expect(harness.permission.requests).toHaveLength(1));
    await Promise.resolve();
    expect(imageButton().textContent).toBe(ALLOW);
    expect(imageStatus()).toContain('Not allowed');
  });

  it("follows a grant made on Chrome's extensions page", async () => {
    await bootReady({});

    harness.grantFromChromePage();

    await vi.waitFor(() => expect(imageButton().textContent).toBe(STOP));
  });

  it('closes on Escape and when the Export menu is opened', async () => {
    await bootReady({});
    const panel = element('ed-settings-panel', HTMLDivElement);
    const exportMenu = element('ed-export-menu', HTMLDivElement);

    openSettings();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(panel.hidden).toBe(true);

    openSettings();
    element('ed-export', HTMLButtonElement).click();
    expect(exportMenu.hidden).toBe(false);
    expect(panel.hidden).toBe(true);

    // A click inside the open panel keeps it open: ticking a setting must not close it.
    openSettings();
    expect(exportMenu.hidden).toBe(true);
    toggle(partCheckboxes());
    expect(panel.hidden).toBe(false);
  });
});

describe('the open tabs drawer', () => {
  it('lists the messages of a chat tab and appends its responses', async () => {
    await boot({ lockAvailable: true, stored: {} });
    await vi.waitFor(() => expect(appIsVisible()).toBe(true));
    harness.setChatTabs([{ id: 7, title: 'Reserve prices — ChatGPT' }], {
      ok: true,
      conversationUrl: 'https://chatgpt.com/c/abc',
      conversationTitle: 'Reserve prices',
      messages: [
        { messageId: 'm1', role: 'user', markdown: '## What is the reserve price?' },
        { messageId: 'm2', role: 'assistant', markdown: 'It is **m - kappa I**.' },
        { messageId: 'm3', role: 'assistant', markdown: 'And here is a second answer.' },
      ],
      skipped: 0,
    });

    element('ed-open-tabs', HTMLButtonElement).click();
    await vi.waitFor(() => expect(document.querySelectorAll('#ed-drawer-body .ed-msg')).toHaveLength(3));

    expect([...document.querySelectorAll('.ed-msg-role')].map((node) => node.textContent)).toEqual([
      'user',
      'assistant',
      'assistant',
    ]);
    expect(document.querySelector('.ed-msg-preview')?.textContent).toBe('What is the reserve price?');

    const addAll = [...document.querySelectorAll<HTMLButtonElement>('#ed-drawer-body button')].find(
      (button) => button.textContent === 'Add all responses',
    );
    expect(addAll).not.toBeUndefined();
    addAll?.click();

    expect(blocks()).toHaveLength(2);
    expect(blocks()[0]?.textContent).toContain('m - kappa I');
    await vi.waitFor(() => {
      const stored = parseWorkspace(harness.items[WORKSPACE_KEY]);
      expect(stored.docs[0]?.blocks.map((block) => block.origin)).toEqual([
        {
          kind: 'chatgpt',
          conversationUrl: 'https://chatgpt.com/c/abc',
          conversationTitle: 'Reserve prices',
          messageId: 'm2',
          role: 'assistant',
          capturedAt: expect.any(String),
        },
        {
          kind: 'chatgpt',
          conversationUrl: 'https://chatgpt.com/c/abc',
          conversationTitle: 'Reserve prices',
          messageId: 'm3',
          role: 'assistant',
          capturedAt: expect.any(String),
        },
      ]);
    });
  });

  /** A tool unit or an image-only turn the converter cannot read is reported, not hidden. */
  it('says how many messages of a tab could not be read', async () => {
    await boot({ lockAvailable: true, stored: {} });
    await vi.waitFor(() => expect(appIsVisible()).toBe(true));
    harness.setChatTabs([{ id: 7, title: 'Reserve prices — ChatGPT' }], {
      ok: true,
      conversationUrl: 'https://chatgpt.com/c/abc',
      conversationTitle: 'Reserve prices',
      messages: [{ messageId: 'm1', role: 'assistant', markdown: 'the one that could be read' }],
      skipped: 2,
    });

    element('ed-open-tabs', HTMLButtonElement).click();
    await vi.waitFor(() => expect(document.querySelectorAll('#ed-drawer-body .ed-msg')).toHaveLength(1));

    expect(document.querySelector('#ed-drawer-body .ed-tab-error')?.textContent).toBe(
      '2 messages of this tab could not be read and are not listed.',
    );
  });

  it('offers to reload a tab whose content script never answers', async () => {
    await boot({ lockAvailable: true, stored: {} });
    await vi.waitFor(() => expect(appIsVisible()).toBe(true));
    harness.setChatTabs([{ id: 9, title: 'Old tab — ChatGPT' }], null);

    element('ed-open-tabs', HTMLButtonElement).click();
    await vi.waitFor(() => expect(document.querySelector('.ed-tab-error')).not.toBeNull());

    expect(document.querySelector('.ed-tab-error')?.textContent).toContain('no clipper yet');
    const reload = [...document.querySelectorAll<HTMLButtonElement>('#ed-drawer-body button')].find(
      (button) => button.textContent === 'Reload tab',
    );
    expect(reload).not.toBeUndefined();
  });
});

describe('copying a block', () => {
  async function bootWithClips(texts: string[]): Promise<void> {
    const stored: Record<string, unknown> = {};
    texts.forEach((text, at) => {
      stored[`${CLIP_KEY_PREFIX}clip-${String(at)}`] = assistantClip({
        id: `clip-${String(at)}`,
        markdown: text,
        capturedAt: `2026-03-01T10:00:0${String(at)}.000Z`,
      });
    });
    await boot({ lockAvailable: true, stored });
    await vi.waitFor(() => expect(blocks()).toHaveLength(texts.length));
  }

  /** The clipboard as the page sees it: every text it was given, or a refusal. */
  function fakeClipboard(refusal: string | null): string[] {
    const written: string[] = [];
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: (text: string): Promise<void> => {
          if (refusal !== null) return Promise.reject(new Error(refusal));
          written.push(text);
          return Promise.resolve();
        },
      },
    });
    return written;
  }

  function copyTool(block: HTMLElement): HTMLButtonElement {
    const button = block.querySelector<HTMLButtonElement>('button[title="Copy this block"]');
    if (button === null) throw new Error('the block has no copy tool');
    return button;
  }

  function copyMenu(block: HTMLElement): HTMLElement {
    const menu = block.querySelector<HTMLElement>('.ed-copy-menu');
    if (menu === null) throw new Error('the block has no copy menu');
    return menu;
  }

  function copyItem(block: HTMLElement, label: string): HTMLButtonElement {
    const item = [...copyMenu(block).querySelectorAll<HTMLButtonElement>('button')].find((candidate) => candidate.textContent === label);
    if (item === undefined) throw new Error(`the copy menu has no "${label}"`);
    return item;
  }

  it('opens a menu of Markdown and LaTeX, and copies the Markdown the block holds', async () => {
    const written = fakeClipboard(null);
    await bootWithClips(['Let $x^2$ be **big**']);
    const block = blocks()[0];
    if (block === undefined) throw new Error('no block');

    expect(copyMenu(block).hidden).toBe(true);
    copyTool(block).click();
    expect(copyMenu(block).hidden).toBe(false);
    expect(copyTool(block).getAttribute('aria-expanded')).toBe('true');
    expect([...copyMenu(block).querySelectorAll('button')].map((item) => item.textContent)).toEqual(['Copy as Markdown', 'Copy as LaTeX']);

    copyItem(block, 'Copy as Markdown').click();
    await vi.waitFor(() => expect(written).toEqual(['Let $x^2$ be **big**']));
    expect(toastTexts()).toContain('Copied as Markdown');
    expect(copyMenu(block).hidden).toBe(true);
    expect(copyTool(block).getAttribute('aria-expanded')).toBe('false');
  });

  it('copies the LaTeX of the block and names the characters pdfLaTeX cannot typeset', async () => {
    const written = fakeClipboard(null);
    await bootWithClips(['## Result\n\nLet $α ≤ 1$ hold 😀']);
    const block = blocks()[0];
    if (block === undefined) throw new Error('no block');

    copyTool(block).click();
    copyItem(block, 'Copy as LaTeX').click();
    await vi.waitFor(() => expect(written).toEqual(['\\section*{Result}\n\nLet $\\alpha \\leq 1$ hold [U+1F600]\n']));
    expect(toastTexts()).toContain(
      'Copied as LaTeX. pdfLaTeX cannot typeset 😀 (U+1F600), so the LaTeX writes it as its code, like [U+1F600]',
    );
  });

  it('closes the menu on Escape, on a click elsewhere and when another block\'s menu opens', async () => {
    fakeClipboard(null);
    await bootWithClips(['one', 'two']);
    const [first, second] = blocks();
    if (first === undefined || second === undefined) throw new Error('no blocks');

    copyTool(first).click();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(copyMenu(first).hidden).toBe(true);
    expect(document.activeElement).toBe(copyTool(first));

    copyTool(first).click();
    element('ed-doc-area', HTMLDivElement).click();
    expect(copyMenu(first).hidden).toBe(true);

    copyTool(first).click();
    copyTool(second).click();
    expect(copyMenu(first).hidden).toBe(true);
    expect(copyMenu(second).hidden).toBe(false);
    copyTool(second).click();
    expect(copyMenu(second).hidden).toBe(true);
  });

  it('says so when the clipboard refuses the text', async () => {
    fakeClipboard('Document is not focused.');
    await bootWithClips(['one']);
    const block = blocks()[0];
    if (block === undefined) throw new Error('no block');

    copyTool(block).click();
    copyItem(block, 'Copy as Markdown').click();
    await vi.waitFor(() => expect(toastTexts()).toContain('Document is not focused.'));
  });
});

describe('export, import and print', () => {
  it('downloads the active document as one Markdown file', async () => {
    await boot({
      lockAvailable: true,
      stored: {
        ...storedDocument('Clips'),
        [`${CLIP_KEY_PREFIX}clip-4`]: assistantClip({ id: 'clip-4', markdown: 'first $x$', capturedAt: '2026-03-01T10:00:00.000Z' }),
        [`${CLIP_KEY_PREFIX}clip-5`]: assistantClip({ id: 'clip-5', markdown: 'second', capturedAt: '2026-03-01T10:00:01.000Z' }),
      },
    });
    await vi.waitFor(() => expect(blocks()).toHaveLength(2));

    element('ed-export', HTMLButtonElement).click();
    element('ed-export-doc-markdown', HTMLButtonElement).click();
    await vi.waitFor(() => expect(harness.downloads).toHaveLength(1));

    expect(harness.downloads[0]?.fileName).toBe('Clips.md');
    expect(await harness.downloads[0]?.blob.text()).toBe('first $x$\n\nsecond\n');
    expect(element('ed-export-menu', HTMLDivElement).hidden).toBe(true);
  });

  it('downloads a document without pictures as one .tex file, naming what pdfLaTeX cannot typeset', async () => {
    await boot({
      lockAvailable: true,
      stored: {
        ...storedDocument('Clips'),
        [`${CLIP_KEY_PREFIX}clip-4`]: assistantClip({ id: 'clip-4', markdown: 'Let $x$ be ✨', capturedAt: '2026-03-01T10:00:00.000Z' }),
      },
    });
    await vi.waitFor(() => expect(blocks()).toHaveLength(1));

    element('ed-export', HTMLButtonElement).click();
    element('ed-export-doc-latex', HTMLButtonElement).click();
    await vi.waitFor(() => expect(harness.downloads).toHaveLength(1));

    expect(harness.downloads[0]?.fileName).toBe('Clips.tex');
    const latex = await harness.downloads[0]?.blob.text();
    expect(latex).toContain('\\begin{document}\nLet $x$ be [U+2728]\n\n\\end{document}\n');
    expect(latex).not.toContain('Clips');
    expect(toastTexts()).toContain('pdfLaTeX cannot typeset ✨ (U+2728), so the LaTeX writes it as its code, like [U+2728]');
  });

  it('downloads the active document as one HTML file that carries its data', async () => {
    await boot({
      lockAvailable: true,
      stored: {
        ...storedDocument('Clips'),
        [`${CLIP_KEY_PREFIX}clip-4`]: assistantClip({
          id: 'clip-4',
          markdown: 'exported answer',
          capturedAt: '2026-03-01T10:00:00.000Z',
        }),
      },
    });
    await vi.waitFor(() => expect(blocks()).toHaveLength(1));

    element('ed-export', HTMLButtonElement).click();
    element('ed-export-doc-html', HTMLButtonElement).click();
    await vi.waitFor(() => expect(harness.downloads).toHaveLength(1));

    const download = harness.downloads[0];
    expect(download?.fileName).toBe('Clips.html');
    const html = await download?.blob.text();
    expect(html).toContain('exported answer');
    expect(html).toContain('chatgpt-clip-editor-data');
    expect(element('ed-export-menu', HTMLDivElement).hidden).toBe(true);
  });

  it('exports at the document width the editor shows, also after it changes', async () => {
    await boot({ lockAvailable: true, stored: { displaySettings: { originCaptions: true, documentWidth: 'narrow' } } });
    await vi.waitFor(() => expect(appIsVisible()).toBe(true));

    element('ed-export', HTMLButtonElement).click();
    element('ed-export-doc-html', HTMLButtonElement).click();
    await vi.waitFor(() => expect(harness.downloads).toHaveLength(1));
    expect(await harness.downloads[0]?.blob.text()).toContain('<body data-doc-width="narrow">');

    const width = element('ed-setting-doc-width', HTMLSelectElement);
    width.value = 'extra-wide';
    width.dispatchEvent(new Event('change', { bubbles: true }));
    element('ed-export', HTMLButtonElement).click();
    element('ed-export-all-html', HTMLButtonElement).click();
    await vi.waitFor(() => expect(harness.downloads).toHaveLength(2));
    expect(await harness.downloads[1]?.blob.text()).toContain('<body data-doc-width="extra-wide">');
  });

  it('names the files of a document without a title “Untitled document”, as the sidebar does', async () => {
    await boot({
      lockAvailable: true,
      stored: {
        [`${CLIP_KEY_PREFIX}clip-1`]: assistantClip({ id: 'clip-1', markdown: 'one', capturedAt: '2026-03-01T10:00:00.000Z' }),
      },
    });
    await vi.waitFor(() => expect(blocks()).toHaveLength(1));
    expect(docNames()).toEqual(['Untitled document']);

    for (const button of ['ed-export-doc-html', 'ed-export-doc-markdown', 'ed-export-doc-latex']) {
      element('ed-export', HTMLButtonElement).click();
      element(button, HTMLButtonElement).click();
    }
    await vi.waitFor(() => expect(harness.downloads).toHaveLength(3));
    expect(harness.downloads.map((download) => download.fileName).sort()).toEqual([
      'Untitled document.html',
      'Untitled document.md',
      'Untitled document.tex',
    ]);
    const markdown = harness.downloads.find((download) => download.fileName.endsWith('.md'));
    expect(await markdown?.blob.text()).toBe('one\n');
    // The name is for the files alone: imported again, the document still has no title.
    const html = await harness.downloads.find((download) => download.fileName.endsWith('.html'))?.blob.text();
    expect(html).toContain('<title>Untitled document</title>');
    const data = new DOMParser().parseFromString(String(html), 'text/html').getElementById('chatgpt-clip-editor-data');
    expect(parseWorkspace(JSON.parse(String(data?.textContent))).docs.map((doc) => doc.title)).toEqual(['']);
    expect(toastTexts()).toEqual(['Added 1 clip from ChatGPT']);
  });

  it('refuses to export under a title no file name can hold, and says so', async () => {
    await boot({ lockAvailable: true, stored: {} });
    await vi.waitFor(() => expect(appIsVisible()).toBe(true));

    const title = element('ed-doc-title', HTMLInputElement);
    title.value = '???';
    title.dispatchEvent(new Event('input', { bubbles: true }));

    element('ed-export', HTMLButtonElement).click();
    element('ed-export-doc-html', HTMLButtonElement).click();

    expect(toastTexts()).toContain('This title cannot name a file: put a letter or a digit in it first');
    expect(harness.downloads).toHaveLength(0);
  });

  it('names a whole-workspace export after today', async () => {
    await boot({ lockAvailable: true, stored: {} });
    await vi.waitFor(() => expect(appIsVisible()).toBe(true));

    element('ed-export', HTMLButtonElement).click();
    element('ed-export-all-html', HTMLButtonElement).click();
    await vi.waitFor(() => expect(harness.downloads).toHaveLength(1));

    expect(harness.downloads[0]?.fileName).toMatch(/^chatgpt-clips-\d{4}-\d{2}-\d{2}\.html$/);
  });

  it('downloads the whole workspace as a ZIP the importer reads back', async () => {
    await boot({ lockAvailable: true, stored: {} });
    await vi.waitFor(() => expect(appIsVisible()).toBe(true));

    element('ed-export', HTMLButtonElement).click();
    element('ed-export-all-zip', HTMLButtonElement).click();
    await vi.waitFor(() => expect(harness.downloads).toHaveLength(1));

    const download = harness.downloads[0];
    if (download === undefined) throw new Error('the ZIP export produced no download');
    expect(download.fileName).toMatch(/^chatgpt-clips-\d{4}-\d{2}-\d{2}\.zip$/);
    const bytes = new Uint8Array(await download.blob.arrayBuffer());
    expect([...bytes.slice(0, 4)]).toEqual([0x50, 0x4b, 0x03, 0x04]);
    expect(await readWorkspaceFile(download.fileName, bytes)).toEqual(
      parseWorkspace(harness.items[WORKSPACE_KEY]),
    );
  });

  it('merges an imported HTML file into the workspace', async () => {
    await boot({ lockAvailable: true, stored: {} });
    await vi.waitFor(() => expect(appIsVisible()).toBe(true));

    const incoming: Workspace = {
      format: WORKSPACE_FORMAT,
      version: WORKSPACE_VERSION,
      docs: [
        {
          id: 'imported-doc',
          title: 'From a file',
          blocks: [
            {
              id: 'imported-block',
              markdown: 'imported text',
              origin: { kind: 'manual', createdAt: '2026-02-01T00:00:00.000Z' },
              groupId: null,
              beside: false,
            },
          ],
          createdAt: '2026-02-01T00:00:00.000Z',
          updatedAt: '2026-02-01T00:00:00.000Z',
        },
      ],
      activeDocId: 'imported-doc',
    };
    const html = buildStandaloneHtml({ workspace: incoming, title: 'From a file', assets: { documentCss: '', katexCss: '' }, documentWidth: 'normal' });
    const input = element('ed-import-file', HTMLInputElement);
    Object.defineProperty(input, 'files', {
      configurable: true,
      value: [new File([html], 'from-a-file.html', { type: 'text/html' })],
    });

    input.dispatchEvent(new Event('change', { bubbles: true }));
    await vi.waitFor(() => expect(toastTexts()).toContain('Imported 1 document'));

    expect(docNames()).toEqual(['Untitled document', 'From a file']);
    const stored = parseWorkspace(harness.items[WORKSPACE_KEY]);
    expect(stored.docs.map((doc) => doc.title)).toEqual(['', 'From a file']);
  });

  it('prints with the document title as the page title, which names the PDF, and puts the page title back', async () => {
    await boot({ lockAvailable: true, stored: storedDocument('Clips') });
    await vi.waitFor(() => expect(appIsVisible()).toBe(true));
    const pageTitle = document.title;

    element('ed-print', HTMLButtonElement).click();

    expect(harness.printCalls).toBe(1);
    expect(document.title).toBe('Clips');
    window.dispatchEvent(new Event('afterprint'));
    expect(document.title).toBe(pageTitle);

    element('ed-new-doc', HTMLButtonElement).click();
    element('ed-print', HTMLButtonElement).click();
    expect(document.title).toBe('Untitled document');
    window.dispatchEvent(new Event('afterprint'));
  });
});

describe('a workspace that cannot be read', () => {
  it('shows the problem, offers the stored data and never overwrites it', async () => {
    const broken = { format: WORKSPACE_FORMAT, version: WORKSPACE_VERSION, docs: [], activeDocId: 'x' };
    await boot({ lockAvailable: true, stored: { [WORKSPACE_KEY]: broken } });
    await vi.waitFor(() => expect(element('ed-screen-heading', HTMLHeadingElement).textContent).toContain('could not be read'));

    expect(element('ed-screen-message', HTMLParagraphElement).textContent).toContain('$.docs');
    expect(appIsVisible()).toBe(false);
    const button = document.querySelector<HTMLButtonElement>('#ed-screen-actions button');
    expect(button?.textContent).toBe('Download stored data');
    button?.click();
    await vi.waitFor(() => expect(harness.downloads).toHaveLength(1));
    expect(JSON.parse(await String(await harness.downloads[0]?.blob.text()))).toEqual(broken);
    expect(harness.items[WORKSPACE_KEY]).toEqual(broken);
  });
});

describe('a second editor tab', () => {
  it('writes nothing and offers to focus the tab that holds the editor', async () => {
    await boot({ lockAvailable: false, stored: storedDocument('Clips') });
    await vi.waitFor(() =>
      expect(element('ed-screen-heading', HTMLHeadingElement).textContent).toBe('The editor is already open'),
    );

    expect(appIsVisible()).toBe(false);
    const button = document.querySelector<HTMLButtonElement>('#ed-screen-actions button');
    expect(button?.textContent).toBe('Go to that tab');
    button?.click();
    await vi.waitFor(() => expect(harness.sentToBackground).toEqual([{ type: 'focusEditor' }]));
  });

  /**
   * It must not stay inert: the background worker treats any editor tab as the editor, so a tab that
   * never retried would swallow every clip once the tab that held the lock was closed.
   */
  it('takes over and consumes the waiting clips when the first tab lets the lock go', async () => {
    await boot({ lockAvailable: false, stored: {} });
    await vi.waitFor(() =>
      expect(element('ed-screen-heading', HTMLHeadingElement).textContent).toBe('The editor is already open'),
    );
    expect(appIsVisible()).toBe(false);

    harness.grantLock();
    await vi.waitFor(() => expect(appIsVisible()).toBe(true));
    expect(element('ed-screen', HTMLDivElement).hidden).toBe(true);

    await harness.deliver(
      assistantClip({ id: 'clip-9', markdown: 'arrived after the takeover', capturedAt: '2026-03-01T12:00:00.000Z' }),
    );
    await vi.waitFor(() => expect(blocks()).toHaveLength(1));
    expect(blocks()[0]?.textContent).toContain('arrived after the takeover');
    expect(Object.keys(harness.items)).toEqual([WORKSPACE_KEY]);
  });
});

describe('the origin caption', () => {
  function workspaceWithConversationUrl(conversationUrl: string): Workspace {
    return {
      format: WORKSPACE_FORMAT,
      version: WORKSPACE_VERSION,
      docs: [
        {
          id: 'doc-1',
          title: 'Clips',
          blocks: [
            {
              id: 'block-1',
              markdown: 'an answer',
              origin: {
                kind: 'chatgpt',
                conversationUrl,
                conversationTitle: 'A chat',
                messageId: 'm-1',
                role: 'assistant',
                capturedAt: '2026-03-01T10:00:00.000Z',
              },
              groupId: null,
              beside: false,
            },
          ],
          createdAt: '2026-03-01T09:00:00.000Z',
          updatedAt: '2026-03-01T09:00:00.000Z',
        },
      ],
      activeDocId: 'doc-1',
    };
  }

  it('links to the conversation of a clip', async () => {
    await boot({
      lockAvailable: true,
      stored: { [WORKSPACE_KEY]: workspaceWithConversationUrl('https://chatgpt.com/c/abc') },
    });
    await vi.waitFor(() => expect(blocks()).toHaveLength(1));

    const link = document.querySelector('.ed-origin-link');
    expect(link?.tagName).toBe('A');
    expect(link?.getAttribute('href')).toBe('https://chatgpt.com/c/abc');
  });

  /**
   * The URL comes from the stored workspace, which an imported file decides. An empty one would
   * resolve to the editor page itself and open a second editor tab on a click.
   */
  it('shows plain text instead of a link when the stored URL is not a web address', async () => {
    for (const conversationUrl of ['', 'javascript:alert(1)', 'not a url']) {
      await boot({
        lockAvailable: true,
        stored: { [WORKSPACE_KEY]: workspaceWithConversationUrl(conversationUrl) },
      });
      await vi.waitFor(() => expect(blocks()).toHaveLength(1));

      const source = document.querySelector('.ed-origin-link');
      expect(source?.tagName).toBe('SPAN');
      expect(document.querySelector('.ed-origin a')).toBeNull();
      expect(document.querySelector('.ed-origin')?.textContent).toContain('A chat');
    }
  });
});
