/**
 * The corner handle that resizes a picture of a rendered block: an image, an SVG fence, a raw SVG
 * block or a card, each numbered with `data-cd-picture` by src/render/markdown.ts. It appears over
 * the bottom right corner of the picture under the pointer; dragging it sets the picture's width as a
 * share of its column. A double-click goes back to the natural size (a card's is the whole column);
 * with the handle focused the arrow keys change the width the Markdown gives it a step at a time;
 * Escape during a drag puts the old width back.
 *
 * Grabbing the handle focuses it, and a focused handle stays with its picture when the pointer moves
 * on (a resized picture's corner moves away from under the pointer), until it loses focus.
 *
 * The handle only shows a width while it is dragged. The caller writes the width into the block's
 * Markdown (`onResize`), which redraws the block, and the handle follows the redrawn picture.
 */

import { PICTURE_NUMBER_ATTRIBUTE } from '../render/markdown';

type PictureHandleConfig = {
  /** The positioned element the document sits in; the handle is placed in it. */
  area: HTMLElement;
  /** Writes a picture's new width, or null for its natural size, into its block. */
  onResize: (change: PictureResize) => void;
};

/** Which picture of which block gets which width: a whole percentage of its column, or null. */
export type PictureResize = { blockId: string; number: number; widthPercent: number | null };

const MIN_PERCENT = 5;
const MAX_PERCENT = 100;
const STEP_PERCENT = 5;
const IDLE_LABEL = '↘';
const HANDLE_TITLE = `Drag to resize this picture or card. Double-click: its natural size, or a card's full width. Arrow keys: ${String(STEP_PERCENT)}% at a time.`;
const DRAGGING_CLASS = 'ed-picture-handle-dragging';

type Target = { blockId: string; number: number; picture: HTMLElement };
type Drag = { pointerId: number; startX: number; startWidth: number; columnWidth: number; before: string[]; percent: number | null };

export class PictureHandle {
  private readonly config: PictureHandleConfig;
  private readonly button: HTMLButtonElement;
  private target: Target | null = null;
  private drag: Drag | null = null;
  /** True while the pointer is over the target picture or the handle. */
  private pointerOn = false;

  constructor(config: PictureHandleConfig) {
    this.config = config;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'ed-picture-handle';
    button.title = HANDLE_TITLE;
    button.setAttribute('aria-label', HANDLE_TITLE);
    button.textContent = IDLE_LABEL;
    button.hidden = true;
    this.button = button;
    config.area.append(button);

    config.area.addEventListener('pointerover', (event) => {
      this.followPointer(event.target);
    });
    config.area.addEventListener('pointerleave', () => {
      this.pointerOn = false;
      if (this.drag === null && !this.focused()) this.hide();
    });
    button.addEventListener('blur', () => {
      if (this.drag === null && !this.pointerOn) this.hide();
    });
    button.addEventListener('pointerdown', (event) => {
      this.startDrag(event);
    });
    button.addEventListener('pointermove', (event) => {
      this.moveDrag(event);
    });
    button.addEventListener('pointerup', (event) => {
      this.endDrag(event);
    });
    // Capture taken away by anything but the release (the window losing focus, say) cancels.
    button.addEventListener('lostpointercapture', () => {
      this.cancelDrag();
    });
    button.addEventListener('dblclick', () => {
      this.commit(null);
    });
    button.addEventListener('keydown', (event) => {
      this.onKey(event);
    });
  }

  /** Takes the handle away, ending any drag: the pictures it pointed at are being redrawn. */
  hide(): void {
    if (this.drag !== null) {
      const pointerId = this.drag.pointerId;
      this.drag = null;
      if (this.button.hasPointerCapture(pointerId)) this.button.releasePointerCapture(pointerId);
      this.showIdle();
    }
    this.target = null;
    this.button.hidden = true;
  }

