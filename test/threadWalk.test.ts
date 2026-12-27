// @vitest-environment jsdom
/**
 * Tests the walk through a conversation ChatGPT keeps only partly in its page, against a fake thread
 * that behaves as chatgpt.com was seen to (2026-12): only the turns in view are in the page, a turn
 * that comes back into view is new elements, the page changes only when a frame is drawn and only
 * some time after a scroll, and a turn is as tall as estimated until it is first drawn.
 */
import { afterEach, describe, expect, it } from 'vitest';

import { ThreadNotDrawnError, scrollerOf, walkThread } from '../src/capture/threadWalk';
import type { Checklist, ThreadWalkInput } from '../src/capture/threadWalk';

const VIEW_HEIGHT = 1000;
const PROMPT_HEIGHT = 100;
const TURN_GAP = 12;
/** The time one drawn frame takes on the fake clock, in milliseconds. */
const FRAME_MS = 16;
/** What the content script passes as `mountWaitMs`. */
const MOUNT_WAIT_MS = 5000;
/** How long chatgpt.com was seen taking to put the turns of a new place into the page, at most. */
const SLOW_MOUNT_MS = 550;
/** What the content script passes as `extraPassMountWaitMs`. */
const EXTRA_PASS_MOUNT_WAIT_MS = 10000;
/** ChatGPT on a busy machine: too slow for a walk that waits 1500 ms at a place, well within `mountWaitMs`. */
const BUSY_MOUNT_MS = 2400;
/** ChatGPT on a very busy machine: slower than `mountWaitMs`, faster than `extraPassMountWaitMs`. */
const VERY_BUSY_MOUNT_MS = 7000;
const NO_CHECKLIST: Checklist = { kind: 'none' };

type FakeThreadInput = {
  /** Height of each turn, prompt and reply together, top to bottom. */
  turnHeights: number[];
  /** The height each turn is taken to have until it is first put into the page. */
  estimatedTurnHeights: number[];
  /** How long after a scroll the turns of the new place are put into the page, in milliseconds. */
  mountLatencyMs: number;
  /** True for a scroller whose scrollTop is 0 at the bottom and negative above it. */
  reversed: boolean;
  /** Turns not loaded yet: they come in pages of `historyPage` when the view reaches the top. */
  olderTurnHeights: number[];
  historyPage: number;
  /** False for a tab the browser does not draw: no frame ever comes. */
  drawn: boolean;
  /** For a thread that never ends: every frame adds this many turns at the bottom. */
  growPerFrame: number;
  /**
   * Frames (counted from 1) on which the view is pushed this much further down before the turns are
   * put into the page, as when something above it shrinks.
   */
  jumpingFrames: Map<number, number>;
  /**
   * True for a thread whose last turn stays in the page wherever the view is, as ChatGPT kept the last
   * turn of a chat at the bottom, far from a view at the top, while that turn's reply was still coming
   * (seen 2026-12).
   */
  keepsLastTurn: boolean;
};

/** A turn: the height it has in the thread now, and the height it has once drawn. */
type Turn = { key: number; height: number; drawnHeight: number };

/** A fake of ChatGPT's thread: a scroller, its spacer, and the turns in view as message elements. */
class FakeThread {
  readonly scroller: HTMLElement;
  private readonly list: HTMLElement;
  private readonly input: FakeThreadInput;
  private turns: Turn[];
  private older: Turn[];
  private nextKey: number;
  private position: number;
  private frames = 0;
  private clock = 0;
  /** The time on the fake clock of the last scroll that moved the view. */
  private movedAt = 0;
  private loading = false;
  /** The turns in the page now, by key, with their two message elements. */
  private mounted = new Map<number, Element[]>();

