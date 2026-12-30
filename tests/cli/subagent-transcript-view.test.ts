// Contract: full-screen subagent child transcript renders the shared entry
// kinds, follows live updates, scrolls, switches workers, and stops the
// viewed worker through the shared control actions.
import { test } from "node:test";
import assert from "node:assert/strict";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { SubagentTranscriptView } from "../../dist/cli/subagent-transcript-view.js";
import { ansiTheme } from "../../dist/cli/theme.js";
import type { SubagentTranscript } from "../../dist/runtime/subagent-transcript.js";
import type { SubagentView } from "../../dist/runtime/subagent-view.js";

const views: SubagentView[] = [
  {
    id: "bg-1",
    title: "Refactor parser",
    agent: "worker",
    model: "cheap",
    status: "running",
    startedAt: Date.now() - 4000,
    elapsedMs: 4000,
  },
  {
    id: "bg-2",
    title: "Audit tests",
    agent: "reviewer",
    model: "strong",
    status: "completed",
    startedAt: Date.now() - 2000,
    elapsedMs: 1200,
    summary: "all green",
  },
];

function transcript(
  taskId: string,
  overrides: Partial<SubagentTranscript> = {},
): SubagentTranscript {
  return {
    taskId,
    childSessionId: `child-${taskId}`,
    status: "running",
    updatedAt: Date.now(),
    truncated: false,
    entries: [
      { id: "e1", kind: "user", text: "Inspect parser" },
      { id: "e2", kind: "assistant", text: "Looking at the parser" },
      { id: "e3", kind: "thinking", text: "plan the read" },
      {
        id: "e4",
        kind: "tool",
        toolCallId: "t1",
        name: "bash",
        args: { command: "echo hi" },
        status: "running",
        output: "live output\n",
      },
      { id: "e5", kind: "final", text: "Final answer" },
    ],
    ...overrides,
  };
}

function plainLines(view: SubagentTranscriptView, width = 100): string[] {
  return view.render(width).map(stripTerminalSequences);
}

test("renders prompt, assistant, thinking, tool, final, status bar, and hints", () => {
  const view = new SubagentTranscriptView({
    theme: ansiTheme,
    getRows: () => 20,
    getViews: () => views,
    getTranscript: () => transcript("bg-1"),
  });
  view.open("bg-1");
  const lines = plainLines(view);
  const output = lines.join("\n");
  assert.equal(lines.length, 20);
  assert.match(output, /▶ Inspect parser/);
  assert.match(output, /Looking at the parser/);
  assert.match(output, /Thinking: plan the read/);
  assert.match(output, /bash/);
  assert.match(output, /live output/);
  assert.match(output, /Final answer/);
  assert.match(output, /worker: Refactor parser/);
  assert.match(output, /cheap/);
  assert.match(output, /running/);
  assert.match(output, /1\/2/);
  assert.match(output, /follow:on/);
  assert.match(output, /s stop/);
  assert.match(output, /a all/);
  assert.match(output, /esc back/);
});

test("empty transcript shows an empty state and keeps the status bar", () => {
  const view = new SubagentTranscriptView({
    theme: ansiTheme,
    getRows: () => 12,
    getViews: () => views,
    getTranscript: () => transcript("bg-1", { entries: [], status: "running" }),
  });
  view.open("bg-1");
  const output = plainLines(view).join("\n");
  assert.match(output, /No subagent activity yet/);
  assert.match(output, /worker: Refactor parser/);
  assert.equal(view.render(100).length, 12);
});

test("live transcript updates render new text and tool results", () => {
  const live = transcript("bg-1");
  const view = new SubagentTranscriptView({
    theme: ansiTheme,
    getRows: () => 30,
    getViews: () => views,
    getTranscript: () => live,
  });
  view.open("bg-1");
  const updated: SubagentTranscript = transcript("bg-1", {
    entries: [
      live.entries[0],
      { id: "e2", kind: "assistant", text: "Looking at the parser now" },
      live.entries[2],
      {
        ...(live.entries[3] as any),
        status: "done",
        output: "live output\nmore output\n",
        content: "TOOL-RESULT-TEXT",
      },
      { id: "e5", kind: "final", text: "Final answer" },
    ],
  });
  view.setTranscript(updated);
  const output = plainLines(view).join("\n");
  assert.match(output, /Looking at the parser now/);
  assert.match(output, /1 lines · ctrl\+o or click to expand/);

  view.handleKey("\x0f");
  assert.match(plainLines(view).join("\n"), /TOOL-RESULT-TEXT/);
});

