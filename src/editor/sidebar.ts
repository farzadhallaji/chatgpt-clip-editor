/**
 * The documents sidebar's one button, which collapses it to a strip just wide enough for that button
 * and expands it again. Whether it is collapsed is kept under one key of chrome.storage.local and
 * read before the editor is shown, so a collapsed sidebar never flashes open.
 */

import { describeError } from '../errorText';
import type { EditorStorage } from './storage';
import type { ToastHost } from './toast';

/** The key under which chrome.storage.local holds true for a collapsed sidebar; only this module writes it. */
const SIDEBAR_COLLAPSED_KEY = 'sidebarCollapsed';

/** On the sidebar, hides all of it but the button (see static/editor.css). */
const COLLAPSED_CLASS = 'ed-sidebar-collapsed';
const COLLAPSE_TITLE = 'Collapse the sidebar';
const EXPAND_TITLE = 'Expand the sidebar';

export type SidebarElements = { sidebar: HTMLElement; toggleButton: HTMLButtonElement };

/** What the stored state turned out to be. */
export type SidebarRead = { ok: true; collapsed: boolean } | { ok: false; error: string };

/** Whether the sidebar was left collapsed; `firstRun` is the answer while nothing was ever stored. */
export async function readSidebarCollapsed(input: { storage: EditorStorage; firstRun: boolean }): Promise<SidebarRead> {
  try {
    const stored = await input.storage.readKeys([SIDEBAR_COLLAPSED_KEY]);
    if (!(SIDEBAR_COLLAPSED_KEY in stored)) return { ok: true, collapsed: input.firstRun };
    const collapsed = stored[SIDEBAR_COLLAPSED_KEY];
    if (typeof collapsed === 'boolean') return { ok: true, collapsed };
    return { ok: false, error: `expected true or false, got ${JSON.stringify(collapsed)}` };
  } catch (error) {
    return { ok: false, error: describeError(error) };
  }
}

export function startSidebar(config: {
  elements: SidebarElements;
  storage: EditorStorage;
  toasts: ToastHost;
  collapsed: boolean;
}): void {
  const { sidebar, toggleButton } = config.elements;
  let collapsed = config.collapsed;

  function show(): void {
    sidebar.classList.toggle(COLLAPSED_CLASS, collapsed);
    const title = collapsed ? EXPAND_TITLE : COLLAPSE_TITLE;
    toggleButton.title = title;
    toggleButton.setAttribute('aria-label', title);
    toggleButton.setAttribute('aria-expanded', String(!collapsed));
  }

  toggleButton.addEventListener('click', () => {
    collapsed = !collapsed;
    show();
    // The sidebar stays as the user just put it when this fails; only the next start will not know.
    config.storage.write({ [SIDEBAR_COLLAPSED_KEY]: collapsed }).catch((error: unknown) => {
      config.toasts.show({ message: `The sidebar’s state could not be saved: ${describeError(error)}`, kind: 'error' });
    });
  });
  show();
}
