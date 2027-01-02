// web protocol: tokens, static assets, theme, and origin checks
import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { webThemeFor, webThemeNameFor } from "../../dist/web/server.js";
import {
  buildRuntime,
  start,
  rawStatus,
  tempWorkspace,
} from "./protocol-harness.ts";

test("the page is served only with the run token", async () => {
  const built = buildRuntime([{ text: "hi" }]);
  const server = await start(built);
  try {
    const withoutToken = await fetch(server.url.replace(/\?.*$/, ""));
    assert.equal(withoutToken.status, 401);

    const withToken = await fetch(server.url);
    assert.equal(withToken.status, 200);
    const html = await withToken.text();
    assert.match(html, /<html/i);
    assert.match(html, /data-theme="dark"/);
    assert.match(html, /data-theme-name="atom"/);
    assert.match(
      html,
      new RegExp(`window\\.__ATOM_TOKEN__ = "${server.token}";`),
      "the token is injected as a string value",
    );
    assert.ok(
      !html.includes(`window.${server.token}`),
      "the token is never spliced into an identifier",
    );
    assert.ok(
      !html.includes("__ATOM_LITE_TOKEN__"),
      "token placeholder replaced",
    );
    assert.ok(
      !html.includes("__ATOM_LITE_THEME"),
      "theme placeholders replaced",
    );
    assert.match(html, /\/app\.js\?token=/, "assets carry the token");
    assert.match(
      html,
      /\/vendor\/markdown-it\.min\.js\?token=/,
      "vendored renderer carries the token",
    );

    const vendor = await fetch(
      `http://127.0.0.1:${server.port}/vendor/markdown-it.min.js?token=${server.token}`,
    );
    assert.equal(vendor.status, 200);
    assert.match(vendor.headers.get("content-type") ?? "", /javascript/);

    assert.match(
      html,
      /\/vendor\/katex\.min\.js\?token=/,
      "vendored math renderer carries the token",
    );
    assert.match(
      html,
      /\/vendor\/katex\.min\.css\?token=/,
      "vendored math styles carry the token",
    );
    const mathJs = await fetch(
      `http://127.0.0.1:${server.port}/vendor/katex.min.js?token=${server.token}`,
    );
    assert.equal(mathJs.status, 200);
    assert.match(mathJs.headers.get("content-type") ?? "", /javascript/);
    const mathCss = await fetch(
      `http://127.0.0.1:${server.port}/vendor/katex.min.css?token=${server.token}`,
    );
    assert.equal(mathCss.status, 200);
    assert.match(mathCss.headers.get("content-type") ?? "", /text\/css/);
    const nestedFont = await fetch(
      `http://127.0.0.1:${server.port}/vendor/fonts/KaTeX_Main-Regular.woff2?token=${server.token}`,
    );
    assert.equal(nestedFont.status, 404);
    const flatFont = await fetch(
      `http://127.0.0.1:${server.port}/vendor/katex-KaTeX_Main-Regular.woff2?token=${server.token}`,
    );
    assert.equal(flatFont.status, 200);
    assert.match(flatFont.headers.get("content-type") ?? "", /font\/woff2/);
  } finally {
    await server.close();
  }
});

test("static assets carry an etag, revalidate, and gzip; the page stays no-store", async () => {
  const built = buildRuntime([{ text: "hi" }]);
  const server = await start(built);
  try {
    const assetUrl = `http://127.0.0.1:${server.port}/styles.css?token=${server.token}`;
    const first = await fetch(assetUrl, {
      headers: { "accept-encoding": "identity" },
    });
    assert.equal(first.status, 200);
    const etag = first.headers.get("etag") ?? "";
    assert.match(etag, /^"[0-9a-f]{32}"$/);
    assert.equal(
      first.headers.get("cache-control"),
      "private, max-age=0, must-revalidate",
    );
    assert.match(await first.text(), /\[hidden\]/);

    const revalidated = await fetch(assetUrl, {
      headers: { "if-none-match": etag },
    });
    assert.equal(revalidated.status, 304);
    assert.equal(await revalidated.text(), "");

    const gzipped = await fetch(assetUrl, {
      headers: { "accept-encoding": "gzip" },
    });
    assert.equal(gzipped.status, 200);
    assert.equal(gzipped.headers.get("content-encoding"), "gzip");
    assert.match(await gzipped.text(), /\[hidden\]/);

    const page = await fetch(server.url, {
      headers: { "accept-encoding": "identity" },
    });
    assert.equal(page.headers.get("cache-control"), "no-store");
    assert.equal(page.headers.get("etag"), null);
    await page.text();
  } finally {
    await server.close();
  }
});

