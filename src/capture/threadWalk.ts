/**
 * Reading a whole ChatGPT conversation, which the page never holds at once.
 *
 * ChatGPT keeps only the turns near the screen in its page (seen on chatgpt.com in 2026-12: a turn
 * is a question and its reply; at most three turns of a five-turn chat were in the page, and a turn
 * scrolled far away came back as new elements, 200 to 550 ms after the scroll), and at times a turn
 * far from them (see NEAR_SHARE). `walkThread` scrolls
 * the conversation from its first message to its last, waits each time until ChatGPT has put the turns
 * there into the page, and hands every message to the caller once, while it is in the page. Then it
 * scrolls back to where the reader was.
 *
 * How long ChatGPT takes to put turns in is up to the machine it runs on, so the walk is not left to
 * judge from waiting alone that it has seen everything: given a checklist — the ids of the messages
 * the conversation shows, from ChatGPT's own data (see ./chatData.ts) — it walks the thread again,
 * waiting longer at each place, while any message on the list is still unmet, and says which ones it
 * never met. A message met only on such a later walk is handed over after the messages below it.
 * Losing its place, which without a checklist fails the walk, then just ends that walk; and once every
 * message on the list is met, the walk does not wait at the end of the thread for more.
 *
 * Some ChatGPT builds scroll the thread reversed (scrollTop 0 at the bottom, negative above it), so
 * the walk never assumes where 0 is: it moves down by asking for a larger scrollTop, and finds an end
 * of the thread by asking for a scrollTop past it, which the browser clamps.
 */

export type ThreadWalkInput = {
  /** The element that scrolls the conversation. */
  scroller: HTMLElement;
  /** The messages of this conversation that are in the page now, in document order. */
  messages: () => Element[];
  /** A message's id, the same each time ChatGPT puts the message back; null for one that has none. */
  idOf: (message: Element) => string | null;
  /**
   * Every id a message stands for, which a checklist is met by: ChatGPT can draw as one message what
   * its data holds as several.
   */
  listedIds: (message: Element) => string[];
  /**
   * Called once per message with an id, while it is in the page: in the order of the conversation,
   * but for a message met only on a later walk through the chat, which comes after those below it.
   */
  visit: (message: Element, id: string) => void;
  /** True while ChatGPT is still loading older messages at the top of the thread. */
  loadingHistory: () => boolean;
  /**
   * Resolves true once the browser has drawn a frame, false when none came in time: ChatGPT puts
   * turns into the page only while the tab is being drawn.
   */
  nextFrame: () => Promise<boolean>;
  /** Resolves once ChatGPT has left the page alone for a moment, or a time limit has passed. */
  quiet: () => Promise<void>;
  /** The time now, in milliseconds, on a clock that keeps running while the walk waits. */
  now: () => number;
  /**
   * The longest the walk waits after a move for ChatGPT to put the turns of the new place into the
   * page. Where the messages already reach both edges of the view it waits no longer; at the end of the
   * thread it waits this long for a last turn still coming, unless the checklist is all met.
   */
  mountWaitMs: number;
  /** The most scroll moves the walk makes on its way up, and again on its way down, before it gives up. */
  maxMoves: number;
  /** The messages the walk is to meet, if they are known. */
  checklist: Checklist;
  /** How many more times the thread is walked, from its top, while messages on the checklist are unmet. */
  extraPasses: number;
  /** `mountWaitMs` on those further walks. */
  extraPassMountWaitMs: number;
};

/**
 * The ids of the messages the conversation shows, in order, which the walk is to meet; with
 * `stopWhenMet` it stops as soon as it has met them all, without walking the rest of the thread. Or
 * nothing known: then the walk goes through the thread once, and what it meets is all there is.
 */
export type Checklist = { kind: 'ids'; ids: readonly string[]; stopWhenMet: boolean } | { kind: 'none' };

export type ThreadWalkResult = {
  /**
   * Messages the walk met without an id, which it skips. A message put back is new elements, so they
   * are told apart by where they start in the thread: one whose turn above changed height on the way
   * can be counted twice.
   */
  unidentified: number;
  /** The ids on the checklist the walk never met, in its order; none when there was no checklist. */
  unmet: string[];
};

/** The tab was not being drawn, so ChatGPT would not put the rest of the conversation into the page. */
export class ThreadNotDrawnError extends Error {
  constructor() {
    super('ChatGPT shows no more of this chat while its tab is not on screen. Bring the tab to the front and try again.');
    this.name = 'ThreadNotDrawnError';
  }
}

