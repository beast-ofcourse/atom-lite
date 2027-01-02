import { randomUUID } from "node:crypto";
import type { Message } from "../types.js";
import {
  BRANCH_SUMMARY_ENTRY_TYPE,
  LABEL_ENTRY_TYPE,
  SESSION_HEADER_VERSION,
  contentPartsText,
  eventToMessage,
  messageToEvent,
  nowIso,
  type SessionEvent,
} from "./events.js";

export interface SessionTreeNode {
  entry: SessionEvent;
  label?: string;
  labelTimestamp?: string;
  children: SessionTreeNode[];
  isLeaf: boolean;
  isOnActivePath: boolean;
  depth: number;
}

export interface TreeNavigationTarget {
  entryId: string;
  entry: SessionEvent;
  newLeafId: string | null;
  editorText?: string;
  isNoOp: boolean;
}

export interface ResolvedLabel {
  label: string;
  timestamp: string;
  entryId: string;
}

export interface AppendBranchSummaryInput {
  summary: string;
  targetId?: string | null;
  fromLeafId?: string | null;
  custom?: boolean;
  customInstructions?: string;
  usage?: unknown;
}

export const BRANCH_SUMMARY_CONTEXT_PREFIX =
  "The user explored a different conversation branch before returning here.\n" +
  "Summary of that exploration:\n\n";

export const GOAL_FEEDBACK_ENTRY_TYPE = "goal_feedback";

export function isLabelEntry(entry: SessionEvent): boolean {
  return entry.type === LABEL_ENTRY_TYPE;
}

export function isGoalFeedbackEntry(entry: SessionEvent): boolean {
  return entry.type === GOAL_FEEDBACK_ENTRY_TYPE;
}

export function isBranchSummaryEntry(entry: SessionEvent): boolean {
  return entry.type === BRANCH_SUMMARY_ENTRY_TYPE;
}

export function isCustomMessageEntry(entry: SessionEvent): boolean {
  return (
    entry.type === "custom_message" ||
    (entry.type === "extension_entry" && entry.entryType === "custom_message")
  );
}

/**
 * Give every entry a stable id and parent link in memory. Entries that
 * already carry ids/parents keep them; legacy entries derive deterministic
 * ids from their sequence number and a linear parent chain in file order.
 * Returns shallow copies; the input objects are never mutated.
 */
export function normalizeEntries(
  entries: readonly SessionEvent[],
): SessionEvent[] {
  const used = new Set<string>();
  const out: SessionEvent[] = [];
  let previousId: string | null = null;
  entries.forEach((entry, index) => {
    const copy: SessionEvent = { ...entry };
    let id = typeof copy.id === "string" && copy.id ? copy.id : undefined;
    if (id === undefined) {
      const seqPart =
        typeof copy.seq === "number" && Number.isFinite(copy.seq)
          ? copy.seq
          : index + 1;
      id = `legacy-${seqPart}`;
      if (used.has(id)) id = `legacy-${seqPart}-${index}`;
    }
    if (used.has(id)) id = `${id}-${index}`;
    used.add(id);
    copy.id = id;
    if (!Object.prototype.hasOwnProperty.call(copy, "parentId")) {
      copy.parentId = previousId;
    } else if (copy.parentId !== null && typeof copy.parentId !== "string") {
      copy.parentId = previousId;
    }
    previousId = id;
    out.push(copy);
  });
  return out;
}

export function buildEntryIndex(
  entries: readonly SessionEvent[],
): Map<string, SessionEvent> {
  const index = new Map<string, SessionEvent>();
  for (const entry of entries) {
    if (typeof entry.id === "string" && entry.id && !index.has(entry.id)) {
      index.set(entry.id, entry);
    }
  }
  return index;
}

function walkActivePath(
  index: Map<string, SessionEvent>,
  leafId: string | null,
): SessionEvent[] {
  if (!leafId) return [];
  const path: SessionEvent[] = [];
  const seen = new Set<string>();
  let current: SessionEvent | undefined = index.get(leafId);
  while (current && typeof current.id === "string" && !seen.has(current.id)) {
    seen.add(current.id);
    path.push(current);
    const parentId = current.parentId;
    current = typeof parentId === "string" ? index.get(parentId) : undefined;
  }
  return path.reverse();
}

/** Root-to-leaf chain for `leafId`; empty when the leaf is null or unknown. */
export function getActivePath(
  entries: readonly SessionEvent[],
  leafId: string | null,
): SessionEvent[] {
  return walkActivePath(buildEntryIndex(entries), leafId);
}

