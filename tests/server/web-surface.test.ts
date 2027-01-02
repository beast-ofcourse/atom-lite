import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import vm from "node:vm";
import {
  createWebSurface,
  webThemeFor,
  webThemeNameFor,
  type WebSurfaceOptions,
} from "../../dist/server/web-surface.js";
import type { AuthorizedRequest } from "../../dist/server/interfaces.js";

function sha256(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function defaultAuth(
  overrides: Partial<AuthorizedRequest> = {},
): AuthorizedRequest {
  return {
    credential: "daemon-secret-password",
    pageToken: "default-page-token",
    kind: "bearer",
    isSessionToken: false,
    ...overrides,
  };
}

interface TestServer {
  baseUrl: string;
  port: number;
  handledPaths: Array<{ method: string; pathname: string; handled: boolean }>;
  setAuth(next: AuthorizedRequest): void;
  close(): Promise<void>;
}

async function startSurfaceServer(
  options: WebSurfaceOptions,
  initialAuth: AuthorizedRequest = defaultAuth(),
): Promise<TestServer> {
  const surface = createWebSurface(options);
  let currentAuth = initialAuth;
  const handledPaths: Array<{
    method: string;
    pathname: string;
    handled: boolean;
  }> = [];

  const server: Server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const handled = await surface(req, res, url, currentAuth);
      handledPaths.push({
        method: req.method ?? "GET",
        pathname: url.pathname,
        handled,
      });
      if (!handled && !res.writableEnded) {
        res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
        res.end("unhandled\n");
      }
    })().catch((err) => {
      if (!res.writableEnded) {
        res.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
        res.end(String(err));
      }
    });
  });

  await new Promise<void>((resolveListen) => {
    server.listen(0, "127.0.0.1", () => resolveListen());
  });
  const port = (server.address() as AddressInfo).port;

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    port,
    handledPaths,
    setAuth(next: AuthorizedRequest) {
      currentAuth = next;
    },
    close() {
      return new Promise<void>((resolveClose, rejectClose) => {
        server.close((err) => (err ? rejectClose(err) : resolveClose()));
      });
    },
  };
}

function initGitRepo(dir: string, files: Record<string, string>): void {
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: dir, stdio: "pipe" });
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(dir, name), content);
  }
  git("init", "-q");
  git("config", "user.email", "test@example.test");
  git("config", "user.name", "Test");
  git("add", ".");
  git("commit", "-qm", "initial");
}

test("webThemeFor and webThemeNameFor map terminal themes identically to web server", () => {
  assert.equal(webThemeFor("dark"), "dark");
  assert.equal(webThemeFor("light"), "light");
  assert.equal(webThemeFor("ansi"), "light");

  assert.equal(webThemeNameFor("dark"), "atom");
  assert.equal(webThemeNameFor("light"), "atom");
  assert.equal(webThemeNameFor("ansi"), "atom");
  assert.equal(webThemeNameFor("nord"), "nord");
  assert.equal(webThemeNameFor("nord-light"), "nord");
  assert.equal(webThemeNameFor("catppuccin-mocha"), "catppuccin");
  assert.equal(webThemeNameFor("catppuccin-latte"), "catppuccin");
  assert.equal(webThemeNameFor("tokyo-night"), "tokyo-night");
  assert.equal(webThemeNameFor("rose-pine-dawn"), "rose-pine");
  assert.equal(webThemeNameFor("unknown-theme"), "atom");
});

