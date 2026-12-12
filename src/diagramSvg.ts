/**
 * ChatGPT's diagrams as SVG text: reading the document out of a `data:image/svg+xml` URL, taking
 * out the theme colour ChatGPT baked into a diagram's root, and painting a drawing's
 * `currentColor` in the colour of a theme.
 *
 * Two places need the first two. The capture step turns a diagram into an editable ```svg block
 * without that colour; the renderer takes it out of a diagram that is still a `data:` picture — a
 * clip from before the capture step did this, or a file imported from such a workspace — so those
 * show readable labels too. The renderer alone needs the third, for the night copy of a picture.
 */

/**
 * `data-d-component`, the marker ChatGPT puts on the root of a diagram it draws itself, matched
 * inside the text of a start tag.
 */
const DIAGRAM_ATTRIBUTE_IN_TAG = /\sdata-d-component(?=[\s=/>])/i;

/** An `<svg>` root's `style` attribute, single- or double-quoted. */
const ROOT_STYLE_ATTRIBUTE = /(\s)style\s*=\s*(?:"([^"]*)"|'([^']*)')/i;

/** `currentColor` anywhere in a document, in any case: CSS keywords ignore case. */
const CURRENT_COLOR = /currentcolor/i;

/** A `color` presentation attribute inside the text of a start tag (not `stop-color` and the like). */
const COLOR_ATTRIBUTE_IN_TAG = /\scolor\s*=/i;

/** The start tag of an SVG document's root element. */
const SVG_ROOT_TAG = /<svg(?=[\s/>])/;

/** The data URL of an SVG document. ChatGPT percent-encodes the payload; other sites base64 it. */
export const SVG_DATA_URL_PREFIX = 'data:image/svg+xml';

/** `%`, the escape of a percent-encoded payload (see percentDecodedBytes). */
const PERCENT_BYTE = 0x25;

/**
 * The SVG document behind a `data:image/svg+xml` URL, percent-encoded (ChatGPT's own form) or
 * base64, or null when `src` is not one or does not decode.
 *
 * A payload neither decoder accepts gives null, and the caller keeps the picture as it is: the data
 * URL is self-contained, so it still shows — just not as SVG text that can be read or changed.
 */
