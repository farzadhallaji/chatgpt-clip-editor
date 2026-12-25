/**
 * The editor's Markdown -> LaTeX for pdfLaTeX: a whole document as a `.tex` file, or the body of one
 * block to paste into a document of one's own.
 *
 * It walks the very tokens `renderMarkdown` draws (see `parseMarkdown`), so math, SVG fences, picture
 * widths and every other rule of ./markdown.ts mean the same here. The TeX of a formula is written as
 * it was typed; everything else is escaped. Headings keep their ranks, the highest rank present
 * becoming `\section*` (unnumbered, as headings show on screen). Blocks side by side become a row of
 * top-aligned minipages; a whole group beside something is one of them, holding its own rows. A card
 * (see `DivLayout` in ./markdown.ts) is drawn with tcolorbox: a box with a grey frame, a shade or its
 * own paint, or a card with a width, is a breakable box (a long card goes on over the page), a grid
 * rows of equal top-aligned columns, a row one line of them. Only a box on the page itself breaks:
 * one inside another box or in a column is kept on one page, and cut off at its foot if it is taller.
 *
 * Pictures. LaTeX includes a picture from a file, so the LaTeX names one per picture,
 * `pictures/picture-N.png` (or `.jpg`), N counting the pictures of the whole document, and a draft
 * lists what each file is made from: a PNG or JPEG `data:` picture is its own file; an SVG drawing and
 * every other picture type are drawn into a PNG (see src/editor/latexOutput.ts). A picture with a
 * `{width=NN%}` takes that share of the line — one that is a part of a row on its own, that share of
 * the row, as in the editor, at most its cell. One at its natural size is as wide as it prints from the
 * editor: CSS pixels at 96 to the inch, as a share of the page's text width — or, in a card, of the
 * width of the column it is in, the page's text width shared out among the columns of every grid and
 * row around it and cut to a sized card's width (frames and gaps left out, a few points at most). That size is only known
 * once the picture is decoded, so a draft is finished with the natural widths. A picture on the web is
 * written as a link to it, since LaTeX cannot include one.
 *
 * Characters. pdfLaTeX typesets UTF-8 text only for the characters its input encoding defines
 * (`PDFLATEX_TEXT_CHARACTERS`); in math it reads none at all. Greek letters, operators, arrows,
 * sub- and superscripts and the like are written as the commands that draw them; invisible ones
 * (zero-width spaces, emoji variation selectors) are dropped. Any other character is written as a
 * visible `[U+XXXX]`, so the file still compiles, and the output lists it.
 */

import type { Token } from 'markdown-it';
import type { BlockRun, Doc } from '../model';
import { docRows } from '../model';
import {
  TOKEN_DIV_CLOSE,
  TOKEN_DIV_OPEN,
  TOKEN_MATH_DISPLAY,
  TOKEN_MATH_INLINE,
  TOKEN_SVG,
  divLayoutOf,
  fenceIsSvg,
  isPicturePart,
  lightPictureSource,
  parseMarkdown,
  svgDrawingSource,
} from './markdown';
import type { DivLayout, ParsedMarkdown } from './markdown';

/**
 * A picture file the LaTeX includes, at `path` beside the `.tex` file, and what it is made from:
 * `file` — the bytes of the `data:` URL are the file; `vector` — an SVG drawing, drawn into a PNG
 * finer than its size on screen; `raster` — any other picture, drawn into a PNG at its own size.
 */
export type LatexPictureSource = { path: string; url: string; make: 'file' | 'vector' | 'raster' };

/** The LaTeX, and the characters it writes as `[U+XXXX]` because pdfLaTeX has no form for them. */
export type LatexOutput = { latex: string; unsupportedCharacters: string[] };

/**
 * LaTeX that still needs the natural width, in CSS pixels, of every picture it shows at its natural
 * size, keyed by the picture's path. `finish` throws for a missing one.
 */
export type LatexDraft = {
  pictures: LatexPictureSource[];
  finish: (naturalWidthsPx: ReadonlyMap<string, number>) => LatexOutput;
};

/** The page of a `.tex` export: A4 (ISO 216: 210 mm wide) with 25 mm margins, 11 pt type. */
const PAPER_OPTION = 'a4paper';
const PAPER_WIDTH_MM = 210;
const MARGIN_MM = 25;
const FONT_SIZE_OPTION = '11pt';
const BP_PER_MM = 72 / 25.4;
/** CSS has 96 px to the inch and PostScript points (`bp`) are 72 to the inch. */
const BP_PER_CSS_PX = 72 / 96;
const TEXT_WIDTH_BP = (PAPER_WIDTH_MM - 2 * MARGIN_MM) * BP_PER_MM;

/** The gap between blocks side by side: `.cd-row`'s column-gap in static/document.css. */
const COLUMN_GAP = '1.5em';
/**
 * A card's spacing, from static/document.css: between the parts of a card (`.cd-card` gap), between
 * the blocks of a box (`.cd-card-box` gap), between a grid's rows and its columns, and between the
 * parts of a row.
 */
const CARD_GAP = '0.5em';
const BOX_GAP = '0.25em';
const GRID_ROW_GAP = '1em';
const GRID_COLUMN_GAP = '0.75em';
const ROW_GAP = '0.5em';
/**
 * The inside of a framed, shaded or painted part of a card on paper, from static/document.css scaled
 * to an 11 pt page: a card's padding and corners, a box's or a row's, and the frame's line.
 */
const CARD_PANEL = { padding: { x: '8pt', y: '8pt' }, arc: '6pt' };
const BOX_PANEL = { padding: { x: '6pt', y: '4pt' }, arc: '4pt' };
const FRAME_RULE = '0.4pt';
/** How far a line of text reaches above its baseline: the height of an `l` in the font in use. */
const TEXT_LINE_HEIGHT = '\\fontcharht\\font`l';
/**
 * The lines of a box a page must hold before the box starts on it: `tcolorbox`'s `lines before
 * break`, which this writer leaves as the package sets it (2, tcbbreakable.code.tex), and a line more
 * for the spacing between the box and what comes before it.
 */
const BOX_LINES_BEFORE_BREAK = 3;

/**
 * A card's colours on paper, as `#rrggbb`: the frame (`--cd-rule`) and the shade
 * (`--cd-card-surface`) of the light palette in static/document.css — test/theme.test.ts holds them
 * equal — and the ink on a dark paint.
 */
export const CARD_FRAME_COLOR = '#d8d8d8';
export const CARD_SURFACE_COLOR = '#f3f4f6';
const DARK_PAINT_INK = 'white';

/** Where a tab in code moves to: `tab-size` of `.cd-content pre` in static/document.css. */
const TAB_STOP = 2;

const PICTURE_FOLDER = 'pictures';

/**
 * The heading ranks of LaTeX's article class, highest first. The highest heading rank present takes
 * the first; ranks below the fifth all take the fifth.
 */
const SECTION_COMMANDS: readonly string[] = ['section', 'subsection', 'subsubsection', 'paragraph', 'subparagraph'];

/** enumerate's counter at each depth; LaTeX itself allows no deeper list. */
const ENUMERATE_COUNTERS: readonly string[] = ['enumi', 'enumii', 'enumiii', 'enumiv'];

/**
 * What every command the body may write needs, in the order LaTeX wants them (hyperref last); the
 * space between paragraphs kept for the columns of a row, as a minipage sets it to none; and the
 * KaTeX shorthands for ℕ, ℝ and ℤ, which LaTeX lacks.
 */
const PREAMBLE: readonly string[] = [
  `\\usepackage[${PAPER_OPTION},margin=${String(MARGIN_MM)}mm]{geometry}`,
  '\\usepackage[T1]{fontenc}',
  '\\usepackage[utf8]{inputenc}',
  '\\usepackage{lmodern}',
  '\\usepackage{textcomp}',
  '\\usepackage{pmboxdraw}',
  '\\usepackage{amsmath,amssymb,mathtools}',
  '\\usepackage{bm}',
  '\\usepackage{xcolor}',
  '\\usepackage{tcolorbox}',
  '\\tcbuselibrary{skins,breakable}',
  '\\usepackage{cancel}',
  '\\usepackage{pifont}',
  '\\usepackage{graphicx}',
  '\\usepackage{alltt}',
  '\\usepackage{tabularx,booktabs}',
  '\\usepackage[normalem]{ulem}',
  '\\usepackage{parskip}',
  '\\newlength{\\columnparskip}',
  '\\setlength{\\columnparskip}{\\parskip}',
  '\\usepackage{hyperref}',
  '\\providecommand{\\N}{\\mathbb{N}}',
  '\\providecommand{\\R}{\\mathbb{R}}',
  '\\providecommand{\\Z}{\\mathbb{Z}}',
];

