// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';

import type { HistoryLimits } from '../src/editor/history';
import { History, changedBlockIds } from '../src/editor/history';
import type { EditorStorage } from '../src/editor/storage';
import type { StoreEvent, TextChange } from '../src/editor/workspaceStore';
import { WorkspaceStore } from '../src/editor/workspaceStore';
import type { Block, Clip, Doc, Workspace } from '../src/model';
import {
  FIRST_RUN_SHORTCUTS,
  WORKSPACE_FORMAT,
  WORKSPACE_VERSION,
  parseShortcuts,
  parseWorkspace,
} from '../src/model';
import { CLIP_KEY_PREFIX } from '../src/protocol';
import { mergeWorkspaces } from '../src/transfer/importFile';

const AT = '2026-03-01T09:00:00.000Z';
const LIMITS: HistoryLimits = { steps: 100, characters: 1_000_000, burstPauseMs: 1000 };
const TYPED: TextChange = { label: 'typing', burst: 'typing' };

function block(id: string, markdown: string): Block {
  return { id, markdown, origin: { kind: 'manual', createdAt: AT }, groupId: null, beside: false };
}

function doc(id: string, blocks: Block[]): Doc {
  return { id, title: id, blocks, createdAt: AT, updatedAt: AT };
}

function workspace(docs: Doc[]): Workspace {
  return { format: WORKSPACE_FORMAT, version: WORKSPACE_VERSION, docs, activeDocId: String(docs[0]?.id) };
}

/** A store over storage that only holds clips, with a clock the test moves. */
function storeOf(input: { workspace: Workspace; limits: HistoryLimits; clips: Clip[] }) {
  const items: Record<string, unknown> = Object.fromEntries(input.clips.map((clip) => [`${CLIP_KEY_PREFIX}${clip.id}`, clip]));
  const storage: EditorStorage = {
    readAll: () => Promise.resolve({ ...items }),
    readKeys: () => Promise.reject(new Error('not used here')),
    write: () => Promise.resolve(),
    removeKeys: (keys) => {
      for (const key of keys) delete items[key];
      return Promise.resolve();
    },
    watchIncomingClips: () => undefined,
  };
  const clock = { ms: Date.parse(AT) };
  const events: StoreEvent[] = [];
  let made = 0;
  const store = new WorkspaceStore({
    storage,
    workspace: input.workspace,
    makeId: () => {
      made += 1;
      return `made-${String(made)}`;
    },
    now: () => new Date(clock.ms).toISOString(),
    typingSaveDelayMs: 0,
    historyLimits: input.limits,
    onChange: (event) => events.push(event),
    onError: (message) => {
      throw new Error(message);
    },
    onNotice: () => undefined,
  });
  return { store, clock, events };
}

/** The documents without their stamps, which an undo moves forward like any other change. */
function content(value: Workspace): unknown {
  return value.docs.map((each) => ({ id: each.id, title: each.title, blocks: each.blocks }));
}

function textOf(store: WorkspaceStore): string[] {
  return store.activeDoc().blocks.map((each) => each.markdown);
}