  constructor(input: FakeThreadInput) {
    this.input = input;
    if (input.estimatedTurnHeights.length !== input.turnHeights.length) {
      throw new Error('every turn needs an estimated height');
    }
    let key = 0;
    this.older = input.olderTurnHeights.map((height) => ({ key: key++, height, drawnHeight: height }));
    this.turns = input.turnHeights.map((drawnHeight, at) => {
      const height = input.estimatedTurnHeights[at];
      if (height === undefined) throw new Error('every turn needs an estimated height');
      return { key: key++, height, drawnHeight };
    });
    this.nextKey = key;
    this.scroller = document.createElement('div');
    this.list = document.createElement('div');
    this.scroller.append(this.list);
    document.body.append(this.scroller);
    // Reading starts at the bottom, as ChatGPT opens a chat.
    this.position = this.maxPosition();
    Object.defineProperty(this.scroller, 'scrollTop', {
      configurable: true,
      get: () => (input.reversed ? this.position - this.maxPosition() : this.position),
      set: (value: number) => {
        const asked = input.reversed ? value + this.maxPosition() : value;
        const next = Math.min(Math.max(asked, 0), this.maxPosition());
        if (next !== this.position) {
          this.movedAt = this.clock;
        }
        this.position = next;
      },
    });
    Object.defineProperty(this.scroller, 'scrollHeight', { configurable: true, get: () => this.height() });
    Object.defineProperty(this.scroller, 'clientHeight', { configurable: true, get: () => VIEW_HEIGHT });
    Object.defineProperty(this.scroller, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({ top: 0, bottom: VIEW_HEIGHT, left: 0, right: 800, width: 800, height: VIEW_HEIGHT }),
    });
    this.render(this.position);
  }

  /** Every message id of the conversation, in order, as the walk should visit them. */
  allIds(): string[] {
    return [...this.older, ...this.turns].flatMap((turn) => [`u-${String(turn.key)}`, `a-${String(turn.key)}`]);
  }

  /** Where the reader is, in pixels from the top of the thread. */
  get readerPosition(): number {
    return this.position;
  }

  set readerPosition(value: number) {
    this.position = value;
    this.render(value);
  }

  isMounted(element: Element): boolean {
    return [...this.mounted.values()].some((elements) => elements.includes(element));
  }

  /** How far below the top of the view the message with this id starts, while it is in the page. */
  offsetOf(id: string): number {
    const message = [...this.list.children].find((candidate) => candidate.getAttribute('data-id') === id);
    if (message === undefined) throw new Error(`${id} is not in the page`);
    return message.getBoundingClientRect().top;
  }

  /** The id of the first message the reader can see. */
  firstSeenId(): string {
    const message = [...this.list.children].find((candidate) => candidate.getBoundingClientRect().bottom > 0);
    const id = message === undefined ? null : message.getAttribute('data-id');
    if (id === null) throw new Error('the reader sees no message');
    return id;
  }

  /** The time on the fake clock, in milliseconds. */
  get clockMs(): number {
    return this.clock;
  }

  walkInput(input: { visit: ThreadWalkInput['visit']; checklist: Checklist; extraPasses: number }): ThreadWalkInput {
    return {
      scroller: this.scroller,
      messages: () => [...this.list.children],
      idOf: (message) => message.getAttribute('data-id'),
      listedIds: (message) => {
        const id = message.getAttribute('data-id');
        return id === null ? [] : [id];
      },
      visit: input.visit,
      loadingHistory: () => this.loading,
      nextFrame: () => Promise.resolve(this.frame()),
      quiet: () => Promise.resolve(),
      now: () => this.clock,
      mountWaitMs: MOUNT_WAIT_MS,
      maxMoves: 200,
      checklist: input.checklist,
      extraPasses: input.extraPasses,
      extraPassMountWaitMs: EXTRA_PASS_MOUNT_WAIT_MS,
    };
  }

  private height(): number {
    return this.turns.reduce((sum, turn) => sum + turn.height, 0) + TURN_GAP * (this.turns.length - 1);
  }

  private maxPosition(): number {
    return Math.max(this.height() - VIEW_HEIGHT, 0);
  }

  /**
   * What a drawn frame does: load a page of history at the top, grow, and — once the scroll is old
   * enough — put the turns in view in the page.
   */
  private frame(): boolean {
    if (!this.input.drawn) return false;
    this.frames++;
    this.clock += FRAME_MS;
    this.loading = false;
    if (this.position === 0 && this.older.length > 0) {
      const page = this.older.splice(-this.input.historyPage);
      const added = page.reduce((sum, turn) => sum + turn.height + TURN_GAP, 0);
      this.turns = [...page, ...this.turns];
      // ChatGPT keeps what the reader sees where it is: the thread grows above the view.
      this.position += added;
      this.loading = this.older.length > 0;
    }
    for (let grown = 0; grown < this.input.growPerFrame; grown++) {
      this.turns.push({ key: this.nextKey++, height: 600, drawnHeight: 600 });
    }
    const jump = this.input.jumpingFrames.get(this.frames);
    if (jump !== undefined) {
      this.position = Math.min(this.position + jump, this.maxPosition());
    }
    if (this.clock - this.movedAt >= this.input.mountLatencyMs) {
      this.render(this.position);
    }
    return true;
  }

  /**
   * Puts exactly the turns that overlap the view at `position` into the page, and the last turn of a
   * thread that keeps it; a turn put back is new elements, and a turn drawn for the first time takes
   * its drawn height.
   */
  private render(position: number): void {
    const keep = new Map<number, Element[]>();
    const elements: Element[] = [];
    const last = this.turns[this.turns.length - 1];
    let top = 0;
    for (const turn of this.turns) {
      if (top + turn.height > position && top < position + VIEW_HEIGHT) {
        turn.height = turn.drawnHeight;
      }
      const bottom = top + turn.height;
      const kept = this.input.keepsLastTurn && turn === last;
      if (kept || (bottom > position && top < position + VIEW_HEIGHT)) {
        const existing = this.mounted.get(turn.key);
        const pair = existing === undefined ? this.messagePair(turn) : existing;
        keep.set(turn.key, pair);
        this.place({ pair, top, turn });
        elements.push(...pair);
      }
      top = bottom + TURN_GAP;
    }
    this.mounted = keep;
    this.list.replaceChildren(...elements);
  }

  private messagePair(turn: Turn): Element[] {
    return ['u', 'a'].map((role) => {
      const message = document.createElement('div');
      message.setAttribute('data-id', `${role}-${String(turn.key)}`);
      return message;
    });
  }

  /** Gives the pair its place on screen, read against the reader's position at the time it is asked. */
  private place(input: { pair: Element[]; top: number; turn: Turn }): void {
    const [prompt, reply] = input.pair;
    if (prompt === undefined || reply === undefined) throw new Error('a turn has two messages');
    const rect = (start: number, height: number) => () => {
      const top = start - this.position;
      return { top, bottom: top + height, left: 0, right: 800, width: 800, height };
    };
    Object.defineProperty(prompt, 'getBoundingClientRect', {
      configurable: true,
      value: rect(input.top, PROMPT_HEIGHT),
    });
    Object.defineProperty(reply, 'getBoundingClientRect', {
      configurable: true,
      value: rect(input.top + PROMPT_HEIGHT, input.turn.height - PROMPT_HEIGHT),
    });
  }
}

