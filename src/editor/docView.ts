/**
 * The active document in the main area: one element per block, the hover tools, and the side-by-side
 * source/preview editor.
 *
 * The view never mutates the workspace: every tool calls the store, and the store calls back with
 * what changed (see ./app.ts), which is when the view redraws exactly that part. The one thing the
 * view keeps itself is which blocks and groups are collapsed: that is how this tab shows the
 * document, not part of it, so it is neither saved nor exported, and print shows every block whole.
 *
 * A group (see `docRows`) is drawn as a framed section: a header with the group's own tools, then its
 * blocks and rows. Print and export show the blocks without the frame. Blocks side by side, and whole
 * groups beside blocks or other groups, are drawn in a `.cd-row` of equal columns, here, on paper and
 * in an export alike.
 *
 * A picture of a rendered block is resized with the corner handle of ./pictureHandle.ts, which
 * writes its width into the block's Markdown (see `withPictureWidth`).
 *
 * The split tool cuts a block into smaller ones (see src/render/split.ts), which can then be grouped.
 *
 * An undone or redone step is drawn with the blocks it changed flashing, the first of them scrolled
 * into view. The source of the block being edited follows it too, with the caret where the text
 * changed, so undo takes back typing in the open editor like everything else.
 *
 * The copy tool puts a block on the clipboard as its Markdown, or as LaTeX to paste into a document of
 * one's own (see src/render/latex.ts).
 *
 * Pictures come in as `data:` pictures (see ./pastedImages.ts): pasted or dropped into a block's
 * source, picked with its Image… tool, or pasted on the page outside any field, which adds them as a
 * new block at the end of the document.
 */

import { describeError } from '../errorText';
import type { Block, BlockRun, Doc, DocRow, RowItem } from '../model';
import { docRows, holdsGroupBesideSomething, positionOf } from '../model';
import { blockLatexDraft, unsupportedCharactersNote } from '../render/latex';
import { SHOWABLE_IMAGE_TYPES, renderMarkdown, withPictureWidth } from '../render/markdown';
import { splitMarkdown } from '../render/split';
import { changedBlockIds, endOfChange, sameLayout } from './history';
import { finishLatex } from './latexOutput';
import { imageFilesIn, imagesAsMarkdown, withParagraphAt } from './pastedImages';
import type { PictureResize } from './pictureHandle';
import { PictureHandle } from './pictureHandle';
import type { ToastHost } from './toast';
import type { TextChange, WorkspaceStore } from './workspaceStore';

export type DocViewElements = {
  /** The scrolling area that holds the document. */
  docArea: HTMLElement;
};

type DocViewConfig = {
  elements: DocViewElements;
  store: WorkspaceStore;
  toasts: ToastHost;
  /** The keys that finish editing a block, as text, or null when it has none but Escape. */
  finishEditingKeys: () => string | null;
  /** The most bytes one pasted, dropped or picked picture may have. */
  imageMaxBytes: number;
};

/** The source editor of the block being edited. `take` puts what its source now holds in the document. */
type OpenEditor = {
  blockId: string;
  area: HTMLTextAreaElement;
  preview: HTMLElement;
  doneTool: HTMLButtonElement;
  take: (change: TextChange) => void;
};

const PICTURE_ADDED: TextChange = { label: 'adding a picture', burst: null };
const EMPTY_BLOCK_TEXT = 'Empty block — press Edit to write something.';
const COLLAPSED_CLASS = 'ed-collapsed';
const COLLAPSE_TOOL = { label: '▾', title: 'Collapse this block' };
const EXPAND_TOOL = { label: '▸', title: 'Expand this block' };
const GROUP_COLLAPSED_CLASS = 'ed-group-collapsed';
const COLLAPSE_GROUP_TOOL = { label: '▾', title: 'Collapse this group' };
const EXPAND_GROUP_TOOL = { label: '▸', title: 'Expand this group' };

/**
 * What a block's tools may do where it stands. Up and down move its whole row: inside its group a row
 * of the group, in no group a row of the document; left and right move it along a row of more than one
 * block or group (`inRow`). `beside` is whether it stands beside the block before it — never for the
 * first block of a group, whose `beside` places the whole group (see `GroupPlace`).
 */
type BlockPlace = {
  canMoveUp: boolean;
  canMoveDown: boolean;
  inRow: boolean;
  canMoveLeft: boolean;
  canMoveRight: boolean;
  beside: boolean;
  canSitBeside: boolean;
  firstOfGroup: boolean;
  grouping: Grouping;
};
/** What a group's own tools may do where it stands: they move and place it like a block in no group. */
type GroupPlace = {
  canMoveUp: boolean;
  canMoveDown: boolean;
  inRow: boolean;
  canMoveLeft: boolean;
  canMoveRight: boolean;
  beside: boolean;
  canSitBeside: boolean;
};
/** Whether a block can be grouped with the one below it, or what is in the way. */
type Grouping = 'possible' | 'grouped-already' | 'group-in-row' | 'not-last-in-row' | 'nothing-below' | 'group-in-row-below';
const GROUP_TOOL_TITLES: Record<Grouping, string> = {
  possible: 'Group with the block below',
  'grouped-already': 'Already in a group with the next block: press Ungroup first to group them another way',
  'group-in-row': 'A group stands beside something in this row, and a group cannot go inside a group: put them on lines of their own first',
  'not-last-in-row': 'Group this row from its last block',
  'nothing-below': 'There is no block below to group with',
  'group-in-row-below': 'A group stands beside something in the row below, and a group cannot go inside a group',
};
const BESIDE_TOOL_TITLE_FIRST_OF_GROUP = 'The first block of a group starts its first row: use Beside on the group to put the whole group beside';
const COPY_TOOL_TITLE = 'Copy this block';
const SPLIT_TOOL_TITLE = 'Split this block into smaller blocks';
const SPLIT_TOOL_TITLE_IN_ROW = 'A block that shares its line cannot be split: put it on a line of its own first';
const SPLIT_TOOL_TITLE_ONE_PART = 'This block has only one part, so there is nothing to split';
const SVG_NAMESPACE = 'http://www.w3.org/2000/svg';