test("GET / and /index.html escape hostile tokens, embed session tokens safely, and apply theme & cookie", async () => {
  const ws = makeTempDir("ws-surface-index-");
  const hostileToken =
    "p\"w'\\n\n\r</script><script>alert(1)</script>$&$$__ATOM_LITE_TOKEN____ATOM_LITE_THEME__";
  const srv = await startSurfaceServer(
    {
      defaultWorkspace: () => ws,
      theme: "light",
      themeName: "tokyo-night",
    },
    defaultAuth({
      credential: "REAL-DAEMON-PASSWORD-MUST-NOT-LEAK",
      pageToken: hostileToken,
      kind: "session_cookie",
      isSessionToken: true,
    }),
  );
  try {
    for (const pagePath of ["/", "/index.html"]) {
      const res = await fetch(`${srv.baseUrl}${pagePath}`, {
        headers: { "accept-encoding": "identity" },
      });
      assert.equal(res.status, 200);
      assert.match(res.headers.get("content-type") ?? "", /^text\/html/);
      assert.equal(res.headers.get("cache-control"), "no-store");
      assert.equal(res.headers.get("x-content-type-options"), "nosniff");
      assert.equal(res.headers.get("etag"), null);
      assert.equal(
        res.headers.get("set-cookie"),
        `atom_lite_token=${encodeURIComponent(hostileToken)}; Path=/; SameSite=Strict`,
      );

      const html = await res.text();
      assert.match(html, /data-theme="light"/);
      assert.match(html, /data-theme-name="tokyo-night"/);
      assert.ok(
        !html.includes("REAL-DAEMON-PASSWORD-MUST-NOT-LEAK"),
        "paired session must never leak daemon password",
      );
      assert.ok(
        !html.includes("</script><script>alert(1)</script>"),
        "unescaped </script> must never appear in HTML",
      );

      // Extract the inline token script block and verify it executes cleanly
      // to the exact original token value.
      const scriptMatch =
        /<script>\s*(window\.__ATOM_TOKEN__\s*=\s*[\s\S]*?;)\s*<\/script>/.exec(
          html,
        );
      assert.ok(scriptMatch, "inline token assignment must be present");
      assert.ok(
        !scriptMatch[1].includes("</script>"),
        "inline script must not contain raw </script>",
      );
      assert.ok(
        scriptMatch[1].includes("\\u003c/script>"),
        "< must be escaped as \\u003c inside JS literal",
      );
      const sandbox: { window: { __ATOM_TOKEN__?: string } } = { window: {} };
      vm.runInNewContext(scriptMatch[1], sandbox);
      assert.equal(sandbox.window.__ATOM_TOKEN__, hostileToken);

      const encoded = encodeURIComponent(hostileToken);
      assert.ok(
        html.includes(`src="/app.js?token=${encoded}"`),
        "app.js asset link carries encoded pageToken",
      );
      assert.ok(
        html.includes(`href="/styles.css?token=${encoded}"`),
        "styles.css link carries encoded pageToken",
      );
      assert.ok(
        html.includes(`href="/vendor/katex.min.css?token=${encoded}"`),
        "vendor CSS link carries encoded pageToken",
      );
      assert.ok(
        html.includes(`src="/vendor/markdown-it.min.js?token=${encoded}"`),
        "vendor JS link carries encoded pageToken",
      );
      assert.ok(
        html.includes(`href="/favicon.svg?token=${encoded}"`),
        "favicon link carries encoded pageToken",
      );
    }

    // Verify paired session token (clean token) never leaks credential
    srv.setAuth(
      defaultAuth({
        credential: "SUPER-SECRET-DAEMON-PW",
        pageToken: "sess_v1_signed_abc123",
        kind: "session_cookie",
        isSessionToken: true,
      }),
    );
    const pairedRes = await fetch(`${srv.baseUrl}/`, {
      headers: { "accept-encoding": "gzip" },
    });
    assert.equal(pairedRes.status, 200);
    assert.equal(pairedRes.headers.get("content-encoding"), "gzip");
    assert.equal(
      pairedRes.headers.get("set-cookie"),
      "atom_lite_token=sess_v1_signed_abc123; Path=/; SameSite=Strict",
    );
    const pairedHtml = await pairedRes.text();
    assert.ok(
      pairedHtml.includes('window.__ATOM_TOKEN__ = "sess_v1_signed_abc123";'),
    );
    assert.ok(!pairedHtml.includes("SUPER-SECRET-DAEMON-PW"));
  } finally {
    await srv.close();
    rmSync(ws, { recursive: true, force: true });
  }
});

test("custom webDir replaces bare token placeholders and sanitizes invalid themeName", async () => {
  const ws = makeTempDir("ws-surface-custom-web-");
  const webDir = makeTempDir("ws-surface-webdir-");
  writeFileSync(
    join(webDir, "index.html"),
    `<html data-theme="__ATOM_LITE_THEME__" data-theme-name="__ATOM_LITE_THEME_NAME__">` +
      `<a href="/ok?existing=1&t=__ATOM_LITE_TOKEN__">link</a>` +
      `<script>window.__ATOM_TOKEN__ = "__ATOM_LITE_TOKEN__";</script></html>`,
  );
  symlinkSync("/etc/hosts", join(webDir, "escape.js"));

  const srv = await startSurfaceServer(
    {
      defaultWorkspace: () => ws,
      theme: "dark",
      themeName: 'evil"><script>',
      webDir,
    },
    defaultAuth({ pageToken: "tok with spaces&stuff" }),
  );
  try {
    const res = await fetch(`${srv.baseUrl}/`, {
      headers: { "accept-encoding": "identity" },
    });
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.match(html, /data-theme="dark"/);
    assert.match(html, /data-theme-name="atom"/);
    assert.ok(
      html.includes(`t=${encodeURIComponent("tok with spaces&stuff")}`),
      "bare placeholder replaced with encodeURIComponent(pageToken)",
    );
    assert.ok(
      html.includes('window.__ATOM_TOKEN__ = "tok with spaces&stuff";'),
    );

    const escaped = await fetch(`${srv.baseUrl}/escape.js`);
    assert.equal(
      escaped.status,
      403,
      "symlink escaping webDir is blocked with 403",
    );
  } finally {
    await srv.close();
    rmSync(ws, { recursive: true, force: true });
    rmSync(webDir, { recursive: true, force: true });
  }
});

