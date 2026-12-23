import type { PickerItem } from "./picker.js";
import {
  openSearchablePicker,
  type SearchablePicker,
  type SearchablePickerOptions,
} from "./picker.js";
import { darkTheme, type Theme } from "./theme.js";
import type { ToolInventoryEntry } from "../tools/inventory.js";
import { firstLine, toolOriginLabel } from "../tools/inventory.js";

export function toolPickerItem(entry: ToolInventoryEntry): PickerItem {
  const marker =
    entry.state === "on"
      ? "[on]"
      : entry.state === "off"
        ? "[off]"
        : "[locked]";
  const parts: string[] = [toolOriginLabel(entry.origin)];
  if (entry.exposure !== "direct") parts.push(`[${entry.exposure}]`);
  const description = firstLine(entry.description);
  if (description) parts.push(description);
  if (entry.state === "locked") {
    parts.push(`locked: ${entry.reason ?? "unavailable"}`);
  }
  return {
    value: entry.name,
    label: `${marker} ${entry.name}`,
    description: parts.join(" · "),
  };
}

export function toolPickerItems(
  entries: readonly ToolInventoryEntry[],
): PickerItem[] {
  return entries.map(toolPickerItem);
}

export function toolPickerStatus(
  entries: readonly ToolInventoryEntry[],
): string {
  const disabled = entries.filter((entry) => entry.state === "off").length;
  return `↑/↓ select · space toggle · enter close · ${disabled} disabled · applies from next turn`;
}

export interface ToolsPickerOptions {
  tui: SearchablePickerOptions["tui"];
  container: SearchablePickerOptions["container"];
  theme?: Theme;
  /** Current inventory entries; re-read after every toggle so labels stay in sync. */
  getEntries: () => ToolInventoryEntry[];
  /** Apply a toggle; returns the user-facing result line. */
  toggleTool: (name: string) => string;
  onClose?: () => void;
  restoreFocus?: () => void;
  maxVisible?: number;
}

export interface ToolsPickerHandle {
  picker: SearchablePicker;
  close: () => void;
}

export function openToolsPicker(
  options: ToolsPickerOptions,
): ToolsPickerHandle {
  const theme = options.theme ?? darkTheme;
  let closed = false;
  let picker: SearchablePicker;

  const close = (): void => {
    if (closed) return;
    closed = true;
    picker.close();
    options.onClose?.();
  };

  picker = openSearchablePicker({
    tui: options.tui,
    container: options.container,
    title: "Tools",
    theme,
    items: toolPickerItems(options.getEntries()),
    maxVisible: options.maxVisible ?? 15,
    closeOnSelect: false,
    noMatchText: (query) => `no tools match "${query}"`,
    onToggle: (item) => {
      const entries = options.getEntries();
      const entry = entries.find((candidate) => candidate.name === item.value);
      if (!entry) return;
      const message = options.toggleTool(entry.name);
      const after = options.getEntries();
      picker.updateItems(toolPickerItems(after));
      picker.setStatus(
        after.find((candidate) => candidate.name === entry.name)?.state ===
          entry.state
          ? message
          : toolPickerStatus(after),
      );
    },
    onSelect: () => {
      picker.close();
      if (!closed) {
        closed = true;
        options.onClose?.();
      }
    },
    onCancel: () => {
      if (!closed) {
        closed = true;
        options.onClose?.();
      }
    },
    restoreFocus: options.restoreFocus,
  });

  picker.setStatus(toolPickerStatus(options.getEntries()));
  return { picker, close };
}
