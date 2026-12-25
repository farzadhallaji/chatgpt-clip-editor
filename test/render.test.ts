// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import type { Doc } from '../src/model';
import { renderDocumentHtml } from '../src/render/document';
import { NIGHT_TEXT_INK, renderMarkdown, withPictureWidth } from '../src/render/markdown';

const SVG_NAMESPACE_ATTRIBUTE = 'xmlns="http://www.w3.org/2000/svg"';
const DATA_URI_PREFIX = 'data:image/svg+xml;base64,';
const PERCENT_DATA_URI_PREFIX = 'data:image/svg+xml;charset=utf-8,';

function parse(html: string): HTMLElement {
  const host = document.createElement('div');
  host.innerHTML = html;
  return host;
}

function textOf(html: string): string {
  const text = parse(html).textContent;
  if (text === null) throw new Error('the rendered fragment has no text');
  return text;
}

/** Every piece of math in the output, as the TeX KaTeX recorded plus whether it is display math. */
function mathItems(html: string): { tex: string; display: boolean }[] {
  const items: { tex: string; display: boolean }[] = [];
  for (const rendered of parse(html).querySelectorAll('.katex')) {
    const annotation = rendered.querySelector('annotation');
    if (annotation === null) throw new Error('KaTeX output without a TeX annotation');
    const tex = annotation.textContent;
    const parent = rendered.parentElement;
    items.push({
      tex: tex === null ? '' : tex,
      display: parent !== null && parent.classList.contains('katex-display'),
    });
  }
  return items;
}

function texts(html: string): string[] {
  return mathItems(html).map((item) => item.tex);
}

/**
 * The SVG document behind the first `<img>` of the output: the only one, or the light-ink copy of a
 * picture drawn in currentColor.
 */
function embeddedSvg(html: string): string {
  const img = parse(html).querySelector('img');
  if (img === null) throw new Error(`the output holds no <img>: ${html}`);
  return svgOf(img);
}

/** Every `<img>` of the output: its class, and the SVG document behind it. */
function pictureCopies(html: string): { className: string; svg: string }[] {
  return [...parse(html).querySelectorAll('img')].map((img) => ({ className: img.className, svg: svgOf(img) }));
}

