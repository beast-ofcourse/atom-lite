export const DEFAULT_TRANSCRIPT_LIMITS = {
  maxEntries: 200,
  maxChars: 64_000,
  maxEntryChars: 16_000,
  maxToolOutputChars: 8_000,
};

export function boundHead(text, max) {
  const value = String(text ?? "");
  return value.length <= max
    ? value
    : `${value.slice(0, Math.max(0, max - 1))}…`;
}

export function boundTail(text, max) {
  const value = String(text ?? "");
  return value.length <= max ? value : value.slice(value.length - max);
}

export function boundDiff(lines, maxChars) {
  const kept = [];
  let total = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    const size = String(lines[i] ?? "").length + 1;
    if (kept.length > 0 && total + size > maxChars) break;
    kept.unshift(lines[i]);
    total += size;
  }
  return kept;
}

export function boundEvent(event, limits = DEFAULT_TRANSCRIPT_LIMITS) {
  switch (event.type) {
    case "assistant_delta":
    case "assistant_text":
      return {
        ...event,
        text: boundHead(event.text, limits.maxEntryChars),
      };
    case "thinking_delta":
      return {
        ...event,
        text: boundHead(event.text, limits.maxEntryChars / 2),
      };
    case "tool_output":
      return {
        ...event,
        text: boundTail(event.text, limits.maxToolOutputChars),
      };
    case "tool_diff":
      return {
        ...event,
        lines: boundDiff(event.lines ?? [], limits.maxToolOutputChars),
      };
    case "tool_result":
      return {
        ...event,
        ...(event.content !== undefined
          ? {
              content: boundHead(event.content, limits.maxToolOutputChars),
            }
          : {}),
        ...(event.diff
          ? { diff: boundDiff(event.diff, limits.maxToolOutputChars) }
          : {}),
      };
    default:
      return event;
  }
}

export function entryChars(entry) {
  switch (entry.kind) {
    case "user":
    case "assistant":
    case "thinking":
    case "final":
    case "error":
      return String(entry.text ?? "").length;
    case "tool":
      return (
        String(entry.name ?? "").length +
        String(entry.output ?? "").length +
        String(entry.content ?? "").length +
        (entry.diff ? entry.diff.join("\n").length : 0)
      );
    default:
      return 0;
  }
}

export function cloneEntry(entry) {
  if (entry.kind === "tool") {
    return {
      ...entry,
      args: { ...(entry.args ?? {}) },
      ...(entry.diff ? { diff: [...entry.diff] } : {}),
    };
  }
  return { ...entry };
}

