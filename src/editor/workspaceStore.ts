/**
 * The workspace the editor is editing: loading it, every change to it, persisting it, and the inbox
 * that moves clips from the chat tabs into the active document.
 *
 * This is the only module that changes the workspace and the only writer of WORKSPACE_KEY. Every
 * change stamps `doc.updatedAt`, reports what changed through `onChange` so the view can re-render
 * just that part, and is persisted: structural changes immediately, typing after `typingSaveDelayMs`.
 *
 * A change never touches the documents it starts from: it is made to a copy (`draftOf`), which then
 * takes the document's place (`commitDoc`). The old one is what the history keeps, so every change —
 * in any document, a whole import or a deleted document too — can be undone and redone. Switching
 * documents changes nothing and is no step; undoing a step shows the document it was done in.
 *
 * Every change also keeps each group one unbroken run of blocks and each row of a group inside it
 * (see `docRows`): a block of a group moves only inside it, along its row or past the group's rows; a
 * block in no group, or a whole group, moves along the row of the document it stands in, or up and
 * down with that whole row past whole rows; a block inserted or put back between two blocks of one
 * group joins that group; and the pieces a block is split into stand where the block stood, in its
 * group or in none. Where a whole group stands is the `beside` of its first block, so every change
 * that puts another block first in a group gives that block the group's place.
 */

import { describeError } from '../errorText';
import type { Block, BlockRun, ChatgptOrigin, Clip, Doc, DocRow, Workspace } from '../model';
import {
  WORKSPACE_FORMAT,
  WORKSPACE_VERSION,
  WorkspaceFormatError,
  docRows,
  holdsGroupBesideSomething,
  parseClip,
  parseWorkspace,
  positionOf,
} from '../model';
import { CLIP_KEY_PREFIX, WORKSPACE_KEY } from '../protocol';
import type { HistoryLimits } from './history';
import { History, sameContent } from './history';
import type { EditorStorage } from './storage';

/** What a change touched, so the view re-renders no more than that. */
export type StoreEvent =
  | { kind: 'workspace' }
  /**
   * A step was undone or redone. `before` is the active document as it was until then, or null when
   * the step brought it back; `switched` is whether another document was active.
   */
  | { kind: 'restored'; before: Doc | null; switched: boolean }
  | { kind: 'docTitle'; docId: string }
  | { kind: 'blocks'; docId: string; flashBlockIds: string[] }
  | { kind: 'blockMarkdown'; docId: string; blockId: string };

type WorkspaceLoad =
  | { kind: 'ready'; workspace: Workspace }
  /** The stored value is not a workspace. It is left untouched; `rawJson` is offered as a download. */
  | { kind: 'unreadable'; message: string; rawJson: string };

type WorkspaceLoadRequest = {
  storage: EditorStorage;
  makeId: () => string;
  now: () => string;
  /** Title of the single document created on first run. */
  firstDocTitle: string;
};

type WorkspaceStoreConfig = {
  storage: EditorStorage;
  workspace: Workspace;
  makeId: () => string;
  now: () => string;
  typingSaveDelayMs: number;
  historyLimits: HistoryLimits;
  onChange: (event: StoreEvent) => void;
  onError: (message: string) => void;
  onNotice: (message: string) => void;
};

/**
 * What the history calls a change, and the burst it is part of (see `History.record`), or null for a
 * change that is a step of its own. The store names every change but those of a block's text, which
 * only the view can tell apart.
 */
export type TextChange = { label: string; burst: string | null };

export type ChatgptBlockInput = { markdown: string; origin: ChatgptOrigin };

export async function loadWorkspace(request: WorkspaceLoadRequest): Promise<WorkspaceLoad> {
  const stored = await request.storage.readAll();
  if (!(WORKSPACE_KEY in stored)) {
    const workspace = firstRunWorkspace(request);
    await request.storage.write({ [WORKSPACE_KEY]: workspace });
    return { kind: 'ready', workspace };
  }
  const value = stored[WORKSPACE_KEY];
  if (value === undefined) {
    // The key is there with no value behind it. JSON.stringify has nothing to offer for that case,
    // so the download says exactly what was found instead of a value invented here.
    return {
      kind: 'unreadable',
      message: `the stored "${WORKSPACE_KEY}" key holds no value`,
      rawJson: 'undefined',
    };
  }
  try {
    return { kind: 'ready', workspace: parseWorkspace(value) };
  } catch (error) {
    if (error instanceof WorkspaceFormatError) {
      return { kind: 'unreadable', message: error.message, rawJson: JSON.stringify(value, null, 2) };
    }
    throw error;
  }
}

