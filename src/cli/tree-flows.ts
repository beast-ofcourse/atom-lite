import { unlinkSync } from "node:fs";
import type { BranchSummaryResult } from "../sessions/branch-summary.js";
import type { SessionEvent } from "../sessions/events.js";
import {
  entryText,
  hasCloneablePath,
  isBookkeepingEntry,
  type AppendBranchSummaryInput,
  type TreeNavigationTarget,
} from "../sessions/tree.js";

export interface TreeSessionLike {
  getLeafId(): string | null;
  getEntries(): SessionEvent[];
  setLeafId(id: string | null): void;
  setLabel(entryId: string, label: string): unknown;
  appendBranchSummary(input: AppendBranchSummaryInput): unknown;
  resolveNavigationTarget(entryId: string): TreeNavigationTarget | undefined;
  collectBranchSummaryEntries?(
    oldLeafId: string | null,
    newLeafId: string | null,
  ): { entries: SessionEvent[]; commonAncestorId: string | null };
  flush?(): Promise<void>;
}

/**
 * Ensures only one tree operation runs at a time. Callers hold the returned
 * token for the operation's lifetime; releasing is token-checked so a
 * released-and-reacquired guard is never cleared by a stale holder.
 */
export class TreeOperationGuard {
  private activeToken: object | null = null;

  tryAcquire(): object | null {
    if (this.activeToken) return null;
    const token = {};
    this.activeToken = token;
    return token;
  }

  release(token: object | null | undefined): void {
    if (token && this.activeToken === token) this.activeToken = null;
  }

  isActive(): boolean {
    return this.activeToken !== null;
  }
}

/** Empty for `/tree` when nothing beyond startup bookkeeping exists. */
export function hasTreeEntries(entries: readonly SessionEvent[]): boolean {
  return entries.some((entry) => !isBookkeepingEntry(entry));
}

export function applyTreeLabel(
  session: Pick<TreeSessionLike, "setLabel">,
  entryId: string,
  label: string | undefined,
): void {
  session.setLabel(entryId, label ?? "");
}

export interface ForkMessageItem {
  entryId: string;
  text: string;
  excerpt: string;
}

const FORK_EXCERPT_MAX_CHARS = 80;

/** Single-line, whitespace-collapsed excerpt for picker rows. */
export function forkExcerpt(text: string): string {
  const singleLine = text.replace(/\s+/g, " ").trim();
  if (singleLine.length <= FORK_EXCERPT_MAX_CHARS) return singleLine;
  return `${singleLine.slice(0, FORK_EXCERPT_MAX_CHARS - 1)}…`;
}

function hasImagePart(entry: SessionEvent): boolean {
  if (Array.isArray(entry.images) && entry.images.length > 0) return true;
  const message = entry.message as { content?: unknown } | undefined;
  const parts: unknown[] = [];
  if (Array.isArray(message?.content)) parts.push(...message.content);
  if (Array.isArray(entry.content)) parts.push(...entry.content);
  return parts.some(
    (part) =>
      !!part &&
      typeof part === "object" &&
      (part as { type?: unknown }).type === "image",
  );
}

/** Every user message in the log (abandoned branches included), oldest first. */
export function listForkMessages(
  entries: readonly SessionEvent[],
): ForkMessageItem[] {
  const items: ForkMessageItem[] = [];
  for (const entry of entries) {
    if (entry.type !== "user_message") continue;
    const entryId = typeof entry.id === "string" ? entry.id : undefined;
    if (!entryId) continue;
    const text = entryText(entry);
    const excerpt = text.trim()
      ? forkExcerpt(text)
      : hasImagePart(entry)
        ? "[image]"
        : "(no text)";
    items.push({ entryId, text, excerpt });
  }
  return items;
}

export type BranchSummaryChoice = "no-summary" | "summarize" | "custom";

export interface GenerateSummaryRequest {
  oldLeafId: string | null;
  newLeafId: string | null;
  customInstructions?: string;
  signal: AbortSignal;
}

