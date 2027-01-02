import type {
  AgentEvent,
  ContextDetails,
  ContextUsage,
} from "../agent/types.js";
import type { AgentTurnPhase } from "../agent/state-machine.js";
import { clampVariantId } from "../providers/model-catalog.js";
import type {
  ApprovalDecision,
  ApprovalMode,
  ApprovalRequest,
} from "../runtime/approvals.js";
import type {
  GoalCriterionInput,
  GoalHistoryEntry,
  GoalState,
} from "../runtime/goal.js";
import type { QuestionOutcome, QuestionPrompt } from "../runtime/questions.js";
import type { SubagentTranscript } from "../runtime/subagent-transcript.js";
import type { SubagentView } from "../runtime/subagent-view.js";
import type { UndoRecord } from "../runtime/undo.js";
import type { SessionEvent, SessionSummary } from "../sessions/events.js";
import type { SessionTreeNode } from "../sessions/tree.js";
import type { ToolInventoryEntry } from "../tools/inventory.js";
import type { Message } from "../types.js";
import type { TerminalInfo } from "../pty/protocol.js";
import type { ServerInfo } from "../service/protocol.js";

export type { ServerInfo, TerminalInfo };

/** Shared DTO types used across the daemon HTTP API, Node client SDK, and Web UI. */

export interface WebModel {
  provider: string;
  model: string;
  label?: string;
  contextWindow?: number;
  reasoning?: boolean;
  variants?: string[];
}

export interface WebProvider {
  id: string;
  label: string;
  description: string;
  configured: boolean;
  requiresKey: boolean;
  keyEnv?: string;
  keyUrl?: string;
  local: boolean;
  hasKey: boolean;
}

const KNOWN_VARIANTS = new Set([
  "default",
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "thinking",
]);

/** Clamp a requested variant to the ids the current model actually accepts. */
export function clampVariant(
  model: WebModel | undefined,
  variant: string,
): string | undefined {
  if (!KNOWN_VARIANTS.has(variant)) return undefined;
  return clampVariantId(model?.variants, variant);
}

/** Legacy effort mutations map through the same compatibility rule as config. */
export function legacyEffortVariant(effort: string): string {
  return effort === "off" ? "none" : effort;
}

export interface WebAgent {
  name: string;
  description: string;
  source: "bundled" | "global" | "project" | "opencode";
}

export interface DirectoryListing {
  path: string;
  parent: string | null;
  directories: Array<{ name: string; path: string }>;
}

export interface WorkspaceTreeEntry {
  name: string;
  path: string;
  type: "dir" | "file";
  size?: number;
}

export interface WorkspaceTreeListing {
  path: string;
  parent: string | null;
  entries: WorkspaceTreeEntry[];
  truncated: boolean;
}

export interface WorkspaceDiffLine {
  type: "add" | "del" | "context";
  text: string;
}

export interface WorkspaceDiffHunk {
  header: string;
  lines: WorkspaceDiffLine[];
}

export interface WorkspaceDiffEntry {
  path: string;
  summary: string;
  added: number;
  deleted: number;
  hunks: WorkspaceDiffHunk[];
}

export interface WorkspaceDiff {
  entries: WorkspaceDiffEntry[];
  truncated: boolean;
}

export interface WorkspaceFileWrite {
  revision: string;
  content: string;
}

export interface WorkspaceFileWriteResult {
  revision: string;
}

export interface WebSkill {
  name: string;
  description: string;
  scope?: "global" | "project";
}

export interface WebMcpServer {
  name: string;
  state: string;
  enabled: boolean;
  requiresApproval: boolean;
  toolCount: number;
  tools: string[];
  lastError?: string;
  transport?: string;
  protocolVersion?: string;
}

export type WebToolEntry = ToolInventoryEntry;

export interface WebToolSnapshot {
  entries: WebToolEntry[];
  disabledCount: number;
  noTools?: boolean;
}

