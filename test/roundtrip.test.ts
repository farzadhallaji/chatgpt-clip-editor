// @vitest-environment jsdom
/**
 * The whole chain, end to end: a ChatGPT message in the DOM -> Markdown -> rendered HTML -> a
 * standalone HTML file -> the workspace read back out of that file.
 *
 * It is the integration the separate module tests cannot see: the math TeX has to survive KaTeX
 * twice (once in the page, once in our renderer), the SVG ChatGPT shows as code has to come back as
 * a picture, and the Markdown the capture step escapes has to render as the text that was on screen.
 */

import katex from 'katex';
import { describe, expect, it } from 'vitest';

import { messageToMarkdown } from '../src/capture/domToMarkdown';
import type { Workspace } from '../src/model';
import { WORKSPACE_FORMAT, WORKSPACE_VERSION } from '../src/model';
import { renderMarkdown } from '../src/render/markdown';
import type { ExportAssets } from '../src/transfer/exportHtml';
import { buildStandaloneHtml } from '../src/transfer/exportHtml';
import { readWorkspaceFile } from '../src/transfer/importFile';

/** The real stylesheet of a rendered document; the export inlines it, so it is part of this chain. */
const CSS_FILE = 'document';
const DOCUMENT_CSS = ((await import(`../static/${CSS_FILE}.css?raw`)) as { default: string }).default;

const ASSETS: ExportAssets = {
  documentCss: DOCUMENT_CSS,
  katexCss: '.katex { font-family: KaTeX_Main, serif; }',
};

const INLINE_TEX = 'p_{\\text{reserv}} = m - \\kappa \\cdot I';
const DISPLAY_TEX = '\\int_0^1 x^2 \\, dx = \\frac{1}{3}';
const CELL_TEX = '\\sigma^2';

/** An SVG exactly as ChatGPT prints it in a code block: no xmlns, so an <img> alone cannot show it. */
const SVG_SOURCE = [
  '<svg viewBox="0 0 24 24">',
  '  <circle cx="12" cy="12" r="10" fill="#2b6cb0"/>',
  '</svg>',
].join('\n');

const DATA_URI_PREFIX = 'data:image/svg+xml;base64,';

/** Math the way the page holds it: KaTeX's own markup, including the TeX annotation. */
function pageMath(tex: string, displayMode: boolean): string {
  return katex.renderToString(tex, { displayMode, output: 'htmlAndMathml', throwOnError: true });
}

