/**
 * The four fake chatgpt.com pages the end-to-end suite serves (see ./extensionRun.ts), and the
 * pictures they load.
 *
 * All hold synthetic text in the markup ChatGPT actually ships. The third, in ChatGPT's dark theme,
 * holds a diagram widget, a citation chip and a picture from another site (see `WIDGET_PAGE`). The
 * fourth holds a classic reply and a reply in the 2026-12 block layout (see `LAYOUT_PAGE`).
 * Of the other two, one is in the legacy shape
 * (`data-message-author-role` turns with `.markdown.prose` bodies, KaTeX markup, the 2026-Jul
 * CodeMirror code viewer whose line breaks are `<br>`, a 2025 highlight.js code block and the
 * `TyagGW_table*` table wrappers) and one in the shape ChatGPT moved to around 2026-10
 * (`data-chatgpt-search-unit-key` units, `[data-markdown-text-style]` bodies, `data-math-source`
 * math and `[data-code-block]` code).
 *
 * The math markup is produced by the KaTeX the extension itself bundles, so the
 * `annotation[encoding="application/x-tex"]` the capture step reads is the real one. Every TeX
 * string and every code body is exported next to the page, because the suite asserts that what
 * arrives in the editor is exactly this text.
 */

import katex from 'katex';

export type ChatPage = {
  /** The URL the suite navigates to; the route handler answers it with `html`. */
  url: string;
  /** <title> of the page, which the content script reports as the conversation title. */
  title: string;
  html: string;
};

/** A picture one of the pages loads, answered from memory like the pages themselves. */
export type PageAsset = { url: string; contentType: string; body: Buffer };

/** The paragraph the selection test starts inside, and the words it starts at. */
export const LEGACY_PARAGRAPH_ID = 'cde-first-paragraph';
export const LEGACY_SELECTION_WORD = 'reserve price';

export const LEGACY_INLINE_TEX = 'p_{\\text{reserv}} = m - \\kappa \\cdot I';
export const LEGACY_DISPLAY_TEX = '\\int_0^1 x^2 \\, dx = \\frac{1}{3}';
/** Math in a table cell; the capture step rewrites the pipes of `\|` before it reaches Markdown. */
const LEGACY_TABLE_TEX = '\\|x\\|_2';

/** The SVG the assistant shows in a code block: no `xmlns`, exactly as ChatGPT prints it. */
export const LEGACY_SVG_SOURCE = [
  '<svg viewBox="0 0 120 80" width="120" height="80">',
  '  <rect x="0" y="0" width="120" height="80" fill="#eef2ff"/>',
  '  <circle cx="40" cy="40" r="24" fill="#2b6cb0"/>',
  '  <text x="74" y="45" font-size="12" fill="#1a202c">bid</text>',
  '</svg>',
].join('\n');

export const LEGACY_PYTHON_CODE = ['def rank(bids):', '    return sorted(bids)'].join('\n');

export const UNIT_INLINE_TEX = 'E = \\tfrac{1}{2} I \\omega^2';
export const UNIT_DISPLAY_TEX = 'E_{\\text{tot}} = \\frac{1}{2} I \\omega^2 + m g h';
export const UNIT_PYTHON_CODE = [
  'def energy(inertia, omega):',
  '    return 0.5 * inertia * omega**2',
].join('\n');

const LEGACY_USER_MESSAGE_ID = 'msg-legacy-user-1';
export const LEGACY_ASSISTANT_MESSAGE_ID = 'msg-legacy-assistant-1';
/** First token of `data-chatgpt-search-message-ids` on the assistant unit. */
const UNIT_ASSISTANT_MESSAGE_ID = 'a-7002';

const LEGACY_TITLE = 'Reserve price study - ChatGPT';
const UNIT_TITLE = 'Flywheel energy - ChatGPT';

export const LEGACY_PAGE: ChatPage = {
  url: 'https://chatgpt.com/c/legacy-shape-conversation',
  title: LEGACY_TITLE,
  html: legacyHtml(),
};

export const UNIT_PAGE: ChatPage = {
  url: 'https://chatgpt.com/c/unit-shape-conversation',
  title: UNIT_TITLE,
  html: unitHtml(),
};

