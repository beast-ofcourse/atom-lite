import type { AgentEvent } from "../agent/types.js";
import type { BackgroundTaskStatus } from "./background-tasks.js";
import {
  contentPartsText,
  eventToMessage,
  type SessionEvent,
} from "../sessions/events.js";
import type { Message } from "../types.js";
import type { Session } from "../sessions/store.js";

export type SubagentToolStatus = "running" | "done" | "error";

export type SubagentTranscriptEntry =
  | { id: string; kind: "user"; text: string }
  | { id: string; kind: "assistant"; text: string }
  | { id: string; kind: "thinking"; text: string }
  | {
      id: string;
      kind: "tool";
      toolCallId: string;
      name: string;
      args: Record<string, unknown>;
      status: SubagentToolStatus;
      output: string;
      diff?: string[];
      content?: string;
      isError?: boolean;
    }
  | { id: string; kind: "final"; text: string }
  | { id: string; kind: "error"; text: string }
  | { id: string; kind: "truncated"; dropped: number };

export type SubagentToolEntry = Extract<
  SubagentTranscriptEntry,
  { kind: "tool" }
>;

export type NewSubagentTranscriptEntry = SubagentTranscriptEntry extends infer T
  ? T extends SubagentTranscriptEntry
    ? Omit<T, "id">
    : never
  : never;

export interface SubagentTranscript {
  taskId: string;
  childSessionId?: string;
  status?: BackgroundTaskStatus;
  updatedAt: number;
  entries: SubagentTranscriptEntry[];
  truncated: boolean;
}

export interface SubagentTranscriptLimits {
  maxEntries: number;
  maxChars: number;
  maxEntryChars: number;
  maxToolOutputChars: number;
}

export const DEFAULT_TRANSCRIPT_LIMITS: SubagentTranscriptLimits = {
  maxEntries: 200,
  maxChars: 64_000,
  maxEntryChars: 16_000,
  maxToolOutputChars: 8_000,
};

export interface SubagentTranscriptServiceOptions {
  limits?: Partial<SubagentTranscriptLimits>;
  statusOf?: (taskId: string) => BackgroundTaskStatus | undefined;
  sessionStore?: { resumeSession(id: string): Session | undefined };
}

export type SubagentEventListener = (
  taskId: string,
  childSessionId: string | undefined,
  event: AgentEvent,
) => void;

interface TranscriptRecord {
  taskId: string;
  childSessionId?: string;
  status?: BackgroundTaskStatus;
  updatedAt: number;
  entries: SubagentTranscriptEntry[];
  nextId: number;
  truncated: boolean;
  tools: Map<string, SubagentToolEntry>;
}