/**
 * The code points above ASCII that pdfLaTeX typesets as they are, with the preamble above: what the
 * utf8 input encoding defines for the T1 and TS1 font encodings, plus pmboxdraw's box drawing. Read
 * off TeX Live 2022's pdfTeX by testing `\u8:<char>` for every code point up to U+2FFF and U+FB00 to
 * U+FB06; every one was then typeset in a test document. Six of them (Ĳ ĳ ẞ ‱ ℠ ™) have no glyph in
 * the typewriter font, so inside code pdfLaTeX warns and leaves them out.
 */
const PDFLATEX_TEXT_CHARACTERS: readonly (readonly [number, number])[] = [
  [0x00a0, 0x0125], [0x0128, 0x0137], [0x0139, 0x013e], [0x0141, 0x0148], [0x014a, 0x0165],
  [0x0168, 0x017e], [0x0192, 0x0192], [0x01c4, 0x01d4], [0x01e2, 0x01e3], [0x01e6, 0x01eb],
  [0x01f0, 0x01f0], [0x01f4, 0x01f5], [0x0218, 0x021b], [0x0232, 0x0233], [0x0237, 0x0237],
  [0x02c6, 0x02c7], [0x02d8, 0x02d9], [0x02db, 0x02dd], [0x0e3f, 0x0e3f], [0x1e02, 0x1e03],
  [0x1e0d, 0x1e0d], [0x1e1e, 0x1e21], [0x1e25, 0x1e25], [0x1e30, 0x1e31], [0x1e37, 0x1e37],
  [0x1e43, 0x1e43], [0x1e45, 0x1e45], [0x1e47, 0x1e47], [0x1e5b, 0x1e5b], [0x1e63, 0x1e63],
  [0x1e6d, 0x1e6d], [0x1e8e, 0x1e91], [0x1e9e, 0x1e9e], [0x1ef2, 0x1ef3], [0x200c, 0x200c],
  [0x2010, 0x2016], [0x2018, 0x201a], [0x201c, 0x201e], [0x2020, 0x2022], [0x2026, 0x2026],
  [0x2030, 0x2031], [0x2039, 0x203b], [0x203d, 0x203d], [0x2044, 0x2044], [0x204e, 0x204e],
  [0x2052, 0x2052], [0x20a1, 0x20a1], [0x20a4, 0x20a4], [0x20a6, 0x20a6], [0x20a9, 0x20a9],
  [0x20ab, 0x20ac], [0x20b1, 0x20b1], [0x2103, 0x2103], [0x2116, 0x2117], [0x211e, 0x211e],
  [0x2120, 0x2120], [0x2122, 0x2122], [0x2126, 0x2127], [0x212e, 0x212e], [0x2190, 0x2193],
  [0x2329, 0x232a], [0x2422, 0x2423], [0x2500, 0x2503], [0x250c, 0x2524], [0x252c, 0x254b],
  [0x2550, 0x256c], [0x2574, 0x259f], [0x25e6, 0x25e6], [0x25ef, 0x25ef], [0x266a, 0x266a],
  [0x27e8, 0x27e9], [0xfb00, 0xfb06],
];

/**
 * Characters drawn by a math command: written as it in math, and inside `\ensuremath` in text where
 * pdfLaTeX has no text form of its own (see `PDFLATEX_TEXT_CHARACTERS`).
 */
