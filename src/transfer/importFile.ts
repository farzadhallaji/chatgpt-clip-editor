/**
 * Import: read a workspace back out of a file this extension exported (standalone HTML or ZIP), and
 * merge it into the workspace the editor already holds without ever overwriting a document.
 *
 * Every failure is an Error whose message names the file and says what is wrong with it, so the editor
 * can show it to the user as it is.
 */

import JSZip from 'jszip';
import { describeError } from '../errorText';
import { newId, parseWorkspace, WorkspaceFormatError, type Block, type Doc, type Workspace } from '../model';
import { EMBEDDED_DATA_ID } from './exportHtml';

const WORKSPACE_JSON = 'workspace.json';
/** `workspace.json` at the root of the archive or inside any folder of it. */
const WORKSPACE_ENTRY = /(?:^|\/)workspace\.json$/;

/** Local file header signature of every ZIP archive: "PK\x03\x04". */
const ZIP_SIGNATURE = [0x50, 0x4b, 0x03, 0x04];

export async function readWorkspaceFile(fileName: string, bytes: Uint8Array): Promise<Workspace> {
  if (ZIP_SIGNATURE.every((byte, index) => bytes[index] === byte)) {
    return workspaceFromZip(fileName, bytes);
  }
  return workspaceFromHtml(fileName, bytes);
}

/**
 * Appends every document of `incoming` after the documents of `base`. An incoming document id or block
 * id that `base` (or an earlier incoming document) already uses is replaced by a fresh id, so importing
 * a file twice duplicates its documents instead of overwriting them. The active document does not move.
 */
export function mergeWorkspaces(base: Workspace, incoming: Workspace): { workspace: Workspace; addedDocs: number } {
  const usedDocIds = new Set(base.docs.map((doc) => doc.id));
  const usedBlockIds = new Set(base.docs.flatMap((doc) => doc.blocks.map((block) => block.id)));
  const added: Doc[] = incoming.docs.map((doc) => {
    const docId = usedDocIds.has(doc.id) ? newId() : doc.id;
    usedDocIds.add(docId);
    const blocks: Block[] = doc.blocks.map((block) => {
      const blockId = usedBlockIds.has(block.id) ? newId() : block.id;
      usedBlockIds.add(blockId);
      // A group is a run inside its own document, so its id needs no renaming across documents.
      return { id: blockId, markdown: block.markdown, origin: block.origin, groupId: block.groupId, beside: block.beside };
    });
    return { id: docId, title: doc.title, blocks, createdAt: doc.createdAt, updatedAt: doc.updatedAt };
  });
  const workspace = parseWorkspace({
    format: base.format,
    version: base.version,
    docs: [...base.docs, ...added],
    activeDocId: base.activeDocId,
  });
  return { workspace, addedDocs: added.length };
}

async function workspaceFromZip(fileName: string, bytes: Uint8Array): Promise<Workspace> {
  const zip = await loadZip(fileName, bytes);
  const entry = findWorkspaceEntry(zip);
  if (entry === null) {
    throw new Error(
      `${fileName}: this ZIP file has no ${WORKSPACE_JSON}, so it was not exported by ChatGPT Clip Editor`,
    );
  }
  return workspaceFromJson(fileName, `${entry.name} inside this ZIP file`, await entry.async('string'));
}

/**
 * The `workspace.json` of an archive. The export writes it at the root, but unpacking an export and
 * zipping the folder again — which is how people move these files around — puts it one level down,
 * so any depth is accepted and the shallowest match wins.
 */
function findWorkspaceEntry(zip: JSZip): JSZip.JSZipObject | null {
  const matches = zip.file(WORKSPACE_ENTRY);
  let shallowest: JSZip.JSZipObject | null = null;
  for (const candidate of matches) {
    if (shallowest === null || pathDepth(candidate.name) < pathDepth(shallowest.name)) {
      shallowest = candidate;
    }
  }
  return shallowest;
}

function pathDepth(path: string): number {
  return path.split('/').length;
}

async function loadZip(fileName: string, bytes: Uint8Array) {
  try {
    return await new JSZip().loadAsync(bytes);
  } catch (error) {
    throw new Error(`${fileName}: this ZIP file could not be opened (${describeError(error)})`);
  }
}

function workspaceFromHtml(fileName: string, bytes: Uint8Array): Workspace {
  const html = decodeUtf8(fileName, bytes);
  if (!/<!doctype\s+html|<html[\s>]/i.test(html)) {
    throw new Error(`${fileName}: this file is neither a ZIP archive nor an HTML file`);
  }
  const element = new DOMParser().parseFromString(html, 'text/html').getElementById(EMBEDDED_DATA_ID);
  if (element === null) {
    throw new Error(
      `${fileName}: this HTML file was not exported by ChatGPT Clip Editor — it has no <script id="${EMBEDDED_DATA_ID}"> holding the workspace data`,
    );
  }
  const json = element.textContent;
  if (json === null || json.trim().length === 0) {
    throw new Error(`${fileName}: the <script id="${EMBEDDED_DATA_ID}"> of this HTML file is empty`);
  }
  return workspaceFromJson(fileName, 'the workspace data embedded in this HTML file', json);
}

function workspaceFromJson(fileName: string, source: string, text: string): Workspace {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (error) {
    throw new Error(`${fileName}: ${source} is not valid JSON (${describeError(error)})`);
  }
  try {
    return parseWorkspace(data);
  } catch (error) {
    if (error instanceof WorkspaceFormatError) {
      throw new Error(`${fileName}: ${source} is not a workspace this version can read (${error.message})`);
    }
    throw error;
  }
}

function decodeUtf8(fileName: string, bytes: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch (error) {
    throw new Error(`${fileName}: this file is not UTF-8 text (${describeError(error)})`);
  }
}
