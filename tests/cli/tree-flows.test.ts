// Contract: /tree navigation, /fork, and /clone flows through the fake
// session/TUI seams, including the exclusive tree-operation guard, the
// compaction refusal, summary dialog outcomes, and fork/clone activation
// failure cleanup (spec stories 24-44, 53-69).
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  InMemorySession,
  JsonlSessionStore,
} from "../../dist/sessions/store.js";
import {
  applyTreeLabel,
  cloneCurrentSession,
  DoubleEscapeTracker,
  doubleEscapeEligible,
  doubleEscapeTriggered,
  forkSessionAt,
  hasTreeEntries,
  listForkMessages,
  navigateTreeSelection,
  TreeOperationGuard,
  TREE_COMPACTION_WAIT_MESSAGE,
  type TreeNavigationDeps,
} from "../../dist/cli/tree-flows.js";
import { saveTreeFilterMode } from "../../dist/config/write.js";

function branchedSession() {
  const session = new InMemorySession("s1", "/tmp/ws", "fake");
  const send = (text: string) => {
    session.appendMessage({
      role: "user",
      content: [{ type: "text", text }],
    });
    return session.getLeafId() as string;
  };
  const reply = (text: string) => {
    session.appendMessage({
      role: "assistant",
      content: [{ type: "text", text }],
    });
    return session.getLeafId() as string;
  };
  const u1 = send("first prompt\nwith second line");
  const a1 = reply("first reply");
  const u2 = send("second prompt on main");
  const a2 = reply("main reply");
  session.setLeafId(a1);
  const u3 = send("second prompt on alt branch");
  const a3 = reply("alt reply");
  session.setLeafId(a2);
  return { session, u1, a1, u2, a2, u3, a3 };
}

function navHarness(session: InMemorySession, overrides: any = {}) {
  const calls: string[] = [];
  const statuses: { message: string; isError: boolean }[] = [];
  const editor = { text: "" };
  const generatedRequests: any[] = [];
  const deps: TreeNavigationDeps = {
    session,
    report: (message, isError = false) => statuses.push({ message, isError }),
    abortActiveTurn: async () => {
      calls.push("abort");
    },
    isCompactionInProgress: () => false,
    chooseSummary: async () => {
      calls.push("choose");
      return "no-summary";
    },
    promptCustomInstructions: async () => {
      calls.push("prompt-custom");
      return "focus on logging";
    },
    generateSummary: async (request) => {
      calls.push("generate");
      generatedRequests.push(request);
      return {
        custom: Boolean(request.customInstructions),
        ...(request.customInstructions
          ? { customInstructions: request.customInstructions }
          : {}),
        fromLeafId: request.oldLeafId,
        targetId: request.newLeafId,
        commonAncestorId: null,
        summary: "goal was explored",
        appendInput: {
          summary: "goal was explored",
          targetId: request.newLeafId,
          fromLeafId: request.oldLeafId,
        },
      } as any;
    },
    afterNavigate: async () => {
      calls.push("after-navigate");
    },
    getEditorText: () => editor.text,
    setEditorText: (text) => {
      editor.text = text;
    },
    ...overrides,
  };
  return {
    deps,
    calls,
    statuses,
    editor,
    generatedRequests,
    messages: () => statuses.map((s) => s.message),
  };
}

test("hasTreeEntries ignores header and startup bookkeeping", () => {
  const session = new InMemorySession("s1", "/tmp/ws", "fake");
  assert.equal(hasTreeEntries(session.getEntries()), false);
  session.appendEvent?.({ type: "provider_selected", provider: "fake" });
  session.appendEvent?.({ type: "model_switched", provider: "fake" });
  assert.equal(hasTreeEntries(session.getEntries()), false);
  // A fresh /new session records goal/todo state before any conversation;
  // that bookkeeping alone still counts as an empty tree.
  session.appendEvent?.({ type: "goal_updated", goal: null });
  session.appendEvent?.({ type: "todos_updated", todos: [] });
  assert.equal(hasTreeEntries(session.getEntries()), false);
  session.appendMessage({
    role: "user",
    content: [{ type: "text", text: "hello" }],
  });
  assert.equal(hasTreeEntries(session.getEntries()), true);
});

