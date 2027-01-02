// web protocol: workspace, files, media, questions, MCP, and tools
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { FakeProvider } from "../../dist/providers/fake.js";
import { questionTool } from "../../dist/tools/question.js";
import { parseClientMessage } from "../../dist/web/protocol.js";
import {
  buildRuntime,
  start,
  Client,
  rawStatus,
  GatedProvider,
  sha256,
  tempWorkspace,
} from "./protocol-harness.ts";

test("the workspace explorer lists directories and switches the workspace", async () => {
  const workspace = tempWorkspace("web-ws-a-");
  const nextWorkspace = tempWorkspace("web-ws-b-");
  mkdirSync(join(nextWorkspace, "nested"));
  const filePath = join(nextWorkspace, "not-a-dir.txt");
  writeFileSync(filePath, "x");
  const built = buildRuntime([], { workspace });
  const server = await start(built);
  const client = new Client(server.wsUrl);
  try {
    await client.open();
    await client.waitFor("hello");

    client.send({ type: "browse_directory", path: nextWorkspace });
    const directory = await client.waitFor("directory");
    assert.equal(directory.listing.path, nextWorkspace);
    assert.deepEqual(
      directory.listing.directories.map((item: any) => item.name),
      ["nested"],
    );
    assert.equal(directory.listing.parent, tmpdir());

    client.send({ type: "switch_workspace", path: nextWorkspace });
    const changed = await client.waitFor("workspace_changed");
    assert.equal(changed.workspace, nextWorkspace);
    assert.ok(changed.sessionId);

    client.send({ type: "browse_directory", path: filePath });
    const error = await client.waitFor("error");
    assert.match(error.message, /not a directory/);
  } finally {
    client.close();
    await server.close();
  }
});

test("effort and mode switch through the protocol and broadcast state", async () => {
  const built = buildRuntime([]);
  const applied: string[] = [];
  const server = await start(built, {
    mode: "yolo",
    effort: "medium",
    setMode: (mode) => applied.push(`mode:${mode}`),
    setEffort: (effort) => applied.push(`effort:${effort}`),
  });
  const client = new Client(server.wsUrl);
  let viewer: Client | undefined;
  try {
    await client.open();
    const hello = await client.waitFor("hello");
    assert.equal(hello.mode, "yolo");
    assert.equal(hello.effort, "medium");

    client.send({ type: "set_effort", effort: "high" });
    const high = await client.waitForMatchingFrom(
      0,
      (m) => m.type === "runtime_state" && m.effort === "high",
    );
    assert.equal(high.mode, "yolo");

    client.send({ type: "set_mode", mode: "plan" });
    const plan = await client.waitForMatchingFrom(
      0,
      (m) => m.type === "runtime_state" && m.mode === "plan",
    );
    assert.equal(plan.effort, "high");
    assert.deepEqual(applied, ["effort:high", "mode:plan"]);

    viewer = new Client(server.wsUrl);
    await viewer.open();
    const viewerHello = await viewer.waitFor("hello");
    assert.equal(viewerHello.mode, "plan");
    assert.equal(viewerHello.effort, "high");
    viewer.send({ type: "set_mode", mode: "yolo" });
    const refused = await viewer.waitFor("error");
    assert.match(refused.message, /read-only viewer/);
  } finally {
    client.close();
    viewer?.close();
    await server.close();
  }
});

test("a read-only viewer cannot browse directories or refresh models", async () => {
  const built = buildRuntime([]);
  const server = await start(built, { refreshModels: async () => [] });
  const a = new Client(server.wsUrl);
  const b = new Client(server.wsUrl);
  try {
    await a.open();
    await a.waitFor("hello");
    await b.open();
    const hello = await b.waitFor("hello");
    assert.equal(hello.readOnly, true);

    b.send({ type: "browse_directory" });
    const browseError = await b.waitForNext("error");
    assert.match(browseError.message, /read-only viewer/);

    b.send({ type: "refresh_models" });
    const refreshError = await b.waitForNext("error");
    assert.match(refreshError.message, /read-only viewer/);

    b.send({ type: "stop" });
    const stopError = await b.waitForNext("error");
    assert.match(stopError.message, /read-only viewer/);
  } finally {
    a.close();
    b.close();
    await server.close();
  }
});

test("the controller connects a provider and the key is never echoed", async () => {
  const built = buildRuntime([]);
  const seen: Array<{ id: string; key?: string }> = [];
  const server = await start(built, {
    providers: () => [
      {
        id: "subq",
        label: "SubQ",
        description: "Savant long-context",
        configured: false,
        requiresKey: true,
        keyEnv: "SUBQ_API_KEY",
        keyUrl: "https://console.subq.ai",
        local: false,
        hasKey: false,
      },
    ],
    connectProvider: async (id: string, apiKey: string | undefined) => {
      seen.push({ id, key: apiKey });
      if (apiKey === "bad") return { error: "SubQ rejected that API key" };
      return {
        provider: id,
        model: "subq-savant-1.4",
        models: [{ provider: id, model: "subq-savant-1.4" }],
        variant: "default",
      };
    },
  });
  const a = new Client(server.wsUrl);
  const b = new Client(server.wsUrl);
  try {
    await a.open();
    await a.waitFor("hello");
    await b.open();
    const helloB = await b.waitFor("hello");
    assert.equal(helloB.readOnly, true);

    a.send({ type: "list_providers" });
    const list = await a.waitFor("providers");
    assert.equal(list.providers[0].id, "subq");

    b.send({ type: "connect_provider", id: "subq", apiKey: "secret-key" });
    const refused = await b.waitForNext("error");
    assert.match(refused.message, /read-only viewer/);

    a.send({ type: "connect_provider", id: "subq", apiKey: "secret-key" });
    const changed = await a.waitFor("model_changed");
    assert.equal(changed.provider, "subq");
    assert.equal(seen[0].key, "secret-key");
    assert.ok(
      !JSON.stringify(a.messages).includes("secret-key"),
      "the key is never sent back to the browser",
    );
    assert.ok(
      !JSON.stringify(b.messages).includes("secret-key"),
      "the key is never broadcast",
    );

    a.send({ type: "connect_provider", id: "subq", apiKey: "bad" });
    const failed = await a.waitForNext("error");
    assert.match(failed.message, /rejected/);
  } finally {
    a.close();
    b.close();
    await server.close();
  }
});

