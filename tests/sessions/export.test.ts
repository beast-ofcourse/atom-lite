// Contract: one pure transcript renderer produces Markdown, JSON, and a
// self-contained, escaped HTML document; redaction applies to every format.
import { test } from "node:test";
import assert from "node:assert/strict";
import { renderTranscript } from "../../dist/sessions/export.js";

const secret = "sk-abcdefgh12345678";

function source() {
  return {
    id: "session-1",
    title: "Fix login <script>alert(1)</script>",
    workspace: "/work/project",
    provider: "stub",
    messages: [
      {
        role: "user" as const,
        content: [
          { type: "text" as const, text: `Please fix this. key=${secret}` },
        ],
      },
      {
        role: "assistant" as const,
        content: [
          { type: "text" as const, text: "Sure, **bold** and `<code>`." },
        ],
        thinking: "I should check the file <script>alert('t')</script>.",
        toolCalls: [
          {
            id: "call-1",
            name: "read",
            arguments: { path: "src/note.txt" },
          },
        ],
      },
      {
        role: "tool" as const,
        toolCallId: "call-1",
        name: "read",
        content:
          `<script>alert('tool')</script> and ${secret} ` + "x".repeat(4100),
        diff: ["+ added <tag>", "- removed", " context"],
        images: [{ data: "aGVsbG8=", mime: "image/png" }],
      },
      {
        role: "assistant" as const,
        content: [{ type: "text" as const, text: "Done." }],
      },
    ],
    events: [],
  };
}

