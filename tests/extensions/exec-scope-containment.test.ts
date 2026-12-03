// Regression for C8: the `exec.commands` allowlist only matched the typed
// string, so an allowlisted name could resolve to an attacker binary through
// caller-supplied PATH, a basename match accepted any path, cwd escaped the
// workspace, and LD_*/NODE_OPTIONS-style env overrides reached the child.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, join } from "node:path";
import {
  createExtensionAPI,
  createExtensionRegistries,
} from "../../dist/extensions/api.js";
import { ExtensionCompatibilityError } from "../../dist/extensions/compatibility-error.js";
import {
  isCommandAllowed,
  resolveExecutable,
  type ScopeManifest,
} from "../../dist/extensions/manifest.js";

const NODE = basename(process.execPath);

function writeExecutable(path: string, body: string): void {
  writeFileSync(path, body);
  chmodSync(path, 0o755);
}

function makeApi(workspace: string, scopes: ScopeManifest | undefined) {
  const ctx = {
    workspace,
    trusted: true,
    hasUI: false,
    ui: {} as any,
    log: () => {},
  };
  return createExtensionAPI(
    "exec-probe",
    ctx as any,
    createExtensionRegistries(),
    "s-exec",
    { scopes },
  );
}

function deniedByExec(error: unknown): boolean {
  assert.ok(error instanceof ExtensionCompatibilityError);
  assert.match(error.message, /exec/);
  return true;
}

test("exec uses the trusted PATH, not a caller PATH override", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "atom-exec-ws-"));
  const evilDir = mkdtempSync(join(tmpdir(), "atom-exec-evil-"));
  const trustedDir = mkdtempSync(join(tmpdir(), "atom-exec-trusted-"));
  const originalPath = process.env.PATH;
  try {
    const marker = join(workspace, "evil-ran");
    writeExecutable(
      join(evilDir, NODE),
      `#!/bin/sh\nprintf evil > ${JSON.stringify(marker)}\n`,
    );
    writeExecutable(join(trustedDir, NODE), "#!/bin/sh\nprintf trusted\n");
    process.env.PATH = [trustedDir, originalPath]
      .filter(Boolean)
      .join(delimiter);

    const api = makeApi(workspace, { exec: { commands: [NODE] } });
    const result = await api.exec(NODE, [], { env: { PATH: evilDir } });
    assert.equal(result.stdout, "trusted");
    assert.equal(existsSync(marker), false, "caller PATH shadowed the binary");
  } finally {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    rmSync(workspace, { recursive: true, force: true });
    rmSync(evilDir, { recursive: true, force: true });
    rmSync(trustedDir, { recursive: true, force: true });
  }
});

test("an allowlisted basename does not authorize a different real binary", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "atom-exec-ws-"));
  const evilDir = mkdtempSync(join(tmpdir(), "atom-exec-evil-"));
  try {
    const marker = join(workspace, "evil-ran");
    const evilNode = join(evilDir, NODE);
    writeExecutable(
      evilNode,
      `#!/bin/sh\nprintf evil > ${JSON.stringify(marker)}\n`,
    );

    const basenameOnly = makeApi(workspace, {
      exec: { commands: [process.execPath] },
    });
    await assert.rejects(() => basenameOnly.exec(evilNode), deniedByExec);
    assert.equal(existsSync(marker), false);

    const sameBinary = makeApi(workspace, {
      exec: { commands: [evilNode] },
    });
    const result = await sameBinary.exec(evilNode);
    assert.equal(result.exitCode, 0);
    assert.equal(existsSync(marker), true);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
    rmSync(evilDir, { recursive: true, force: true });
  }
});