const EMPTY_DOC_TEXT =
  'No blocks yet. Clip a response from a ChatGPT tab, pull one in with “From open tabs”, or add a text block.';

export class DocView {
  private readonly config: DocViewConfig;
  private readonly article: HTMLElement;
  private readonly emptyHint: HTMLParagraphElement;
  private blockElements = new Map<string, HTMLElement>();
  private editingBlockId: string | null = null;
  /**
   * The blocks shown collapsed, by id. Ids are unique across documents, so the set outlives switching
   * documents and redraws; a deleted block's id stays, so Undo brings the block back as it was.
   */
  private readonly collapsedBlockIds = new Set<string>();
  /** The groups shown collapsed, by id: only the first lines of their first block stay in view. */
  private readonly collapsedGroupIds = new Set<string>();
  private groupElements = new Map<string, HTMLElement>();
  private openEditor: OpenEditor | null = null;
  private readonly pictureHandle: PictureHandle;
  /** The copy menu that is open, with the tool that opened it. */
  private openCopyMenu: { menu: HTMLElement; button: HTMLButtonElement } | null = null;
  /** Takes away the toast that offers to undo the latest change, when one was shown. */
  private withdrawUndo: (() => void) | null = null;

  constructor(config: DocViewConfig) {
    this.config = config;
    this.article = document.createElement('article');
    this.article.className = 'cd-doc';
    this.emptyHint = document.createElement('p');
    this.emptyHint.className = 'ed-doc-hint';
    this.emptyHint.textContent = EMPTY_DOC_TEXT;
    config.elements.docArea.replaceChildren(this.article);
    this.pictureHandle = new PictureHandle({
      area: config.elements.docArea,
      onResize: (change) => {
        this.resizePicture(change);
      },
    });
    // A paste with nothing focused is dispatched at the body, and every other one passes through it.
    document.body.addEventListener('paste', (event) => {
      this.pasteOnPage(event);
    });
    // An open copy menu closes on a click anywhere outside it and its tool, and on Escape.
    document.addEventListener('click', (event) => {
      const open = this.openCopyMenu;
      if (open === null) return;
      const target = event.target;
      if (target instanceof Node && (open.menu.contains(target) || open.button.contains(target))) return;
      this.closeCopyMenu();
    });
    document.addEventListener('keydown', (event) => {
      const open = this.openCopyMenu;
      if (event.key !== 'Escape' || open === null) return;
      this.closeCopyMenu();
      open.button.focus();
    });
  }

  render(): void {
    this.renderBlocks([]);
  }

  /** Rebuilds the block list. A block being edited keeps its element, so the source stays as typed. */
  renderBlocks(flashBlockIds: string[]): void {
    const doc = this.config.store.activeDoc();
    const editingId = this.editingBlockId;
    if (editingId !== null && !doc.blocks.some((block) => block.id === editingId)) {
      this.editingBlockId = null;
      this.openEditor = null;
    }
    // The open editor's element is taken out of the page and put back, which loses the focus.
    const typing = this.openEditor !== null && document.activeElement === this.openEditor.area;
    this.pictureHandle.hide();
    this.closeCopyMenu();
    const elements = new Map<string, HTMLElement>();
    const groups = new Map<string, HTMLElement>();
    const rows = docRows(doc.blocks);
    const blocksOf = (run: BlockRun): HTMLElement[] => {
      const rowElements: HTMLElement[] = [];
      for (let index = run.start; index <= run.end; index++) {
        const block = doc.blocks[index];
        if (block === undefined) throw new Error(`document "${doc.id}" has no block at ${String(index)}`);
        const element = this.blockElementFor({ doc, block, index });
        elements.set(block.id, element);
        rowElements.push(element);
      }
      return rowElements;
    };
    const children = rows.map((row, rowIndex) =>
      rowOf(
        row.items.map((item, itemIndex) => {
          const itemRows = item.rows.map((itemRow) => rowOf(blocksOf(itemRow)));
          if (item.groupId === null) return rowOf(itemRows);
          const section = this.buildGroup({
            doc,
            groupId: item.groupId,
            children: itemRows,
            blockCount: item.end - item.start + 1,
            place: groupPlace({ doc, rowCount: rows.length, row, rowIndex, item, itemIndex }),
          });
          groups.set(item.groupId, section);
          return section;
        }),
      ),
    );
    this.blockElements = elements;
    this.groupElements = groups;
    this.article.replaceChildren(...children);
    if (doc.blocks.length === 0) this.article.append(this.emptyHint);
    this.flash(flashBlockIds);
    // After the flash, which expands a collapsed group: a source out of sight cannot take the focus.
    if (typing && this.openEditor !== null) this.openEditor.area.focus({ preventScroll: true });
  }

