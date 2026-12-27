/**
 * Content script for https://chatgpt.com/*.
 *
 * It adds exactly one element to ChatGPT's page: the overlay host `#chatgpt-clip-editor-overlay`
 * on <html>, whose shadow root holds our buttons, checkboxes and toast stack. ChatGPT's own DOM is
 * only read, never changed.
 *
 * The clipping tools below (every way but the editor's) are shown while `toolsShown` says so: a tab
 * starts as `Settings.chatTools` says, and the ✂ handle at its right edge hides or shows them in
 * that tab alone — to read a reply without them, or to clip once with the setting off.
 *
 * Four ways to capture:
 *  - select text inside one or more messages -> "Send to editor" button near the end of the
 *    selection -> one clip per intersected message, limited to the selected part;
 *  - hover a message -> "Clip" button at its top-right -> one clip of the whole message;
 *  - tick the checkbox next to one or more parts of one or more messages -> the action bar's
 *    "Send to editor" -> one clip per message, holding only its ticked parts. A message with more
 *    than one part also gets a select-all box, one column further out, that ticks or unticks all
 *    of its parts at once, and the tab under the ✂ handle ticks every part of the whole chat. The
 *    checkboxes are drawn while `Settings.partCheckboxes` says so, which the editor's Settings
 *    panel writes and `chrome.storage.onChanged` delivers here while the tab stays open;
 *  - the editor asks for the whole conversation with a `ListMessagesRequest`.
 *
 * ChatGPT keeps only the turns near the screen in its page, and puts a turn back as new elements
 * when it comes near again. So a tick is kept by message id, part number and what the part said, not
 * by element, and
 * what needs messages that are not in the page — the ☑ tab, and sending ticks of turns scrolled far
 * away — walks the thread through with `walkThread` (./threadWalk), reading each message while
 * ChatGPT has it in the page. The editor's listing reads only what the page holds.
 *
 * Images are inlined as data URLs so a clip stays readable after ChatGPT's signed URLs expire:
 * chatgpt.com's own images are fetched here with the page's cookies, an image of any other host
 * through the background worker, which holds the optional permission for it. An image we cannot
 * fetch keeps its link and is reported in a toast — a missing permission as its own message, since
 * the answer to it is a button in the editor's Settings panel. A code block whose code does not fit
 * in its scrolling viewer is reported the same way: ChatGPT keeps only the lines in view in the
 * page, so that is all a clip of it can hold.
 */

import { describeError } from '../errorText';
import { FIRST_RUN_SETTINGS, newId } from '../model';
import type { ChatRole, Clip, Settings } from '../model';
import { ALLOW_OTHER_SITE_IMAGES_LABEL, SETTINGS_KEY, UNREADABLE_SETTINGS, settingsFromStorage } from '../protocol';
import type { SettingsRead } from '../protocol';
import type {
  ChatMessageSummary,
  ClipRequest,
  ClipResponse,
  FetchImageRequest,
  FetchImageResponse,
  ListMessagesRequest,
  ListMessagesResponse,
} from '../protocol';
import { conversationIdOf, inBranchOrder, readConversationMessages } from './chatData';
import type { ConversationMessages, Visited } from './chatData';
import {
  findMessageElements,
  messageElementAt,
  messageIdOf,
  messageIdsListedBy,
  messageParts,
  messageRole,
  messageToMarkdown,
  messagesInRange,
} from './domToMarkdown';
import type { ConvertScope } from './domToMarkdown';
import { ThreadNotDrawnError, scrollerOf, walkThread } from './threadWalk';
import type { Checklist, ThreadWalkResult } from './threadWalk';

const HOST_ID = 'chatgpt-clip-editor-overlay';
/** Dispatched on the host of a previous injection so that instance tears itself down. */
const DISPOSE_EVENT = 'chatgpt-clip-editor:dispose';
/** ChatGPT's scrolling code viewer (CodeMirror): the element whose overflow hides code. */
const CODE_VIEWER_SELECTOR = '.cm-scroller';
const EDGE_MARGIN_PX = 8;
const SELECTION_GAP_PX = 8;
const HOVER_INSET_PX = 6;
const TOAST_LIFETIME_MS = 6000;
const RELOADED_TEXT = 'ChatGPT Clip Editor was reloaded — refresh this tab to clip again.';

/**
 * The checkbox of one part: its size, and where it sits relative to the part's left edge.
 *
 * PART_BOX_SIZE_PX is the one owner of the size: OVERLAY_CSS draws the box with it and
 * partBoxLeft/partBoxTop position against it.
 */
const PART_BOX_SIZE_PX = 16;
const PART_BOX_GAP_PX = 6;
/** Below this much free space on the left, the box has to sit inside the part instead. */
const PART_BOX_MIN_GUTTER_PX = 36;
const PART_BOX_INSET_PX = 4;
const PART_BOX_TOP_OFFSET_PX = 2;
/** The tooltip and accessible name of the box that ticks every part of one response. */
const RESPONSE_BOX_LABEL = 'Select every part of this response';
/** The tooltip and accessible name of the tab that ticks every part of the whole chat. */
const CHAT_SELECT_LABEL = 'Select every part of the whole chat';
/** The tooltip and accessible name of the handle, by what pressing it does. */
const HIDE_TOOLS_LABEL = 'Hide the clipping tools in this tab';
const SHOW_TOOLS_LABEL = 'Show the clipping tools in this tab';

/** How far outside the viewport a message still counts as near enough to draw checkboxes for. */
const NEARBY_MARGIN_PX = 600;

/**
 * ChatGPT rewrites a message constantly while it streams, and every rewrite changes its parts, so
 * the parts are recomputed this long after the last change rather than on each one.
 */
const PARTS_REFRESH_DEBOUNCE_MS = 150;

/**
 * How long a walk through the chat lets a tab stay hidden with no frame, before the walk takes the tab
 * as not on screen: the browser draws no hidden tab.
 */
const HIDDEN_FRAME_WAIT_MS = 1000;
/**
 * How long a walk lets the browser draw no frame for a tab it says is visible, in time the page was
 * free to draw one in, before the walk takes the tab as not on screen. Brave draws no frame for a
 * window covered by another, though the page says it is visible (seen 2026-12); a walk whose window
 * is uncovered within this time goes on. A page on screen can be slow to draw as well: walking a chat
 * heavy with formulas, Brave drew about one frame a second (1014 to 1017 ms apart, the page free for
 * up to 850 ms of that), and once none for 4.5 s, nearly all of it free (2026-12).
 */
const SHOWN_FRAME_WAIT_MS = 15000;
/** How often a walk waiting for a frame checks whether the page was free meanwhile. */
const FRAME_CHECK_MS = 50;
/**
 * The longest a walk waits after a scroll for ChatGPT to put the turns of the new place into the
 * page. ChatGPT was seen taking 200 to 550 ms (2026-12); a busy machine can make it far slower, and
 * moving on before it has, the walk reads what the page held before. Where the turns already fill the
 * view it waits no longer.
 */
const THREAD_MOUNT_WAIT_MS = 5000;
/** How long ChatGPT must leave the thread alone after a scroll before the walk reads it. */
const THREAD_QUIET_MS = 200;
/** The longest the walk waits for that quiet after one scroll. */
const THREAD_QUIET_MAX_MS = 3000;
/** The most scroll moves one walk makes each way: at a screen or more a move, more than any chat needs. */
const THREAD_MAX_MOVES = 2000;
/**
 * How many more times a walk goes through the chat while messages ChatGPT's data lists are still
 * unmet, and how long each of those waits at a place for ChatGPT, which can be slow on a busy machine.
 */
const THREAD_EXTRA_PASSES = 2;
const THREAD_EXTRA_PASS_MOUNT_WAIT_MS = 10000;
const READING_CHAT_TEXT = 'Reading the whole chat: this tab scrolls through it, then comes back.';
/** Product suffixes ChatGPT appends to the tab title; one of them is stripped from a clip's origin. */
const TITLE_SUFFIXES: readonly string[] = [' - ChatGPT', ' | ChatGPT'];

/*
 * Drawn over ChatGPT's light and dark themes alike: white button labels sit on a green dark enough
 * for 5:1, and the dark cards (toasts, action bar) carry a light edge so they do not vanish into
 * the dark theme's own near-black page.
 */
const OVERLAY_CSS = `
:host {
  all: initial;
  position: fixed;
  top: 0;
  left: 0;
  width: 0;
  height: 0;
  z-index: 2147483647;
}
.cde-button {
  position: fixed;
  display: block;
  margin: 0;
  padding: 6px 10px;
  border: 1px solid #0a6b53;
  border-radius: 6px;
  background: #0b7d61;
  color: #ffffff;
  font: 600 12px/1.2 ui-sans-serif, system-ui, -apple-system, Segoe UI, sans-serif;
  white-space: nowrap;
  cursor: pointer;
  user-select: none;
  box-shadow: 0 2px 6px rgba(0, 0, 0, 0.28);
}
.cde-button:hover {
  background: #0a6b53;
}
.cde-button:disabled {
  opacity: 0.6;
  cursor: progress;
}
.cde-button[hidden] {
  display: none;
}
.cde-toasts {
  position: fixed;
  right: 16px;
  bottom: 16px;
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 8px;
}
.cde-toast {
  max-width: 320px;
  padding: 8px 12px;
  border: 1px solid rgba(255, 255, 255, 0.4);
  border-radius: 6px;
  background: #202123;
  color: #ffffff;
  font: 400 13px/1.35 ui-sans-serif, system-ui, -apple-system, Segoe UI, sans-serif;
  box-shadow: 0 2px 10px rgba(0, 0, 0, 0.35);
}
.cde-toast.cde-warn {
  background: #7a5200;
}
.cde-toast.cde-error {
  background: #8c2f2f;
}
.cde-part-box,
.cde-response-box {
  position: fixed;
  margin: 0;
  width: ${PART_BOX_SIZE_PX}px;
  height: ${PART_BOX_SIZE_PX}px;
  accent-color: #10a37f;
  cursor: pointer;
}
.cde-response-box {
  border-radius: 3px;
  box-shadow: 0 0 0 2px rgba(16, 163, 127, 0.55);
}
.cde-part-box[hidden],
.cde-response-box[hidden] {
  display: none;
}
.cde-part-outline {
  position: fixed;
  box-sizing: border-box;
  border: 2px solid #10a37f;
  border-radius: 4px;
  background: rgba(16, 163, 127, 0.08);
  pointer-events: none;
}
.cde-part-outline[hidden] {
  display: none;
}
.cde-action-bar {
  position: fixed;
  left: 50%;
  bottom: 16px;
  transform: translateX(-50%);
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 12px;
  border: 1px solid rgba(255, 255, 255, 0.4);
  border-radius: 8px;
  background: #202123;
  color: #ffffff;
  font: 400 13px/1.2 ui-sans-serif, system-ui, -apple-system, Segoe UI, sans-serif;
  box-shadow: 0 2px 10px rgba(0, 0, 0, 0.35);
}
.cde-action-bar[hidden] {
  display: none;
}
.cde-action {
  margin: 0;
  padding: 0;
  border: 0;
  background: none;
  color: #4ad2ab;
  font: 600 13px/1.2 ui-sans-serif, system-ui, -apple-system, Segoe UI, sans-serif;
  cursor: pointer;
}
.cde-action:disabled {
  opacity: 0.6;
  cursor: progress;
}
.cde-action-dot {
  opacity: 0.6;
}
.cde-dock {
  position: fixed;
  right: 0;
  top: 50%;
  transform: translateY(-50%);
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: 6px;
}
.cde-tools-handle,
.cde-chat-select {
  margin: 0;
  padding: 8px 5px 8px 7px;
  border: 1px solid #0a6b53;
  border-right: 0;
  border-radius: 8px 0 0 8px;
  background: #0b7d61;
  color: #ffffff;
  font: 600 15px/1 ui-sans-serif, system-ui, -apple-system, Segoe UI, sans-serif;
  cursor: pointer;
  user-select: none;
  box-shadow: 0 2px 6px rgba(0, 0, 0, 0.28);
  opacity: 0.8;
}
.cde-tools-handle[aria-pressed="false"] {
  border-color: rgba(255, 255, 255, 0.4);
  background: #202123;
  opacity: 0.45;
}
.cde-tools-handle:hover,
.cde-chat-select:hover {
  opacity: 1;
}
.cde-chat-select:disabled {
  opacity: 0.6;
  cursor: progress;
}
.cde-tools-handle[hidden],
.cde-chat-select[hidden] {
  display: none;
}
`;

