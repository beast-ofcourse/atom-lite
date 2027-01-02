import {
  isKeyRelease,
  isKeyRepeat,
  Key,
  matchesKey,
  truncateToWidth,
  visibleWidth,
  type Component,
  type OverlayHandle,
  type OverlayOptions,
  type TuiInputListener,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import type { Theme } from "./theme.js";

export const MESSAGE_POPOVER_WIDTH = 54;
const ITEM_FIRST_ROW = 2;

export type MessagePopoverAction = "undo" | "undo-keep-files" | "fork";

export interface MessagePopoverItem {
  action: MessagePopoverAction;
  label: string;
  disabled?: boolean;
}

export interface OpenMessagePopoverOptions {
  tui: {
    addInputListener(listener: TuiInputListener): () => void;
    showOverlay(component: Component, options?: OverlayOptions): OverlayHandle;
    requestRender(force?: boolean): void;
  };
  theme: Theme;
  items: MessagePopoverItem[];
  anchor: { x: number; y: number };
  onSelect: (action: MessagePopoverAction) => void;
  onClose: () => void;
  restoreFocus?: () => void;
}

export interface MessagePopoverHandle {
  close(): void;
  handleMousePress(x: number, y: number): boolean;
  isOpen(): boolean;
}

export function openMessagePopover(
  options: OpenMessagePopoverOptions,
): MessagePopoverHandle {
  const { tui, theme, items, onSelect, restoreFocus } = options;
  let closed = false;
  let selectedIndex = items.findIndex((item) => !item.disabled);
  let overlayHandle: OverlayHandle | undefined;

  const component: Component = {
    render(width: number): readonly string[] {
      const boxWidth = Math.max(2, Math.floor(width)) || MESSAGE_POPOVER_WIDTH;
      const innerWidth = boxWidth - 2;
      const border = (text: string) => theme.tokens.border(text);
      const blank = `${border("│")}${" ".repeat(innerWidth)}${border("│")}`;
      const lines = [
        border(`┌${"─".repeat(innerWidth)}┐`),
        blank,
        ...items.map((item, index) => {
          const label = truncateToWidth(
            item.label,
            Math.max(0, innerWidth - 4),
            "",
          );
          const marker =
            index === selectedIndex ? theme.tokens.accent("▸") : " ";
          const styledLabel = item.disabled ? theme.tokens.dim(label) : label;
          const content = ` ${marker} ${styledLabel}`;
          const padding = " ".repeat(
            Math.max(0, innerWidth - visibleWidth(content)),
          );
          return `${border("│")}${content}${padding}${border("│")}`;
        }),
        blank,
        border(`└${"─".repeat(innerWidth)}┘`),
      ];
      return lines.map((line) => truncateToWidth(line, boxWidth, "", true));
    },
    handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
      if (event.type !== "press" || event.button !== "left") return undefined;
      return pressAt(event.screenX, event.screenY)
        ? { handled: true, capture: true }
        : undefined;
    },
    invalidate(): void {},
  };

  function move(delta: number): void {
    if (!items.some((item) => !item.disabled)) return;
    let index = selectedIndex;
    if (index < 0) index = delta > 0 ? -1 : 0;
    for (let step = 0; step < items.length; step++) {
      index = (index + delta + items.length) % items.length;
      if (!items[index].disabled) {
        selectedIndex = index;
        return;
      }
    }
  }

  function selectAt(index: number): void {
    const item = items[index];
    if (!item || item.disabled) return;
    close();
    onSelect(item.action);
  }

  function onKey(data: string) {
    if (closed) return { consume: true };
    if (isKeyRelease(data) || isKeyRepeat(data)) return { consume: true };
    if (matchesKey(data, Key.ctrl("c")) || matchesKey(data, Key.escape)) {
      close();
      return { consume: true };
    }
    if (matchesKey(data, Key.enter)) {
      selectAt(selectedIndex);
      return { consume: true };
    }
    if (matchesKey(data, Key.up)) {
      move(-1);
      tui.requestRender();
      return { consume: true };
    }
    if (matchesKey(data, Key.down)) {
      move(1);
      tui.requestRender();
      return { consume: true };
    }
    return { consume: true };
  }

  const removeListener = tui.addInputListener(onKey);

  function close(): void {
    if (closed) return;
    closed = true;
    removeListener();
    overlayHandle?.hide();
    options.onClose();
    restoreFocus?.();
    tui.requestRender();
  }

  overlayHandle = tui.showOverlay(component, {
    anchor: "top-left",
    row: options.anchor.y,
    col: options.anchor.x,
    width: MESSAGE_POPOVER_WIDTH,
    maxHeight: items.length + 4,
  });

  function pressAt(x: number, y: number): boolean {
    if (closed) return false;
    const bounds = overlayHandle?.getBounds();
    if (!bounds) return false;
    const inside =
      x >= bounds.col &&
      x < bounds.col + bounds.width &&
      y >= bounds.row &&
      y < bounds.row + bounds.height;
    if (!inside) {
      close();
      return true;
    }
    const index = y - bounds.row - ITEM_FIRST_ROW;
    if (index >= 0 && index < items.length) selectAt(index);
    return true;
  }

  return {
    close,
    handleMousePress: pressAt,
    isOpen(): boolean {
      return !closed;
    },
  };
}