  /**
   * Draws the active document after a step was undone or redone. `before` is that document as it was
   * until then, or null when the step brought it back; `switched` is whether another one was shown.
   */
  renderRestored(change: { before: Doc | null; switched: boolean }): void {
    const { before, switched } = change;
    const doc = this.config.store.activeDoc();
    const changed = before === null ? [] : changedBlockIds({ before, after: doc });
    const only = changed.length === 1 ? changed[0] : undefined;
    if (before === null || switched || !sameLayout(before, doc)) {
      this.renderBlocks(changed);
    } else if (only !== undefined && only !== this.editingBlockId) {
      // One block reads differently, as when typing is undone: the others stay as they are drawn.
      this.pictureHandle.hide();
      this.closeCopyMenu();
      this.rebuildBlock(only);
      this.flash(changed);
    } else if (changed.length > 1) {
      this.renderBlocks(changed);
    }
    if (before !== null) this.followInOpenEditor({ before, after: doc });
  }

  /** The block being edited may read differently after an undo or a redo: its source shows what it holds now. */
  private followInOpenEditor(versions: { before: Doc; after: Doc }): void {
    const open = this.openEditor;
    if (open === null) return;
    const [before, after] = [versions.before, versions.after].map((doc) => doc.blocks.find((block) => block.id === open.blockId));
    if (before === undefined || after === undefined || before.markdown === after.markdown) return;
    open.area.value = after.markdown;
    growTextarea(open.area);
    paint(open.preview, after.markdown);
    const caret = endOfChange({ before: before.markdown, after: after.markdown });
    open.area.setSelectionRange(caret, caret);
    // The source is as tall as its text, so the change can be out of sight: getting the focus anew
    // scrolls to the caret. Focus that is elsewhere, as on the Undo button, stays there.
    if (document.activeElement !== open.area) return;
    open.area.blur();
    open.area.focus();
  }

  /** The next change is here, so the toast that offered to undo the one before it is out of date. */
  withdrawUndoOffer(): void {
    if (this.withdrawUndo === null) return;
    this.withdrawUndo();
    this.withdrawUndo = null;
  }

  /** The editor's keys changed: the open editor names them. */
  showFinishEditingKeys(): void {
    if (this.openEditor !== null) nameTool(this.openEditor.doneTool, doneTitle(this.config.finishEditingKeys()));
  }

  /** The markdown of one block changed somewhere else; the open editor already shows its own text. */
  onBlockMarkdownChanged(blockId: string): void {
    if (this.editingBlockId === blockId) return;
    this.rebuildBlock(blockId);
  }

  editBlock(blockId: string): void {
    // A block of a collapsed group may be out of sight; editing it opens the group.
    this.expandGroupOf(blockId);
    if (this.editingBlockId !== blockId) {
      this.finishEditing();
      this.editingBlockId = blockId;
      this.rebuildBlock(blockId);
    }
    const open = this.openEditor;
    if (open === null || open.blockId !== blockId) return;
    growTextarea(open.area);
    open.area.focus();
    open.area.setSelectionRange(open.area.value.length, open.area.value.length);
  }

  /** Closes the open editor, if there is one; what was typed is in the document already. */
  finishEditing(): void {
    const blockId = this.editingBlockId;
    if (blockId === null) return;
    this.editingBlockId = null;
    this.openEditor = null;
    this.rebuildBlock(blockId);
  }

  isEditing(): boolean {
    return this.editingBlockId !== null;
  }

  private rebuildBlock(blockId: string): void {
    const doc = this.config.store.activeDoc();
    const index = doc.blocks.findIndex((candidate) => candidate.id === blockId);
    const block = index === -1 ? undefined : doc.blocks[index];
    const previous = this.blockElements.get(blockId);
    if (block === undefined || previous === undefined) {
      // The block or its element is not where this view last saw it; redraw the whole list.
      this.renderBlocks([]);
      return;
    }
    const element = this.blockElementFor({ doc, block, index });
    previous.replaceWith(element);
    this.blockElements.set(blockId, element);
  }

  /**
   * The element for one block: the editor when it is the block being edited (keeping the element the
   * open editor already lives in), otherwise the rendered view.
   */
  private blockElementFor(context: { doc: Doc; block: Block; index: number }): HTMLElement {
    if (context.block.id !== this.editingBlockId) return this.buildRenderedBlock(context);
    const open = this.openEditor;
    if (open !== null && open.blockId === context.block.id) {
      const kept = this.blockElements.get(context.block.id);
      if (kept !== undefined) return kept;
    }
    return this.buildEditingBlock({ doc: context.doc, block: context.block });
  }

