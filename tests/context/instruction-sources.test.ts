import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  collectInstructionSources,
  collectInstructionSourcesAsync,
  configuredInstructionUrls,
  fetchInstructionUrls,
  resolveConfiguredInstructionPatterns,
} from "../../dist/context/instructions.js";

async function withHttpServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
  run: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("expected an IPv4 server address");
  }
  try {
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test("resolveConfiguredInstructionPatterns expands relative, glob, ~, and absolute entries in order", () => {
  const workspace = mkdtempSync(join(tmpdir(), "atom-instr-sources-"));
  const userDir = mkdtempSync(join(tmpdir(), "atom-instr-user-"));
  mkdirSync(join(workspace, "docs", "guidelines"), { recursive: true });
  mkdirSync(join(workspace, "nested"), { recursive: true });
  writeFileSync(join(workspace, "nested", "rules.md"), "nested rules");
  writeFileSync(join(workspace, "docs", "guidelines", "b.md"), "b");
  writeFileSync(join(workspace, "docs", "guidelines", "a.md"), "a");
  writeFileSync(join(userDir, "personal.md"), "personal");
  const absolute = join(workspace, "abs-rules.md");
  writeFileSync(absolute, "absolute rules");

  const resolved = resolveConfiguredInstructionPatterns(
    ["nested/rules.md", "docs/guidelines/*.md", "~/personal.md", absolute],
    workspace,
    userDir,
  );

  assert.deepEqual(resolved.urls, []);
  assert.deepEqual(resolved.paths, [
    join(workspace, "nested", "rules.md"),
    join(workspace, "docs", "guidelines", "a.md"),
    join(workspace, "docs", "guidelines", "b.md"),
    join(userDir, "personal.md"),
    absolute,
  ]);
});

test("resolveConfiguredInstructionPatterns searches upward from workspace to the project root and stops there", () => {
  const outer = mkdtempSync(join(tmpdir(), "atom-instr-upward-"));
  const repo = join(outer, "repo");
  const workspace = join(repo, "packages", "app");
  mkdirSync(join(repo, ".git"), { recursive: true });
  mkdirSync(workspace, { recursive: true });
  writeFileSync(join(outer, "AGENTS.md"), "outside");
  writeFileSync(join(repo, "AGENTS.md"), "root");
  writeFileSync(join(repo, "packages", "AGENTS.md"), "packages");
  writeFileSync(join(workspace, "AGENTS.md"), "workspace");

  const resolved = resolveConfiguredInstructionPatterns(
    ["AGENTS.md"],
    workspace,
    outer,
  );

  assert.deepEqual(resolved.paths, [
    join(workspace, "AGENTS.md"),
    join(repo, "packages", "AGENTS.md"),
    join(repo, "AGENTS.md"),
  ]);
});

test("resolveConfiguredInstructionPatterns stops at the project root", () => {
  const outer = mkdtempSync(join(tmpdir(), "atom-instr-boundary-"));
  const repo = join(outer, "repo");
  const workspace = join(repo, "packages", "app");
  mkdirSync(join(repo, ".git"), { recursive: true });
  mkdirSync(workspace, { recursive: true });
  writeFileSync(join(outer, "shared.md"), "outside");
  const warnings: string[] = [];

  const resolved = resolveConfiguredInstructionPatterns(
    ["shared.md"],
    workspace,
    outer,
    (message) => warnings.push(message),
  );

  assert.deepEqual(resolved.paths, []);
  assert.deepEqual(warnings, ["instruction not found: shared.md"]);
});

test("resolveConfiguredInstructionPatterns stops at the nearest .atom-lite project root", () => {
  const outer = mkdtempSync(join(tmpdir(), "atom-instr-atomlite-"));
  const repo = join(outer, "repo");
  const packageDir = join(repo, "packages");
  const workspace = join(packageDir, "app");
  mkdirSync(join(packageDir, ".atom-lite"), { recursive: true });
  mkdirSync(workspace, { recursive: true });
  writeFileSync(join(packageDir, "shared.md"), "package shared");
  writeFileSync(join(repo, "shared.md"), "repo shared");
  writeFileSync(join(outer, "shared.md"), "outer shared");

  const resolved = resolveConfiguredInstructionPatterns(
    ["shared.md"],
    workspace,
    outer,
  );

  assert.deepEqual(resolved.paths, [join(packageDir, "shared.md")]);
});

test("resolveConfiguredInstructionPatterns keeps http(s) URLs in config order and dedupes them", () => {
  const workspace = mkdtempSync(join(tmpdir(), "atom-instr-urls-"));
  const resolved = resolveConfiguredInstructionPatterns(
    [
      "https://example.com/b.md",
      "http://example.com/a.md",
      "https://example.com/b.md",
    ],
    workspace,
    workspace,
  );

  assert.deepEqual(resolved.urls, [
    "https://example.com/b.md",
    "http://example.com/a.md",
  ]);
  assert.deepEqual(resolved.paths, []);
});

test("configuredInstructionUrls keeps only unique http(s) URLs in config order", () => {
  assert.deepEqual(
    configuredInstructionUrls([
      "https://example.com/b.md",
      "missing.md",
      "http://example.com/a.md",
      "https://example.com/b.md",
      "~/personal.md",
      "http://example.com/a.md",
    ]),
    ["https://example.com/b.md", "http://example.com/a.md"],
  );
});

test("resolveConfiguredInstructionPatterns keeps literal directories while globs match only files", () => {
  const workspace = mkdtempSync(join(tmpdir(), "atom-instr-literal-dir-"));
  mkdirSync(join(workspace, "docs", "rules.md"), { recursive: true });
  mkdirSync(join(workspace, "literal.md"));
  const warnings: string[] = [];

  const resolved = resolveConfiguredInstructionPatterns(
    ["literal.md", "docs/*.md", "missing.md"],
    workspace,
    workspace,
    (message) => warnings.push(message),
  );

  assert.deepEqual(resolved.paths, [join(workspace, "literal.md")]);
  assert.deepEqual(warnings, [
    "instruction not found: docs/*.md",
    "instruction not found: missing.md",
  ]);
});

test("resolveConfiguredInstructionPatterns swallows stderr write failures", () => {
  const workspace = mkdtempSync(join(tmpdir(), "atom-instr-stderr-fail-"));
  const write = process.stderr.write;
  process.stderr.write = (() => {
    throw new Error("stderr closed");
  }) as typeof process.stderr.write;
  try {
    assert.doesNotThrow(() =>
      resolveConfiguredInstructionPatterns(
        ["missing.md"],
        workspace,
        workspace,
      ),
    );
  } finally {
    process.stderr.write = write;
  }
});

test("collectInstructionSources uses a pre-resolved configured list without re-globbing or warning", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "atom-instr-preconfigured-"));
  mkdirSync(join(workspace, "docs"));
  const file = join(workspace, "docs", "rules.md");
  writeFileSync(file, "preconfigured rules");
  const warnings: string[] = [];
  const configured = resolveConfiguredInstructionPatterns(
    ["docs/*.md"],
    workspace,
    workspace,
    (message) => warnings.push(message),
  );
  const options = {
    maxBytes: 30000,
    configured,
    configuredPatterns: ["missing.md"],
    onWarning: (message: string) => warnings.push(message),
  };

  assert.deepEqual(collectInstructionSources(workspace, options), [
    { key: file, content: "preconfigured rules", kind: "configured" },
  ]);
  assert.deepEqual(await collectInstructionSourcesAsync(workspace, options), [
    { key: file, content: "preconfigured rules", kind: "configured" },
  ]);
  assert.deepEqual(warnings, []);
});

