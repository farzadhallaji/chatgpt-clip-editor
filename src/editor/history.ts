/**
 * What was done to the workspace, step by step, so it can be undone and redone.
 *
 * A step holds the whole workspace before and after it. That is cheap, because the store never
 * changes a document in place: the documents and texts a step left alone are the same objects on
 * both sides. What a step does keep alive is the text it replaced or took away, which is why the
 * history is limited by the characters it holds as well as by the number of steps.
 *
 * The history belongs to the open editor page: it is not stored, and a reload starts a new one.
 */

import type { Doc, Workspace } from '../model';

export type Step = {
  /** What was done, as it reads after “Undo” or “Redo”: “typing”, “deleting a block”. */
  label: string;
  /** The document it was done in. */
  docId: string;
  before: Workspace;
  after: Workspace;
};

export type HistoryLimits = {
  /** The most steps kept. */
  steps: number;
  /** The most characters of replaced and removed text kept; the latest step is kept whatever it holds. */
  characters: number;
  /** A change joins the burst before it when no more than this passed since the burst's last change. */
  burstPauseMs: number;
};

export class History {
  private readonly limits: HistoryLimits;
  private done: (Step & { characters: number })[] = [];
  private undone: (Step & { characters: number })[] = [];
  /** The burst the latest step is made of, while another change can still join it. */
  private burst: { name: string; lastChangeAt: number } | null = null;

  constructor(limits: HistoryLimits) {
    this.limits = limits;
  }

  /**
   * Remembers a change that was just made; what was undone before it can no longer be redone. A
   * change of a burst — typing in one block, say — becomes one step with the changes of the same
   * burst just before it. `burst` is null for a change that is always a step of its own.
   */
  record(change: { step: Step; burst: string | null; atMs: number }): void {
    const { step, burst, atMs } = change;
    const latest = this.done[this.done.length - 1];
    const joins =
      latest !== undefined &&
      burst !== null &&
      this.burst !== null &&
      this.burst.name === burst &&
      atMs - this.burst.lastChangeAt <= this.limits.burstPauseMs;
    if (joins) latest.after = step.after;
    else this.done.push({ ...step, characters: charactersHeld(step) });
    this.burst = burst === null ? null : { name: burst, lastChangeAt: atMs };
    this.undone = [];
    this.forgetOldest();
  }

  /** The step to take back, or null when there is none; it can be redone until the next change. */
  undo(): Step | null {
    return this.travel({ from: this.done, to: this.undone });
  }

  /** The step to do again, or null when there is none. */
  redo(): Step | null {
    return this.travel({ from: this.undone, to: this.done });
  }

  /** What undo and redo would do now; null where there is nothing. */
  next(): { undo: string | null; redo: string | null } {
    return { undo: labelOfLast(this.done), redo: labelOfLast(this.undone) };
  }

  private travel(stacks: { from: (Step & { characters: number })[]; to: (Step & { characters: number })[] }): Step | null {
    // Typing after an undo or a redo is a step of its own, not more of the step that is now the latest.
    this.burst = null;
    const step = stacks.from.pop();
    if (step === undefined) return null;
    stacks.to.push(step);
    return step;
  }

  private forgetOldest(): void {
    let held = this.done.reduce((sum, step) => sum + step.characters, 0);
    while (this.done.length > this.limits.steps || (this.done.length > 1 && held > this.limits.characters)) {
      const oldest = this.done.shift();
      if (oldest === undefined) return;
      held -= oldest.characters;
    }
  }
}

function labelOfLast(steps: readonly Step[]): string | null {
  const last = steps[steps.length - 1];
  return last === undefined ? null : last.label;
}

/** The characters of block text that were there before the step and are gone or different after it. */
function charactersHeld(step: Step): number {
  const after = new Map(step.after.docs.flatMap((doc) => doc.blocks.map((block) => [block.id, block.markdown] as const)));
  return step.before.docs
    .flatMap((doc) => doc.blocks)
    .filter((block) => after.get(block.id) !== block.markdown)
    .reduce((sum, block) => sum + block.markdown.length, 0);
}

/** True when two versions of a document read the same; when they were last changed does not count. */
export function sameContent(left: Doc, right: Doc): boolean {
  return left.title === right.title && sameLayout(left, right) && left.blocks.every((block, at) => right.blocks[at]?.markdown === block.markdown);
}

/** True when two versions of a document hold the same blocks in the same order, groups and rows. */
export function sameLayout(left: Doc, right: Doc): boolean {
  return (
    left.blocks.length === right.blocks.length &&
    left.blocks.every((block, at) => {
      const other = right.blocks[at];
      return other !== undefined && other.id === block.id && other.groupId === block.groupId && other.beside === block.beside;
    })
  );
}

/**
 * The blocks that show what an undo or a redo did to a document: those that came back or read
 * differently, sit in another group or row. When blocks only moved or went away, it is the block at
 * the first place the two versions part. Empty when the blocks are as they were.
 */
export function changedBlockIds(versions: { before: Doc; after: Doc }): string[] {
  const { before, after } = versions;
  const old = new Map(before.blocks.map((block) => [block.id, block]));
  const changed = after.blocks.filter((block) => {
    const was = old.get(block.id);
    return was === undefined || was.markdown !== block.markdown || was.groupId !== block.groupId || was.beside !== block.beside;
  });
  if (changed.length > 0) return changed.map((block) => block.id);
  if (sameLayout(before, after)) return [];
  const parted = after.blocks.findIndex((block, at) => before.blocks[at]?.id !== block.id);
  const place = after.blocks[parted === -1 ? after.blocks.length - 1 : parted];
  return place === undefined ? [] : [place.id];
}

/** Where the part of `after` that differs from `before` ends: the place to look at after an undo. */
export function endOfChange(texts: { before: string; after: string }): number {
  const { before, after } = texts;
  const shorter = Math.min(before.length, after.length);
  let start = 0;
  while (start < shorter && before[start] === after[start]) start += 1;
  let tail = 0;
  while (tail < shorter - start && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail += 1;
  return after.length - tail;
}
