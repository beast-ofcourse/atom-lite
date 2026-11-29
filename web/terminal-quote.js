const MAX_QUOTE_CHARS = 20_000;
const SETTLE_MS = 150;
const PLACE_MS = 0;
const GAP_PX = 8;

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
    const width = element.offsetWidth;
    const height = element.offsetHeight;
    const left = Math.max(
      GAP_PX,
      Math.min(x, window.innerWidth - width - GAP_PX),
    );
    const above = y - height - GAP_PX;
    const top =
      above >= GAP_PX
        ? above
        : Math.max(
            GAP_PX,
            Math.min(
              y + metrics.height + GAP_PX,
              window.innerHeight - height - GAP_PX,
            ),
          );
    element.style.left = `${left}px`;
    element.style.top = `${top}px`;
    element.style.visibility = "visible";
  }

  function schedulePlace() {
    if (placeTimer !== null || !visible) return;
    element.style.visibility = "hidden";
    placeTimer = setTimeout(() => {
      placeTimer = null;
      place();
    }, PLACE_MS);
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
      const tooLong = text.length > MAX_QUOTE_CHARS;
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