test("collectInstructionSources returns sources in priority order with kinds", () => {
  const userDir = mkdtempSync(join(tmpdir(), "atom-instr-collect-user-"));
  const workspace = mkdtempSync(join(tmpdir(), "atom-instr-collect-ws-"));
  mkdirSync(join(workspace, "docs", "guidelines"), { recursive: true });
  mkdirSync(join(workspace, "sub"), { recursive: true });
  writeFileSync(join(userDir, "AGENTS.md"), "user agent");
  writeFileSync(join(userDir, "MEMORY.md"), "user memory");
  writeFileSync(join(workspace, "AGENTS.md"), "workspace agent");
  writeFileSync(join(workspace, "CLAUDE.md"), "workspace claude");
  writeFileSync(join(workspace, "MEMORY.md"), "workspace memory");
  writeFileSync(join(workspace, "docs", "guidelines", "b.md"), "guideline b");
  writeFileSync(join(workspace, "docs", "guidelines", "a.md"), "guideline a");
  const discovered = join(workspace, "sub", "AGENTS.md");
  writeFileSync(discovered, "discovered agent");
  const url = "https://example.com/rules.md";
  const urlContent = new Map([[url, "remote rules"]]);

  const sources = collectInstructionSources(workspace, {
    maxBytes: 30000,
    userInstructionsPath: join(userDir, "AGENTS.md"),
    userMemoryPath: join(userDir, "MEMORY.md"),
    discoveredPaths: [discovered],
    configuredPatterns: ["docs/guidelines/*.md", url],
    userDir,
    urlContent,
  });

  assert.deepEqual(sources, [
    {
      key: join(userDir, "AGENTS.md"),
      content: "user agent",
      kind: "user-agent",
    },
    {
      key: join(userDir, "MEMORY.md"),
      content: "user memory",
      kind: "user-memory",
    },
    {
      key: join(workspace, "AGENTS.md"),
      content: "workspace agent",
      kind: "workspace",
    },
    {
      key: join(workspace, "CLAUDE.md"),
      content: "workspace claude",
      kind: "workspace",
    },
    {
      key: join(workspace, "MEMORY.md"),
      content: "workspace memory",
      kind: "workspace",
    },
    {
      key: join(workspace, "docs", "guidelines", "a.md"),
      content: "guideline a",
      kind: "configured",
    },
    {
      key: join(workspace, "docs", "guidelines", "b.md"),
      content: "guideline b",
      kind: "configured",
    },
    {
      key: discovered,
      content: "discovered agent",
      kind: "discovered",
    },
    {
      key: url,
      content: "remote rules",
      kind: "configured-url",
    },
  ]);
});