  private followPointer(eventTarget: EventTarget | null): void {
    if (this.drag !== null) return;
    if (eventTarget === this.button) {
      this.pointerOn = true;
      return;
    }
    const found = eventTarget instanceof Element ? resizablePicture(eventTarget) : null;
    if (found === null) {
      this.pointerOn = false;
      if (!this.focused()) this.hide();
      return;
    }
    this.pointerOn = true;
    this.target = found;
    this.button.hidden = false;
    this.place();
  }

  private focused(): boolean {
    return document.activeElement === this.button;
  }

  /** Puts the handle's bottom right corner on the picture's (static/editor.css shifts it back). */
  private place(): void {
    if (this.target === null) return;
    const area = this.config.area;
    const picture = this.target.picture.getBoundingClientRect();
    const box = area.getBoundingClientRect();
    this.button.style.left = `${String(picture.right - box.left + area.scrollLeft)}px`;
    this.button.style.top = `${String(picture.bottom - box.top + area.scrollTop)}px`;
  }

  private startDrag(event: PointerEvent): void {
    if (event.button !== 0 || this.target === null) return;
    const columnWidth = columnWidthOf(this.target.picture);
    if (columnWidth <= 0) return;
    // No text selection or image drag while the handle moves; that also keeps the press from
    // focusing the button, so it is focused here, for the arrow keys.
    event.preventDefault();
    this.button.focus({ preventScroll: true });
    this.drag = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startWidth: this.target.picture.getBoundingClientRect().width,
      columnWidth,
      before: this.copies().map((copy) => copy.style.width),
      percent: null,
    };
    this.button.setPointerCapture(event.pointerId);
    this.button.classList.add(DRAGGING_CLASS);
  }

  private moveDrag(event: PointerEvent): void {
    const drag = this.drag;
    if (drag === null || event.pointerId !== drag.pointerId) return;
    const percent = clampPercent(Math.round(((drag.startWidth + event.clientX - drag.startX) / drag.columnWidth) * 100));
    drag.percent = percent;
    for (const copy of this.copies()) copy.style.width = `${String(percent)}%`;
    this.button.textContent = `${String(percent)}%`;
    this.place();
  }

  private endDrag(event: PointerEvent): void {
    const drag = this.drag;
    if (drag === null || event.pointerId !== drag.pointerId) return;
    this.drag = null;
    if (this.button.hasPointerCapture(drag.pointerId)) this.button.releasePointerCapture(drag.pointerId);
    this.restore(drag.before);
    this.showIdle();
    // A press without a move is a click, or half of a double-click: no change.
    if (drag.percent !== null) this.commit(drag.percent);
  }

  private cancelDrag(): void {
    const drag = this.drag;
    if (drag === null) return;
    this.drag = null;
    if (this.button.hasPointerCapture(drag.pointerId)) this.button.releasePointerCapture(drag.pointerId);
    this.restore(drag.before);
    this.showIdle();
    this.place();
  }

  private onKey(event: KeyboardEvent): void {
    if (event.key === 'Escape') {
      this.cancelDrag();
      return;
    }
    if (this.drag !== null || this.target === null) return;
    const step = keyStep(event.key);
    if (step === 0) return;
    event.preventDefault();
    const stored = storedPercentOf(this.target.picture);
    if (stored !== null) {
      this.commit(clampPercent(stored + step));
      return;
    }
    const columnWidth = columnWidthOf(this.target.picture);
    if (columnWidth <= 0) return;
    this.commit(clampPercent(Math.round((this.target.picture.getBoundingClientRect().width / columnWidth) * 100) + step));
  }

  /**
   * Hands the width to the caller and moves to the picture it redrew. The pictures show the width
   * the block's Markdown has until then, so a write that fails leaves them as they were.
   */
  private commit(widthPercent: number | null): void {
    const target = this.target;
    if (target === null) return;
    const hadFocus = this.focused();
    this.config.onResize({ blockId: target.blockId, number: target.number, widthPercent });
    const picture = redrawnPicture({ area: this.config.area, blockId: target.blockId, number: target.number });
    if (picture === null) {
      this.hide();
      return;
    }
    // A redraw of the whole document on the way hid the handle; it belongs to the redrawn picture.
    this.target = { blockId: target.blockId, number: target.number, picture };
    this.button.hidden = false;
    this.place();
    if (hadFocus && !this.focused()) this.button.focus({ preventScroll: true });
  }

  /** Every copy of the target picture: an SVG drawn in currentColor has one per theme. */
  private copies(): HTMLElement[] {
    const target = this.target;
    if (target === null) return [];
    const content = target.picture.closest('.cd-content');
    if (content === null) return [target.picture];
    return [...content.querySelectorAll<HTMLElement>(numberedPicture(target.number))];
  }

  private restore(widths: string[]): void {
    this.copies().forEach((copy, index) => {
      const width = widths[index];
      if (width !== undefined) copy.style.width = width;
    });
  }

  private showIdle(): void {
    this.button.classList.remove(DRAGGING_CLASS);
    this.button.textContent = IDLE_LABEL;
  }
}

