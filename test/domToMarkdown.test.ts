// @vitest-environment jsdom
/**
 * Tests for the DOM -> Markdown capture step.
 *
 * The fixtures hold synthetic content in the exact structure observed on chatgpt.com (2026 CodeMirror
 * code viewer, 2025 highlight.js code blocks, table wrappers, prompt bubbles). Math is not stored in
 * the fixtures: every `<span data-tex>` marker is replaced with the markup the installed KaTeX
 * actually produces, so the annotation element the converter reads is the real one.
 */

import katex from 'katex';
import { describe, expect, it, vi } from 'vitest';
import {
  findMessageElements,
  messageElementAt,
  messageIdOf,
  messageParts,
  messageRole,
  messageToMarkdown,
  messagesInRange,
} from '../src/capture/domToMarkdown';

/** Replaces every `<span data-tex data-display>` marker with real KaTeX output. */
function renderMathMarkers(root: ParentNode): void {
  for (const marker of [...root.querySelectorAll('[data-tex]')]) {
    const tex = marker.getAttribute('data-tex');
    if (tex === null) throw new Error('math marker without data-tex');
    const display = marker.getAttribute('data-display');
    if (display !== 'true' && display !== 'false') {
      throw new Error(`math marker needs data-display="true"|"false", got ${JSON.stringify(display)}`);
    }
    marker.outerHTML = katex.renderToString(tex, {
      displayMode: display === 'true',
      output: 'htmlAndMathml',
      throwOnError: true,
    });
  }
}

/**
 * The fixtures are loaded as raw text through Vite's `?raw` query. The specifier is built at runtime
 * on purpose: the project declares no Node types, so `node:fs` would not type check here.
 */
async function loadFixtureHtml(name: string): Promise<string> {
  const module = (await import(`./fixtures/${name}.html?raw`)) as { default: string };
  return module.default;
}

const FIXTURE_2026 = await loadFixtureHtml('chatgpt-2026-assistant');
const FIXTURE_2025 = await loadFixtureHtml('chatgpt-2025-code');
const FIXTURE_USER = await loadFixtureHtml('chatgpt-user');
const FIXTURE_CONVERSATION = await loadFixtureHtml('chatgpt-conversation');
const FIXTURE_UNIT = await loadFixtureHtml('chatgpt-2026-10-unit');
const FIXTURE_LAYOUT = await loadFixtureHtml('chatgpt-2026-12-layout');

/** Puts a fixture into the test document and replaces its math markers with real KaTeX output. */
function load(html: string): void {
  document.body.innerHTML = html;
  renderMathMarkers(document);
}

function messageById(id: string): Element {
  const found = findMessageElements(document).find((el) => messageIdOf(el) === id);
  if (found === undefined) throw new Error(`no message with id ${id} in the document`);
  return found;
}

/** Builds one assistant turn around the given `.markdown` body HTML, with the math markers rendered. */
function assistantMessage(bodyHtml: string): Element {
  document.body.innerHTML =
    '<div data-message-author-role="assistant" data-message-id="msg-synthetic" dir="auto">' +
    `<div class="flex w-full flex-col gap-1"><div class="markdown prose w-full">${bodyHtml}</div></div></div>`;
  renderMathMarkers(document);
  return messageById('msg-synthetic');
}

function textNodeContaining(root: Node, needle: string): Text {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    const text = node as Text;
    if (text.data.includes(needle)) return text;
  }
  throw new Error(`no text node under the element contains ${JSON.stringify(needle)}`);
}

/** A range from the first occurrence of `from` to the end of the first occurrence of `to`. */
function rangeFromTo(startIn: Text, from: string, endIn: Text, to: string): Range {
  const range = document.createRange();
  range.setStart(startIn, startIn.data.indexOf(from));
  range.setEnd(endIn, endIn.data.indexOf(to) + to.length);
  return range;
}

describe('messageToMarkdown, whole 2026 assistant message', () => {
  it('converts every block of the observed 2026 structure', () => {
    load(FIXTURE_2026);
    const result = messageToMarkdown(messageById('msg-2026-a1'), { kind: 'whole' });
    const expected = [
      'The reserve price $p_{\\text{reserv}} = m - \\kappa \\cdot I$ is announced before the auction opens.',
      '$$\n\\int_0^1 x^2 \\, dx = \\frac{1}{3}\n$$',
      'Seats start at \\$5 and rise by \\$10 when a \\< b, so the operator `a * b` and the field `snake_case` keep a literal \\* star.',
      '## Steps',
      [
        '3. Collect the **bids** and sort them.',
        '   - ascending order',
        '   - stable ties',
        '     1. first key',
        '     2. second key',
        '4. Publish the [final report](https://example.com/report?a=1&b=2), mention the draft, then *stop*.',
      ].join('\n'),
      '> Bids are binding once **published**.',
      '---',
      '![Revenue over time](https://cdn.example.com/revenue-plot.png)',
      '```python\ndef rank(bids):\n    return sorted(bids)\n\nif bids:\n    print(rank(bids))\n```',
      '```svg\n<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">\n  <circle cx="12" cy="12" r="10" fill="#2b6cb0"/>\n</svg>\n```',
      [
        '| Norm | Meaning \\| note |',
        '| --- | --- |',
        '| $\\Vert x\\Vert _2$ | Euclidean<br>length |',
        '| $a \\vert  b$ | **a** divides \\| b |',
      ].join('\n'),
      '\\# not a heading\\\n\\> not a quote\\\n1\\. not a list\\\n\\- not an item\\\n\\+ not an item either',
    ].join('\n\n');
    expect(result.markdown).toBe(expected);
  });

  it('reports the image sources it referenced', () => {
    load(FIXTURE_2026);
    const result = messageToMarkdown(messageById('msg-2026-a1'), { kind: 'whole' });
    expect(result.imageUrls).toEqual(['https://cdn.example.com/revenue-plot.png']);
  });

  it('ends without trailing blank lines', () => {
    load(FIXTURE_2026);
    const { markdown } = messageToMarkdown(messageById('msg-2026-a1'), { kind: 'whole' });
    expect(markdown).toBe(markdown.trim());
  });
});