test("local images are served from the workspace behind the token", async () => {
  const workspace = tempWorkspace("web-image-ws-");
  mkdirSync(join(workspace, "assets"));
  const pixel = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8AAAwAB/AF+G3FFAAAAAElFTkSuQmCC",
    "base64",
  );
  writeFileSync(join(workspace, "assets", "pixel.png"), pixel);
  writeFileSync(join(workspace, "notes.txt"), "not an image");
  const built = buildRuntime([], { workspace });
  const server = await start(built);
  try {
    const endpoint = new URL("/image", server.url);
    endpoint.searchParams.set("token", server.token);
    endpoint.searchParams.set("path", "assets/pixel.png");
    const ok = await fetch(endpoint);
    assert.equal(ok.status, 200);
    assert.match(ok.headers.get("content-type") ?? "", /^image\/png/);
    assert.deepEqual(Buffer.from(await ok.arrayBuffer()), pixel);

    endpoint.searchParams.set("path", "../../etc/passwd");
    assert.equal((await fetch(endpoint)).status, 404);
    endpoint.searchParams.set("path", "notes.txt");
    assert.equal((await fetch(endpoint)).status, 404);
    writeFileSync(join(workspace, "assets", "huge.png"), "");
    truncateSync(join(workspace, "assets", "huge.png"), 20 * 1024 * 1024 + 1);
    endpoint.searchParams.set("path", "assets/huge.png");
    const huge = await fetch(endpoint);
    assert.equal(huge.status, 413);
    assert.match(await huge.text(), /too large/i);
    symlinkSync("/etc/hosts", join(workspace, "leak.png"));
    endpoint.searchParams.set("path", "leak.png");
    assert.equal(
      (await fetch(endpoint)).status,
      404,
      "a symlink cannot escape the workspace",
    );
    endpoint.searchParams.delete("token");
    endpoint.searchParams.set("path", "assets/pixel.png");
    assert.equal((await fetch(endpoint)).status, 401);
  } finally {
    await server.close();
  }
});

test("the workspace tree lists directories first in natural order", async () => {
  const workspace = tempWorkspace("web-tree-ws-");
  mkdirSync(join(workspace, "src"));
  mkdirSync(join(workspace, "assets"));
  mkdirSync(join(workspace, "Zed"));
  writeFileSync(join(workspace, "app.ts"), "const x = 1;\n");
  writeFileSync(join(workspace, "App2.ts"), "two");
  writeFileSync(join(workspace, "app10.ts"), "ten");
  writeFileSync(join(workspace, "src", "nested.ts"), "nested");
  const built = buildRuntime([], { workspace });
  const server = await start(built);
  try {
    const endpoint = new URL("/tree", server.url);
    endpoint.searchParams.set("token", server.token);
    const root = await (await fetch(endpoint)).json();
    assert.equal(root.path, "");
    assert.equal(root.parent, null);
    assert.deepEqual(
      root.entries.map((entry: any) => entry.name),
      ["assets", "src", "Zed", "app.ts", "App2.ts", "app10.ts"],
    );
    assert.deepEqual(
      root.entries.map((entry: any) => entry.type),
      ["dir", "dir", "dir", "file", "file", "file"],
    );
    assert.deepEqual(root.entries[3], {
      name: "app.ts",
      path: "app.ts",
      type: "file",
      size: 13,
    });
    assert.equal("size" in root.entries[0], false);
    assert.equal(root.truncated, false);

    endpoint.searchParams.set("path", "src");
    const nested = await (await fetch(endpoint)).json();
    assert.equal(nested.path, "src");
    assert.equal(nested.parent, null);
    assert.deepEqual(nested.entries, [
      { name: "nested.ts", path: "src/nested.ts", type: "file", size: 6 },
    ]);
  } finally {
    await server.close();
  }
});

test("the workspace tree is token-guarded, contained, and bounded", async () => {
  const workspace = tempWorkspace("web-tree-guard-ws-");
  mkdirSync(join(workspace, "small"));
  writeFileSync(join(workspace, "small", "a.txt"), "a");
  mkdirSync(join(workspace, "many"));
  for (let index = 0; index < 505; index += 1) {
    writeFileSync(join(workspace, "many", `f${index}.txt`), "x");
  }
  for (let dir = 0; dir < 11; dir += 1) {
    const name = `bulk${dir}`;
    mkdirSync(join(workspace, name));
    for (let index = 0; index < 460; index += 1) {
      writeFileSync(join(workspace, name, `${index}.txt`), "x");
    }
  }
  symlinkSync("/etc/hosts", join(workspace, "leak.txt"));
  symlinkSync("/etc", join(workspace, "leak-dir"));
  const built = buildRuntime([], { workspace });
  const server = await start(built);
  try {
    const endpoint = new URL("/tree", server.url);
    endpoint.searchParams.set("token", server.token);

    endpoint.searchParams.set("path", "many");
    const many = await (await fetch(endpoint)).json();
    assert.equal(many.entries.length, 500);
    assert.equal(many.truncated, true);

    endpoint.searchParams.set("path", "");
    const root = await (await fetch(endpoint)).json();
    assert.equal(
      root.entries.some((entry: any) => entry.name.startsWith("leak")),
      false,
    );
    for (const path of [
      "leak.txt",
      "leak-dir",
      "../../etc",
      "a".repeat(5000),
      "small/a.txt",
    ]) {
      endpoint.searchParams.set("path", path);
      assert.equal((await fetch(endpoint)).status, 404, `path ${path}`);
    }

    endpoint.searchParams.delete("token");
    endpoint.searchParams.set("path", "small");
    assert.equal((await fetch(endpoint)).status, 401);
    endpoint.searchParams.set("token", server.token);
    assert.equal(
      (
        await fetch(endpoint, {
          headers: { Origin: "http://evil.example" },
        })
      ).status,
      403,
    );
    assert.equal(
      await rawStatus(
        server.port,
        { Host: "evil.example" },
        `/tree?path=small&token=${server.token}`,
      ),
      403,
    );

    endpoint.searchParams.set("path", "");
    endpoint.searchParams.set("recursive", "1");
    const recursive = await (await fetch(endpoint)).json();
    assert.equal(recursive.entries.length, 5000);
    assert.equal(recursive.truncated, true);
  } finally {
    await server.close();
  }
});