test("collectInstructionSources deduplicates by resolved path across built-in, configured, and symlink aliases", () => {
  const workspace = mkdtempSync(join(tmpdir(), "atom-instr-dedupe-ws-"));
  const real = join(workspace, "AGENTS.md");
  writeFileSync(real, "single copy");
  symlinkSync(real, join(workspace, "alias.md"));
  symlinkSync(real, join(workspace, "CLAUDE.md"));

  const sources = collectInstructionSources(workspace, {
    maxBytes: 30000,
    configuredPatterns: ["AGENTS.md", "alias.md"],
  });

  assert.deepEqual(sources, [
    { key: realpathSync(real), content: "single copy", kind: "workspace" },
  ]);
});

test("collectInstructionSources caps files at maxBytes except MEMORY.md and skips empty files", () => {
  const workspace = mkdtempSync(join(tmpdir(), "atom-instr-cap-ws-"));
  mkdirSync(join(workspace, "docs"), { recursive: true });
  writeFileSync(join(workspace, "AGENTS.md"), "A".repeat(50));
  writeFileSync(join(workspace, "MEMORY.md"), "M".repeat(50));
  writeFileSync(join(workspace, "docs", "empty.md"), "");
  writeFileSync(join(workspace, "docs", "rules.md"), "0123456789EXTRA");

  const sources = collectInstructionSources(workspace, {
    maxBytes: 10,
    configuredPatterns: ["docs/*.md"],
  });

  assert.deepEqual(sources, [
    {
      key: join(workspace, "AGENTS.md"),
      content: "A".repeat(10),
      kind: "workspace",
    },
    {
      key: join(workspace, "MEMORY.md"),
      content: "M".repeat(50),
      kind: "workspace",
    },
    {
      key: join(workspace, "docs", "rules.md"),
      content: "0123456789",
      kind: "configured",
    },
  ]);
});

// Contract: URL instruction content is capped by maxBytes like other non-MEMORY sources.
test("collectInstructionSources caps URL content at maxBytes and skips missing or empty URLs", () => {
  const workspace = mkdtempSync(join(tmpdir(), "atom-instr-url-cap-ws-"));
  const url = "https://example.com/rules.md";
  const empty = "https://example.com/empty.md";
  const missing = "https://example.com/missing.md";
  const urlContent = new Map([
    [url, "ABCDEFGHIJKLMNOPQRST"],
    [empty, ""],
  ]);

  const sources = collectInstructionSources(workspace, {
    maxBytes: 10,
    configuredPatterns: [url, empty, missing],
    urlContent,
  });

  assert.deepEqual(sources, [
    { key: url, content: "ABCDEFGHIJ", kind: "configured-url" },
  ]);
});