function firstRunWorkspace(request: WorkspaceLoadRequest): Workspace {
  const at = request.now();
  const doc: Doc = {
    id: request.makeId(),
    title: request.firstDocTitle,
    blocks: [],
    createdAt: at,
    updatedAt: at,
  };
  return { format: WORKSPACE_FORMAT, version: WORKSPACE_VERSION, docs: [doc], activeDocId: doc.id };
}

export class WorkspaceStore {
  private readonly config: WorkspaceStoreConfig;
  private workspace: Workspace;
  /** Writes run one after another, so the last state written is the last state reached. */
  private writes: Promise<void> = Promise.resolve();
  /** Clip rounds run one after another, so two deliveries never consume the same key twice. */
  private inbox: Promise<void> = Promise.resolve();
  private typingTimer: ReturnType<typeof setTimeout> | null = null;
  /** True between a change and the start of the write that carries it to storage. */
  private unsaved = false;
  private readonly history: History;

  constructor(config: WorkspaceStoreConfig) {
    this.config = config;
    this.workspace = config.workspace;
    this.history = new History(config.historyLimits);
  }

  getWorkspace(): Workspace {
    return this.workspace;
  }

  activeDoc(): Doc {
    return this.docById(this.workspace.activeDocId);
  }

  docById(docId: string): Doc {
    const doc = this.workspace.docs.find((candidate) => candidate.id === docId);
    if (doc === undefined) throw new Error(`no document has id "${docId}"`);
    return doc;
  }

  /** Takes back the latest step, if there is one. */
  undo(): void {
    const step = this.history.undo();
    if (step !== null) this.restore({ docId: step.docId, target: step.before });
  }

  /** Does the step undone last again, if nothing was changed since. */
  redo(): void {
    const step = this.history.redo();
    if (step !== null) this.restore({ docId: step.docId, target: step.after });
  }

  /** What `undo` and `redo` would do, as it reads after those words; null where there is nothing. */
  nextSteps(): { undo: string | null; redo: string | null } {
    return this.history.next();
  }

  createDoc(input: { title: string }): string {
    const at = this.config.now();
    const doc: Doc = {
      id: this.config.makeId(),
      title: input.title,
      blocks: [],
      createdAt: at,
      updatedAt: at,
    };
    this.commit({
      workspace: { ...this.workspace, docs: [...this.workspace.docs, doc], activeDocId: doc.id },
      docId: doc.id,
      change: { label: 'adding a document', burst: null },
    });
    this.saveNow();
    this.config.onChange({ kind: 'workspace' });
    return doc.id;
  }

  selectDoc(input: { docId: string }): void {
    const doc = this.docById(input.docId);
    if (this.workspace.activeDocId === doc.id) return;
    this.workspace = { ...this.workspace, activeDocId: doc.id };
    this.saveNow();
    this.config.onChange({ kind: 'workspace' });
  }

  deleteDoc(input: { docId: string }): void {
    if (this.workspace.docs.length === 1) {
      throw new Error('the last document cannot be deleted');
    }
    const index = this.workspace.docs.findIndex((candidate) => candidate.id === input.docId);
    if (index === -1) throw new Error(`no document has id "${input.docId}"`);
    const docs = this.workspace.docs.filter((doc) => doc.id !== input.docId);
    let activeDocId = this.workspace.activeDocId;
    if (activeDocId === input.docId) {
      const next = docs[Math.min(index, docs.length - 1)];
      if (next === undefined) throw new Error('the workspace lost its documents while deleting one');
      activeDocId = next.id;
    }
    this.commit({
      workspace: { ...this.workspace, docs, activeDocId },
      docId: input.docId,
      change: { label: 'deleting a document', burst: null },
    });
    this.saveNow();
    this.config.onChange({ kind: 'workspace' });
  }

  setDocTitle(input: { docId: string; title: string }): void {
    const doc = this.draftOf(input.docId);
    if (doc.title === input.title) return;
    doc.title = input.title;
    this.commitDoc({ doc, change: { label: 'renaming the document', burst: `title of ${doc.id}` } });
    this.saveSoon();
    this.config.onChange({ kind: 'docTitle', docId: doc.id });
  }