type Point = { left: number; top: number };
type Size = { width: number; height: number };
type ToastKind = 'ok' | 'warn' | 'error';
type ClipTarget = { element: Element; scope: ConvertScope };

type Overlay = {
  host: HTMLElement;
  selectionButton: HTMLButtonElement;
  hoverButton: HTMLButtonElement;
  toasts: HTMLElement;
  /** Holds one checkbox per part of every message near the screen. */
  partLayer: HTMLElement;
  /** Drawn over the part whose checkbox the pointer is on. */
  partOutline: HTMLElement;
  actionBar: HTMLElement;
  actionCount: HTMLElement;
  sendPartsButton: HTMLButtonElement;
  clearPartsButton: HTMLButtonElement;
  /** Hides or shows the clipping tools in this tab; drawn once the settings are read. */
  toolsHandle: HTMLButtonElement;
  /** Ticks every part of every message in the chat; drawn while the part checkboxes are. */
  chatSelectButton: HTMLButtonElement;
};

type ImageInliningInput = {
  markdown: string;
  imageUrls: readonly string[];
  fetchImage: (url: string) => Promise<FetchImageResponse>;
};

type ImageInliningResult = {
  markdown: string;
  /** Images whose fetch failed; their links were kept. */
  failedUrls: string[];
  /** Images whose host the user has not granted; their links were kept. */
  permissionUrls: string[];
};

/** One message the converter could read: everything a clip or a drawer row is built from. */
type ReadMessage = {
  messageId: string;
  role: ChatRole;
  markdown: string;
  imageUrls: string[];
};

type MessagesRead = {
  messages: ReadMessage[];
  /** Message units this version could not convert; they are not in `messages`. */
  skipped: number;
  /** Code viewers inside the read messages whose code does not fit in their box. */
  scrolledCode: number;
  /** Pictures inside the read messages that could not be read; they are left out. */
  unreadableVisuals: number;
};

/**
 * What a part said when it was ticked or last looked at: its tag, its text outside code viewers (see
 * textOutsideCodeViewers), and how many pictures it holds.
 */
type PartPrint = { tag: string; text: string; pictures: number };

/**
 * One part of a message, with the checkbox this overlay draws for it: the part is the `index`-th of
 * the parts of the message whose id is `messageId`, and `print` is what it said at the last refresh —
 * the three are how its tick is kept.
 */
type PartRow = { part: Element; messageId: string; index: number; print: PartPrint; checkbox: HTMLInputElement };

/**
 * A message with more than one part, and the select-all box this overlay draws for it. `parts` is
 * replaced on every refresh, since ChatGPT re-renders a message's elements.
 */
type ResponseRow = { message: Element; messageId: string; parts: Element[]; checkbox: HTMLInputElement };

let disposed = false;
/** The selection that the "Send to editor" button belongs to, or null when there is none. */
let selectionRange: Range | null = null;
let hoveredMessage: Element | null = null;
/** True while a send, or a walk through the chat, is under way: the buttons wait for it. */
let busy = false;
const toastTimers = new Set<number>();

/** Whether this tab shows its clipping tools: false until the settings are read, then as they say until the handle is pressed. */
let toolsShown = false;
/** `Settings.chatTools` as last read, to tell a change of it from a change of the other setting. */
let chatToolsSetting: boolean | null = null;
/** `Settings.partCheckboxes` as last read. */
let partCheckboxesWanted = false;
/** Whether part checkboxes are drawn: the setting asks for them and the tools are shown. */
let partCheckboxesOn = false;
/** The messages on or near the screen: only their parts get a checkbox. */
const nearbyMessages = new Set<Element>();
/** The checkboxes in the overlay right now, in document order. */
let partRows: PartRow[] = [];
/** The select-all boxes in the overlay right now, one per nearby message with several parts. */
let responseRows: ResponseRow[] = [];
/** For each message id, the numbers of its ticked parts, each with what the part said. */
type Ticks = Map<string, Map<number, PartPrint>>;

/**
 * Every part the user has ticked, across the whole conversation: for each message id, the numbers of
 * its ticked parts among the message's parts, each with what the part said. Kept so rather than by
 * element, because ChatGPT takes a turn out of the page when it scrolls far away and puts it back as
 * new elements; what the part said keeps a tick from passing to a part that has taken another's place.
 */
const ticks: Ticks = new Map();
/** The chat the ticks were made in; a tab that moves on to another chat drops them. */
let ticksPage = location.pathname;
let messageVisibility: IntersectionObserver | null = null;
let conversationChanges: MutationObserver | null = null;
let partsRefreshTimer: number | null = null;
let partsPositionFrame: number | null = null;

/** Keeps a button fully inside the viewport, `margin` away from every edge. */
export function clampToViewport(input: {
  desired: Point;
  size: Size;
  viewport: Size;
  margin: number;
}): Point {
  const maxLeft = input.viewport.width - input.size.width - input.margin;
  const maxTop = input.viewport.height - input.size.height - input.margin;
  return {
    left: Math.max(input.margin, Math.min(input.desired.left, maxLeft)),
    top: Math.max(input.margin, Math.min(input.desired.top, maxTop)),
  };
}

/**
 * Replaces the target of every `![alt](url)` with `dataUrl`. A plain link `[text](url)` to the same
 * URL is left alone: only pictures are inlined.
 */
export function replaceImageSource(input: {
  markdown: string;
  url: string;
  dataUrl: string;
}): string {
  const needle = `](${input.url})`;
  let out = '';
  let from = 0;
  for (;;) {
    const at = input.markdown.indexOf(needle, from);
    if (at === -1) {
      return out + input.markdown.slice(from);
    }
    out += input.markdown.slice(from, at);
    out += closesImageLabel(input.markdown, at) ? `](${input.dataUrl})` : needle;
    from = at + needle.length;
  }
}

/**
 * True when the `]` at `at` closes the label of an image `![…]`.
 *
 * The label is scanned backwards, skipping every backslash-escaped character and matching nested
 * brackets, because the capture step escapes a literal `]` of a message: the alt text of a real
 * image can hold `\]` (`![Fig \[2\]](url)`, which must be inlined) and prose can spell an image out
 * with an escaped bracket (`![plot\](url)`, which must not).
 */
function closesImageLabel(markdown: string, at: number): boolean {
  if (isEscaped(markdown, at)) {
    return false;
  }
  let depth = 0;
  for (let i = at - 1; i >= 0; i--) {
    if (isEscaped(markdown, i)) {
      continue;
    }
    const ch = markdown.charAt(i);
    if (ch === ']') {
      depth += 1;
      continue;
    }
    if (ch !== '[') {
      continue;
    }
    if (depth > 0) {
      depth -= 1;
      continue;
    }
    return i >= 1 && markdown.charAt(i - 1) === '!' && !isEscaped(markdown, i - 1);
  }
  return false;
}

/** True when the character at `at` is preceded by an odd number of backslashes. */
function isEscaped(markdown: string, at: number): boolean {
  let backslashes = 0;
  for (let i = at - 1; i >= 0 && markdown.charAt(i) === '\\'; i--) {
    backslashes += 1;
  }
  return backslashes % 2 === 1;
}

/**
 * ChatGPT writes its own name into the tab title; an origin caption and a drawer row want the name
 * of the conversation, so one trailing product suffix is removed.
 */
export function conversationTitleOf(documentTitle: string): string {
  for (const suffix of TITLE_SUFFIXES) {
    if (documentTitle.endsWith(suffix)) {
      return documentTitle.slice(0, -suffix.length);
    }
  }
  return documentTitle;
}

/**
 * Converts every target it can read, in the order given.
 *
 * A message unit this version cannot convert — an image-only turn, a tool-activity unit, a shape
 * ChatGPT has changed again — is skipped and counted instead of failing the whole batch, so one
 * unreadable unit never costs the user the rest of the conversation.
 */
export function readMessages(targets: readonly ClipTarget[]): MessagesRead {
  const messages: ReadMessage[] = [];
  let skipped = 0;
  let scrolledCode = 0;
  let unreadableVisuals = 0;
  for (const target of targets) {
    try {
      const converted = messageToMarkdown(target.element, target.scope);
      const message: ReadMessage = {
        messageId: messageIdOf(target.element),
        role: messageRole(target.element),
        markdown: converted.markdown,
        imageUrls: converted.imageUrls,
      };
      scrolledCode += scrolledCodeViewerCount({ element: target.element, scope: target.scope });
      unreadableVisuals += converted.unreadableVisuals;
      messages.push(message);
    } catch (error) {
      console.warn('chatgpt-clip-editor: this message could not be converted', error);
      skipped += 1;
    }
  }
  return { messages, skipped, scrolledCode, unreadableVisuals };
}