test("workspace files are served with revisions and hardened headers", async () => {
  const workspace = tempWorkspace("web-file-ws-");
  mkdirSync(join(workspace, "assets"));
  const source = "export const answer = 42;\n";
  const html = "<script>alert(1)</script>";
  const svg = '<svg onload="alert(1)"></svg>';
  const pdf = "%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n";
  const pixel = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8AAAwAB/AF+G3FFAAAAAElFTkSuQmCC",
    "base64",
  );
  writeFileSync(join(workspace, "src.ts"), source);
  writeFileSync(join(workspace, "page.html"), html);
  writeFileSync(join(workspace, "icon.svg"), svg);
  writeFileSync(join(workspace, "report.pdf"), pdf);
  writeFileSync(join(workspace, "assets", "pixel.png"), pixel);
  writeFileSync(join(workspace, ".env"), "TOKEN=local\n");
  writeFileSync(join(workspace, "app.lock"), "lock\n");
  writeFileSync(join(workspace, "binary.exe"), "MZ");
  writeFileSync(
    join(workspace, "huge.txt"),
    Buffer.alloc(20 * 1024 * 1024 + 1),
  );
  symlinkSync("/etc/hosts", join(workspace, "leak.txt"));
  const built = buildRuntime([], { workspace });
  const server = await start(built);
  try {
    const endpoint = new URL("/file", server.url);
    endpoint.searchParams.set("token", server.token);
    endpoint.searchParams.set("path", "src.ts");
    const ok = await fetch(endpoint);
    assert.equal(ok.status, 200);
    assert.equal(await ok.text(), source);
    assert.match(ok.headers.get("content-type") ?? "", /^text\/plain/);
    assert.equal(Number(ok.headers.get("content-length")), source.length);
    assert.equal(ok.headers.get("cache-control"), "no-store");
    assert.equal(ok.headers.get("x-content-type-options"), "nosniff");
    assert.equal(
      ok.headers.get("content-security-policy"),
      "default-src 'none'",
    );
    assert.equal(
      ok.headers.get("x-file-revision"),
      createHash("sha256").update(source).digest("hex"),
    );

    for (const [name, expected] of [
      ["page.html", html],
      ["icon.svg", svg],
    ]) {
      endpoint.searchParams.set("path", name);
      const response = await fetch(endpoint);
      assert.match(response.headers.get("content-type") ?? "", /^text\/plain/);
      assert.equal(await response.text(), expected);
    }
    endpoint.searchParams.set("path", "report.pdf");
    assert.match(
      (await fetch(endpoint)).headers.get("content-type") ?? "",
      /^application\/pdf/,
    );
    endpoint.searchParams.set("path", "assets/pixel.png");
    const image = await fetch(endpoint);
    assert.match(image.headers.get("content-type") ?? "", /^image\/png/);
    assert.deepEqual(Buffer.from(await image.arrayBuffer()), pixel);

    for (const path of [".env", "app.lock"]) {
      endpoint.searchParams.set("path", path);
      const response = await fetch(endpoint);
      assert.equal(response.status, 200, `path ${path}`);
      assert.match(response.headers.get("content-type") ?? "", /^text\/plain/);
    }

    for (const path of [
      "binary.exe",
      "huge.txt",
      "missing.txt",
      "leak.txt",
      "../../etc/passwd",
      "assets",
      "a".repeat(5000),
    ]) {
      endpoint.searchParams.set("path", path);
      assert.notEqual((await fetch(endpoint)).status, 200, `path ${path}`);
    }

    endpoint.searchParams.set("path", "src.ts");
    endpoint.searchParams.delete("token");
    assert.equal((await fetch(endpoint)).status, 401);
    endpoint.searchParams.set("token", server.token);
    assert.equal(
      (
        await fetch(endpoint, {
          headers: { Origin: "http://evil.example" },
        })
      ).status,
      403,
    );
    assert.equal(
      await rawStatus(
        server.port,
        { Host: "evil.example" },
        `/file?path=src.ts&token=${server.token}`,
      ),
      403,
    );
  } finally {
    await server.close();
  }
});