const MATH_FORMS: ReadonlyMap<string, string> = new Map([
  ['α', '\\alpha'], ['β', '\\beta'], ['γ', '\\gamma'], ['δ', '\\delta'], ['ε', '\\varepsilon'],
  ['ζ', '\\zeta'], ['η', '\\eta'], ['θ', '\\theta'], ['ι', '\\iota'], ['κ', '\\kappa'],
  ['λ', '\\lambda'], ['μ', '\\mu'], ['ν', '\\nu'], ['ξ', '\\xi'], ['ο', 'o'], ['π', '\\pi'],
  ['ρ', '\\rho'], ['ς', '\\varsigma'], ['σ', '\\sigma'], ['τ', '\\tau'], ['υ', '\\upsilon'],
  ['φ', '\\varphi'], ['χ', '\\chi'], ['ψ', '\\psi'], ['ω', '\\omega'], ['ϑ', '\\vartheta'],
  ['ϕ', '\\phi'], ['ϖ', '\\varpi'], ['ϵ', '\\epsilon'], ['ϱ', '\\varrho'], ['ϰ', '\\varkappa'],
  ['Α', '\\mathrm{A}'], ['Β', '\\mathrm{B}'], ['Γ', '\\Gamma'], ['Δ', '\\Delta'], ['Ε', '\\mathrm{E}'],
  ['Ζ', '\\mathrm{Z}'], ['Η', '\\mathrm{H}'], ['Θ', '\\Theta'], ['Ι', '\\mathrm{I}'], ['Κ', '\\mathrm{K}'],
  ['Λ', '\\Lambda'], ['Μ', '\\mathrm{M}'], ['Ν', '\\mathrm{N}'], ['Ξ', '\\Xi'], ['Ο', '\\mathrm{O}'],
  ['Π', '\\Pi'], ['Ρ', '\\mathrm{P}'], ['Σ', '\\Sigma'], ['Τ', '\\mathrm{T}'], ['Υ', '\\Upsilon'],
  ['Φ', '\\Phi'], ['Χ', '\\mathrm{X}'], ['Ψ', '\\Psi'], ['Ω', '\\Omega'], ['\u2126', '\\Omega'],
  ['µ', '\\mu'], ['×', '\\times'], ['÷', '\\div'], ['±', '\\pm'], ['¬', '\\neg'], ['·', '\\cdot'],
  ['°', '^{\\circ}'], ['¹', '^{1}'], ['²', '^{2}'], ['³', '^{3}'], ['¼', '\\tfrac{1}{4}'],
  ['½', '\\tfrac{1}{2}'], ['¾', '\\tfrac{3}{4}'], ['⅓', '\\tfrac{1}{3}'], ['⅔', '\\tfrac{2}{3}'],
  ['⅛', '\\tfrac{1}{8}'],
  ['∀', '\\forall'], ['∂', '\\partial'], ['∃', '\\exists'], ['∄', '\\nexists'], ['∅', '\\emptyset'],
  ['∆', '\\Delta'], ['∇', '\\nabla'], ['∈', '\\in'], ['∉', '\\notin'], ['∋', '\\ni'], ['∌', '\\not\\ni'],
  ['∏', '\\prod'], ['∐', '\\coprod'], ['∑', '\\sum'], ['−', '-'], ['∓', '\\mp'], ['∕', '/'],
  ['∖', '\\setminus'], ['∗', '\\ast'], ['∘', '\\circ'], ['∙', '\\bullet'], ['√', '\\surd'],
  ['∝', '\\propto'], ['∞', '\\infty'], ['∠', '\\angle'], ['∣', '\\mid'], ['∤', '\\nmid'],
  ['∥', '\\parallel'], ['∦', '\\nparallel'], ['∧', '\\wedge'], ['∨', '\\vee'], ['∩', '\\cap'],
  ['∪', '\\cup'], ['∫', '\\int'], ['∬', '\\iint'], ['∭', '\\iiint'], ['∮', '\\oint'],
  ['∴', '\\therefore'], ['∵', '\\because'], ['∶', ':'], ['∼', '\\sim'], ['≁', '\\nsim'],
  ['≃', '\\simeq'], ['≅', '\\cong'], ['≈', '\\approx'], ['≉', '\\not\\approx'], ['≍', '\\asymp'],
  ['≔', '\\coloneqq'], ['≕', '\\eqqcolon'], ['≜', '\\triangleq'], ['≠', '\\neq'], ['≡', '\\equiv'],
  ['≢', '\\not\\equiv'], ['≤', '\\leq'], ['≥', '\\geq'], ['≦', '\\leqq'], ['≧', '\\geqq'],
  ['≨', '\\lneqq'], ['≩', '\\gneqq'], ['≪', '\\ll'], ['≫', '\\gg'], ['≮', '\\nless'], ['≯', '\\ngtr'],
  ['≰', '\\nleq'], ['≱', '\\ngeq'], ['≲', '\\lesssim'], ['≳', '\\gtrsim'], ['≺', '\\prec'],
  ['≻', '\\succ'], ['≼', '\\preccurlyeq'], ['≽', '\\succcurlyeq'], ['⊂', '\\subset'], ['⊃', '\\supset'],
  ['⊄', '\\not\\subset'], ['⊅', '\\not\\supset'], ['⊆', '\\subseteq'], ['⊇', '\\supseteq'],
  ['⊈', '\\nsubseteq'], ['⊉', '\\nsupseteq'], ['⊊', '\\subsetneq'], ['⊋', '\\supsetneq'],
  ['⊎', '\\uplus'], ['⊓', '\\sqcap'], ['⊔', '\\sqcup'], ['⊕', '\\oplus'], ['⊖', '\\ominus'],
  ['⊗', '\\otimes'], ['⊘', '\\oslash'], ['⊙', '\\odot'], ['⊢', '\\vdash'], ['⊣', '\\dashv'],
  ['⊤', '\\top'], ['⊥', '\\perp'], ['⊨', '\\models'], ['⊲', '\\lhd'], ['⊳', '\\rhd'],
  ['⋀', '\\bigwedge'], ['⋁', '\\bigvee'], ['⋂', '\\bigcap'], ['⋃', '\\bigcup'], ['⋄', '\\diamond'],
  ['⋅', '\\cdot'], ['⋆', '\\star'], ['⋈', '\\bowtie'], ['⋮', '\\vdots'], ['⋯', '\\cdots'],
  ['⋱', '\\ddots'], ['⌈', '\\lceil'], ['⌉', '\\rceil'], ['⌊', '\\lfloor'], ['⌋', '\\rfloor'],
  ['⟨', '\\langle'], ['⟩', '\\rangle'], ['〈', '\\langle'], ['〉', '\\rangle'],
  ['ℂ', '\\mathbb{C}'], ['ℕ', '\\mathbb{N}'], ['ℙ', '\\mathbb{P}'], ['ℚ', '\\mathbb{Q}'],
  ['ℝ', '\\mathbb{R}'], ['ℤ', '\\mathbb{Z}'], ['ℓ', '\\ell'], ['ℏ', '\\hbar'], ['ℑ', '\\Im'],
  ['ℜ', '\\Re'], ['℘', '\\wp'], ['ℵ', '\\aleph'], ['ℬ', '\\mathcal{B}'], ['ℰ', '\\mathcal{E}'],
  ['ℱ', '\\mathcal{F}'], ['ℋ', '\\mathcal{H}'], ['ℐ', '\\mathcal{I}'], ['ℒ', '\\mathcal{L}'],
  ['ℳ', '\\mathcal{M}'], ['ℛ', '\\mathcal{R}'],
  ['←', '\\leftarrow'], ['↑', '\\uparrow'], ['→', '\\rightarrow'], ['↓', '\\downarrow'],
  ['↔', '\\leftrightarrow'], ['↕', '\\updownarrow'], ['↖', '\\nwarrow'], ['↗', '\\nearrow'],
  ['↘', '\\searrow'], ['↙', '\\swarrow'], ['↦', '\\mapsto'], ['↩', '\\hookleftarrow'],
  ['↪', '\\hookrightarrow'], ['↼', '\\leftharpoonup'], ['⇀', '\\rightharpoonup'],
  ['⇄', '\\rightleftarrows'], ['⇋', '\\leftrightharpoons'], ['⇌', '\\rightleftharpoons'],
  ['⇐', '\\Leftarrow'], ['⇑', '\\Uparrow'], ['⇒', '\\Rightarrow'], ['⇓', '\\Downarrow'],
  ['⇔', '\\Leftrightarrow'], ['⟵', '\\longleftarrow'], ['⟶', '\\longrightarrow'],
  ['⟷', '\\longleftrightarrow'], ['⟸', '\\Longleftarrow'], ['⟹', '\\Longrightarrow'],
  ['⟺', '\\Longleftrightarrow'], ['⟼', '\\longmapsto'],
  ['□', '\\square'], ['■', '\\blacksquare'], ['∎', '\\blacksquare'], ['△', '\\triangle'],
  ['▲', '\\blacktriangle'], ['▽', '\\triangledown'], ['▼', '\\blacktriangledown'], ['◊', '\\lozenge'],
  ['★', '\\bigstar'], ['○', '\\bigcirc'], ['●', '\\bullet'], ['◦', '\\circ'],
  ['′', "'"], ['″', "''"], ['‴', "'''"], ['✓', '\\checkmark'],
  ['⁰', '^{0}'], ['⁴', '^{4}'], ['⁵', '^{5}'], ['⁶', '^{6}'], ['⁷', '^{7}'], ['⁸', '^{8}'], ['⁹', '^{9}'],
  ['⁺', '^{+}'], ['⁻', '^{-}'], ['⁼', '^{=}'], ['⁽', '^{(}'], ['⁾', '^{)}'], ['ⁱ', '^{i}'], ['ⁿ', '^{n}'],
  ['ᵀ', '^{T}'],
  ['₀', '_{0}'], ['₁', '_{1}'], ['₂', '_{2}'], ['₃', '_{3}'], ['₄', '_{4}'], ['₅', '_{5}'], ['₆', '_{6}'],
  ['₇', '_{7}'], ['₈', '_{8}'], ['₉', '_{9}'], ['₊', '_{+}'], ['₋', '_{-}'], ['₌', '_{=}'], ['₍', '_{(}'],
  ['₎', '_{)}'], ['ₐ', '_{a}'], ['ₑ', '_{e}'], ['ₒ', '_{o}'], ['ₓ', '_{x}'], ['ₕ', '_{h}'], ['ₖ', '_{k}'],
  ['ₗ', '_{l}'], ['ₘ', '_{m}'], ['ₙ', '_{n}'], ['ₚ', '_{p}'], ['ₛ', '_{s}'], ['ₜ', '_{t}'], ['ᵢ', '_{i}'],
  ['ᵣ', '_{r}'], ['ᵤ', '_{u}'], ['ᵥ', '_{v}'], ['ⱼ', '_{j}'],
]);

/**
 * Characters with a text form of their own, used in text ahead of every other form and inside `\text`
 * in math when they have no math form. The empty ones are invisible and are dropped.
 */
const TEXT_FORMS: ReadonlyMap<string, string> = new Map([
  ['\u200b', ''], ['\u200d', ''], ['\u2060', ''], ['\ufeff', ''], ['\ufe0e', ''], ['\ufe0f', ''],
  ['\u2061', ''], ['\u2062', ''], ['\u2063', ''], ['\u2064', ''],
  ['\u2002', '\\enspace{}'], ['\u2003', '\\quad{}'], ['\u2007', '\\enspace{}'], ['\u2008', '\\,'],
  ['\u2009', '\\,'], ['\u200a', '\\,'], ['\u202f', '\\,'],
  ['⁰', '\\textsuperscript{0}'], ['⁴', '\\textsuperscript{4}'], ['⁵', '\\textsuperscript{5}'],
  ['⁶', '\\textsuperscript{6}'], ['⁷', '\\textsuperscript{7}'], ['⁸', '\\textsuperscript{8}'],
  ['⁹', '\\textsuperscript{9}'], ['⁺', '\\textsuperscript{+}'], ['⁻', '\\textsuperscript{-}'],
  ['⁼', '\\textsuperscript{=}'], ['⁽', '\\textsuperscript{(}'], ['⁾', '\\textsuperscript{)}'],
  ['ⁱ', '\\textsuperscript{i}'], ['ⁿ', '\\textsuperscript{n}'], ['ᵀ', '\\textsuperscript{T}'],
  ['₀', '\\textsubscript{0}'], ['₁', '\\textsubscript{1}'], ['₂', '\\textsubscript{2}'],
  ['₃', '\\textsubscript{3}'], ['₄', '\\textsubscript{4}'], ['₅', '\\textsubscript{5}'],
  ['₆', '\\textsubscript{6}'], ['₇', '\\textsubscript{7}'], ['₈', '\\textsubscript{8}'],
  ['₉', '\\textsubscript{9}'], ['₊', '\\textsubscript{+}'], ['₋', '\\textsubscript{-}'],
  ['₌', '\\textsubscript{=}'], ['₍', '\\textsubscript{(}'], ['₎', '\\textsubscript{)}'],
  ['ₐ', '\\textsubscript{a}'], ['ₑ', '\\textsubscript{e}'], ['ₒ', '\\textsubscript{o}'],
  ['ₓ', '\\textsubscript{x}'], ['ₕ', '\\textsubscript{h}'], ['ₖ', '\\textsubscript{k}'],
  ['ₗ', '\\textsubscript{l}'], ['ₘ', '\\textsubscript{m}'], ['ₙ', '\\textsubscript{n}'],
  ['ₚ', '\\textsubscript{p}'], ['ₛ', '\\textsubscript{s}'], ['ₜ', '\\textsubscript{t}'],
  ['ᵢ', '\\textsubscript{i}'], ['ᵣ', '\\textsubscript{r}'], ['ᵤ', '\\textsubscript{u}'],
  ['ᵥ', '\\textsubscript{v}'], ['ⱼ', '\\textsubscript{j}'],
  ['✔', '\\ding{52}'], ['✅', '\\ding{52}'], ['✕', '\\ding{54}'], ['✖', '\\ding{54}'], ['✗', '\\ding{55}'],
  ['✘', '\\ding{56}'], ['❌', '\\ding{56}'],
]);