describe('math', () => {
  it('takes inline TeX verbatim from the KaTeX annotation', () => {
    const el = assistantMessage(
      '<p>Let <span data-tex="\\frac{\\alpha_1}{\\beta^2} \\le 1" data-display="false"></span> hold.</p>',
    );
    expect(messageToMarkdown(el, { kind: 'whole' }).markdown).toBe(
      'Let $\\frac{\\alpha_1}{\\beta^2} \\le 1$ hold.',
    );
  });

  it('puts display math in a block of its own, even inside a paragraph', () => {
    const el = assistantMessage(
      '<p>Then <span data-tex="\\sum_{i=1}^n x_i = 0" data-display="true"></span> follows.</p>',
    );
    expect(messageToMarkdown(el, { kind: 'whole' }).markdown).toBe(
      'Then\n\n$$\n\\sum_{i=1}^n x_i = 0\n$$\n\nfollows.',
    );
  });

  /**
   * The observed shape of a display formula between paragraphs: a span that says
   * data-math-display="true", with undelimited TeX and KaTeX's display box inside it.
   */
  it('puts a span ChatGPT marks as display math in a block of its own', () => {
    const el = assistantMessage(
      '<p>The curve</p>' +
        '<span data-math-display="true" data-math-source="E:y^2=x^3+c">' +
        '<span data-tex="E:y^2=x^3+c" data-display="true"></span></span>' +
        '<p>is smooth.</p>',
    );
    expect(messageToMarkdown(el, { kind: 'whole' }).markdown).toBe(
      'The curve\n\n$$\nE:y^2=x^3+c\n$$\n\nis smooth.',
    );
  });

  it('takes data-math-display="true" as display math on its own word', () => {
    const el = assistantMessage('<span data-math-display="true" data-math-source="a+b">a+b</span>');
    expect(messageToMarkdown(el, { kind: 'whole' }).markdown).toBe('$$\na+b\n$$');
  });

  it('takes a KaTeX display box inside an undelimited math span as display math', () => {
    const el = assistantMessage(
      '<span data-math-source="a+b"><span data-tex="a+b" data-display="true"></span></span>',
    );
    expect(messageToMarkdown(el, { kind: 'whole' }).markdown).toBe('$$\na+b\n$$');
  });

  it('includes a formula whole when the selection starts in the text and ends inside it', () => {
    const el = assistantMessage(
      '<p>before <span data-tex="\\alpha + \\beta" data-display="false"></span> after</p>',
    );
    const katexEl = el.querySelector('.katex');
    if (katexEl === null) throw new Error('no .katex element was rendered');
    const range = rangeFromTo(textNodeContaining(el, 'before '), 'ore ', textNodeContaining(katexEl, '+'), '+');
    expect(messageToMarkdown(el, { kind: 'range', range }).markdown).toBe('ore $\\alpha + \\beta$');
  });

  it('includes a formula whole when the selection starts inside it', () => {
    const el = assistantMessage(
      '<p>before <span data-tex="\\alpha + \\beta" data-display="false"></span> after</p>',
    );
    const katexEl = el.querySelector('.katex');
    if (katexEl === null) throw new Error('no .katex element was rendered');
    const range = rangeFromTo(textNodeContaining(katexEl, '+'), '+', textNodeContaining(el, ' after'), ' aft');
    expect(messageToMarkdown(el, { kind: 'range', range }).markdown).toBe('$\\alpha + \\beta$ aft');
  });

  it('throws naming the message when a KaTeX element has no TeX annotation', () => {
    const el = assistantMessage('<p>x <span data-tex="\\alpha" data-display="false"></span></p>');
    const annotation = el.querySelector('annotation');
    if (annotation === null) throw new Error('KaTeX produced no annotation element');
    annotation.remove();
    expect(() => messageToMarkdown(el, { kind: 'whole' })).toThrow(
      /^message msg-synthetic: a math element has neither data-math-source nor annotation\[encoding="application\/x-tex"\]/,
    );
  });
});

describe('code blocks', () => {
  it('reads the 2026 CodeMirror viewer, using the header label as the language', () => {
    load(FIXTURE_2026);
    const { markdown } = messageToMarkdown(messageById('msg-2026-a1'), { kind: 'whole' });
    expect(markdown).toContain(
      '```python\ndef rank(bids):\n    return sorted(bids)\n\nif bids:\n    print(rank(bids))\n```',
    );
    expect(markdown).toContain(
      '```svg\n<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">\n  <circle cx="12" cy="12" r="10" fill="#2b6cb0"/>\n</svg>\n```',
    );
  });

  it('reads the 2025 markup, preferring the language-xxx class and falling back to a plain fence', () => {
    load(FIXTURE_2025);
    const { markdown } = messageToMarkdown(messageById('msg-2025-a1'), { kind: 'whole' });
    expect(markdown).toBe(
      [
        'Legacy rendering.',
        '```python\ndef rank(bids):\n    return sorted(bids)\n```',
        '```svg\n<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10">\n  <rect width="10" height="10" fill="#111"/>\n</svg>\n```',
        '```\nplain block, no language\nsecond line\n```',
      ].join('\n\n'),
    );
  });

  it('fences with more backticks than any backtick run that starts a line of the code', () => {
    const el = assistantMessage(
      '<pre class="overflow-visible!"><div class="overflow-y-auto p-4" dir="ltr">' +
        '<code class="whitespace-pre! language-markdown">```js\nlet a = 1;\n```\n</code></div></pre>',
    );
    expect(messageToMarkdown(el, { kind: 'whole' }).markdown).toBe(
      '````markdown\n```js\nlet a = 1;\n```\n````',
    );
  });

  it('keeps only the selected code text', () => {
    load(FIXTURE_2026);
    const message = messageById('msg-2026-a1');
    const code = message.querySelectorAll('pre code')[0];
    if (code === undefined) throw new Error('the fixture has no code block');
    const range = rangeFromTo(
      textNodeContaining(code, '(bids):'),
      '(bids):',
      textNodeContaining(code, ' sorted(bids)'),
      ' sorted',
    );
    expect(messageToMarkdown(message, { kind: 'range', range }).markdown).toBe(
      '```python\n(bids):\n    return sorted\n```',
    );
  });

  it('skips a code block whose selected code text is empty', () => {
    load(FIXTURE_2026);
    const message = messageById('msg-2026-a1');
    const pre = message.querySelectorAll('pre')[0];
    if (pre === undefined) throw new Error('the fixture has no pre element');
    const image = message.querySelector('img');
    if (image === null) throw new Error('the fixture has no img element');
    const range = document.createRange();
    range.setStartBefore(image);
    range.setEnd(textNodeContaining(pre, 'Python'), 'Python'.length);
    const { markdown } = messageToMarkdown(message, { kind: 'range', range });
    expect(markdown).toBe('![Revenue over time](https://cdn.example.com/revenue-plot.png)');
  });
});

describe('tables', () => {
  it('rewrites pipes in TeX so they cannot split a cell', () => {
    load(FIXTURE_2026);
    const { markdown } = messageToMarkdown(messageById('msg-2026-a1'), { kind: 'whole' });
    expect(markdown).toContain(
      [
        '| Norm | Meaning \\| note |',
        '| --- | --- |',
        '| $\\Vert x\\Vert _2$ | Euclidean<br>length |',
        '| $a \\vert  b$ | **a** divides \\| b |',
      ].join('\n'),
    );
  });

  /**
   * A selection inside a table decides which body rows are taken, not how much of a row: a cell cut
   * at the selection boundary would lose the value it carried, and a half row read against the
   * header is misleading.
   */
  it('keeps every body row the selection touches whole, with the header, and drops the rest', () => {
    load(FIXTURE_2026);
    const message = messageById('msg-2026-a1');
    const table = message.querySelector('table');
    if (table === null) throw new Error('the fixture has no table');
    const cellText = textNodeContaining(table, ' divides | b');
    const range = rangeFromTo(cellText, 'divides', cellText, 'divides');
    expect(messageToMarkdown(message, { kind: 'range', range }).markdown).toBe(
      [
        '| Norm | Meaning \\| note |',
        '| --- | --- |',
        '| $a \\vert  b$ | **a** divides \\| b |',
      ].join('\n'),
    );
  });

  it('keeps both body rows whole when the selection runs from one into the other', () => {
    load(FIXTURE_2026);
    const message = messageById('msg-2026-a1');
    const table = message.querySelector('table');
    if (table === null) throw new Error('the fixture has no table');
    const range = rangeFromTo(
      textNodeContaining(table, 'length'),
      'ength',
      textNodeContaining(table, ' divides | b'),
      ' div',
    );
    expect(messageToMarkdown(message, { kind: 'range', range }).markdown).toBe(
      [
        '| Norm | Meaning \\| note |',
        '| --- | --- |',
        '| $\\Vert x\\Vert _2$ | Euclidean<br>length |',
        '| $a \\vert  b$ | **a** divides \\| b |',
      ].join('\n'),
    );
  });
});

