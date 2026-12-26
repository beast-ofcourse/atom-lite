// E2E: CLI surface behaviors that require the real binary (arg parsing,
// listing, exit codes). No network: the fake default provider answers.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { VERSION } from "../../dist/version.js";

const root = mkdtempSync(join(tmpdir(), "atom-e2e-basics-"));
const home = join(root, "home");
const configHome = join(root, "config");
const agentDir = join(root, "agent");
const project = join(root, "project");
for (const dir of [home, configHome, agentDir, project])
  mkdirSync(dir, { recursive: true });
// An explicit empty config avoids the first-run kilo default (network probe).
mkdirSync(join(configHome, "atom-lite"), { recursive: true });
writeFileSync(
  join(configHome, "atom-lite", "config.json"),
  JSON.stringify({ defaultProvider: "none", providers: {} }),
);

function cli(
  args: string[],
  opts: { input?: string; cwd?: string } = {},
): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync(
    process.execPath,
    [join(process.cwd(), "dist", "cli", "main.js"), ...args],
    {
      cwd: opts.cwd ?? project,
      env: {
        ...process.env,
        ATOM_LITE_TELEMETRY: "0",
        HOME: home,
        XDG_CONFIG_HOME: configHome,
        PI_CODING_AGENT_DIR: agentDir,
      },
      encoding: "utf8",
      input: opts.input ?? "",
      timeout: 30000,
    },
  );
  return {
    status: r.status,
    stdout: r.stdout ?? "",
    stderr: r.stderr ?? "",
  };
}

test("--version prints the package version", () => {
  const { stdout } = cli(["--version"]);
  assert.equal(stdout.trim(), VERSION);
});

test("--help prints the usage line", () => {
  const { stdout } = cli(["--help"]);
  assert.match(stdout, /atom-lite \[task\]/);
  assert.match(stdout, /--no-tools/);
});

test("unknown --flags warn on stderr instead of vanishing", () => {
  const { stderr, stdout } = cli(["--json", "--obviously-typo", "hi"]);
  assert.match(stderr, /ignoring unknown option --obviously-typo/);
  assert.match(stdout, /"result"/);
});

test("--list-sessions on an empty store prints nothing fatal", () => {
  const { status } = cli(["--list-sessions"]);
  assert.equal(status, 0);
});

test("invalid flags still fail when combined with a listing flag", () => {
  const { status, stderr, stdout } = cli([
    "--mode",
    "bogus",
    "--list-sessions",
  ]);
  assert.notEqual(status, 0);
  assert.match(stderr, /unsupported mode bogus/);
  assert.doesNotMatch(stdout, /^ID\t/);
});

test("a listing flag combined with other options still lists", () => {
  const { status, stdout } = cli(["--no-color", "--list-sessions"]);
  assert.equal(status, 0);
  assert.match(stdout, /^ID\tTITLE\t/);
});

test("--search-sessions without a query exits non-zero", () => {
  const { status, stderr } = cli(["--search-sessions"]);
  assert.notEqual(status, 0);
  assert.match(stderr, /--search-sessions requires a query/);
});

test("--json one-shot with no configured provider answers via the fake", () => {
  const { stdout, status } = cli(["--json", "hello"]);
  assert.equal(status, 0);
  const parsed = JSON.parse(stdout.trim().split("\n").pop() ?? "{}");
  assert.match(parsed.result, /No provider configured; using fake/);
  assert.ok(parsed.sessionId);
});

test("stdin one-shot: piped task text is used as the prompt", () => {
  const { stdout } = cli(["--json"], { input: "piped task\n" });
  const parsed = JSON.parse(stdout.trim().split("\n").pop() ?? "{}");
  assert.ok(parsed.sessionId);
});

test("a one-shot run leaves a complete session log behind its exit", () => {
  const { status, stdout } = cli(["--json", "hello"]);
  assert.equal(status, 0);
  const parsed = JSON.parse(stdout.trim().split("\n").pop() ?? "{}");

  const listed = cli(["--list-sessions"]);
  const row = listed.stdout
    .split("\n")
    .find((line) => line.startsWith(parsed.sessionId));
  assert.ok(row, "the finished session appears in the listing");
  const messages = Number(row.split("\t")[4]);
  assert.ok(
    messages >= 2,
    `expected the turn to be persisted, got ${messages}`,
  );

  const searched = cli(["--search-sessions", "No provider configured"]);
  assert.match(searched.stdout, new RegExp(parsed.sessionId));
});

test("--no-tools skips tool registration entirely", () => {
  const { stdout } = cli(["--json", "--no-tools", "hello"]);
  const parsed = JSON.parse(stdout.trim().split("\n").pop() ?? "{}");
  assert.match(parsed.result, /No provider configured; using fake/);
});

test("disabling tool discovery keeps built-ins directly declared", async () => {
  let declared: string[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      if (req.url?.endsWith("/chat/completions")) {
        const parsed = JSON.parse(body);
        declared = (parsed.tools ?? []).map(
          (t: { function?: { name?: string } }) => t.function?.name,
        );
        if (parsed.stream) {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }] })}\n\n`,
          );
          res.write(
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}\n\n`,
          );
          res.write("data: [DONE]\n\n");
          res.end();
        } else {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              choices: [
                {
                  message: { role: "assistant", content: "ok" },
                  finish_reason: "stop",
                },
              ],
              usage: {
                prompt_tokens: 1,
                completion_tokens: 1,
                total_tokens: 2,
              },
            }),
          );
        }
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [] }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const discoveryHome = join(root, "no-discovery");
  mkdirSync(join(discoveryHome, "atom-lite"), { recursive: true });
  writeFileSync(
    join(discoveryHome, "atom-lite", "config.json"),
    JSON.stringify({
      defaultProvider: "stub",
      runtime: { toolSearch: { enabled: false } },
      providers: {
        stub: {
          type: "openai-compatible",
          baseUrl: `http://127.0.0.1:${port}/v1`,
          model: "stub-model",
          apiKey: "k",
        },
      },
    }),
  );
  try {
    let stderr = "";
    const status = await new Promise<number | null>((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [
          join(process.cwd(), "dist", "cli", "main.js"),
          "--provider",
          "stub",
          "--model",
          "stub-model",
          "--mode",
          "json",
          "--no-session",
          "-p",
          "hello",
        ],
        {
          cwd: project,
          env: {
            ...process.env,
            ATOM_LITE_TELEMETRY: "0",
            HOME: discoveryHome,
            XDG_CONFIG_HOME: discoveryHome,
            PI_CODING_AGENT_DIR: agentDir,
          },
          stdio: ["ignore", "ignore", "pipe"],
        },
      );
      child.stderr?.on("data", (c) => (stderr += c));
      child.on("error", reject);
      child.on("exit", resolve);
    });
    assert.equal(status, 0, stderr);
    assert.ok(declared.includes("grep"), declared.join(","));
    assert.ok(declared.includes("websearch"), declared.join(","));
    assert.ok(!declared.includes("tool_search"), declared.join(","));
  } finally {
    server.close();
  }
});
