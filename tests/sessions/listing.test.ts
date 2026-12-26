// Stat-first listing parity (ticket 06): summaries for logs larger than the
// in-memory parse window must agree with a full parse on the fields the CLI
// prints (title, counts, ordering, workspace), while deep search text stays
// available on demand.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JsonlSessionStore } from "../../dist/sessions/store.js";
import {
  formatSessionList,
  searchSessions,
} from "../../dist/sessions/search.js";

const FILLER = "filler text ".repeat(30); // ~360 chars per filler event

function makeStore(): { dir: string; store: JsonlSessionStore } {
  const dir = mkdtempSync(join(tmpdir(), "listing-"));
  return { dir, store: new JsonlSessionStore({ rootDir: dir }) };
}

function line(event: Record<string, unknown>): string {
  return JSON.stringify(event);
}

function fillerBlock(
  id: string,
  seqStart: number,
  count: number,
  needleAt?: number,
): { lines: string[]; nextSeq: number } {
  const lines: string[] = [];
  for (let i = 0; i < count; i++) {
    const text =
      needleAt === i ? `${FILLER} deep-needle-in-the-middle` : FILLER;
    lines.push(
      line({
        type: "assistant_message",
        timestamp: "2026-01-01T00:10:00.000Z",
        sessionId: id,
        seq: seqStart + i,
        message: { role: "assistant", content: [{ type: "text", text }] },
      }),
    );
  }
  return { lines, nextSeq: seqStart + count };
}

// A log far beyond the full-parse window: the deep search needle sits in
// the middle filler, while the rename and directory change sit in the tail
// window where listing metadata is read from.
function seedLargeSession(
  dir: string,
  id: string,
  finalTimestamp = "2026-01-01T00:30:00.000Z",
): { eventCount: number; messageCount: number } {
  let seq = 1;
  const lines: string[] = [
    line({
      type: "session_started",
      timestamp: "2026-01-01T00:00:00.000Z",
      sessionId: id,
      seq: seq++,
      workspace: "/start",
      provider: "kilo",
    }),
    line({
      type: "user_message",
      timestamp: "2026-01-01T00:01:00.000Z",
      sessionId: id,
      seq: seq++,
      message: {
        role: "user",
        content: [{ type: "text", text: "original question" }],
      },
    }),
  ];
  const head = fillerBlock(id, seq, 400, 100);
  lines.push(...head.lines);
  seq = head.nextSeq;
  const tailFiller = fillerBlock(id, seq, 400);
  lines.push(...tailFiller.lines);
  seq = tailFiller.nextSeq;
  lines.push(
    line({
      type: "session_renamed",
      timestamp: "2026-01-01T00:20:00.000Z",
      sessionId: id,
      seq: seq++,
      title: "Renamed Middle Title",
    }),
    line({
      type: "session_directory_changed",
      timestamp: "2026-01-01T00:21:00.000Z",
      sessionId: id,
      seq: seq++,
      directory: "/moved",
    }),
  );
  lines.push(
    line({
      type: "user_message",
      timestamp: finalTimestamp,
      sessionId: id,
      seq: seq++,
      message: {
        role: "user",
        content: [{ type: "text", text: "last question" }],
      },
    }),
  );
  writeFileSync(join(dir, `${id}.jsonl`), lines.join("\n") + "\n");
  // 2 leading + 800 filler + rename + directory + 1 trailing user message.
  // Message events: first user + 800 assistant + last user = 802.
  return { eventCount: seq - 1, messageCount: 802 };
}

