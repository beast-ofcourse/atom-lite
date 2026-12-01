// The session listing fast path answers only invocations that are nothing but
// listing flags. Anything else must reach the full CLI so flag validation and
// subcommand dispatch keep their documented order.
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

test("any other flag defers to the full CLI", () => {
  assert.equal(
    detectSessionListRequest(["--serve", "7317", "--list-sessions"]),
    undefined,
  );
  assert.equal(
    detectSessionListRequest(["--list-sessions", "--json"]),
    undefined,
  );
  assert.equal(
    detectSessionListRequest(["--list-sessions", "task"]),
    undefined,
  );
});

test("queries that look like flags defer to the full CLI", () => {
  assert.equal(
    detectSessionListRequest(["--search-sessions", "--list-sessions"]),
    undefined,
  );
  assert.equal(
    detectSessionListRequest(["--search-sessions", "-flaky"]),
    undefined,
  );
});

test("list and search combine", () => {
  assert.deepEqual(
    detectSessionListRequest(["--list-sessions", "--search-sessions", "goal"]),
    { list: true, query: "goal" },
  );
});
