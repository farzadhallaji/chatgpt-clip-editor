/**
 * Markdown (with $…$ and \(…\) inline math, $$…$$ and \[…\] display math, and ```svg fences) ->
 * sanitized HTML for one block.
 *
 * Pipeline: markdown-it with three rules of our own — inline math, block math and raw SVG blocks —
 * KaTeX and SVG rendering inside the renderer rules, then one DOMPurify pass over the whole
 * fragment. Bad input never throws: unparsable TeX becomes `.cd-math-error`, an SVG the XML parser
 * rejects becomes `.cd-svg-error`. The one hard error is a missing DOM, because DOMPurify silently
 * returns its input unsanitized when it cannot run.
 *
 * SVG is shown as `<img src="data:image/svg+xml;base64,…">` so its scripts never run and its styles
 * never leak into the document; the source stays available in a collapsed `<details>`. Such a
 * picture never sees the page's text colour, so one drawn in `currentColor` comes as two copies,
 * one per theme, and static/document.css shows the one the theme asks for.
 *
 * Picture sizes: `{width=NN%}` right after an image, or in the info string of an SVG fence
 * (```` ```svg {width=NN%} ````), draws the picture at that share of the column's width — the
 * attribute syntax Pandoc reads too; a card takes `width=NN%` among its attributes. Everything a
 * block can size — an image, an SVG fence, a raw SVG block, a card — carries `data-cd-picture="N"`, its number in the block, and `withPictureWidth` rewrites
 * the Markdown of picture N; one numbering (`collectPictures`) serves both.
 *
 * Cards. A fenced div as Pandoc writes it — `::: {.box .border}` … `:::`, nested to any depth — is a
 * `<div>` around the blocks inside it. Four classes make it a part of a card, the layout ChatGPT draws
 * some replies in: `card` (a panel), `grid` (equal columns, `columns=N`), `box` and `row` (its
 * contents side by side); `border`, `surface` (the shaded fill), `center`, and `fill="#rrggbb"` with
 * `dark` (a painted box, drawn in light ink) dress one up. See `DivLayout`; static/document.css draws
 * the `cd-card*` classes, and ./latex.ts writes the same layout. Any other div draws nothing of its own.
 */

import DOMPurify from 'dompurify';
import type { Config as SanitizeConfig } from 'dompurify';
import katex from 'katex';
import { decodeSvgDataUrl, withInkColor, withoutBakedRootColor } from '../diagramSvg';
import { describeError } from '../errorText';
import MarkdownIt from 'markdown-it';
import type { MarkdownItOptions, StateBlock, StateInline, Token } from 'markdown-it';

/** Every markdown-it option, stated here rather than inherited from a preset. */
const MARKDOWN_OPTIONS: Required<MarkdownItOptions> = {
  // Raw HTML is kept because ChatGPT's tables arrive with <br> inside cells; DOMPurify is what
  // makes it safe, not the parser.
  html: true,
  xhtmlOut: false,
  breaks: false,
  langPrefix: 'language-',
  linkify: false,
  typographer: false,
  // Unused while typographer is false; markdown-it demands a value.
  quotes: '“”‘’',
  // Fences are rendered by our own rule below, which escapes the code itself.
  highlight: null,
  maxNesting: 100,
};

/**
 * `semantics` and `annotation` are on DOMPurify's MathML deny list, and dropping them hoists
 * KaTeX's `annotation[encoding="application/x-tex"]` text into the <math> element, so the TeX
 * source ends up in the accessibility tree instead of the math. Neither is an HTML integration
 * point (`annotation-xml` is, and stays forbidden), so keeping them opens no mXSS path.
 */
const SANITIZE_CONFIG: SanitizeConfig = {
  USE_PROFILES: { html: true, svg: true, svgFilters: true, mathMl: true },
  ADD_TAGS: ['semantics', 'annotation'],
  FORBID_TAGS: ['style'],
};

/**
 * `position` is removed from every inline style. The `style` attribute itself has to stay — KaTeX
 * lays its formulas out with inline `height`, `vertical-align` and `top` — but a positioned element
 * can leave its block and cover the whole page, and the markup in a block comes from a ChatGPT
 * message or an imported file. Without `position` the rest (`top`, `z-index`, viewport sizes) can
 * only make a large box inside the block, not an overlay over the editor or the exported document.
 */
const FORBIDDEN_STYLE_PROPERTY = 'position';

/** The picture types a block can show as a `data:` URL; `renderMarkdown` refuses every other one. */
export const SHOWABLE_IMAGE_TYPES: readonly string[] = [
  'image/apng',
  'image/avif',
  'image/bmp',
  'image/gif',
  'image/jpeg',
  'image/png',
  'image/svg+xml',
  'image/webp',
  'image/x-icon',
];

/** The data: URLs a picture in a block may use: one of SHOWABLE_IMAGE_TYPES. */
const IMAGE_DATA_URL = new RegExp(`^data:(?:${SHOWABLE_IMAGE_TYPES.map(literalPattern).join('|')})[;,]`);

/** A regular expression source that matches exactly `text`. */
function literalPattern(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
}

/**
 * Link targets markdown-it must refuse, matching its own default list. Our `validateLink` differs
 * from that default in one way: it accepts the image data: URLs above, because the content script
 * inlines whatever ChatGPT serves and markdown-it 15.0.3 allows only gif/png/jpeg/webp — anything
 * else would be printed as a wall of base64 text instead of being shown.
 */
const BAD_LINK_PROTOCOL = /^(?:vbscript|javascript|file|data):/;

/**
 * The night palette's text colour, `--cd-night-text` in static/document.css (test/theme.test.ts
 * holds the two equal). A picture drawn in `currentColor` is shown in the night theme as a copy
 * painted in it, so its labels read exactly like the prose around it.
 */
export const NIGHT_TEXT_INK = '#e3e5e9';

/**
 * The classes of the two copies of a picture drawn in `currentColor`: the stylesheet shows the
 * light-ink copy in the light theme and on paper, the night-ink copy in the night theme.
 */
const LIGHT_INK_CLASS = 'cd-light-ink';
const NIGHT_INK_CLASS = 'cd-night-ink';
/**
 * The class of a paragraph of a row that is a picture and nothing else (see `isPicturePart`): the
 * stylesheet lays its picture out as the row's part itself.
 */
const PICTURE_PART_CLASS = 'cd-card-picture';

const SVG_NAMESPACE = 'http://www.w3.org/2000/svg';
const XLINK_NAMESPACE = 'http://www.w3.org/1999/xlink';
const PARSERERROR_NAMESPACE = 'http://www.mozilla.org/newlayout/xml/parsererror.xml';

/** `{width=NN%}`: how wide a picture is drawn, as a whole percentage of its column, 1 to 100. */
const WIDTH_ATTRIBUTE = /\{width=(\d{1,3})%\}/;
const WIDTH_ATTRIBUTES = /\s*\{width=\d{1,3}%\}/g;
const MAX_WIDTH_PERCENT = 100;

/** The attribute that numbers a picture inside its block, for the editor's resize handle. */
export const PICTURE_NUMBER_ATTRIBUTE = 'data-cd-picture';

/** The token types of our own rules, for the other writers of the same parse (see ./latex.ts). */
export const TOKEN_MATH_INLINE = 'cd_math_inline';
export const TOKEN_MATH_DISPLAY = 'cd_math_display';
export const TOKEN_SVG = 'cd_svg';
export const TOKEN_DIV_OPEN = 'cd_div_open';
export const TOKEN_DIV_CLOSE = 'cd_div_close';

/** The parts of a card a fenced div can be, each named by a class of the same name. */
const DIV_KINDS = ['card', 'grid', 'box', 'row'] as const;
export type DivKind = (typeof DIV_KINDS)[number];

