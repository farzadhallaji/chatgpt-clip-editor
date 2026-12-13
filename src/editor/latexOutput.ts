/**
 * Finishing a LaTeX draft (see src/render/latex.ts) in the editor: every picture is decoded, which
 * gives the natural width the LaTeX needs, and made into the file the LaTeX includes.
 *
 * A PNG or JPEG is its own file. Anything else is drawn into a PNG: an SVG drawing finer than its size
 * on screen, so it stays sharp on paper, any other picture at its own size.
 */

import type { LatexDraft, LatexOutput, LatexPictureSource } from '../render/latex';

type PictureFile = { path: string; blob: Blob };

/** Pixels per CSS pixel of a drawn SVG: about 288 dpi at the size it prints. */
const VECTOR_PIXELS_PER_CSS_PIXEL = 3;
/** The longest side a drawn picture may have, well inside every browser's canvas limits. */
const MAX_DRAWN_SIDE_PX = 4096;
const PNG_TYPE = 'image/png';

/** The finished LaTeX, and its picture files in the order the draft lists them. */
export async function finishLatex(draft: LatexDraft): Promise<{ output: LatexOutput; pictures: PictureFile[] }> {
  const naturalWidths = new Map<string, number>();
  const pictures: PictureFile[] = [];
  for (const source of draft.pictures) {
    const image = await decodedPicture(source);
    naturalWidths.set(source.path, image.naturalWidth);
    pictures.push({ path: source.path, blob: await pictureFile(source, image) });
  }
  return { output: draft.finish(naturalWidths), pictures };
}

async function decodedPicture(source: LatexPictureSource): Promise<HTMLImageElement> {
  const image = new Image();
  image.src = source.url;
  try {
    await image.decode();
  } catch {
    throw new Error(`${source.path} could not be made: the browser cannot read its picture`);
  }
  if (image.naturalWidth === 0 || image.naturalHeight === 0) {
    throw new Error(`${source.path} could not be made: its picture has no size of its own`);
  }
  return image;
}

async function pictureFile(source: LatexPictureSource, image: HTMLImageElement): Promise<Blob> {
  if (source.make === 'file') return (await fetch(source.url)).blob();
  const longest = Math.max(image.naturalWidth, image.naturalHeight);
  const wanted = source.make === 'vector' ? VECTOR_PIXELS_PER_CSS_PIXEL : 1;
  const scale = Math.min(wanted, MAX_DRAWN_SIDE_PX / longest);
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
  canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
  const context = canvas.getContext('2d');
  if (context === null) throw new Error(`${source.path} could not be made: the browser gave no canvas to draw it on`);
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob === null) reject(new Error(`${source.path} could not be made: the browser could not encode it as a PNG`));
      else resolve(blob);
    }, PNG_TYPE);
  });
}
