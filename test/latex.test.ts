// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import type { Doc } from '../src/model';
import { blockLatexDraft, documentLatexDraft, unsupportedCharactersNote } from '../src/render/latex';

const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const JPEG = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAP8=';
const GIF = 'data:image/gif;base64,R0lGODlhAQABAAAAACw=';
const SVG_FENCE = '```svg\n<svg width="300" height="150"><rect width="300" height="150"/></svg>\n```';

function doc(input: { title: string; blocks: { markdown: string; beside: boolean }[] }): Doc {
  return {
    id: 'doc-1',
    title: input.title,
    blocks: input.blocks.map((block, index) => ({
      id: `block-${String(index)}`,
      markdown: block.markdown,
      origin: { kind: 'manual', createdAt: '2026-01-01T00:00:00.000Z' },
      groupId: null,
      beside: block.beside,
    })),
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

/** The LaTeX body of a one-block document's block, its pictures given no natural widths. */
function body(markdown: string): string {
  return blockLatexDraft({ doc: doc({ title: 'T', blocks: [{ markdown, beside: false }] }), blockId: 'block-0' }).finish(new Map()).latex;
}

function unsupported(markdown: string): string[] {
  return blockLatexDraft({ doc: doc({ title: 'T', blocks: [{ markdown, beside: false }] }), blockId: 'block-0' }).finish(new Map())
    .unsupportedCharacters;
}

describe('LaTeX of text', () => {
  it('escapes what TeX gives a meaning and keeps doubled dashes, quotes and commas apart', () => {
    expect(body('100% & #1 costs $5 a_b ~ ^ < > {x} \\ -- \'\' ,,')).toBe(
      '100\\% \\& \\#1 costs \\$5 a\\_b \\textasciitilde{} \\textasciicircum{} \\textless{} \\textgreater{} \\{x\\} \\textbackslash{} -{}- \'{}\' ,{},\n',
    );
  });

  it('writes emphasis, strong, struck text and links', () => {
    expect(body('*a* **b** ~~c~~ [d](https://ex.am/x)')).toBe('\\emph{a} \\textbf{b} \\sout{c} \\href{https://ex.am/x}{d}\n');
  });

  it('keeps %, # and & of a link target as escapes hyperref reads back, and percent-encodes what TeX cannot hold', () => {
    // markdown-it percent-encodes { } ^ itself; it leaves $ to the LaTeX writer.
    expect(body('[x](https://ex.am/a_b?x=1&y=2%20z#f~t) [y](https://ex.am/{a}^b$c)')).toBe(
      '\\href{https://ex.am/a_b?x=1\\&y=2\\%20z\\#f~t}{x} \\href{https://ex.am/\\%7Ba\\%7D\\%5Eb%24c}{y}\n',
    );
  });

  it('keeps text that starts with [ from being read as an optional argument of \\item', () => {
    expect(body('- [ ] task')).toBe('\\begin{itemize}\n\\item {}[ ] task\n\\end{itemize}\n');
  });

  it('writes a hard line break and a <br> as a new line', () => {
    expect(body('a  \nb<br>c')).toBe('a\\leavevmode\\newline\nb\\leavevmode\\newline{}c\n');
  });

  it('gives the highest heading rank present \\section* and the ranks below it the next commands', () => {
    expect(body('### A\n\n#### B\n\n###### C')).toBe('\\section*{A}\n\n\\subsection*{B}\n\n\\paragraph*{C}\n');
  });

  it('writes lists, an ordered one from its own start, and quotes', () => {
    expect(body('3. c\n4. d\n   - e\n\n> q')).toBe(
      '\\begin{enumerate}\n\\setcounter{enumi}{2}\n\\item c\n\\item d\n\\begin{itemize}\n\\item e\n\\end{itemize}\n\n\\end{enumerate}\n\n\\begin{quote}\nq\n\n\\end{quote}\n',
    );
  });

  it('writes a raw HTML block as its text', () => {
    expect(body('<div>raw <b>html</b> &amp; more</div>')).toBe('raw html \\& more\n');
  });
});

describe('LaTeX of characters', () => {
  it('keeps the characters pdfLaTeX typesets and writes others as the commands that draw them', () => {
    expect(body('naïve café — “q” … α ≤ ℝ ✓ ✔ x⁴ yₙ')).toBe(
      'naïve café — “q” … \\ensuremath{\\alpha} \\ensuremath{\\leq} \\ensuremath{\\mathbb{R}} \\ensuremath{\\checkmark} \\ding{52} x\\textsuperscript{4} y\\textsubscript{n}\n',
    );
  });

  it('drops invisible characters', () => {
    expect(body('zero\u200bwidth ✔\ufe0f')).toBe('zerowidth \\ding{52}\n');
  });

  it('writes a character pdfLaTeX has no form for as its code point, and lists it once', () => {
    expect(body('a 😀 b 😀 c ✨')).toBe('a [U+1F600] b [U+1F600] c [U+2728]\n');
    expect(unsupported('a 😀 b 😀 c ✨')).toEqual(['😀', '✨']);
  });
});

describe('the note on characters pdfLaTeX cannot typeset', () => {
  it('names one character and the marker the LaTeX writes for it', () => {
    expect(unsupportedCharactersNote(['ա'])).toBe('pdfLaTeX cannot typeset ա (U+0561), so the LaTeX writes it as its code, like [U+0561]');
    expect(unsupportedCharactersNote(['😀'])).toBe('pdfLaTeX cannot typeset 😀 (U+1F600), so the LaTeX writes it as its code, like [U+1F600]');
  });

  it('names the first five and counts the rest', () => {
    expect(unsupportedCharactersNote(['😀', '✨', '🚀', '🔥', '💡', '🎯', '📌'])).toBe(
      'pdfLaTeX cannot typeset 😀 (U+1F600), ✨ (U+2728), 🚀 (U+1F680), 🔥 (U+1F525), 💡 (U+1F4A1) and 2 more, so the LaTeX writes each as its code, like [U+1F600]',
    );
  });

  it('refuses an empty list', () => {
    expect(() => unsupportedCharactersNote([])).toThrow('there is no character to name');
  });
});

describe('LaTeX of math', () => {
  it('writes the TeX of a formula as it was typed', () => {
    expect(body('Let $x_i^2 \\le \\R$ and \\(a\\).')).toBe('Let $x_i^2 \\le \\R$ and $a$.\n');
    expect(body('$$\n\\frac{a}{b}\n$$')).toBe('\\[\n\\frac{a}{b}\n\\]\n');
  });

  it('writes an amsmath display environment as it is, outside \\[ \\]', () => {
    expect(body('$$\n\\begin{align*} a &= b \\end{align*}\n$$')).toBe('\\begin{align*} a &= b \\end{align*}\n');
    expect(body('$$\n\\begin{aligned} a &= b \\end{aligned}\n$$')).toBe('\\[\n\\begin{aligned} a &= b \\end{aligned}\n\\]\n');
  });

  it('writes the characters of a formula as math, and as text inside \\text and its kind', () => {
    expect(body('$α≤β x² ≤ ∞ αx$')).toBe('$\\alpha\\leq\\beta x^{2} \\leq \\infty \\alpha x$\n');
    expect(body('$\\text{é α} + \\mathrm{é} + \\mbox {ß}$')).toBe('$\\text{é \\ensuremath{\\alpha}} + \\mathrm{\\text{é}} + \\mbox {ß}$\n');
  });

  it('writes a formula with a dollar inside it between \\( and \\)', () => {
    expect(body('\\(\\text{costs } \\$5\\)')).toBe('\\(\\text{costs } \\$5\\)\n');
  });
});

describe('LaTeX of code and tables', () => {
  it('writes code with every character as itself, quotes straight, tabs to the next tab stop', () => {
    expect(body('```python\n\tx = \'a\' # 100% {b} \\ `c` -- ├─\n```')).toBe(
      '\\begin{small}\n\\begin{alltt}\n  x = \\textquotesingle{}a\\textquotesingle{} \\# 100\\% \\{b\\} \\textbackslash{} \\textasciigrave{}c\\textasciigrave{} -- ├─\n\\end{alltt}\n\\end{small}\n',
    );
    expect(body('Run `a_b "c"`.')).toBe('Run \\texttt{a\\_b \\textquotedbl{}c\\textquotedbl{}}.\n');
  });

  it('writes a table as a tabularx with the columns aligned as written and its header in bold', () => {
    expect(body('| L | C | R |\n|:--|:-:|--:|\n| a<br>b | $x$ | *c* |\n| \\* | 2 | 3 |')).toBe(
      [
        '\\begin{tabularx}{\\linewidth}{>{\\raggedright\\arraybackslash}X >{\\centering\\arraybackslash}X >{\\raggedleft\\arraybackslash}X}',
        '\\toprule',
        '\\textbf{L} & \\textbf{C} & \\textbf{R} \\\\',
        '\\midrule',
        'a\\leavevmode\\newline{}b & $x$ & \\emph{c} \\\\',
        '{}* & 2 & 3 \\\\',
        '\\bottomrule',
        '\\end{tabularx}',
        '',
      ].join('\n'),
    );
  });
});

describe('LaTeX of pictures', () => {
  it('lists each data: picture as a file to copy or to draw, and links a picture on the web', () => {
    const markdown = `![a](${PNG}) ![b](${JPEG}) ![c](${GIF}) ![web](https://ex.am/p.png)\n\n${SVG_FENCE}`;
    const draft = blockLatexDraft({ doc: doc({ title: 'T', blocks: [{ markdown, beside: false }] }), blockId: 'block-0' });
    expect(draft.pictures.map((picture) => [picture.path, picture.make])).toEqual([
      ['pictures/picture-1.png', 'file'],
      ['pictures/picture-2.jpg', 'file'],
      ['pictures/picture-3.png', 'raster'],
      ['pictures/picture-4.png', 'vector'],
    ]);
    expect(draft.pictures[0]?.url).toBe(PNG);
    expect(draft.pictures[3]?.url.startsWith('data:image/svg+xml;base64,')).toBe(true);
    const widths = new Map(draft.pictures.map((picture) => [picture.path, 300]));
    expect(draft.finish(widths).latex).toContain('\\href{https://ex.am/p.png}{web}');
  });

  it('draws a picture at its {width=NN%}, or as wide as it prints at its natural size, never past the line', () => {
    const markdown = `![a](${PNG}){width=30%} ![b](${PNG}) ![c](${PNG})`;
    const draft = blockLatexDraft({ doc: doc({ title: 'T', blocks: [{ markdown, beside: false }] }), blockId: 'block-0' });
    // 300 CSS px print 225 bp wide; A4 less 25 mm margins leaves 453.5 bp of line.
    const latex = draft.finish(new Map([['pictures/picture-2.png', 300], ['pictures/picture-3.png', 900]])).latex;
    expect(latex).toBe(
      '\\includegraphics[width=0.3\\linewidth]{pictures/picture-1.png} \\includegraphics[width=0.496\\linewidth]{pictures/picture-2.png} \\includegraphics[width=\\linewidth]{pictures/picture-3.png}\n',
    );
    expect(() => draft.finish(new Map([['pictures/picture-2.png', 300]]))).toThrow('no natural width was given for pictures/picture-3.png');
  });

  it('writes an SVG drawing the XML parser rejects as its source', () => {
    const draft = blockLatexDraft({
      doc: doc({ title: 'T', blocks: [{ markdown: '```svg\n<svg><rect></svg>\n```', beside: false }] }),
      blockId: 'block-0',
    });
    expect(draft.pictures).toEqual([]);
    expect(draft.finish(new Map()).latex).toContain('\\begin{alltt}\n\\textless{}svg\\textgreater{}');
  });

  it('numbers a block\'s pictures as the whole document does', () => {
    const twoBlocks = doc({
      title: 'T',
      blocks: [
        { markdown: `![a](${PNG}) ![w](https://ex.am/w.png)`, beside: false },
        { markdown: `![b](${PNG})`, beside: false },
      ],
    });
    expect(blockLatexDraft({ doc: twoBlocks, blockId: 'block-1' }).pictures.map((picture) => picture.path)).toEqual([
      'pictures/picture-2.png',
    ]);
    expect(documentLatexDraft(twoBlocks).pictures.map((picture) => picture.path)).toEqual([
      'pictures/picture-1.png',
      'pictures/picture-2.png',
    ]);
  });
});

describe('LaTeX of a whole document', () => {
  it('is a pdfLaTeX file with the preamble and every block, and without the title', () => {
    const latex = documentLatexDraft(
      doc({ title: 'Notes on α', blocks: [{ markdown: '## One', beside: false }, { markdown: 'Two', beside: false }] }),
    ).finish(new Map()).latex;
    expect(latex.startsWith('% Compile with pdfLaTeX.\n\\documentclass[11pt]{article}\n\\usepackage[a4paper,margin=25mm]{geometry}\n')).toBe(true);
    expect(latex).toContain('\\usepackage{hyperref}\n\\providecommand{\\N}{\\mathbb{N}}');
    expect(latex.endsWith('\n\n\\begin{document}\n\\section*{One}\n\nTwo\n\n\\end{document}\n')).toBe(true);
    expect(latex).not.toContain('Notes on');
    expect(latex).not.toContain('\\maketitle');
  });

  it('puts blocks side by side into a row of minipages', () => {
    const latex = documentLatexDraft(
      doc({ title: 'T', blocks: [{ markdown: 'a', beside: false }, { markdown: 'b', beside: true }, { markdown: 'c', beside: false }] }),
    ).finish(new Map()).latex;
    expect(latex).toContain(
      [
        '\\noindent',
        '\\begin{minipage}[t]{\\dimexpr(\\linewidth-1.5em*1)/2\\relax}',
        '\\setlength{\\parskip}{\\columnparskip}',
        '\\vspace{0pt}',
        'a',
        '\\end{minipage}%',
        '\\hspace{1.5em}%',
        '\\begin{minipage}[t]{\\dimexpr(\\linewidth-1.5em*1)/2\\relax}',
        '\\setlength{\\parskip}{\\columnparskip}',
        '\\vspace{0pt}',
        'b',
        '\\end{minipage}%',
        '',
        'c',
      ].join('\n'),
    );
  });

  it('puts a whole group beside a block into one minipage of the row, holding the group\'s own rows', () => {
    const draft = doc({
      title: 'T',
      blocks: [
        { markdown: 'a', beside: false },
        { markdown: 'b', beside: true },
        { markdown: 'c', beside: false },
        { markdown: 'd', beside: true },
      ],
    });
    draft.blocks = draft.blocks.map((block, index) => ({ ...block, groupId: index === 0 ? null : 'g' }));
    const width = '\\dimexpr(\\linewidth-1.5em*1)/2\\relax';
    const row = (bodies: string[]): string =>
      [
        '\\noindent',
        bodies
          .map((body) => [`\\begin{minipage}[t]{${width}}`, '\\setlength{\\parskip}{\\columnparskip}', '\\vspace{0pt}', body, '\\end{minipage}%'].join('\n'))
          .join('\n\\hspace{1.5em}%\n'),
      ].join('\n');
    const latex = documentLatexDraft(draft).finish(new Map()).latex;
    expect(latex).toContain(`\\begin{document}\n${row(['a', `b\n\n${row(['c', 'd'])}`])}\n\n\\end{document}`);
  });

  it('lists the characters of every block that pdfLaTeX has no form for', () => {
    const output = documentLatexDraft(
      doc({ title: 'A 🚀', blocks: [{ markdown: '😀', beside: false }, { markdown: '✨', beside: false }] }),
    ).finish(new Map());
    expect(output.unsupportedCharacters).toEqual(['😀', '✨']);
  });
});