  private buildRenderedBlock(context: { doc: Doc; block: Block; index: number }): HTMLElement {
    const docId = context.doc.id;
    const blockId = context.block.id;
    const place = blockPlace(context.doc, context.index);
    const beside = place.beside;
    const element = blockShell(blockId);
    const move = (direction: 'up' | 'down' | 'left' | 'right'): void => {
      this.finishEditing();
      this.run(() => {
        this.config.store.moveBlock({ docId, blockId, direction });
      });
    };

    const collapseTool = toolButton({
      label: COLLAPSE_TOOL.label,
      title: COLLAPSE_TOOL.title,
      enabled: true,
      run: () => {
        if (this.collapsedBlockIds.has(blockId)) this.collapsedBlockIds.delete(blockId);
        else this.collapsedBlockIds.add(blockId);
        showCollapsed({ element, tool: collapseTool, collapsed: this.collapsedBlockIds.has(blockId) });
      },
    });
    showCollapsed({ element, tool: collapseTool, collapsed: this.collapsedBlockIds.has(blockId) });

    const tools = document.createElement('div');
    tools.className = 'ed-block-tools';
    tools.append(
      collapseTool,
      toolButton({
        label: 'Edit',
        title: 'Edit the Markdown and LaTeX source',
        enabled: true,
        run: () => {
          this.editBlock(blockId);
        },
      }),
      this.copyTool(blockId),
      toolButton({
        label: '↑',
        title: place.inRow ? 'Move this row up' : 'Move this block up',
        enabled: place.canMoveUp,
        run: () => {
          move('up');
        },
      }),
      toolButton({
        label: '↓',
        title: place.inRow ? 'Move this row down' : 'Move this block down',
        enabled: place.canMoveDown,
        run: () => {
          move('down');
        },
      }),
    );
    if (place.inRow) {
      tools.append(
        toolButton({
          label: '←',
          title: 'Move this block left',
          enabled: place.canMoveLeft,
          run: () => {
            move('left');
          },
        }),
        toolButton({
          label: '→',
          title: 'Move this block right',
          enabled: place.canMoveRight,
          run: () => {
            move('right');
          },
        }),
      );
    }
    tools.append(
      toolButton({
        label: '+',
        title: 'Insert a text block below',
        enabled: true,
        run: () => {
          this.finishEditing();
          this.run(() => {
            const created = this.config.store.insertTextBlockAfter({
              docId,
              afterBlockId: blockId,
              markdown: '',
            });
            this.editBlock(created);
          });
        },
      }),
      toolButton({
        label: beside ? 'Below' : 'Beside',
        title: beside
          ? 'Put this block below the one before it, on a line of its own'
          : place.firstOfGroup
            ? BESIDE_TOOL_TITLE_FIRST_OF_GROUP
            : context.block.groupId === null
              ? 'Put this block beside the block or group before it'
              : 'Put this block beside the one before it',
        enabled: beside || place.canSitBeside,
        run: () => {
          this.finishEditing();
          this.run(() => {
            this.config.store.setBeside({ docId, blockId, beside: !beside });
          });
        },
      }),
      toolButton({
        label: 'Group',
        title: GROUP_TOOL_TITLES[place.grouping],
        enabled: place.grouping === 'possible',
        run: () => {
          this.finishEditing();
          this.run(() => {
            this.config.store.groupWithNext({ docId, blockId });
          });
        },
      }),
      this.splitTool({ docId, block: context.block, inRow: place.inRow }),
      toolButton({
        label: 'Delete',
        title: 'Delete this block',
        enabled: true,
        run: () => {
          this.finishEditing();
          this.run(() => {
            this.config.store.deleteBlock({ docId, blockId });
            this.offerUndo('Block deleted');
          });
        },
      }),
    );

    const content = document.createElement('div');
    content.className = 'cd-content';
    paint(content, context.block.markdown);
    content.addEventListener('dblclick', () => {
      this.editBlock(blockId);
    });

    element.append(tools, content, originCaption(context.block));
    return element;
  }

