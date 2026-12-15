/**
 * One block's Markdown cut into smaller pieces, for the editor's Split tool.
 *
 * A piece starts at a top-level part of the parse the renderer draws — a heading, a paragraph, a list,
 * a table, a formula, a code or SVG block — so no part is ever cut in two. `splitMarkdown` makes the
 * coarsest cut there is, and splitting a piece again goes one step finer:
 *
 * 1. at the headings of the highest rank that divides the text;
 * 2. at every part, a heading staying with the part after it;
 * 3. between a heading and the one part after it;
 * 4. at every item of a text that is one list, as the chat tab's checkboxes offer them.
 *
 * The pieces draw what the whole drew: a list item keeps its number, and a piece that uses a link
 * definition (`[label]: target`) from elsewhere in the text gets a copy of it. Only the extra space
 * between the items of a spaced-out list goes, as an item on its own has none.
 */

import type { Token } from 'markdown-it';
import type { LinkTarget } from './markdown';
import { linkLabelKey, parseParts } from './markdown';

/** A top-level part of the text: the line it starts on, and its rank (1 to 6) if it is a heading. */
type Part = { line: number; headingRank: number | null };

/** An HTML comment, or a tag: the `/` of a closing one, its name, and the `/` of a self-closing one. */
const HTML_TAG = /<!--[\s\S]*?-->|<(\/?)([a-z][a-z0-9-]*)(?:"[^"]*"|'[^']*'|[^"'>])*?(\/?)>/gi;
/** The HTML elements that have no closing tag, and those that may leave it out. */
const UNCLOSED_ELEMENTS = new Set([
  ...['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr'],
  ...['p', 'li', 'dt', 'dd', 'colgroup', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'optgroup', 'option', 'rt', 'rp'],
]);

/** The innermost square brackets: every link label, at most 999 characters long, is one of them. */
const BRACKETED = /\[((?:[^[\]\\]|\\[\s\S]){1,999})\]/g;

/**
 * The pieces of `markdown`, in order, or `markdown` alone when there is nothing to cut. Blank lines
 * around a piece are dropped and line endings come back as `\n`.
 */
export function splitMarkdown(markdown: string): string[] {
  const text = markdown.replace(/\r\n?/g, '\n');
  const { tokens, linkTargets } = parseParts(text);
  const lines = text.split('\n');
  const parts = topLevelParts(tokens);
  let pieces = piecesFrom(lines, cutsBetween(parts));
  if (pieces.length === 1) pieces = listItems(lines, tokens);
  if (pieces.length === 1) return [markdown];
  return pieces.map((piece) => withLinkTargets(piece, linkTargets));
}

/**
 * The parts a piece can start at. Raw HTML that opens an element in one part and closes it in a later
 * one, as `<details>` around Markdown does, makes one part of everything in between.
 */
function topLevelParts(tokens: readonly Token[]): Part[] {
  const parts: Part[] = [];
  let openElements = 0;
  for (const token of tokens) {
    if (token.level !== 0 || token.nesting === -1 || token.map === null) continue;
    if (openElements === 0) {
      parts.push({ line: token.map[0], headingRank: token.type === 'heading_open' ? Number(token.tag.slice(1)) : null });
    }
    if (token.type === 'html_block') openElements = Math.max(0, openElements + elementsLeftOpen(token.content));
  }
  return parts;
}

/** How many more elements `html` opens than it closes. */
function elementsLeftOpen(html: string): number {
  let open = 0;
  for (const [, closing, name, selfClosing] of html.matchAll(HTML_TAG)) {
    if (name === undefined || selfClosing === '/' || UNCLOSED_ELEMENTS.has(name.toLowerCase())) continue;
    open += closing === '/' ? -1 : 1;
  }
  return open;
}

/** The lines the second and later pieces start on: the first of the cuts 1 to 3 above that makes any. */
function cutsBetween(parts: readonly Part[]): number[] {
  const later = parts.slice(1);
  const ranks = [...new Set(parts.flatMap((part) => (part.headingRank === null ? [] : [part.headingRank])))].sort();
  for (const rank of ranks) {
    const sections = later.filter((part) => part.headingRank === rank);
    if (sections.length > 0) return sections.map((part) => part.line);
  }
  const unheaded = later.filter((_, at) => parts[at]?.headingRank === null);
  return (unheaded.length > 0 ? unheaded : later).map((part) => part.line);
}