test("resolveConfiguredInstructionPatterns warns once per missing pattern across the upward search", () => {
  const outer = mkdtempSync(join(tmpdir(), "atom-instr-missing-"));
  const repo = join(outer, "repo");
  const workspace = join(repo, "packages", "app");
  mkdirSync(join(repo, ".git"), { recursive: true });
  mkdirSync(workspace, { recursive: true });
  const warnings: string[] = [];

  const resolved = resolveConfiguredInstructionPatterns(
    ["missing.md", "docs/*.md"],
    workspace,
    outer,
    (message) => warnings.push(message),
  );

  assert.deepEqual(resolved.paths, []);
  assert.deepEqual(warnings, [
    "instruction not found: missing.md",
    "instruction not found: docs/*.md",
  ]);
});

test("resolveConfiguredInstructionPatterns writes missing-pattern warnings to stderr by default", () => {
  const workspace = mkdtempSync(join(tmpdir(), "atom-instr-stderr-"));
  const write = process.stderr.write;
  let output = "";
  process.stderr.write = ((chunk: string | Uint8Array) => {
    output +=
      typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return true;
  }) as typeof process.stderr.write;
  try {
    resolveConfiguredInstructionPatterns(["missing.md"], workspace, workspace);
  } finally {
    process.stderr.write = write;
  }

  assert.equal(output, "atom-lite: instruction not found: missing.md\n");
});

test("collectInstructionSources forwards configured-pattern warnings once", () => {
  const workspace = mkdtempSync(join(tmpdir(), "atom-instr-collect-warn-"));
  const warnings: string[] = [];

  const sources = collectInstructionSources(workspace, {
    maxBytes: 30000,
    configuredPatterns: ["missing.md", "docs/*.md"],
    onWarning: (message) => warnings.push(message),
  });

  assert.deepEqual(sources, []);
  assert.deepEqual(warnings, [
    "instruction not found: missing.md",
    "instruction not found: docs/*.md",
  ]);
});

test("collectInstructionSources omits ENOENT sources without warning", () => {
  const workspace = mkdtempSync(join(tmpdir(), "atom-instr-enoent-"));
  const warnings: string[] = [];

  const sources = collectInstructionSources(workspace, {
    maxBytes: 30000,
    userInstructionsPath: join(workspace, "missing-user-AGENTS.md"),
    userMemoryPath: join(workspace, "missing-user-MEMORY.md"),
    discoveredPaths: [join(workspace, "gone.md")],
    onWarning: (message) => warnings.push(message),
  });

  assert.deepEqual(sources, []);
  assert.deepEqual(warnings, []);
});

test("collectInstructionSources preserves previous content on non-ENOENT read errors", () => {
  const workspace = mkdtempSync(join(tmpdir(), "atom-instr-eisdir-"));
  const key = join(workspace, "AGENTS.md");
  mkdirSync(key);
  const warnings: string[] = [];

  const sources = collectInstructionSources(workspace, {
    maxBytes: 30000,
    previous: new Map([[key, "last known guidance"]]),
    onWarning: (message) => warnings.push(message),
  });

  assert.deepEqual(sources, [
    { key, content: "last known guidance", kind: "workspace" },
  ]);
  assert.deepEqual(warnings, []);
});

test("collectInstructionSources skips non-ENOENT read errors without previous content and warns once", () => {
  const workspace = mkdtempSync(join(tmpdir(), "atom-instr-eisdir-warn-"));
  const path = join(workspace, "AGENTS.md");
  mkdirSync(path);
  const warnings: string[] = [];

  const sources = collectInstructionSources(workspace, {
    maxBytes: 30000,
    onWarning: (message) => warnings.push(message),
  });

  assert.deepEqual(sources, []);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /AGENTS\.md/);
  assert.match(warnings[0], /EISDIR/);
});

