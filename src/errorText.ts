/**
 * The one place that turns an unknown throw into the text a person is shown.
 *
 * The content script, the background worker, the editor and the import step all have to report a
 * failure they cannot type, and every one of them is a separate bundle, so this lives on its own
 * rather than inside any of them.
 */

export function describeError(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  if (typeof error === 'string') {
    return error;
  }
  return String(error);
}