test("listForkMessages covers abandoned branches oldest first with single-line excerpts", () => {
  const { session, u1, u2, u3 } = branchedSession();
  const items = listForkMessages(session.getEntries());
  assert.deepEqual(
    items.map((item) => item.entryId),
    [u1, u2, u3],
  );
  assert.equal(items[0].excerpt, "first prompt with second line");
  assert.equal(items[0].text, "first prompt\nwith second line");
  assert.ok(!items[0].excerpt.includes("\n"));

  const empty = new InMemorySession("s2", "/tmp/ws", "fake");
  empty.appendMessage({
    role: "user",
    content: [{ type: "text", text: "   " }],
  });
  empty.appendMessage({
    role: "user",
    content: [{ type: "text", text: "real prompt" }],
  });
  // Every user message is listed, including textless ones (spec story 53).
  const all = listForkMessages(empty.getEntries());
  assert.equal(all.length, 2);
  assert.equal(all[0].text, "   ");
  assert.equal(all[0].excerpt, "(no text)");
  assert.equal(all[1].text, "real prompt");
});

test("listForkMessages includes an image-only user message with a fallback excerpt", () => {
  const session = new InMemorySession("s-img", "/tmp/ws", "fake");
  session.appendMessage({
    role: "user",
    content: [{ type: "image", data: "aGVsbG8=", mime: "image/png" }] as any,
  });
  session.appendMessage({
    role: "user",
    content: [{ type: "text", text: "after image" }],
  });
  const items = listForkMessages(session.getEntries());
  assert.equal(items.length, 2);
  assert.equal(items[0].text, "");
  assert.equal(items[0].excerpt, "[image]");
  assert.equal(items[1].text, "after image");
});

test("applyTreeLabel sets and clears through the session label API", () => {
  const { session, u2 } = branchedSession();
  applyTreeLabel(session, u2, "bookmark");
  assert.equal(session.getLabel(u2), "bookmark");
  applyTreeLabel(session, u2, undefined);
  assert.equal(session.getLabel(u2), undefined);
});

test("saveTreeFilterMode persists sessions.treeFilterMode without touching other settings", () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-cfg-"));
  const path = join(dir, "config.json");
  writeFileSync(
    path,
    JSON.stringify({ ui: { theme: "dark" }, sessions: { enabled: true } }),
  );
  saveTreeFilterMode("user-only", path);
  const saved = JSON.parse(readFileSync(path, "utf8"));
  assert.equal(saved.sessions.treeFilterMode, "user-only");
  assert.equal(saved.sessions.enabled, true);
  assert.equal(saved.ui.theme, "dark");
});

test("navigating to a user message moves before it and prefills an empty editor", async () => {
  const { session, a1, u2, a2 } = branchedSession();
  const h = navHarness(session);
  const outcome = await navigateTreeSelection(h.deps, u2, {
    summarize: false,
  });
  assert.equal(outcome.status, "navigated");
  assert.equal(session.getLeafId(), a1);
  assert.equal(h.editor.text, "second prompt on main");
  assert.deepEqual(h.messages(), ["Navigated to selected point"]);
  assert.deepEqual(h.calls, ["abort", "after-navigate"]);

  // Prefill is suppressed when the editor already holds a draft.
  session.setLeafId(a2);
  const h2 = navHarness(session);
  h2.editor.text = "draft in progress";
  await navigateTreeSelection(h2.deps, u2, { summarize: false });
  assert.equal(session.getLeafId(), a1);
  assert.equal(h2.editor.text, "draft in progress");
});

test("navigating to a non-message entry moves the leaf to it with no prefill", async () => {
  const { session, a3 } = branchedSession();
  const h = navHarness(session);
  const outcome = await navigateTreeSelection(h.deps, a3, {
    summarize: false,
  });
  assert.equal(outcome.status, "navigated");
  assert.equal(session.getLeafId(), a3);
  assert.equal(h.editor.text, "");
  assert.deepEqual(h.messages(), ["Navigated to selected point"]);
});