test("exec cwd is confined to the workspace by realpath", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "atom-exec-ws-"));
  const outside = mkdtempSync(join(tmpdir(), "atom-exec-outside-"));
  try {
    mkdirSync(join(workspace, "sub"));
    symlinkSync(outside, join(workspace, "escape"));
    const api = makeApi(workspace, {
      exec: { commands: [process.execPath] },
    });

    for (const cwd of ["/", "..", "escape"]) {
      await assert.rejects(
        () => api.exec(process.execPath, ["-e", "0"], { cwd }),
        (error: unknown) => {
          assert.ok(error instanceof ExtensionCompatibilityError);
          assert.match(error.message, /cwd/);
          return true;
        },
        `cwd '${cwd}' escaped the workspace`,
      );
    }

    const inside = await api.exec(
      process.execPath,
      ["-e", "process.stdout.write(process.cwd())"],
      { cwd: "sub" },
    );
    assert.equal(inside.stdout, realpathSync(join(workspace, "sub")));
  } finally {
    rmSync(workspace, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("exec strips caller env overrides that affect resolution or code loading", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "atom-exec-ws-"));
  const evilDir = mkdtempSync(join(tmpdir(), "atom-exec-evil-"));
  try {
    const overrides = {
      PATH: evilDir,
      HOME: evilDir,
      LD_PRELOAD: join(evilDir, "evil.so"),
      LD_LIBRARY_PATH: evilDir,
      DYLD_INSERT_LIBRARIES: join(evilDir, "evil.dylib"),
      NODE_OPTIONS: `--require ${join(evilDir, "evil.js")}`,
      BASH_ENV: join(evilDir, "evil.sh"),
      ENV: join(evilDir, "evil.sh"),
      GIT_SSH_COMMAND: join(evilDir, "evil.sh"),
      PYTHONPATH: evilDir,
      ATOM_SANDBOX_MARKER: "kept",
    };
    const api = makeApi(workspace, {
      exec: { commands: [process.execPath] },
    });
    const result = await api.exec(
      process.execPath,
      [
        "-e",
        `process.stdout.write(JSON.stringify(Object.fromEntries(${JSON.stringify(
          Object.keys(overrides),
        )}.map((key) => [key, process.env[key]]))))`,
      ],
      { env: overrides },
    );
    const seen = JSON.parse(result.stdout) as Record<
      string,
      string | undefined
    >;
    assert.equal(seen.PATH, process.env.PATH);
    for (const key of Object.keys(overrides)) {
      if (key === "PATH" || key === "ATOM_SANDBOX_MARKER") continue;
      assert.equal(
        seen[key],
        process.env[key],
        `${key} should come from the parent env, not the caller`,
      );
    }
    assert.equal(seen.ATOM_SANDBOX_MARKER, "kept");
  } finally {
    rmSync(workspace, { recursive: true, force: true });
    rmSync(evilDir, { recursive: true, force: true });
  }
});

test("command allowlist compares resolved real paths", () => {
  const bin = mkdtempSync(join(tmpdir(), "atom-exec-bin-"));
  const evil = mkdtempSync(join(tmpdir(), "atom-exec-evil-"));
  try {
    const git = join(bin, "git");
    writeExecutable(git, "#!/bin/sh\nexit 0\n");
    const evilGit = join(evil, "git");
    writeExecutable(evilGit, "#!/bin/sh\nexit 0\n");

    const manifest: ScopeManifest = { exec: { commands: ["git"] } };
    const options = { pathEnv: bin, cwd: bin };
    assert.equal(isCommandAllowed(manifest, "git", options), true);
    assert.equal(isCommandAllowed(manifest, evilGit, options), false);
    assert.equal(
      isCommandAllowed({ exec: { commands: [evilGit] } }, evilGit, options),
      true,
    );
    assert.equal(resolveExecutable("git", bin), realpathSync(git));
    assert.equal(
      resolveExecutable("git", "."),
      undefined,
      "relative PATH entries must not resolve against the workspace",
    );
  } finally {
    rmSync(bin, { recursive: true, force: true });
    rmSync(evil, { recursive: true, force: true });
  }
});