function piecesFrom(lines: readonly string[], cuts: readonly number[]): string[] {
  return [0, ...cuts].map((start, at) => withoutBlankEdges(lines.slice(start, cuts[at])));
}

function withoutBlankEdges(lines: readonly string[]): string {
  return lines
    .join('\n')
    .replace(/^(?:[ \t]*\n)+/, '')
    .replace(/(?:\n[ \t]*)+$/, '');
}

/** The items of a text that is one list, each a list of its own showing the number it had. */
function listItems(lines: readonly string[], tokens: readonly Token[]): string[] {
  const list = tokens[0];
  if (list === undefined || (list.type !== 'ordered_list_open' && list.type !== 'bullet_list_open')) return [lines.join('\n')];
  const items = tokens.flatMap((token) =>
    token.level === 1 && token.type === 'list_item_open' && token.map !== null ? [{ lines: token.map, marker: token.info }] : [],
  );
  const numbered = [...lines];
  const first = items[0];
  if (list.type === 'ordered_list_open' && first !== undefined) {
    items.forEach((item, at) => {
      renumberItem({ lines: numbered, item: item.lines, marker: item.marker, number: Number(first.marker) + at });
    });
  }
  return piecesFrom(numbered, items.slice(1).map((item) => item.lines[0]));
}

/**
 * Writes `number` into the marker of the list item on the lines `item`, in place. The item's text
 * moves with the end of the marker, so the lines below move as far.
 */
function renumberItem(input: { lines: string[]; item: [number, number]; marker: string; number: number }): void {
  if (Number(input.marker) === input.number) return;
  const [start, end] = input.item;
  const marker = String(input.number);
  const shift = marker.length - input.marker.length;
  for (let at = start; at < end; at++) {
    const line = input.lines[at];
    if (line === undefined) throw new Error(`the text has no line ${String(at)}`);
    if (at > start) {
      input.lines[at] = indentedBy({ text: line, column: 0, shift });
      continue;
    }
    const markerAt = line.indexOf(input.marker);
    const textAt = markerAt + input.marker.length + 1;
    input.lines[at] =
      line.slice(0, markerAt) + marker + line.charAt(textAt - 1) + indentedBy({ text: line.slice(textAt), column: textAt, shift: 0 });
  }
}

/**
 * `text`, which stands at `column`, with `shift` more or fewer columns of space before its first
 * character, all as spaces: a tab reaches the next multiple of 4, so it would not move along. A blank
 * text stays as it is.
 */
function indentedBy(input: { text: string; column: number; shift: number }): string {
  const first = input.text.search(/[^ \t]/);
  if (first === -1) return input.text;
  let column = input.column;
  for (const space of input.text.slice(0, first)) column += space === '\t' ? 4 - (column % 4) : 1;
  return ' '.repeat(Math.max(0, column - input.column + input.shift)) + input.text.slice(first);
}

/**
 * The piece with the definitions it uses and does not hold itself, above it: below, code the piece
 * leaves open would swallow them, and a later definition of the same label that the piece does hold
 * would win, as the first one in a text does.
 */
function withLinkTargets(piece: string, linkTargets: ReadonlyMap<string, LinkTarget>): string {
  if (linkTargets.size === 0) return piece;
  const { tokens, linkTargets: held } = parseParts(piece);
  // The text links can stand in, so not that of code, formulas and SVG blocks.
  const prose = tokens.flatMap((token) => (token.type === 'inline' ? [token.content] : [])).join('\n\n');
  const added = new Map<string, string>();
  for (const [, label] of prose.matchAll(BRACKETED)) {
    if (label === undefined) continue;
    const key = linkLabelKey(label);
    const target = linkTargets.get(key);
    const own = held.get(key);
    const ownIsTheSame = own !== undefined && target !== undefined && own.href === target.href && own.title === target.title;
    if (target === undefined || ownIsTheSame || added.has(key)) continue;
    const title = target.title.length === 0 ? '' : ` "${escapeLinkText(target.title)}"`;
    added.set(key, `[${label.replace(/\s+/g, ' ')}]: <${escapeLinkText(target.href)}>${title}`);
  }
  return added.size === 0 ? piece : `${[...added.values()].join('\n')}\n\n${piece}`;
}

/** Escapes what a definition would read as something else: a quote, a backslash, a character reference. */
function escapeLinkText(text: string): string {
  return text.replace(/["\\]|&(?=#?\w+;)/g, '\\$&');
}