test("navigating to a custom message targets its parent and prefills its text", async () => {
  const { session, a1 } = branchedSession();
  session.setLeafId(a1);
  const custom = session.appendEvent?.({
    type: "custom_message",
    content: "extension note",
  }) as any;
  const h = navHarness(session);
  const outcome = await navigateTreeSelection(h.deps, custom.id, {
    summarize: false,
  });
  assert.equal(outcome.status, "navigated");
  assert.equal(session.getLeafId(), a1);
  assert.equal(h.editor.text, "extension note");
});

test("selecting the current point reports already there and touches nothing", async () => {
  const { session, a2 } = branchedSession();
  const h = navHarness(session);
  const outcome = await navigateTreeSelection(h.deps, a2);
  assert.equal(outcome.status, "already-there");
  assert.equal(session.getLeafId(), a2);
  assert.deepEqual(h.messages(), ["Already at this point"]);
  assert.deepEqual(h.calls, []);
});

test("selecting the current-leaf user message still navigates before it", async () => {
  const { session, a1, u2 } = branchedSession();
  session.setLeafId(u2);
  const h = navHarness(session);
  const outcome = await navigateTreeSelection(h.deps, u2, {
    summarize: false,
  });
  assert.equal(outcome.status, "navigated");
  assert.equal(session.getLeafId(), a1);
  assert.equal(h.editor.text, "second prompt on main");
});

test("an unknown entry id is an error no-op", async () => {
  const { session, a2 } = branchedSession();
  const h = navHarness(session);
  const outcome = await navigateTreeSelection(h.deps, "missing-id", {
    summarize: false,
  });
  assert.equal(outcome.status, "unknown-entry");
  assert.equal(session.getLeafId(), a2);
  assert.equal(h.statuses.length, 1);
  assert.match(h.statuses[0].message, /unknown session entry: missing-id/);
  assert.equal(h.statuses[0].isError, true);
});

test("escaping the summary choice reopens the selector and leaves the leaf", async () => {
  const { session, u2, a2 } = branchedSession();
  const reopened: string[] = [];
  const h = navHarness(session, {
    chooseSummary: async () => {
      callsChoose();
      return undefined;
    },
  });
  function callsChoose() {
    h.calls.push("choose");
  }
  const outcome = await navigateTreeSelection(h.deps, u2, {
    reopenSelector: (id: string) => {
      reopened.push(id);
    },
  });
  assert.equal(outcome.status, "cancelled");
  assert.equal(session.getLeafId(), a2);
  assert.deepEqual(reopened, [u2]);
  assert.deepEqual(h.calls, ["choose"]);
  assert.deepEqual(h.messages(), []);
});

test("cancelling the custom prompt returns to the summary choice", async () => {
  const { session, a1, u2 } = branchedSession();
  const choices: ("custom" | "no-summary")[] = ["custom", "no-summary"];
  const h = navHarness(session, {
    chooseSummary: async () => {
      h.calls.push("choose");
      return choices.shift();
    },
    promptCustomInstructions: async () => {
      h.calls.push("prompt-custom");
      return undefined;
    },
  });
  const outcome = await navigateTreeSelection(h.deps, u2);
  assert.equal(outcome.status, "navigated");
  assert.equal(session.getLeafId(), a1);
  assert.deepEqual(h.calls, [
    "choose",
    "prompt-custom",
    "choose",
    "abort",
    "after-navigate",
  ]);
  assert.deepEqual(h.generatedRequests, []);
});

test("custom instructions are passed to the summarizer and the summary becomes the leaf", async () => {
  const { session, a1, u2 } = branchedSession();
  const h = navHarness(session, {
    chooseSummary: async () => {
      h.calls.push("choose");
      return "custom";
    },
  });
  const outcome = await navigateTreeSelection(h.deps, u2);
  assert.equal(outcome.status, "navigated");
  assert.equal(h.generatedRequests.length, 1);
  assert.equal(h.generatedRequests[0].customInstructions, "focus on logging");
  assert.equal(h.generatedRequests[0].newLeafId, a1);
  const leaf = session.getLeafEntry();
  assert.equal(leaf?.type, "branch_summary");
  assert.equal(leaf?.parentId, a1);
  assert.deepEqual(h.calls, [
    "choose",
    "prompt-custom",
    "abort",
    "generate",
    "after-navigate",
  ]);
  assert.deepEqual(h.messages(), ["Navigated to selected point"]);
  const context = session.getContextMessages();
  assert.ok(
    context.some((m) => JSON.stringify(m).includes("goal was explored")),
    "summary projects into the new branch context",
  );
});