test("static assets serve js, css, fonts/*.woff2, vendor/* with ETag 304, gzip, and traversal blocking", async () => {
  const ws = makeTempDir("ws-surface-static-");
  const srv = await startSurfaceServer({ defaultWorkspace: () => ws });
  try {
    // CSS asset: ETag, cache-control, 304 revalidation, gzip
    const cssRes = await fetch(`${srv.baseUrl}/styles.css`, {
      headers: { "accept-encoding": "identity" },
    });
    assert.equal(cssRes.status, 200);
    assert.match(cssRes.headers.get("content-type") ?? "", /^text\/css/);
    assert.equal(
      cssRes.headers.get("cache-control"),
      "private, max-age=0, must-revalidate",
    );
    assert.equal(cssRes.headers.get("x-content-type-options"), "nosniff");
    const etag = cssRes.headers.get("etag") ?? "";
    assert.match(etag, /^"[0-9a-f]{32}"$/);
    const cssBody = await cssRes.text();
    assert.match(cssBody, /\[hidden\]/);

    const revalidated = await fetch(`${srv.baseUrl}/styles.css`, {
      headers: { "if-none-match": etag },
    });
    assert.equal(revalidated.status, 304);
    assert.equal(await revalidated.text(), "");

    const weakRevalidated = await fetch(`${srv.baseUrl}/styles.css`, {
      headers: { "if-none-match": `W/${etag}` },
    });
    assert.equal(weakRevalidated.status, 304);

    const gzipped = await fetch(`${srv.baseUrl}/styles.css`, {
      headers: { "accept-encoding": "gzip" },
    });
    assert.equal(gzipped.status, 200);
    assert.equal(gzipped.headers.get("content-encoding"), "gzip");
    assert.equal(await gzipped.text(), cssBody);

    // JS asset
    const jsRes = await fetch(`${srv.baseUrl}/app.js`, {
      headers: { "accept-encoding": "identity" },
    });
    assert.equal(jsRes.status, 200);
    assert.match(jsRes.headers.get("content-type") ?? "", /javascript/);
    assert.ok((await jsRes.text()).length > 0);

    // Bundled font under fonts/ with font/woff2 MIME (not gzipped)
    const fontRes = await fetch(
      `${srv.baseUrl}/fonts/JetBrainsMono-Regular.woff2`,
      { headers: { "accept-encoding": "gzip" } },
    );
    assert.equal(fontRes.status, 200);
    assert.equal(fontRes.headers.get("content-type"), "font/woff2");
    assert.equal(fontRes.headers.get("content-encoding"), null);
    assert.ok((await fontRes.arrayBuffer()).byteLength > 0);

    // Vendor assets including flat KaTeX woff2 font
    const vendorJs = await fetch(`${srv.baseUrl}/vendor/markdown-it.min.js`);
    assert.equal(vendorJs.status, 200);
    assert.match(vendorJs.headers.get("content-type") ?? "", /javascript/);
    await vendorJs.text();

    const vendorFont = await fetch(
      `${srv.baseUrl}/vendor/katex-KaTeX_Main-Regular.woff2`,
    );
    assert.equal(vendorFont.status, 200);
    assert.equal(vendorFont.headers.get("content-type"), "font/woff2");
    await vendorFont.arrayBuffer();

    // Nested vendor path & traversal attempts are blocked and unhandled
    for (const blocked of [
      "/vendor/fonts/KaTeX_Main-Regular.woff2",
      "/%2e%2e%2fpackage.json",
      "/vendor/%2e%2e%2fstyles.css",
      "/vendor/%2e%2e/%2e%2e/package.json",
      "/fonts/%2e%2e%2fapp.js",
      "/fonts/%2e%2e/%2e%2e/package.json",
      "/../package.json",
      "/api/sessions",
      "/health",
    ]) {
      const res = await fetch(`${srv.baseUrl}${blocked}`);
      assert.equal(res.status, 404, `blocked path ${blocked}`);
      await res.text();
    }

    // Verify unknown paths returned `false` from WebSurfaceHandler
    const apiRecord = srv.handledPaths.find(
      (entry) => entry.pathname === "/api/sessions",
    );
    assert.equal(apiRecord?.handled, false);

    // Non-GET on static asset returns false (unhandled)
    const postStatic = await fetch(`${srv.baseUrl}/styles.css`, {
      method: "POST",
    });
    assert.equal(postStatic.status, 404);
    assert.equal(srv.handledPaths.at(-1)?.handled, false);
  } finally {
    await srv.close();
    rmSync(ws, { recursive: true, force: true });
  }
});

