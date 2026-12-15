/**
 * The editor's keyboard shortcuts: which keys run which command, kept under one key of
 * chrome.storage.local, and the one listener that runs them.
 *
 * Undo and redo are the editor's own also inside a text field. The browser keeps an undo of its own
 * for every field, which knows nothing of the other blocks and forgets a field that is redrawn, so
 * its undo and redo — the menu of the right mouse button, or keys no longer among the shortcuts —
 * are turned into the editor's.
 */

import { describeError } from '../errorText';
import type { KeyCombination, ShortcutCommand, Shortcuts } from '../model';
import { FIRST_RUN_SHORTCUTS, SHORTCUT_COMMANDS, parseShortcuts, sameKeys } from '../model';
import type { EditorStorage } from './storage';

/** The key the shortcuts are kept under in chrome.storage.local; only `ShortcutKeys` writes it. */
export const SHORTCUTS_KEY = 'shortcuts';

/** What the stored shortcuts turned out to be. */
export type ShortcutsRead = { ok: true; shortcuts: Shortcuts } | { ok: false; error: string };

/** The stored shortcuts; a key never written means an editor that runs on FIRST_RUN_SHORTCUTS. */
export async function readShortcuts(storage: EditorStorage): Promise<ShortcutsRead> {
  try {
    const stored = await storage.readKeys([SHORTCUTS_KEY]);
    if (!(SHORTCUTS_KEY in stored)) return { ok: true, shortcuts: FIRST_RUN_SHORTCUTS };
    return { ok: true, shortcuts: parseShortcuts(stored[SHORTCUTS_KEY]) };
  } catch (error) {
    return { ok: false, error: describeError(error) };
  }
}

/** The shortcuts in force now: read by the listener and by everything that names a command's keys. */
export class ShortcutKeys {
  private readonly storage: EditorStorage;
  private shortcuts: Shortcuts;
  private readonly listeners: (() => void)[] = [];

  constructor(config: { storage: EditorStorage; shortcuts: Shortcuts }) {
    this.storage = config.storage;
    this.shortcuts = config.shortcuts;
  }

  current(): Shortcuts {
    return this.shortcuts;
  }

  /** The command's keys as text, “Ctrl+Z”, or null when it has none. */
  labelOf(command: ShortcutCommand): string | null {
    const keys = this.shortcuts[command].find((place) => place !== null);
    return keys === undefined || keys === null ? null : keysLabel(keys);
  }

  /** The command these keys run, or null. */
  commandFor(pressed: KeyCombination): ShortcutCommand | null {
    const command = SHORTCUT_COMMANDS.find((candidate) =>
      this.shortcuts[candidate].some((place) => place !== null && sameKeys(place, pressed)),
    );
    return command === undefined ? null : command;
  }

  onChange(listener: () => void): void {
    this.listeners.push(listener);
  }

  /** Puts new shortcuts in force at once and stores them; when that fails, the old ones come back. */
  async choose(shortcuts: Shortcuts): Promise<void> {
    const before = this.shortcuts;
    this.put(shortcuts);
    try {
      await this.storage.write({ [SHORTCUTS_KEY]: shortcuts });
    } catch (error) {
      this.put(before);
      throw error;
    }
  }

  private put(shortcuts: Shortcuts): void {
    this.shortcuts = shortcuts;
    for (const listener of this.listeners) listener();
  }
}

/**
 * Runs a command when its keys are pressed anywhere on the page. A command answers whether it had
 * anything to do; when it had not, the keys are left to the browser.
 */
export function listenForShortcuts(config: {
  page: Document;
  keys: ShortcutKeys;
  commands: Record<ShortcutCommand, () => boolean>;
}): void {
  config.page.addEventListener('keydown', (event) => {
    // While an input method composes a character, the keys belong to it.
    if (event.defaultPrevented || event.isComposing) return;
    const pressed = keysPressed(event);
    const command = pressed === null ? null : config.keys.commandFor(pressed);
    if (command === null) return;
    if (config.commands[command]()) event.preventDefault();
  });
  config.page.addEventListener('beforeinput', (event) => {
    if (event.inputType !== 'historyUndo' && event.inputType !== 'historyRedo') return;
    event.preventDefault();
    config.commands[event.inputType === 'historyUndo' ? 'undo' : 'redo']();
  });
}

/** Keys that only change what another key does. */
const MODIFIER_KEYS = ['Control', 'Shift', 'Alt', 'AltGraph', 'Meta', 'CapsLock', 'NumLock', 'ScrollLock', 'Fn', 'FnLock'];
/** What `KeyboardEvent.key` holds when the press has no character or name yet. */
const UNNAMED_KEYS = ['Dead', 'Process', 'Unidentified'];

/** The keys held down at a press, or null while only Ctrl, Shift and the like are, or AltGr types a sign. */
export function keysPressed(event: KeyboardEvent): KeyCombination | null {
  if (MODIFIER_KEYS.includes(event.key) || event.getModifierState('AltGraph')) return null;
  const key = keyName(event);
  if (key === null) return null;
  return { ctrl: event.ctrlKey || event.metaKey, alt: event.altKey, shift: event.shiftKey, key };
}

/**
 * The key's name: what it types on a Latin keyboard, so Ctrl+Z is found wherever Z sits. A layout
 * without Latin letters (Persian, Greek, Russian), and Alt on a Mac, type something else; there the
 * key is named after its place, as the browser does for its own shortcuts.
 */
function keyName(event: KeyboardEvent): string | null {
  if (event.key === ' ') return 'Space';
  if (/^[!-~]$/.test(event.key)) return event.key.toUpperCase();
  if (event.key.length > 1 && !UNNAMED_KEYS.includes(event.key)) return event.key;
  const place = /^(?:Key|Digit)([A-Z0-9])$/.exec(event.code);
  if (place !== null && place[1] !== undefined) return place[1];
  return event.key.length === 1 ? event.key.toUpperCase() : null;
}

export function keysLabel(keys: KeyCombination): string {
  return [...(keys.ctrl ? ['Ctrl'] : []), ...(keys.alt ? ['Alt'] : []), ...(keys.shift ? ['Shift'] : []), keys.key].join('+');
}