test("skip-prompt setting and --no-summary both skip the dialog", async () => {
  const skipped = branchedSession();
  const h1 = navHarness(skipped.session);
  let outcome = await navigateTreeSelection(h1.deps, skipped.u2, {
    skipSummaryPrompt: true,
  });
  assert.equal(outcome.status, "navigated");
  assert.deepEqual(h1.calls, ["abort", "after-navigate"]);

  const forced = branchedSession();
  const h2 = navHarness(forced.session);
  outcome = await navigateTreeSelection(h2.deps, forced.u2, {
    summarize: true,
  });
  assert.equal(outcome.status, "navigated");
  assert.deepEqual(h2.calls, ["abort", "generate", "after-navigate"]);
});

test("summarizing a forward move along the same path appends nothing", async () => {
  const { session, a1, a2 } = branchedSession();
  session.setLeafId(a1);
  const h = navHarness(session);
  const outcome = await navigateTreeSelection(h.deps, a2, {
    summarize: true,
  });
  assert.equal(outcome.status, "navigated");
  assert.equal(session.getLeafId(), a2);
  assert.deepEqual(h.generatedRequests, []);
  assert.equal(session.getLeafEntry()?.type, "assistant_message");
});

test("a summary error leaves the leaf unchanged and shows the error", async () => {
  const { session, u2, a2 } = branchedSession();
  const h = navHarness(session, {
    generateSummary: async () => {
      h.calls.push("generate");
      return {
        custom: false,
        fromLeafId: a2,
        targetId: null,
        commonAncestorId: null,
        error: "No model available for summarization",
      } as any;
    },
  });
  const outcome = await navigateTreeSelection(h.deps, u2, {
    summarize: true,
  });
  assert.equal(outcome.status, "summary-error");
  assert.equal(session.getLeafId(), a2);
  assert.deepEqual(h.messages(), ["No model available for summarization"]);
  assert.equal(h.statuses[0].isError, true);
  assert.ok(!h.calls.includes("after-navigate"));
});

test("aborting a branch summary reopens the selector at the same selection", async () => {
  const { session, u2, a2 } = branchedSession();
  const reopened: string[] = [];
  let controller: AbortController | undefined;
  let announceGenerate!: () => void;
  const generating = new Promise<void>((resolve) => {
    announceGenerate = resolve;
  });
  const h = navHarness(session, {
    armSummaryAbort: (ctl: AbortController) => {
      controller = ctl;
      h.calls.push("arm-abort");
      return () => {
        h.calls.push("disarm-abort");
      };
    },
    generateSummary: async (request: any) => {
      announceGenerate();
      return new Promise<any>((resolve) => {
        request.signal.addEventListener(
          "abort",
          () =>
            resolve({
              custom: false,
              fromLeafId: request.oldLeafId,
              targetId: request.newLeafId,
              commonAncestorId: null,
              aborted: true,
            }),
          { once: true },
        );
      });
    },
  });
  const pending = navigateTreeSelection(h.deps, u2, {
    summarize: true,
    reopenSelector: (id: string) => {
      reopened.push(id);
    },
  });
  await generating;
  controller?.abort();
  const outcome = await pending;
  assert.equal(outcome.status, "summary-aborted");
  assert.equal(session.getLeafId(), a2);
  assert.deepEqual(h.messages(), ["Branch summarization cancelled"]);
  assert.deepEqual(reopened, [u2]);
  assert.ok(h.calls.includes("disarm-abort"));
  assert.ok(!h.calls.includes("after-navigate"));
});

