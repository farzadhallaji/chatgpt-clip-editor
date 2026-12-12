/**
 * A toolbar button that opens a panel under it — the Export menu and the Settings panel.
 *
 * The panel closes on a second click of its button, on a click anywhere outside the button and the
 * panel, and on Escape. Clicks are not stopped on their way to the document, so opening one panel
 * closes any other that is open.
 */

export type PopupMenu = { close(): void };

export function installPopupMenu(elements: { button: HTMLButtonElement; panel: HTMLElement }): PopupMenu {
  const { button, panel } = elements;
  const page = button.ownerDocument;

  function isOpen(): boolean {
    return panel.hidden === false;
  }
  function setOpen(open: boolean): void {
    panel.hidden = !open;
    button.setAttribute('aria-expanded', open ? 'true' : 'false');
  }

  button.addEventListener('click', () => {
    setOpen(!isOpen());
  });
  page.addEventListener('click', (event) => {
    if (!isOpen()) return;
    const target = event.target;
    if (target instanceof Node && (panel.contains(target) || button.contains(target))) return;
    setOpen(false);
  });
  page.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || !isOpen()) return;
    setOpen(false);
  });

  return {
    close(): void {
      setOpen(false);
    },
  };
}