/**
 * Inlines every distinct image URL; URLs that are already data URLs are left as they are. A URL
 * that cannot be fetched keeps its link, and is reported under the reason it failed for.
 *
 * One image at a time, on purpose: clipping a reply must not open a dozen connections to a dozen
 * third-party hosts at once. Each fetch of another host carries the background worker's own
 * deadline, so the wait is bounded even when a host never answers.
 */
export async function inlineImages(input: ImageInliningInput): Promise<ImageInliningResult> {
  let markdown = input.markdown;
  const failedUrls: string[] = [];
  const permissionUrls: string[] = [];
  for (const url of new Set(input.imageUrls)) {
    if (url.startsWith('data:')) {
      continue;
    }
    const got = await input.fetchImage(url);
    if (got.ok) {
      markdown = replaceImageSource({ markdown, url, dataUrl: got.dataUrl });
      continue;
    }
    console.warn(`chatgpt-clip-editor: could not inline ${url}: ${got.error}`);
    if (got.reason === 'permission') {
      permissionUrls.push(url);
      continue;
    }
    failedUrls.push(url);
  }
  return { markdown, failedUrls, permissionUrls };
}

/** True for the error Chrome throws in a content script whose extension has been reloaded. */
export function describesDeadContext(error: unknown): boolean {
  return describeError(error).toLowerCase().includes('extension context invalidated');
}

export function sentClipsText(count: number): string {
  if (count === 1) {
    return 'Sent 1 clip to the editor';
  }
  return `Sent ${count} clips to the editor`;
}

export function failedImagesText(count: number): string {
  if (count === 1) {
    return '1 image could not be inlined; its link was kept.';
  }
  return `${count} images could not be inlined; their links were kept.`;
}

/** Images from a host the user has not granted. The grant is a button in the editor. */
export function permissionImagesText(count: number): string {
  const images = count === 1 ? '1 image needs' : `${count} images need`;
  return `${images} permission — open the editor's Settings → ${ALLOW_OTHER_SITE_IMAGES_LABEL}.`;
}

/** Pictures the converter could not read: a tainted canvas is the case that happens. */
export function unreadableVisualsText(count: number): string {
  if (count === 1) {
    return '1 picture could not be read and was left out.';
  }
  return `${count} pictures could not be read and were left out.`;
}

/** The action bar's count of ticked parts. */
export function partsSelectedText(count: number): string {
  if (count === 1) {
    return '1 part selected';
  }
  return `${count} parts selected`;
}

/** A stored settings value this version cannot read; the user has to fix it in the editor. */
export function malformedSettingsText(error: string): string {
  return `The clip editor's settings could not be read (${error}), so part checkboxes are off.`;
}

export function skippedMessagesText(count: number): string {
  if (count === 1) {
    return '1 message could not be read and was left out.';
  }
  return `${count} messages could not be read and were left out.`;
}

/** The toast for ticked parts that say something else now than when they were ticked. */
export function changedTickedText(count: number): string {
  return count === 1
    ? '1 ticked part has changed since it was ticked and was left out.'
    : `${String(count)} ticked parts have changed since they were ticked and were left out.`;
}

/**
 * Messages ChatGPT's data lists for this chat that walks through its page never met, so they were not
 * read.
 */
export function unreachedMessagesText(count: number): string {
  return count === 1
    ? '1 message of this chat could not be reached in its page and was left out. Scroll to it and try again.'
    : `${String(count)} messages of this chat could not be reached in its page and were left out. Scroll to them and try again.`;
}

/** ChatGPT's list of this chat's messages could not be read, so a walk through the chat went unchecked. */
export function unreadChatListText(reason: string): string {
  return `Could not read this chat's list of messages from ChatGPT, so it could not be checked that every message was reached. ${reason}`;
}

/** Ticked messages ChatGPT no longer has in this chat, as a regenerated reply. */
export function missingTickedText(count: number): string {
  if (count === 1) {
    return '1 ticked message is no longer in this chat and was left out.';
  }
  return `${count} ticked messages are no longer in this chat and were left out.`;
}

/**
 * Code viewers inside the captured part whose code does not fit in their box. ChatGPT's code viewer
 * keeps only the lines around the part you can see, so the clip holds exactly those lines — nothing
 * is invented, and the user is told which clips to check.
 */
export function scrolledCodeViewerCount(input: { element: Element; scope: ConvertScope }): number {
  let count = 0;
  for (const viewer of input.element.querySelectorAll(CODE_VIEWER_SELECTOR)) {
    if (!capturedByScope(viewer, input.scope)) {
      continue;
    }
    if (viewer.scrollHeight > viewer.clientHeight) {
      count += 1;
    }
  }
  return count;
}

/** True when the scope of a clip takes this element along. */
function capturedByScope(el: Element, scope: ConvertScope): boolean {
  if (scope.kind === 'whole') {
    return true;
  }
  if (scope.kind === 'range') {
    return scope.range.intersectsNode(el);
  }
  return scope.parts.some((part) => part === el || part.contains(el));
}

/**
 * Where the checkbox of a part goes: in the gutter to the left of the part, or — when there is not
 * enough room there, as on a narrow window — just inside the part's own left edge.
 */
export function partBoxLeft(input: {
  partLeft: number;
  size: number;
  gap: number;
  minGutter: number;
  inset: number;
}): number {
  if (input.partLeft < input.minGutter) {
    return input.partLeft + input.inset;
  }
  return input.partLeft - input.size - input.gap;
}

/**
 * Where the checkbox of a part sits vertically: at the part's top edge, kept inside both the
 * viewport and the part itself.
 *
 * A code block or a widget can be taller than the window, and while you are scrolled inside one its
 * top edge is far above the screen; pinning the box to that edge would put it out of reach. Null
 * when the part's visible band is shorter than the box, which leaves it nothing to sit in.
 */
export function partBoxTop(input: {
  partTop: number;
  partBottom: number;
  size: number;
  offset: number;
  margin: number;
  viewportHeight: number;
}): number | null {
  const highest = Math.max(input.partTop + input.offset, input.margin);
  const lowest = Math.min(input.partBottom - input.size, input.viewportHeight - input.size - input.margin);
  if (highest > lowest) {
    return null;
  }
  return highest;
}

/**
 * Where the select-all box of a response goes: one column further out than the boxes of its parts,
 * so the two never cover each other. Null when that column would leave the viewport — a window too
 * narrow for a gutter — and the box is then not drawn.
 */
export function responseBoxLeft(input: {
  partColumnLeft: number;
  size: number;
  gap: number;
  margin: number;
}): number | null {
  const left = input.partColumnLeft - input.size - input.gap;
  if (left < input.margin) {
    return null;
  }
  return left;
}

/** What the select-all box of a response shows, given how many of its parts are ticked. */
export function responseBoxState(input: { ticked: number; total: number }): {
  checked: boolean;
  indeterminate: boolean;
} {
  return {
    checked: input.ticked === input.total,
    indeterminate: input.ticked > 0 && input.ticked < input.total,
  };
}

export function scrolledCodeText(count: number): string {
  if (count === 1) {
    return 'A code block is longer than its box. ChatGPT only keeps the lines in view, so check that block in the editor.';
  }
  return `${count} code blocks are longer than their boxes. ChatGPT only keeps the lines in view, so check them in the editor.`;
}

function createOverlay(): Overlay {
  const host = document.createElement('div');
  host.id = HOST_ID;
  const root = host.attachShadow({ mode: 'open' });

  const style = document.createElement('style');
  style.textContent = OVERLAY_CSS;

  const selectionButton = document.createElement('button');
  selectionButton.type = 'button';
  selectionButton.className = 'cde-button';
  selectionButton.textContent = 'Send to editor';
  selectionButton.hidden = true;

  const hoverButton = document.createElement('button');
  hoverButton.type = 'button';
  hoverButton.className = 'cde-button';
  hoverButton.textContent = 'Clip';
  hoverButton.hidden = true;

  const toasts = document.createElement('div');
  toasts.className = 'cde-toasts';

  const partLayer = document.createElement('div');
  partLayer.className = 'cde-part-layer';

  const partOutline = document.createElement('div');
  partOutline.className = 'cde-part-outline';
  partOutline.hidden = true;

  const actionCount = document.createElement('span');
  actionCount.className = 'cde-action-count';

  const sendPartsButton = document.createElement('button');
  sendPartsButton.type = 'button';
  sendPartsButton.className = 'cde-action';
  sendPartsButton.textContent = 'Send to editor';

  const clearPartsButton = document.createElement('button');
  clearPartsButton.type = 'button';
  clearPartsButton.className = 'cde-action';
  clearPartsButton.textContent = 'Clear';

  const actionBar = document.createElement('div');
  actionBar.className = 'cde-action-bar';
  actionBar.hidden = true;
  actionBar.append(actionCount, actionDot(), sendPartsButton, actionDot(), clearPartsButton);

  const toolsHandle = document.createElement('button');
  toolsHandle.type = 'button';
  toolsHandle.className = 'cde-tools-handle';
  // U+FE0E asks for the text form of the scissors, not a coloured emoji.
  toolsHandle.textContent = '\u2702\uFE0E';
  toolsHandle.hidden = true;

  const chatSelectButton = document.createElement('button');
  chatSelectButton.type = 'button';
  chatSelectButton.className = 'cde-chat-select';
  // U+FE0E asks for the text form of the ballot box, not a coloured emoji.
  chatSelectButton.textContent = '\u2611\uFE0E';
  chatSelectButton.title = CHAT_SELECT_LABEL;
  chatSelectButton.setAttribute('aria-label', CHAT_SELECT_LABEL);
  chatSelectButton.hidden = true;

  // The tabs at the right edge, one under the other.
  const dock = document.createElement('div');
  dock.className = 'cde-dock';
  dock.append(toolsHandle, chatSelectButton);

  // Order is paint order: the part checkboxes go underneath the two buttons, so a checkbox can
  // never take a click meant for "Send to editor" or "Clip".
  root.append(style, partLayer, partOutline, selectionButton, hoverButton, actionBar, dock, toasts);
  document.documentElement.append(host);
  return {
    host,
    selectionButton,
    hoverButton,
    toasts,
    partLayer,
    partOutline,
    actionBar,
    actionCount,
    sendPartsButton,
    clearPartsButton,
    toolsHandle,
    chatSelectButton,
  };
}

/** The separator between the action bar's pieces. */
function actionDot(): HTMLElement {
  const dot = document.createElement('span');
  dot.className = 'cde-action-dot';
  dot.textContent = '·';
  return dot;
}

/**
 * A previous injection of this script may still own a host element. Ask that instance to drop its
 * listeners (it answers only while its context is alive), then remove the element either way.
 */
function removeStaleOverlay(): void {
  const stale = document.getElementById(HOST_ID);
  if (stale === null) {
    return;
  }
  stale.dispatchEvent(new CustomEvent(DISPOSE_EVENT));
  stale.remove();
}