export interface TreeNavigationDeps {
  session: TreeSessionLike;
  /** Shared latch; when held by another operation, navigation is refused. */
  guard?: TreeOperationGuard;
  report(message: string, isError?: boolean): void;
  /** Abort the active turn (if any) and settle queued messages like an interruption. */
  abortActiveTurn(): Promise<void> | void;
  isCompactionInProgress(): boolean;
  /** Resolve a summary choice; `undefined` means the user escaped back out. */
  chooseSummary(): Promise<BranchSummaryChoice | undefined>;
  /** Prompt for custom instructions; `undefined` means cancel back to the choice. */
  promptCustomInstructions(): Promise<string | undefined>;
  generateSummary(
    request: GenerateSummaryRequest,
  ): Promise<BranchSummaryResult>;
  /**
   * Hook Escape to the summary abort signal (e.g. show a cancelling overlay).
   * Returns a cleanup called once generation settles.
   */
  armSummaryAbort?(controller: AbortController): () => void;
  /** Rebuild runtime/transcript state after the leaf has moved. */
  afterNavigate(target: TreeNavigationTarget): Promise<void> | void;
  getEditorText(): string;
  setEditorText(text: string): void;
}

export interface NavigateTreeOptions {
  /** True forces a summary, false skips it; undefined follows the dialog/skip setting. */
  summarize?: boolean;
  /** Skip the summary-choice dialog and default to no summary. */
  skipSummaryPrompt?: boolean;
  /** Reopen the tree selector at the same entry after a cancel/abort. */
  reopenSelector?(entryId: string): Promise<void> | void;
}

export type TreeNavigationOutcome =
  | { status: "navigated"; editorText?: string }
  | { status: "already-there" }
  | { status: "unknown-entry" }
  | { status: "cancelled" }
  | { status: "summary-aborted" }
  | { status: "summary-error"; error: string }
  | { status: "compaction-in-progress" }
  | { status: "busy" };

export const TREE_NAVIGATED_MESSAGE = "Navigated to selected point";
export const TREE_ALREADY_THERE_MESSAGE = "Already at this point";
export const TREE_SUMMARY_CANCELLED_MESSAGE = "Branch summarization cancelled";
export const TREE_COMPACTION_WAIT_MESSAGE =
  "Wait for the current compaction or tree navigation to finish before navigating the session tree.";

/**
 * Move the leaf to `entryId`. The leaf never moves until any requested
 * summary succeeds, so abort and failure leave the session untouched. The
 * guard is released before any selector reopen so the reopened selector can
 * take the latch for itself.
 */
export async function navigateTreeSelection(
  deps: TreeNavigationDeps,
  entryId: string,
  options: NavigateTreeOptions = {},
): Promise<TreeNavigationOutcome> {
  const token = deps.guard?.tryAcquire() ?? null;
  if (deps.guard && !token) {
    deps.report(TREE_COMPACTION_WAIT_MESSAGE, true);
    return { status: "busy" };
  }
  try {
    return await navigateTreeSelectionInner(deps, entryId, options, () =>
      deps.guard?.release(token),
    );
  } finally {
    deps.guard?.release(token);
  }
}

