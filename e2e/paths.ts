/**
 * Every path the end-to-end suite writes to or reads from.
 *
 * The run directory is given by the environment variable `CDE_E2E_ARTIFACTS` (the `e2e` script in
 * package.json sets it). There is no fallback: a run that cannot say where its screenshots, PDFs and
 * downloaded exports go fails here rather than scattering files.
 */

import { fileURLToPath } from 'node:url';

const configuredRoot = process.env['CDE_E2E_ARTIFACTS'];
if (configuredRoot === undefined || configuredRoot.trim().length === 0) {
  throw new Error(
    'CDE_E2E_ARTIFACTS must name an absolute directory for the screenshots, PDFs, downloads, browser profile and Playwright output of this run',
  );
}

/** Screenshots and PDFs land directly here; the subdirectories below hold the rest. */
export const ARTIFACT_ROOT = configuredRoot.trim();
export const DOWNLOAD_DIR = `${ARTIFACT_ROOT}/downloads`;
/** Parent of the per-story Chromium user data directories, each wiped before it is used. */
export const PROFILE_DIR = `${ARTIFACT_ROOT}/profile`;
/** Where Playwright keeps its own per-test output (traces, failure screenshots). */
export const PLAYWRIGHT_OUTPUT_DIR = `${ARTIFACT_ROOT}/test-results`;

/** The repository root, from this file's own location. */
const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '');
/** The unpacked extension `npm run build` writes. */
export const DIST_DIR = `${REPO_ROOT}/dist`;