/** The SVG document behind a picture: base64, as the renderer writes it, or percent-encoded. */
function svgOf(img: Element): string {
  const src = img.getAttribute('src');
  if (src === null) throw new Error('the <img> lost its src');
  if (src.startsWith(PERCENT_DATA_URI_PREFIX)) return decodeURIComponent(src.slice(PERCENT_DATA_URI_PREFIX.length));
  if (!src.startsWith(DATA_URI_PREFIX)) throw new Error(`unexpected src: ${src.slice(0, 60)}`);
  const binary = atob(src.slice(DATA_URI_PREFIX.length));
  const bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

function manualDoc(title: string, markdowns: string[]): Doc {
  return {
    id: 'doc-1',
    title,
    blocks: markdowns.map((markdown, index) => ({
      id: `block-${index}`,
      markdown,
      origin: { kind: 'manual', createdAt: '2026-01-01T00:00:00.000Z' },
      groupId: null,
      beside: false,
    })),
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

describe('math delimiters', () => {
  it('renders $…$, \\(…\\) and $$…$$ inside one paragraph', () => {
    const html = renderMarkdown('a $x_1$ b \\(y\\) c $$z$$ d');
    expect(mathItems(html)).toEqual([
      { tex: 'x_1', display: false },
      { tex: 'y', display: false },
      { tex: 'z', display: true },
    ]);
    expect(textOf(html)).toContain('a ');
    expect(textOf(html)).toContain(' d');
  });

  /** ChatGPT writes display math as `\[…\]`, and people type LaTeX that way by hand. */
  it('renders \\[…\\] as display math: on its own line, on one line and inside a paragraph', () => {
    const multiLine = renderMarkdown(String.raw`\[
\frac{a}{b}
\]`);
    expect(mathItems(multiLine)).toEqual([{ tex: '\\frac{a}{b}', display: true }]);
    expect(multiLine).not.toContain('<p>');

    const oneLine = renderMarkdown(String.raw`\[ E = mc^2 \]`);
    expect(mathItems(oneLine)).toEqual([{ tex: 'E = mc^2', display: true }]);
    expect(oneLine).not.toContain('<p>');

    const inParagraph = renderMarkdown(String.raw`Then \[\sum_{i=1}^n x_i = 0\] follows.`);
    expect(mathItems(inParagraph)).toEqual([{ tex: '\\sum_{i=1}^n x_i = 0', display: true }]);
    expect(textOf(inParagraph)).toContain('Then ');
    expect(textOf(inParagraph)).toContain(' follows.');
  });

  it('keeps TeX brackets inside \\[…\\] out of the delimiter search', () => {
    const html = renderMarkdown(String.raw`\[ \sqrt[3]{x} + \left[ a \right] \]`);
    expect(texts(html)).toEqual([String.raw`\sqrt[3]{x} + \left[ a \right]`]);
  });

  /**
   * The other side of that delimiter: the capture step escapes a literal `]` of a message and leaves
   * its `[` bare, so link-like prose stays prose and no bracket of it can open math.
   */
  it('keeps link-like prose literal when its closing brackets are escaped', () => {
    const html = renderMarkdown(String.raw`use a[i\], see [1\], [x\](y), ![alt\](z) and [ref\]: w`);
    expect(mathItems(html)).toEqual([]);
    expect(textOf(html)).toContain('use a[i], see [1], [x](y), ![alt](z) and [ref]: w');
    expect(parse(html).querySelector('a')).toBeNull();
    expect(parse(html).querySelector('img')).toBeNull();
  });

  it('renders a bracket written as a character reference, which cannot open a link', () => {
    const html = renderMarkdown(String.raw`[see &#91;1\]](https://example.com/r)`);
    const link = parse(html).querySelector('a');
    if (link === null) throw new Error('the link was not rendered');
    expect(link.getAttribute('href')).toBe('https://example.com/r');
    expect(link.textContent).toBe('see [1]');
  });

  it('keeps an escaped backslash before a bracket out of math', () => {
    const html = renderMarkdown(String.raw`write \\[x\\\] for display math`);
    expect(mathItems(html)).toEqual([]);
    expect(textOf(html)).toContain('write \\[x\\] for display math');
  });

  it('renders a lone \\[ with no closing \\] as a literal bracket', () => {
    const html = renderMarkdown(String.raw`\[ no closer here`);
    expect(mathItems(html)).toEqual([]);
    expect(textOf(html)).toContain('[ no closer here');
  });

  it('renders a $$ block that spans lines, outside any paragraph', () => {
    const html = renderMarkdown('$$\n\\frac{a}{b}\n$$');
    expect(mathItems(html)).toEqual([{ tex: '\\frac{a}{b}', display: true }]);
    expect(html).not.toContain('<p>');
  });

  it('renders a $$ block that is interrupted by no blank line after a paragraph', () => {
    const html = renderMarkdown('Consider\n$$\nE = mc^2\n$$\nand so on');
    expect(texts(html)).toEqual(['E = mc^2']);
    expect(textOf(html)).toContain('Consider');
    expect(textOf(html)).toContain('and so on');
  });

  /**
   * ChatGPT breaks a long formula at its `=`, leaving a line that is only `=` (or `-`) inside the
   * block: the underline of a heading in Markdown. The block must stay one formula, and every block
   * after it must still pair its own delimiters.
   */
  it('keeps a display block whose TeX has a line of only = or - as one formula', () => {
    const html = renderMarkdown(
      [
        '$$',
        'P=',
        '\\operatorname{f}(Q)',
        '=',
        'x',
        '$$',
        '',
        'Then',
        '',
        '\\[',
        'y',
        '-',
        'z',
        '\\]',
        '',
        '$$',
        'w',
        '$$',
        '',
        'After.',
      ].join('\n'),
    );
    expect(texts(html)).toEqual(['P=\n\\operatorname{f}(Q)\n=\nx', 'y\n-\nz', 'w']);
    expect(parse(html).querySelector('h1, h2')).toBeNull();
    expect(parse(html).querySelector('.cd-math-error')).toBeNull();
    expect(Array.from(parse(html).querySelectorAll('p'), (p) => p.textContent)).toEqual(['Then', 'After.']);
  });

  it('keeps \\$ as a literal dollar instead of opening math', () => {
    const html = renderMarkdown('it costs \\$5 and \\$7');
    expect(mathItems(html)).toEqual([]);
    expect(textOf(html)).toContain('it costs $5 and $7');
  });

  it('leaves "$5 and $10" alone', () => {
    const html = renderMarkdown('I paid $5 and $10 yesterday');
    expect(mathItems(html)).toEqual([]);
    expect(textOf(html)).toContain('$5 and $10 yesterday');
  });

  it('does not read math out of a code span or a code fence', () => {
    const html = renderMarkdown('`$x$` and\n\n```text\n$y$\n```');
    expect(mathItems(html)).toEqual([]);
    expect(textOf(html)).toContain('$x$');
    expect(textOf(html)).toContain('$y$');
  });

  it('renders math inside a table cell, a list item and a heading', () => {
    const table = renderMarkdown(
      ['| formula | note |', '| --- | --- |', '| $a^2$<br>$b^2$ | plain |'].join('\n'),
    );
    const cell = parse(table).querySelector('tbody td');
    if (cell === null) throw new Error('the table has no body cell');
    expect(cell.querySelectorAll('.katex').length).toBe(2);
    expect(cell.querySelector('br')).not.toBeNull();
    expect(texts(table)).toEqual(['a^2', 'b^2']);

    const list = renderMarkdown('- item $c^2$\n- plain');
    const item = parse(list).querySelector('li');
    if (item === null) throw new Error('the list has no item');
    expect(item.querySelector('.katex')).not.toBeNull();

    const heading = renderMarkdown('## Heading $d^2$');
    const title = parse(heading).querySelector('h2');
    if (title === null) throw new Error('the heading was not rendered');
    expect(title.querySelector('.katex')).not.toBeNull();
  });

  it('shows invalid TeX as .cd-math-error without throwing', () => {
    const inline = renderMarkdown('bad $\\frac{$ math');
    const span = parse(inline).querySelector('.cd-math-error');
    if (span === null) throw new Error('no .cd-math-error was rendered');
    expect(span.tagName).toBe('SPAN');
    expect(span.textContent).toBe('\\frac{');
    const title = span.getAttribute('title');
    if (title === null) throw new Error('.cd-math-error has no title');
    expect(title).toContain('KaTeX parse error');
    expect(mathItems(inline)).toEqual([]);

    const block = renderMarkdown('$$\n\\frac{\n$$');
    expect(block).toContain('<div><span class="cd-math-error"');
    expect(parse(block).querySelector('div > .cd-math-error')).not.toBeNull();
  });
});

describe('svg', () => {
  it('turns an svg fence into an <img> whose data URI carries the added xmlns', () => {
    const html = renderMarkdown(
      '```svg\n<svg viewBox="0 0 10 10"><rect width="10" height="10"/></svg>\n```',
    );
    expect(embeddedSvg(html)).toBe(
      `<svg ${SVG_NAMESPACE_ATTRIBUTE} viewBox="0 0 10 10"><rect width="10" height="10"/></svg>`,
    );
    const figure = parse(html).querySelector('figure.cd-svg');
    if (figure === null) throw new Error('no figure.cd-svg was rendered');
    const img = figure.querySelector('img');
    if (img === null) throw new Error('the figure holds no <img>');
    expect(img.getAttribute('alt')).toBe('SVG image');
    const details = figure.querySelector('details.cd-svg-source');
    if (details === null) throw new Error('the figure holds no details.cd-svg-source');
    expect(details.querySelector('summary')?.textContent).toBe('SVG source');
    expect(details.querySelector('pre > code')?.className).toBe('language-svg');
    expect(details.querySelector('pre > code')?.textContent).toContain('<rect width="10"');
  });

  it('renders an svg document found in a fence of another language', () => {
    const svg = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<!-- a drawing -->',
      `<svg ${SVG_NAMESPACE_ATTRIBUTE} width="20" height="10"><text x="0" y="8">héllo ☕</text></svg>`,
    ].join('\n');
    const html = renderMarkdown(`\`\`\`xml\n${svg}\n\`\`\``);
    expect(embeddedSvg(html)).toBe(svg);
    expect(parse(html).querySelector('figure.cd-svg')).not.toBeNull();
  });

  it('keeps an undeclared xlink prefix parseable by declaring it', () => {
    const html = renderMarkdown(
      '```svg\n<svg viewBox="0 0 4 4"><use xlink:href="#a"/></svg>\n```',
    );
    expect(embeddedSvg(html)).toBe(
      `<svg ${SVG_NAMESPACE_ATTRIBUTE} xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 4 4"><use xlink:href="#a"/></svg>`,
    );
  });

  it('renders a raw svg block that contains blank lines', () => {
    const html = renderMarkdown(
      [
        'before',
        '',
        `<svg ${SVG_NAMESPACE_ATTRIBUTE} width="10" height="10">`,
        '',
        '  <circle cx="5" cy="5" r="4"/>',
        '',
        '</svg>',
        '',
        'after',
      ].join('\n'),
    );
    expect(parse(html).querySelectorAll('figure.cd-svg').length).toBe(1);
    expect(embeddedSvg(html)).toContain('<circle cx="5" cy="5" r="4"/>');
    expect(textOf(html)).toContain('before');
    expect(textOf(html)).toContain('after');
  });

  it('renders a raw block that starts with an xml declaration', () => {
    const html = renderMarkdown(
      ['<?xml version="1.0"?>', `<svg ${SVG_NAMESPACE_ATTRIBUTE} width="2" height="2">`, '<g/>', '</svg>'].join('\n'),
    );
    expect(embeddedSvg(html)).toContain('<g/>');
  });

  it('encodes an svg far larger than one base64 chunk', () => {
    const rects = Array.from(
      { length: 4000 },
      (_unused, index) => `<rect x="${index}" y="0" width="1" height="1"/>`,
    ).join('');
    const svg = `<svg ${SVG_NAMESPACE_ATTRIBUTE} width="4000" height="1">${rects}</svg>`;
    expect(svg.length).toBeGreaterThan(0x1000 * 8);
    const html = renderMarkdown(`\`\`\`svg\n${svg}\n\`\`\``);
    expect(embeddedSvg(html)).toBe(svg);
  });

  it('reports malformed XML as .cd-svg-error and keeps the code', () => {
    const html = renderMarkdown('```svg\n<svg><rect></svg>\n```');
    const error = parse(html).querySelector('.cd-svg-error');
    if (error === null) throw new Error('no .cd-svg-error was rendered');
    expect(error.textContent).toContain('Invalid SVG:');
    expect(parse(html).querySelector('img')).toBeNull();
    const code = parse(html).querySelector('pre > code.language-svg');
    if (code === null) throw new Error('the error output lost the code');
    expect(code.textContent).toBe('<svg><rect></svg>');
  });

  it('reports an svg fence that holds no svg element', () => {
    const html = renderMarkdown('```svg\nnot markup at all\n```');
    const error = parse(html).querySelector('.cd-svg-error');
    if (error === null) throw new Error('no .cd-svg-error was rendered');
    expect(error.textContent).toBe('Invalid SVG: it has no <svg> root element');
  });

  /**
   * A clip taken before the capture step removed ChatGPT's baked theme colour holds the diagram as a
   * `data:` picture, written exactly as the page served it, glued to its caption. Its labels are
   * `fill="currentColor"` against a root `color:rgb(237, 237, 237)`, which is near-white on the
   * paper the editor, print and export put behind every picture.
   */
  it('shows a ChatGPT diagram picture of an older clip without its baked theme colour', () => {
    const diagram = [
      '<svg font-weight="400" data-d-component="svg" fill="currentColor" style="color:rgb(237, 237, 237)"',
      ' viewBox="0 0 340 150" width="100%" xmlns="http://www.w3.org/2000/svg">',
      '<rect x="25" y="6" width="70" height="34" rx="5" fill="#367fcb" fill-opacity=".12" stroke="#367fcb"/>',
      '<text x="60" y="28" font-size="14" fill="currentColor" text-anchor="middle">x = 1</text>',
      '</svg>',
    ].join('');
    const markdown = `**Attention**\n\n![](data:image/svg+xml;charset=utf-8,${encodeURIComponent(diagram)})Token 3 directly accesses tokens 1, 2 and 3.`;

    const html = renderMarkdown(markdown);

    const light = diagram.replace(' style="color:rgb(237, 237, 237)"', '');
    expect(pictureCopies(html)).toEqual([
      { className: 'cd-light-ink', svg: light },
      { className: 'cd-night-ink', svg: light.replace('<svg ', `<svg style="color: ${NIGHT_TEXT_INK}" `) },
    ]);
    expect(textOf(html)).toContain('Token 3 directly accesses tokens 1, 2 and 3.');
  });

  it('leaves the colour of an SVG picture that is not a ChatGPT diagram alone', () => {
    const drawing = `<svg ${SVG_NAMESPACE_ATTRIBUTE} style="color:rgb(200, 0, 0)" viewBox="0 0 10 10"><circle r="4" fill="currentColor"/></svg>`;
    const src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(drawing)}`;

    const imgs = parse(renderMarkdown(`![dot](${src})`)).querySelectorAll('img');

    // Its root names its own colour, so currentColor is red in both themes: one picture, as it came.
    expect(imgs).toHaveLength(1);
    expect(imgs[0]?.getAttribute('src')).toBe(src);
  });

  /**
   * A picture is an isolated document: it never sees the page's text colour, so a drawing that paints
   * in currentColor — every label of a ChatGPT diagram — would stay black, on a light sheet, in the
   * night theme. It comes as two copies instead, and the stylesheet shows the one the theme asks for.
   */
  it('draws an svg block painted in currentColor twice, the night copy in the night text colour', () => {
    const svg = `<svg ${SVG_NAMESPACE_ATTRIBUTE} viewBox="0 0 40 20"><text x="2" y="14" fill="currentColor">a</text><circle cx="30" cy="10" r="6" fill="#d97706"/></svg>`;

    const copies = pictureCopies(renderMarkdown(`\`\`\`svg\n${svg}\n\`\`\``));

    expect(copies).toEqual([
      { className: 'cd-light-ink', svg },
      { className: 'cd-night-ink', svg: svg.replace('<svg ', `<svg style="color: ${NIGHT_TEXT_INK}" `) },
    ]);
  });

  it('keeps the root style of the night copy, in the quotes the document used', () => {
    const svg = `<svg ${SVG_NAMESPACE_ATTRIBUTE} style='font-family:"Segoe UI", sans-serif;' viewBox="0 0 40 20"><text fill="CurrentColor">a</text></svg>`;

    const copies = pictureCopies(renderMarkdown(`\`\`\`svg\n${svg}\n\`\`\``));

    expect(copies.map((copy) => copy.className)).toEqual(['cd-light-ink', 'cd-night-ink']);
    expect(copies[1]?.svg).toBe(
      svg.replace(`style='font-family:"Segoe UI", sans-serif;'`, `style='font-family:"Segoe UI", sans-serif; color: ${NIGHT_TEXT_INK}'`),
    );
  });

  it('draws an SVG once when nothing in it paints in currentColor, or its root names a colour', () => {
    const fixed = `<svg ${SVG_NAMESPACE_ATTRIBUTE} viewBox="0 0 10 10"><rect width="8" height="8" fill="#fff4e6" stroke="#e8590c"/></svg>`;
    const ownStyle = `<svg ${SVG_NAMESPACE_ATTRIBUTE} style="color: #367fcb" viewBox="0 0 10 10"><circle r="4" fill="currentColor"/></svg>`;
    const ownAttribute = `<svg ${SVG_NAMESPACE_ATTRIBUTE} color="#367fcb" viewBox="0 0 10 10"><circle r="4" fill="currentColor"/></svg>`;

    for (const svg of [fixed, ownStyle, ownAttribute]) {
      expect(pictureCopies(renderMarkdown(`\`\`\`svg\n${svg}\n\`\`\``))).toEqual([{ className: '', svg }]);
    }
  });

  it('gives an SVG picture painted in currentColor a night copy too, alt text on both', () => {
    const drawing = `<svg ${SVG_NAMESPACE_ATTRIBUTE} viewBox="0 0 10 10"><circle r="4" stroke="currentColor"/></svg>`;
    const src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(drawing)}`;

    const html = renderMarkdown(`![a dot](${src})`);

    expect(pictureCopies(html)).toEqual([
      { className: 'cd-light-ink', svg: drawing },
      { className: 'cd-night-ink', svg: drawing.replace('<svg ', `<svg style="color: ${NIGHT_TEXT_INK}" `) },
    ]);
    // The light copy keeps the picture's own src, exactly as the block holds it.
    const imgs = parse(html).querySelectorAll('img');
    expect(imgs[0]?.getAttribute('src')).toBe(src);
    expect([...imgs].map((img) => img.getAttribute('alt'))).toEqual(['a dot', 'a dot']);
  });

  it('escapes an ordinary code fence and names its language', () => {
    const html = renderMarkdown('```python\nprint("<b>&</b>")\n```');
    const code = parse(html).querySelector('pre > code');
    if (code === null) throw new Error('the fence was not rendered as code');
    expect(code.className).toBe('language-python');
    expect(code.textContent).toBe('print("<b>&</b>")\n');
    expect(parse(html).querySelector('b')).toBeNull();

    const plain = renderMarkdown('```\n<i>x</i>\n```');
    const plainCode = parse(plain).querySelector('pre > code');
    if (plainCode === null) throw new Error('the bare fence was not rendered as code');
    expect(plainCode.className).toBe('');
    expect(plainCode.textContent).toBe('<i>x</i>\n');
  });
});

describe('sanitizing', () => {
  it('drops scripts, event handlers, javascript: URLs and style elements', () => {
    const html = renderMarkdown(
      [
        '<script>alert(1)</script>',
        '',
        '<img src="x" onerror="alert(1)">',
        '',
        '<a href="javascript:alert(1)">link</a>',
        '',
        '<p onclick="alert(1)">clickable</p>',
        '',
        '<style>body{display:none}</style>',
        '',
        `<svg ${SVG_NAMESPACE_ATTRIBUTE}><script>alert(1)</script></svg>`,
      ].join('\n'),
    );
    expect(html).not.toContain('<script');
    expect(html).not.toContain('onerror');
    expect(html).not.toContain('onclick');
    expect(html).not.toContain('javascript:');
    const host = parse(html);
    expect(host.querySelector('script')).toBeNull();
    expect(host.querySelector('style')).toBeNull();
    const img = host.querySelector('img');
    if (img === null) throw new Error('the plain <img> was removed as well');
    expect(img.getAttributeNames()).toEqual(['src']);
    const link = host.querySelector('a');
    if (link === null) throw new Error('the <a> element was removed as well');
    expect(link.getAttribute('href')).toBeNull();
    expect(textOf(html)).toContain('link');
    expect(textOf(html)).toContain('clickable');
  });

  it('keeps KaTeX spans, its MathML and its inline svg, the svg data URI and <details>', () => {
    const html = renderMarkdown(
      '$\\sqrt{x}$\n\n```svg\n<svg viewBox="0 0 4 4"><rect width="4" height="4"/></svg>\n```',
    );
    const host = parse(html);
    expect(host.querySelector('.katex')).not.toBeNull();
    expect(host.querySelector('.katex-mathml math semantics annotation')).not.toBeNull();
    const katexSvg = host.querySelector('.katex-html svg');
    if (katexSvg === null) throw new Error('KaTeX lost its inline svg');
    expect(katexSvg.querySelector('path')?.getAttribute('d')).toBeTruthy();
    expect(host.querySelector(`img[src^="${DATA_URI_PREFIX}"]`)).not.toBeNull();
    expect(host.querySelector('details.cd-svg-source')).not.toBeNull();
  });

  it('removes position from an inline style and keeps the rest of it', () => {
    const html = renderMarkdown(
      '<div style="position:fixed;top:0;left:0;width:100vw;height:100vh;background:red">hijack</div>',
    );
    const hijack = parse(html).querySelector('div');
    if (hijack === null) throw new Error('the <div> was removed altogether');
    const style = hijack.getAttribute('style');
    if (style === null) throw new Error('the whole style attribute was removed');
    expect(style).not.toContain('position');
    expect(style).toContain('100vw');
  });

  it('keeps the inline styles KaTeX lays its formulas out with', () => {
    const html = renderMarkdown('$$\\frac{1}{2}\\begin{pmatrix}a&b\\\\c&d\\end{pmatrix}$$');
    const styles = [...parse(html).querySelectorAll('[style]')].map((node) => node.getAttribute('style'));
    expect(styles.length).toBeGreaterThan(0);
    expect(styles.join(' ')).toMatch(/height:|vertical-align:/);
    expect(styles.join(' ')).not.toContain('position');
  });
});

describe('image and link targets', () => {
  /** Every image type the content script can inline, not only markdown-it's four. */
  const inlinedTypes = ['png', 'jpeg', 'gif', 'webp', 'avif', 'bmp', 'svg+xml', 'x-icon'];

  it('renders an inlined data: image of every type the capture step can produce', () => {
    for (const type of inlinedTypes) {
      const source = `data:image/${type};base64,AAAABBBB`;
      const image = parse(renderMarkdown(`![Chart of bids](${source})`)).querySelector('img');
      if (image === null) throw new Error(`a data:image/${type} image was printed as text`);
      expect(image.getAttribute('src')).toBe(source);
      expect(image.getAttribute('alt')).toBe('Chart of bids');
    }
  });

  it('refuses a data: URL that is not one of those images, and script-bearing protocols', () => {
    for (const target of [
      'data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==',
      'data:image/svg+xml;base64,AAAA" onerror="alert(1)',
      'javascript:alert(1)',
      'vbscript:msgbox(1)',
      'file:///etc/passwd',
    ]) {
      const html = renderMarkdown(`[open](${target})`);
      const link = parse(html).querySelector('a');
      expect(link === null ? null : link.getAttribute('href')).toBeNull();
    }
  });

  it('still renders ordinary web links', () => {
    const link = parse(renderMarkdown('[paper](https://example.com/a.pdf)')).querySelector('a');
    expect(link?.getAttribute('href')).toBe('https://example.com/a.pdf');
  });
});

describe('picture sizes', () => {
  const PNG = 'data:image/png;base64,iVBORw0KGgo=';
  const INK_SVG = '<svg viewBox="0 0 10 10"><path stroke="currentColor" d="M0 0L10 10"/></svg>';
  const PLAIN_SVG = '<svg viewBox="0 0 4 4"><circle r="2"/></svg>';

  /** Every numbered picture, in document order, as [number, style]. */
  function pictures(html: string): (string | null)[][] {
    return [...parse(html).querySelectorAll('[data-cd-picture]')].map((picture) => [
      picture.getAttribute('data-cd-picture'),
      picture.getAttribute('style'),
    ]);
  }

  it('numbers every picture of a block in order and draws one with a width at that share of its column', () => {
    const markdown = [
      `Text ![a](${PNG}){width=40%} and ![b](${PNG}) end.`,
      `\`\`\`svg {width=60%}\n${INK_SVG}\n\`\`\``,
      PLAIN_SVG,
      `| x | y |\n|---|---|\n| ![c](${PNG}){width=25%} | z |`,
    ].join('\n\n');
    const html = renderMarkdown(markdown);
    expect(pictures(html)).toEqual([
      ['0', 'width:40%'],
      ['1', null],
      // A drawing in currentColor comes as one copy per theme; both are that wide.
      ['2', 'width:60%'],
      ['2', 'width:60%'],
      ['3', null],
      ['4', 'width:25%'],
    ]);
    expect(textOf(html)).not.toContain('{width');
  });

  it('leaves as text what is not a width written straight after an image', () => {
    for (const markdown of [
      `![a](${PNG}){width=0%}`,
      `![a](${PNG}){width=101%}`,
      `![a](${PNG}) {width=50%}`,
      `[a link](https://example.com/){width=50%}`,
      `![a](${PNG}){width=50px}`,
    ]) {
      const html = renderMarkdown(markdown);
      expect([markdown, textOf(html).includes('{width=')]).toEqual([markdown, true]);
      expect(parse(html).querySelector('[style]')).toBeNull();
    }
  });

  it('writes, changes and removes the width of an image, every other character untouched', () => {
    const plain = `Text ![a](${PNG}) end.`;
    const sized = withPictureWidth({ markdown: plain, number: 0, widthPercent: 40 });
    expect(sized).toBe(`Text ![a](${PNG}){width=40%} end.`);
    expect(withPictureWidth({ markdown: sized, number: 0, widthPercent: 70 })).toBe(`Text ![a](${PNG}){width=70%} end.`);
    expect(withPictureWidth({ markdown: sized, number: 0, widthPercent: null })).toBe(plain);
  });

  it('finds the very image it was asked for among copies of the same text', () => {
    const markdown = `\`![a](${PNG})\` is how, then ![a](${PNG}) and ![a](${PNG}).`;
    expect(withPictureWidth({ markdown, number: 1, widthPercent: 30 })).toBe(
      `\`![a](${PNG})\` is how, then ![a](${PNG}) and ![a](${PNG}){width=30%}.`,
    );
  });

  it('finds an image in a table cell, a list item or a quote', () => {
    const table = `| x | y |\n|---|---|\n| ![c](${PNG}) | z |`;
    expect(withPictureWidth({ markdown: table, number: 0, widthPercent: 50 })).toBe(
      `| x | y |\n|---|---|\n| ![c](${PNG}){width=50%} | z |`,
    );
    expect(withPictureWidth({ markdown: `- one\n- two ![c](${PNG})`, number: 0, widthPercent: 50 })).toBe(
      `- one\n- two ![c](${PNG}){width=50%}`,
    );
    expect(withPictureWidth({ markdown: `> said\n> ![c](${PNG}) here`, number: 0, widthPercent: 50 })).toBe(
      `> said\n> ![c](${PNG}){width=50%} here`,
    );
  });

  it('says to write the width by hand for an image it cannot find whole in the source', () => {
    expect(() => withPictureWidth({ markdown: `> ![a\n> b](${PNG})`, number: 0, widthPercent: 50 })).toThrow(
      'The size of an image here can only be changed in its source: write it like ![alt](picture){width=50%}',
    );
  });

  it('writes the width of an SVG fence into its info string', () => {
    const fence = `\`\`\`svg\n${PLAIN_SVG}\n\`\`\``;
    const sized = withPictureWidth({ markdown: fence, number: 0, widthPercent: 50 });
    expect(sized).toBe(`\`\`\`svg {width=50%}\n${PLAIN_SVG}\n\`\`\``);
    expect(withPictureWidth({ markdown: sized, number: 0, widthPercent: 30 })).toBe(`\`\`\`svg {width=30%}\n${PLAIN_SVG}\n\`\`\``);
    expect(withPictureWidth({ markdown: sized, number: 0, widthPercent: null })).toBe(fence);
    // A fence drawn as SVG for what it holds says so once it has a width.
    expect(withPictureWidth({ markdown: `~~~\n${PLAIN_SVG}\n~~~`, number: 0, widthPercent: 20 })).toBe(
      `~~~svg {width=20%}\n${PLAIN_SVG}\n~~~`,
    );
  });

  it('makes a raw SVG block an SVG fence when it gets a width, with a fence longer than any backtick run in it', () => {
    expect(withPictureWidth({ markdown: `before\n\n${PLAIN_SVG}\n\nafter`, number: 0, widthPercent: 25 })).toBe(
      `before\n\n\`\`\`svg {width=25%}\n${PLAIN_SVG}\n\`\`\`\n\nafter`,
    );
    const ticks = '<svg viewBox="0 0 4 4"><text>```</text></svg>';
    expect(withPictureWidth({ markdown: ticks, number: 0, widthPercent: 25 })).toBe(`\`\`\`\`svg {width=25%}\n${ticks}\n\`\`\`\``);
    expect(withPictureWidth({ markdown: PLAIN_SVG, number: 0, widthPercent: null })).toBe(PLAIN_SVG);
    expect(() => withPictureWidth({ markdown: `- ${PLAIN_SVG}`, number: 0, widthPercent: 25 })).toThrow(
      'The size of an SVG drawing here can only be changed in its source: write it like ```svg {width=50%}',
    );
  });

  it('refuses a picture the block does not have and a width that is not a whole percentage from 1 to 100', () => {
    const markdown = `![a](${PNG})`;
    expect(() => withPictureWidth({ markdown, number: 1, widthPercent: 50 })).toThrow('this block has no picture number 1');
    for (const widthPercent of [0, 101, 33.5]) {
      expect(() => withPictureWidth({ markdown, number: 0, widthPercent })).toThrow(
        `a picture's width is a whole percentage from 1 to 100, not ${String(widthPercent)}`,
      );
    }
  });

  it('gives back Windows line endings as \\n', () => {
    expect(withPictureWidth({ markdown: `a\r\n\r\n![a](${PNG})`, number: 0, widthPercent: 10 })).toBe(`a\n\n![a](${PNG}){width=10%}`);
  });
});