  appendTextBlock(input: { docId: string; markdown: string }): string {
    const doc = this.draftOf(input.docId);
    const block = this.manualBlock({ markdown: input.markdown, groupId: null });
    doc.blocks.push(block);
    this.commitDoc({ doc, change: { label: 'adding a block', burst: null } });
    this.saveNow();
    this.config.onChange({ kind: 'blocks', docId: doc.id, flashBlockIds: [] });
    return block.id;
  }

  /**
   * The new block goes below the block — below its whole row when it sits in one: inside its group a
   * row of the group, in no group the whole row of the document — and joins the block's group, if it
   * has one.
   */
  insertTextBlockAfter(input: { docId: string; afterBlockId: string; markdown: string }): string {
    const doc = this.draftOf(input.docId);
    const index = this.blockIndex(doc, input.afterBlockId);
    const after = doc.blocks[index];
    if (after === undefined) throw new Error(`block "${input.afterBlockId}" vanished while inserting`);
    const block = this.manualBlock({ markdown: input.markdown, groupId: after.groupId });
    const at = positionOf(docRows(doc.blocks), index);
    doc.blocks.splice((after.groupId === null ? at.row : at.itemRow).end + 1, 0, block);
    this.commitDoc({ doc, change: { label: 'adding a block', burst: null } });
    this.saveNow();
    this.config.onChange({ kind: 'blocks', docId: doc.id, flashBlockIds: [] });
    return block.id;
  }

  appendChatgptBlocks(input: { docId: string; items: ChatgptBlockInput[] }): string[] {
    const doc = this.draftOf(input.docId);
    const blocks: Block[] = input.items.map((item) => ({
      id: this.config.makeId(),
      markdown: item.markdown,
      origin: item.origin,
      groupId: null,
      beside: false,
    }));
    if (blocks.length === 0) return [];
    doc.blocks.push(...blocks);
    this.commitDoc({ doc, change: { label: addingBlocks(blocks.length), burst: null } });
    this.saveNow();
    const flashBlockIds = blocks.map((block) => block.id);
    this.config.onChange({ kind: 'blocks', docId: doc.id, flashBlockIds });
    return flashBlockIds;
  }

  setBlockMarkdown(input: { docId: string; blockId: string; markdown: string; change: TextChange }): void {
    const doc = this.draftOf(input.docId);
    const block = doc.blocks.find((candidate) => candidate.id === input.blockId);
    if (block === undefined) throw new Error(`document "${doc.id}" has no block "${input.blockId}"`);
    if (block.markdown === input.markdown) return;
    block.markdown = input.markdown;
    const { label, burst } = input.change;
    this.commitDoc({ doc, change: { label, burst: burst === null ? null : `${burst} in ${block.id}` } });
    this.saveSoon();
    this.config.onChange({ kind: 'blockMarkdown', docId: doc.id, blockId: block.id });
  }

  /**
   * A block of a group moves inside it: left and right swap it with its neighbour in its row of the
   * group, up and down move that whole row past the group's row next to it. A block in no group moves
   * like a whole group (see `moveGroup`): left and right past the item next to it in its row of the
   * document, up and down with that whole row past the row next to it, so nothing ever lands inside a
   * row or a group.
   */
  moveBlock(input: { docId: string; blockId: string; direction: 'up' | 'down' | 'left' | 'right' }): void {
    const doc = this.draftOf(input.docId);
    const index = this.blockIndex(doc, input.blockId);
    const block = doc.blocks[index];
    if (block === undefined) throw new Error(`block "${input.blockId}" vanished while moving`);
    const rows = docRows(doc.blocks);
    const at = positionOf(rows, index);
    if (block.groupId === null) {
      moveItemOrRow({ doc, rows, rowIndex: at.rowIndex, itemIndex: at.itemIndex, direction: input.direction });
    } else {
      // The first block of the group says where the whole group stands; that stays with the group.
      const groupStart = doc.blocks[at.item.start];
      if (groupStart === undefined) throw new Error(`group "${block.groupId}" vanished while moving`);
      const groupBeside = groupStart.beside;
      if (input.direction === 'left' || input.direction === 'right') {
        const row = at.itemRow;
        const target = input.direction === 'left' ? index - 1 : index + 1;
        const neighbour = doc.blocks[target];
        if (neighbour === undefined || target < row.start || target > row.end) {
          throw new Error(`block "${input.blockId}" cannot move ${input.direction} out of its row`);
        }
        doc.blocks[target] = block;
        doc.blocks[index] = neighbour;
        // `beside` belongs to the place in the row: the first block starts it, the others continue it.
        for (let place = row.start; place <= row.end; place++) {
          const member = doc.blocks[place];
          if (member !== undefined) member.beside = place !== row.start;
        }
      } else {
        if (at.item.rows[input.direction === 'up' ? at.itemRowIndex - 1 : at.itemRowIndex + 1] === undefined) {
          throw new Error(`block "${input.blockId}" cannot move ${input.direction} out of its group`);
        }
        groupStart.beside = false;
        moveRun({ doc, runs: at.item.rows, runIndex: at.itemRowIndex, direction: input.direction });
      }
      const newStart = doc.blocks[at.item.start];
      if (newStart === undefined) throw new Error(`group "${block.groupId}" vanished while moving`);
      newStart.beside = groupBeside;
    }
    this.commitDoc({ doc, change: { label: 'moving a block', burst: null } });
    this.saveNow();
    this.config.onChange({ kind: 'blocks', docId: doc.id, flashBlockIds: [] });
  }