/** Short and long turns mixed: a reply of three screens, one of a few lines, and the rest between. */
const MIXED_TURNS = [1400, 260, 3200, 900, 300, 300, 2500, 700];

afterEach(() => {
  document.body.replaceChildren();
});

describe('walkThread', () => {
  it('visits every message once, in conversation order, while it is in the page, and puts the reader back', async () => {
    const fake = new FakeThread({
      turnHeights: MIXED_TURNS,
      estimatedTurnHeights: MIXED_TURNS,
      mountLatencyMs: SLOW_MOUNT_MS,
      reversed: false,
      olderTurnHeights: [],
      historyPage: 1,
      drawn: true,
      growPerFrame: 0,
      jumpingFrames: new Map(),
      keepsLastTurn: false,
    });
    const start = fake.readerPosition;
    const visited: string[] = [];
    const result = await walkThread(
      fake.walkInput({ visit: (message, id) => {
        expect(fake.isMounted(message)).toBe(true);
        visited.push(id);
      }, checklist: NO_CHECKLIST, extraPasses: 0 }),
    );
    expect(visited).toEqual(fake.allIds());
    expect(result).toEqual({ unidentified: 0, unmet: [] });
    expect(fake.readerPosition).toBe(start);
  });

  it('walks a reversed scroller the same way', async () => {
    const fake = new FakeThread({
      turnHeights: MIXED_TURNS,
      estimatedTurnHeights: MIXED_TURNS,
      mountLatencyMs: SLOW_MOUNT_MS,
      reversed: true,
      olderTurnHeights: [],
      historyPage: 1,
      drawn: true,
      growPerFrame: 0,
      jumpingFrames: new Map(),
      keepsLastTurn: false,
    });
    expect(fake.scroller.scrollTop).toBe(0);
    const visited: string[] = [];
    await walkThread(fake.walkInput({ visit: (_message, id) => visited.push(id), checklist: NO_CHECKLIST, extraPasses: 0 }));
    expect(visited).toEqual(fake.allIds());
    expect(fake.scroller.scrollTop).toBe(0);
  });

  it('meets every message, in order, when ChatGPT keeps the last turn in the page wherever the view is', async () => {
    const fake = new FakeThread({
      turnHeights: MIXED_TURNS,
      estimatedTurnHeights: MIXED_TURNS,
      mountLatencyMs: SLOW_MOUNT_MS,
      reversed: false,
      olderTurnHeights: [],
      historyPage: 1,
      drawn: true,
      growPerFrame: 0,
      jumpingFrames: new Map(),
      keepsLastTurn: true,
    });
    const start = fake.readerPosition;
    const visited: string[] = [];
    const result = await walkThread(
      fake.walkInput({
        visit: (message, id) => {
          expect(fake.isMounted(message)).toBe(true);
          visited.push(id);
        },
        checklist: { kind: 'ids', ids: fake.allIds(), stopWhenMet: false },
        extraPasses: 0,
      }),
    );
    expect(result).toEqual({ unidentified: 0, unmet: [] });
    expect(visited).toEqual(fake.allIds());
    expect(fake.readerPosition).toBe(start);
  });

  it('ends at the bottom without waiting on a message the page holds far above the view', async () => {
    const fake = new FakeThread({
      turnHeights: MIXED_TURNS,
      estimatedTurnHeights: MIXED_TURNS,
      mountLatencyMs: SLOW_MOUNT_MS,
      reversed: false,
      olderTurnHeights: [],
      historyPage: 1,
      drawn: true,
      growPerFrame: 0,
      jumpingFrames: new Map(),
      keepsLastTurn: false,
    });
    const input = fake.walkInput({ visit: () => undefined, checklist: NO_CHECKLIST, extraPasses: 0 });
    const far = document.createElement('div');
    far.setAttribute('data-id', 'far');
    Object.defineProperty(far, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({ top: -5 * VIEW_HEIGHT, bottom: -4 * VIEW_HEIGHT, left: 0, right: 800, width: 800, height: VIEW_HEIGHT }),
    });
    const lowest = fake.scroller.scrollHeight - VIEW_HEIGHT;
    const result = await walkThread({
      ...input,
      messages: () => (fake.scroller.scrollTop >= lowest ? [far, ...input.messages()] : input.messages()),
    });
    expect(result).toEqual({ unidentified: 0, unmet: [] });
  });

  it('puts a reader in the middle of the chat back on the same line of the same message', async () => {
    const fake = new FakeThread({
      turnHeights: MIXED_TURNS,
      estimatedTurnHeights: MIXED_TURNS,
      mountLatencyMs: SLOW_MOUNT_MS,
      reversed: false,
      olderTurnHeights: [],
      historyPage: 1,
      drawn: true,
      growPerFrame: 0,
      jumpingFrames: new Map(),
      keepsLastTurn: false,
    });
    fake.readerPosition = 4321;
    await walkThread(fake.walkInput({ visit: () => undefined, checklist: NO_CHECKLIST, extraPasses: 0 }));
    expect(fake.readerPosition).toBe(4321);
  });

  it('waits at the top while older messages load, and visits them too', async () => {
    const fake = new FakeThread({
      turnHeights: [800, 900],
      estimatedTurnHeights: [800, 900],
      mountLatencyMs: SLOW_MOUNT_MS,
      reversed: false,
      olderTurnHeights: [500, 1200, 400, 700, 300],
      historyPage: 2,
      drawn: true,
      growPerFrame: 0,
      jumpingFrames: new Map(),
      keepsLastTurn: false,
    });
    const visited: string[] = [];
    await walkThread(fake.walkInput({ visit: (_message, id) => visited.push(id), checklist: NO_CHECKLIST, extraPasses: 0 }));
    expect(visited).toEqual(fake.allIds());
    expect(visited).toHaveLength(14);
  });

  it('steps back when a move lands past messages it never saw, and still keeps the order', async () => {
    // Frames 1 and 2 reach the top; frame 3, after the first move down, puts the turns into the
    // page as if the view were three screens lower.
    const fake = new FakeThread({
      turnHeights: [600, 600, 600, 600, 600, 600, 600, 600, 600, 600],
      estimatedTurnHeights: [600, 600, 600, 600, 600, 600, 600, 600, 600, 600],
      mountLatencyMs: 0,
      reversed: false,
      olderTurnHeights: [],
      historyPage: 1,
      drawn: true,
      growPerFrame: 0,
      jumpingFrames: new Map([[3, 3000]]),
      keepsLastTurn: false,
    });
    const visited: string[] = [];
    await walkThread(fake.walkInput({ visit: (_message, id) => visited.push(id), checklist: NO_CHECKLIST, extraPasses: 0 }));
    expect(visited).toEqual(fake.allIds());
  });

  it('skips and counts messages without an id', async () => {
    const fake = new FakeThread({
      turnHeights: [700, 700],
      estimatedTurnHeights: [700, 700],
      mountLatencyMs: 0,
      reversed: false,
      olderTurnHeights: [],
      historyPage: 1,
      drawn: true,
      growPerFrame: 0,
      jumpingFrames: new Map(),
      keepsLastTurn: false,
    });
    const visited: string[] = [];
    const input = fake.walkInput({ visit: (_message, id) => visited.push(id), checklist: NO_CHECKLIST, extraPasses: 0 });
    const result = await walkThread({
      ...input,
      idOf: (message) => {
        const id = message.getAttribute('data-id');
        return id === 'u-1' ? null : id;
      },
    });
    expect(visited).toEqual(['u-0', 'a-0', 'a-1']);
    expect(result).toEqual({ unidentified: 1, unmet: [] });
  });

  /**
   * The last move is short: right after it the page still holds the turns above, which already reach
   * near the bottom of the view, and the short last turn comes 550 ms later.
   */
  it('waits at the end of the chat for a last turn ChatGPT puts into the page late', async () => {
    const fake = new FakeThread({
      turnHeights: [900, 900, 900, 300],
      estimatedTurnHeights: [900, 900, 900, 300],
      mountLatencyMs: SLOW_MOUNT_MS,
      reversed: false,
      olderTurnHeights: [],
      historyPage: 1,
      drawn: true,
      growPerFrame: 0,
      jumpingFrames: new Map(),
      keepsLastTurn: false,
    });
    const visited: string[] = [];
    await walkThread(
      fake.walkInput({ visit: (message, id) => {
        expect(fake.isMounted(message)).toBe(true);
        visited.push(id);
      }, checklist: NO_CHECKLIST, extraPasses: 0 }),
    );
    expect(visited).toEqual(fake.allIds());
  });

  /** A chat of mixed turns in a tab whose ChatGPT puts turns into the page `mountLatencyMs` after a scroll. */
  function mixedThread(mountLatencyMs: number): FakeThread {
    return new FakeThread({
      turnHeights: MIXED_TURNS,
      estimatedTurnHeights: MIXED_TURNS,
      mountLatencyMs,
      reversed: false,
      olderTurnHeights: [],
      historyPage: 1,
      drawn: true,
      growPerFrame: 0,
      jumpingFrames: new Map(),
      keepsLastTurn: false,
    });
  }

  function everyMessage(fake: FakeThread): Checklist {
    return { kind: 'ids', ids: fake.allIds(), stopWhenMet: false };
  }

  /**
   * The walk stopped early on a busy machine (2026-12): it moved on before ChatGPT had put the new place
   * into the page, read what the page still held, and in the end lost its place.
   */
  it('waits as long as a busy machine makes ChatGPT take, and meets every message in one walk, in order', async () => {
    const fake = mixedThread(BUSY_MOUNT_MS);
    const start = fake.readerPosition;
    const visited: string[] = [];
    const result = await walkThread(
      fake.walkInput({ visit: (_message, id) => visited.push(id), checklist: NO_CHECKLIST, extraPasses: 0 }),
    );
    expect(result).toEqual({ unidentified: 0, unmet: [] });
    expect(visited).toEqual(fake.allIds());
    expect(fake.readerPosition).toBe(start);
  });

  it('ends a walk that loses its place when there is a checklist, and names the messages it missed', async () => {
    const fake = mixedThread(VERY_BUSY_MOUNT_MS);
    const visited: string[] = [];
    const result = await walkThread(
      fake.walkInput({ visit: (_message, id) => visited.push(id), checklist: everyMessage(fake), extraPasses: 0 }),
    );
    expect(result.unmet.length).toBeGreaterThan(0);
    expect(result.unmet).toEqual(fake.allIds().filter((id) => !visited.includes(id)));
  });

  it('walks again, waiting longer, until it has met every message on the checklist when ChatGPT is very slow', async () => {
    const fake = mixedThread(VERY_BUSY_MOUNT_MS);
    const start = fake.readerPosition;
    const visited: string[] = [];
    const result = await walkThread(
      fake.walkInput({
        visit: (message, id) => {
          expect(fake.isMounted(message)).toBe(true);
          visited.push(id);
        },
        checklist: everyMessage(fake),
        extraPasses: 2,
      }),
    );
    expect(result.unmet).toEqual([]);
    expect([...visited].sort()).toEqual([...fake.allIds()].sort());
    expect(new Set(visited).size).toBe(visited.length);
    expect(fake.readerPosition).toBe(start);
  });

  it('names a message on the checklist the page never shows after its last walk, and ends', async () => {
    const fake = mixedThread(SLOW_MOUNT_MS);
    const ids = fake.allIds();
    const visited: string[] = [];
    const result = await walkThread(
      fake.walkInput({
        visit: (_message, id) => visited.push(id),
        checklist: { kind: 'ids', ids: [...ids.slice(0, 3), 'gone-1', ...ids.slice(3)], stopWhenMet: false },
        extraPasses: 2,
      }),
    );
    expect(result.unmet).toEqual(['gone-1']);
    expect(visited).toEqual(ids);
  });

  it('stops once it has met every message on the checklist, when asked to, and puts the reader back', async () => {
    const fake = mixedThread(SLOW_MOUNT_MS);
    const start = fake.readerPosition;
    const ids = fake.allIds();
    const sought = [ids[2], ids[3]].filter((id) => id !== undefined);
    const visited: string[] = [];
    const result = await walkThread(
      fake.walkInput({
        visit: (_message, id) => visited.push(id),
        checklist: { kind: 'ids', ids: sought, stopWhenMet: true },
        extraPasses: 2,
      }),
    );
    expect(result.unmet).toEqual([]);
    expect(visited).toEqual(expect.arrayContaining(sought));
    expect(visited.length).toBeLessThan(ids.length);
    expect(fake.readerPosition).toBe(start);
  });

  it('takes a message as meeting every id it stands for', async () => {
    const fake = mixedThread(SLOW_MOUNT_MS);
    const ids = fake.allIds();
    const input = fake.walkInput({
      visit: () => undefined,
      checklist: { kind: 'ids', ids: ids.flatMap((id) => [id, `${id}-continued`]), stopWhenMet: false },
      extraPasses: 0,
    });
    const result = await walkThread({
      ...input,
      listedIds: (message) => {
        const id = message.getAttribute('data-id');
        return id === null ? [] : [id, `${id}-continued`];
      },
    });
    expect(result.unmet).toEqual([]);
  });

  it('does not wait at the end of the chat for more messages once it has met the whole checklist', async () => {
    const unchecked = mixedThread(SLOW_MOUNT_MS);
    await walkThread(unchecked.walkInput({ visit: () => undefined, checklist: NO_CHECKLIST, extraPasses: 0 }));
    const checked = mixedThread(SLOW_MOUNT_MS);
    await walkThread(checked.walkInput({ visit: () => undefined, checklist: everyMessage(checked), extraPasses: 0 }));
    expect(checked.clockMs).toBeLessThanOrEqual(unchecked.clockMs - MOUNT_WAIT_MS + FRAME_MS);
  });

  /**
   * The turns below the reader are drawn for the first time on the walk and turn out far shorter than
   * estimated, so the bottom of the chat comes nearer: the reader is put back by the message they were
   * reading, not by the distance from the bottom.
   */
  it('puts the reader back on the message they were reading when turns below change height on the way', async () => {
    const fake = new FakeThread({
      turnHeights: MIXED_TURNS,
      estimatedTurnHeights: [1400, 260, 3200, 900, 1800, 1600, 2500, 700],
      mountLatencyMs: SLOW_MOUNT_MS,
      reversed: false,
      olderTurnHeights: [],
      historyPage: 1,
      drawn: true,
      growPerFrame: 0,
      jumpingFrames: new Map(),
      keepsLastTurn: false,
    });
    fake.readerPosition = 4321;
    const reading = fake.firstSeenId();
    const offset = fake.offsetOf(reading);
    await walkThread(fake.walkInput({ visit: () => undefined, checklist: NO_CHECKLIST, extraPasses: 0 }));
    expect(fake.firstSeenId()).toBe(reading);
    expect(fake.offsetOf(reading)).toBe(offset);
    expect(fake.readerPosition).toBe(4321);
  });

  it('gives up, and puts the reader back, when every look back lands past what it saw', async () => {
    // From frame 3, the first after the first move down, every frame pushes the view three screens on.
    const fake = new FakeThread({
      turnHeights: [600, 600, 600, 600, 600, 600, 600, 600, 600, 600],
      estimatedTurnHeights: [600, 600, 600, 600, 600, 600, 600, 600, 600, 600],
      mountLatencyMs: 0,
      reversed: false,
      olderTurnHeights: [],
      historyPage: 1,
      drawn: true,
      growPerFrame: 0,
      jumpingFrames: new Map(Array.from({ length: 10 }, (_, at) => [at + 3, 3000])),
      keepsLastTurn: false,
    });
    const visited: string[] = [];
    await expect(walkThread(fake.walkInput({ visit: (_message, id) => visited.push(id), checklist: NO_CHECKLIST, extraPasses: 0 }))).rejects.toThrow(
      'Lost its place in this chat while scrolling through it.',
    );
    expect(visited).toEqual(['u-0', 'a-0', 'u-1', 'a-1']);
  });

  /** A look back puts the turn of the message without an id into the page again, as new elements. */
  it('counts a message without an id once, though ChatGPT puts it back as new elements', async () => {
    const fake = new FakeThread({
      turnHeights: [600, 600, 600, 600, 600, 600, 600, 600, 600, 600],
      estimatedTurnHeights: [600, 600, 600, 600, 600, 600, 600, 600, 600, 600],
      mountLatencyMs: 0,
      reversed: false,
      olderTurnHeights: [],
      historyPage: 1,
      drawn: true,
      growPerFrame: 0,
      jumpingFrames: new Map([[3, 3000]]),
      keepsLastTurn: false,
    });
    const visited: string[] = [];
    const input = fake.walkInput({ visit: (_message, id) => visited.push(id), checklist: NO_CHECKLIST, extraPasses: 0 });
    const result = await walkThread({
      ...input,
      idOf: (message) => {
        const id = message.getAttribute('data-id');
        return id === 'a-1' ? null : id;
      },
    });
    expect(visited).toEqual(fake.allIds().filter((id) => id !== 'a-1'));
    expect(result).toEqual({ unidentified: 1, unmet: [] });
  });

  it('stops with ThreadNotDrawnError when the browser draws no frame, and leaves the reader where they were without waiting again', async () => {
    const fake = new FakeThread({
      turnHeights: MIXED_TURNS,
      estimatedTurnHeights: MIXED_TURNS,
      mountLatencyMs: 0,
      reversed: false,
      olderTurnHeights: [],
      historyPage: 1,
      drawn: false,
      growPerFrame: 0,
      jumpingFrames: new Map(),
      keepsLastTurn: false,
    });
    const start = fake.readerPosition;
    const visited: string[] = [];
    const input = fake.walkInput({ visit: (_message, id) => visited.push(id), checklist: NO_CHECKLIST, extraPasses: 0 });
    let frameWaits = 0;
    const counted: ThreadWalkInput = {
      ...input,
      nextFrame: () => {
        frameWaits++;
        return input.nextFrame();
      },
    };
    await expect(walkThread(counted)).rejects.toBeInstanceOf(ThreadNotDrawnError);
    expect(visited).toEqual([]);
    expect(fake.readerPosition).toBe(start);
    // Once a frame has not come, putting the reader back waits for none.
    expect(frameWaits).toBe(1);
  });

  it('gives up after its last move on a thread that never ends', async () => {
    const fake = new FakeThread({
      turnHeights: [700, 700],
      estimatedTurnHeights: [700, 700],
      mountLatencyMs: 0,
      reversed: false,
      olderTurnHeights: [],
      historyPage: 1,
      drawn: true,
      growPerFrame: 3,
      jumpingFrames: new Map(),
      keepsLastTurn: false,
    });
    const input = fake.walkInput({ visit: () => undefined, checklist: NO_CHECKLIST, extraPasses: 0 });
    await expect(walkThread({ ...input, maxMoves: 12 })).rejects.toThrow(
      'The end of this chat was not reached in 12 moves.',
    );
  });

  it('gives up after its last move when older messages keep loading', async () => {
    const fake = new FakeThread({
      turnHeights: [700],
      estimatedTurnHeights: [700],
      mountLatencyMs: 0,
      reversed: false,
      olderTurnHeights: Array.from({ length: 30 }, () => 500),
      historyPage: 1,
      drawn: true,
      growPerFrame: 0,
      jumpingFrames: new Map(),
      keepsLastTurn: false,
    });
    const input = fake.walkInput({ visit: () => undefined, checklist: NO_CHECKLIST, extraPasses: 0 });
    await expect(walkThread({ ...input, maxMoves: 10 })).rejects.toThrow(
      'The top of this chat was not reached in 10 moves.',
    );
  });
});

describe('scrollerOf', () => {
  function sized(el: HTMLElement, size: { scrollHeight: number; clientHeight: number }): void {
    Object.defineProperty(el, 'scrollHeight', { configurable: true, value: size.scrollHeight });
    Object.defineProperty(el, 'clientHeight', { configurable: true, value: size.clientHeight });
  }

  it('finds the nearest ancestor that scrolls and has something to scroll', () => {
    const outer = document.createElement('div');
    outer.style.overflowY = 'auto';
    sized(outer, { scrollHeight: 5000, clientHeight: 900 });
    const quiet = document.createElement('div');
    quiet.style.overflowY = 'auto';
    sized(quiet, { scrollHeight: 300, clientHeight: 300 });
    const message = document.createElement('div');
    quiet.append(message);
    outer.append(quiet);
    document.body.append(outer);
    expect(scrollerOf(message)).toBe(outer);
  });

  it('finds none when nothing above the message scrolls', () => {
    const message = document.createElement('div');
    document.body.append(message);
    expect(scrollerOf(message)).toBeNull();
  });
});
