/**
 * The "From open tabs" drawer: every open chatgpt.com tab, the messages its content script reports,
 * and the buttons that append one message or every response of a conversation to the active document.
 */

import { describeError } from '../errorText';
import type { ChatgptOrigin } from '../model';
import type { ChatMessageSummary, ListMessagesRequest, ListMessagesResponse } from '../protocol';
import type { ToastHost } from './toast';
import type { ChatgptBlockInput, WorkspaceStore } from './workspaceStore';

export type DrawerElements = {
  panel: HTMLElement;
  body: HTMLElement;
  refreshButton: HTMLButtonElement;
  closeButton: HTMLButtonElement;
};

type TabsDrawerConfig = {
  elements: DrawerElements;
  store: WorkspaceStore;
  toasts: ToastHost;
  now: () => string;
  /** Match pattern for the chat tabs the drawer lists. */
  tabUrlPattern: string;
  previewChars: number;
  /** How long a reloaded tab may take to finish loading before the drawer gives up on it. */
  reloadWaitMs: number;
};

type TabConversation = {
  conversationUrl: string;
  conversationTitle: string;
  messages: ChatMessageSummary[];
  /** Message units that tab's content script could not read; they are not in `messages`. */
  skipped: number;
};

type TabState = {
  tabId: number;
  label: string;
  content:
    | { kind: 'conversation'; conversation: TabConversation }
    /** `offerReload` is for a tab whose content script never answered: it predates the extension. */
    | { kind: 'error'; message: string; offerReload: boolean };
};

const DISPLAY_MATH = /\$\$[\s\S]*?\$\$/g;
/**
 * `$…$` as the renderer reads it: no space right after the opening `$`, none right before the closing
 * one, and no digit right after it — so "it costs $5 and then $10" stays the prose it is.
 */
const INLINE_MATH = /\$(?!\s)[^$\n]*[^$\n\s]\$(?!\d)/g;

/**
 * One line of plain text for a message row: no markdown punctuation, no line breaks, and no raw TeX
 * — a reply that starts with a formula would otherwise read as `The stored energy $E = \tf…`. The
 * capture step writes math as `$…$` / `$$…$$`, so those two forms are what a row can meet; each run
 * becomes a single ellipsis, which keeps the prose around it readable and a math-only reply visible.
 */
export function messagePreview(markdown: string, maxChars: number): string {
  const flat = markdown
    .replace(/```[a-zA-Z0-9]*\n?/g, ' ')
    .replace(DISPLAY_MATH, '…')
    .replace(INLINE_MATH, '…')
    .replace(/^\s{0,3}[#>]+\s*/gm, '')
    .replace(/^\s{0,3}[-*+]\s+/gm, '')
    .replace(/[*_`~]/g, '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  if (flat.length <= maxChars) return flat;
  return `${flat.slice(0, maxChars).trimEnd()}…`;
}

export class TabsDrawer {
  private readonly config: TabsDrawerConfig;
  private loading = false;

  constructor(config: TabsDrawerConfig) {
    this.config = config;
    config.elements.refreshButton.addEventListener('click', () => {
      void this.refresh();
    });
    config.elements.closeButton.addEventListener('click', () => {
      this.close();
    });
  }

  toggle(): void {
    if (this.config.elements.panel.hidden) {
      this.config.elements.panel.hidden = false;
      void this.refresh();
      return;
    }
    this.close();
  }

  close(): void {
    this.config.elements.panel.hidden = true;
  }

  private async refresh(): Promise<void> {
    if (this.loading) return;
    this.loading = true;
    this.config.elements.refreshButton.disabled = true;
    this.showMessage('Looking for open ChatGPT tabs…');
    try {
      const tabs = await chrome.tabs.query({ url: this.config.tabUrlPattern });
      const states = await Promise.all(tabs.map((tab) => this.readTab(tab)));
      this.renderTabs(states.filter((state): state is TabState => state !== null));
    } catch (error) {
      this.showMessage(`Could not list the open tabs: ${describeError(error)}`);
    } finally {
      this.loading = false;
      this.config.elements.refreshButton.disabled = false;
    }
  }

  private async readTab(tab: chrome.tabs.Tab): Promise<TabState | null> {
    const tabId = tab.id;
    if (tabId === undefined) return null;
    const label = tab.title === undefined ? `Tab ${String(tabId)}` : tab.title;
    let response: ListMessagesResponse;
    try {
      const request: ListMessagesRequest = { type: 'listMessages' };
      response = await chrome.tabs.sendMessage<ListMessagesRequest, ListMessagesResponse>(tabId, request);
    } catch (error) {
      return {
        tabId,
        label,
        content: {
          kind: 'error',
          message: `This tab has no clipper yet: ${describeError(error)}`,
          offerReload: true,
        },
      };
    }
    if (!response.ok) {
      return { tabId, label, content: { kind: 'error', message: response.error, offerReload: false } };
    }
    return {
      tabId,
      label,
      content: {
        kind: 'conversation',
        conversation: {
          conversationUrl: response.conversationUrl,
          conversationTitle: response.conversationTitle,
          messages: response.messages,
          skipped: response.skipped,
        },
      },
    };
  }

