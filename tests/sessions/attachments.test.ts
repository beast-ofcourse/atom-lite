// Contract: workspace attachment validation and the shared
// `[Attached local files]` suffix used by both the TUI and the web server.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  appendAttachmentSuffix,
  ATTACHMENT_SUFFIX,
  attachmentDirectory,
  formatAttachmentSuffix,
  formatMentionToken,
  isPngBytes,
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENTS_PER_MESSAGE,
  saveAttachmentBytes,
  stripAttachmentSuffix,
  validateAttachmentPath,
} from "../../dist/sessions/attachments.js";

function workspace(): string {
  const root = mkdtempSync(join(tmpdir(), "atom-attachments-"));
  return root;
}

test("attachment suffix appends a marker and one path per line, and strips cleanly", () => {
  assert.equal(formatAttachmentSuffix([]), "");
  const text = "Please inspect these";
  const suffixed = appendAttachmentSuffix(text, ["src/a.ts", "b c.txt"]);
  assert.equal(
    suffixed,
    "Please inspect these\n\n[Attached local files]\n- src/a.ts\n- b c.txt",
  );
  assert.equal(stripAttachmentSuffix(suffixed), text);
  assert.equal(stripAttachmentSuffix(text), text);
  assert.equal(suffixed.includes(ATTACHMENT_SUFFIX), true);
});

test("workspace validation resolves relative paths and reports relative paths", () => {
  const root = workspace();
  try {
    const ws = join(root, "project");
    mkdirSync(join(ws, "src"), { recursive: true });
    writeFileSync(join(ws, "src", "note.txt"), "hello");
    const result = validateAttachmentPath(ws, "src/note.txt");
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.relativePath, join("src", "note.txt"));
      assert.equal(result.size, 5);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("workspace validation refuses escapes, missing files, directories, and oversize files", () => {
  const root = workspace();
  try {
    const ws = join(root, "project");
    mkdirSync(ws, { recursive: true });
    writeFileSync(join(root, "outside.txt"), "outside");
    symlinkSync(join(root, "outside.txt"), join(ws, "escape.txt"));
    mkdirSync(join(ws, "dir"));
    writeFileSync(join(ws, "big.bin"), "");
    truncateSync(join(ws, "big.bin"), MAX_ATTACHMENT_BYTES + 1);

    const escape = validateAttachmentPath(ws, "../outside.txt");
    assert.equal(escape.ok, false);
    if (!escape.ok) {
      assert.equal(
        escape.error,
        "attachment unavailable: ../outside.txt is outside the workspace",
      );
    }

    const symlink = validateAttachmentPath(ws, "escape.txt");
    assert.equal(symlink.ok, false);
    if (!symlink.ok) {
      assert.equal(
        symlink.error,
        "attachment unavailable: escape.txt is outside the workspace",
      );
    }

    const missing = validateAttachmentPath(ws, "nope.txt");
    assert.equal(missing.ok, false);
    if (!missing.ok) {
      assert.equal(
        missing.error,
        "attachment unavailable: nope.txt does not exist",
      );
    }

    const dir = validateAttachmentPath(ws, "dir");
    assert.equal(dir.ok, false);
    if (!dir.ok) {
      assert.equal(dir.error, "attachment unavailable: dir is not a file");
    }

    const big = validateAttachmentPath(ws, "big.bin");
    assert.equal(big.ok, false);
    if (!big.ok) {
      assert.equal(
        big.error,
        "attachment unavailable: big.bin is larger than 20 MB",
      );
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("clipboard images are saved under the per-session attachment directory", () => {
  const root = workspace();
  try {
    const ws = join(root, "project");
    mkdirSync(ws, { recursive: true });
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    assert.equal(isPngBytes(png), true);
    assert.equal(isPngBytes(Buffer.from("not png")), false);
    const saved = saveAttachmentBytes(ws, "session-1", png, "clipboard.png");
    assert.equal(
      saved.path.startsWith(attachmentDirectory(ws, "session-1")),
      true,
    );
    assert.match(
      saved.relativePath,
      /\.atom-lite[/\\]attachments[/\\]session-1[/\\].*clipboard\.png$/,
    );
    assert.equal(saved.size, png.length);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("same-name attachments saved in the same millisecond do not overwrite each other", () => {
  const root = workspace();
  const realNow = Date.now;
  try {
    const ws = join(root, "project");
    mkdirSync(ws, { recursive: true });
    Date.now = () => 1_700_000_000_000;
    const first = saveAttachmentBytes(
      ws,
      "session-1",
      new Uint8Array([1, 2, 3]),
      "same.txt",
    );
    const second = saveAttachmentBytes(
      ws,
      "session-1",
      new Uint8Array([4, 5, 6]),
      "same.txt",
    );
    assert.notEqual(first.path, second.path);
    assert.deepEqual([...readFileSync(first.path)], [1, 2, 3]);
    assert.deepEqual([...readFileSync(second.path)], [4, 5, 6]);
  } finally {
    Date.now = realNow;
    rmSync(root, { recursive: true, force: true });
  }
});

test("mention tokens quote paths with whitespace and caps stay at the documented values", () => {
  assert.equal(formatMentionToken("src/a.ts"), "@src/a.ts");
  assert.equal(formatMentionToken("src/a b.ts"), '@"src/a b.ts"');
  assert.equal(MAX_ATTACHMENTS_PER_MESSAGE, 10);
  assert.equal(MAX_ATTACHMENT_BYTES, 20 * 1024 * 1024);
});
