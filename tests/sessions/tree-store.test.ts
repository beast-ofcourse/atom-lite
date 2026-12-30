// Session tree store (ticket 02): versioned header, stable entry ids/parent
// links, legacy deterministic compatibility, active-path projections, labels,
// branch summaries, navigation resolution, branch-scoped truncation, and
// listing/search/recovery coexistence over tree logs.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  InMemorySession,
  JsonlSessionStore,
} from "../../dist/sessions/store.js";
import { sessionSelectionFromEvents } from "../../dist/sessions/history.js";
import { getActivePath } from "../../dist/sessions/tree.js";

function user(text: string) {
  return { role: "user" as const, content: [{ type: "text" as const, text }] };
}
function assistant(text: string) {
  return {
    role: "assistant" as const,
    content: [{ type: "text" as const, text }],
  };
}
function texts(session: { messages: readonly any[] }): string[] {
  return session.messages.map((m) =>
    m.content?.[0]?.type === "text" ? m.content[0].text : m.role,
  );
}
function entryByText(session: any, text: string): any {
  const entry = session
    .getEntries()
    .find(
      (e: any) => e.message?.content?.[0]?.text === text || e.content === text,
    );
  assert.ok(entry, `entry with text ${JSON.stringify(text)} exists`);
  return entry;
}
function makeStore(): { dir: string; store: JsonlSessionStore } {
  const dir = mkdtempSync(join(tmpdir(), "atom-lite-tree-"));
  return { dir, store: new JsonlSessionStore({ rootDir: dir }) };
}
function rawLines(dir: string, id: string): any[] {
  return readFileSync(join(dir, `${id}.jsonl`), "utf8")
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));
}