test("workspace media streams only allowlisted guarded files", async () => {
  const workspace = tempWorkspace("web-media-ws-");
  const clip = Buffer.from("0123456789abcdef");
  writeFileSync(join(workspace, "clip.mp4"), clip);
  const formats: Array<[string, string]> = [
    ["movie.webm", "video/webm"],
    ["old.mov", "video/quicktime"],
    ["film.mkv", "video/x-matroska"],
    ["tape.avi", "video/x-msvideo"],
    ["film.mpeg", "video/mpeg"],
    ["tone.mp3", "audio/mpeg"],
    ["sound.wav", "audio/wav"],
    ["note.ogg", "audio/ogg"],
    ["track.m4a", "audio/mp4"],
  ];
  for (const [name] of formats) writeFileSync(join(workspace, name), clip);
  writeFileSync(join(workspace, "page.html"), "<script>alert(1)</script>");
  writeFileSync(join(workspace, "icon.svg"), "<svg onload='alert(1)'/>");
  writeFileSync(join(workspace, "notes.txt"), "plain text");
  symlinkSync("/etc/hosts", join(workspace, "leak.mp4"));
  writeFileSync(join(workspace, "huge.mp4"), "");
  truncateSync(join(workspace, "huge.mp4"), 256 * 1024 * 1024 + 1);
  const built = buildRuntime([], { workspace });
  const server = await start(built);
  try {
    const endpoint = new URL("/media", server.url);
    endpoint.searchParams.set("token", server.token);
    endpoint.searchParams.set("path", "clip.mp4");
    const ok = await fetch(endpoint);
    assert.equal(ok.status, 200);
    assert.match(ok.headers.get("content-type") ?? "", /^video\/mp4/);
    assert.equal(Number(ok.headers.get("content-length")), clip.length);
    assert.deepEqual(Buffer.from(await ok.arrayBuffer()), clip);
    assert.equal(ok.headers.get("cache-control"), "no-store");
    assert.equal(ok.headers.get("x-content-type-options"), "nosniff");
    assert.match(
      ok.headers.get("content-security-policy") ?? "",
      /default-src 'none'.*sandbox/,
    );
    assert.equal(ok.headers.get("accept-ranges"), "bytes");
    assert.match(ok.headers.get("etag") ?? "", /^W\//);
    assert.ok(ok.headers.get("last-modified"));

    for (const [name, mime] of formats) {
      endpoint.searchParams.set("path", name);
      const response = await fetch(endpoint);
      assert.equal(response.status, 200, `path ${name}`);
      assert.equal(
        response.headers.get("content-type"),
        mime,
        `MIME for ${name}`,
      );
      await response.arrayBuffer();
    }

    for (const path of [
      "page.html",
      "icon.svg",
      "notes.txt",
      "leak.mp4",
      "../../etc/passwd",
      "missing.mp4",
      "a".repeat(5000),
    ]) {
      endpoint.searchParams.set("path", path);
      assert.notEqual((await fetch(endpoint)).status, 200, `path ${path}`);
    }
    endpoint.searchParams.set("path", "huge.mp4");
    assert.equal((await fetch(endpoint)).status, 413, "streaming cap");

    endpoint.searchParams.set("path", "clip.mp4");
    endpoint.searchParams.delete("token");
    assert.equal((await fetch(endpoint)).status, 401);
    endpoint.searchParams.set("token", server.token);
    assert.equal(
      (
        await fetch(endpoint, {
          headers: { Origin: "http://evil.example" },
        })
      ).status,
      403,
    );
    assert.equal(
      await rawStatus(
        server.port,
        { Host: "evil.example" },
        `/media?path=clip.mp4&token=${server.token}`,
      ),
      403,
    );
  } finally {
    await server.close();
  }
});

test("media byte ranges negotiate 206 and 416 with validators", async () => {
  const workspace = tempWorkspace("web-range-ws-");
  const clip = Buffer.from("0123456789abcdef");
  writeFileSync(join(workspace, "clip.mp4"), clip);
  const built = buildRuntime([], { workspace });
  const server = await start(built);
  try {
    const endpoint = new URL("/media", server.url);
    endpoint.searchParams.set("token", server.token);
    endpoint.searchParams.set("path", "clip.mp4");

    const full = await fetch(endpoint);
    assert.equal(full.status, 200);
    const etag = full.headers.get("etag")!;
    await full.arrayBuffer();

    const partial = await fetch(endpoint, {
      headers: { Range: "bytes=2-5" },
    });
    assert.equal(partial.status, 206);
    assert.equal(partial.headers.get("content-range"), "bytes 2-5/16");
    assert.equal(Number(partial.headers.get("content-length")), 4);
    assert.equal(partial.headers.get("etag"), etag);
    assert.equal(await partial.text(), "2345");

    const openEnded = await fetch(endpoint, {
      headers: { Range: "bytes=12-" },
    });
    assert.equal(openEnded.status, 206);
    assert.equal(openEnded.headers.get("content-range"), "bytes 12-15/16");
    assert.equal(await openEnded.text(), "cdef");

    const suffix = await fetch(endpoint, { headers: { Range: "bytes=-4" } });
    assert.equal(suffix.status, 206);
    assert.equal(suffix.headers.get("content-range"), "bytes 12-15/16");
    assert.equal(await suffix.text(), "cdef");

    const clipped = await fetch(endpoint, {
      headers: { Range: "bytes=10-99" },
    });
    assert.equal(clipped.status, 206);
    assert.equal(clipped.headers.get("content-range"), "bytes 10-15/16");
    assert.equal(await clipped.text(), "abcdef");

    for (const range of ["bytes=16-", "bytes=5-2", "bytes=-0"]) {
      const invalid = await fetch(endpoint, { headers: { Range: range } });
      assert.equal(invalid.status, 416, `range ${range}`);
      assert.equal(invalid.headers.get("content-range"), "bytes */16");
      assert.equal(invalid.headers.get("accept-ranges"), "bytes");
    }

    const notModified = await fetch(endpoint, {
      headers: { "If-None-Match": etag },
    });
    assert.equal(notModified.status, 304);
    assert.equal(notModified.headers.get("etag"), etag);

    const staleRange = await fetch(endpoint, {
      headers: { Range: "bytes=2-5", "If-Range": '"stale"' },
    });
    assert.equal(staleRange.status, 200, "a stale If-Range ignores the range");
    assert.equal(await staleRange.text(), "0123456789abcdef");
  } finally {
    await server.close();
  }
});

test("office engine assets are served from a strict same-origin allowlist", async () => {
  const built = buildRuntime([]);
  const server = await start(built);
  try {
    const endpoint = new URL(
      "/engine/@betteroffice/xlsx/dist/index.js",
      server.url,
    );
    endpoint.searchParams.set("token", server.token);
    const module = await fetch(endpoint);
    assert.equal(module.status, 200);
    assert.match(module.headers.get("content-type") ?? "", /javascript/);
    assert.equal(module.headers.get("cache-control"), "no-store");
    assert.equal(module.headers.get("x-content-type-options"), "nosniff");
    assert.ok((await module.text()).length > 0);

    const wasm = await fetch(
      new URL(
        `/engine/@betteroffice/pptx/dist/generated/pptx_wasm_bg.wasm?token=${server.token}`,
        server.url,
      ),
    );
    assert.equal(wasm.status, 200);
    assert.equal(wasm.headers.get("content-type"), "application/wasm");
    await wasm.arrayBuffer();

    const esm = await fetch(
      new URL(
        `/engine/@betteroffice/docx/dist/core.mjs?token=${server.token}`,
        server.url,
      ),
    );
    assert.equal(esm.status, 200);
    assert.match(esm.headers.get("content-type") ?? "", /javascript/);

    const ghosttyDist = resolve("node_modules/ghostty-web/dist");
    if (existsSync(ghosttyDist)) {
      const asset = readdirSync(ghosttyDist).find((name) =>
        /\.(js|mjs|wasm|woff2?)$/.test(name),
      );
      if (asset) {
        const engine = await fetch(
          new URL(
            `/engine/ghostty-web/dist/${asset}?token=${server.token}`,
            server.url,
          ),
        );
        assert.equal(engine.status, 200);
        assert.match(
          engine.headers.get("content-type") ?? "",
          /javascript|wasm|font/,
        );
        assert.equal(engine.headers.get("cache-control"), "no-store");
        assert.equal(engine.headers.get("x-content-type-options"), "nosniff");
      }
    }

    for (const path of [
      "/engine/evil/index.js",
      "/engine/@betteroffice/xlsx/package.json",
      "/engine/@betteroffice/xlsx/%2e%2e%2f%2e%2e%2fpackage.json",
      "/engine/@betteroffice/xlsx/dist/missing.js",
      "/engine/ghostty-web/package.json",
      "/engine/ghostty-web/src/index.js",
      "/engine/ghostty-web/%2e%2e%2fpackage.json",
      "/engine/ghostty-web/dist/missing.js",
    ]) {
      assert.notEqual(
        (await fetch(new URL(`${path}?token=${server.token}`, server.url)))
          .status,
        200,
        `asset ${path}`,
      );
    }

    assert.equal(
      (await fetch(new URL(endpoint.pathname, server.url))).status,
      401,
    );
    const ghostty = new URL("/engine/ghostty-web/dist/index.js", server.url);
    ghostty.searchParams.set("token", server.token);
    assert.equal(
      (await fetch(new URL(ghostty.pathname, server.url))).status,
      401,
    );
    assert.equal(
      (await fetch(ghostty, { headers: { Origin: "http://evil.example" } }))
        .status,
      403,
    );
    assert.equal(
      await rawStatus(
        server.port,
        { Host: "evil.example" },
        `${ghostty.pathname}?token=${server.token}`,
      ),
      403,
    );
    assert.equal(
      (await fetch(endpoint, { headers: { Origin: "http://evil.example" } }))
        .status,
      403,
    );
    assert.equal(
      await rawStatus(
        server.port,
        { Host: "evil.example" },
        `${endpoint.pathname}?token=${server.token}`,
      ),
      403,
    );
  } finally {
    await server.close();
  }
});

test("no-preview downloads are guarded attachments", async () => {
  const workspace = tempWorkspace("web-download-ws-");
  const bytes = Buffer.from("binary archive bytes");
  writeFileSync(join(workspace, "archive.zip"), bytes);
  writeFileSync(join(workspace, "notes.txt"), "plain text");
  symlinkSync("/etc/hosts", join(workspace, "leak.zip"));
  const built = buildRuntime([], { workspace });
  const server = await start(built);
  try {
    const endpoint = new URL("/download", server.url);
    endpoint.searchParams.set("token", server.token);
    endpoint.searchParams.set("path", "archive.zip");
    const ok = await fetch(endpoint);
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get("content-type"), "application/octet-stream");
    assert.match(
      ok.headers.get("content-disposition") ?? "",
      /^attachment; filename="archive\.zip"$/,
    );
    assert.equal(ok.headers.get("cache-control"), "no-store");
    assert.equal(ok.headers.get("x-content-type-options"), "nosniff");
    assert.match(
      ok.headers.get("content-security-policy") ?? "",
      /default-src 'none'.*sandbox/,
    );
    assert.deepEqual(Buffer.from(await ok.arrayBuffer()), bytes);

    endpoint.searchParams.set("path", "notes.txt");
    assert.equal((await fetch(endpoint)).status, 200);

    for (const path of [
      "leak.zip",
      "../../etc/passwd",
      "missing.zip",
      "a".repeat(5000),
    ]) {
      endpoint.searchParams.set("path", path);
      assert.notEqual((await fetch(endpoint)).status, 200, `path ${path}`);
    }

    endpoint.searchParams.set("path", "archive.zip");
    endpoint.searchParams.delete("token");
    assert.equal((await fetch(endpoint)).status, 401);
    endpoint.searchParams.set("token", server.token);
    assert.equal(
      (await fetch(endpoint, { headers: { Origin: "http://evil.example" } }))
        .status,
      403,
    );
    assert.equal(
      await rawStatus(
        server.port,
        { Host: "evil.example" },
        `/download?path=archive.zip&token=${server.token}`,
      ),
      403,
    );
  } finally {
    await server.close();
  }
});