test("GET /engine/* serves allowlisted bundled engines and rejects traversal/disallowed packages", async () => {
  const ws = makeTempDir("ws-surface-engine-");
  const srv = await startSurfaceServer({ defaultWorkspace: () => ws });
  try {
    const xlsx = await fetch(
      `${srv.baseUrl}/engine/@betteroffice/xlsx/dist/index.js`,
    );
    assert.equal(xlsx.status, 200);
    assert.match(xlsx.headers.get("content-type") ?? "", /javascript/);
    assert.equal(xlsx.headers.get("cache-control"), "no-store");
    assert.equal(xlsx.headers.get("x-content-type-options"), "nosniff");
    assert.ok((await xlsx.text()).length > 0);

    const wasm = await fetch(
      `${srv.baseUrl}/engine/@betteroffice/pptx/dist/generated/pptx_wasm_bg.wasm`,
    );
    assert.equal(wasm.status, 200);
    assert.equal(wasm.headers.get("content-type"), "application/wasm");
    await wasm.arrayBuffer();

    const ghosttyDist = resolve("node_modules/ghostty-web/dist");
    if (existsSync(ghosttyDist)) {
      const asset = readdirSync(ghosttyDist).find((name) =>
        /\.(js|mjs|wasm|woff2?)$/.test(name),
      );
      if (asset) {
        const engine = await fetch(
          `${srv.baseUrl}/engine/ghostty-web/dist/${asset}`,
        );
        assert.equal(engine.status, 200);
        assert.match(
          engine.headers.get("content-type") ?? "",
          /javascript|wasm|font/,
        );
        await engine.arrayBuffer();
      }
    }

    for (const badPath of [
      "/engine/evil/index.js",
      "/engine/@betteroffice/xlsx/package.json",
      "/engine/@betteroffice/xlsx/%2e%2e%2f%2e%2e%2fpackage.json",
      "/engine/ghostty-web/package.json",
      "/engine/ghostty-web/%2e%2e%2fpackage.json",
      "/engine/ghostty-web/dist/missing.js",
    ]) {
      const res = await fetch(`${srv.baseUrl}${badPath}`);
      assert.equal(res.status, 404, `engine blocked ${badPath}`);
      await res.text();
    }
  } finally {
    await srv.close();
    rmSync(ws, { recursive: true, force: true });
  }
});

