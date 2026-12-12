// Contract: compaction produces a validated memory checkpoint, retries once
// with a nudge when headings are missing, records versioned checkpoint data,
// and keeps the tail user-aligned and token-bounded.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ContextManager } from "../../dist/context/manager.js";
import { SUMMARY_HEADINGS } from "../../dist/context/checkpoint.js";
import { skillCacheSignature } from "../../dist/skills/registry.js";

const VALID_SUMMARY = SUMMARY_HEADINGS.map((h) => `${h}\n- value`).join("\n\n");

function manager(dir: string, responses: any[]): any {
  const requests: any[] = [];
  const cm = new ContextManager({
    systemPrompt: "system",
    maxInputTokens: null,
    reserveOutputTokens: 10,
    compactAtPercent: 85,
    maxProjectInstructionBytes: 30000,
    provider: {
      id: "test-provider",
      generate: async (req: any) => {
        requests.push(req);
        const text = responses.shift() ?? VALID_SUMMARY;
        if (typeof text === "string" && text.startsWith("THROW:")) {
          throw new Error(text.slice(6));
        }
        return {
          message: {
            role: "assistant",
            content: [{ type: "text", text }],
          },
          toolCalls: [],
          finishReason: "stop",
          usage: { input: 100, output: 20 },
        };
      },
    } as any,
    model: "test-model",
    userInstructionsPath: join(dir, "user-AGENTS.md"),
  });
  return { cm, requests };
}

function history(): any[] {
  return Array.from({ length: 10 }, (_, i) => ({
    role: i % 2 === 0 ? "user" : "assistant",
    content: [{ type: "text", text: `msg ${i}` }],
  }));
}

test("compaction prompt retains open tasks and verification", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-context-"));
  const { cm, requests } = manager(dir, []);
  cm.setForceCompact(true);
  await cm.build(dir, history());
  assert.ok(requests.length > 0);
  const prompt = JSON.stringify(requests[0].messages);
  assert.match(prompt, /every user-assigned task/);
  assert.match(prompt, /Never drop an open task/);
});

test("a malformed summary gets exactly one corrective prompt", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-context-"));
  const { cm, requests } = manager(dir, [
    "## Objective\nonly one",
    VALID_SUMMARY,
  ]);
  cm.setForceCompact(true);
  await cm.build(dir, history());
  assert.equal(requests.length, 2);
  assert.match(
    JSON.stringify(requests[1].messages),
    /nudge|required headings/i,
  );
  assert.equal(cm.consumeCompactionFailure(), null);
  assert.match(cm.getSessionMemory() ?? "", /## Objective/);
});

test("a second malformed summary keeps prior memory and reports failure", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-context-"));
  const { cm } = manager(dir, ["bad", "still bad"]);
  cm.setSessionMemory("## Objective\nkeep me", 3);
  cm.setForceCompact(true);
  await cm.build(dir, history());
  assert.match(cm.consumeCompactionFailure() ?? "", /heading/i);
  assert.equal(cm.getSessionMemory(), "## Objective\nkeep me");
});

test("a completed compaction exposes a versioned checkpoint", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-context-"));
  const { cm } = manager(dir, []);
  cm.setForceCompact(true);
  await cm.build(dir, history());
  const checkpoint = cm.getLastCompactionCheckpoint();
  assert.equal(checkpoint.schemaVersion, 1);
  assert.equal(checkpoint.summary, VALID_SUMMARY);
  assert.equal(checkpoint.strategy, "summary");
  assert.ok(checkpoint.coveredCount > 0);
  assert.ok(checkpoint.keptCount > 0);
  assert.equal(checkpoint.model, "test-model");
  assert.equal(checkpoint.usage.input, 100);
});

test("an oversized summary request is retried with a smaller request", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-context-"));
  const { cm, requests } = manager(dir, [
    "THROW:context length exceeded",
    VALID_SUMMARY,
  ]);
  cm.setForceCompact(true);
  await cm.build(dir, history());
  assert.equal(requests.length, 2);
  assert.match(JSON.stringify(requests[1].messages), /\[truncated\]/);
});

