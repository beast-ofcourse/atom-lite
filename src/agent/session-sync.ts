import type { AgentSession, SessionEventLike } from "./types.js";
import type { Message } from "../types.js";
import type { ContextManager, MemoryCheckpoint } from "../context/manager.js";
import { eventToMessage, type SessionEvent } from "../sessions/events.js";
import {
  contextMessagesFromEntries,
  isBranchSummaryEntry,
  isCustomMessageEntry,
  isGoalFeedbackEntry,
} from "../sessions/tree.js";
import {
  sessionSelectionFromEvents,
  type SessionSelection,
} from "../sessions/history.js";
import {
  foldInstructionBaseline,
  initialBaseline,
  latestInstructionSources,
  recordInstructionChange,
  renderedInstructionTexts,
  type InstructionBaselineState,
} from "../context/instruction-baseline.js";
import {
  diffInstructionSources,
  renderInstructionUpdate,
} from "../context/instruction-deltas.js";

/**
 * Events on the session's active root-to-leaf path, when the session
 * exposes a projection. Legacy session doubles without one return
 * undefined so callers can preserve their existing behaviour.
 */
export function activeSessionEvents(
  session: unknown,
): SessionEventLike[] | undefined {
  const events = (session as { events?: unknown } | undefined)?.events;
  if (Array.isArray(events)) return events as SessionEventLike[];
  const getActivePath = (session as { getActivePath?: unknown } | undefined)
    ?.getActivePath;
  if (typeof getActivePath === "function") {
    try {
      const path = (getActivePath as () => unknown).call(session);
      if (Array.isArray(path)) return path as SessionEventLike[];
    } catch {
      // A throwing projection must not break restore; callers fall back
      // to the session's live messages.
      return undefined;
    }
  }
  return undefined;
}

/** Find the newest event of a given type without copying the event log. */
export function latestSessionEvent(
  session: unknown,
  type: string,
): SessionEventLike | undefined {
  const events = activeSessionEvents(session);
  if (!events) return undefined;
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i]?.type === type) return events[i];
  }
  return undefined;
}

function parseInstructionLabel(
  text: string,
): { key: string; content: string } | undefined {
  const prefix = "Instructions from: ";
  if (!text.startsWith(prefix)) return undefined;
  const newline = text.indexOf("\n");
  if (newline === -1) return undefined;
  const key = text.slice(prefix.length, newline);
  if (key === "") return undefined;
  return { key, content: text.slice(newline + 1) };
}

function isContextMarkerEntry(event: SessionEventLike): boolean {
  if (!event || typeof event !== "object") return false;
  return (
    isBranchSummaryEntry(event as SessionEvent) ||
    isCustomMessageEntry(event as SessionEvent) ||
    isGoalFeedbackEntry(event as SessionEvent)
  );
}

