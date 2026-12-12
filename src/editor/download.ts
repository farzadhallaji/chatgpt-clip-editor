/**
 * Handing a file the editor built to the browser's download flow.
 */

/** Chrome needs the object URL to stay alive until the download has started. */
const OBJECT_URL_LIFETIME_MS = 30_000;

export function downloadFile(file: { blob: Blob; fileName: string }): void {
  const url = URL.createObjectURL(file.blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = file.fileName;
  link.rel = 'noreferrer';
  link.hidden = true;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => {
    URL.revokeObjectURL(url);
  }, OBJECT_URL_LIFETIME_MS);
}