/**
 * What a fenced div draws, read off its attributes: the part of a card its first kind class names,
 * or nothing of its own (`kind: null`). `columns` is a grid's number of equal columns, null for the
 * single column a grid has without one. `fill` is a box's own paint, as `#rrggbb`; `dark` says that
 * paint is dark, so what is on it is drawn in light ink, and is never true without a `fill`. `sizable`
 * marks a card no other part of a card holds: only such a card takes a width, as a picture does
 * (inside a grid or a row its parent decides its width).
 */
export type DivLayout = {
  kind: DivKind | null;
  columns: number | null;
  border: boolean;
  surface: boolean;
  center: boolean;
  fill: string | null;
  dark: boolean;
  sizable: boolean;
  /** A sizable card's `width=NN%`: its share of the column, 1 to 100, or null for all of it. */
  widthPercent: number | null;
};

/** The class of each part of a card in the rendered HTML (see static/document.css). */
const DIV_KIND_CLASSES: Readonly<Record<DivKind, string>> = {
  card: 'cd-card',
  grid: 'cd-card-grid',
  box: 'cd-card-box',
  row: 'cd-card-row',
};

/** A grid draws at most this many columns; a larger `columns=` is not read. */
const MAX_GRID_COLUMNS = 12;

/**
 * A fenced div's opening line, as Pandoc reads one: three or more colons, then its attributes — in
 * braces, or one bare word that is its class — then, optionally, more colons.
 */
const DIV_OPENING = /^(:{3,})[ \t]*(\{.*\}|[A-Za-z_][\w-]*)(?:[ \t]+:+)?[ \t]*$/;
/** A fenced div's closing line: three or more colons and nothing else. It closes the innermost div. */
const DIV_CLOSING = /^:{3,}[ \t]*$/;
/** One attribute inside the braces: `.class`, `#id`, or `key=value` with the value bare or quoted. */
const DIV_ATTRIBUTE = /[ \t]*(?:\.([A-Za-z_][\w-]*)|#([A-Za-z_][\w:.-]*)|([A-Za-z_][\w.-]*)=(?:"([^"]*)"|'([^']*)'|([^\s"'}]+)))/y;
/** A code fence's opening line; a backtick fence's info string holds no backtick. */
const CODE_FENCE_OPENING = /^(`{3,}|~{3,})(.*)$/;
const CODE_FENCE_CLOSING = /^(`{3,}|~{3,})[ \t]*$/;
/** A list marker that may start a line: a bullet, or a number and its `.` or `)`, then space. */
const LIST_MARKER = /^(?:[-+*]|\d{1,9}[.)])(?=[ \t])/;
/** A thematic break, which markdown-it reads before a list: `- - -` is a rule, not three items. */
const THEMATIC_BREAK = /^([-*_])[ \t]*(?:\1[ \t]*){2,}$/;
/** markdown-it's tab stops, and the most columns of space after a list marker that it counts. */
const TAB_WIDTH = 4;
const MOST_SPACE_AFTER_MARKER = 4;
/** The paint a box may name: `#rgb` or `#rrggbb`. */
const HEX_COLOR = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;

const CHAR_DOLLAR = 0x24;
const CHAR_BACKSLASH = 0x5c;
const CHAR_BANG = 0x21;
const CHAR_OPEN_BRACKET = 0x5b;
const CHAR_OPEN_BRACE = 0x7b;

/**
 * The backslash-delimited math forms: `\(…\)` is inline, `\[…\]` is display. ChatGPT writes display
 * math as `\[…\]` and people type LaTeX that way by hand, so both have to render here. `\$` and every
 * other backslash pair are left to markdown-it's escape rule.
 *
 * This is why the capture step escapes a literal `]` of a message rather than its `[`: an escaped
 * bracket of ordinary prose must never arrive looking like a math delimiter.
 */
const BACKSLASH_MATH: readonly { open: string; close: string; display: boolean }[] = [
  { open: '\\(', close: '\\)', display: false },
  { open: '\\[', close: '\\]', display: true },
];

/** Display math as a block of its own: the opener starts the first line, the closer ends the last. */
const MATH_BLOCK_DELIMITERS: readonly { open: string; close: string }[] = [
  { open: '$$', close: '$$' },
  { open: '\\[', close: '\\]' },
];

/** A raw SVG block starts with the element itself or with an XML declaration. */
const SVG_BLOCK_START = /^<(?:svg(?=[\s/>])|\?xml(?=[\s?]))/;
const SVG_BLOCK_END = '</svg>';

/** base64 is built in chunks: String.fromCharCode(...bytes) overflows the stack on large images. */
const BASE64_CHUNK_BYTES = 0x1000;

/**
 * Where an image sits in the source its inline token was parsed from: `start` is its `!`, `end` is
 * just past it, `attributeEnd` past the `{width=NN%}` that follows it, if one does.
 */
type ImageSpan = { src: string; start: number; end: number; attributeEnd: number; widthPercent: number | null };

/** A picture of one block, in the order `collectPictures` numbers them. */
type PictureRef =
  /** `lines`: the source lines the image's inline content came from — for a table cell, its row. */
  | { kind: 'image'; token: Token; lines: [number, number] | null; span: ImageSpan | null }
  | { kind: 'fence'; token: Token }
  /** `inDivsOnly`: no container but fenced divs holds it, so a fence around it needs no markers. */
  | { kind: 'svgBlock'; token: Token; inDivsOnly: boolean }
  /** A card, sized as a picture is: its opening line holds its `width=NN%`. */
  | { kind: 'card'; token: Token };

/** The number and width the renderer rules give a picture's token. */
type PictureMark = { number: number; widthPercent: number | null };

/**
 * The image spans of one parse, by the token list the inline parser filled and the index the image
 * token got in it; and the marks of the pictures being rendered. Both are keyed by the parse's own
 * objects, so they go away with them.
 */
const imageSpans = new WeakMap<Token[], Map<number, ImageSpan>>();
const pictureMarks = new WeakMap<Token, PictureMark>();
/** The layout of every fenced div a parse opened, by its opening token. */
const divLayouts = new WeakMap<Token, DivLayout>();
/** The opening token of every paragraph that is a part of a row of its own. */
const rowParagraphs = new WeakSet<Token>();

const md = buildParser();
installStyleHook();

/** Sanitized HTML fragment for one block's Markdown. */
export function renderMarkdown(markdown: string): string {
  if (!DOMPurify.isSupported) {
    throw new Error(
      'renderMarkdown needs a DOM: DOMPurify cannot run here and would return the HTML unsanitized',
    );
  }
  const env = {};
  const tokens = md.parse(markdown, env);
  collectPictures(tokens).forEach((picture, number) => {
    pictureMarks.set(picture.token, { number, widthPercent: pictureWidth(picture) });
  });
  return DOMPurify.sanitize(md.renderer.render(tokens, md.options, env), SANITIZE_CONFIG);
}

/**
 * One block's tokens, as `renderMarkdown` parses them, and the width `{width=NN%}` gives each of its
 * pictures — an image, an SVG fence or a raw SVG block — or null for its natural size.
 */
export type ParsedMarkdown = { tokens: Token[]; pictureWidths: ReadonlyMap<Token, number | null> };

export function parseMarkdown(markdown: string): ParsedMarkdown {
  const tokens = md.parse(markdown, {});
  return { tokens, pictureWidths: new Map(collectPictures(tokens).map((picture) => [picture.token, pictureWidth(picture)])) };
}

/** Where a link definition (`[label]: target "title"`) points. */
export type LinkTarget = { href: string; title: string };

/**
 * The parts of one block as `renderMarkdown` finds them, the text inside each left unparsed (a long
 * picture address takes most of the time of a whole parse), and the block's link definitions, which
 * are no parts, by `linkLabelKey` of their label. `text` has its line endings as `\n`.
 */
