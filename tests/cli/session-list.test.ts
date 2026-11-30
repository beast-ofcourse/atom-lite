// The session listing fast path runs before the CLI entry is imported, so its
// flag detection must agree with the documented CLI surface.
import { test } from "node:test";
import assert from "node:assert/strict";
import { detectSessionListRequest } from "../../dist/cli/session-list.js";

test("no listing flags produce no request", () => {
  assert.equal(detectSessionListRequest([]), undefined);
  assert.equal(detectSessionListRequest(["fix the build"]), undefined);
  assert.equal(
    detectSessionListRequest(["--provider", "openai", "--json", "task"]),
    undefined,
  );
});

test("--list-sessions is detected", () => {
  assert.deepEqual(detectSessionListRequest(["--list-sessions"]), {
    list: true,
    query: undefined,
  });
});

test("--search-sessions carries its query", () => {
  assert.deepEqual(detectSessionListRequest(["--search-sessions", "flaky"]), {
    list: false,
    query: "flaky",
  });
  assert.deepEqual(detectSessionListRequest(["--search-sessions"]), {
    list: false,
    query: "",
  });
});

test("listing flags used as another flag's value are not requests", () => {
  assert.equal(
    detectSessionListRequest(["--provider", "--list-sessions"]),
    undefined,
  );
  assert.equal(
    detectSessionListRequest(["--theme", "--list-sessions"]),
    undefined,
  );
  assert.equal(
    detectSessionListRequest(["-e", "--search-sessions"]),
    undefined,
  );
});

test("--serve consumes only a numeric port", () => {
  assert.deepEqual(
    detectSessionListRequest(["--serve", "7317", "--list-sessions"]),
    {
      list: true,
      query: undefined,
    },
  );
  assert.deepEqual(detectSessionListRequest(["--serve", "--list-sessions"]), {
    list: true,
    query: undefined,
  });
});

test("list and search combine", () => {
  assert.deepEqual(
    detectSessionListRequest(["--list-sessions", "--search-sessions", "goal"]),
    { list: true, query: "goal" },
  );
});