test("large-log summaries match a full parse without parsing every line", () => {
  const { dir, store } = makeStore();
  try {
    const expected = seedLargeSession(dir, "big");
    assert.ok(
      statSync(join(dir, "big.jsonl")).size > 256 * 1024,
      "seeded log exceeds the full-parse window",
    );

    const [summary] = store.list("/moved");
    assert.ok(summary, "workspace-scoped listing finds the moved session");
    assert.equal(summary.id, "big");
    assert.equal(summary.workspace, "/moved");
    assert.equal(summary.provider, "kilo");
    assert.equal(summary.title, "Renamed Middle Title");
    assert.equal(summary.createdAt, "2026-01-01T00:00:00.000Z");
    assert.equal(summary.updatedAt, "2026-01-01T00:30:00.000Z");
    assert.equal(summary.eventCount, expected.eventCount);
    assert.equal(summary.messageCount, expected.messageCount);
    assert.equal(store.list("/start").length, 0);
    assert.match(
      summary.searchText ?? "",
      /deep-needle-in-the-middle/,
      "deep search text is still available on demand",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("large-log listing finds rename and directory change in the middle of the log", () => {
  const { dir, store } = makeStore();
  try {
    const id = "mid-big";
    let seq = 1;
    const lines: string[] = [
      line({
        type: "session_started",
        timestamp: "2026-01-01T00:00:00.000Z",
        sessionId: id,
        seq: seq++,
        workspace: "/start",
        provider: "kilo",
      }),
      line({
        type: "user_message",
        timestamp: "2026-01-01T00:01:00.000Z",
        sessionId: id,
        seq: seq++,
        message: {
          role: "user",
          content: [{ type: "text", text: "original question" }],
        },
      }),
    ];
    const before = fillerBlock(id, seq, 900);
    lines.push(...before.lines);
    seq = before.nextSeq;
    lines.push(
      line({
        type: "session_renamed",
        timestamp: "2026-01-01T00:20:00.000Z",
        sessionId: id,
        seq: seq++,
        title: "Renamed Mid Log Title",
      }),
      line({
        type: "session_directory_changed",
        timestamp: "2026-01-01T00:21:00.000Z",
        sessionId: id,
        seq: seq++,
        directory: "/moved-mid",
      }),
    );
    const after = fillerBlock(id, seq, 900);
    lines.push(...after.lines);
    seq = after.nextSeq;
    lines.push(
      line({
        type: "user_message",
        timestamp: "2026-01-01T00:30:00.000Z",
        sessionId: id,
        seq: seq++,
        message: {
          role: "user",
          content: [{ type: "text", text: "last question" }],
        },
      }),
    );
    writeFileSync(join(dir, `${id}.jsonl`), lines.join("\n") + "\n");
    assert.ok(
      statSync(join(dir, `${id}.jsonl`)).size > 256 * 1024,
      "seeded log exceeds the full-parse window",
    );

    const [summary] = store.list("/moved-mid");
    assert.ok(summary, "mid-log directory change scopes the listing");
    assert.equal(summary.workspace, "/moved-mid");
    assert.equal(summary.title, "Renamed Mid Log Title");
    assert.equal(summary.eventCount, seq - 1);
    assert.equal(summary.messageCount, 1802);
    assert.equal(store.list("/start").length, 0);

    const resumed = store.resumeLatest("/moved-mid");
    assert.ok(resumed, "resumeLatest follows the mid-log directory change");
    try {
      assert.equal(resumed.id, id);
      assert.equal(resumed.workspace, "/moved-mid");
    } finally {
      resumed.releaseLock();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("large-log listing reports the valid prefix of a torn tail", () => {
  const { dir, store } = makeStore();
  try {
    const expected = seedLargeSession(dir, "torn-big");
    const file = join(dir, "torn-big.jsonl");
    const valid = statSync(file).size;
    writeFileSync(file, '{"type":"assist', { flag: "a" });

    const [summary] = store.list();
    assert.equal(summary.eventCount, expected.eventCount);
    assert.equal(summary.messageCount, expected.messageCount);
    assert.equal(summary.updatedAt, "2026-01-01T00:30:00.000Z");
    assert.equal(
      statSync(file).size,
      valid + 15,
      "listing never repairs the log",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("--list-sessions output stays identical on hand-written fixtures", () => {
  const { dir, store } = makeStore();
  try {
    const write = (id: string, events: Record<string, unknown>[]) =>
      writeFileSync(
        join(dir, `${id}.jsonl`),
        events.map(line).join("\n") + "\n",
      );
    write("a-session", [
      {
        type: "session_started",
        timestamp: "2026-01-01T09:00:00.000Z",
        sessionId: "a-session",
        seq: 1,
        workspace: "/proj",
        provider: "kilo",
      },
      {
        type: "user_message",
        timestamp: "2026-01-01T09:01:00.000Z",
        sessionId: "a-session",
        seq: 2,
        message: {
          role: "user",
          content: [{ type: "text", text: "Deploy the api" }],
        },
      },
      {
        type: "assistant_message",
        timestamp: "2026-01-01T09:02:00.000Z",
        sessionId: "a-session",
        seq: 3,
        message: {
          role: "assistant",
          content: [{ type: "text", text: "done" }],
        },
      },
    ]);
    write("b-session", [
      {
        type: "session_started",
        timestamp: "2026-01-02T09:00:00.000Z",
        sessionId: "b-session",
        seq: 1,
        workspace: "/proj",
        provider: "openai",
      },
      {
        type: "user_message",
        timestamp: "2026-01-02T09:01:00.000Z",
        sessionId: "b-session",
        seq: 2,
        message: {
          role: "user",
          content: [{ type: "text", text: "Unrelated" }],
        },
      },
    ]);

    assert.equal(
      formatSessionList(store.list()),
      [
        "ID\tTITLE\tUPDATED\tPROVIDER\tMESSAGES\tWORKSPACE",
        "b-session\tUnrelated\t2026-01-02T09:01:00.000Z\topenai\t1\t/proj",
        "a-session\tDeploy the api\t2026-01-01T09:02:00.000Z\tkilo\t2\t/proj",
      ].join("\n"),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("large tree logs count only the active branch from parent links", () => {
  const { dir, store } = makeStore();
  try {
    const id = "tree-big";
    const lines: string[] = [
      line({
        type: "session_started",
        timestamp: "2026-01-01T00:00:00.000Z",
        sessionId: id,
        seq: 1,
        workspace: "/tree-ws",
        provider: "kilo",
        id: "e0",
        parentId: null,
      }),
    ];
    let seq = 2;
    let previous = "e0";
    for (let i = 0; i < 900; i++) {
      const entryId = `e${seq}`;
      lines.push(
        line({
          type: "assistant_message",
          timestamp: "2026-01-01T00:10:00.000Z",
          sessionId: id,
          seq,
          id: entryId,
          parentId: previous,
          message: {
            role: "assistant",
            content: [{ type: "text", text: FILLER }],
          },
        }),
      );
      previous = entryId;
      seq++;
    }
    lines.push(
      line({
        type: "session_renamed",
        timestamp: "2026-01-01T00:20:00.000Z",
        sessionId: id,
        seq: seq++,
        id: "rename",
        parentId: previous,
        title: "Tree Title",
      }),
    );
    previous = "rename";
    lines.push(
      line({
        type: "session_directory_changed",
        timestamp: "2026-01-01T00:21:00.000Z",
        sessionId: id,
        seq: seq++,
        id: "move",
        parentId: previous,
        directory: "/tree-moved",
      }),
    );
    lines.push(
      line({
        type: "assistant_message",
        timestamp: "2026-01-01T00:31:00.000Z",
        sessionId: id,
        seq: seq++,
        id: "orphan-branch",
        parentId: "e0",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "unused branch" }],
        },
      }),
      line({
        type: "user_message",
        timestamp: "2026-01-01T00:30:00.000Z",
        sessionId: id,
        seq: seq++,
        id: "leaf",
        parentId: "move",
        message: {
          role: "user",
          content: [{ type: "text", text: "branch leaf needle" }],
        },
      }),
    );
    const file = join(dir, `${id}.jsonl`);
    writeFileSync(file, lines.join("\n") + "\n");
    assert.ok(
      statSync(file).size > 256 * 1024,
      "seeded tree log exceeds the full-parse window",
    );

    const [summary] = store.list("/tree-moved");
    assert.ok(summary);
    assert.equal(summary.workspace, "/tree-moved");
    assert.equal(summary.title, "Tree Title");
    assert.equal(summary.eventCount, seq - 1);
    assert.equal(summary.messageCount, 901);
    assert.match(summary.searchText ?? "", /branch leaf needle/);

    const repeated = store.list("/tree-moved");
    assert.equal(repeated[0]?.messageCount, 901);

    writeFileSync(
      file,
      line({
        type: "assistant_message",
        timestamp: "2026-01-01T00:32:00.000Z",
        sessionId: id,
        seq: seq++,
        id: "after-leaf",
        parentId: "orphan-branch",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "new active branch" }],
        },
      }) + "\n",
      { flag: "a" },
    );
    const [updated] = store.list("/tree-moved");
    assert.equal(updated?.eventCount, seq - 1);
    assert.equal(updated?.messageCount, 2);
    assert.match(updated?.searchText ?? "", /new active branch/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("searchText listing option returns exact search text and follows file changes", () => {
  const { dir, store } = makeStore();
  try {
    const id = "searchable";
    const file = join(dir, `${id}.jsonl`);
    const first = line({
      type: "user_message",
      timestamp: "2026-01-01T00:00:00.000Z",
      sessionId: id,
      seq: 1,
      message: {
        role: "user",
        content: [{ type: "text", text: "first needle" }],
      },
    });
    writeFileSync(file, first + "\n");

    const entries = store.list(undefined, { searchText: true });
    assert.equal(entries.length, 1);
    assert.match(entries[0].searchText ?? "", /first needle/);
    assert.equal(searchSessions(entries, "needle").length, 1);

    writeFileSync(
      file,
      line({
        type: "assistant_message",
        timestamp: "2026-01-01T00:01:00.000Z",
        sessionId: id,
        seq: 2,
        message: {
          role: "assistant",
          content: [{ type: "text", text: "second needle" }],
        },
      }) + "\n",
      { flag: "a" },
    );
    const updated = store.list(undefined, { searchText: true });
    assert.match(updated[0].searchText ?? "", /first needle/);
    assert.match(updated[0].searchText ?? "", /second needle/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resumeLatest returns the newest session for the workspace", () => {
  const { dir, store } = makeStore();
  try {
    seedLargeSession(dir, "old-big");
    // Newest overall belongs to another workspace; the /moved winner is the
    // newest /moved log, also larger than the parse window.
    const winner = seedLargeSession(dir, "new-big", "2026-01-01T00:59:00.000Z");
    writeFileSync(
      join(dir, "other.jsonl"),
      [
        line({
          type: "session_started",
          timestamp: "2026-01-03T00:00:00.000Z",
          sessionId: "other",
          seq: 1,
          workspace: "/elsewhere",
          provider: "fake",
        }),
        line({
          type: "user_message",
          timestamp: "2026-01-03T00:05:00.000Z",
          sessionId: "other",
          seq: 2,
          message: {
            role: "user",
            content: [{ type: "text", text: "newest overall" }],
          },
        }),
      ].join("\n") + "\n",
    );
    const resumed = store.resumeLatest("/moved");
    assert.ok(resumed);
    try {
      assert.equal(resumed.id, "new-big");
      assert.equal(resumed.workspace, "/moved");
      assert.equal(resumed.events.length, winner.eventCount);
      assert.equal(resumed.messages.length, winner.messageCount);
    } finally {
      resumed.releaseLock();
    }

    const unscoped = store.resumeLatest();
    assert.ok(unscoped);
    try {
      assert.equal(unscoped.id, "other");
    } finally {
      unscoped.releaseLock();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