/** How far one move scrolls at least, as a share of the visible height. */
const MIN_MOVE_SHARE = 0.8;
/**
 * How much of the last message in the page stays in view after a move, as a share of the visible
 * height: the turn after it is then near enough for ChatGPT to put into the page.
 */
const KEPT_SHARE = 0.2;
/** How many times the walk steps back after a move that skipped past messages it never saw. */
const MAX_STEPS_BACK = 4;
/** Two scroll positions closer than this, in CSS pixels, are the same position. */
const SAME_POSITION_PX = 1;
/**
 * How close, as a share of the visible height, the messages in the page must come to both edges of
 * the view for the page to show the place a move went to. Right after a move down the page still
 * holds the turns of the place before, which end at most KEPT_SHARE of a view below its top edge, so
 * a whole 1 - KEPT_SHARE of a view above its bottom edge; at the place itself the turns run past both
 * edges.
 */
const COVERED_SHARE = 0.4;
/**
 * How far above and below the view, as a share of the visible height, a message in the page counts as
 * at the walk's place; the walk judges where it is, and visits, by those alone. ChatGPT can hold a
 * turn far from the view as well: it kept the last turn of a chat, at the bottom, in the page while
 * the view was at the top, that turn's reply still coming (seen 2026-12). Judged by that turn, a move
 * from the top went straight to the bottom, past every message between.
 */
const NEAR_SHARE = 1;

/**
 * The nearest ancestor of `element` that scrolls vertically and has something to scroll, or null
 * when nothing does: then the whole conversation fits on the screen and is in the page.
 */
export function scrollerOf(element: Element): HTMLElement | null {
  let node = element.parentElement;
  while (node !== null) {
    const overflow = getComputedStyle(node).overflowY;
    if ((overflow === 'auto' || overflow === 'scroll') && node.scrollHeight > node.clientHeight + SAME_POSITION_PX) {
      return node;
    }
    node = node.parentElement;
  }
  return null;
}

/**
 * Scrolls `input.scroller` from the first message to the last, calling `input.visit` once per message,
 * and again, up to `input.extraPasses` times, while messages on the checklist are unmet; then scrolls
 * back to where the reader was — also when it fails; when it fails because the tab is not drawn, without
 * waiting for a frame again.
 *
 * Throws ThreadNotDrawnError when the browser draws no frame (a background tab, a covered window),
 * and an Error when the top or the end of the thread is not reached within `input.maxMoves` moves,
 * or when the walk loses its place without a checklist (with one, that walk ends and the next looks
 * again).
 */
export async function walkThread(input: ThreadWalkInput): Promise<ThreadWalkResult> {
  const scroller = input.scroller;
  const fromBottom = lowestScrollTop(scroller) - scroller.scrollTop;
  const anchor = anchorOf(input);
  const progress: Progress = { seen: new Set(), met: new Set(), unidentified: new Set() };
  let drawn = true;
  try {
    let pass: Pass = { mountWaitMs: input.mountWaitMs };
    for (let extra = 0; ; extra++) {
      await scrollToTop(input, pass);
      await walkDown(input, pass, progress);
      if (unmetIds(input.checklist, progress.met).length === 0 || extra >= input.extraPasses) break;
      pass = { mountWaitMs: input.extraPassMountWaitMs };
    }
    return { unidentified: progress.unidentified.size, unmet: unmetIds(input.checklist, progress.met) };
  } catch (error) {
    if (error instanceof ThreadNotDrawnError) {
      drawn = false;
    }
    throw error;
  } finally {
    await restore({ input, fromBottom, anchor, drawn });
  }
}

type Anchor = { id: string; offset: number };

/** One walk through the thread: how long it waits for ChatGPT at each place. */
type Pass = { mountWaitMs: number };

/**
 * What the walks have met so far: the messages visited, by id; every id those stood for; and where
 * each message without an id starts, in pixels from the top of the thread.
 */
type Progress = { seen: Set<string>; met: Set<string>; unidentified: Set<number> };

/** The checklist's ids not met, in its order. */
function unmetIds(checklist: Checklist, met: ReadonlySet<string>): string[] {
  return checklist.kind === 'none' ? [] : checklist.ids.filter((id) => !met.has(id));
}

