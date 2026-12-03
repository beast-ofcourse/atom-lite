// Pins C5: the retained tail must never begin with a tool result whose
// assistant tool call was moved into the summarized prefix, and `withOlder`
// must not reintroduce that split when it moves the first recent message.
import { test } from "node:test";
import assert from "node:assert/strict";
import { splitRecentTail, withOlder } from "../../dist/context/checkpoint.js";

type AnyMessage = Record<string, any>;

const user = (text = "user"): AnyMessage => ({
  role: "user",
  content: [{ type: "text", text }],
});
const assistantCall = (...ids: string[]): AnyMessage => ({
  role: "assistant",
  content: [],
  toolCalls: ids.map((id) => ({ id, name: "read", arguments: {} })),
});
const toolResult = (id: string): AnyMessage => ({
  role: "tool",
  toolCallId: id,
  name: "read",
  content: `result ${id}`,
});

function assertPairSafe(
  history: AnyMessage[],
  split: ReturnType<typeof splitRecentTail>,
): void {
  assert.equal(split.older.length + split.recent.length, history.length);
  assert.equal(split.keptCount, split.recent.length);
  if (split.recent.length === 0) return;
  assert.notEqual(
    split.recent[0].role,
    "tool",
    "tail starts with an orphaned tool result",
  );
  const callsInTail = new Set<string>();
  for (const message of split.recent) {
    if (message.role === "assistant") {
      for (const call of message.toolCalls ?? []) callsInTail.add(call.id);
    }
    if (message.role === "tool") {
      assert.ok(
        callsInTail.has(message.toolCallId),
        `tool ${message.toolCallId} precedes its assistant call`,
      );
    }
  }
  const callsInOlder = new Set<string>();
  const resultsInOlder = new Set<string>();
  for (const message of split.older) {
    if (message.role === "assistant") {
      for (const call of message.toolCalls ?? []) callsInOlder.add(call.id);
    }
    if (message.role === "tool") resultsInOlder.add(message.toolCallId);
  }
  for (const id of callsInOlder) {
    assert.ok(resultsInOlder.has(id), `call ${id} was split from its result`);
  }
}

const fixtures: Array<{
  name: string;
  history: AnyMessage[];
  keepTokens: number;
  safetyCap?: number;
}> = [
  {
    name: "history ending in two tool results",
    history: [user(), assistantCall("a"), toolResult("a"), toolResult("a")],
    keepTokens: 0,
  },
  {
    name: "history ending in one tool result",
    history: [user(), assistantCall("a"), toolResult("a")],
    keepTokens: 0,
  },
  {
    name: "tool results followed by a later turn",
    history: [
      user("u1"),
      assistantCall("a"),
      toolResult("a"),
      user("u2"),
      assistantCall("b"),
      toolResult("b"),
    ],
    keepTokens: 0,
  },
  {
    name: "parallel tool results",
    history: [
      user(),
      assistantCall("a", "b"),
      toolResult("a"),
      toolResult("b"),
    ],
    keepTokens: 0,
  },
  {
    name: "keepTokens of one",
    history: [user(), assistantCall("a"), toolResult("a"), toolResult("a")],
    keepTokens: 1,
  },
  {
    name: "tiny safety cap",
    history: [user(), assistantCall("a"), toolResult("a"), toolResult("a")],
    keepTokens: 100_000,
    safetyCap: 1,
  },
];

for (const fixture of fixtures) {
  test(`C5: tail keeps tool results with their call (${fixture.name})`, () => {
    const split = splitRecentTail(
      fixture.history,
      fixture.keepTokens,
      fixture.safetyCap ?? 100_000,
    );
    assertPairSafe(fixture.history, split);
  });
}

test("C5: withOlder does not strand tool results at the head of the tail", () => {
  const split = withOlder({
    recent: [assistantCall("a"), toolResult("a"), user()],
    older: [],
    keptCount: 3,
    keptTokens: 0,
  });
  assert.equal(split.recent[0].role, "user");
  assert.deepEqual(
    split.older.map((message) => message.role),
    ["assistant", "tool"],
  );
});

test("C5: withOlder drains a call and its results together", () => {
  const split = withOlder({
    recent: [assistantCall("a"), toolResult("a")],
    older: [],
    keptCount: 2,
    keptTokens: 0,
  });
  assert.equal(split.recent.length, 0);
  assert.deepEqual(
    split.older.map((message) => message.role),
    ["assistant", "tool"],
  );
});