test("tail-shifted tool output updates live and notices show in the footer", () => {
  const initial = transcript("bg-1", {
    entries: [
      {
        id: "e4",
        kind: "tool",
        toolCallId: "t1",
        name: "bash",
        args: { command: "tail -f log" },
        status: "running",
        output: Array.from({ length: 9 }, (_, i) => `line-${i + 1}`).join("\n"),
      },
    ],
  });
  const view = new SubagentTranscriptView({
    theme: ansiTheme,
    getRows: () => 30,
    getViews: () => views,
    getTranscript: () => initial,
  });
  view.open("bg-1");
  view.handleKey("\x0f");
  assert.doesNotMatch(plainLines(view).join("\n"), /line-10/);
  assert.match(plainLines(view).join("\n"), /line-2/);

  view.setTranscript(
    transcript("bg-1", {
      entries: [
        {
          ...initial.entries[0],
          output: Array.from({ length: 9 }, (_, i) => `line-${i + 2}`).join(
            "\n",
          ),
        },
      ],
    }),
  );
  const output = plainLines(view).join("\n");
  assert.match(output, /line-10/);
  assert.doesNotMatch(output, /line-1(?!0)/);

  view.setNotice("stopped subagent bg-1");
  assert.match(plainLines(view).join("\n"), /stopped subagent bg-1/);
});

test("scrolls, toggles follow, and auto-follows new content", () => {
  const entries = Array.from({ length: 20 }, (_, index) => ({
    id: `e${index}`,
    kind: "assistant" as const,
    text: `assistant line ${index}`,
  }));
  const view = new SubagentTranscriptView({
    theme: ansiTheme,
    getRows: () => 10,
    getViews: () => views,
    getTranscript: () => transcript("bg-1", { entries }),
  });
  view.open("bg-1");
  view.render(80);
  const bottom = view.currentScrollTop;
  assert.ok(bottom > 0, `expected scrollable content, got ${bottom}`);
  assert.equal(view.follow, true);

  view.handleKey("\x1b[A");
  assert.equal(view.follow, false);
  const scrolled = view.currentScrollTop;
  assert.ok(scrolled < bottom);

  view.handleKey("f");
  assert.equal(view.follow, true);
  view.render(80);
  assert.equal(view.currentScrollTop, bottom);

  view.handleKey("\x1b[H");
  view.render(80);
  assert.equal(view.currentScrollTop, 0);
  assert.equal(view.follow, false);
  const visible = plainLines(view, 80).join("\n");
  assert.match(visible, /assistant line 0/);

  view.handleKey("\x1b[B");
  view.render(80);
  assert.equal(view.currentScrollTop, 1);
});

test("mouse wheel scrolls the transcript and breaks follow", () => {
  const entries = Array.from({ length: 20 }, (_, index) => ({
    id: `e${index}`,
    kind: "assistant" as const,
    text: `assistant line ${index}`,
  }));
  const view = new SubagentTranscriptView({
    theme: ansiTheme,
    getRows: () => 10,
    getViews: () => views,
    getTranscript: () => transcript("bg-1", { entries }),
  });
  view.open("bg-1");
  view.render(80);
  const bottom = view.currentScrollTop;
  assert.ok(bottom > 0);

  const result = view.handleMouse({
    type: "wheel",
    button: "none",
    x: 1,
    y: 1,
    screenX: 1,
    screenY: 1,
    width: 80,
    height: 10,
    shift: false,
    alt: false,
    ctrl: false,
    wheelDelta: -3,
  });
  assert.equal(result?.handled, true);
  assert.equal(view.follow, false);
  assert.equal(view.currentScrollTop, bottom - 3);

  view.handleMouse({
    type: "wheel",
    button: "none",
    x: 1,
    y: 1,
    screenX: 1,
    screenY: 1,
    width: 80,
    height: 10,
    shift: false,
    alt: false,
    ctrl: false,
    wheelDelta: 1,
  });
  assert.equal(view.currentScrollTop, bottom - 2);
});

test("switches between subagents and stops only the viewed one", () => {
  const stopped: string[] = [];
  let allStops = 0;
  const notices: string[] = [];
  const transcripts: Record<string, SubagentTranscript> = {
    "bg-1": transcript("bg-1"),
    "bg-2": transcript("bg-2", {
      status: "completed",
      entries: [{ id: "e1", kind: "assistant", text: "WORKER-B-OUTPUT" }],
    }),
  };
  const view = new SubagentTranscriptView({
    theme: ansiTheme,
    getRows: () => 20,
    getViews: () => views,
    getTranscript: (id) => transcripts[id],
    stop: (id) => stopped.push(id),
    stopAll: () => allStops++,
    status: (message) => notices.push(message),
  });
  view.open("bg-1");
  view.handleKey("s");
  assert.deepEqual(stopped, ["bg-1"]);
  assert.match(notices[0], /bg-1/);

  view.handleKey("\x1b[C");
  assert.equal(view.activeTaskId, "bg-2");
  assert.match(plainLines(view).join("\n"), /WORKER-B-OUTPUT/);
  assert.match(plainLines(view).join("\n"), /2\/2/);

  view.handleKey("s");
  assert.deepEqual(stopped, ["bg-1"], "finished subagent is not stopped");

  view.handleKey("a");
  assert.equal(allStops, 1);
  assert.match(notices.at(-1) ?? "", /stopped 1 subagent/);
});