test("workspace routes operate cleanly across two distinct workspaces via ?workspace=", async () => {
  const wsA = makeTempDir("ws-surface-A-");
  const wsB = makeTempDir("ws-surface-B-");

  const pixelA = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8AAAwAB/AF+G3FFAAAAAElFTkSuQmCC",
    "base64",
  );
  const pixelB = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
    "base64",
  );

  // Populate wsA (default workspace)
  initGitRepo(wsA, {
    "a.ts": "const a = 1;\nconst keep = true;\n",
    "other.ts": "export const o = 1;\n",
  });
  writeFileSync(join(wsA, "a.ts"), "const a = 2;\nconst keep = true;\n");
  writeFileSync(join(wsA, "other.ts"), "export const o = 99;\n");
  mkdirSync(join(wsA, "dirA", "deep"), { recursive: true });
  writeFileSync(join(wsA, "dirA", "file1.txt"), "from A\n");
  writeFileSync(join(wsA, "dirA", "deep", "leaf.txt"), "deep A\n");
  writeFileSync(join(wsA, "page.html"), "<script>alert(1)</script>");
  writeFileSync(join(wsA, "icon.svg"), '<svg onload="alert(1)"></svg>');
  writeFileSync(join(wsA, ".env"), "SECRET=a\n");
  writeFileSync(join(wsA, "blob.exe"), "MZ");
  writeFileSync(join(wsA, "bin.txt"), Buffer.from([0x41, 0x00, 0x42]));
  writeFileSync(join(wsA, "pic.png"), pixelA);
  writeFileSync(join(wsA, "clip.mp4"), Buffer.from("0123456789abcdef"));
  writeFileSync(join(wsA, "archive.zip"), Buffer.from("zip-bytes-A"));

  // Populate wsB (second workspace)
  initGitRepo(wsB, {
    "b.ts": "const b = 'old';\n",
  });
  writeFileSync(join(wsB, "b.ts"), "const b = 'new';\nconst added = 1;\n");
  mkdirSync(join(wsB, "dirB"), { recursive: true });
  writeFileSync(join(wsB, "note.txt"), "initial B\n");
  writeFileSync(join(wsB, "pic.png"), pixelB);
  writeFileSync(join(wsB, "clip.mp4"), Buffer.from("fedcba9876543210"));
  writeFileSync(join(wsB, 'weird"file.zip'), Buffer.from("zip-bytes-B"));

  const srv = await startSurfaceServer({ defaultWorkspace: () => wsA });
  try {
    // 1. /tree default (wsA) vs empty ?workspace= vs explicit ?workspace=wsB + depth/recursive
    const treeDefault = await (await fetch(`${srv.baseUrl}/tree`)).json();
    assert.equal(treeDefault.path, "");
    assert.ok(
      treeDefault.entries.some((e: { name: string }) => e.name === "dirA"),
    );
    assert.ok(
      !treeDefault.entries.some((e: { name: string }) => e.name === "dirB"),
    );

    const treeEmptyWs = await (
      await fetch(`${srv.baseUrl}/tree?workspace=`)
    ).json();
    assert.ok(
      treeEmptyWs.entries.some((e: { name: string }) => e.name === "dirA"),
    );

    const treeMissingDir = await fetch(`${srv.baseUrl}/tree?path=nope`);
    assert.equal(treeMissingDir.status, 404);
    const treeOnFile = await fetch(`${srv.baseUrl}/tree?path=dirA/file1.txt`);
    assert.equal(treeOnFile.status, 404);

    const treeDepth1 = await (
      await fetch(
        `${srv.baseUrl}/tree?workspace=${encodeURIComponent(wsA)}&depth=1`,
      )
    ).json();
    assert.ok(
      !treeDepth1.entries.some(
        (e: { path: string }) => e.path === "dirA/file1.txt",
      ),
    );

    const treeDepth2 = await (
      await fetch(
        `${srv.baseUrl}/tree?workspace=${encodeURIComponent(wsA)}&depth=2`,
      )
    ).json();
    assert.ok(
      treeDepth2.entries.some(
        (e: { path: string }) => e.path === "dirA/file1.txt",
      ),
    );
    assert.ok(
      !treeDepth2.entries.some(
        (e: { path: string }) => e.path === "dirA/deep/leaf.txt",
      ),
    );

    const treeRecursive = await (
      await fetch(
        `${srv.baseUrl}/tree?workspace=${encodeURIComponent(wsA)}&recursive=1`,
      )
    ).json();
    assert.ok(
      treeRecursive.entries.some(
        (e: { path: string }) => e.path === "dirA/deep/leaf.txt",
      ),
    );

    const treeB = await (
      await fetch(`${srv.baseUrl}/tree?workspace=${encodeURIComponent(wsB)}`)
    ).json();
    assert.ok(treeB.entries.some((e: { name: string }) => e.name === "dirB"));
    assert.ok(!treeB.entries.some((e: { name: string }) => e.name === "dirA"));

    // 2. /file GET across wsA and wsB + security headers + 415/404
    const fileA = await fetch(`${srv.baseUrl}/file?path=dirA/file1.txt`);
    assert.equal(fileA.status, 200);
    assert.equal(await fileA.text(), "from A\n");
    assert.equal(fileA.headers.get("x-file-revision"), sha256("from A\n"));
    assert.equal(fileA.headers.get("cache-control"), "no-store");
    assert.equal(fileA.headers.get("x-content-type-options"), "nosniff");
    assert.equal(
      fileA.headers.get("content-security-policy"),
      "default-src 'none'",
    );

    const htmlFile = await fetch(`${srv.baseUrl}/file?path=page.html`);
    assert.equal(htmlFile.status, 200);
    assert.match(htmlFile.headers.get("content-type") ?? "", /^text\/plain/);
    await htmlFile.text();

    const envFile = await fetch(`${srv.baseUrl}/file?path=.env`);
    assert.equal(envFile.status, 200);
    assert.equal(await envFile.text(), "SECRET=a\n");

    const disallowedFile = await fetch(`${srv.baseUrl}/file?path=blob.exe`);
    assert.equal(disallowedFile.status, 415);

    const missingFile = await fetch(`${srv.baseUrl}/file?path=missing.txt`);
    assert.equal(missingFile.status, 404);

    writeFileSync(join(wsA, "huge.txt"), "");
    truncateSync(join(wsA, "huge.txt"), 20 * 1024 * 1024 + 1);
    const hugeFile = await fetch(`${srv.baseUrl}/file?path=huge.txt`);
    assert.equal(hugeFile.status, 413);

    const putMissing = await fetch(
      `${srv.baseUrl}/file?workspace=${encodeURIComponent(wsB)}&path=missing.txt`,
      {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ revision: sha256(""), content: "x" }),
      },
    );
    assert.equal(putMissing.status, 404);

    const fileB = await fetch(
      `${srv.baseUrl}/file?workspace=${encodeURIComponent(wsB)}&path=note.txt`,
    );
    assert.equal(fileB.status, 200);
    const revB = fileB.headers.get("x-file-revision")!;
    assert.equal(revB, sha256("initial B\n"));
    assert.equal(await fileB.text(), "initial B\n");

    // 3. /file PUT in wsB (no writeToken needed!), revision conflict 409, 415 binary, 400 malformed
    const putOk = await fetch(
      `${srv.baseUrl}/file?workspace=${encodeURIComponent(wsB)}&path=note.txt`,
      {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ revision: revB, content: "updated B\n" }),
      },
    );
    assert.equal(putOk.status, 200);
    assert.deepEqual(await putOk.json(), { revision: sha256("updated B\n") });
    assert.equal(readFileSync(join(wsB, "note.txt"), "utf8"), "updated B\n");
    assert.equal(
      readFileSync(join(wsA, "dirA", "file1.txt"), "utf8"),
      "from A\n",
    );

    const putStale = await fetch(
      `${srv.baseUrl}/file?workspace=${encodeURIComponent(wsB)}&path=note.txt`,
      {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ revision: revB, content: "stale overwrite\n" }),
      },
    );
    assert.equal(putStale.status, 409);
    assert.equal(readFileSync(join(wsB, "note.txt"), "utf8"), "updated B\n");

    const putBadJson = await fetch(
      `${srv.baseUrl}/file?workspace=${encodeURIComponent(wsB)}&path=note.txt`,
      {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: "{not-json",
      },
    );
    assert.equal(putBadJson.status, 400);

    const putMissingFields = await fetch(
      `${srv.baseUrl}/file?workspace=${encodeURIComponent(wsB)}&path=note.txt`,
      {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ revision: "bad", content: "x" }),
      },
    );
    assert.equal(putMissingFields.status, 400);

    // Binary targets rejected with 415
    for (const binPath of ["blob.exe", "pic.png", "bin.txt"]) {
      const binRes = await fetch(
        `${srv.baseUrl}/file?workspace=${encodeURIComponent(wsA)}&path=${encodeURIComponent(binPath)}`,
        {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            revision: sha256(readFileSync(join(wsA, binPath))),
            content: "hijack",
          }),
        },
      );
      assert.equal(binRes.status, 415, `PUT binary ${binPath}`);
    }

    // Oversized PUT -> 413
    const putOversized = await fetch(
      `${srv.baseUrl}/file?workspace=${encodeURIComponent(wsB)}&path=note.txt`,
      {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          revision: sha256("updated B\n"),
          content: "x".repeat(20 * 1024 * 1024 + 1),
        }),
      },
    );
    assert.equal(putOversized.status, 413);

    // 4. /diff across wsA, wsB, and optional ?path= filter
    const diffA = await (
      await fetch(`${srv.baseUrl}/diff?workspace=${encodeURIComponent(wsA)}`)
    ).json();
    assert.equal(diffA.entries.length, 2);
    assert.ok(diffA.entries.some((e: { path: string }) => e.path === "a.ts"));

    const diffAFiltered = await (
      await fetch(
        `${srv.baseUrl}/diff?workspace=${encodeURIComponent(wsA)}&path=a.ts`,
      )
    ).json();
    assert.equal(diffAFiltered.entries.length, 1);
    assert.equal(diffAFiltered.entries[0].path, "a.ts");

    const diffB = await (
      await fetch(`${srv.baseUrl}/diff?workspace=${encodeURIComponent(wsB)}`)
    ).json();
    assert.equal(diffB.entries.length, 1);
    assert.equal(diffB.entries[0].path, "b.ts");
    assert.equal(diffB.entries[0].added, 2);
    assert.equal(diffB.entries[0].deleted, 1);

    // 5. /image across wsA and wsB + 415 + 413
    const imgA = await fetch(
      `${srv.baseUrl}/image?workspace=${encodeURIComponent(wsA)}&path=pic.png`,
    );
    assert.equal(imgA.status, 200);
    assert.equal(imgA.headers.get("content-type"), "image/png");
    assert.deepEqual(Buffer.from(await imgA.arrayBuffer()), pixelA);

    const imgB = await fetch(
      `${srv.baseUrl}/image?workspace=${encodeURIComponent(wsB)}&path=pic.png`,
    );
    assert.equal(imgB.status, 200);
    assert.deepEqual(Buffer.from(await imgB.arrayBuffer()), pixelB);

    const imgNotImage = await fetch(
      `${srv.baseUrl}/image?workspace=${encodeURIComponent(wsB)}&path=note.txt`,
    );
    assert.equal(imgNotImage.status, 415);

    writeFileSync(join(wsA, "huge.png"), "");
    truncateSync(join(wsA, "huge.png"), 20 * 1024 * 1024 + 1);
    const imgHuge = await fetch(`${srv.baseUrl}/image?path=huge.png`);
    assert.equal(imgHuge.status, 413);

    // 6. /media across wsA and wsB + Range (206/416) + 304 + 415 + 413
    const mediaA = await fetch(
      `${srv.baseUrl}/media?workspace=${encodeURIComponent(wsA)}&path=clip.mp4`,
    );
    assert.equal(mediaA.status, 200);
    assert.equal(mediaA.headers.get("content-type"), "video/mp4");
    assert.equal(mediaA.headers.get("accept-ranges"), "bytes");
    const mediaEtag = mediaA.headers.get("etag")!;
    assert.equal(await mediaA.text(), "0123456789abcdef");

    const mediaRange = await fetch(
      `${srv.baseUrl}/media?workspace=${encodeURIComponent(wsB)}&path=clip.mp4`,
      { headers: { Range: "bytes=2-5" } },
    );
    assert.equal(mediaRange.status, 206);
    assert.equal(mediaRange.headers.get("content-range"), "bytes 2-5/16");
    assert.equal(await mediaRange.text(), "dcba");

    const mediaSuffix = await fetch(
      `${srv.baseUrl}/media?workspace=${encodeURIComponent(wsA)}&path=clip.mp4`,
      { headers: { Range: "bytes=-4" } },
    );
    assert.equal(mediaSuffix.status, 206);
    assert.equal(mediaSuffix.headers.get("content-range"), "bytes 12-15/16");
    assert.equal(await mediaSuffix.text(), "cdef");

    const mediaStaleIfRange = await fetch(
      `${srv.baseUrl}/media?workspace=${encodeURIComponent(wsA)}&path=clip.mp4`,
      { headers: { Range: "bytes=2-5", "If-Range": '"stale"' } },
    );
    assert.equal(mediaStaleIfRange.status, 200);
    assert.equal(await mediaStaleIfRange.text(), "0123456789abcdef");

    const media416 = await fetch(
      `${srv.baseUrl}/media?workspace=${encodeURIComponent(wsA)}&path=clip.mp4`,
      { headers: { Range: "bytes=99-100" } },
    );
    assert.equal(media416.status, 416);
    assert.equal(media416.headers.get("content-range"), "bytes */16");

    const media304 = await fetch(
      `${srv.baseUrl}/media?workspace=${encodeURIComponent(wsA)}&path=clip.mp4`,
      { headers: { "If-None-Match": mediaEtag } },
    );
    assert.equal(media304.status, 304);

    const media415 = await fetch(
      `${srv.baseUrl}/media?workspace=${encodeURIComponent(wsB)}&path=note.txt`,
    );
    assert.equal(media415.status, 415);

    writeFileSync(join(wsA, "huge.mp4"), "");
    truncateSync(join(wsA, "huge.mp4"), 256 * 1024 * 1024 + 1);
    const media413 = await fetch(`${srv.baseUrl}/media?path=huge.mp4`);
    assert.equal(media413.status, 413);

    // 7. /download across wsA and wsB + safe Content-Disposition
    const dlA = await fetch(
      `${srv.baseUrl}/download?workspace=${encodeURIComponent(wsA)}&path=archive.zip`,
    );
    assert.equal(dlA.status, 200);
    assert.equal(dlA.headers.get("content-type"), "application/octet-stream");
    assert.equal(
      dlA.headers.get("content-disposition"),
      'attachment; filename="archive.zip"',
    );
    assert.equal(await dlA.text(), "zip-bytes-A");

    const dlB = await fetch(
      `${srv.baseUrl}/download?workspace=${encodeURIComponent(wsB)}&path=${encodeURIComponent('weird"file.zip')}`,
    );
    assert.equal(dlB.status, 200);
    assert.equal(
      dlB.headers.get("content-disposition"),
      'attachment; filename="weird_file.zip"',
    );
    assert.equal(await dlB.text(), "zip-bytes-B");

    const dlMissing = await fetch(
      `${srv.baseUrl}/download?workspace=${encodeURIComponent(wsB)}&path=nope.zip`,
    );
    assert.equal(dlMissing.status, 404);

    writeFileSync(join(wsA, "huge.zip"), "");
    truncateSync(join(wsA, "huge.zip"), 256 * 1024 * 1024 + 1);
    const dlHuge = await fetch(`${srv.baseUrl}/download?path=huge.zip`);
    assert.equal(dlHuge.status, 413);

    // Non-git workspace returns empty diff
    const nonGitWs = makeTempDir("ws-surface-nongit-");
    try {
      const emptyDiff = await (
        await fetch(
          `${srv.baseUrl}/diff?workspace=${encodeURIComponent(nonGitWs)}`,
        )
      ).json();
      assert.deepEqual(emptyDiff, { entries: [], truncated: false });
    } finally {
      rmSync(nonGitWs, { recursive: true, force: true });
    }
  } finally {
    await srv.close();
    rmSync(wsA, { recursive: true, force: true });
    rmSync(wsB, { recursive: true, force: true });
  }
});