/** The ASCII characters TeX gives a meaning of its own, in text and in code (\texttt and alltt). */
const TEXT_ESCAPES: ReadonlyMap<string, string> = new Map([
  ['\\', '\\textbackslash{}'], ['{', '\\{'], ['}', '\\}'], ['$', '\\$'], ['&', '\\&'], ['#', '\\#'],
  ['%', '\\%'], ['_', '\\_'], ['^', '\\textasciicircum{}'], ['~', '\\textasciitilde{}'],
  ['<', '\\textless{}'], ['>', '\\textgreater{}'], ['`', '\\textasciigrave{}'],
]);
/** In code a quote stays straight: T1 fonts would otherwise draw ' and " as curly quotes. */
const CODE_ESCAPES: ReadonlyMap<string, string> = new Map([
  ...TEXT_ESCAPES,
  ["'", '\\textquotesingle{}'],
  ['"', '\\textquotedbl{}'],
]);
/** Doubled, these become one glyph in T1 text fonts: an en dash, a closing quote, a low quote. */
const LIGATURE_CHARACTERS: ReadonlySet<string> = new Set(['-', "'", ',']);

/**
 * URL characters that cannot stay in a `\href` target as they are: percent-encoded, as a URL allows.
 * `%`, `#` and `&` are escaped instead, and hyperref turns them back into the characters themselves.
 */
const URL_PERCENT_ENCODED: ReadonlySet<string> = new Set(['\\', '{', '}', '^', '$', '"', '<', '>', '|', '`', ' ']);
const URL_ESCAPES: ReadonlyMap<string, string> = new Map([['%', '\\%'], ['#', '\\#'], ['&', '\\&']]);

/** Commands that set their argument as text, in math too. */
const TEXT_ARGUMENT_COMMANDS: ReadonlySet<string> = new Set([
  'text', 'textrm', 'textsf', 'texttt', 'textbf', 'textit', 'textup', 'textnormal', 'mbox', 'hbox',
]);

/** amsmath's display environments, which are written as they are rather than inside `\[ \]`. */
/** How many of the characters pdfLaTeX cannot typeset `unsupportedCharactersNote` names before it counts the rest. */
const NOTE_MAX_CHARACTERS = 5;
const MATH_ENVIRONMENT = /^\\begin\{(align|gather|multline|flalign|alignat|equation)(\*?)\}[\s\S]*\\end\{\1\2\}$/;
const LINE_BREAK_TAG = /^<br\s*\/?>$/i;
const TABLE_ALIGNMENT = /text-align:\s*(left|center|right)/;
/** A column with no alignment of its own is left-aligned, as GFM draws it. */
const UNALIGNED_COLUMN = 'left';
const COLUMN_SPECS: ReadonlyMap<string, string> = new Map([
  ['left', '>{\\raggedright\\arraybackslash}X'],
  ['center', '>{\\centering\\arraybackslash}X'],
  ['right', '>{\\raggedleft\\arraybackslash}X'],
]);

/**
 * `lineWidthBp`: how wide the line the picture is on is, roughly (see the module comment);
 * `columnWidthBp`: how wide what its `widthPercent` is a share of is — the line, or for a picture
 * that is a part of a row on its own, the row.
 */
type PicturePart = { path: string; widthPercent: number | null; lineWidthBp: number; columnWidthBp: number };
/** A finished block, but for the widths of its pictures. */
type Part = string | PicturePart;

/** What the conversion of one document or block gathers on the way. */
type Context = {
  unsupported: Set<string>;
  pictures: LatexPictureSource[];
  firstPictureNumber: number;
  /** The heading rank (1 for `#`) that becomes `\section*`. */
  topHeadingLevel: number;
};

/** The whole document as a `.tex` file: preamble and every block, rows as rows. Its title is left out. */
export function documentLatexDraft(doc: Doc): LatexDraft {
  const parsed = doc.blocks.map((block) => parseMarkdown(block.markdown));
  const context = newContext({ firstPictureNumber: 1, topHeadingLevel: topHeadingLevel(parsed) });
  const bodies = parsed.map((block) => blockParts(block, context));
  return {
    pictures: context.pictures,
    finish: (naturalWidthsPx) => {
      const blocksOf = (run: BlockRun): string[] =>
        bodies.slice(run.start, run.end + 1).map((parts) => finishParts(parts, naturalWidthsPx));
      const rows = docRows(doc.blocks).map((row) =>
        latexRow(row.items.map((item) => nonEmpty(item.rows.map((itemRow) => latexRow(blocksOf(itemRow)))).join('\n\n'))),
      );
      const lines = [
        '% Compile with pdfLaTeX.',
        `\\documentclass[${FONT_SIZE_OPTION}]{article}`,
        ...PREAMBLE,
        '',
        '\\begin{document}',
        nonEmpty(rows).join('\n\n'),
        '',
        '\\end{document}',
        '',
      ];
      return { latex: lines.join('\n'), unsupportedCharacters: [...context.unsupported] };
    },
  };
}

/**
 * One block's body, to paste into a LaTeX document of one's own: no preamble, no title. Its pictures
 * are numbered as in the whole document's LaTeX, so their names match the files a document export
 * writes.
 */
export function blockLatexDraft(input: { doc: Doc; blockId: string }): LatexDraft {
  const index = input.doc.blocks.findIndex((block) => block.id === input.blockId);
  const block = input.doc.blocks[index];
  if (block === undefined) throw new Error(`the document has no block "${input.blockId}"`);
  let earlierPictures = 0;
  for (const earlier of input.doc.blocks.slice(0, index)) {
    const parsedEarlier = parseMarkdown(earlier.markdown);
    const scratch = newContext({ firstPictureNumber: 1, topHeadingLevel: topHeadingLevel([parsedEarlier]) });
    blockParts(parsedEarlier, scratch);
    earlierPictures += scratch.pictures.length;
  }
  const parsed = parseMarkdown(block.markdown);
  const context = newContext({ firstPictureNumber: earlierPictures + 1, topHeadingLevel: topHeadingLevel([parsed]) });
  const parts = blockParts(parsed, context);
  return {
    pictures: context.pictures,
    finish: (naturalWidthsPx) => ({
      latex: `${finishParts(parts, naturalWidthsPx)}\n`,
      unsupportedCharacters: [...context.unsupported],
    }),
  };
}

/** Names the characters a LaTeX output writes as `[U+XXXX]`; `characters` is not empty. */
export function unsupportedCharactersNote(characters: readonly string[]): string {
  const first = characters[0];
  if (first === undefined) throw new Error('there is no character to name');
  const named = characters.slice(0, NOTE_MAX_CHARACTERS).map((character) => `${character} (${unicodeName(character)})`);
  const rest = characters.length - named.length;
  const list = rest > 0 ? `${named.join(', ')} and ${String(rest)} more` : named.join(', ');
  return `pdfLaTeX cannot typeset ${list}, so the LaTeX writes ${characters.length === 1 ? 'it' : 'each'} as its code, like [${unicodeName(first)}]`;
}

/** How a character's code point is written: `U+1F600`. */
function unicodeName(character: string): string {
  return `U+${codeOf(character).toString(16).toUpperCase().padStart(4, '0')}`;
}

function newContext(input: { firstPictureNumber: number; topHeadingLevel: number }): Context {
  return { unsupported: new Set(), pictures: [], firstPictureNumber: input.firstPictureNumber, topHeadingLevel: input.topHeadingLevel };
}

/** The highest heading rank among the blocks (1 for `#`); 1 when there is no heading at all. */
function topHeadingLevel(blocks: readonly ParsedMarkdown[]): number {
  const levels = blocks.flatMap((block) => block.tokens.filter((token) => token.type === 'heading_open').map(headingLevel));
  return levels.length === 0 ? 1 : Math.min(...levels);
}

function headingLevel(token: Token): number {
  return Number(token.tag.slice(1));
}