export function getEntriesChildren(
  entries: readonly SessionEvent[],
  parentId: string | null,
): SessionEvent[] {
  if (parentId === null) {
    const index = buildEntryIndex(entries);
    return entries.filter(
      (e) =>
        e.parentId === null ||
        e.parentId === undefined ||
        !index.has(e.parentId as string),
    );
  }
  return entries.filter((e) => e.parentId === parentId);
}

export function getEntryRoots(
  entries: readonly SessionEvent[],
): SessionEvent[] {
  return getEntriesChildren(entries, null);
}

function resolveLabelsInternal(
  entries: readonly SessionEvent[],
): Map<string, ResolvedLabel> {
  const labels = new Map<string, ResolvedLabel>();
  for (const entry of entries) {
    if (!isLabelEntry(entry)) continue;
    const targetId = entry.targetId;
    if (typeof targetId !== "string" || !targetId) continue;
    const label = typeof entry.label === "string" ? entry.label.trim() : "";
    if (!label) {
      labels.delete(targetId);
    } else {
      labels.set(targetId, {
        label,
        timestamp:
          typeof entry.timestamp === "string" ? entry.timestamp : nowIso(),
        entryId: typeof entry.id === "string" ? entry.id : "",
      });
    }
  }
  return labels;
}

export function buildTree(
  entries: readonly SessionEvent[],
  leafId: string | null,
): SessionTreeNode[] {
  const index = buildEntryIndex(entries);
  const labels = resolveLabelsInternal(entries);
  const activeIds = new Set(
    getActivePath(entries, leafId).map((e) => e.id as string),
  );
  const childrenByParent = new Map<string | null, SessionEvent[]>();
  const roots: SessionEvent[] = [];
  for (const entry of entries) {
    const parentId =
      typeof entry.parentId === "string" && index.has(entry.parentId)
        ? entry.parentId
        : null;
    if (parentId === null) {
      roots.push(entry);
    } else {
      const list = childrenByParent.get(parentId) ?? [];
      list.push(entry);
      childrenByParent.set(parentId, list);
    }
  }
  const visited = new Set<string>();
  const build = (entry: SessionEvent, depth: number): SessionTreeNode => {
    const id = entry.id as string;
    visited.add(id);
    const resolved = labels.get(id);
    const childEntries = (childrenByParent.get(id) ?? []).filter(
      (child) => !visited.has(child.id as string),
    );
    return {
      entry,
      ...(resolved
        ? { label: resolved.label, labelTimestamp: resolved.timestamp }
        : {}),
      children: childEntries.map((child) => build(child, depth + 1)),
      isLeaf: id === leafId,
      isOnActivePath: activeIds.has(id),
      depth,
    };
  };
  const tree = roots
    .filter((entry) => !visited.has(entry.id as string))
    .map((entry) => build(entry, 0));
  // Entries trapped in a parent cycle never became roots; surface them as
  // roots instead of dropping history.
  for (const entry of entries) {
    if (!visited.has(entry.id as string)) tree.push(build(entry, 0));
  }
  return tree;
}

export function entryText(entry: SessionEvent): string {
  if (isBranchSummaryEntry(entry)) {
    return typeof entry.summary === "string" ? entry.summary : "";
  }
  if (entry.type === LABEL_ENTRY_TYPE) {
    return typeof entry.label === "string" ? entry.label : "";
  }
  if (entry.type === "context_compacted") {
    return typeof entry.summary === "string" ? entry.summary : "";
  }
  if (entry.type === "session_renamed") {
    return typeof entry.title === "string" ? entry.title : "";
  }
  const message = entry.message as { content?: unknown } | undefined;
  const fromMessage = contentPartsText(message?.content);
  if (fromMessage) return fromMessage;
  if (typeof entry.content === "string") return entry.content;
  if (Array.isArray(entry.content)) return contentPartsText(entry.content);
  return "";
}

export function resolveTreeNavigationTarget(
  entries: readonly SessionEvent[],
  entryId: string,
  leafId: string | null,
): TreeNavigationTarget | undefined {
  const index = buildEntryIndex(entries);
  const entry = index.get(entryId);
  if (!entry) return undefined;
  const isUserOrCustom =
    entry.type === "user_message" || isCustomMessageEntry(entry);
  const parentId =
    typeof entry.parentId === "string" && index.has(entry.parentId)
      ? entry.parentId
      : null;
  const newLeafId = isUserOrCustom ? parentId : (entry.id as string);
  return {
    entryId,
    entry,
    newLeafId,
    ...(isUserOrCustom ? { editorText: entryText(entry) } : {}),
    isNoOp: newLeafId === leafId,
  };
}

