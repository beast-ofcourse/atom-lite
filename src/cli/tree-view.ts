import {
  sliceByColumn,
  truncateToWidth,
  visibleWidth,
} from "@earendil-works/pi-tui";
import { contentPartsText, type SessionEvent } from "../sessions/events.js";
import {
  entryText,
  isBookkeepingEntry,
  isBranchSummaryEntry,
  isCustomMessageEntry,
  type SessionTreeNode,
} from "../sessions/tree.js";

export type TreeFilterMode =
  "default" | "no-tools" | "user-only" | "labeled-only" | "all";

export const TREE_FILTER_MODES: readonly TreeFilterMode[] = [
  "default",
  "no-tools",
  "user-only",
  "labeled-only",
  "all",
];

export function nextTreeFilterMode(
  mode: TreeFilterMode,
  direction: 1 | -1 = 1,
): TreeFilterMode {
  const index = Math.max(0, TREE_FILTER_MODES.indexOf(mode));
  const next =
    (index + direction + TREE_FILTER_MODES.length) % TREE_FILTER_MODES.length;
  return TREE_FILTER_MODES[next];
}

export type TreeLabelOverride =
  string | { label?: string; timestamp?: string } | undefined;

export interface TreeViewInput {
  nodes: readonly SessionTreeNode[];
  currentLeafId?: string | null;
  filterMode?: TreeFilterMode;
  searchQuery?: string;
  foldedIds?: Iterable<string>;
  selectedId?: string | null;
  showLabelTimestamps?: boolean;
  labelOverrides?: ReadonlyMap<string, TreeLabelOverride>;
}

export interface TreeViewRow {
  node: SessionTreeNode;
  entry: SessionEvent;
  entryId: string;
  depth: number;
  indent: number;
  prefix: string;
  label?: string;
  labelTimestamp?: string;
  text: string;
  line: string;
  anchorCol: number;
  isSelected: boolean;
  isOnActivePath: boolean;
  isCurrentLeaf: boolean;
  isFolded: boolean;
  canFold: boolean;
  hasVisibleChildren: boolean;
  visibleParentId: string | null;
}

export interface TreeView {
  rows: TreeViewRow[];
  selectedIndex: number;
  selectedId: string | null;
  filterMode: TreeFilterMode;
  multipleRoots: boolean;
}

export interface TreeViewWindow {
  rows: TreeViewRow[];
  startIndex: number;
}

interface ToolCallInfo {
  name: string;
  arguments: Record<string, unknown>;
}

type UnknownRecord = Record<string, unknown>;

function asRecord(value: unknown): UnknownRecord | undefined {
  return value && typeof value === "object"
    ? (value as UnknownRecord)
    : undefined;
}

function messageOf(entry: SessionEvent): UnknownRecord | undefined {
  return asRecord(entry.message);
}

function roleOf(entry: SessionEvent): string | undefined {
  const role = messageOf(entry)?.role;
  if (typeof role === "string") return role === "toolResult" ? "tool" : role;
  if (entry.type === "tool_result") return "tool";
  if (entry.type === "user_message") return "user";
  if (entry.type === "assistant_message") return "assistant";
  if (entry.type === "system_message") return "system";
  return undefined;
}

