// @vitest-environment jsdom
/** Splitting one block's Markdown into smaller pieces (src/render/split.ts). */

import { describe, expect, it } from 'vitest';
import { renderMarkdown } from '../src/render/markdown';
import { splitMarkdown } from '../src/render/split';

/** The drawn HTML without the picture numbers, which count from 0 in every block. */
function drawn(markdown: string): string {
  return renderMarkdown(markdown)
    .replace(/ data-cd-picture="\d+"/g, '')
    .trim();
}

/** The pieces, having checked that together they draw exactly what the whole drew. */
function splitDrawingTheSame(markdown: string): string[] {
  const pieces = splitMarkdown(markdown);
  expect(pieces.map(drawn).join('\n')).toBe(drawn(markdown));
  return pieces;
}

describe('splitting at headings', () => {
  it('cuts a response at its highest headings, with the text before the first as a piece of its own', () => {
    const response = 'Intro.\n\n## One\n\nFirst.\n\n### Detail\n\nMore.\n\n## Two\n\nSecond.';
    expect(splitDrawingTheSame(response)).toEqual([
      'Intro.',
      '## One\n\nFirst.\n\n### Detail\n\nMore.',
      '## Two\n\nSecond.',
    ]);
  });

  it('goes to the next rank of heading when the highest one only opens the block', () => {
    expect(splitDrawingTheSame('# Title\n\nIntro.\n\n## One\n\nFirst.\n\n## Two\n\nSecond.')).toEqual([
      '# Title\n\nIntro.',
      '## One\n\nFirst.',
      '## Two\n\nSecond.',
    ]);
  });

  it('reads underlined headings, and not a # line inside code or a quote', () => {
    expect(splitDrawingTheSame('One\n===\na\n\n```sh\n# a comment\n```\n\n> # quoted\n\nTwo\n===\nb')).toEqual([
      'One\n===\na\n\n```sh\n# a comment\n```\n\n> # quoted',
      'Two\n===\nb',
    ]);
  });
});

describe('splitting into parts', () => {
  it('makes every part a piece when no heading divides them, cutting inside none', () => {
    const parts = [
      'A paragraph\nover two lines.',
      '$$\na = b\n\n+ c\n$$',
      '\\[\nx^2\n\\]',
      '```js\nlet a;\n\nlet b;\n```',
      '| a | b |\n| --- | --- |\n| 1 | 2 |',
      '- one\n- two\n\n  still two',
      '> a quote\n>\n> of two paragraphs',
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1">\n\n<rect width="1" height="1"/>\n</svg>',
      '```svg {width=40%}\n<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"/>\n```',
      '![alt](https://example.com/a.png){width=50%}',
      '    indented code\n\n    of two stretches',
      '---',
    ];
    expect(splitDrawingTheSame(parts.join('\n\n'))).toEqual(parts);
  });

  it('cuts between parts that follow one another without a blank line', () => {
    expect(splitDrawingTheSame('text\n```\ncode\n```\nmore\n***\nend')).toEqual(['text', '```\ncode\n```', 'more', '***', 'end']);
  });

  it('keeps a heading with the part after it, until those two are all there is', () => {
    expect(splitDrawingTheSame('## One\n\nFirst.\n\nSecond.')).toEqual(['## One\n\nFirst.', 'Second.']);
    expect(splitDrawingTheSame('## One\n\nFirst.')).toEqual(['## One', 'First.']);
  });

  it('drops the blank lines around a piece and reads Windows line endings', () => {
    expect(splitMarkdown('\r\n\r\none\r\ntwo\r\n\r\n\r\n```\r\na\r\n\r\nb\r\n```\r\n\r\n')).toEqual(['one\ntwo', '```\na\n\nb\n```']);
  });

  it('keeps raw HTML that opens in one part and closes in a later one in one piece', () => {
    const details = '<details>\n<summary>More</summary>\n\nHidden *text*.\n\n</details>';
    expect(splitDrawingTheSame(`before\n\n${details}\n\nafter`)).toEqual(['before', details, 'after']);
    expect(splitDrawingTheSame('one\n\n<br>\n\ntwo\n\n<!-- <div> -->\n\nthree')).toEqual([
      'one',
      '<br>',
      'two',
      '<!-- <div> -->',
      'three',
    ]);
    // These need no closing tag, so leaving it out holds nothing together.
    expect(splitMarkdown('<p>one\n\ntwo\n\n<ul>\n<li>a\n<li>b\n</ul>\n\nthree')).toEqual(['<p>one', 'two', '<ul>\n<li>a\n<li>b\n</ul>', 'three']);
  });

  it('gives back one piece, as it was, when there is nothing to cut', () => {
    for (const whole of ['', '  \n', 'One paragraph.\r\nOf two lines.', '```\na\n\nb\n```', '- only item\n  - nested\n  - nested', '## Alone']) {
      expect(splitMarkdown(whole)).toEqual([whole]);
    }
  });
});