/** The first message the reader can see, and how far below the scroller's top edge it starts. */
function anchorOf(input: ThreadWalkInput): Anchor | null {
  const top = input.scroller.getBoundingClientRect().top;
  for (const message of input.messages()) {
    const rect = message.getBoundingClientRect();
    if (rect.bottom <= top) continue;
    const id = input.idOf(message);
    if (id === null) continue;
    return { id, offset: rect.top - top };
  }
  return null;
}

/** The scrollTop of the bottom of the thread, read by asking for one past it; the position is kept. */
function lowestScrollTop(scroller: HTMLElement): number {
  const here = scroller.scrollTop;
  scroller.scrollTop = here + scroller.scrollHeight;
  const lowest = scroller.scrollTop;
  scroller.scrollTop = here;
  return lowest;
}

/**
 * Waits until the page shows where the scroller is now — the messages in the page reach both edges of
 * the view — or until `mountWaitMs` has passed, then until ChatGPT leaves the page alone. False when
 * the browser draws no frame.
 */
async function pageShown(input: ThreadWalkInput, mountWaitMs: number): Promise<boolean> {
  const start = input.now();
  for (;;) {
    if (!(await input.nextFrame())) {
      return false;
    }
    if (viewCovered(input) || input.now() - start >= mountWaitMs) {
      break;
    }
  }
  await input.quiet();
  return true;
}

async function settle(input: ThreadWalkInput, pass: Pass): Promise<void> {
  if (!(await pageShown(input, pass.mountWaitMs))) {
    throw new ThreadNotDrawnError();
  }
}

/** The messages in the page within NEAR_SHARE of a view above or below the view, in document order. */
function nearMessages(input: ThreadWalkInput): Element[] {
  const scroller = input.scroller;
  const top = scroller.getBoundingClientRect().top;
  const reach = scroller.clientHeight * NEAR_SHARE;
  return input.messages().filter((message) => {
    const rect = message.getBoundingClientRect();
    return rect.bottom > top - reach && rect.top < top + scroller.clientHeight + reach;
  });
}

function viewCovered(input: ThreadWalkInput): boolean {
  const present = nearMessages(input);
  const first = present[0];
  const last = present[present.length - 1];
  if (first === undefined || last === undefined) {
    return false;
  }
  const scroller = input.scroller;
  const top = scroller.getBoundingClientRect().top;
  const slack = scroller.clientHeight * COVERED_SHARE;
  return (
    first.getBoundingClientRect().top <= top + slack &&
    last.getBoundingClientRect().bottom >= top + scroller.clientHeight - slack
  );
}

/**
 * At the end of the thread, waits up to the pass's `mountWaitMs` for a message this walk has not seen:
 * the page may still hold the turns of the place before the last move, while the last turn is coming.
 * False when none came. Throws ThreadNotDrawnError when the browser draws no frame.
 */
async function moreMessagesCame(input: ThreadWalkInput, pass: Pass, seen: ReadonlySet<string>): Promise<boolean> {
  const start = input.now();
  for (;;) {
    if (!(await input.nextFrame())) {
      throw new ThreadNotDrawnError();
    }
    const unseen = nearMessages(input).some((message) => {
      const id = input.idOf(message);
      return id !== null && !seen.has(id);
    });
    if (unseen) {
      await input.quiet();
      return true;
    }
    if (input.now() - start >= pass.mountWaitMs) {
      return false;
    }
  }
}

/**
 * Scrolls up until a move up changes nothing and no older messages are loading. ChatGPT puts back
 * the turns above as they come into view, and loads older history at the top, and either can move
 * the thread after a move: so one move is never taken as having arrived.
 */
async function scrollToTop(input: ThreadWalkInput, pass: Pass): Promise<void> {
  const scroller = input.scroller;
  for (let move = 0; move < input.maxMoves; move++) {
    const before = scroller.scrollTop;
    scroller.scrollTop = before - scroller.scrollHeight;
    await settle(input, pass);
    if (Math.abs(scroller.scrollTop - before) < SAME_POSITION_PX && !input.loadingHistory()) {
      return;
    }
  }
  throw new Error(`The top of this chat was not reached in ${String(input.maxMoves)} moves.`);
}

/**
 * One walk from the top of the thread down to its end, visiting the messages `progress` has not seen
 * yet. Whether a move skipped past messages is judged by this walk alone: a message an earlier walk
 * missed is no sign of a skip. With a checklist, a walk that loses its place ends, and the next one,
 * waiting longer, looks again; without one, losing its place is an error.
 */