async function navigateTreeSelectionInner(
  deps: TreeNavigationDeps,
  entryId: string,
  options: NavigateTreeOptions,
  releaseGuard: () => void,
): Promise<TreeNavigationOutcome> {
  const { session } = deps;
  const target = session.resolveNavigationTarget(entryId);
  if (!target) {
    deps.report(`unknown session entry: ${entryId}`, true);
    return { status: "unknown-entry" };
  }
  if (target.isNoOp) {
    deps.report(TREE_ALREADY_THERE_MESSAGE);
    return { status: "already-there" };
  }
  if (deps.isCompactionInProgress()) {
    await deps.abortActiveTurn();
    deps.report(TREE_COMPACTION_WAIT_MESSAGE, true);
    return { status: "compaction-in-progress" };
  }

  let summarize = options.summarize === true;
  let customInstructions: string | undefined;
  if (options.summarize === undefined && !options.skipSummaryPrompt) {
    let choice = await deps.chooseSummary();
    while (choice === "custom") {
      const prompted = await deps.promptCustomInstructions();
      if (prompted === undefined) {
        choice = await deps.chooseSummary();
        continue;
      }
      customInstructions = prompted.trim() || undefined;
      break;
    }
    if (choice === undefined) {
      releaseGuard();
      await options.reopenSelector?.(entryId);
      return { status: "cancelled" };
    }
    summarize = choice !== "no-summary";
    if (choice === "summarize") customInstructions = undefined;
  }

  await deps.abortActiveTurn();
  if (deps.isCompactionInProgress()) {
    deps.report(TREE_COMPACTION_WAIT_MESSAGE, true);
    return { status: "compaction-in-progress" };
  }

  // Nothing is abandoned when moving forward along the same path, so there
  // is nothing to summarize; navigate plainly instead of appending a marker.
  const abandoned =
    summarize === true
      ? session.collectBranchSummaryEntries?.(
          session.getLeafId(),
          target.newLeafId,
        ).entries
      : undefined;
  if (summarize && abandoned !== undefined && abandoned.length === 0) {
    session.setLeafId(target.newLeafId);
  } else if (summarize) {
    const controller = new AbortController();
    const cleanup = deps.armSummaryAbort?.(controller);
    let result: BranchSummaryResult;
    try {
      result = await deps.generateSummary({
        oldLeafId: session.getLeafId(),
        newLeafId: target.newLeafId,
        customInstructions,
        signal: controller.signal,
      });
    } catch (error) {
      cleanup?.();
      const message = error instanceof Error ? error.message : String(error);
      deps.report(message, true);
      return { status: "summary-error", error: message };
    }
    cleanup?.();
    if (result.aborted) {
      deps.report(TREE_SUMMARY_CANCELLED_MESSAGE);
      releaseGuard();
      await options.reopenSelector?.(entryId);
      return { status: "summary-aborted" };
    }
    if (!("appendInput" in result)) {
      const message = result.error ?? "Branch summarization failed";
      deps.report(message, true);
      return { status: "summary-error", error: message };
    }
    session.appendBranchSummary(result.appendInput);
  } else {
    session.setLeafId(target.newLeafId);
  }

  await deps.afterNavigate(target);
  if (target.editorText !== undefined && deps.getEditorText() === "") {
    deps.setEditorText(target.editorText);
  }
  deps.report(TREE_NAVIGATED_MESSAGE);
  return {
    status: "navigated",
    ...(target.editorText !== undefined
      ? { editorText: target.editorText }
      : {}),
  };
}

export interface SessionSwitchSource {
  getLeafId(): string | null;
  getEntries(): SessionEvent[];
  flush?(): Promise<void>;
  releaseLock?(): void;
}

export interface ForkCloneDeps<Source, Next> {
  getSession(): Source;
  /** Shared latch; when held by another operation, the switch is refused. */
  guard?: TreeOperationGuard;
  isCompactionInProgress?: () => boolean;
  fork(source: Source, entryId: string): Promise<Next> | Next;
  clone(source: Source): Promise<Next> | Next;
  /** Adopt the new session (workspace, runtime state, transcript, editor). */
  activate(next: Next, editorText: string): Promise<void> | void;
  report(message: string, isError?: boolean): void;
}

export type SessionSwitchOutcome<Next> =
  | { status: "switched"; session: Next }
  | { status: "nothing-to-clone" }
  | { status: "busy" }
  | { status: "failed"; error: string };

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Remove a failed activation's copy so no stray session file remains. */
function discardFailedSession(next: unknown): void {
  const candidate = next as {
    releaseLock?: () => void;
    filePath?: unknown;
  } | null;
  try {
    candidate?.releaseLock?.();
  } catch {
    // Cleanup failure must not mask the activation failure being reported.
  }
  if (typeof candidate?.filePath === "string") {
    for (const path of [candidate.filePath, `${candidate.filePath}.lock`]) {
      try {
        unlinkSync(path);
      } catch {
        // Cleanup failure must not mask the activation failure being reported.
      }
    }
  }
}

function acquireSwitchGuard<Next>(
  deps: ForkCloneDeps<SessionSwitchSource, Next>,
): { token: object | null } | { busy: true } {
  if (deps.isCompactionInProgress?.()) {
    deps.report(TREE_COMPACTION_WAIT_MESSAGE, true);
    return { busy: true };
  }
  const token = deps.guard?.tryAcquire() ?? null;
  if (deps.guard && !token) {
    deps.report(TREE_COMPACTION_WAIT_MESSAGE, true);
    return { busy: true };
  }
  return { token };
}

/** Fork before `entryId` and switch; failure leaves the source active. */
export async function forkSessionAt<Source extends SessionSwitchSource, Next>(
  deps: ForkCloneDeps<Source, Next>,
  entryId: string,
  editorText: string,
): Promise<SessionSwitchOutcome<Next>> {
  const acquired = acquireSwitchGuard(deps);
  if ("busy" in acquired) return { status: "busy" };
  try {
    return await forkSessionAtInner(deps, entryId, editorText);
  } finally {
    deps.guard?.release(acquired.token);
  }
}

