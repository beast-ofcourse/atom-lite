// E2E: spec Testing Decisions end-to-end bullet. A real CLI run against a
// local stub endpoint proves the full pipeline: consent resolution, event
// building, queueing, bounded shutdown flush, and that no prompt text or
// workspace path crosses the wire. DO_NOT_TRACK proves opt-out is total:
// zero requests and zero telemetry files. Only 127.0.0.1 is contacted.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PROMPT = "SECRET_PROMPT_TEXT_42";

interface RunDirs {
  root: string;
  home: string;
  configHome: string;
  cacheHome: string;
  agentDir: string;
  project: string;
}

function isolatedDirs(): RunDirs {
  const root = mkdtempSync(join(tmpdir(), "atom-e2e-telemetry-"));
  const dirs = {
    root,
    home: join(root, "home"),
    configHome: join(root, "config"),
    cacheHome: join(root, "cache"),
    agentDir: join(root, "agent"),
    project: join(root, "SECRET_WORKSPACE_NAME"),
  };
  for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true });
  mkdirSync(join(dirs.configHome, "atom-lite"), { recursive: true });
  writeFileSync(
    join(dirs.configHome, "atom-lite", "config.json"),
    JSON.stringify({ defaultProvider: "none", providers: {} }),
  );
  return dirs;
}

function runCli(
  dirs: RunDirs,
  extraEnv: Record<string, string>,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  // The test runner marks its children as automated runs, which correctly
  // disables telemetry. Strip those signals so the child behaves like a
  // real user invocation; DO_NOT_TRACK tests set their own opt-out.
  const {
    CI: _ci,
    CONTINUOUS_INTEGRATION: _continuous,
    NODE_TEST_CONTEXT: _testContext,
    NODE_ENV: _nodeEnv,
    ATOM_LITE_EVAL: _eval,
    ATOM_LITE_TELEMETRY: _telemetry,
    DO_NOT_TRACK: _dnt,
    ...baseEnv
  } = process.env;
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      [join(process.cwd(), "dist", "cli", "main.js"), "--json", PROMPT],
      {
        cwd: dirs.project,
        env: {
          ...baseEnv,
          HOME: dirs.home,
          XDG_CONFIG_HOME: dirs.configHome,
          XDG_CACHE_HOME: dirs.cacheHome,
          PI_CODING_AGENT_DIR: dirs.agentDir,
          ...extraEnv,
        },
      },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c: Buffer) => (stdout += c.toString()));
    child.stderr.on("data", (c: Buffer) => (stderr += c.toString()));
    child.on("close", (status) => resolve({ status, stdout, stderr }));
    child.stdin.end();
  });
}

async function withStub(
  run: (url: string, hits: { url: string; body: string }[]) => Promise<void>,
): Promise<void> {
  const hits: { url: string; body: string }[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c: Buffer) => (body += c.toString()));
    req.on("end", () => {
      hits.push({ url: req.url ?? "", body });
      res.writeHead(204);
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  try {
    await run(`http://127.0.0.1:${port}`, hits);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test("a headless run sends a valid batch with no prompt or workspace text", async () => {
  await withStub(async (url, hits) => {
    const dirs = isolatedDirs();
    const result = await runCli(dirs, { ATOM_LITE_TELEMETRY_ENDPOINT: url });
    assert.equal(result.status, 0, result.stderr);

    assert.ok(hits.length >= 1, "at least one batch reached the stub");
    const names: string[] = [];
    for (const hit of hits) {
      assert.equal(hit.url, "/v1/events");
      assert.doesNotMatch(hit.body, new RegExp(PROMPT));
      assert.doesNotMatch(hit.body, /SECRET_WORKSPACE_NAME/);
      assert.doesNotMatch(hit.body, /atom-e2e-telemetry/);
      const batch = JSON.parse(hit.body);
      assert.equal(batch.schema, 1);
      for (const event of batch.events as {
        name: string;
        installId: string;
        sessionId: string;
      }[]) {
        names.push(event.name);
        assert.match(event.installId, /^[0-9a-f-]{36}$/i);
        assert.match(event.sessionId, /^[0-9a-f-]{36}$/i);
      }
    }
    // Flushes split the stream across batches (startup, shutdown); the
    // session start must appear somewhere, not necessarily in every batch.
    assert.ok(names.includes("session_start"), `names: ${names}`);
    // Enabled run persists identity (and the first-run notice flag).
    assert.equal(
      existsSync(join(dirs.configHome, "atom-lite", "telemetry-state.json")),
      true,
    );
    // Erasure wire path: the stored install id deletes exactly its own rows.
    const state = JSON.parse(
      readFileSync(
        join(dirs.configHome, "atom-lite", "telemetry-state.json"),
        "utf8",
      ),
    ) as { installId: string };
    const erase = await fetch(`${url}/v1/delete`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ schema: 1, installId: state.installId }),
    });
    assert.equal(erase.status, 204);
    assert.deepEqual(
      hits.map((hit) => hit.url),
      [...hits.slice(0, -1).map(() => "/v1/events"), "/v1/delete"],
    );
    assert.equal(JSON.parse(hits.at(-1)!.body).installId, state.installId);
    // The notice goes to stderr, never into the JSON result stream.
    assert.doesNotMatch(result.stdout, /telemetry is on/);
  });
});

test("DO_NOT_TRACK=1 makes the same run silent: zero requests, zero telemetry files", async () => {
  await withStub(async (url, hits) => {
    const dirs = isolatedDirs();
    const result = await runCli(dirs, {
      ATOM_LITE_TELEMETRY_ENDPOINT: url,
      DO_NOT_TRACK: "1",
    });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(hits, []);
    assert.equal(
      existsSync(join(dirs.configHome, "atom-lite", "telemetry-state.json")),
      false,
    );
    assert.equal(
      existsSync(join(dirs.cacheHome, "atom-lite", "telemetry-events.jsonl")),
      false,
    );
  });
});