/** `source` as the text nodes of ChatGPT's CodeMirror viewer: escaped, one `<br>` per line break. */
function codeMirrorLines(source: string): string {
  return source
    .split('\n')
    .map((line) => line.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'))
    .join('<br>');
}

/**
 * One assistant turn in the structure chatgpt.com served in 2026: a `.markdown` body, inline and
 * display KaTeX, a CodeMirror code viewer whose header label is the language, and a table in the
 * `TyagGW_table*` wrapper divs.
 */
function assistantTurn(): Element {
  document.body.innerHTML = [
    '<section data-turn="assistant">',
    '<div data-message-author-role="assistant" data-message-id="msg-roundtrip" dir="auto" data-message-model-slug="gpt-x">',
    '<div class="flex w-full flex-col gap-1">',
    '<div class="markdown prose w-full break-words">',
    `<p data-start="0" data-end="60">The reserve price ${pageMath(INLINE_TEX, false)} is announced first.</p>`,
    pageMath(DISPLAY_TEX, true),
    '<pre class="overflow-visible!"><div class="contain-inline-size rounded-2xl relative bg-token-sunk">',
    '<div class="flex w-full items-center justify-between rounded-t-2xl px-4 py-2 text-xs">',
    '<div class="flex items-center gap-2"><svg width="16" height="16" aria-hidden="true"><path d="M0 0h16v16H0z"></path></svg>SVG</div>',
    '<div class="flex items-center gap-2"><button aria-label="Copy"><span class="sr-only">Copy code</span>Copy</button></div>',
    '</div>',
    '<div class="cm-editor" id="code-block-viewer"><div class="cm-scroller"><pre class="cm-content"><code>',
    codeMirrorLines(SVG_SOURCE),
    '</code></pre></div></div></div></pre>',
    '<div class="TyagGW_tableContainer"><div class="TyagGW_tableWrapper"><table><thead><tr><th>Symbol</th><th>Meaning</th></tr></thead>',
    `<tbody><tr><td>${pageMath(CELL_TEX, false)}</td><td>variance of the <strong>bids</strong></td></tr></tbody></table></div></div>`,
    '</div></div></div></section>',
  ].join('');
  const message = document.querySelector('[data-message-author-role="assistant"]');
  if (message === null) throw new Error('the synthetic turn holds no assistant message');
  return message;
}

function parse(html: string): HTMLElement {
  const host = document.createElement('div');
  host.innerHTML = html;
  return host;
}

/** Every TeX source the rendered HTML carries, in document order. */
function renderedTex(html: string): string[] {
  return [...parse(html).querySelectorAll('annotation[encoding="application/x-tex"]')].map(
    (annotation) => {
      const tex = annotation.textContent;
      if (tex === null) throw new Error('a TeX annotation has no text');
      return tex;
    },
  );
}

/** The SVG document behind the one picture of the rendered HTML. */
function pictureSource(html: string): string {
  const img = parse(html).querySelector('.cd-svg img');
  if (img === null) throw new Error(`the rendered HTML holds no .cd-svg picture: ${html}`);
  const src = img.getAttribute('src');
  if (src === null) throw new Error('the picture lost its src');
  if (!src.startsWith(DATA_URI_PREFIX)) throw new Error(`unexpected src: ${src.slice(0, 60)}`);
  const binary = atob(src.slice(DATA_URI_PREFIX.length));
  return new TextDecoder().decode(Uint8Array.from(binary, (ch) => ch.charCodeAt(0)));
}

function workspaceOf(markdown: string): Workspace {
  return {
    format: WORKSPACE_FORMAT,
    version: WORKSPACE_VERSION,
    docs: [
      {
        id: 'doc-roundtrip',
        title: 'Reserve prices',
        blocks: [
          {
            id: 'block-roundtrip',
            markdown,
            origin: {
              kind: 'chatgpt',
              conversationUrl: 'https://chatgpt.com/c/roundtrip',
              conversationTitle: 'Reserve prices',
              messageId: 'msg-roundtrip',
              role: 'assistant',
              capturedAt: '2026-11-02T09:30:00.000Z',
            },
            groupId: null,
            beside: false,
          },
        ],
        createdAt: '2026-11-02T09:00:00.000Z',
        updatedAt: '2026-11-02T09:31:00.000Z',
      },
    ],
    activeDocId: 'doc-roundtrip',
  };
}

describe('page -> markdown -> rendered HTML', () => {
  const markdown = messageToMarkdown(assistantTurn(), { kind: 'whole' }).markdown;
  const html = renderMarkdown(markdown);

  it('captures the message as Markdown with $ math, an svg fence and a pipe table', () => {
    expect(markdown).toContain(`$${INLINE_TEX}$`);
    expect(markdown).toContain(`$$\n${DISPLAY_TEX}\n$$`);
    expect(markdown).toContain('```svg\n<svg viewBox="0 0 24 24">');
    expect(markdown).toContain(`| $${CELL_TEX}$ | variance of the **bids** |`);
  });

  it('renders every piece of math with exactly the TeX the page carried', () => {
    expect(renderedTex(html)).toEqual([INLINE_TEX, DISPLAY_TEX, CELL_TEX]);
  });

  it('keeps the display math a block and the cell math inline', () => {
    const root = parse(html);
    expect(root.querySelectorAll('.katex-display')).toHaveLength(1);
    const cellMath = root.querySelector('td .katex');
    if (cellMath === null) throw new Error('the table cell lost its math');
    expect(cellMath.closest('.katex-display')).toBeNull();
  });

  it('turns the SVG code block into a picture whose source carries the SVG namespace', () => {
    expect(SVG_SOURCE).not.toContain('xmlns');
    const source = pictureSource(html);
    expect(source).toContain('xmlns="http://www.w3.org/2000/svg"');
    expect(source).toContain('<circle cx="12" cy="12" r="10" fill="#2b6cb0"/>');
    // The code stays readable next to the picture, and nothing of the SVG is left as live markup.
    expect(html).toContain('cd-svg-source');
    expect(parse(html).querySelector('svg')).toBeNull();
  });

  it('keeps the table, its header and its formatting', () => {
    const table = parse(html).querySelector('table');
    if (table === null) throw new Error('the rendered HTML holds no table');
    expect([...table.querySelectorAll('th')].map((cell) => cell.textContent)).toEqual([
      'Symbol',
      'Meaning',
    ]);
    const body = table.querySelector('tbody tr');
    if (body === null) throw new Error('the table lost its body row');
    const bold = body.querySelector('strong');
    if (bold === null) throw new Error('the table cell lost its bold text');
    expect(bold.textContent).toBe('bids');
  });
});

/**
 * The widget ChatGPT draws as an <img> whose src is a URL-encoded `data:image/svg+xml` document:
 * the root carries `data-d-component` and the text colour of the theme that drew it, and the labels
 * are painted with `fill="currentColor"`.
 */
const WIDGET_SVG = [
  '<svg data-d-component="svg" fill="currentColor" style="color:rgb(237, 237, 237)"',
  ' viewBox="0 0 340 150" width="100%" xmlns="http://www.w3.org/2000/svg">',
  '<rect x="20" y="20" width="80" height="40" fill="#367fcb" fill-opacity=".12" stroke="#367fcb"/>',
  '<text x="60" y="45" font-size="14" fill="currentColor" text-anchor="middle">x = 1</text>',
  '</svg>',
].join('');

/**
 * The same widget with the root `style` single-quoted around a double-quoted font name: the one
 * shape in which rewriting the attribute with the other quote character would break the document.
 */
const WIDGET_SVG_FONT = WIDGET_SVG.replace(
  'style="color:rgb(237, 237, 237)"',
  'style=\'color:rgb(237, 237, 237);font-family:"Segoe UI",sans-serif\'',
);

/**
 * A payload escaped the way a data-URL encoder escapes one: only the characters a data URL cannot
 * carry, which leaves the `%` of `width="100%"` bare. The URL standard's percent-decode step copies
 * such a `%` through, so the browser shows the picture and the converter has to read it too.
 */
function dataUrlEscaped(svg: string): string {
  return svg.replace(/[\s"<>#{}|\\^`]/g, (ch) => {
    const code = ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0');
    return `%${code}`;
  });
}

/** One widget as the page nests it: a bold title, the picture, then its caption. */
function widgetTurn(src: string): Element {
  document.body.innerHTML = [
    '<div data-message-author-role="assistant" data-message-id="msg-widget" dir="auto">',
    '<div class="flex w-full flex-col gap-1"><div class="markdown prose w-full">',
    '<div><div><strong>Attention</strong></div>',
    `<div><span><img src="${src}" alt=""></span>`,
    'Token boundaries</div></div>',
    '</div></div></div>',
  ].join('');
  const message = document.querySelector('[data-message-author-role="assistant"]');
  if (message === null) throw new Error('the synthetic widget turn holds no message');
  return message;
}

describe('a ChatGPT widget: page -> markdown -> picture', () => {
  const markdown = messageToMarkdown(
    widgetTurn(`data:image/svg+xml;charset=utf-8,${encodeURIComponent(WIDGET_SVG)}`),
    { kind: 'whole' },
  ).markdown;
  const html = renderMarkdown(markdown);

  it('captures the widget as a title, an editable svg fence and a caption', () => {
    expect(markdown.split('\n\n')[0]).toBe('**Attention**');
    expect(markdown).toContain('```svg\n<svg data-d-component="svg"');
    expect(markdown.endsWith('Token boundaries')).toBe(true);
  });

  /**
   * The user's bug: ChatGPT bakes the colour of the theme that drew the widget into the SVG root, so
   * on a light page every label of a 12%-opacity box was invisible. Without that declaration
   * `currentColor` resolves against the page the clip is shown on.
   */
  it('renders a picture whose SVG carries no baked colour and still uses currentColor', () => {
    const source = pictureSource(html);
    expect(source).not.toContain('color:rgb(237, 237, 237)');
    expect(source).not.toMatch(/style=/);
    expect(source).toContain('fill="currentColor"');
    expect(source).toContain('<text x="60" y="45" font-size="14" fill="currentColor"');
  });

  it('puts the title and the caption around the picture as their own blocks', () => {
    const root = parse(html);
    const bold = root.querySelector('strong');
    if (bold === null) throw new Error('the widget title was not rendered');
    expect(bold.textContent).toBe('Attention');
    expect(root.querySelector('.cd-svg')?.closest('p')).toBe(null);
    const text = root.textContent;
    if (text === null) throw new Error('the rendered fragment has no text');
    expect(text).toContain('Token boundaries');
  });
});

/**
 * The same chain for the data URLs an encoder writes in practice. Neither of these reached the
 * renderer as a picture before: the bare `%` of `width="100%"` made the decode fail, and rewriting
 * a single-quoted root `style` with double quotes produced XML the renderer rejects.
 */
describe('a ChatGPT widget whose data URL is only partly escaped', () => {
  function sourceOf(svg: string): string {
    const turn = widgetTurn(`data:image/svg+xml;charset=utf-8,${dataUrlEscaped(svg)}`);
    return pictureSource(renderMarkdown(messageToMarkdown(turn, { kind: 'whole' }).markdown));
  }

  it('renders a picture whose SVG lost the baked colour and kept currentColor', () => {
    const source = sourceOf(WIDGET_SVG);
    expect(source).not.toContain('color:rgb(237, 237, 237)');
    expect(source).not.toMatch(/style=/);
    expect(source).toContain('fill="currentColor"');
    expect(source).toContain('width="100%"');
  });

  it('renders a picture when the root style is single-quoted around a font name', () => {
    const source = sourceOf(WIDGET_SVG_FONT);
    expect(source).not.toContain('color:rgb(237, 237, 237)');
    expect(source).toContain('font-family:"Segoe UI",sans-serif');
    expect(source).toContain('fill="currentColor"');
  });
});

/**
 * The arrow icon ChatGPT puts between the steps of a flow chart it draws out of boxes. It used to
 * come back as an SVG block of its own, with an "SVG source" view under every arrow.
 */
describe('an icon in a ChatGPT reply: page -> markdown -> picture', () => {
  const ARROW_ICON =
    '<svg xmlns="http://www.w3.org/2000/svg" width="1em" height="1em" viewBox="0 0 24 24" fill="currentColor"' +
    ' data-d-component="icon"><path d="M12 18 6 12h12z"/></svg>';

  it('renders the arrow as a small picture in both inks, with no SVG block and no source view', () => {
    const turn = proseTurn(`<div><p>Step one</p></div><div>${ARROW_ICON}</div><div><p>Step two</p></div>`);
    const root = parse(renderMarkdown(messageToMarkdown(turn, { kind: 'whole' }).markdown));
    expect(root.querySelector('.cd-svg')).toBe(null);
    expect(root.querySelector('.cd-svg-source')).toBe(null);
    expect([...root.querySelectorAll('img')].map((img) => img.className)).toEqual(['cd-light-ink', 'cd-night-ink']);
    expect(root.textContent?.replace(/\s+/g, ' ').trim()).toBe('Step one Step two');
  });
});

/**
 * A card ChatGPT lays a reply out in (seen 2026-12): framed boxes in a grid of two columns, an arrow
 * between them and a painted box. It used to come back as its text and arrows one under another.
 */
describe('a ChatGPT card: page -> markdown -> card', () => {
  const ARROW_ICON =
    '<svg width="1em" height="1em" viewBox="0 0 24 24" fill="currentColor" data-d-component="icon" style="font-size: 16px;"><path d="M12 18 6 12h12z"></path></svg>';
  const box = (attributes: string, inner: string): string =>
    `<div data-d-align="center" data-d-component="box" data-d-direction="col" ${attributes}><p data-d-component="text">${inner}</p></div>`;
  const CARD =
    '<div data-d-component="card" data-d-direction="col" data-d-has-border="" style="background-color: var(--color-surface-elevated);">' +
    '<div data-d-component="grid" style="grid-template-columns: repeat(2, minmax(0px, 1fr));">' +
    `<div data-d-component="grid-item">${box('data-d-has-border=""', 'North')}</div>` +
    `<div data-d-component="grid-item">${box('style="background-color: var(--color-surface-secondary);"', 'South')}</div>` +
    `</div><div data-d-align="center" data-d-component="box" data-d-direction="col">${ARROW_ICON}</div>` +
    `${box('data-theme="dark" style="background-color: rgb(37, 99, 235);"', 'Result')}</div>`;

  it('renders the boxes side by side in their grid, the arrow small in both inks, the result painted', () => {
    const root = parse(renderMarkdown(messageToMarkdown(proseTurn(`<p>Before</p>${CARD}`), { kind: 'whole' }).markdown));
    const card = root.querySelector('.cd-card.cd-card-border');
    if (card === null) throw new Error('the clip drew no card');
    const [grid, arrow, result] = [...card.children];
    if (grid === undefined || arrow === undefined || result === undefined) throw new Error('the card lost a part');
    expect([grid, arrow, result].map((part) => part.className)).toEqual([
      'cd-card-grid',
      'cd-card-box cd-card-center',
      'cd-card-box cd-card-center cd-card-painted cd-card-dark',
    ]);
    expect(grid.getAttribute('style')).toBe('grid-template-columns: repeat(2, minmax(0, 1fr))');
    expect([...grid.children].map((cell) => [cell.className, cell.textContent])).toEqual([
      ['cd-card-box cd-card-border cd-card-center', '\nNorth\n'],
      ['cd-card-box cd-card-surface cd-card-center', '\nSouth\n'],
    ]);
    expect([...arrow.querySelectorAll('img')].map((img) => img.className)).toEqual(['cd-light-ink', 'cd-night-ink']);
    expect(result.getAttribute('style')).toBe('background-color: #2563eb');
    expect(root.querySelector('.cd-svg, .cd-svg-source')).toBe(null);
    expect(root.textContent).not.toContain(':::');
  });

  it('keeps a card whole round a list whose items start with a box and with code', () => {
    const listCard =
      '<div data-d-component="card" data-d-direction="col">' +
      `<ul><li>${box('data-d-has-border=""', 'In the item')}</li><li><pre><code>alpha()</code></pre></li></ul>` +
      `<p data-d-component="text">tail</p>${box('', 'Last box')}</div>`;
    const markdown = messageToMarkdown(proseTurn(listCard), { kind: 'whole' }).markdown;
    const root = parse(renderMarkdown(markdown));
    expect(root.children).toHaveLength(1);
    const card = root.querySelector(':scope > .cd-card');
    if (card === null) throw new Error('the clip drew no card');
    expect([...card.children].map((part) => part.tagName)).toEqual(['UL', 'P', 'DIV']);
    expect(card.querySelector('li > .cd-card-box')?.textContent?.trim()).toBe('In the item');
    expect(card.querySelector('li code')?.textContent).toBe('alpha()\n');
    expect(card.querySelector(':scope > .cd-card-box')?.textContent?.trim()).toBe('Last box');
    expect(root.textContent).not.toContain(':::');
  });

  it('keeps a card whole round a nested list whose sub-item is a box', () => {
    const nestedCard =
      '<div data-d-component="card" data-d-direction="col" data-d-has-border="">' +
      `<ul><li>Outer<ul><li>${box('data-d-has-border=""', 'In the sub-item')}</li></ul></li></ul>` +
      '<p data-d-component="text">tail</p></div>';
    const root = parse(renderMarkdown(messageToMarkdown(proseTurn(nestedCard), { kind: 'whole' }).markdown));
    expect(root.children).toHaveLength(1);
    const card = root.querySelector(':scope > .cd-card');
    if (card === null) throw new Error('the clip drew no card');
    expect(card.querySelector('li li > .cd-card-box')?.textContent?.trim()).toBe('In the sub-item');
    expect(card.lastElementChild?.textContent).toBe('tail');
    expect(root.textContent).not.toContain(':::');
  });
});

/** One assistant message whose body is exactly `bodyHtml`, as the page would hold it. */
function proseTurn(bodyHtml: string): Element {
  document.body.innerHTML =
    '<div data-message-author-role="assistant" data-message-id="msg-escapes" dir="auto">' +
    '<div class="flex w-full flex-col gap-1"><div class="markdown prose w-full">' +
    bodyHtml +
    '</div></div></div>';
  const message = document.querySelector('[data-message-author-role]');
  if (message === null) throw new Error('the synthetic message is missing');
  return message;
}

/** The text a page paragraph showed, rendered back out of the clip of it. */
function renderedProse(bodyHtml: string): { html: string; text: string } {
  const html = renderMarkdown(messageToMarkdown(proseTurn(bodyHtml), { kind: 'whole' }).markdown);
  const text = parse(html).textContent;
  if (text === null) throw new Error('the rendered fragment has no text');
  return { html, text: text.trim() };
}

describe('page -> markdown -> rendered HTML: escaped text', () => {
  it('renders square brackets, tildes and character references as the page showed them', () => {
    const { html, text } = renderedProse(
      '<p>Use a[i], see [1], write ~~struck~~ and the entity &amp;amp; as text.</p>',
    );
    expect(text).toBe('Use a[i], see [1], write ~~struck~~ and the entity &amp; as text.');
    expect(renderedTex(html)).toEqual([]);
    expect(parse(html).querySelector('s')).toBeNull();
  });

  /**
   * Link and image syntax the page showed as text has to come back as text, even though `\[ … \]` is
   * display math: the capture step escapes the `]` of a literal bracket pair, never the `[`.
   */
  it('renders link and image syntax the page showed as text, as text', () => {
    const { html, text } = renderedProse('<p>Write [x](y) or ![alt](z), and [ref]: w defines it.</p>');
    expect(text).toBe('Write [x](y) or ![alt](z), and [ref]: w defines it.');
    expect(parse(html).querySelector('a')).toBeNull();
    expect(parse(html).querySelector('img')).toBeNull();
    expect(renderedTex(html)).toEqual([]);
  });

  it('renders a backslash-bracket pair the page showed as text, as text', () => {
    const { html, text } = renderedProse('<p>Write \\[x\\] for display math.</p>');
    expect(text).toBe('Write \\[x\\] for display math.');
    expect(renderedTex(html)).toEqual([]);
  });

  /** `===` or `--` on a line of its own underlines the line above it into a setext heading. */
  it('renders a line of only = or - as the text the page showed, not as a heading', () => {
    for (const underline of ['===', '==', '---', '--']) {
      const { html, text } = renderedProse(`<p>Chapter<br>${underline}</p>`);
      const root = parse(html);
      expect(root.querySelector('h1')).toBeNull();
      expect(root.querySelector('h2')).toBeNull();
      expect(root.querySelector('hr')).toBeNull();
      expect(text).toBe(`Chapter\n${underline}`);
      expect(text).not.toContain('\\');
    }
  });

  it('keeps a captured link whose own text holds a bracket a link', () => {
    const { html, text } = renderedProse(
      '<p>Read <a href="https://example.com/r">source [1]</a> first.</p>',
    );
    expect(text).toBe('Read source [1] first.');
    const link = parse(html).querySelector('a');
    if (link === null) throw new Error('the captured link was not rendered');
    expect(link.getAttribute('href')).toBe('https://example.com/r');
    expect(link.textContent).toBe('source [1]');
  });
});

describe('hand-written LaTeX -> rendered HTML', () => {
  /** The delimiter ChatGPT itself writes display math with, and the one people type by hand. */
  it('renders \\[ … \\] as display math beside the captured $$ form', () => {
    const typed = [
      'The integral',
      '',
      '\\[',
      DISPLAY_TEX,
      '\\]',
      '',
      `is \\(${INLINE_TEX}\\) at the reserve price.`,
    ].join('\n');
    const html = renderMarkdown(typed);
    expect(renderedTex(html)).toEqual([DISPLAY_TEX, INLINE_TEX]);
    const root = parse(html);
    expect(root.querySelectorAll('.katex-display')).toHaveLength(1);
    const inlineMath = root.querySelector('p .katex');
    if (inlineMath === null) throw new Error('the inline math was not rendered');
    expect(inlineMath.closest('.katex-display')).toBeNull();
  });
});

describe('markdown -> standalone HTML -> workspace', () => {
  it('reads the same workspace back out of the exported file', async () => {
    const markdown = messageToMarkdown(assistantTurn(), { kind: 'whole' }).markdown;
    const workspace = workspaceOf(markdown);
    const doc = workspace.docs[0];
    if (doc === undefined) throw new Error('the synthetic workspace holds no document');
    const file = buildStandaloneHtml({ workspace, title: doc.title, assets: ASSETS, documentWidth: 'normal' });
    const reread = await readWorkspaceFile('reserve-prices.html', new TextEncoder().encode(file));
    expect(reread).toEqual(workspace);
  });

  it('writes a file that renders offline: one inert script, no external resource', async () => {
    const markdown = messageToMarkdown(assistantTurn(), { kind: 'whole' }).markdown;
    const file = buildStandaloneHtml({ workspace: workspaceOf(markdown), title: 'Reserve prices', assets: ASSETS, documentWidth: 'normal' });
    const document_ = new DOMParser().parseFromString(file, 'text/html');
    const scripts = [...document_.querySelectorAll('script')];
    expect(scripts.map((script) => script.getAttribute('type'))).toEqual(['application/json']);
    expect(document_.querySelectorAll('link')).toHaveLength(0);
    expect(file).not.toMatch(/(?:src|href)="https?:/);
    // The math and the picture are in the file itself, not fetched when it is opened.
    expect(document_.querySelectorAll('.katex-display')).toHaveLength(1);
    const picture = document_.querySelector('.cd-svg img');
    if (picture === null) throw new Error('the exported file holds no .cd-svg picture');
    expect(picture.getAttribute('src')).toContain(DATA_URI_PREFIX);
  });
});