  /**
   * Moves a whole group: left and right past the item next to it in its row of the document — a block
   * in no group, or another whole group — up and down with that whole row past the row next to it.
   */
  moveGroup(input: { docId: string; groupId: string; direction: 'up' | 'down' | 'left' | 'right' }): void {
    const doc = this.draftOf(input.docId);
    const start = doc.blocks.findIndex((block) => block.groupId === input.groupId);
    if (start === -1) throw new Error(`document "${doc.id}" has no group "${input.groupId}"`);
    const rows = docRows(doc.blocks);
    const at = positionOf(rows, start);
    moveItemOrRow({ doc, rows, rowIndex: at.rowIndex, itemIndex: at.itemIndex, direction: input.direction });
    this.commitDoc({ doc, change: { label: 'moving a group', burst: null } });
    this.saveNow();
    this.config.onChange({ kind: 'blocks', docId: doc.id, flashBlockIds: [] });
  }

  /**
   * Puts the block and the row of the document below it in one group: the block's own group, or its
   * row of blocks in no group, and the row below — another such row, or a group on a line of its own
   * — become a single group. Only the last block of its group, or of its row, can do this, and a row
   * that holds a group beside something else cannot be grouped: a group cannot go inside a group. It
   * keeps the id of the block's own group, else that of the group below, else a new one.
   */
  groupWithNext(input: { docId: string; blockId: string }): void {
    const doc = this.draftOf(input.docId);
    const index = this.blockIndex(doc, input.blockId);
    const rows = docRows(doc.blocks);
    const at = positionOf(rows, index);
    if (at.item.groupId !== null && index !== at.item.end) {
      throw new Error(`block "${input.blockId}" is already in one group with the block below it`);
    }
    const upper = at.row;
    const lower = rows[at.rowIndex + 1];
    if (lower === undefined) throw new Error('the last block has no block below it to group with');
    if (holdsGroupBesideSomething(upper)) {
      throw new Error('a row that holds a group beside something else cannot be grouped: a group cannot go inside a group');
    }
    if (index !== upper.end) {
      throw new Error(`block "${input.blockId}" sits in a row with the block after it: group from the row's last block`);
    }
    if (holdsGroupBesideSomething(lower)) {
      throw new Error('the row below holds a group beside something else: a group cannot go inside a group');
    }
    const upperGroup = loneGroupOf(upper);
    const lowerGroup = loneGroupOf(lower);
    let groupId: string;
    if (upperGroup !== null) groupId = upperGroup;
    else if (lowerGroup !== null) groupId = lowerGroup;
    else groupId = this.config.makeId();
    for (let place = upper.start; place <= lower.end; place++) {
      const member = doc.blocks[place];
      if (member !== undefined) member.groupId = groupId;
    }
    this.commitDoc({ doc, change: { label: 'grouping', burst: null } });
    this.saveNow();
    this.config.onChange({ kind: 'blocks', docId: doc.id, flashBlockIds: [] });
  }

