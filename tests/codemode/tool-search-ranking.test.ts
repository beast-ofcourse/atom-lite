// Contract: the shared BM25 tool ranker pins exact-name-first ordering,
// term-coverage ordering, field weights, tokenization (camelCase, plurals,
// stop words, Unicode), and deterministic tie-breaking.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  b,
  brevityBoost,
  fieldWeights,
  k1,
  prefixWeight,
  rankEntries,
  searchFields,
  searchWords,
  splitWords,
  stem,
  type RankEntry,
} from "../../dist/codemode/ranking.js";

type EntrySpec = {
  readonly key: string;
  readonly name?: string;
  readonly description?: string;
  readonly namespace?: ReadonlyArray<string>;
  readonly namespaceDescription?: ReadonlyArray<string>;
  readonly parameters?: ReadonlyArray<string>;
};

const localName = (key: string) =>
  key.split(/\.|__/).filter(Boolean).at(-1) ?? key;

const makeEntries = (specs: ReadonlyArray<EntrySpec>): Array<RankEntry> =>
  specs.map((spec, position) => {
    const name = spec.name ?? localName(spec.key);
    return {
      key: spec.key,
      name,
      position,
      text: () => ({
        namespace: spec.namespace ?? [],
        name: [name],
        description: spec.description === undefined ? [] : [spec.description],
        parameters: spec.parameters ?? [],
        namespaceDescription: spec.namespaceDescription ?? [],
      }),
      nameLength: splitWords(name).length,
    };
  });

const keys = (entries: ReadonlyArray<RankEntry>) =>
  entries.map((entry) => entry.key);

const rank = (specs: ReadonlyArray<EntrySpec>, query: string) =>
  keys(rankEntries(makeEntries(specs), query));

test("exports the Okapi BM25 constants and field weights", () => {
  assert.equal(k1, 1.2);
  assert.equal(b, 0.75);
  assert.equal(brevityBoost, 0.5);
  assert.equal(prefixWeight, 0.3);
  assert.deepEqual(fieldWeights, {
    name: 3,
    namespace: 2,
    description: 1,
    namespaceDescription: 0.4,
    parameters: 0.3,
  });
  assert.deepEqual([...searchFields].sort(), [
    "description",
    "name",
    "namespace",
    "namespaceDescription",
    "parameters",
  ]);
});

test("splitWords splits camelCase, punctuation, and underscores", () => {
  assert.deepEqual(splitWords("listUserGroups"), ["list", "user", "groups"]);
  assert.deepEqual(splitWords("mcp__app__thread_read"), [
    "mcp",
    "app",
    "thread",
    "read",
  ]);
  assert.deepEqual(splitWords("Hello, world!"), ["hello", "world"]);
  assert.deepEqual(splitWords(""), []);
});

test("searchWords drops English stop words and applies stemming", () => {
  assert.deepEqual(searchWords("The list of user groups"), [
    "list",
    "user",
    "group",
  ]);
  assert.deepEqual(searchWords("issues"), ["issue"]);
  assert.deepEqual(searchWords("searches"), ["search"]);
  assert.deepEqual(searchWords("the of and"), []);
});

test("stem only changes plural endings", () => {
  assert.equal(stem("issues"), "issue");
  assert.equal(stem("searches"), "search");
  assert.equal(stem("statuses"), "status");
  assert.equal(stem("settings"), "setting");
  assert.equal(stem("status"), "status");
  assert.equal(stem("address"), "address");
});

test("non-ASCII text is segmented with Intl.Segmenter", () => {
  assert.deepEqual(splitWords("用户设置"), ["用户", "设置"]);
  assert.deepEqual(splitWords("用户 settings 设置"), [
    "用户",
    "settings",
    "设置",
  ]);
  assert.deepEqual(splitWords("设置userGroups"), ["设置", "user", "groups"]);
  assert.deepEqual(searchWords("用户设置"), ["用户", "设置"]);
});

test("an exact tool-name query ranks that tool first", () => {
  const specs = [
    {
      key: "mcp__app__thread_list",
      name: "thread_list",
      namespace: ["mcp__app"],
      description: "List threads",
    },
    {
      key: "mcp__app__thread_read",
      name: "thread_read",
      namespace: ["mcp__app"],
      description: "Read a thread",
    },
    {
      key: "mcp__app__message_read",
      name: "message_read",
      namespace: ["mcp__app"],
      description: "Read a message inside a thread",
    },
  ];
  assert.equal(rank(specs, "thread_read")[0], "mcp__app__thread_read");
  assert.equal(rank(specs, "  THREAD_READ  ")[0], "mcp__app__thread_read");
  assert.equal(
    rank(specs, "mcp__app__thread_read")[0],
    "mcp__app__thread_read",
  );
});

test("multiple exact matches rank by key, and the rest stay ranked", () => {
  const specs = [
    { key: "z__read", name: "read", description: "Z helper" },
    { key: "a__read", name: "read", description: "A helper" },
    { key: "m__read_file", name: "read_file", description: "Read a file" },
  ];
  const ranked = rank(specs, "read");
  assert.deepEqual(ranked.slice(0, 2), ["a__read", "z__read"]);
  assert.equal(ranked[2], "m__read_file");
});