export function parseParts(text: string): { tokens: Token[]; linkTargets: ReadonlyMap<string, LinkTarget> } {
  // markdown-it fills in `references` when the text defines any.
  const env: { references?: Record<string, LinkTarget> } = {};
  const tokens: Token[] = [];
  md.block.parse(text, md, env, tokens);
  return {
    // A whole parse takes these out as well, between its block and its inline step.
    tokens: tokens.filter((token) => token.type !== 'reference_definition'),
    linkTargets: new Map(env.references === undefined ? [] : Object.entries(env.references)),
  };
}

/** The layout of the fenced div `token` opens, as the parse that made the token read it. */
export function divLayoutOf(token: Token): DivLayout {
  const layout = divLayouts.get(token);
  if (layout === undefined) throw new Error(`a "${token.type}" token opens no fenced div this parser read`);
  return layout;
}

/** The form in which labels that name the same link definition are equal. */
export function linkLabelKey(label: string): string {
  return md.utils.normalizeReference(label);
}

/**
 * What an image is drawn from in the light theme and on paper, given its `src`: a ChatGPT diagram
 * without the colour ChatGPT baked into it, any other picture as it is.
 */
export function lightPictureSource(src: string): string {
  return svgPictureSources(src).light;
}

/**
 * The light-theme picture of the SVG drawing `source` (an SVG fence's or a raw SVG block's), as a
 * `data:` URL, or null when it is not an SVG document the XML parser accepts.
 */
export function svgDrawingSource(source: string): string | null {
  const svg = preparedSvg(source.trim());
  return 'problem' in svg ? null : dataUri(svg.prepared);
}

/**
 * `markdown` with picture `number` (as `data-cd-picture` numbers them) drawn at `widthPercent` of its
 * column, or at its natural size for null. A raw SVG block becomes an SVG fence, which is where its
 * width can be written. Line endings come back as `\n`. Throws, saying what to write by hand, for a
 * picture whose source this cannot find — an image broken over lines of a quote or a list item.
 */
export function withPictureWidth(input: { markdown: string; number: number; widthPercent: number | null }): string {
  const text = input.markdown.replace(/\r\n?/g, '\n');
  const picture = collectPictures(md.parse(text, {}))[input.number];
  if (picture === undefined) throw new Error(`this block has no picture number ${String(input.number)}`);
  if (input.widthPercent !== null && !(Number.isInteger(input.widthPercent) && input.widthPercent >= 1 && input.widthPercent <= MAX_WIDTH_PERCENT)) {
    throw new Error(`a picture's width is a whole percentage from 1 to ${String(MAX_WIDTH_PERCENT)}, not ${String(input.widthPercent)}`);
  }
  const attribute = input.widthPercent === null ? '' : `{width=${String(input.widthPercent)}%}`;
  const lines = text.split('\n');
  if (picture.kind === 'image') {
    const map = picture.lines;
    const span = picture.span;
    if (map === null || span === null) throw cannotResize('an image', '![alt](picture){width=50%}');
    const region = lines.slice(map[0], map[1]).join('\n');
    const written = span.src.slice(span.start, span.attributeEnd);
    const at = nthIndexOf(region, written, occurrencesOf(span.src.slice(0, span.start), written));
    if (at === -1) throw cannotResize('an image', '![alt](picture){width=50%}');
    const rewritten = region.slice(0, at) + span.src.slice(span.start, span.end) + attribute + region.slice(at + written.length);
    lines.splice(map[0], map[1] - map[0], ...rewritten.split('\n'));
    return lines.join('\n');
  }
  const token = picture.token;
  const map = token.map;
  if (picture.kind === 'card') {
    const opening = map === null ? undefined : lines[map[0]];
    const markupAt = opening === undefined ? -1 : opening.indexOf(token.markup);
    const match = opening === undefined || markupAt === -1 ? null : DIV_OPENING.exec(opening.slice(markupAt));
    if (map === null || opening === undefined || match === null || match[1] === undefined || match[2] === undefined) {
      throw cannotResize('a card', '::: {.card width=50%}');
    }
    const spec = match[2];
    const written: DivAttribute[] | null = spec.startsWith('{') ? divAttributes(spec.slice(1, -1)) : [{ kind: 'class', name: spec, text: `.${spec}` }];
    if (written === null) throw cannotResize('a card', '::: {.card width=50%}');
    const kept = written.filter((part) => !(part.kind === 'value' && part.key === 'width')).map((part) => part.text);
    const attributes = [...kept, attribute.replace(/[{}]/g, '')].filter((part) => part.length > 0).join(' ');
    lines[map[0]] = `${opening.slice(0, markupAt)}${match[1]} {${attributes}}`;
    return lines.join('\n');
  }
  if (picture.kind === 'fence') {
    const opening = map === null ? undefined : lines[map[0]];
    const markupAt = opening === undefined ? -1 : opening.indexOf(token.markup);
    if (map === null || opening === undefined || markupAt === -1) throw cannotResize('an SVG fence', '```svg {width=50%}');
    const language = token.info.replace(WIDTH_ATTRIBUTES, '').trim();
    const info = [language.length === 0 ? 'svg' : language, attribute].filter((part) => part.length > 0).join(' ');
    lines[map[0]] = opening.slice(0, markupAt + token.markup.length) + info;
    return lines.join('\n');
  }
  if (input.widthPercent === null) return text;
  // Inside a quote or a list the fence would need the container's markers on every line; a fenced
  // div's lines carry none.
  if (map === null || !picture.inDivsOnly) throw cannotResize('an SVG drawing', '```svg {width=50%}');
  const fence = '`'.repeat(Math.max(3, longestBacktickRun(token.content) + 1));
  lines.splice(map[0], map[1] - map[0], `${fence}svg ${attribute}`, ...lines.slice(map[0], map[1]), fence);
  return lines.join('\n');
}

/** Every picture a block can size, in document order: the numbering of `data-cd-picture`. */
function collectPictures(tokens: readonly Token[]): PictureRef[] {
  const pictures: PictureRef[] = [];
  // markdown-it gives a table cell's inline token no lines of its own; its row's `tr_open` has them.
  let lastLines: [number, number] | null = null;
  // The types of the containers open around the token at hand.
  const open: string[] = [];
  for (const token of tokens) {
    if (token.map !== null) lastLines = token.map;
    if (token.nesting === -1) open.pop();
    if (token.type === TOKEN_SVG) pictures.push({ kind: 'svgBlock', token, inDivsOnly: open.every((type) => type === TOKEN_DIV_OPEN) });
    else if (token.type === TOKEN_DIV_OPEN && divLayoutOf(token).sizable) pictures.push({ kind: 'card', token });
    else if (token.type === 'fence' && fenceIsSvg(token)) pictures.push({ kind: 'fence', token });
    else if (token.type === 'inline' && token.children !== null) {
      const spans = imageSpans.get(token.children);
      const lines = lastLines;
      token.children.forEach((child, index) => {
        if (child.type !== 'image') return;
        const span = spans === undefined ? undefined : spans.get(index);
        pictures.push({ kind: 'image', token: child, lines, span: span === undefined ? null : span });
      });
    }
    if (token.nesting === 1) open.push(token.type);
  }
  return pictures;
}

function pictureWidth(picture: PictureRef): number | null {
  if (picture.kind === 'image') return picture.span === null ? null : picture.span.widthPercent;
  if (picture.kind === 'svgBlock') return null;
  if (picture.kind === 'card') return divLayoutOf(picture.token).widthPercent;
  const match = WIDTH_ATTRIBUTE.exec(picture.token.info);
  return match === null ? null : widthPercentOf(match[1]);
}

/** The percentage a `{width=NN%}` states, or null when it is not one from 1 to 100. */
function widthPercentOf(digits: string | undefined): number | null {
  const percent = Number(digits);
  return Number.isInteger(percent) && percent >= 1 && percent <= MAX_WIDTH_PERCENT ? percent : null;
}

function cannotResize(what: string, example: string): Error {
  return new Error(`The size of ${what} here can only be changed in its source: write it like ${example}`);
}

