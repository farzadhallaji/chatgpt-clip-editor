// @vitest-environment jsdom
import JSZip from 'jszip';
import { describe, expect, test } from 'vitest';
import {
  WORKSPACE_FORMAT,
  WORKSPACE_VERSION,
  parseWorkspace,
  type Block,
  type Doc,
  type Workspace,
} from '../src/model';
import { EMBEDDED_DATA_ID, buildStandaloneHtml, safeFileName, type ExportAssets } from '../src/transfer/exportHtml';
import { documentMarkdown } from '../src/transfer/exportMarkdown';
import { buildLatexZip, buildZip } from '../src/transfer/exportZip';
import { mergeWorkspaces, readWorkspaceFile } from '../src/transfer/importFile';

const ASSETS: ExportAssets = {
  documentCss: '.cd-doc{color:#111}.cd-content{line-height:1.5}',
  katexCss: '.katex{font-size:1.1em}',
};

const CREATED_AT = '2026-01-02T03:04:05.000Z';
const UPDATED_AT = '2026-01-02T03:04:06.000Z';

function manualBlock(id: string, markdown: string): Block {
  return { id, markdown, origin: { kind: 'manual', createdAt: CREATED_AT }, groupId: null, beside: false };
}

function makeDoc(id: string, title: string, blocks: Block[]): Doc {
  return { id, title, blocks, createdAt: CREATED_AT, updatedAt: UPDATED_AT };
}

function makeWorkspace(docs: Doc[], activeDocId: string): Workspace {
  return { format: WORKSPACE_FORMAT, version: WORKSPACE_VERSION, docs, activeDocId };
}