/**
 * The picture `element` is part of, when it is one of a rendered block's own pictures: not one in
 * the preview of a block being edited, whose source is the place to size it.
 */
function resizablePicture(element: Element): Target | null {
  const picture = element.closest<HTMLElement>(`[${PICTURE_NUMBER_ATTRIBUTE}]`);
  if (picture === null) return null;
  // A rendered block holds its `.cd-content` itself; a block being edited holds its preview one level
  // deeper, beside the source.
  const content = picture.closest('.cd-content');
  const block = content === null ? null : content.parentElement;
  if (block === null || !block.classList.contains('ed-block')) return null;
  const blockId = block.dataset.blockId;
  const numberText = picture.getAttribute(PICTURE_NUMBER_ATTRIBUTE);
  const number = Number(numberText);
  if (blockId === undefined || numberText === null || !Number.isInteger(number)) return null;
  return { blockId, number, picture };
}

/** The picture `number` of the block as it is drawn now, if one of its copies is on screen. */
function redrawnPicture(input: { area: HTMLElement; blockId: string; number: number }): HTMLElement | null {
  const block = [...input.area.querySelectorAll<HTMLElement>('.ed-block')].find(
    (candidate) => candidate.dataset.blockId === input.blockId,
  );
  if (block === undefined) return null;
  const copies = [...block.querySelectorAll<HTMLElement>(`:scope > .cd-content ${numberedPicture(input.number)}`)];
  const shown = copies.find((copy) => copy.getClientRects().length > 0);
  return shown === undefined ? null : shown;
}

/**
 * The width a picture's `width: NN%` is a share of: the content box of its containing block, the
 * nearest ancestor that is not inline (an image inside a link is sized by the paragraph).
 */
function columnWidthOf(picture: HTMLElement): number {
  let box = picture.parentElement;
  while (box !== null) {
    const style = getComputedStyle(box);
    if (style.display !== 'inline' && style.display !== 'contents') {
      return box.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    }
    box = box.parentElement;
  }
  return 0;
}

/**
 * The share of its column a picture's Markdown gives it, as the renderer writes it on the picture
 * (`width:NN%`); null for a picture at its own size. An arrow key steps from it rather than from what
 * is drawn, which in a row short of room can be narrower than the share.
 */
function storedPercentOf(picture: HTMLElement): number | null {
  const match = /^(\d+)%$/.exec(picture.style.width);
  return match === null ? null : Number(match[1]);
}

function numberedPicture(number: number): string {
  return `[${PICTURE_NUMBER_ATTRIBUTE}="${String(number)}"]`;
}

function clampPercent(percent: number): number {
  return Math.min(MAX_PERCENT, Math.max(MIN_PERCENT, percent));
}

function keyStep(key: string): number {
  if (key === 'ArrowRight' || key === 'ArrowUp') return STEP_PERCENT;
  if (key === 'ArrowLeft' || key === 'ArrowDown') return -STEP_PERCENT;
  return 0;
}