function dispose(): void {
  if (disposed) {
    return;
  }
  disposed = true;
  overlay.host.removeEventListener(DISPOSE_EVENT, dispose);
  document.removeEventListener('selectionchange', onSelectionChange);
  document.removeEventListener('pointermove', onPointerMove, true);
  document.removeEventListener('pointerout', onPointerOut, true);
  window.removeEventListener('scroll', onViewportChange, true);
  window.removeEventListener('resize', onViewportChange);
  for (const timer of toastTimers) {
    window.clearTimeout(timer);
  }
  toastTimers.clear();
  stopWatchingParts();
  // The boxes and the ticks hold elements of ChatGPT's page; a taken-over overlay keeps none of
  // them alive for the rest of the tab's life.
  clearPartCheckboxes();
  try {
    chrome.runtime.onMessage.removeListener(onRuntimeMessage);
    chrome.storage.onChanged.removeListener(onStorageChanged);
  } catch (error) {
    // The extension was reloaded: this context's chrome APIs are gone, and so are its listeners.
    console.warn('chatgpt-clip-editor: the message listener was already gone', error);
  }
  overlay.host.remove();
}

function installListeners(): void {
  overlay.host.addEventListener(DISPOSE_EVENT, dispose);

  // Keeping the default action of mousedown would collapse the selection before the click lands.
  overlay.selectionButton.addEventListener('mousedown', keepSelection);
  overlay.selectionButton.addEventListener('click', () => {
    clipSelection().catch(reportFailure);
  });
  overlay.hoverButton.addEventListener('mousedown', keepSelection);
  overlay.hoverButton.addEventListener('click', () => {
    clipHoveredMessage().catch(reportFailure);
  });
  overlay.sendPartsButton.addEventListener('mousedown', keepSelection);
  overlay.sendPartsButton.addEventListener('click', () => {
    clipCheckedParts().catch(reportFailure);
  });
  overlay.clearPartsButton.addEventListener('click', clearCheckedParts);
  // Showing the tools with text selected brings up its Send to editor button, so keep the selection.
  overlay.toolsHandle.addEventListener('mousedown', keepSelection);
  overlay.toolsHandle.addEventListener('click', () => {
    toolsShown = !toolsShown;
    showTools();
  });
  overlay.chatSelectButton.addEventListener('click', selectWholeChat);

  document.addEventListener('selectionchange', onSelectionChange);
  document.addEventListener('pointermove', onPointerMove, true);
  document.addEventListener('pointerout', onPointerOut, true);
  window.addEventListener('scroll', onViewportChange, { capture: true, passive: true });
  window.addEventListener('resize', onViewportChange);
  chrome.runtime.onMessage.addListener(onRuntimeMessage);
  chrome.storage.onChanged.addListener(onStorageChanged);
}

function keepSelection(event: MouseEvent): void {
  event.preventDefault();
}

function onSelectionChange(): void {
  if (disposed) {
    return;
  }
  selectionRange = messageSelection();
  updateSelectionButton();
}

/** The current selection, as a detached range, if it is not collapsed and touches a message. */
function messageSelection(): Range | null {
  const selection = document.getSelection();
  if (selection === null || selection.isCollapsed || selection.rangeCount === 0) {
    return null;
  }
  const range = selection.getRangeAt(0);
  if (messagesInRange(range).length === 0) {
    return null;
  }
  return range.cloneRange();
}

function onPointerMove(event: PointerEvent): void {
  if (disposed) {
    return;
  }
  const target = event.target;
  if (!(target instanceof Element)) {
    return;
  }
  if (target === overlay.host) {
    // Retargeted from inside our shadow root: the pointer is on one of our own buttons.
    return;
  }
  const message = messageElementAt(target);
  if (message === null) {
    hideHoverButton();
    return;
  }
  hoveredMessage = message;
  updateHoverButton();
}

/** relatedTarget is null only when the pointer leaves the document altogether. */
function onPointerOut(event: PointerEvent): void {
  if (disposed || event.relatedTarget !== null) {
    return;
  }
  hideHoverButton();
}

function onViewportChange(): void {
  if (disposed) {
    return;
  }
  updateSelectionButton();
  updateHoverButton();
  schedulePartPositioning();
}

function updateSelectionButton(): void {
  const range = selectionRange;
  if (range === null || !toolsShown) {
    overlay.selectionButton.hidden = true;
    return;
  }
  const rect = rangeEndRect(range);
  if (!intersectsViewport(rect)) {
    overlay.selectionButton.hidden = true;
    return;
  }
  placeButton(overlay.selectionButton, () => ({
    left: rect.right + SELECTION_GAP_PX,
    top: rect.bottom + SELECTION_GAP_PX,
  }));
}

function updateHoverButton(): void {
  const message = hoveredMessage;
  if (message === null || !toolsShown) {
    overlay.hoverButton.hidden = true;
    return;
  }
  if (!message.isConnected) {
    hideHoverButton();
    return;
  }
  const rect = message.getBoundingClientRect();
  if (!intersectsViewport(rect)) {
    overlay.hoverButton.hidden = true;
    return;
  }
  placeButton(overlay.hoverButton, (size) => ({
    left: rect.right - size.width - HOVER_INSET_PX,
    top: rect.top + HOVER_INSET_PX,
  }));
}

function hideHoverButton(): void {
  hoveredMessage = null;
  overlay.hoverButton.hidden = true;
}

function placeButton(button: HTMLButtonElement, desiredFor: (size: Size) => Point): void {
  button.hidden = false;
  const size: Size = { width: button.offsetWidth, height: button.offsetHeight };
  const spot = clampToViewport({
    desired: desiredFor(size),
    size,
    viewport: { width: window.innerWidth, height: window.innerHeight },
    margin: EDGE_MARGIN_PX,
  });
  button.style.left = `${Math.round(spot.left)}px`;
  button.style.top = `${Math.round(spot.top)}px`;
}

/** The last client rect of the range: where the selection ends on screen. */
function rangeEndRect(range: Range): DOMRect {
  const rects = range.getClientRects();
  const last = rects.item(rects.length - 1);
  if (last === null) {
    return range.getBoundingClientRect();
  }
  return last;
}

function intersectsViewport(rect: DOMRect): boolean {
  return (
    rect.bottom > 0 &&
    rect.right > 0 &&
    rect.top < window.innerHeight &&
    rect.left < window.innerWidth
  );
}

// --- per-part checkboxes --------------------------------------------------------------------------

/** Reads the shared setting once at startup, then follows it for as long as the tab lives. */
function startPartCheckboxes(): void {
  readSettings().then(
    (read) => {
      if (disposed) {
        return;
      }
      applySettings(read);
    },
    (error: unknown) => {
      console.warn('chatgpt-clip-editor: the settings could not be read', error);
    },
  );
}

async function readSettings(): Promise<SettingsRead> {
  return settingsFromStorage(await chrome.storage.local.get(SETTINGS_KEY));
}

/** The editor's Settings panel writes the settings; a change has to reach an open chat tab. */
function onStorageChanged(
  changes: Record<string, chrome.storage.StorageChange>,
  areaName: string,
): void {
  if (disposed || areaName !== 'local') {
    return;
  }
  const change = changes[SETTINGS_KEY];
  if (change === undefined) {
    return;
  }
  if (!('newValue' in change)) {
    // The key was removed, which leaves the installation where a fresh one starts.
    applySettings({ ok: true, settings: FIRST_RUN_SETTINGS });
    return;
  }
  applySettings(settingsFromStorage({ [SETTINGS_KEY]: change.newValue }));
}

/**
 * Follows the settings. A change of `chatTools` decides again whether this tab shows its tools; a
 * change of the part-checkbox setting alone leaves what the handle chose in this tab.
 */
function applySettings(read: SettingsRead): void {
  let settings: Settings;
  if (read.ok) {
    settings = read.settings;
  } else {
    showToast({ text: malformedSettingsText(read.error), kind: 'error' });
    settings = UNREADABLE_SETTINGS;
  }
  partCheckboxesWanted = settings.partCheckboxes;
  if (settings.chatTools !== chatToolsSetting) {
    chatToolsSetting = settings.chatTools;
    toolsShown = settings.chatTools;
  }
  showTools();
}

/** Brings the handle, the two buttons and the part checkboxes in line with `toolsShown`. */
function showTools(): void {
  const handle = overlay.toolsHandle;
  const label = toolsShown ? HIDE_TOOLS_LABEL : SHOW_TOOLS_LABEL;
  handle.hidden = false;
  handle.title = label;
  handle.setAttribute('aria-label', label);
  handle.setAttribute('aria-pressed', String(toolsShown));
  updateSelectionButton();
  updateHoverButton();
  partCheckboxesOn = toolsShown && partCheckboxesWanted;
  overlay.chatSelectButton.hidden = !partCheckboxesOn;
  if (!partCheckboxesOn) {
    stopWatchingParts();
    clearPartCheckboxes();
    return;
  }
  refreshPartCheckboxes();
}

/** Watches which of these messages are near the screen, and when ChatGPT changes one of them. */
function watchMessages(messages: readonly Element[]): void {
  if (messageVisibility === null) {
    messageVisibility = new IntersectionObserver(onMessageVisibility, {
      rootMargin: `${NEARBY_MARGIN_PX}px`,
    });
  }
  for (const message of messages) {
    messageVisibility.observe(message);
  }
  if (conversationChanges === null) {
    conversationChanges = new MutationObserver(onConversationChanged);
    conversationChanges.observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true,
    });
  }
}

function stopWatchingParts(): void {
  if (messageVisibility !== null) {
    messageVisibility.disconnect();
    messageVisibility = null;
  }
  if (conversationChanges !== null) {
    conversationChanges.disconnect();
    conversationChanges = null;
  }
  nearbyMessages.clear();
  if (partsRefreshTimer !== null) {
    window.clearTimeout(partsRefreshTimer);
    partsRefreshTimer = null;
  }
  if (partsPositionFrame !== null) {
    window.cancelAnimationFrame(partsPositionFrame);
    partsPositionFrame = null;
  }
}

function onMessageVisibility(entries: IntersectionObserverEntry[]): void {
  if (disposed) {
    return;
  }
  for (const entry of entries) {
    if (entry.isIntersecting) {
      nearbyMessages.add(entry.target);
    } else {
      nearbyMessages.delete(entry.target);
    }
  }
  schedulePartsRefresh();
}

/**
 * ChatGPT rewrites a streaming reply many times a second, so this does nothing but restart the
 * debounce; the refresh it leads to is what re-reads the conversation.
 */
function onConversationChanged(): void {
  if (disposed || !partCheckboxesOn) {
    return;
  }
  schedulePartsRefresh();
}