export function decodeSvgDataUrl(src: string): string | null {
  const comma = src.indexOf(',');
  if (comma === -1) return null;
  const header = src.slice(0, comma).toLowerCase();
  if (!header.startsWith(SVG_DATA_URL_PREFIX)) return null;
  const parameters = header.slice(SVG_DATA_URL_PREFIX.length).split(';');
  // "data:image/svg+xmlish,…" is a different type whose name merely starts the same way.
  if (parameters[0] !== '') return null;
  const payload = src.slice(comma + 1);
  try {
    const bytes = parameters.includes('base64')
      ? Uint8Array.from(atob(payload), (ch) => ch.charCodeAt(0))
      : percentDecodedBytes(payload);
    // Strict, so bytes that are not UTF-8 text fall back to the plain image path instead of
    // arriving as replacement characters in a fence the renderer would then refuse.
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch (error) {
    console.warn('chatgpt-clip-editor: an SVG data URL could not be decoded', error);
    return null;
  }
}

/**
 * The bytes of a percent-encoded data-URL payload, decoded the way the URL standard's
 * percent-decode step does: a `%` that two hexadecimal digits follow becomes that byte, and every
 * other byte — a lone `%`, as `width="100%"` leaves behind — is copied through.
 *
 * decodeURIComponent cannot be used for this: it throws on that lone `%`, and the encoders that
 * write these URLs escape only the characters a data URL cannot carry. The browser shows such a
 * picture, so the converter has to read it too, or ChatGPT's baked theme colour survives into the
 * clip.
 */
function percentDecodedBytes(payload: string): Uint8Array {
  const input = new TextEncoder().encode(payload);
  const out = new Uint8Array(input.length);
  let length = 0;
  for (let at = 0; at < input.length; at++) {
    const byte = input[at] as number;
    const high = at + 2 < input.length ? hexDigitValue(input[at + 1] as number) : null;
    const low = at + 2 < input.length ? hexDigitValue(input[at + 2] as number) : null;
    if (byte !== PERCENT_BYTE || high === null || low === null) {
      out[length] = byte;
      length += 1;
      continue;
    }
    out[length] = high * 16 + low;
    length += 1;
    at += 2;
  }
  return out.subarray(0, length);
}

/** The value of one hexadecimal digit byte, or null when the byte is not one. */
function hexDigitValue(byte: number): number | null {
  if (byte >= 0x30 && byte <= 0x39) return byte - 0x30;
  if (byte >= 0x41 && byte <= 0x46) return byte - 0x41 + 10;
  if (byte >= 0x61 && byte <= 0x66) return byte - 0x61 + 10;
  return null;
}

/**
 * The SVG document with the theme colour ChatGPT baked into a diagram's root removed.
 *
 * ChatGPT writes the text colour of the theme that was active while it drew the diagram into the
 * root's `style` (`color: rgb(237, 237, 237)` in dark mode), and the boxes around those labels are
 * 12%-opacity tints, so on a light page the labels are invisible. Without the declaration the
 * `fill="currentColor"` of every label resolves to the initial colour, black: the editor, print and
 * export all show a diagram as an `<img>`, an isolated document that takes no colour from the page,
 * and that black is right for the light theme and paper. The night theme shows a copy painted in
 * its own text colour instead (see withInkColor).
 *
 * Only a root carrying `data-d-component` is touched: that is ChatGPT's own diagram component. Any
 * other SVG is returned exactly as it came.
 */
export function withoutBakedRootColor(svg: string): string {
  const root = rootStartTag(svg);
  if (root === null) return svg;
  const tag = svg.slice(root.from, root.to);
  if (!DIAGRAM_ATTRIBUTE_IN_TAG.test(tag)) return svg;
  const rewritten = withoutColorDeclaration(tag);
  if (rewritten === tag) return svg;
  return svg.slice(0, root.from) + rewritten + svg.slice(root.to);
}

/** Where the root `<svg …>` start tag begins and ends, `>` inside attribute values ignored. */
function rootStartTag(svg: string): { from: number; to: number } | null {
  const match = SVG_ROOT_TAG.exec(svg);
  if (match === null) return null;
  let quote = '';
  for (let at = match.index; at < svg.length; at++) {
    const ch = svg.charAt(at);
    if (quote !== '') {
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '>') return { from: match.index, to: at + 1 };
  }
  return null;
}

/**
 * The SVG document with `ink` as the colour its `currentColor` paints, or null when nothing in it
 * paints in `currentColor` or its root names a colour of its own.
 *
 * `currentColor` is how a drawing says "the colour of the text around me"; ChatGPT's diagrams paint
 * every label with it. A picture shown as an `<img>` is an isolated document that never sees the
 * page's text colour, so the renderer shows a second copy of such a picture in the night theme,
 * made here with the night text colour. A root that names its own colour has already decided what
 * `currentColor` is, in every theme, and gets no second copy.
 */
export function withInkColor(svg: string, ink: string): string | null {
  if (!CURRENT_COLOR.test(svg)) return null;
  const root = rootStartTag(svg);
  if (root === null) return null;
  const tag = svg.slice(root.from, root.to);
  if (COLOR_ATTRIBUTE_IN_TAG.test(tag)) return null;
  const style = ROOT_STYLE_ATTRIBUTE.exec(tag);
  let inked: string;
  if (style === null) {
    const insertAt = '<svg'.length;
    inked = `${tag.slice(0, insertAt)} style="color: ${ink}"${tag.slice(insertAt)}`;
  } else {
    const value = style[2] === undefined ? style[3] : style[2];
    if (value === undefined) return null;
    const declarations = value.split(';').map((declaration) => declaration.trim());
    if (declarations.some(isColorDeclaration)) return null;
    const quote = style[2] === undefined ? "'" : '"';
    const kept = declarations.filter((declaration) => declaration !== '');
    const rewritten = `${style[1]}style=${quote}${[...kept, `color: ${ink}`].join('; ')}${quote}`;
    inked = tag.slice(0, style.index) + rewritten + tag.slice(style.index + style[0].length);
  }
  return svg.slice(0, root.from) + inked + svg.slice(root.to);
}

/** One start tag without the `color` declaration of its `style`, and without an emptied `style`. */
function withoutColorDeclaration(tag: string): string {
  const style = ROOT_STYLE_ATTRIBUTE.exec(tag);
  if (style === null) return tag;
  const value = style[2] === undefined ? style[3] : style[2];
  if (value === undefined) return tag;
  // The delimiter the document used is kept: a single-quoted value may hold a double quote (a
  // nested font name), and re-quoting it with `"` would end the attribute in the middle of it.
  const quote = style[2] === undefined ? "'" : '"';
  const kept = value
    .split(';')
    .map((declaration) => declaration.trim())
    .filter((declaration) => declaration !== '' && !isColorDeclaration(declaration))
    .join('; ');
  const before = tag.slice(0, style.index);
  const after = tag.slice(style.index + style[0].length);
  if (kept === '') return before + after;
  return `${before}${style[1]}style=${quote}${kept}${quote}${after}`;
}

/** `color: …`, and not `background-color: …` or any other property ending in those letters. */
function isColorDeclaration(declaration: string): boolean {
  const colon = declaration.indexOf(':');
  if (colon === -1) return false;
  return declaration.slice(0, colon).trim().toLowerCase() === 'color';
}
