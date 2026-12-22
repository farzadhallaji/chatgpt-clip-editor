import { afterEach, describe, expect, it, vi } from 'vitest';

import type { Block, BlockRun, Clip, Workspace } from '../src/model';
import { WORKSPACE_FORMAT, WORKSPACE_VERSION, docRows, parseWorkspace } from '../src/model';
import { CLIP_KEY_PREFIX, WORKSPACE_KEY } from '../src/protocol';
import type { HistoryLimits } from '../src/editor/history';
import type { EditorStorage } from '../src/editor/storage';
import { messagePreview } from '../src/editor/tabsDrawer';
import type { StoreEvent, TextChange } from '../src/editor/workspaceStore';
import { WorkspaceStore, loadWorkspace } from '../src/editor/workspaceStore';

const TYPING_SAVE_DELAY_MS = 400;
const HISTORY_LIMITS: HistoryLimits = { steps: 100, characters: 1_000_000, burstPauseMs: 1000 };
const TYPED: TextChange = { label: 'typing', burst: 'typing' };

/** chrome.storage.local stand-in: every value round-trips through JSON, as the real area does. */
class MemoryStorage implements EditorStorage {
  items: Record<string, unknown> = {};
  writes = 0;
  /** What every write carried when it was dispatched, including one still waiting on `gate`. */
  dispatched: Record<string, unknown>[] = [];
  failWriteWith: string | null = null;
  failRemoveWith: string | null = null;
  /** While this is set, every write waits for it: one write "in flight". */
  gate: Promise<void> | null = null;
  private clipListeners: (() => void)[] = [];

  readAll(): Promise<Record<string, unknown>> {
    return Promise.resolve(JSON.parse(JSON.stringify(this.items)) as Record<string, unknown>);
  }

  readKeys(keys: string[]): Promise<Record<string, unknown>> {
    const picked = Object.fromEntries(Object.entries(this.items).filter(([key]) => keys.includes(key)));
    return Promise.resolve(JSON.parse(JSON.stringify(picked)) as Record<string, unknown>);
  }

  async write(items: Record<string, unknown>): Promise<void> {
    this.dispatched.push(JSON.parse(JSON.stringify(items)) as Record<string, unknown>);
    const gate = this.gate;
    if (gate !== null) await gate;
    if (this.failWriteWith !== null) throw new Error(this.failWriteWith);
    this.writes += 1;
    for (const [key, value] of Object.entries(items)) {
      this.items[key] = JSON.parse(JSON.stringify(value)) as unknown;
    }
  }

  removeKeys(keys: string[]): Promise<void> {
    if (this.failRemoveWith !== null) return Promise.reject(new Error(this.failRemoveWith));
    for (const key of keys) delete this.items[key];
    return Promise.resolve();
  }

  watchIncomingClips(listener: () => void): void {
    this.clipListeners.push(listener);
  }

  deliverClips(clips: Clip[]): void {
    for (const clip of clips) this.items[`${CLIP_KEY_PREFIX}${clip.id}`] = clip;
    for (const listener of this.clipListeners) listener();
  }
}

type Recorder = {
  events: StoreEvent[];
  errors: string[];
  notices: string[];
};

function ids(): () => string {
  let next = 0;
  return () => {
    next += 1;
    return `id-${String(next)}`;
  };
}

/** One day later at every call, from 2026-03-01T10:00Z: valid however many changes a test makes. */
function clock(): () => string {
  let day = 0;
  return () => {
    day += 1;
    return new Date(Date.UTC(2026, 2, day, 10)).toISOString();
  };
}

function storeWith(storage: MemoryStorage, workspace: Workspace): { store: WorkspaceStore; log: Recorder } {
  const log: Recorder = { events: [], errors: [], notices: [] };
  const store = new WorkspaceStore({
    storage,
    workspace,
    makeId: ids(),
    now: clock(),
    typingSaveDelayMs: TYPING_SAVE_DELAY_MS,
    historyLimits: HISTORY_LIMITS,
    onChange: (event) => log.events.push(event),
    onError: (message) => log.errors.push(message),
    onNotice: (message) => log.notices.push(message),
  });
  return { store, log };
}

function workspaceWithOneDoc(): Workspace {
  return {
    format: WORKSPACE_FORMAT,
    version: WORKSPACE_VERSION,
    docs: [
      {
        id: 'doc-1',
        title: 'Clips',
        blocks: [],
        createdAt: '2026-03-01T09:00:00.000Z',
        updatedAt: '2026-03-01T09:00:00.000Z',
      },
    ],
    activeDocId: 'doc-1',
  };
}

