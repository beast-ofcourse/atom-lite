import { test } from "node:test";
import assert from "node:assert/strict";
import {
  borderKind,
  isShellDraft,
  shellTriggerCommand,
} from "../../dist/cli/shell-mode.js";

// Contract: any line whose first character is ! enters shell mode; the rest
// of the line is the command, and bare ! enters without running anything.
test("shellTriggerCommand parses first-character bang lines", () => {
  assert.equal(shellTriggerCommand("!ls"), "ls");
  assert.equal(shellTriggerCommand("! git status"), "git status");
  assert.equal(shellTriggerCommand("!"), "");
  assert.equal(shellTriggerCommand("hello"), null);
  assert.equal(shellTriggerCommand(""), null);
});

// Contract: the live shell border follows the draft before submit.
test("isShellDraft tracks a leading bang in the draft", () => {
  assert.equal(isShellDraft("!ls"), true);
  assert.equal(isShellDraft(" !ls"), true);
  assert.equal(isShellDraft("hi!"), false);
  assert.equal(isShellDraft(""), false);
});

// Contract: active shell mode wins over variant border colouring.
test("borderKind prefers shell over variant kinds", () => {
  assert.equal(borderKind(true, "high"), "shell");
  assert.equal(borderKind(true, undefined), "shell");
  assert.equal(borderKind(false, "high"), "warning");
  assert.equal(borderKind(false, "none"), "border");
  assert.equal(borderKind(false, "medium"), "accent");
});