/**
 * Entries abandoned when moving from `oldLeafId` to `newLeafId`: the old
 * path from just after their common ancestor up to the old leaf, in
 * chronological order.
 */
export function collectBranchSummaryEntries(
  entries: readonly SessionEvent[],
  oldLeafId: string | null,
  newLeafId: string | null,
): { entries: SessionEvent[]; commonAncestorId: string | null } {
  if (!oldLeafId) return { entries: [], commonAncestorId: null };
  const oldPath = getActivePath(entries, oldLeafId);
  if (oldPath.length === 0) return { entries: [], commonAncestorId: null };
  const oldIds = new Set(oldPath.map((e) => e.id as string));
  const newPath = newLeafId ? getActivePath(entries, newLeafId) : [];
  let commonAncestorId: string | null = null;
  for (let i = newPath.length - 1; i >= 0; i--) {
    const id = newPath[i].id as string;
    if (oldIds.has(id)) {
      commonAncestorId = id;
      break;
    }
  }
  const abandoned: SessionEvent[] = [];
  for (let i = oldPath.length - 1; i >= 0; i--) {
    const entry = oldPath[i];
    if (commonAncestorId !== null && entry.id === commonAncestorId) break;
    abandoned.push(entry);
  }
  return { entries: abandoned.reverse(), commonAncestorId };
}

/** Model-context messages for a path: conversation messages plus markers. */
export function contextMessagesFromEntries(
  entries: readonly SessionEvent[],
): Message[] {
  const messages: Message[] = [];
  for (const entry of entries) {
    if (isBranchSummaryEntry(entry)) {
      const summary = typeof entry.summary === "string" ? entry.summary : "";
      if (summary) {
        messages.push({
          role: "user",
          content: [
            { type: "text", text: BRANCH_SUMMARY_CONTEXT_PREFIX + summary },
          ],
        });
      }
      continue;
    }
    if (isCustomMessageEntry(entry)) {
      if (typeof entry.content === "string") {
        messages.push({
          role: "user",
          content: [{ type: "text", text: entry.content }],
        });
      } else if (Array.isArray(entry.content)) {
        messages.push({
          role: "user",
          content: entry.content as { type: "text"; text: string }[],
        });
      }
      continue;
    }
    if (isGoalFeedbackEntry(entry)) {
      if (typeof entry.content === "string" && entry.content.trim()) {
        messages.push({
          role: "user",
          content: [{ type: "text", text: entry.content }],
        });
      }
      continue;
    }
    const message = eventToMessage(entry);
    if (message) messages.push(message);
  }
  return messages;
}

export function activeMessageCount(
  entries: readonly SessionEvent[],
  leafId: string | null,
): number {
  return getActivePath(entries, leafId).reduce(
    (n, e) => n + (eventToMessage(e) ? 1 : 0),
    0,
  );
}

const BOOKKEEPING_ENTRY_TYPES = new Set([
  "session_started",
  "session",
  "session_info",
  "session_resumed",
  "session_renamed",
  "session_ended",
  "session_shutdown",
  "session_directory_changed",
  "provider_selected",
  "model_switched",
  "variant_selected",
  "model_change",
  "thinking_level_change",
  "context_edit",
  "custom",
  "config_change",
  "skill_loaded",
  "tool_loaded",
  "goal_updated",
  // Legacy task-ledger snapshots remain hidden in older session logs.
  "todos_updated",
  "instruction_baseline",
  "goal_review",
  "turn_timing",
  "model_error",
  "user_message_retry",
  "approval_requested",
  "approval_granted",
  "approval_denied",
  "turn_started",
  "turn_completed",
  "terminal_opened",
]);

/** State-only entries with no conversation content of their own. */
export function isBookkeepingEntry(entry: SessionEvent): boolean {
  return isLabelEntry(entry) || BOOKKEEPING_ENTRY_TYPES.has(entry.type);
}

/**
 * A leaf is cloneable only when its active path contains something besides
 * bookkeeping. Fresh sessions (startup already recorded selection and
 * goal state) and sessions truncated to zero messages therefore report
 * "Nothing to clone yet".
 */