test("escape and ctrl+c close the view and pass the active task id to onClose", () => {
  const closed: Array<string | undefined> = [];
  const view = new SubagentTranscriptView({
    theme: ansiTheme,
    getRows: () => 12,
    getViews: () => views,
    getTranscript: (id) => transcript(id),
    onClose: (taskId) => closed.push(taskId),
  });
  view.open("bg-1");
  view.handleKey("\x1b");
  assert.equal(view.isOpen, false);
  assert.deepEqual(closed, ["bg-1"]);
  assert.deepEqual(view.render(80), []);

  view.open("bg-2");
  view.handleKey("\x03");
  assert.equal(view.isOpen, false);
  assert.deepEqual(closed, ["bg-1", "bg-2"]);
});

test("ctrl+o toggles tool expansion and theme changes rebuild entries", () => {
  const view = new SubagentTranscriptView({
    theme: ansiTheme,
    getRows: () => 30,
    getViews: () => views,
    getTranscript: () => transcript("bg-1"),
  });
  view.open("bg-1");
  const before = view.render(100).length;
  view.handleKey("\x0f");
  const after = view.render(100).length;
  assert.equal(before, 30);
  assert.equal(after, 30);
  view.setTheme(ansiTheme);
  assert.match(plainLines(view).join("\n"), /Inspect parser/);
});

test("truncated marker renders", () => {
  const view = new SubagentTranscriptView({
    theme: ansiTheme,
    getRows: () => 12,
    getViews: () => views,
    getTranscript: () =>
      transcript("bg-1", {
        truncated: true,
        entries: [
          { id: "truncated", kind: "truncated", dropped: 7 },
          { id: "e1", kind: "assistant", text: "newest text" },
        ],
      }),
  });
  view.open("bg-1");
  assert.match(plainLines(view).join("\n"), /7 earlier entries truncated/);
});

test("incremental updates with many entries keep the latest text without rebuilding", () => {
  const entries: any[] = [{ id: "e1", kind: "user", text: "prompt" }];
  for (let i = 0; i < 199; i++) {
    entries.push({ id: `a${i}`, kind: "assistant", text: `line ${i}` });
  }
  const live = transcript("bg-1", { entries });
  const view = new SubagentTranscriptView({
    theme: ansiTheme,
    getRows: () => 20,
    getViews: () => views,
    getTranscript: () => live,
  });
  view.open("bg-1");
  const updated = transcript("bg-1", {
    entries: [
      ...entries.slice(0, -1),
      { id: "a198", kind: "assistant", text: "line 198 updated" },
      { id: "e-final", kind: "final", text: "all done" },
    ],
  });
  view.setTranscript(updated);
  const output = plainLines(view).join("\n");
  assert.match(output, /line 198 updated/);
  assert.match(output, /all done/);
});

test("incremental updates do not scan unchanged entries", () => {
  const baseEntries: any[] = [{ id: "e0", kind: "user", text: "prompt" }];
  for (let i = 1; i < 200; i++) {
    baseEntries.push({ id: `e${i}`, kind: "thinking", text: `step ${i}` });
  }
  const live = transcript("bg-1", { entries: baseEntries });
  const view = new SubagentTranscriptView({
    theme: ansiTheme,
    getRows: () => 20,
    getViews: () => views,
    getTranscript: () => live,
  });
  view.open("bg-1");
  const nextEntries = [
    ...baseEntries.slice(0, -1),
    { id: "e199", kind: "thinking", text: "step 199 updated" },
    { id: "e200", kind: "final", text: "all done" },
  ];
  let indexReads = 0;
  const proxied = new Proxy(nextEntries, {
    get(target, prop, receiver) {
      if (typeof prop === "string" && /^\d+$/.test(prop)) indexReads++;
      return Reflect.get(target, prop, receiver);
    },
  });
  view.setTranscript(
    transcript("bg-1", {
      entries: proxied as any,
      changedIds: ["e199", "e200"],
    }),
  );
  assert.ok(indexReads < 20, `entry index reads bounded: ${indexReads}`);
  const output = plainLines(view).join("\n");
  assert.match(output, /step 199 updated/);
  assert.match(output, /all done/);
});