test("collectInstructionSourcesAsync returns the same ordered sources as the sync collector", async () => {
  const userDir = mkdtempSync(join(tmpdir(), "atom-instr-async-user-"));
  const workspace = mkdtempSync(join(tmpdir(), "atom-instr-async-ws-"));
  mkdirSync(join(workspace, "docs"), { recursive: true });
  writeFileSync(join(userDir, "AGENTS.md"), "user agent");
  writeFileSync(join(workspace, "AGENTS.md"), "A".repeat(30));
  writeFileSync(join(workspace, "MEMORY.md"), "M".repeat(30));
  mkdirSync(join(workspace, "CLAUDE.md"));
  writeFileSync(join(workspace, "docs", "empty.md"), "");
  writeFileSync(join(workspace, "docs", "rules.md"), "docs rules");
  const url = "https://example.com/async.md";
  const options = {
    maxBytes: 10,
    userInstructionsPath: join(userDir, "AGENTS.md"),
    discoveredPaths: [join(workspace, "gone.md")],
    configuredPatterns: ["docs/*.md", url],
    userDir,
    urlContent: new Map([[url, "REMOTE-CONTENT"]]),
    previous: new Map([[join(workspace, "CLAUDE.md"), "kept claude"]]),
  };

  const syncSources = collectInstructionSources(workspace, options);
  const asyncSources = await collectInstructionSourcesAsync(workspace, options);

  assert.deepEqual(asyncSources, syncSources);
  assert.deepEqual(asyncSources, [
    {
      key: join(userDir, "AGENTS.md"),
      content: "user agent",
      kind: "user-agent",
    },
    {
      key: join(workspace, "AGENTS.md"),
      content: "A".repeat(10),
      kind: "workspace",
    },
    {
      key: join(workspace, "CLAUDE.md"),
      content: "kept claude",
      kind: "workspace",
    },
    {
      key: join(workspace, "MEMORY.md"),
      content: "M".repeat(30),
      kind: "workspace",
    },
    {
      key: join(workspace, "docs", "rules.md"),
      content: "docs rules",
      kind: "configured",
    },
    {
      key: url,
      content: "REMOTE-CON",
      kind: "configured-url",
    },
  ]);
});

test("fetchInstructionUrls fetches content from local http URLs in input order", async () => {
  await withHttpServer(
    (req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(`content for ${req.url}`);
    },
    async (baseUrl) => {
      const first = `${baseUrl}/first.md`;
      const second = `${baseUrl}/second.md`;
      const warnings: string[] = [];

      const result = await fetchInstructionUrls(
        [second, first],
        undefined,
        undefined,
        (message) => warnings.push(message),
      );

      assert.deepEqual(
        [...result.entries()],
        [
          [second, "content for /second.md"],
          [first, "content for /first.md"],
        ],
      );
      assert.deepEqual(warnings, []);
    },
  );
});

test("fetchInstructionUrls keeps previous content on failure, skips unknown failures, and warns once per URL", async () => {
  await withHttpServer(
    (req, res) => {
      if (req.url === "/ok.md") {
        res.writeHead(200);
        res.end("ok");
        return;
      }
      if (req.url === "/reset.md") {
        req.socket.destroy();
        return;
      }
      if (req.url === "/missing.md" || req.url === "/also-kept.md") {
        res.writeHead(404);
        res.end("missing");
        return;
      }
      res.writeHead(500);
      res.end("error");
    },
    async (baseUrl) => {
      const ok = `${baseUrl}/ok.md`;
      const missing = `${baseUrl}/missing.md`;
      const kept = `${baseUrl}/kept.md`;
      const reset = `${baseUrl}/reset.md`;
      const alsoKept = `${baseUrl}/also-kept.md`;
      const skipped = `${baseUrl}/skipped.md`;
      const previous = new Map([
        [kept, "kept previous"],
        [alsoKept, "older previous"],
      ]);
      const warnings: string[] = [];

      const result = await fetchInstructionUrls(
        [missing, kept, ok, alsoKept, reset, skipped],
        5000,
        previous,
        (message) => warnings.push(message),
      );

      assert.deepEqual(
        [...result.entries()],
        [
          [kept, "kept previous"],
          [ok, "ok"],
          [alsoKept, "older previous"],
        ],
      );
      const failed = [missing, kept, alsoKept, reset, skipped];
      assert.equal(warnings.length, failed.length);
      for (const url of failed) {
        assert.equal(
          warnings.filter((warning) => warning.includes(url)).length,
          1,
        );
      }
      assert.match(
        warnings.find((warning) => warning.includes(missing)) ?? "",
        /HTTP 404/,
      );
      assert.ok(!warnings.some((warning) => warning.includes(ok)));
    },
  );
});

