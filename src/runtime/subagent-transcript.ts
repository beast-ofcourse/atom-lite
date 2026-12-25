import type { AgentEvent } from "../agent/types.js";
import type { BackgroundTaskStatus } from "./background-tasks.js";
import { FrameCoalescer } from "./frame-coalescer.js";
import {
  contentPartsText,
  eventToMessage,
  type SessionEvent,
} from "../sessions/events.js";
import type { Message } from "../types.js";
import type { Session } from "../sessions/store.js";
import {
  boundDiff,
  boundEntries,
  boundEvent,
  boundHead,
  createTranscriptState,
  DEFAULT_TRANSCRIPT_LIMITS,
  type SubagentToolEntry,
  type SubagentTranscript,
  type NewSubagentTranscriptEntry,
  type SubagentTranscriptEntry,
  type SubagentTranscriptLimits,
  type TranscriptStateHandle,
} from "../../web/transcript-reducer.js";

export type {
  SubagentToolStatus,
  SubagentToolEntry,
  SubagentTranscriptEntry,
  NewSubagentTranscriptEntry,
  SubagentTranscript,
  SubagentTranscriptLimits,
} from "../../web/transcript-reducer.js";
export { boundEntries, DEFAULT_TRANSCRIPT_LIMITS };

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

const STREAM_DELTA_EVENTS: ReadonlySet<AgentEvent["type"]> = new Set([
  "assistant_delta",
  "thinking_delta",
  "tool_output",
  "tool_diff",
]);

function textOf(message: Message | null): string {
  if (!message) return "";
  if (message.role === "user" || message.role === "assistant") {
    return contentPartsText(message.content);
  }
  return "";
}

export class SubagentTranscriptService {
  private readonly limits: SubagentTranscriptLimits;
  private readonly statusOf?: (
    taskId: string,
  ) => BackgroundTaskStatus | undefined;
  private readonly sessionStore?: {
    resumeSession(id: string): Session | undefined;
  };
  private readonly records = new Map<string, TranscriptStateHandle>();
  private readonly attachedSessions = new Map<string, Session>();
  private readonly subscribers = new Set<
    (transcript: SubagentTranscript) => void
  >();
  private readonly eventListeners = new Set<SubagentEventListener>();
  private readonly pendingNotifications = new Map<string, FrameCoalescer>();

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
    this.ensureRecord(taskId).setChildSessionId(session.id);
  }

  private ensureRecord(
    taskId: string,
    childSessionId?: string,
  ): TranscriptStateHandle {
    let record = this.records.get(taskId);
    if (!record) {
      record = createTranscriptState(taskId, this.limits);
      this.records.set(taskId, record);
    }
    if (childSessionId) record.setChildSessionId(childSessionId);
    return record;
  }

  ensurePrompt(
    taskId: string,
    prompt: string,
    childSessionId?: string,
  ): SubagentTranscript {
    const record = this.ensureRecord(taskId, childSessionId);
    const snapshot = record.ensurePrompt(prompt, childSessionId);
    this.pendingNotifications.get(taskId)?.clear();
    this.notify(this.snapshotWithStatus(record));
    return snapshot;
  }

  setStatus(
    taskId: string,
    status: BackgroundTaskStatus,
    childSessionId?: string,
  ): void {
    const record = this.ensureRecord(taskId, childSessionId);
    record.setStatus(status, childSessionId);
    this.pendingNotifications.get(taskId)?.clear();
    this.notify(this.snapshotWithStatus(record));
  }

  record(
    taskId: string,
    event: AgentEvent,
    childSessionId?: string,
  ): SubagentTranscript | undefined {
    const record = this.ensureRecord(taskId, childSessionId);
    const bounded = boundEvent(event, this.limits);
    const resolvedChildId = childSessionId ?? record.state.childSessionId;
    for (const listener of this.eventListeners) {
      try {
        listener(taskId, resolvedChildId, bounded);
      } catch {
        // Event listeners must never break a child turn.
      }
    }
    if (!record.recordEvent(event, childSessionId)) return undefined;
    if (STREAM_DELTA_EVENTS.has(event.type)) {
      let coalescer = this.pendingNotifications.get(taskId);
      if (coalescer?.hasPending) return undefined;
      if (!coalescer) {
        coalescer = new FrameCoalescer();
        this.pendingNotifications.set(taskId, coalescer);
      }
      const snapshot = this.snapshotWithStatus(record);
      this.notify(snapshot);
      coalescer.schedule(() => {
        this.notify(this.snapshotWithStatus(record));
      });
      return snapshot;
    }
    this.pendingNotifications.get(taskId)?.clear();
    const snapshot = this.snapshotWithStatus(record);
    this.notify(snapshot);
    return snapshot;
  }

  private snapshotWithStatus(
    record: TranscriptStateHandle,
  ): SubagentTranscript {
    return record.snapshot(this.statusOf?.(record.state.taskId));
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
    return [...this.records.values()].map((record) =>
      this.snapshotWithStatus(record),
    );
  }

  get(taskId: string, childSessionId?: string): SubagentTranscript {
    const record = this.records.get(taskId);
    const resolvedChildId = childSessionId ?? record?.state.childSessionId;
    const status = this.statusOf?.(taskId) ?? record?.state.status;
    if (record && record.state.entries.length > 0) {
      return this.snapshotWithStatus(record);
    }
    const bounded = boundEntries(
      this.backfill(taskId, resolvedChildId),
      this.limits,
    );
    return {
      taskId,
      ...(resolvedChildId ? { childSessionId: resolvedChildId } : {}),
      ...(status ? { status } : {}),
      updatedAt: record?.state.updatedAt ?? Date.now(),
      entries: bounded.entries,
      truncated: bounded.truncated,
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
    if (message.role === "user" || message.role === "assistant") {
      const text = textOf(message);
      if (text) {
        push({
          kind: message.role,
          text: boundHead(text, limits.maxEntryChars),
        });
      }
      if (message.role === "assistant" && message.thinking) {
        push({
          kind: "thinking",
          text: boundHead(message.thinking, limits.maxEntryChars / 2),
        });
      }
      if (message.role === "assistant") {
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
