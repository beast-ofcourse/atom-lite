import { Marked } from "marked";
import type { ImagePart, Message } from "../types.js";
import type { SessionEvent } from "./events.js";
import { redactSecrets } from "../security/redaction.js";

export type TranscriptFormat = "md" | "json" | "html";

export const TRANSCRIPT_FORMATS: readonly TranscriptFormat[] = [
  "md",
  "json",
  "html",
];

export const TRANSCRIPT_TOOL_OUTPUT_LIMIT = 4000;

export interface TranscriptSource {
  id: string;
  title?: string;
  workspace: string;
  provider: string;
  messages: Message[];
  events?: SessionEvent[];
}

export interface TranscriptRenderOptions {
  format: TranscriptFormat;
  redact?: boolean;
  now?: Date;
}

const SECRET_PATTERNS = [
  /sk-[A-Za-z0-9_-]{8,}/g,
  /ghp_[A-Za-z0-9]{20,}/g,
  /gho_[A-Za-z0-9]{20,}/g,
  /github_pat_[A-Za-z0-9_]{20,}/g,
  /AKIA[0-9A-Z]{16}/g,
  /xox[baprs]-[A-Za-z0-9-]{10,}/g,
  /Bearer\s+[A-Za-z0-9._-]+/g,
];

export function redactTranscriptText(value: string, redact = true): string {
  if (!redact) return value;
  let out = value;
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, "[REDACTED]");
  }
  return redactSecrets(out);
}

export function transcriptMessageText(message: Message): string {
  const content = (message as { content?: unknown })?.content;
  if (Array.isArray(content)) {
    return content
      .map((part: { type?: unknown; text?: unknown }) =>
        part?.type === "text" ? String(part.text ?? "") : "",
      )
      .join("");
  }
  return typeof content === "string" ? content : "";
}

export function isTranscriptFormat(value: string): value is TranscriptFormat {
  return (TRANSCRIPT_FORMATS as readonly string[]).includes(value);
}

export function renderTranscript(
  source: TranscriptSource,
  options: TranscriptRenderOptions,
): string {
  const redact = options.redact !== false;
  const now = options.now ?? new Date();
  if (options.format === "json") return renderJson(source, redact);
  if (options.format === "html") return renderHtml(source, redact, now);
  return renderMarkdown(source, redact, now);
}

const SECRET_KEY_PATTERN =
  /^(?:api[_-]?key|token|secret|password|authorization)$/i;

function redactJsonValue(value: unknown): unknown {
  if (typeof value === "string") return redactTranscriptText(value, true);
  if (Array.isArray(value)) return value.map(redactJsonValue);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      if (
        SECRET_KEY_PATTERN.test(key) &&
        item !== null &&
        item !== undefined &&
        typeof item !== "object"
      ) {
        out[key] = "[REDACTED]";
      } else {
        out[key] = redactJsonValue(item);
      }
    }
    return out;
  }
  return value;
}

function renderJson(source: TranscriptSource, redact: boolean): string {
  const payload = {
    version: 1,
    session: {
      id: source.id,
      workspace: source.workspace,
      provider: source.provider,
      messageCount: source.messages.length,
    },
    messages: source.messages,
    events: source.events ?? [],
  };
  const rendered = redact ? redactJsonValue(payload) : payload;
  return JSON.stringify(rendered, null, 2) + "\n";
}