test("invalid, relative, non-existent, or non-directory ?workspace= returns 400", async () => {
  const ws = makeTempDir("ws-surface-bad-ws-");
  const regularFile = join(ws, "not-a-dir.txt");
  writeFileSync(regularFile, "hello");
  const srv = await startSurfaceServer({ defaultWorkspace: () => ws });
  try {
    const badWorkspaces = [
      "relative/path",
      ".",
      join(ws, "does-not-exist-xyz"),
      regularFile,
    ];
    for (const bad of badWorkspaces) {
      const expectedBody = `workspace does not exist: ${bad}\n`;
      for (const route of [
        `/tree?workspace=${encodeURIComponent(bad)}`,
        `/file?workspace=${encodeURIComponent(bad)}&path=not-a-dir.txt`,
        `/diff?workspace=${encodeURIComponent(bad)}`,
        `/image?workspace=${encodeURIComponent(bad)}&path=a.png`,
        `/media?workspace=${encodeURIComponent(bad)}&path=a.mp4`,
        `/download?workspace=${encodeURIComponent(bad)}&path=not-a-dir.txt`,
      ]) {
        const res = await fetch(`${srv.baseUrl}${route}`);
        assert.equal(res.status, 400, `GET ${route}`);
        assert.match(res.headers.get("content-type") ?? "", /^text\/plain/);
        assert.equal(await res.text(), expectedBody);
      }

      const putRes = await fetch(
        `${srv.baseUrl}/file?workspace=${encodeURIComponent(bad)}&path=not-a-dir.txt`,
        {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ revision: sha256("hello"), content: "x" }),
        },
      );
      assert.equal(putRes.status, 400, `PUT workspace=${bad}`);
      assert.equal(await putRes.text(), expectedBody);
    }
  } finally {
    await srv.close();
    rmSync(ws, { recursive: true, force: true });
  }
});

