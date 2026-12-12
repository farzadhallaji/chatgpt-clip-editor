/**
 * The editor's transient messages: a confirmation, a failure, or a one-click undo.
 *
 * The text of a failure comes from `describeError` in ../errorText.ts, which every context shares.
 */

type ToastKind = 'info' | 'error';

export type ToastHost = {
  show(notice: { message: string; kind: ToastKind }): void;
  showWithAction(notice: { message: string; actionLabel: string; onAction: () => void }): void;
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
  }): void {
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

    if (parts.action !== null) {
      const run = parts.action.run;
      const action = document.createElement('button');
      action.type = 'button';
      action.className = 'ed-toast-action';
      action.textContent = parts.action.label;
      action.addEventListener('click', () => {
        clearTimeout(timer);
        toast.remove();
        run();
      });
      toast.append(action);
    }

    const dismiss = document.createElement('button');
    dismiss.type = 'button';
    dismiss.className = 'ed-toast-close';
    dismiss.textContent = '×';
    dismiss.title = 'Dismiss';
    dismiss.setAttribute('aria-label', 'Dismiss');
    dismiss.addEventListener('click', () => {
      clearTimeout(timer);
      toast.remove();
    });
    toast.append(dismiss);

    config.container.append(toast);
  }

  return {
    show(notice) {
      add({ message: notice.message, kind: notice.kind, action: null });
    },
    showWithAction(notice) {
      add({
        message: notice.message,
        kind: 'info',
        action: { label: notice.actionLabel, run: notice.onAction },
      });
    },
  };
}