  /**
   * Takes every block of the group out of it; the blocks stay where they are, in the rows they had in
   * the group. A group that stood beside something leaves that row, as its blocks cannot stand there
   * as one column any more: they go on lines of their own, and what stood after the group starts a row
   * of its own below them.
   */
  ungroup(input: { docId: string; groupId: string }): void {
    const doc = this.draftOf(input.docId);
    const start = doc.blocks.findIndex((block) => block.groupId === input.groupId);
    if (start === -1) throw new Error(`document "${doc.id}" has no group "${input.groupId}"`);
    const at = positionOf(docRows(doc.blocks), start);
    if (at.row.items.length > 1) {
      for (const item of [at.item, at.row.items[at.itemIndex + 1]]) {
        if (item === undefined) continue;
        const first = doc.blocks[item.start];
        if (first !== undefined) first.beside = false;
      }
    }
    for (const member of doc.blocks) if (member.groupId === input.groupId) member.groupId = null;
    this.commitDoc({ doc, change: { label: 'ungrouping', burst: null } });
    this.saveNow();
    this.config.onChange({ kind: 'blocks', docId: doc.id, flashBlockIds: [] });
  }

  /**
   * Removes the block. When it was the first of a row, the block after it starts what is left of the
   * row, rather than joining the block before the deleted one. When it was the first block of a group
   * that keeps others, the next one takes the group's place; and what stood beside a group still does
   * when the group's last block goes.
   */
  deleteBlock(input: { docId: string; blockId: string }): void {
    const doc = this.draftOf(input.docId);
    const index = this.blockIndex(doc, input.blockId);
    const item = positionOf(docRows(doc.blocks), index).item;
    const removed = doc.blocks.splice(index, 1)[0];
    if (removed === undefined) throw new Error(`block "${input.blockId}" vanished while deleting`);
    const follower = doc.blocks[index];
    const groupStays = item.groupId !== null && item.start !== item.end;
    if (follower !== undefined) {
      if (groupStays && index === item.start) follower.beside = removed.beside;
      else if (!(groupStays && index === item.end) && !removed.beside) follower.beside = false;
    }
    this.commitDoc({ doc, change: { label: 'deleting a block', burst: null } });
    this.saveNow();
    this.config.onChange({ kind: 'blocks', docId: doc.id, flashBlockIds: [] });
  }

  /**
   * Replaces the block with one block per piece of its Markdown (see src/render/split.ts), each with the
   * block's origin. The pieces are in the block's group; when it was in none they are in none, so that
   * any of them can be grouped. Only a block on a line of its own can be split: a row has no place for
   * a block below another.
   *
   * The first piece keeps the block's id, by which the clip inbox knows a clip it already delivered,
   * and its `beside`, by which the first block of a group says where the whole group stands.
   */
  splitBlock(input: { docId: string; blockId: string; pieces: string[] }): void {
    const doc = this.draftOf(input.docId);
    const index = this.blockIndex(doc, input.blockId);
    const block = doc.blocks[index];
    if (block === undefined) throw new Error(`block "${input.blockId}" vanished while splitting`);
    if (input.pieces.length < 2) throw new Error('this block has only one part, so there is nothing to split');
    const at = positionOf(docRows(doc.blocks), index);
    const alone = block.groupId === null ? at.row.items.length === 1 : at.itemRow.start === at.itemRow.end;
    if (!alone) throw new Error('a block that shares its line with another cannot be split');
    const blocks: Block[] = input.pieces.map((markdown, place) => ({
      id: place === 0 ? block.id : this.config.makeId(),
      markdown,
      origin: block.origin,
      groupId: block.groupId,
      beside: place === 0 && block.beside,
    }));
    doc.blocks.splice(index, 1, ...blocks);
    this.commitDoc({ doc, change: { label: 'splitting a block', burst: null } });
    this.saveNow();
    this.config.onChange({ kind: 'blocks', docId: doc.id, flashBlockIds: blocks.map((piece) => piece.id) });
  }

  /**
   * Puts the block beside what is before it, in that row, or back below it at the start of a row of
   * its own; what stands after it in its row stays beside it. A block of a group goes beside the
   * group's block before it; a block in no group beside the block or the whole group before it. The
   * first block of a group has no block of its group before it: the whole group goes beside instead
   * (see `setGroupBeside`).
   */
  setBeside(input: { docId: string; blockId: string; beside: boolean }): void {
    const doc = this.draftOf(input.docId);
    const index = this.blockIndex(doc, input.blockId);
    const block = doc.blocks[index];
    if (block === undefined) throw new Error(`block "${input.blockId}" vanished while placing it`);
    if (block.groupId !== null && doc.blocks[index - 1]?.groupId !== block.groupId) {
      throw new Error('the first block of a group starts its first row: put the whole group beside or below instead');
    }
    if (block.beside === input.beside) return;
    if (input.beside && index === 0) throw new Error('the first block has no block before it to sit beside');
    block.beside = input.beside;
    this.commitDoc({ doc, change: { label: input.beside ? 'putting a block beside another' : 'putting a block below another', burst: null } });
    this.saveNow();
    this.config.onChange({ kind: 'blocks', docId: doc.id, flashBlockIds: [] });
  }

