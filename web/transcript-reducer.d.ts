import type { AgentEvent } from "../src/agent/types.js";
import type { BackgroundTaskStatus } from "../src/runtime/background-tasks.js";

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
  /** Entry ids mutated since the previous snapshot, when known. */
  changedIds?: string[];
}

export interface SubagentTranscriptLimits {
  maxEntries: number;
  maxChars: number;
  maxEntryChars: number;
  maxToolOutputChars: number;
}

export interface TranscriptState {
  taskId: string;
  childSessionId?: string;
  status?: BackgroundTaskStatus;
  updatedAt: number;
  entries: SubagentTranscriptEntry[];
  truncated: boolean;
  nextId: number;
  tools: Map<string, SubagentToolEntry>;
}

export interface TranscriptStateHandle {
  state: TranscriptState;
  ensurePrompt(prompt: string, childSessionId?: string): SubagentTranscript;
  setStatus(status: BackgroundTaskStatus, childSessionId?: string): void;
  setChildSessionId(childSessionId?: string): void;
  recordEvent(event: AgentEvent, childSessionId?: string): boolean;
  loadSnapshot(transcript: SubagentTranscript): void;
  snapshot(statusOverride?: BackgroundTaskStatus): SubagentTranscript;
  enforce(): void;
}

export const DEFAULT_TRANSCRIPT_LIMITS: SubagentTranscriptLimits;

export function boundHead(text: string, max: number): string;
export function boundTail(text: string, max: number): string;
export function boundDiff(lines: string[], maxChars: number): string[];
export function boundEvent(
  event: AgentEvent,
  limits?: SubagentTranscriptLimits,
): AgentEvent;
export function entryChars(entry: SubagentTranscriptEntry): number;
export function cloneEntry(
  entry: SubagentTranscriptEntry,
): SubagentTranscriptEntry;
export function boundEntries(
  entries: SubagentTranscriptEntry[],
  limits?: SubagentTranscriptLimits,
): {
  entries: SubagentTranscriptEntry[];
  truncated: boolean;
  dropped: number;
};
export function createTranscriptState(
  taskId: string,
  limits?: SubagentTranscriptLimits,
): TranscriptStateHandle;