test("fetchInstructionUrls times out non-responding URLs and keeps previous content", async () => {
  await withHttpServer(
    () => {
      // Never respond so the client-side abort timer fires.
    },
    async (baseUrl) => {
      const kept = `${baseUrl}/kept.md`;
      const skipped = `${baseUrl}/skipped.md`;
      const warnings: string[] = [];

      const result = await fetchInstructionUrls(
        [kept, skipped],
        50,
        new Map([[kept, "last good"]]),
        (message) => warnings.push(message),
      );

      assert.deepEqual([...result.entries()], [[kept, "last good"]]);
      assert.equal(warnings.length, 2);
      assert.equal(
        warnings.filter((warning) => warning.includes(kept)).length,
        1,
      );
      assert.equal(
        warnings.filter((warning) => warning.includes(skipped)).length,
        1,
      );
      for (const warning of warnings) {
        assert.match(warning, /timed out after 50ms/);
      }
    },
  );
});

test("fetchInstructionUrls limits concurrent fetches to 4 and preserves input order", async () => {
  const total = 10;
  let received = 0;
  let active = 0;
  let maxActive = 0;
  let scheduled = false;
  const pending: Array<() => void> = [];
  const flush = () => {
    scheduled = false;
    const batch = pending.splice(0);
    for (const respond of batch) respond();
  };

  await withHttpServer(
    (req, res) => {
      received += 1;
      active += 1;
      maxActive = Math.max(maxActive, active);
      pending.push(() => {
        res.writeHead(200);
        res.end(req.url?.slice(1) ?? "");
        active -= 1;
      });
      if (!scheduled && (active >= 4 || received === total)) {
        scheduled = true;
        setImmediate(flush);
      }
    },
    async (baseUrl) => {
      const urls = Array.from(
        { length: total },
        (_, index) => `${baseUrl}/item-${String(index).padStart(2, "0")}`,
      );
      const warnings: string[] = [];

      const result = await fetchInstructionUrls(
        urls,
        1000,
        undefined,
        (message) => warnings.push(message),
      );

      assert.equal(maxActive, 4);
      assert.deepEqual(warnings, []);
      assert.deepEqual(
        [...result.entries()],
        urls.map((url) => [url, url.slice(baseUrl.length + 1)]),
      );
    },
  );
});

test("project instruction resolution rejects symlinks that escape the workspace", () => {
  const workspace = mkdtempSync(join(tmpdir(), "atom-instr-project-ws-"));
  const outside = mkdtempSync(join(tmpdir(), "atom-instr-project-outside-"));
  writeFileSync(join(outside, "secret.md"), "outside secret");
  mkdirSync(join(workspace, "docs"));
  writeFileSync(join(workspace, "docs", "team.md"), "inside team");
  symlinkSync(join(outside, "secret.md"), join(workspace, "docs", "leak.md"));
  const warnings: string[] = [];

  const resolved = resolveConfiguredInstructionPatterns(
    ["docs/*.md"],
    workspace,
    workspace,
    (message) => warnings.push(message),
    ["docs/*.md"],
  );

  assert.deepEqual(resolved.paths, [join(workspace, "docs", "team.md")]);
  assert.ok(
    warnings.some((w) => w.includes("resolves outside the workspace")),
    warnings.join("\n"),
  );
});

test("fetchInstructionUrls stops reading a URL body at the byte cap", async () => {
  await withHttpServer(
    (_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.write("x".repeat(20));
      res.write("y".repeat(20));
      res.end();
    },
    async (baseUrl) => {
      const warnings: string[] = [];
      const result = await fetchInstructionUrls(
        [`${baseUrl}/big.md`],
        1000,
        undefined,
        (message) => warnings.push(message),
        10,
      );
      assert.deepEqual(
        [...result.entries()],
        [[`${baseUrl}/big.md`, "xxxxxxxxxx"]],
      );
      assert.deepEqual(warnings, []);
    },
  );
});