describe('lists', () => {
  it('nests lists, respects ol start and indents continuations', () => {
    const el = assistantMessage(
      '<ol start="9"><li><p>first</p><ul><li>inner a</li><li>inner b<ol><li>deep</li></ol></li></ul></li>' +
        '<li>second</li></ol>',
    );
    expect(messageToMarkdown(el, { kind: 'whole' }).markdown).toBe(
      [
        '9. first',
        '   - inner a',
        '   - inner b',
        '     1. deep',
        '10. second',
      ].join('\n'),
    );
  });

  it('keeps only the intersected items and preserves their numbers', () => {
    const el = assistantMessage('<ol><li>alpha</li><li>beta</li><li>gamma</li></ol>');
    const range = rangeFromTo(textNodeContaining(el, 'beta'), 'beta', textNodeContaining(el, 'gamma'), 'gamma');
    expect(messageToMarkdown(el, { kind: 'range', range }).markdown).toBe('2. beta\n3. gamma');
  });
});

describe('inline content', () => {
  it('writes links, drops anchors without href, and brackets destinations that need it', () => {
    const el = assistantMessage(
      '<p><a href="https://example.com/a?b=1">labelled</a>, <a>bare anchor</a>, ' +
        '<a href="https://example.com/a (b)">spaced</a></p>',
    );
    expect(messageToMarkdown(el, { kind: 'whole' }).markdown).toBe(
      '[labelled](https://example.com/a?b=1), bare anchor, [spaced](<https://example.com/a (b)>)',
    );
  });

  it('writes images and collects their sources once each', () => {
    const el = assistantMessage(
      '<p><img src="https://cdn.example.com/a.png" alt="First plot"><img src="https://cdn.example.com/a.png" alt="Again"><img src="https://cdn.example.com/b.png"></p>',
    );
    const result = messageToMarkdown(el, { kind: 'whole' });
    expect(result.markdown).toBe(
      '![First plot](https://cdn.example.com/a.png)![Again](https://cdn.example.com/a.png)![](https://cdn.example.com/b.png)',
    );
    expect(result.imageUrls).toEqual(['https://cdn.example.com/a.png', 'https://cdn.example.com/b.png']);
  });

  it('escapes Markdown punctuation without escaping ordinary punctuation', () => {
    const el = assistantMessage(
      '<p>It costs $5, not $10 (really) &mdash; use a_b, 5*3, [brackets], a \\ b, a ` b and a &lt; b; ' +
        'keep commas, 3.5, 50% and (parens) plain.</p>',
    );
    expect(messageToMarkdown(el, { kind: 'whole' }).markdown).toBe(
      'It costs \\$5, not \\$10 (really) \u2014 use a\\_b, 5\\*3, [brackets\\], a \\\\ b, a \\` b and a \\< b; ' +
        'keep commas, 3.5, 50% and (parens) plain.',
    );
  });

  /**
   * `\[ \u2026 \]` is display math in the renderer, so a literal bracket must not be escaped that way.
   * Escaping the `]` is what makes the prose inert: every Markdown link, image, reference link and
   * link reference definition needs an unescaped `]` to close its label.
   */
  it('escapes the closing bracket of link-like prose and leaves the opening one bare', () => {
    const el = assistantMessage('<p>Use a[i], see [1], [x](y), ![alt](z) and [ref]: w as text.</p>');
    expect(messageToMarkdown(el, { kind: 'whole' }).markdown).toBe(
      'Use a[i\\], see [1\\], [x\\](y), ![alt\\](z) and [ref\\]: w as text.',
    );
  });

  it('writes a bracket inside a link label or an image alt as a character reference', () => {
    const el = assistantMessage(
      '<p><a href="https://example.com/r">see [1]</a> and ' +
        '<img src="https://cdn.example.com/p.png" alt="plot [2]"></p>',
    );
    expect(messageToMarkdown(el, { kind: 'whole' }).markdown).toBe(
      '[see &#91;1\\]](https://example.com/r) and ![plot &#91;2\\]](https://cdn.example.com/p.png)',
    );
  });

  it('keeps a page bracket out of math even when the page also shows a backslash', () => {
    const el = assistantMessage('<p>Write \\[x\\] for display math.</p>');
    expect(messageToMarkdown(el, { kind: 'whole' }).markdown).toBe(
      'Write \\\\[x\\\\\\] for display math.',
    );
  });

  /**
   * The renderer reads `~~` as strikethrough and decodes HTML character references, so text that
   * shows either has to arrive escaped. A bare "&" is not a character reference and stays plain.
   */
  it('escapes tildes and the character references the renderer would decode', () => {
    const el = assistantMessage(
      '<p>Write ~~struck~~ or ~tilde, and the entities &amp;amp; and &amp;#x27; next to Tom &amp; Jerry.</p>',
    );
    expect(messageToMarkdown(el, { kind: 'whole' }).markdown).toBe(
      'Write \\~\\~struck\\~\\~ or \\~tilde, and the entities \\&amp; and \\&#x27; next to Tom & Jerry.',
    );
  });

  it('turns br into a hard break and collapses HTML whitespace', () => {
    const el = assistantMessage('<p>one   two\n  three<br>\n   four</p>');
    expect(messageToMarkdown(el, { kind: 'whole' }).markdown).toBe('one two three\\\nfour');
  });

  it('fences inline code longer than any backtick run inside it, padding when needed', () => {
    const el = assistantMessage('<p>use <code>a ` b</code> and <code>`tick`</code></p>');
    expect(messageToMarkdown(el, { kind: 'whole' }).markdown).toBe('use ``a ` b`` and `` `tick` ``');
  });

  it('skips buttons, svg icons, aria-hidden nodes, screen-reader text, citations and excluded parts', () => {
    const el = assistantMessage(
      '<p>kept<button>Copy</button><svg viewBox="0 0 1 1"><path d="M0 0h1v1H0z"></path></svg>' +
        '<span aria-hidden="true">hidden</span><span class="sr-only">reader only</span>' +
        '<a data-testid="chatgpt-citation" aria-label="example.com">2</a>' +
        '<div aria-label="Sources">example.com</div>' +
        '<span data-markdown-copy="exclude">excluded</span>' +
        '<img class="chat-icon" src="https://cdn.example.com/icon.png" alt="icon">' +
        '<img src="https://cdn.example.com/avatar.png" alt="Profile image"></p>',
    );
    const result = messageToMarkdown(el, { kind: 'whole' });
    expect(result.markdown).toBe('kept');
    expect(result.imageUrls).toEqual([]);
  });

  it('writes an element ChatGPT marks as inline code as a code span', () => {
    const el = assistantMessage('<p>run <span data-markdown-copy="inline-code">a_b * c</span> now</p>');
    expect(messageToMarkdown(el, { kind: 'whole' }).markdown).toBe('run `a_b * c` now');
  });
});