  private buildEditingBlock(context: { doc: Doc; block: Block }): HTMLElement {
    const docId = context.doc.id;
    const blockId = context.block.id;
    const element = blockShell(blockId);
    element.classList.add('ed-editing');

    const tools = document.createElement('div');
    tools.className = 'ed-block-tools';
    const area = document.createElement('textarea');
    area.className = 'ed-source';
    area.spellcheck = false;
    area.value = context.block.markdown;
    area.setAttribute('aria-label', 'Markdown and LaTeX source');

    const picker = document.createElement('input');
    picker.type = 'file';
    picker.accept = SHOWABLE_IMAGE_TYPES.join(',');
    picker.multiple = true;
    picker.hidden = true;
    picker.addEventListener('change', () => {
      const files = picker.files === null ? [] : [...picker.files];
      picker.value = '';
      if (files.length > 0) this.insertImages({ docId, blockId, area, files });
    });
    const doneTool = toolButton({
      label: 'Done',
      title: doneTitle(this.config.finishEditingKeys()),
      enabled: true,
      run: () => {
        this.finishEditing();
      },
    });
    tools.append(
      toolButton({
        label: 'Image…',
        title: 'Insert a picture from a file (or paste or drop one into the source)',
        enabled: true,
        run: () => {
          picker.click();
        },
      }),
      doneTool,
      picker,
    );

    const preview = document.createElement('div');
    preview.className = 'cd-content ed-preview';
    paint(preview, context.block.markdown);

    const take = (change: TextChange): void => {
      growTextarea(area);
      paint(preview, area.value);
      this.run(() => {
        this.config.store.setBlockMarkdown({ docId, blockId, markdown: area.value, change });
      });
    };
    // Every new line starts a burst of its own, so undo takes back fast typing a line at a time.
    let linesTyped = 0;
    area.addEventListener('input', (event) => {
      const inputType = event instanceof InputEvent ? event.inputType : '';
      if (inputType === 'insertLineBreak') linesTyped += 1;
      take(textChange({ inputType, linesTyped }));
    });
    area.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      this.finishEditing();
    });
    area.addEventListener('paste', (event) => {
      const files = imageFilesIn(event.clipboardData);
      if (files.length === 0) return;
      event.preventDefault();
      this.insertImages({ docId, blockId, area, files });
    });
    // A drag only says that it carries files; which ones is known once they are dropped.
    area.addEventListener('dragover', (event) => {
      if (event.dataTransfer !== null && event.dataTransfer.types.includes('Files')) event.preventDefault();
    });
    area.addEventListener('drop', (event) => {
      const files = imageFilesIn(event.dataTransfer);
      if (files.length === 0) return;
      event.preventDefault();
      this.insertImages({ docId, blockId, area, files });
    });

    const pane = document.createElement('div');
    pane.className = 'ed-edit';
    pane.append(area, preview);

    element.append(tools, pane, originCaption(context.block));
    this.openEditor = { blockId, area, preview, doneTool, take };
    return element;
  }

  /**
   * Puts the pictures into a block being edited, as a paragraph at the caret, the same way typing gets
   * there. Reading them takes a moment; if the editor was closed meanwhile, they are added
   * to the end of the block instead of being lost with the closed editor.
   */
  private insertImages(target: { docId: string; blockId: string; area: HTMLTextAreaElement; files: File[] }): void {
    const start = target.area.selectionStart;
    const end = target.area.selectionEnd;
    imagesAsMarkdown({ files: target.files, maxBytes: this.config.imageMaxBytes }).then(
      (markdown) => {
        const open = this.openEditor;
        if (open !== null && open.area === target.area) {
          const placed = withParagraphAt({ text: target.area.value, start, end, insert: markdown });
          target.area.value = placed.text;
          target.area.setSelectionRange(placed.caret, placed.caret);
          open.take(PICTURE_ADDED);
          return;
        }
        this.run(() => {
          const block = this.config.store.docById(target.docId).blocks.find((candidate) => candidate.id === target.blockId);
          if (block === undefined) throw new Error('the block the picture was meant for is gone');
          const placed = withParagraphAt({ text: block.markdown, start: block.markdown.length, end: block.markdown.length, insert: markdown });
          this.config.store.setBlockMarkdown({
            docId: target.docId,
            blockId: target.blockId,
            markdown: placed.text,
            change: PICTURE_ADDED,
          });
        });
      },
      (error: unknown) => {
        this.config.toasts.show({ message: describeError(error), kind: 'error' });
      },
    );
  }

  /**
   * A picture pasted on the page — not into a field, which handles its own paste — becomes a new
   * block at the end of the active document.
   */
  private pasteOnPage(event: ClipboardEvent): void {
    if (event.defaultPrevented) return;
    const target = event.target;
    if (target instanceof HTMLElement && (target.closest('input, textarea, select') !== null || target.isContentEditable)) {
      return;
    }
    const files = imageFilesIn(event.clipboardData);
    if (files.length === 0) return;
    event.preventDefault();
    const docId = this.config.store.activeDoc().id;
    imagesAsMarkdown({ files, maxBytes: this.config.imageMaxBytes }).then(
      (markdown) => {
        this.run(() => {
          const created = this.config.store.appendTextBlock({ docId, markdown });
          this.flash([created]);
          this.config.toasts.show({
            message: files.length === 1 ? 'Added the pasted picture as a new block' : `Added the ${String(files.length)} pasted pictures as a new block`,
            kind: 'info',
          });
        });
      },
      (error: unknown) => {
        this.config.toasts.show({ message: describeError(error), kind: 'error' });
      },
    );
  }

  /** Writes the width the picture handle chose into the block's Markdown, which redraws the block. */
  private resizePicture(change: PictureResize): void {
    this.run(() => {
      const doc = this.config.store.activeDoc();
      const block = doc.blocks.find((candidate) => candidate.id === change.blockId);
      if (block === undefined) throw new Error('The block of that picture is no longer in the document.');
      const markdown = withPictureWidth({ markdown: block.markdown, number: change.number, widthPercent: change.widthPercent });
      this.config.store.setBlockMarkdown({
        docId: doc.id,
        blockId: block.id,
        markdown,
        // The arrow keys go a few percent at a time; going on with them is one resize.
        change: { label: 'resizing a picture', burst: `resizing picture ${String(change.number)}` },
      });
    });
  }

  /**
   * The framed section of one group: a header naming how many blocks it holds, with the group's own
   * tools, then its blocks and rows.
   */
  private buildGroup(context: { doc: Doc; groupId: string; children: HTMLElement[]; blockCount: number; place: GroupPlace }): HTMLElement {
    const docId = context.doc.id;
    const groupId = context.groupId;
    const place = context.place;
    const move = (direction: 'up' | 'down' | 'left' | 'right'): void => {
      this.finishEditing();
      this.run(() => {
        this.config.store.moveGroup({ docId, groupId, direction });
      });
    };
    const section = document.createElement('section');
    section.className = 'ed-group';
    section.dataset.groupId = groupId;

    const head = document.createElement('div');
    head.className = 'ed-group-head';
    const label = document.createElement('span');
    label.className = 'ed-group-label';
    const count = context.blockCount;
    label.textContent = count === 1 ? 'Group · 1 block' : `Group · ${String(count)} blocks`;

    const collapseTool = toolButton({
      label: COLLAPSE_GROUP_TOOL.label,
      title: COLLAPSE_GROUP_TOOL.title,
      enabled: true,
      run: () => {
        if (this.collapsedGroupIds.has(groupId)) this.collapsedGroupIds.delete(groupId);
        else {
          // What is being typed in a block of the group would vanish from sight; finish it first.
          if (this.editingBlockIn(groupId)) this.finishEditing();
          this.collapsedGroupIds.add(groupId);
        }
        showGroupCollapsed({ section, tool: collapseTool, collapsed: this.collapsedGroupIds.has(groupId) });
      },
    });
    showGroupCollapsed({ section, tool: collapseTool, collapsed: this.collapsedGroupIds.has(groupId) });

    const tools = document.createElement('div');
    tools.className = 'ed-group-tools';
    tools.append(
      collapseTool,
      toolButton({
        label: '↑',
        title: place.inRow ? 'Move this row up' : 'Move this group up',
        enabled: place.canMoveUp,
        run: () => {
          move('up');
        },
      }),
      toolButton({
        label: '↓',
        title: place.inRow ? 'Move this row down' : 'Move this group down',
        enabled: place.canMoveDown,
        run: () => {
          move('down');
        },
      }),
    );
    if (place.inRow) {
      tools.append(
        toolButton({
          label: '←',
          title: 'Move this group left',
          enabled: place.canMoveLeft,
          run: () => {
            move('left');
          },
        }),
        toolButton({
          label: '→',
          title: 'Move this group right',
          enabled: place.canMoveRight,
          run: () => {
            move('right');
          },
        }),
      );
    }
    tools.append(
      toolButton({
        label: place.beside ? 'Below' : 'Beside',
        title: place.beside
          ? 'Put this group below the one before it, on a line of its own'
          : 'Put this group beside the block or group before it',
        enabled: place.beside || place.canSitBeside,
        run: () => {
          this.finishEditing();
          this.run(() => {
            this.config.store.setGroupBeside({ docId, groupId, beside: !place.beside });
          });
        },
      }),
      toolButton({
        label: 'Ungroup',
        title: 'Take these blocks out of the group',
        enabled: true,
        run: () => {
          this.finishEditing();
          this.run(() => {
            this.config.store.ungroup({ docId, groupId });
          });
        },
      }),
    );
    head.append(label, tools);
    section.append(head, ...context.children);
    return section;
  }

  /** True when the block being edited belongs to the group. */
  private editingBlockIn(groupId: string): boolean {
    const editingId = this.editingBlockId;
    if (editingId === null) return false;
    return this.config.store.activeDoc().blocks.some((block) => block.id === editingId && block.groupId === groupId);
  }

  /** Opens the collapsed group a block belongs to, so the block can be seen. */
  private expandGroupOf(blockId: string): void {
    const block = this.config.store.activeDoc().blocks.find((candidate) => candidate.id === blockId);
    if (block === undefined || block.groupId === null || !this.collapsedGroupIds.has(block.groupId)) return;
    this.collapsedGroupIds.delete(block.groupId);
    const section = this.groupElements.get(block.groupId);
    const tool = section === undefined ? null : section.querySelector<HTMLButtonElement>('.ed-group-tools .ed-tool');
    if (section === undefined || tool === null) return;
    showGroupCollapsed({ section, tool, collapsed: false });
  }

  private flash(blockIds: string[]): void {
    blockIds.forEach((blockId, position) => {
      this.expandGroupOf(blockId);
      const element = this.blockElements.get(blockId);
      if (element === undefined) return;
      element.classList.add('ed-flash');
      if (position === 0) element.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    });
  }

  /** The split tool: one press replaces the block with its pieces. */
  private splitTool(context: { docId: string; block: Block; inRow: boolean }): HTMLButtonElement {
    const { docId, block, inRow } = context;
    const pieces = splitMarkdown(block.markdown);
    const whole = pieces.length === 1;
    return toolButton({
      label: 'Split',
      title: whole ? SPLIT_TOOL_TITLE_ONE_PART : inRow ? SPLIT_TOOL_TITLE_IN_ROW : SPLIT_TOOL_TITLE,
      enabled: !whole && !inRow,
      run: () => {
        this.finishEditing();
        // The pieces are there to be worked on: the first, which keeps the block's id, opens with the rest.
        this.collapsedBlockIds.delete(block.id);
        this.run(() => {
          this.config.store.splitBlock({ docId, blockId: block.id, pieces });
          this.offerUndo(`Split into ${String(pieces.length)} blocks`);
        });
      },
    });
  }

  /** A toast that says what was just done and undoes it, until the next change. */
  private offerUndo(message: string): void {
    this.withdrawUndo = this.config.toasts.showWithAction({
      message,
      actionLabel: 'Undo',
      onAction: () => {
        this.run(() => {
          this.config.store.undo();
        });
      },
    });
  }

  /** The copy tool: a button that opens a menu of the forms the block can be copied in. */
  private copyTool(blockId: string): HTMLElement {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'ed-tool ed-copy-tool';
    button.title = COPY_TOOL_TITLE;
    button.setAttribute('aria-label', COPY_TOOL_TITLE);
    button.setAttribute('aria-haspopup', 'menu');
    button.setAttribute('aria-expanded', 'false');
    button.append(copyIcon());
    const menu = document.createElement('div');
    menu.className = 'ed-menu-panel ed-copy-menu';
    menu.setAttribute('role', 'menu');
    menu.hidden = true;
    menu.append(
      copyMenuItem({ label: 'Copy as Markdown', run: () => { this.copyBlock({ blockId, format: 'markdown' }); } }),
      copyMenuItem({ label: 'Copy as LaTeX', run: () => { this.copyBlock({ blockId, format: 'latex' }); } }),
    );
    button.addEventListener('click', () => {
      const open = this.openCopyMenu;
      const wasOpen = open !== null && open.menu === menu;
      this.closeCopyMenu();
      if (wasOpen) return;
      menu.hidden = false;
      button.setAttribute('aria-expanded', 'true');
      this.openCopyMenu = { menu, button };
    });
    const wrapper = document.createElement('div');
    wrapper.className = 'ed-menu';
    wrapper.append(button, menu);
    return wrapper;
  }

  private closeCopyMenu(): void {
    const open = this.openCopyMenu;
    if (open === null) return;
    open.menu.hidden = true;
    open.button.setAttribute('aria-expanded', 'false');
    this.openCopyMenu = null;
  }

  /** Puts the block on the clipboard, as the Markdown it holds or as the LaTeX of it. */
  private copyBlock(input: { blockId: string; format: 'markdown' | 'latex' }): void {
    this.closeCopyMenu();
    const doc = this.config.store.activeDoc();
    void (async () => {
      try {
        const block = doc.blocks.find((candidate) => candidate.id === input.blockId);
        if (block === undefined) throw new Error('That block is no longer in the document');
        if (input.format === 'markdown') {
          await navigator.clipboard.writeText(block.markdown);
          this.config.toasts.show({ message: 'Copied as Markdown', kind: 'info' });
          return;
        }
        const draft = blockLatexDraft({ doc, blockId: input.blockId });
        const { output } = await finishLatex(draft);
        await navigator.clipboard.writeText(output.latex);
        const notes = ['Copied as LaTeX'];
        const firstPicture = draft.pictures[0];
        if (firstPicture !== undefined) {
          notes.push(
            draft.pictures.length === 1
              ? `Its picture, ${firstPicture.path}, comes as a file with Export → This document (LaTeX)`
              : `Its ${String(draft.pictures.length)} pictures come as files with Export → This document (LaTeX)`,
          );
        }
        if (output.unsupportedCharacters.length > 0) notes.push(unsupportedCharactersNote(output.unsupportedCharacters));
        this.config.toasts.show({ message: notes.join('. '), kind: 'info' });
      } catch (error) {
        this.config.toasts.show({ message: describeError(error), kind: 'error' });
      }
    })();
  }

  private run(action: () => void): void {
    try {
      action();
    } catch (error) {
      this.config.toasts.show({ message: describeError(error), kind: 'error' });
    }
  }
}

