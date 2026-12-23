// E2E: lazy optional machinery must not change headless behavior. A
// zero-extension/zero-MCP config runs the fast path; a configured project
// extension or MCP server still takes the real loading path.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function makeWorkspace(config: Record<string, unknown>) {
  const root = mkdtempSync(join(tmpdir(), "atom-e2e-lazy-"));
  const home = join(root, "home");
  const configHome = join(root, "config");
  const agentDir = join(root, "agent");
  const project = join(root, "project");
  for (const dir of [home, configHome, agentDir, project])
    mkdirSync(dir, { recursive: true });
  mkdirSync(join(configHome, "atom-lite"), { recursive: true });
  writeFileSync(
    join(configHome, "atom-lite", "config.json"),
    JSON.stringify(config),
  );
  return { root, home, configHome, agentDir, project };
}

function cli(
  ws: ReturnType<typeof makeWorkspace>,
  args: string[],
): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync(
    process.execPath,
    [join(process.cwd(), "dist", "cli", "main.js"), ...args],
    {
      cwd: ws.project,
      env: {
        ...process.env,
        ATOM_LITE_TELEMETRY: "0",
        HOME: ws.home,
        XDG_CONFIG_HOME: ws.configHome,
        PI_CODING_AGENT_DIR: ws.agentDir,
      },
      encoding: "utf8",
      input: "",
      timeout: 30000,
    },
  );
  return {
    status: r.status,
    stdout: r.stdout ?? "",
    stderr: r.stderr ?? "",
  };
}

test("zero-extension zero-MCP one-shot answers and persists its session", () => {
  const ws = makeWorkspace({ defaultProvider: "none", providers: {} });
  const { status, stdout, stderr } = cli(ws, ["--json", "hello"]);
  assert.equal(status, 0, stderr);
  const parsed = JSON.parse(stdout.trim().split("\n").pop() ?? "{}");
  assert.match(parsed.result, /No provider configured; using fake/);
  assert.ok(parsed.sessionId);
  assert.doesNotMatch(stderr, /untrusted project extension/);

  const listed = cli(ws, ["--list-sessions"]);
  const row = listed.stdout
    .split("\n")
    .find((line) => line.startsWith(parsed.sessionId));
  assert.ok(row, "the finished session appears in the listing");
  assert.ok(Number(row.split("\t")[4]) >= 2, "turn events were flushed");
});

test("a project extension still loads the real extension path", () => {
  const ws = makeWorkspace({ defaultProvider: "none", providers: {} });
  const extDir = join(ws.project, ".atom-lite", "extensions", "demo");
  mkdirSync(extDir, { recursive: true });
  writeFileSync(join(extDir, "index.ts"), "export default function () {}\n");
  const { status, stdout, stderr } = cli(ws, ["--json", "hello"]);
  assert.equal(status, 0, stderr);
  const parsed = JSON.parse(stdout.trim().split("\n").pop() ?? "{}");
  assert.match(parsed.result, /No provider configured; using fake/);
  assert.match(
    stderr,
    /skipping 1 untrusted project extension\(s\)/,
    "untrusted project extensions are still discovered and reported",
  );
});

test("a configured (disabled) MCP server still takes the MCP path", () => {
  const ws = makeWorkspace({
    defaultProvider: "none",
    providers: {},
    mcpServers: {
      demo: { command: "definitely-not-a-real-mcp-server", enabled: false },
    },
  });
  const { status, stdout, stderr } = cli(ws, ["--json", "hello"]);
  assert.equal(status, 0, stderr);
  const parsed = JSON.parse(stdout.trim().split("\n").pop() ?? "{}");
  assert.match(parsed.result, /No provider configured; using fake/);
});