describe('cards: fenced divs', () => {
  const PNG_PICTURE = 'data:image/png;base64,iVBORw0KGgo=';

  /** Every element of the output that is a part of a card: its classes and its own style. */
  function cardParts(html: string): { classes: string; style: string | null; text: string }[] {
    return [...parse(html).querySelectorAll('div')].map((div) => {
      if (div.textContent === null) throw new Error('a rendered div has no text');
      return { classes: div.className, style: div.getAttribute('style'), text: div.textContent.replace(/\s+/g, ' ').trim() };
    });
  }

  it('draws each part of a card with its classes, a grid with its columns and a painted box with its paint', () => {
    const html = renderMarkdown(
      [
        '::::: {.card .border}',
        ':::: {.grid columns=2}',
        '::: {.box .border .center}',
        'North',
        ':::',
        '',
        '::: {.box .surface}',
        'South',
        ':::',
        '::::',
        '',
        ':::: {.row .center}',
        'Left',
        '::::',
        '',
        '::: {.box .center .dark fill="#15803D"}',
        'Result',
        ':::',
        ':::::',
      ].join('\n'),
    );
    expect(cardParts(html)).toEqual([
      { classes: 'cd-card cd-card-border', style: null, text: 'North South Left Result' },
      { classes: 'cd-card-grid', style: 'grid-template-columns: repeat(2, minmax(0, 1fr))', text: 'North South' },
      { classes: 'cd-card-box cd-card-border cd-card-center', style: null, text: 'North' },
      { classes: 'cd-card-box cd-card-surface', style: null, text: 'South' },
      { classes: 'cd-card-row cd-card-center', style: null, text: 'Left' },
      { classes: 'cd-card-box cd-card-center cd-card-painted cd-card-dark', style: 'background-color: #15803d', text: 'Result' },
    ]);
    expect(textOf(html)).not.toContain(':::');
  });

  it("nests divs as Pandoc does, whatever the length of their fences, and reads Pandoc's other forms", () => {
    const sameLength = renderMarkdown('::: card\n::: {.box}\ninner\n:::\nafter inner\n:::');
    expect(cardParts(sameLength).map((part) => [part.classes, part.text])).toEqual([
      ['cd-card', 'inner after inner'],
      ['cd-card-box', 'inner'],
    ]);
    const trailingColons = renderMarkdown('::: {#a .box} :::\ntext\n::::::');
    expect(cardParts(trailingColons).map((part) => part.classes)).toEqual(['cd-card-box']);
  });

  it('draws any other div as nothing of its own, and ignores what it cannot keep', () => {
    expect(renderMarkdown('::: {.note .border}\ntext\n:::')).toBe('<div>\n<p>text</p>\n</div>\n');
    expect(
      cardParts(renderMarkdown('::: {.grid columns=13 fill="red;position:fixed"}\na\n:::\n\n::: {.box .dark}\nb\n:::\n\n::: {.box fill=#abc}\nc\n:::')),
    ).toEqual([
      { classes: 'cd-card-grid', style: null, text: 'a' },
      { classes: 'cd-card-box', style: null, text: 'b' },
      { classes: 'cd-card-box cd-card-painted', style: 'background-color: #aabbcc', text: 'c' },
    ]);
  });

  it('leaves lines of colons as text when they open or close no div', () => {
    for (const markdown of ['::: {.box}\nnever closed', ':::\nnothing open', '::: {.box\nbroken attributes\n:::', '\\::: {.box}\n\n\\:::']) {
      expect(parse(renderMarkdown(markdown)).querySelector('div')).toBeNull();
    }
    expect(textOf(renderMarkdown('\\::: {.box}')).trim()).toBe('::: {.box}');
  });

  it('finds the closing line past a code fence holding colons, and right under a paragraph', () => {
    const html = renderMarkdown('::: {.box}\n```\n:::\n```\ntext right above\n:::\nafter');
    expect(cardParts(html)).toEqual([{ classes: 'cd-card-box', style: null, text: '::: text right above' }]);
    expect(parse(html).querySelector('pre')?.textContent).toBe(':::\n');
    expect(textOf(html).endsWith('after\n')).toBe(true);
    // An opening line ends the paragraph above it, as a code fence does.
    expect(cardParts(renderMarkdown('above\n::: {.box}\nin\n:::')).map((part) => part.text)).toEqual(['in']);
  });

  it('keeps a div inside a quote or a list item to that container', () => {
    expect(cardParts(renderMarkdown('> ::: {.box}\n> quoted\n> :::')).map((part) => part.text)).toEqual(['quoted']);
    expect(cardParts(renderMarkdown('- ::: {.box}\n  listed\n  :::\n- next')).map((part) => part.text)).toEqual(['listed']);
    // The item ends before the closing line, so this one is never closed.
    expect(parse(renderMarkdown('- ::: {.box}\n  listed\n:::')).querySelector('div')).toBeNull();
  });

  it('keeps a card whole round a list whose item starts with a box or a code fence, as Pandoc reads it', () => {
    const boxItem = parse(renderMarkdown(':::: {.card}\n- ::: {.box}\n  in the item\n  :::\n\ntail\n\n::: {.box}\nlast box\n:::\n::::'));
    expect(boxItem.children).toHaveLength(1);
    const card = boxItem.querySelector(':scope > .cd-card');
    if (card === null) throw new Error('the card was not drawn');
    expect(card.querySelector('li > .cd-card-box')?.textContent?.trim()).toBe('in the item');
    expect([...card.children].map((child) => child.tagName)).toEqual(['UL', 'P', 'DIV']);
    expect(boxItem.textContent).not.toContain(':::');

    const codeItem = parse(renderMarkdown(':::: {.card}\nhead\n- ```\n  alpha()\n  ```\n\n::: {.box}\nx\n:::\n::::'));
    expect(codeItem.children).toHaveLength(1);
    expect(codeItem.querySelector('.cd-card li code')?.textContent).toBe('alpha()\n');
    expect(codeItem.querySelector('.cd-card > .cd-card-box')?.textContent?.trim()).toBe('x');
    // A closing line after a list marker is the item's own text: it closes nothing outside.
    expect(parse(renderMarkdown('::: {.box}\n- :::\n:::')).querySelector('.cd-card-box li')?.textContent).toBe(':::');
  });

  it('finds a div in a list item where the item puts its lines, however wide its marker', () => {
    const inCard = (markdown: string): Element => {
      const root = parse(renderMarkdown(markdown));
      const card = root.querySelector(':scope > .cd-card');
      if (card === null) throw new Error(`no card was drawn from ${markdown}`);
      return card;
    };
    // A sub-item's content, and a tenth item's, start at column 4.
    const nested = inCard(':::: {.card .border}\n- Outer\n  - ::: {.box .border}\n    In the sub-item\n    :::\n\ntail\n::::');
    expect(nested.querySelector('li li > .cd-card-box')?.textContent?.trim()).toBe('In the sub-item');
    expect(nested.lastElementChild?.textContent).toBe('tail');
    expect(inCard('::: {.card}\n10. ::: {.box}\n    ten\n    :::\n:::').querySelector('ol[start="10"] > li > .cd-card-box')?.textContent?.trim()).toBe('ten');
    expect(inCard('::: {.card}\n- ```\n    code\n    ```\n:::').querySelector('li code')?.textContent).toBe('  code\n');
    // The card ends at its own closing line, not at a later one.
    const root = parse(renderMarkdown('::: {.card}\n- - ::: {.box}\n    hi\n    :::\n:::\nafter the card\n:::'));
    expect([...root.children].map((child) => child.tagName)).toEqual(['DIV', 'P']);
    expect(root.querySelector('.cd-card li li > .cd-card-box')?.textContent?.trim()).toBe('hi');
    // A code fence left open in a list item ends with the item, as markdown-it ends it.
    expect(inCard('::: {.card}\n- ```\ncode\n:::').lastElementChild?.textContent).toBe('code');
    expect(inCard('::: {.card}\n- ```\n  code\n\ntail\n:::').lastElementChild?.textContent).toBe('tail');
  });

  it('opens a div on a lazy line after a list item, as it opens one after a paragraph', () => {
    // markdown-it ends the item's text at a line that opens a block; the search that closes the card
    // reads the line the same way.
    const alone = parse(renderMarkdown('- item\n::: {.box}\nx\n:::'));
    expect([...alone.children].map((child) => child.tagName)).toEqual(['UL', 'DIV']);
    expect(alone.querySelector(':scope > .cd-card-box')?.textContent?.trim()).toBe('x');
    const inCard = parse(renderMarkdown('::: {.card}\n- item\n::: {.box}\nx\n:::\nmore\n:::\n:::'));
    const card = inCard.querySelector(':scope > .cd-card');
    if (card === null) throw new Error('the card was not drawn');
    expect([...card.children].map((child) => child.tagName)).toEqual(['UL', 'DIV', 'P']);
    expect(card.querySelector('li')?.textContent).toBe('item');
    expect(card.querySelector(':scope > .cd-card-box')?.textContent?.trim()).toBe('x');
    expect(inCard.lastElementChild?.textContent).toBe(':::');
    // A lazy line after a nested item falls back to the item holding that list.
    const nested = parse(renderMarkdown('::: {.card}\n- a\n  - b\n  ::: {.box}\n  x\n  :::\n:::'));
    expect(nested.children).toHaveLength(1);
    expect(nested.querySelector('.cd-card > ul > li > .cd-card-box')?.textContent?.trim()).toBe('x');
    expect(nested.querySelector('.cd-card li li')?.textContent).toBe('b');
  });

  it('counts the columns after a list marker as markdown-it does: tabs, wide space, and rules that are no list', () => {
    const cardHolding = (markdown: string): Element => {
      const root = parse(renderMarkdown(markdown));
      const card = root.querySelector(':scope > .cd-card');
      if (card === null) throw new Error(`no card was drawn from ${markdown}`);
      return card;
    };
    // A tab after the marker runs to column 4, as three spaces do: a line at column 2 ends the item.
    expect(cardHolding('::: {.card}\n-\titem\n\n  :::').querySelector('li')?.textContent).toBe('item');
    const fenced = cardHolding(':::: {.card}\n-\t```js\n  :::\n::::');
    expect(fenced.querySelector('li code')).not.toBeNull();
    expect(fenced.textContent).not.toContain(':::');
    // More than four spaces after the marker count as one: the item's lines start at column 2.
    const wide = cardHolding('::: {.card}\n-      code\n  :::\n:::');
    expect(wide.querySelector('li pre code')?.textContent).toBe(' code\n');
    expect(wide.querySelector('li')?.lastChild?.textContent?.trim()).toBe(':::');
    // `- - -` is a rule: the line after it at column 2 is the card's closing line.
    const ruled = parse(renderMarkdown('::: {.card}\n- - -\n  :::\n:::'));
    expect(ruled.querySelector(':scope > .cd-card > hr')).not.toBeNull();
    expect(ruled.lastElementChild?.textContent).toBe(':::');
  });

  it('reads a block of many divs that never close in time proportional to its length', () => {
    // One paragraph of them, one paragraph each, and each with text after it.
    for (const between of ['\n', '\n\n', '\ntext\n\n']) {
      const lines = Array.from({ length: 6000 }, () => '::: {.box}').join(between);
      const started = performance.now();
      const html = renderMarkdown(lines);
      // The search for each opening line's end once read the rest of the block: seconds, not this.
      expect(performance.now() - started).toBeLessThan(2000);
      expect(parse(html).querySelector('div')).toBeNull();
    }
  });

  it('sizes only a card no other part of a card holds; one inside a grid takes its column', () => {
    const markdown = `::: {.grid columns=2}\n:::: {.card width=40%}\ninner\n::::\n\n![a](${PNG_PICTURE})\n:::`;
    const root = parse(renderMarkdown(markdown));
    expect(root.querySelector('.cd-card')?.hasAttribute('data-cd-picture')).toBe(false);
    expect(root.querySelector('.cd-card')?.getAttribute('style')).toBeNull();
    expect(root.querySelector('img')?.getAttribute('data-cd-picture')).toBe('0');
    // Inside a list or an unknown div a card is still sized.
    expect(parse(renderMarkdown('- ::: {.card width=40%}\n  x\n  :::')).querySelector('.cd-card')?.getAttribute('style')).toBe('width:40%');
  });

  it('rewrites only the width of a card, whatever its quoted values hold', () => {
    const markdown = `::: {#one .card title="a width=5%" note='b width=9%' width=10%}\nt\n:::`;
    expect(withPictureWidth({ markdown, number: 0, widthPercent: 20 })).toBe(
      `::: {#one .card title="a width=5%" note='b width=9%' width=20%}\nt\n:::`,
    );
    expect(withPictureWidth({ markdown, number: 0, widthPercent: null })).toBe(`::: {#one .card title="a width=5%" note='b width=9%'}\nt\n:::`);
  });

  it('resizes a raw SVG drawing inside a card, which a fence there needs no markers for', () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 2 2"><rect width="1" height="1"/></svg>';
    expect(withPictureWidth({ markdown: `::: {.card}\n${svg}\n:::`, number: 1, widthPercent: 40 })).toBe(`::: {.card}\n\`\`\`svg {width=40%}\n${svg}\n\`\`\`\n:::`);
    // In a list item the fence would need the item's indent on every line: written by hand instead.
    expect(() => withPictureWidth({ markdown: `- ::: {.card}\n  ${svg}\n  :::`, number: 1, widthPercent: 40 })).toThrow('only be changed in its source');
  });

  it('sizes a card as a picture: numbered before what is in it, drawn at its width, which the handle rewrites', () => {
    const markdown = `::::: {.card .border}\n::: {.box}\n![a](${PNG_PICTURE})\n:::\n:::::`;
    const root = parse(renderMarkdown(markdown.replace('{.card .border}', '{.card .border width=60%}')));
    const card = root.querySelector('.cd-card');
    expect([card?.getAttribute('data-cd-picture'), card?.getAttribute('style')]).toEqual(['0', 'width:60%']);
    expect(root.querySelector('img')?.getAttribute('data-cd-picture')).toBe('1');
    const sized = withPictureWidth({ markdown, number: 0, widthPercent: 60 });
    expect(sized).toBe(markdown.replace('{.card .border}', '{.card .border width=60%}'));
    expect(withPictureWidth({ markdown: sized, number: 0, widthPercent: 45 })).toBe(markdown.replace('{.card .border}', '{.card .border width=45%}'));
    expect(withPictureWidth({ markdown: sized, number: 0, widthPercent: null })).toBe(markdown);
    expect(withPictureWidth({ markdown: '::: card\ntext\n:::', number: 0, widthPercent: 30 })).toBe('::: {.card width=30%}\ntext\n:::');
    // Only a card is sized: a box keeps no number.
    expect(parse(renderMarkdown('::: {.box width=50%}\ntext\n:::')).querySelector('[data-cd-picture]')).toBeNull();
  });

  it('numbers the pictures inside a card with the rest, and resizes one there', () => {
    const markdown = `![a](${PNG_PICTURE})\n\n::: {.box}\n![b](${PNG_PICTURE})\n:::`;
    expect([...parse(renderMarkdown(markdown)).querySelectorAll('img')].map((img) => img.getAttribute('data-cd-picture'))).toEqual(['0', '1']);
    expect(withPictureWidth({ markdown, number: 1, widthPercent: 40 })).toBe(`![a](${PNG_PICTURE})\n\n::: {.box}\n![b](${PNG_PICTURE}){width=40%}\n:::`);
  });

  it("marks a row's part that is only a picture, linked or emphasised or not, and no other paragraph", () => {
    const picturePart = (part: string): boolean => {
      const first = parse(renderMarkdown(`::: {.row}\n${part}\n\nText beside it\n:::`)).querySelector('.cd-card-row > p');
      if (first === null) throw new Error('the row has no paragraph');
      return first.classList.contains('cd-card-picture');
    };
    for (const part of [
      `![i](${PNG_PICTURE}){width=20%}`,
      `[![i](${PNG_PICTURE}){width=20%}](https://example.com)`,
      `*![i](${PNG_PICTURE})*`,
      `**[![i](${PNG_PICTURE})](https://example.com)** ![j](${PNG_PICTURE})`,
    ]) {
      expect(picturePart(part)).toBe(true);
    }
    for (const part of [`An icon ![i](${PNG_PICTURE}) in text`, `[A link](https://example.com) ![i](${PNG_PICTURE})`, `*Said* ![i](${PNG_PICTURE})`]) {
      expect(picturePart(part)).toBe(false);
    }
  });
});