/**
 * The diagram ("widget") ChatGPT draws as an <img> whose src is a URL-encoded
 * `data:image/svg+xml` document, observed on chatgpt.com in 2026-12: the root carries
 * `data-d-component` and the text colour of the theme that drew it, the boxes are 12%-opacity
 * tints, and every label is painted with `fill="currentColor"`.
 */
const WIDGET_SVG = [
  '<svg font-family="ui-sans-serif" font-weight="400" data-d-component="svg" fill="currentColor"',
  ' style="color:rgb(237, 237, 237)" viewBox="0 0 340 150" width="100%"',
  ' xmlns="http://www.w3.org/2000/svg">',
  '<path d="M60 40 L60 105" stroke="#367fcb" stroke-width="1.8" opacity=".6"/>',
  '<rect x="20" y="20" width="80" height="40" fill="#367fcb" fill-opacity=".12" stroke="#367fcb"/>',
  '<text x="60" y="45" font-size="14" fill="currentColor" text-anchor="middle">x = 1</text>',
  '</svg>',
].join('');

/** The same document as the clip has to carry it: no baked theme colour, every label untouched. */
const WIDGET_SVG_CLIPPED = WIDGET_SVG.replace(' style="color:rgb(237, 237, 237)"', '');

/**
 * The same widget whose root `style` is single-quoted and holds a double-quoted font name — the one
 * shape in which the captured document has to keep the delimiter the page used.
 */
const WIDGET_SVG_FONT = [
  '<svg data-d-component="svg" fill="currentColor"',
  ' style=\'color:rgb(237, 237, 237);font-family:"Segoe UI",sans-serif\'',
  ' viewBox="0 0 340 150" width="100%" xmlns="http://www.w3.org/2000/svg">',
  '<text x="60" y="45" fill="currentColor">x = 1</text>',
  '</svg>',
].join('');

/**
 * A payload escaped the way a data-URL encoder escapes one: only the characters a data URL cannot
 * carry are percent-encoded, so the `%` of `width="100%"` stays a bare `%`.
 *
 * That URL is legal and the browser shows the picture — the URL standard's percent-decode step
 * copies a `%` that no two hex digits follow straight through — so the converter has to read it.
 */
function dataUrlEscaped(svg: string): string {
  return svg.replace(/[\s"<>#{}|\\^`]/g, (ch) => {
    const code = ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0');
    return `%${code}`;
  });
}

/** One widget exactly as the page nests it: a bold title, the picture, then its caption. */
function widgetMarkup(src: string): string {
  return (
    '<div data-widget-root>' +
    '<div><strong>Attention</strong></div>' +
    `<div><span><img src="${src}" alt=""></span>Token boundaries</div>` +
    '</div>'
  );
}

/** A canvas whose readout is decided by the test: a data URL, or the SecurityError of a taint. */
function canvasIn(host: Element, readout: { dataUrl: string } | { throws: string }): Element {
  const canvas = document.createElement('canvas');
  Object.defineProperty(canvas, 'toDataURL', {
    value: (type: string) => {
      if ('throws' in readout) throw new Error(readout.throws);
      if (type !== 'image/png') throw new Error(`unexpected image type ${type}`);
      return readout.dataUrl;
    },
  });
  host.append(canvas);
  return canvas;
}

/** jsdom has no layout, so an `<svg>` that is meant to have a rendered box must state it. */
function withRenderedBox(el: Element, box: { width: number; height: number }): void {
  Object.defineProperty(el, 'getBoundingClientRect', {
    value: () => ({ width: box.width, height: box.height, top: 0, left: 0, right: box.width, bottom: box.height }),
  });
}