test("navigation refuses while compaction is in progress, after aborting the turn", async () => {
  const { session, u2, a2 } = branchedSession();
  const h = navHarness(session, {
    isCompactionInProgress: () => true,
  });
  const outcome = await navigateTreeSelection(h.deps, u2, {
    summarize: false,
  });
  assert.equal(outcome.status, "compaction-in-progress");
  assert.equal(session.getLeafId(), a2);
  assert.deepEqual(h.calls, ["abort"]);
  assert.equal(h.statuses.length, 1);
  assert.match(h.statuses[0].message, /Wait for the current compaction/);
});

// Regression (spec story 32): while one tree operation holds the latch,
// navigation, fork, and clone attempts are refused with the wait message
// and leave leaf, session, files, and editor untouched.
test("tree operations are refused while the guard is held and work after release", async () => {
  const { session, u2, a2 } = branchedSession();
  const guard = new TreeOperationGuard();
  const token = guard.tryAcquire();
  assert.ok(token);

  const h = navHarness(session, { guard });
  h.editor.text = "draft";
  const navOutcome = await navigateTreeSelection(h.deps, u2, {
    summarize: false,
  });
  assert.equal(navOutcome.status, "busy");
  assert.equal(session.getLeafId(), a2);
  assert.equal(h.editor.text, "draft");
  assert.deepEqual(h.calls, [], "no abort, dialog, or generation runs");
  assert.deepEqual(h.messages(), [TREE_COMPACTION_WAIT_MESSAGE]);
  assert.equal(h.statuses[0].isError, true);

  guard.release(token);
  const after = await navigateTreeSelection(h.deps, u2, {
    summarize: false,
  });
  assert.equal(after.status, "navigated");
  assert.equal(guard.isActive(), false, "latch clears after success");
});

test("fork and clone are refused while the guard is held or compaction runs", async () => {
  const h = storeHarness();
  const { source, target } = seededStoreSession(h.store);
  await source.flush();
  h.setCurrent(source);
  const before = h.jsonlFiles();
  const guard = new TreeOperationGuard();
  const token = guard.tryAcquire();
  assert.ok(token);
  h.deps.guard = guard;

  const forkOutcome = await forkSessionAt(h.deps, target, "fork target");
  assert.equal(forkOutcome.status, "busy");
  const cloneOutcome = await cloneCurrentSession(h.deps);
  assert.equal(cloneOutcome.status, "busy");
  assert.equal(h.current(), source);
  assert.deepEqual(h.calls, [], "activation never runs while busy");
  assert.deepEqual(h.jsonlFiles(), before, "no session file is created");
  assert.ok(
    h.statuses.every((s) => s.message === TREE_COMPACTION_WAIT_MESSAGE),
  );

  guard.release(token);
  h.deps.isCompactionInProgress = () => true;
  const compactClone = await cloneCurrentSession(h.deps);
  assert.equal(compactClone.status, "busy");
  assert.equal(h.current(), source);
  assert.deepEqual(h.jsonlFiles(), before);
  delete h.deps.isCompactionInProgress;

  const cloned = await cloneCurrentSession(h.deps);
  assert.equal(cloned.status, "switched");
  assert.equal(guard.isActive(), false, "latch clears after clone success");
  h.current().releaseLock?.();
  source.releaseLock?.();
});

test("reopening the selector after cancel or abort is not refused by the latch", async () => {
  const { session, u2, a1 } = branchedSession();
  const guard = new TreeOperationGuard();

  // Cancel at the summary choice: the reopened selector navigates directly.
  const cancelled = navHarness(session, {
    guard,
    chooseSummary: async () => undefined,
  });
  let reopenOutcome: any;
  const outcome = await navigateTreeSelection(cancelled.deps, u2, {
    reopenSelector: async () => {
      const reopened = navHarness(session, { guard });
      reopenOutcome = await navigateTreeSelection(reopened.deps, u2, {
        summarize: false,
      });
    },
  });
  assert.equal(outcome.status, "cancelled");
  assert.equal(reopenOutcome.status, "navigated");
  assert.equal(session.getLeafId(), a1);
  assert.equal(guard.isActive(), false, "latch is free after cancel + reopen");

  // Abort during summarization likewise releases before reopening.
  session.setLeafId(
    session
      .getEntries()
      .find((e: any) => e.type === "assistant_message" && e.parentId === u2)
      ?.id as string,
  );
  const aborted = navHarness(session, {
    guard,
    generateSummary: async () => ({
      custom: false,
      fromLeafId: session.getLeafId(),
      targetId: a1,
      commonAncestorId: null,
      aborted: true,
    }),
  });
  let reopenAfterAbort: any;
  const abortOutcome = await navigateTreeSelection(aborted.deps, u2, {
    summarize: true,
    reopenSelector: async () => {
      const reopened = navHarness(session, { guard });
      reopenAfterAbort = await navigateTreeSelection(reopened.deps, u2, {
        summarize: false,
      });
    },
  });
  assert.equal(abortOutcome.status, "summary-aborted");
  assert.equal(reopenAfterAbort.status, "navigated");
  assert.equal(guard.isActive(), false, "latch is free after abort + reopen");
});