/**
 * One column alone on its line as it is, or columns side by side — blocks, or whole groups — in a row,
 * to which static/document.css gives equal columns.
 */
function rowOf(columns: HTMLElement[]): HTMLElement {
  const single = columns.length === 1 ? columns[0] : undefined;
  if (single !== undefined) return single;
  const row = document.createElement('div');
  row.className = 'cd-row';
  row.append(...columns);
  return row;
}

function blockShell(blockId: string): HTMLElement {
  const element = document.createElement('div');
  element.className = 'cd-block ed-block';
  element.dataset.blockId = blockId;
  return element;
}

/**
 * A rendered block shown collapsed — about its first lines, fading out (see static/editor.css) — or
 * whole, with its collapse tool saying which one it does next. The tool is changed in place, so it
 * keeps the keyboard focus a redraw would take away.
 */
function showCollapsed(state: { element: HTMLElement; tool: HTMLButtonElement; collapsed: boolean }): void {
  const next = state.collapsed ? EXPAND_TOOL : COLLAPSE_TOOL;
  state.element.classList.toggle(COLLAPSED_CLASS, state.collapsed);
  state.tool.textContent = next.label;
  state.tool.title = next.title;
  state.tool.setAttribute('aria-label', next.title);
  state.tool.setAttribute('aria-expanded', String(!state.collapsed));
}