test("the web theme follows the configured theme", async () => {
  assert.equal(webThemeFor("light"), "light");
  assert.equal(webThemeFor("ansi"), "light");
  assert.equal(webThemeFor("dark"), "dark");

  const built = buildRuntime([{ text: "hi" }]);
  const server = await start(built, { theme: "light" });
  try {
    const html = await (await fetch(server.url)).text();
    assert.match(html, /data-theme="light"/);
  } finally {
    await server.close();
  }
});

test("the web theme name follows the configured terminal theme", async () => {
  assert.equal(webThemeNameFor("dark"), "atom");
  assert.equal(webThemeNameFor("light"), "atom");
  assert.equal(webThemeNameFor("ansi"), "atom");
  assert.equal(webThemeNameFor("nord"), "nord");
  assert.equal(webThemeNameFor("nord-light"), "nord");
  assert.equal(webThemeNameFor("catppuccin-mocha"), "catppuccin");
  assert.equal(webThemeNameFor("catppuccin-latte"), "catppuccin");
  assert.equal(webThemeNameFor("tokyo-night"), "tokyo-night");
  assert.equal(webThemeNameFor("unknown-theme"), "atom");

  const built = buildRuntime([{ text: "hi" }]);
  const server = await start(built, { theme: "dark", themeName: "nord" });
  try {
    const html = await (await fetch(server.url)).text();
    assert.match(html, /data-theme="dark"/);
    assert.match(html, /data-theme-name="nord"/);
  } finally {
    await server.close();
  }
});

test("requests with a foreign origin or host are rejected", async () => {
  const built = buildRuntime([{ text: "hi" }]);
  const server = await start(built);
  try {
    const foreignOrigin = await fetch(server.url, {
      headers: { Origin: "http://evil.example" },
    });
    assert.equal(foreignOrigin.status, 403);

    const path = `/?token=${encodeURIComponent(server.token)}`;
    const foreignPort = await rawStatus(
      server.port,
      {
        Host: `127.0.0.1:${server.port}`,
        Origin: "http://127.0.0.1:9999",
      },
      path,
    );
    assert.equal(foreignPort, 403, "another port on localhost is foreign");
    const sameOrigin = await rawStatus(
      server.port,
      {
        Host: `127.0.0.1:${server.port}`,
        Origin: `http://127.0.0.1:${server.port}`,
      },
      path,
    );
    assert.equal(sameOrigin, 200);

    // fetch() forbids overriding Host, so use a raw request for the
    // DNS-rebinding shape.
    const status = await rawStatus(server.port, { Host: "evil.example" });
    assert.equal(status, 403);
  } finally {
    await server.close();
  }
});

test("null-origin token subresources pass, other null-origin requests fail", async () => {
  const workspace = tempWorkspace("web-null-origin-ws-");
  writeFileSync(join(workspace, "note.txt"), "hello");
  const built = buildRuntime([], { workspace });
  const server = await start(built);
  try {
    const fileUrl = new URL("/file", server.url);
    fileUrl.searchParams.set("token", server.token);
    fileUrl.searchParams.set("path", "note.txt");
    const ok = await fetch(fileUrl, { headers: { Origin: "null" } });
    assert.equal(ok.status, 200);
    assert.equal(await ok.text(), "hello");

    const page = await fetch(`${server.url}`, {
      headers: { Origin: "null" },
    });
    assert.equal(page.status, 403);

    const write = await fetch(fileUrl, {
      method: "PUT",
      headers: { Origin: "null", "content-type": "application/json" },
      body: JSON.stringify({ revision: "x", content: "y" }),
    });
    assert.equal(write.status, 403);

    const noToken = new URL("/file", server.url);
    noToken.searchParams.set("path", "note.txt");
    const refused = await fetch(noToken, { headers: { Origin: "null" } });
    assert.equal(refused.status, 403);
  } finally {
    await server.close();
  }
});

test("a published share host is accepted alongside localhost", async () => {
  const built = buildRuntime([{ text: "hi" }]);
  const server = await start(built, { allowedHost: "phone.example.test" });
  const path = `/?token=${encodeURIComponent(server.token)}`;
  try {
    assert.equal(
      await rawStatus(server.port, { Host: "phone.example.test" }, path),
      200,
    );
    assert.equal(
      await rawStatus(
        server.port,
        { Host: "phone.example.test", Origin: "https://phone.example.test" },
        path,
      ),
      200,
    );
    assert.equal(
      await rawStatus(server.port, { Host: "evil.example" }, path),
      403,
    );
    assert.equal(
      await rawStatus(server.port, { Host: "phone.example.test" }),
      401,
    );
  } finally {
    await server.close();
  }
});
