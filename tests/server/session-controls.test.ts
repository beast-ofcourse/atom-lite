// Live HTTP + SSE integration tests for all 24 session-control endpoints and
// the complete 409 turn_running guard matrix against real startDaemon().

import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
} from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Isolate environment BEFORE dynamically importing daemon modules.
const isolatedRoot = realpathSync(
  mkdtempSync(join(tmpdir(), "atom-session-controls-")),
);
const isolatedHome = join(isolatedRoot, "home");
const isolatedConfig = join(isolatedRoot, "config");
const isolatedState = join(isolatedRoot, "state");
const isolatedPi = join(isolatedRoot, "pi");
for (const dir of [isolatedHome, isolatedConfig, isolatedState, isolatedPi]) {
  mkdirSync(dir, { recursive: true });
}
process.env.HOME = isolatedHome;
process.env.XDG_CONFIG_HOME = isolatedConfig;
process.env.XDG_STATE_HOME = isolatedState;
process.env.PI_CODING_AGENT_DIR = isolatedPi;
process.env.ATOM_LITE_TELEMETRY = "0";

const { startDaemon } = await import("../../dist/server/daemon.js");
const { writeUserConfig } = await import("../../dist/config/write.js");
const { trustProject } = await import("../../dist/extensions/trust.js");
const { shutdownLsp } = await import("../../dist/lsp/index.js");
import type { DaemonEvent } from "../../dist/server/protocol.js";
import type { ProviderAdapter } from "../../dist/providers/types.js";
import type { ModelRequest, ModelResponse } from "../../dist/types.js";

function makeTempDir(prefix: string): string {
  return realpathSync(mkdtempSync(join(isolatedRoot, prefix)));
}

function makeGitWorkspace(prefix: string): string {
  const dir = makeTempDir(prefix);
  writeFileSync(join(dir, "app.txt"), "v1\n", "utf8");
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], {
    cwd: dir,
  });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir });
  execFileSync("git", ["add", "app.txt"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
  return dir;
}

function jsonReq(
  port: number,
  password: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; json: any; text: string }> {
  const payload =
    body !== undefined ? Buffer.from(JSON.stringify(body), "utf8") : undefined;
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: "127.0.0.1",
        port,
        path,
        method,
        agent: false,
        headers: {
          authorization: `Bearer ${password}`,
          ...(payload !== undefined
            ? {
                "content-type": "application/json",
                "content-length": String(payload.byteLength),
              }
            : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json: any = undefined;
          try {
            json = text ? JSON.parse(text) : undefined;
          } catch {
            // Non-JSON response.
          }
          resolve({ status: res.statusCode ?? 0, json, text });
        });
      },
    );
    req.on("error", reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

interface SseClient {
  events: DaemonEvent[];
  subscriberId: string;
  waitFor(
    predicate: (ev: DaemonEvent) => boolean,
    fromIndex?: number,
    timeoutMs?: number,
  ): Promise<DaemonEvent>;
  close(): void;
}

function connectSse(
  port: number,
  password: string,
  query = "",
): Promise<SseClient> {
  return new Promise((resolveConnect, rejectConnect) => {
    const events: DaemonEvent[] = [];
    const listeners = new Set<(ev: DaemonEvent) => void>();
    let connected = false;
    let buffer = "";
    let resRef: IncomingMessage | undefined;

    const req = httpRequest(
      {
        hostname: "127.0.0.1",
        port,
        path: `/api/event${query ? `?${query}` : ""}`,
        method: "GET",
        agent: false,
        headers: { authorization: `Bearer ${password}` },
      },
      (res) => {
        resRef = res;
        if (res.statusCode !== 200) {
          rejectConnect(new Error(`SSE failed with status ${res.statusCode}`));
          return;
        }
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          buffer += chunk;
          let idx: number;
          while ((idx = buffer.indexOf("\n\n")) !== -1) {
            const frame = buffer.slice(0, idx);
            buffer = buffer.slice(idx + 2);
            if (!frame.startsWith("data: ")) continue;
            const parsed = JSON.parse(frame.slice(6)) as DaemonEvent;
            events.push(parsed);
            if (!connected && parsed.type === "server.connected") {
              connected = true;
              const subscriberId = String(
                (parsed.data as { subscriberId?: string })?.subscriberId ?? "",
              );
              resolveConnect({
                events,
                subscriberId,
                waitFor(predicate, fromIndex = 0, timeoutMs = 6000) {
                  for (let i = fromIndex; i < events.length; i++) {
                    if (predicate(events[i])) return Promise.resolve(events[i]);
                  }
                  return new Promise((resWait, rejWait) => {
                    const timer = setTimeout(() => {
                      listeners.delete(onEv);
                      rejWait(
                        new Error(
                          `SSE timeout waiting for event (seen ${events.length}: ${events.map((e) => e.type).join(", ")})`,
                        ),
                      );
                    }, timeoutMs);
                    const onEv = (ev: DaemonEvent) => {
                      if (predicate(ev)) {
                        clearTimeout(timer);
                        listeners.delete(onEv);
                        resWait(ev);
                      }
                    };
                    listeners.add(onEv);
                  });
                },
                close() {
                  resRef?.destroy();
                  req.destroy();
                },
              });
            }
            for (const fn of [...listeners]) fn(parsed);
          }
        });
      },
    );
    req.on("error", (err) => {
      if (!connected) rejectConnect(err);
    });
    req.end();
  });
}

