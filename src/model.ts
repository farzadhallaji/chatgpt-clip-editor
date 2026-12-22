/**
 * Data model shared by the content script, the background worker, the editor and export/import.
 *
 * Everything persisted or exported is a Workspace. parseWorkspace, parseClip, parseSettings,
 * parseDisplaySettings and parseShortcuts are the only gates for data that comes from storage or
 * from an imported file: missing keys, unknown keys and wrong types are rejected with a
 * WorkspaceFormatError that names the offending path.
 */

export const WORKSPACE_FORMAT = 'chatgpt-clip-editor/workspace';
export const WORKSPACE_VERSION = 4;

/**
 * The versions written before blocks could be grouped (1), before they could sit side by side (2)
 * and before whole groups could (3). Such a workspace — the one an earlier version of the editor
 * stored, or a file it exported — is still read: a block without `groupId` is in no group, and a
 * block without `beside` starts a line of its own, as every block did then. Version 3 has the keys
 * of this one, and every one of its rows means what it meant then.
 */
const WORKSPACE_VERSION_BEFORE_GROUPS = 1;
const WORKSPACE_VERSION_BEFORE_ROWS = 2;
const WORKSPACE_VERSION_BEFORE_GROUP_ROWS = 3;

export type ChatRole = 'assistant' | 'user';

/** A block copied from a ChatGPT message. */
export type ChatgptOrigin = {
  kind: 'chatgpt';
  conversationUrl: string;
  conversationTitle: string;
  messageId: string;
  role: ChatRole;
  /** ISO 8601 timestamp of the capture. */
  capturedAt: string;
};

/** A block the user wrote in the editor. */
type ManualOrigin = {
  kind: 'manual';
  /** ISO 8601 timestamp of creation. */
  createdAt: string;
};

export type BlockOrigin = ChatgptOrigin | ManualOrigin;

/**
 * One editable unit of a document. `markdown` is Markdown with $…$ / $$…$$ math and ```svg fences.
 *
 * `groupId` names the group the block belongs to, or is null for a block in no group. A group is a
 * run of consecutive blocks of one document sharing one `groupId` (see `docRows`): the editor frames
 * it, and moves, collapses and ungroups it as one. Print and export show its blocks without a frame.
 *
 * `beside` puts something to the right of what is before it, in one row of equal columns (see
 * `docRows`), on screen, on paper and in an exported file. On a block in no group it puts the block
 * beside the block or the whole group before it; on the first block of a group it puts the whole group
 * there; on any other block of a group it puts the block beside the group's block before it, so a row
 * inside a group never reaches out of it.
 */
export type Block = {
  id: string;
  markdown: string;
  origin: BlockOrigin;
  groupId: string | null;
  beside: boolean;
};

/** A run of consecutive blocks; `start` and `end` are the indexes of its first and last block. */
export type BlockRun = { start: number; end: number };

/**
 * One column of a row of the document: a block in no group, or a whole group with its own rows. A block
 * in no group is one row of one block.
 */
export type RowItem = { groupId: string | null; start: number; end: number; rows: BlockRun[] };

/** A row of the document: one item on a line of its own, or items side by side. */
export type DocRow = { start: number; end: number; items: RowItem[] };

/**
 * The rows of a list of blocks, in order, each with its items and every group with its own rows. A
 * block with `beside` continues what is before it at its own level: the first block of an item (a
 * block in no group, or the first block of a group) puts that item beside the item before it, and any
 * other block of a group continues the row of the group's block before it. It assumes every group is
 * one unbroken run, which parseWorkspace guarantees for stored data and the store keeps true for
 * every change.
 */
export function docRows(blocks: readonly Block[]): DocRow[] {
  const rows: DocRow[] = [];
  blocks.forEach((block, index) => {
    const row = rows[rows.length - 1];
    const item = row === undefined ? undefined : row.items[row.items.length - 1];
    if (row !== undefined && item !== undefined && block.groupId !== null && item.groupId === block.groupId) {
      item.end = index;
      row.end = index;
      const groupRow = item.rows[item.rows.length - 1];
      if (block.beside && groupRow !== undefined) groupRow.end = index;
      else item.rows.push({ start: index, end: index });
      return;
    }
    const next: RowItem = { groupId: block.groupId, start: index, end: index, rows: [{ start: index, end: index }] };
    if (row !== undefined && block.beside) {
      row.items.push(next);
      row.end = index;
      return;
    }
    rows.push({ start: index, end: index, items: [next] });
  });
  return rows;
}