/** A group shown collapsed — its first block's first lines, the rest out of sight — or whole. */
function showGroupCollapsed(state: { section: HTMLElement; tool: HTMLButtonElement; collapsed: boolean }): void {
  const next = state.collapsed ? EXPAND_GROUP_TOOL : COLLAPSE_GROUP_TOOL;
  state.section.classList.toggle(GROUP_COLLAPSED_CLASS, state.collapsed);
  state.tool.textContent = next.label;
  state.tool.title = next.title;
  state.tool.setAttribute('aria-label', next.title);
  state.tool.setAttribute('aria-expanded', String(!state.collapsed));
}

/**
 * Where the block at `index` may go (see `moveBlock`, `setBeside` and `groupWithNext`). A block of a
 * group moves inside it; a block in no group moves along its row of the document and with that row.
 * It can sit beside what is before it unless it is the very first block or the first of its group, and
 * group with the row below from the last block of its group or row.
 */
function blockPlace(doc: Doc, index: number): BlockPlace {
  const block = doc.blocks[index];
  if (block === undefined) throw new Error(`document "${doc.id}" has no block at ${String(index)}`);
  const rows = docRows(doc.blocks);
  const at = positionOf(rows, index);
  const grouped = block.groupId !== null;
  const firstOfGroup = grouped && index === at.item.start;
  return {
    canMoveUp: grouped ? at.itemRowIndex > 0 : at.rowIndex > 0,
    canMoveDown: grouped ? at.itemRowIndex < at.item.rows.length - 1 : at.rowIndex < rows.length - 1,
    inRow: grouped ? at.itemRow.end > at.itemRow.start : at.row.items.length > 1,
    canMoveLeft: grouped ? index > at.itemRow.start : at.itemIndex > 0,
    canMoveRight: grouped ? index < at.itemRow.end : at.itemIndex < at.row.items.length - 1,
    beside: block.beside && !firstOfGroup,
    canSitBeside: index > 0 && !firstOfGroup,
    firstOfGroup,
    grouping: groupingAt({ rows, index, grouped }),
  };
}

/** The same order of refusals as `groupWithNext`. */
function groupingAt(input: { rows: readonly DocRow[]; index: number; grouped: boolean }): Grouping {
  const at = positionOf(input.rows, input.index);
  if (input.grouped && input.index !== at.item.end) return 'grouped-already';
  const below = input.rows[at.rowIndex + 1];
  // At the end of the document nothing in the last row can be grouped, so nothing there points elsewhere.
  if (below === undefined) return 'nothing-below';
  if (holdsGroupBesideSomething(at.row)) return 'group-in-row';
  if (input.index !== at.row.end) return 'not-last-in-row';
  return holdsGroupBesideSomething(below) ? 'group-in-row-below' : 'possible';
}