test("the latch clears after a summary error and after fork activation failure", async () => {
  const { session, u2 } = branchedSession();
  const guard = new TreeOperationGuard();
  const failing = navHarness(session, {
    guard,
    generateSummary: async () =>
      ({
        custom: false,
        fromLeafId: session.getLeafId(),
        targetId: null,
        commonAncestorId: null,
        error: "No model available for summarization",
      }) as any,
  });
  const errorOutcome = await navigateTreeSelection(failing.deps, u2, {
    summarize: true,
  });
  assert.equal(errorOutcome.status, "summary-error");
  assert.equal(guard.isActive(), false, "latch clears after summary error");

  const h = storeHarness();
  const { source, target } = seededStoreSession(h.store);
  await source.flush();
  h.setCurrent(source);
  h.deps.guard = guard;
  h.deps.activate = async () => {
    throw new Error("activate boom");
  };
  const forkOutcome = await forkSessionAt(h.deps, target, "fork target");
  assert.equal(forkOutcome.status, "failed");
  assert.equal(
    guard.isActive(),
    false,
    "latch clears after activation failure",
  );
  assert.equal(h.current(), source);
  source.releaseLock?.();
});

function storeHarness() {
  const dir = mkdtempSync(join(tmpdir(), "atom-tree-flows-"));
  const store = new JsonlSessionStore({ rootDir: dir });
  let current: any;
  const calls: string[] = [];
  const statuses: { message: string; isError: boolean }[] = [];
  const editor = { text: "previous draft" };
  const deps: any = {
    getSession: () => current,
    fork: (source: any, entryId: string) => store.forkFrom(source, entryId),
    clone: (source: any) => store.cloneFrom(source),
    activate: async (next: any, editorText: string) => {
      calls.push(`activate:${editorText}`);
      current = next;
      editor.text = editorText;
    },
    report: (message: string, isError = false) =>
      statuses.push({ message, isError }),
  };
  const jsonlFiles = () =>
    readdirSync(dir).filter((name) => name.endsWith(".jsonl"));
  return {
    dir,
    store,
    deps,
    calls,
    statuses,
    editor,
    jsonlFiles,
    setCurrent: (session: any) => {
      current = session;
    },
    current: () => current,
  };
}

function seededStoreSession(store: JsonlSessionStore) {
  const source: any = store.create("/tmp/ws", "fake");
  source.appendMessage({
    role: "user",
    content: [{ type: "text", text: "keep me" }],
  });
  const first = source.getLeafId();
  source.appendMessage({
    role: "assistant",
    content: [{ type: "text", text: "reply" }],
  });
  source.appendMessage({
    role: "user",
    content: [{ type: "text", text: "fork target" }],
  });
  const target = source.getLeafId();
  return { source, first, target };
}