/**
 * The diagram ("widget") as chatgpt.com served it in 2026-12: an <img> whose src is a
 * `data:image/svg+xml` document with `data-d-component` on its root, the text colour of the theme
 * that drew it baked into the root's `style` (here the dark theme's near-white), 12%-opacity boxes,
 * and every label painted with `fill="currentColor"`. On a light page those labels vanish unless
 * the capture step takes the baked colour out.
 */
export const WIDGET_SVG = [
  '<svg font-family="ui-sans-serif" font-weight="400" data-d-component="svg" fill="currentColor"',
  ' style="color:rgb(237, 237, 237)" viewBox="0 0 340 150" width="100%"',
  ' xmlns="http://www.w3.org/2000/svg">',
  '<path d="M60 60 L60 90 M170 60 L170 90 M280 60 L280 90" stroke="#367fcb" stroke-width="1.8" opacity=".6"/>',
  '<rect x="20" y="20" width="80" height="40" rx="6" fill="#367fcb" fill-opacity=".12" stroke="#367fcb"/>',
  '<rect x="130" y="20" width="80" height="40" rx="6" fill="#367fcb" fill-opacity=".12" stroke="#367fcb"/>',
  '<rect x="240" y="20" width="80" height="40" rx="6" fill="#367fcb" fill-opacity=".12" stroke="#367fcb"/>',
  '<text x="60" y="45" font-size="14" fill="currentColor" text-anchor="middle">x = 1</text>',
  '<text x="170" y="45" font-size="14" fill="currentColor" text-anchor="middle">x = 2</text>',
  '<text x="280" y="45" font-size="14" fill="currentColor" text-anchor="middle">x = 3</text>',
  '<text x="60" y="115" font-size="14" fill="currentColor" text-anchor="middle">1</text>',
  '<text x="170" y="115" font-size="14" fill="currentColor" text-anchor="middle">1.881</text>',
  '<text x="280" y="115" font-size="14" fill="currentColor" text-anchor="middle">2.948</text>',
  '</svg>',
].join('');

/** Where the first label of WIDGET_SVG is painted, in its viewBox units: inside the first box. */
export const WIDGET_FIRST_LABEL_BOX = { x: 36, y: 32, width: 48, height: 18 };
export const WIDGET_VIEWBOX = { width: 340, height: 150 };
export const WIDGET_TITLE = 'Attention';
export const WIDGET_CAPTION = 'Token 3 directly accesses tokens 1, 2 and 3.';
/** The favicon ChatGPT puts in a citation chip; it is page furniture and must not reach a clip. */
export const CITATION_FAVICON_URL = 'https://www.google.com/s2/favicons?domain=https://github.com&sz=32';
/** A picture of the reply served from a host other than chatgpt.com. `.test` never resolves. */
export const OTHER_SITE_IMAGE_URL = 'https://images.example.test/attention-weights.png';
export const OTHER_SITE_IMAGE_ALT = 'Attention weights';
export const WIDGET_INTRO_ID = 'cde-widget-intro';

const WIDGET_TITLE_TEXT = 'Attention, drawn - ChatGPT';

export const WIDGET_PAGE: ChatPage = {
  url: 'https://chatgpt.com/c/attention-widget-conversation',
  title: WIDGET_TITLE_TEXT,
  html: widgetHtml(),
};

export const LAYOUT_CLASSIC_MESSAGE_ID = 'a-1102';
export const LAYOUT_BLOCKS_MESSAGE_ID = 'a-1202';
export const LAYOUT_CLASSIC_DISPLAY_TEX = '\\phi(x,y) = (\\beta x, y)';
export const LAYOUT_BLOCKS_DISPLAY_TEX = 't(P) = x(P)^3 = y(P)^2 - c';
export const LAYOUT_BLOCKS_FIRST_TEXT = 'The map keeps the second coordinate.';
export const LAYOUT_BLOCKS_LAST_TEXT = 'Both sides agree.';

const LAYOUT_TITLE = 'Two reply layouts - ChatGPT';

export const LAYOUT_PAGE: ChatPage = {
  url: 'https://chatgpt.com/c/two-reply-layouts',
  title: LAYOUT_TITLE,
  html: layoutHtml(),
};

/** A 1x1 PNG, enough for the browser to have a picture to show. */
const ONE_PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
);

export const PAGE_ASSETS: readonly PageAsset[] = [
  { url: CITATION_FAVICON_URL, contentType: 'image/png', body: ONE_PIXEL_PNG },
  { url: OTHER_SITE_IMAGE_URL, contentType: 'image/png', body: ONE_PIXEL_PNG },
];