async function walkDown(input: ThreadWalkInput, pass: Pass, progress: Progress): Promise<void> {
  const scroller = input.scroller;
  const seenThisPass = new Set<string>();
  let lastGood = scroller.scrollTop;
  let stepsBack = 0;
  for (let move = 0; move < input.maxMoves; move++) {
    const present = nearMessages(input);
    const ids = present.map((message) => input.idOf(message));
    if (seenThisPass.size > 0 && !ids.some((id) => id !== null && seenThisPass.has(id))) {
      // The move went past messages this walk never saw: go back halfway and look again.
      if (stepsBack >= MAX_STEPS_BACK) {
        if (input.checklist.kind === 'ids') return;
        throw new Error('Lost its place in this chat while scrolling through it.');
      }
      stepsBack++;
      scroller.scrollTop = (scroller.scrollTop + lastGood) / 2;
      await settle(input, pass);
      continue;
    }
    stepsBack = 0;
    lastGood = scroller.scrollTop;
    for (const [at, message] of present.entries()) {
      const id = ids[at];
      if (id === undefined || id === null) {
        progress.unidentified.add(threadOffsetOf({ scroller, message }));
        continue;
      }
      seenThisPass.add(id);
      for (const listed of input.listedIds(message)) {
        progress.met.add(listed);
      }
      if (progress.seen.has(id)) continue;
      progress.seen.add(id);
      input.visit(message, id);
    }
    const allMet = input.checklist.kind === 'ids' && unmetIds(input.checklist, progress.met).length === 0;
    if (allMet && input.checklist.kind === 'ids' && input.checklist.stopWhenMet) {
      return;
    }
    const before = scroller.scrollTop;
    scroller.scrollTop = nextScrollTop({ scroller, present });
    if (scroller.scrollTop - before < SAME_POSITION_PX) {
      // The browser would not scroll further: this is the end of the thread, once its last turns are
      // in — at once, when the checklist says every message has been met.
      if (!allMet && (await moreMessagesCame(input, pass, seenThisPass))) {
        continue;
      }
      return;
    }
    await settle(input, pass);
  }
  throw new Error(`The end of this chat was not reached in ${String(input.maxMoves)} moves.`);
}

/** Where a message starts, in pixels from the top of the thread, wherever the scroller is. */
function threadOffsetOf(input: { scroller: HTMLElement; message: Element }): number {
  const scroller = input.scroller;
  return Math.round(
    input.message.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop,
  );
}

/**
 * Where the next move scrolls to: far enough that the bottom of the last message in the page is
 * near the top of the view, so the turn after it comes into the page, and never less than most of
 * a screen, so a run of short turns does not take one move each.
 */
function nextScrollTop(input: { scroller: HTMLElement; present: readonly Element[] }): number {
  const scroller = input.scroller;
  const atLeast = scroller.scrollTop + scroller.clientHeight * MIN_MOVE_SHARE;
  const last = input.present[input.present.length - 1];
  if (last === undefined) return atLeast;
  const lastBottom = last.getBoundingClientRect().bottom - scroller.getBoundingClientRect().top + scroller.scrollTop;
  return Math.max(atLeast, lastBottom - scroller.clientHeight * KEPT_SHARE);
}

/**
 * Puts the reader back: at the same distance from the bottom of the thread (older history loaded on
 * the way may have made it longer above), then, when the message they were reading is in the page,
 * at the same place of that message. Never throws: it runs after a failed walk too. After a walk the
 * browser was not drawing (`drawn` false) it stops at the first step: ChatGPT puts no turns into the
 * page of a tab not drawn, and waiting for a frame again would only keep the reader waiting as long
 * again before they are told.
 */
async function restore(request: {
  input: ThreadWalkInput;
  fromBottom: number;
  anchor: Anchor | null;
  drawn: boolean;
}): Promise<void> {
  const scroller = request.input.scroller;
  scroller.scrollTop = lowestScrollTop(scroller) - request.fromBottom;
  if (request.anchor === null || !request.drawn) return;
  if (!(await pageShown(request.input, request.input.mountWaitMs))) return;
  const anchor = request.anchor;
  const message = request.input.messages().find((candidate) => request.input.idOf(candidate) === anchor.id);
  if (message === undefined) return;
  scroller.scrollTop += message.getBoundingClientRect().top - scroller.getBoundingClientRect().top - anchor.offset;
}