test("fork switches to a linked prefix session, prefills, and leaves the source untouched", async () => {
  const h = storeHarness();
  const { source, target } = seededStoreSession(h.store);
  await source.flush();
  h.setCurrent(source);
  const sourceEntries = source.getEntries().map((e: any) => e.id);
  const sourceLock = `${source.filePath}.lock`;
  assert.ok(existsSync(sourceLock));

  let lockHeldDuringActivate: boolean | undefined;
  const baseActivate = h.deps.activate;
  h.deps.activate = async (next: any, editorText: string) => {
    lockHeldDuringActivate = existsSync(sourceLock);
    await baseActivate(next, editorText);
  };

  const outcome = await forkSessionAt(h.deps, target, "fork target");
  assert.equal(outcome.status, "switched");
  const next = h.current();
  assert.notEqual(next.id, source.id);
  assert.equal(next.parentSession, source.id);
  assert.equal(next.messages.length, 2);
  assert.equal(h.editor.text, "fork target");
  assert.deepEqual(
    h.statuses.map((s) => s.message),
    ["Forked to new session"],
  );
  assert.equal(
    lockHeldDuringActivate,
    true,
    "source releases its lock only after activation",
  );
  assert.equal(existsSync(sourceLock), false);
  assert.deepEqual(
    source.getEntries().map((e: any) => e.id),
    sourceEntries,
    "source log is unchanged by the fork",
  );
  next.releaseLock?.();
});

test("forking before the first user message yields an empty linked session with prefill", async () => {
  const h = storeHarness();
  const { source, first } = seededStoreSession(h.store);
  await source.flush();
  h.setCurrent(source);
  // `first` is the first user message; fork before it.
  const firstUserId = source
    .getEntries()
    .find((e: any) => e.type === "user_message").id;
  assert.equal(firstUserId, first);
  const outcome = await forkSessionAt(h.deps, firstUserId, "keep me");
  assert.equal(outcome.status, "switched");
  const next = h.current();
  assert.equal(next.messages.length, 0);
  assert.equal(next.parentSession, source.id);
  assert.equal(h.editor.text, "keep me");
  next.releaseLock?.();
});

test("a failed fork keeps the source active, locked, and leaves no stray file", async () => {
  const h = storeHarness();
  const { source } = seededStoreSession(h.store);
  await source.flush();
  h.setCurrent(source);
  const before = h.jsonlFiles();
  const outcome = await forkSessionAt(h.deps, "no-such-entry", "text");
  assert.equal(outcome.status, "failed");
  assert.equal(h.current(), source);
  assert.deepEqual(h.calls, []);
  assert.equal(h.statuses.length, 1);
  assert.match(h.statuses[0].message, /fork failed:/);
  assert.equal(h.statuses[0].isError, true);
  assert.deepEqual(h.jsonlFiles(), before);
  assert.ok(existsSync(`${source.filePath}.lock`));
  source.releaseLock?.();
});

test("clone with no leaf reports nothing to clone and creates no file", async () => {
  const h = storeHarness();
  const source: any = h.store.create("/tmp/ws", "fake");
  h.setCurrent(source);
  const before = h.jsonlFiles();
  const outcome = await cloneCurrentSession(h.deps);
  assert.equal(outcome.status, "nothing-to-clone");
  assert.deepEqual(
    h.statuses.map((s) => s.message),
    ["Nothing to clone yet"],
  );
  assert.equal(h.current(), source);
  assert.deepEqual(h.jsonlFiles(), before);
  source.releaseLock?.();
});

test("clone copies the active path, clears the editor, and switches", async () => {
  const h = storeHarness();
  const { source } = seededStoreSession(h.store);
  await source.flush();
  h.setCurrent(source);
  const sourceEntries = source.getEntries().map((e: any) => e.id);
  const outcome = await cloneCurrentSession(h.deps);
  assert.equal(outcome.status, "switched");
  const next = h.current();
  assert.notEqual(next.id, source.id);
  assert.equal(next.parentSession, source.id);
  assert.equal(next.messages.length, 3);
  assert.equal(h.editor.text, "");
  assert.deepEqual(h.calls, ["activate:"]);
  assert.deepEqual(
    h.statuses.map((s) => s.message),
    ["Cloned to new session"],
  );
  assert.deepEqual(
    source.getEntries().map((e: any) => e.id),
    sourceEntries,
  );
  next.releaseLock?.();
});

test("a failed clone keeps the source active and locked", async () => {
  const h = storeHarness();
  const { source } = seededStoreSession(h.store);
  await source.flush();
  h.setCurrent(source);
  h.deps.clone = async () => {
    throw new Error("disk exploded");
  };
  const outcome = await cloneCurrentSession(h.deps);
  assert.equal(outcome.status, "failed");
  assert.equal(h.current(), source);
  assert.deepEqual(h.calls, []);
  assert.match(h.statuses[0].message, /clone failed: disk exploded/);
  assert.ok(existsSync(`${source.filePath}.lock`));
  source.releaseLock?.();
});