export function hasCloneablePath(
  entries: readonly SessionEvent[],
  leafId: string | null,
): boolean {
  return getActivePath(entries, leafId).some(
    (entry) => !isBookkeepingEntry(entry),
  );
}

const COMPACTION_ID_LIST_FIELDS = ["keptEntryIds", "coveredEntryIds"];
const COMPACTION_ID_FIELDS = [
  "firstKeptEntryId",
  "lastKeptEntryId",
  "coveredThroughEntryId",
  "firstEntryId",
];

function remapCopiedCompaction(
  copy: SessionEvent,
  chain: readonly SessionEvent[],
  position: number,
  copiedIds: ReadonlySet<string>,
): void {
  const isMessage = (e: SessionEvent) => eventToMessage(e) !== null;
  if (typeof copy.coveredCount === "number") {
    copy.coveredCount = chain.slice(0, position).filter(isMessage).length;
  }
  if (typeof copy.keptCount === "number") {
    copy.keptCount = chain.slice(position + 1).filter(isMessage).length;
  }
  for (const field of COMPACTION_ID_LIST_FIELDS) {
    const value = copy[field];
    if (Array.isArray(value)) {
      copy[field] = value.filter(
        (v): v is string => typeof v === "string" && copiedIds.has(v),
      );
    }
  }
  for (const field of COMPACTION_ID_FIELDS) {
    const value = copy[field];
    if (typeof value === "string" && !copiedIds.has(value)) {
      delete copy[field];
    }
  }
}

/**
 * Copy the root-to-`targetId` path into a fresh linear log for a new
 * session: entry ids preserved, session ids rewritten, seqs reassigned in
 * path order, label entries materialized onto their retained targets, and
 * compaction references remapped onto the copied path.
 */
export function copyEntriesForNewSession(
  entries: readonly SessionEvent[],
  targetId: string | null,
  newSessionId: string,
  parentSessionId?: string,
  meta?: { workspace?: string; provider?: string; ensureHeader?: boolean },
): SessionEvent[] {
  const normalized = normalizeEntries(entries);
  if (!targetId) return [];
  let chain = getActivePath(normalized, targetId).filter(
    (e) => !isLabelEntry(e),
  );
  if (chain.length === 0) return [];
  if (meta?.ensureHeader && chain[0].type !== "session_started") {
    const createdAt = nowIso();
    chain = [
      {
        type: "session_started",
        timestamp: createdAt,
        sessionId: newSessionId,
        seq: 1,
        id: randomUUID(),
        parentId: null,
        createdAt,
        version: SESSION_HEADER_VERSION,
        workspace: meta?.workspace ?? "",
        provider: meta?.provider ?? "fake",
        ...(parentSessionId ? { parentSession: parentSessionId } : {}),
      },
      ...chain,
    ];
  }
  const copiedIds = new Set(chain.map((e) => e.id as string));
  let stampedHeader = false;
  const copies: SessionEvent[] = chain.map((entry, i) => {
    const copy: SessionEvent = {
      ...entry,
      sessionId: newSessionId,
      seq: i + 1,
      parentId: i === 0 ? null : (chain[i - 1].id as string),
    };
    if (entry.type === "context_compacted") {
      remapCopiedCompaction(copy, chain, i, copiedIds);
    }
    if (!stampedHeader && entry.type === "session_started") {
      stampedHeader = true;
      copy.version = SESSION_HEADER_VERSION;
      // A fork or clone is a new user-owned session, not a delegated child.
      delete copy.role;
      if (typeof copy.createdAt !== "string") {
        copy.createdAt =
          typeof entry.timestamp === "string" ? entry.timestamp : nowIso();
      }
      if (parentSessionId) copy.parentSession = parentSessionId;
      if (typeof copy.workspace !== "string" && meta?.workspace !== undefined)
        copy.workspace = meta.workspace;
      if (typeof copy.provider !== "string" && meta?.provider !== undefined)
        copy.provider = meta.provider;
    }
    return copy;
  });
  const labels = resolveLabelsInternal(normalized);
  for (const entry of chain) {
    const resolved = labels.get(entry.id as string);
    if (!resolved) continue;
    const previous = copies.at(-1);
    copies.push({
      type: LABEL_ENTRY_TYPE,
      timestamp: resolved.timestamp,
      sessionId: newSessionId,
      seq: copies.length + 1,
      id: randomUUID(),
      parentId: previous ? (previous.id as string) : null,
      targetId: entry.id as string,
      label: resolved.label,
    });
  }
  return copies;
}