/** One column alone on its line as it is, or columns side by side as a row of minipages. */
function latexRow(columns: readonly string[]): string {
  return columns.length === 1 ? columns.join('') : minipageRow(columns);
}

/** The rows that hold something: an empty block's row would only add space. */
function nonEmpty(rows: readonly string[]): string[] {
  return rows.filter((row) => row.length > 0);
}

/**
 * A row of top-aligned columns, with the document's space between paragraphs. A `[t]` minipage lines
 * up on the baseline of its first line, which for a picture is the picture's bottom edge; the empty
 * `\vspace{0pt}` it opens with is a first line at its very top, so the columns line up on their tops,
 * as on screen.
 */
function minipageRow(blocks: readonly string[]): string {
  const width = `\\dimexpr(\\linewidth-${COLUMN_GAP}*${String(blocks.length - 1)})/${String(blocks.length)}\\relax`;
  const columns = blocks.map((body) => `\\begin{minipage}[t]{${width}}\n\\setlength{\\parskip}{\\columnparskip}\n\\vspace{0pt}\n${body}\n\\end{minipage}%`);
  // A kern, not glue: the columns' widths are rounded, and a line must not break between them.
  return `\\noindent\n${columns.join(`\n\\kern${COLUMN_GAP}%\n`)}`;
}

function finishParts(parts: readonly Part[], naturalWidthsPx: ReadonlyMap<string, number>): string {
  return parts
    .map((part) =>
      typeof part === 'string' ? part : `\\includegraphics[width=${lineShare(part, naturalWidthsPx)}\\linewidth]{${part.path}}`,
    )
    .join('')
    .trim();
}

/** The share of the line a picture takes, as written before `\linewidth` (empty for all of it). */
function lineShare(picture: PicturePart, naturalWidthsPx: ReadonlyMap<string, number>): string {
  let share: number;
  if (picture.widthPercent === null) {
    const widthPx = naturalWidthsPx.get(picture.path);
    if (widthPx === undefined || !(widthPx > 0)) throw new Error(`no natural width was given for ${picture.path}`);
    share = (widthPx * BP_PER_CSS_PX) / picture.lineWidthBp;
  } else {
    share = (picture.widthPercent / 100) * (picture.columnWidthBp / picture.lineWidthBp);
  }
  if (share >= 1) return '';
  const rounded = Number(share.toFixed(3));
  return rounded === 0 ? '0.001' : String(rounded);
}

/**
 * Collects LaTeX in parts. A command that reads an optional `[…]` or a `*` after it (`\item`, `\\`,
 * `\toprule`, `\midrule`) is written guarded: when the next text starts with one of those, `{}` goes
 * first, so it stays text.
 */
class Writer {
  readonly parts: Part[] = [];
  private guarded = false;

  write(text: string): void {
    if (text.length === 0) return;
    const first = text.charAt(0);
    this.parts.push(this.guarded && (first === '[' || first === '*') ? `{}${text}` : text);
    this.guarded = false;
  }

  writeGuarded(text: string): void {
    this.write(text);
    this.guarded = true;
  }

  /** A line break, unless what was written last already ends a line. */
  endLine(): void {
    const last = this.parts[this.parts.length - 1];
    if (typeof last === 'string' && last.endsWith('\n')) return;
    this.write('\n');
  }

  picture(part: PicturePart): void {
    this.parts.push(part);
    this.guarded = false;
  }
}

/** `lineWidthBp` and `columnWidthBp`: as a `PicturePart`'s, for the pictures the tokens hold. */
type Walk = {
  tokens: Token[];
  pictureWidths: ReadonlyMap<Token, number | null>;
  context: Context;
  writer: Writer;
  lineWidthBp: number;
  columnWidthBp: number;
};

function blockParts(parsed: ParsedMarkdown, context: Context): Part[] {
  const writer = new Writer();
  writeBlocks({ tokens: parsed.tokens, pictureWidths: parsed.pictureWidths, context, writer, lineWidthBp: TEXT_WIDTH_BP, columnWidthBp: TEXT_WIDTH_BP });
  return writer.parts;
}

function writeBlocks(walk: Walk): void {
  const { tokens, context, writer } = walk;
  let enumerateDepth = 0;
  for (let index = 0; index < tokens.length; index++) {
    const token = tokenAt(tokens, index);
    switch (token.type) {
      case 'heading_open': {
        const rank = Math.min(headingLevel(token) - context.topHeadingLevel, SECTION_COMMANDS.length - 1);
        writer.write(`\\${String(SECTION_COMMANDS[rank])}*{`);
        break;
      }
      case 'heading_close':
        writer.write('}\n\n');
        break;
      case 'paragraph_open':
        break;
      case 'paragraph_close':
        // A tight list's paragraphs are hidden: its items hold their text without a paragraph break.
        writer.write(token.hidden ? '\n' : '\n\n');
        break;
      case 'inline':
        writeInline({ walk, children: inlineChildren(token) });
        break;
      case 'bullet_list_open':
        writer.write('\\begin{itemize}\n');
        break;
      case 'bullet_list_close':
        writer.write('\\end{itemize}\n\n');
        break;
      case 'ordered_list_open': {
        enumerateDepth += 1;
        writer.write('\\begin{enumerate}\n');
        const start = token.attrGet('start');
        const counter = ENUMERATE_COUNTERS[enumerateDepth - 1];
        if (start !== null && counter !== undefined) writer.write(`\\setcounter{${counter}}{${String(Number(start) - 1)}}\n`);
        break;
      }
      case 'ordered_list_close':
        enumerateDepth -= 1;
        writer.write('\\end{enumerate}\n\n');
        break;
      case 'list_item_open': {
        const head = itemHead(tokens, index);
        if (head !== null) writer.write(itemBoxRoom(head));
        writer.writeGuarded('\\item ');
        if (head !== null) writer.write(itemLineBack(head));
        break;
      }
      case 'list_item_close':
        writer.endLine();
        break;
      case 'blockquote_open':
        writer.write('\\begin{quote}\n');
        break;
      case 'blockquote_close':
        writer.write('\\end{quote}\n\n');
        break;
      case 'hr':
        writer.write('\\noindent\\rule{\\linewidth}{0.4pt}\n\n');
        break;
      case 'fence':
        if (fenceIsSvg(token)) writeSvgDrawing({ walk, token });
        else writeCode({ code: token.content, context, writer });
        break;
      case 'code_block':
        writeCode({ code: token.content, context, writer });
        break;
      case TOKEN_SVG:
        writeSvgDrawing({ walk, token });
        break;
      case TOKEN_MATH_DISPLAY:
        writer.write(`${displayMath(token.content, context)}\n`);
        break;
      case 'html_block':
        writeHtmlBlock({ html: token.content, context, writer });
        break;
      case 'table_open':
        index = writeTable({ walk, start: index });
        break;
      case TOKEN_DIV_OPEN:
        index = writeDiv({ walk, start: index });
        break;
      default:
        throw new Error(`the LaTeX writer has no rule for a "${token.type}" token`);
    }
  }
}

function writeInline(input: { walk: Walk; children: Token[] }): void {
  const { context, writer, pictureWidths } = input.walk;
  for (const child of input.children) {
    switch (child.type) {
      case 'text':
        writer.write(escapeText(child.content, context));
        break;
      case 'softbreak':
        writer.write('\n');
        break;
      case 'hardbreak':
        writer.write('\\leavevmode\\newline\n');
        break;
      case 'code_inline':
        writer.write(`\\texttt{${escapeCode(child.content, context)}}`);
        break;
      case 'em_open':
        writer.write('\\emph{');
        break;
      case 'strong_open':
        writer.write('\\textbf{');
        break;
      case 's_open':
        writer.write('\\sout{');
        break;
      case 'em_close':
      case 'strong_close':
      case 's_close':
      case 'link_close':
        writer.write('}');
        break;
      case 'link_open':
        writer.write(`\\href{${latexUrl(requiredAttribute(child, 'href'))}}{`);
        break;
      case 'image':
        writeImage({
          token: child,
          widthPercent: pictureWidthOf(pictureWidths, child),
          lineWidthBp: input.walk.lineWidthBp,
          columnWidthBp: input.walk.columnWidthBp,
          context,
          writer,
        });
        break;
      case 'html_inline':
        // ChatGPT's tables arrive with <br> inside cells; every other tag is left out, its text kept.
        if (LINE_BREAK_TAG.test(child.content.trim())) writer.write('\\leavevmode\\newline{}');
        break;
      case TOKEN_MATH_INLINE:
        writer.write(inlineMath(child.content, context));
        break;
      case TOKEN_MATH_DISPLAY:
        writer.write(displayMath(child.content, context));
        break;
      default:
        throw new Error(`the LaTeX writer has no rule for a "${child.type}" token`);
    }
  }
}