export function boundEntries(entries, limits = DEFAULT_TRANSCRIPT_LIMITS) {
  const content = entries.filter((entry) => entry.kind !== "truncated");
  const existingDropped =
    entries.find((entry) => entry.kind === "truncated")?.dropped ?? 0;
  let dropped = existingDropped;
  const dropOldest = () => {
    if (content.shift()) dropped += 1;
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
      only.text = String(only.text ?? "").slice(0, limits.maxChars);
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

export function createTranscriptState(
  taskId,
  limits = DEFAULT_TRANSCRIPT_LIMITS,
) {
  const state = {
    taskId,
    childSessionId: undefined,
    status: undefined,
    updatedAt: Date.now(),
    entries: [],
    truncated: false,
    nextId: 0,
    tools: new Map(),
  };

  const newId = () => `e${++state.nextId}`;

  const push = (entry) => {
    const withId = { ...entry, id: newId() };
    state.entries.push(withId);
    if (withId.kind === "tool") state.tools.set(withId.toolCallId, withId);
    return withId;
  };

  const rebuildTools = () => {
    state.tools = new Map();
    for (const entry of state.entries) {
      if (entry.kind === "tool") state.tools.set(entry.toolCallId, entry);
    }
  };

  const enforce = () => {
    const bounded = boundEntries(state.entries, limits);
    state.entries = bounded.entries;
    state.truncated = bounded.truncated;
    rebuildTools();
  };

  const lastEntry = () => state.entries[state.entries.length - 1];

  const ensureTool = (toolCallId, name) => {
    const existing = state.tools.get(toolCallId);
    if (existing) return existing;
    return push({
      kind: "tool",
      toolCallId,
      name: name || "tool",
      args: {},
      status: "running",
      output: "",
    });
  };

  const applyEvent = (event) => {
    switch (event.type) {
      case "assistant_delta": {
        if (!event.text) return false;
        const last = lastEntry();
        if (last && last.kind === "assistant") {
          last.text = boundHead(
            (last.text ?? "") + event.text,
            limits.maxEntryChars,
          );
        } else {
          push({
            kind: "assistant",
            text: boundHead(event.text, limits.maxEntryChars),
          });
        }
        return true;
      }
      case "assistant_text": {
        const last = lastEntry();
        const text = boundHead(event.text, limits.maxEntryChars);
        if (last && last.kind === "assistant") last.text = text;
        else push({ kind: "assistant", text });
        return true;
      }
      case "thinking_delta": {
        if (!event.text) return false;
        const last = lastEntry();
        const max = limits.maxEntryChars / 2;
        if (last && last.kind === "thinking") {
          last.text = boundHead((last.text ?? "") + event.text, max);
        } else {
          push({ kind: "thinking", text: boundHead(event.text, max) });
        }
        return true;
      }
      case "tool_call": {
        const existing = state.tools.get(event.id);
        if (existing) {
          existing.name = event.name;
          existing.args = { ...(event.args ?? {}) };
        } else {
          push({
            kind: "tool",
            toolCallId: event.id,
            name: event.name,
            args: { ...(event.args ?? {}) },
            status: "running",
            output: "",
          });
        }
        return true;
      }
      case "tool_output": {
        if (!event.text) return false;
        const tool = ensureTool(event.toolCallId, event.name);
        tool.output = boundTail(
          (tool.output ?? "") + event.text,
          limits.maxToolOutputChars,
        );
        return true;
      }
      case "tool_diff": {
        if (!Array.isArray(event.lines) || event.lines.length === 0) {
          return false;
        }
        const tool = ensureTool(event.toolCallId, event.name);
        tool.diff = boundDiff(
          [...(tool.diff ?? []), ...event.lines],
          limits.maxToolOutputChars,
        );
        return true;
      }
      case "tool_result": {
        const tool = ensureTool(event.toolCallId, event.name);
        tool.name = event.name;
        tool.status = event.isError ? "error" : "done";
        tool.isError = event.isError ? true : undefined;
        tool.content = boundHead(
          event.content ?? "",
          limits.maxToolOutputChars,
        );
        if (event.diff) {
          tool.diff = boundDiff(event.diff, limits.maxToolOutputChars);
        }
        return true;
      }
      case "final": {
        if (!event.text) return false;
        const text = boundHead(event.text, limits.maxEntryChars);
        const last = lastEntry();
        if (last && last.kind === "assistant" && last.text === text) {
          return false;
        }
        push({ kind: "final", text });
        return true;
      }
      case "error": {
        push({
          kind: "error",
          text: boundHead(event.message, limits.maxEntryChars),
        });
        return true;
      }
      default:
        return false;
    }
  };

  const snapshot = (statusOverride) => {
    const status = statusOverride ?? state.status;
    return {
      taskId,
      ...(state.childSessionId ? { childSessionId: state.childSessionId } : {}),
      ...(status ? { status } : {}),
      updatedAt: state.updatedAt,
      entries: state.entries.map(cloneEntry),
      truncated: state.truncated,
    };
  };

  return {
    state,
    ensurePrompt(prompt, childSessionId) {
      if (childSessionId && !state.childSessionId) {
        state.childSessionId = childSessionId;
      }
      if (
        !state.entries.some((entry) => entry.kind === "user") &&
        prompt?.trim()
      ) {
        push({
          kind: "user",
          text: boundHead(prompt, limits.maxEntryChars),
        });
      }
      state.updatedAt = Date.now();
      enforce();
      return snapshot();
    },
    setStatus(status, childSessionId) {
      if (childSessionId && !state.childSessionId) {
        state.childSessionId = childSessionId;
      }
      state.status = status;
      state.updatedAt = Date.now();
    },
    setChildSessionId(childSessionId) {
      if (childSessionId) state.childSessionId = childSessionId;
    },
    recordEvent(event, childSessionId) {
      if (childSessionId) state.childSessionId = childSessionId;
      if (!applyEvent(event)) return false;
      state.updatedAt = Date.now();
      enforce();
      return true;
    },
    loadSnapshot(transcript) {
      state.childSessionId = transcript.childSessionId;
      state.status = transcript.status;
      state.updatedAt = transcript.updatedAt ?? Date.now();
      state.entries = Array.isArray(transcript.entries)
        ? transcript.entries.map(cloneEntry)
        : [];
      state.truncated = transcript.truncated === true;
      state.nextId = state.entries.reduce((max, entry) => {
        const match = /^e(\d+)$/.exec(entry.id ?? "");
        return match ? Math.max(max, Number(match[1])) : max;
      }, 0);
      enforce();
    },
    snapshot,
    enforce,
  };
}
