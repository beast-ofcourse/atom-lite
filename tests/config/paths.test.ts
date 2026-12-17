import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  packageDocsDir,
  packageExamplesDir,
  packageReadmePath,
  packageRoot,
} from "../../dist/config/paths.js";

test("package root resolves to the atom-lite package with shipped docs", () => {
  const root = packageRoot();
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  assert.equal(pkg.name, "atom-lite");
  assert.ok(existsSync(packageReadmePath()), packageReadmePath());
  assert.ok(existsSync(join(packageDocsDir(), "extensions.md")));
  assert.ok(existsSync(join(packageDocsDir(), "README.md")));
  assert.ok(existsSync(join(packageExamplesDir(), "extensions")));
});

test("package.json ships docs/*.md and examples, never the private adr directory", () => {
  const pkg = JSON.parse(
    readFileSync(join(packageRoot(), "package.json"), "utf8"),
  );
  assert.ok(pkg.files.includes("docs/*.md"));
  assert.ok(pkg.files.includes("examples"));
  assert.ok(!pkg.files.includes("docs"));
});

test("ATOM_LITE_PACKAGE_DIR overrides the package root", () => {
  const previous = process.env.ATOM_LITE_PACKAGE_DIR;
  process.env.ATOM_LITE_PACKAGE_DIR = "/tmp/atom-lite-override";
  try {
    assert.equal(packageRoot(), "/tmp/atom-lite-override");
    assert.equal(packageDocsDir(), "/tmp/atom-lite-override/docs");
  } finally {
    if (previous === undefined) delete process.env.ATOM_LITE_PACKAGE_DIR;
    else process.env.ATOM_LITE_PACKAGE_DIR = previous;
  }
});
