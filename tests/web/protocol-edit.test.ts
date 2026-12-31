// web protocol: edit-and-rerun and wire validation
// Reason: spec (.scratch/web-edit-rerun-voice-dictation) — editing the last
// prompt rewinds the last turn's files and history, then reruns the edited
// prompt; guards refuse without mutating anything.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { InMemorySession } from "../../dist/sessions/store.js";
import { parseClientMessage } from "../../dist/web/protocol.js";
import {
  buildRuntime,
  start,
  Client,
  historyMessages,
  GatedProvider,
  userTexts,
  fileWriterTool,
  gitWorkspace,
} from "./protocol-harness.ts";

test("editing the last prompt rewinds files and history, then reruns", async () => {
  const workspace = gitWorkspace();
  const built = buildRuntime(
    [
      { toolCalls: [{ id: "w1", name: "writefile", arguments: {} }] },
      { text: "done" },
      { text: "second answer" },
      { text: "third answer" },
    ],
    { workspace, tools: [fileWriterTool(workspace)] },
  );
  const server = await start(built);
  const client = new Client(server.wsUrl);
  try {
    await client.open();
    client.send({ type: "input", text: "first prompt" });
    await client.waitFor("turn_end");
    assert.equal(readFileSync(join(workspace, "file.txt"), "utf8"), "edited\n");

    client.send({ type: "edit_last_prompt", text: "corrected prompt" });
    await client.waitForNext("turn_end");
    assert.equal(
      readFileSync(join(workspace, "file.txt"), "utf8"),
      "original\n",
      "undone turn's file change is reverted",
    );
    assert.deepEqual(userTexts(built.session), ["corrected prompt"]);
    const changedList = client.messages.filter(
      (m) => m.type === "session_changed",
    );
    const changed = changedList.at(-1);
    assert.ok(changed, "truncated history is broadcast to all tabs");
    const histUsers = changed.history
      .filter((e: any) => e.type === "user_message")
      .map((e: any) => e.message.content[0].text);
    assert.deepEqual(
      histUsers,
      [],
      "broadcast history excludes the undone turn",
    );

    // A second edit targets the new last turn, not the discarded timeline.
    client.send({ type: "edit_last_prompt", text: "third prompt" });
    await client.waitForNext("turn_end");
    assert.deepEqual(userTexts(built.session), ["third prompt"]);
  } finally {
    client.close();
    await server.close();
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("edit_last_prompt refuses when the last turn cannot be rewound", async () => {
  const built = buildRuntime([{ text: "hi" }]);
  const server = await start(built);
  const client = new Client(server.wsUrl);
  try {
    await client.open();
    client.send({ type: "input", text: "keep this" });
    await client.waitFor("turn_end");
    (built.session as unknown as { undoStack?: unknown[] }).undoStack = [];
    client.send({ type: "edit_last_prompt", text: "changed" });
    const err = await client.waitForNext("error");
    assert.match(err.message, /cannot be rewound/);
    assert.deepEqual(userTexts(built.session), ["keep this"]);
  } finally {
    client.close();
    await server.close();
  }
});

test("edit_last_prompt refuses while a turn is running and for viewers", async () => {
  const provider = new GatedProvider();
  const built = buildRuntime([{ text: "never sent" }], { provider });
  const server = await start(built);
  const client = new Client(server.wsUrl);
  const viewer = new Client(server.wsUrl);
  try {
    await client.open();
    await viewer.open();
    client.send({ type: "input", text: "running prompt" });
    await client.waitFor("turn_start");

    client.send({ type: "edit_last_prompt", text: "too early" });
    const running = await client.waitForNext("error");
    assert.match(running.message, /while a turn is running/);

    viewer.send({ type: "edit_last_prompt", text: "viewer edit" });
    const denied = await viewer.waitForNext("error");
    assert.match(denied.message, /read-only viewer/);

    provider.open();
    await client.waitFor("turn_end");
    assert.deepEqual(userTexts(built.session), ["running prompt"]);
  } finally {
    client.close();
    viewer.close();
    await server.close();
  }
});

test("edit-and-rerun does not carry the original attachments", async () => {
  const workspace = gitWorkspace();
  const built = buildRuntime([{ text: "one" }, { text: "two" }], { workspace });
  const server = await start(built);
  const client = new Client(server.wsUrl);
  try {
    await client.open();
    client.send({
      type: "attach_file",
      id: "edit-attach",
      name: "note.txt",
      mime: "text/plain",
      data: Buffer.from("attached", "utf8").toString("base64"),
    });
    await client.waitFor("attachment");
    client.send({ type: "input", text: "with attachment" });
    await client.waitFor("turn_end");
    assert.match(userTexts(built.session)[0], /\[Attached local files\]/);

    client.send({ type: "edit_last_prompt", text: "without attachment" });
    await client.waitForNext("turn_end");
    assert.deepEqual(userTexts(built.session), ["without attachment"]);
  } finally {
    client.close();
    await server.close();
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("editing the last prompt preserves sibling branches on the active-branch log", async () => {
  const workspace = gitWorkspace();
  const session = new InMemorySession("web-branch", workspace, "fake");
  session.appendMessage({
    role: "user",
    content: [{ type: "text", text: "shared prompt" }],
  });
  session.appendMessage({
    role: "assistant",
    content: [{ type: "text", text: "shared answer" }],
  });
  const forkPoint = session.getEntries().at(-1);
  session.appendMessage({
    role: "user",
    content: [{ type: "text", text: "sibling prompt" }],
  });
  session.setLeafId(forkPoint.id);
  const built = buildRuntime([{ text: "done" }, { text: "rerun done" }], {
    workspace,
    session,
  });
  const server = await start(built);
  const client = new Client(server.wsUrl);
  try {
    await client.open();
    client.send({ type: "input", text: "first prompt" });
    await client.waitFor("turn_end");

    client.send({ type: "edit_last_prompt", text: "corrected prompt" });
    await client.waitForNext("turn_end");

    assert.deepEqual(userTexts(session), ["shared prompt", "corrected prompt"]);
    const entryTextsAll = session
      .getEntries()
      .map((e: any) => e.message?.content?.[0]?.text)
      .filter(Boolean);
    assert.ok(
      entryTextsAll.includes("sibling prompt"),
      "sibling branch survives the undo truncation",
    );
    assert.equal(
      entryTextsAll.includes("first prompt"),
      false,
      "undone turn is removed from the log, not just the projection",
    );
  } finally {
    client.close();
    await server.close();
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("a connecting client receives only the active branch as history", async () => {
  const workspace = gitWorkspace();
  const session = new InMemorySession("web-active-history", workspace, "fake");
  session.appendMessage({
    role: "user",
    content: [{ type: "text", text: "shared prompt" }],
  });
  session.appendMessage({
    role: "assistant",
    content: [{ type: "text", text: "shared answer" }],
  });
  const forkPoint = session.getEntries().at(-1);
  session.appendMessage({
    role: "user",
    content: [{ type: "text", text: "abandoned branch prompt" }],
  });
  session.appendMessage({
    role: "assistant",
    content: [{ type: "text", text: "abandoned branch answer" }],
  });
  session.setLeafId(forkPoint.id);
  const built = buildRuntime([], { workspace, session });
  const server = await start(built);
  const client = new Client(server.wsUrl);
  try {
    await client.open();
    const hello = await client.waitFor("hello");
    const texts = historyMessages(hello.history).map(
      (e: any) => e.message.content[0].text,
    );
    assert.deepEqual(texts, ["shared prompt", "shared answer"]);
  } finally {
    client.close();
    await server.close();
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("edit_last_prompt frames validate at the wire boundary", () => {
  assert.deepEqual(
    parseClientMessage(
      JSON.stringify({ type: "edit_last_prompt", text: "corrected" }),
    ),
    { message: { type: "edit_last_prompt", text: "corrected" } },
  );
  assert.deepEqual(
    parseClientMessage(JSON.stringify({ type: "edit_last_prompt", text: 7 })),
    { error: "edit_last_prompt text must be a string" },
  );
  assert.deepEqual(
    parseClientMessage(
      JSON.stringify({ type: "edit_last_prompt", text: "   " }),
    ),
    { error: "edit_last_prompt text must be a non-empty string" },
  );
});

test("export_session frames validate at the wire boundary", () => {
  assert.deepEqual(
    parseClientMessage(
      JSON.stringify({ type: "export_session", format: "md" }),
    ),
    { message: { type: "export_session", format: "md" } },
  );
  assert.deepEqual(
    parseClientMessage(
      JSON.stringify({ type: "export_session", format: "html" }),
    ),
    { message: { type: "export_session", format: "html" } },
  );
  assert.deepEqual(
    parseClientMessage(
      JSON.stringify({ type: "export_session", format: "pdf" }),
    ),
    { error: "unsupported export format: pdf (use md, or html)" },
  );
  assert.deepEqual(
    parseClientMessage(JSON.stringify({ type: "export_session" })),
    { error: "unsupported export format:  (use md, or html)" },
  );
});

test("provider frames validate at the wire boundary", () => {
  assert.deepEqual(
    parseClientMessage(JSON.stringify({ type: "list_providers" })),
    { message: { type: "list_providers" } },
  );
  assert.deepEqual(
    parseClientMessage(
      JSON.stringify({ type: "connect_provider", id: "subq", apiKey: " k " }),
    ),
    { message: { type: "connect_provider", id: "subq", apiKey: "k" } },
  );
  assert.deepEqual(
    parseClientMessage(
      JSON.stringify({ type: "connect_provider", id: "subq", apiKey: "" }),
    ),
    { message: { type: "connect_provider", id: "subq" } },
  );
  assert.deepEqual(
    parseClientMessage(JSON.stringify({ type: "connect_provider" })),
    { error: "connect_provider needs a provider id" },
  );
  assert.deepEqual(
    parseClientMessage(
      JSON.stringify({ type: "connect_provider", id: "subq", apiKey: 7 }),
    ),
    { error: "connect_provider apiKey must be a string" },
  );
});

test("steer and recall frames validate at the wire boundary", () => {
  assert.deepEqual(
    parseClientMessage(
      JSON.stringify({ type: "input", text: "x", steer: true }),
    ),
    { message: { type: "input", text: "x", steer: true } },
  );
  assert.deepEqual(
    parseClientMessage(
      JSON.stringify({ type: "input", text: "x", steer: "yes" }),
    ),
    { message: { type: "input", text: "x", steer: undefined } },
  );
  assert.deepEqual(
    parseClientMessage(JSON.stringify({ type: "recall_input" })),
    { message: { type: "recall_input", text: undefined } },
  );
  assert.deepEqual(
    parseClientMessage(JSON.stringify({ type: "recall_input", text: "a" })),
    { message: { type: "recall_input", text: "a" } },
  );
  assert.ok(
    "error" in
      parseClientMessage(JSON.stringify({ type: "recall_input", text: 7 })),
  );
});