describe('splitting around a card', () => {
  const CARD = '::: {.card}\n:::: {.box}\nNorth\n\nSouth\n::::\n\n::: {.box}\nEast\n:::\n:::';

  it('keeps a card in one piece, cut only around it', () => {
    expect(splitDrawingTheSame(`before\n\n${CARD}\n\nafter`)).toEqual(['before', CARD, 'after']);
    expect(splitMarkdown(CARD)).toEqual([CARD]);
  });
});

describe('splitting a list', () => {
  it('makes every item of a block that is one list a piece, nested lists and paragraphs included', () => {
    expect(splitMarkdown('- one\n  - nested\n\n  a paragraph\n- two\n\n- three')).toEqual([
      '- one\n  - nested\n\n  a paragraph',
      '- two',
      '- three',
    ]);
  });

  it('keeps the numbers the list showed', () => {
    expect(splitMarkdown('3. c\n4. d\n5. e')).toEqual(['3. c', '4. d', '5. e']);
    // Markdown numbers a list from its first marker; a piece of its own would start over at 1.
    const items = Array.from({ length: 11 }, (_, at) => `1. item ${String(at + 1)}\n\n   more\n\n   \`\`\`\n   code\n   \`\`\``);
    const pieces = splitMarkdown(items.join('\n'));
    expect(pieces).toHaveLength(11);
    expect(pieces[1]).toBe('2. item 2\n\n   more\n\n   ```\n   code\n   ```');
    expect(pieces[10]).toBe('11. item 11\n\n    more\n\n    ```\n    code\n    ```');
    expect(renderMarkdown(String(pieces[10]))).toBe(
      '<ol start="11">\n<li>\n<p>item 11</p>\n<p>more</p>\n<pre><code>code\n</code></pre>\n</li>\n</ol>\n',
    );
  });

  it('moves the lines of an item with a number that gets longer or shorter, so they stay what they were', () => {
    const drawnItem = (list: string, at: number): string => {
      const host = document.createElement('div');
      host.innerHTML = renderMarkdown(list);
      return String(host.querySelectorAll('li')[at]?.innerHTML).trim();
    };
    const second = [
      // Shorter: the lines below move left with the text.
      '1. x\n10. b\n\n    a paragraph\n\n        code',
      // Five spaces or more after the number make the item start with indented code.
      '1. x\n10.     code\n\n       a paragraph',
      '1. x\n10.     code\n\n        more',
      // A tab after the number, or before a line below, reaches the same column for one digit and two.
      '9.\tx\n9.\tb\n\n        code',
      '9. x\n9. b\n\n\ta paragraph\n\n\t\tcode',
      // A line that continues the paragraph without being indented.
      '9. x\n9. b\nstill b',
    ];
    for (const list of second) {
      const pieces = splitMarkdown(list);
      expect(pieces).toHaveLength(2);
      expect(drawnItem(String(pieces[1]), 0)).toBe(drawnItem(list, 1));
    }
    expect(splitMarkdown(String(second[0]))[1]).toBe('2. b\n\n   a paragraph\n\n       code');
  });

  it('leaves a list whole while it has other parts beside it', () => {
    expect(splitDrawingTheSame('Intro:\n\n1. a\n2. b')).toEqual(['Intro:', '1. a\n2. b']);
  });
});

describe('link definitions shared by a block', () => {
  it('gives every piece the definitions it uses and lacks', () => {
    const response = [
      'See [the docs][Docs] and [1].',
      'Nothing here.',
      '![a picture][pic]',
      '[docs]: https://example.com/a?b=1&amp;copy;=2 "The \\"docs\\" & co"\n[1]: <https://example.com/a b>\n[pic]: https://example.com/p.png',
    ].join('\n\n');
    const pieces = splitDrawingTheSame(response);
    expect(pieces).toHaveLength(3);
    expect(pieces[0]).toContain('[1]: <https://example.com/a%20b>');
    expect(pieces[1]).toBe('Nothing here.');
    // The last piece keeps the definitions where they were written.
    expect(pieces[2]).toBe(`![a picture][pic]\n\n${String(response.split('\n\n')[3])}`);
  });

  it('follows the first definition of a label, as the whole did, also from a piece that holds a later one', () => {
    const pieces = splitDrawingTheSame('[a]: /first\n\n# One\n\n# Two\n\n[a]: /second\n\nsee [a]');
    expect(pieces).toHaveLength(2);
    expect(renderMarkdown(String(pieces[1]))).toContain('<a href="/first">a</a>');
  });

  it('adds no definition for a label that only stands in code or a formula', () => {
    const code = '```\n[a]\n```';
    expect(splitDrawingTheSame(`${code}\n\n\\[\n[a]\n\\]\n\n[a]: /u`)).toEqual([code, '\\[\n[a]\n\\]\n\n[a]: /u']);
  });

  it('reaches a definition from a piece that ends in code left open', () => {
    const pieces = splitDrawingTheSame('[a]: https://example.com/\n\n# One\n\ntext\n\n# Two\n\nsee [a]\n\n```\nleft open');
    expect(pieces).toHaveLength(2);
    expect(renderMarkdown(String(pieces[1]))).toContain('<a href="https://example.com/">a</a>');
  });
});