function textOf(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function normalizeOneLine(text: string): string {
  return text
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, " ")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function displayText(text: string): string {
  return normalizeOneLine(text).slice(0, 200);
}

function assistantErrorMessage(entry: SessionEvent): string {
  const message = messageOf(entry);
  return textOf(message?.errorMessage ?? entry.errorMessage ?? message?.error);
}

function assistantIsErrorOrAborted(entry: SessionEvent): boolean {
  const message = messageOf(entry);
  if (message?.aborted === true || entry.aborted === true) return true;
  if (assistantErrorMessage(entry)) return true;
  const finishReason = textOf(message?.finishReason ?? entry.finishReason);
  if (finishReason)
    return finishReason === "error" || finishReason === "cancelled";
  const stopReason = textOf(message?.stopReason ?? entry.stopReason);
  if (stopReason) {
    return (
      stopReason !== "stop" &&
      stopReason !== "toolUse" &&
      stopReason !== "tool_calls"
    );
  }
  return false;
}

function assistantText(entry: SessionEvent): string {
  const fromMessage = contentPartsText(messageOf(entry)?.content);
  return fromMessage || entryText(entry);
}

function isAssistantEntry(entry: SessionEvent): boolean {
  return entry.type === "assistant_message" || roleOf(entry) === "assistant";
}

function isToolOnlyAssistant(
  entry: SessionEvent,
  isCurrentLeaf: boolean,
): boolean {
  if (isCurrentLeaf || !isAssistantEntry(entry)) return false;
  if (assistantText(entry).trim()) return false;
  return !assistantIsErrorOrAborted(entry);
}

function isSettingsEntry(entry: SessionEvent): boolean {
  if (isBookkeepingEntry(entry)) return true;
  return entry.type === "extension_entry" && !isCustomMessageEntry(entry);
}

function isToolResultEntry(entry: SessionEvent): boolean {
  return entry.type === "tool_result" || roleOf(entry) === "tool";
}

function isUserEntry(entry: SessionEvent): boolean {
  return entry.type === "user_message" || roleOf(entry) === "user";
}

export function formatLabelTimestamp(timestamp: string): string {
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return timestamp;
  const now = new Date();
  const hours = String(date.getHours()).padStart(2, "0");
  const minutes = String(date.getMinutes()).padStart(2, "0");
  const time = `${hours}:${minutes}`;
  if (
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate()
  ) {
    return time;
  }
  const month = date.getMonth() + 1;
  const day = date.getDate();
  if (date.getFullYear() === now.getFullYear())
    return `${month}/${day} ${time}`;
  const year = String(date.getFullYear()).slice(-2);
  return `${year}/${month}/${day} ${time}`;
}

function parseLineNumber(value: unknown): number | undefined {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined;
}

function formatReadLineRange(offset: unknown, limit: unknown): string {
  if (offset == null && limit == null) return "";
  const start = offset == null ? 1 : parseLineNumber(offset);
  if (start === undefined) return "";
  if (limit == null) return `:${start}`;
  const count = parseLineNumber(limit);
  if (count === undefined) return "";
  const end = start + count - 1;
  return `:${start}-${end}`;
}

function firstArgString(args: UnknownRecord, keys: string[]): string {
  for (const key of keys) {
    const value = args[key];
    if (value !== undefined && value !== null && value !== "")
      return String(value);
  }
  return "";
}

function formatToolCall(name: string, args: UnknownRecord): string {
  switch (name) {
    case "read": {
      const path = firstArgString(args, ["path", "file_path"]);
      return `[read: ${path}${formatReadLineRange(args.offset, args.limit)}]`;
    }
    case "write":
    case "edit": {
      const path = firstArgString(args, ["path", "file_path"]);
      return `[${name}: ${path}]`;
    }
    case "bash": {
      const raw = firstArgString(args, ["command"]);
      const cmd = normalizeOneLine(raw).slice(0, 50);
      return `[bash: ${cmd}${raw.length > 50 ? "..." : ""}]`;
    }
    case "grep": {
      const pattern = firstArgString(args, ["pattern"]);
      const path = firstArgString(args, ["path"]) || ".";
      return `[grep: /${pattern}/ in ${path}]`;
    }
    case "find": {
      const pattern = firstArgString(args, ["pattern", "glob"]);
      const path = firstArgString(args, ["path"]) || ".";
      return `[find: ${pattern} in ${path}]`;
    }
    case "ls": {
      const path = firstArgString(args, ["path"]) || ".";
      return `[ls: ${path}]`;
    }
    default: {
      const argsStr = JSON.stringify(args).slice(0, 40);
      return `[${name}: ${argsStr}${JSON.stringify(args).length > 40 ? "..." : ""}]`;
    }
  }
}

export function collectToolCalls(
  nodes: readonly SessionTreeNode[],
): Map<string, ToolCallInfo> {
  const map = new Map<string, ToolCallInfo>();
  const stack = [...nodes].reverse();
  while (stack.length) {
    const node = stack.pop() as SessionTreeNode;
    const entry = node.entry;
    const message = messageOf(entry);
    const lists: unknown[] = [];
    if (Array.isArray(message?.toolCalls)) lists.push(...message.toolCalls);
    if (Array.isArray(entry.toolCalls)) lists.push(...entry.toolCalls);
    if (Array.isArray(message?.content)) lists.push(...message.content);
    for (const item of lists) {
      const call = asRecord(item);
      if (!call || typeof call.id !== "string") continue;
      if (
        call.type !== undefined &&
        call.type !== "toolCall" &&
        call.type !== "tool_call"
      )
        continue;
      if (typeof call.name !== "string") continue;
      map.set(call.id, {
        name: call.name,
        arguments: asRecord(call.arguments) ?? {},
      });
    }
    for (let i = node.children.length - 1; i >= 0; i--)
      stack.push(node.children[i]);
  }
  return map;
}

export function treeEntrySummary(
  entry: SessionEvent,
  toolCallMap?: ReadonlyMap<string, ToolCallInfo>,
): string {
  if (isBranchSummaryEntry(entry)) {
    return `[branch summary]: ${displayText(textOf(entry.summary))}`;
  }
  if (entry.type === "label") {
    const label = textOf(entry.label).trim();
    return `[label: ${label || "(cleared)"}]`;
  }
  if (entry.type === "context_compacted" || entry.type === "compaction") {
    const tokens =
      typeof entry.tokensBefore === "number"
        ? entry.tokensBefore
        : typeof entry.coveredTokens === "number"
          ? entry.coveredTokens
          : typeof entry.tokens === "number"
            ? entry.tokens
            : undefined;
    if (tokens !== undefined)
      return `[compaction: ${Math.round(tokens / 1000)}k tokens]`;
    const summary = displayText(textOf(entry.summary));
    return summary ? `[compaction]: ${summary}` : "[compaction]";
  }
  if (isCustomMessageEntry(entry)) {
    const customType = textOf(entry.customType ?? entry.entryType) || "custom";
    return `[${customType}]: ${displayText(contentPartsText(entry.content))}`;
  }

  const role = roleOf(entry);
  if (role === "user") {
    return `user: ${displayText(assistantText(entry))}`;
  }
  if (role === "assistant") {
    const text = displayText(assistantText(entry));
    if (text) return `assistant: ${text}`;
    const message = messageOf(entry);
    const stopReason = textOf(message?.stopReason ?? entry.stopReason);
    const finishReason = textOf(message?.finishReason ?? entry.finishReason);
    if (
      stopReason === "aborted" ||
      finishReason === "cancelled" ||
      message?.aborted === true
    ) {
      return "assistant: (aborted)";
    }
    const error = normalizeOneLine(assistantErrorMessage(entry)).slice(0, 80);
    if (error) return `assistant: ${error}`;
    if (finishReason === "error" || stopReason === "error")
      return "assistant: (error)";
    return "assistant: (no content)";
  }
  if (role === "tool") {
    const toolCallId = textOf(entry.toolCallId);
    const call = toolCallId ? toolCallMap?.get(toolCallId) : undefined;
    if (call) return formatToolCall(call.name, call.arguments);
    const name = textOf(entry.name) || "tool";
    return `[${name}]`;
  }
  if (role === "system") {
    const text = displayText(textOf(entry.content) || assistantText(entry));
    return text ? `system: ${text}` : "[system]";
  }

  switch (entry.type) {
    case "model_change":
      return `[model: ${textOf(entry.modelId ?? entry.model)}]`;
    case "thinking_level_change":
      return `[thinking: ${textOf(entry.thinkingLevel)}]`;
    case "custom":
      return `[custom: ${textOf(entry.customType) || "entry"}]`;
    case "context_edit": {
      const action = entry.replacement === null ? "omit" : "replace";
      return `[context ${action}: ${textOf(entry.targetId)}]`;
    }
    case "session_info": {
      const name = textOf(entry.name).trim();
      return `[title: ${name || "empty"}]`;
    }
    case "session_renamed":
      return `[title: ${displayText(textOf(entry.title))}]`;
    case "session_started":
    case "session":
      return "[session]";
    case "usage":
      return "[usage]";
    case "extension_entry": {
      const kind = textOf(entry.entryType) || "extension";
      const text = displayText(entryText(entry));
      return text ? `[${kind}]: ${text}` : `[${kind}]`;
    }
    default: {
      const text = displayText(entryText(entry));
      return text ? `[${entry.type}]: ${text}` : `[${entry.type}]`;
    }
  }
}

export function treeEntryCopyText(entry: SessionEvent): string | undefined {
  let text: string | undefined;
  if (isBranchSummaryEntry(entry)) {
    text = textOf(entry.summary);
  } else if (
    entry.type === "context_compacted" ||
    entry.type === "compaction"
  ) {
    text = textOf(entry.summary);
  } else if (isCustomMessageEntry(entry)) {
    text = contentPartsText(entry.content);
  } else if (entry.type === "tool_result") {
    text =
      typeof entry.content === "string"
        ? entry.content
        : contentPartsText(entry.content);
  } else if (entry.message && typeof entry.message === "object") {
    const message = messageOf(entry);
    text = contentPartsText(message?.content);
    if (!text && roleOf(entry) === "system") text = textOf(entry.content);
    if (!text && roleOf(entry) === "assistant")
      text = assistantErrorMessage(entry);
  } else if (entry.type === "system_message") {
    text = textOf(entry.content);
  }
  return text?.trim() ? text : undefined;
}

export function searchableTreeText(
  node: SessionTreeNode,
  label?: string,
): string {
  const entry = node.entry;
  const message = messageOf(entry);
  const parts = [
    label ?? "",
    entryText(entry),
    entry.type,
    roleOf(entry) ?? "",
    textOf(entry.name),
    textOf(message?.name),
    textOf(entry.customType),
    textOf(entry.entryType),
    textOf(entry.summary),
    textOf(entry.modelId ?? entry.model),
    textOf(entry.thinkingLevel),
    textOf(entry.title),
    assistantErrorMessage(entry),
  ];
  return parts.join(" ");
}

interface GutterInfo {
  position: number;
  show: boolean;
}

interface StackItem {
  node: SessionTreeNode;
  indent: number;
  depth: number;
  justBranched: boolean;
  showConnector: boolean;
  isLast: boolean;
  gutters: GutterInfo[];
  isVirtualRootChild: boolean;
}

function resolveLabel(
  node: SessionTreeNode,
  overrides: ReadonlyMap<string, TreeLabelOverride> | undefined,
): { label?: string; labelTimestamp?: string } {
  if (overrides?.has(node.entry.id as string)) {
    const override = overrides.get(node.entry.id as string);
    if (typeof override === "string") {
      return override.trim()
        ? { label: override, labelTimestamp: node.labelTimestamp }
        : {};
    }
    if (override && typeof override === "object") {
      return override.label?.trim()
        ? {
            label: override.label,
            labelTimestamp: override.timestamp ?? node.labelTimestamp,
          }
        : {};
    }
    return {};
  }
  return node.label
    ? { label: node.label, labelTimestamp: node.labelTimestamp }
    : {};
}

export function buildTreeView(input: TreeViewInput): TreeView {
  const filterMode = input.filterMode ?? "default";
  const showTimestamps = input.showLabelTimestamps ?? false;
  const foldedInput = new Set(input.foldedIds ?? []);

  const nodeById = new Map<string, SessionTreeNode>();
  const parentById = new Map<string, string | null>();
  const childrenById = new Map<string, SessionTreeNode[]>();
  const indexTree = (roots: readonly SessionTreeNode[]) => {
    const stack: Array<[SessionTreeNode, string | null]> = roots
      .map((n) => [n, null] as [SessionTreeNode, string | null])
      .reverse();
    while (stack.length) {
      const [node, parentId] = stack.pop() as [SessionTreeNode, string | null];
      const id = node.entry.id as string;
      if (nodeById.has(id)) continue;
      nodeById.set(id, node);
      parentById.set(id, parentId);
      childrenById.set(id, node.children);
      for (let i = node.children.length - 1; i >= 0; i--) {
        stack.push([node.children[i], id]);
      }
    }
  };
  indexTree(input.nodes);

  let leafId: string | null = input.currentLeafId ?? null;
  if (input.currentLeafId === undefined) {
    for (const node of nodeById.values()) {
      if (node.isLeaf) {
        leafId = node.entry.id as string;
        break;
      }
    }
  }
  const activeIds = new Set<string>();
  {
    let current: string | null = leafId;
    const seen = new Set<string>();
    while (current && nodeById.has(current) && !seen.has(current)) {
      seen.add(current);
      activeIds.add(current);
      current = parentById.get(current) ?? null;
    }
  }
  const containsLeaf = (node: SessionTreeNode) =>
    activeIds.has(node.entry.id as string);
  const orderedActiveFirst = (nodes: readonly SessionTreeNode[]) =>
    nodes
      .map((node, index) => ({ node, index }))
      .sort(
        (a, b) =>
          Number(containsLeaf(b.node)) - Number(containsLeaf(a.node)) ||
          a.index - b.index,
      )
      .map((entry) => entry.node);

  const flat: SessionTreeNode[] = [];
  {
    const stack = [...orderedActiveFirst(input.nodes)].reverse();
    while (stack.length) {
      const node = stack.pop() as SessionTreeNode;
      flat.push(node);
      const children = orderedActiveFirst(node.children);
      for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);
    }
  }

  const toolCallMap = collectToolCalls(input.nodes);
  const searchTokens = (input.searchQuery ?? "")
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);

  let filtered = flat.filter((node) => {
    const entry = node.entry;
    const isCurrentLeaf = entry.id === leafId;
    const { label } = resolveLabel(node, input.labelOverrides);
    let passes: boolean;
    switch (filterMode) {
      case "user-only":
        passes = isUserEntry(entry);
        break;
      case "no-tools":
        passes =
          !isSettingsEntry(entry) &&
          !isToolResultEntry(entry) &&
          entry.type !== "usage" &&
          !isToolOnlyAssistant(entry, isCurrentLeaf);
        if (isCurrentLeaf) passes = true;
        break;
      case "labeled-only":
        passes = label !== undefined;
        break;
      case "all":
        passes = true;
        break;
      default:
        passes =
          !isSettingsEntry(entry) &&
          entry.type !== "usage" &&
          !isToolOnlyAssistant(entry, isCurrentLeaf);
        if (isCurrentLeaf) passes = true;
        break;
    }
    if (!passes) return false;
    if (searchTokens.length > 0) {
      const haystack = searchableTreeText(node, label).toLowerCase();
      return searchTokens.every((token) => haystack.includes(token));
    }
    return true;
  });

  const preFoldIds = new Set(filtered.map((n) => n.entry.id as string));
  const foldedVisible = new Set(
    [...foldedInput].filter((id) => preFoldIds.has(id)),
  );
  if (foldedVisible.size > 0) {
    const hidden = new Set<string>();
    const stack = [...foldedVisible];
    while (stack.length) {
      const id = stack.pop() as string;
      for (const child of childrenById.get(id) ?? []) {
        const childId = child.entry.id as string;
        if (!hidden.has(childId)) {
          hidden.add(childId);
          stack.push(childId);
        }
      }
    }
    filtered = filtered.filter((n) => !hidden.has(n.entry.id as string));
  }

  const visibleIds = new Set(filtered.map((n) => n.entry.id as string));
  const visibleParent = new Map<string, string | null>();
  const visibleChildren = new Map<string | null, string[]>();
  visibleChildren.set(null, []);
  for (const node of filtered) {
    const id = node.entry.id as string;
    let ancestor: string | null = parentById.get(id) ?? null;
    const seen = new Set<string>();
    while (
      ancestor !== null &&
      !visibleIds.has(ancestor) &&
      !seen.has(ancestor)
    ) {
      seen.add(ancestor);
      ancestor = parentById.get(ancestor) ?? null;
    }
    if (ancestor !== null && !visibleIds.has(ancestor)) ancestor = null;
    visibleParent.set(id, ancestor);
    const siblings = visibleChildren.get(ancestor) ?? [];
    siblings.push(id);
    visibleChildren.set(ancestor, siblings);
  }
  const visibleRoots = visibleChildren.get(null) ?? [];
  const multipleRoots = visibleRoots.length > 1;

  const rows: TreeViewRow[] = [];
  const stack: StackItem[] = [];
  for (let i = visibleRoots.length - 1; i >= 0; i--) {
    stack.push({
      node: nodeById.get(visibleRoots[i]) as SessionTreeNode,
      indent: multipleRoots ? 1 : 0,
      depth: 0,
      justBranched: multipleRoots,
      showConnector: multipleRoots,
      isLast: i === visibleRoots.length - 1,
      gutters: [],
      isVirtualRootChild: multipleRoots,
    });
  }
  while (stack.length) {
    const item = stack.pop() as StackItem;
    const { node } = item;
    const entry = node.entry;
    const id = entry.id as string;
    const children = visibleChildren.get(id) ?? [];
    const parentId = visibleParent.get(id) ?? null;
    const canFold =
      children.length > 0 &&
      (parentId === null || (visibleChildren.get(parentId)?.length ?? 0) > 1);
    const isFolded = foldedVisible.has(id);

    const displayIndent = multipleRoots
      ? Math.max(0, item.indent - 1)
      : item.indent;
    const connectorDisplayed = item.showConnector && !item.isVirtualRootChild;
    const connectorPosition = connectorDisplayed ? displayIndent - 1 : -1;
    const totalChars = displayIndent * 3;
    const prefixChars: string[] = [];
    for (let i = 0; i < totalChars; i++) {
      const level = Math.floor(i / 3);
      const posInLevel = i % 3;
      const gutter = item.gutters.find((g) => g.position === level);
      if (gutter) {
        prefixChars.push(posInLevel === 0 ? (gutter.show ? "│" : " ") : " ");
      } else if (connectorDisplayed && level === connectorPosition) {
        if (posInLevel === 0) prefixChars.push(item.isLast ? "└" : "├");
        else if (posInLevel === 1)
          prefixChars.push(isFolded ? "⊞" : canFold ? "⊟" : "─");
        else prefixChars.push(" ");
      } else {
        prefixChars.push(" ");
      }
    }
    const prefix = prefixChars.join("");
    const foldOutside =
      !connectorDisplayed && canFold ? `${isFolded ? "⊞" : "⊟"} ` : "";
    const isCurrentLeaf = id === leafId;
    const isOnActivePath = activeIds.has(id);
    const pathMarker = isCurrentLeaf ? "● " : isOnActivePath ? "• " : "  ";
    const { label, labelTimestamp } = resolveLabel(node, input.labelOverrides);
    const labelPart = label ? `[${label}] ` : "";
    const timestampPart =
      showTimestamps && label && labelTimestamp
        ? `${formatLabelTimestamp(labelTimestamp)} `
        : "";
    const text = treeEntrySummary(entry, toolCallMap);
    const anchorText = prefix + foldOutside + pathMarker;
    rows.push({
      node,
      entry,
      entryId: id,
      depth: item.depth,
      indent: item.indent,
      prefix,
      ...(label ? { label } : {}),
      ...(label && labelTimestamp ? { labelTimestamp } : {}),
      text,
      line: anchorText + labelPart + timestampPart + text,
      anchorCol: visibleWidth(anchorText),
      isSelected: false,
      isOnActivePath,
      isCurrentLeaf,
      isFolded,
      canFold,
      hasVisibleChildren: children.length > 0,
      visibleParentId: parentId,
    });

    let childIndent: number;
    if (children.length > 1) childIndent = item.indent + 1;
    else if (item.justBranched && item.indent > 0)
      childIndent = item.indent + 1;
    else childIndent = item.indent;

    const connectorPosForChildren = Math.max(0, displayIndent - 1);
    const childGutters: GutterInfo[] = connectorDisplayed
      ? [
          ...item.gutters,
          { position: connectorPosForChildren, show: !item.isLast },
        ]
      : item.gutters;

    for (let i = children.length - 1; i >= 0; i--) {
      const childNode = nodeById.get(children[i]) as SessionTreeNode;
      stack.push({
        node: childNode,
        indent: childIndent,
        depth: item.depth + 1,
        justBranched: children.length > 1,
        showConnector: children.length > 1,
        isLast: i === children.length - 1,
        gutters: childGutters,
        isVirtualRootChild: false,
      });
    }
  }

  let selectedIndex = 0;
  let selectedId: string | null = null;
  if (rows.length > 0) {
    const indexById = new Map(rows.map((row, i) => [row.entryId, i]));
    let candidate: string | null = input.selectedId ?? leafId;
    const seen = new Set<string>();
    while (candidate !== null && !seen.has(candidate)) {
      seen.add(candidate);
      const index = indexById.get(candidate);
      if (index !== undefined) {
        selectedIndex = index;
        break;
      }
      candidate = parentById.get(candidate) ?? null;
    }
    selectedId = rows[selectedIndex].entryId;
    rows[selectedIndex].isSelected = true;
  }

  return { rows, selectedIndex, selectedId, filterMode, multipleRoots };
}