export type SessionListing = Pick<
  SessionSummary,
  "id" | "title" | "updatedAt" | "messageCount"
>;

export type ApiErrorCode =
  | "invalid_request"
  | "prompt_rewrite_failed"
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "conflict"
  | "session_locked"
  | "turn_running"
  | "compaction_running"
  | "payload_too_large"
  | "internal_error"
  | "service_starting"
  | "service_stopping"
  | "service_failed";

export interface ApiErrorBody {
  error: {
    code: ApiErrorCode;
    message: string;
    action?: string;
  };
}

export interface DaemonEvent<T = unknown> {
  id: string;
  type: string;
  sessionId?: string;
  data: T;
  timestamp: string;
}

export type TurnOutcomeKind = "completed" | "aborted" | "error" | "interrupted";

export interface PendingApprovalView {
  id: string;
  turnId: string;
  request: ApprovalRequest;
}

export interface PendingQuestionView {
  id: string;
  turnId: string;
  questions: QuestionPrompt[];
}

export interface PendingExtensionUiView {
  id: string;
  kind: "select" | "confirm" | "input" | "editor";
  title: string;
  message?: string;
  options?: string[];
  placeholder?: string;
  prefill?: string;
}

export interface SessionUsageSnapshot {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
  cacheHitRate?: number;
  cumulativeCacheHitRate?: number;
}

export interface SessionState {
  id: string;
  workspace: string;
  title: string;
  provider: string;
  model: string;
  variant: string;
  mode: "plan" | "yolo";
  agent: string | null;
  codeMode: "direct" | "hybrid" | "execute";
  bashOnly: boolean;
  approvals: { mode: ApprovalMode; trusted: boolean };
  trusted: boolean;
  running: boolean;
  /** Manual compaction excludes turns and configuration mutations. */
  compacting?: boolean;
  turnId: string | null;
  phase?: AgentTurnPhase;
  goal: GoalState | null;
  goalHistory?: GoalHistoryEntry[];
  context?: ContextUsage;
  contextDetails?: ContextDetails;
  usage?: SessionUsageSnapshot;
  createdAt?: string;
  updatedAt?: string;
  pending: {
    approvals: PendingApprovalView[];
    questions: PendingQuestionView[];
    extensionUi: PendingExtensionUiView[];
  };
}

export interface TurnReplay {
  turnId: string;
  prompts: string[];
  events: AgentEvent[];
  truncated: boolean;
}

export interface CreateSessionBody {
  id?: string;
  workspace?: string;
  title?: string;
  provider?: string;
  model?: string;
  variant?: string;
  mode?: "plan" | "yolo";
  agent?: string;
  tools?: string[];
  noTools?: boolean;
  appendSystemPrompt?: string;
  timeBudgetSec?: number;
  ephemeral?: boolean;
  extensions?: { paths?: string[]; npm?: string[]; git?: string[] };
}

export interface GoalMutationBody {
  action:
    | "set"
    | "start"
    | "criteria"
    | "add_criterion"
    | "remove_criterion"
    | "constraints"
    | "pause"
    | "resume"
    | "verify"
    | "clear"
    | "complete";
  statement?: string;
  criteria?: (string | GoalCriterionInput)[];
  criterion?: string | GoalCriterionInput;
  criterionId?: string;
  constraints?: string;
  draft?: boolean;
  autoStart?: boolean;
  force?: boolean;
  evidence?: string;
  criteriaEvidence?: Record<string, string>;
}

export interface GoalMutationResponse {
  session: SessionState;
  turnId?: string;
  verification?: {
    ok: boolean;
    verdict: string;
    summary: string;
  };
}

export interface AttachmentUploadBody {
  id?: string;
  name: string;
  mime: string;
  data: string;
}

export interface AttachmentInfo {
  id?: string;
  name: string;
  path: string;
  size: number;
  mime: string;
}