  private renderTabs(states: TabState[]): void {
    if (states.length === 0) {
      this.showMessage('No chatgpt.com tab is open. Open a conversation and press Refresh.');
      return;
    }
    this.config.elements.body.replaceChildren(...states.map((state) => this.buildTabSection(state)));
  }

  private buildTabSection(state: TabState): HTMLElement {
    const section = document.createElement('section');
    section.className = 'ed-tab';

    const head = document.createElement('header');
    head.className = 'ed-tab-head';
    const title = document.createElement('span');
    title.className = 'ed-tab-title';
    title.textContent = state.label;
    title.title = state.label;
    head.append(title);

    if (state.content.kind === 'conversation') {
      const conversation = state.content.conversation;
      const addAll = document.createElement('button');
      addAll.type = 'button';
      addAll.className = 'ed-button ed-button-small';
      addAll.textContent = 'Add all responses';
      addAll.addEventListener('click', () => {
        this.addMessages(
          conversation,
          conversation.messages.filter((message) => message.role === 'assistant'),
        );
      });
      head.append(addAll);
      section.append(head, this.buildMessageList(conversation));
      if (conversation.skipped > 0) {
        const note = document.createElement('p');
        note.className = 'ed-tab-error';
        note.textContent =
          conversation.skipped === 1
            ? '1 message of this tab could not be read and is not listed.'
            : `${String(conversation.skipped)} messages of this tab could not be read and are not listed.`;
        section.append(note);
      }
      return section;
    }

    section.append(head);
    const problem = document.createElement('p');
    problem.className = 'ed-tab-error';
    problem.textContent = state.content.message;
    section.append(problem);
    if (state.content.offerReload) {
      const reload = document.createElement('button');
      reload.type = 'button';
      reload.className = 'ed-button ed-button-small';
      reload.textContent = 'Reload tab';
      const tabId = state.tabId;
      reload.addEventListener('click', () => {
        reload.disabled = true;
        reload.textContent = 'Reloading…';
        void this.reloadTab(tabId);
      });
      section.append(reload);
    }
    return section;
  }

  private buildMessageList(conversation: TabConversation): HTMLElement {
    if (conversation.messages.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'ed-tab-error';
      empty.textContent = 'This conversation has no messages yet.';
      return empty;
    }
    const list = document.createElement('ul');
    list.className = 'ed-msg-list';
    for (const message of conversation.messages) {
      const row = document.createElement('li');
      row.className = 'ed-msg';

      const role = document.createElement('span');
      role.className = 'ed-msg-role';
      role.textContent = message.role;

      const preview = document.createElement('span');
      preview.className = 'ed-msg-preview';
      preview.textContent = messagePreview(message.markdown, this.config.previewChars);

      const add = document.createElement('button');
      add.type = 'button';
      add.className = 'ed-button ed-button-small';
      add.textContent = 'Add';
      add.addEventListener('click', () => {
        this.addMessages(conversation, [message]);
      });

      row.append(role, preview, add);
      list.append(row);
    }
    return list;
  }

  private addMessages(conversation: TabConversation, messages: ChatMessageSummary[]): void {
    if (messages.length === 0) {
      this.config.toasts.show({ message: 'That conversation has no response to add yet', kind: 'info' });
      return;
    }
    const capturedAt = this.config.now();
    const items: ChatgptBlockInput[] = messages.map((message) => {
      const origin: ChatgptOrigin = {
        kind: 'chatgpt',
        conversationUrl: conversation.conversationUrl,
        conversationTitle: conversation.conversationTitle,
        messageId: message.messageId,
        role: message.role,
        capturedAt,
      };
      return { markdown: message.markdown, origin };
    });
    try {
      const added = this.config.store.appendChatgptBlocks({
        docId: this.config.store.activeDoc().id,
        items,
      });
      this.config.toasts.show({
        message: added.length === 1 ? 'Added 1 block' : `Added ${added.length} blocks`,
        kind: 'info',
      });
    } catch (error) {
      this.config.toasts.show({ message: describeError(error), kind: 'error' });
    }
  }

  private async reloadTab(tabId: number): Promise<void> {
    try {
      await chrome.tabs.reload(tabId);
      await waitForTabToLoad({ tabId, timeoutMs: this.config.reloadWaitMs });
    } catch (error) {
      this.config.toasts.show({ message: `Could not reload the tab: ${describeError(error)}`, kind: 'error' });
    }
    await this.refresh();
  }

  private showMessage(text: string): void {
    const note = document.createElement('p');
    note.className = 'ed-drawer-note';
    note.textContent = text;
    this.config.elements.body.replaceChildren(note);
  }
}

/** Resolves when the tab reports `complete`, and fails once `timeoutMs` has passed without that. */
function waitForTabToLoad(request: { tabId: number; timeoutMs: number }): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    function onUpdated(tabId: number, change: chrome.tabs.OnUpdatedInfo): void {
      if (tabId !== request.tabId || change.status !== 'complete') return;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      resolve();
    }
    const timer = setTimeout(() => {
      chrome.tabs.onUpdated.removeListener(onUpdated);
      reject(new Error(`the tab did not finish loading within ${String(request.timeoutMs)} ms`));
    }, request.timeoutMs);
    chrome.tabs.onUpdated.addListener(onUpdated);
  });
}