/**
 * True when a group stands in the row beside something else. Such a row cannot go into a group, as a
 * group cannot go inside a group.
 */
export function holdsGroupBesideSomething(row: DocRow): boolean {
  return row.items.length > 1 && row.items.some((item) => item.groupId !== null);
}

/**
 * Where the block at `blockIndex` stands among `rows` (see `docRows`): its row of the document, its item
 * in that row, and the row it is in inside that item — for a block in no group, the block alone.
 */
export type BlockPosition = {
  rowIndex: number;
  row: DocRow;
  itemIndex: number;
  item: RowItem;
  itemRowIndex: number;
  itemRow: BlockRun;
};

export function positionOf(rows: readonly DocRow[], blockIndex: number): BlockPosition {
  const rowIndex = runIndexAt(rows, blockIndex);
  const row = rows[rowIndex];
  if (row === undefined) throw new Error(`no row holds the block at ${String(blockIndex)}`);
  const itemIndex = runIndexAt(row.items, blockIndex);
  const item = row.items[itemIndex];
  if (item === undefined) throw new Error(`no item holds the block at ${String(blockIndex)}`);
  const itemRowIndex = runIndexAt(item.rows, blockIndex);
  const itemRow = item.rows[itemRowIndex];
  if (itemRow === undefined) throw new Error(`no row of its item holds the block at ${String(blockIndex)}`);
  return { rowIndex, row, itemIndex, item, itemRowIndex, itemRow };
}

/** The index, among `runs`, of the run that holds the block at `blockIndex`. */
function runIndexAt(runs: readonly BlockRun[], blockIndex: number): number {
  const runIndex = runs.findIndex((run) => run.start <= blockIndex && blockIndex <= run.end);
  if (runIndex === -1) throw new Error(`no run holds the block at ${String(blockIndex)}`);
  return runIndex;
}

export type Doc = {
  id: string;
  title: string;
  blocks: Block[];
  /** ISO 8601 timestamps. */
  createdAt: string;
  updatedAt: string;
};

/** The whole persisted state, and the payload of every exported file. Always holds at least one doc. */
export type Workspace = {
  format: typeof WORKSPACE_FORMAT;
  version: typeof WORKSPACE_VERSION;
  docs: Doc[];
  activeDocId: string;
};

/**
 * A captured piece of one ChatGPT message on its way from a chat tab to the editor.
 *
 * `sequence` is the position of this clip inside the batch it was sent with, counted from 0 in the
 * order the messages appear in the conversation. Every clip of one batch carries the same
 * `origin.capturedAt`, so the timestamp alone cannot order them and the editor would otherwise
 * append a multi-message selection in the random order of its clip ids.
 */
export type Clip = {
  id: string;
  markdown: string;
  sequence: number;
  origin: ChatgptOrigin;
};

/**
 * The settings the editor's Settings panel writes and the content script reads, under
 * `SETTINGS_KEY` in chrome.storage.local.
 *
 * `chatTools` is whether a chat tab starts with its clipping tools shown — the Clip and Send to
 * editor buttons and the part checkboxes. Each tab has a handle that hides or shows them for that
 * tab alone, for a while.
 *
 * `partCheckboxes` draws a checkbox next to every part of a message in the chat tab, so a reply can
 * be sent part by part instead of whole.
 */
export type Settings = { chatTools: boolean; partCheckboxes: boolean };

/**
 * The settings of an installation whose settings key has never been written.
 *
 * This is the one place that decides what a fresh install does: the clipping tools are shown and
 * part checkboxes are on, because that is the way of clipping this extension was asked for, and the
 * editor's Settings panel is how to turn them off. Every reader states this choice explicitly when
 * it finds no stored value; parseSettings never fills a missing key with it.
 */
export const FIRST_RUN_SETTINGS: Settings = { chatTools: true, partCheckboxes: true };