export interface DaemonCommandCatalog {
  extensionCommands: Array<{
    name: string;
    description?: string;
    category?: string;
    argumentHint?: string;
  }>;
  promptTemplates: Array<{
    name: string;
    description: string;
    content: string;
    source: string;
  }>;
  skills: WebSkill[];
}

export interface ProviderConnectResult {
  provider: string;
  model: string;
  models: WebModel[];
  variant: string;
}

export interface UsageBreakdownEntry {
  key: string;
  cost: number;
  tokens: number;
}

export interface SessionTreeResponse {
  entries: SessionEvent[];
  tree: SessionTreeNode[];
  leafId: string | null;
}

export interface SessionGetResponse {
  session: SessionState;
  replay?: TurnReplay;
}

export interface TurnCompletedEventData {
  sessionId: string;
  turnId: string;
  outcome: TurnOutcomeKind;
  error?: string;
  result?: string;
  elapsedMs?: number;
  outputTokens?: number;
  modelMs?: number;
  thinkingMs?: number;
  modelCalls?: number;
  promptTokens?: number;
  cachedInputTokens?: number;
}

export interface SessionExportResponse {
  content: string;
  filename: string;
}

export interface SessionUndoResponse {
  record?: UndoRecord;
  session: SessionState;
}

export type DaemonEventPayloads = {
  "server.connected": { subscriberId: string };
  "session.created": { session: SessionState };
  "session.updated": { session: SessionState };
  "session.deleted": { id: string };
  "session.event": { sessionId: string; event: SessionEvent };
  "turn.started": {
    sessionId: string;
    turnId: string;
    input: string;
    resumed?: boolean;
  };
  "turn.stopping": { sessionId: string; turnId: string };
  "turn.completed": TurnCompletedEventData;
  "input.accepted": { sessionId: string; text: string };
  "input.queued": { sessionId: string; text: string; steer: boolean };
  "input.recalled": { sessionId: string; text: string };
  "input.recall_failed": { sessionId: string; text?: string };
  "agent.event": { sessionId: string; event: AgentEvent };
  "message.end": { sessionId: string; message: Message };
  "approval.requested": {
    sessionId: string;
    id: string;
    turnId: string;
    request: ApprovalRequest;
  };
  "approval.resolved": {
    sessionId: string;
    id: string;
    decision: ApprovalDecision;
  };
  "question.requested": {
    sessionId: string;
    id: string;
    turnId: string;
    questions: QuestionPrompt[];
  };
  "question.resolved": {
    sessionId: string;
    id: string;
    outcome: QuestionOutcome;
  };
  "extension.ui.requested": {
    sessionId: string;
    id: string;
    kind: "select" | "confirm" | "input" | "editor";
    title: string;
    message?: string;
    options?: string[];
    placeholder?: string;
    prefill?: string;
  };
  "extension.ui.resolved": { sessionId: string; id: string };
  "extension.notice": {
    sessionId: string;
    message: string;
    type?: "info" | "warning" | "error";
  };
  "terminal.started": { sessionId: string; id: string };
  "terminal.output": {
    sessionId: string;
    id: string;
    data: string;
    cursor: number;
  };
  "terminal.resized": {
    sessionId: string;
    id: string;
    cols: number;
    rows: number;
  };
  "terminal.exited": { sessionId: string; id: string; code: number | null };
  "terminal.attached": {
    sessionId: string;
    id: string;
    role: "controller" | "observer";
    cols: number;
    rows: number;
    replayFrom: number;
    capped: boolean;
  };
  "terminal.replay_complete": { sessionId: string; id: string };
  "terminal.controller_changed": {
    sessionId: string;
    id: string;
    attachmentId: string | null;
  };
  subagents: { sessionId?: string; subagents: SubagentView[] };
  subagents_transcript: {
    sessionId?: string;
    taskId: string;
    transcript: SubagentTranscript;
  };
  tools: WebToolSnapshot & { sessionId?: string };
  notice: { sessionId?: string; message: string };
  error: { sessionId?: string; id?: string; message: string };
};