describe('the undo history', () => {
  it('joins typing without a pause into one step, and starts a new one after a pause, an undo or another change', () => {
    const { store, clock } = storeOf({ workspace: workspace([doc('d', [block('a', ''), block('b', '')])]), limits: LIMITS, clips: [] });
    const type = (blockId: string, markdown: string): void => {
      clock.ms += 1000;
      store.setBlockMarkdown({ docId: 'd', blockId, markdown, change: TYPED });
    };
    type('a', 'o');
    type('a', 'on');
    clock.ms += 1;
    type('a', 'one');
    type('b', 'two');
    expect(store.nextSteps()).toEqual({ undo: 'typing', redo: null });

    const seen = [textOf(store)];
    for (let step = 0; step < 3; step++) {
      store.undo();
      seen.push(textOf(store));
    }
    expect(seen).toEqual([['one', 'two'], ['one', ''], ['on', ''], ['', '']]);
    expect(store.nextSteps()).toEqual({ undo: null, redo: 'typing' });

    // Typing on right after a redo does not become part of the step that was done again.
    store.redo();
    type('b', 'x');
    store.undo();
    store.redo();
    type('b', 'xy');
    store.undo();
    expect(textOf(store)).toEqual(['on', 'x']);
  });

  it('forgets what was undone once something else is changed', () => {
    const { store } = storeOf({ workspace: workspace([doc('d', [block('a', 'a'), block('b', 'b')])]), limits: LIMITS, clips: [] });
    store.deleteBlock({ docId: 'd', blockId: 'a' });
    store.undo();
    store.moveBlock({ docId: 'd', blockId: 'a', direction: 'down' });
    expect(store.nextSteps()).toEqual({ undo: 'moving a block', redo: null });
    store.redo();
    expect(textOf(store)).toEqual(['b', 'a']);
    store.undo();
    store.undo();
    expect(textOf(store)).toEqual(['a', 'b']);
  });

  it('does not count switching documents as a step, nor a change refused', () => {
    const { store } = storeOf({ workspace: workspace([doc('d', [block('a', 'a')]), doc('e', [])]), limits: LIMITS, clips: [] });
    store.selectDoc({ docId: 'e' });
    expect(() => store.moveBlock({ docId: 'd', blockId: 'a', direction: 'up' })).toThrow();
    expect(() => store.setBeside({ docId: 'd', blockId: 'a', beside: true })).toThrow();
    expect(store.nextSteps()).toEqual({ undo: null, redo: null });
  });

  it('shows the document a step was done in, and stays where it is when the step changed none or took it away', () => {
    const { store, events } = storeOf({
      workspace: workspace([doc('d', [block('a', 'a')]), doc('e', [block('b', 'b')]), doc('f', [])]),
      limits: LIMITS,
      clips: [],
    });
    store.deleteBlock({ docId: 'd', blockId: 'a' });
    const before = store.docById('e');
    store.selectDoc({ docId: 'e' });
    store.undo();
    expect(store.getWorkspace().activeDocId).toBe('d');
    expect(events[events.length - 1]).toMatchObject({ kind: 'restored', switched: true });
    expect(store.docById('e')).toBe(before);

    // An import adds documents and shows none of them.
    store.replaceWorkspace(mergeWorkspaces(store.getWorkspace(), workspace([doc('imported', [])])).workspace);
    store.selectDoc({ docId: 'e' });
    store.undo();
    expect(store.getWorkspace().activeDocId).toBe('e');
    store.redo();
    store.selectDoc({ docId: 'imported' });
    store.undo();
    expect(store.getWorkspace().docs.map((each) => each.id)).toEqual(['d', 'e', 'f']);
    expect(store.getWorkspace().activeDocId).toBe('d');

    // Another document than the active one, deleted: undoing it shows it, doing it again leaves it.
    store.deleteDoc({ docId: 'f' });
    store.undo();
    expect(store.getWorkspace().activeDocId).toBe('f');
    store.redo();
    expect(store.getWorkspace().docs.map((each) => each.id)).toEqual(['d', 'e']);
  });

  it('undoes clips that arrived, and does them again, without a second delivery', async () => {
    const origin = {
      kind: 'chatgpt' as const,
      conversationUrl: 'https://chatgpt.com/c/a',
      conversationTitle: 't',
      messageId: 'm',
      role: 'assistant' as const,
      capturedAt: AT,
    };
    const { store } = storeOf({
      workspace: workspace([doc('d', [])]),
      limits: LIMITS,
      clips: [{ id: 'c', markdown: 'clip', sequence: 0, origin }],
    });
    await store.consumeClips();
    expect(store.nextSteps().undo).toBe('adding a response');
    store.undo();
    expect(textOf(store)).toEqual([]);
    await store.consumeClips();
    expect(textOf(store)).toEqual([]);
    store.redo();
    expect(store.activeDoc().blocks).toEqual([{ id: 'c', markdown: 'clip', origin, groupId: null, beside: false }]);
  });

  it('keeps no more steps than its limit', () => {
    const { store } = storeOf({ workspace: workspace([doc('d', [])]), limits: { ...LIMITS, steps: 3 }, clips: [] });
    for (const text of ['1', '2', '3', '4', '5']) store.appendTextBlock({ docId: 'd', markdown: text });
    for (let at = 0; at < 5; at++) store.undo();
    expect(textOf(store)).toEqual(['1', '2']);
  });

  it('keeps no more replaced text than its limit, but always the latest step', () => {
    const start = workspace([doc('d', [block('a', 'x'.repeat(60)), block('b', 'kept')])]);
    const { store } = storeOf({ workspace: start, limits: { ...LIMITS, characters: 100 }, clips: [] });
    const change: TextChange = { label: 'pasting', burst: null };
    // Each of these replaces 60 characters: two of them are over the limit, so one is kept.
    store.setBlockMarkdown({ docId: 'd', blockId: 'a', markdown: 'y'.repeat(60), change });
    store.setBlockMarkdown({ docId: 'd', blockId: 'a', markdown: 'z'.repeat(60), change });
    store.undo();
    expect(store.nextSteps().undo).toBeNull();
    expect(textOf(store)[0]).toBe('y'.repeat(60));

    store.setBlockMarkdown({ docId: 'd', blockId: 'a', markdown: 'w'.repeat(500), change });
    store.deleteBlock({ docId: 'd', blockId: 'a' });
    store.undo();
    expect(textOf(store)).toEqual(['w'.repeat(500), 'kept']);
    expect(store.nextSteps().undo).toBeNull();
  });

  /** Every kind of change, in random order: undone one by one to the start, and done again to the end. */
  it('takes back and repeats any run of changes exactly', () => {
    for (let seed = 1; seed <= 60; seed++) {
      const random = randomFrom(seed);
      const pick = <T>(from: readonly T[]): T => from[Math.floor(random() * from.length)] as T;
      const start = workspace([doc('d', ['a', 'b', 'c', 'd'].map((id) => block(id, id))), doc('e', [block('x', 'x')])]);
      const { store, clock } = storeOf({ workspace: start, limits: LIMITS, clips: [] });
      const states = [content(store.getWorkspace())];
      const tries = 80;
      for (let at = 0; at < tries; at++) {
        clock.ms += 2000;
        const docId = pick(store.getWorkspace().docs).id;
        const blocks = store.docById(docId).blocks;
        const blockId = blocks.length === 0 ? 'none' : pick(blocks).id;
        const direction = pick(['up', 'down', 'left', 'right'] as const);
        const groupId = blocks.map((block) => block.groupId).find((id) => id !== null);
        const act = pick<() => unknown>([
          () => store.moveBlock({ docId, blockId, direction }),
          () => store.groupWithNext({ docId, blockId }),
          () => store.ungroup({ docId, groupId: String(groupId) }),
          () => store.moveGroup({ docId, groupId: String(groupId), direction }),
          () => store.setBeside({ docId, blockId, beside: random() < 0.7 }),
          () => store.setGroupBeside({ docId, groupId: String(groupId), beside: random() < 0.7 }),
          () => store.deleteBlock({ docId, blockId }),
          () => store.insertTextBlockAfter({ docId, afterBlockId: blockId, markdown: `n${String(at)}` }),
          () => store.appendTextBlock({ docId, markdown: `t${String(at)}` }),
          () => store.splitBlock({ docId, blockId, pieces: [`p${String(at)}`, `q${String(at)}`] }),
          () => store.setBlockMarkdown({ docId, blockId, markdown: `m${String(at)}`, change: TYPED }),
          () => store.setDocTitle({ docId, title: `title ${String(at)}` }),
          () => store.createDoc({ title: `doc ${String(at)}` }),
          () => store.deleteDoc({ docId }),
          () => store.replaceWorkspace(mergeWorkspaces(store.getWorkspace(), workspace([doc(`i${String(at)}`, [])])).workspace),
        ]);
        try {
          act();
        } catch {
          // A change the document does not allow here; it must leave no trace, which the states show.
          continue;
        }
        const now = content(store.getWorkspace());
        if (JSON.stringify(now) !== JSON.stringify(states[states.length - 1])) states.push(now);
      }
      expect(states.length).toBeGreaterThan(15);
      const walk: unknown[] = [];
      while (store.nextSteps().undo !== null) {
        store.undo();
        parseWorkspace(JSON.parse(JSON.stringify(store.getWorkspace())));
        walk.unshift(content(store.getWorkspace()));
      }
      expect(walk, `undo, seed ${String(seed)}`).toEqual(states.slice(0, -1));
      const back: unknown[] = [];
      while (store.nextSteps().redo !== null) {
        store.redo();
        back.push(content(store.getWorkspace()));
      }
      expect(back, `redo, seed ${String(seed)}`).toEqual(states.slice(1));
    }
  });
});