describe('visuals', () => {
  it('splits a widget into its title, the SVG without the baked theme colour, and its caption', () => {
    const el = assistantMessage(widgetMarkup(`data:image/svg+xml;charset=utf-8,${encodeURIComponent(WIDGET_SVG)}`));
    const result = messageToMarkdown(el, { kind: 'whole' });
    expect(result.markdown).toBe(
      ['**Attention**', `\`\`\`svg\n${WIDGET_SVG_CLIPPED}\n\`\`\``, 'Token boundaries'].join('\n\n'),
    );
    // The colour ChatGPT baked in is gone; the labels still take the colour of the page.
    expect(result.markdown).not.toContain('rgb(237, 237, 237)');
    expect(result.markdown).toContain('fill="currentColor"');
    expect(result.imageUrls).toEqual([]);
    expect(result.unreadableVisuals).toBe(0);
  });

  it('reads the base64 form of the same data URL', () => {
    const el = assistantMessage(widgetMarkup(`data:image/svg+xml;base64,${btoa(WIDGET_SVG)}`));
    expect(messageToMarkdown(el, { kind: 'whole' }).markdown).toContain(
      `\`\`\`svg\n${WIDGET_SVG_CLIPPED}\n\`\`\``,
    );
  });

  /**
   * The user's bug in the form the page actually serves it: an encoder that escapes only what a
   * data URL cannot carry leaves the `%` of `width="100%"` bare. decodeURIComponent rejects that
   * whole payload, which used to drop the widget back to a plain `<img>` with ChatGPT's dark theme
   * colour still baked into it.
   */
  it('reads a payload whose only bare % comes from a percentage length', () => {
    const src = `data:image/svg+xml;charset=utf-8,${dataUrlEscaped(WIDGET_SVG)}`;
    expect(src).toContain('100%%22');
    const result = messageToMarkdown(assistantMessage(widgetMarkup(src)), { kind: 'whole' });
    expect(result.markdown).toBe(
      ['**Attention**', `\`\`\`svg\n${WIDGET_SVG_CLIPPED}\n\`\`\``, 'Token boundaries'].join('\n\n'),
    );
    expect(result.imageUrls).toEqual([]);
  });

  /** A `style` the page wrote with single quotes keeps them: its value holds a double quote. */
  it('keeps the quote character of a root style it rewrites', () => {
    const src = `data:image/svg+xml;charset=utf-8,${dataUrlEscaped(WIDGET_SVG_FONT)}`;
    const { markdown } = messageToMarkdown(assistantMessage(widgetMarkup(src)), { kind: 'whole' });
    expect(markdown).toContain('style=\'font-family:"Segoe UI",sans-serif\'');
    expect(markdown).not.toContain('rgb(237, 237, 237)');
    expect(markdown).not.toContain('style="font-family');
  });

  it('keeps an SVG that is not one of ChatGPT’s components exactly as it came', () => {
    const plain = '<svg viewBox="0 0 10 10" style="color:rgb(1, 2, 3)"><rect width="10" height="10"/></svg>';
    const el = assistantMessage(
      `<p>before</p><div><img src="data:image/svg+xml;charset=utf-8,${encodeURIComponent(plain)}"></div>`,
    );
    expect(messageToMarkdown(el, { kind: 'whole' }).markdown).toBe(
      `before\n\n\`\`\`svg\n${plain}\n\`\`\``,
    );
  });

  it('leaves a data URL it cannot decode as a picture of its own', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const src = 'data:image/svg+xml;charset=utf-8,%E0%A4%A';
    const el = assistantMessage(`<div><img src="${src}" alt="broken"></div>`);
    const result = messageToMarkdown(el, { kind: 'whole' });
    expect(result.markdown).toBe(`![broken](${src})`);
    expect(result.imageUrls).toEqual([src]);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it('takes an inline svg ChatGPT marks as its own component as content', () => {
    const el = assistantMessage(
      '<div><svg data-d-component="svg" style="color:rgb(237, 237, 237)" viewBox="0 0 80 60">' +
        '<text fill="currentColor">x = 1</text></svg></div>',
    );
    expect(messageToMarkdown(el, { kind: 'whole' }).markdown).toBe(
      [
        '```svg',
        '<svg xmlns="http://www.w3.org/2000/svg" data-d-component="svg" viewBox="0 0 80 60">' +
          '<text fill="currentColor">x = 1</text></svg>',
        '```',
      ].join('\n'),
    );
  });

  /**
   * The user's bug: ChatGPT draws a flow chart of its own out of boxes, with a small arrow icon
   * (`data-d-component="icon"`) between the steps. Each arrow came out as an SVG block of its own,
   * with a source view, as if it were a diagram.
   */
  it('keeps an icon ChatGPT puts in its reply as a small picture where it stood, not as a diagram', () => {
    const arrow =
      '<svg xmlns="http://www.w3.org/2000/svg" width="1em" height="1em" viewBox="0 0 24 24" fill="currentColor"' +
      ' data-d-component="icon"><path d="M12 18 6 12h12z"/></svg>';
    const el = assistantMessage(
      `<div><p>Incident raw pixels</p></div><div>${arrow}</div><div><p>Concatenate</p></div><p>then ${arrow} fuse</p>`,
    );
    const picture = `![](data:image/svg+xml;charset=utf-8,${encodeURIComponent(arrow)})`;
    expect(messageToMarkdown(el, { kind: 'whole' }).markdown).toBe(
      ['Incident raw pixels', picture, 'Concatenate', `then ${picture} fuse`].join('\n\n'),
    );
  });

  /**
   * The same arrows in the shape ChatGPT draws such a chart in (seen 2026-12): a `card` holding a
   * `grid` of columns and a `row`, each step a `box`, the arrows `icon`s straight inside a box between
   * its paragraphs or in a box of their own, and a plus between the two boxes of the row. The text
   * here is neutral; the components and their nesting are the observed ones.
   */
  /** The pieces of a ChatGPT card (seen 2026-12), with synthetic text. */
  const icon = (d: string): string =>
    `<svg width="1em" height="1em" viewBox="0 0 24 24" fill="currentColor" data-d-component="icon" style="font-size: 16px;"><path d="${d}"></path></svg>`;
  const DOWN = 'M12 18 6 12h12z';
  const PLUS = 'M11 5h2v14h-2zM5 11h14v2H5z';
  const cardMath = (tex: string): string =>
    '<span data-d-component="math" dir="ltr"><span class="katex"><span class="katex-mathml"><math><semantics><mrow><mi>x</mi></mrow>' +
    `<annotation encoding="application/x-tex">${tex}</annotation></semantics></math></span>` +
    '<span class="katex-html" aria-hidden="true">x</span></span></span>';
  const cardText = (inner: string): string => `<p data-d-text-flow="" data-d-component="text">${inner}</p>`;
  const cardStrong = (inner: string): string => cardText(`<span data-d-component="text" data-d-inline=""><strong>${inner}</strong></span>`);
  const gridItem = (inner: string): string => `<div data-d-component="grid-item" data-d-direction="col" data-d-variant="transparent">${inner}</div>`;
  /** As saved: the namespace an `<img>` needs, and the root style as the colour stripping writes it. */
  const iconPicture = (d: string): string =>
    `![](data:image/svg+xml;charset=utf-8,${encodeURIComponent(
      `<svg xmlns="http://www.w3.org/2000/svg" width="1em" height="1em" viewBox="0 0 24 24" fill="currentColor" data-d-component="icon" style="font-size: 16px"><path d="${d}"/></svg>`,
    )})`;

  it('writes a ChatGPT card as nested fenced divs, its icons small pictures in reading order', () => {
    const box = (inner: string): string => `<div data-d-align="center" data-d-component="box" data-d-direction="col">${inner}</div>`;
    const el = assistantMessage(
      '<div data-d-component="card" data-d-direction="col"><div data-d-component="grid">' +
        gridItem(box(cardText('Source A') + cardText(cardMath('a\\in\\mathbb R^{4}')) + icon(DOWN) + cardText('Step A') + icon(DOWN) + cardStrong('4 values'))) +
        gridItem(box(cardText('Source B') + icon(DOWN) + cardStrong('2 values'))) +
        `</div>${box(icon(DOWN))}${box(cardText(`Join ${cardMath('4+2=6')}`))}` +
        `<div data-d-align="center" data-d-component="row" data-d-direction="row">${box(cardText('Left') + cardStrong('4'))}${icon(PLUS)}${box(cardText('Right') + cardStrong('2'))}</div>` +
        '</div>',
    );
    const down = iconPicture(DOWN);
    expect(messageToMarkdown(el, { kind: 'whole' }).markdown).toBe(
      [
        '::::: {.card}',
        ':::: {.grid}',
        '::: {.box .center}',
        ['Source A', '$a\\in\\mathbb R^{4}$', down, 'Step A', down, '**4 values**'].join('\n\n'),
        ':::',
        '',
        '::: {.box .center}',
        ['Source B', down, '**2 values**'].join('\n\n'),
        ':::',
        '::::',
        '',
        '::: {.box .center}',
        down,
        ':::',
        '',
        '::: {.box .center}',
        'Join $4+2=6$',
        ':::',
        '',
        ':::: {.row .center}',
        '::: {.box .center}',
        'Left\n\n**4**',
        ':::',
        '',
        iconPicture(PLUS),
        '',
        '::: {.box .center}',
        'Right\n\n**2**',
        ':::',
        '::::',
        ':::::',
      ].join('\n'),
    );
  });

  it("keeps a card's columns, frames, shading and painted box", () => {
    const framed = (inner: string): string =>
      `<div data-d-align="center" data-d-auto-spacing="" data-d-component="box" data-d-direction="col" data-d-has-border="" style="border: 1px solid var(--color-border); padding-block: calc(var(--spacing, 0.25rem) * 2);">${inner}</div>`;
    const shaded = (inner: string): string =>
      `<div data-d-align="center" data-d-component="box" data-d-direction="col" style="--smoothing-background-color: var(--color-surface-secondary); background-color: var(--color-surface-secondary);">${inner}</div>`;
    const grid = (inner: string): string =>
      `<div data-d-component="grid" style="row-gap: calc(var(--spacing, 0.25rem) * 4); grid-template-columns: repeat(2, minmax(0px, 1fr));">${inner}</div>`;
    const el = assistantMessage(
      '<div data-d-component="card" data-d-direction="col" data-d-has-border="" data-d-variant="default" style="--smoothing-background-color: var(--color-surface-elevated); border: 1px solid var(--color-border); background-color: var(--color-surface-elevated);">' +
        grid(gridItem(framed(cardText('North input') + cardStrong('8 channels'))) + gridItem(framed(cardText('South input') + cardStrong('8 channels')))) +
        grid(gridItem(shaded(cardText('North head') + cardText(`Linear ${cardMath('8\\rightarrow1')}`))) + gridItem(shaded(cardText('Merge both inputs')))) +
        `<div data-d-align="center" data-d-component="box" data-d-direction="col">${icon(DOWN)}</div>` +
        framed('Add both scores') +
        '<div data-d-align="center" data-d-component="box" data-d-direction="col" data-theme="dark" style="--smoothing-background-color: #15803d; background-color: rgb(21, 128, 61);">' +
        `${cardText('Sigmoid')}${cardStrong('Final probability')}<p data-d-component="text">${cardMath('16\\times16')}</p></div>` +
        '</div>',
    );
    expect(messageToMarkdown(el, { kind: 'whole' }).markdown).toBe(
      [
        '::::: {.card .border}',
        ':::: {.grid columns=2}',
        '::: {.box .border .center}\nNorth input\n\n**8 channels**\n:::',
        '',
        '::: {.box .border .center}\nSouth input\n\n**8 channels**\n:::',
        '::::',
        '',
        ':::: {.grid columns=2}',
        '::: {.box .surface .center}\nNorth head\n\nLinear $8\\rightarrow1$\n:::',
        '',
        '::: {.box .surface .center}\nMerge both inputs\n:::',
        '::::',
        '',
        `::: {.box .center}\n${iconPicture(DOWN)}\n:::`,
        '',
        '::: {.box .border .center}\nAdd both scores\n:::',
        '',
        '::: {.box .center .dark fill="#15803d"}\nSigmoid\n\n**Final probability**\n\n$16\\times16$\n:::',
        ':::::',
      ].join('\n'),
    );
  });

  it('paints a box only in a colour it can keep, and keeps a grid item that is more than one box', () => {
    const box = (style: string, inner: string): string => `<div data-d-component="box" style="${style}">${inner}</div>`;
    const el = assistantMessage(
      '<div data-d-component="card">' +
        box('background-color: rgba(37, 99, 235, 0.5)', cardText('see-through')) +
        box('background-color: #2563EB', cardText('hex')) +
        box('background-color: var(--color-accent-blue)', cardText('theme')) +
        '<div data-d-component="grid">' +
        `<div data-d-component="grid-item" data-d-has-border="">${box('', cardText('framed item'))}</div>` +
        gridItem(box('', cardText('one')) + box('', cardText('two'))) +
        '</div></div>',
    );
    expect(messageToMarkdown(el, { kind: 'whole' }).markdown).toBe(
      [
        ':::::: {.card}',
        '::: {.box}\nsee-through\n:::',
        '',
        '::: {.box fill="#2563eb"}\nhex\n:::',
        '',
        '::: {.box}\ntheme\n:::',
        '',
        '::::: {.grid}',
        ':::: {.box .border}\n::: {.box}\nframed item\n:::\n::::',
        '',
        ':::: {.box}\n::: {.box}\none\n:::\n\n::: {.box}\ntwo\n:::\n::::',
        ':::::',
        '::::::',
      ].join('\n'),
    );
  });

  it('escapes prose that would open or close a card', () => {
    const el = assistantMessage('<p>::: {.box}</p><p>:::</p><p>::not a fence</p>');
    expect(messageToMarkdown(el, { kind: 'whole' }).markdown).toBe('\\::: {.box}\n\n\\:::\n\n::not a fence');
  });

  it('takes an unmarked inline svg as content once its rendered box is big enough', () => {
    const el = assistantMessage('<div><svg viewBox="0 0 80 60"><rect width="80" height="60"/></svg></div>');
    const svg = el.querySelector('svg');
    if (svg === null) throw new Error('the synthetic body holds no svg');
    withRenderedBox(svg, { width: 64, height: 48 });
    expect(messageToMarkdown(el, { kind: 'whole' }).markdown).toContain('```svg');
  });

  it('still skips an icon-sized svg, in prose and on its own', () => {
    const el = assistantMessage(
      '<p>kept <svg viewBox="0 0 16 16"><path d="M0 0h16v16H0z"></path></svg></p>' +
        '<div><svg viewBox="0 0 24 24"><title>icon</title></svg></div>',
    );
    const small = el.querySelectorAll('svg')[0];
    if (small === undefined) throw new Error('the synthetic body holds no svg');
    withRenderedBox(small, { width: 63, height: 48 });
    expect(messageToMarkdown(el, { kind: 'whole' }).markdown).toBe('kept');
  });

  /**
   * An element with no layout box at all reports 0x0 for an icon and for a diagram alike — a
   * message ChatGPT has folded away off-screen, which `listMessages` converts along with the rest.
   * The geometry the document declares decides then, so a diagram is not mistaken for an icon.
   */
  it('reads the declared geometry of an svg that has no layout box', () => {
    const el = assistantMessage(
      '<div><svg viewBox="0 0 340 150" width="100%"><rect width="340" height="150"/></svg></div>' +
        '<div><svg width="16" height="16" viewBox="0 0 340 150"><path d="M0 0h16v16H0z"></path></svg></div>' +
        '<p>after</p>',
    );
    const { markdown } = messageToMarkdown(el, { kind: 'whole' });
    // The first svg is content: its viewBox is the only geometry it states.
    expect(markdown).toContain('```svg');
    // The second states 16x16 in its own attributes, so it stays an icon however big its viewBox is.
    expect(markdown).not.toContain('M0 0h16v16H0z');
    expect(markdown.endsWith('after')).toBe(true);
  });

  it('writes a canvas as a PNG block and counts one it cannot read', () => {
    const el = assistantMessage('<div data-chart></div><div data-chart></div><p>after</p>');
    const hosts = el.querySelectorAll('[data-chart]');
    const first = hosts[0];
    const second = hosts[1];
    if (first === undefined || second === undefined) throw new Error('the synthetic body holds no canvas host');
    canvasIn(first, { dataUrl: 'data:image/png;base64,AAAA' });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    canvasIn(second, { throws: 'SecurityError: tainted canvases may not be exported' });
    const result = messageToMarkdown(el, { kind: 'whole' });
    expect(result.markdown).toBe('![chart](data:image/png;base64,AAAA)\n\nafter');
    expect(result.unreadableVisuals).toBe(1);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it('skips a citation chip with its favicon, and keeps a link that merely holds an icon', () => {
    const el = assistantMessage(
      '<p>Ask the maintainers of ' +
        '<span class="chip"><img src="https://www.google.com/s2/favicons?domain=https://github.com&amp;sz=32">GitHub</span>' +
        ' before you file it. See ' +
        '<a href="https://example.com/r"><img class="site-icon" src="https://cdn.example.com/dot.png">the report</a>' +
        ' and <a href="https://example.com/s"><img src="https://cdn.example.com/badge.png" alt="badge">the source</a>.</p>',
    );
    const result = messageToMarkdown(el, { kind: 'whole' });
    expect(result.markdown).toBe(
      'Ask the maintainers of before you file it. See [the report](https://example.com/r) and ' +
        '[![badge](https://cdn.example.com/badge.png)the source](https://example.com/s).',
    );
    expect(result.imageUrls).toEqual(['https://cdn.example.com/badge.png']);
  });

  it('skips a favicon chip ChatGPT draws with faviconV2 or a favicon path', () => {
    for (const src of [
      'https://t2.gstatic.com/faviconV2?client=chrome&url=https://github.com',
      'https://github.com/favicon.ico',
    ]) {
      const el = assistantMessage(`<p>see <a href="https://github.com"><img src="${src}">GitHub</a> now</p>`);
      expect(messageToMarkdown(el, { kind: 'whole' }).markdown).toBe('see now');
    }
  });

  /**
   * "favicon" in a URL means the icon file itself. A folder of that name can hold real pictures, and
   * a picture of the message is never page furniture.
   */
  it('keeps a picture that merely sits in a folder called favicon', () => {
    const src = 'https://cdn.example.com/favicon/hero-chart.png';
    const el = assistantMessage(`<div><img src="${src}" alt="Chart"></div>`);
    const result = messageToMarkdown(el, { kind: 'whole' });
    expect(result.markdown).toBe(`![Chart](${src})`);
    expect(result.imageUrls).toEqual([src]);
  });

  it('skips a favicon a site serves from a query parameter', () => {
    const el = assistantMessage(
      '<p>see <a href="https://github.com"><img src="https://x.test/icon?favicon=github.com">GitHub</a> now</p>',
    );
    expect(messageToMarkdown(el, { kind: 'whole' }).markdown).toBe('see now');
  });

  it('keeps the element around a chip when the chip itself is the smaller wrapper', () => {
    const el = assistantMessage(
      '<p><a href="https://example.com/r">The report ' +
        '<span><img src="https://www.google.com/s2/favicons?domain=https://github.com">GitHub</span>' +
        ' names the fix</a></p>',
    );
    expect(messageToMarkdown(el, { kind: 'whole' }).markdown).toBe(
      '[The report names the fix](https://example.com/r)',
    );
  });

  it('never drops something bigger than a chip', () => {
    const el = assistantMessage(
      '<div><span><img src="https://www.google.com/s2/favicons?domain=https://github.com">' +
        'A paragraph of prose that is far longer than any citation chip ChatGPT draws around a favicon.' +
        '</span></div>',
    );
    expect(messageToMarkdown(el, { kind: 'whole' }).markdown).toBe(
      'A paragraph of prose that is far longer than any citation chip ChatGPT draws around a favicon.',
    );
  });

  it('keeps a picture inside a table cell inline, where a fence cannot go', () => {
    const el = assistantMessage(
      '<table><thead><tr><th>Shape</th></tr></thead><tbody><tr><td>' +
        `<img src="data:image/svg+xml;charset=utf-8,${encodeURIComponent(WIDGET_SVG)}" alt="widget">` +
        '</td></tr></tbody></table>',
    );
    const { markdown } = messageToMarkdown(el, { kind: 'whole' });
    expect(markdown).toContain('| ![widget](data:image/svg+xml;charset=utf-8,');
    expect(markdown.split('\n')).toHaveLength(3);
    expect(markdown).not.toContain('```');
    expect(markdown).not.toContain('rgb(237, 237, 237)');
  });
});

describe('messageParts', () => {
  it('lists the blocks of a reply, a widget container whole and list items one by one', () => {
    load(FIXTURE_2026);
    const message = messageById('msg-2026-a1');
    const parts = messageParts(message);
    expect(parts.map((part) => part.tagName.toLowerCase())).toEqual([
      'p', 'span', 'p', 'h2', 'li', 'li', 'blockquote', 'hr', 'p', 'pre', 'pre', 'div', 'p',
    ]);
    // The two list items are the items of the fixture's <ol>, not the list element itself.
    const items = parts.filter((part) => part.tagName.toLowerCase() === 'li');
    expect(items.every((item) => item.parentElement?.tagName.toLowerCase() === 'ol')).toBe(true);
  });

  it('counts a widget container as one part and leaves empty chrome out', () => {
    const el = assistantMessage(
      `${widgetMarkup('data:image/svg+xml;charset=utf-8,%3Csvg%3E%3C/svg%3E')}<div></div><p>after</p>`,
    );
    const parts = messageParts(el);
    expect(parts.map((part) => part.getAttribute('data-widget-root') === '' ? 'widget' : part.tagName.toLowerCase())).toEqual([
      'widget',
      'p',
    ]);
  });

  it('counts a user turn as its prompt', () => {
    load(FIXTURE_USER);
    const parts = messageParts(messageById('msg-user-1'));
    expect(parts).toHaveLength(1);
    expect(parts[0]?.className).toBe('whitespace-pre-wrap');
  });

  /**
   * A prompt bubble ChatGPT has emptied — it clears one while the turn is being edited — is not a
   * part: ticking it would send a clip with nothing in it.
   */
  it('leaves an empty prompt bubble out', () => {
    document.body.innerHTML =
      '<div data-message-author-role="user" data-message-id="msg-user-empty" dir="auto">' +
      '<div class="whitespace-pre-wrap">   \n </div></div>';
    expect(messageParts(messageById('msg-user-empty'))).toEqual([]);
  });
});

describe('the 2026-12 reply layout', () => {
  /** The `data-d-component` of each part, which names the kind of block it is. */
  function componentsOf(parts: Element[]): (string | null)[] {
    return parts.map((part) => part.getAttribute('data-d-component'));
  }

  /**
   * The blocks sit four wrappers below the body, and the outermost wrapper is the body's only
   * child: a reply in this layout must still offer each block on its own, as every other reply does.
   */
  it('lists the blocks inside the layout response, a diagram box whole', () => {
    load(FIXTURE_LAYOUT);
    const parts = messageParts(messageById('a-1201'));
    expect(componentsOf(parts)).toEqual(['text', 'title', 'text', 'math', 'box', 'table', 'text']);
  });

  it('converts only the chosen blocks of the layout', () => {
    load(FIXTURE_LAYOUT);
    const message = messageById('a-1201');
    const parts = messageParts(message);
    const chosen = parts.filter((part) => {
      const component = part.getAttribute('data-d-component');
      return component === 'math' || component === 'table';
    });
    const last = parts.at(-1);
    if (chosen.length !== 2 || last === undefined) throw new Error('the fixture lost a part');
    expect(messageToMarkdown(message, { kind: 'parts', parts: [last, ...chosen] }).markdown).toBe(
      [
        '$$\np_i \\le v_i - \\kappa\n$$',
        '| Bidder | Payment |\n| --- | --- |\n| first | $p_1$ |',
        'That settles it.',
      ].join('\n\n'),
    );
  });
});

describe('the parts scope', () => {
  it('converts only the chosen parts, in document order', () => {
    load(FIXTURE_2026);
    const message = messageById('msg-2026-a1');
    const parts = messageParts(message);
    const heading = parts.find((part) => part.tagName.toLowerCase() === 'h2');
    const quote = parts.find((part) => part.tagName.toLowerCase() === 'blockquote');
    if (heading === undefined || quote === undefined) throw new Error('the fixture lost a part');
    expect(messageToMarkdown(message, { kind: 'parts', parts: [quote, heading] }).markdown).toBe(
      '## Steps\n\n> Bids are binding once **published**.',
    );
  });

  it('regroups chosen list items into one list with the numbers the page showed', () => {
    load(FIXTURE_2026);
    const message = messageById('msg-2026-a1');
    const items = messageParts(message).filter((part) => part.tagName.toLowerCase() === 'li');
    const second = items[1];
    if (second === undefined) throw new Error('the fixture has fewer than two list items');
    expect(messageToMarkdown(message, { kind: 'parts', parts: [second] }).markdown).toBe(
      '4. Publish the [final report](https://example.com/report?a=1&b=2), mention the draft, then *stop*.',
    );
    expect(messageToMarkdown(message, { kind: 'parts', parts: items }).markdown).toBe(
      [
        '3. Collect the **bids** and sort them.',
        '   - ascending order',
        '   - stable ties',
        '     1. first key',
        '     2. second key',
        '4. Publish the [final report](https://example.com/report?a=1&b=2), mention the draft, then *stop*.',
      ].join('\n'),
    );
  });

  it('takes a table, a code block and a picture whole', () => {
    load(FIXTURE_2026);
    const message = messageById('msg-2026-a1');
    const parts = messageParts(message);
    const table = parts.find((part) => part.querySelector('table') !== null);
    const code = parts.find((part) => part.tagName.toLowerCase() === 'pre');
    const picture = parts.find((part) => part.querySelector('img') !== null);
    if (table === undefined || code === undefined || picture === undefined) {
      throw new Error('the fixture lost a part');
    }
    expect(messageToMarkdown(message, { kind: 'parts', parts: [picture, code, table] }).markdown).toBe(
      [
        '![Revenue over time](https://cdn.example.com/revenue-plot.png)',
        '```python\ndef rank(bids):\n    return sorted(bids)\n\nif bids:\n    print(rank(bids))\n```',
        [
          '| Norm | Meaning \\| note |',
          '| --- | --- |',
          '| $\\Vert x\\Vert _2$ | Euclidean<br>length |',
          '| $a \\vert  b$ | **a** divides \\| b |',
        ].join('\n'),
      ].join('\n\n'),
    );
  });

  it('converts the whole prompt of a user turn', () => {
    load(FIXTURE_USER);
    const message = messageById('msg-user-1');
    const parts = messageParts(message);
    expect(messageToMarkdown(message, { kind: 'parts', parts }).markdown).toBe(
      messageToMarkdown(message, { kind: 'whole' }).markdown,
    );
  });
});

describe('user messages', () => {
  it('emits the prompt verbatim, without Markdown escaping', () => {
    load(FIXTURE_USER);
    const message = messageById('msg-user-1');
    expect(messageRole(message)).toBe('user');
    expect(messageToMarkdown(message, { kind: 'whole' }).markdown).toBe(
      'Compute $x_1 * 2$ for the list below.\nKeep **the stars** and the _underscores_ literal.\n  Indented line with   runs of spaces.',
    );
  });

  it('emits only the selected substring of the prompt', () => {
    load(FIXTURE_USER);
    const message = messageById('msg-user-1');
    const prompt = textNodeContaining(message, 'Compute');
    const range = rangeFromTo(prompt, '$x_1', prompt, 'the list');
    expect(messageToMarkdown(message, { kind: 'range', range }).markdown).toBe('$x_1 * 2$ for the list');
  });
});

describe('selections across messages', () => {
  it('finds both messages and converts each to its selected part', () => {
    load(FIXTURE_CONVERSATION);
    const user = messageById('msg-conv-user');
    const assistant = messageById('msg-conv-assistant');
    const range = rangeFromTo(
      textNodeContaining(user, 'What is'),
      'reserve',
      textNodeContaining(assistant, 'The seller announces'),
      'announces',
    );
    expect(messagesInRange(range)).toEqual([user, assistant]);
    expect(messageToMarkdown(user, { kind: 'range', range }).markdown).toBe('reserve price?');
    expect(messageToMarkdown(assistant, { kind: 'range', range }).markdown).toBe(
      'It is $m - \\kappa I$ for every bidder.\n\nThe seller announces',
    );
  });
});

describe('the 2026-10 search-unit markup', () => {
  it('finds both units, reads their role and id from the unit attributes', () => {
    load(FIXTURE_UNIT);
    const units = findMessageElements(document);
    expect(units.map((el) => messageIdOf(el))).toEqual(['u-991', 'a-992']);
    expect(units.map((el) => messageRole(el))).toEqual(['user', 'assistant']);
  });

  /** The overlay's hover button finds its message this way, so it has to know this markup too. */
  it('finds the message a node sits in, whichever markup it uses', () => {
    load(FIXTURE_UNIT);
    const prompt = textNodeContaining(document.body, 'Show me the norm');
    const found = messageElementAt(prompt);
    if (found === null) throw new Error('the prompt text is not inside a message');
    expect(messageIdOf(found)).toBe('u-991');
    expect(messageElementAt(document.body)).toBeNull();
  });

  it('converts every body of the reply, in order', () => {
    load(FIXTURE_UNIT);
    const result = messageToMarkdown(messageById('a-992'), { kind: 'whole' });
    expect(result.markdown).toBe(
      [
        'The bound $\\|x\\|_2 \\le 1$ holds, as shown here:',
        '$$\n\\sum_{i=1}^n x_i^2 \\le 1\n$$',
        'See for details.',
        '```python\nfor x in bids:\n    print(x)\n```',
        'and the CodeMirror variant:',
        '```javascript\nconst a = 1;\n\nconsole.log(a);\n```',
        '![Chart of bids](https://cdn.example.com/chart.png)',
      ].join('\n\n'),
    );
    expect(result.imageUrls).toEqual(['https://cdn.example.com/chart.png']);
  });

  it('reads the prompt of a user unit', () => {
    load(FIXTURE_UNIT);
    expect(messageToMarkdown(messageById('u-991'), { kind: 'whole' }).markdown).toBe(
      'Show me the norm and the loop.',
    );
  });

  it('prefers a data-language attribute over the header label', () => {
    const el = assistantMessage(
      '<div data-code-block><div data-code-block-controls><span>Copy</span><span>typescript</span></div>' +
        '<div class="cm-editor"><div class="cm-content" data-language="TSX">' +
        '<div class="cm-line">const a = 1;</div></div></div></div>',
    );
    expect(messageToMarkdown(el, { kind: 'whole' }).markdown).toBe('```tsx\nconst a = 1;\n```');
  });

  it('takes raw TeX from data-math-source on an inner element and strips one delimiter pair', () => {
    const el = assistantMessage(
      '<p>see <span data-d-component="math"><span data-math-source="$ x^2 $">x²</span></span> now</p>',
    );
    expect(messageToMarkdown(el, { kind: 'whole' }).markdown).toBe('see $x^2$ now');
  });

  it('treats an undelimited data-math-source on a div as display math', () => {
    const el = assistantMessage('<div data-math-source="E = mc^2">E = mc2</div>');
    expect(messageToMarkdown(el, { kind: 'whole' }).markdown).toBe('$$\nE = mc^2\n$$');
  });
});

describe('message identity and failures', () => {
  it('throws when the assistant body is missing', () => {
    document.body.innerHTML =
      '<div data-message-author-role="assistant" data-message-id="msg-bodyless">' +
      '<div class="flex w-full flex-col gap-1"></div></div>';
    expect(() => messageToMarkdown(messageById('msg-bodyless'), { kind: 'whole' })).toThrow(
      'message msg-bodyless: no ".markdown, [data-markdown-text-style]" body element found',
    );
  });

  it('throws when the message id or the role is missing', () => {
    document.body.innerHTML = '<div data-message-author-role="tool"></div>';
    const el = document.body.children[0];
    if (el === undefined) throw new Error('no element was created');
    expect(() => messageIdOf(el)).toThrow(
      'message element has neither data-message-id nor data-chatgpt-search-message-ids',
    );
    expect(() => messageRole(el)).toThrow('expected "assistant" or "user"');
  });
});