function writeImage(input: {
  token: Token;
  widthPercent: number | null;
  lineWidthBp: number;
  columnWidthBp: number;
  context: Context;
  writer: Writer;
}): void {
  const src = requiredAttribute(input.token, 'src');
  if (!/^data:/i.test(src)) {
    const alt = input.token.content;
    const label = alt.trim().length === 0 ? src : alt;
    input.writer.write(`\\href{${latexUrl(src)}}{${escapeText(label, input.context)}}`);
    return;
  }
  const url = lightPictureSource(src);
  const typeMatch = /^data:([^;,]*)/i.exec(url);
  const type = typeMatch === null ? '' : String(typeMatch[1]).toLowerCase();
  const picture = {
    url,
    widthPercent: input.widthPercent,
    lineWidthBp: input.lineWidthBp,
    columnWidthBp: input.columnWidthBp,
    context: input.context,
    writer: input.writer,
  };
  if (type === 'image/png') addPicture({ ...picture, make: 'file', extension: 'png' });
  else if (type === 'image/jpeg') addPicture({ ...picture, make: 'file', extension: 'jpg' });
  else if (type === 'image/svg+xml') addPicture({ ...picture, make: 'vector', extension: 'png' });
  else addPicture({ ...picture, make: 'raster', extension: 'png' });
}

function writeSvgDrawing(input: { walk: Walk; token: Token }): void {
  const { context, writer, pictureWidths } = input.walk;
  const url = svgDrawingSource(input.token.content);
  // The editor shows a drawing the XML parser rejects as its source; so does the LaTeX.
  if (url === null) {
    writeCode({ code: input.token.content, context, writer });
    return;
  }
  addPicture({
    url,
    make: 'vector',
    extension: 'png',
    widthPercent: pictureWidthOf(pictureWidths, input.token),
    lineWidthBp: input.walk.lineWidthBp,
    columnWidthBp: input.walk.columnWidthBp,
    context,
    writer,
  });
  writer.write('\n\n');
}

function addPicture(input: {
  url: string;
  make: LatexPictureSource['make'];
  extension: string;
  widthPercent: number | null;
  lineWidthBp: number;
  columnWidthBp: number;
  context: Context;
  writer: Writer;
}): void {
  const number = input.context.firstPictureNumber + input.context.pictures.length;
  const path = `${PICTURE_FOLDER}/picture-${String(number)}.${input.extension}`;
  input.context.pictures.push({ path, url: input.url, make: input.make });
  input.writer.picture({ path, widthPercent: input.widthPercent, lineWidthBp: input.lineWidthBp, columnWidthBp: input.columnWidthBp });
}

function pictureWidthOf(pictureWidths: ReadonlyMap<Token, number | null>, token: Token): number | null {
  const width = pictureWidths.get(token);
  if (width === undefined) throw new Error('a picture reached the LaTeX writer without its width');
  return width;
}

function writeCode(input: { code: string; context: Context; writer: Writer }): void {
  const body = escapeCode(input.code, input.context);
  const ended = body.endsWith('\n') ? body : `${body}\n`;
  input.writer.write(`\\begin{small}\n\\begin{alltt}\n${ended}\\end{alltt}\n\\end{small}\n\n`);
}

/** A raw HTML block other than an SVG drawing: its text, without the tags. */
function writeHtmlBlock(input: { html: string; context: Context; writer: Writer }): void {
  const withBreaks = input.html.replace(/<br\s*\/?>/gi, '\n');
  const text = new DOMParser().parseFromString(withBreaks, 'text/html').body.textContent;
  const lines = text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => escapeText(line, input.context));
  if (lines.length > 0) input.writer.write(`${lines.join('\\leavevmode\\newline\n')}\n\n`);
}

/**
 * Writes the fenced div that opens at `start`; returns the index of its closing token. A box or a card
 * is one panel, the blocks in it one under another; a grid puts its parts in rows of equal columns, a
 * row puts all of its parts side by side. Any other div is only what is in it.
 */
function writeDiv(input: { walk: Walk; start: number }): number {
  const { tokens, writer } = input.walk;
  const open = tokenAt(tokens, input.start);
  const end = divEnd(tokens, input.start);
  const layout = divLayoutOf(open);
  const inside = tokens.slice(input.start + 1, end);
  if (layout.kind === null) {
    writeBlocks({ ...input.walk, tokens: inside });
    return end;
  }
  // A card with a `width=NN%` takes that share of the line (its panel says so), everything in it
  // sized to match.
  const lineWidthBp = layout.widthPercent === null ? input.walk.lineWidthBp : (input.walk.lineWidthBp * layout.widthPercent) / 100;
  const walk = { ...input.walk, lineWidthBp, columnWidthBp: lineWidthBp };
  const panel = panelOf(layout);
  writer.write(panel.open);
  if (layout.kind === 'grid' || layout.kind === 'row') {
    const cells = childRanges(inside, open.level + 1).map((range) => inside.slice(range.start, range.end));
    const perLine = layout.kind === 'row' ? cells.length : layout.columns === null ? 1 : layout.columns;
    const gap = layout.kind === 'row' ? ROW_GAP : GRID_COLUMN_GAP;
    const width = `\\dimexpr(\\linewidth-${gap}*${String(perLine - 1)})/${String(perLine)}\\relax`;
    // A row's parts meet on their middles when it centres them, a grid's always on their tops.
    const aligned = layout.kind === 'row' && layout.center ? 'c' : 't';
    cells.forEach((cell, at) => {
      if (at % perLine === 0) writer.write(at === 0 ? '\\noindent\n' : `\\par\\vspace{${GRID_ROW_GAP}}\\noindent\n`);
      // A kern, not glue: the cells' widths are rounded, and a line must not break between them.
      else writer.write(`\\kern${gap}%\n`);
      writer.write(`\\begin{minipage}[${aligned}]{${width}}\n${aligned === 't' ? '\\vspace{0pt}\n' : ''}`);
      writer.write(`\\setlength{\\parskip}{${BOX_GAP}}\n${layout.center ? '\\centering\n' : ''}`);
      const cellWidthBp = walk.lineWidthBp / perLine;
      // A picture that is a part of a row on its own takes its share of the row, as in the editor.
      const columnWidthBp = layout.kind === 'row' && isPicturePart(cell) ? walk.lineWidthBp : cellWidthBp;
      writeBlocks({ ...walk, tokens: cell, lineWidthBp: cellWidthBp, columnWidthBp });
      writer.endLine();
      writer.write('\\end{minipage}%\n');
    });
    writer.write('\\par\n');
  } else {
    writeBlocks({ ...walk, tokens: inside });
  }
  writer.endLine();
  writer.write(panel.close);
  return end;
}

/**
 * What goes around a part of a card: `open` and `close`, and for a `tcolorbox` how far below its top
 * its content starts (`contentTop`, its frame's line and its padding), null for none.
 */
type Panel = { open: string; close: string; contentTop: string | null };

/**
 * What goes around a part of a card. One with a frame, a shade, a paint or a width is a breakable
 * `tcolorbox`, which a page can cut through when the box is on the page itself (tcolorbox breaks no
 * box inside another box or a minipage), the blocks in it spaced as on screen and the space
 * around it the paragraph spacing of what holds it; one without is only centred, if it says so. A
 * frame is drawn grey without changing the ink of what is in it; a dark paint's ink is white.
 */
function panelOf(layout: DivLayout): Panel {
  const gap = layout.kind === 'card' ? CARD_GAP : BOX_GAP;
  const settings = [`\\setlength{\\parskip}{${gap}}`];
  if (layout.center) settings.push('\\centering');
  const paint = layout.fill !== null ? layout.fill : layout.surface ? CARD_SURFACE_COLOR : null;
  if (!layout.border && paint === null && layout.widthPercent === null) {
    return layout.center ? { open: '{\\centering\n', close: '\\par}\n\n', contentTop: null } : { open: '', close: '\n', contentTop: null };
  }
  const look: string[] = [];
  let contentTop = '0pt';
  if (!layout.border && paint === null) {
    look.push('blanker');
  } else {
    const panel = layout.kind === 'card' ? CARD_PANEL : BOX_PANEL;
    contentTop = `${layout.border ? FRAME_RULE : '0pt'}+${panel.padding.y}`;
    const frame = xcolorRgb(CARD_FRAME_COLOR);
    // A frame round no paint is a line: what holds the part, a paint say, shows through it.
    if (paint === null) look.push('enhanced', 'frame hidden', 'interior hidden', `borderline={${FRAME_RULE}}{0pt}{draw=${frame}}`, `boxrule=${FRAME_RULE}`);
    else look.push(`colframe=${layout.border ? frame : xcolorRgb(paint)}`, `boxrule=${layout.border ? FRAME_RULE : '0pt'}`, `colback=${xcolorRgb(paint)}`);
    look.push(
      `coltext=${layout.dark ? DARK_PAINT_INK : '.'}`,
      `arc=${panel.arc}`,
      'boxsep=0pt',
      `left=${panel.padding.x}`,
      `right=${panel.padding.x}`,
      `top=${panel.padding.y}`,
      `bottom=${panel.padding.y}`,
    );
  }
  if (layout.widthPercent !== null) look.push(`width=${String(layout.widthPercent / 100)}\\linewidth`);
  const options = [...look, 'breakable', 'before skip=\\parskip', 'after skip=\\parskip'];
  return { open: `\\begin{tcolorbox}[${options.join(',')}]\n${settings.join('\n')}\n`, close: '\\end{tcolorbox}\n\n', contentTop };
}