  /**
   * Puts the whole group beside what is before it — a block in no group, or another whole group — in
   * that row, or back below it at the start of a row of its own; what stands after it in its row stays
   * beside it.
   */
  setGroupBeside(input: { docId: string; groupId: string; beside: boolean }): void {
    const doc = this.draftOf(input.docId);
    const start = doc.blocks.findIndex((block) => block.groupId === input.groupId);
    const first = doc.blocks[start];
    if (first === undefined) throw new Error(`document "${doc.id}" has no group "${input.groupId}"`);
    if (first.beside === input.beside) return;
    if (input.beside && start === 0) throw new Error('the first group has nothing before it to sit beside');
    first.beside = input.beside;
    this.commitDoc({ doc, change: { label: input.beside ? 'putting a group beside another' : 'putting a group below another', burst: null } });
    this.saveNow();
    this.config.onChange({ kind: 'blocks', docId: doc.id, flashBlockIds: [] });
  }

  /** Used by import: the merged workspace replaces the current one wholesale. */
  replaceWorkspace(workspace: Workspace): void {
    this.commit({ workspace, docId: workspace.activeDocId, change: { label: 'importing', burst: null } });
    this.saveNow();
    this.config.onChange({ kind: 'workspace' });
  }

  /**
   * Moves every pending clip into the active document. Runs after any round already in flight, and
   * reports its own failures rather than rejecting.
   */
  consumeClips(): Promise<void> {
    this.inbox = this.inbox.then(() => this.consumePendingClips());
    return this.inbox;
  }

  /** Writes what the typing debounce still holds and waits for every write to land. */
  async flushSaves(): Promise<void> {
    if (this.typingTimer !== null) this.saveNow();
    await this.writes;
  }

  /**
   * Writes the workspace at once, outside the queue, for a page that is about to go away: a write
   * chained behind one still in flight would never be dispatched before the page dies, and the last
   * keystrokes would be lost.
   */
  flushNow(): void {
    if (!this.unsaved) return;
    void this.write();
  }

  private async consumePendingClips(): Promise<void> {
    let stored: Record<string, unknown>;
    try {
      stored = await this.config.storage.readAll();
    } catch (error) {
      this.config.onError(`Could not read the new clips: ${describeError(error)}`);
      return;
    }
    const keys = Object.keys(stored)
      .filter((key) => key.startsWith(CLIP_KEY_PREFIX))
      .sort();
    if (keys.length === 0) return;

    const clips: Clip[] = [];
    for (const key of keys) {
      try {
        clips.push(parseClip(stored[key], key));
      } catch (error) {
        // Its key is dropped with the rest once this round gets that far, so a clip the editor
        // cannot read is reported again only if the round could not finish at all.
        this.config.onError(`A clip from ChatGPT could not be read: ${describeError(error)}`);
      }
    }
    clips.sort(byCaptureThenSequence);

    // A block keeps the id of the clip it came from, so a clip that was already delivered — its keys
    // survived a failed removal, or this tab went away between the write and the removal — is
    // recognised here instead of being appended a second time.
    const present = this.blockIds();
    const added: Block[] = clips
      .filter((clip) => !present.has(clip.id))
      .map((clip) => ({ id: clip.id, markdown: clip.markdown, origin: clip.origin, groupId: null, beside: false }));
    if (added.length === 0) {
      await this.removeClipKeys(keys);
      return;
    }

    const docId = this.addToActiveDoc(added);
    // The clips stay in storage until the document that holds them has really been written: a write
    // that failed leaves them there, so a reload delivers them again.
    if (!(await this.save())) return;
    if (!this.workspace.docs.some((doc) => doc.id === docId)) {
      // The user deleted that document while the write was in flight, and the new blocks went with
      // it. They belong to whichever document is active now.
      this.addToActiveDoc(added);
      if (!(await this.save())) return;
    }
    await this.removeClipKeys(keys);
    this.config.onNotice(
      added.length === 1 ? 'Added 1 clip from ChatGPT' : `Added ${added.length} clips from ChatGPT`,
    );
  }