test("path traversal and symlinks escaping ?workspace= return 403 across all workspace routes", async () => {
  const wsA = makeTempDir("ws-surface-esc-A-");
  const wsB = makeTempDir("ws-surface-esc-B-");
  writeFileSync(join(wsB, "secret.txt"), "top secret\n");
  writeFileSync(join(wsB, "secret.png"), "png-bytes");
  writeFileSync(join(wsB, "secret.mp4"), "mp4-bytes");
  writeFileSync(join(wsB, "secret.zip"), "zip-bytes");

  // Symlinks inside wsA escaping to wsB / outside
  symlinkSync(join(wsB, "secret.txt"), join(wsA, "leak.txt"));
  symlinkSync(join(wsB, "secret.png"), join(wsA, "leak.png"));
  symlinkSync(join(wsB, "secret.mp4"), join(wsA, "leak.mp4"));
  symlinkSync(join(wsB, "secret.zip"), join(wsA, "leak.zip"));
  symlinkSync(wsB, join(wsA, "leak-dir"));
  symlinkSync(join(wsB, "nonexistent-target.txt"), join(wsA, "dangling.txt"));

  const srv = await startSurfaceServer({ defaultWorkspace: () => wsA });
  const wsQuery = `workspace=${encodeURIComponent(wsA)}`;
  const siblingRel = `../${basename(wsB)}`;

  try {
    // Escaping symlinks must be omitted from /tree listing
    const treeRoot = await (
      await fetch(`${srv.baseUrl}/tree?${wsQuery}`)
    ).json();
    assert.equal(
      treeRoot.entries.some((e: { name: string }) => e.name.startsWith("leak")),
      false,
    );

    // /tree escapes -> 403
    for (const escape of [
      "../../etc",
      siblingRel,
      "/etc",
      "/",
      "leak-dir",
      "a".repeat(5000),
    ]) {
      const res = await fetch(
        `${srv.baseUrl}/tree?${wsQuery}&path=${encodeURIComponent(escape)}`,
      );
      assert.equal(res.status, 403, `GET /tree escape ${escape}`);
    }

    // /file GET escapes -> 403
    for (const escape of [
      "../../etc/passwd",
      `${siblingRel}/secret.txt`,
      join(wsB, "secret.txt"),
      "leak.txt",
      "leak-dir/secret.txt",
      "leak-dir/does-not-exist.txt",
      "dangling.txt",
      "a".repeat(5000),
    ]) {
      const res = await fetch(
        `${srv.baseUrl}/file?${wsQuery}&path=${encodeURIComponent(escape)}`,
      );
      assert.equal(res.status, 403, `GET /file escape ${escape}`);
    }

    // /file PUT escapes -> 403 (and target outside workspace remains untouched)
    for (const escape of [
      "../../etc/passwd",
      `${siblingRel}/secret.txt`,
      join(wsB, "secret.txt"),
      "leak.txt",
      "leak-dir/secret.txt",
      "dangling.txt",
    ]) {
      const res = await fetch(
        `${srv.baseUrl}/file?${wsQuery}&path=${encodeURIComponent(escape)}`,
        {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            revision: sha256("top secret\n"),
            content: "pwned",
          }),
        },
      );
      assert.equal(res.status, 403, `PUT /file escape ${escape}`);
    }
    assert.equal(readFileSync(join(wsB, "secret.txt"), "utf8"), "top secret\n");

    // /diff escapes -> 403
    for (const escape of [
      "../../etc/passwd",
      `${siblingRel}/secret.txt`,
      "leak.txt",
      "leak-dir/secret.txt",
    ]) {
      const res = await fetch(
        `${srv.baseUrl}/diff?${wsQuery}&path=${encodeURIComponent(escape)}`,
      );
      assert.equal(res.status, 403, `GET /diff escape ${escape}`);
    }

    // /image escapes -> 403
    for (const escape of [
      "../../etc/passwd",
      `${siblingRel}/secret.png`,
      join(wsB, "secret.png"),
      "leak.png",
      "leak-dir/secret.png",
    ]) {
      const res = await fetch(
        `${srv.baseUrl}/image?${wsQuery}&path=${encodeURIComponent(escape)}`,
      );
      assert.equal(res.status, 403, `GET /image escape ${escape}`);
    }

    // /media escapes -> 403
    for (const escape of [
      "../../etc/passwd",
      `${siblingRel}/secret.mp4`,
      join(wsB, "secret.mp4"),
      "leak.mp4",
      "leak-dir/secret.mp4",
    ]) {
      const res = await fetch(
        `${srv.baseUrl}/media?${wsQuery}&path=${encodeURIComponent(escape)}`,
      );
      assert.equal(res.status, 403, `GET /media escape ${escape}`);
    }

    // /download escapes -> 403
    for (const escape of [
      "../../etc/passwd",
      `${siblingRel}/secret.zip`,
      join(wsB, "secret.zip"),
      "leak.zip",
      "leak-dir/secret.zip",
    ]) {
      const res = await fetch(
        `${srv.baseUrl}/download?${wsQuery}&path=${encodeURIComponent(escape)}`,
      );
      assert.equal(res.status, 403, `GET /download escape ${escape}`);
    }
  } finally {
    await srv.close();
    rmSync(wsA, { recursive: true, force: true });
    rmSync(wsB, { recursive: true, force: true });
  }
});
