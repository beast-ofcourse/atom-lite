import type { Message } from "../types.js";
import type { SessionEvent } from "./events.js";
import { contentPartsText } from "./events.js";

function contentText(content: unknown): string {
  return contentPartsText(content);
}

/**
 * Render retained messages for the restored transcript. System messages are
 * omitted: they are prompt scaffolding, not conversation history.
 */
export function sessionHistoryLines(messages: Message[]): string[] {
  const lines: string[] = [];
  for (const message of messages) {
    if (message.role === "system") continue;
    if (message.role === "user") {
      const text = contentText(message.content).trim();
      if (text) lines.push(`> ${text}`);
      continue;
    }
    if (message.role === "assistant") {
      const text = contentText(message.content).trim();
      if (text) lines.push(text);
      for (const call of message.toolCalls ?? []) {
        const args = JSON.stringify(call.arguments ?? {});
        lines.push(`⚙ ${call.name} ${args}`);
      }
      continue;
    }
    if (message.role === "tool") {
      const text = message.content.trim();
      if (text) lines.push(`[${message.name}] ${text}`);
    }
  }
  return lines;
}

/** Workspace of the newest directory change, or the session's starting workspace. */
export function sessionWorkspaceFromEvents(
  events: SessionEvent[],
  fallback: string,
): string {
  let workspace = fallback;
  for (const event of events) {
    if (
      event.type === "session_directory_changed" &&
      typeof event.directory === "string" &&
      event.directory
    ) {
      workspace = event.directory;
    }
  }
  return workspace;
}

export interface SessionSelection {
  provider?: string;
  model?: string;
  variant?: string;
}

const SELECTION_EVENT_TYPES = new Set([
  "provider_selected",
  "model_switched",
  "variant_selected",
]);

/** Minimal event shape selection recovery reads. */
export interface SelectionEventLike {
  type?: string;
  provider?: unknown;
  model?: unknown;
  variant?: unknown;
}

/** Provider/model/variant last selected inside a session, newest event wins. */
export function sessionSelectionFromEvents(
  events: readonly SelectionEventLike[],
): SessionSelection {
  let provider: string | undefined;
  let model: string | undefined;
  let variant: string | undefined;
  for (const event of events) {
    if (event.type === "session_started" || event.type === "session") {
      provider = typeof event.provider === "string" ? event.provider : provider;
      continue;
    }
    if (
      typeof event.type !== "string" ||
      !SELECTION_EVENT_TYPES.has(event.type)
    )
      continue;
    if (typeof event.provider === "string") provider = event.provider;
    if (typeof event.model === "string") model = event.model;
    if (typeof event.variant === "string") variant = event.variant;
  }
  return variant === undefined
    ? { provider, model }
    : { provider, model, variant };
}

/**
 * A short offer to switch provider/model when a resumed session differs from
 * the currently active one.
 */
export function providerSwitchNotice(
  current: SessionSelection,
  saved: SessionSelection,
): string | undefined {
  const savedLabel = saved.provider
    ? `${saved.provider}${saved.model ? `/${saved.model}` : ""}`
    : saved.model;
  const currentLabel = current.provider
    ? `${current.provider}${current.model ? `/${current.model}` : ""}`
    : current.model;
  if (!savedLabel || !currentLabel) return undefined;
  if (
    saved.provider &&
    current.provider &&
    saved.provider !== current.provider
  ) {
    return `this session used ${savedLabel}; current provider is ${currentLabel}. Run /model or /provider to switch.`;
  }
  if (saved.model && current.model && saved.model !== current.model) {
    return `this session used ${savedLabel}; current model is ${currentLabel}. Run /model to switch.`;
  }
  if (saved.variant && current.variant && saved.variant !== current.variant) {
    return `this session used variant ${saved.variant}; current variant is ${current.variant}. Run /variants to switch.`;
  }
  return undefined;
}