/** The index of the `div_close` that ends the fenced div opening at `start`. */
function divEnd(tokens: Token[], start: number): number {
  const open = tokenAt(tokens, start);
  const end = tokens.findIndex((token, index) => index > start && token.type === TOKEN_DIV_CLOSE && token.level === open.level);
  if (end === -1) throw new Error('a fenced div has no end');
  return end;
}

/**
 * Whether a fenced div writes nothing around what it holds: one that is no part of a card, and a card
 * or box with no frame, paint or width that does not centre.
 */
function drawsNothing(layout: DivLayout): boolean {
  if (layout.kind === null) return true;
  return (layout.kind === 'card' || layout.kind === 'box') && !layout.center && panelOf(layout).contentTop === null;
}

/** Whether a grid's or row's columns hang from their tops: a grid's always, a row's unless it centres them. */
function hangsFromTop(layout: DivLayout): boolean {
  return layout.kind === 'grid' || (layout.kind === 'row' && !layout.center);
}

/**
 * The part of a card a list item starts with that writes something — a box, centred text, columns —
 * found through the divs around it that write nothing (`drawsNothing`), and how far below its top
 * its first line of text reaches (`reach`, see `firstLineDepth`). Null when the item starts otherwise.
 */
type ItemHead = { layout: DivLayout; panel: Panel; reach: string };

function itemHead(tokens: Token[], index: number): ItemHead | null {
  for (let at = index + 1; at < tokens.length; at += 1) {
    const token = tokenAt(tokens, at);
    if (token.type !== TOKEN_DIV_OPEN) return null;
    const layout = divLayoutOf(token);
    if (drawsNothing(layout)) continue;
    const reach = firstLineDepth({ tokens: tokens.slice(at, divEnd(tokens, at) + 1), place: 'top' });
    return { layout, panel: panelOf(layout), reach };
  }
  return null;
}

/**
 * How far below the top of what holds them the first line of text of `tokens` (blocks) reaches, as
 * a LaTeX length. At the top of a box or of a list item's line (`place` 'top') nothing comes before a
 * paragraph; at the top of a column of a grid or row ('column') the column's paragraph spacing does,
 * though not before a box. A box adds its frame and padding, columns that hang from their tops what
 * their first column starts with, and a div that writes nothing what it holds; anything else is a
 * line of text.
 */
function firstLineDepth(input: { tokens: Token[]; place: 'top' | 'column' }): string {
  const { tokens, place } = input;
  const spacing = place === 'column' ? `${BOX_GAP}+` : '';
  const first = tokens[0];
  if (first === undefined || first.type !== TOKEN_DIV_OPEN) return `${spacing}${TEXT_LINE_HEIGHT}`;
  const layout = divLayoutOf(first);
  const inside = tokens.slice(1, divEnd(tokens, 0));
  const { contentTop } = panelOf(layout);
  if (contentTop === null && !hangsFromTop(layout)) {
    // A centred row's columns meet on their middles, which this takes as a line of text; centring
    // anything else moves it across, not down.
    return layout.kind === 'row' ? `${spacing}${TEXT_LINE_HEIGHT}` : firstLineDepth({ tokens: inside, place });
  }
  const within = contentTop === null ? place : 'top';
  let content: string;
  if (hangsFromTop(layout)) {
    const cell = childRanges(inside, first.level + 1)[0];
    const cellTokens = cell === undefined ? [] : inside.slice(cell.start, cell.end);
    content = `${within === 'column' ? `${BOX_GAP}+` : ''}${firstLineDepth({ tokens: cellTokens, place: 'column' })}`;
  } else if (layout.kind === 'row') {
    content = TEXT_LINE_HEIGHT;
  } else {
    content = firstLineDepth({ tokens: inside, place: within });
  }
  return contentTop === null ? content : `${contentTop}+${content}`;
}

/**
 * What brings the part of a card a list item starts with (`itemHead`) up beside the item's marker. A
 * box, centred text and a grid's or row's line of columns each begin a paragraph of their own, which
 * would leave the marker alone on a line above them: the marker's line is set first, so the marker
 * stays where it is, and the part goes back up over it until its first line of text is level with the
 * marker, the page not breaking between the two. A box starts its paragraph itself, with no line
 * spacing above it; anything else is started after the marker's line ends, as a line of text whose
 * baseline is the marker's, columns hanging from their tops `reach` below it. The marker's line is
 * made as tall as the part reaches above it, so the line spacing before the line keeps the part clear
 * of what comes before, a box before it included.
 */
function itemLineBack(head: ItemHead): string {
  const { layout, panel, reach } = head;
  const markerLine = `\\leavevmode\\vrule width0pt height\\dimexpr${reach}\\relax depth0pt`;
  if (panel.contentTop !== null) return `${markerLine}\\nopagebreak\\vspace*{-\\dimexpr\\parskip+${reach}\\relax}`;
  const below = hangsFromTop(layout) ? `+${reach}` : '';
  return `${markerLine}\\par\\nopagebreak\\vspace*{-\\dimexpr\\baselineskip+\\parskip${below}\\relax}\n`;
}

/**
 * What a list item that starts with a box asks of the page before the item starts: room for the box's
 * frame and padding at its top and bottom and its first lines (`BOX_LINES_BEFORE_BREAK`), else a page
 * break before the item. A breakable `tcolorbox` that finds less room goes on to the next page by
 * itself, past any `\nopagebreak`, which would leave the item's marker behind. It is the `needspace`
 * package's conditional break, written in plain TeX so a pasted block needs no package. It is left
 * out just after a heading, which LaTeX keeps with what follows it (`\if@nobreak`): there a box that
 * finds too little room still goes on alone, leaving the heading and the marker at the foot of the
 * page. Nothing for an item that starts otherwise.
 */
function itemBoxRoom(head: ItemHead): string {
  const { contentTop } = head.panel;
  if (contentTop === null) return '';
  const room = `\\dimexpr${String(BOX_LINES_BEFORE_BREAK)}\\baselineskip+2\\dimexpr${contentTop}\\relax\\relax`;
  return (
    `\\csname if@nobreak\\endcsname\\else\\vskip0pt plus ${room}\\penalty-100\\vskip0pt plus -${room}` +
    `\\vskip${room}\\penalty9999\\vskip-${room}\\vskip0pt\\relax\\fi\n`
  );
}

/** `#rrggbb` as an xcolor colour of its own, which a `tcolorbox` option can take: `{rgb,255:red,…}`. */
function xcolorRgb(color: string): string {
  const [red, green, blue] = [1, 3, 5].map((at) => Number.parseInt(color.slice(at, at + 2), 16));
  if (red === undefined || green === undefined || blue === undefined || [red, green, blue].some(Number.isNaN)) {
    throw new Error(`"${color}" is no #rrggbb colour`);
  }
  return `{rgb,255:red,${String(red)};green,${String(green)};blue,${String(blue)}}`;
}

/**
 * Where each block directly inside a container starts and ends among `tokens`, the container's
 * contents: those at `level`, the container's own level plus one.
 */
function childRanges(tokens: readonly Token[], level: number): { start: number; end: number }[] {
  const ranges: { start: number; end: number }[] = [];
  let start = -1;
  tokens.forEach((token, index) => {
    if (token.level !== level) return;
    if (token.nesting === 0) ranges.push({ start: index, end: index + 1 });
    else if (token.nesting === 1) start = index;
    else {
      if (start === -1) throw new Error(`a "${token.type}" token closes nothing in this container`);
      ranges.push({ start, end: index + 1 });
      start = -1;
    }
  });
  return ranges;
}