function renderMarkdown(
  source: TranscriptSource,
  redact: boolean,
  now: Date,
): string {
  const redactText = (value: string): string =>
    redactTranscriptText(value, redact);
  const lines: string[] = [];
  lines.push(`# Session ${redactText(source.id)}`);
  lines.push("");
  lines.push(`- Workspace: ${redactText(source.workspace)}`);
  lines.push(`- Provider: ${redactText(source.provider)}`);
  lines.push(`- Messages: ${source.messages.length}`);
  lines.push(`- Exported: ${now.toISOString()}`);
  lines.push("");
  lines.push("## Table of contents");
  lines.push("");
  let turn = 0;
  for (const message of source.messages) {
    if (message.role === "user") {
      turn++;
      const snippet = redactText(transcriptMessageText(message))
        .split("\n")[0]
        .slice(0, 80);
      lines.push(`${turn}. ${snippet || "(empty)"}`);
    }
  }
  lines.push("");
  lines.push("## Transcript");
  lines.push("");
  for (const message of source.messages) {
    if (message.role === "user") {
      lines.push("### User");
      lines.push("");
      lines.push(redactText(transcriptMessageText(message)));
      lines.push("");
    } else if (message.role === "assistant") {
      lines.push("### Assistant");
      lines.push("");
      const text = redactText(transcriptMessageText(message));
      if (text.trim()) lines.push(text);
      if (Array.isArray(message.toolCalls) && message.toolCalls.length) {
        lines.push("");
        lines.push("Tool calls:");
        for (const call of message.toolCalls) {
          lines.push(
            `- \`${redactText(call.name)}\` ${redactText(JSON.stringify(call.arguments ?? {}))}`,
          );
        }
      }
      lines.push("");
    } else if (message.role === "tool") {
      lines.push(`### Tool result: ${redactText(message.name)}`);
      lines.push("");
      const content = redactText(String(message.content ?? ""));
      const truncated =
        content.length > TRANSCRIPT_TOOL_OUTPUT_LIMIT
          ? content.slice(0, TRANSCRIPT_TOOL_OUTPUT_LIMIT) + "\n… (truncated)"
          : content;
      lines.push("```");
      lines.push(truncated);
      lines.push("```");
      lines.push("");
    }
  }
  return lines.join("\n");
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function isSafeMarkdownUrl(href: string): boolean {
  const value = href.trim();
  return /^(https?:|mailto:|#)/i.test(value);
}

const transcriptMarked = new Marked({
  gfm: true,
  breaks: false,
  renderer: {
    html({ text }) {
      return escapeHtml(text);
    },
    link(token) {
      if (!isSafeMarkdownUrl(String(token.href ?? ""))) {
        return this.parser.parseInline(token.tokens);
      }
      const title = token.title ? ` title="${escapeHtml(token.title)}"` : "";
      return `<a href="${escapeHtml(String(token.href))}"${title}>${this.parser.parseInline(token.tokens)}</a>`;
    },
    image(token) {
      return escapeHtml(String(token.text ?? ""));
    },
  },
});

function renderMarkdownHtml(text: string): string {
  return String(transcriptMarked.parse(text));
}

function renderImage(image: ImagePart): string {
  const mime = /^image\/[a-z0-9.+-]+$/i.test(image.mime)
    ? image.mime
    : "image/png";
  return `<img class="tool-image" alt="tool image" src="data:${escapeHtml(mime)};base64,${escapeHtml(image.data)}">`;
}

function renderToolResult(
  message: ToolMessage,
  redactText: (value: string) => string,
): string {
  const content = redactText(String(message.content ?? ""));
  const truncated =
    content.length > TRANSCRIPT_TOOL_OUTPUT_LIMIT
      ? content.slice(0, TRANSCRIPT_TOOL_OUTPUT_LIMIT) + "\n… (truncated)"
      : content;
  const parts: string[] = [];
  parts.push(
    `<details class="tool-result${message.isError ? " is-error" : ""}">`,
  );
  parts.push(
    `<summary>Tool result: ${escapeHtml(message.name)}${message.isError ? " (error)" : ""}</summary>`,
  );
  if (Array.isArray(message.diff) && message.diff.length > 0) {
    parts.push('<pre class="diff"><code>');
    for (const line of message.diff) {
      const raw = redactText(line);
      const className = raw.startsWith("+")
        ? "diff-add"
        : raw.startsWith("-")
          ? "diff-del"
          : "diff-context";
      parts.push(`<span class="${className}">${escapeHtml(raw)}</span>`);
    }
    parts.push("</code></pre>");
  }
  if (truncated) {
    parts.push(
      `<pre class="tool-output"><code>${escapeHtml(truncated)}</code></pre>`,
    );
  }
  for (const image of message.images ?? []) {
    parts.push(renderImage(image));
  }
  parts.push("</details>");
  return parts.join("\n");
}

function renderHtml(
  source: TranscriptSource,
  redact: boolean,
  now: Date,
): string {
  const redactText = (value: string): string =>
    redactTranscriptText(value, redact);
  const title = redactText(source.title?.trim() || `Session ${source.id}`);
  const toc: Array<{ anchor: string; label: string }> = [];
  const body: string[] = [];
  let turn = 0;
  for (const message of source.messages) {
    if (message.role === "user") {
      turn += 1;
      const anchor = `turn-${turn}`;
      const text = redactText(transcriptMessageText(message));
      const firstLine = text.split(/\r?\n/)[0].slice(0, 80);
      toc.push({ anchor, label: firstLine || "(empty)" });
      body.push(
        `<section class="message user" id="${anchor}">`,
        `<h2>User</h2>`,
        `<div class="user-text">${escapeHtml(text).replaceAll("\n", "<br>")}</div>`,
        `</section>`,
      );
    } else if (message.role === "assistant") {
      body.push(`<section class="message assistant">`, `<h2>Assistant</h2>`);
      const thinking = String(message.thinking ?? "").trim();
      if (thinking) {
        body.push(
          `<details class="thinking"><summary>Thinking</summary><pre><code>${escapeHtml(redactText(thinking))}</code></pre></details>`,
        );
      }
      const text = redactText(transcriptMessageText(message));
      if (text.trim()) {
        body.push(`<div class="markdown">${renderMarkdownHtml(text)}</div>`);
      }
      if (Array.isArray(message.toolCalls) && message.toolCalls.length) {
        for (const call of message.toolCalls) {
          const args = redactText(
            JSON.stringify(call.arguments ?? {}, null, 2),
          );
          body.push(
            `<details class="tool-call"><summary>Tool call: ${escapeHtml(call.name)}</summary><pre><code>${escapeHtml(args)}</code></pre></details>`,
          );
        }
      }
      body.push(`</section>`);
    } else if (message.role === "tool") {
      body.push(renderToolResult(message, redactText));
    }
  }
  const tocHtml =
    toc.length > 0
      ? `<nav class="toc"><h2>Table of contents</h2><ol>${toc
          .map(
            (entry) =>
              `<li><a href="#${entry.anchor}">${escapeHtml(entry.label)}</a></li>`,
          )
          .join("")}</ol></nav>`
      : "";
  return [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${escapeHtml(title)}</title>`,
    `<style>${HTML_STYLES}</style>`,
    "</head>",
    "<body>",
    `<header class="transcript-header">`,
    `<h1>${escapeHtml(title)}</h1>`,
    `<dl class="meta">`,
    `<dt>Session</dt><dd>${escapeHtml(redactText(source.id))}</dd>`,
    `<dt>Workspace</dt><dd>${escapeHtml(redactText(source.workspace))}</dd>`,
    `<dt>Provider</dt><dd>${escapeHtml(redactText(source.provider))}</dd>`,
    `<dt>Messages</dt><dd>${escapeHtml(String(source.messages.length))}</dd>`,
    `<dt>Exported</dt><dd>${escapeHtml(now.toISOString())}</dd>`,
    `</dl>`,
    `</header>`,
    tocHtml,
    `<main>`,
    ...body,
    `</main>`,
    "</body>",
    "</html>",
  ].join("\n");
}

type ToolMessage = Extract<Message, { role: "tool" }>;

const HTML_STYLES = `
:root { color-scheme: light dark; --bg: #ffffff; --fg: #1c1f23; --muted: #5b6470; --border: #d8dee6; --code-bg: #f4f6f8; --add-bg: #e6f6ea; --del-bg: #fbeaea; --add-fg: #146c2e; --del-fg: #9b1c1c; }
@media (prefers-color-scheme: dark) { :root { --bg: #14171a; --fg: #e6e9ed; --muted: #9aa4b2; --border: #2c3238; --code-bg: #1e2328; --add-bg: #12351d; --del-bg: #3d1a1a; --add-fg: #7ee2a0; --del-fg: #ff9c9c; } }
* { box-sizing: border-box; }
body { margin: 0; padding: 24px; background: var(--bg); color: var(--fg); font: 15px/1.55 system-ui, -apple-system, Segoe UI, Roboto, sans-serif; }
main, .transcript-header, .toc { max-width: 960px; margin: 0 auto; }
h1 { margin: 0 0 12px; font-size: 1.5rem; }
h2 { margin: 24px 0 8px; font-size: 1.05rem; text-transform: uppercase; letter-spacing: 0.04em; color: var(--muted); }
.meta { display: grid; grid-template-columns: max-content 1fr; gap: 2px 12px; margin: 0 0 20px; font-size: 13px; }
.meta dt { color: var(--muted); }
.meta dd { margin: 0; overflow-wrap: anywhere; }
.toc ol { padding-left: 22px; }
.toc a { color: inherit; }
.message { border-top: 1px solid var(--border); padding: 4px 0 12px; }
.message.user .user-text { white-space: normal; overflow-wrap: anywhere; }
.markdown pre, .tool-call pre, .tool-result pre, .thinking pre { overflow-x: auto; background: var(--code-bg); padding: 10px 12px; border-radius: 6px; font-size: 13px; }
.markdown code, .tool-output code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
.markdown :not(pre) > code { background: var(--code-bg); padding: 1px 4px; border-radius: 4px; }
details { margin: 8px 0; }
details > summary { cursor: pointer; color: var(--muted); }
.tool-result { border-left: 3px solid var(--border); padding-left: 10px; }
.tool-result.is-error { border-left-color: var(--del-fg); }
.diff span { display: block; white-space: pre; }
.diff-add { background: var(--add-bg); color: var(--add-fg); }
.diff-del { background: var(--del-bg); color: var(--del-fg); }
.tool-image { display: block; max-width: 100%; height: auto; margin: 10px 0; border: 1px solid var(--border); border-radius: 6px; }
@media print { body { padding: 0; } details { display: block; } details > summary { display: none; } }
`;