function boundHead(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 1))}…`;
}

function boundTail(text: string, max: number): string {
  if (text.length <= max) return text;
  return text.slice(text.length - max);
}

function boundDiff(lines: string[], maxChars: number): string[] {
  const kept: string[] = [];
  let total = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    const size = lines[i].length + 1;
    if (kept.length > 0 && total + size > maxChars) break;
    kept.unshift(lines[i]);
    total += size;
  }
  return kept;
}

function entryChars(entry: SubagentTranscriptEntry): number {
  switch (entry.kind) {
    case "user":
    case "assistant":
    case "thinking":
    case "final":
    case "error":
      return entry.text.length;
    case "tool":
      return (
        entry.name.length +
        entry.output.length +
        (entry.content?.length ?? 0) +
        (entry.diff?.join("\n").length ?? 0)
      );
    case "truncated":
      return 0;
  }
}

function cloneEntry(entry: SubagentTranscriptEntry): SubagentTranscriptEntry {
  if (entry.kind === "tool") {
    return {
      ...entry,
      args: { ...entry.args },
      ...(entry.diff ? { diff: [...entry.diff] } : {}),
    };
  }
  return { ...entry };
}

function textOf(message: Message | null): string {
  if (!message) return "";
  if (message.role === "user") return contentPartsText(message.content);
  if (message.role === "assistant") return contentPartsText(message.content);
  return "";
}

/**
 * Live, bounded transcript for each subagent task. Fed by the subagent
 * coordinator's child runtime events and backed up by the child session log
 * for tasks that are no longer live.
 */
export class SubagentTranscriptService {
  private readonly limits: SubagentTranscriptLimits;
  private readonly statusOf?: (
    taskId: string,
  ) => BackgroundTaskStatus | undefined;
  private readonly sessionStore?: {
    resumeSession(id: string): Session | undefined;
  };
  private readonly records = new Map<string, TranscriptRecord>();
  private readonly attachedSessions = new Map<string, Session>();
  private readonly subscribers = new Set<
    (transcript: SubagentTranscript) => void
  >();
  private readonly eventListeners = new Set<SubagentEventListener>();

  constructor(options: SubagentTranscriptServiceOptions = {}) {
    this.limits = { ...DEFAULT_TRANSCRIPT_LIMITS, ...(options.limits ?? {}) };
    this.statusOf = options.statusOf;
    this.sessionStore = options.sessionStore;
  }

  subscribe(listener: (transcript: SubagentTranscript) => void): () => void {
    this.subscribers.add(listener);
    return () => this.subscribers.delete(listener);
  }

  subscribeEvents(listener: SubagentEventListener): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  attachSession(taskId: string, session: Session): void {
    this.attachedSessions.set(taskId, session);
    const record = this.records.get(taskId);
    if (record && !record.childSessionId) {
      record.childSessionId = session.id;
    }
  }

  private ensureRecord(
    taskId: string,
    childSessionId?: string,
  ): TranscriptRecord {
    let record = this.records.get(taskId);
    if (!record) {
      record = {
        taskId,
        ...(childSessionId ? { childSessionId } : {}),
        updatedAt: Date.now(),
        entries: [],
        nextId: 0,
        truncated: false,
        tools: new Map(),
      };
      this.records.set(taskId, record);
    } else if (childSessionId && record.childSessionId !== childSessionId) {
      record.childSessionId = childSessionId;
    }
    return record;
  }

  private newId(record: TranscriptRecord): string {
    record.nextId += 1;
    return `e${record.nextId}`;
  }

  private push(
    record: TranscriptRecord,
    entry: NewSubagentTranscriptEntry,
  ): SubagentTranscriptEntry {
    const withId = {
      ...entry,
      id: this.newId(record),
    } as SubagentTranscriptEntry;
    record.entries.push(withId);
    if (withId.kind === "tool") {
      record.tools.set(withId.toolCallId, withId);
    }
    return withId;
  }

  ensurePrompt(
    taskId: string,
    prompt: string,
    childSessionId?: string,
  ): SubagentTranscript {
    const record = this.ensureRecord(taskId, childSessionId);
    const hasUser = record.entries.some((entry) => entry.kind === "user");
    if (!hasUser && prompt.trim()) {
      this.push(record, {
        kind: "user",
        text: boundHead(prompt, this.limits.maxEntryChars),
      });
    }
    record.updatedAt = Date.now();
    const snapshot = this.enforceAndSnapshot(record);
    this.notify(snapshot);
    return snapshot;
  }

  setStatus(
    taskId: string,
    status: BackgroundTaskStatus,
    childSessionId?: string,
  ): void {
    const record = this.ensureRecord(taskId, childSessionId);
    record.status = status;
    record.updatedAt = Date.now();
    this.notify(this.snapshotOf(record));
  }

  record(
    taskId: string,
    event: AgentEvent,
    childSessionId?: string,
  ): SubagentTranscript | undefined {
    const record = this.ensureRecord(taskId, childSessionId);
    for (const listener of this.eventListeners) {
      try {
        listener(taskId, childSessionId ?? record.childSessionId, event);
      } catch {
        // Event listeners must never break a child turn.
      }
    }
    const changed = this.applyEvent(record, event);
    if (!changed) return undefined;
    record.updatedAt = Date.now();
    const snapshot = this.enforceAndSnapshot(record);
    this.notify(snapshot);
    return snapshot;
  }

  private applyEvent(record: TranscriptRecord, event: AgentEvent): boolean {
    switch (event.type) {
      case "assistant_delta":
        this.appendText(record, "assistant", event.text);
        return true;
      case "assistant_text":
        this.setText(record, "assistant", event.text);
        return true;
      case "thinking_delta":
        this.appendText(record, "thinking", event.text);
        return true;
      case "tool_call":
        this.upsertToolCall(record, event.id, event.name, event.args);
        return true;
      case "tool_output":
        this.appendToolOutput(record, event.toolCallId, event.text);
        return true;
      case "tool_diff":
        this.appendToolDiff(record, event.toolCallId, event.lines);
        return true;
      case "tool_result":
        this.applyToolResult(record, event);
        return true;
      case "final":
        this.applyFinal(record, event.text);
        return true;
      case "error":
        this.push(record, {
          kind: "error",
          text: boundHead(event.message, this.limits.maxEntryChars),
        });
        return true;
      default:
        return false;
    }
  }

  private lastEntry(
    record: TranscriptRecord,
  ): SubagentTranscriptEntry | undefined {
    return record.entries[record.entries.length - 1];
  }

  private appendText(
    record: TranscriptRecord,
    kind: "assistant" | "thinking",
    text: string,
  ): void {
    if (!text) return;
    const last = this.lastEntry(record);
    if (last && last.kind === kind) {
      last.text = boundHead(
        last.text + text,
        kind === "assistant"
          ? this.limits.maxEntryChars
          : this.limits.maxEntryChars / 2,
      );
      return;
    }
    this.push(record, {
      kind,
      text: boundHead(
        text,
        kind === "assistant"
          ? this.limits.maxEntryChars
          : this.limits.maxEntryChars / 2,
      ),
    });
  }

  private setText(
    record: TranscriptRecord,
    kind: "assistant",
    text: string,
  ): void {
    const last = this.lastEntry(record);
    const bounded = boundHead(text, this.limits.maxEntryChars);
    if (last && last.kind === kind) {
      last.text = bounded;
      return;
    }
    this.push(record, { kind, text: bounded });
  }

  private upsertToolCall(
    record: TranscriptRecord,
    toolCallId: string,
    name: string,
    args: Record<string, unknown> | undefined,
  ): void {
    const existing = record.tools.get(toolCallId);
    if (existing) {
      existing.name = name;
      existing.args = { ...(args ?? {}) };
      return;
    }
    this.push(record, {
      kind: "tool",
      toolCallId,
      name,
      args: { ...(args ?? {}) },
      status: "running",
      output: "",
    });
  }

  private ensureTool(
    record: TranscriptRecord,
    toolCallId: string,
    name: string,
  ): SubagentToolEntry {
    const existing = record.tools.get(toolCallId);
    if (existing) return existing;
    const entry = {
      id: this.newId(record),
      kind: "tool" as const,
      toolCallId,
      name,
      args: {},
      status: "running" as const,
      output: "",
    };
    record.entries.push(entry);
    record.tools.set(toolCallId, entry);
    return entry;
  }

  private appendToolOutput(
    record: TranscriptRecord,
    toolCallId: string,
    text: string,
  ): void {
    if (!text) return;
    const tool = this.ensureTool(record, toolCallId, "tool");
    tool.output = boundTail(tool.output + text, this.limits.maxToolOutputChars);
  }

  private appendToolDiff(
    record: TranscriptRecord,
    toolCallId: string,
    lines: string[],
  ): void {
    if (!lines.length) return;
    const tool = this.ensureTool(record, toolCallId, "tool");
    tool.diff = boundDiff(
      [...(tool.diff ?? []), ...lines],
      this.limits.maxToolOutputChars,
    );
  }

  private applyToolResult(
    record: TranscriptRecord,
    event: Extract<AgentEvent, { type: "tool_result" }>,
  ): void {
    const tool = this.ensureTool(record, event.toolCallId, event.name);
    tool.name = event.name;
    tool.status = event.isError ? "error" : "done";
    tool.isError = event.isError ? true : undefined;
    tool.content = boundHead(
      event.content ?? "",
      this.limits.maxToolOutputChars,
    );
    if (event.diff) {
      tool.diff = boundDiff(event.diff, this.limits.maxToolOutputChars);
    }
  }

  private applyFinal(record: TranscriptRecord, text: string): void {
    if (!text) return;
    const bounded = boundHead(text, this.limits.maxEntryChars);
    const last = this.lastEntry(record);
    if (last && last.kind === "assistant" && last.text === bounded) return;
    this.push(record, { kind: "final", text: bounded });
  }

  private snapshotOf(
    record: TranscriptRecord,
    childSessionId?: string,
    status?: BackgroundTaskStatus,
  ): SubagentTranscript {
    return {
      taskId: record.taskId,
      ...((childSessionId ?? record.childSessionId)
        ? { childSessionId: childSessionId ?? record.childSessionId }
        : {}),
      ...((status ?? record.status) ? { status: status ?? record.status } : {}),
      updatedAt: record.updatedAt,
      entries: record.entries.map(cloneEntry),
      truncated: record.truncated,
    };
  }

  private enforceAndSnapshot(record: TranscriptRecord): SubagentTranscript {
    const { entries, truncated } = boundEntries(record.entries, this.limits);
    record.entries = entries;
    record.truncated = truncated;
    record.tools = new Map(
      entries
        .filter((entry): entry is SubagentToolEntry => entry.kind === "tool")
        .map((entry) => [entry.toolCallId, entry]),
    );
    return this.snapshotOf(record);
  }

  private notify(transcript: SubagentTranscript): void {
    for (const listener of this.subscribers) {
      try {
        listener(transcript);
      } catch {
        // Subscriber failures must never break subagent execution.
      }
    }
  }

  list(): SubagentTranscript[] {
    return [...this.records.values()].map((record) => this.snapshotOf(record));
  }

  get(taskId: string, childSessionId?: string): SubagentTranscript {
    const record = this.records.get(taskId);
    const resolvedChildId = childSessionId ?? record?.childSessionId;
    const status = this.statusOf?.(taskId) ?? record?.status;
    if (record && record.entries.length > 0) {
      return this.snapshotOf(record, resolvedChildId, status);
    }
    const entries = this.backfill(taskId, resolvedChildId);
    return {
      taskId,
      ...(resolvedChildId ? { childSessionId: resolvedChildId } : {}),
      ...(status ? { status } : {}),
      updatedAt: record?.updatedAt ?? Date.now(),
      entries,
      truncated: false,
    };
  }

  private backfill(
    taskId: string,
    childSessionId?: string,
  ): SubagentTranscriptEntry[] {
    const attached = this.attachedSessions.get(taskId);
    if (attached) {
      const entries = entriesFromSession(attached, this.limits);
      if (entries.length > 0) return entries;
    }
    if (!childSessionId || !this.sessionStore) return [];
    let session: Session | undefined;
    try {
      session = this.sessionStore.resumeSession(childSessionId);
      if (!session) return [];
      return entriesFromSession(session, this.limits);
    } catch {
      return [];
    } finally {
      session?.releaseLock?.();
    }
  }
}

export function boundEntries(
  entries: SubagentTranscriptEntry[],
  limits: SubagentTranscriptLimits = DEFAULT_TRANSCRIPT_LIMITS,
): {
  entries: SubagentTranscriptEntry[];
  truncated: boolean;
  dropped: number;
} {
  const content = entries.filter(
    (entry): entry is Exclude<SubagentTranscriptEntry, { kind: "truncated" }> =>
      entry.kind !== "truncated",
  );
  let dropped =
    entries.find(
      (
        entry,
      ): entry is Extract<SubagentTranscriptEntry, { kind: "truncated" }> =>
        entry.kind === "truncated",
    )?.dropped ?? 0;
  const dropOldest = (): void => {
    const removed = content.shift();
    if (!removed) return;
    dropped += 1;
  };
  while (content.length > limits.maxEntries) dropOldest();
  let total = content.reduce((sum, entry) => sum + entryChars(entry), 0);
  while (total > limits.maxChars && content.length > 1) {
    const removed = content[0];
    dropOldest();
    total -= entryChars(removed);
  }
  if (total > limits.maxChars && content.length === 1) {
    const only = content[0];
    if (only.kind === "tool") {
      only.output = "";
      only.content = "";
      only.diff = undefined;
    } else {
      only.text = only.text.slice(0, limits.maxChars);
    }
  }
  const truncated = dropped > 0;
  return {
    entries: truncated
      ? [{ id: "truncated", kind: "truncated", dropped }, ...content]
      : content,
    truncated,
    dropped,
  };
}

export function entriesFromSession(
  session: Session,
  limits: SubagentTranscriptLimits = DEFAULT_TRANSCRIPT_LIMITS,
): SubagentTranscriptEntry[] {
  const events: SessionEvent[] = session.events ?? [];
  const entries: SubagentTranscriptEntry[] = [];
  const tools = new Map<string, SubagentToolEntry>();
  let nextId = 0;
  const newId = (): string => `e${++nextId}`;
  const push = (entry: NewSubagentTranscriptEntry): void => {
    const withId = { ...entry, id: newId() } as SubagentTranscriptEntry;
    entries.push(withId);
    if (withId.kind === "tool") tools.set(withId.toolCallId, withId);
  };
  const applyMessage = (message: Message): void => {
    if (message.role === "user") {
      const text = textOf(message);
      if (text)
        push({ kind: "user", text: boundHead(text, limits.maxEntryChars) });
      return;
    }
    if (message.role === "assistant") {
      const text = textOf(message);
      if (text) {
        push({
          kind: "assistant",
          text: boundHead(text, limits.maxEntryChars),
        });
      }
      if (message.thinking) {
        push({
          kind: "thinking",
          text: boundHead(message.thinking, limits.maxEntryChars / 2),
        });
      }
      for (const call of message.toolCalls ?? []) {
        push({
          kind: "tool",
          toolCallId: call.id,
          name: call.name,
          args: { ...(call.arguments ?? {}) },
          status: "running",
          output: "",
        });
      }
      return;
    }
    if (message.role === "tool") {
      const existing = tools.get(message.toolCallId);
      if (existing) {
        existing.status = message.isError ? "error" : "done";
        existing.isError = message.isError ? true : undefined;
        existing.content = boundHead(
          message.content ?? "",
          limits.maxToolOutputChars,
        );
        if (message.diff) {
          existing.diff = boundDiff(message.diff, limits.maxToolOutputChars);
        }
      } else {
        push({
          kind: "tool",
          toolCallId: message.toolCallId,
          name: message.name,
          args: {},
          status: message.isError ? "error" : "done",
          output: "",
          isError: message.isError ? true : undefined,
          content: boundHead(message.content ?? "", limits.maxToolOutputChars),
          ...(message.diff
            ? { diff: boundDiff(message.diff, limits.maxToolOutputChars) }
            : {}),
        });
      }
    }
  };
  for (const event of events) {
    const message = eventToMessage(event);
    if (message) applyMessage(message);
  }
  if (entries.length === 0) {
    for (const message of session.messages ?? []) applyMessage(message);
  }
  return boundEntries(entries, limits).entries;
}