  /** Appends delivered clips to the active document, shows them, and returns that document's id. */
  private addToActiveDoc(added: Block[]): string {
    const doc = this.draftOf(this.workspace.activeDocId);
    doc.blocks.push(...added);
    this.commitDoc({ doc, change: { label: addingBlocks(added.length), burst: null } });
    this.config.onChange({ kind: 'blocks', docId: doc.id, flashBlockIds: added.map((block) => block.id) });
    return doc.id;
  }

  private async removeClipKeys(keys: string[]): Promise<void> {
    try {
      await this.config.storage.removeKeys(keys);
    } catch (error) {
      this.config.onError(`Could not clear the delivered clips: ${describeError(error)}`);
    }
  }

  /** Every block id in the workspace: ids are unique across documents, not only inside one. */
  private blockIds(): Set<string> {
    const ids = new Set<string>();
    for (const doc of this.workspace.docs) {
      for (const block of doc.blocks) ids.add(block.id);
    }
    return ids;
  }

  private manualBlock(input: { markdown: string; groupId: string | null }): Block {
    return {
      id: this.config.makeId(),
      markdown: input.markdown,
      origin: { kind: 'manual', createdAt: this.config.now() },
      groupId: input.groupId,
      beside: false,
    };
  }

  /** A copy of the document for a change to be made to; `commitDoc` puts it in the document's place. */
  private draftOf(docId: string): Doc {
    const doc = this.docById(docId);
    return { ...doc, blocks: doc.blocks.map((block) => ({ ...block })) };
  }

  /** Puts a changed draft in its document's place, stamped, as a step of the history. */
  private commitDoc(input: { doc: Doc; change: TextChange }): void {
    const changed: Doc = { ...input.doc, updatedAt: this.config.now() };
    const docs = this.workspace.docs.map((doc) => (doc.id === changed.id ? changed : doc));
    this.commit({ workspace: { ...this.workspace, docs }, docId: changed.id, change: input.change });
  }

  private commit(input: { workspace: Workspace; docId: string; change: TextChange }): void {
    this.history.record({
      step: { label: input.change.label, docId: input.docId, before: this.workspace, after: input.workspace },
      burst: input.change.burst,
      atMs: Date.parse(this.config.now()),
    });
    this.workspace = input.workspace;
  }

  /**
   * Puts back the documents of one side of a step. A document that reads as it does now stays as it
   * is, stamp and all. The document the step was done in is shown if that changed it or brought it
   * back; otherwise the active one stays, or, when it is gone, the one that was active then.
   *
   * Saved like typing, after a pause: a held-down shortcut goes through many steps at once.
   */
  private restore(input: { docId: string; target: Workspace }): void {
    const from = this.workspace;
    const docs = input.target.docs.map((doc) => {
      const now = from.docs.find((candidate) => candidate.id === doc.id);
      return now !== undefined && sameContent(now, doc) ? now : { ...doc, updatedAt: this.config.now() };
    });
    let activeDocId = input.target.activeDocId;
    if (docs.some((doc) => doc.id === input.docId && !from.docs.includes(doc))) activeDocId = input.docId;
    else if (docs.some((doc) => doc.id === from.activeDocId)) activeDocId = from.activeDocId;
    this.workspace = { ...input.target, docs, activeDocId };
    this.saveSoon();
    const before = from.docs.find((doc) => doc.id === activeDocId);
    this.config.onChange({
      kind: 'restored',
      before: before === undefined ? null : before,
      switched: from.activeDocId !== activeDocId,
    });
  }

  private blockIndex(doc: Doc, blockId: string): number {
    const index = doc.blocks.findIndex((candidate) => candidate.id === blockId);
    if (index === -1) throw new Error(`document "${doc.id}" has no block "${blockId}"`);
    return index;
  }

  private saveSoon(): void {
    this.unsaved = true;
    if (this.typingTimer !== null) clearTimeout(this.typingTimer);
    this.typingTimer = setTimeout(() => {
      this.typingTimer = null;
      this.saveNow();
    }, this.config.typingSaveDelayMs);
  }

  private saveNow(): void {
    void this.save();
  }

  /**
   * Queues a write of the whole workspace behind the writes already queued. Resolves true when it
   * landed and false when it failed — the clip inbox may only drop a clip once it is really stored.
   */
  private save(): Promise<boolean> {
    this.cancelTypingTimer();
    this.unsaved = true;
    const done = this.writes.then(() => this.write());
    this.writes = done.then(() => undefined);
    return done;
  }