test("markdown keeps the existing shape and redacts secrets by default", () => {
  const md = renderTranscript(source(), { format: "md" });
  assert.match(md, /^# Session session-1/);
  assert.match(md, /- Workspace: \/work\/project/);
  assert.match(md, /- Provider: stub/);
  assert.match(md, /- Messages: 4/);
  assert.match(md, /## Table of contents/);
  assert.match(md, /1\. Please fix this/);
  assert.match(md, /## Transcript/);
  assert.match(md, /### User/);
  assert.match(md, /\[REDACTED\]/);
  assert.equal(md.includes(secret), false);
  assert.match(md, /- `read` \{"path":"src\/note\.txt"\}/);
  assert.match(md, /### Tool result: read/);
  assert.match(md, /\n… \(truncated\)/);
});

test("markdown uses real newlines, not literal backslash-n escapes", () => {
  const md = renderTranscript(
    {
      id: "nl",
      workspace: "/w",
      provider: "p",
      messages: [
        {
          role: "user",
          content: [{ type: "text", text: "first line\nsecond line" }],
        },
        {
          role: "assistant",
          content: [{ type: "text", text: "reply" }],
        },
        {
          role: "tool",
          toolCallId: "c1",
          name: "read",
          content: "y".repeat(4100),
        },
      ],
    },
    { format: "md" },
  );
  assert.equal(md.includes("\\n"), false);
  assert.equal(md.startsWith("# Session nl\n\n"), true);
  assert.match(md, /\n1\. first line\n\n## Transcript/);
  assert.match(md, /\n… \(truncated\)\n```/);
  const lines = md.split("\n");
  assert.equal(lines.includes("## Transcript"), true);
  assert.equal(lines.includes("### Assistant"), true);
  assert.equal(
    lines.some((line) => line.startsWith("- Workspace: /w")),
    true,
  );
});

test("markdown redacts secrets in tool call arguments and metadata", () => {
  const md = renderTranscript(
    {
      id: "session-2",
      workspace: "/w/sk-abcdefgh12345678",
      provider: "stub",
      messages: [
        {
          role: "user",
          content: [{ type: "text", text: "go" }],
        },
        {
          role: "assistant",
          content: [{ type: "text", text: "checking" }],
          toolCalls: [
            {
              id: "c1",
              name: "read",
              arguments: {
                path: ".env",
                api_key: "sk-abcdefgh12345678",
                password: "hunter2",
              },
            },
          ],
        },
      ],
    },
    { format: "md" },
  );
  assert.equal(md.includes("sk-abcdefgh12345678"), false);
  assert.equal(md.includes("hunter2"), false);
  assert.match(md, /- `read` .*\[REDACTED\]/);
});

test("markdown with redact disabled keeps secrets", () => {
  const md = renderTranscript(source(), { format: "md", redact: false });
  assert.equal(md.includes(secret), true);
});

test("json keeps the existing payload shape and redacts inside the string", () => {
  const text = renderTranscript(source(), { format: "json" });
  const parsed = JSON.parse(text);
  assert.equal(parsed.version, 1);
  assert.equal(parsed.session.id, "session-1");
  assert.equal(parsed.session.messageCount, 4);
  assert.equal(Array.isArray(parsed.messages), true);
  assert.equal(Array.isArray(parsed.events), true);
  assert.equal(text.includes(secret), false);
  assert.match(text, /\[REDACTED\]/);
});

test("json redaction keeps the export parseable and redacts nested secrets", () => {
  const text = renderTranscript(
    {
      id: "json-redact",
      workspace: "/w",
      provider: "p",
      messages: [
        {
          role: "user",
          content: [{ type: "text", text: "check the config" }],
        },
        {
          role: "assistant",
          content: [{ type: "text", text: "checking" }],
          toolCalls: [
            {
              id: "c1",
              name: "read",
              arguments: { path: ".env", api_key: "hunter2" },
            },
          ],
        },
        {
          role: "tool",
          toolCallId: "c1",
          name: "read",
          content: "password: hunter2\nother line",
        },
      ],
    },
    { format: "json" },
  );
  assert.equal(text.includes("hunter2"), false);
  const parsed = JSON.parse(text);
  assert.equal(parsed.version, 1);
  assert.equal(parsed.messages.length, 3);
  assert.match(parsed.messages[2].content, /password: \[REDACTED\]/);
  assert.equal(parsed.messages[2].content.includes("other line"), true);
});

test("html is self-contained and includes every transcript element", () => {
  const html = renderTranscript(source(), { format: "html" });
  assert.match(html, /^<!doctype html>/);
  assert.match(html, /<meta charset="utf-8">/);
  assert.match(html, /<style>/);
  assert.equal(/<link[^>]+href=/i.test(html), false);
  assert.equal(/<script/i.test(html), false);
  assert.equal(/(?:src|href)=["']https?:\/\//i.test(html), false);
  assert.match(
    html,
    /<title>Fix login &lt;script&gt;alert\(1\)&lt;\/script&gt;<\/title>/,
  );
  assert.match(html, /Table of contents/);
  assert.match(html, /<a href="#turn-1">Please fix this\./);
  assert.match(html, /<strong>bold<\/strong>/);
  assert.match(html, /<details class="thinking">/);
  assert.match(html, /Tool call: read/);
  assert.match(html, /&quot;path&quot;: &quot;src\/note\.txt&quot;/);
  assert.match(html, /Tool result: read/);
  assert.match(html, /diff-add/);
  assert.match(html, /data:image\/png;base64,aGVsbG8=/);
  assert.match(html, /\[REDACTED\]/);
  assert.match(html, /… \(truncated\)/);
  assert.equal(html.includes(secret), false);
  assert.equal(html.includes("<script>alert"), false);
});

test("html escapes html in user, assistant, tool content and workspace", () => {
  const html = renderTranscript(
    {
      id: "s2",
      title: "t",
      workspace: "/work/<script>alert(0)</script>",
      provider: "p",
      messages: [
        {
          role: "user",
          content: [{ type: "text", text: "<img src=x onerror=alert(1)>" }],
        },
        {
          role: "assistant",
          content: [{ type: "text", text: "[click](javascript:alert(1))" }],
        },
      ],
      events: [],
    },
    { format: "html" },
  );
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(html, /\/work\/&lt;script&gt;alert\(0\)&lt;\/script&gt;/);
  assert.equal(html.includes("javascript:alert"), false);
  assert.equal(html.includes("<script>"), false);
});

test("html and markdown handle empty and unicode sessions", () => {
  const empty = renderTranscript(
    {
      id: "empty",
      workspace: "/w",
      provider: "p",
      messages: [],
      events: [],
    },
    { format: "html" },
  );
  assert.match(empty, /<title>Session empty<\/title>/);
  const unicode = renderTranscript(
    {
      id: "u",
      workspace: "/w",
      provider: "p",
      messages: [
        { role: "user", content: [{ type: "text", text: "你好 🚀 café" }] },
      ],
    },
    { format: "md" },
  );
  assert.match(unicode, /你好 🚀 café/);
});