// Regression (ticket 09, spec story 69): when activation fails after the
// copy was created, the copy's file and lock are discarded and the source
// stays active and locked — no stray new session is left behind.
test("a clone whose activation fails leaves no stray file and keeps the source locked", async () => {
  const h = storeHarness();
  const { source } = seededStoreSession(h.store);
  await source.flush();
  h.setCurrent(source);
  const before = h.jsonlFiles();
  h.deps.activate = async () => {
    throw new Error("activate boom");
  };
  const outcome = await cloneCurrentSession(h.deps);
  assert.equal(outcome.status, "failed");
  assert.equal(h.current(), source);
  assert.match(h.statuses[0].message, /clone failed: activate boom/);
  assert.deepEqual(h.jsonlFiles(), before, "discarded clone file is removed");
  assert.ok(
    existsSync(`${source.filePath}.lock`),
    "source lock is retained on activation failure",
  );
  source.releaseLock?.();
});

test("a fork whose activation fails after switching still discards the copy and keeps the source locked", async () => {
  const h = storeHarness();
  const { source, target } = seededStoreSession(h.store);
  await source.flush();
  h.setCurrent(source);
  const before = h.jsonlFiles();
  h.deps.activate = async (next: any) => {
    h.setCurrent(next);
    throw new Error("activate boom");
  };
  const outcome = await forkSessionAt(h.deps, target, "fork target");
  assert.equal(outcome.status, "failed");
  assert.match(h.statuses[0].message, /fork failed: activate boom/);
  assert.deepEqual(h.jsonlFiles(), before, "discarded fork file is removed");
  assert.ok(
    existsSync(`${source.filePath}.lock`),
    "source lock is not released when activation fails",
  );
  source.releaseLock?.();
});

test("double-escape tracker fires only on a second press inside the window", () => {
  const tracker = new DoubleEscapeTracker();
  assert.equal(tracker.isArmed(), false);
  assert.equal(tracker.press(1_000), false);
  assert.equal(tracker.isArmed(), true);
  assert.equal(tracker.press(1_500), true, "500ms boundary still triggers");
  assert.equal(tracker.isArmed(), false, "firing disarms");

  assert.equal(tracker.press(2_000), false);
  assert.equal(tracker.press(2_501), false, "outside the window re-arms");
  assert.equal(tracker.press(3_001), true);

  tracker.press(4_000);
  tracker.reset();
  assert.equal(tracker.press(4_100), false, "reset by another key disarms");
});

test("doubleEscapeTriggered handles null and out-of-order timestamps", () => {
  assert.equal(doubleEscapeTriggered(null, 100), false);
  assert.equal(doubleEscapeTriggered(100, 100), true);
  assert.equal(doubleEscapeTriggered(100, 50), false);
  assert.equal(doubleEscapeTriggered(100, 601), false);
  assert.equal(doubleEscapeTriggered(100, 200, 50), false);
});

test("doubleEscapeEligible enforces action and guard conditions", () => {
  const base = {
    action: "tree",
    editorText: "",
    modalOpen: false,
    shellMode: false,
    activeTurn: false,
  };
  assert.equal(doubleEscapeEligible(base), true);
  assert.equal(doubleEscapeEligible({ ...base, action: "fork" }), true);
  assert.equal(doubleEscapeEligible({ ...base, action: "none" }), false);
  assert.equal(doubleEscapeEligible({ ...base, action: "bogus" }), false);
  assert.equal(doubleEscapeEligible({ ...base, editorText: "draft" }), false);
  assert.equal(
    doubleEscapeEligible({ ...base, editorText: "   " }),
    true,
    "whitespace-only editor counts as empty",
  );
  assert.equal(doubleEscapeEligible({ ...base, modalOpen: true }), false);
  assert.equal(doubleEscapeEligible({ ...base, shellMode: true }), false);
  assert.equal(doubleEscapeEligible({ ...base, activeTurn: true }), false);
});