  /**
   * The write itself, of everything as it is now, so a save still waiting on the typing delay has
   * nothing left to do. Reports its own failure and never rejects, so the queue keeps running.
   */
  private async write(): Promise<boolean> {
    this.cancelTypingTimer();
    this.unsaved = false;
    try {
      await this.config.storage.write({ [WORKSPACE_KEY]: this.workspace });
      return true;
    } catch (error) {
      this.config.onError(`Could not save your changes: ${describeError(error)}`);
      return false;
    }
  }

  private cancelTypingTimer(): void {
    if (this.typingTimer === null) return;
    clearTimeout(this.typingTimer);
    this.typingTimer = null;
  }
}

function addingBlocks(count: number): string {
  return count === 1 ? 'adding a response' : `adding ${String(count)} responses`;
}

/**
 * The group a row holds, or null for a row of blocks in no group; only for a row that does not hold a
 * group beside something else (see `holdsGroupBesideSomething`), where a group is the row's one item.
 */
function loneGroupOf(row: DocRow): string | null {
  const first = row.items[0];
  if (first === undefined) throw new Error(`the row at ${String(row.start)} holds nothing`);
  return first.groupId;
}

/**
 * Moves one item of a row of the document — a block in no group or a whole group — left or right past
 * the item next to it in that row, or its whole row up or down past the row next to it.
 */
function moveItemOrRow(input: {
  doc: Doc;
  rows: readonly DocRow[];
  rowIndex: number;
  itemIndex: number;
  direction: 'up' | 'down' | 'left' | 'right';
}): void {
  const { doc, rows, rowIndex, itemIndex, direction } = input;
  if (direction === 'up' || direction === 'down') {
    moveRun({ doc, runs: rows, runIndex: rowIndex, direction });
    return;
  }
  const row = rows[rowIndex];
  if (row === undefined) throw new Error(`document "${doc.id}" has no row ${String(rowIndex)}`);
  const target = direction === 'left' ? itemIndex - 1 : itemIndex + 1;
  const moving = row.items[itemIndex];
  const other = row.items[target];
  if (moving === undefined) throw new Error(`the row at ${String(row.start)} has no item ${String(itemIndex)}`);
  if (other === undefined) throw new Error(`that cannot move ${direction} out of its row`);
  const order = [...row.items];
  order[itemIndex] = other;
  order[target] = moving;
  const blocks = order.flatMap((item) => doc.blocks.slice(item.start, item.end + 1));
  doc.blocks.splice(row.start, row.end - row.start + 1, ...blocks);
  // The first block of each item says where the item stands: the first item starts the row, the others continue it.
  let place = row.start;
  order.forEach((item, position) => {
    const first = doc.blocks[place];
    if (first !== undefined) first.beside = position > 0;
    place += item.end - item.start + 1;
  });
}

/**
 * Moves one run past the run next to it in `runs` — adjacent stretches of the document, such as its
 * rows or the rows of one group — both kept whole.
 */
function moveRun(input: { doc: Doc; runs: readonly BlockRun[]; runIndex: number; direction: 'up' | 'down' }): void {
  const unit = input.runs[input.runIndex];
  const other = input.runs[input.direction === 'up' ? input.runIndex - 1 : input.runIndex + 1];
  if (unit === undefined) throw new Error(`document "${input.doc.id}" has no run ${String(input.runIndex)}`);
  if (other === undefined) throw new Error(`that cannot move ${input.direction}: nothing is ${input.direction === 'up' ? 'above' : 'below'} it`);
  const moving = input.doc.blocks.splice(unit.start, unit.end - unit.start + 1);
  // Moving down, the neighbour slid up by the length of what was taken out.
  const insertAt = input.direction === 'up' ? other.start : other.end - moving.length + 1;
  input.doc.blocks.splice(insertAt, 0, ...moving);
}

/**
 * Capture order: the timestamp of the batch first, then the position inside it. Every clip of one
 * send carries the same `capturedAt`, so `sequence` is what keeps a multi-message selection in the
 * order of the conversation; the id only breaks a tie between two batches of the same millisecond.
 */
function byCaptureThenSequence(left: Clip, right: Clip): number {
  if (left.origin.capturedAt !== right.origin.capturedAt) {
    return left.origin.capturedAt < right.origin.capturedAt ? -1 : 1;
  }
  if (left.sequence !== right.sequence) return left.sequence - right.sequence;
  if (left.id === right.id) return 0;
  return left.id < right.id ? -1 : 1;
}