/**
 * The gate for a stored settings value: every key required, no key unknown. A value without
 * `chatTools` was written before the tools could be hidden, when a chat tab always showed them, and
 * is read as just that.
 */
export function parseSettings(value: unknown): Settings {
  const writtenBeforeChatTools = typeof value === 'object' && value !== null && !('chatTools' in value);
  if (writtenBeforeChatTools) {
    const rec = expectRecord(value, 'settings', ['partCheckboxes']);
    return { chatTools: true, partCheckboxes: expectBoolean(rec.partCheckboxes, 'settings.partCheckboxes') };
  }
  const rec = expectRecord(value, 'settings', ['chatTools', 'partCheckboxes']);
  return {
    chatTools: expectBoolean(rec.chatTools, 'settings.chatTools'),
    partCheckboxes: expectBoolean(rec.partCheckboxes, 'settings.partCheckboxes'),
  };
}

/**
 * How wide a document's column of blocks is on screen, in the editor and in an exported file. Each
 * name's width is decided in static/document.css; on paper the page's width decides.
 */
export const DOCUMENT_WIDTHS = ['narrow', 'normal', 'wide', 'extra-wide', 'full'] as const;
export type DocumentWidth = (typeof DOCUMENT_WIDTHS)[number];

/**
 * How the editor shows a document, kept apart from `Settings` because no chat tab reads it.
 *
 * `originCaptions` shows the caption under each block that names where it came from — the role and
 * a link to the conversation — on screen and on the printed page alike.
 *
 * `documentWidth` is how wide the column of blocks is (see DOCUMENT_WIDTHS).
 */
export type DisplaySettings = { originCaptions: boolean; documentWidth: DocumentWidth };

/**
 * The display settings of an editor that has never stored any: captions shown, because where a
 * block came from is worth seeing, at the width the editor has always had; the Settings panel is
 * how to change either.
 */
export const FIRST_RUN_DISPLAY_SETTINGS: DisplaySettings = { originCaptions: true, documentWidth: 'normal' };

/**
 * The gate for a stored display settings value: every key required, no key unknown. A value without
 * `documentWidth` was written before the width could be chosen, when it was always the normal one,
 * and is read as just that.
 */
export function parseDisplaySettings(value: unknown): DisplaySettings {
  const writtenBeforeWidths = typeof value === 'object' && value !== null && !('documentWidth' in value);
  if (writtenBeforeWidths) {
    const rec = expectRecord(value, 'displaySettings', ['originCaptions']);
    return { originCaptions: expectBoolean(rec.originCaptions, 'displaySettings.originCaptions'), documentWidth: 'normal' };
  }
  const rec = expectRecord(value, 'displaySettings', ['originCaptions', 'documentWidth']);
  return {
    originCaptions: expectBoolean(rec.originCaptions, 'displaySettings.originCaptions'),
    documentWidth: parseDocumentWidth(rec.documentWidth, 'displaySettings.documentWidth'),
  };
}

/** One of DOCUMENT_WIDTHS, or a WorkspaceFormatError naming `path`. */
export function parseDocumentWidth(value: unknown, path: string): DocumentWidth {
  const found = DOCUMENT_WIDTHS.find((width) => width === value);
  if (found === undefined) {
    throw new WorkspaceFormatError(path, `expected one of ${DOCUMENT_WIDTHS.join(', ')}, got ${JSON.stringify(value)}`);
  }
  return found;
}

/** The editor's commands that have keys, in the order the Settings panel lists them. */
export const SHORTCUT_COMMANDS = ['undo', 'redo', 'finishEditing'] as const;
export type ShortcutCommand = (typeof SHORTCUT_COMMANDS)[number];

/**
 * Keys pressed together. `ctrl` is Ctrl, or Cmd on a Mac keyboard. `key` is the name
 * src/editor/shortcuts.ts gives the last key: a capital letter, a digit or sign, or a name such as
 * `Enter` or `F2`.
 */
export type KeyCombination = { ctrl: boolean; alt: boolean; shift: boolean; key: string };

/** Each command has two places for keys and answers to both; null is an empty place. */
export type CommandKeys = [KeyCombination | null, KeyCombination | null];
export type Shortcuts = Record<ShortcutCommand, CommandKeys>;

