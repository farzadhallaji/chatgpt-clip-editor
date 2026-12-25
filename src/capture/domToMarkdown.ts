/**
 * Converts the rendered ChatGPT DOM of one message into Markdown.
 *
 * The DOM is the source of truth: math comes back as TeX (`data-math-source`, else KaTeX's
 * `annotation[encoding="application/x-tex"]`), code blocks come back as fenced code with the language
 * ChatGPT shows, and everything else is converted element by element. A partial selection is handled
 * by walking the LIVE nodes against the user's Range (`Range.intersectsNode` plus the boundary
 * offsets); `range.cloneContents()` is deliberately not used because it detaches math annotations and
 * code-block headers from the structure this converter relies on.
 *
 * ChatGPT changed its thread markup around 2026-09 and rolls changes out gradually, so both shapes
 * are live and both are recognized here: `[data-message-author-role]` messages with `.markdown`
 * bodies, and `[data-chatgpt-search-unit-key]` units with `[data-markdown-text-style]` bodies. The
 * same goes for code blocks (`[data-code-block]`, `pre` + CodeMirror with `<br>` or `.cm-line`
 * breaks, and `code.language-xxx`). Some replies (seen 2026-12) also nest their blocks in a
 * block-layout response a few wrappers below the body (see LAYOUT_RESPONSE_SELECTOR).
 *
 * Plain text is escaped so that the renderer shows exactly what the page showed. One rule there is
 * load-bearing: a literal `]` is escaped and a literal `[` is not, because the renderer reads
 * `\[ … \]` as display math (see INLINE_ESCAPE).
 *
 * Pictures (see "visuals" below) come back as something the editor can render and the user can fix:
 * a diagram ChatGPT drew as an SVG becomes an editable ```svg fence with the theme colour it baked
 * into its root removed, an icon ChatGPT put in its reply (such as the arrows of a flow chart) stays
 * a small picture where it stood, a `<canvas>` becomes a PNG, and the favicon chips of its citations
 * are dropped together with the chip around them. A card ChatGPT lays a reply out in — boxes, grids
 * and rows — becomes nested fenced divs (see `cardDiv`), so its layout comes along with its text.
 *
 * Nothing here invents a value it was not given: a missing message body, a missing message id and a
 * math element without recoverable TeX all throw, naming the message.
 *
 * Known limit: CodeMirror virtualizes long documents, so a very long code block may hold only the
 * lines currently in the DOM. This converter emits what is there and never fabricates the rest.
 */

import type { ChatRole } from '../model';
import { SVG_DATA_URL_PREFIX, decodeSvgDataUrl, withoutBakedRootColor } from '../diagramSvg';

/**
 * How much of a message to convert: all of it, the part a selection touches, or the parts the user
 * ticked in the chat tab (`messageParts` is what enumerates those).
 */
export type ConvertScope =
  | { kind: 'whole' }
  | { kind: 'range'; range: Range }
  | { kind: 'parts'; parts: Element[] };

export type ConvertedMessage = {
  markdown: string;
  /** Every `src` emitted as an image, in first-seen order; the content script inlines them. */
  imageUrls: string[];
  /** Pictures that could not be read, so they are missing from `markdown` (see canvasPngDataUrl). */
  unreadableVisuals: number;
};

/** DOM spec nodeType values. */
const ELEMENT_NODE = 1;
const TEXT_NODE = 3;

/**
 * Stands in for a `<br>` while an inline run is being built, so that the run can tell a hard break
 * from a newline produced by display math. A text node that came from an HTML parser can never hold
 * U+0000 (the parser replaces it with U+FFFD), so the marker cannot collide with message text.
 */
const HARD_BREAK = '\u0000';

/** Spaces and pending hard breaks at the edges of an inline run, which never survive into Markdown. */
const INLINE_EDGE = new RegExp(`^[${HARD_BREAK} ]+|[${HARD_BREAK} ]+$`, 'g');

/**
 * Characters that start Markdown inline constructs and therefore need a backslash in plain text.
 *
 * `[` is deliberately not one of them. `\[ … \]` is display math — that is how ChatGPT itself writes
 * it — so escaping a literal bracket as `\[` would turn prose into a formula. The `]` is escaped
 * instead: a link, an image, a reference link and a link reference definition all need an unescaped
 * `]` to close their label, so a literal `[` of a message can never open one. Verified against
 * markdown-it 15.0.3's own link parsing (parseLinkLabel skips `\]`, and the nesting scan runs the
 * math rules, so brackets inside math never close a label either).
 */
const INLINE_ESCAPE = /[\\`*_~$\]<]/g;
const INLINE_ESCAPE_IN_CELL = /[\\`*_~$\]<|]/g;

/**
 * Inside a label this converter writes itself — `[text](href)`, `![alt](src)` — a literal `[` would
 * raise markdown-it's bracket nesting so that the label never closes, and the link would be lost. It
 * becomes a character reference there, which renders as the bracket and cannot be read as math the
 * way `\[` would be.
 */