function encode(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

async function zipBytes(blob: Blob): Promise<Uint8Array> {
  return new Uint8Array(await blob.arrayBuffer());
}

function htmlWithData(json: string): string {
  return [
    '<!DOCTYPE html>',
    '<html><head><meta charset="utf-8"><title>t</title></head><body>',
    `<script type="application/json" id="${EMBEDDED_DATA_ID}">${json}</script>`,
    '</body></html>',
  ].join('');
}

/** Markdown that would break the export if `<` were written literally into the data island. */
const HOSTILE_MARKDOWN =
  '</script><script>alert(1)</script> & &amp; <!-- a < b --> $x^2$ line\u2028sep\u2029para done';

describe('buildStandaloneHtml', () => {
  test('is a complete offline HTML document with the workspace embedded', () => {
    const workspace = makeWorkspace([makeDoc('d1', 'Alpha', [manualBlock('b1', 'Hello **world**.')])], 'd1');
    const html = buildStandaloneHtml({ workspace, title: 'Alpha', assets: ASSETS, documentWidth: 'normal' });

    expect(html.startsWith('<!DOCTYPE html>\n')).toBe(true);
    expect(html).toContain('<meta charset="utf-8">');
    expect(html).toContain('<meta name="viewport" content="width=device-width, initial-scale=1">');
    expect(html).toContain('<title>Alpha</title>');
    expect(html).toContain(ASSETS.documentCss);
    expect(html).toContain(ASSETS.katexCss);
    expect(html.indexOf(ASSETS.documentCss)).toBeLessThan(html.indexOf(ASSETS.katexCss));
    expect(html).toContain(`<script type="application/json" id="${EMBEDDED_DATA_ID}">`);
    expect(html).toContain('<article class="cd-doc" id="doc-d1"');
  });

  test('names the document width on its body, so the text runs as wide as the editor showed it', () => {
    const workspace = makeWorkspace([makeDoc('d1', 'Alpha', [manualBlock('b1', 'Hello.')])], 'd1');
    for (const documentWidth of ['narrow', 'wide', 'full'] as const) {
      const html = buildStandaloneHtml({ workspace, title: 'Alpha', assets: ASSETS, documentWidth });
      expect(html).toContain(`</head>\n<body data-doc-width="${documentWidth}">\n`);
    }
  });

  /**
   * An exported file carries no script, so it cannot have a theme control: `system` is what lets
   * the night palette of document.css follow the reader's own OS, while print stays light.
   */
  test('says data-theme="system" on its root element', () => {
    const workspace = makeWorkspace([makeDoc('d1', 'Alpha', [manualBlock('b1', 'Hello.')])], 'd1');
    const html = buildStandaloneHtml({ workspace, title: 'Alpha', assets: ASSETS, documentWidth: 'normal' });

    expect(html).toContain('<html data-theme="system">');
    expect(html).not.toMatch(/<html>/);
  });

  test('escapes the title', () => {
    const workspace = makeWorkspace([makeDoc('d1', 'x', [manualBlock('b1', 'x')])], 'd1');
    const html = buildStandaloneHtml({ workspace, title: '</title><script>a</script> & "q"', assets: ASSETS, documentWidth: 'normal' });

    expect(html).toContain(
      '<title>&lt;/title&gt;&lt;script&gt;a&lt;/script&gt; &amp; &quot;q&quot;</title>',
    );
    expect(html.match(/<script/gi)).toHaveLength(1);
  });

  test('has only the inert data script and no external resource', () => {
    const workspace = makeWorkspace(
      [makeDoc('d1', 'Alpha', [manualBlock('b1', 'Plain text with $a^2 + b^2$ and `code`.')])],
      'd1',
    );
    const html = buildStandaloneHtml({ workspace, title: 'Alpha', assets: ASSETS, documentWidth: 'normal' });

    expect(html.match(/<script/gi)).toHaveLength(1);
    expect(html).not.toMatch(/(?:src|href)\s*=\s*["']?https?:/i);
    expect(html).not.toMatch(/url\(\s*["']?https?:/i);
    expect(html).not.toMatch(/<link\b/i);
    expect(html).not.toMatch(/@import/i);
    expect(html).not.toMatch(/\son[a-z]+\s*=/i);
  });

  test('display math and an SVG block stay self-contained', () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8"/></svg>';
    const workspace = makeWorkspace(
      [
        makeDoc('d1', 'Alpha', [
          manualBlock('b1', '$$\\int_0^1 x^2\\,dx = \\frac{1}{3}$$'),
          manualBlock('b2', `\`\`\`svg\n${svg}\n\`\`\``),
        ]),
      ],
      'd1',
    );
    const html = buildStandaloneHtml({ workspace, title: 'Alpha', assets: ASSETS, documentWidth: 'normal' });

    expect(html).toContain('class="katex');
    expect(html).toContain('src="data:image/svg+xml;base64,');
    expect(html.match(/<script/gi)).toHaveLength(1);
    expect(html).not.toMatch(/(?:src|href)\s*=\s*["']?https?:/i);
    expect(html).not.toMatch(/<link\b/i);
  });

  test('"</script>" in a block cannot end the data island', () => {
    const workspace = makeWorkspace([makeDoc('d1', 'Alpha', [manualBlock('b1', HOSTILE_MARKDOWN)])], 'd1');
    const html = buildStandaloneHtml({ workspace, title: 'Alpha', assets: ASSETS, documentWidth: 'normal' });
    const dataStart = html.indexOf(`id="${EMBEDDED_DATA_ID}">`);
    const island = html.slice(dataStart, html.indexOf('</script>', dataStart));

    expect(island).not.toContain('<');
    expect(island).toContain('\\u003c/script>');
    expect(island).toContain('\\u2028');
    expect(island).toContain('\\u2029');
    expect(island).not.toContain('\u2028');
    expect(island).not.toContain('\u2029');
    expect(html.match(/<script/gi)).toHaveLength(1);
    expect(html.match(/<\/script>/gi)).toHaveLength(1);

    const parsed = new DOMParser().parseFromString(html, 'text/html');
    const element = parsed.getElementById(EMBEDDED_DATA_ID);
    expect(element).not.toBeNull();
    expect(parsed.querySelectorAll('script')).toHaveLength(1);
    expect(parseWorkspace(JSON.parse(element === null ? 'null' : String(element.textContent)))).toEqual(workspace);
  });

  test('adds a table of contents only when there is more than one document', () => {
    const one = makeWorkspace([makeDoc('d1', 'Alpha', [manualBlock('b1', 'a')])], 'd1');
    const two = makeWorkspace(
      [makeDoc('d1', 'Alpha', [manualBlock('b1', 'a')]), makeDoc('d2', '  ', [manualBlock('b2', 'b')])],
      'd1',
    );

    const single = buildStandaloneHtml({ workspace: one, title: 'Alpha', assets: ASSETS, documentWidth: 'normal' });
    expect(single).not.toContain('cd-toc');
    expect(single).not.toContain('href="#doc-');

    const many = buildStandaloneHtml({ workspace: two, title: 'Workspace', assets: ASSETS, documentWidth: 'normal' });
    expect(many).toContain('<nav class="cd-toc">');
    expect(many).toContain('href="#doc-d1"');
    expect(many).toContain('href="#doc-d2"');
    expect(many).toContain('<article class="cd-doc" id="doc-d1"');
    expect(many).toContain('<article class="cd-doc" id="doc-d2"');
    expect(many).toContain('>Alpha</a>');
    expect(many).toContain('>(untitled document)</a>');
    expect(many.indexOf('cd-toc')).toBeLessThan(many.indexOf('<article'));
  });

  test('refuses CSS that would end the style element', () => {
    const workspace = makeWorkspace([makeDoc('d1', 'Alpha', [manualBlock('b1', 'a')])], 'd1');

    expect(() => buildStandaloneHtml({ workspace, title: 'Alpha', assets: { documentCss: 'a{}</style><script>b</script>', katexCss: '' }, documentWidth: 'normal' }))
      .toThrow(/documentCss contains "<\/style"/);
    expect(() => buildStandaloneHtml({ workspace, title: 'Alpha', assets: { documentCss: '', katexCss: '</STYLE >' }, documentWidth: 'normal' }))
      .toThrow(/katexCss contains "<\/style"/);
  });
});

describe('safeFileName', () => {
  test('keeps a usable name and removes what a file name cannot hold', () => {
    expect(safeFileName('Alpha')).toBe('Alpha');
    expect(safeFileName('Notes: part /1')).toBe('Notes part 1');
    expect(safeFileName('a\u0000b\u001fc\u007fd')).toBe('abcd');
    expect(safeFileName('a*b?c"d<e>f|g\\h')).toBe('abcdefgh');
    expect(safeFileName('  many   spaces \t and \n lines  ')).toBe('many spaces and lines');
    expect(safeFileName('...dots...')).toBe('dots');
  });

  test('caps the length', () => {
    const name = safeFileName('x'.repeat(500));
    expect(name).toBe('x'.repeat(80));
  });

  /** A half emoji is a lone surrogate, which no file system and no ZIP entry name can hold. */
  test('cuts whole characters, never half of one', () => {
    // 79 letters and the emoji fill the 80-character limit exactly, so the emoji arrives whole and
    // "tail" is cut off; the old cut by UTF-16 unit left the first half of the emoji behind.
    expect(safeFileName(`${'x'.repeat(79)}🎉tail`)).toBe(`${'x'.repeat(79)}🎉`);
    // One character further in, the emoji does not fit at all and no half of it is kept.
    expect(safeFileName(`${'x'.repeat(80)}🎉tail`)).toBe('x'.repeat(80));
    expect(/[\uD800-\uDFFF]/.test(safeFileName(`${'x'.repeat(80)}🎉tail`))).toBe(false);
  });

  test('keeps a name a file system can hold even when every character is wide', () => {
    const name = safeFileName('🎉'.repeat(100));
    expect(/[\uD800-\uDFFF]/.test(name.replace(/🎉/g, ''))).toBe(false);
    expect(new TextEncoder().encode(name).length).toBeLessThanOrEqual(200);
    expect([...name]).toHaveLength(50);
  });

  test('throws when nothing usable is left', () => {
    expect(() => safeFileName('')).toThrow(/is empty/);
    expect(() => safeFileName('   ')).toThrow(/is empty/);
    expect(() => safeFileName(' ... ')).toThrow(/is empty/);
    expect(() => safeFileName('/\\:*?"<>|')).toThrow(/is empty/);
  });
});

describe('buildZip', () => {
  const workspace = makeWorkspace(
    [
      makeDoc('d1', 'Alpha', [manualBlock('b1', '# Intro\n\nFirst block.'), manualBlock('b2', HOSTILE_MARKDOWN)]),
      makeDoc('2b1f0c9e-0000-4000-8000-000000000002', '  ...  ', [manualBlock('b3', 'Second doc.')]),
    ],
    'd1',
  );

  test('holds workspace.json, one Markdown file per document and workspace.html', async () => {
    const zip = await new JSZip().loadAsync(await zipBytes(await buildZip({ workspace, title: 'ChatGPT clips', assets: ASSETS, documentWidth: 'normal' })));
    const names = Object.keys(zip.files)
      .filter((name) => {
        const entry = zip.files[name];
        return entry !== undefined && !entry.dir;
      })
      .sort();

    expect(names).toEqual([
      'documents/01-Alpha.md',
      'documents/02-untitled-2b1f0c9e.md',
      'workspace.html',
      'workspace.json',
    ]);

    const first = zip.file('documents/01-Alpha.md');
    expect(first).not.toBeNull();
    expect(first === null ? '' : await first.async('string')).toBe(
      `# Alpha\n\n# Intro\n\nFirst block.\n\n${HOSTILE_MARKDOWN}\n`,
    );

    const second = zip.file('documents/02-untitled-2b1f0c9e.md');
    expect(second).not.toBeNull();
    expect(second === null ? '' : await second.async('string')).toBe('#   ...  \n\nSecond doc.\n');

    const json = zip.file('workspace.json');
    expect(json).not.toBeNull();
    const jsonText = json === null ? '' : await json.async('string');
    expect(jsonText).toContain('\n  "docs"');
    expect(parseWorkspace(JSON.parse(jsonText))).toEqual(workspace);

    const page = zip.file('workspace.html');
    expect(page).not.toBeNull();
    const pageText = page === null ? '' : await page.async('string');
    expect(pageText).toBe(buildStandaloneHtml({ workspace, title: 'ChatGPT clips', assets: ASSETS, documentWidth: 'normal' }));
    expect(pageText).toContain('<title>ChatGPT clips</title>');
  });

  test('produces a real ZIP archive', async () => {
    const blob = await buildZip({ workspace, title: 'ChatGPT clips', assets: ASSETS, documentWidth: 'normal' });
    const bytes = await zipBytes(blob);

    expect(blob.size).toBeGreaterThan(0);
    expect([...bytes.slice(0, 4)]).toEqual([0x50, 0x4b, 0x03, 0x04]);
  });
});

describe('documentMarkdown', () => {
  test('is the title as a heading, then every block as written, a blank line apart', () => {
    const doc = makeDoc('d1', 'Notes', [manualBlock('b1', '# Intro\n\n$x^2$'), manualBlock('b2', '![dot](data:image/png;base64,AA==){width=30%}')]);
    expect(documentMarkdown(doc)).toBe('# Notes\n\n# Intro\n\n$x^2$\n\n![dot](data:image/png;base64,AA==){width=30%}\n');
  });
});

describe('buildLatexZip', () => {
  test('holds the .tex file and every picture at the path the LaTeX includes it from', async () => {
    const picture = new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], { type: 'image/png' });
    const blob = await buildLatexZip({
      texFileName: 'Notes.tex',
      latex: '\\includegraphics{pictures/picture-1.png}',
      pictures: [{ path: 'pictures/picture-1.png', blob: picture }],
    });
    const zip = await new JSZip().loadAsync(await zipBytes(blob));
    expect(Object.keys(zip.files).filter((name) => zip.files[name]?.dir === false).sort()).toEqual(['Notes.tex', 'pictures/picture-1.png']);
    expect(await zip.file('Notes.tex')?.async('string')).toBe('\\includegraphics{pictures/picture-1.png}');
    const pictureEntry = zip.file('pictures/picture-1.png');
    if (pictureEntry === null) throw new Error('the archive has no picture');
    expect([...(await pictureEntry.async('uint8array'))]).toEqual([0x89, 0x50, 0x4e, 0x47]);
  });
});

describe('readWorkspaceFile', () => {
  const workspace = makeWorkspace(
    [
      makeDoc('d1', 'Alpha & <Beta>', [manualBlock('b1', HOSTILE_MARKDOWN), manualBlock('b2', 'plain')]),
      makeDoc('d2', 'Second', [
        {
          id: 'b3',
          markdown: 'From a chat.',
          origin: {
            kind: 'chatgpt',
            conversationUrl: 'https://chatgpt.com/c/abc',
            conversationTitle: 'A chat',
            messageId: 'm-1',
            role: 'assistant',
            capturedAt: CREATED_AT,
          },
          groupId: null,
          beside: false,
        },
      ]),
    ],
    'd2',
  );

  test('reads back a standalone HTML export unchanged', async () => {
    const html = buildStandaloneHtml({ workspace, title: 'Workspace', assets: ASSETS, documentWidth: 'normal' });

    expect(await readWorkspaceFile('workspace.html', encode(html))).toEqual(workspace);
  });

  test('reads back a ZIP export unchanged', async () => {
    const bytes = await zipBytes(await buildZip({ workspace, title: 'ChatGPT clips', assets: ASSETS, documentWidth: 'normal' }));

    expect(await readWorkspaceFile('workspace.zip', bytes)).toEqual(workspace);
  });

  test('reads back the workspace.html that the ZIP contains', async () => {
    const zip = await new JSZip().loadAsync(await zipBytes(await buildZip({ workspace, title: 'ChatGPT clips', assets: ASSETS, documentWidth: 'normal' })));
    const page = zip.file('workspace.html');
    expect(page).not.toBeNull();
    const pageText = page === null ? '' : await page.async('string');

    expect(await readWorkspaceFile('workspace.html', encode(pageText))).toEqual(workspace);
  });

  test('rejects HTML that this extension did not export', async () => {
    const bytes = encode('<!DOCTYPE html><html><body><h1>hello</h1></body></html>');

    await expect(readWorkspaceFile('page.html', bytes)).rejects.toThrow(
      /page\.html: this HTML file was not exported by ChatGPT Clip Editor/,
    );
  });

  test('rejects a file that is neither ZIP nor HTML', async () => {
    await expect(readWorkspaceFile('notes.txt', encode('just some text'))).rejects.toThrow(
      /notes\.txt: this file is neither a ZIP archive nor an HTML file/,
    );
  });

  test('rejects invalid JSON in the data script', async () => {
    await expect(readWorkspaceFile('broken.html', encode(htmlWithData('{ "docs": [')))).rejects.toThrow(
      /broken\.html: the workspace data embedded in this HTML file is not valid JSON/,
    );
  });

  test('rejects an empty data script', async () => {
    await expect(readWorkspaceFile('empty.html', encode(htmlWithData('   ')))).rejects.toThrow(
      /empty\.html: the <script id="chatgpt-clip-editor-data"> of this HTML file is empty/,
    );
  });

  test('rejects a wrong format field and names the offending path', async () => {
    const json = JSON.stringify({
      format: 'some-other-tool/workspace',
      version: WORKSPACE_VERSION,
      docs: [makeDoc('d1', 'Alpha', [manualBlock('b1', 'a')])],
      activeDocId: 'd1',
    });

    await expect(readWorkspaceFile('other.html', encode(htmlWithData(json)))).rejects.toThrow(
      /other\.html: the workspace data embedded in this HTML file is not a workspace this version can read \(\$\.format: expected "chatgpt-clip-editor\/workspace"/,
    );
  });

  /**
   * Unpacking an export and zipping the folder again — how these files travel — puts every entry one
   * level down. That is still this extension's own export.
   */
  test('reads a ZIP whose entries sit inside a folder', async () => {
    const flat = await new JSZip().loadAsync(await zipBytes(await buildZip({ workspace, title: 'ChatGPT clips', assets: ASSETS, documentWidth: 'normal' })));
    const nested = new JSZip();
    for (const [name, entry] of Object.entries(flat.files)) {
      if (entry.dir) continue;
      nested.file(`chatgpt-clips-2026-12-12/${name}`, await entry.async('uint8array'));
    }
    const bytes = await zipBytes(await nested.generateAsync({ type: 'blob', compression: 'DEFLATE' }));

    expect(await readWorkspaceFile('nested.zip', bytes)).toEqual(workspace);
  });

  test('takes the shallowest workspace.json when an archive holds several', async () => {
    const zip = new JSZip();
    const shallow = makeWorkspace([makeDoc('d1', 'Outer', [manualBlock('b1', 'outer')])], 'd1');
    const deep = makeWorkspace([makeDoc('d2', 'Inner', [manualBlock('b2', 'inner')])], 'd2');
    zip.file('export/workspace.json', JSON.stringify(shallow));
    zip.file('export/copies/old/workspace.json', JSON.stringify(deep));
    const bytes = await zipBytes(await zip.generateAsync({ type: 'blob', compression: 'DEFLATE' }));

    expect(await readWorkspaceFile('two.zip', bytes)).toEqual(shallow);
  });

  test('rejects a ZIP without workspace.json', async () => {
    const other = new JSZip();
    other.file('readme.txt', 'not a workspace');
    const bytes = await zipBytes(await other.generateAsync({ type: 'blob', compression: 'DEFLATE' }));

    await expect(readWorkspaceFile('other.zip', bytes)).rejects.toThrow(
      /other\.zip: this ZIP file has no workspace\.json, so it was not exported by ChatGPT Clip Editor/,
    );
  });

  test('rejects a truncated ZIP', async () => {
    const bytes = (await zipBytes(await buildZip({ workspace, title: 'ChatGPT clips', assets: ASSETS, documentWidth: 'normal' }))).slice(0, 60);

    await expect(readWorkspaceFile('cut.zip', bytes)).rejects.toThrow(/cut\.zip: this ZIP file could not be opened/);
  });
});

describe('mergeWorkspaces', () => {
  test('appends incoming documents and replaces every colliding id', () => {
    const base = makeWorkspace(
      [
        makeDoc('d1', 'Base one', [manualBlock('b1', 'base b1')]),
        makeDoc('d2', 'Base two', [manualBlock('b2', 'base b2')]),
      ],
      'd2',
    );
    const incoming = makeWorkspace(
      [
        makeDoc('d1', 'Incoming one', [manualBlock('b1', 'incoming b1'), manualBlock('fresh', 'incoming fresh')]),
        makeDoc('d9', 'Incoming two', [manualBlock('b2', 'incoming b2')]),
      ],
      'd1',
    );

    const { workspace, addedDocs } = mergeWorkspaces(base, incoming);

    expect(addedDocs).toBe(2);
    expect(workspace.activeDocId).toBe('d2');
    expect(workspace.docs.map((doc) => doc.title)).toEqual([
      'Base one',
      'Base two',
      'Incoming one',
      'Incoming two',
    ]);

    const docIds = workspace.docs.map((doc) => doc.id);
    expect(docIds.slice(0, 2)).toEqual(['d1', 'd2']);
    expect(docIds[2]).not.toBe('d1');
    expect(docIds[3]).toBe('d9');
    expect(new Set(docIds).size).toBe(4);

    const blocks = workspace.docs.flatMap((doc) => doc.blocks);
    expect(blocks.map((block) => block.markdown)).toEqual([
      'base b1',
      'base b2',
      'incoming b1',
      'incoming fresh',
      'incoming b2',
    ]);
    const blockIds = blocks.map((block) => block.id);
    expect(new Set(blockIds).size).toBe(5);
    expect(blockIds[2]).not.toBe('b1');
    expect(blockIds[3]).toBe('fresh');
    expect(blockIds[4]).not.toBe('b2');

    expect(parseWorkspace(JSON.parse(JSON.stringify(workspace)))).toEqual(workspace);
    expect(base.docs).toHaveLength(2);
    expect(incoming.docs[0]?.id).toBe('d1');
  });

  test('keeps blocks that sat side by side beside each other', () => {
    const base = makeWorkspace([makeDoc('d1', 'Base', [manualBlock('b1', 'base')])], 'd1');
    const incoming = makeWorkspace(
      [makeDoc('d1', 'Rows', [manualBlock('b1', 'left'), { ...manualBlock('b2', 'right'), beside: true }])],
      'd1',
    );
    const { workspace } = mergeWorkspaces(base, incoming);
    expect(workspace.docs[1]?.blocks.map((block) => [block.markdown, block.beside])).toEqual([
      ['left', false],
      ['right', true],
    ]);
  });

  test('keeps ids that do not collide and survives a merge of a file with itself', async () => {
    const base = makeWorkspace([makeDoc('d1', 'Alpha', [manualBlock('b1', 'a')])], 'd1');
    const html = buildStandaloneHtml({ workspace: base, title: 'Alpha', assets: ASSETS, documentWidth: 'normal' });
    const incoming = await readWorkspaceFile('alpha.html', encode(html));

    const once = mergeWorkspaces(base, incoming);
    const twice = mergeWorkspaces(once.workspace, incoming);

    expect(once.addedDocs).toBe(1);
    expect(twice.addedDocs).toBe(1);
    expect(twice.workspace.docs).toHaveLength(3);
    expect(new Set(twice.workspace.docs.map((doc) => doc.id)).size).toBe(3);
    expect(new Set(twice.workspace.docs.flatMap((doc) => doc.blocks.map((block) => block.id))).size).toBe(3);
    expect(twice.workspace.activeDocId).toBe('d1');
  });
});
