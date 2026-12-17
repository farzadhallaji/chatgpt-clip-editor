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
 * attribute syntax Pandoc reads too. Every picture a block can size — an image, an SVG fence, a raw
 * SVG block — carries `data-cd-picture="N"`, its number in the block, and `withPictureWidth` rewrites
 * the Markdown of picture N; one numbering (`collectPictures`) serves both.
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
  | { kind: 'svgBlock'; token: Token };

/** The number and width the renderer rules give a picture's token. */
type PictureMark = { number: number; widthPercent: number | null };

/**
 * The image spans of one parse, by the token list the inline parser filled and the index the image
 * token got in it; and the marks of the pictures being rendered. Both are keyed by the parse's own
 * objects, so they go away with them.
 */
const imageSpans = new WeakMap<Token[], Map<number, ImageSpan>>();
const pictureMarks = new WeakMap<Token, PictureMark>();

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
  // Inside a quote or a list the fence would need the container's markers on every line.
  if (map === null || token.level !== 0) throw cannotResize('an SVG drawing', '```svg {width=50%}');
  const fence = '`'.repeat(Math.max(3, longestBacktickRun(token.content) + 1));
  lines.splice(map[0], map[1] - map[0], `${fence}svg ${attribute}`, ...lines.slice(map[0], map[1]), fence);
  return lines.join('\n');
}

/** Every picture a block can size, in document order: the numbering of `data-cd-picture`. */
function collectPictures(tokens: readonly Token[]): PictureRef[] {
  const pictures: PictureRef[] = [];
  // markdown-it gives a table cell's inline token no lines of its own; its row's `tr_open` has them.
  let lastLines: [number, number] | null = null;
  for (const token of tokens) {
    if (token.map !== null) lastLines = token.map;
    if (token.type === TOKEN_SVG) pictures.push({ kind: 'svgBlock', token });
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
  }
  return pictures;
}

function pictureWidth(picture: PictureRef): number | null {
  if (picture.kind === 'image') return picture.span === null ? null : picture.span.widthPercent;
  if (picture.kind === 'svgBlock') return null;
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
