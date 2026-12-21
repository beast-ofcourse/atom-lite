import type { ImagePart, Message } from "../types.js";

export interface SessionEvent {
  type: string;
  timestamp: string;
  sessionId: string;
  seq: number;
  /** Stable tree-entry id. Assigned by the session store on append. */
  id?: string;
  /** Parent entry id in the session tree; null for a root entry. */
  parentId?: string | null;
  [key: string]: unknown;
}

export type SessionRole = "primary" | "subagent";

export function sessionRoleOf(value: unknown): SessionRole | undefined {
  return value === "primary" || value === "subagent" ? value : undefined;
}

/**
 * Versioned session header view. The persisted header fields (version,
 * createdAt, optional parentSession) ride on the `session_started` entry —
 * the header event every existing consumer already reads — so tree logs
 * keep the same one-line-per-entry shape as legacy logs. `session.header`
 * derives this view from that entry; legacy logs without a versioned
 * session_started have no header view.
 */
export interface SessionHeader {
  type: "session";
  version: number;
  id: string;
  timestamp: string;
  createdAt: string;
  workspace: string;
  provider: string;
  parentSession?: string;
  /** "subagent" marks a child session hidden from top-level listings. */
  role?: SessionRole;
  cwd?: string;
  [key: string]: unknown;
}

export const SESSION_HEADER_TYPE = "session";
export const SESSION_HEADER_VERSION = 1;
export const LABEL_ENTRY_TYPE = "label";
export const BRANCH_SUMMARY_ENTRY_TYPE = "branch_summary";

export function isSessionHeader(value: unknown): value is SessionHeader {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return (
    v.type === SESSION_HEADER_TYPE &&
    typeof v.version === "number" &&
    typeof v.id === "string"
  );
}

export function sessionHeaderTimestamp(header: SessionHeader): string {
  return typeof header.createdAt === "string"
    ? header.createdAt
    : String(header.timestamp ?? "");
}

/** Header view carried by a versioned `session_started` entry, if any. */
export function sessionHeaderFromStarted(
  entry: SessionEvent | undefined,
): SessionHeader | undefined {
  if (
    !entry ||
    entry.type !== "session_started" ||
    typeof entry.version !== "number"
  ) {
    return undefined;
  }
  const createdAt =
    typeof entry.createdAt === "string"
      ? entry.createdAt
      : String(entry.timestamp ?? "");
  const workspace = typeof entry.workspace === "string" ? entry.workspace : "";
  const role = sessionRoleOf(entry.role);
  return {
    type: SESSION_HEADER_TYPE,
    version: entry.version,
    id: entry.sessionId,
    timestamp: createdAt,
    createdAt,
    workspace,
    provider: typeof entry.provider === "string" ? entry.provider : "fake",
    cwd: workspace,
    ...(typeof entry.parentSession === "string" && entry.parentSession
      ? { parentSession: entry.parentSession }
      : {}),
    ...(role ? { role } : {}),
  };
}

export interface SessionSummary {
  id: string;
  workspace: string;
  provider: string;
  createdAt?: string;
  updatedAt?: string;
  eventCount?: number;
  filePath?: string;
  /** Derived title: first user message or the latest session_renamed title. */
  title?: string;
  /** Number of retained user, assistant, and tool messages. */
  messageCount?: number;
  /** Source session id when this session was forked or cloned from another. */
  parentSession?: string;
  /** Session role; "subagent" child sessions stay out of top-level lists. */
  role?: SessionRole;
  /** Combined title/content/workspace haystack used by session search. */
  searchText?: string;
  /** Matching excerpt, populated by searchSessions. */
  snippet?: string;
}

export function contentPartsText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part: any) => (part?.type === "text" ? String(part.text ?? "") : ""))
    .join("");
}

export function nowIso(): string {
  return new Date().toISOString();
}

function imageParts(value: unknown): ImagePart[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const parts = value.filter(
    (part): part is ImagePart =>
      !!part &&
      typeof part === "object" &&
      typeof part.data === "string" &&
      typeof part.mime === "string",
  );
  return parts.length > 0 ? parts : undefined;
}

export function messageToEvent(
  message: Message,
  sessionId: string,
  seq: number,
  tree?: { id?: string; parentId?: string | null },
): SessionEvent {
  const timestamp = nowIso();
  const treeFields = tree
    ? {
        ...(tree.id !== undefined ? { id: tree.id } : {}),
        parentId: tree.parentId ?? null,
      }
    : {};
  if (message.role === "user") {
    return {
      type: "user_message",
      timestamp,
      sessionId,
      seq,
      message,
      ...treeFields,
    };
  }
  if (message.role === "assistant") {
    return {
      type: "assistant_message",
      timestamp,
      sessionId,
      seq,
      message,
      ...treeFields,
    };
  }
  if (message.role === "system") {
    return {
      type: "system_message",
      timestamp,
      sessionId,
      seq,
      message,
      content: message.content,
      ...treeFields,
    };
  }
  if (message.role === "tool") {
    return {
      type: "tool_result",
      timestamp,
      sessionId,
      seq,
      toolCallId: message.toolCallId,
      name: message.name,
      content: message.content,
      images: imageParts(message.images),
      isError: message.isError,
      diff: Array.isArray(message.diff) ? message.diff : undefined,
      ...treeFields,
    };
  }
  return {
    type: "assistant_message",
    timestamp,
    sessionId,
    seq,
    message,
    ...treeFields,
  };
}

export function eventToMessage(event: SessionEvent): Message | null {
  if (event.type === "user_message") {
    if (event.message && typeof event.message === "object") {
      return event.message as Message;
    }
    return {
      role: "user",
      content: [{ type: "text", text: String(event.content ?? "") }],
    };
  }
  if (event.type === "system_message") {
    if (event.message && typeof event.message === "object") {
      const m = event.message as Message;
      if (m.role === "system") return m;
    }
    return {
      role: "system",
      content: String(event.content ?? ""),
    };
  }
  if (event.type === "assistant_message") {
    if (event.message && typeof event.message === "object") {
      return event.message as Message;
    }
    const toolCalls = Array.isArray(event.toolCalls)
      ? (event.toolCalls as any)
      : undefined;
    return {
      role: "assistant",
      content: event.content
        ? [{ type: "text", text: String(event.content) }]
        : undefined,
      toolCalls,
    };
  }
  if (event.type === "tool_result") {
    return {
      role: "tool",
      toolCallId: String(event.toolCallId ?? ""),
      name: String(event.name ?? ""),
      content: String(event.content ?? ""),
      images: imageParts(event.images),
      isError: event.isError === true,
      diff: Array.isArray(event.diff) ? (event.diff as string[]) : undefined,
    };
  }
  return null;
}

export function isMessage(value: unknown): value is Message {
  if (!value || typeof value !== "object") return false;
  const r = (value as any).role;
  return r === "system" || r === "user" || r === "assistant" || r === "tool";
}