function schedulePartsRefresh(): void {
  if (partsRefreshTimer !== null) {
    window.clearTimeout(partsRefreshTimer);
  }
  partsRefreshTimer = window.setTimeout(() => {
    partsRefreshTimer = null;
    refreshPartCheckboxes();
  }, PARTS_REFRESH_DEBOUNCE_MS);
}

function schedulePartPositioning(): void {
  if (partsPositionFrame !== null || partRows.length === 0) {
    return;
  }
  partsPositionFrame = window.requestAnimationFrame(() => {
    partsPositionFrame = null;
    positionPartCheckboxes();
  });
}

/**
 * Brings the checkboxes in line with the parts that are there now: one per part of every message
 * near the screen, reusing the checkbox of a part that is still the same element.
 */
function refreshPartCheckboxes(): void {
  if (disposed) {
    return;
  }
  if (!partCheckboxesOn) {
    clearPartCheckboxes();
    return;
  }
  if (location.pathname !== ticksPage) {
    // Another chat: the ticked parts were parts of the one before.
    ticks.clear();
    ticksPage = location.pathname;
  }
  const messages = findMessageElements(document);
  // A reply ChatGPT has just added is a message to watch as well.
  watchMessages(messages);
  forgetReplacedMessages(messages);
  const previous = new Map(partRows.map((row) => [row.part, row]));
  const previousResponses = new Map(responseRows.map((row) => [row.message, row]));
  const rows: PartRow[] = [];
  const responses: ResponseRow[] = [];
  for (const message of messages) {
    if (!nearbyMessages.has(message)) {
      continue;
    }
    const messageId = messageIdOrNull(message);
    if (messageId === null) {
      continue;
    }
    const parts = partsOf(message);
    if (parts === null) {
      // Its ticks stay: Send says the message could not be read, rather than its ticks going unseen.
      continue;
    }
    const prints = parts.map(partPrint);
    carryTicks({ messageId, parts, prints, previous });
    for (const [index, part] of parts.entries()) {
      const print = prints[index];
      if (print === undefined) {
        continue;
      }
      const existing = previous.get(part);
      let row: PartRow;
      if (existing === undefined) {
        row = createPartRow({ part, messageId, index, print });
      } else {
        previous.delete(part);
        row = existing;
        row.messageId = messageId;
        row.index = index;
        row.print = print;
      }
      // A turn ChatGPT has put back is new elements: its boxes find their ticks by id and what they say.
      row.checkbox.checked = isTicked({ messageId, index, print });
      rows.push(row);
    }
    // The box of a lone part already selects the whole message.
    if (parts.length < 2) {
      continue;
    }
    const existingResponse = previousResponses.get(message);
    if (existingResponse === undefined) {
      responses.push(createResponseRow({ message, messageId, parts }));
      continue;
    }
    previousResponses.delete(message);
    existingResponse.messageId = messageId;
    existingResponse.parts = parts;
    responses.push(existingResponse);
  }
  for (const gone of previous.values()) {
    gone.checkbox.remove();
  }
  for (const gone of previousResponses.values()) {
    gone.checkbox.remove();
  }
  partRows = rows;
  responseRows = responses;
  syncResponseBoxes();
  positionPartCheckboxes();
  updateActionBar();
}

/**
 * Lets go of the messages ChatGPT has taken out of the conversation. Without this both the set of
 * nearby messages and the observer would hold their elements for as long as the tab lives.
 */
function forgetReplacedMessages(messages: readonly Element[]): void {
  const live = new Set(messages);
  for (const message of nearbyMessages) {
    if (live.has(message)) {
      continue;
    }
    nearbyMessages.delete(message);
    if (messageVisibility !== null) {
      messageVisibility.unobserve(message);
    }
  }
}

/** The parts of a message this version can enumerate, or null for a shape it cannot read. */
function partsOf(message: Element): Element[] | null {
  try {
    return messageParts(message);
  } catch (error) {
    console.warn('chatgpt-clip-editor: the parts of this message could not be found', error);
    return null;
  }
}

/** A message's id, or null for a message without one: it cannot be ticked, since its ticks could not be kept. */
function messageIdOrNull(message: Element): string | null {
  try {
    return messageIdOf(message);
  } catch (error) {
    console.warn('chatgpt-clip-editor: this message has no id', error);
    return null;
  }
}

function partPrint(part: Element): PartPrint {
  return {
    tag: part.tagName,
    text: textOutsideCodeViewers(part),
    pictures: part.querySelectorAll('img, svg, canvas').length,
  };
}

/**
 * A part's text, leaving out what its code viewers hold: ChatGPT's code viewer keeps only the lines
 * around the part you can see (see scrolledCodeViewerCount), so that text changes as the code is
 * scrolled and when the turn is drawn anew, while the part is the same.
 */
function textOutsideCodeViewers(part: Element): string {
  let text = part.textContent;
  if (part.querySelector(CODE_VIEWER_SELECTOR) !== null) {
    const copy = part.cloneNode(true) as Element;
    for (const viewer of copy.querySelectorAll(CODE_VIEWER_SELECTOR)) {
      viewer.remove();
    }
    text = copy.textContent;
  }
  return text === null ? '' : text;
}

/**
 * True when a part saying `now` is the part that said `then`, or has grown from it: a reply still
 * being written adds to the end of its last part. A turn ChatGPT puts back into the page draws the
 * same parts again; a part that has taken another's place says something else.
 */
function continuesPrint(input: { then: PartPrint; now: PartPrint }): boolean {
  return (
    input.then.tag === input.now.tag &&
    input.now.text.startsWith(input.then.text) &&
    input.now.pictures >= input.then.pictures
  );
}

/** True when the part at `index` of the message, saying `print`, is a ticked one in `ticked`. */
function tickedIn(input: { ticked: Ticks; messageId: string; index: number; print: PartPrint }): boolean {
  const then = input.ticked.get(input.messageId)?.get(input.index);
  return then !== undefined && continuesPrint({ then, now: input.print });
}

function isTicked(input: { messageId: string; index: number; print: PartPrint }): boolean {
  return tickedIn({ ticked: ticks, ...input });
}

function setTick(input: { messageId: string; index: number; print: PartPrint; ticked: boolean }): void {
  const indices = ticks.get(input.messageId);
  if (input.ticked) {
    if (indices === undefined) {
      ticks.set(input.messageId, new Map([[input.index, input.print]]));
      return;
    }
    indices.set(input.index, input.print);
    return;
  }
  if (indices === undefined) {
    return;
  }
  indices.delete(input.index);
  if (indices.size === 0) {
    ticks.delete(input.messageId);
  }
}

/**
 * Brings the ticks of one message in the page in line with its parts now. A part that is the same
 * element as at the last refresh keeps its tick, wherever it has moved: those ticks are all taken off
 * their old places before any is put on its new one, so two parts that trade places keep theirs. Then
 * each tick of the message is held against the part now in its place: it is kept when the part says
 * what was ticked or has grown from it (a reply still being written), and dropped when the part is
 * gone or says something else: there is nothing left to send for it.
 */
function carryTicks(input: {
  messageId: string;
  parts: readonly Element[];
  prints: readonly PartPrint[];
  previous: ReadonlyMap<Element, PartRow>;
}): void {
  const carried: [number, PartPrint][] = [];
  for (const [index, part] of input.parts.entries()) {
    const row = input.previous.get(part);
    const print = input.prints[index];
    if (row === undefined || print === undefined || !isTicked(row)) {
      continue;
    }
    setTick({ messageId: row.messageId, index: row.index, print: row.print, ticked: false });
    carried.push([index, print]);
  }
  for (const [index, print] of carried) {
    setTick({ messageId: input.messageId, index, print, ticked: true });
  }
  const indices = ticks.get(input.messageId);
  if (indices === undefined) {
    return;
  }
  for (const [index, then] of [...indices]) {
    const now = input.prints[index];
    if (now === undefined || !continuesPrint({ then, now })) {
      setTick({ messageId: input.messageId, index, print: then, ticked: false });
    }
  }
}

function tickedCount(): number {
  let count = 0;
  for (const indices of ticks.values()) {
    count += indices.size;
  }
  return count;
}

function createPartRow(input: { part: Element; messageId: string; index: number; print: PartPrint }): PartRow {
  const checkbox = document.createElement('input');
  checkbox.type = 'checkbox';
  checkbox.className = 'cde-part-box';
  checkbox.title = 'Select this part';
  checkbox.setAttribute('aria-label', 'Select this part');
  const row: PartRow = {
    part: input.part,
    messageId: input.messageId,
    index: input.index,
    print: input.print,
    checkbox,
  };
  checkbox.addEventListener('change', () => {
    togglePart(row, checkbox.checked);
  });
  checkbox.addEventListener('pointerenter', () => {
    showPartOutline(row.part);
  });
  checkbox.addEventListener('pointerleave', hidePartOutline);
  overlay.partLayer.append(checkbox);
  return row;
}

function togglePart(row: PartRow, checked: boolean): void {
  setTick({ messageId: row.messageId, index: row.index, print: row.print, ticked: checked });
  syncResponseBoxes();
  updateActionBar();
}

function createResponseRow(input: { message: Element; messageId: string; parts: Element[] }): ResponseRow {
  const checkbox = document.createElement('input');
  checkbox.type = 'checkbox';
  checkbox.className = 'cde-response-box';
  checkbox.title = RESPONSE_BOX_LABEL;
  checkbox.setAttribute('aria-label', RESPONSE_BOX_LABEL);
  const row: ResponseRow = { message: input.message, messageId: input.messageId, parts: input.parts, checkbox };
  checkbox.addEventListener('change', () => {
    toggleResponse(row);
  });
  checkbox.addEventListener('pointerenter', () => {
    showResponseOutline(row);
  });
  checkbox.addEventListener('pointerleave', hidePartOutline);
  overlay.partLayer.append(checkbox);
  return row;
}

/**
 * Ticks every part of the response — or, when every part already is, unticks them all. It ticks the
 * boxes drawn for the parts, brought up to date first: a reply still being written may have grown
 * since they were drawn.
 */
function toggleResponse(row: ResponseRow): void {
  refreshPartCheckboxes();
  const rows = partRows.filter((partRow) => partRow.messageId === row.messageId);
  const allTicked = rows.every((partRow) => isTicked(partRow));
  for (const partRow of rows) {
    setTick({ messageId: partRow.messageId, index: partRow.index, print: partRow.print, ticked: !allTicked });
  }
  showTicks();
}

/** Brings every drawn box, the select-all boxes and the bar in line with the ticks. */
function showTicks(): void {
  for (const partRow of partRows) {
    partRow.checkbox.checked = isTicked(partRow);
  }
  syncResponseBoxes();
  updateActionBar();
}

