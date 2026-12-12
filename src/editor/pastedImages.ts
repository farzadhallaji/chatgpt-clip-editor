/**
 * Pictures the user pastes, drops or picks into the editor, turned into the Markdown a block holds:
 * each one a `data:` picture, so it travels with the workspace and every export like a clipped one.
 */

import { SHOWABLE_IMAGE_TYPES } from '../render/markdown';

const BYTES_PER_MIB = 1024 * 1024;

/** The picture files a paste or a drop carries; empty when it carries none. */
export function imageFilesIn(transfer: DataTransfer | null): File[] {
  if (transfer === null) return [];
  return [...transfer.files].filter((file) => file.type.startsWith('image/'));
}

/**
 * The pictures as Markdown, one paragraph each. Before reading any of them it fails, naming the
 * picture, for a type a block cannot show or a file over `maxBytes`.
 */
export async function imagesAsMarkdown(input: { files: File[]; maxBytes: number }): Promise<string> {
  for (const file of input.files) {
    if (!SHOWABLE_IMAGE_TYPES.includes(file.type)) {
      throw new Error(
        `${pictureName(file)} is ${file.type}, which a block cannot show. Use PNG, JPEG, GIF, WebP, AVIF, BMP, ICO or SVG.`,
      );
    }
    if (file.size > input.maxBytes) {
      throw new Error(
        `${pictureName(file)} is ${mebibytes(file.size)}, more than the ${mebibytes(input.maxBytes)} one picture may take.`,
      );
    }
  }
  const pictures = await Promise.all(
    input.files.map(async (file) => `![${altText(file)}](${await dataUrlOf(file)})`),
  );
  return pictures.join('\n\n');
}

/**
 * `text` with `insert` put in place of the characters from `start` to `end` as a paragraph of its
 * own — blank lines around it, the whitespace that stood next to it dropped — and where the caret
 * goes after it.
 */
export function withParagraphAt(input: { text: string; start: number; end: number; insert: string }): {
  text: string;
  caret: number;
} {
  const before = input.text.slice(0, input.start).trimEnd();
  const after = input.text.slice(input.end).trimStart();
  const lead = before.length === 0 ? '' : `${before}\n\n`;
  const tail = after.length === 0 ? '' : `\n\n${after}`;
  return { text: lead + input.insert + tail, caret: lead.length + input.insert.length };
}

function dataUrlOf(file: File): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.addEventListener('load', () => {
      if (typeof reader.result === 'string') resolve(reader.result);
      else reject(new Error(`${pictureName(file)} could not be read as a picture`));
    });
    reader.addEventListener('error', () => {
      reject(new Error(`${pictureName(file)} could not be read: ${String(reader.error)}`));
    });
    reader.readAsDataURL(file);
  });
}

/** The file name without its extension, with the characters that would end a Markdown alt text escaped. */
function altText(file: File): string {
  const stem = file.name.replace(/\.[^.]*$/, '');
  return stem.replace(/[\\[\]]/g, '\\$&');
}

function pictureName(file: File): string {
  return file.name.length === 0 ? 'The picture' : `“${file.name}”`;
}

function mebibytes(bytes: number): string {
  return `${(bytes / BYTES_PER_MIB).toFixed(1)} MiB`;
}
