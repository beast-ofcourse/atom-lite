// Contract: `@` completion works without fd by walking the workspace with
// bounded, deterministic results while delegating every other completion path.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CombinedAutocompleteProvider } from "@earendil-works/pi-tui";
import {
  AtAutocompleteProvider,
  fallbackAtSuggestions,
} from "../../dist/cli/at-completion.js";

function makeWorkspace(): string {
  const root = mkdtempSync(join(tmpdir(), "atom-at-"));
  mkdirSync(join(root, "src", "nested"), { recursive: true });
  mkdirSync(join(root, "node_modules", "pkg"), { recursive: true });
  mkdirSync(join(root, ".git"), { recursive: true });
  writeFileSync(join(root, "src", "note.txt"), "hi");
  writeFileSync(join(root, "src", "nested", "deep.ts"), "hi");
  writeFileSync(join(root, "src", "with space.txt"), "hi");
  writeFileSync(join(root, "node_modules", "pkg", "hidden.js"), "hi");
  writeFileSync(join(root, ".git", "config"), "hi");
  return root;
}

test("fallback suggestions return @-prefixed items and skip ignored directories", () => {
  const root = makeWorkspace();
  try {
    const result = fallbackAtSuggestions(root, "@note");
    assert.ok(result);
    assert.equal(result.prefix, "@note");
    assert.equal(result.items.length, 1);
    assert.equal(result.items[0].label, "note.txt");
    assert.equal(result.items[0].value, "@src/note.txt");
    assert.equal(result.items[0].trigger, "@");

    const all = fallbackAtSuggestions(root, "@");
    assert.ok(all);
    assert.equal(
      all.items.some((item) => item.value.includes("node_modules")),
      false,
    );
    assert.equal(
      all.items.some((item) => item.value.includes(".git")),
      false,
    );
    assert.equal(
      all.items.some((item) => item.value === "@src/note.txt"),
      true,
    );
    assert.ok(all.items.length <= 20);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("fallback suggestions quote paths with spaces and complete directories", () => {
  const root = makeWorkspace();
  try {
    const spaced = fallbackAtSuggestions(root, "@with");
    assert.ok(spaced);
    assert.equal(spaced.items[0].value, '@"src/with space.txt"');
    const dir = fallbackAtSuggestions(root, "@src/");
    assert.ok(dir);
    assert.equal(
      dir.items.some((item) => item.value === "@src/nested/"),
      true,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("fallback returns null for no matches and ignores excluded query paths", () => {
  const root = makeWorkspace();
  try {
    assert.equal(fallbackAtSuggestions(root, "@definitely-not-here"), null);
    const pkg = fallbackAtSuggestions(root, "@pkg");
    assert.equal(pkg, null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("provider delegates slash commands and records selected files", async () => {
  const root = makeWorkspace();
  try {
    const commands = [
      { name: "review", description: "review changes" },
      { name: "init", description: "init" },
    ];
    const delegate = new CombinedAutocompleteProvider(commands, root, null);
    const selected: Array<{ path: string; inserted: string }> = [];
    const provider = new AtAutocompleteProvider({
      basePath: root,
      delegate,
      fdPath: null,
      onFileSelected: (path, inserted) => selected.push({ path, inserted }),
    });
    const signal = new AbortController().signal;

    const slash = await provider.getSuggestions(["/re"], 0, 3, { signal });
    assert.ok(slash);
    assert.equal(slash.items[0].value, "review");

    const files = await provider.getSuggestions(["@note"], 0, 5, { signal });
    assert.ok(files);
    assert.equal(files.items[0].value, "@src/note.txt");

    const applied = provider.applyCompletion(
      ["@note"],
      0,
      5,
      files.items[0],
      files.prefix,
    );
    assert.equal(applied.lines[0], "@src/note.txt ");
    assert.deepEqual(selected, [
      { path: "src/note.txt", inserted: "src/note.txt" },
    ]);

    const plain = await provider.getSuggestions(["hello"], 0, 5, { signal });
    assert.equal(plain, null);

    const dirItem = {
      value: "@src/",
      label: "src/",
      trigger: "@",
    };
    provider.applyCompletion(["@src"], 0, 4, dirItem, "@src");
    assert.equal(selected.length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
