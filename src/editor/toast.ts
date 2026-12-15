/**
 * The editor's transient messages: a confirmation, a failure, or a one-click undo.
 *
 * The text of a failure comes from `describeError` in ../errorText.ts, which every context shares.
 */

type ToastKind = 'info' | 'error';

export type ToastHost = {
  show(notice: { message: string; kind: ToastKind }): void;
  /** Returns a function that takes the toast away before its time, for an action that is no longer on offer. */
  showWithAction(notice: { message: string; actionLabel: string; onAction: () => void }): () => void;
};

type ToastHostConfig = {
  container: HTMLElement;
  timeoutMs: number;
};

export function createToastHost(config: ToastHostConfig): ToastHost {
  function add(parts: {
    message: string;
    kind: ToastKind;
    action: { label: string; run: () => void } | null;
  }): () => void {
    const toast = document.createElement('div');
    toast.className = parts.kind === 'error' ? 'ed-toast ed-toast-error' : 'ed-toast';
    toast.setAttribute('role', parts.kind === 'error' ? 'alert' : 'status');

    const text = document.createElement('span');
    text.className = 'ed-toast-text';
    text.textContent = parts.message;
    toast.append(text);

    const timer = setTimeout(() => {
      toast.remove();
    }, config.timeoutMs);
    const dismiss = (): void => {
      clearTimeout(timer);
      toast.remove();
    };

    if (parts.action !== null) {
      const run = parts.action.run;
      const action = document.createElement('button');
      action.type = 'button';
      action.className = 'ed-toast-action';
      action.textContent = parts.action.label;
      action.addEventListener('click', () => {
        dismiss();
        run();
      });
      toast.append(action);
    }

    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'ed-toast-close';
    close.textContent = '×';
    close.title = 'Dismiss';
    close.setAttribute('aria-label', 'Dismiss');
    close.addEventListener('click', dismiss);
    toast.append(close);

    config.container.append(toast);
    return dismiss;
  }

  return {
    show(notice) {
      add({ message: notice.message, kind: notice.kind, action: null });
    },
    showWithAction(notice) {
      return add({
        message: notice.message,
        kind: 'info',
        action: { label: notice.actionLabel, run: notice.onAction },
      });
    },
  };
}