function inlineMath(tex: string): string {
  return katex.renderToString(tex, {
    displayMode: false,
    output: 'htmlAndMathml',
    throwOnError: true,
  });
}

function displayMath(tex: string): string {
  return katex.renderToString(tex, {
    displayMode: true,
    output: 'htmlAndMathml',
    throwOnError: true,
  });
}

/** `<`, `>` and `&` as a browser shows them inside a code viewer; quotes stay literal text. */
function asCodeText(source: string): string {
  return source.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** The 2026-Jul viewer separates lines with `<br>` inside `pre.cm-content > code`. */
function codeMirrorBrLines(source: string): string {
  return asCodeText(source).split('\n').join('<br>');
}

function page(input: { title: string; body: string; theme: 'light' | 'dark' }): string {
  return [
    '<!DOCTYPE html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    `<title>${input.title}</title>`,
    // Only the layout the capture step depends on: a readable thread with real line boxes.
    '<style>',
    'body { margin: 0; font: 16px/1.6 system-ui, sans-serif; }',
    // ChatGPT's dark theme: its page colour is what the overlay's dark cards have to stand out from.
    input.theme === 'dark' ? 'body { background: #212121; color: #ececec; }' : '',
    'main { max-width: 760px; margin: 0 auto; padding: 24px; }',
    'pre { background: #f6f7f9; border-radius: 8px; overflow: visible; }',
    '.cm-content, code { font: 13px/1.5 ui-monospace, monospace; }',
    'table { border-collapse: collapse; } td, th { border: 1px solid #ccc; padding: 4px 8px; }',
    '</style>',
    '</head>',
    '<body>',
    input.body,
    '</body>',
    '</html>',
  ].join('\n');
}

function legacyHtml(): string {
  const paragraph =
    `<p id="${LEGACY_PARAGRAPH_ID}" data-start="0" data-end="120">Every auction announces a ` +
    `${LEGACY_SELECTION_WORD} ${inlineMath(LEGACY_INLINE_TEX)} before bidding opens, and the ` +
    'clearing total follows from the integral below.</p>';

  const svgBlock = [
    '<pre class="overflow-visible!"><div class="contain-inline-size rounded-2xl relative bg-token-sunk">',
    '<div class="flex w-full items-center justify-between rounded-t-2xl px-4 py-2 text-xs">',
    '<div class="flex items-center gap-2"><svg width="16" height="16" aria-hidden="true"><path d="M0 0h16v16H0z"></path></svg>SVG</div>',
    '<div class="flex items-center gap-2"><button aria-label="Copy">Copy</button></div></div>',
    '<div class="cm-editor" id="code-block-viewer"><div class="cm-scroller"><pre class="cm-content"><code>',
    codeMirrorBrLines(LEGACY_SVG_SOURCE),
    '</code></pre></div></div></div></pre>',
  ].join('');

  const pythonBlock = [
    '<pre class="overflow-visible!"><div class="contain-inline-size rounded-md border-token-border-medium relative bg-token-sunk">',
    '<div class="flex items-center text-token-text-secondary px-4 py-2 text-xs font-sans justify-between rounded-t-md h-9 select-none">python</div>',
    '<div class="sticky top-9"><div class="absolute end-0 bottom-0 flex h-9 items-center pe-2">',
    '<button class="flex gap-1 items-center select-none px-4 py-1" aria-label="Copy">',
    '<svg width="16" height="16" aria-hidden="true"><path d="M0 0h16v16H0z"></path></svg>Copy</button></div></div>',
    '<div class="overflow-y-auto p-4" dir="ltr"><code class="whitespace-pre! language-python">',
    '<span class="hljs-keyword">def</span> <span class="hljs-title">rank</span>(bids):\n',
    '    <span class="hljs-keyword">return</span> sorted(bids)\n',
    '</code></div></div></pre>',
  ].join('');

  const table = [
    '<div class="TyagGW_tableContainer"><div class="TyagGW_tableWrapper"><table>',
    '<thead><tr><th>Quantity</th><th>Meaning</th></tr></thead>',
    `<tbody><tr><td>${inlineMath(LEGACY_TABLE_TEX)}</td><td>Euclidean<br>length</td></tr>`,
    '<tr><td><strong>bid</strong></td><td>a sealed offer</td></tr></tbody>',
    '</table></div></div>',
  ].join('');

  const body = [
    '<main>',
    '<section data-turn="user">',
    `<div data-message-author-role="user" data-message-id="${LEGACY_USER_MESSAGE_ID}" dir="auto">`,
    '<div class="user-message-bubble-color relative rounded-3xl px-5 py-2.5">',
    '<div class="whitespace-pre-wrap">Explain the reserve price, draw the bid badge, and show the ranking code.</div>',
    '</div></div></section>',
    '<section data-turn="assistant">',
    `<div data-message-author-role="assistant" data-message-id="${LEGACY_ASSISTANT_MESSAGE_ID}" dir="auto" data-message-model-slug="gpt-x">`,
    '<div class="flex w-full flex-col gap-1">',
    '<div class="markdown prose dark:prose-invert w-full break-words">',
    paragraph,
    displayMath(LEGACY_DISPLAY_TEX),
    '<h2 data-start="122" data-end="130">Badge</h2>',
    '<p data-start="132" data-end="190">The badge drawn next to each winning bid:</p>',
    svgBlock,
    '<p data-start="192" data-end="240">Ranking the sealed bids:</p>',
    pythonBlock,
    '<p data-start="242" data-end="280">Symbols used above:</p>',
    table,
    '</div></div></div></section>',
    '</main>',
  ].join('\n');

  return page({ title: LEGACY_TITLE, body, theme: 'light' });
}

function unitHtml(): string {
  const codeBlock = [
    '<div data-code-block data-markdown-copy="code-block">',
    '<div data-code-block-controls><div>Python</div>',
    '<button aria-label="Copy">Copy</button><button aria-label="Run code">Run code</button></div>',
    `<div data-code-block-source><code>${asCodeText(UNIT_PYTHON_CODE)}\n</code></div>`,
    '</div>',
  ].join('');

  const body = [
    '<main>',
    '<div data-turn-key="turn-7">',
    '<div data-chatgpt-search-unit-key="turn-7:0:user" data-chatgpt-search-message-ids="u-7001">',
    '<div data-user-message-bubble class="user-message-bubble-color relative rounded-3xl px-5 py-2.5">',
    '<div class="whitespace-pre-wrap">How much energy does the flywheel store?</div></div></div>',
    `<div data-chatgpt-search-unit-key="turn-7:2:assistant" data-chatgpt-search-message-ids="${UNIT_ASSISTANT_MESSAGE_ID} a-7003">`,
    '<h4 data-conversation-role="assistant" class="sr-only">ChatGPT said:</h4>',
    '<div data-markdown-text-style="assistant-message">',
    `<p>The stored energy <span data-d-component="math" data-math-source="\\( ${UNIT_INLINE_TEX} \\)">${inlineMath(UNIT_INLINE_TEX)}</span> grows with the square of the angular speed:</p>`,
    `<div data-d-component="math" data-math-source="\\[ ${UNIT_DISPLAY_TEX} \\]">${displayMath(UNIT_DISPLAY_TEX)}</div>`,
    '<div data-markdown-copy="exclude">Thought for 6s</div>',
    '</div>',
    '<div data-markdown-text-style="assistant-message">',
    '<p>Energy of one flywheel, in code:</p>',
    codeBlock,
    '</div>',
    '</div></div>',
    '</main>',
  ].join('\n');

  return page({ title: UNIT_TITLE, body, theme: 'light' });
}

/**
 * Two replies in the two layouts seen side by side in 2026-12: a classic one of short paragraphs
 * whose display formula is a `data-math-display="true"` span directly in the body, and one in the
 * block layout, whose blocks sit in a `[data-dil-response]` four wrappers below the body.
 */
function layoutHtml(): string {
  const prompt = (unit: string, id: string, text: string): string =>
    [
      `<div data-chatgpt-search-unit-key="${unit}:0:user" data-chatgpt-search-message-ids="${id}">`,
      '<div data-user-message-bubble class="user-message-bubble-color relative rounded-3xl px-5 py-2.5">',
      `<div class="whitespace-pre-wrap">${text}</div></div></div>`,
    ].join('\n');
  const body = [
    '<main>',
    '<div data-turn-key="turn-11">',
    prompt('turn-11', 'u-1101', 'Is the scaling map an automorphism?'),
    `<div data-chatgpt-search-unit-key="turn-11:2:assistant" data-chatgpt-search-message-ids="${LAYOUT_CLASSIC_MESSAGE_ID}">`,
    '<div data-markdown-text-style="assistant-message">',
    '<p>Take the map that scales the first coordinate.</p>',
    `<span data-math-display="true" data-math-source="${LAYOUT_CLASSIC_DISPLAY_TEX}">${displayMath(LAYOUT_CLASSIC_DISPLAY_TEX)}</span>`,
    '<p>It preserves the curve.</p>',
    '<ul><li>It is invertible.</li><li>It fixes the point at infinity.</li></ul>',
    '</div>',
    '</div></div>',
    '<div data-turn-key="turn-12">',
    prompt('turn-12', 'u-1201', 'Which invariant survives it?'),
    `<div data-final-response data-chatgpt-assistant-response data-chatgpt-search-unit-key="turn-12:2:assistant" data-chatgpt-search-message-ids="${LAYOUT_BLOCKS_MESSAGE_ID} a-1203">`,
    `<div data-response-body="${LAYOUT_BLOCKS_MESSAGE_ID}"><div class="group flex min-w-0 flex-col">`,
    '<div dir="auto" data-markdown-text-style="assistant-message">',
    `<div data-dil-source-message-id="${LAYOUT_BLOCKS_MESSAGE_ID}" data-markdown-copy="contents">`,
    '<div><div hidden></div><div class="relative" data-theme="light">',
    `<div dir="auto" data-dil-response data-d-direction="col" data-dil-message-id="${LAYOUT_BLOCKS_MESSAGE_ID}">`,
    `<p data-d-text-flow data-d-component="text">${LAYOUT_BLOCKS_FIRST_TEXT}</p>`,
    '<h2 data-d-text-flow data-d-component="title" data-d-size="lg" data-d-weight="semibold"><strong>Why it holds</strong></h2>',
    `<div data-d-block data-d-component="math" dir="ltr">${displayMath(LAYOUT_BLOCKS_DISPLAY_TEX)}</div>`,
    `<p data-d-text-flow data-d-component="text">${LAYOUT_BLOCKS_LAST_TEXT}</p>`,
    '</div>',
    '</div></div>',
    '</div>',
    '</div>',
    '</div></div>',
    '</div></div>',
    '</main>',
  ].join('\n');

  return page({ title: LAYOUT_TITLE, body, theme: 'light' });
}

/**
 * A reply in the 2026-10 shape holding what made diagrams come out wrong: the widget nested as the
 * page nests it (a bold title, the picture, its caption), a citation chip whose favicon used to
 * leak into the prose, and a picture from another site, which needs the optional permission.
 */
function widgetHtml(): string {
  const src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(WIDGET_SVG)}`;
  const body = [
    '<main>',
    '<div data-turn-key="turn-9">',
    '<div data-chatgpt-search-unit-key="turn-9:0:user" data-chatgpt-search-message-ids="u-9001">',
    '<div data-user-message-bubble class="user-message-bubble-color relative rounded-3xl px-5 py-2.5">',
    '<div class="whitespace-pre-wrap">Draw how attention reaches back to earlier tokens.</div></div></div>',
    '<div data-chatgpt-search-unit-key="turn-9:2:assistant" data-chatgpt-search-message-ids="a-9002">',
    '<h4 data-conversation-role="assistant" class="sr-only">ChatGPT said:</h4>',
    '<div data-markdown-text-style="assistant-message">',
    `<p id="${WIDGET_INTRO_ID}">Each token attends to itself and every token before it:</p>`,
    '<div data-widget-root>',
    `<div><strong>${WIDGET_TITLE}</strong></div>`,
    `<div><span><img src="${src}" alt=""></span>${WIDGET_CAPTION}</div>`,
    '</div>',
    '<p>The layout follows the reference implementation ',
    `<span class="chip"><img src="${CITATION_FAVICON_URL.replace(/&/g, '&amp;')}" width="16" height="16">GitHub</span>.</p>`,
    '<p>Measured weights of the last token:</p>',
    `<p><img src="${OTHER_SITE_IMAGE_URL}" alt="${OTHER_SITE_IMAGE_ALT}" width="160" height="80"></p>`,
    '</div>',
    '</div></div>',
    '</main>',
  ].join('\n');

  return page({ title: WIDGET_TITLE_TEXT, body, theme: 'dark' });
}
