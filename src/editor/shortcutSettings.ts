/**
 * The keyboard shortcuts in the Settings panel: one row per command, with a button for each of its
 * two places for keys. Pressing a button makes it wait; the next keys pressed go in that place.
 * Backspace empties the place and Escape leaves it as it was. Keys that cannot be a shortcut, or
 * that another command has, are refused in the note below the rows, and the button goes on waiting.
 */

import { describeError } from '../errorText';
import type { KeyCombination, ShortcutCommand, Shortcuts } from '../model';
import { FIRST_RUN_SHORTCUTS, SHORTCUT_COMMANDS, canBeShortcut } from '../model';
import type { ShortcutKeys } from './shortcuts';
import { keysLabel, keysPressed } from './shortcuts';
import type { ToastHost } from './toast';

export type ShortcutSettingsElements = {
  /** Filled with a row per command. */
  rows: HTMLElement;
  /** Says what to do, or why keys were refused. */
  note: HTMLElement;
  resetButton: HTMLButtonElement;
};

type ShortcutSettingsConfig = {
  elements: ShortcutSettingsElements;
  keys: ShortcutKeys;
  toasts: ToastHost;
};

type Place = { command: ShortcutCommand; at: 0 | 1 };

const COMMAND_NAMES: Record<ShortcutCommand, string> = {
  undo: 'Undo',
  redo: 'Redo',
  finishEditing: 'Finish editing',
};
const PLACES = [0, 1] as const;
const EMPTY_PLACE_LABEL = '—';
const WAITING_CLASS = 'ed-key-waiting';
const WAITING_LABEL = 'Press keys…';
const IDLE_NOTE = 'Press a box, then the new keys. Each command can have two. On a Mac, Cmd counts as Ctrl.';
const WAITING_NOTE = 'Press the new keys. Backspace leaves the box empty, Esc keeps it as it was.';
const NOT_A_SHORTCUT_NOTE = 'Hold Ctrl or Alt with another key, or use a function key such as F2.';

export function startShortcutSettings(config: ShortcutSettingsConfig): void {
  const { elements, keys } = config;
  let waiting: HTMLButtonElement | null = null;
  /** True from the keys that answered a waiting button until one is let go. */
  let answerHeld = false;

  const buttons = SHORTCUT_COMMANDS.flatMap((command) => PLACES.map((at) => ({ place: { command, at }, button: keyButton({ command, at }) })));
  elements.rows.replaceChildren(
    ...SHORTCUT_COMMANDS.map((command) => {
      const row = document.createElement('div');
      row.className = 'ed-shortcut-row';
      const name = document.createElement('span');
      name.className = 'ed-shortcut-name';
      name.textContent = COMMAND_NAMES[command];
      row.append(name, ...buttons.filter((entry) => entry.place.command === command).map((entry) => entry.button));
      return row;
    }),
  );
  elements.note.textContent = IDLE_NOTE;
  elements.resetButton.addEventListener('click', () => {
    choose(FIRST_RUN_SHORTCUTS);
  });
  keys.onChange(showKeys);
  showKeys();

  function showKeys(): void {
    for (const { place, button } of buttons) {
      if (button === waiting) continue;
      const set = keys.current()[place.command][place.at];
      const label = set === null ? EMPTY_PLACE_LABEL : keysLabel(set);
      button.textContent = label;
      button.setAttribute('aria-label', `${COMMAND_NAMES[place.command]}: ${set === null ? 'no keys' : label}. Press to change.`);
    }
  }

  function keyButton(place: Place): HTMLButtonElement {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'ed-button ed-button-small ed-key';
    button.addEventListener('click', () => {
      stopWaiting();
      waiting = button;
      button.classList.add(WAITING_CLASS);
      button.textContent = WAITING_LABEL;
      button.setAttribute('aria-label', `${COMMAND_NAMES[place.command]}: ${WAITING_NOTE}`);
      elements.note.textContent = WAITING_NOTE;
      button.focus();
    });
    button.addEventListener('blur', () => {
      if (waiting === button) stopWaiting();
    });
    button.addEventListener('keydown', (event) => {
      // Keys held down repeat. The answer is in force already, so its repeats would run the command.
      const repeatsAnswer = answerHeld && event.repeat;
      // Tab moves on to the next control, which ends the waiting.
      if (!repeatsAnswer && (waiting !== button || event.key === 'Tab')) return;
      // These keys are the answer, whatever they otherwise do: undo, close the panel, find in page.
      event.preventDefault();
      event.stopPropagation();
      const pressed = keysPressed(event);
      if (repeatsAnswer || pressed === null) return;
      answerHeld = true;
      answer(place, pressed);
    });
    button.addEventListener('keyup', () => {
      answerHeld = false;
    });
    return button;
  }

  function answer(place: Place, pressed: KeyCombination): void {
    if (!canBeShortcut(pressed)) {
      if (pressed.key === 'Escape') stopWaiting();
      else if (pressed.key === 'Backspace' || pressed.key === 'Delete') setPlace(place, null);
      else elements.note.textContent = NOT_A_SHORTCUT_NOTE;
      return;
    }
    const owner = keys.commandFor(pressed);
    if (owner !== null && owner !== place.command) {
      elements.note.textContent = `${keysLabel(pressed)} is already used for “${COMMAND_NAMES[owner]}”. Press other keys.`;
      return;
    }
    if (owner === place.command) {
      // The command answers to these keys already.
      stopWaiting();
      return;
    }
    setPlace(place, pressed);
  }

  function setPlace(place: Place, set: KeyCombination | null): void {
    const [first, second] = keys.current()[place.command];
    choose({ ...keys.current(), [place.command]: place.at === 0 ? [set, second] : [first, set] });
  }

  function choose(shortcuts: Shortcuts): void {
    stopWaiting();
    keys.choose(shortcuts).catch((error: unknown) => {
      config.toasts.show({ message: `The shortcut could not be saved: ${describeError(error)}`, kind: 'error' });
    });
  }

  function stopWaiting(): void {
    if (waiting === null) return;
    waiting.classList.remove(WAITING_CLASS);
    waiting = null;
    elements.note.textContent = IDLE_NOTE;
    showKeys();
  }
}