/** The keys of an editor whose shortcuts were never changed; Settings can put them back. */
export const FIRST_RUN_SHORTCUTS: Shortcuts = {
  undo: [{ ctrl: true, alt: false, shift: false, key: 'Z' }, null],
  redo: [
    { ctrl: true, alt: false, shift: false, key: 'Y' },
    { ctrl: true, alt: false, shift: true, key: 'Z' },
  ],
  finishEditing: [{ ctrl: true, alt: false, shift: false, key: 'Enter' }, null],
};

/**
 * Whether keys can be a shortcut: with Ctrl or Alt, or a function key. Anything else is typing, or
 * moves around the page.
 */
export function canBeShortcut(keys: KeyCombination): boolean {
  return keys.ctrl || keys.alt || /^F([1-9]|1[0-9]|2[0-4])$/.test(keys.key);
}

export function sameKeys(left: KeyCombination, right: KeyCombination): boolean {
  return left.key === right.key && left.ctrl === right.ctrl && left.alt === right.alt && left.shift === right.shift;
}

/** The gate for a stored shortcuts value: every command with both places, no keys used twice. */
export function parseShortcuts(value: unknown): Shortcuts {
  const rec = expectRecord(value, 'shortcuts', SHORTCUT_COMMANDS);
  const shortcuts: Shortcuts = {
    undo: parseCommandKeys(rec.undo, 'shortcuts.undo'),
    redo: parseCommandKeys(rec.redo, 'shortcuts.redo'),
    finishEditing: parseCommandKeys(rec.finishEditing, 'shortcuts.finishEditing'),
  };
  const used: KeyCombination[] = [];
  for (const command of SHORTCUT_COMMANDS) {
    for (const keys of shortcuts[command]) {
      if (keys === null) continue;
      if (used.some((other) => sameKeys(other, keys))) {
        throw new WorkspaceFormatError(`shortcuts.${command}`, `the keys ${JSON.stringify(keys)} are used twice`);
      }
      used.push(keys);
    }
  }
  return shortcuts;
}

function parseCommandKeys(value: unknown, path: string): CommandKeys {
  const places = expectArray(value, path);
  if (places.length !== 2) throw new WorkspaceFormatError(path, `expected 2 places for keys, got ${String(places.length)}`);
  return [parseKeyCombination(places[0], `${path}[0]`), parseKeyCombination(places[1], `${path}[1]`)];
}

function parseKeyCombination(value: unknown, path: string): KeyCombination | null {
  if (value === null) return null;
  const rec = expectRecord(value, path, ['ctrl', 'alt', 'shift', 'key']);
  const keys: KeyCombination = {
    ctrl: expectBoolean(rec.ctrl, `${path}.ctrl`),
    alt: expectBoolean(rec.alt, `${path}.alt`),
    shift: expectBoolean(rec.shift, `${path}.shift`),
    key: expectNonEmptyString(rec.key, `${path}.key`),
  };
  if (!canBeShortcut(keys)) throw new WorkspaceFormatError(path, 'a shortcut needs Ctrl or Alt, or a function key');
  return keys;
}

export class WorkspaceFormatError extends Error {
  constructor(path: string, problem: string) {
    super(`${path}: ${problem}`);
    this.name = 'WorkspaceFormatError';
  }
}

export function newId(): string {
  return crypto.randomUUID();
}