/**
 * Ticks every part of every message in the chat, the prompts as well as the replies, also of the
 * messages ChatGPT does not have in its page: the walk scrolls the chat through to read them, and
 * their boxes come ticked when the reader gets to them. A message whose parts cannot be found is
 * left out, and a toast says how many were.
 */
async function selectWholeChat(): Promise<void> {
  if (busy) {
    return;
  }
  busy = true;
  setButtonsDisabled(true);
  try {
    let found = 0;
    let unreadable = 0;
    const list = await readChatList();
    const walked = await forEachMessage({
      checklist: list.kind === 'read' ? { kind: 'ids', ids: list.messages.shown, stopWhenMet: false } : { kind: 'none' },
      visit: (message, messageId) => {
        let parts: Element[];
        try {
          parts = messageParts(message);
        } catch (error) {
          console.warn('chatgpt-clip-editor: the parts of this message could not be found', error);
          unreadable++;
          return;
        }
        for (const [index, part] of parts.entries()) {
          setTick({ messageId, index, print: partPrint(part), ticked: true });
        }
        found += parts.length;
      },
    });
    unreadable += walked.unidentified;
    endWalkTicks();
    if (found === 0 && unreadable === 0 && walked.unmet.length === 0) {
      showToast({ text: 'This chat has nothing to select yet.', kind: 'error' });
    }
    if (unreadable > 0) {
      showToast({ text: skippedMessagesText(unreadable), kind: 'warn' });
    }
    reportChatCheck({ list, walked });
  } catch (error) {
    // Whatever was ticked before the walk failed stays ticked, and shows so.
    endWalkTicks();
    reportWalkFailure(error);
  } finally {
    busy = false;
    setButtonsDisabled(false);
  }
}

/**
 * Shows the ticks a walk leaves, the boxes on screen brought up to date first. The boxes may have
 * been switched off in the editor's Settings while it ran: then the refresh drops what it ticked with
 * them.
 */
function endWalkTicks(): void {
  refreshPartCheckboxes();
  showTicks();
}

/**
 * What ChatGPT's data says this chat holds (see ./chatData.ts), or why it could not be read: a page
 * that shows no saved chat yet has none to ask for.
 */
type ChatList = { kind: 'read'; messages: ConversationMessages } | { kind: 'unread'; reason: string };

async function readChatList(): Promise<ChatList> {
  const conversationId = conversationIdOf(location.pathname);
  if (conversationId === null) {
    return { kind: 'unread', reason: 'This page shows no saved chat yet.' };
  }
  try {
    const messages = await readConversationMessages({
      origin: location.origin,
      conversationId,
      fetch: (url, init) => fetch(url, init),
    });
    return { kind: 'read', messages };
  } catch (error) {
    console.warn("chatgpt-clip-editor: ChatGPT's list of this chat's messages could not be read", error);
    return { kind: 'unread', reason: describeError(error) };
  }
}

/** Says when a walk through the chat could not be checked against ChatGPT's list, or missed some of it. */
function reportChatCheck(input: { list: ChatList; walked: ThreadWalkResult }): void {
  if (input.list.kind === 'unread') {
    showToast({ text: unreadChatListText(input.list.reason), kind: 'warn' });
  }
  if (input.walked.unmet.length > 0) {
    showToast({ text: unreachedMessagesText(input.walked.unmet.length), kind: 'warn' });
  }
}

/**
 * Calls `visit` once for every message of the chat with an id, while the message is in the page, in
 * the order of the conversation but for a message met only on a later walk (see walkThread; put the
 * visits in order with inConversationOrder), and says which messages on the checklist it never met. A chat
 * that scrolls is walked through with `walkThread`, which scrolls back afterwards; one that fits on the
 * screen is all in the page, and is read there. Only the thread on screen counts: ChatGPT can keep a
 * chat seen before in the page, hidden.
 */
async function forEachMessage(input: {
  visit: (message: Element, messageId: string) => void;
  checklist: Checklist;
}): Promise<ThreadWalkResult> {
  const shown = shownMessages(findMessageElements(document));
  const first = shown[0];
  const scroller = first === undefined ? null : scrollerOf(first);
  if (scroller === null) {
    const seen = new Set<string>();
    const met = new Set<string>();
    let unidentified = 0;
    for (const message of shown) {
      const messageId = messageIdOrNull(message);
      if (messageId === null) {
        unidentified++;
        continue;
      }
      for (const listed of messageIdsListedBy(message)) {
        met.add(listed);
      }
      if (seen.has(messageId)) {
        continue;
      }
      seen.add(messageId);
      input.visit(message, messageId);
    }
    const unmet = input.checklist.kind === 'ids' ? input.checklist.ids.filter((id) => !met.has(id)) : [];
    return { unidentified, unmet };
  }
  showToast({ text: READING_CHAT_TEXT, kind: 'ok' });
  return await walkThread({
    scroller,
    messages: () => shownMessages(findMessageElements(document).filter((message) => scroller.contains(message))),
    idOf: messageIdOrNull,
    listedIds: messageIdsListedBy,
    visit: input.visit,
    loadingHistory: () => historyLoading(scroller),
    nextFrame,
    quiet: () => threadQuiet(scroller),
    now: () => performance.now(),
    mountWaitMs: THREAD_MOUNT_WAIT_MS,
    maxMoves: THREAD_MAX_MOVES,
    checklist: input.checklist,
    extraPasses: THREAD_EXTRA_PASSES,
    extraPassMountWaitMs: THREAD_EXTRA_PASS_MOUNT_WAIT_MS,
  });
}

/** The messages that are on screen or could be scrolled to — not those of a hidden chat ChatGPT keeps in the page. */
function shownMessages(messages: readonly Element[]): Element[] {
  return messages.filter((message) => message.getClientRects().length > 0);
}

/** True while a loading indicator sits above the first message of the thread: older messages are coming. */
function historyLoading(scroller: HTMLElement): boolean {
  const first = findMessageElements(document).find((message) => scroller.contains(message));
  if (first === undefined) {
    return false;
  }
  for (const status of scroller.querySelectorAll('[role="status"]')) {
    if (first.contains(status)) {
      continue;
    }
    if (status.compareDocumentPosition(first) & Node.DOCUMENT_POSITION_FOLLOWING) {
      return true;
    }
  }
  return false;
}

/**
 * Resolves true at the next drawn frame; false once the tab has stayed hidden for HIDDEN_FRAME_WAIT_MS,
 * timed from the browser's word that it is hidden, or once the browser has drawn none for
 * SHOWN_FRAME_WAIT_MS of time the tab was visible and the page free to draw in.
 *
 * Time the page spends busy does not count: ChatGPT's own work held a heavy chat on screen for 8.4 s
 * without a frame, the page free for 650 ms of it (2026-12). A check every FRAME_CHECK_MS tells busy
 * time apart: work on the page holds a check back, so a late check counts only the FRAME_CHECK_MS it
 * asked for. Every check while the tab is visible counts some time, and a hidden tab's own timer ends
 * the wait, so the wait ends.
 */
function nextFrame(): Promise<boolean> {
  return new Promise((resolve) => {
    let free = 0;
    let last = performance.now();
    let check = 0;
    let hiddenTimer = 0;
    const finish = (drawn: boolean): void => {
      window.cancelAnimationFrame(frame);
      window.clearTimeout(check);
      window.clearTimeout(hiddenTimer);
      document.removeEventListener('visibilitychange', watchVisibility);
      resolve(drawn);
    };
    const watchVisibility = (): void => {
      window.clearTimeout(hiddenTimer);
      if (document.visibilityState === 'hidden') {
        hiddenTimer = window.setTimeout(() => {
          finish(false);
        }, HIDDEN_FRAME_WAIT_MS);
      }
    };
    const checkFree = (): void => {
      const now = performance.now();
      if (document.visibilityState === 'visible') {
        free += Math.min(now - last, FRAME_CHECK_MS);
      }
      last = now;
      if (free >= SHOWN_FRAME_WAIT_MS) {
        finish(false);
        return;
      }
      check = window.setTimeout(checkFree, FRAME_CHECK_MS);
    };
    const frame = window.requestAnimationFrame(() => {
      finish(true);
    });
    check = window.setTimeout(checkFree, FRAME_CHECK_MS);
    document.addEventListener('visibilitychange', watchVisibility);
    watchVisibility();
  });
}

/** Resolves once nothing in the thread has changed for THREAD_QUIET_MS, or after THREAD_QUIET_MAX_MS. */
function threadQuiet(scroller: HTMLElement): Promise<void> {
  return new Promise((resolve) => {
    let quietTimer = 0;
    const finish = (): void => {
      changes.disconnect();
      window.clearTimeout(quietTimer);
      window.clearTimeout(limitTimer);
      resolve();
    };
    const changes = new MutationObserver(() => {
      window.clearTimeout(quietTimer);
      quietTimer = window.setTimeout(finish, THREAD_QUIET_MS);
    });
    changes.observe(scroller, { childList: true, subtree: true, characterData: true });
    quietTimer = window.setTimeout(finish, THREAD_QUIET_MS);
    const limitTimer = window.setTimeout(finish, THREAD_QUIET_MAX_MS);
  });
}

/** A walk that stopped: the tab not drawn says how to go on; anything else is reported as a failure. */
function reportWalkFailure(error: unknown): void {
  if (error instanceof ThreadNotDrawnError) {
    showToast({ text: error.message, kind: 'error' });
    return;
  }
  reportFailure(error);
}

/** Shows each select-all box ticked, empty, or mixed, after how many of its parts' boxes are ticked. */
function syncResponseBoxes(): void {
  for (const row of responseRows) {
    const rows = partRows.filter((partRow) => partRow.messageId === row.messageId);
    const state = responseBoxState({
      ticked: rows.filter((partRow) => isTicked(partRow)).length,
      total: rows.length,
    });
    row.checkbox.checked = state.checked;
    row.checkbox.indeterminate = state.indeterminate;
  }
}

/**
 * Puts every checkbox where its part is, in two passes: every part is measured first, then every
 * box is written.
 *
 * The order is the point. A write into the overlay invalidates layout, so a `getBoundingClientRect`
 * after one forces ChatGPT's whole thread to be laid out again — and this runs for every part on
 * screen, on every frame of a scroll and after every batch of edits to a streaming reply.
 */