describe('renderDocumentHtml', () => {
  it('wraps every block in .cd-block > .cd-content inside one .cd-doc article', () => {
    const html = renderDocumentHtml(manualDoc('Notes', ['first $a$', '```svg\n<svg/>\n```']));
    expect(html.startsWith('<article class="cd-doc">')).toBe(true);
    expect(html.trimEnd().endsWith('</article>')).toBe(true);
    const host = parse(html);
    const article = host.querySelector('article.cd-doc');
    if (article === null) throw new Error('no article.cd-doc was rendered');
    expect([...article.children].map((child) => child.className)).toEqual(['cd-block', 'cd-block']);
    expect(html).not.toContain('Notes');
    const contents = [...article.querySelectorAll('.cd-block > .cd-content')];
    expect(contents.length).toBe(2);
    const [mathBlock, svgBlock] = contents;
    if (mathBlock === undefined || svgBlock === undefined) throw new Error('a block is missing');
    expect(mathBlock.querySelector('.katex')).not.toBeNull();
    expect(svgBlock.querySelector('figure.cd-svg')).not.toBeNull();
  });

  it('puts blocks side by side in one .cd-row, and leaves a block alone on its line unwrapped', () => {
    const doc = manualDoc('Rows', ['a', 'b', 'c', 'd']);
    doc.blocks = doc.blocks.map((block, index) => ({ ...block, beside: index === 1 || index === 2 }));
    const article = parse(renderDocumentHtml(doc)).querySelector('article.cd-doc');
    if (article === null) throw new Error('no article.cd-doc was rendered');
    expect([...article.children].map((child) => [child.className, child.textContent?.replace(/\s+/g, '')])).toEqual([
      ['cd-row', 'abc'],
      ['cd-block', 'd'],
    ]);
    expect(article.querySelectorAll('.cd-row > .cd-block > .cd-content')).toHaveLength(3);
  });

  it('stands a whole group beside something in its .cd-row as one .cd-column, and a group on a line of its own in nothing', () => {
    const doc = manualDoc('Groups', ['a', 'b', 'c', 'd', 'e']);
    const places: [string | null, boolean][] = [
      [null, false],
      ['g', true],
      ['g', false],
      ['h', false],
      ['h', true],
    ];
    doc.blocks = doc.blocks.map((block, index) => {
      const [groupId, beside] = places[index] as [string | null, boolean];
      return { ...block, groupId, beside };
    });
    const article = parse(renderDocumentHtml(doc)).querySelector('article.cd-doc');
    if (article === null) throw new Error('no article.cd-doc was rendered');
    const shape = (element: Element): unknown =>
      element.className === 'cd-block' ? element.textContent?.trim() : { [element.className]: [...element.children].map(shape) };
    expect([...article.children].map(shape)).toEqual([{ 'cd-row': ['a', { 'cd-column': ['b', 'c'] }] }, { 'cd-row': ['d', 'e'] }]);
  });
});
