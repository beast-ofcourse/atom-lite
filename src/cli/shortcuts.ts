import { truncateToWidth, type Component } from "@earendil-works/pi-tui";
import { DEFAULT_CONFIG } from "../config/defaults.js";
import type { Theme } from "./theme.js";

export interface ShortcutRow {
  key: string;
  action: string;
  disabled?: boolean;
}

export interface ShortcutGroup {
  title: string;
  rows: ShortcutRow[];
}

export type Keybindings = Record<string, string | null | undefined>;

const DEFAULT_BINDINGS = DEFAULT_CONFIG.keybindings as Record<string, string>;

const CONFIGURABLE_ACTIONS = [
  "jumpBottom",
  "newSession",
  "searchSessions",
  "scrollUp",
  "scrollDown",
  "toggleThinking",
  "toggleGoalPanel",
  "toggleSubagentPanel",
  "backgroundShell",
  "inputHistoryUp",
  "inputHistoryDown",
  "cycleVariant",
  "cycleThinking",
] as const;

function boundRow(
  keybindings: Keybindings,
  action: string,
  description: string,
): ShortcutRow {
  const raw = keybindings[action];
  const value = raw === undefined ? DEFAULT_BINDINGS[action] : raw;
  if (value === null || value === undefined) {
    return { key: "(disabled)", action: description, disabled: true };
  }
  return { key: value, action: description };
}

export function buildShortcutRows(keybindings: Keybindings): ShortcutGroup[] {
  const prompt: ShortcutRow[] = [
    { key: "enter", action: "Submit prompt (queues while a turn runs)" },
    {
      key: "!",
      action:
        "Enter shell mode; Escape exits. Commands never enter agent context",
    },
    {
      key: "alt+x",
      action: "Pull newest queued message back for editing",
    },
    { key: "shift+tab", action: "Rewrite draft with promptRewrite model" },
    boundRow(keybindings, "inputHistoryUp", "Previous input history"),
    boundRow(keybindings, "inputHistoryDown", "Next input history"),
  ];

  const turnAndView: ShortcutRow[] = [
    {
      key: "escape",
      action: "Exit shell mode; press twice to cancel the active turn",
    },
    { key: "tab", action: "Toggle plan / yolo mode" },
    { key: "ctrl+p", action: "Command palette" },
    { key: "ctrl+o", action: "Toggle tool output expansion" },
    {
      key: "home / end",
      action: "Jump to transcript start / end (empty prompt)",
    },
    boundRow(keybindings, "jumpBottom", "Jump to transcript bottom"),
    boundRow(keybindings, "scrollUp", "Scroll transcript up"),
    boundRow(keybindings, "scrollDown", "Scroll transcript down"),
    boundRow(keybindings, "newSession", "Start new session"),
    boundRow(keybindings, "searchSessions", "Search sessions"),
    boundRow(keybindings, "toggleThinking", "Toggle thinking display"),
    boundRow(keybindings, "toggleGoalPanel", "Toggle goal panel"),
    boundRow(keybindings, "toggleSubagentPanel", "Focus subagent panel"),
    boundRow(
      keybindings,
      "backgroundShell",
      "Move running shell command to background",
    ),
  ];
  if (typeof keybindings.cycleVariant === "string") {
    turnAndView.push({
      key: keybindings.cycleVariant,
      action: "Cycle model variant",
    });
  }
  if (typeof keybindings.cycleThinking === "string") {
    turnAndView.push({
      key: keybindings.cycleThinking,
      action: "Cycle model variant (legacy alias)",
    });
  }

  const editor: ShortcutRow[] = [
    { key: "shift+enter, ctrl+j", action: "Insert newline in prompt" },
    {
      key: "ctrl+w, alt+backspace",
      action: "Delete word left of cursor",
    },
    { key: "ctrl+backspace", action: "Delete word left (Kitty terminals)" },
    { key: "ctrl+u", action: "Delete to line start" },
    {
      key: "ctrl+shift+backspace",
      action: "Delete to line start (Kitty terminals)",
    },
    { key: "ctrl+k", action: "Delete to line end" },
    { key: "alt+d", action: "Delete current line in prompt" },
    {
      key: "alt+d twice (fast)",
      action: "Delete entire prompt",
    },
    {
      key: "shift+←/→/↑/↓",
      action: "Select text in prompt; typing replaces selection",
    },
    { key: "ctrl+c", action: "Copy selected text" },
  ];

  const groups: ShortcutGroup[] = [
    { title: "Prompt", rows: prompt },
    { title: "Turn and view", rows: turnAndView },
    { title: "Editor", rows: editor },
  ];

  const known = new Set<string>(CONFIGURABLE_ACTIONS);
  const extra = Object.entries(keybindings)
    .filter(([action]) => !known.has(action))
    .map(([action, value]) =>
      value === null || value === undefined
        ? { key: "(disabled)", action, disabled: true }
        : { key: value, action },
    );
  if (extra.length > 0) groups.push({ title: "Configured", rows: extra });

  return groups;
}

function wrapText(text: string, width: number): string[] {
  const lines: string[] = [];
  let current = "";
  const push = (line: string): void => {
    if (line) lines.push(line);
  };
  for (const word of text.split(" ")) {
    if (word.length > width) {
      push(current);
      current = "";
      for (let i = 0; i < word.length; i += width) {
        push(word.slice(i, i + width));
      }
      continue;
    }
    if (!current) current = word;
    else if (current.length + 1 + word.length <= width) current += ` ${word}`;
    else {
      push(current);
      current = word;
    }
  }
  push(current);
  return lines.length > 0 ? lines : [""];
}

export class ShortcutTable implements Component {
  constructor(
    private readonly theme: Theme,
    private readonly groups: ShortcutGroup[],
  ) {}

  render(width: number): string[] {
    const tokens = this.theme.tokens;
    const gap = 2;
    let keyCol = "KEY".length;
    for (const group of this.groups) {
      for (const row of group.rows) {
        keyCol = Math.max(keyCol, row.key.length);
      }
    }
    const actionWidth = Math.max(8, width - keyCol - gap);
    const lines: string[] = [
      tokens.heading("Keyboard shortcuts"),
      "",
      `${tokens.dim("KEY".padEnd(keyCol))}  ${tokens.dim("ACTION")}`,
      `${tokens.dim("─".repeat(keyCol))}  ${tokens.dim("─".repeat(6))}`,
    ];
    for (const group of this.groups) {
      lines.push(tokens.heading(group.title));
      for (const row of group.rows) {
        const keyText = row.disabled
          ? tokens.dim(row.key.padEnd(keyCol))
          : tokens.accent(row.key.padEnd(keyCol));
        const wrapped = wrapText(row.action, actionWidth);
        lines.push(`${keyText}  ${tokens.text(wrapped[0])}`);
        for (const continuation of wrapped.slice(1)) {
          lines.push(`${" ".repeat(keyCol)}  ${tokens.text(continuation)}`);
        }
      }
    }
    return lines.map((line) => truncateToWidth(line, width));
  }

  invalidate(): void {}
}
