/**
 * The editor's only door to chrome.storage.local: the stored workspace, the clip keys the chat tabs
 * drop there, the settings the chat tabs follow, and a notification when new clips arrive.
 *
 * Everything else in the editor talks to `EditorStorage`, so the workspace logic can be driven by an
 * in-memory double in tests.
 */

import { CLIP_KEY_PREFIX } from '../protocol';

export type EditorStorage = {
  /** Every key of the area: the workspace plus whatever clips are waiting. */
  readAll(): Promise<Record<string, unknown>>;
  /** Only the named keys; a key the area does not hold is absent from the answer. */
  readKeys(keys: string[]): Promise<Record<string, unknown>>;
  write(items: Record<string, unknown>): Promise<void>;
  removeKeys(keys: string[]): Promise<void>;
  /** Calls `listener` whenever a key with CLIP_KEY_PREFIX receives a value. */
  watchIncomingClips(listener: () => void): void;
};

export const chromeLocalStorage: EditorStorage = {
  readAll(): Promise<Record<string, unknown>> {
    return chrome.storage.local.get(null);
  },
  readKeys(keys: string[]): Promise<Record<string, unknown>> {
    return chrome.storage.local.get(keys);
  },
  write(items: Record<string, unknown>): Promise<void> {
    return chrome.storage.local.set(items);
  },
  removeKeys(keys: string[]): Promise<void> {
    return chrome.storage.local.remove(keys);
  },
  watchIncomingClips(listener: () => void): void {
    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== 'local') return;
      // Removing the clips this editor just consumed also fires this event; those changes carry only
      // an oldValue, so they never start another round.
      const arrived = Object.entries(changes).some(
        ([key, change]) => key.startsWith(CLIP_KEY_PREFIX) && 'newValue' in change,
      );
      if (arrived) listener();
    });
  },
};