test("the workspace diff returns real hunks behind the token", async () => {
  const workspace = tempWorkspace("web-diff-ws-");
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: workspace, stdio: "pipe" });
  writeFileSync(join(workspace, "app.ts"), "one\ntwo\nthree\n");
  git("init", "-q");
  git("config", "user.email", "test@example.test");
  git("config", "user.name", "Test");
  git("add", ".");
  git("commit", "-qm", "initial");
  writeFileSync(join(workspace, "app.ts"), "one\nTWO\nthree\nfour\n");
  const built = buildRuntime([], { workspace });
  const server = await start(built);
  try {
    const endpoint = new URL("/diff", server.url);
    endpoint.searchParams.set("token", server.token);
    const diff = await (await fetch(endpoint)).json();
    assert.equal(diff.truncated, false);
    assert.equal(diff.entries.length, 1);
    const entry = diff.entries[0];
    assert.equal(entry.path, "app.ts");
    assert.equal(entry.added, 2);
    assert.equal(entry.deleted, 1);
    assert.equal(entry.summary, "+2 -1");
    assert.equal(entry.hunks.length, 1);
    assert.match(entry.hunks[0].header, /^@@/);
    assert.deepEqual(
      entry.hunks[0].lines.filter((line: any) => line.type !== "context"),
      [
        { type: "del", text: "two" },
        { type: "add", text: "TWO" },
        { type: "add", text: "four" },
      ],
    );
    assert.equal(
      entry.hunks[0].lines.some((line: any) => line.text === "one"),
      true,
    );

    endpoint.searchParams.delete("token");
    assert.equal((await fetch(endpoint)).status, 401);
    endpoint.searchParams.set("token", server.token);
    assert.equal(
      (
        await fetch(endpoint, {
          headers: { Origin: "http://evil.example" },
        })
      ).status,
      403,
    );
    assert.equal(
      await rawStatus(
        server.port,
        { Host: "evil.example" },
        `/diff?token=${server.token}`,
      ),
      403,
    );

    const emptyWorkspace = tempWorkspace("web-diff-empty-ws-");
    const emptyServer = await start(
      buildRuntime([], { workspace: emptyWorkspace }),
    );
    try {
      const emptyEndpoint = new URL("/diff", emptyServer.url);
      emptyEndpoint.searchParams.set("token", emptyServer.token);
      const empty = await (await fetch(emptyEndpoint)).json();
      assert.deepEqual(empty, { entries: [], truncated: false });
    } finally {
      await emptyServer.close();
    }
  } finally {
    await server.close();
  }
});