function positionPartCheckboxes(): void {
  // Each part is measured once; the select-all boxes are placed from the same rects.
  const rects = new Map<Element, DOMRect>();
  for (const row of partRows) {
    if (row.part.isConnected) {
      rects.set(row.part, row.part.getBoundingClientRect());
    }
  }
  const spots = partRows.map((row) => {
    const rect = rects.get(row.part);
    return rect === undefined ? null : boxSpotFor(rect);
  });
  const responseSpots = responseRows.map((row) => responseBoxSpot(row.parts, rects));
  for (const [index, row] of partRows.entries()) {
    placeBox(row.checkbox, spots[index]);
  }
  for (const [index, row] of responseRows.entries()) {
    placeBox(row.checkbox, responseSpots[index]);
  }
}

function placeBox(checkbox: HTMLInputElement, spot: Point | null | undefined): void {
  if (spot === undefined || spot === null) {
    checkbox.hidden = true;
    return;
  }
  checkbox.hidden = false;
  checkbox.style.left = `${spot.left}px`;
  checkbox.style.top = `${spot.top}px`;
}

/**
 * Where the select-all box of a response belongs: one column further out than its parts' boxes,
 * kept on screen along the band from its first part's top to its last part's bottom — so it stays
 * within reach while you scroll through a long reply. Null when there is no room for it.
 */
function responseBoxSpot(parts: readonly Element[], rects: ReadonlyMap<Element, DOMRect>): Point | null {
  const measured: DOMRect[] = [];
  for (const part of parts) {
    const rect = rects.get(part);
    if (rect !== undefined) {
      measured.push(rect);
    }
  }
  if (measured.length === 0) {
    return null;
  }
  const top = partBoxTop({
    partTop: Math.min(...measured.map((rect) => rect.top)),
    partBottom: Math.max(...measured.map((rect) => rect.bottom)),
    size: PART_BOX_SIZE_PX,
    offset: PART_BOX_TOP_OFFSET_PX,
    margin: EDGE_MARGIN_PX,
    viewportHeight: window.innerHeight,
  });
  if (top === null) {
    return null;
  }
  const partColumnLeft = Math.min(
    ...measured.map((rect) =>
      partBoxLeft({
        partLeft: rect.left,
        size: PART_BOX_SIZE_PX,
        gap: PART_BOX_GAP_PX,
        minGutter: PART_BOX_MIN_GUTTER_PX,
        inset: PART_BOX_INSET_PX,
      }),
    ),
  );
  const left = responseBoxLeft({
    partColumnLeft,
    size: PART_BOX_SIZE_PX,
    gap: PART_BOX_GAP_PX,
    margin: EDGE_MARGIN_PX,
  });
  if (left === null) {
    return null;
  }
  return { left: Math.round(left), top: Math.round(top) };
}

/** Where the box of a part with this rect belongs, or null when it has no room for one on screen. */
function boxSpotFor(rect: DOMRect): Point | null {
  if (!intersectsViewport(rect)) {
    return null;
  }
  const top = partBoxTop({
    partTop: rect.top,
    partBottom: rect.bottom,
    size: PART_BOX_SIZE_PX,
    offset: PART_BOX_TOP_OFFSET_PX,
    margin: EDGE_MARGIN_PX,
    viewportHeight: window.innerHeight,
  });
  if (top === null) {
    return null;
  }
  const left = partBoxLeft({
    partLeft: rect.left,
    size: PART_BOX_SIZE_PX,
    gap: PART_BOX_GAP_PX,
    minGutter: PART_BOX_MIN_GUTTER_PX,
    inset: PART_BOX_INSET_PX,
  });
  return { left: Math.round(left), top: Math.round(top) };
}

function showPartOutline(part: Element): void {
  if (!part.isConnected) {
    return;
  }
  showOutline(part.getBoundingClientRect());
}

/** Outlines everything from the response's first part to its last, as one box. */
function showResponseOutline(row: ResponseRow): void {
  const rects = row.parts.filter((part) => part.isConnected).map((part) => part.getBoundingClientRect());
  if (rects.length === 0) {
    return;
  }
  const left = Math.min(...rects.map((rect) => rect.left));
  const top = Math.min(...rects.map((rect) => rect.top));
  const right = Math.max(...rects.map((rect) => rect.right));
  const bottom = Math.max(...rects.map((rect) => rect.bottom));
  showOutline({ left, top, width: right - left, height: bottom - top });
}

function showOutline(rect: { left: number; top: number; width: number; height: number }): void {
  overlay.partOutline.hidden = false;
  overlay.partOutline.style.left = `${Math.round(rect.left)}px`;
  overlay.partOutline.style.top = `${Math.round(rect.top)}px`;
  overlay.partOutline.style.width = `${Math.round(rect.width)}px`;
  overlay.partOutline.style.height = `${Math.round(rect.height)}px`;
}

function hidePartOutline(): void {
  overlay.partOutline.hidden = true;
}

function updateActionBar(): void {
  const count = tickedCount();
  overlay.actionBar.hidden = count === 0;
  overlay.actionCount.textContent = partsSelectedText(count);
}

function clearPartCheckboxes(): void {
  for (const row of partRows) {
    row.checkbox.remove();
  }
  for (const row of responseRows) {
    row.checkbox.remove();
  }
  partRows = [];
  responseRows = [];
  ticks.clear();
  hidePartOutline();
  updateActionBar();
}

function clearCheckedParts(): void {
  ticks.clear();
  showTicks();
  hidePartOutline();
}

/** Sends one clip per message that has ticked parts, in the order of the conversation. */
async function clipCheckedParts(): Promise<void> {
  if (ticks.size === 0) {
    showToast({ text: 'Tick the parts you want to send first.', kind: 'error' });
    return;
  }
  const sent = await sendClips(readTickedParts);
  if (sent) {
    clearCheckedParts();
  }
}

/**
 * Converts the ticked parts, one message at a time in the order of the conversation. When every
 * ticked message is in the page they are read there; otherwise the chat is walked through until each
 * has been read as ChatGPT puts it back. A ticked message ChatGPT's data no longer has in the chat —
 * a regenerated reply — is not looked for; it is left out, as is one the walk could not reach, and a
 * toast says how many were. What is sent is what was ticked when Send was pressed, whatever happens to
 * the ticks during the walk.
 */
async function readTickedParts(): Promise<MessagesRead> {
  // The ticks follow the parts as they are now: a reply still streaming may have grown since the
  // last refresh.
  refreshPartCheckboxes();
  const sending: Ticks = new Map([...ticks].map(([messageId, indices]) => [messageId, new Map(indices)]));
  const inPage: [string, Element][] = [];
  for (const message of findMessageElements(document)) {
    const messageId = messageIdOrNull(message);
    if (messageId !== null) {
      inPage.push([messageId, message]);
    }
  }
  const pageIds = new Set(inPage.map(([messageId]) => messageId));
  const wanted = [...sending.keys()];
  if (wanted.every((messageId) => pageIds.has(messageId))) {
    const ticked = tickedTargets({ ticked: sending, messages: inPage });
    reportChangedTicks(ticked.changed);
    return mergeReads([readMessages(ticked.targets), unreadMessages(ticked.unreadable)]);
  }
  const list = await readChatList();
  const onBranch = list.kind === 'read' ? new Set(list.messages.branch) : null;
  const sought = onBranch === null ? wanted : wanted.filter((messageId) => onBranch.has(messageId));
  const reads: Visited<MessagesRead>[] = [];
  const met = new Set<string>();
  let changed = 0;
  let unreadable = 0;
  const walked = await forEachMessage({
    checklist: onBranch === null ? { kind: 'none' } : { kind: 'ids', ids: sought, stopWhenMet: true },
    visit: (message, messageId) => {
      if (!sending.has(messageId)) {
        return;
      }
      met.add(messageId);
      const ticked = tickedTargets({ ticked: sending, messages: [[messageId, message]] });
      changed += ticked.changed;
      unreadable += ticked.unreadable;
      reads.push({ messageId, item: readMessages(ticked.targets) });
    },
  });
  // With ChatGPT's list, what it no longer has is gone and what the walk missed is reported apart;
  // without it, a ticked message never met is taken as gone.
  const gone =
    onBranch === null
      ? wanted.filter((messageId) => !met.has(messageId)).length
      : wanted.length - sought.length;
  if (gone > 0) {
    showToast({ text: missingTickedText(gone), kind: 'warn' });
  }
  reportChatCheck({ list, walked });
  reportChangedTicks(changed);
  return mergeReads([...inConversationOrder({ visited: reads, list }), unreadMessages(unreadable)]);
}

/**
 * What walks through the chat made of the messages they visited, in the order of the conversation: a
 * message met only on a later walk is visited after messages below it, and ChatGPT's list gives the
 * order. Without the list there is one walk, which visits in order.
 */
function inConversationOrder<T>(input: { visited: readonly Visited<T>[]; list: ChatList }): T[] {
  return input.list.kind === 'unread'
    ? input.visited.map((entry) => entry.item)
    : inBranchOrder({ visited: input.visited, branch: input.list.messages.branch });
}

function reportChangedTicks(changed: number): void {
  if (changed > 0) {
    showToast({ text: changedTickedText(changed), kind: 'warn' });
  }
}

/**
 * One target per message with ticked parts, holding those of its parts, in document order; how many
 * ticked parts are gone or say something else now than when they were ticked — a part of a message
 * away from the screen is not looked at again until it is read here — and are left out; and how many
 * messages with ticked parts could not be read, which are left out too.
 */
function tickedTargets(input: {
  ticked: Ticks;
  messages: readonly (readonly [string, Element])[];
}): { targets: ClipTarget[]; changed: number; unreadable: number } {
  const targets: ClipTarget[] = [];
  let changed = 0;
  let unreadable = 0;
  for (const [messageId, message] of input.messages) {
    const indices = input.ticked.get(messageId);
    if (indices === undefined) {
      continue;
    }
    const all = partsOf(message);
    if (all === null) {
      unreadable++;
      continue;
    }
    const parts = all.filter((part, index) => tickedIn({ ticked: input.ticked, messageId, index, print: partPrint(part) }));
    changed += indices.size - parts.length;
    if (parts.length === 0) {
      continue;
    }
    targets.push({ element: message, scope: { kind: 'parts', parts } });
  }
  return { targets, changed, unreadable };
}

/** What reading `count` messages that could not be read at all made: nothing, and `count` skipped. */
function unreadMessages(count: number): MessagesRead {
  return { messages: [], skipped: count, scrolledCode: 0, unreadableVisuals: 0 };
}

/** The reads of several messages as one, in the order given. */
function mergeReads(reads: readonly MessagesRead[]): MessagesRead {
  const merged: MessagesRead = { messages: [], skipped: 0, scrolledCode: 0, unreadableVisuals: 0 };
  for (const read of reads) {
    merged.messages.push(...read.messages);
    merged.skipped += read.skipped;
    merged.scrolledCode += read.scrolledCode;
    merged.unreadableVisuals += read.unreadableVisuals;
  }
  return merged;
}