function randomFrom(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return state / 2147483648;
  };
}

describe('the blocks an undo points at', () => {
  const before = doc('d', [block('a', 'a'), block('b', 'b'), block('c', 'c')]);
  const [a, b, c] = before.blocks as [Block, Block, Block];

  it.each<[string, Block[], string[]]>([
    ['nothing when the blocks are as they were', [a, b, c], []],
    ['a block that came back', [a, b, block('n', 'n'), c], ['n']],
    ['a block that reads differently', [a, { ...b, markdown: 'B' }, c], ['b']],
    ['blocks in another group', [a, { ...b, groupId: 'g' }, { ...c, groupId: 'g' }], ['b', 'c']],
    ['the place of a move', [b, a, c], ['b']],
    ['the block that stands where another went away', [a, c], ['c']],
    ['the last block when the end went away', [a, b], ['b']],
    ['nothing in a document without blocks', [], []],
  ])('are %s', (_name, blocks, expected) => {
    expect(changedBlockIds({ before, after: doc('d', blocks) })).toEqual(expected);
  });
});

describe('History', () => {
  it('has nothing to undo or redo at first', () => {
    const history = new History(LIMITS);
    expect([history.undo(), history.redo(), history.next()]).toEqual([null, null, { undo: null, redo: null }]);
  });
});