test("the workspace diff caps files and lines", async () => {
  const workspace = tempWorkspace("web-diff-caps-ws-");
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: workspace, stdio: "pipe" });
  const files = 205;
  for (let index = 0; index < files; index += 1) {
    writeFileSync(join(workspace, `file${index}.txt`), "old\n");
  }
  git("init", "-q");
  git("config", "user.email", "test@example.test");
  git("config", "user.name", "Test");
  git("add", ".");
  git("commit", "-qm", "initial");
  for (let index = 0; index < files; index += 1) {
    const changed =
      index === 0
        ? Array.from({ length: 20_500 }, (_, line) => `line ${line}`).join("\n")
        : "new\n";
    writeFileSync(join(workspace, `file${index}.txt`), changed);
  }
  const built = buildRuntime([], { workspace });
  const server = await start(built);
  try {
    const endpoint = new URL("/diff", server.url);
    endpoint.searchParams.set("token", server.token);
    const diff = await (await fetch(endpoint)).json();
    assert.equal(diff.truncated, true);
    assert.ok(diff.entries.length <= 200);
    const lines = diff.entries.reduce(
      (total: number, entry: any) =>
        total +
        entry.hunks.reduce(
          (sum: number, hunk: any) => sum + hunk.lines.length,
          0,
        ),
      0,
    );
    assert.ok(lines <= 20_000);
  } finally {
    await server.close();
  }
});

test("overlay data is fetched from the runtime on demand", async () => {
  const built = buildRuntime([]);
  const server = await start(built, {
    refreshModels: async () => [
      { provider: "live", model: "live-model", label: "Live" },
    ],
    skills: () => [
      { name: "review", description: "Review changes", scope: "global" },
    ],
    mcpStatus: () => [
      {
        name: "filesystem",
        state: "ready",
        enabled: true,
        requiresApproval: false,
        toolCount: 2,
        tools: ["read", "list"],
      },
    ],
  });
  const client = new Client(server.wsUrl);
  try {
    await client.open();
    await client.waitFor("hello");

    client.send({ type: "refresh_models" });
    const models = await client.waitFor("models");
    assert.deepEqual(models.models, [
      { provider: "live", model: "live-model", label: "Live" },
    ]);

    client.send({ type: "list_skills" });
    const skills = await client.waitFor("skills");
    assert.equal(skills.skills[0].name, "review");

    client.send({ type: "list_mcp" });
    const mcp = await client.waitFor("mcp");
    assert.equal(mcp.servers[0].name, "filesystem");
    assert.equal(mcp.servers[0].toolCount, 2);
  } finally {
    client.close();
    await server.close();
  }
});

test("attached files are saved and referenced by the next turn", async () => {
  const built = buildRuntime([{ text: "done" }]);
  const server = await start(built);
  const client = new Client(server.wsUrl);
  try {
    await client.open();
    await client.waitFor("hello");

    client.send({
      type: "attach_file",
      id: "upload-1",
      name: "notes.txt",
      mime: "text/plain",
      data: Buffer.from("hello attachment", "utf8").toString("base64"),
    });
    const attachment = await client.waitFor("attachment");
    assert.equal(attachment.id, "upload-1");
    assert.match(attachment.name, /^notes\.txt$/);
    assert.ok(attachment.path.includes(built.workspace));
    assert.equal(attachment.size, 16);

    client.send({ type: "input", text: "read the attachment" });
    await client.waitFor("turn_end");
    const user = built.session.events.find(
      (event) => event.type === "user_message",
    );
    assert.match(JSON.stringify(user), /Attached local files/);
    assert.match(JSON.stringify(user), /notes\.txt/);

    client.send({ type: "remove_attachment", path: attachment.path });
    const removed = await client.waitFor("attachment_removed");
    assert.equal(removed.path, attachment.path);
    assert.equal(existsSync(attachment.path), false);
  } finally {
    client.close();
    await server.close();
  }
});