async function clipSelection(): Promise<void> {
  const range = selectionRange;
  if (range === null) {
    showToast({ text: 'Select part of a ChatGPT message first.', kind: 'error' });
    return;
  }
  const messages = messagesInRange(range);
  if (messages.length === 0) {
    showToast({ text: 'The selection does not touch a ChatGPT message.', kind: 'error' });
    return;
  }
  const scope: ConvertScope = { kind: 'range', range };
  await sendClips(() => Promise.resolve(readMessages(messages.map((element) => ({ element, scope })))));
}

async function clipHoveredMessage(): Promise<void> {
  const message = hoveredMessage;
  if (message === null) {
    showToast({ text: 'Hover a ChatGPT message to clip it.', kind: 'error' });
    return;
  }
  await sendClips(() => Promise.resolve(readMessages([{ element: message, scope: { kind: 'whole' } }])));
}

/**
 * Reads the messages with `readTargets` and sends them as clips. True when the clips reached the background
 * worker; false when nothing was stored.
 */
async function sendClips(readTargets: () => Promise<MessagesRead>): Promise<boolean> {
  if (busy) {
    return false;
  }
  if (!extensionContextAlive()) {
    showToast({ text: RELOADED_TEXT, kind: 'error' });
    return false;
  }
  busy = true;
  setButtonsDisabled(true);
  try {
    const read = await readTargets();
    if (read.messages.length === 0) {
      showToast({
        text: 'None of the selected messages could be read, so nothing was sent.',
        kind: 'error',
      });
      return false;
    }
    // One timestamp for the whole batch; `sequence` is what orders the clips inside it.
    const capturedAt = new Date().toISOString();
    const conversationTitle = conversationTitleOf(document.title);
    const conversationUrl = location.href;
    const clips: Clip[] = [];
    const failedUrls: string[] = [];
    const permissionUrls: string[] = [];
    for (const [index, message] of read.messages.entries()) {
      const inlined = await inlineImages({
        markdown: message.markdown,
        imageUrls: message.imageUrls,
        fetchImage: imageAsDataUrl,
      });
      failedUrls.push(...inlined.failedUrls);
      permissionUrls.push(...inlined.permissionUrls);
      clips.push({
        id: newId(),
        markdown: inlined.markdown,
        sequence: index,
        origin: {
          kind: 'chatgpt',
          conversationUrl,
          conversationTitle,
          messageId: message.messageId,
          role: message.role,
          capturedAt,
        },
      });
    }
    const request: ClipRequest = { type: 'clip', clips };
    const answer: unknown = await chrome.runtime.sendMessage<ClipRequest, unknown>(request);
    const response = readClipResponse(answer);
    if (!response.ok) {
      throw new Error(response.error);
    }
    showToast({ text: sentClipsText(response.stored), kind: 'ok' });
    if (read.skipped > 0) {
      showToast({ text: skippedMessagesText(read.skipped), kind: 'warn' });
    }
    if (permissionUrls.length > 0) {
      showToast({ text: permissionImagesText(permissionUrls.length), kind: 'warn' });
    }
    if (failedUrls.length > 0) {
      showToast({ text: failedImagesText(failedUrls.length), kind: 'warn' });
    }
    if (read.unreadableVisuals > 0) {
      showToast({ text: unreadableVisualsText(read.unreadableVisuals), kind: 'warn' });
    }
    if (read.scrolledCode > 0) {
      showToast({ text: scrolledCodeText(read.scrolledCode), kind: 'warn' });
    }
    return true;
  } catch (error) {
    reportWalkFailure(error);
    return false;
  } finally {
    busy = false;
    setButtonsDisabled(false);
  }
}

/**
 * Validates what the background worker sent back and hands it over as the ClipResponse the protocol
 * declares, so a change to that shape stops compiling here instead of being misread at runtime.
 */
function readClipResponse(answer: unknown): ClipResponse {
  if (typeof answer !== 'object' || answer === null) {
    throw new Error('the extension did not answer');
  }
  const record = answer as Record<string, unknown>;
  const stored = record['stored'];
  const error = record['error'];
  if (record['ok'] === true && typeof stored === 'number') {
    return { ok: true, stored };
  }
  if (record['ok'] === false && typeof error === 'string') {
    return { ok: false, error };
  }
  throw new Error('the extension sent an answer this version does not understand');
}

/**
 * Disables, while a clip is being sent or the chat walked through, every control that starts another
 * or changes the ticks underneath it: Clear and ✂ as well.
 */
function setButtonsDisabled(state: boolean): void {
  overlay.selectionButton.disabled = state;
  overlay.hoverButton.disabled = state;
  overlay.sendPartsButton.disabled = state;
  overlay.clearPartsButton.disabled = state;
  overlay.chatSelectButton.disabled = state;
  overlay.toolsHandle.disabled = state;
}

function onRuntimeMessage(
  message: unknown,
  _sender: chrome.runtime.MessageSender,
  sendResponse: (response: ListMessagesResponse) => void,
): true | undefined {
  if (!isListMessagesRequest(message)) {
    return undefined;
  }
  listMessages().then(sendResponse, (error: unknown) => {
    sendResponse({ ok: false, error: describeError(error) });
  });
  return true;
}

function isListMessagesRequest(message: unknown): message is ListMessagesRequest {
  if (typeof message !== 'object' || message === null) {
    return false;
  }
  return (message as { type?: unknown }).type === 'listMessages';
}

async function listMessages(): Promise<ListMessagesResponse> {
  const scope: ConvertScope = { kind: 'whole' };
  const read = readMessages(
    findMessageElements(document).map((element) => ({ element, scope })),
  );
  const messages: ChatMessageSummary[] = [];
  const failedUrls: string[] = [];
  const permissionUrls: string[] = [];
  for (const message of read.messages) {
    const inlined = await inlineImages({
      markdown: message.markdown,
      imageUrls: message.imageUrls,
      fetchImage: imageAsDataUrl,
    });
    failedUrls.push(...inlined.failedUrls);
    permissionUrls.push(...inlined.permissionUrls);
    messages.push({
      messageId: message.messageId,
      role: message.role,
      markdown: inlined.markdown,
    });
  }
  if (permissionUrls.length > 0) {
    showToast({ text: permissionImagesText(permissionUrls.length), kind: 'warn' });
  }
  if (failedUrls.length > 0) {
    showToast({ text: failedImagesText(failedUrls.length), kind: 'warn' });
  }
  if (read.unreadableVisuals > 0) {
    showToast({ text: unreadableVisualsText(read.unreadableVisuals), kind: 'warn' });
  }
  if (read.scrolledCode > 0) {
    showToast({ text: scrolledCodeText(read.scrolledCode), kind: 'warn' });
  }
  return {
    ok: true,
    conversationUrl: location.href,
    conversationTitle: conversationTitleOf(document.title),
    messages,
    skipped: read.skipped,
  };
}

/**
 * One image as a data URL.
 *
 * This page's own origin is fetched here, with the page's cookies, because ChatGPT serves its image
 * URLs only to the signed-in user. Every other origin goes through the background worker: a content
 * script may not read a host the extension has no permission for, and the permission for other
 * hosts is the optional one the editor's Settings panel asks for.
 */
async function imageAsDataUrl(url: string): Promise<FetchImageResponse> {
  if (isSameOriginImage(url)) {
    return await fetchAsDataUrl(url);
  }
  const request: FetchImageRequest = { type: 'fetchImage', url };
  const answer: unknown = await chrome.runtime.sendMessage<FetchImageRequest, unknown>(request);
  return readFetchImageResponse(answer);
}

function isSameOriginImage(url: string): boolean {
  try {
    return new URL(url, location.href).origin === location.origin;
  } catch (error) {
    console.warn(`chatgpt-clip-editor: ${url} is not a URL`, error);
    return false;
  }
}

/** Fetched with the page's cookies: ChatGPT's image URLs are only served to the signed-in user. */
async function fetchAsDataUrl(url: string): Promise<FetchImageResponse> {
  try {
    const response = await fetch(url, { credentials: 'include' });
    if (!response.ok) {
      return { ok: false, reason: 'failed', error: `${response.status} ${response.statusText}` };
    }
    return { ok: true, dataUrl: await blobToDataUrl(await response.blob()) };
  } catch (error) {
    return { ok: false, reason: 'failed', error: describeError(error) };
  }
}

/**
 * Validates what the background worker sent back and hands it over as the FetchImageResponse the
 * protocol declares, so a change to that shape stops compiling here.
 */
function readFetchImageResponse(answer: unknown): FetchImageResponse {
  if (typeof answer !== 'object' || answer === null) {
    throw new Error('the extension did not answer');
  }
  const record = answer as Record<string, unknown>;
  const dataUrl = record['dataUrl'];
  const reason = record['reason'];
  const error = record['error'];
  if (record['ok'] === true && typeof dataUrl === 'string') {
    return { ok: true, dataUrl };
  }
  if (
    record['ok'] === false &&
    typeof error === 'string' &&
    (reason === 'permission' || reason === 'failed')
  ) {
    return { ok: false, reason, error };
  }
  throw new Error('the extension sent an answer this version does not understand');
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = reader.result;
      if (typeof result !== 'string') {
        reject(new Error('the image could not be read as a data URL'));
        return;
      }
      resolve(result);
    };
    reader.onerror = () => {
      reject(new Error('the image data could not be read'));
    };
    reader.readAsDataURL(blob);
  });
}

function showToast(toast: { text: string; kind: ToastKind }): void {
  const element = document.createElement('div');
  element.className = toast.kind === 'ok' ? 'cde-toast' : `cde-toast cde-${toast.kind}`;
  element.setAttribute('role', 'status');
  element.textContent = toast.text;
  overlay.toasts.append(element);
  const timer = window.setTimeout(() => {
    toastTimers.delete(timer);
    element.remove();
  }, TOAST_LIFETIME_MS);
  toastTimers.add(timer);
}

function reportFailure(error: unknown): void {
  if (describesDeadContext(error) || !extensionContextAlive()) {
    showToast({ text: RELOADED_TEXT, kind: 'error' });
    return;
  }
  showToast({ text: `Could not clip: ${describeError(error)}`, kind: 'error' });
}

/** chrome.runtime.id disappears in a content script whose extension has been reloaded. */
function extensionContextAlive(): boolean {
  if (typeof chrome === 'undefined') {
    return false;
  }
  const runtime = chrome.runtime as typeof chrome.runtime | undefined;
  if (runtime === undefined) {
    return false;
  }
  const id = runtime.id as string | undefined;
  return typeof id === 'string' && id.length > 0;
}

removeStaleOverlay();
const overlay = createOverlay();
installListeners();
startPartCheckboxes();
