import { test } from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { updateGit } from "../../dist/extensions/installed.js";

test("git update skips offline when the inspect clone cannot reach its host", async () => {
  const root = mkdtempSync(join(tmpdir(), "atom-lite-git-offline-"));
  const saved = new Map<string, string | undefined>();
  for (const key of [
    "HOME",
    "XDG_CONFIG_HOME",
    "PI_CODING_AGENT_DIR",
    "PATH",
  ]) {
    saved.set(key, process.env[key]);
  }
  try {
    const bin = join(root, "bin");
    mkdirSync(bin, { recursive: true });
    const git = join(bin, "git");
    writeFileSync(
      git,
      [
        "#!/bin/sh",
        "echo \"fatal: unable to access 'https://example.test/repo.git/': Could not resolve host: example.test\" >&2",
        "exit 128",
        "",
      ].join("\n"),
    );
    chmodSync(git, 0o755);
    process.env.HOME = join(root, "home");
    process.env.XDG_CONFIG_HOME = join(root, "config");
    process.env.PI_CODING_AGENT_DIR = join(root, "agent");
    process.env.PATH = `${bin}:${saved.get("PATH") ?? ""}`;

    const declaration = {
      id: "repo",
      source: "https://example.test/repo.git",
      scope: "user" as const,
      enabled: true,
      installKind: "git" as const,
    };
    const result = await updateGit(declaration);
    assert.deepEqual(result, {
      id: "repo",
      changed: false,
      reason: "offline",
    });
    assert.equal(
      existsSync(join(root, "config", "atom-lite", "extensions", "repo")),
      false,
    );
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  }
});