export function buildTreeViewRows(input: TreeViewInput): TreeViewRow[] {
  return buildTreeView(input).rows;
}

export function windowTreeViewRows(
  rows: readonly TreeViewRow[],
  maxVisible: number,
  selectedIndex?: number,
): TreeViewWindow {
  const limit = Math.max(1, Math.floor(maxVisible) || 1);
  if (rows.length <= limit) return { rows: [...rows], startIndex: 0 };
  const selected = selectedIndex ?? rows.findIndex((row) => row.isSelected);
  const clampedSelected = Math.min(Math.max(0, selected), rows.length - 1);
  const startIndex = Math.max(
    0,
    Math.min(clampedSelected - Math.floor(limit / 2), rows.length - limit),
  );
  return { rows: rows.slice(startIndex, startIndex + limit), startIndex };
}

const TREE_GUTTER_WIDTH = 2;
const MIN_VISIBLE_ANCHOR_CONTENT_WIDTH = 4;
const MAX_VISIBLE_ANCHOR_CONTENT_WIDTH = 20;
const MIN_ANCHOR_CONTEXT_WIDTH = 2;
const MAX_ANCHOR_CONTEXT_WIDTH = 12;

export function clipTreeViewLines(
  rows: readonly TreeViewRow[],
  width: number,
): string[] {
  const viewportWidth = Math.max(0, width - TREE_GUTTER_WIDTH);
  const maxBodyWidth = rows.reduce(
    (max, row) => Math.max(max, visibleWidth(row.line)),
    0,
  );
  const maxHorizontalScroll = Math.max(0, maxBodyWidth - viewportWidth);
  const selectedRow = rows.find((row) => row.isSelected);

  let horizontalScroll = 0;
  if (selectedRow && maxHorizontalScroll > 0) {
    const minVisibleAnchorContentWidth = Math.min(
      MAX_VISIBLE_ANCHOR_CONTENT_WIDTH,
      Math.max(MIN_VISIBLE_ANCHOR_CONTENT_WIDTH, Math.floor(viewportWidth / 3)),
    );
    if (selectedRow.anchorCol > viewportWidth - minVisibleAnchorContentWidth) {
      const anchorContextWidth = Math.min(
        MAX_ANCHOR_CONTEXT_WIDTH,
        Math.max(MIN_ANCHOR_CONTEXT_WIDTH, Math.floor(viewportWidth / 4)),
      );
      horizontalScroll = Math.min(
        maxHorizontalScroll,
        selectedRow.anchorCol - anchorContextWidth,
      );
    }
  }

  return rows.map((row) => {
    const gutter = row.isSelected ? "› " : "  ";
    const body =
      horizontalScroll > 0
        ? sliceByColumn(row.line, horizontalScroll, viewportWidth, true)
        : row.line;
    return truncateToWidth(gutter + body, width, "");
  });
}
