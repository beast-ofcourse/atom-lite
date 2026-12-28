// E2E (PTY): Ctrl+V in the TUI reads a clipboard image through the Wayland
// fallback, saves it inside the workspace, attaches it to the prompt, and the
// existing read-tool pipeline delivers it to the model as image input.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  createWorkspace,
  lastUserText,
  requestHasImage,
  sleep,
  sseText,
  sseToolCall,
  startStubProvider,
  startTui,
} from "./harness.ts";

const PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

function writeFakeWlPaste(dir: string, pngPath: string): void {
  const script = `#!/bin/sh
case "$1" in
  --list-types) printf '%s\\n' "image/png"; exit 0 ;;
  --no-newline)
    if [ "$3" = "image/png" ]; then /bin/cat "${pngPath}"; exit 0; fi
    exit 1 ;;
esac
exit 1
`;
  const file = join(dir, "wl-paste");
  writeFileSync(file, script);
  chmodSync(file, 0o755);
}

function writeEmptyWlPaste(dir: string): void {
  const file = join(dir, "wl-paste");
  writeFileSync(file, "#!/bin/sh\nexit 0\n");
  chmodSync(file, 0o755);
}

test("TUI ctrl+v attaches a clipboard image and sends it to the model", async () => {
  const stub = await startStubProvider((n, request) => {
    if (n === 1) {
      const match = lastUserText(request).match(
        /(\.atom-lite\/attachments\/[^\s]+\/[\w.-]+clipboard\.png)/,
      );
      assert.ok(
        match,
        `attached path missing from prompt: ${lastUserText(request)}`,
      );
      return sseToolCall("call_read_1", "read", { path: match[1] });
    }
    return sseText("IMAGE-SEEN");
  });
  const ws = createWorkspace({ port: stub.port });
  const fixturePng = join(ws.root, "fixture.png");
  const pngBytes = Buffer.from(PNG_BASE64, "base64");
  writeFileSync(fixturePng, pngBytes);
  const binDir = join(ws.root, "bin");
  mkdirSync(binDir, { recursive: true });
  writeFakeWlPaste(binDir, fixturePng);
  const tui = startTui(ws, {
    env: {
      PATH: binDir,
      WAYLAND_DISPLAY: "wayland-0",
      DISPLAY: "",
    },
  });
  try {
    await tui.waitFor("ready", 0, "TUI footer");
    const since = tui.length();
    tui.proc.write("\x16");
    await tui.waitFor(
      "attached image: .atom-lite/attachments/",
      since,
      "attachment confirmation",
    );
    await sleep(200);
    tui.proc.write(" what is this?");
    await sleep(200);
    tui.proc.write("\r");
    await tui.waitFor("IMAGE-SEEN", since, "model reply");

    assert.equal(stub.requests.length, 2);
    const prompt = lastUserText(stub.requests[0]);
    assert.match(prompt, /\[Attached local files\]/);
    const pathMatch = prompt.match(
      /- (\.atom-lite\/attachments\/[^\s]+\/[\w.-]+clipboard\.png)/,
    );
    assert.ok(pathMatch, prompt);
    const savedPath = join(ws.project, pathMatch[1]);
    assert.equal(existsSync(savedPath), true);
    assert.deepEqual(readFileSync(savedPath), pngBytes);
    assert.equal(requestHasImage(stub.requests[1]), true);
  } finally {
    tui.kill();
    ws.cleanup();
    await stub.close();
  }
});

test("TUI ctrl+v with an empty clipboard reports it and sends nothing attached", async () => {
  const stub = await startStubProvider(() => sseText("PLAIN-REPLY"));
  const ws = createWorkspace({ port: stub.port });
  const binDir = join(ws.root, "bin");
  mkdirSync(binDir, { recursive: true });
  writeEmptyWlPaste(binDir);
  const tui = startTui(ws, {
    env: {
      PATH: binDir,
      WAYLAND_DISPLAY: "wayland-0",
      DISPLAY: "",
    },
  });
  try {
    await tui.waitFor("ready", 0, "TUI footer");
    const since = tui.length();
    tui.proc.write("\x16");
    await tui.waitFor(
      "no image or files in clipboard",
      since,
      "empty clipboard message",
    );
    const attachmentsDir = join(ws.project, ".atom-lite", "attachments");
    assert.equal(
      existsSync(attachmentsDir) ? readdirSync(attachmentsDir).length : 0,
      0,
    );
    tui.proc.write("just text");
    await sleep(200);
    tui.proc.write("\r");
    await tui.waitFor("PLAIN-REPLY", since, "model reply");
    assert.equal(stub.requests.length, 1);
    assert.equal(
      lastUserText(stub.requests[0]).includes("[Attached local files]"),
      false,
    );
  } finally {
    tui.kill();
    ws.cleanup();
    await stub.close();
  }
});

test("TUI ctrl+v rejects a non-PNG clipboard image", async () => {
  const stub = await startStubProvider(() => sseText("NEVER"));
  const ws = createWorkspace({ port: stub.port });
  const fixture = join(ws.root, "not-png.bin");
  writeFileSync(fixture, Buffer.from("not a png"));
  const binDir = join(ws.root, "bin");
  mkdirSync(binDir, { recursive: true });
  writeFakeWlPaste(binDir, fixture);
  const tui = startTui(ws, {
    env: {
      PATH: binDir,
      WAYLAND_DISPLAY: "wayland-0",
      DISPLAY: "",
    },
  });
  try {
    await tui.waitFor("ready", 0, "TUI footer");
    const since = tui.length();
    tui.proc.write("\x16");
    await tui.waitFor(
      "clipboard image is not a PNG image",
      since,
      "non-PNG refusal",
    );
    assert.equal(stub.requests.length, 0);
  } finally {
    tui.kill();
    ws.cleanup();
    await stub.close();
  }
});

test("TUI pasteImage null disables ctrl+v", async () => {
  const stub = await startStubProvider(() => sseText("DISABLED-REPLY"));
  const ws = createWorkspace({
    port: stub.port,
    config: { keybindings: { pasteImage: null } },
  });
  const fixture = join(ws.root, "fixture.png");
  writeFileSync(fixture, Buffer.from(PNG_BASE64, "base64"));
  const binDir = join(ws.root, "bin");
  mkdirSync(binDir, { recursive: true });
  writeFakeWlPaste(binDir, fixture);
  const tui = startTui(ws, {
    env: {
      PATH: binDir,
      WAYLAND_DISPLAY: "wayland-0",
      DISPLAY: "",
    },
  });
  try {
    await tui.waitFor("ready", 0, "TUI footer");
    const since = tui.length();
    tui.proc.write("\x16");
    await sleep(500);
    tui.proc.write("plain");
    await sleep(200);
    tui.proc.write("\r");
    await tui.waitFor("DISABLED-REPLY", since, "model reply");
    assert.equal(stub.requests.length, 1);
    assert.equal(
      lastUserText(stub.requests[0]).includes("[Attached local files]"),
      false,
    );
  } finally {
    tui.kill();
    ws.cleanup();
    await stub.close();
  }
});