function sameMessage(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

/** Whether `candidates` contains `messages` in order (greedy match). */
function containsMessages(candidates: Message[], messages: Message[]): boolean {
  let matched = 0;
  for (const message of candidates) {
    if (matched < messages.length && sameMessage(message, messages[matched])) {
      matched += 1;
    }
  }
  return matched === messages.length;
}

/**
 * Live messages with branch-summary and custom-message markers merged in
 * path order. Returns the live array untouched when there is nothing to merge.
 */
function mergeContextMarkers(
  events: SessionEvent[],
  messages: Message[],
): Message[] {
  if (!events.some(isContextMarkerEntry)) return messages;
  const merged: Message[] = [];
  let index = 0;
  for (const event of events) {
    if (isContextMarkerEntry(event)) {
      merged.push(...contextMessagesFromEntries([event]));
      continue;
    }
    const message = eventToMessage(event);
    if (message) {
      merged.push(index < messages.length ? messages[index++] : message);
    }
  }
  while (index < messages.length) merged.push(messages[index++]);
  return merged;
}

/**
 * Model-context history for a session: live messages plus branch-summary
 * and custom-message markers from the active path, in path order. The
 * store's `getContextMessages()` is used only when it still agrees with
 * the live messages (some callers replace or repair `session.messages`
 * directly); otherwise markers are merged into the live messages so
 * those edits are never lost. Sessions without any tree surface simply
 * return their live messages.
 */
export function sessionContextMessages(session: unknown): Message[] {
  const live = (session as { messages?: unknown } | undefined)?.messages;
  const messages = Array.isArray(live) ? (live as Message[]) : [];
  const events = activeSessionEvents(session) as SessionEvent[] | undefined;
  const getContextMessages = (
    session as { getContextMessages?: unknown } | undefined
  )?.getContextMessages;

  if (events) {
    const fromEvents = contextMessagesFromEntries(events);
    let messageEvents = 0;
    for (const event of events) {
      if (eventToMessage(event) !== null) messageEvents += 1;
    }
    const markerCount = Math.max(0, fromEvents.length - messageEvents);
    const expected = messages.length + markerCount;
    if (
      fromEvents.length !== expected ||
      !containsMessages(fromEvents, messages)
    ) {
      // The store projects these same events, so a projection that disagrees
      // with them cannot be returned; skip rebuilding it.
      return mergeContextMarkers(events, messages);
    }
    if (typeof getContextMessages === "function") {
      try {
        const projected = (getContextMessages as () => unknown).call(session);
        if (
          Array.isArray(projected) &&
          projected.length === expected &&
          containsMessages(projected as Message[], messages)
        ) {
          return projected as Message[];
        }
      } catch {
        // Fall through to merging markers into the live messages.
      }
    }
    return mergeContextMarkers(events, messages);
  }

  if (typeof getContextMessages === "function") {
    try {
      const projected = (getContextMessages as () => unknown).call(session);
      if (
        Array.isArray(projected) &&
        containsMessages(projected as Message[], messages)
      ) {
        return projected as Message[];
      }
    } catch {
      // Fall through to the live messages.
    }
  }
  return messages;
}

export interface SessionCompactionMemory {
  summary: string;
  coveredCount: number;
  checkpoint: MemoryCheckpoint | null;
}

/**
 * Latest compaction checkpoint on the active path, with coverage
 * recomputed in model-context coordinates (branch-summary markers count
 * as messages). A checkpoint stored against `session.messages` counts
 * therefore still slices the context history at the right place after
 * navigation. Returns null when the active path carries no compaction.
 */
export function sessionCompactionMemory(
  session: unknown,
): SessionCompactionMemory | null {
  const events = activeSessionEvents(session);
  if (!events) return null;
  let index = -1;
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i]?.type === "context_compacted") {
      index = i;
      break;
    }
  }
  if (index < 0) return null;
  const latest = events[index];
  const summary = typeof latest.summary === "string" ? latest.summary : null;
  if (!summary) return null;
  const context = sessionContextMessages(session);
  const stored =
    typeof latest.coveredCount === "number" &&
    Number.isFinite(latest.coveredCount)
      ? Math.max(0, Math.floor(latest.coveredCount))
      : undefined;
  const before = events.slice(0, index) as SessionEvent[];
  const eventsDescribePath =
    typeof (session as { getContextMessages?: unknown } | undefined)
      ?.getContextMessages === "function" ||
    before.some((e) => eventToMessage(e) !== null || isContextMarkerEntry(e));
  const covered = eventsDescribePath
    ? contextMessagesFromEntries(before).length
    : (stored ?? 0);
  const coveredCount = Math.min(covered, context.length);
  const checkpoint =
    latest.schemaVersion === 1
      ? {
          ...(latest as unknown as MemoryCheckpoint),
          coveredCount,
        }
      : null;
  return { summary, coveredCount, checkpoint };
}

/** Provider cache affinity: a fork or child session shares its source's cache. */
export function sessionAffinityId(session: {
  id?: string;
  parentSession?: string;
}): string | undefined {
  return session.parentSession ?? session.id;
}

/** Provider/model/variant selection last recorded on the active path. */
export function sessionSelectionForSession(session: unknown): SessionSelection {
  const events = activeSessionEvents(session) ?? [];
  return sessionSelectionFromEvents(events);
}