describe('stored shortcuts', () => {
  const Z = { ctrl: true, alt: false, shift: false, key: 'Z' };

  it('reads back what is stored', () => {
    expect(parseShortcuts(JSON.parse(JSON.stringify(FIRST_RUN_SHORTCUTS)))).toEqual(FIRST_RUN_SHORTCUTS);
  });

  it.each<[string, unknown, string]>([
    ['a missing command', { undo: [null, null], redo: [null, null] }, 'missing key "finishEditing"'],
    ['an unknown command', { ...FIRST_RUN_SHORTCUTS, save: [null, null] }, 'unknown key "save"'],
    ['a third place', { ...FIRST_RUN_SHORTCUTS, undo: [null, null, null] }, 'expected 2 places'],
    ['keys without a name', { ...FIRST_RUN_SHORTCUTS, undo: [{ ...Z, key: '' }, null] }, 'shortcuts.undo[0].key'],
    ['a plain letter', { ...FIRST_RUN_SHORTCUTS, undo: [{ ...Z, ctrl: false }, null] }, 'needs Ctrl or Alt'],
    ['the same keys twice', { ...FIRST_RUN_SHORTCUTS, finishEditing: [Z, null] }, 'are used twice'],
  ])('refuses %s', (_name, value, problem) => {
    expect(() => parseShortcuts(value)).toThrow(problem);
  });
});
