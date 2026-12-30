// Contract: the clipboard paste module reads native/fallback clipboard data,
// validates images, enforces caps, and places copied files inside the
// workspace attachment directory.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CLIPBOARD_EMPTY,
  CLIPBOARD_NOT_PNG,
  CLIPBOARD_UNAVAILABLE,
  importClipboardAttachments,
  readClipboard,
  type CommandRunner,
  type CommandResult,
} from "../../dist/cli/clipboard-paste.js";
import { MAX_ATTACHMENT_BYTES } from "../../dist/sessions/attachments.js";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "atom-clipboard-"));
}

function result(stdout: Buffer | string, code = 0): CommandResult {
  return {
    code,
    stdout: Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout),
    stderr: "",
  };
}

test("native file paths win over native images and image bytes come next", async () => {
  let imageRead = false;
  const files = await readClipboard({
    clipboard: {
      getFilePaths: async () => ["/tmp/a.png"],
      getImage: async () => {
        imageRead = true;
        return PNG;
      },
    },
    platform: "linux",
    env: {},
  });
  assert.deepEqual(files, { kind: "files", paths: ["/tmp/a.png"] });
  assert.equal(imageRead, false);

  const image = await readClipboard({
    clipboard: {
      getFilePaths: async () => null,
      getImage: async () => PNG,
    },
    platform: "linux",
    env: {},
  });
  assert.equal(image.kind, "image");
});

test("Wayland fallback reads image/png through wl-paste", async () => {
  const calls: string[][] = [];
  const runner: CommandRunner = async (command, args) => {
    calls.push([command, ...args]);
    if (args.includes("--list-types")) return result("image/png\n");
    if (args.includes("image/png")) return result(PNG);
    return result("", 1);
  };
  const payload = await readClipboard({
    clipboard: {},
    runCommand: runner,
    platform: "linux",
    env: { WAYLAND_DISPLAY: "wayland-0" },
  });
  assert.equal(payload.kind, "image");
  if (payload.kind === "image") assert.deepEqual(payload.bytes, PNG);
  assert.deepEqual(calls[0], ["wl-paste", "--list-types"]);
  assert.deepEqual(calls[1], [
    "wl-paste",
    "--no-newline",
    "--type",
    "image/png",
  ]);
});

test("clipboard reports empty, unavailable, and non-PNG states", async () => {
  const empty = await readClipboard({
    clipboard: { getFilePaths: async () => null, getImage: async () => null },
    platform: "linux",
    env: {},
  });
  assert.deepEqual(empty, { kind: "error", error: CLIPBOARD_EMPTY });

  const unavailable = await readClipboard({
    clipboard: {},
    platform: "linux",
    env: {},
  });
  assert.deepEqual(unavailable, {
    kind: "error",
    error: CLIPBOARD_UNAVAILABLE,
  });

  const runnerEmpty: CommandRunner = async () => result("text/plain\n");
  const waylandEmpty = await readClipboard({
    clipboard: {},
    runCommand: runnerEmpty,
    platform: "linux",
    env: { WAYLAND_DISPLAY: "wayland-0" },
  });
  assert.deepEqual(waylandEmpty, { kind: "error", error: CLIPBOARD_EMPTY });

  const nonPng = await importClipboardAttachments({
    workspace: tempDir(),
    sessionId: "s1",
    clipboard: { getImage: async () => Buffer.from("not png") },
    platform: "linux",
    env: {},
  });
  assert.deepEqual(nonPng.errors, [CLIPBOARD_NOT_PNG]);
});

test("clipboard image import saves PNG under the session attachment directory", async () => {
  const workspace = tempDir();
  try {
    const imported = await importClipboardAttachments({
      workspace,
      sessionId: "session-1",
      clipboard: { getImage: async () => PNG },
      platform: "linux",
      env: {},
    });
    assert.deepEqual(imported.errors, []);
    assert.equal(imported.attachments.length, 1);
    const [attachment] = imported.attachments;
    assert.equal(attachment.kind, "image");
    assert.equal(existsSync(attachment.path), true);
    assert.match(
      attachment.relativePath,
      /\.atom-lite[/\\]attachments[/\\]session-1[/\\].*clipboard\.png$/,
    );
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("clipboard image import enforces the size and count caps", async () => {
  const workspace = tempDir();
  try {
    const tooBig = await importClipboardAttachments({
      workspace,
      sessionId: "session-1",
      clipboard: {
        getImage: async () => Buffer.alloc(MAX_ATTACHMENT_BYTES + 1),
      },
      platform: "linux",
      env: {},
    });
    assert.deepEqual(tooBig.errors, [
      "attachment unavailable: clipboard image is larger than 20 MB",
    ]);

    const capped = await importClipboardAttachments({
      workspace,
      sessionId: "session-1",
      clipboard: { getImage: async () => PNG },
      platform: "linux",
      env: {},
      maxCount: 0,
    });
    assert.deepEqual(capped.errors, [
      "attachment unavailable: at most 10 attachments per message",
    ]);
    assert.equal(capped.attachments.length, 0);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("clipboard refuses an empty file with the empty message, not the size cap", async () => {
  const root = tempDir();
  try {
    const workspace = join(root, "project");
    mkdirSync(workspace, { recursive: true });
    const empty = join(workspace, "empty.txt");
    writeFileSync(empty, "");
    const imported = await importClipboardAttachments({
      workspace,
      sessionId: "session-1",
      clipboard: { getFilePaths: async () => [empty] },
      platform: "linux",
      env: {},
    });
    assert.equal(imported.attachments.length, 0);
    assert.deepEqual(imported.errors, [
      `attachment unavailable: ${empty} is empty`,
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("clipboard file paths inside the workspace are referenced in place and outside files are copied", async () => {
  const root = tempDir();
  try {
    const workspace = join(root, "project");
    mkdirSync(workspace, { recursive: true });
    const inside = join(workspace, "inside.txt");
    writeFileSync(inside, "inside");
    const outside = join(root, "outside.txt");
    writeFileSync(outside, "outside");

    const imported = await importClipboardAttachments({
      workspace,
      sessionId: "session-1",
      clipboard: { getFilePaths: async () => [inside, outside] },
      platform: "linux",
      env: {},
    });
    assert.deepEqual(imported.errors, []);
    assert.equal(imported.attachments.length, 2);
    assert.equal(imported.attachments[0].path, inside);
    assert.equal(imported.attachments[0].relativePath, "inside.txt");
    assert.match(
      imported.attachments[1].relativePath,
      /\.atom-lite[/\\]attachments[/\\]session-1[/\\].*outside\.txt$/,
    );

    const oversized = join(workspace, "big.bin");
    writeFileSync(oversized, "");
    truncateSync(oversized, MAX_ATTACHMENT_BYTES + 1);
    const refused = await importClipboardAttachments({
      workspace,
      sessionId: "session-1",
      clipboard: { getFilePaths: async () => [oversized] },
      platform: "linux",
      env: {},
    });
    assert.equal(refused.attachments.length, 0);
    assert.deepEqual(refused.errors, [
      `attachment unavailable: ${oversized} is larger than 20 MB`,
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