test("agent profiles list and switch only between turns", async () => {
  const catalog = [
    { name: "default", description: "Default", source: "bundled" },
    { name: "reviewer", description: "Code reviewer", source: "bundled" },
  ];
  let active = "default";
  const provider = new GatedProvider();
  const built = buildRuntime([], { provider });
  const server = await start(built, {
    agent: active,
    agents: () => catalog,
    switchAgent: (name: string) => {
      if (!catalog.some((agent) => agent.name === name)) {
        return { error: `unknown agent: ${name}` };
      }
      active = name;
      return { agent: name, agents: catalog };
    },
  });
  const client = new Client(server.wsUrl);
  try {
    await client.open();
    const hello = await client.waitFor("hello");
    assert.equal(hello.agent, "default");
    assert.deepEqual(
      hello.agents.map((agent: any) => agent.name),
      ["default", "reviewer"],
    );

    client.send({ type: "list_agents" });
    const listed = await client.waitFor("agents");
    assert.equal(listed.active, "default");
    assert.equal(listed.agents.length, 2);

    client.send({ type: "switch_agent", name: "reviewer" });
    const changed = await client.waitForNext("agent_changed");
    assert.equal(changed.agent, "reviewer");
    assert.equal(active, "reviewer");

    client.send({ type: "input", text: "hold the turn" });
    await client.waitForNext("turn_start");
    client.send({ type: "switch_agent", name: "default" });
    const error = await client.waitForNext("error");
    assert.match(error.message, /cannot switch agent while a turn is running/);
    assert.equal(active, "reviewer");

    provider.open();
    await client.waitForNext("turn_end");
    client.send({ type: "switch_agent", name: "default" });
    const back = await client.waitForNext("agent_changed");
    assert.equal(back.agent, "default");
    assert.equal(active, "default");
  } finally {
    client.close();
    await server.close();
  }
});

test("the native workspace picker switches and cancels cleanly", async () => {
  const target = tempWorkspace("web-picked-");
  let next: string | null = target;
  const built = buildRuntime([]);
  const server = await start(built, {
    pickDirectory: async () => next,
  });
  const client = new Client(server.wsUrl);
  try {
    await client.open();
    const hello = await client.waitFor("hello");

    client.send({ type: "pick_workspace" });
    const changed = await client.waitFor("workspace_changed");
    assert.equal(changed.workspace, target);
    assert.notEqual(changed.sessionId, hello.sessionId);

    next = null;
    client.send({ type: "pick_workspace" });
    await client.waitFor("workspace_pick_cancelled");
    assert.equal(
      client.messages.filter((message) => message.type === "workspace_changed")
        .length,
      1,
    );
  } finally {
    client.close();
    await server.close();
  }
});

test("question requests are answered from the browser", async () => {
  const questions = { handler: undefined, nonInteractive: true };
  const provider = new FakeProvider([
    {
      toolCalls: [
        {
          id: "q1",
          name: "question",
          arguments: {
            questions: [
              {
                question: "Which color?",
                header: "Color",
                options: [
                  { label: "Blue", description: "Cool" },
                  { label: "Red", description: "Warm" },
                ],
              },
            ],
          },
        },
      ],
    },
    { text: "done" },
  ]);
  const built = buildRuntime([], {
    provider,
    tools: [questionTool],
    questions,
  });
  const server = await start(built, { questions });
  const client = new Client(server.wsUrl);
  try {
    await client.open();
    await client.waitFor("hello");
    client.send({ type: "input", text: "ask me" });
    const request = await client.waitFor("question_request");
    assert.equal(request.questions[0].header, "Color");
    assert.equal(request.questions[0].options.length, 2);

    client.send({
      type: "question_response",
      id: request.id,
      answers: [["Blue"]],
    });
    await client.waitFor("question_resolved");
    await client.waitFor("turn_end");

    const result = built.session.events.find(
      (event: any) => event.type === "tool_result",
    );
    assert.match(result.content, /"Which color\?"="Blue"/);
  } finally {
    client.close();
    await server.close();
  }
});

test("dismissing a browser question stops the turn", async () => {
  const questions = { handler: undefined, nonInteractive: true };
  const provider = new FakeProvider([
    {
      toolCalls: [
        {
          id: "q2",
          name: "question",
          arguments: {
            questions: [
              {
                question: "Continue?",
                header: "Continue",
                options: [{ label: "Yes", description: "Proceed" }],
              },
            ],
          },
        },
      ],
    },
    { text: "should not be used" },
  ]);
  const built = buildRuntime([], {
    provider,
    tools: [questionTool],
    questions,
  });
  const server = await start(built, { questions });
  const client = new Client(server.wsUrl);
  try {
    await client.open();
    await client.waitFor("hello");
    client.send({ type: "input", text: "ask me" });
    const request = await client.waitFor("question_request");
    client.send({ type: "question_dismiss", id: request.id });
    await client.waitFor("question_resolved");
    await client.waitFor("turn_end");

    const result = built.session.events.find(
      (event: any) => event.type === "tool_result",
    );
    assert.equal(result.content, "The user dismissed this question");
    assert.ok(
      !built.session.events.some(
        (event: any) =>
          event.type === "assistant_message" &&
          JSON.stringify(event).includes("should not be used"),
      ),
    );
  } finally {
    client.close();
    await server.close();
  }
});

test("mcp servers connect and disconnect from the browser", async () => {
  let servers = [
    {
      name: "fs",
      state: "disabled",
      enabled: false,
      requiresApproval: false,
      toolCount: 0,
      tools: [],
    },
  ];
  const built = buildRuntime([]);
  const server = await start(built, {
    mcpStatus: () => servers,
    setMcpEnabled: (name: string, enabled: boolean) => {
      if (name !== "fs") throw new Error(`Unknown MCP server: ${name}`);
      servers = [
        {
          ...servers[0],
          enabled,
          state: enabled ? "ready" : "disabled",
          toolCount: enabled ? 1 : 0,
          tools: enabled ? ["mcp__fs__read"] : [],
        },
      ];
      return servers;
    },
  });
  const client = new Client(server.wsUrl);
  try {
    await client.open();
    await client.waitFor("hello");

    client.send({ type: "list_mcp" });
    const before = await client.waitFor("mcp");
    assert.equal(before.servers[0].state, "disabled");

    client.send({ type: "set_mcp_enabled", name: "fs", enabled: true });
    const connected = await client.waitForNext("mcp");
    assert.equal(connected.servers[0].state, "ready");
    assert.equal(connected.servers[0].toolCount, 1);

    client.send({ type: "set_mcp_enabled", name: "fs", enabled: false });
    const disconnected = await client.waitForNext("mcp");
    assert.equal(disconnected.servers[0].state, "disabled");
    assert.equal(disconnected.servers[0].toolCount, 0);
  } finally {
    client.close();
    await server.close();
  }
});