export interface TruncateResult {
  entries: SessionEvent[];
  leafId: string | null;
  changed: boolean;
}

/**
 * Branch-scoped undo truncation: keep the active path up to the entry that
 * produced the `count`-th message, remove every later active entry plus
 * all entries that descend only from the removed tail, and preserve every
 * other branch untouched (file order retained).
 */
export function truncateActiveBranch(
  entries: readonly SessionEvent[],
  leafId: string | null,
  count: number,
): TruncateResult {
  const target = Math.max(0, Math.floor(count));
  const path = getActivePath(entries, leafId);
  const totalMessages = path.reduce(
    (n, e) => n + (eventToMessage(e) ? 1 : 0),
    0,
  );
  if (target >= totalMessages) {
    return { entries: [...entries], leafId, changed: false };
  }
  let cutoff = -1;
  let seen = 0;
  for (let i = 0; i < path.length; i++) {
    if (!eventToMessage(path[i])) continue;
    if (seen === target) {
      cutoff = i - 1;
      break;
    }
    seen++;
    if (seen === target) {
      cutoff = i;
      break;
    }
  }
  const removed = new Set<string>();
  const stack: string[] = [];
  for (let i = cutoff + 1; i < path.length; i++) {
    const id = path[i].id as string;
    removed.add(id);
    stack.push(id);
  }
  const childrenByParent = new Map<string, string[]>();
  for (const entry of entries) {
    if (typeof entry.parentId === "string" && typeof entry.id === "string") {
      const list = childrenByParent.get(entry.parentId) ?? [];
      list.push(entry.id);
      childrenByParent.set(entry.parentId, list);
    }
  }
  while (stack.length > 0) {
    const parent = stack.pop() as string;
    for (const childId of childrenByParent.get(parent) ?? []) {
      if (!removed.has(childId)) {
        removed.add(childId);
        stack.push(childId);
      }
    }
  }
  return {
    entries: entries.filter((e) => !removed.has(e.id as string)),
    leafId: cutoff >= 0 ? (path[cutoff].id as string) : null,
    changed: true,
  };
}

/** Mutable tree state shared by the in-memory and durable session classes. */
export class SessionTreeState {
  entries: SessionEvent[];
  leafId: string | null;
  seq = 0;
  private readonly byId = new Map<string, SessionEvent>();

  constructor(
    readonly sessionId: string,
    entries: readonly SessionEvent[] = [],
    leafId?: string | null,
  ) {
    this.entries = normalizeEntries(entries);
    this.rebuildIndex();
    this.seq = this.entries.reduce(
      (max, e) =>
        typeof e.seq === "number" && Number.isFinite(e.seq) && e.seq > max
          ? e.seq
          : max,
      0,
    );
    if (leafId === undefined) {
      this.leafId = this.entries.at(-1)?.id ?? null;
    } else if (leafId === null) {
      this.leafId = null;
    } else {
      if (!this.byId.has(leafId)) {
        throw new Error(`unknown session entry id: ${JSON.stringify(leafId)}`);
      }
      this.leafId = leafId;
    }
  }

  private rebuildIndex(): void {
    this.byId.clear();
    for (const entry of this.entries) {
      if (typeof entry.id === "string" && !this.byId.has(entry.id)) {
        this.byId.set(entry.id, entry);
      }
    }
  }

  reset(entries: readonly SessionEvent[], leafId: string | null): void {
    this.entries = normalizeEntries(entries);
    this.rebuildIndex();
    this.seq = this.entries.reduce(
      (max, e) =>
        typeof e.seq === "number" && Number.isFinite(e.seq) && e.seq > max
          ? e.seq
          : max,
      0,
    );
    if (leafId !== null && !this.byId.has(leafId)) {
      throw new Error(`unknown session entry id: ${JSON.stringify(leafId)}`);
    }
    this.leafId = leafId;
  }

  getEntry(id: string): SessionEvent | undefined {
    return this.byId.get(id);
  }

  getActivePath(): SessionEvent[] {
    return walkActivePath(this.byId, this.leafId);
  }

  getTree(): SessionTreeNode[] {
    return buildTree(this.entries, this.leafId);
  }

  getChildren(parentId: string | null): SessionEvent[] {
    return getEntriesChildren(this.entries, parentId);
  }

  getRoots(): SessionEvent[] {
    return getEntryRoots(this.entries);
  }