test("new durable sessions persist a versioned header and stable entry ids/parents/seqs", async () => {
  const { dir, store } = makeStore();
  try {
    const created = store.create({
      workspace: "/w",
      provider: "fake",
      id: "h1",
    });
    created.appendMessage(user("hello tree"));
    created.appendMessage(assistant("hi"));
    await created.flush?.();

    const lines = rawLines(dir, "h1");
    // The versioned header fields ride on session_started, the header
    // event every consumer already reads; session.header is the view.
    const startedLine = lines[0];
    assert.equal(startedLine.type, "session_started");
    assert.equal(typeof startedLine.version, "number");
    assert.equal(startedLine.workspace, "/w");
    assert.equal(startedLine.provider, "fake");
    assert.equal(typeof startedLine.createdAt, "string");
    assert.equal(startedLine.parentSession, undefined);
    assert.equal(created.header?.type, "session");
    assert.equal(created.header?.version, startedLine.version);
    assert.equal(created.header?.id, "h1");
    assert.equal(created.header?.workspace, "/w");
    assert.equal(created.header?.provider, "fake");
    assert.equal(created.header?.createdAt, startedLine.createdAt);

    const entries = lines;
    assert.equal(entries[0].type, "session_started");
    assert.equal(entries[0].parentId, null);
    for (const entry of entries) {
      assert.equal(typeof entry.id, "string");
      assert.equal(entry.sessionId, "h1");
      assert.equal(typeof entry.seq, "number");
    }
    // Parent chain follows append order, seqs strictly increase.
    assert.equal(entries[1].parentId, entries[0].id);
    assert.equal(entries[2].parentId, entries[1].id);
    const seqs = entries.map((e) => e.seq);
    assert.deepEqual(
      seqs,
      [...seqs].sort((a, b) => a - b),
    );

    assert.equal(created.header?.parentSession, undefined);
    assert.equal(created.parentSession, undefined);

    const resumed = store.resume("h1");
    assert.ok(resumed);
    assert.deepEqual(
      resumed.getEntries().map((e) => e.id),
      entries.map((e) => e.id),
      "entry ids stable across reload",
    );
    assert.equal(resumed.getLeafId(), entries[entries.length - 1].id);
    resumed.releaseLock?.();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("legacy linear logs load unchanged with deterministic ids stable across loads", async () => {
  const { dir, store } = makeStore();
  try {
    const legacy = [
      {
        type: "session_started",
        timestamp: "2026-01-01T00:00:00.000Z",
        sessionId: "legacy1",
        seq: 1,
        workspace: "/w",
        provider: "fake",
      },
      {
        type: "user_message",
        timestamp: "2026-01-01T00:01:00.000Z",
        sessionId: "legacy1",
        seq: 2,
        message: user("first prompt"),
      },
      {
        type: "assistant_message",
        timestamp: "2026-01-01T00:02:00.000Z",
        sessionId: "legacy1",
        seq: 3,
        message: assistant("first answer"),
      },
    ];
    writeFileSync(
      join(dir, "legacy1.jsonl"),
      legacy.map((e) => JSON.stringify(e)).join("\n") + "\n",
    );

    const first = store.resume("legacy1");
    assert.ok(first);
    assert.deepEqual(texts(first), ["first prompt", "first answer"]);
    const firstIds = first.getEntries().map((e) => e.id);
    const firstParents = first.getEntries().map((e) => e.parentId);
    assert.equal(firstParents[0], null);
    assert.equal(firstParents[1], firstIds[0], "linear chain derived");
    assert.equal(firstParents[2], firstIds[1]);
    first.releaseLock?.();

    const second = store.resume("legacy1");
    assert.ok(second);
    assert.deepEqual(
      second.getEntries().map((e) => e.id),
      firstIds,
      "derived ids stable across two loads",
    );
    // Appending after a legacy load chains onto the derived last id.
    second.appendMessage(user("new branch point"));
    const appended = second.getEntries().at(-1);
    assert.equal(appended.parentId, firstIds[firstIds.length - 1]);
    await second.flush?.();
    second.releaseLock?.();

    const third = store.resume("legacy1");
    assert.ok(third);
    assert.deepEqual(texts(third), [
      "first prompt",
      "first answer",
      "new branch point",
    ]);
    // Legacy file was not rewritten merely to upgrade it: the original
    // three lines still carry no ids in the file itself.
    const lines = rawLines(dir, "legacy1");
    assert.equal(lines[0].id, undefined);
    assert.equal(lines[1].id, undefined);
    third.releaseLock?.();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("appending after leaf navigation branches; projections switch paths and reload picks last file entry", async () => {
  const { dir, store } = makeStore();
  try {
    const s = store.create({ workspace: "/w", provider: "fake", id: "b1" });
    s.appendMessage(user("root question"));
    s.appendMessage(assistant("main answer"));
    s.appendMessage(user("main followup"));
    await s.flush?.();

    const rootEntry = entryByText(s, "root question");
    s.setLeafId(rootEntry.id);
    assert.deepEqual(texts(s), ["root question"]);
    assert.equal(
      s.events.some((e) => e.type === "assistant_message"),
      false,
      "events project the active path only",
    );

    s.appendMessage(assistant("branch answer"));
    assert.deepEqual(texts(s), ["root question", "branch answer"]);
    const branchEntry = entryByText(s, "branch answer");
    assert.equal(branchEntry.parentId, rootEntry.id);

    // Both branches remain in the full entry log.
    const allTexts = s.getEntries().map((e) => e.message?.content?.[0]?.text);
    assert.ok(allTexts.includes("main answer"));
    assert.ok(allTexts.includes("branch answer"));

    // Navigating back restores the abandoned branch projection.
    const mainAnswer = entryByText(s, "main followup");
    s.setLeafId(mainAnswer.id);
    assert.deepEqual(texts(s), [
      "root question",
      "main answer",
      "main followup",
    ]);

    await s.flush?.();
    s.releaseLock?.();

    // Reload: leaf is the last entry in file order (the branch answer
    // append), regardless of where the runtime leaf was left.
    const resumed = store.resume("b1");
    assert.ok(resumed);
    assert.equal(resumed.getLeafId(), branchEntry.id);
    assert.deepEqual(texts(resumed), ["root question", "branch answer"]);
    resumed.releaseLock?.();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("children are oldest-first and orphan entries appear as roots", async () => {
  const { dir, store } = makeStore();
  try {
    const lines = [
      {
        type: "session_started",
        timestamp: "2026-01-01T00:00:00.000Z",
        sessionId: "orphan1",
        seq: 1,
        id: "started-1",
        parentId: null,
        workspace: "/w",
        provider: "fake",
      },
      {
        type: "user_message",
        timestamp: "2026-01-01T00:01:00.000Z",
        sessionId: "orphan1",
        seq: 2,
        id: "u1",
        parentId: "started-1",
        message: user("child one"),
      },
      {
        type: "user_message",
        timestamp: "2026-01-01T00:02:00.000Z",
        sessionId: "orphan1",
        seq: 3,
        id: "orphan-u",
        parentId: "missing-parent",
        message: user("orphaned prompt"),
      },
      {
        type: "user_message",
        timestamp: "2026-01-01T00:03:00.000Z",
        sessionId: "orphan1",
        seq: 4,
        id: "u2",
        parentId: "started-1",
        message: user("child two"),
      },
    ];
    writeFileSync(
      join(dir, "orphan1.jsonl"),
      lines.map((e) => JSON.stringify(e)).join("\n") + "\n",
    );

    const s = store.resume("orphan1");
    assert.ok(s);
    const children = s.getChildren("started-1");
    assert.deepEqual(
      children.map((e) => e.id),
      ["u1", "u2"],
      "children oldest first (file order)",
    );
    const tree = s.getTree();
    assert.deepEqual(
      tree.map((node) => node.entry.id),
      ["started-1", "orphan-u"],
      "orphan is an additional root, never dropped",
    );
    assert.deepEqual(
      tree[0].children.map((node) => node.entry.id),
      ["u1", "u2"],
    );
    // Reload leaf is the last file entry, on the main chain.
    assert.equal(s.getLeafId(), "u2");
    assert.deepEqual(texts(s), ["child two"]);
    s.releaseLock?.();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("labels set/clear/override latest-wins, advance the leaf, and stay out of messages/events", async () => {
  const { dir, store } = makeStore();
  try {
    const s = store.create({ workspace: "/w", provider: "fake", id: "lab1" });
    s.appendMessage(user("bookmark me"));
    s.appendMessage(assistant("answer"));
    await s.flush?.();

    const target = entryByText(s, "bookmark me");
    const labelEntry = s.setLabel(target.id, "checkpoint A");
    assert.equal(s.getLabel(target.id), "checkpoint A");
    assert.equal(labelEntry.parentId, s.getEntries().at(-2)?.id);
    assert.equal(s.getLeafId(), labelEntry.id, "label entry advances the leaf");
    assert.equal(
      s.events.some((e) => e.type === "label"),
      false,
      "labels hidden from events projection",
    );
    assert.deepEqual(texts(s), ["bookmark me", "answer"]);
    assert.equal(
      s
        .getContextMessages()
        .some((m: any) => JSON.stringify(m).includes("checkpoint A")),
      false,
      "labels hidden from model context",
    );

    // Appending after a label parents the new entry under the label entry.
    s.appendMessage(user("after label"));
    assert.equal(entryByText(s, "after label").parentId, labelEntry.id);

    // Override latest-wins, then clear with an empty value.
    s.setLabel(target.id, "checkpoint B");
    assert.equal(s.getLabel(target.id), "checkpoint B");
    assert.equal(s.getLabels().get(target.id), "checkpoint B");
    s.setLabel(target.id, "");
    assert.equal(s.getLabel(target.id), undefined);
    assert.equal(s.getLabels().has(target.id), false);

    s.setLabel(target.id, "final");
    await s.flush?.();
    s.releaseLock?.();

    const resumed = store.resume("lab1");
    assert.ok(resumed);
    assert.equal(resumed.getLabel(target.id), "final", "labels survive reload");
    const collect = (nodes: any[]): any[] =>
      nodes.flatMap((n) => [n, ...collect(n.children)]);
    const node = collect(resumed.getTree()).find(
      (n: any) => n.entry.id === target.id,
    );
    assert.equal(node.label, "final", "tree nodes carry resolved labels");
    assert.equal(typeof node.labelTimestamp, "string");
    resumed.releaseLock?.();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("branch summary attaches at the target and projects only on the new branch", async () => {
  const { dir, store } = makeStore();
  try {
    const s = store.create({ workspace: "/w", provider: "fake", id: "sum1" });
    s.appendMessage(user("shared start"));
    s.appendMessage(assistant("abandoned attempt"));
    s.appendMessage(user("abandoned followup"));
    await s.flush?.();
    const abandonedLeaf = entryByText(s, "abandoned followup");
    const shared = entryByText(s, "shared start");

    s.setLeafId(shared.id);
    const summary = s.appendBranchSummary({
      summary: "Tried the abandoned route; it failed because of X.",
      targetId: shared.id,
      fromLeafId: abandonedLeaf.id,
    });
    assert.equal(summary.type, "branch_summary");
    assert.equal(
      summary.parentId,
      shared.id,
      "parented at the navigation target",
    );
    assert.equal(summary.fromLeafId, abandonedLeaf.id);
    assert.equal(s.getLeafId(), summary.id, "summary becomes the leaf");
    assert.ok(
      s.events.some((e) => e.type === "branch_summary"),
      "summary projected into active events",
    );
    assert.deepEqual(texts(s), ["shared start"], "summary is not a message");
    const context = s.getContextMessages();
    assert.ok(
      context.some((m: any) => JSON.stringify(m).includes("abandoned route")),
      "summary projected into context as a marker",
    );

    s.appendMessage(user("new direction"));
    assert.equal(
      entryByText(s, "new direction").parentId,
      summary.id,
      "new work chains under the summary entry",
    );
    await s.flush?.();

    // Back on the abandoned branch the summary is absent everywhere.
    s.setLeafId(abandonedLeaf.id);
    assert.equal(
      s.events.some((e) => e.type === "branch_summary"),
      false,
    );
    assert.equal(
      s
        .getContextMessages()
        .some((m: any) => JSON.stringify(m).includes("abandoned route")),
      false,
    );
    assert.deepEqual(texts(s), [
      "shared start",
      "abandoned attempt",
      "abandoned followup",
    ]);
    s.releaseLock?.();

    const resumed = store.resume("sum1");
    assert.ok(resumed);
    assert.ok(
      resumed.getEntries().some((e) => e.type === "branch_summary"),
      "summary persists in the log",
    );
    resumed.releaseLock?.();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("branch summary at a non-current target projects only on the new branch", () => {
  const s = new InMemorySession("sum2", "/w", "fake");
  s.appendMessage(user("shared"));
  s.appendMessage(assistant("keep"));
  s.appendMessage(user("abandoned prompt"));
  s.appendMessage(assistant("abandoned answer"));
  const keep = entryByText(s, "keep");
  const abandonedLeaf = s.getLeafId();

  s.appendBranchSummary({
    summary: "Tried the abandoned route",
    targetId: keep.id,
    fromLeafId: abandonedLeaf,
  });

  assert.deepEqual(texts(s), ["shared", "keep"]);
  assert.equal(
    s.events.some((e) => e.message?.content?.[0]?.text === "abandoned answer"),
    false,
  );
  assert.ok(s.events.some((e) => e.type === "branch_summary"));
});

test("appendEvent with an explicit parent rebases the active projection", () => {
  const s = new InMemorySession("reparent", "/w", "fake");
  s.appendMessage(user("root"));
  s.appendMessage(assistant("main"));
  const root = entryByText(s, "root");

  s.appendEvent({
    type: "user_message",
    parentId: root.id,
    message: user("other branch"),
  });

  assert.deepEqual(texts(s), ["root", "other branch"]);
});

test("navigation target resolution mirrors pi: user/custom -> parent + text, others -> self", async () => {
  const s = new InMemorySession("nav1", "/w");
  s.appendMessage(user("editable prompt"));
  s.appendMessage(assistant("reply"));
  const userEntry = entryByText(s, "editable prompt");
  const assistantEntry = entryByText(s, "reply");

  const forUser = s.resolveNavigationTarget(userEntry.id);
  assert.equal(forUser?.newLeafId, userEntry.parentId);
  assert.equal(forUser?.editorText, "editable prompt");
  assert.equal(forUser?.isNoOp, false);

  const forAssistant = s.resolveNavigationTarget(assistantEntry.id);
  assert.equal(forAssistant?.newLeafId, assistantEntry.id);
  assert.equal(forAssistant?.editorText, undefined);
  assert.equal(forAssistant?.isNoOp, true, "already at the leaf is a no-op");

  // Selecting the current leaf when it is a user message still moves before it.
  s.setLeafId(userEntry.id);
  const atLeaf = s.resolveNavigationTarget(userEntry.id);
  assert.equal(atLeaf?.isNoOp, false);
  assert.equal(atLeaf?.newLeafId, userEntry.parentId);

  assert.equal(s.resolveNavigationTarget("no-such-entry"), undefined);
});

test("branch summary collection covers only entries between old leaf and common ancestor", async () => {
  const s = new InMemorySession("collect1", "/w");
  s.appendMessage(user("shared"));
  s.appendMessage(assistant("shared answer"));
  s.appendMessage(user("branch-only prompt"));
  s.appendMessage(assistant("branch-only answer"));
  const sharedAnswer = entryByText(s, "shared answer");
  const oldLeaf = s.getLeafId();

  const { entries, commonAncestorId } = s.collectBranchSummaryEntries(
    oldLeaf,
    sharedAnswer.id,
  );
  assert.equal(commonAncestorId, sharedAnswer.id);
  assert.deepEqual(
    entries.map((e) => e.message?.content?.[0]?.text),
    ["branch-only prompt", "branch-only answer"],
    "chronological entries left behind, selected user message included",
  );
});

test("truncate removes the active tail and its descendants, preserves siblings, and continues seq", async () => {
  const { dir, store } = makeStore();
  try {
    const s = store.create({ workspace: "/w", provider: "fake", id: "tr1" });
    s.appendMessage(user("keep one"));
    s.appendMessage(assistant("keep two"));
    const forkPoint = entryByText(s, "keep two");
    s.appendMessage(user("dropped tail user"));
    s.appendMessage(assistant("dropped tail answer"));
    const droppedLeaf = entryByText(s, "dropped tail answer");
    // A sibling branch off the fork point that must survive truncation.
    s.setLeafId(forkPoint.id);
    s.appendMessage(user("sibling branch user"));
    const sibling = entryByText(s, "sibling branch user");
    // Back on the doomed branch, add a descendant only reachable via the tail.
    s.setLeafId(droppedLeaf.id);
    s.appendMessage(user("tail descendant"));
    await s.flush?.();

    await s.truncateToMessageCount?.(2);
    assert.deepEqual(texts(s), ["keep one", "keep two"]);
    const remainingTexts = s
      .getEntries()
      .map((e) => e.message?.content?.[0]?.text)
      .filter(Boolean);
    assert.ok(
      remainingTexts.includes("sibling branch user"),
      "sibling branch preserved",
    );
    assert.equal(
      remainingTexts.includes("dropped tail user"),
      false,
      "active tail removed",
    );
    assert.equal(
      remainingTexts.includes("tail descendant"),
      false,
      "descendants of the removed tail removed",
    );
    assert.equal(s.getLeafId(), forkPoint.id);

    // Sequencing continues after the highest retained entry.
    const maxRetainedSeq = Math.max(
      ...s.getEntries().map((e) => e.seq as number),
    );
    s.appendMessage(user("after truncate"));
    const appended = s.getEntries().at(-1) as any;
    assert.ok(appended.seq > maxRetainedSeq, "seq monotonic after truncate");
    assert.equal(appended.parentId, forkPoint.id);
    const seqs = s.getEntries().map((e) => e.seq);
    assert.equal(new Set(seqs).size, seqs.length, "seqs unique");
    void sibling;
    await s.flush?.();
    s.releaseLock?.();

    const resumed = store.resume("tr1");
    assert.ok(resumed);
    const reloadedTexts = resumed
      .getEntries()
      .map((e) => e.message?.content?.[0]?.text)
      .filter(Boolean);
    assert.equal(reloadedTexts.includes("dropped tail user"), false);
    assert.equal(reloadedTexts.includes("tail descendant"), false);
    assert.ok(reloadedTexts.includes("sibling branch user"));
    assert.ok(reloadedTexts.includes("after truncate"));
    resumed.releaseLock?.();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("listing, title, rename, workspace and search stay session-wide over a tree log; message count follows the active branch", async () => {
  const { dir, store } = makeStore();
  try {
    const s = store.create({
      workspace: "/proj",
      provider: "fake",
      id: "list1",
    });
    s.appendMessage(user("deploy the api"));
    s.appendMessage(assistant("main answer"));
    const firstUser = entryByText(s, "deploy the api");
    // Abandoned branch with a searchable needle and a rename.
    s.appendMessage(user("abandoned needle quixotic"));
    s.appendEvent({ type: "session_renamed", title: "Branch title" });
    // Active branch (shorter) via a new append after navigation.
    s.setLeafId(firstUser.id);
    s.appendMessage(assistant("branch answer"));
    await s.flush?.();
    s.releaseLock?.();

    const [summary] = store.list("/proj");
    assert.ok(summary);
    assert.equal(summary.id, "list1");
    assert.equal(summary.workspace, "/proj");
    assert.equal(summary.provider, "fake");
    assert.equal(
      summary.title,
      "Branch title",
      "rename is session-wide even on an abandoned branch",
    );
    assert.equal(
      summary.messageCount,
      2,
      "message count reflects the active branch (user + branch answer)",
    );
    assert.match(
      summary.searchText ?? "",
      /quixotic/,
      "search covers abandoned branches",
    );
    assert.equal(summary.parentSession, undefined);
    assert.ok(existsSync(join(dir, "list1.jsonl")), "log exists under listing");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("compaction and provider selection project only from the active branch", async () => {
  const s = new InMemorySession("proj1", "/w");
  s.appendMessage(user("one"));
  s.appendEvent({
    type: "model_switched",
    provider: "openai",
    model: "gpt-branch-a",
  });
  s.appendEvent({
    type: "context_compacted",
    summary: "branch A summary",
    coveredCount: 1,
    keptCount: 0,
  });
  const firstUser = entryByText(s, "one");

  assert.equal(
    sessionSelectionFromEvents(s.events).model,
    "gpt-branch-a",
    "selection follows the active branch",
  );
  assert.ok(s.events.some((e) => e.type === "context_compacted"));

  // Navigate before the compaction/selection events: raw branch resumes.
  s.setLeafId(firstUser.id);
  assert.equal(sessionSelectionFromEvents(s.events).model, undefined);
  assert.equal(
    s.events.some((e) => e.type === "context_compacted"),
    false,
    "compaction off the active path does not apply",
  );
  assert.deepEqual(texts(s), ["one"]);
});

test("torn-tail recovery keeps the valid tree prefix and large-log listing reports the active-branch count", async () => {
  const { dir, store } = makeStore();
  try {
    // Large hand-written tree log: a long main chain, then a final short
    // branch entry whose parent is the session start. Reload leaf is that
    // last entry, so the active branch holds exactly one message.
    const filler = "filler text ".repeat(30);
    const lines: string[] = [];
    let seq = 0;
    const push = (e: Record<string, unknown>) =>
      lines.push(JSON.stringify({ seq: ++seq, ...e }));
    push({
      type: "session_started",
      timestamp: "2026-01-01T00:00:00.000Z",
      sessionId: "big-tree",
      id: "bs-0",
      parentId: null,
      workspace: "/big",
      provider: "kilo",
    });
    let parent = "bs-0";
    for (let i = 1; i <= 900; i++) {
      const id = `bm-${i}`;
      push({
        type: "assistant_message",
        timestamp: "2026-01-01T00:10:00.000Z",
        sessionId: "big-tree",
        id,
        parentId: parent,
        message: {
          role: "assistant",
          content: [{ type: "text", text: filler }],
        },
      });
      parent = id;
    }
    push({
      type: "user_message",
      timestamp: "2026-01-01T00:20:00.000Z",
      sessionId: "big-tree",
      id: "b-branch",
      parentId: "bs-0",
      message: user("short branch prompt"),
    });
    const file = join(dir, "big-tree.jsonl");
    writeFileSync(file, lines.join("\n") + "\n");

    const [summary] = store.list("/big");
    assert.ok(summary, "large tree log is listed by header workspace");
    assert.equal(summary.provider, "kilo");
    assert.equal(summary.messageCount, 1, "active-branch count for large logs");
    assert.match(summary.searchText ?? "", /short branch prompt/);

    // Torn tail after the branch point: resume keeps the valid prefix.
    writeFileSync(file, '{"type":"user_message","mess', { flag: "a" });
    const resumed = store.resume("big-tree");
    assert.ok(resumed);
    assert.deepEqual(texts(resumed), ["short branch prompt"]);
    assert.equal(resumed.getLeafId(), "b-branch");
    resumed.releaseLock?.();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("in-memory sessions support branching, labels, summaries and truncation identically", async () => {
  const s = new InMemorySession("mem1", "/w");
  s.appendMessage(user("m1"));
  s.appendMessage(assistant("m2"));
  const first = entryByText(s, "m1");
  s.appendMessage(user("m3 abandoned"));
  s.setLeafId(first.id);
  s.appendMessage(assistant("m2 branch"));
  assert.deepEqual(texts(s), ["m1", "m2 branch"]);

  s.setLabel(first.id, "mem bookmark");
  assert.equal(s.getLabel(first.id), "mem bookmark");
  const summary = s.appendBranchSummary({
    summary: "mem summary of abandoned branch",
    targetId: first.id,
  });
  assert.equal(summary.parentId, first.id);
  assert.ok(
    s
      .getContextMessages()
      .some((m: any) => JSON.stringify(m).includes("mem summary")),
  );
  s.appendMessage(user("after summary"));

  await s.truncateToMessageCount?.(1);
  assert.deepEqual(texts(s), ["m1"]);
  assert.equal(
    s
      .getEntries()
      .some((e) => e.message?.content?.[0]?.text === "m3 abandoned"),
    true,
    "in-memory truncate preserves the sibling branch entries",
  );
  assert.equal(
    s.getEntries().some((e) => e.type === "branch_summary"),
    false,
    "summary on the truncated tail is gone",
  );
  assert.equal(s.parentSession, undefined);
});

test("active path projection matches the stateless reference across leaf moves", () => {
  const { dir, store } = makeStore();
  try {
    const s = store.create({ workspace: "/w", provider: "fake", id: "path1" });
    s.appendMessage(user("root"));
    s.appendMessage(assistant("on root"));
    const shared = s.getLeafId();
    s.appendMessage(user("branch a"));
    const leafA = s.getLeafId();
    s.setLeafId(shared);
    s.appendMessage(user("branch b"));
    s.appendEvent({ type: "branch_summary", summary: "side branch" });
    const leafB = s.getLeafId();

    for (const leaf of [leafA, leafB, shared, null]) {
      s.setLeafId(leaf);
      assert.deepEqual(
        s.getActivePath().map((e) => e.id),
        getActivePath(s.getEntries(), leaf).map((e) => e.id),
      );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