test("a match in the name outweighs the same word only in a description", () => {
  const specs = [
    {
      key: "capture_desktop",
      name: "capture_desktop",
      description: "Take a screenshot of the desktop",
    },
    {
      key: "take_screenshot",
      name: "take_screenshot",
      description: "Capture the screen",
    },
  ];
  assert.equal(rank(specs, "screenshot")[0], "take_screenshot");
});

test("matching more distinct query terms outranks a higher BM25 score", () => {
  const specs = [
    {
      key: "set_user",
      name: "set_user",
      description: "Set the user",
    },
    {
      key: "configure_profile",
      name: "configure_profile",
      description: "Manage user settings for the profile",
    },
  ];
  assert.deepEqual(rank(specs, "user settings"), [
    "configure_profile",
    "set_user",
  ]);
});

test("plural and singular forms match through stemming", () => {
  const specs = [
    {
      key: "list_issues",
      name: "list_issues",
      description: "List open issues",
    },
    {
      key: "search_code",
      name: "search_code",
      description: "Search files by text",
    },
  ];
  assert.equal(rank(specs, "issue")[0], "list_issues");
  assert.equal(rank(specs, "issues")[0], "list_issues");
  assert.equal(rank(specs, "search")[0], "search_code");
  assert.equal(rank(specs, "searches")[0], "search_code");
});

test("camelCase identifiers match space-separated words", () => {
  const specs = [
    {
      key: "list_user_groups",
      name: "list_user_groups",
      description: "List groups",
    },
    {
      key: "list_users",
      name: "list_users",
      description: "List users",
    },
  ];
  assert.equal(rank(specs, "listUserGroups")[0], "list_user_groups");
  const camel = [
    {
      key: "ui.listUserGroups",
      name: "listUserGroups",
      description: "List groups",
    },
  ];
  assert.equal(rank(camel, "list user groups")[0], "ui.listUserGroups");
});

test("Unicode queries rank Chinese text segmented without spaces", () => {
  const specs = [
    {
      key: "get_settings",
      name: "get_settings",
      description: "获取系统设置",
    },
    {
      key: "update_profile",
      name: "update_profile",
      description: "修改用户设置",
    },
  ];
  assert.equal(rank(specs, "用户设置")[0], "update_profile");
});

test("empty or stop-word-only queries return entries sorted by key", () => {
  const specs = [{ key: "b" }, { key: "a" }, { key: "c" }];
  assert.deepEqual(rank(specs, ""), ["a", "b", "c"]);
  assert.deepEqual(rank(specs, "   "), ["a", "b", "c"]);
  assert.deepEqual(rank(specs, "the of and"), ["a", "b", "c"]);
});

test("ranking is deterministic", () => {
  const specs = [
    { key: "beta_read", description: "Read a file" },
    { key: "alpha_read", description: "Read a file" },
    { key: "gamma_write", description: "Write a file" },
  ];
  const forward = rank(specs, "read");
  assert.deepEqual(forward, ["alpha_read", "beta_read"]);
  assert.deepEqual(rank([...specs].reverse(), "read"), forward);
});

test("caller-side limit slicing preserves deterministic rank order", () => {
  const specs = Array.from({ length: 5 }, (_, i) => ({
    key: `read_${i}`,
    name: `read_${i}`,
    description: "Read a resource",
  }));
  const ranked = rank(specs, "read");
  assert.deepEqual(ranked, ["read_0", "read_1", "read_2", "read_3", "read_4"]);
  assert.deepEqual(ranked.slice(0, 3), ["read_0", "read_1", "read_2"]);
  assert.deepEqual(rank(specs, "read").slice(0, 3), ranked.slice(0, 3));
});

test("query words of 4+ letters match longer words by prefix", () => {
  const specs = [
    { key: "create_term", name: "create_term", description: "Create a term" },
    {
      key: "open_terminal",
      name: "open_terminal",
      description: "Open a terminal",
    },
    { key: "run_shell", name: "run_shell", description: "Run shell commands" },
  ];
  assert.deepEqual(rank(specs, "term"), ["create_term", "open_terminal"]);
  assert.deepEqual(rank(specs, "ter"), []);
});

test("parameters accept arbitrary strings, including descriptions", () => {
  const specs = [
    {
      key: "upload_file",
      name: "upload_file",
      description: "Upload a file",
      parameters: ["path", "maximum retries before giving up"],
    },
  ];
  assert.equal(rank(specs, "path")[0], "upload_file");
  assert.equal(rank(specs, "retries")[0], "upload_file");
});

test("rankEntries ranks a subset against the full index", () => {
  const entries = makeEntries([
    {
      key: "github.create_issue",
      name: "create_issue",
      namespace: ["github"],
      description: "Open an issue",
    },
    {
      key: "github.list_issues",
      name: "list_issues",
      namespace: ["github"],
      description: "List issues",
    },
    {
      key: "slack.send_message",
      name: "send_message",
      namespace: ["slack"],
      description: "Send a message",
    },
  ]);
  const github = entries.filter((entry) => entry.key.startsWith("github."));
  assert.deepEqual(keys(rankEntries(github, "issue", entries)), [
    "github.create_issue",
    "github.list_issues",
  ]);
  assert.deepEqual(rankEntries(github, "message", entries), []);
});

test("an exact stop-word tool name still ranks first", () => {
  const specs = [
    { key: "can", name: "can", description: "Check permissions" },
    { key: "alpha", description: "Alpha tool" },
  ];
  assert.deepEqual(rank(specs, "can"), ["can", "alpha"]);
});
