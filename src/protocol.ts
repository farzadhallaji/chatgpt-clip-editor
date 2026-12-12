/**
 * Messages, storage keys and the chat-tab match pattern shared by the content script, the background
 * worker and the editor.
 *
 * Flow of a clip: content script --ClipRequest--> background worker, which stores each clip under
 * `${CLIP_KEY_PREFIX}${clip.id}` in chrome.storage.local and makes sure an editor tab exists. The
 * editor is the only writer of WORKSPACE_KEY: it moves pending clips into the active document and
 * then removes their keys.
 */

import { describeError } from './errorText';
import { FIRST_RUN_SETTINGS, parseSettings } from './model';
import type { ChatRole, Clip, Settings } from './model';

export const WORKSPACE_KEY = 'workspace';

/**
 * The most bytes of one picture a block embeds, whether the background worker fetched it for a clip
 * or the user pasted it into the editor: every embedded picture lives on in the stored workspace and
 * in every file exported from it, and a fetched one travels base64'd through a runtime message.
 */
export const IMAGE_MAX_BYTES = 8 * 1024 * 1024;
export const CLIP_KEY_PREFIX = 'clip:';
export const EDITOR_PAGE = 'editor.html';

/**
 * The settings both the editor and the chat tabs use, as one `Settings` value (src/model.ts) in
 * chrome.storage.local. The editor's Settings panel is the only writer; the content script reads it
 * and follows `chrome.storage.onChanged` for a live change.
 */
export const SETTINGS_KEY = 'settings';

/** What the stored settings value turned out to be. */
export type SettingsRead = { ok: true; settings: Settings } | { ok: false; error: string };

/**
 * What the chat tabs do, and the Settings panel shows, while the stored settings cannot be read:
 * the tools stay at hand, as they were before they could be hidden, but no part checkboxes are
 * drawn from a value nobody can read. A choice in the Settings panel replaces the value.
 */
export const UNREADABLE_SETTINGS: Settings = { chatTools: true, partCheckboxes: false };

/**
 * The settings as the editor and the chat tabs read them from storage — one policy for both.
 *
 * The two branches are the whole policy: a key that was never written means a fresh install, which
 * runs on FIRST_RUN_SETTINGS; a value this version cannot parse is reported, and the readers run on
 * UNREADABLE_SETTINGS rather than guessing at it.
 */
export function settingsFromStorage(stored: Record<string, unknown>): SettingsRead {
  if (!(SETTINGS_KEY in stored)) {
    return { ok: true, settings: FIRST_RUN_SETTINGS };
  }
  try {
    return { ok: true, settings: parseSettings(stored[SETTINGS_KEY]) };
  } catch (error) {
    return { ok: false, error: describeError(error) };
  }
}

/**
 * The optional host permission that lets the background worker fetch pictures ChatGPT serves from
 * other sites. The editor's Settings panel requests and removes exactly this; static/manifest.json
 * declares the same pattern in `optional_host_permissions`, and `manifest.test.ts` ties the two.
 */
export const OTHER_SITE_IMAGE_ORIGINS: string[] = ['https://*/*'];

/** The Settings button that asks for that permission; the chat tab's toast names it in these words. */
export const ALLOW_OTHER_SITE_IMAGES_LABEL = 'Allow images from other sites';

/**
 * The only chat pages this extension touches, for `chrome.tabs.query` in the background worker and
 * in the editor's tab drawer. static/manifest.json declares the same pattern for its content script
 * and its host permission; `manifest.test.ts` fails if the two ever drift apart.
 */
export const CHAT_TAB_PATTERN = 'https://chatgpt.com/*';

/** content script -> background worker */
export type ClipRequest = { type: 'clip'; clips: Clip[] };
export type ClipResponse = { ok: true; stored: number } | { ok: false; error: string };

/**
 * content script -> background worker: the bytes of an image the content script may not read
 * itself, because the page it runs in is not that image's origin.
 *
 * The worker answers `reason: 'permission'` while the user has not granted the optional host
 * permission for that origin (`optional_host_permissions` in static/manifest.json); the editor's
 * Settings panel is what asks for it with `chrome.permissions.request`.
 */
export type FetchImageRequest = { type: 'fetchImage'; url: string };

/** Why an image could not be fetched: the permission is missing, or the request itself failed. */
export type FetchImageFailure = 'permission' | 'failed';

export type FetchImageResponse =
  | { ok: true; dataUrl: string }
  | { ok: false; reason: FetchImageFailure; error: string };

/** editor -> background worker: bring the existing editor tab to the front. */
export type FocusEditorRequest = { type: 'focusEditor' };
export type FocusEditorResponse = { ok: true } | { ok: false; error: string };

/** editor -> content script (chrome.tabs.sendMessage): convert every message of the conversation. */
export type ListMessagesRequest = { type: 'listMessages' };

export type ChatMessageSummary = {
  messageId: string;
  role: ChatRole;
  markdown: string;
};

export type ListMessagesResponse =
  | {
      ok: true;
      conversationUrl: string;
      conversationTitle: string;
      messages: ChatMessageSummary[];
      /** Message units this version of the converter could not read; they are missing from `messages`. */
      skipped: number;
    }
  | { ok: false; error: string };