  getLabels(): Map<string, string> {
    const out = new Map<string, string>();
    for (const [targetId, resolved] of resolveLabelsInternal(this.entries)) {
      out.set(targetId, resolved.label);
    }
    return out;
  }

  getLabel(entryId: string): string | undefined {
    return resolveLabelsInternal(this.entries).get(entryId)?.label;
  }

  setLeaf(id: string | null): void {
    if (id !== null && !this.byId.has(id)) {
      throw new Error(`unknown session entry id: ${JSON.stringify(id)}`);
    }
    this.leafId = id;
  }

  append(partial: Partial<SessionEvent>): SessionEvent {
    const id =
      typeof partial.id === "string" && partial.id ? partial.id : randomUUID();
    const parentId = Object.prototype.hasOwnProperty.call(partial, "parentId")
      ? typeof partial.parentId === "string"
        ? partial.parentId
        : null
      : this.leafId;
    let seq: number;
    if (typeof partial.seq === "number" && Number.isFinite(partial.seq)) {
      seq = partial.seq;
      if (seq > this.seq) this.seq = seq;
    } else {
      seq = ++this.seq;
    }
    const entry: SessionEvent = {
      timestamp: nowIso(),
      sessionId: this.sessionId,
      seq: 0,
      type: "event",
      ...partial,
    };
    entry.type =
      typeof partial.type === "string" && partial.type ? partial.type : "event";
    entry.timestamp =
      typeof partial.timestamp === "string" && partial.timestamp
        ? partial.timestamp
        : entry.timestamp;
    entry.sessionId =
      typeof partial.sessionId === "string" && partial.sessionId
        ? partial.sessionId
        : this.sessionId;
    entry.seq = seq;
    entry.id = id;
    entry.parentId = parentId;
    this.push(entry);
    return entry;
  }

  appendMessage(message: Message): SessionEvent {
    const id = randomUUID();
    const entry = messageToEvent(message, this.sessionId, ++this.seq, {
      id,
      parentId: this.leafId,
    });
    this.push(entry);
    return entry;
  }

  appendLabel(targetId: string, label: string): SessionEvent {
    if (!this.byId.has(targetId)) {
      throw new Error(`unknown session entry id: ${JSON.stringify(targetId)}`);
    }
    return this.append({
      type: LABEL_ENTRY_TYPE,
      targetId,
      label: label.trim(),
    });
  }

  appendBranchSummary(input: AppendBranchSummaryInput): SessionEvent {
    const summary = input.summary.trim();
    if (!summary) throw new Error("branch summary must not be empty");
    const targetId =
      input.targetId === undefined ? this.leafId : input.targetId;
    if (targetId !== null && !this.byId.has(targetId)) {
      throw new Error(`unknown session entry id: ${JSON.stringify(targetId)}`);
    }
    const fromLeafId =
      input.fromLeafId === undefined ? this.leafId : input.fromLeafId;
    return this.append({
      type: BRANCH_SUMMARY_ENTRY_TYPE,
      summary,
      fromLeafId,
      targetId,
      parentId: targetId,
      custom: input.custom === true,
      ...(input.customInstructions
        ? { customInstructions: input.customInstructions }
        : {}),
      ...(input.usage !== undefined ? { usage: input.usage } : {}),
    });
  }

  resolveNavigationTarget(entryId: string): TreeNavigationTarget | undefined {
    return resolveTreeNavigationTarget(this.entries, entryId, this.leafId);
  }

  collectBranchSummaryEntries(
    oldLeafId: string | null,
    newLeafId: string | null,
  ): { entries: SessionEvent[]; commonAncestorId: string | null } {
    return collectBranchSummaryEntries(this.entries, oldLeafId, newLeafId);
  }

  truncateToMessageCount(count: number): boolean {
    const result = truncateActiveBranch(this.entries, this.leafId, count);
    if (!result.changed) return false;
    this.entries = result.entries;
    this.rebuildIndex();
    this.seq = this.entries.reduce(
      (max, e) =>
        typeof e.seq === "number" && Number.isFinite(e.seq) && e.seq > max
          ? e.seq
          : max,
      0,
    );
    this.leafId = result.leafId;
    return true;
  }

  private push(entry: SessionEvent): void {
    this.entries.push(entry);
    if (typeof entry.id === "string" && !this.byId.has(entry.id)) {
      this.byId.set(entry.id, entry);
    }
    this.leafId = (entry.id as string) ?? this.leafId;
  }
}