export function parseWorkspace(value: unknown): Workspace {
  const rec = expectRecord(value, '$', ['format', 'version', 'docs', 'activeDocId']);
  if (rec.format !== WORKSPACE_FORMAT) {
    throw new WorkspaceFormatError('$.format', `expected "${WORKSPACE_FORMAT}", got ${JSON.stringify(rec.format)}`);
  }
  const version = rec.version;
  if (
    version !== WORKSPACE_VERSION &&
    version !== WORKSPACE_VERSION_BEFORE_GROUP_ROWS &&
    version !== WORKSPACE_VERSION_BEFORE_ROWS &&
    version !== WORKSPACE_VERSION_BEFORE_GROUPS
  ) {
    throw new WorkspaceFormatError(
      '$.version',
      `expected ${WORKSPACE_VERSION} (or ${WORKSPACE_VERSION_BEFORE_GROUP_ROWS}, from before groups sat side by side, ${WORKSPACE_VERSION_BEFORE_ROWS}, from before blocks did, or ${WORKSPACE_VERSION_BEFORE_GROUPS}, from before groups), got ${JSON.stringify(version)}`,
    );
  }
  const docs = expectArray(rec.docs, '$.docs').map((d, i) => parseDoc(d, `$.docs[${i}]`, version));
  if (docs.length === 0) {
    throw new WorkspaceFormatError('$.docs', 'a workspace must contain at least one document');
  }
  const docIds = new Set<string>();
  const blockIds = new Set<string>();
  docs.forEach((doc, i) => {
    if (docIds.has(doc.id)) throw new WorkspaceFormatError(`$.docs[${i}].id`, `duplicate document id "${doc.id}"`);
    docIds.add(doc.id);
    expectUnbrokenGroups(doc.blocks, `$.docs[${i}]`);
    expectNothingBesideTheStart(doc.blocks, `$.docs[${i}]`);
    doc.blocks.forEach((block, j) => {
      if (blockIds.has(block.id)) {
        throw new WorkspaceFormatError(`$.docs[${i}].blocks[${j}].id`, `duplicate block id "${block.id}"`);
      }
      blockIds.add(block.id);
    });
  });
  const activeDocId = expectString(rec.activeDocId, '$.activeDocId');
  if (!docIds.has(activeDocId)) {
    throw new WorkspaceFormatError('$.activeDocId', `no document has id "${activeDocId}"`);
  }
  return { format: WORKSPACE_FORMAT, version: WORKSPACE_VERSION, docs, activeDocId };
}

export function parseClip(value: unknown, path: string): Clip {
  const rec = expectRecord(value, path, ['id', 'markdown', 'sequence', 'origin']);
  const origin = parseOrigin(rec.origin, `${path}.origin`);
  if (origin.kind !== 'chatgpt') {
    throw new WorkspaceFormatError(`${path}.origin.kind`, 'a clip must come from ChatGPT');
  }
  return {
    id: expectNonEmptyString(rec.id, `${path}.id`),
    markdown: expectString(rec.markdown, `${path}.markdown`),
    sequence: expectIndex(rec.sequence, `${path}.sequence`),
    origin,
  };
}

function parseDoc(value: unknown, path: string, version: number): Doc {
  const rec = expectRecord(value, path, ['id', 'title', 'blocks', 'createdAt', 'updatedAt']);
  return {
    id: expectNonEmptyString(rec.id, `${path}.id`),
    title: expectString(rec.title, `${path}.title`),
    blocks: expectArray(rec.blocks, `${path}.blocks`).map((b, i) => parseBlock(b, `${path}.blocks[${i}]`, version)),
    createdAt: expectIsoTimestamp(rec.createdAt, `${path}.createdAt`),
    updatedAt: expectIsoTimestamp(rec.updatedAt, `${path}.updatedAt`),
  };
}

function parseBlock(value: unknown, path: string, version: number): Block {
  if (version === WORKSPACE_VERSION_BEFORE_GROUPS) {
    const rec = expectRecord(value, path, ['id', 'markdown', 'origin']);
    return {
      id: expectNonEmptyString(rec.id, `${path}.id`),
      markdown: expectString(rec.markdown, `${path}.markdown`),
      origin: parseOrigin(rec.origin, `${path}.origin`),
      groupId: null,
      beside: false,
    };
  }
  if (version === WORKSPACE_VERSION_BEFORE_ROWS) {
    const rec = expectRecord(value, path, ['id', 'markdown', 'origin', 'groupId']);
    return {
      id: expectNonEmptyString(rec.id, `${path}.id`),
      markdown: expectString(rec.markdown, `${path}.markdown`),
      origin: parseOrigin(rec.origin, `${path}.origin`),
      groupId: parseGroupId(rec.groupId, `${path}.groupId`),
      beside: false,
    };
  }
  const rec = expectRecord(value, path, ['id', 'markdown', 'origin', 'groupId', 'beside']);
  return {
    id: expectNonEmptyString(rec.id, `${path}.id`),
    markdown: expectString(rec.markdown, `${path}.markdown`),
    origin: parseOrigin(rec.origin, `${path}.origin`),
    groupId: parseGroupId(rec.groupId, `${path}.groupId`),
    beside: expectBoolean(rec.beside, `${path}.beside`),
  };
}

