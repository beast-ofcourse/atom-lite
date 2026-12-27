import type { ToolDefinition, ToolCall, ImagePart } from "../types.js";
import type { WebConfig } from "../config/schema.js";
import type { ToolExposure } from "./exposure.js";
export type { ImagePart };
export type { ToolDefinition, ToolCall, ToolExposure };

export interface ToolResult {
  toolCallId: string;
  name: string;
  content: string;
  /** Optional image parts returned by tools (e.g. read on image files). */
  images?: ImagePart[];
  isError?: boolean;
  /** Tool requests the agent loop to end the current turn after recording this result. */
  endTurn?: boolean;
  /** Pre-computed line diff for write/edit, so the UI never re-reads files. */
  diff?: string[];
  /** Preserved extension result details for renderers and session state. */
  details?: unknown;
  structuredContent?: unknown;
  usage?: unknown;
}

export interface ToolSearchLoaded {
  name: string;
  description: string;
}

export interface ToolSearchSkipped {
  name: string;
  parameter: string;
}

export interface ToolSearchOutcome {
  loaded: ToolSearchLoaded[];
  skipped: ToolSearchSkipped[];
}

export type ToolSearch = (
  query: string,
  limit: number,
) => ToolSearchOutcome | Promise<ToolSearchOutcome>;

export interface McpServerMetadata {
  name: string;
  description?: string;
  /** Full `initialize.instructions` text from the server. */
  instructions?: string;
}

export interface Tool {
  definition: ToolDefinition;
  execute(call: ToolCall, ctx: ToolContext): Promise<ToolResult>;
  annotations?: Record<string, unknown>;
  exposure?: ToolExposure;
  mcpServer?: McpServerMetadata;
}

export interface ToolContext {
  workspace: string;
  signal: AbortSignal;
  maxBashTimeMs?: number;
  maxToolOutputBytes?: number;
  /** Web tool settings from user and project config. */
  web?: WebConfig;
  /** Shell settings from user config; applied by shell-running tools. */
  shell?: import("../security/process.js").ShellConfig;
  /** Formatter settings resolved from config; applied after write/edit. */
  formatter?: import("../config/schema.js").FormatterConfig;
  approvals?: import("../runtime/approvals.js").ApprovalContext;
  /** Current agent mode; plan blocks write/edit/bash. */
  mode?: "plan" | "yolo";
  /** When true, only the registered shell tool may run. */
  bashOnly?: boolean;
  /** Active persona permission policy, enforced before tool execution. */
  agentPermissions?: import("../agents/registry.js").AgentPermissionPolicy;
  /** Whether the selected model supports vision input. */
  supportsVision?: boolean;
  /** Interactive question bridge, if the client can render prompts. */
  questions?: import("../runtime/questions.js").QuestionContext;
  /** Background task manager, if available. */
  backgroundTasks?: import("../runtime/background-tasks.js").BackgroundTaskManager;
  /** Adopt a live foreground shell as a background job. */
  adoptForegroundShell?: import("../runtime/background-tasks.js").ForegroundShellHost["adopt"];
  /** Register a running foreground shell the client can hand off. */
  registerForegroundShell?: import("../runtime/background-tasks.js").ForegroundShellHost["registerForegroundShell"];
  /** Session goal, if available. */
  goal?: import("../runtime/goal.js").GoalStore;
  toolSearch?: ToolSearch;
  /** True when an independent goal reviewer is configured for this runtime. */
  goalReviewConfigured?: boolean;
  /** Called after a successful read so nearby project instructions can be discovered. */
  onReadPath?: (path: string) => void;
  /** Collected images from inner tool calls during a Code Mode run. */
  codeModeImages?: ImagePart[];
  /** Live output from a running command, forwarded to the UI. */
  onToolOutput?: (
    call: ToolCall,
    stream: "stdout" | "stderr",
    text: string,
  ) => void;
  /** Incremental diff lines from a running write/edit, forwarded to the UI. */
  onToolDiff?: (call: ToolCall, lines: string[]) => void;
  /**
   * Capture the immutable start context for a produced job at call time.
   * Forwarded to `BackgroundTaskManager.startProducedJob`.
   */
  captureProducerContext?: () => Record<string, unknown> | undefined;
  /** True when the user disabled the named tool via /tools. */
  isToolDisabled?: (name: string) => boolean;
}

export interface ToolRegistry {
  definitions(): ToolDefinition[];
  get(name: string): Tool | undefined;
}