/** Where a group may go (see `moveGroup` and `setGroupBeside`): like a block in no group. */
function groupPlace(input: { doc: Doc; rowCount: number; row: DocRow; rowIndex: number; item: RowItem; itemIndex: number }): GroupPlace {
  const { doc, rowCount, row, rowIndex, item, itemIndex } = input;
  const first = doc.blocks[item.start];
  if (first === undefined) throw new Error(`document "${doc.id}" has no block at ${String(item.start)}`);
  return {
    canMoveUp: rowIndex > 0,
    canMoveDown: rowIndex < rowCount - 1,
    inRow: row.items.length > 1,
    canMoveLeft: itemIndex > 0,
    canMoveRight: itemIndex < row.items.length - 1,
    beside: first.beside,
    canSitBeside: item.start > 0,
  };
}

/** What an `input` event of the source editor did, as a change of the history. */
function textChange(input: { inputType: string; linesTyped: number }): TextChange {
  const { inputType, linesTyped } = input;
  if (inputType === 'insertText' || inputType === 'insertCompositionText' || inputType === 'insertLineBreak') {
    return { label: 'typing', burst: `typing line ${String(linesTyped)}` };
  }
  if (inputType === 'deleteByCut') return { label: 'cutting text', burst: null };
  if (inputType.startsWith('delete')) return { label: 'deleting text', burst: 'deleting' };
  if (inputType === 'insertFromPaste') return { label: 'pasting', burst: null };
  return { label: 'a text change', burst: null };
}

function doneTitle(keys: string | null): string {
  return keys === null ? 'Finish editing (Esc)' : `Finish editing (${keys} or Esc)`;
}

function nameTool(button: HTMLButtonElement, title: string): void {
  button.title = title;
  button.setAttribute('aria-label', title);
}

function toolButton(spec: { label: string; title: string; enabled: boolean; run: () => void }): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'ed-tool';
  button.textContent = spec.label;
  nameTool(button, spec.title);
  button.disabled = !spec.enabled;
  button.addEventListener('click', spec.run);
  return button;
}

function copyMenuItem(spec: { label: string; run: () => void }): HTMLButtonElement {
  const item = document.createElement('button');
  item.type = 'button';
  item.className = 'ed-menu-item';
  item.setAttribute('role', 'menuitem');
  item.textContent = spec.label;
  item.addEventListener('click', spec.run);
  return item;
}

/** Two overlapping rounded squares: the usual sign for copying. */
function copyIcon(): SVGSVGElement {
  const svg = document.createElementNS(SVG_NAMESPACE, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', '14');
  svg.setAttribute('height', '14');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.4');
  svg.setAttribute('aria-hidden', 'true');
  const front = document.createElementNS(SVG_NAMESPACE, 'rect');
  for (const [name, value] of [['x', '5.5'], ['y', '5.5'], ['width', '8.5'], ['height', '8.5'], ['rx', '1.8']]) {
    front.setAttribute(String(name), String(value));
  }
  const back = document.createElementNS(SVG_NAMESPACE, 'path');
  back.setAttribute('d', 'M10.5 3.6V3.3A1.8 1.8 0 0 0 8.7 1.5H3.3A1.8 1.8 0 0 0 1.5 3.3v5.4a1.8 1.8 0 0 0 1.8 1.8h.3');
  back.setAttribute('stroke-linecap', 'round');
  svg.append(front, back);
  return svg;
}

/** Fills a `.cd-content` element with the rendered markdown, or with a note when there is none. */
function paint(target: HTMLElement, markdown: string): void {
  if (markdown.trim().length === 0) {
    const note = document.createElement('p');
    note.className = 'ed-block-empty';
    note.textContent = EMPTY_BLOCK_TEXT;
    target.replaceChildren(note);
    return;
  }
  target.innerHTML = renderMarkdown(markdown);
}

function originCaption(block: Block): HTMLElement {
  const caption = document.createElement('p');
  caption.className = 'ed-origin';
  if (block.origin.kind === 'manual') {
    caption.textContent = 'Your text';
    return caption;
  }
  const role = document.createElement('span');
  role.className = 'ed-origin-role';
  role.textContent = block.origin.role;
  const title = block.origin.conversationTitle.trim();
  const label = title.length === 0 ? block.origin.conversationUrl : title;
  caption.append(role, document.createTextNode(' · '), conversationSource(block.origin.conversationUrl, label));
  return caption;
}

/**
 * The caption's link to the conversation. The URL comes from the stored workspace, which an imported
 * file decides, so it is only turned into a link when it really is a web address: an empty one would
 * resolve to this very page and open a second editor tab, and any other scheme has no business here.
 */
function conversationSource(conversationUrl: string, label: string): HTMLElement {
  const web = webUrl(conversationUrl);
  if (web === null) {
    const plain = document.createElement('span');
    plain.className = 'ed-origin-link';
    plain.textContent = label;
    return plain;
  }
  const link = document.createElement('a');
  link.className = 'ed-origin-link';
  link.href = web;
  link.target = '_blank';
  link.rel = 'noreferrer';
  link.textContent = label;
  return link;
}

function webUrl(candidate: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  return parsed.href;
}

function growTextarea(area: HTMLTextAreaElement): void {
  area.style.height = 'auto';
  area.style.height = `${area.scrollHeight}px`;
}