function parseGroupId(value: unknown, path: string): string | null {
  return value === null ? null : expectNonEmptyString(value, path);
}

/** Every block may sit beside what is before it (see `docRows`), but the first has nothing there. */
function expectNothingBesideTheStart(blocks: readonly Block[], path: string): void {
  if (blocks[0]?.beside === true) {
    throw new WorkspaceFormatError(`${path}.blocks[0].beside`, 'the first block has no block before it to sit beside');
  }
}

/** Every group of one document has to be one unbroken run of blocks. */
function expectUnbrokenGroups(blocks: readonly Block[], path: string): void {
  const seen = new Set<string>();
  blocks.forEach((block, index) => {
    const groupId = block.groupId;
    if (groupId === null || blocks[index - 1]?.groupId === groupId) return;
    if (seen.has(groupId)) {
      throw new WorkspaceFormatError(`${path}.blocks[${index}].groupId`, `group "${groupId}" is split: its blocks have to follow one another`);
    }
    seen.add(groupId);
  });
}

function parseOrigin(value: unknown, path: string): BlockOrigin {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new WorkspaceFormatError(path, 'expected an object');
  }
  const kind = (value as Record<string, unknown>).kind;
  if (kind === 'chatgpt') {
    const rec = expectRecord(value, path, ['kind', 'conversationUrl', 'conversationTitle', 'messageId', 'role', 'capturedAt']);
    const role = rec.role;
    if (role !== 'assistant' && role !== 'user') {
      throw new WorkspaceFormatError(`${path}.role`, `expected "assistant" or "user", got ${JSON.stringify(role)}`);
    }
    return {
      kind: 'chatgpt',
      conversationUrl: expectString(rec.conversationUrl, `${path}.conversationUrl`),
      conversationTitle: expectString(rec.conversationTitle, `${path}.conversationTitle`),
      messageId: expectString(rec.messageId, `${path}.messageId`),
      role,
      capturedAt: expectIsoTimestamp(rec.capturedAt, `${path}.capturedAt`),
    };
  }
  if (kind === 'manual') {
    const rec = expectRecord(value, path, ['kind', 'createdAt']);
    return { kind: 'manual', createdAt: expectIsoTimestamp(rec.createdAt, `${path}.createdAt`) };
  }
  throw new WorkspaceFormatError(`${path}.kind`, `expected "chatgpt" or "manual", got ${JSON.stringify(kind)}`);
}

function expectRecord(value: unknown, path: string, keys: readonly string[]): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new WorkspaceFormatError(path, 'expected an object');
  }
  const rec = value as Record<string, unknown>;
  for (const key of Object.keys(rec)) {
    if (!keys.includes(key)) throw new WorkspaceFormatError(path, `unknown key "${key}"`);
  }
  for (const key of keys) {
    if (!(key in rec)) throw new WorkspaceFormatError(path, `missing key "${key}"`);
  }
  return rec;
}

function expectArray(value: unknown, path: string): unknown[] {
  if (!Array.isArray(value)) throw new WorkspaceFormatError(path, 'expected an array');
  return value;
}

function expectString(value: unknown, path: string): string {
  if (typeof value !== 'string') throw new WorkspaceFormatError(path, 'expected a string');
  return value;
}

function expectBoolean(value: unknown, path: string): boolean {
  if (typeof value !== 'boolean') throw new WorkspaceFormatError(path, 'expected true or false');
  return value;
}

function expectNonEmptyString(value: unknown, path: string): string {
  const text = expectString(value, path);
  if (text.length === 0) throw new WorkspaceFormatError(path, 'expected a non-empty string');
  return text;
}

/** A position in a list: an integer, zero or more. */
function expectIndex(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new WorkspaceFormatError(path, `expected an integer of 0 or more, got ${JSON.stringify(value)}`);
  }
  return value;
}

function expectIsoTimestamp(value: unknown, path: string): string {
  const text = expectString(value, path);
  if (Number.isNaN(Date.parse(text))) throw new WorkspaceFormatError(path, `not a timestamp: "${text}"`);
  return text;
}