/** Recent files from tool calls, retained alongside the goal on compaction. */
export function activeFilesFromSession(
  session: Pick<AgentSession, "messages">,
): string | null {
  const messages = session.messages;
  if (!Array.isArray(messages)) return null;
  const files: string[] = [];
  for (let i = messages.length - 1; i >= 0 && files.length < 10; i--) {
    const message = messages[i];
    const toolCalls =
      message && typeof message === "object" && "toolCalls" in message
        ? message.toolCalls
        : undefined;
    if (!Array.isArray(toolCalls)) continue;
    for (const call of toolCalls) {
      if (!call || !["read", "write", "edit"].includes(call.name)) continue;
      const filePath = call.arguments?.path;
      if (
        typeof filePath === "string" &&
        filePath &&
        !files.includes(filePath)
      ) {
        files.push(filePath);
      }
      if (files.length >= 10) break;
    }
  }
  return files.length ? files.map((file) => `- ${file}`).join("\n") : null;
}

export interface RestoredUsageTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
  totalTokensUsed: number;
  latestCacheHitRate: number | undefined;
  cumulativeCacheHitRate: number | undefined;
  contextUsed: number | undefined;
}

/** Rebuild cumulative and latest usage totals from persisted session events. */
export function computeRestoredUsageTotals(
  events: readonly SessionEventLike[],
): RestoredUsageTotals {
  let input = 0;
  let output = 0;
  let cacheRead = 0;
  let cacheWrite = 0;
  let cost = 0;
  let lastUsageIndex = -1;
  let lastCompactionIndex = -1;
  let lastUsed: number | undefined;
  let lastStepCacheHitRate: number | undefined;

  for (let index = 0; index < events.length; index++) {
    const event = events[index];
    if (event?.type === "context_compacted") {
      lastCompactionIndex = index;
      continue;
    }
    if (event?.type !== "usage") continue;
    lastUsageIndex = index;
    const usage = event as {
      input?: number;
      output?: number;
      cacheRead?: number;
      cacheWrite?: number;
      cost?: number;
    };
    const stepInput = usage.input ?? 0;
    const stepOutput = usage.output ?? 0;
    const stepCacheRead = usage.cacheRead ?? 0;
    const stepCacheWrite = usage.cacheWrite ?? 0;
    input += stepInput;
    output += stepOutput;
    cacheRead += stepCacheRead;
    cacheWrite += stepCacheWrite;
    cost += usage.cost ?? 0;
    const stepPrompt = stepInput + stepCacheRead + stepCacheWrite;
    if (stepPrompt + stepOutput > 0) lastUsed = stepPrompt + stepOutput;
    if (stepPrompt > 0) {
      lastStepCacheHitRate = (stepCacheRead / stepPrompt) * 100;
    }
  }

  const totalTokensUsed = input + output + cacheRead + cacheWrite;
  const prompt = input + cacheRead + cacheWrite;
  const cumulativeCacheHitRate =
    prompt > 0 ? (cacheRead / prompt) * 100 : undefined;
  // Occupancy from before a compaction is stale; wait for the next call.
  const contextUsed =
    lastUsed !== undefined && lastUsageIndex > lastCompactionIndex
      ? lastUsed
      : undefined;

  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    cost,
    totalTokensUsed,
    latestCacheHitRate: lastStepCacheHitRate,
    cumulativeCacheHitRate,
    contextUsed,
  };
}

/**
 * Find the newest `model_error` event since the latest `user_message` when
 * `input` repeats the session's final user message (a retry after failure).
 */
export function findPriorModelErrorForRetry(
  session: Pick<AgentSession, "messages"> & { events?: SessionEventLike[] },
  input: string,
): SessionEventLike | undefined {
  const lastMessage = session.messages.at(-1);
  const repeatedPrompt =
    lastMessage?.role === "user" &&
    Array.isArray(lastMessage.content) &&
    lastMessage.content
      .map((part) => (part.type === "text" ? part.text : ""))
      .join("") === input;
  if (!repeatedPrompt) return undefined;
  const events = activeSessionEvents(session);
  if (!events) return undefined;
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i];
    if (ev?.type === "model_error") return ev;
    if (ev?.type === "user_message") return undefined;
  }
  return undefined;
}

function latestInstructionBaseline(
  session: unknown,
): InstructionBaselineState | null {
  const stored = latestSessionEvent(session, "instruction_baseline");
  return stored?.schemaVersion === 1 &&
    Array.isArray(stored.baseline) &&
    Array.isArray(stored.updates)
    ? (stored as unknown as InstructionBaselineState)
    : null;
}