function occurrencesOf(text: string, part: string): number {
  let count = 0;
  for (let at = text.indexOf(part); at !== -1; at = text.indexOf(part, at + part.length)) count += 1;
  return count;
}

/** Where the occurrence after `skip` earlier ones of `part` starts in `text`, or -1. */
function nthIndexOf(text: string, part: string, skip: number): number {
  let at = text.indexOf(part);
  for (let seen = 0; seen < skip && at !== -1; seen++) at = text.indexOf(part, at + part.length);
  return at;
}

function longestBacktickRun(text: string): number {
  const runs = text.match(/`+/g);
  if (runs === null) return 0;
  return Math.max(...runs.map((run) => run.length));
}

/** Escapes text for HTML element content and for double-quoted attribute values. */
export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Strips `position` from the inline style of every element the sanitizer keeps. DOMPurify's own
 * `FORBID_ATTR` would have to drop the whole attribute, which KaTeX needs (see
 * FORBIDDEN_STYLE_PROPERTY), so the declaration is removed through the element's own style object —
 * the browser's CSS parser, not a regular expression over the attribute text.
 */
function installStyleHook(): void {
  DOMPurify.addHook('afterSanitizeAttributes', (node) => {
    if (!node.hasAttribute('style')) return;
    const styled = node as { style?: CSSStyleDeclaration };
    const declarations = styled.style;
    if (declarations === undefined) {
      // An element kind with no style object cannot be filtered this way, so it keeps no style.
      node.removeAttribute('style');
      return;
    }
    declarations.removeProperty(FORBIDDEN_STYLE_PROPERTY);
    if (node.getAttribute('style') === '') node.removeAttribute('style');
  });
}

function buildParser(): InstanceType<typeof MarkdownIt> {
  const parser = new MarkdownIt(MARKDOWN_OPTIONS);
  parser.validateLink = validateLink;

  // Before 'escape', or markdown-it would eat the backslash of '\(' and '\[' first. Everything
  // after '\' that is not a math opener is left to 'escape', so '\$' still becomes a literal '$'
  // and a '\]' with no '\[' before it still becomes a literal ']'.
  parser.inline.ruler.before('escape', 'cd_math', mathInline);
  // Before 'image': the first notes where the image about to be parsed sits in the source, the
  // second takes the `{width=NN%}` that follows an image (markdown-it's text rule stops at `{`).
  parser.inline.ruler.before('image', 'cd_image_span', imageSpan);
  parser.inline.ruler.before('image', 'cd_image_width', imageWidthAttribute);
  // Before 'html_block', which would otherwise swallow '<svg' / '<?xml' and stop at a blank line.
  parser.block.ruler.before('html_block', TOKEN_SVG, svgBlock, {
    alt: ['paragraph', 'reference', 'blockquote', 'list'],
  });
  // First of all block rules: a formula broken at its `=` leaves a line of only `=` (or `-`) in the
  // block, which 'lheading' would take as a heading's underline, swallowing the opening delimiter and
  // pairing every later one with the wrong partner. Of markdown-it's own block rules, only 'table'
  // and 'lheading' could claim a line that starts with `$$` or `\[`.
  parser.block.ruler.before('table', 'cd_math_block', mathBlock, {
    alt: ['paragraph', 'reference', 'blockquote', 'list'],
  });
  // No rule of markdown-it's own claims a line of colons; in the alt chains, a div's opening line
  // ends the paragraph, quote or list above it, as a code fence's does.
  parser.block.ruler.before('fence', 'cd_div', fencedDiv, {
    alt: ['paragraph', 'reference', 'blockquote', 'list'],
  });

  parser.renderer.rules[TOKEN_MATH_INLINE] = (tokens, idx) =>
    renderMath(tokenAt(tokens, idx).content, false);
  parser.renderer.rules[TOKEN_MATH_DISPLAY] = (tokens, idx) => {
    const token = tokenAt(tokens, idx);
    const html = renderMath(token.content, true);
    return token.block ? `${html}\n` : html;
  };
  parser.renderer.rules[TOKEN_SVG] = (tokens, idx) => {
    const token = tokenAt(tokens, idx);
    return `${renderSvg(token.content, markOf(token))}\n`;
  };
  parser.renderer.rules[TOKEN_DIV_OPEN] = (tokens, idx) => {
    const token = tokenAt(tokens, idx);
    const mark = pictureMarks.get(token);
    return divOpeningHtml(divLayoutOf(token), mark === undefined ? null : mark);
  };
  parser.renderer.rules[TOKEN_DIV_CLOSE] = () => '</div>\n';
  parser.renderer.rules['paragraph_open'] = (tokens, idx, options, _env, renderer) => {
    const token = tokenAt(tokens, idx);
    if (rowParagraphs.has(token) && isPicturePart(tokens.slice(idx, idx + 3))) token.attrSet('class', PICTURE_PART_CLASS);
    return renderer.renderToken(tokens, idx, options);
  };
  const imageRule = parser.renderer.rules['image'];
  if (imageRule === undefined) throw new Error('markdown-it has no image renderer rule to extend');
  parser.renderer.rules['image'] = (tokens, idx, options, env, renderer) => {
    const token = tokenAt(tokens, idx);
    const mark = pictureMarks.get(token);
    if (mark !== undefined) {
      token.attrSet(PICTURE_NUMBER_ATTRIBUTE, String(mark.number));
      if (mark.widthPercent !== null) token.attrSet('style', widthStyle(mark.widthPercent));
    }
    const src = token.attrGet('src');
    if (typeof src !== 'string') return imageRule(tokens, idx, options, env, renderer);
    const pictures = svgPictureSources(src);
    token.attrSet('src', pictures.light);
    if (pictures.night === null) return imageRule(tokens, idx, options, env, renderer);
    token.attrSet('class', LIGHT_INK_CLASS);
    const light = imageRule(tokens, idx, options, env, renderer);
    token.attrSet('src', pictures.night);
    token.attrSet('class', NIGHT_INK_CLASS);
    return light + imageRule(tokens, idx, options, env, renderer);
  };
  parser.renderer.rules['fence'] = (tokens, idx, options) => {
    const token = tokenAt(tokens, idx);
    const language = fenceLanguage(token);
    if (fenceIsSvg(token)) return `${renderSvg(token.content, markOf(token))}\n`;
    const attribute =
      language.length === 0 ? '' : ` class="${escapeHtml(options.langPrefix + language)}"`;
    return `<pre><code${attribute}>${escapeHtml(token.content)}</code></pre>\n`;
  };

  return parser;
}

/** A fence's language: the first word of its info string. */
function fenceLanguage(token: Token): string {
  return firstWord(md.utils.unescapeAll(token.info).trim());
}

/**
 * What may stand around a picture in a paragraph that is only pictures: a link, emphasis, the line
 * breaks and spaces between them.
 */
const PICTURE_WRAPPERS: ReadonlySet<string> = new Set([
  'softbreak',
  'link_open',
  'link_close',
  'em_open',
  'em_close',
  'strong_open',
  'strong_close',
  's_open',
  's_close',
]);

/**
 * Whether `tokens`, one part of a row, are a picture and nothing else: a paragraph holding only
 * pictures, linked or emphasised or not, or an SVG drawing. Such a part is laid out as its picture,
 * whose width is a share of the row rather than of the part.
 */
export function isPicturePart(tokens: readonly Token[]): boolean {
  const [first, inline, last] = tokens;
  if (first === undefined) return false;
  if (tokens.length === 1) return first.type === TOKEN_SVG || (first.type === 'fence' && fenceIsSvg(first));
  if (tokens.length !== 3 || first.type !== 'paragraph_open' || inline?.type !== 'inline' || last?.type !== 'paragraph_close') return false;
  const children = inline.children === null ? [] : inline.children;
  return (
    children.some((child) => child.type === 'image') &&
    children.every((child) => child.type === 'image' || PICTURE_WRAPPERS.has(child.type) || (child.type === 'text' && child.content.trim() === ''))
  );
}

/** A fence is drawn as SVG when it says so or when what it holds is an SVG document. */
export function fenceIsSvg(token: Token): boolean {
  return fenceLanguage(token) === 'svg' || locateSvgRoot(token.content.trim()) !== null;
}

function markOf(token: Token): PictureMark {
  const mark = pictureMarks.get(token);
  if (mark === undefined) throw new Error('an SVG picture reached the renderer without its number');
  return mark;
}

function widthStyle(percent: number): string {
  return `width:${String(percent)}%`;
}

/**
 * Notes where an image starts and ends before markdown-it's own image rule parses it, under the index
 * its token is about to get. It asks the parser itself for the end — `skipToken` runs the image rule
 * without producing tokens — and then steps aside, so the image is parsed exactly as before.
 */
function imageSpan(state: StateInline, silent: boolean): boolean {
  if (silent) return false;
  if (state.src.charCodeAt(state.pos) !== CHAR_BANG || state.src.charCodeAt(state.pos + 1) !== CHAR_OPEN_BRACKET) {
    return false;
  }
  const start = state.pos;
  state.md.inline.skipToken(state);
  const end = state.pos;
  state.pos = start;
  // Without an image here skipToken moves on by one character; the shortest image, `![](x)`, is six.
  if (end - start <= 1) return false;
  let spans = imageSpans.get(state.tokens);
  if (spans === undefined) {
    spans = new Map();
    imageSpans.set(state.tokens, spans);
  }
  // Pending text becomes a token of its own just before the image token is pushed.
  const index = state.tokens.length + (state.pending.length > 0 ? 1 : 0);
  spans.set(index, { src: state.src, start, end, attributeEnd: end, widthPercent: null });
  return false;
}

/** Takes a `{width=NN%}` written straight after an image as that image's width. */
function imageWidthAttribute(state: StateInline, silent: boolean): boolean {
  if (silent || state.src.charCodeAt(state.pos) !== CHAR_OPEN_BRACE) return false;
  const index = state.tokens.length - 1;
  const image = state.tokens[index];
  const spans = imageSpans.get(state.tokens);
  const span = spans === undefined ? undefined : spans.get(index);
  if (image === undefined || image.type !== 'image' || span === undefined || span.end !== state.pos) return false;
  const match = WIDTH_ATTRIBUTE.exec(state.src.slice(state.pos, state.posMax));
  const percent = match === null || match.index !== 0 ? null : widthPercentOf(match[1]);
  if (match === null || percent === null) return false;
  span.widthPercent = percent;
  span.attributeEnd = state.pos + match[0].length;
  state.pos = span.attributeEnd;
  return true;
}

/** Every link and image target markdown-it renders passes through here first. */
function validateLink(url: string): boolean {
  const target = url.trim().toLowerCase();
  if (IMAGE_DATA_URL.test(target)) return true;
  return !BAD_LINK_PROTOCOL.test(target);
}

// --- math ------------------------------------------------------------------------------------

function mathInline(state: StateInline, silent: boolean): boolean {
  const code = state.src.charCodeAt(state.pos);
  if (code === CHAR_DOLLAR) return dollarMath(state, silent);
  if (code === CHAR_BACKSLASH) return backslashMath(state, silent);
  return false;
}

/** `$$…$$` (display, may span lines) and `$…$` (inline, one line). */
function dollarMath(state: StateInline, silent: boolean): boolean {
  const { src, pos, posMax } = state;
  if (src.startsWith('$$', pos)) {
    const close = findClose(src, pos + 2, '$$', posMax);
    if (close === -1) return false;
    return pushMathToken(state, silent, src.slice(pos + 2, close), true, close + 2);
  }
  const from = pos + 1;
  if (from >= posMax) return false;
  if (isWhitespace(src.charAt(from))) return false;
  const close = findInlineDollarClose(src, from, posMax);
  if (close === -1) return false;
  return pushMathToken(state, silent, src.slice(from, close), false, close + 1);
}

function backslashMath(state: StateInline, silent: boolean): boolean {
  const { src, pos, posMax } = state;
  for (const pair of BACKSLASH_MATH) {
    if (!src.startsWith(pair.open, pos)) continue;
    const from = pos + pair.open.length;
    const close = findClose(src, from, pair.close, posMax);
    if (close === -1) continue;
    return pushMathToken(
      state,
      silent,
      src.slice(from, close),
      pair.display,
      close + pair.close.length,
    );
  }
  return false;
}

function pushMathToken(
  state: StateInline,
  silent: boolean,
  tex: string,
  displayMode: boolean,
  nextPos: number,
): boolean {
  const content = tex.trim();
  if (content.length === 0) return false;
  if (!silent) {
    const token = state.push(displayMode ? TOKEN_MATH_DISPLAY : TOKEN_MATH_INLINE, '', 0);
    token.content = content;
  }
  state.pos = nextPos;
  return true;
}

/**
 * The closing `$` of inline math: not preceded by whitespace, not followed by a digit (so
 * "$5 and $10" stays text) and on the same line. A `\$` pair is a literal dollar inside the TeX.
 */
function findInlineDollarClose(src: string, from: number, max: number): number {
  for (let i = from; i < max; i++) {
    const ch = src.charAt(i);
    if (ch === '\\') {
      i++;
      continue;
    }
    if (ch === '\n') return -1;
    if (ch !== '$') continue;
    if (isWhitespace(src.charAt(i - 1))) continue;
    if (isDigit(src.charAt(i + 1))) continue;
    return i;
  }
  return -1;
}

/**
 * First `close` at or after `from`, skipping backslash-escaped characters. A newline is ordinary
 * text here: `$$…$$` and `\\[…\\]` may both span lines. (Inline `$…$` may not, and has its own scan.)
 */
function findClose(src: string, from: number, close: string, max: number): number {
  for (let i = from; i + close.length <= max; i++) {
    if (src.startsWith(close, i)) return i;
    if (src.charAt(i) === '\\') i++;
  }
  return -1;
}

/**
 * `$$…$$` or `\[…\]` starting a line, with the closing delimiter at the end of its own line. When the
 * line does not fit that shape the rule declines it, and the inline math rule still renders the
 * formula inside a paragraph.
 */
function mathBlock(state: StateBlock, startLine: number, endLine: number, silent: boolean): boolean {
  if (indentOf(state, startLine) - state.blkIndent >= 4) return false;
  const firstLine = lineText(state, startLine);
  const pair = MATH_BLOCK_DELIMITERS.find((candidate) => firstLine.startsWith(candidate.open));
  if (pair === undefined) return false;

  const firstRest = firstLine.slice(pair.open.length);
  const closeInFirst = firstRest.indexOf(pair.close);
  if (closeInFirst !== -1) {
    if (hasTrailingText(firstRest, closeInFirst + pair.close.length)) return false;
    return pushMathBlock(state, silent, firstRest.slice(0, closeInFirst), startLine, startLine + 1);
  }

  for (let line = startLine + 1; line < endLine; line++) {
    const text = lineText(state, line);
    const close = text.indexOf(pair.close);
    if (close === -1) continue;
    if (hasTrailingText(text, close + pair.close.length)) return false;
    const middle = state.getLines(startLine + 1, line, state.blkIndent, false);
    const tex = [firstRest, middle, text.slice(0, close)].join('\n');
    return pushMathBlock(state, silent, tex, startLine, line + 1);
  }
  return false;
}

function pushMathBlock(
  state: StateBlock,
  silent: boolean,
  tex: string,
  startLine: number,
  nextLine: number,
): boolean {
  const content = tex.trim();
  if (content.length === 0) return false;
  if (silent) return true;
  state.line = nextLine;
  const token = state.push(TOKEN_MATH_DISPLAY, '', 0);
  token.content = content;
  token.map = [startLine, nextLine];
  return true;
}

function renderMath(tex: string, displayMode: boolean): string {
  try {
    return katex.renderToString(tex, {
      displayMode,
      output: 'htmlAndMathml',
      throwOnError: true,
      strict: 'ignore',
      trust: false,
    });
  } catch (error) {
    const span = `<span class="cd-math-error" title="${escapeHtml(describeError(error))}">${escapeHtml(tex)}</span>`;
    return displayMode ? `<div>${span}</div>` : span;
  }
}

// --- svg -------------------------------------------------------------------------------------

/** A raw `<svg …>` / `<?xml …?>` block, ending on the line that holds `</svg>`; blank lines are kept. */
function svgBlock(state: StateBlock, startLine: number, endLine: number, silent: boolean): boolean {
  if (indentOf(state, startLine) - state.blkIndent >= 4) return false;
  if (!SVG_BLOCK_START.test(lineText(state, startLine))) return false;
  for (let line = startLine; line < endLine; line++) {
    if (!lineText(state, line).includes(SVG_BLOCK_END)) continue;
    if (silent) return true;
    state.line = line + 1;
    const token = state.push(TOKEN_SVG, '', 0);
    token.content = state.getLines(startLine, line + 1, state.blkIndent, false);
    token.map = [startLine, line + 1];
    return true;
  }
  return false;
}

function renderSvg(source: string, mark: PictureMark): string {
  const text = source.trim();
  const svg = preparedSvg(text);
  if ('problem' in svg) return svgErrorHtml(svg.problem, text);
  const prepared = svg.prepared;
  const night = withInkColor(prepared, NIGHT_TEXT_INK);
  const sized = ` ${PICTURE_NUMBER_ATTRIBUTE}="${String(mark.number)}"${mark.widthPercent === null ? '' : ` style="${widthStyle(mark.widthPercent)}"`}`;
  const pictures =
    night === null
      ? [`<img alt="SVG image"${sized} src="${dataUri(prepared)}">`]
      : [
          `<img class="${LIGHT_INK_CLASS}" alt="SVG image"${sized} src="${dataUri(prepared)}">`,
          `<img class="${NIGHT_INK_CLASS}" alt="SVG image"${sized} src="${dataUri(night)}">`,
        ];
  return [
    '<figure class="cd-svg">',
    ...pictures,
    '<details class="cd-svg-source"><summary>SVG source</summary>',
    `<pre><code class="language-svg">${escapeHtml(text)}</code></pre>`,
    '</details>',
    '</figure>',
  ].join('');
}

/** `text` with the namespaces an `<img>` needs, or what keeps it from being an SVG document. */
function preparedSvg(text: string): { prepared: string } | { problem: string } {
  const rootStart = locateSvgRoot(text);
  if (rootStart === null) return { problem: 'it has no <svg> root element' };
  const prepared = withNamespaces(text, rootStart);
  const problem = parseProblem(prepared);
  return problem === null ? { prepared } : { problem };
}

function svgErrorHtml(problem: string, source: string): string {
  return [
    `<div class="cd-svg-error">Invalid SVG: ${escapeHtml(problem)}</div>`,
    `<pre><code class="language-svg">${escapeHtml(source)}</code></pre>`,
  ].join('');
}

/**
 * Index of the root `<svg` tag of an SVG document — an optional XML declaration, comments and a
 * doctype may come first — or null when `text` is not one.
 */
function locateSvgRoot(text: string): number | null {
  let pos = skipWhitespaceFrom(text, 0);
  while (pos < text.length) {
    if (text.startsWith('<svg', pos) && isTagNameEnd(text.charAt(pos + 4))) return pos;
    let next: number;
    if (text.startsWith('<?', pos)) next = skipPast(text, pos, '?>');
    else if (text.startsWith('<!--', pos)) next = skipPast(text, pos, '-->');
    else if (text.startsWith('<!', pos)) next = skipDoctype(text, pos);
    else return null;
    if (next === -1) return null;
    pos = skipWhitespaceFrom(text, next);
  }
  return null;
}

/**
 * An `<img>` renders nothing without the SVG namespace on the root, and the XML parser rejects an
 * undeclared `xlink:` prefix, so both declarations are added to the source before it is parsed.
 */
function withNamespaces(text: string, rootStart: number): string {
  const tagEnd = findStartTagEnd(text, rootStart);
  if (tagEnd === -1) return text;
  const attributes = text.slice(rootStart + '<svg'.length, tagEnd);
  const additions: string[] = [];
  if (!/(?:^|\s)xmlns\s*=/.test(attributes)) additions.push(` xmlns="${SVG_NAMESPACE}"`);
  if (text.includes('xlink:') && !/(?:^|\s)xmlns:xlink\s*=/.test(attributes)) {
    additions.push(` xmlns:xlink="${XLINK_NAMESPACE}"`);
  }
  if (additions.length === 0) return text;
  const insertAt = rootStart + '<svg'.length;
  return text.slice(0, insertAt) + additions.join('') + text.slice(insertAt);
}

/** What makes `text` unusable as an SVG document, or null when it parses as one. */
function parseProblem(text: string): string | null {
  const doc = new DOMParser().parseFromString(text, 'image/svg+xml');
  const failure = doc.getElementsByTagNameNS(PARSERERROR_NAMESPACE, 'parsererror').item(0);
  if (failure !== null) {
    const detail = failure.textContent;
    return detail === null ? 'the XML parser rejected it' : collapseWhitespace(detail);
  }
  const root = doc.documentElement;
  if (root.localName !== 'svg' || root.namespaceURI !== SVG_NAMESPACE) {
    return `its root element is <${root.nodeName}>, not an SVG <svg> element`;
  }
  return null;
}

/**
 * What a picture's `src` is shown as: `light`, the picture for the light theme and paper, and
 * `night`, a copy for the night theme, or null when the one picture serves both.
 *
 * A ChatGPT diagram loses the theme colour ChatGPT baked into it — clips taken before the capture
 * step removed that colour hold the diagram as a `data:` picture whose labels are near-white — and
 * an SVG `data:` picture drawn in `currentColor` gets a night copy painted in the night text colour.
 * Any other picture is shown as it is, in both themes.
 */
function svgPictureSources(src: string): { light: string; night: string | null } {
  const svg = decodeSvgDataUrl(src);
  if (svg === null) return { light: src, night: null };
  const readable = withoutBakedRootColor(svg);
  const night = withInkColor(readable, NIGHT_TEXT_INK);
  return {
    light: readable === svg ? src : dataUri(readable),
    night: night === null ? null : dataUri(night),
  };
}

function dataUri(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (let at = 0; at < bytes.length; at += BASE64_CHUNK_BYTES) {
    binary += String.fromCharCode(...bytes.subarray(at, at + BASE64_CHUNK_BYTES));
  }
  return `data:image/svg+xml;base64,${btoa(binary)}`;
}

/** Index of the `>` that ends the start tag at `from`, ignoring `>` inside attribute values. */
function findStartTagEnd(text: string, from: number): number {
  let quote = '';
  for (let i = from; i < text.length; i++) {
    const ch = text.charAt(i);
    if (quote !== '') {
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '>') return i;
  }
  return -1;
}

function skipPast(text: string, from: number, terminator: string): number {
  const at = text.indexOf(terminator, from);
  return at === -1 ? -1 : at + terminator.length;
}

/** Past a doctype, whose internal subset may itself contain `>`. */
function skipDoctype(text: string, from: number): number {
  const close = text.indexOf('>', from);
  const subsetStart = text.indexOf('[', from);
  if (subsetStart === -1 || (close !== -1 && close < subsetStart)) {
    return close === -1 ? -1 : close + 1;
  }
  const subsetEnd = text.indexOf(']', subsetStart);
  return subsetEnd === -1 ? -1 : skipPast(text, subsetEnd, '>');
}

// --- fenced divs -----------------------------------------------------------------------------

/** What a div's opening line says: its colons, and its classes and `key=value` pairs. */
type DivOpening = { markup: string; classes: string[]; values: Map<string, string> };

/**
 * A fenced div: its opening line, the blocks inside it, parsed as any others, and the line that
 * closes it. One whose closing line is missing is no div; its lines stay text.
 */
function fencedDiv(state: StateBlock, startLine: number, endLine: number, silent: boolean): boolean {
  const frame = divFrame(state, startLine);
  if (indentOf(state, startLine) - frame >= 4) return false;
  const opening = divOpening(lineText(state, startLine));
  if (opening === null) return false;
  const closingLine = divClosingLine({ state, startLine, endLine, frame });
  if (closingLine === null) return false;
  if (silent) return true;

  const open = state.push(TOKEN_DIV_OPEN, 'div', 1);
  open.markup = opening.markup;
  open.map = [startLine, closingLine + 1];
  const layout = layoutOf(opening);
  divLayouts.set(open, layout);
  const firstInside = state.tokens.length;
  // markdown-it's own rules stop at `lineMax`, the paragraph rule among them.
  const outerLineMax = state.lineMax;
  state.lineMax = closingLine;
  state.md.block.tokenize(state, startLine + 1, closingLine);
  state.lineMax = outerLineMax;
  if (layout.kind !== null) {
    // A card held by a part of a card is sized by that part, not by a width of its own.
    for (const token of state.tokens.slice(firstInside)) {
      const held = token.type === TOKEN_DIV_OPEN ? divLayouts.get(token) : undefined;
      if (held !== undefined && held.sizable) divLayouts.set(token, { ...held, sizable: false, widthPercent: null });
      if (layout.kind === 'row' && token.type === 'paragraph_open' && token.level === open.level + 1) rowParagraphs.add(token);
    }
  }
  const close = state.push(TOKEN_DIV_CLOSE, 'div', -1);
  close.markup = lineText(state, closingLine).trim();
  close.map = [closingLine, closingLine + 1];
  state.line = closingLine + 1;
  return true;
}

/** The opening of a fenced div `text` is, or null when it is none. */
function divOpening(text: string): DivOpening | null {
  const match = DIV_OPENING.exec(text);
  if (match === null || match[1] === undefined || match[2] === undefined) return null;
  const spec = match[2];
  if (!spec.startsWith('{')) return { markup: match[1], classes: [spec], values: new Map() };
  const attributes = divAttributes(spec.slice(1, -1));
  if (attributes === null) return null;
  const opening: DivOpening = { markup: match[1], classes: [], values: new Map() };
  for (const attribute of attributes) {
    if (attribute.kind === 'class') opening.classes.push(attribute.name);
    if (attribute.kind === 'value') opening.values.set(attribute.key, attribute.value);
  }
  return opening;
}

/** One attribute of a div as written (`text`), and what it says: a class, an id, or a value. */
type DivAttribute = { text: string } & ({ kind: 'class'; name: string } | { kind: 'id' } | { kind: 'value'; key: string; value: string });

/** The attributes between a div's braces, in order, or null when `body` is not a list of them. */
function divAttributes(body: string): DivAttribute[] | null {
  const attributes: DivAttribute[] = [];
  let at = 0;
  while (body.slice(at).trim().length > 0) {
    DIV_ATTRIBUTE.lastIndex = at;
    const attribute = DIV_ATTRIBUTE.exec(body);
    if (attribute === null) return null;
    at = DIV_ATTRIBUTE.lastIndex;
    const [written, className, , key, doubleQuoted, singleQuoted, bare] = attribute;
    const text = written.trim();
    if (className !== undefined) {
      attributes.push({ kind: 'class', name: className, text });
      continue;
    }
    if (key === undefined) {
      attributes.push({ kind: 'id', text });
      continue;
    }
    const value = [doubleQuoted, singleQuoted, bare].find((candidate) => candidate !== undefined);
    if (value === undefined) throw new Error(`the attribute "${key}" of a div was read without its value`);
    attributes.push({ kind: 'value', key, value, text });
  }
  return attributes;
}

/**
 * The closing lines the searches of one parse found, by the container they searched in: its nesting
 * level, the column its lines are read from, its parent and its end line. A search reads only the lines after the one it starts on,
 * and markdown-it rewrites a line (dropping a quote's markers or a list item's marker) only once it
 * has got to that line, putting it back when done with it; so in one container the lines after any
 * line read the same at every search, and one search answers for every div it saw open outside any
 * list item. A block of many divs that never close is so read once rather than once for each.
 */
const divSearches = new WeakMap<StateBlock, Map<string, Map<number, number | null>>>();

/**
 * The column a div opening on `line` is read from: the block indent, or for a line indented less (a
 * lazy line after a list item's text, which ends the item when it opens a block) the block indent of
 * what holds the list, as markdown-it reads a list opening there; the line's own indent when that is
 * less again.
 */
function divFrame(state: StateBlock, line: number): number {
  const indent = indentOf(state, line);
  if (indent >= state.blkIndent) return state.blkIndent;
  return state.listIndent >= 0 && state.listIndent <= indent ? state.listIndent : indent;
}

/**
 * A search for the end of the div opening on `startLine`, before `endLine`, the lines read from
 * column `frame` (see `divFrame`).
 */
type DivSearch = { state: StateBlock; startLine: number; endLine: number; frame: number };

/**
 * The line that closes the div opening on `startLine`: the first line of colons that no div opened
 * after it closes first. Null when no line closes it.
 */
function divClosingLine(search: DivSearch): number | null {
  const { state, startLine } = search;
  const container = `${String(state.level)} ${String(search.frame)} ${state.parentType} ${String(search.endLine)}`;
  const parse = divSearches.get(state);
  const searches = parse === undefined ? new Map<string, Map<number, number | null>>() : parse;
  if (parse === undefined) divSearches.set(state, searches);
  const remembered = searches.get(container);
  const known = remembered === undefined ? undefined : remembered.get(startLine);
  if (known !== undefined) return known;
  const closings = divClosings(search);
  if (remembered === undefined) searches.set(container, closings);
  else for (const [line, closing] of closings) remembered.set(line, closing);
  const closing = closings.get(startLine);
  if (closing === undefined) throw new Error(`the search for the end of the div on line ${String(startLine)} lost it`);
  return closing;
}

/**
 * What a search has open at a line, innermost last: divs, and the list items it saw start. `base` is
 * the column the part's lines start at, from the search's frame: a list item's content column, and
 * for a div that of the container it opened in. `fresh` marks a div that opened outside any list item, so
 * that its own search would start just as this one stood.
 */
type OpenPart = { kind: 'div'; line: number; base: number; fresh: boolean } | { kind: 'item'; base: number };

/**
 * The closing line of the div opening on `startLine`, and of every div that opened outside a list
 * item before it closed, null for one that never does. A line of colons inside a code fence is code.
 * A list item holds the lines indented to its content, which is where a div or a code fence opened in
 * it closes; a line indented less ends the item and anything still open in it, and a closing line in
 * an item that opened no div is the item's text. The search ends where the container the div is in
 * ends.
 */
function divClosings(search: DivSearch): Map<number, number | null> {
  const { state, startLine, endLine, frame } = search;
  const closings = new Map<number, number | null>();
  const settle = (part: OpenPart, closing: number | null): void => {
    if (part.kind === 'div' && part.fresh) closings.set(part.line, closing);
  };
  const open: OpenPart[] = [{ kind: 'div', line: startLine, base: 0, fresh: true }];
  let codeFence: { marker: string; length: number; depth: number } | null = null;
  for (let line = startLine + 1; line < endLine && open.length > 0; line++) {
    if (state.isEmpty(line)) continue;
    const indent = indentOf(state, line) - frame;
    if (indent < 0) break;
    // The first part opened at base 0, so this ends list items only, and what opened in them.
    for (let part = open[open.length - 1]; part !== undefined && part.base > indent; part = open[open.length - 1]) {
      open.pop();
      settle(part, null);
    }
    if (codeFence !== null && codeFence.depth > open.length) codeFence = null;
    const container = open[open.length - 1];
    if (container === undefined) throw new Error('the search for the end of a div lost the div itself');
    if (indent - container.base >= 4) continue;
    const text = lineText(state, line);
    if (codeFence !== null) {
      const closing = CODE_FENCE_CLOSING.exec(text);
      if (closing !== null && closing[1] !== undefined && closing[1].charAt(0) === codeFence.marker && closing[1].length >= codeFence.length) {
        codeFence = null;
      }
      continue;
    }
    const items = listItemsOf({ text, column: indentOf(state, line), tabShift: tabShiftOf(state, line) });
    for (const column of items.columns) open.push({ kind: 'item', base: column - frame });
    const rest = items.rest;
    const fence = CODE_FENCE_OPENING.exec(rest);
    if (fence !== null && fence[1] !== undefined && fence[2] !== undefined && !(fence[1].startsWith('`') && fence[2].includes('`'))) {
      codeFence = { marker: fence[1].charAt(0), length: fence[1].length, depth: open.length };
      continue;
    }
    const inner = open[open.length - 1];
    if (inner === undefined) throw new Error('the search for the end of a div lost the div itself');
    if (rest === text && DIV_CLOSING.test(text)) {
      if (inner.kind === 'div') {
        open.pop();
        settle(inner, line);
      }
      continue;
    }
    if (divOpening(rest) !== null) open.push({ kind: 'div', line, base: inner.base, fresh: open.every((part) => part.kind === 'div') });
  }
  for (const part of open) settle(part, null);
  return closings;
}

/**
 * The list items a line starts and the text after their markers, `text` being the line after its
 * indent and `column` where it starts. Each item is the column its content starts at, as markdown-it
 * counts it: a tab runs to the next tab stop (`tabShift` columns off, inside a quote), and more than
 * `MOST_SPACE_AFTER_MARKER` columns of space after a marker, or none before the line ends, count as
 * one, what follows being the content's own indent. A thematic break starts none.
 */
function listItemsOf(input: { text: string; column: number; tabShift: number }): { columns: number[]; rest: string } {
  const columns: number[] = [];
  if (THEMATIC_BREAK.test(input.text)) return { columns, rest: input.text };
  let rest = input.text;
  let column = input.column;
  for (let marker = LIST_MARKER.exec(rest); marker !== null; marker = LIST_MARKER.exec(rest)) {
    const markerEnd = column + marker[0].length;
    let offset = markerEnd;
    let at = marker[0].length;
    for (let char = rest.charAt(at); char === ' ' || char === '\t'; char = rest.charAt(at)) {
      offset += char === '\t' ? TAB_WIDTH - ((offset + input.tabShift) % TAB_WIDTH) : 1;
      at += 1;
    }
    if (at >= rest.length || offset - markerEnd > MOST_SPACE_AFTER_MARKER) {
      column = markerEnd + 1;
      rest = rest.slice(marker[0].length + 1);
    } else {
      column = offset;
      rest = rest.slice(at);
    }
    columns.push(column);
  }
  return { columns, rest };
}

function layoutOf(opening: DivOpening): DivLayout {
  const kind = DIV_KINDS.find((candidate) => opening.classes.includes(candidate));
  if (kind === undefined) {
    return { kind: null, columns: null, border: false, surface: false, center: false, fill: null, dark: false, sizable: false, widthPercent: null };
  }
  const fillText = opening.values.get('fill');
  const fill = fillText !== undefined && HEX_COLOR.test(fillText) ? sixDigitHex(fillText.toLowerCase()) : null;
  const columnsText = opening.values.get('columns');
  const columns = columnsText !== undefined && /^\d{1,2}$/.test(columnsText) ? Number(columnsText) : null;
  return {
    kind,
    columns: kind === 'grid' && columns !== null && columns >= 1 && columns <= MAX_GRID_COLUMNS ? columns : null,
    border: opening.classes.includes('border'),
    surface: opening.classes.includes('surface'),
    center: opening.classes.includes('center'),
    fill,
    dark: fill !== null && opening.classes.includes('dark'),
    sizable: kind === 'card',
    widthPercent: kind === 'card' ? cardWidthPercent(opening.values.get('width')) : null,
  };
}

/** The share of the column a card's `width=NN%` asks for, or null when it asks for none we read. */
function cardWidthPercent(text: string | undefined): number | null {
  const match = text === undefined ? null : /^(\d{1,3})%$/.exec(text);
  return match === null ? null : widthPercentOf(match[1]);
}

/** `#rgb` as `#rrggbb`; `#rrggbb` as it is. */
function sixDigitHex(color: string): string {
  if (color.length === 7) return color;
  return `#${[...color.slice(1)].map((digit) => digit + digit).join('')}`;
}

/**
 * The start tag of a fenced div: a part of a card wears its classes and its own style; a card also
 * its number among the pictures (`mark`), and its width.
 */
function divOpeningHtml(layout: DivLayout, mark: PictureMark | null): string {
  if (layout.kind === null) return '<div>\n';
  const classes = [DIV_KIND_CLASSES[layout.kind]];
  if (layout.border) classes.push('cd-card-border');
  if (layout.surface) classes.push('cd-card-surface');
  if (layout.center) classes.push('cd-card-center');
  if (layout.fill !== null) classes.push('cd-card-painted');
  if (layout.dark) classes.push('cd-card-dark');
  const styles: string[] = [];
  if (layout.columns !== null) styles.push(`grid-template-columns: repeat(${String(layout.columns)}, minmax(0, 1fr))`);
  if (layout.fill !== null) styles.push(`background-color: ${layout.fill}`);
  if (mark !== null && mark.widthPercent !== null) styles.push(widthStyle(mark.widthPercent));
  const style = styles.length === 0 ? '' : ` style="${styles.join('; ')}"`;
  const number = mark === null ? '' : ` ${PICTURE_NUMBER_ATTRIBUTE}="${String(mark.number)}"`;
  return `<div class="${classes.join(' ')}"${number}${style}>\n`;
}

// --- shared helpers --------------------------------------------------------------------------

function tokenAt(tokens: Token[], idx: number): Token {
  const token = tokens[idx];
  if (token === undefined) {
    throw new Error(`markdown-it asked for token ${idx} of a stream holding ${tokens.length}`);
  }
  return token;
}

function lineText(state: StateBlock, line: number): string {
  const begin = state.bMarks[line];
  const shift = state.tShift[line];
  const end = state.eMarks[line];
  if (begin === undefined || shift === undefined || end === undefined) {
    throw new Error(`markdown-it has no line ${line} in this block`);
  }
  return state.src.slice(begin + shift, end);
}

/** How many columns off markdown-it's tab stops `line` is: what a quote's markers took of a tab. */
function tabShiftOf(state: StateBlock, line: number): number {
  const shift = state.bsCount[line];
  if (shift === undefined) throw new Error(`markdown-it has no tab shift for line ${line}`);
  return shift;
}

function indentOf(state: StateBlock, line: number): number {
  const indent = state.sCount[line];
  if (indent === undefined) throw new Error(`markdown-it has no indent for line ${line}`);
  return indent;
}

function hasTrailingText(text: string, from: number): boolean {
  return text.slice(from).trim().length !== 0;
}

function firstWord(text: string): string {
  const match = /^\S+/.exec(text);
  return match === null ? '' : match[0];
}

function skipWhitespaceFrom(text: string, from: number): number {
  let pos = from;
  while (pos < text.length && isWhitespace(text.charAt(pos))) pos++;
  return pos;
}

function isTagNameEnd(ch: string): boolean {
  return ch === '>' || ch === '/' || isWhitespace(ch);
}

function isWhitespace(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f' || ch === '\v';
}

function isDigit(ch: string): boolean {
  return ch >= '0' && ch <= '9';
}

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}