test("tools list and toggle over the web protocol", async () => {
  let snapshot = {
    entries: [
      {
        name: "bash",
        description: "Run commands",
        origin: { kind: "builtin" },
        exposure: "direct",
        state: "on",
        disabledByUser: false,
      },
      {
        name: "webfetch",
        description: "Fetch URL",
        origin: { kind: "builtin" },
        exposure: "direct",
        state: "off",
        disabledByUser: true,
      },
      {
        name: "mcp__fs__read",
        description: "Read via MCP",
        origin: { kind: "mcp", server: "fs" },
        exposure: "direct",
        state: "locked",
        reason: "MCP server disabled",
        disabledByUser: false,
      },
    ],
    disabledCount: 1,
  };
  const changed: Array<[string, boolean]> = [];
  const built = buildRuntime([]);
  const server = await start(built, {
    toolsStatus: () => snapshot,
    setToolEnabled: (name: string, enabled: boolean) => {
      changed.push([name, enabled]);
      if (name === "mcp__fs__read") {
        throw new Error("tool mcp__fs__read is locked: MCP server disabled");
      }
      const entry = snapshot.entries.find((item) => item.name === name);
      if (!entry) throw new Error(`unknown tool: ${name}`);
      const entries = snapshot.entries.map((item) =>
        item.name === name
          ? {
              ...item,
              state: enabled ? "on" : "off",
              disabledByUser: !enabled,
              reason: undefined,
            }
          : item,
      );
      snapshot = {
        entries,
        disabledCount: entries.filter((item) => item.state === "off").length,
      } as typeof snapshot;
      return snapshot;
    },
  });
  const client = new Client(server.wsUrl);
  const other = new Client(server.wsUrl);
  try {
    await client.open();
    await other.open();
    await client.waitFor("hello");
    await other.waitFor("hello");

    client.send({ type: "list_tools" });
    const listed = await client.waitFor("tools");
    assert.equal(listed.entries.length, 3);
    assert.equal(listed.disabledCount, 1);
    assert.equal(
      listed.entries.find((entry: any) => entry.name === "webfetch").state,
      "off",
    );

    client.send({ type: "set_tool_enabled", name: "bash", enabled: false });
    const updated = await client.waitForNext("tools");
    assert.equal(updated.disabledCount, 2);
    assert.equal(
      updated.entries.find((entry: any) => entry.name === "bash").state,
      "off",
    );
    const broadcast = await other.waitFor("tools");
    assert.equal(broadcast.disabledCount, 2);
    assert.deepEqual(changed, [["bash", false]]);

    client.send({
      type: "set_tool_enabled",
      name: "mcp__fs__read",
      enabled: true,
    });
    const locked = await client.waitForNext("error");
    assert.match(locked.message, /is locked: MCP server disabled/);
    assert.equal(snapshot.disabledCount, 2);

    client.send({ type: "set_tool_enabled", name: "ghost", enabled: true });
    const unknown = await client.waitForNext("error");
    assert.match(unknown.message, /unknown tool: ghost/);
  } finally {
    client.close();
    other.close();
    await server.close();
  }
});

test("set_tool_enabled reports when tool switching is unavailable", async () => {
  const built = buildRuntime([]);
  const server = await start(built);
  const client = new Client(server.wsUrl);
  try {
    await client.open();
    await client.waitFor("hello");
    client.send({ type: "set_tool_enabled", name: "bash", enabled: false });
    const err = await client.waitForNext("error");
    assert.equal(err.message, "tool switching is disabled");
  } finally {
    client.close();
    await server.close();
  }
});

test("set_tool_enabled rejects while a turn runs and for viewers", async () => {
  const provider = new GatedProvider();
  const built = buildRuntime([{ text: "never sent" }], { provider });
  let calls = 0;
  const server = await start(built, {
    toolsStatus: () => ({ entries: [], disabledCount: 0 }),
    setToolEnabled: () => {
      calls += 1;
      return { entries: [], disabledCount: 0 };
    },
  });
  const client = new Client(server.wsUrl);
  const viewer = new Client(server.wsUrl);
  try {
    await client.open();
    await viewer.open();
    await client.waitFor("hello");
    await viewer.waitFor("hello");

    client.send({ type: "input", text: "running prompt" });
    await client.waitFor("turn_start");
    client.send({ type: "set_tool_enabled", name: "bash", enabled: false });
    const running = await client.waitForNext("error");
    assert.match(
      running.message,
      /cannot change tools while a turn is running/,
    );

    viewer.send({ type: "set_tool_enabled", name: "bash", enabled: false });
    const denied = await viewer.waitForNext("error");
    assert.match(denied.message, /read-only viewer/);
    assert.equal(calls, 0);

    provider.open();
    await client.waitFor("turn_end");
    client.send({ type: "set_tool_enabled", name: "bash", enabled: false });
    const applied = await client.waitForNext("tools");
    assert.equal(applied.type, "tools");
    assert.equal(calls, 1);
  } finally {
    client.close();
    viewer.close();
    await server.close();
  }
});

test("tools frames validate at the wire boundary", () => {
  assert.deepEqual(parseClientMessage(JSON.stringify({ type: "list_tools" })), {
    message: { type: "list_tools" },
  });
  assert.deepEqual(
    parseClientMessage(
      JSON.stringify({
        type: "set_tool_enabled",
        name: " bash ",
        enabled: false,
      }),
    ),
    { message: { type: "set_tool_enabled", name: "bash", enabled: false } },
  );
  assert.deepEqual(
    parseClientMessage(
      JSON.stringify({ type: "set_tool_enabled", name: "", enabled: false }),
    ),
    { error: "set_tool_enabled needs a tool name" },
  );
  assert.deepEqual(
    parseClientMessage(
      JSON.stringify({ type: "set_tool_enabled", name: "bash", enabled: "no" }),
    ),
    { error: "set_tool_enabled needs an enabled boolean" },
  );
});