function lastUserText(request: ModelRequest): string {
  for (let i = request.messages.length - 1; i >= 0; i--) {
    const msg = request.messages[i];
    if (msg.role !== "user") continue;
    if (typeof msg.content === "string") return msg.content;
    if (Array.isArray(msg.content)) {
      return msg.content
        .map((p: any) => (p?.type === "text" ? (p.text ?? "") : ""))
        .join("");
    }
  }
  return "";
}

function lastToolResultText(request: ModelRequest): string | undefined {
  const last = request.messages[request.messages.length - 1];
  if (!last || last.role !== "tool") return undefined;
  if (typeof last.content === "string") return last.content;
  if (Array.isArray(last.content)) {
    return last.content
      .map((p: any) => (p?.type === "text" ? (p.text ?? "") : ""))
      .join("");
  }
  return undefined;
}

function textResponse(text: string): ModelResponse {
  return {
    message: {
      role: "assistant",
      content: [{ type: "text", text }],
    },
    toolCalls: [],
    finishReason: "stop",
  };
}

function makeDeferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

after(async () => {
  await shutdownLsp().catch(() => {});
  try {
    rmSync(isolatedRoot, { recursive: true, force: true });
  } catch {
    // Best effort cleanup.
  }
});

describe("session controls (all 24 endpoints + 409 turn_running guard matrix)", () => {
  test("exercises all 24 session control endpoints end-to-end over HTTP + SSE", async () => {
    const password = "controls-secret";
    const ws1 = makeGitWorkspace("ws-ctrl-1-");
    const ws2 = makeTempDir("ws-ctrl-2-");

    // Seed workspace skill, primary agent, and local extension command.
    const skillDir = join(ws1, ".agents", "skills", "deploy-check");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, "SKILL.md"),
      "---\nname: deploy-check\ndescription: Verify deployment readiness\n---\n# Deploy Check\nCheck everything.\n",
      "utf8",
    );

    const agentDir = join(ws1, ".atom-lite", "agents");
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(
      join(agentDir, "architect.md"),
      "---\nname: architect\ndescription: Architecture specialist\nmode: primary\n---\nYou are an architect.\n",
      "utf8",
    );
    trustProject(ws1);

    const extFile = join(ws1, "ctrl-ext.mjs");
    writeFileSync(
      extFile,
      [
        "export default (api) => {",
        "  api.registerCommand({",
        "    name: 'greet',",
        "    description: 'Greet caller',",
        "    run(args) { return `hello:${args || 'world'}`; },",
        "  });",
        "};",
      ].join("\n"),
      "utf8",
    );

    const seenPrompts: string[] = [];
    let writeAppV2Next = false;
    let gateRun = makeDeferred();
    let enteredGate = makeDeferred();
    let gateNext = false;
    let compactionStarted = makeDeferred();
    let finishCompaction = makeDeferred();
    let holdCompaction = false;

    const provider: ProviderAdapter = {
      id: "fake",
      async generate(request: ModelRequest): Promise<ModelResponse> {
        const prompt = lastUserText(request);
        const summaryRequested = request.messages.some(
          (message) =>
            message.role === "system" &&
            typeof message.content === "string" &&
            message.content.includes(
              "Summarize the following conversation history",
            ),
        );
        if (summaryRequested) {
          if (holdCompaction) {
            holdCompaction = false;
            compactionStarted.resolve();
            await finishCompaction.promise;
          }
          return textResponse(
            [
              "## Objective",
              "Preserve the implementation decisions.",
              "## Requirements",
              "Keep the production contract intact.",
              "## Decisions",
              "Use the existing daemon transport.",
              "## Work State",
              "Reviewed the session controls.",
              "## Next Move",
              "Continue verification.",
              "## Relevant Files",
              "None.",
              "## Important Context",
              "This is a deterministic test summary.",
            ].join("\n"),
          );
        }
        const toolRes = lastToolResultText(request);

        // Distinguish side-question (`btw`) calls from regular gated turns so
        // `btw` succeeds while a turn is actively paused in `gateRun`.
        if (prompt.includes("BTW_QUERY")) {
          return textResponse("btw-answer:42");
        }

        if (writeAppV2Next && toolRes === undefined) {
          writeAppV2Next = false;
          seenPrompts.push(prompt);
          const tc = {
            id: "tc-app-v2",
            name: "write",
            arguments: { path: "app.txt", content: "v2\n" },
          };
          return {
            message: { role: "assistant", toolCalls: [tc] },
            toolCalls: [tc],
            finishReason: "tool_calls",
          };
        }
        if (toolRes !== undefined) {
          return textResponse("updated app.txt");
        }

        seenPrompts.push(prompt);
        if (gateNext) {
          gateNext = false;
          enteredGate.resolve();
          await Promise.race([
            gateRun.promise,
            new Promise<void>((res) => {
              if (request.signal?.aborted) res();
              request.signal?.addEventListener("abort", () => res(), {
                once: true,
              });
            }),
          ]);
          if (request.signal?.aborted) {
            const err = new Error("aborted");
            err.name = "AbortError";
            throw err;
          }
        }
        return textResponse(`reply:${prompt.slice(0, 80)}`);
      },
    };

    // Ensure promptRewrite points to an unconfigured profile so the failure-path
    // check never attempts any external network request (e.g. default kilo.ai).
    writeUserConfig({
      promptRewrite: {
        provider: "unconfigured-rewrite-profile",
        model: "none",
      },
    });

    const daemon = await startDaemon({
      port: 0,
      password,
      workspace: ws1,
      providerOverride: provider,
    });

    let sse: SseClient | undefined;
    try {
      const created = await jsonReq(
        daemon.port,
        password,
        "POST",
        "/api/sessions",
        {
          workspace: ws1,
          mode: "yolo",
          tools: ["read", "write"],
          extensions: { paths: [extFile] },
        },
      );
      assert.equal(created.status, 201);
      const id = created.json.session.id as string;

      sse = await connectSse(
        daemon.port,
        password,
        `sessionId=${encodeURIComponent(id)}`,
      );

      // 1. model (switch to a reasoning-capable model id so variant controls are active)
      const modelRes = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${id}/model`,
        { provider: "fake", model: "claude-opus-4" },
      );
      assert.equal(modelRes.status, 200);
      assert.equal(modelRes.json.session.provider, "fake");
      assert.equal(modelRes.json.session.model, "claude-opus-4");

      // 2. agent (set & clear)
      const agentSet = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${id}/agent`,
        { name: "architect" },
      );
      assert.equal(agentSet.status, 200);
      assert.equal(agentSet.json.session.agent, "architect");

      const agentClear = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${id}/agent`,
        { name: null },
      );
      assert.equal(agentClear.status, 200);
      assert.equal(agentClear.json.session.agent, null);

      // 3. mode
      const modePlan = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${id}/mode`,
        { mode: "plan" },
      );
      assert.equal(modePlan.status, 200);
      assert.equal(modePlan.json.session.mode, "plan");
      const modeYolo = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${id}/mode`,
        { mode: "yolo" },
      );
      assert.equal(modeYolo.status, 200);
      assert.equal(modeYolo.json.session.mode, "yolo");

      // 4. variant (valid transitions + invalid 400)
      const variantHigh = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${id}/variant`,
        { variant: "high" },
      );
      assert.equal(variantHigh.status, 200);
      assert.equal(variantHigh.json.session.variant, "high");

      const variantDefault = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${id}/variant`,
        { variant: "default" },
      );
      assert.equal(variantDefault.status, 200);
      assert.equal(variantDefault.json.session.variant, "default");

      const variantBad = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${id}/variant`,
        { variant: "not-a-variant" },
      );
      assert.equal(variantBad.status, 400);

      // 5. codemode
      for (const cm of ["hybrid", "execute", "direct"] as const) {
        const cmRes = await jsonReq(
          daemon.port,
          password,
          "POST",
          `/api/sessions/${id}/codemode`,
          { mode: cm },
        );
        assert.equal(cmRes.status, 200);
        assert.equal(cmRes.json.session.codeMode, cm);
      }

      // 6. bash-only
      const bashOn = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${id}/bash-only`,
        { enabled: true },
      );
      assert.equal(bashOn.status, 200);
      assert.equal(bashOn.json.session.bashOnly, true);

      const bashOff = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${id}/bash-only`,
        { enabled: false },
      );
      assert.equal(bashOff.status, 200);
      assert.equal(bashOff.json.session.bashOnly, false);

      // 7. goal: set -> criteria -> constraints -> pause -> resume -> complete -> clear
      const goalSetIdx = sse.events.length;
      const goalSet = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${id}/goal`,
        { action: "set", statement: "Deliver controls feature" },
      );
      assert.equal(goalSet.status, 200);
      assert.equal(
        goalSet.json.session.goal?.statement,
        "Deliver controls feature",
      );
      assert.ok(goalSet.json.turnId);
      await sse.waitFor(
        (ev) =>
          ev.type === "turn.completed" &&
          (ev.data as any)?.turnId === goalSet.json.turnId,
        goalSetIdx,
      );

      const goalCrit = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${id}/goal`,
        { action: "criteria", criteria: ["all endpoints pass"] },
      );
      assert.equal(goalCrit.status, 200);
      assert.equal(goalCrit.json.session.goal?.criteria?.length, 1);

      const goalConst = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${id}/goal`,
        { action: "constraints", constraints: "zero regressions" },
      );
      assert.equal(goalConst.status, 200);
      assert.equal(
        goalConst.json.session.goal?.constraints,
        "zero regressions",
      );

      const goalPause = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${id}/goal`,
        { action: "pause" },
      );
      assert.equal(goalPause.status, 200);
      assert.equal(goalPause.json.session.goal?.status, "paused");

      const goalResumeIdx = sse.events.length;
      const goalResume = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${id}/goal`,
        { action: "resume" },
      );
      assert.equal(goalResume.status, 200);
      assert.equal(goalResume.json.session.goal?.status, "active");
      assert.ok(goalResume.json.turnId);
      await sse.waitFor(
        (ev) =>
          ev.type === "turn.completed" &&
          (ev.data as any)?.turnId === goalResume.json.turnId,
        goalResumeIdx,
      );

      // Unmet criteria without force -> 400.
      const goalUnmet = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${id}/goal`,
        { action: "complete" },
      );
      assert.equal(goalUnmet.status, 400);

      // Complete with force -> 200.
      const goalDone = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${id}/goal`,
        { action: "complete", force: true, evidence: "all tests green" },
      );
      assert.equal(goalDone.status, 200);
      assert.equal(goalDone.json.session.goal?.status, "complete");

      const goalClear = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${id}/goal`,
        { action: "clear" },
      );
      assert.equal(goalClear.status, 200);
      assert.equal(goalClear.json.session.goal, null);

      // 8. compact
      const compactRes = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${id}/compact`,
        { focus: "preserve decisions" },
      );
      assert.equal(
        compactRes.status,
        200,
        `compact failed: ${JSON.stringify(compactRes.json)}`,
      );
      assert.equal(compactRes.json.session.id, id);

      // Compaction excludes concurrent mutations but retains daemon input
      // queue semantics. The queued prompt starts only after compaction ends.
      // The first compact summarized all existing history. Add enough new
      // history to exceed the retained-tail budget so the second compact is
      // guaranteed to enter the deterministic mocked summarizer rather than
      // correctly returning a no-op.
      const seedIndex = sse.events.length;
      const seeded = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${id}/input`,
        { text: "Compaction fixture retained history. ".repeat(12_000) },
      );
      await sse.waitFor(
        (ev) =>
          ev.type === "turn.completed" &&
          (ev.data as any)?.turnId === seeded.json.turnId,
        seedIndex,
      );
      holdCompaction = true;
      compactionStarted = makeDeferred();
      finishCompaction = makeDeferred();
      const compacting = jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${id}/compact`,
        { focus: "queue semantics" },
      );
      await compactionStarted.promise;
      const duringCompaction = await jsonReq(
        daemon.port,
        password,
        "GET",
        `/api/sessions/${id}`,
      );
      assert.equal(duringCompaction.json.session.compacting, true);
      const overlap = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${id}/compact`,
        {},
      );
      assert.equal(overlap.status, 409);
      const competingMode = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${id}/mode`,
        { mode: "plan" },
      );
      assert.equal(competingMode.status, 409);
      for (const [path, body] of [
        ["edit-last-prompt", { text: "must not rewind during compaction" }],
        ["undo", {}],
        ["redo", {}],
      ]) {
        const mutation = await jsonReq(
          daemon.port,
          password,
          "POST",
          `/api/sessions/${id}/${path}`,
          body,
        );
        assert.equal(mutation.status, 409, path);
        assert.equal(mutation.json.error.code, "compaction_running", path);
      }
      const switchedWorkspace = await jsonReq(
        daemon.port,
        password,
        "POST",
        "/api/sessions",
        { workspace: ws2 },
      );
      assert.equal(switchedWorkspace.status, 201);
      assert.notEqual(switchedWorkspace.json.session.id, id);
      const queued = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${id}/input`,
        { text: "after compaction" },
      );
      assert.equal(queued.json.queued, true);
      assert.equal(seenPrompts.includes("after compaction"), false);
      const eventIndex = sse.events.length;
      finishCompaction.resolve();
      const afterCompaction = await compacting;
      assert.equal(afterCompaction.status, 200);
      assert.equal(afterCompaction.json.session.id, id);
      // The HTTP result captures state before compact()'s finally; verify the
      // settled state below after the queued turn has drained.
      await sse.waitFor(
        (ev) =>
          ev.type === "turn.completed" &&
          (ev.data as any)?.turnId === queued.json.turnId,
        eventIndex,
      );
      assert.ok(seenPrompts.includes("after compaction"));
      const restored = await jsonReq(
        daemon.port,
        password,
        "GET",
        `/api/sessions/${id}`,
      );
      assert.equal(restored.json.session.compacting, false);

      // 9a. rewrite-prompt without configured provider -> 400 prompt_rewrite_failed
      const rewriteFail = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${id}/rewrite-prompt`,
        { draft: "fix the thing pls" },
      );
      assert.equal(rewriteFail.status, 400);
      assert.equal(rewriteFail.json.error.code, "prompt_rewrite_failed");

      // 10. btw allowed BOTH idle AND during a running turn!
      const btwIdle = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${id}/btw`,
        { question: "BTW_QUERY idle" },
      );
      assert.equal(btwIdle.status, 200);
      assert.equal(btwIdle.json.text, "btw-answer:42");

      // 11 & 12. undo/redo (including aborting a running turn first!) + btw mid-turn!
      writeAppV2Next = true;
      const writeIdx = sse.events.length;
      const tWrite = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${id}/input`,
        { text: "write v2" },
      );
      await sse.waitFor(
        (ev) =>
          ev.type === "turn.completed" &&
          (ev.data as any)?.turnId === tWrite.json.turnId,
        writeIdx,
      );
      assert.equal(readFileSync(join(ws1, "app.txt"), "utf8"), "v2\n");

      // 23. diff (modified file in git repo: full + stat)
      const diffFull = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${id}/diff`,
        { path: "app.txt" },
      );
      assert.equal(diffFull.status, 200);
      assert.match(diffFull.json.text, /modified\s+app\.txt/);
      assert.match(diffFull.json.text, /\+v2/);

      const diffStat = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${id}/diff`,
        { stat: true, path: "app.txt" },
      );
      assert.equal(diffStat.status, 200);
      assert.match(
        diffStat.json.text,
        /1 file changed: 0 added, 1 modified, 0 deleted/,
      );
      assert.match(diffStat.json.text, /modified\s+app\.txt/);

      // Start a gated turn, verify btw works mid-turn, then call undo while running -> aborts turn first!
      gateNext = true;
      gateRun = makeDeferred();
      enteredGate = makeDeferred();
      const midTurnIdx = sse.events.length;
      const tMid = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${id}/input`,
        { text: "long running turn" },
      );
      await enteredGate.promise;

      const btwMid = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${id}/btw`,
        { question: "BTW_QUERY while running" },
      );
      assert.equal(btwMid.status, 200);
      assert.equal(btwMid.json.text, "btw-answer:42");

      // Undo while running aborts the active turn first (pushing the aborted turn's
      // record onto the undo stack and rewinding it), then a second undo rewinds the
      // earlier write turn and restores app.txt to v1!
      const undoRunningRes = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${id}/undo`,
        {},
      );
      assert.equal(undoRunningRes.status, 200);
      assert.ok(
        undoRunningRes.json.record,
        "undo should return the undone turn record",
      );
      assert.equal(undoRunningRes.json.session.running, false);
      const abortedMid = await sse.waitFor(
        (ev) =>
          ev.type === "turn.completed" &&
          (ev.data as any)?.turnId === tMid.json.turnId,
        midTurnIdx,
      );
      assert.equal((abortedMid.data as any).outcome, "aborted");

      // Now undo the file-writing turn and verify app.txt reverts to v1.
      const undoWriteRes = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${id}/undo`,
        {},
      );
      assert.equal(undoWriteRes.status, 200);
      assert.ok(undoWriteRes.json.record);
      assert.equal(readFileSync(join(ws1, "app.txt"), "utf8"), "v1\n");

      // Redo restores the undone write turn and app.txt returns to v2.
      const redoRestoreRes = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${id}/redo`,
        {},
      );
      assert.equal(redoRestoreRes.status, 200);
      assert.ok(
        redoRestoreRes.json.record,
        "redo should return restored record",
      );
      assert.equal(readFileSync(join(ws1, "app.txt"), "utf8"), "v2\n");

      // Also verify POST /redo while a turn is running aborts the active turn first!
      gateNext = true;
      gateRun = makeDeferred();
      enteredGate = makeDeferred();
      const redoTurnIdx = sse.events.length;
      const tBeforeRedo = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${id}/input`,
        { text: "turn before redo" },
      );
      await enteredGate.promise;

      const redoWhileRunning = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${id}/redo`,
        {},
      );
      assert.equal(redoWhileRunning.status, 200);
      assert.equal(redoWhileRunning.json.session.running, false);
      const abortedBeforeRedo = await sse.waitFor(
        (ev) =>
          ev.type === "turn.completed" &&
          (ev.data as any)?.turnId === tBeforeRedo.json.turnId,
        redoTurnIdx,
      );
      assert.equal((abortedBeforeRedo.data as any).outcome, "aborted");

      // 13 & 14. tree/label and tree/navigate
      const treeBefore = await jsonReq(
        daemon.port,
        password,
        "GET",
        `/api/sessions/${id}/tree`,
      );
      assert.equal(treeBefore.status, 200);
      const userEntries = (treeBefore.json.entries as any[]).filter(
        (e) => e.type === "user_message" && e.id,
      );
      assert.ok(
        userEntries.length >= 2,
        "expected multiple user_message tree entries",
      );
      const earlierEntryId = userEntries[0].id as string;

      const labelRes = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${id}/tree/label`,
        { entryId: earlierEntryId, label: "checkpoint-1" },
      );
      assert.equal(labelRes.status, 200);

      const navRes = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${id}/tree/navigate`,
        { entryId: earlierEntryId },
      );
      assert.equal(navRes.status, 200);
      if (navRes.json.session.goal) {
        await jsonReq(
          daemon.port,
          password,
          "POST",
          `/api/sessions/${id}/goal`,
          {
            action: "clear",
          },
        );
      }

      // 15 & 16. fork (201 + open) and clone (201 + open)
      const forkRes = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${id}/fork`,
        { entryId: earlierEntryId },
      );
      assert.equal(forkRes.status, 201);
      const forkedId = forkRes.json.session.id as string;
      assert.notEqual(forkedId, id);
      assert.ok(daemon.sessions.get(forkedId), "forked session must be open");
      const getForked = await jsonReq(
        daemon.port,
        password,
        "GET",
        `/api/sessions/${forkedId}`,
      );
      assert.equal(getForked.status, 200);

      const cloneRes = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${id}/clone`,
        {},
      );
      assert.equal(cloneRes.status, 201);
      const clonedId = cloneRes.json.session.id as string;
      assert.notEqual(clonedId, id);
      assert.ok(daemon.sessions.get(clonedId), "cloned session must be open");

      // 19 & 20. attachments upload, remove, and consumed-on-input
      const uploadRemove = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${id}/attachments`,
        {
          id: "att-del",
          name: "drop.txt",
          mime: "text/plain",
          data: Buffer.from("drop me").toString("base64"),
        },
      );
      assert.equal(uploadRemove.status, 200);
      assert.equal(uploadRemove.json.attachment.id, "att-del");
      assert.ok(existsSync(uploadRemove.json.attachment.path));

      const removed = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${id}/attachments/remove`,
        { path: uploadRemove.json.attachment.path },
      );
      assert.equal(removed.status, 200);
      assert.deepEqual(removed.json, { ok: true });
      assert.equal(existsSync(uploadRemove.json.attachment.path), false);

      const uploadKeep = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${id}/attachments`,
        {
          id: "att-keep",
          name: "notes.txt",
          mime: "text/plain",
          data: Buffer.from("attached payload").toString("base64"),
        },
      );
      assert.equal(uploadKeep.status, 200);
      const attPath = uploadKeep.json.attachment.path as string;

      const attIdx = sse.events.length;
      const promptsBeforeAtt1 = seenPrompts.length;
      const tAtt1 = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${id}/input`,
        { text: "check attachment" },
      );
      await sse.waitFor(
        (ev) =>
          ev.type === "turn.completed" &&
          (ev.data as any)?.turnId === tAtt1.json.turnId,
        attIdx,
      );
      const att1Prompts = seenPrompts.slice(promptsBeforeAtt1);
      assert.ok(
        att1Prompts.some(
          (p) => p.includes("check attachment") && p.includes(attPath),
        ),
        `first input after upload must receive staged attachment (${attPath}); got: ${JSON.stringify(att1Prompts)}`,
      );

      // Next input must NOT re-attach the already-consumed attachment.
      const attIdx2 = sse.events.length;
      const promptsBeforeAtt2 = seenPrompts.length;
      const tAtt2 = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${id}/input`,
        { text: "follow up without attachment" },
      );
      await sse.waitFor(
        (ev) =>
          ev.type === "turn.completed" &&
          (ev.data as any)?.turnId === tAtt2.json.turnId,
        attIdx2,
      );
      const att2Prompts = seenPrompts.slice(promptsBeforeAtt2);
      assert.equal(
        att2Prompts.some((p) => p.includes(attPath)),
        false,
        "consumed attachment must not be re-attached on subsequent inputs",
      );

      // 21. skill load (with extra prompt)
      const skillIdx = sse.events.length;
      const skillRes = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${id}/skill`,
        { name: "deploy-check", extra: "run deploy check" },
      );
      assert.equal(skillRes.status, 200);
      const skillTurn = await sse.waitFor(
        (ev) =>
          ev.type === "turn.started" &&
          (ev.data as any)?.input === "run deploy check",
        skillIdx,
      );
      await sse.waitFor(
        (ev) =>
          ev.type === "turn.completed" &&
          (ev.data as any)?.turnId === (skillTurn.data as any).turnId,
        skillIdx,
      );

      // 22. extension command
      const cmdRes = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${id}/commands/greet`,
        { args: "daemon" },
      );
      assert.equal(cmdRes.status, 200);
      assert.deepEqual(cmdRes.json, { output: "hello:daemon" });

      // 17. workspace change -> appends session_directory_changed
      const wsRes = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${id}/workspace`,
        { path: ws2 },
      );
      assert.equal(wsRes.status, 200);
      assert.equal(wsRes.json.session.workspace, ws2);

      // 18. resume -> appends session_resumed
      const resumeRes = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${id}/resume`,
        { from: "web-client" },
      );
      assert.equal(resumeRes.status, 200);
      assert.ok(
        resumeRes.json.events.some(
          (e: any) =>
            e.type === "session_directory_changed" && e.directory === ws2,
        ),
        "expected session_directory_changed in history",
      );
      assert.ok(
        resumeRes.json.events.some(
          (e: any) => e.type === "session_resumed" && e.from === "web-client",
        ),
        "expected session_resumed in history",
      );

      // 24. export in md, json, and html formats
      for (const format of ["md", "json", "html"] as const) {
        const expRes = await jsonReq(
          daemon.port,
          password,
          "POST",
          `/api/sessions/${id}/export`,
          { format, redact: true },
        );
        assert.equal(expRes.status, 200);
        assert.equal(expRes.json.filename, `atom-lite-${id}.${format}`);
        assert.equal(typeof expRes.json.content, "string");
        assert.ok(expRes.json.content.length > 0);
        if (format === "json") {
          const parsed = JSON.parse(expRes.json.content);
          assert.equal(parsed.session.id, id);
          assert.ok(Array.isArray(parsed.events));
        } else if (format === "html") {
          assert.match(expRes.json.content, /<html/i);
        }
      }

      // Bonus: PATCH /api/sessions/:id rename
      const renamed = await jsonReq(
        daemon.port,
        password,
        "PATCH",
        `/api/sessions/${id}`,
        { title: "Renamed Controls Session" },
      );
      assert.equal(renamed.status, 200);
      assert.equal(renamed.json.session.title, "Renamed Controls Session");
    } finally {
      gateRun.resolve();
      sse?.close();
      await daemon.close();
      writeUserConfig({});
    }
  });

  test("rewrite-prompt succeeds against a loopback OpenAI-compatible mock server", async () => {
    const password = "rewrite-ok-secret";
    const ws = makeTempDir("ws-rewrite-");

    // Local loopback-only mock OpenAI chat completions endpoint (zero external network).
    const mockLlm = createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        const body = JSON.stringify({
          id: "chatcmpl-mock",
          object: "chat.completion",
          created: 1700000000,
          model: "rewrite-m",
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: "Clean, concise rewritten prompt.",
              },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 6, total_tokens: 16 },
        });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(body);
      });
    });
    await new Promise<void>((r) => mockLlm.listen(0, "127.0.0.1", r));
    const mockPort = (mockLlm.address() as AddressInfo).port;

    writeUserConfig({
      providers: {
        localRewrite: {
          type: "openai-compatible",
          baseUrl: `http://127.0.0.1:${mockPort}/v1`,
          model: "rewrite-m",
          apiKey: "local-test-key",
        },
      },
      promptRewrite: {
        provider: "localRewrite",
        model: "rewrite-m",
      },
    });

    const daemon = await startDaemon({
      port: 0,
      password,
      workspace: ws,
      providerOverride: {
        id: "fake",
        async generate() {
          return textResponse("ok");
        },
      },
    });

    try {
      const created = await jsonReq(
        daemon.port,
        password,
        "POST",
        "/api/sessions",
        {
          workspace: ws,
          noTools: true,
        },
      );
      const id = created.json.session.id as string;

      const rewritten = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${id}/rewrite-prompt`,
        { draft: "uh fix the bug in foo.ts please" },
      );
      assert.equal(rewritten.status, 200);
      assert.deepEqual(rewritten.json, {
        text: "Clean, concise rewritten prompt.",
      });
    } finally {
      await daemon.close();
      mockLlm.closeAllConnections?.();
      await new Promise<void>((r) => mockLlm.close(() => r()));
      // Clear user config for subsequent tests.
      writeUserConfig({});
    }
  });

  test("enforces EVERY 409 turn_running guard message in the guard matrix", async () => {
    const password = "guard-matrix-secret";
    const ws = makeTempDir("ws-guard-");
    const wsOther = makeTempDir("ws-guard-other-");

    const entered = makeDeferred();
    const release = makeDeferred();

    const provider: ProviderAdapter = {
      id: "fake",
      async generate(request: ModelRequest): Promise<ModelResponse> {
        entered.resolve();
        await Promise.race([
          release.promise,
          new Promise<void>((res) => {
            if (request.signal?.aborted) res();
            request.signal?.addEventListener("abort", () => res(), {
              once: true,
            });
          }),
        ]);
        return textResponse("finished");
      },
    };

    const daemon = await startDaemon({
      port: 0,
      password,
      workspace: ws,
      providerOverride: provider,
    });

    try {
      const created = await jsonReq(
        daemon.port,
        password,
        "POST",
        "/api/sessions",
        {
          workspace: ws,
          tools: ["read"],
        },
      );
      assert.equal(created.status, 201);
      const id = created.json.session.id as string;

      // Start an active turn and wait until provider is paused mid-turn.
      const started = await jsonReq(
        daemon.port,
        password,
        "POST",
        `/api/sessions/${id}/input`,
        { text: "hold turn open" },
      );
      assert.equal(started.status, 200);
      await entered.promise;

      const guardCases: Array<{
        label: string;
        path: string;
        body: Record<string, unknown>;
        expectedMessage: string;
      }> = [
        {
          label: "edit-last-prompt",
          path: `/api/sessions/${id}/edit-last-prompt`,
          body: { text: "edited" },
          expectedMessage:
            "cannot edit the last prompt while a turn is running",
        },
        {
          label: "model",
          path: `/api/sessions/${id}/model`,
          body: { provider: "fake", model: "fake-v2" },
          expectedMessage: "cannot switch model while a turn is running",
        },
        {
          label: "agent",
          path: `/api/sessions/${id}/agent`,
          body: { name: null },
          expectedMessage: "cannot switch agent while a turn is running",
        },
        {
          label: "mode",
          path: `/api/sessions/${id}/mode`,
          body: { mode: "yolo" },
          expectedMessage: "cannot switch mode while a turn is running",
        },
        {
          label: "variant",
          path: `/api/sessions/${id}/variant`,
          body: { variant: "default" },
          expectedMessage: "cannot change variants while a turn is running",
        },
        {
          label: "codemode",
          path: `/api/sessions/${id}/codemode`,
          body: { mode: "hybrid" },
          expectedMessage: "cannot change codemode while a turn is running",
        },
        {
          label: "bash-only",
          path: `/api/sessions/${id}/bash-only`,
          body: { enabled: true },
          expectedMessage: "cannot change bash-only while a turn is running",
        },
        {
          label: "goal set",
          path: `/api/sessions/${id}/goal`,
          body: { action: "set", statement: "do x" },
          expectedMessage: "cannot update goal while a turn is running",
        },
        {
          label: "goal criteria",
          path: `/api/sessions/${id}/goal`,
          body: { action: "criteria", criteria: ["a"] },
          expectedMessage: "cannot update goal while a turn is running",
        },
        {
          label: "goal constraints",
          path: `/api/sessions/${id}/goal`,
          body: { action: "constraints", constraints: "c" },
          expectedMessage: "cannot update goal while a turn is running",
        },
        {
          label: "goal clear",
          path: `/api/sessions/${id}/goal`,
          body: { action: "clear" },
          expectedMessage: "cannot update goal while a turn is running",
        },
        {
          label: "goal complete",
          path: `/api/sessions/${id}/goal`,
          body: { action: "complete", force: true },
          expectedMessage: "cannot update goal while a turn is running",
        },
        {
          label: "compact",
          path: `/api/sessions/${id}/compact`,
          body: {},
          expectedMessage: "cannot compact while a turn is running",
        },
        {
          label: "rewrite-prompt",
          path: `/api/sessions/${id}/rewrite-prompt`,
          body: { draft: "draft" },
          expectedMessage: "cannot rewrite the prompt while a turn is running",
        },
        {
          label: "fork",
          path: `/api/sessions/${id}/fork`,
          body: { entryId: "entry-1" },
          expectedMessage: "cannot switch sessions while a turn is running",
        },
        {
          label: "clone",
          path: `/api/sessions/${id}/clone`,
          body: {},
          expectedMessage: "cannot switch sessions while a turn is running",
        },
        {
          label: "workspace",
          path: `/api/sessions/${id}/workspace`,
          body: { path: wsOther },
          expectedMessage: "cannot switch workspace while a turn is running",
        },
        {
          label: "skill",
          path: `/api/sessions/${id}/skill`,
          body: { name: "any-skill" },
          expectedMessage: "cannot load a skill while a turn is running",
        },
        {
          label: "tools toggle",
          path: `/api/tools/read/enabled`,
          body: { enabled: false, sessionId: id },
          expectedMessage: "cannot change tools while a turn is running",
        },
        {
          label: "lsp toggle",
          path: `/api/lsp`,
          body: { enabled: false },
          expectedMessage: "cannot change LSP while a turn is running",
        },
      ];

      for (const tc of guardCases) {
        const res = await jsonReq(
          daemon.port,
          password,
          "POST",
          tc.path,
          tc.body,
        );
        assert.equal(
          res.status,
          409,
          `[${tc.label}] expected HTTP 409, got ${res.status}: ${res.text}`,
        );
        assert.equal(
          res.json?.error?.code,
          "turn_running",
          `[${tc.label}] expected error code turn_running`,
        );
        assert.equal(
          res.json?.error?.message,
          tc.expectedMessage,
          `[${tc.label}] unexpected guard message`,
        );
      }
    } finally {
      release.resolve();
      await daemon.close();
    }
  });
});