type TableCell = { header: boolean; align: string; children: Token[] };

/** Writes the table that opens at `start`; returns the index of its `table_close`. */
function writeTable(input: { walk: Walk; start: number }): number {
  const { tokens, writer } = input.walk;
  const rows: TableCell[][] = [];
  let headerRows = 0;
  let cell: TableCell | null = null;
  let end = -1;
  for (let index = input.start + 1; index < tokens.length && end === -1; index++) {
    const token = tokenAt(tokens, index);
    if (token.type === 'table_close') end = index;
    else if (token.type === 'tr_open') rows.push([]);
    else if (token.type === 'th_open' || token.type === 'td_open') {
      const style = token.attrGet('style');
      const match = style === null ? null : TABLE_ALIGNMENT.exec(String(style));
      cell = { header: token.type === 'th_open', align: match === null ? UNALIGNED_COLUMN : String(match[1]), children: [] };
    } else if (token.type === 'inline' && cell !== null) cell.children = inlineChildren(token);
    else if ((token.type === 'th_close' || token.type === 'td_close') && cell !== null) {
      const row = rows[rows.length - 1];
      if (row === undefined) throw new Error('a table cell came before any table row');
      row.push(cell);
      cell = null;
    } else if (token.type === 'thead_close') headerRows = rows.length;
  }
  if (end === -1) throw new Error('a table has no end');
  const head = rows[0];
  if (head === undefined) throw new Error('a table has no rows');
  const spec = head.map((column) => {
    const columnSpec = COLUMN_SPECS.get(column.align);
    if (columnSpec === undefined) throw new Error(`a table column cannot be aligned "${column.align}"`);
    return columnSpec;
  });
  writer.writeGuarded(`\\begin{tabularx}{\\linewidth}{${spec.join(' ')}}\n\\toprule\n`);
  rows.forEach((row, rowIndex) => {
    row.forEach((tableCell, columnIndex) => {
      if (columnIndex > 0) writer.write(' & ');
      if (tableCell.header) writer.write('\\textbf{');
      writeInline({ walk: input.walk, children: tableCell.children });
      if (tableCell.header) writer.write('}');
    });
    writer.writeGuarded(' \\\\\n');
    if (rowIndex === headerRows - 1) writer.writeGuarded('\\midrule\n');
  });
  writer.write('\\bottomrule\n\\end{tabularx}\n\n');
  return end;
}

function inlineMath(tex: string, context: Context): string {
  const source = mathSource(tex, context);
  return source.includes('$') ? `\\(${source}\\)` : `$${source}$`;
}

function displayMath(tex: string, context: Context): string {
  const source = mathSource(tex, context);
  return MATH_ENVIRONMENT.test(tex.trim()) ? `\n${source}\n` : `\n\\[\n${source}\n\\]\n`;
}

/**
 * TeX as typed, but for the characters above ASCII, which pdfLaTeX's math does not read. Inside the
 * argument of `\text{…}` and its kind they are text, and take the text forms.
 */
function mathSource(tex: string, context: Context): string {
  const characters = [...tex];
  /** Whether each open brace group is text; the formula itself is not. */
  const groups: boolean[] = [];
  let textArgumentNext = false;
  let out = '';
  for (let index = 0; index < characters.length; index++) {
    const character = characterAt(characters, index);
    const inText = groups.length > 0 && groups[groups.length - 1] === true;
    if (character === '\\') {
      const name = controlWordAt(characters, index + 1);
      const next = characters[index + 1];
      if (name.length > 0) {
        out += `\\${name}`;
        index += name.length;
      } else if (next !== undefined && isPrintableAscii(next)) {
        // A control symbol, such as `\{`, `\$` or `\\`: the backslash and the one character after it.
        out += `\\${next}`;
        index += 1;
      } else {
        out += character;
      }
      textArgumentNext = TEXT_ARGUMENT_COMMANDS.has(name);
      continue;
    }
    if (character === '{') {
      groups.push(inText || textArgumentNext);
      textArgumentNext = false;
      out += character;
      continue;
    }
    if (character === '}') groups.pop();
    if (character !== ' ') textArgumentNext = false;
    if (codeOf(character) < 0x80) {
      out += character;
      continue;
    }
    if (inText) {
      out += textCharacter(character, context);
      continue;
    }
    const math = MATH_FORMS.get(character);
    if (math !== undefined) {
      // `\alpha x` needs the space between them; nothing else does.
      const next = characters[index + 1];
      const letterNext = next !== undefined && /^[A-Za-z]$/.test(next);
      out += letterNext && /\\[A-Za-z]+$/.test(math) ? `${math} ` : math;
      continue;
    }
    const text = TEXT_FORMS.get(character);
    if (text !== undefined) out += text.length === 0 ? '' : `\\text{${text}}`;
    else if (isPdflatexText(character)) out += `\\text{${character}}`;
    else out += `\\text{${marker(character, context)}}`;
  }
  return out;
}

/** The letters of the control word whose name starts at `from`, or '' when none does. */
function controlWordAt(characters: readonly string[], from: number): string {
  let name = '';
  for (let at = from; at < characters.length && /^[A-Za-z]$/.test(characterAt(characters, at)); at++) {
    name += characterAt(characters, at);
  }
  return name;
}

function characterAt(characters: readonly string[], index: number): string {
  const character = characters[index];
  if (character === undefined) throw new Error(`the text has no character ${String(index)}`);
  return character;
}

function escapeText(text: string, context: Context): string {
  let out = '';
  let previous = '';
  for (const character of text) {
    if (LIGATURE_CHARACTERS.has(character) && character === previous) out += '{}';
    out += textCharacter(character, context);
    previous = character;
  }
  return out;
}

function textCharacter(character: string, context: Context): string {
  const escape = TEXT_ESCAPES.get(character);
  if (escape !== undefined) return escape;
  if (isPrintableAscii(character)) return character;
  if (character === '\t' || character === '\n') return ' ';
  const text = TEXT_FORMS.get(character);
  if (text !== undefined) return text;
  if (isPdflatexText(character)) return character;
  const math = MATH_FORMS.get(character);
  if (math !== undefined) return `\\ensuremath{${math}}`;
  return marker(character, context);
}

/** Code as typed, every character drawn as itself, a tab moving on to the next tab stop. */
function escapeCode(code: string, context: Context): string {
  let out = '';
  let column = 0;
  for (const character of code) {
    if (character === '\n') {
      out += '\n';
      column = 0;
      continue;
    }
    if (character === '\t') {
      const spaces = TAB_STOP - (column % TAB_STOP);
      out += ' '.repeat(spaces);
      column += spaces;
      continue;
    }
    column += 1;
    const escape = CODE_ESCAPES.get(character);
    if (escape !== undefined) out += escape;
    else if (isPrintableAscii(character)) out += character;
    else out += textCharacter(character, context);
  }
  return out;
}

function marker(character: string, context: Context): string {
  context.unsupported.add(character);
  return `[${unicodeName(character)}]`;
}

/** A link target as `\href` reads it, alike in a paragraph and inside a table cell. */
function latexUrl(url: string): string {
  let out = '';
  for (const character of url) {
    const escape = URL_ESCAPES.get(character);
    if (escape !== undefined) out += escape;
    else if (URL_PERCENT_ENCODED.has(character) || !isPrintableAscii(character)) out += percentEncoded(character);
    else out += character;
  }
  return out;
}

function percentEncoded(character: string): string {
  return [...new TextEncoder().encode(character)].map((byte) => `%${byte.toString(16).toUpperCase().padStart(2, '0')}`).join('');
}

function isPrintableAscii(character: string): boolean {
  const code = codeOf(character);
  return code >= 0x20 && code < 0x7f;
}

function isPdflatexText(character: string): boolean {
  const code = codeOf(character);
  return PDFLATEX_TEXT_CHARACTERS.some(([first, last]) => code >= first && code <= last);
}

function codeOf(character: string): number {
  const code = character.codePointAt(0);
  if (code === undefined) throw new Error('an empty string has no code point');
  return code;
}

function inlineChildren(token: Token): Token[] {
  if (token.children === null) throw new Error('an inline token reached the LaTeX writer without its content');
  return token.children;
}

function requiredAttribute(token: Token, name: string): string {
  const value = token.attrGet(name);
  if (value === null) throw new Error(`a "${token.type}" token has no ${name}`);
  return String(value);
}

function tokenAt(tokens: Token[], index: number): Token {
  const token = tokens[index];
  if (token === undefined) throw new Error(`the token stream has no token ${String(index)}`);
  return token;
}