const LABEL_BRACKET = /\[/g;
const LABEL_BRACKET_REFERENCE = '&#91;';

/**
 * An `&` that opens an HTML character reference. The renderer decodes those, so message text that
 * shows "&amp;" or "&#x27;" would silently turn into "&" or "'". Only this shape needs the
 * backslash; an ordinary "Tom & Jerry" is left as it is.
 */
const ENTITY_START = /&(?:[a-zA-Z][a-zA-Z0-9]*|#\d{1,8}|#[xX][0-9a-fA-F]{1,6});/g;

/** HTML whitespace, as the CSS `white-space: normal` collapsing rules treat it. */
const HTML_SPACE_RUN = /[\t\n\f\r ]+/g;

/** Both message shapes ChatGPT ships. Only the outermost match of a nest is a message. */
const MESSAGE_SELECTOR =
  '[data-message-author-role], [data-chatgpt-search-unit-key], [data-content-search-unit-key]';

/** Both assistant body shapes: the classic `.markdown` prose and the newer marked-up body. */
const ASSISTANT_BODY_SELECTOR = '.markdown, [data-markdown-text-style]';

/**
 * The block layout ChatGPT renders some replies in (seen 2026-12): inside the body, a few wrapper
 * divs lead down to this element, and its children are the reply's blocks, each tagged with a
 * `data-d-component` (text, title, math, table, box, …).
 */
const LAYOUT_RESPONSE_SELECTOR = '[data-dil-response]';

const USER_BODY_SELECTOR = '.whitespace-pre-wrap';

/** One outer delimiter pair is stripped off a `data-math-source` value; `$$`/`\[` also mean display. */
const MATH_DELIMITERS: readonly { open: string; close: string; display: boolean }[] = [
  { open: '\\[', close: '\\]', display: true },
  { open: '$$', close: '$$', display: true },
  { open: '\\(', close: '\\)', display: false },
  { open: '$', close: '$', display: false },
];

/** Words a code-block header shows next to the language; never a language themselves. */
const CODE_CONTROL_WORDS: ReadonlySet<string> = new Set(['copy', 'edit', 'run', 'wrap']);

/**
 * What one conversion collects besides Markdown. It is shared by every scope of that conversion,
 * because a table row is converted whole even when only part of it was selected.
 */
type Tally = { imageUrls: string[]; unreadableVisuals: number };

type Ctx = {
  messageId: string;
  scope: ConvertScope;
  tally: Tally;
};

/** Where an inline run ends up: its own Markdown block, or one cell of a GFM pipe table. */
type InlineTarget = 'block' | 'tableCell';

type Inline = {
  out: string;
  target: InlineTarget;
  /** True while the run is the label of a link or image this converter writes. */
  inLinkLabel: boolean;
  /** True when position 0 of this run is a real start of line (so line-start markers need escaping). */
  fresh: boolean;
};

/** What a text run is escaped for: a table cell escapes `|`, a link label escapes `[`. */
type EscapeContext = { target: InlineTarget; inLinkLabel: boolean };

/** One finished Markdown block. `fromList` blocks attach to the line above with a single newline. */
type BlockPart = { markdown: string; fromList: boolean };

/** The Markdown of one picture. `ownBlock` marks markup that only works as a block of its own. */
type VisualMarkdown = { markdown: string; ownBlock: boolean };

/** The elements that are pictures rather than text. */
const VISUAL_TAGS: ReadonlySet<string> = new Set(['img', 'svg', 'canvas']);

/**
 * The marker ChatGPT puts on the root of a component it draws itself; `isMathRoot` reads the `math`
 * value of the same attribute. On an `<svg>`, DIAGRAM_COMPONENT means a diagram ("widget") and
 * ICON_COMPONENT one of the small pictures inside the reply, such as the arrows between the boxes
 * of a flow chart ChatGPT draws out of HTML.
 */
const DIAGRAM_ATTRIBUTE = 'data-d-component';
const DIAGRAM_COMPONENT = 'svg';
const ICON_COMPONENT = 'icon';

/**
 * The components of a card, the layout ChatGPT draws some replies in (seen 2026-12): a card holds
 * grids, rows and boxes; a grid's items are its cells. Each becomes a fenced div of the same part of a
 * card (see `cardDiv`); src/render/markdown.ts (`DivLayout`) says what those draw.
 */
const CARD_COMPONENT = 'card';
const GRID_COMPONENT = 'grid';
const GRID_ITEM_COMPONENT = 'grid-item';
const BOX_COMPONENT = 'box';
const ROW_COMPONENT = 'row';
const CARD_COMPONENTS: ReadonlySet<string> = new Set([CARD_COMPONENT, GRID_COMPONENT, GRID_ITEM_COMPONENT, BOX_COMPONENT, ROW_COMPONENT]);

/**
 * The theme colour ChatGPT shades a box with. A box filled with it becomes a `surface` box, which the
 * editor shades in its own palette; any other theme colour (the card's own elevated surface among
 * them) is the page's and leaves a box unshaded.
 */
const SHADED_SURFACE_PROPERTY = '--color-surface-secondary';

/** A grid's equal columns, as ChatGPT writes its `grid-template-columns`: `repeat(3, minmax(0px, 1fr))`. */
const GRID_COLUMN_REPEAT = /^repeat\(\s*(\d+)\s*,/;

/** An `rgb()`/`rgba()` colour as the browser writes it back: `rgb(21, 128, 61)`, `rgba(0, 0, 0, 0.5)`. */
const RGB_COLOR = /^rgba?\(\s*(\d+)\s*[, ]\s*(\d+)\s*[, ]\s*(\d+)\s*(?:[,/]\s*([\d.]+)(%?)\s*)?\)$/;

/**
 * The smallest rendered box an unmarked inline `<svg>` must fill to be content rather than one of
 * ChatGPT's page icons. Everything smaller stays a skipped icon.
 */
const CONTENT_SVG_MIN_WIDTH_PX = 64;
const CONTENT_SVG_MIN_HEIGHT_PX = 48;

/** The width and height of a picture, in CSS pixels. */
type Size = { width: number; height: number };

/** A `width`/`height` attribute in CSS pixels: `340` or `340px`. A `100%` is not one. */
const SVG_PIXEL_LENGTH = /^(\d+(?:\.\d+)?)(?:px)?$/i;

/** A `<canvas>` carries no text of its own, so the picture this converter writes states what it is. */
const CANVAS_ALT = 'chart';
const CANVAS_IMAGE_TYPE = 'image/png';

/** Tags that end the search for a picture's nearest block ancestor. */
const BLOCK_ANCESTOR_TAGS: ReadonlySet<string> = new Set([
  'p', 'li', 'td', 'th', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'div', 'section', 'article', 'main', 'aside', 'header', 'footer', 'figure', 'figcaption',
  'blockquote', 'ul', 'ol', 'dl', 'table', 'thead', 'tbody', 'tfoot', 'tr', 'pre', 'form', 'body',
]);

/** Of those, the ones whose own line of prose a picture stays part of. */
const INLINE_VISUAL_HOSTS: ReadonlySet<string> = new Set([
  'p', 'li', 'td', 'th', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
]);

/** Elements a citation chip can be. A chip is dropped together with the favicon inside it. */
const CHIP_SELECTOR = 'a, button, [role="button"], span';

/** Anything whose own text is longer than this is prose, not a chip, and is never dropped. */
const CHIP_TEXT_MAX_CHARS = 80;

/** A chip holds one line; a descendant block means this element is bigger than a chip. */
const BLOCK_DESCENDANT_SELECTOR =
  'p, div, li, ul, ol, table, pre, blockquote, h1, h2, h3, h4, h5, h6';

/**
 * The favicon URLs of ChatGPT's citation chips: Google's `s2` and `faviconV2` services, the icon
 * file a site serves as `/favicon` or `/favicon.ico`, and a `favicon` query parameter.
 *
 * The file itself, never a folder: `…/favicon/hero-chart.png` is a picture of the message that
 * happens to live in a directory of that name, and dropping it would delete content.
 */
const FAVICON_PATTERNS: readonly RegExp[] = [
  /\/s2\/favicons(?:[/?]|$)/i,
  /faviconV2/i,
  /\/favicon(?:\.[a-z0-9]+)?(?:[?#]|$)/i,
  /[?&]favicon=/i,
];

/** All message elements under root, in document order, outermost match of a nest only. */
export function findMessageElements(root: ParentNode): Element[] {
  return [...root.querySelectorAll(MESSAGE_SELECTOR)].filter((el) => {
    const parent = el.parentElement;
    return parent === null || parent.closest(MESSAGE_SELECTOR) === null;
  });
}

/**
 * The message `node` sits in — the outermost one, as `findMessageElements` reports it — or null when
 * the node is outside every message. This is how the overlay decides which message it is hovering.
 */
export function messageElementAt(node: Node): Element | null {
  const start = node.nodeType === ELEMENT_NODE ? (node as Element) : node.parentElement;
  let outermost: Element | null = null;
  let below: Element | null = start;
  while (below !== null) {
    const match = below.closest(MESSAGE_SELECTOR);
    if (match === null) return outermost;
    outermost = match;
    below = match.parentElement;
  }
  return outermost;
}

/** Message elements that the range intersects, in document order. */
export function messagesInRange(range: Range): Element[] {
  const container = range.commonAncestorContainer;
  const doc = container.ownerDocument;
  const root: ParentNode = doc === null ? (container as Document) : doc;
  return findMessageElements(root).filter((el) => range.intersectsNode(el));
}

export function messageRole(messageEl: Element): ChatRole {
  const attr = messageEl.getAttribute('data-message-author-role');
  if (attr === 'assistant' || attr === 'user') return attr;
  if (attr !== null) {
    throw new Error(
      `message element has data-message-author-role=${JSON.stringify(attr)}; expected "assistant" or "user"`,
    );
  }
  const key = searchUnitKey(messageEl);
  if (key === null) {
    throw new Error('message element has neither data-message-author-role nor a search unit key');
  }
  const match = /:(user|assistant)$/.exec(key);
  const role = match === null ? null : match[1];
  if (role !== 'user' && role !== 'assistant') {
    throw new Error(`message unit key ${JSON.stringify(key)} does not end in ":user" or ":assistant"`);
  }
  return role;
}

export function messageIdOf(messageEl: Element): string {
  const id = messageEl.getAttribute('data-message-id');
  if (id !== null && id !== '') return id;
  // The newer markup lists the ids of a reply's parts; the first one identifies the message.
  const ids = messageEl.getAttribute('data-chatgpt-search-message-ids');
  if (ids !== null) {
    const first = ids.trim().split(HTML_SPACE_RUN)[0];
    if (first !== undefined && first !== '') return first;
  }
  throw new Error('message element has neither data-message-id nor data-chatgpt-search-message-ids');
}

/**
 * Every message id a message element stands for: its own, or each id the newer markup lists for a
 * reply ChatGPT draws as one though its data holds it as several messages. Empty for one with none.
 */
export function messageIdsListedBy(messageEl: Element): string[] {
  const id = messageEl.getAttribute('data-message-id');
  if (id !== null && id !== '') return [id];
  const ids = messageEl.getAttribute('data-chatgpt-search-message-ids');
  if (ids === null) return [];
  return ids.trim().split(HTML_SPACE_RUN).filter((listed) => listed !== '');
}

function searchUnitKey(messageEl: Element): string | null {
  const chatgpt = messageEl.getAttribute('data-chatgpt-search-unit-key');
  if (chatgpt !== null) return chatgpt;
  return messageEl.getAttribute('data-content-search-unit-key');
}

/** Convert one message (whole, or only the part inside range). Throws if the body is not found. */
export function messageToMarkdown(messageEl: Element, scope: ConvertScope): ConvertedMessage {
  const messageId = messageIdOf(messageEl);
  const role = messageRole(messageEl);
  const ctx: Ctx = { messageId, scope, tally: { imageUrls: [], unreadableVisuals: 0 } };
  const bodies = bodyElements(messageEl, role, messageId);
  const chunks: string[] = [];
  for (const body of bodies) {
    const chunk = role === 'assistant' ? convertAssistantBody(body, ctx) : collectRawText(body, ctx);
    if (chunk.trim() !== '') chunks.push(chunk);
  }
  return {
    markdown: chunks.join('\n\n').trim(),
    imageUrls: ctx.tally.imageUrls,
    unreadableVisuals: ctx.tally.unreadableVisuals,
  };
}

/**
 * The selectable parts of one message, in document order: what the chat tab draws a checkbox next
 * to, and what `{ kind: 'parts' }` converts.
 *
 * An assistant turn contributes the top-level block children of each of its bodies, so a widget
 * container — ChatGPT's title, picture and caption in one element — is one part. A body child that
 * wraps a block-layout response (LAYOUT_RESPONSE_SELECTOR) contributes that response's children
 * instead, so a reply in that layout is offered block by block like any other. The items of a
 * top-level list are parts of their own, because a list of ten points is ten answers. A user turn
 * contributes its prompt element, which is the whole prompt; a bubble ChatGPT has emptied is not a
 * part, since ticking it would send a clip with nothing in it.
 *
 * Whether a part carries content is judged from the element itself (text, or a picture that is not
 * an icon) rather than by converting it: this runs again on every mutation of a streaming message.
 *
 * Throws for the same reasons messageToMarkdown does: no body, no id, no role.
 */
export function messageParts(messageEl: Element): Element[] {
  const role = messageRole(messageEl);
  const bodies = bodyElements(messageEl, role, messageIdOf(messageEl));
  if (role === 'user') return bodies.filter(carriesContent);
  const parts: Element[] = [];
  for (const body of bodies) {
    for (const child of bodyBlocks(body)) {
      if (!carriesContent(child)) continue;
      const tag = child.tagName.toLowerCase();
      if (tag !== 'ul' && tag !== 'ol') {
        parts.push(child);
        continue;
      }
      for (const item of child.children) {
        if (item.tagName.toLowerCase() !== 'li') continue;
        if (!carriesContent(item)) continue;
        parts.push(item);
      }
    }
  }
  return parts;
}

/**
 * The block children of a body, with every child that is or wraps a block-layout response replaced
 * by the children of that response (the outermost one, when they nest).
 */
function bodyBlocks(body: Element): Element[] {
  const blocks: Element[] = [];
  for (const child of body.children) {
    const responses = child.matches(LAYOUT_RESPONSE_SELECTOR)
      ? [child]
      : [...child.querySelectorAll(LAYOUT_RESPONSE_SELECTOR)].filter((response) => {
          const parent = response.parentElement;
          return parent === null || parent.closest(LAYOUT_RESPONSE_SELECTOR) === null;
        });
    if (responses.length === 0) {
      blocks.push(child);
      continue;
    }
    for (const response of responses) blocks.push(...response.children);
  }
  return blocks;
}

/** True when `el` holds something a clip of it would show. */
function carriesContent(el: Element): boolean {
  if (isSkippedUi(el)) return false;
  const text = el.textContent;
  if (text !== null && text.trim() !== '') return true;
  if (el.tagName.toLowerCase() === 'hr') return true;
  return holdsVisual(el);
}

/** A picture that is not page furniture. Only meaningful for an element that is not skipped itself. */
function holdsVisual(el: Element): boolean {
  if (VISUAL_TAGS.has(el.tagName.toLowerCase())) return true;
  for (const found of el.querySelectorAll('img, svg, canvas')) {
    if (!isSkippedUi(found)) return true;
  }
  return false;
}

/**
 * The message's body elements, in document order: the prose bodies of an assistant turn (a reply can
 * have several, interleaved with tool-activity lines that sit outside them) or the `pre-wrap` prompt
 * of a user turn. Nested matches are dropped so a body is never converted twice.
 */
function bodyElements(messageEl: Element, role: ChatRole, messageId: string): Element[] {
  const selector = role === 'assistant' ? ASSISTANT_BODY_SELECTOR : USER_BODY_SELECTOR;
  const found = [...messageEl.querySelectorAll(selector)];
  const top = found.filter((el) => {
    const parent = el.parentElement;
    return parent === null || parent.closest(selector) === null;
  });
  if (top.length === 0) {
    throw new Error(`message ${messageId}: no "${selector}" body element found`);
  }
  return top;
}

function convertAssistantBody(body: Element, ctx: Ctx): string {
  return collectBlockParts(body, ctx)
    .map((part) => part.markdown)
    .join('\n\n');
}

// --- block level ----------------------------------------------------------------------------------

/**
 * Converts the children of a block container. Block elements become their own parts; runs of text
 * and inline elements are gathered into paragraph parts. A `div` is transparent, which is how the
 * `.markdown` root and ChatGPT's table wrappers are traversed, unless it is part of a card.
 */
function collectBlockParts(parent: Node, ctx: Ctx): BlockPart[] {
  const parts: BlockPart[] = [];
  let inline: Inline | null = null;
  const flush = (): void => {
    if (inline === null) return;
    const markdown = finalizeBlockInline(inline);
    inline = null;
    if (markdown !== '') parts.push({ markdown, fromList: false });
  };
  for (const child of parent.childNodes) {
    if (isSkippedUi(child)) continue;
    if (!includesNode(child, ctx)) continue;
    if (child.nodeType === TEXT_NODE) {
      const text = textOf(child as Text, ctx);
      // Whitespace between two block elements carries no content; whitespace between inline
      // siblings does, so it is only dropped while no inline run is open.
      if (inline === null && text.trim() === '') continue;
      if (inline === null) inline = newInline({ target: 'block', inLinkLabel: false, fresh: true });
      pushText(inline, text);
      continue;
    }
    if (child.nodeType !== ELEMENT_NODE) continue;
    const el = child as Element;
    const blockParts = convertBlockElement(el, ctx);
    if (blockParts === null) {
      if (inline === null) inline = newInline({ target: 'block', inLinkLabel: false, fresh: true });
      pushInlineNode(inline, el, ctx);
      continue;
    }
    flush();
    parts.push(...blockParts);
  }
  flush();
  return parts;
}

/** Block handlers. Returns null when the element is inline content rather than a block. */
function convertBlockElement(el: Element, ctx: Ctx): BlockPart[] | null {
  // Math is atomic and decides for itself whether it is a block; the inline path handles both.
  if (isMathRoot(el)) return null;
  if (isCodeBlockRoot(el)) return convertCodeBlock(el, ctx);
  const tag = el.tagName.toLowerCase();
  // A picture that stands on its own is a block: a widget's title, picture and caption then arrive
  // as three blocks instead of one run with the caption glued to the picture.
  if (VISUAL_TAGS.has(tag) && isBlockLevelVisual(el)) return visualBlock(el, ctx);
  const component = el.getAttribute(DIAGRAM_ATTRIBUTE);
  if (component !== null && CARD_COMPONENTS.has(component)) return cardDiv(el, component, ctx);
  switch (tag) {
    case 'p':
      return inlineBlock(el, ctx);
    case 'h1':
    case 'h2':
    case 'h3':
    case 'h4':
    case 'h5':
    case 'h6': {
      const text = finalizeBlockInline(inlineOf(el, ctx, newInline({ target: 'block', inLinkLabel: false, fresh: true })));
      if (text === '') return [];
      return [{ markdown: `${'#'.repeat(Number(tag.slice(1)))} ${text}`, fromList: false }];
    }
    case 'ul':
    case 'ol': {
      const list = convertList(el, ctx);
      if (list === '') return [];
      return [{ markdown: list, fromList: true }];
    }
    case 'blockquote':
      return convertBlockquote(el, ctx);
    case 'hr':
      return [{ markdown: '---', fromList: false }];
    case 'table':
      return convertTable(el, ctx);
    case 'div':
      return collectBlockParts(el, ctx);
    default:
      return null;
  }
}

function inlineBlock(el: Element, ctx: Ctx): BlockPart[] {
  const markdown = finalizeBlockInline(inlineOf(el, ctx, newInline({ target: 'block', inLinkLabel: false, fresh: true })));
  if (markdown === '') return [];
  return [{ markdown, fromList: false }];
}

function convertBlockquote(el: Element, ctx: Ctx): BlockPart[] {
  const inner = collectBlockParts(el, ctx)
    .map((part) => part.markdown)
    .join('\n\n');
  if (inner === '') return [];
  const quoted = inner
    .split('\n')
    .map((line) => (line === '' ? '>' : `> ${line}`))
    .join('\n');
  return [{ markdown: quoted, fromList: false }];
}

// --- lists ----------------------------------------------------------------------------------------

function convertList(listEl: Element, ctx: Ctx): string {
  const ordered = listEl.tagName.toLowerCase() === 'ol';
  const first = ordered ? orderedListStart(listEl, ctx.messageId) : 1;
  const items = [...listEl.children].filter((child) => child.tagName.toLowerCase() === 'li');
  const lines: string[] = [];
  items.forEach((li, index) => {
    if (isSkippedUi(li) || !includesNode(li, ctx)) return;
    const marker = ordered ? `${first + index}. ` : '- ';
    const body = listItemBody(li, ctx);
    if (body === '') {
      lines.push(marker.trimEnd());
      return;
    }
    const indent = ' '.repeat(marker.length);
    const bodyLines = body.split('\n');
    const head = bodyLines[0];
    lines.push(marker + (head === undefined ? '' : head));
    for (const line of bodyLines.slice(1)) {
      lines.push(line === '' ? '' : indent + line);
    }
  });
  return lines.join('\n');
}

/** `<ol>` without a start attribute begins at 1 — that is the HTML definition of the element. */
function orderedListStart(listEl: Element, messageId: string): number {
  const attr = listEl.getAttribute('start');
  if (attr === null) return 1;
  const value = Number.parseInt(attr, 10);
  if (!Number.isInteger(value)) {
    throw new Error(`message ${messageId}: <ol start="${attr}"> is not an integer`);
  }
  return value;
}

// --- cards ----------------------------------------------------------------------------------------

/**
 * One component of a card as a fenced div: `::: {.box .border .center}`, its blocks, `:::`. A grid
 * item that only holds one other component, as ChatGPT's do, is that component, one level less to
 * edit. An outer fence is longer than every fence inside it, so a reader that pairs fences by their
 * length sees the same nesting as Pandoc. A component left with nothing in it is dropped.
 */
function cardDiv(el: Element, component: string, ctx: Ctx): BlockPart[] {
  const attributes = cardAttributes(el, component);
  if (component === GRID_ITEM_COMPONENT && attributes.length === 1) {
    const only = soleCardChild(el, ctx);
    if (only !== null) return cardDiv(only.el, only.component, ctx);
  }
  const inner = collectBlockParts(el, ctx)
    .map((part) => part.markdown)
    .join('\n\n');
  if (inner === '') return [];
  let longest = 0;
  for (const line of inner.split('\n')) {
    const run = /^:+/.exec(line.trimStart());
    if (run !== null) longest = Math.max(longest, run[0].length);
  }
  const fence = ':'.repeat(Math.max(3, longest + 1));
  return [{ markdown: `${fence} {${attributes.join(' ')}}\n${inner}\n${fence}`, fromList: false }];
}

/**
 * The attributes of a component's div: the part of a card it is first, then what dresses it. A grid
 * item or box laid out in a row is a `row`. A box painted in a colour of its own keeps it as `fill`,
 * and `dark` when ChatGPT draws what is on it in its dark theme.
 */
function cardAttributes(el: Element, component: string): string[] {
  const kind =
    component === CARD_COMPONENT || component === GRID_COMPONENT || component === ROW_COMPONENT
      ? component
      : el.getAttribute('data-d-direction') === 'row'
        ? ROW_COMPONENT
        : BOX_COMPONENT;
  const attributes = [`.${kind}`];
  if (el.hasAttribute('data-d-has-border')) attributes.push('.border');
  const paint = boxPaint(el);
  if (paint !== null && paint.kind === 'surface') attributes.push('.surface');
  if (el.getAttribute('data-d-align') === 'center') attributes.push('.center');
  if (paint !== null && paint.kind === 'fill') {
    if (el.getAttribute('data-theme') === 'dark') attributes.push('.dark');
    attributes.push(`fill="${paint.color}"`);
  }
  if (kind === GRID_COMPONENT) {
    const repeat = GRID_COLUMN_REPEAT.exec(inlineStyleValue(el, 'grid-template-columns'));
    if (repeat !== null && repeat[1] !== undefined) attributes.push(`columns=${repeat[1]}`);
  }
  return attributes;
}

/** What a component's own background paints it with. */
type BoxPaint = { kind: 'surface' } | { kind: 'fill'; color: string };

/**
 * ChatGPT's shaded surface, a colour of its own (as `#rrggbb`), or nothing (null): no background, a
 * see-through one, another theme colour, which is the page's own, or a colour the browser hands back
 * as written, which is read as none. The browser hands a colour written in hex or `rgb()` back as
 * `rgb()` or `rgba()`; a keyword such as `green`, `oklch()`, `color-mix()` and the like it keeps.
 */
function boxPaint(el: Element): BoxPaint | null {
  const background = inlineStyleValue(el, 'background-color');
  const variable = /^var\(\s*(--[\w-]+)/i.exec(background);
  if (variable !== null && variable[1] !== undefined) {
    return variable[1].toLowerCase() === SHADED_SURFACE_PROPERTY ? { kind: 'surface' } : null;
  }
  const rgb = RGB_COLOR.exec(background);
  if (rgb === null) return null;
  const [, red, green, blue, alpha, percent] = rgb;
  if (alpha !== undefined && Number(alpha) < (percent === '%' ? 100 : 1)) return null;
  const channels = [red, green, blue].map((channel) => Number(channel));
  if (channels.some((channel) => !(channel >= 0 && channel <= 255))) return null;
  return { kind: 'fill', color: `#${channels.map((channel) => channel.toString(16).padStart(2, '0')).join('')}` };
}

/** The one card component a grid item holds and nothing else, or null. */
function soleCardChild(el: Element, ctx: Ctx): { el: Element; component: string } | null {
  let only: { el: Element; component: string } | null = null;
  for (const child of el.childNodes) {
    if (isSkippedUi(child) || !includesNode(child, ctx)) continue;
    if (child.nodeType === TEXT_NODE) {
      if ((child as Text).data.trim() !== '') return null;
      continue;
    }
    if (child.nodeType !== ELEMENT_NODE) continue;
    const childEl = child as Element;
    const component = childEl.getAttribute(DIAGRAM_ATTRIBUTE);
    if (only !== null || component === null || component === GRID_ITEM_COMPONENT || !CARD_COMPONENTS.has(component)) return null;
    only = { el: childEl, component };
  }
  return only;
}

/** One property of an element's inline style, as the browser's CSS parser reads it; '' when unset. */
function inlineStyleValue(el: Element, property: string): string {
  const style = (el as { style?: CSSStyleDeclaration }).style;
  if (style === undefined) return '';
  return style.getPropertyValue(property).trim();
}

/** A list item's own blocks. A nested list follows its item text directly, keeping the list tight. */
function listItemBody(li: Element, ctx: Ctx): string {
  const parts = collectBlockParts(li, ctx);
  let body = '';
  parts.forEach((part, index) => {
    if (index === 0) body = part.markdown;
    else body += (part.fromList ? '\n' : '\n\n') + part.markdown;
  });
  return body;
}

// --- tables ---------------------------------------------------------------------------------------

function convertTable(tableEl: Element, ctx: Ctx): BlockPart[] {
  const rows = [...tableEl.querySelectorAll('tr')];
  const thead = tableEl.querySelector('thead');
  const headerRow = thead === null ? rows[0] : thead.querySelector('tr');
  if (headerRow === undefined || headerRow === null) return [];
  // A partial selection decides WHICH body rows are taken, never how much of one: a cell cut at the
  // selection boundary loses the value it was carrying, and a row read against the wrong header is
  // worse than no row at all. So every row the selection touches is converted whole, and so is the
  // header, which is what makes the rest of the table readable.
  const wholeCtx: Ctx = { messageId: ctx.messageId, scope: { kind: 'whole' }, tally: ctx.tally };
  const headerCells = rowCells(headerRow);
  if (headerCells.length === 0) return [];
  const lines = [
    tableRow(headerCells.map((cell) => cellMarkdown(cell, wholeCtx))),
    tableRow(headerCells.map(() => '---')),
  ];
  for (const row of rows) {
    if (row === headerRow) continue;
    if (isSkippedUi(row) || !includesNode(row, ctx)) continue;
    const cells = rowCells(row);
    if (cells.length === 0) continue;
    lines.push(tableRow(cells.map((cell) => cellMarkdown(cell, wholeCtx))));
  }
  return [{ markdown: lines.join('\n'), fromList: false }];
}

function rowCells(row: Element): Element[] {
  return [...row.children].filter((cell) => {
    const tag = cell.tagName.toLowerCase();
    return tag === 'th' || tag === 'td';
  });
}

function tableRow(cells: string[]): string {
  return `| ${cells.join(' | ')} |`;
}

function cellMarkdown(cell: Element, ctx: Ctx): string {
  // A cell is a single line of the pipe table, so a hard break has to stay as literal HTML.
  const inline = inlineOf(cell, ctx, newInline({ target: 'tableCell', inLinkLabel: false, fresh: false }));
  return inline.out.split(HARD_BREAK).join('<br>').trim();
}

// --- code blocks ----------------------------------------------------------------------------------

/** The root of a code block in any of the shapes ChatGPT has shipped. */
function isCodeBlockRoot(el: Element): boolean {
  if (el.hasAttribute('data-code-block')) return true;
  if (el.getAttribute('data-markdown-copy') === 'code-block') return true;
  return el.tagName.toLowerCase() === 'pre';
}

function convertCodeBlock(root: Element, ctx: Ctx): BlockPart[] {
  const codeEl = codeElementOf(root);
  // A bare <pre> without a code element holds its code directly and has no viewer chrome.
  const codeHost = codeEl === null ? root : codeEl;
  const code = codeTextOf(codeHost, ctx).replace(/^\n+/, '').replace(/\n+$/, '');
  if (code.trim() === '') return [];
  const fence = '`'.repeat(fenceLength(code));
  const language = codeLanguage(root, codeEl);
  return [{ markdown: `${fence}${language}\n${code}\n${fence}`, fromList: false }];
}

/** The element holding the code text, looked for in the order the observed shapes nest it. */
function codeElementOf(root: Element): Element | null {
  const sourceCode = root.querySelector('[data-code-block-source] > code');
  if (sourceCode !== null) return sourceCode;
  const preCode = root.querySelector('pre > code');
  if (preCode !== null) return preCode;
  const editorContent = root.querySelector('.cm-content');
  if (editorContent !== null) return editorContent;
  return root.querySelector('code');
}

/**
 * Code text. CodeMirror 6 puts one `.cm-line` div per line; the older viewer separates lines with
 * `<br>`; the 2025 markup keeps literal newlines. Markdown escaping is never applied here.
 */
function codeTextOf(codeHost: Element, ctx: Ctx): string {
  const lines = [...codeHost.querySelectorAll('.cm-line')];
  if (lines.length === 0) return collectRawText(codeHost, ctx);
  const kept: string[] = [];
  for (const line of lines) {
    if (isSkippedUi(line) || !includesNode(line, ctx)) continue;
    // A `.cm-line` is exactly one line; the <br> CodeMirror puts in an empty one is a placeholder.
    kept.push(collectRawText(line, ctx).split('\n').join(''));
  }
  return kept.join('\n');
}

/**
 * The language, in the order the markup states it most reliably: a `language-`/`lang-` class, then a
 * `data-language` attribute, then the label ChatGPT prints in the block header. Empty means a plain
 * fence, which is what an unlabelled block gets.
 */
function codeLanguage(root: Element, codeEl: Element | null): string {
  const preEl = root.querySelector('pre');
  for (const host of [codeEl, preEl, root]) {
    if (host === null) continue;
    for (const cls of host.classList) {
      const match = /^(?:language|lang)-(.+)$/.exec(cls);
      if (match !== null && match[1] !== undefined) return match[1].toLowerCase();
    }
  }
  for (const host of [codeEl, root.querySelector('.cm-content'), preEl, root]) {
    if (host === null) continue;
    const value = host.getAttribute('data-language');
    if (value !== null && value.trim() !== '') return value.trim().toLowerCase();
  }
  return headerLabel(root, codeEl);
}

/**
 * The language name printed in the block header: the first single-word label that is not one of the
 * control captions. A block with no code element of its own has no header either.
 */
function headerLabel(root: Element, codeEl: Element | null): string {
  if (codeEl === null) return '';
  const controls = root.querySelector('[data-code-block-controls]');
  const header: Element = controls === null ? root : controls;
  const pieces: string[] = [];
  const visit = (node: Node): void => {
    if (node === codeEl) return;
    if (isSkippedUi(node)) return;
    if (node.nodeType === TEXT_NODE) {
      pieces.push((node as Text).data);
      return;
    }
    if (node.nodeType !== ELEMENT_NODE) return;
    for (const child of node.childNodes) visit(child);
  };
  for (const child of header.childNodes) visit(child);
  for (const piece of pieces) {
    const token = piece.trim().toLowerCase();
    if (token === '' || /\s/.test(token)) continue;
    if (CODE_CONTROL_WORDS.has(token)) continue;
    return token;
  }
  return '';
}

/** A fence must be longer than any backtick run that starts a line of the code. */
function fenceLength(code: string): number {
  let longest = 0;
  for (const line of code.split('\n')) {
    const run = /^`+/.exec(line);
    if (run !== null) longest = Math.max(longest, run[0].length);
  }
  return Math.max(3, longest + 1);
}

/**
 * Verbatim text of a container: `<br>` becomes a newline, text nodes are taken as they are. Used for
 * code (where Markdown escaping must never be applied) and for the user's `pre-wrap` prompt.
 */
function collectRawText(host: Element, ctx: Ctx): string {
  const pieces: string[] = [];
  const visit = (node: Node): void => {
    if (isSkippedUi(node)) return;
    if (!includesNode(node, ctx)) return;
    if (node.nodeType === TEXT_NODE) {
      pieces.push(textOf(node as Text, ctx));
      return;
    }
    if (node.nodeType !== ELEMENT_NODE) return;
    if ((node as Element).tagName.toLowerCase() === 'br') {
      pieces.push('\n');
      return;
    }
    for (const child of node.childNodes) visit(child);
  };
  for (const child of host.childNodes) visit(child);
  return pieces.join('');
}

// --- inline level ---------------------------------------------------------------------------------

function newInline(start: EscapeContext & { fresh: boolean }): Inline {
  return { out: '', target: start.target, inLinkLabel: start.inLinkLabel, fresh: start.fresh };
}

function inlineOf(el: Element, ctx: Ctx, inline: Inline): Inline {
  for (const child of el.childNodes) pushInlineNode(inline, child, ctx);
  return inline;
}

function pushInlineNode(inline: Inline, node: Node, ctx: Ctx): void {
  if (isSkippedUi(node)) return;
  if (!includesNode(node, ctx)) return;
  if (node.nodeType === TEXT_NODE) {
    pushText(inline, textOf(node as Text, ctx));
    return;
  }
  if (node.nodeType !== ELEMENT_NODE) return;
  const el = node as Element;
  // Math is atomic: its visual spans are aria-hidden noise, the TeX comes from the source attribute
  // or the MathML annotation. The walk is top-down, so this is the outermost math element.
  if (isMathRoot(el)) {
    pushMath(inline, el, ctx);
    return;
  }
  if (el.getAttribute('data-markdown-copy') === 'inline-code') {
    pushRaw(inline, inlineCode(collectRawText(el, ctx), inline.target));
    return;
  }
  switch (el.tagName.toLowerCase()) {
    case 'br':
      pushRaw(inline, HARD_BREAK);
      return;
    case 'strong':
    case 'b':
      pushWrapped(inline, el, ctx, '**');
      return;
    case 'em':
    case 'i':
      pushWrapped(inline, el, ctx, '*');
      return;
    case 'del':
    case 's':
      pushWrapped(inline, el, ctx, '~~');
      return;
    case 'code':
      pushRaw(inline, inlineCode(collectRawText(el, ctx), inline.target));
      return;
    case 'a':
      pushLink(inline, el, ctx);
      return;
    case 'img':
    case 'svg':
    case 'canvas':
      pushVisual(inline, el, ctx);
      return;
    default:
      for (const child of el.childNodes) pushInlineNode(inline, child, ctx);
      return;
  }
}

function pushRaw(inline: Inline, markdown: string): void {
  inline.out += markdown;
}

function pushText(inline: Inline, raw: string): void {
  const collapsed = raw.replace(HTML_SPACE_RUN, ' ');
  if (collapsed === '') return;
  const lineStart = atLineStart(inline);
  let text = collapsed;
  if (lineStart) text = text.replace(/^ +/, '');
  else if (text.startsWith(' ') && inline.out.endsWith(' ')) text = text.slice(1);
  if (text === '') return;
  const escaped = escapeInline(text, { target: inline.target, inLinkLabel: inline.inLinkLabel });
  inline.out += lineStart ? escapeLineStart(escaped) : escaped;
}

function pushSpace(inline: Inline): void {
  if (inline.out === '') return;
  if (inline.out.endsWith(' ') || inline.out.endsWith(HARD_BREAK) || inline.out.endsWith('\n')) return;
  inline.out += ' ';
}

/** Emphasis delimiters cannot hug whitespace, so any edge whitespace moves outside the wrapper. */
function pushWrapped(inline: Inline, el: Element, ctx: Ctx, fence: string): void {
  const sub = inlineOf(
    el,
    ctx,
    newInline({ target: inline.target, inLinkLabel: inline.inLinkLabel, fresh: false }),
  );
  const inner = trimInline(sub.out);
  if (inner === '') return;
  if (sub.out.startsWith(' ')) pushSpace(inline);
  pushRaw(inline, fence + inner + fence);
  if (sub.out.endsWith(' ')) pushSpace(inline);
}

function pushLink(inline: Inline, el: Element, ctx: Ctx): void {
  const sub = inlineOf(el, ctx, newInline({ target: inline.target, inLinkLabel: true, fresh: false }));
  const text = trimInline(sub.out);
  if (text === '') return;
  const href = el.getAttribute('href');
  // An anchor without href is not a link; only its text is content.
  if (href === null) {
    pushRaw(inline, text);
    return;
  }
  pushRaw(inline, `[${text}](${linkDestination(href, inline.target)})`);
}

// --- visuals --------------------------------------------------------------------------------------

/**
 * A picture inside an inline run. One that stands on its own — a widget's picture, with its title
 * and caption as text around it — is wrapped in blank lines so that it still becomes a block of its
 * own, the same way display math does.
 */
function pushVisual(inline: Inline, el: Element, ctx: Ctx): void {
  const visual = visualMarkdown(el, ctx, inline.target);
  if (visual === null) return;
  if (visual.ownBlock) {
    pushRaw(inline, `\n\n${visual.markdown}\n\n`);
    return;
  }
  pushRaw(inline, visual.markdown);
}

/** A picture met as a direct child of a block container. */
function visualBlock(el: Element, ctx: Ctx): BlockPart[] {
  const visual = visualMarkdown(el, ctx, 'block');
  if (visual === null) return [];
  return [{ markdown: visual.markdown, fromList: false }];
}

/** The Markdown of one picture, or null when it carries nothing that can be shown. */
function visualMarkdown(el: Element, ctx: Ctx, target: InlineTarget): VisualMarkdown | null {
  switch (el.tagName.toLowerCase()) {
    case 'img':
      return imageMarkdown(el, ctx, target);
    case 'svg':
      return svgMarkdown(serializeSvg(el), el, target);
    case 'canvas':
      return canvasMarkdown(el, ctx, target);
    default:
      return null;
  }
}

/**
 * An `<img>`: an SVG document behind a `data:` URL becomes editable SVG, everything else keeps its
 * `src` for the content script to inline.
 */
function imageMarkdown(el: Element, ctx: Ctx, target: InlineTarget): VisualMarkdown | null {
  const src = el.getAttribute('src');
  // Without a src there is nothing to reference and nothing for the content script to inline.
  if (src === null) return null;
  const svg = decodeSvgDataUrl(src);
  if (svg !== null) return svgMarkdown(svg, el, target);
  if (!ctx.tally.imageUrls.includes(src)) ctx.tally.imageUrls.push(src);
  return {
    markdown: `![${imageAlt(el, target)}](${linkDestination(src, target)})`,
    ownBlock: isOwnBlock(el, target),
  };
}

/**
 * An SVG document as Markdown: a ```svg fence, which the renderer draws as a picture, keeps in a
 * collapsed source view and lets the user edit. A pipe-table cell is one line and cannot hold a
 * fence, and an icon is part of the line or the column of boxes it sits in rather than a diagram,
 * so either stays a `data:` URL picture, where it stood.
 */
function svgMarkdown(svg: string, el: Element, target: InlineTarget): VisualMarkdown {
  const document_ = withoutBakedRootColor(svg);
  if (target === 'tableCell' || el.getAttribute(DIAGRAM_ATTRIBUTE) === ICON_COMPONENT) {
    return {
      markdown: `![${imageAlt(el, target)}](${linkDestination(svgDataUrl(document_), target)})`,
      ownBlock: isOwnBlock(el, target),
    };
  }
  return { markdown: `\`\`\`svg\n${document_.trim()}\n\`\`\``, ownBlock: true };
}

/** A `<canvas>`, read out as a PNG. An unreadable one is counted and left out. */
function canvasMarkdown(el: Element, ctx: Ctx, target: InlineTarget): VisualMarkdown | null {
  const dataUrl = canvasPngDataUrl(el);
  if (dataUrl === null) {
    ctx.tally.unreadableVisuals += 1;
    return null;
  }
  return {
    markdown: `![${CANVAS_ALT}](${linkDestination(dataUrl, target)})`,
    ownBlock: isOwnBlock(el, target),
  };
}

/**
 * The canvas content as a PNG data URL, or null when it cannot be read: a canvas ChatGPT drew from
 * another origin's bitmap is tainted and `toDataURL` throws a SecurityError. One such picture must
 * not cost the user the rest of the clip, so the caller counts it instead.
 */
function canvasPngDataUrl(el: Element): string | null {
  const canvas = el as { toDataURL?: (type: string) => unknown };
  if (typeof canvas.toDataURL !== 'function') return null;
  try {
    const dataUrl = canvas.toDataURL(CANVAS_IMAGE_TYPE);
    // jsdom answers a canvas it cannot rasterize with null rather than a data URL.
    if (typeof dataUrl !== 'string' || dataUrl === '') return null;
    return dataUrl;
  } catch (error) {
    console.warn('chatgpt-clip-editor: a canvas could not be read', error);
    return null;
  }
}

/** An inline `<svg>` as text. The element is only read; ChatGPT's DOM is never changed. */
function serializeSvg(el: Element): string {
  return new XMLSerializer().serializeToString(el);
}

/** An SVG document as a picture an `<img>` can show, written the way ChatGPT writes it. */
function svgDataUrl(svg: string): string {
  return `${SVG_DATA_URL_PREFIX};charset=utf-8,${encodeURIComponent(svg)}`;
}

/** The alt text of an image, escaped for the label this converter writes around it. */
function imageAlt(el: Element, target: InlineTarget): string {
  const alt = el.getAttribute('alt');
  if (alt === null) return '';
  return escapeInline(alt.replace(HTML_SPACE_RUN, ' ').trim(), { target, inLinkLabel: true });
}

/** A picture is its own block unless it sits in a line of prose — or in a cell, which is one line. */
function isOwnBlock(el: Element, target: InlineTarget): boolean {
  if (target === 'tableCell') return false;
  return isBlockLevelVisual(el);
}

/**
 * True when the picture's nearest block ancestor is not one of the elements that hold a line of
 * prose, which is how a widget's picture is told from an icon in a sentence.
 */
function isBlockLevelVisual(el: Element): boolean {
  let above = el.parentElement;
  while (above !== null) {
    const tag = above.tagName.toLowerCase();
    if (BLOCK_ANCESTOR_TAGS.has(tag)) return !INLINE_VISUAL_HOSTS.has(tag);
    above = above.parentElement;
  }
  return true;
}

/**
 * An inline `<svg>` that is content rather than one of ChatGPT's page icons: its own diagram
 * component, an icon component of the reply, or a box at least CONTENT_SVG_MIN_WIDTH_PX by
 * CONTENT_SVG_MIN_HEIGHT_PX.
 *
 * The size is the RENDERED box, as `getBoundingClientRect` reports it. An element with no layout
 * box at all reports 0x0 for an icon and a diagram alike — a hidden ancestor, or a turn ChatGPT has
 * folded away off-screen, which `listMessages` converts along with the rest — so the geometry the
 * document itself declares decides then, rather than "no layout" quietly meaning "icon".
 *
 * jsdom has no layout, so every box is 0x0 there and the tests state the rect they mean explicitly.
 */
function isContentSvg(el: Element): boolean {
  const component = el.getAttribute(DIAGRAM_ATTRIBUTE);
  if (component === DIAGRAM_COMPONENT || component === ICON_COMPONENT) return true;
  const rect = el.getBoundingClientRect();
  const size = rect.width > 0 || rect.height > 0 ? rect : declaredSvgSize(el);
  if (size === null) return false;
  return size.width >= CONTENT_SVG_MIN_WIDTH_PX && size.height >= CONTENT_SVG_MIN_HEIGHT_PX;
}

/**
 * The size an `<svg>` states for itself: its `width`/`height` attributes when both are plain pixel
 * lengths, else the size of its `viewBox`. Null when it declares neither.
 */
function declaredSvgSize(el: Element): Size | null {
  const width = pixelLength(el.getAttribute('width'));
  const height = pixelLength(el.getAttribute('height'));
  if (width !== null && height !== null) return { width, height };
  return viewBoxSize(el.getAttribute('viewBox'));
}

/** A length in CSS pixels: a bare number, or one with the `px` unit. A `%` is not one. */
function pixelLength(value: string | null): number | null {
  if (value === null) return null;
  const match = SVG_PIXEL_LENGTH.exec(value.trim());
  if (match === null || match[1] === undefined) return null;
  return Number(match[1]);
}

/** The width and height of a `viewBox` value, which is `min-x min-y width height`. */
function viewBoxSize(value: string | null): Size | null {
  if (value === null) return null;
  const numbers = value.trim().split(/[\s,]+/);
  if (numbers.length !== 4) return null;
  const width = Number(numbers[2]);
  const height = Number(numbers[3]);
  if (!Number.isFinite(width) || !Number.isFinite(height)) return null;
  return { width, height };
}

// --- math -----------------------------------------------------------------------------------------

/** The markers of an atomic math element, outermost first in the order the walk meets them. */
function isMathRoot(el: Element): boolean {
  if (el.hasAttribute('data-math-source')) return true;
  if (el.getAttribute('data-d-component') === 'math') return true;
  return el.classList.contains('katex-display') || el.classList.contains('katex');
}

function pushMath(inline: Inline, el: Element, ctx: Ctx): void {
  const math = readMath(el, ctx.messageId);
  if (inline.target === 'tableCell') {
    pushRaw(inline, `$${pipeSafeTex(math.tex)}$`);
    return;
  }
  // Display math is a block of its own; the blank lines make it one when the surrounding
  // paragraph text is joined back together.
  if (math.display) {
    pushRaw(inline, `\n\n$$\n${math.tex}\n$$\n\n`);
    return;
  }
  pushRaw(inline, `$${math.tex}$`);
}

function readMath(root: Element, messageId: string): { tex: string; display: boolean } {
  const source = mathSourceOf(root);
  if (source !== null) {
    const stripped = stripMathDelimiters(source);
    return { tex: stripped.tex, display: isDisplayMath(root, stripped.display) };
  }
  const annotation = root.querySelector('annotation[encoding="application/x-tex"]');
  if (annotation === null) {
    throw new Error(
      `message ${messageId}: a math element has neither data-math-source nor annotation[encoding="application/x-tex"], so its TeX source cannot be recovered`,
    );
  }
  const tex = annotation.textContent;
  if (tex === null) {
    throw new Error(`message ${messageId}: the math annotation element has no text content`);
  }
  return { tex: tex.trim(), display: isDisplayMath(root, null) };
}

/** The raw TeX ChatGPT keeps on the math element, or on an element inside it. */
function mathSourceOf(root: Element): string | null {
  const own = root.getAttribute('data-math-source');
  if (own !== null) return own;
  const inner = root.querySelector('[data-math-source]');
  if (inner === null) return null;
  return inner.getAttribute('data-math-source');
}

/** Strips one outer delimiter pair; the pair also says whether the math is display math. */
function stripMathDelimiters(source: string): { tex: string; display: boolean | null } {
  const text = source.trim();
  for (const pair of MATH_DELIMITERS) {
    const shortest = pair.open.length + pair.close.length;
    if (text.length >= shortest && text.startsWith(pair.open) && text.endsWith(pair.close)) {
      return {
        tex: text.slice(pair.open.length, text.length - pair.close.length).trim(),
        display: pair.display,
      };
    }
  }
  return { tex: text, display: null };
}

/**
 * `display: null` means the TeX source carried no delimiters to judge by. KaTeX's display box can
 * sit around the math element or inside it: ChatGPT puts a display formula in a span that says
 * `data-math-display="true"` and holds the box, with undelimited TeX in `data-math-source`.
 */
function isDisplayMath(root: Element, delimited: boolean | null): boolean {
  if (root.closest('.katex-display') !== null) return true;
  if (root.querySelector('.katex-display') !== null) return true;
  if (root.getAttribute('data-math-display') === 'true') return true;
  if (delimited === true) return true;
  return root.tagName.toLowerCase() === 'div';
}

/**
 * A `|` inside TeX would end the cell it sits in, and GFM strips the backslash of `\|` before the
 * math is ever seen, so both forms are rewritten to their TeX command equivalents.
 */
function pipeSafeTex(tex: string): string {
  return tex.replace(/\\\||\|/g, (match) => (match === '\\|' ? '\\Vert ' : '\\vert '));
}

function inlineCode(raw: string, target: InlineTarget): string {
  // A renderer turns line endings inside a code span into spaces; do it here so the span stays on
  // one line and cannot be mistaken for a block.
  const text = raw.replace(/\r?\n/g, ' ');
  if (text === '') return '';
  let longest = 0;
  for (const run of text.matchAll(/`+/g)) longest = Math.max(longest, run[0].length);
  const fence = '`'.repeat(longest + 1);
  const pad = /^`|`$|^ | $/.test(text) ? ' ' : '';
  const body = target === 'tableCell' ? text.replace(/\|/g, '\\|') : text;
  return `${fence}${pad}${body}${pad}${fence}`;
}

function linkDestination(url: string, target: InlineTarget): string {
  const text = target === 'tableCell' ? url.replace(/\|/g, '\\|') : url;
  if (/[\s()<>]/.test(text)) return `<${text.replace(/[<>\\]/g, (c) => `\\${c}`)}>`;
  return text;
}

/** Finishes a paragraph-level inline run: hard breaks become backslash breaks, edges are trimmed. */
function finalizeBlockInline(inline: Inline): string {
  const body = trimInline(inline.out).split(HARD_BREAK).join('\\\n');
  return body
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function trimInline(text: string): string {
  return text.replace(INLINE_EDGE, '');
}

function escapeInline(text: string, where: EscapeContext): string {
  const pattern = where.target === 'tableCell' ? INLINE_ESCAPE_IN_CELL : INLINE_ESCAPE;
  // The character escapes first: neither pattern can match a backslash this adds. The bracket
  // reference last: it writes an `&`, which the entity pass must not see.
  const escaped = text
    .replace(pattern, (c) => `\\${c}`)
    .replace(ENTITY_START, (entity) => `\\${entity}`);
  if (!where.inLinkLabel) return escaped;
  return escaped.replace(LABEL_BRACKET, LABEL_BRACKET_REFERENCE);
}

/** Escapes the block constructs that only have meaning at the start of a line. */
function escapeLineStart(text: string): string {
  if (/^#{1,6}(\s|$)/.test(text)) return `\\${text}`;
  if (text.startsWith('>')) return `\\${text}`;
  // Three colons open or close a fenced div, the editor's cards; `\:` is an escaped colon.
  if (text.startsWith(':::')) return `\\${text}`;
  // A line of only `=` or only `-` underlines the line above it into a setext heading — including
  // `==` and `--`, which no other rule here catches. CommonMark counts both characters as escapable
  // punctuation, so `\=` and `\-` render as the characters themselves.
  if (/^(?:=+|-+)\s*$/.test(text)) return `\\${text}`;
  if (/^[+-](\s|$)/.test(text) || /^-{3,}/.test(text)) return `\\${text}`;
  const ordered = /^(\d{1,9})([.)])(\s|$)/.exec(text);
  if (ordered !== null && ordered[1] !== undefined && ordered[2] !== undefined) {
    return `${ordered[1]}\\${ordered[2]}${text.slice(ordered[1].length + 1)}`;
  }
  return text;
}

function atLineStart(inline: Inline): boolean {
  if (inline.out === '') return inline.fresh;
  return inline.out.endsWith(HARD_BREAK) || inline.out.endsWith('\n');
}

// --- scope and skipping ---------------------------------------------------------------------------

/** Chrome that ChatGPT draws around content: never part of the message. */
function isSkippedUi(node: Node): boolean {
  if (node.nodeType !== ELEMENT_NODE) return false;
  const el = node as Element;
  if (el.getAttribute('aria-hidden') === 'true') return true;
  if (el.classList.contains('sr-only')) return true;
  // ChatGPT's own copy hints mark the subtrees its copy button leaves out.
  if (el.getAttribute('data-markdown-copy') === 'exclude') return true;
  // Source chips and the sources list are navigation, not prose.
  if (el.getAttribute('aria-label') === 'Sources') return true;
  const testId = el.getAttribute('data-testid');
  if (testId !== null && testId.includes('citation')) return true;
  const tag = el.tagName.toLowerCase();
  if (tag === 'button') return true;
  // An `<svg>` is one of ChatGPT's icons unless it is marked, or big enough, to be a picture.
  if (tag === 'svg') return !isContentSvg(el);
  if (tag === 'img') return isDecorativeImage(el) || isFaviconImage(el);
  return isCitationChip(el);
}

/** Avatars and inline icons are page furniture even though they are real `<img>` elements. */
function isDecorativeImage(el: Element): boolean {
  if (el.getAttribute('alt') === 'Profile image') return true;
  const cls = el.getAttribute('class');
  return cls !== null && cls.includes('icon');
}

/** The favicon of a citation chip: a picture of the cited site, never part of the prose. */
function isFaviconImage(el: Element): boolean {
  const src = el.getAttribute('src');
  if (src === null) return false;
  return FAVICON_PATTERNS.some((pattern) => pattern.test(src));
}

/**
 * The chip ChatGPT wraps a citation in: a small element holding a favicon and a short site label,
 * which the converter would otherwise leak into the middle of a sentence as
 * `![](…/s2/favicons?domain=…)GitHub`.
 *
 * Only the NEAREST such wrapper of the favicon is the chip: when a tighter one sits in between,
 * this element merely contains the chip and keeps its own text. Nothing bigger than a chip is ever
 * dropped — a descendant block or more than CHIP_TEXT_MAX_CHARS of text rules it out.
 */
function isCitationChip(el: Element): boolean {
  if (!el.matches(CHIP_SELECTOR)) return false;
  for (const image of el.querySelectorAll('img')) {
    if (!isFaviconImage(image)) continue;
    if (nearestChipHost(image) !== el) continue;
    if (el.querySelector(BLOCK_DESCENDANT_SELECTOR) !== null) return false;
    const text = el.textContent;
    return text === null || text.trim().length <= CHIP_TEXT_MAX_CHARS;
  }
  return false;
}

/** The innermost chip-shaped element around a favicon, or null when it has none. */
function nearestChipHost(favicon: Element): Element | null {
  const parent = favicon.parentElement;
  if (parent === null) return null;
  return parent.closest(CHIP_SELECTOR);
}

function includesNode(node: Node, ctx: Ctx): boolean {
  if (ctx.scope.kind === 'whole') return true;
  if (ctx.scope.kind === 'range') return ctx.scope.range.intersectsNode(node);
  return intersectsParts(node, ctx.scope.parts);
}

/**
 * True for a node the parts scope keeps: a chosen part, anything inside one, and every ancestor on
 * the way down to one — the walk starts at the body and has to descend through those.
 */
function intersectsParts(node: Node, parts: readonly Element[]): boolean {
  for (const part of parts) {
    if (part === node) return true;
    if (part.contains(node)) return true;
    if (node.contains(part)) return true;
  }
  return false;
}

/** A text node's contribution, cut at the range boundaries when the range starts or ends inside it. */
function textOf(textNode: Text, ctx: Ctx): string {
  if (ctx.scope.kind !== 'range') return textNode.data;
  const range = ctx.scope.range;
  const start = range.startContainer === textNode ? range.startOffset : 0;
  const end = range.endContainer === textNode ? range.endOffset : textNode.data.length;
  if (end <= start) return '';
  return textNode.data.slice(start, end);
}