/** Persist instruction baseline state; a failed write fails the turn. */
export function persistInstructionBaseline(
  state: InstructionBaselineState,
  session: Pick<AgentSession, "events" | "appendEvent">,
): void {
  if (typeof session.appendEvent !== "function") return;
  try {
    session.appendEvent({ type: "instruction_baseline", ...state });
  } catch (error) {
    throw new Error("INSTRUCTION_BASELINE_WRITE_FAILED", { cause: error });
  }
}

export type InstructionsUpdatedPayload = {
  added: string[];
  changed: string[];
  removed: string[];
};

/** Freeze the first instruction set, record later changes, and render state. */
export function syncInstructionBaseline(params: {
  workspace: string;
  session: Pick<AgentSession, "events" | "appendEvent">;
  contextManager: Pick<
    ContextManager,
    "setInstructionState" | "getInstructions"
  >;
  onUpdated?: (update: InstructionsUpdatedPayload) => void;
}): InstructionBaselineState {
  const { workspace, session, contextManager, onUpdated } = params;
  const seq = (activeSessionEvents(session)?.length ?? 0) + 1;
  const state = latestInstructionBaseline(session);
  // Seed the manager with the stored sources before reading disk so a
  // non-ENOENT read error preserves the frozen content instead of looking
  // like a removal, including after a process resume.
  contextManager.setInstructionState(state);
  const { sources: sourceMap, texts: instructionTexts } =
    contextManager.getInstructions(workspace);
  const sources = Object.fromEntries(sourceMap);
  if (!state) {
    const initial = initialBaseline(instructionTexts, seq, sources);
    persistInstructionBaseline(initial, session);
    contextManager.setInstructionState(initial);
    return initial;
  }

  const knownSources = latestInstructionSources(state);
  const previous = new Map<string, string>();
  if (knownSources === undefined) {
    for (const text of renderedInstructionTexts(state)) {
      const labelled = parseInstructionLabel(text);
      if (labelled) {
        if (labelled.content !== "") {
          previous.set(labelled.key, labelled.content);
        }
        continue;
      }
      for (const [key, content] of sourceMap) {
        if (content !== "" && content === text) {
          previous.set(key, content);
        }
      }
    }
  } else {
    for (const [key, content] of Object.entries(knownSources)) {
      previous.set(key, content);
    }
  }
  const diff = diffInstructionSources(previous, sourceMap);
  const hasChanges =
    diff.added.length > 0 || diff.changed.length > 0 || diff.removed.length > 0;
  if (knownSources === undefined && !hasChanges) {
    contextManager.setInstructionState(state);
    return state;
  }

  const next = recordInstructionChange(state, instructionTexts, seq, {
    sources,
    text: renderInstructionUpdate(diff),
  });
  if (next !== state) {
    persistInstructionBaseline(next, session);
    contextManager.setInstructionState(next);
    if (hasChanges) {
      onUpdated?.({
        added: diff.added.map((entry) => entry.key),
        changed: diff.changed.map((entry) => entry.key),
        removed: diff.removed.map((entry) => entry.key),
      });
    }
    return next;
  }
  contextManager.setInstructionState(state);
  return state;
}

/** Fold current workspace instructions into a fresh baseline epoch on compaction. */
export function foldInstructionBaselineOnCompaction(params: {
  workspace: string;
  session: Pick<AgentSession, "events" | "appendEvent">;
  contextManager: Pick<
    ContextManager,
    "setInstructionState" | "getInstructions"
  >;
  currentState?: InstructionBaselineState;
}): InstructionBaselineState {
  const { workspace, session, contextManager, currentState } = params;
  const { sources: currentSources, texts: foldedTexts } =
    contextManager.getInstructions(workspace);
  const foldedSources = Object.fromEntries(currentSources);
  const seq = (activeSessionEvents(session)?.length ?? 0) + 1;
  const baseState =
    currentState ??
    latestInstructionBaseline(session) ??
    initialBaseline(foldedTexts, seq, foldedSources);
  const folded = foldInstructionBaseline(
    baseState,
    foldedTexts,
    seq,
    foldedSources,
  );
  persistInstructionBaseline(folded, session);
  contextManager.setInstructionState(folded);
  return folded;
}
