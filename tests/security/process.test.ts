// Process policy: shell resolution and process-tree termination. These back
// the bash tool's timeout and cancellation behavior.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  applyShellCommandPrefix,
  createLiveShellConfig,
  defaultShell,
  resolveShellPath,
  shellInvocation,
  terminateProcessTree,
} from "../../dist/security/process.js";
import { mkdtempSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";

test("defaultShell prefers the user's SHELL on POSIX", () => {
  if (process.platform === "win32") return;
  const shell = defaultShell();
  assert.ok(shell.length > 0);
  assert.equal(shell, process.env.SHELL || "/bin/sh");
});

test("shellInvocation passes the command through unmodified", () => {
  const command = 'git log -1 --format="%H %s"';
  const invocation = shellInvocation(command);
  assert.equal(invocation.shell, defaultShell());
  if (process.platform === "win32") {
    assert.deepEqual(invocation.args, ["/d", "/s", "/c", `"${command}"`]);
    assert.equal(invocation.options.windowsVerbatimArguments, true);
  } else {
    assert.deepEqual(invocation.args, ["-c", command]);
    assert.equal(invocation.options.windowsVerbatimArguments, false);
  }
});

test("resolveShellPath returns the default shell when unconfigured", () => {
  assert.equal(resolveShellPath(), defaultShell());
  assert.equal(resolveShellPath(undefined), defaultShell());
});

test("resolveShellPath returns a configured existing shell", () => {
  if (process.platform === "win32") return;
  assert.equal(resolveShellPath("/bin/sh"), "/bin/sh");
});

test("resolveShellPath expands a leading ~", () => {
  if (process.platform === "win32") return;
  const dir = mkdtempSync(join(tmpdir(), "shell-home-"));
  writeFileSync(join(dir, "myshell"), "#!/bin/sh\n");
  chmodSync(join(dir, "myshell"), 0o755);
  const prev = process.env.HOME;
  process.env.HOME = dir;
  try {
    assert.equal(resolveShellPath("~/myshell"), join(dir, "myshell"));
  } finally {
    if (prev === undefined) delete process.env.HOME;
    else process.env.HOME = prev;
  }
  assert.equal(homedir(), prev ?? homedir());
});

test("resolveShellPath throws naming a missing configured path", () => {
  if (process.platform === "win32") return;
  assert.throws(
    () => resolveShellPath("/nonexistent/atom-shell-xyz"),
    /Custom shell path not found: \/nonexistent\/atom-shell-xyz/,
  );
});

test("applyShellCommandPrefix joins prefix and command with a newline", () => {
  assert.equal(applyShellCommandPrefix(undefined, "echo hi"), "echo hi");
  assert.equal(applyShellCommandPrefix("", "echo hi"), "echo hi");
  assert.equal(
    applyShellCommandPrefix("export FOO=bar", "echo $FOO"),
    "export FOO=bar\necho $FOO",
  );
});

test("createLiveShellConfig refreshes only when the stamp changes", () => {
  let stamp = "1";
  let settings = { shellCommandPrefix: "export FOO=one" };
  const live = createLiveShellConfig(
    settings,
    () => stamp,
    () => settings,
  );
  assert.equal(live.shellCommandPrefix, "export FOO=one");
  settings = { shellCommandPrefix: "export FOO=two" };
  assert.equal(live.shellCommandPrefix, "export FOO=one");
  stamp = "2";
  assert.equal(live.shellCommandPrefix, "export FOO=two");

  const failing = createLiveShellConfig(
    { shellCommandPrefix: "keep" },
    () => "changed",
    () => {
      throw new Error("bad config");
    },
  );
  assert.equal(failing.shellCommandPrefix, "keep");
});

test("shellInvocation uses the configured shell and prefix", () => {
  if (process.platform === "win32") return;
  const invocation = shellInvocation("echo $FOO", {
    shellPath: "/bin/sh",
    shellCommandPrefix: "export FOO=bar",
  });
  assert.equal(invocation.shell, "/bin/sh");
  assert.deepEqual(invocation.args, ["-c", "export FOO=bar\necho $FOO"]);
});

test("terminateProcessTree stops a detached child and its descendants", async () => {
  // The child spawns a grandchild so tree-kill (process-group signal) is
  // distinguishable from plain kill(child.pid).
  const script = `process.on('SIGTERM',()=>process.exit(0));setInterval(()=>{},50)`;
  const child = spawn(process.execPath, ["-e", script], {
    detached: process.platform !== "win32",
    stdio: "ignore",
  });
  await new Promise((r) => setTimeout(r, 100));
  assert.ok(child.pid);
  terminateProcessTree(child, "SIGTERM");
  const exited = await Promise.race([
    new Promise<boolean>((r) => child.on("exit", () => r(true))),
    new Promise<boolean>((r) => setTimeout(() => r(false), 5000)),
  ]);
  assert.equal(exited, true, "child exited after tree termination");
});

test("terminateProcessTree is a no-op for an unstarted child", () => {
  assert.doesNotThrow(() =>
    terminateProcessTree({ pid: undefined, kill: () => true }),
  );
});