test("a transient provider failure is retried once", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-context-"));
  const { cm, requests } = manager(dir, [
    "THROW:transient provider error",
    VALID_SUMMARY,
  ]);
  cm.setForceCompact(true);
  await cm.build(dir, history());
  assert.equal(requests.length, 2);
  assert.equal(cm.consumeCompactionFailure(), null);
  assert.match(cm.getSessionMemory() ?? "", /## Objective/);
});

function hardLimitManager(dir: string, summarizerCalls: { count: number }) {
  const cm = new ContextManager({
    systemPrompt: "system",
    maxInputTokens: 1000,
    reserveOutputTokens: 0,
    compactAtPercent: 50,
    maxProjectInstructionBytes: 30000,
    provider: {
      id: "test-provider",
      generate: async () => {
        summarizerCalls.count++;
        return {
          message: {
            role: "assistant",
            content: [{ type: "text", text: VALID_SUMMARY }],
          },
          toolCalls: [],
          finishReason: "stop",
        };
      },
    } as any,
    model: "test-model",
    userInstructionsPath: join(dir, "missing-AGENTS.md"),
    compactionStrategy: "summary",
  });
  (cm as any).skillCache = {
    workspace: dir,
    signature: skillCacheSignature(dir),
    index: "",
  };
  return cm;
}

function sizedHistory(count: number, size = 400): any[] {
  return Array.from({ length: count }, (_, i) => ({
    role: i % 2 === 0 ? "user" : "assistant",
    content: [{ type: "text", text: `message ${i} ${"x".repeat(size)}` }],
  }));
}

test("threshold-triggered compaction defers below the hard limit", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-defer-"));
  const summarizerCalls = { count: 0 };
  const cm = hardLimitManager(dir, summarizerCalls);
  const history = sizedHistory(6);

  const built = await cm.build(dir, history);

  assert.equal(summarizerCalls.count, 0, "no summarizer call below hard limit");
  assert.equal(cm.consumeCompaction(), false);
  assert.ok(Array.isArray(built) && built.length > 0, "usable message list");
  assert.ok(JSON.stringify(built).includes("message 0"));
  assert.ok(JSON.stringify(built).includes("message 5"));
});

test("compaction still happens at the hard limit", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-hard-"));
  const summarizerCalls = { count: 0 };
  const cm = hardLimitManager(dir, summarizerCalls);
  const history = sizedHistory(9);

  await cm.build(dir, history);

  assert.ok(summarizerCalls.count > 0, "summarizer called at hard limit");
  assert.equal(cm.consumeCompaction(), true);
  const checkpoint = cm.getLastCompactionCheckpoint();
  assert.ok(checkpoint);
  assert.equal(checkpoint.coveredCount + checkpoint.keptCount, history.length);
  assert.equal(cm.getSessionMemory(), VALID_SUMMARY);
});

test("forced compaction still compacts below the hard limit", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-force-"));
  const summarizerCalls = { count: 0 };
  const cm = hardLimitManager(dir, summarizerCalls);
  cm.setForceCompact(true);

  await cm.build(dir, sizedHistory(4));

  assert.ok(summarizerCalls.count > 0, "forced compaction summarizes");
  assert.equal(cm.consumeCompaction(), true);
});

test("periodic compaction still compacts below the hard limit", async () => {
  const dir = mkdtempSync(join(tmpdir(), "atom-periodic-"));
  const summarizerCalls = { count: 0 };
  const periodic = new ContextManager({
    systemPrompt: "system",
    maxInputTokens: 1000,
    reserveOutputTokens: 0,
    compactAtPercent: 50,
    maxProjectInstructionBytes: 30000,
    compactEveryNTurns: 1,
    provider: {
      id: "test-provider",
      generate: async () => {
        summarizerCalls.count++;
        return {
          message: {
            role: "assistant",
            content: [{ type: "text", text: VALID_SUMMARY }],
          },
          toolCalls: [],
          finishReason: "stop",
        };
      },
    } as any,
    model: "test-model",
    userInstructionsPath: join(dir, "missing-AGENTS.md"),
    compactionStrategy: "summary",
  });
  (periodic as any).skillCache = {
    workspace: dir,
    signature: skillCacheSignature(dir),
    index: "",
  };

  await periodic.build(dir, sizedHistory(4));

  assert.ok(summarizerCalls.count > 0, "periodic compaction summarizes");
  assert.equal(periodic.consumeCompaction(), true);
});