function clip(parts: { id: string; markdown: string; capturedAt: string; sequence: number }): Clip {
  return {
    id: parts.id,
    markdown: parts.markdown,
    sequence: parts.sequence,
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

function storedWorkspace(storage: MemoryStorage): Workspace {
  return parseWorkspace(storage.items[WORKSPACE_KEY]);
}

/**
 * The rows of a document as text: each block by its Markdown, the blocks of a row joined by `separator`,
 * a group on a line of its own as the list of its rows, and a group beside something as `(row / row)`.
 */
function drawnRows(blocks: readonly Block[], separator: string): (string | string[])[] {
  const rowText = (run: BlockRun): string =>
    blocks
      .slice(run.start, run.end + 1)
      .map((block) => block.markdown)
      .join(separator);
  return docRows(blocks).map((row) => {
    const only = row.items.length === 1 ? row.items[0] : undefined;
    if (only !== undefined && only.groupId !== null) return only.rows.map(rowText);
    return row.items
      .map((item) => (item.groupId === null ? item.rows.map(rowText).join('') : `(${item.rows.map(rowText).join(' / ')})`))
      .join(separator);
  });
}

afterEach(() => {
  vi.useRealTimers();
});

describe('loadWorkspace', () => {
  it('creates and stores one empty document on first run', async () => {
    const storage = new MemoryStorage();

    const load = await loadWorkspace({
      storage,
      makeId: ids(),
      now: clock(),
      firstDocTitle: 'Clips',
    });

    expect(load.kind).toBe('ready');
    if (load.kind !== 'ready') return;
    expect(load.workspace.docs).toHaveLength(1);
    expect(load.workspace.docs[0]?.title).toBe('Clips');
    expect(load.workspace.docs[0]?.blocks).toEqual([]);
    expect(load.workspace.activeDocId).toBe(load.workspace.docs[0]?.id);
    expect(storedWorkspace(storage)).toEqual(load.workspace);
  });

  it('returns the stored workspace when it parses', async () => {
    const storage = new MemoryStorage();
    storage.items[WORKSPACE_KEY] = workspaceWithOneDoc();

    const load = await loadWorkspace({ storage, makeId: ids(), now: clock(), firstDocTitle: 'Clips' });

    expect(load).toEqual({ kind: 'ready', workspace: workspaceWithOneDoc() });
  });

  /**
   * chrome.storage.local cannot hold `undefined`, but `EditorStorage.readAll` may hand one over, so
   * the branch is driven here through the interface rather than through MemoryStorage.
   */
  it('reports a workspace key that holds no value, and offers that as the stored data', async () => {
    const storage: EditorStorage = {
      readAll: () => Promise.resolve({ [WORKSPACE_KEY]: undefined }),
      readKeys: () => Promise.reject(new Error('only readAll may be used here')),
      write: () => Promise.reject(new Error('nothing may be written here')),
      removeKeys: () => Promise.reject(new Error('nothing may be removed here')),
      watchIncomingClips: () => undefined,
    };

    const load = await loadWorkspace({ storage, makeId: ids(), now: clock(), firstDocTitle: 'Clips' });

    expect(load.kind).toBe('unreadable');
    if (load.kind !== 'unreadable') return;
    expect(load.message).toContain('holds no value');
    expect(load.rawJson).toBe('undefined');
  });

  it('reports an unreadable workspace with its raw JSON and never overwrites it', async () => {
    const storage = new MemoryStorage();
    storage.items[WORKSPACE_KEY] = { format: WORKSPACE_FORMAT, version: 1, docs: [], activeDocId: 'x' };

    const load = await loadWorkspace({ storage, makeId: ids(), now: clock(), firstDocTitle: 'Clips' });

    expect(load.kind).toBe('unreadable');
    if (load.kind !== 'unreadable') return;
    expect(load.message).toContain('$.docs');
    expect(JSON.parse(load.rawJson)).toEqual(storage.items[WORKSPACE_KEY]);
    expect(storage.writes).toBe(0);
  });
});

describe('the clip inbox', () => {
  it('appends pending clips in capture order, clears their keys and reports once', async () => {
    const storage = new MemoryStorage();
    storage.items[WORKSPACE_KEY] = workspaceWithOneDoc();
    const { store, log } = storeWith(storage, workspaceWithOneDoc());
    storage.deliverClips([
      clip({ id: 'b', markdown: 'second', capturedAt: '2026-03-01T10:00:02.000Z', sequence: 0 }),
      clip({ id: 'a', markdown: 'first', capturedAt: '2026-03-01T10:00:01.000Z', sequence: 0 }),
      clip({ id: 'c', markdown: 'same time, later id', capturedAt: '2026-03-01T10:00:02.000Z', sequence: 1 }),
    ]);

    await store.consumeClips();

    expect(store.activeDoc().blocks.map((block) => block.markdown)).toEqual([
      'first',
      'second',
      'same time, later id',
    ]);
    expect(Object.keys(storage.items)).toEqual([WORKSPACE_KEY]);
    expect(log.notices).toEqual(['Added 3 clips from ChatGPT']);
    expect(log.errors).toEqual([]);
    const flashed = log.events.filter((event) => event.kind === 'blocks');
    expect(flashed).toHaveLength(1);
    expect(flashed[0]).toMatchObject({ docId: 'doc-1' });
    expect(storedWorkspace(storage).docs[0]?.blocks).toHaveLength(3);
  });

  it('keeps every clip origin and gives the block the id of its clip', async () => {
    const storage = new MemoryStorage();
    const { store } = storeWith(storage, workspaceWithOneDoc());
    storage.deliverClips([clip({ id: 'a', markdown: '$x^2$', capturedAt: '2026-03-01T10:00:01.000Z', sequence: 0 })]);

    await store.consumeClips();

    const block = store.activeDoc().blocks[0];
    // The clip's own id, which is what makes a clip delivered twice recognisable.
    expect(block?.id).toBe('a');
    expect(block?.origin).toEqual({
      kind: 'chatgpt',
      conversationUrl: 'https://chatgpt.com/c/abc',
      conversationTitle: 'Reserve prices',
      messageId: 'msg-a',
      role: 'assistant',
      capturedAt: '2026-03-01T10:00:01.000Z',
    });
  });

  it('reports a clip it cannot read, drops its key, and still takes the good ones', async () => {
    const storage = new MemoryStorage();
    const { store, log } = storeWith(storage, workspaceWithOneDoc());
    storage.items[`${CLIP_KEY_PREFIX}broken`] = { id: 'broken', markdown: 'no origin' };
    storage.deliverClips([clip({ id: 'good', markdown: 'kept', capturedAt: '2026-03-01T10:00:01.000Z', sequence: 0 })]);

    await store.consumeClips();

    expect(store.activeDoc().blocks.map((block) => block.markdown)).toEqual(['kept']);
    expect(log.errors).toHaveLength(1);
    expect(log.errors[0]).toContain(`${CLIP_KEY_PREFIX}broken`);
    expect(Object.keys(storage.items)).toEqual([WORKSPACE_KEY]);
  });

  /**
   * Every clip of one send carries the same capturedAt, so only `sequence` can keep a selection
   * across several messages in the order of the conversation. The ids here sort the wrong way round
   * on purpose: the storage keys are read in id order.
   */
  it('appends the clips of one send in their sequence, not in id order', async () => {
    const storage = new MemoryStorage();
    const { store } = storeWith(storage, workspaceWithOneDoc());
    const sentAt = '2026-03-01T10:00:02.000Z';
    storage.deliverClips([
      clip({ id: 'aa-assistant', markdown: 'the answer', capturedAt: sentAt, sequence: 1 }),
      clip({ id: 'zz-user', markdown: 'the question', capturedAt: sentAt, sequence: 0 }),
    ]);

    await store.consumeClips();

    expect(store.activeDoc().blocks.map((block) => block.markdown)).toEqual([
      'the question',
      'the answer',
    ]);
  });

  it('keeps the clips in storage when the workspace could not be written', async () => {
    const storage = new MemoryStorage();
    storage.items[WORKSPACE_KEY] = workspaceWithOneDoc();
    const { store, log } = storeWith(storage, workspaceWithOneDoc());
    storage.deliverClips([
      clip({ id: 'a', markdown: 'clip a', capturedAt: '2026-03-01T10:00:01.000Z', sequence: 0 }),
    ]);
    storage.failWriteWith = 'QUOTA_BYTES quota exceeded';

    await store.consumeClips();

    expect(log.errors).toEqual(['Could not save your changes: QUOTA_BYTES quota exceeded']);
    expect(log.notices).toEqual([]);
    expect(Object.keys(storage.items).sort()).toEqual([`${CLIP_KEY_PREFIX}a`, WORKSPACE_KEY]);
    expect(storedWorkspace(storage).docs[0]?.blocks).toEqual([]);
  });

  it('does not append a clip twice when its key survived the last round', async () => {
    const storage = new MemoryStorage();
    storage.items[WORKSPACE_KEY] = workspaceWithOneDoc();
    const { store, log } = storeWith(storage, workspaceWithOneDoc());
    storage.failRemoveWith = 'IO error';
    storage.deliverClips([
      clip({ id: 'a', markdown: 'clip a', capturedAt: '2026-03-01T10:00:01.000Z', sequence: 0 }),
    ]);

    await store.consumeClips();

    expect(store.activeDoc().blocks.map((block) => block.markdown)).toEqual(['clip a']);
    expect(log.errors).toEqual(['Could not clear the delivered clips: IO error']);
    expect(Object.keys(storage.items)).toContain(`${CLIP_KEY_PREFIX}a`);

    // What the next boot does: a fresh store over the same storage, with that key still waiting.
    storage.failRemoveWith = null;
    const reloaded = storeWith(storage, storedWorkspace(storage));
    await reloaded.store.consumeClips();

    expect(reloaded.store.activeDoc().blocks.map((block) => block.markdown)).toEqual(['clip a']);
    expect(reloaded.log.notices).toEqual([]);
    expect(Object.keys(storage.items)).toEqual([WORKSPACE_KEY]);
  });

  it('puts the clips in the document that is active when the first one is deleted mid-delivery', async () => {
    const storage = new MemoryStorage();
    const { store, log } = storeWith(storage, workspaceWithOneDoc());
    const second = store.createDoc({ title: 'Second' });
    store.selectDoc({ docId: 'doc-1' });
    await store.flushSaves();
    storage.deliverClips([
      clip({ id: 'a', markdown: 'clip a', capturedAt: '2026-03-01T10:00:01.000Z', sequence: 0 }),
    ]);

    let release = (): void => undefined;
    storage.gate = new Promise<void>((resolve) => {
      release = (): void => {
        resolve();
      };
    });
    const dispatchedBefore = storage.dispatched.length;
    const round = store.consumeClips();
    await vi.waitFor(() => expect(storage.dispatched.length).toBe(dispatchedBefore + 1));

    store.deleteDoc({ docId: 'doc-1' });
    storage.gate = null;
    release();
    await round;

    expect(store.getWorkspace().docs.map((doc) => doc.id)).toEqual([second]);
    expect(store.docById(second).blocks.map((block) => block.markdown)).toEqual(['clip a']);
    expect(storedWorkspace(storage).docs[0]?.blocks.map((block) => block.markdown)).toEqual(['clip a']);
    expect(log.notices).toEqual(['Added 1 clip from ChatGPT']);
    expect(Object.keys(storage.items)).toEqual([WORKSPACE_KEY]);
  });

  it('does nothing and reports nothing when no clip is waiting', async () => {
    const storage = new MemoryStorage();
    const { store, log } = storeWith(storage, workspaceWithOneDoc());

    await store.consumeClips();

    expect(store.activeDoc().blocks).toEqual([]);
    expect(log.events).toEqual([]);
    expect(log.notices).toEqual([]);
    expect(storage.writes).toBe(0);
  });
});

describe('workspace changes', () => {
  it('saves a structural change immediately and stamps the document', async () => {
    const storage = new MemoryStorage();
    const { store, log } = storeWith(storage, workspaceWithOneDoc());

    const blockId = store.appendTextBlock({ docId: 'doc-1', markdown: '' });
    await store.flushSaves();

    expect(blockId).toBe('id-1');
    expect(storedWorkspace(storage).docs[0]?.blocks[0]?.id).toBe('id-1');
    expect(store.activeDoc().updatedAt).not.toBe('2026-03-01T09:00:00.000Z');
    expect(store.activeDoc().updatedAt).toMatch(/^2026-03-0\dT10:00:00\.000Z$/);
    expect(log.events).toEqual([{ kind: 'blocks', docId: 'doc-1', flashBlockIds: [] }]);
  });

  it('waits for the typing delay before saving typed text', async () => {
    vi.useFakeTimers();
    const storage = new MemoryStorage();
    const { store, log } = storeWith(storage, workspaceWithOneDoc());
    const blockId = store.appendTextBlock({ docId: 'doc-1', markdown: '' });
    await store.flushSaves();
    const writesAfterInsert = storage.writes;

    store.setBlockMarkdown({ docId: 'doc-1', blockId, markdown: 'h', change: TYPED });
    store.setBlockMarkdown({ docId: 'doc-1', blockId, markdown: 'hi', change: TYPED });
    expect(storage.writes).toBe(writesAfterInsert);

    await vi.advanceTimersByTimeAsync(TYPING_SAVE_DELAY_MS);

    expect(storage.writes).toBe(writesAfterInsert + 1);
    expect(storedWorkspace(storage).docs[0]?.blocks[0]?.markdown).toBe('hi');
    expect(log.events.filter((event) => event.kind === 'blockMarkdown')).toHaveLength(2);
  });

  it('flushSaves writes text that is still waiting on the typing delay', async () => {
    vi.useFakeTimers();
    const storage = new MemoryStorage();
    const { store } = storeWith(storage, workspaceWithOneDoc());
    const blockId = store.appendTextBlock({ docId: 'doc-1', markdown: '' });

    store.setBlockMarkdown({ docId: 'doc-1', blockId, markdown: 'typed but not idle', change: TYPED });
    await store.flushSaves();

    expect(storedWorkspace(storage).docs[0]?.blocks[0]?.markdown).toBe('typed but not idle');
  });

  /**
   * What `pagehide` has to achieve: the write has to be dispatched inside the handler. A write
   * chained behind one still in flight would never leave the page.
   */
  it('flushNow dispatches the typed text even while an earlier write is in flight', async () => {
    const storage = new MemoryStorage();
    const { store } = storeWith(storage, workspaceWithOneDoc());
    let release = (): void => undefined;
    storage.gate = new Promise<void>((resolve) => {
      release = (): void => {
        resolve();
      };
    });
    const blockId = store.appendTextBlock({ docId: 'doc-1', markdown: '' });
    await vi.waitFor(() => expect(storage.dispatched.length).toBe(1));

    store.setBlockMarkdown({ docId: 'doc-1', blockId, markdown: 'typed text', change: TYPED });
    store.flushNow();

    expect(storage.dispatched).toHaveLength(2);
    expect(JSON.stringify(storage.dispatched[1])).toContain('typed text');

    storage.gate = null;
    release();
    await store.flushSaves();
    expect(storedWorkspace(storage).docs[0]?.blocks[0]?.markdown).toBe('typed text');
  });

  it('flushNow writes nothing when every change is already stored', async () => {
    const storage = new MemoryStorage();
    const { store } = storeWith(storage, workspaceWithOneDoc());
    store.appendTextBlock({ docId: 'doc-1', markdown: 'one' });
    await store.flushSaves();
    const dispatched = storage.dispatched.length;

    store.flushNow();

    expect(storage.dispatched.length).toBe(dispatched);
  });

  it('undoes a deleted block back where it was', async () => {
    const storage = new MemoryStorage();
    const { store } = storeWith(storage, workspaceWithOneDoc());
    const first = store.appendTextBlock({ docId: 'doc-1', markdown: 'one' });
    const second = store.appendTextBlock({ docId: 'doc-1', markdown: 'two' });
    store.appendTextBlock({ docId: 'doc-1', markdown: 'three' });

    store.deleteBlock({ docId: 'doc-1', blockId: second });
    expect(store.activeDoc().blocks.map((block) => block.markdown)).toEqual(['one', 'three']);

    store.undo();
    await store.flushSaves();

    expect(store.activeDoc().blocks.map((block) => block.markdown)).toEqual(['one', 'two', 'three']);
    expect(store.activeDoc().blocks[0]?.id).toBe(first);
    expect(storedWorkspace(storage).docs[0]?.blocks.map((block) => block.markdown)).toEqual([
      'one',
      'two',
      'three',
    ]);
  });

  it('moves a block and refuses to move it past an end', () => {
    const storage = new MemoryStorage();
    const { store } = storeWith(storage, workspaceWithOneDoc());
    const first = store.appendTextBlock({ docId: 'doc-1', markdown: 'one' });
    store.appendTextBlock({ docId: 'doc-1', markdown: 'two' });

    store.moveBlock({ docId: 'doc-1', blockId: first, direction: 'down' });
    expect(store.activeDoc().blocks.map((block) => block.markdown)).toEqual(['two', 'one']);

    expect(() => store.moveBlock({ docId: 'doc-1', blockId: first, direction: 'down' })).toThrow(
      /cannot move down/,
    );
  });

  it('inserts a text block right below another one', () => {
    const storage = new MemoryStorage();
    const { store } = storeWith(storage, workspaceWithOneDoc());
    const first = store.appendTextBlock({ docId: 'doc-1', markdown: 'one' });
    store.appendTextBlock({ docId: 'doc-1', markdown: 'three' });

    store.insertTextBlockAfter({ docId: 'doc-1', afterBlockId: first, markdown: 'two' });

    expect(store.activeDoc().blocks.map((block) => block.markdown)).toEqual(['one', 'two', 'three']);
  });

  it('appends blocks that come from an open tab, with their ChatGPT origin', () => {
    const storage = new MemoryStorage();
    const { store, log } = storeWith(storage, workspaceWithOneDoc());

    const added = store.appendChatgptBlocks({
      docId: 'doc-1',
      items: [
        {
          markdown: 'answer',
          origin: {
            kind: 'chatgpt',
            conversationUrl: 'https://chatgpt.com/c/zz',
            conversationTitle: 'Tabs',
            messageId: 'msg-9',
            role: 'assistant',
            capturedAt: '2026-03-02T10:00:00.000Z',
          },
        },
      ],
    });

    expect(added).toEqual(['id-1']);
    expect(store.activeDoc().blocks[0]?.origin).toMatchObject({ kind: 'chatgpt', messageId: 'msg-9' });
    expect(log.events).toEqual([{ kind: 'blocks', docId: 'doc-1', flashBlockIds: ['id-1'] }]);
  });

  it('switches, creates and deletes documents but keeps the last one', () => {
    const storage = new MemoryStorage();
    const { store } = storeWith(storage, workspaceWithOneDoc());

    const second = store.createDoc({ title: '' });
    expect(store.getWorkspace().activeDocId).toBe(second);

    store.selectDoc({ docId: 'doc-1' });
    expect(store.getWorkspace().activeDocId).toBe('doc-1');

    store.deleteDoc({ docId: 'doc-1' });
    expect(store.getWorkspace().docs.map((doc) => doc.id)).toEqual([second]);
    expect(store.getWorkspace().activeDocId).toBe(second);

    expect(() => store.deleteDoc({ docId: second })).toThrow(/last document/);
  });

  it('keeps the stored workspace parseable after a round of changes', async () => {
    const storage = new MemoryStorage();
    const { store } = storeWith(storage, workspaceWithOneDoc());

    store.setDocTitle({ docId: 'doc-1', title: 'Reserve prices' });
    const blockId = store.appendTextBlock({ docId: 'doc-1', markdown: '## heading' });
    store.createDoc({ title: 'Second' });
    store.setBlockMarkdown({ docId: 'doc-1', blockId, markdown: '## heading\n\n$$x$$', change: TYPED });
    await store.flushSaves();

    const stored = storedWorkspace(storage);
    expect(stored.docs.map((doc) => doc.title)).toEqual(['Reserve prices', 'Second']);
    expect(stored.docs[0]?.blocks[0]?.markdown).toBe('## heading\n\n$$x$$');
  });

  it('reports a failed save instead of throwing', async () => {
    const storage = new MemoryStorage();
    const { store, log } = storeWith(storage, workspaceWithOneDoc());
    storage.failWriteWith = 'QUOTA_BYTES exceeded';

    store.appendTextBlock({ docId: 'doc-1', markdown: 'x' });
    await store.flushSaves();

    expect(log.errors).toEqual(['Could not save your changes: QUOTA_BYTES exceeded']);
  });

  it('replaces the workspace when an import is merged in', async () => {
    const storage = new MemoryStorage();
    const { store, log } = storeWith(storage, workspaceWithOneDoc());
    const incoming: Workspace = {
      format: WORKSPACE_FORMAT,
      version: WORKSPACE_VERSION,
      docs: [
        {
          id: 'doc-2',
          title: 'Imported',
          blocks: [],
          createdAt: '2026-02-01T00:00:00.000Z',
          updatedAt: '2026-02-01T00:00:00.000Z',
        },
      ],
      activeDocId: 'doc-2',
    };

    store.replaceWorkspace(incoming);
    await store.flushSaves();

    expect(store.getWorkspace()).toEqual(incoming);
    expect(storedWorkspace(storage)).toEqual(incoming);
    expect(log.events).toEqual([{ kind: 'workspace' }]);
  });
});

/**
 * Blocks in groups. `layout` draws a document as its blocks in no group and its groups: a block in no
 * group as its text, a group as the list of its blocks' texts — so every expectation also says the
 * groups stayed unbroken.
 */
describe('groups', () => {
  type Layout = (string | string[])[];

  function layout(store: WorkspaceStore): Layout {
    const blocks = store.activeDoc().blocks;
    return docRows(blocks).flatMap((row) =>
      row.items.map((item) => {
        const texts = blocks.slice(item.start, item.end + 1).map((block) => block.markdown);
        return item.groupId === null ? (texts[0] as string) : texts;
      }),
    );
  }

  /** A store whose one document holds blocks with these texts, in this order, none grouped. */
  function storeOf(texts: string[]): { store: WorkspaceStore; storage: MemoryStorage; idOf: (text: string) => string } {
    const storage = new MemoryStorage();
    const { store } = storeWith(storage, workspaceWithOneDoc());
    for (const text of texts) store.appendTextBlock({ docId: 'doc-1', markdown: text });
    const idOf = (text: string): string => {
      const block = store.activeDoc().blocks.find((candidate) => candidate.markdown === text);
      if (block === undefined) throw new Error(`no block "${text}"`);
      return block.id;
    };
    return { store, storage, idOf };
  }

  function groupIdOf(store: WorkspaceStore, text: string): string {
    const block = store.activeDoc().blocks.find((candidate) => candidate.markdown === text);
    if (block === undefined || block.groupId === null) throw new Error(`block "${text}" is in no group`);
    return block.groupId;
  }

  it('groups a block with the one below, and grows or merges groups the same way', async () => {
    const { store, storage, idOf } = storeOf(['a', 'b', 'c', 'd', 'e', 'f']);

    store.groupWithNext({ docId: 'doc-1', blockId: idOf('b') });
    expect(layout(store)).toEqual(['a', ['b', 'c'], 'd', 'e', 'f']);
    const first = groupIdOf(store, 'b');

    store.groupWithNext({ docId: 'doc-1', blockId: idOf('c') });
    store.groupWithNext({ docId: 'doc-1', blockId: idOf('a') });
    expect(layout(store)).toEqual([['a', 'b', 'c', 'd'], 'e', 'f']);
    expect(groupIdOf(store, 'a')).toBe(first);

    store.groupWithNext({ docId: 'doc-1', blockId: idOf('e') });
    store.groupWithNext({ docId: 'doc-1', blockId: idOf('d') });
    expect(layout(store)).toEqual([['a', 'b', 'c', 'd', 'e', 'f']]);
    // Two groups merged: the upper one's id is kept.
    expect(groupIdOf(store, 'f')).toBe(first);

    await store.flushSaves();
    expect(docRows(storedWorkspace(storage).docs[0]?.blocks ?? [])).toHaveLength(1);
  });

  it('refuses to group the last block, or two blocks already in one group', () => {
    const { store, idOf } = storeOf(['a', 'b']);
    expect(() => store.groupWithNext({ docId: 'doc-1', blockId: idOf('b') })).toThrow(
      'the last block has no block below it to group with',
    );
    store.groupWithNext({ docId: 'doc-1', blockId: idOf('a') });
    expect(() => store.groupWithNext({ docId: 'doc-1', blockId: idOf('a') })).toThrow('already in one group');
  });

  it('moves a block in no group past a whole group, never into it', () => {
    const { store, idOf } = storeOf(['a', 'b', 'c', 'd']);
    store.groupWithNext({ docId: 'doc-1', blockId: idOf('b') });

    store.moveBlock({ docId: 'doc-1', blockId: idOf('a'), direction: 'down' });
    expect(layout(store)).toEqual([['b', 'c'], 'a', 'd']);
    store.moveBlock({ docId: 'doc-1', blockId: idOf('d'), direction: 'up' });
    store.moveBlock({ docId: 'doc-1', blockId: idOf('d'), direction: 'up' });
    expect(layout(store)).toEqual(['d', ['b', 'c'], 'a']);
  });

  it('moves a block in a group only inside it', () => {
    const { store, idOf } = storeOf(['a', 'b', 'c', 'd']);
    store.groupWithNext({ docId: 'doc-1', blockId: idOf('b') });

    store.moveBlock({ docId: 'doc-1', blockId: idOf('c'), direction: 'up' });
    expect(layout(store)).toEqual(['a', ['c', 'b'], 'd']);
    expect(() => store.moveBlock({ docId: 'doc-1', blockId: idOf('c'), direction: 'up' })).toThrow(
      'cannot move up out of its group',
    );
    expect(() => store.moveBlock({ docId: 'doc-1', blockId: idOf('b'), direction: 'down' })).toThrow(
      'cannot move down out of its group',
    );
  });

  it('moves a whole group past a block or past another whole group', () => {
    const { store, idOf } = storeOf(['a', 'b', 'c', 'd', 'e']);
    store.groupWithNext({ docId: 'doc-1', blockId: idOf('a') });
    store.groupWithNext({ docId: 'doc-1', blockId: idOf('d') });
    const top = groupIdOf(store, 'a');
    const bottom = groupIdOf(store, 'd');

    store.moveGroup({ docId: 'doc-1', groupId: top, direction: 'down' });
    expect(layout(store)).toEqual(['c', ['a', 'b'], ['d', 'e']]);
    store.moveGroup({ docId: 'doc-1', groupId: bottom, direction: 'up' });
    expect(layout(store)).toEqual(['c', ['d', 'e'], ['a', 'b']]);
    expect(() => store.moveGroup({ docId: 'doc-1', groupId: top, direction: 'down' })).toThrow('nothing is below it');
  });

  it('ungroups in place, and a block inserted inside a group joins it', () => {
    const { store, idOf } = storeOf(['a', 'b', 'c']);
    store.groupWithNext({ docId: 'doc-1', blockId: idOf('a') });

    store.insertTextBlockAfter({ docId: 'doc-1', afterBlockId: idOf('a'), markdown: 'new' });
    store.insertTextBlockAfter({ docId: 'doc-1', afterBlockId: idOf('c'), markdown: 'loose' });
    expect(layout(store)).toEqual([['a', 'new', 'b'], 'c', 'loose']);

    store.ungroup({ docId: 'doc-1', groupId: groupIdOf(store, 'a') });
    expect(layout(store)).toEqual(['a', 'new', 'b', 'c', 'loose']);
  });

  it('undoes a deleted block back into its group, also at the end of it', () => {
    const { store, idOf } = storeOf(['a', 'b', 'c', 'd', 'e']);
    store.groupWithNext({ docId: 'doc-1', blockId: idOf('a') });
    store.groupWithNext({ docId: 'doc-1', blockId: idOf('b') });

    for (const text of ['b', 'c']) {
      store.deleteBlock({ docId: 'doc-1', blockId: idOf(text) });
      store.undo();
      expect(layout(store)).toEqual([['a', 'b', 'c'], 'd', 'e']);
    }
  });
});

describe('blocks side by side', () => {
  /** Each row in order: `a+b`, a group on a line of its own as the list of its rows (see `drawnRows`). */
  function layout(store: WorkspaceStore): (string | string[])[] {
    return drawnRows(store.activeDoc().blocks, '+');
  }

  function storeOf(texts: string[]): { store: WorkspaceStore; storage: MemoryStorage; idOf: (text: string) => string } {
    const storage = new MemoryStorage();
    const { store } = storeWith(storage, workspaceWithOneDoc());
    for (const text of texts) store.appendTextBlock({ docId: 'doc-1', markdown: text });
    const idOf = (text: string): string => {
      const block = store.activeDoc().blocks.find((candidate) => candidate.markdown === text);
      if (block === undefined) throw new Error(`no block "${text}"`);
      return block.id;
    };
    return { store, storage, idOf };
  }

  function besides(store: WorkspaceStore): boolean[] {
    return store.activeDoc().blocks.map((block) => block.beside);
  }

  it('puts a block beside the one before it, and back below it, the rest of its row staying beside it', async () => {
    const { store, storage, idOf } = storeOf(['a', 'b', 'c', 'd']);

    store.setBeside({ docId: 'doc-1', blockId: idOf('b'), beside: true });
    expect(layout(store)).toEqual(['a+b', 'c', 'd']);
    store.setBeside({ docId: 'doc-1', blockId: idOf('c'), beside: true });
    expect(layout(store)).toEqual(['a+b+c', 'd']);
    store.setBeside({ docId: 'doc-1', blockId: idOf('b'), beside: false });
    expect(layout(store)).toEqual(['a', 'b+c', 'd']);

    await store.flushSaves();
    expect(storedWorkspace(storage).docs[0]?.blocks.map((block) => block.beside)).toEqual([false, false, true, false]);
  });

  it('refuses to put the first block beside anything, or the first block of a group on its own', () => {
    const { store, idOf } = storeOf(['a', 'b', 'c', 'd']);
    expect(() => store.setBeside({ docId: 'doc-1', blockId: idOf('a'), beside: true })).toThrow(
      'the first block has no block before it to sit beside',
    );
    store.groupWithNext({ docId: 'doc-1', blockId: idOf('b') });
    for (const beside of [true, false]) {
      expect(() => store.setBeside({ docId: 'doc-1', blockId: idOf('b'), beside })).toThrow(
        'the first block of a group starts its first row: put the whole group beside or below instead',
      );
    }
    store.setBeside({ docId: 'doc-1', blockId: idOf('c'), beside: true });
    expect(layout(store)).toEqual(['a', ['b+c'], 'd']);
  });

  it('moves a block left and right along its row, the row starting with whichever block is first', () => {
    const { store, idOf } = storeOf(['a', 'b', 'c', 'd']);
    store.setBeside({ docId: 'doc-1', blockId: idOf('b'), beside: true });
    store.setBeside({ docId: 'doc-1', blockId: idOf('c'), beside: true });

    store.moveBlock({ docId: 'doc-1', blockId: idOf('c'), direction: 'left' });
    expect(layout(store)).toEqual(['a+c+b', 'd']);
    store.moveBlock({ docId: 'doc-1', blockId: idOf('a'), direction: 'right' });
    expect(layout(store)).toEqual(['c+a+b', 'd']);
    expect(besides(store)).toEqual([false, true, true, false]);

    expect(() => store.moveBlock({ docId: 'doc-1', blockId: idOf('c'), direction: 'left' })).toThrow(
      'cannot move left out of its row',
    );
    expect(() => store.moveBlock({ docId: 'doc-1', blockId: idOf('b'), direction: 'right' })).toThrow(
      'cannot move right out of its row',
    );
    expect(() => store.moveBlock({ docId: 'doc-1', blockId: idOf('d'), direction: 'left' })).toThrow(
      'cannot move left out of its row',
    );
  });

  it('moves a whole row up and down past whole rows and groups', () => {
    const { store, idOf } = storeOf(['a', 'b', 'c', 'd', 'e']);
    store.setBeside({ docId: 'doc-1', blockId: idOf('b'), beside: true });
    store.groupWithNext({ docId: 'doc-1', blockId: idOf('d') });
    expect(layout(store)).toEqual(['a+b', 'c', ['d', 'e']]);

    store.moveBlock({ docId: 'doc-1', blockId: idOf('b'), direction: 'down' });
    expect(layout(store)).toEqual(['c', 'a+b', ['d', 'e']]);
    store.moveBlock({ docId: 'doc-1', blockId: idOf('a'), direction: 'down' });
    expect(layout(store)).toEqual(['c', ['d', 'e'], 'a+b']);
    store.moveBlock({ docId: 'doc-1', blockId: idOf('c'), direction: 'down' });
    expect(layout(store)).toEqual([['d', 'e'], 'c', 'a+b']);
  });

  it('moves a row inside its group past the rows next to it, never out of it, and keeps rows when ungrouped', () => {
    const { store, idOf } = storeOf(['a', 'b', 'c', 'd']);
    for (const text of ['a', 'b', 'c']) store.groupWithNext({ docId: 'doc-1', blockId: idOf(text) });
    store.setBeside({ docId: 'doc-1', blockId: idOf('c'), beside: true });
    expect(layout(store)).toEqual([['a', 'b+c', 'd']]);

    store.moveBlock({ docId: 'doc-1', blockId: idOf('c'), direction: 'up' });
    expect(layout(store)).toEqual([['b+c', 'a', 'd']]);
    expect(() => store.moveBlock({ docId: 'doc-1', blockId: idOf('b'), direction: 'up' })).toThrow(
      'cannot move up out of its group',
    );
    store.moveBlock({ docId: 'doc-1', blockId: idOf('d'), direction: 'up' });
    store.moveBlock({ docId: 'doc-1', blockId: idOf('d'), direction: 'up' });
    expect(layout(store)).toEqual([['d', 'b+c', 'a']]);

    const groupId = store.activeDoc().blocks[0]?.groupId;
    if (groupId === null || groupId === undefined) throw new Error('the blocks are in no group');
    store.ungroup({ docId: 'doc-1', groupId });
    expect(layout(store)).toEqual(['d', 'b+c', 'a']);
  });

  it('groups from the last block of a row, never from inside it', () => {
    const { store, idOf } = storeOf(['a', 'b', 'c']);
    store.setBeside({ docId: 'doc-1', blockId: idOf('b'), beside: true });
    expect(() => store.groupWithNext({ docId: 'doc-1', blockId: idOf('a') })).toThrow(
      "sits in a row with the block after it: group from the row's last block",
    );
    store.groupWithNext({ docId: 'doc-1', blockId: idOf('b') });
    expect(layout(store)).toEqual([['a+b', 'c']]);
  });

  it('inserts a new block below the whole row, in the row\'s group', () => {
    const { store, idOf } = storeOf(['a', 'b', 'c']);
    store.setBeside({ docId: 'doc-1', blockId: idOf('b'), beside: true });
    store.insertTextBlockAfter({ docId: 'doc-1', afterBlockId: idOf('a'), markdown: 'n' });
    expect(layout(store)).toEqual(['a+b', 'n', 'c']);
  });

  it('lets the next block start the rest of a row whose first block is deleted, and Undo puts both back', () => {
    const { store, idOf } = storeOf(['z', 'a', 'b', 'c', 'd']);
    store.setBeside({ docId: 'doc-1', blockId: idOf('b'), beside: true });
    store.setBeside({ docId: 'doc-1', blockId: idOf('c'), beside: true });

    store.deleteBlock({ docId: 'doc-1', blockId: idOf('a') });
    expect(layout(store)).toEqual(['z', 'b+c', 'd']);
    store.undo();
    expect(layout(store)).toEqual(['z', 'a+b+c', 'd']);

    store.deleteBlock({ docId: 'doc-1', blockId: idOf('b') });
    expect(layout(store)).toEqual(['z', 'a+c', 'd']);
    store.undo();
    expect(layout(store)).toEqual(['z', 'a+b+c', 'd']);
  });
});

/**
 * Whole groups in rows of the document, beside blocks in no group or other groups. Rows are drawn as in
 * `drawnRows`: a group beside something as `(row / row)`.
 */
describe('groups side by side', () => {
  function layout(store: WorkspaceStore): (string | string[])[] {
    return drawnRows(store.activeDoc().blocks, '+');
  }

  /** A store whose one document holds these blocks, in this order, `groups` grouped from their first text. */
  function storeOf(input: { texts: string[]; groups: string[][] }): {
    store: WorkspaceStore;
    storage: MemoryStorage;
    idOf: (text: string) => string;
    groupOf: (text: string) => string;
  } {
    const storage = new MemoryStorage();
    const { store } = storeWith(storage, workspaceWithOneDoc());
    for (const text of input.texts) store.appendTextBlock({ docId: 'doc-1', markdown: text });
    const blockOf = (text: string): Block => {
      const block = store.activeDoc().blocks.find((candidate) => candidate.markdown === text);
      if (block === undefined) throw new Error(`no block "${text}"`);
      return block;
    };
    const idOf = (text: string): string => blockOf(text).id;
    for (const group of input.groups) {
      for (const text of group.slice(0, -1)) store.groupWithNext({ docId: 'doc-1', blockId: idOf(text) });
    }
    const groupOf = (text: string): string => {
      const groupId = blockOf(text).groupId;
      if (groupId === null) throw new Error(`block "${text}" is in no group`);
      return groupId;
    };
    return { store, storage, idOf, groupOf };
  }

  it('puts a whole group beside a group or a block before it, and back below it, and saves where it stands', async () => {
    const { store, storage, groupOf } = storeOf({ texts: ['a', 'b', 'c', 'd', 'e'], groups: [['b', 'c'], ['d', 'e']] });
    expect(layout(store)).toEqual(['a', ['b', 'c'], ['d', 'e']]);

    store.setGroupBeside({ docId: 'doc-1', groupId: groupOf('d'), beside: true });
    expect(layout(store)).toEqual(['a', '(b / c)+(d / e)']);
    store.setGroupBeside({ docId: 'doc-1', groupId: groupOf('b'), beside: true });
    expect(layout(store)).toEqual(['a+(b / c)+(d / e)']);
    store.setGroupBeside({ docId: 'doc-1', groupId: groupOf('b'), beside: false });
    expect(layout(store)).toEqual(['a', '(b / c)+(d / e)']);

    await store.flushSaves();
    expect(storedWorkspace(storage).docs[0]?.blocks.map((block) => block.beside)).toEqual([false, false, false, true, false]);
    store.undo();
    store.undo();
    store.undo();
    expect(layout(store)).toEqual(['a', ['b', 'c'], ['d', 'e']]);
  });

  it('refuses to put a group beside nothing, and puts a block in no group beside a whole group', () => {
    const { store, idOf, groupOf } = storeOf({ texts: ['a', 'b', 'c'], groups: [['a', 'b']] });
    expect(() => store.setGroupBeside({ docId: 'doc-1', groupId: groupOf('a'), beside: true })).toThrow(
      'the first group has nothing before it to sit beside',
    );
    store.setBeside({ docId: 'doc-1', blockId: idOf('c'), beside: true });
    expect(layout(store)).toEqual(['(a / b)+c']);
  });

  it('moves a group or a block in no group left and right along its row, keeping each group whole', () => {
    const { store, idOf, groupOf } = storeOf({ texts: ['a', 'b', 'c', 'd', 'e'], groups: [['a', 'b'], ['d', 'e']] });
    store.setBeside({ docId: 'doc-1', blockId: idOf('c'), beside: true });
    store.setGroupBeside({ docId: 'doc-1', groupId: groupOf('d'), beside: true });
    expect(layout(store)).toEqual(['(a / b)+c+(d / e)']);

    store.moveGroup({ docId: 'doc-1', groupId: groupOf('a'), direction: 'right' });
    expect(layout(store)).toEqual(['c+(a / b)+(d / e)']);
    store.moveBlock({ docId: 'doc-1', blockId: idOf('c'), direction: 'right' });
    expect(layout(store)).toEqual(['(a / b)+c+(d / e)']);
    store.moveGroup({ docId: 'doc-1', groupId: groupOf('d'), direction: 'left' });
    expect(layout(store)).toEqual(['(a / b)+(d / e)+c']);
    expect(store.activeDoc().blocks.map((block) => block.beside)).toEqual([false, false, true, false, true]);

    expect(() => store.moveGroup({ docId: 'doc-1', groupId: groupOf('a'), direction: 'left' })).toThrow(
      'cannot move left out of its row',
    );
    expect(() => store.moveBlock({ docId: 'doc-1', blockId: idOf('c'), direction: 'right' })).toThrow(
      'cannot move right out of its row',
    );
  });

  it('moves a row that holds groups up and down as one, from a group or from a block of the row', () => {
    const { store, idOf, groupOf } = storeOf({ texts: ['x', 'a', 'b', 'c', 'd', 'y'], groups: [['a', 'b'], ['c', 'd']] });
    store.setGroupBeside({ docId: 'doc-1', groupId: groupOf('c'), beside: true });
    expect(layout(store)).toEqual(['x', '(a / b)+(c / d)', 'y']);

    store.moveGroup({ docId: 'doc-1', groupId: groupOf('c'), direction: 'up' });
    expect(layout(store)).toEqual(['(a / b)+(c / d)', 'x', 'y']);
    store.setBeside({ docId: 'doc-1', blockId: idOf('x'), beside: true });
    store.moveBlock({ docId: 'doc-1', blockId: idOf('y'), direction: 'up' });
    expect(layout(store)).toEqual(['y', '(a / b)+(c / d)+x']);
    store.moveBlock({ docId: 'doc-1', blockId: idOf('x'), direction: 'up' });
    expect(layout(store)).toEqual(['(a / b)+(c / d)+x', 'y']);
  });

  it('keeps a group where it stands when its first block moves inside it, is deleted or is split', () => {
    const { store, idOf, groupOf } = storeOf({ texts: ['x', 'a', 'b', 'c'], groups: [['a', 'b', 'c']] });
    store.setBeside({ docId: 'doc-1', blockId: idOf('b'), beside: true });
    store.setGroupBeside({ docId: 'doc-1', groupId: groupOf('a'), beside: true });
    expect(layout(store)).toEqual(['x+(a+b / c)']);

    store.moveBlock({ docId: 'doc-1', blockId: idOf('b'), direction: 'left' });
    expect(layout(store)).toEqual(['x+(b+a / c)']);
    store.moveBlock({ docId: 'doc-1', blockId: idOf('c'), direction: 'up' });
    expect(layout(store)).toEqual(['x+(c / b+a)']);
    store.deleteBlock({ docId: 'doc-1', blockId: idOf('c') });
    expect(layout(store)).toEqual(['x+(b+a)']);
    store.setBeside({ docId: 'doc-1', blockId: idOf('a'), beside: false });
    store.splitBlock({ docId: 'doc-1', blockId: idOf('b'), pieces: ['p', 'q'] });
    expect(layout(store)).toEqual(['x+(p / q / a)']);

    for (let step = 0; step < 5; step++) store.undo();
    expect(layout(store)).toEqual(['x+(a+b / c)']);
  });

  it('moves a block left and right inside a later row of its group, never into the row above', () => {
    const { store, idOf, groupOf } = storeOf({ texts: ['c', 'a', 'b'], groups: [['c', 'a', 'b']] });
    store.setBeside({ docId: 'doc-1', blockId: idOf('b'), beside: true });
    expect(layout(store)).toEqual([['c', 'a+b']]);

    store.moveBlock({ docId: 'doc-1', blockId: idOf('b'), direction: 'left' });
    expect(layout(store)).toEqual([['c', 'b+a']]);
    store.moveBlock({ docId: 'doc-1', blockId: idOf('b'), direction: 'right' });
    expect(layout(store)).toEqual([['c', 'a+b']]);
    expect(groupOf('b')).toBe(groupOf('c'));
  });

  it('leaves what stood beside a group beside it when the group\'s last block is deleted', () => {
    const { store, idOf, groupOf } = storeOf({ texts: ['a', 'b', 'c'], groups: [['a', 'b']] });
    store.setBeside({ docId: 'doc-1', blockId: idOf('c'), beside: true });
    store.deleteBlock({ docId: 'doc-1', blockId: idOf('b') });
    expect(layout(store)).toEqual(['(a)+c']);
    store.deleteBlock({ docId: 'doc-1', blockId: idOf('a') });
    expect(layout(store)).toEqual(['c']);
    expect(() => groupOf('c')).toThrow('in no group');
  });

  it('ungroups a group that stood beside something onto lines of its own, keeping its rows', () => {
    const { store, idOf, groupOf } = storeOf({ texts: ['x', 'a', 'b', 'c', 'y', 'z'], groups: [['a', 'b', 'c']] });
    store.setBeside({ docId: 'doc-1', blockId: idOf('b'), beside: true });
    store.setGroupBeside({ docId: 'doc-1', groupId: groupOf('a'), beside: true });
    store.setBeside({ docId: 'doc-1', blockId: idOf('y'), beside: true });
    store.setBeside({ docId: 'doc-1', blockId: idOf('z'), beside: true });
    expect(layout(store)).toEqual(['x+(a+b / c)+y+z']);

    store.ungroup({ docId: 'doc-1', groupId: groupOf('a') });
    expect(layout(store)).toEqual(['x', 'a+b', 'c', 'y+z']);
  });

  it('groups nothing into a group from a row that holds a group beside something', () => {
    const { store, idOf, groupOf } = storeOf({ texts: ['z', 'a', 'b', 'c', 'd'], groups: [['a', 'b']] });
    store.setBeside({ docId: 'doc-1', blockId: idOf('c'), beside: true });
    expect(layout(store)).toEqual(['z', '(a / b)+c', 'd']);

    for (const text of ['b', 'c']) {
      expect(() => store.groupWithNext({ docId: 'doc-1', blockId: idOf(text) })).toThrow(
        'a row that holds a group beside something else cannot be grouped: a group cannot go inside a group',
      );
    }
    expect(() => store.groupWithNext({ docId: 'doc-1', blockId: idOf('z') })).toThrow(
      'the row below holds a group beside something else: a group cannot go inside a group',
    );
    store.setBeside({ docId: 'doc-1', blockId: idOf('c'), beside: false });
    store.groupWithNext({ docId: 'doc-1', blockId: idOf('b') });
    expect(layout(store)).toEqual(['z', ['a', 'b', 'c'], 'd']);
    expect(groupOf('c')).toBe(groupOf('a'));
  });

  it('inserts a new block below the whole row of the document, or inside a group below the group\'s row', () => {
    const { store, idOf, groupOf } = storeOf({ texts: ['x', 'a', 'b'], groups: [['a', 'b']] });
    store.setGroupBeside({ docId: 'doc-1', groupId: groupOf('a'), beside: true });
    store.insertTextBlockAfter({ docId: 'doc-1', afterBlockId: idOf('x'), markdown: 'n' });
    expect(layout(store)).toEqual(['x+(a / b)', 'n']);
    store.insertTextBlockAfter({ docId: 'doc-1', afterBlockId: idOf('a'), markdown: 'm' });
    expect(layout(store)).toEqual(['x+(a / m / b)', 'n']);
  });

  it('splits only a block that stands alone on its line', () => {
    const { store, idOf, groupOf } = storeOf({ texts: ['x', 'a', 'b'], groups: [['a', 'b']] });
    store.setGroupBeside({ docId: 'doc-1', groupId: groupOf('a'), beside: true });
    expect(() => store.splitBlock({ docId: 'doc-1', blockId: idOf('x'), pieces: ['p', 'q'] })).toThrow('shares its line');
    store.splitBlock({ docId: 'doc-1', blockId: idOf('b'), pieces: ['p', 'q'] });
    expect(layout(store)).toEqual(['x+(a / p / q)']);
  });
});

/** Blocks are named by their Markdown; a group is a list, a row is joined with `|` (see `drawnRows`). */
describe('splitting a block', () => {
  function layout(store: WorkspaceStore): (string | string[])[] {
    return drawnRows(store.activeDoc().blocks, '|');
  }

  function storeOf(texts: string[]): { store: WorkspaceStore; storage: MemoryStorage; log: Recorder; idOf: (text: string) => string } {
    const storage = new MemoryStorage();
    const { store, log } = storeWith(storage, workspaceWithOneDoc());
    for (const text of texts) store.appendTextBlock({ docId: 'doc-1', markdown: text });
    const idOf = (text: string): string => {
      const block = store.activeDoc().blocks.find((candidate) => candidate.markdown === text);
      if (block === undefined) throw new Error(`no block "${text}"`);
      return block.id;
    };
    return { store, storage, log, idOf };
  }

  it('puts the pieces in its place as blocks of their own, saves them, and Undo puts the block back', async () => {
    const { store, storage, log, idOf } = storeOf(['a', 'long', 'z']);
    const before = JSON.parse(JSON.stringify(store.activeDoc().blocks)) as unknown;

    store.splitBlock({ docId: 'doc-1', blockId: idOf('long'), pieces: ['p', 'q', 'r'] });
    expect(layout(store)).toEqual(['a', 'p', 'q', 'r', 'z']);
    expect(log.events.at(-1)).toEqual({ kind: 'blocks', docId: 'doc-1', flashBlockIds: ['p', 'q', 'r'].map(idOf) });
    await store.flushSaves();
    expect(storedWorkspace(storage).docs[0]?.blocks.map((block) => block.markdown)).toEqual(['a', 'p', 'q', 'r', 'z']);

    store.undo();
    expect(store.activeDoc().blocks).toEqual(before);
    await store.flushSaves();
    expect(storedWorkspace(storage).docs[0]?.blocks).toEqual(before);
  });

  it('gives every piece the origin of the clip, whose id stays in the document so it is not delivered again', async () => {
    const storage = new MemoryStorage();
    const { store } = storeWith(storage, workspaceWithOneDoc());
    const delivered = clip({ id: 'clip-a', markdown: 'long', capturedAt: '2026-03-01T10:00:00.000Z', sequence: 0 });
    storage.deliverClips([delivered]);
    // Its key survives the round, as when the editor tab goes away before removing it.
    storage.failRemoveWith = 'no';
    await store.consumeClips();
    store.splitBlock({ docId: 'doc-1', blockId: 'clip-a', pieces: ['p', 'q'] });
    expect(store.activeDoc().blocks.map((block) => block.origin)).toEqual([delivered.origin, delivered.origin]);

    await store.consumeClips();
    expect(layout(store)).toEqual(['p', 'q']);
  });

  it('leaves the pieces to be grouped as one likes, also after splitting one again', () => {
    const { store, idOf } = storeOf(['long']);
    store.splitBlock({ docId: 'doc-1', blockId: idOf('long'), pieces: ['p', 'q', 'r', 's'] });
    store.groupWithNext({ docId: 'doc-1', blockId: idOf('q') });
    expect(layout(store)).toEqual(['p', ['q', 'r'], 's']);
    store.splitBlock({ docId: 'doc-1', blockId: idOf('p'), pieces: ['t', 'u'] });
    store.groupWithNext({ docId: 'doc-1', blockId: idOf('t') });
    expect(layout(store)).toEqual([['t', 'u'], ['q', 'r'], 's']);
  });

  it('keeps the pieces of a grouped block in its group, where a piece can be split again', () => {
    const { store, idOf } = storeOf(['a', 'b', 'c']);
    store.groupWithNext({ docId: 'doc-1', blockId: idOf('a') });
    store.splitBlock({ docId: 'doc-1', blockId: idOf('b'), pieces: ['p', 'q'] });
    store.splitBlock({ docId: 'doc-1', blockId: idOf('q'), pieces: ['r', 's'] });
    expect(layout(store)).toEqual([['a', 'p', 'r', 's'], 'c']);

    store.undo();
    expect(layout(store)).toEqual([['a', 'p', 'q'], 'c']);
    store.undo();
    expect(layout(store)).toEqual([['a', 'b'], 'c']);
  });

  it('refuses a block in a row, and a split into one piece', () => {
    const { store, idOf } = storeOf(['a', 'b', 'c']);
    store.setBeside({ docId: 'doc-1', blockId: idOf('b'), beside: true });
    for (const text of ['a', 'b']) {
      expect(() => store.splitBlock({ docId: 'doc-1', blockId: idOf(text), pieces: ['p', 'q'] })).toThrow('shares its line');
    }
    expect(() => store.splitBlock({ docId: 'doc-1', blockId: idOf('c'), pieces: ['c'] })).toThrow('nothing to split');
    expect(layout(store)).toEqual(['a|b', 'c']);
  });
});

describe('reading a stored workspace with groups', () => {
  const origin = { kind: 'manual', createdAt: '2026-03-01T09:00:00.000Z' };
  function stored(version: number, blocks: Record<string, unknown>[]): unknown {
    return {
      format: WORKSPACE_FORMAT,
      version,
      docs: [{ id: 'd', title: 'T', blocks, createdAt: origin.createdAt, updatedAt: origin.createdAt }],
      activeDocId: 'd',
    };
  }

  it('reads a workspace from before groups with every block in no group, as the current version', () => {
    const workspace = parseWorkspace(stored(1, [{ id: 'b1', markdown: 'x', origin }, { id: 'b2', markdown: 'y', origin }]));
    expect(workspace.version).toBe(WORKSPACE_VERSION);
    expect(workspace.docs[0]?.blocks.map((block) => block.groupId)).toEqual([null, null]);
  });

  it('wants groupId on every block from version 2 on, and beside from version 3, and only there', () => {
    expect(() => parseWorkspace(stored(WORKSPACE_VERSION, [{ id: 'b1', markdown: 'x', origin, beside: false }]))).toThrow(
      '$.docs[0].blocks[0]: missing key "groupId"',
    );
    expect(() => parseWorkspace(stored(WORKSPACE_VERSION, [{ id: 'b1', markdown: 'x', origin, groupId: null }]))).toThrow(
      '$.docs[0].blocks[0]: missing key "beside"',
    );
    expect(() => parseWorkspace(stored(2, [{ id: 'b1', markdown: 'x', origin, groupId: null, beside: false }]))).toThrow(
      '$.docs[0].blocks[0]: unknown key "beside"',
    );
    expect(() => parseWorkspace(stored(1, [{ id: 'b1', markdown: 'x', origin, groupId: null }]))).toThrow(
      '$.docs[0].blocks[0]: unknown key "groupId"',
    );
    expect(() =>
      parseWorkspace(stored(WORKSPACE_VERSION, [{ id: 'b1', markdown: 'x', origin, groupId: '', beside: false }])),
    ).toThrow('$.docs[0].blocks[0].groupId: expected a non-empty string');
    expect(() =>
      parseWorkspace(stored(WORKSPACE_VERSION, [{ id: 'b1', markdown: 'x', origin, groupId: null, beside: 'yes' }])),
    ).toThrow('$.docs[0].blocks[0].beside: expected true or false');
  });

  it('reads a workspace from before rows with every block on a line of its own, groups kept', () => {
    const workspace = parseWorkspace(
      stored(2, [
        { id: 'b1', markdown: 'x', origin, groupId: 'g' },
        { id: 'b2', markdown: 'y', origin, groupId: 'g' },
      ]),
    );
    expect(workspace.version).toBe(WORKSPACE_VERSION);
    expect(workspace.docs[0]?.blocks.map((block) => [block.groupId, block.beside])).toEqual([
      ['g', false],
      ['g', false],
    ]);
  });

  it('refuses a first block beside nothing, and reads blocks and whole groups beside one another', () => {
    const block = (id: string, groupId: string | null, beside: boolean): Record<string, unknown> => ({
      id,
      markdown: id,
      origin,
      groupId,
      beside,
    });
    expect(() => parseWorkspace(stored(WORKSPACE_VERSION, [block('b1', null, true)]))).toThrow(
      '$.docs[0].blocks[0].beside: the first block has no block before it to sit beside',
    );
    const read = parseWorkspace(
      stored(WORKSPACE_VERSION, [
        block('b1', null, false),
        block('b2', 'g', true),
        block('b3', 'g', true),
        block('b4', 'g', false),
        block('b5', 'h', true),
        block('b6', null, true),
      ]),
    );
    expect(drawnRows(read.docs[0]?.blocks ?? [], '+')).toEqual(['b1+(b2+b3 / b4)+(b5)+b6']);
  });

  it('reads a workspace from before groups sat side by side as it was, as the current version', () => {
    const blocks = [
      { id: 'b1', markdown: 'x', origin, groupId: 'g', beside: false },
      { id: 'b2', markdown: 'y', origin, groupId: 'g', beside: true },
      { id: 'b3', markdown: 'z', origin, groupId: null, beside: false },
    ];
    const workspace = parseWorkspace(stored(3, blocks));
    expect(workspace.version).toBe(WORKSPACE_VERSION);
    expect(workspace.docs[0]?.blocks).toEqual(blocks);
  });

  it('refuses a group whose blocks do not follow one another', () => {
    const block = (id: string, groupId: string | null): Record<string, unknown> => ({ id, markdown: id, origin, groupId, beside: false });
    expect(() => parseWorkspace(stored(WORKSPACE_VERSION, [block('b1', 'g'), block('b2', null), block('b3', 'g')]))).toThrow(
      '$.docs[0].blocks[2].groupId: group "g" is split: its blocks have to follow one another',
    );
    expect(parseWorkspace(stored(WORKSPACE_VERSION, [block('b1', 'g'), block('b2', 'g'), block('b3', null)])).docs[0]?.blocks).toHaveLength(3);
  });
});

describe('messagePreview', () => {
  it('flattens markdown into one short line', () => {
    expect(messagePreview('## Title\n\nSome **bold** text', 60)).toBe('Title Some bold text');
  });

  it('keeps link text and drops the target', () => {
    expect(messagePreview('see [the paper](https://example.com/a.pdf) for more', 60)).toBe(
      'see the paper for more',
    );
  });

  it('truncates with an ellipsis', () => {
    expect(messagePreview('abcdefghij klmnop', 10)).toBe('abcdefghij…');
  });

  it('survives a message that is only a code fence', () => {
    expect(messagePreview('```python\nprint(1)\n```', 40)).toBe('print(1)');
  });

  /** Raw TeX is unreadable in a one-line row: `The stored energy $E = \tf…` says nothing. */
  it('replaces math with an ellipsis instead of showing its TeX', () => {
    expect(messagePreview('The stored energy $E = \\tfrac{1}{2} I \\omega^2$ is conserved', 60)).toBe(
      'The stored energy … is conserved',
    );
    expect(messagePreview('Energy:\n\n$$E_{\\text{tot}} = \\frac{1}{2} I \\omega^2$$', 60)).toBe('Energy: …');
    expect(messagePreview('$$x$$', 60)).toBe('…');
  });

  it('leaves a lone dollar sign alone', () => {
    expect(messagePreview('it costs $5 and then $10', 60)).toBe('it costs $5 and then $10');
  });
});
