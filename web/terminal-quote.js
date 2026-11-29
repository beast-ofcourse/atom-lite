import { placeFloatingPopup } from "./popup-place.js";

export const TERMINAL_QUOTE_MAX_CHARS = 20_000;
const SETTLE_MS = 150;

export function createQuoteToolbar({ term, container, onQuote }) {
  const element = document.createElement("div");
  element.className = "terminal-quote";
  element.setAttribute("role", "toolbar");
  element.setAttribute("aria-label", "Quote terminal selection");

  const notice = document.createElement("span");
  notice.className = "terminal-quote-notice";
  notice.textContent = "Selection too long to quote";
  notice.hidden = true;

  const button = document.createElement("button");
  button.type = "button";
  button.className = "terminal-quote-button";
  button.textContent = "Quote";

  element.append(notice, button);
  element.hidden = true;
  document.body.append(element);

  let settleTimer = null;
  let placeTimer = null;
  let disposed = false;
  let text = "";
  let visible = false;

  function hide() {
    visible = false;
    text = "";
    element.hidden = true;
    clearTimeout(settleTimer);
    settleTimer = null;
    clearTimeout(placeTimer);
    placeTimer = null;
  }

  function place() {
    const metrics = term.renderer?.getMetrics();
    const canvas = term.renderer?.getCanvas();
    const range = term.getSelectionPosition();
    if (!container.isConnected || !metrics || !canvas || !range) {
      hide();
      return;
    }
    const rect = canvas.getBoundingClientRect();
    const offset = term.getScrollbackLength() - term.getViewportY();
    const x = rect.left + range.end.x * metrics.width;
    const y = rect.top + (range.end.y - offset) * metrics.height;
    placeFloatingPopup(element, {
      left: x,
      top: y,
      bottom: y + metrics.height,
    });
    element.style.visibility = "visible";
  }

  function schedulePlace() {
    if (placeTimer !== null || !visible) return;
    element.style.visibility = "hidden";
    placeTimer = setTimeout(() => {
      placeTimer = null;
      place();
    }, 0);
  }

  function schedule() {
    clearTimeout(settleTimer);
    settleTimer = setTimeout(() => {
      settleTimer = null;
      if (disposed) return;
      const selection = term.hasSelection() ? term.getSelection() : "";
      if (!selection.trim()) {
        hide();
        return;
      }
      text = selection;
      const tooLong = text.length > TERMINAL_QUOTE_MAX_CHARS;
      notice.hidden = !tooLong;
      button.disabled = tooLong;
      visible = true;
      element.hidden = false;
      schedulePlace();
    }, SETTLE_MS);
  }

  function onPointerDown(event) {
    if (element.contains(event.target)) return;
    hide();
  }

  function onButtonClick() {
    const quoted = text;
    hide();
    term.clearSelection();
    if (quoted) onQuote(quoted);
  }

  element.addEventListener("mousedown", (event) => event.preventDefault());
  button.addEventListener("click", onButtonClick);
  document.addEventListener("pointerdown", onPointerDown, true);
  window.addEventListener("resize", schedulePlace);

  const subscriptions = [
    term.onSelectionChange(schedule),
    term.onScroll(schedulePlace),
    term.onResize(() => hide()),
  ];

  return {
    dispose() {
      if (disposed) return;
      disposed = true;
      hide();
      subscriptions.forEach((subscription) => subscription.dispose());
      document.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("resize", schedulePlace);
      button.removeEventListener("click", onButtonClick);
      element.remove();
    },
  };
}