async function forkSessionAtInner<Source extends SessionSwitchSource, Next>(
  deps: ForkCloneDeps<Source, Next>,
  entryId: string,
  editorText: string,
): Promise<SessionSwitchOutcome<Next>> {
  const source = deps.getSession();
  let next: Next;
  try {
    await source.flush?.();
    next = await deps.fork(source, entryId);
  } catch (error) {
    const message = errorText(error);
    deps.report(`fork failed: ${message}`, true);
    return { status: "failed", error: message };
  }
  try {
    await deps.activate(next, editorText);
  } catch (error) {
    discardFailedSession(next);
    const message = errorText(error);
    deps.report(`fork failed: ${message}`, true);
    return { status: "failed", error: message };
  }
  // Release the source lock only once the new session is the active one.
  if (deps.getSession() !== source) source.releaseLock?.();
  deps.report("Forked to new session");
  return { status: "switched", session: next };
}

/** Clone the active path into a new session with an empty editor. */
export async function cloneCurrentSession<
  Source extends SessionSwitchSource,
  Next,
>(deps: ForkCloneDeps<Source, Next>): Promise<SessionSwitchOutcome<Next>> {
  const acquired = acquireSwitchGuard(deps);
  if ("busy" in acquired) return { status: "busy" };
  try {
    return await cloneCurrentSessionInner(deps);
  } finally {
    deps.guard?.release(acquired.token);
  }
}

async function cloneCurrentSessionInner<
  Source extends SessionSwitchSource,
  Next,
>(deps: ForkCloneDeps<Source, Next>): Promise<SessionSwitchOutcome<Next>> {
  const source = deps.getSession();
  if (!hasCloneablePath(source.getEntries(), source.getLeafId())) {
    deps.report("Nothing to clone yet");
    return { status: "nothing-to-clone" };
  }
  let next: Next;
  try {
    await source.flush?.();
    next = await deps.clone(source);
  } catch (error) {
    const message = errorText(error);
    deps.report(`clone failed: ${message}`, true);
    return { status: "failed", error: message };
  }
  try {
    await deps.activate(next, "");
  } catch (error) {
    discardFailedSession(next);
    const message = errorText(error);
    deps.report(`clone failed: ${message}`, true);
    return { status: "failed", error: message };
  }
  if (deps.getSession() !== source) source.releaseLock?.();
  deps.report("Cloned to new session");
  return { status: "switched", session: next };
}

export const DOUBLE_ESCAPE_WINDOW_MS = 500;

export type DoubleEscapeActionSetting = "tree" | "fork" | "none";

export interface DoubleEscapeGuards {
  action: DoubleEscapeActionSetting | string;
  editorText: string;
  modalOpen: boolean;
  shellMode: boolean;
  activeTurn: boolean;
}

/** Double-Escape only fires on an empty editor with no modal, shell mode, or turn. */
export function doubleEscapeEligible(guards: DoubleEscapeGuards): boolean {
  return (
    (guards.action === "tree" || guards.action === "fork") &&
    guards.editorText.trim() === "" &&
    !guards.modalOpen &&
    !guards.shellMode &&
    !guards.activeTurn
  );
}

/** True when `now` lands within the window opened by an earlier Escape press. */
export function doubleEscapeTriggered(
  armedAt: number | null,
  now: number,
  windowMs = DOUBLE_ESCAPE_WINDOW_MS,
): boolean {
  return armedAt !== null && now >= armedAt && now - armedAt <= windowMs;
}

/**
 * Two-Escape state machine: the first press arms, a second press inside the
 * window fires (and disarms), any other key resets via {@link reset}.
 */
export class DoubleEscapeTracker {
  private armedAt: number | null = null;

  constructor(private readonly windowMs = DOUBLE_ESCAPE_WINDOW_MS) {}

  press(now: number): boolean {
    if (doubleEscapeTriggered(this.armedAt, now, this.windowMs)) {
      this.armedAt = null;
      return true;
    }
    this.armedAt = now;
    return false;
  }

  reset(): void {
    this.armedAt = null;
  }

  isArmed(): boolean {
    return this.armedAt !== null;
  }
}
