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
 * Every change also keeps each group one unbroken run of blocks and each row inside one group (see
 * `blockUnits` and `blockRows`): a block in a row moves only along it, a block in a group moves only
 * inside it, past whole rows, and a block in neither moves past whole groups and rows; a block
 * inserted or put back between two blocks of one group joins that group; and the pieces a block is
 * split into are one group, or stay in the group the block was in.
 */

import { describeError } from '../errorText';
import type { Block, BlockRun, ChatgptOrigin, Clip, Doc, Workspace } from '../model';
import {
  WORKSPACE_FORMAT,
  WORKSPACE_VERSION,
  WorkspaceFormatError,
  blockRows,
  blockUnits,
  groupRows,
  parseClip,
  parseWorkspace,
  runIndexAt,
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
   * The new block goes below the block — below its whole row when it sits in one — and joins the
   * block's group, if it has one.
   */
  insertTextBlockAfter(input: { docId: string; afterBlockId: string; markdown: string }): string {
    const doc = this.draftOf(input.docId);
    const index = this.blockIndex(doc, input.afterBlockId);
    const after = doc.blocks[index];
    if (after === undefined) throw new Error(`block "${input.afterBlockId}" vanished while inserting`);
    const block = this.manualBlock({ markdown: input.markdown, groupId: after.groupId });
    doc.blocks.splice(runAt(blockRows(doc.blocks), index).end + 1, 0, block);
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
   * Left and right swap the block with its neighbour in its row. Up and down move the block's whole
   * row: inside a group past the row next to it, in no group past the whole unit next to it — a row
   * or an entire group — so nothing ever lands inside a row or a group.
   */
  moveBlock(input: { docId: string; blockId: string; direction: 'up' | 'down' | 'left' | 'right' }): void {
    const doc = this.draftOf(input.docId);
    const index = this.blockIndex(doc, input.blockId);
    const block = doc.blocks[index];
    if (block === undefined) throw new Error(`block "${input.blockId}" vanished while moving`);
    const row = runAt(blockRows(doc.blocks), index);
    if (input.direction === 'left' || input.direction === 'right') {
      const target = input.direction === 'left' ? index - 1 : index + 1;
      const neighbour = doc.blocks[target];
      if (neighbour === undefined || target < row.start || target > row.end) {
        throw new Error(`block "${input.blockId}" cannot move ${input.direction} out of its row`);
      }
      doc.blocks[target] = block;
      doc.blocks[index] = neighbour;
      // `beside` belongs to the place in the row: the first block starts it, the others continue it.
      for (let at = row.start; at <= row.end; at++) {
        const member = doc.blocks[at];
        if (member !== undefined) member.beside = at !== row.start;
      }
    } else if (block.groupId === null) {
      const units = blockUnits(doc.blocks);
      moveRun({ doc, runs: units, runIndex: runIndexAt(units, index), direction: input.direction });
    } else {
      const rows = groupRows(doc.blocks, block.groupId);
      const runIndex = runIndexAt(rows, index);
      if (rows[input.direction === 'up' ? runIndex - 1 : runIndex + 1] === undefined) {
        throw new Error(`block "${input.blockId}" cannot move ${input.direction} out of its group`);
      }
      moveRun({ doc, runs: rows, runIndex, direction: input.direction });
    }
    this.commitDoc({ doc, change: { label: 'moving a block', burst: null } });
    this.saveNow();
    this.config.onChange({ kind: 'blocks', docId: doc.id, flashBlockIds: [] });
  }

  /** Moves a whole group past the unit next to it: a row in no group, or another whole group. */
  moveGroup(input: { docId: string; groupId: string; direction: 'up' | 'down' }): void {
    const doc = this.draftOf(input.docId);
    const units = blockUnits(doc.blocks);
    const unitIndex = units.findIndex((unit) => unit.groupId === input.groupId);
    if (unitIndex === -1) throw new Error(`document "${doc.id}" has no group "${input.groupId}"`);
    moveRun({ doc, runs: units, runIndex: unitIndex, direction: input.direction });
    this.commitDoc({ doc, change: { label: 'moving a group', burst: null } });
    this.saveNow();
    this.config.onChange({ kind: 'blocks', docId: doc.id, flashBlockIds: [] });
  }

  /**
   * Puts the block and the unit below it in one group: the units that hold them — each a row in no
   * group or a whole group — become a single group. Only the last block of its unit can do this; it
   * keeps the id of the block's own group, else that of the group below, else a new one.
   */
  groupWithNext(input: { docId: string; blockId: string }): void {
    const doc = this.draftOf(input.docId);
    const index = this.blockIndex(doc, input.blockId);
    const units = blockUnits(doc.blocks);
    const upperIndex = runIndexAt(units, index);
    const upper = units[upperIndex];
    const lower = units[upperIndex + 1];
    if (upper === undefined) throw new Error(`block "${input.blockId}" vanished while grouping`);
    if (index !== upper.end) {
      throw new Error(
        upper.groupId === null
          ? `block "${input.blockId}" sits in a row with the block after it: group from the row's last block`
          : `block "${input.blockId}" is already in one group with the block below it`,
      );
    }
    if (lower === undefined) throw new Error('the last block has no block below it to group with');
    let groupId: string;
    if (upper.groupId !== null) groupId = upper.groupId;
    else if (lower.groupId !== null) groupId = lower.groupId;
    else groupId = this.config.makeId();
    for (let at = upper.start; at <= lower.end; at++) {
      const member = doc.blocks[at];
      if (member !== undefined) member.groupId = groupId;
    }
    this.commitDoc({ doc, change: { label: 'grouping', burst: null } });
    this.saveNow();
    this.config.onChange({ kind: 'blocks', docId: doc.id, flashBlockIds: [] });
  }

  /** Takes every block of the group out of it; the blocks stay where they are. */
  ungroup(input: { docId: string; groupId: string }): void {
    const doc = this.draftOf(input.docId);
    const members = doc.blocks.filter((block) => block.groupId === input.groupId);
    if (members.length === 0) throw new Error(`document "${doc.id}" has no group "${input.groupId}"`);
    for (const member of members) member.groupId = null;
    this.commitDoc({ doc, change: { label: 'ungrouping', burst: null } });
    this.saveNow();
    this.config.onChange({ kind: 'blocks', docId: doc.id, flashBlockIds: [] });
  }

  /**
   * Removes the block. When it was the first of a row, the block after it starts what is left of the
   * row, rather than joining the block before the deleted one.
   */
  deleteBlock(input: { docId: string; blockId: string }): void {
    const doc = this.draftOf(input.docId);
    const index = this.blockIndex(doc, input.blockId);
    const removed = doc.blocks.splice(index, 1)[0];
    if (removed === undefined) throw new Error(`block "${input.blockId}" vanished while deleting`);
    const follower = doc.blocks[index];
    if (!removed.beside && follower !== undefined) follower.beside = false;
    this.commitDoc({ doc, change: { label: 'deleting a block', burst: null } });
    this.saveNow();
    this.config.onChange({ kind: 'blocks', docId: doc.id, flashBlockIds: [] });
  }

  /**
   * Replaces the block with one block per piece of its Markdown (see src/render/split.ts), each with the
   * block's origin. The pieces join the block's group, or make a new one. Only a block on a line of its
   * own can be split: a row has no place for a block below another.
   *
   * The first piece keeps the block's id, by which the clip inbox knows a clip it already delivered.
   */
  splitBlock(input: { docId: string; blockId: string; pieces: string[] }): void {
    const doc = this.draftOf(input.docId);
    const index = this.blockIndex(doc, input.blockId);
    const block = doc.blocks[index];
    if (block === undefined) throw new Error(`block "${input.blockId}" vanished while splitting`);
    if (input.pieces.length < 2) throw new Error('this block has only one part, so there is nothing to split');
    const row = runAt(blockRows(doc.blocks), index);
    if (row.start !== row.end) throw new Error('a block that shares its line with another cannot be split');
    const newGroupId = block.groupId === null ? this.config.makeId() : null;
    const blocks: Block[] = input.pieces.map((markdown, at) => ({
      id: at === 0 ? block.id : this.config.makeId(),
      markdown,
      origin: block.origin,
      groupId: newGroupId === null ? block.groupId : newGroupId,
      beside: false,
    }));
    doc.blocks.splice(index, 1, ...blocks);
    this.commitDoc({ doc, change: { label: 'splitting a block', burst: null } });
    this.saveNow();
    this.config.onChange({ kind: 'blocks', docId: doc.id, flashBlockIds: blocks.map((piece) => piece.id) });
  }

  /**
   * Puts the block beside the block before it, in that block's row, or back below it at the start of
   * a row of its own; the blocks after it in its row stay beside it.
   */
  setBeside(input: { docId: string; blockId: string; beside: boolean }): void {
    const doc = this.draftOf(input.docId);
    const index = this.blockIndex(doc, input.blockId);
    const block = doc.blocks[index];
    if (block === undefined) throw new Error(`block "${input.blockId}" vanished while placing it`);
    if (block.beside === input.beside) return;
    if (input.beside) {
      const before = doc.blocks[index - 1];
      if (before === undefined) throw new Error('the first block has no block before it to sit beside');
      if (before.groupId !== block.groupId) {
        throw new Error('a block can only sit beside the block before it when both are in the same group');
      }
    }
    block.beside = input.beside;
    this.commitDoc({ doc, change: { label: input.beside ? 'putting a block beside another' : 'putting a block below another', burst: null } });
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

function runAt(runs: readonly BlockRun[], blockIndex: number): BlockRun {
  const run = runs[runIndexAt(runs, blockIndex)];
  if (run === undefined) throw new Error(`no run holds the block at ${String(blockIndex)}`);
  return run;
}

/**
 * Moves one run past the run next to it in `runs` — adjacent stretches of the document, such as its
 * units or the rows of one group — both kept whole.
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
