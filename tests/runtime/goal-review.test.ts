// Contract: verdict validation is a pure deterministic gate for PROMISE-DONE,
// and the work fingerprint is a stable hash of the changed work product.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildGoalReviewPacket,
  captureGitHeadAsync,
  collectChangeEvidenceAsync,
  computeWorkFingerprint,
  computeWorkFingerprintAsync,
  parseGoalVerdict,
  runGoalChecks,
  validateGoalVerdict,
} from "../../dist/runtime/goal-review.js";
import { GoalStore } from "../../dist/runtime/goal.js";

const CRITERIA = ["tests pass", "docs updated"];

function passingCriteria() {
  return [
    { criterion: "tests pass", met: true, evidence: "npm test output" },
    { criterion: "docs updated", met: true, evidence: "README.md:12" },
  ];
}

test("validator accepts a well-formed pass", () => {
  const result = validateGoalVerdict(
    {
      verdict: "PROMISE-DONE",
      criteria: passingCriteria(),
      findings: [],
      summary: "done",
    },
    CRITERIA,
  );
  assert.equal(result.verdict, "PROMISE-DONE");
  assert.equal(result.reason, undefined);
  assert.equal(result.summary, "done");
  assert.equal(result.criteria.length, 2);
});

test("validator accepts a pass with only advisory findings", () => {
  const result = validateGoalVerdict(
    {
      verdict: "PROMISE-DONE",
      criteria: passingCriteria(),
      findings: [
        { severity: "P2", issue: "minor nit" },
        {
          severity: "p3",
          file: "src/x.ts",
          line: 2.9,
          issue: "  tidy up  ",
        },
        { severity: "P3", issue: "   " },
      ],
      summary: "done",
    },
    CRITERIA,
  );
  assert.equal(result.verdict, "PROMISE-DONE");
  assert.equal(result.findings.length, 2);
  assert.deepEqual(result.findings[1], {
    severity: "P3",
    file: "src/x.ts",
    line: 2,
    issue: "tidy up",
  });
});

test("validator downgrades a pass with a finding severity it cannot read", () => {
  const result = validateGoalVerdict(
    {
      verdict: "PROMISE-DONE",
      criteria: passingCriteria(),
      findings: [{ severity: "blocker", issue: "broken" }],
      summary: "done",
    },
    CRITERIA,
  );
  assert.equal(result.verdict, "INCONCLUSIVE");
  assert.match(result.reason ?? "", /invalid severity/);
});

test("validator downgrades a pass with blocking findings", () => {
  for (const severity of ["P0", "P1"] as const) {
    const result = validateGoalVerdict(
      {
        verdict: "PROMISE-DONE",
        criteria: passingCriteria(),
        findings: [{ severity, issue: "broken" }],
        summary: "done",
      },
      CRITERIA,
    );
    assert.equal(result.verdict, "INCONCLUSIVE");
    assert.equal(result.reason, "blocking findings present");
  }
});

test("validator downgrades a pass missing a criterion entry", () => {
  const result = validateGoalVerdict(
    {
      verdict: "PROMISE-DONE",
      criteria: [{ criterion: "tests pass", met: true, evidence: "output" }],
      findings: [],
      summary: "done",
    },
    CRITERIA,
  );
  assert.equal(result.verdict, "INCONCLUSIVE");
  assert.equal(result.reason, "missing criterion entry: docs updated");
});

test("validator downgrades a pass with an unmet criterion", () => {
  const result = validateGoalVerdict(
    {
      verdict: "PROMISE-DONE",
      criteria: [
        { criterion: "tests pass", met: true, evidence: "output" },
        { criterion: "docs updated", met: false, evidence: "README.md" },
      ],
      findings: [],
      summary: "done",
    },
    CRITERIA,
  );
  assert.equal(result.verdict, "INCONCLUSIVE");
  assert.equal(result.reason, "criterion not met: docs updated");
});

test("validator downgrades a pass with empty evidence", () => {
  const result = validateGoalVerdict(
    {
      verdict: "PROMISE-DONE",
      criteria: [
        { criterion: "tests pass", met: true, evidence: "  " },
        { criterion: "docs updated", met: true, evidence: "README.md" },
      ],
      findings: [],
      summary: "done",
    },
    CRITERIA,
  );
  assert.equal(result.verdict, "INCONCLUSIVE");
  assert.equal(result.reason, "criterion lacks evidence: tests pass");
});

test("validator classifies malformed output as inconclusive", () => {
  for (const raw of [null, undefined, "nope", 42, []] as const) {
    const result = validateGoalVerdict(raw, CRITERIA);
    assert.equal(result.verdict, "INCONCLUSIVE");
    assert.equal(result.reason, "reviewer output was not a verdict object");
    assert.deepEqual(result.criteria, []);
    assert.deepEqual(result.findings, []);
    assert.equal(result.summary, "");
  }
});

test("validator classifies unknown verdict tokens as inconclusive", () => {
  const result = validateGoalVerdict(
    {
      verdict: "MAYBE",
      criteria: passingCriteria(),
      findings: [],
      summary: "?",
    },
    CRITERIA,
  );
  assert.equal(result.verdict, "INCONCLUSIVE");
  assert.equal(result.reason, "unknown verdict token");
});

test("duplicate criterion entries are contradictory and never pass", () => {
  const result = validateGoalVerdict(
    {
      verdict: "PROMISE-DONE",
      criteria: [
        { criterion: "Tests pass", met: false, evidence: "" },
        { criterion: "tests  pass", met: true, evidence: "output" },
        { criterion: "docs updated", met: true, evidence: "README.md" },
      ],
      findings: [],
      summary: "done",
    },
    CRITERIA,
  );
  assert.equal(result.verdict, "INCONCLUSIVE");
  assert.match(result.reason ?? "", /duplicate criterion/);
});

test("multiple verdict objects in one output parse to null", () => {
  const output = [
    JSON.stringify({
      verdict: "NOT-YET",
      criteria: [],
      findings: [],
      summary: "a",
    }),
    JSON.stringify({
      verdict: "PROMISE-DONE",
      criteria: [],
      findings: [],
      summary: "b",
    }),
  ].join("\n");
  assert.equal(parseGoalVerdict(output), null);
  const validated = validateGoalVerdict(parseGoalVerdict(output), CRITERIA);
  assert.equal(validated.verdict, "INCONCLUSIVE");
});

test("NOT-YET without findings synthesizes one finding per unmet criterion", () => {
  const result = validateGoalVerdict(
    {
      verdict: "NOT-YET",
      criteria: [{ criterion: "tests pass", met: true, evidence: "output" }],
      findings: [],
      summary: "not yet",
    },
    CRITERIA,
  );
  assert.equal(result.verdict, "NOT-YET");
  assert.deepEqual(result.findings, [
    {
      severity: "P2",
      issue: "Criterion not met: docs updated",
      fix: "Fix the work for this criterion and present verifiable evidence.",
    },
  ]);

  const missing = validateGoalVerdict(
    { verdict: "NOT-YET", criteria: [], findings: [], summary: "not yet" },
    CRITERIA,
  );
  assert.equal(missing.findings.length, 2);
  assert.equal(missing.findings[0]?.issue, "Criterion not met: tests pass");
  assert.equal(missing.findings[1]?.issue, "Criterion not met: docs updated");
});

test("NOT-YET with all criteria met synthesizes a generic finding", () => {
  const result = validateGoalVerdict(
    {
      verdict: "NOT-YET",
      criteria: passingCriteria(),
      findings: [],
      summary: "not yet",
    },
    CRITERIA,
  );
  assert.equal(result.verdict, "NOT-YET");
  assert.deepEqual(result.findings, [
    {
      severity: "P2",
      issue: "Reviewer returned NOT-YET without findings",
      fix: "Re-check the work against the criteria and restate evidence.",
    },
  ]);
});

test("NOT-YET keeps reviewer findings as supplied", () => {
  const result = validateGoalVerdict(
    {
      verdict: "NOT-YET",
      criteria: passingCriteria(),
      findings: [{ severity: "P1", issue: "docs missing section" }],
      summary: "not yet",
    },
    CRITERIA,
  );
  assert.equal(result.verdict, "NOT-YET");
  assert.deepEqual(result.findings, [
    { severity: "P1", issue: "docs missing section" },
  ]);
});

test("INCONCLUSIVE passes through with normalized fields", () => {
  const result = validateGoalVerdict(
    {
      verdict: "inconclusive",
      criteria: [{ criterion: "tests pass", met: false, evidence: "" }],
      findings: [{ severity: "p3", issue: "unverified" }],
      summary: "  cannot tell  ",
    },
    CRITERIA,
  );
  assert.equal(result.verdict, "INCONCLUSIVE");
  assert.equal(result.reason, undefined);
  assert.equal(result.summary, "cannot tell");
  assert.deepEqual(result.findings, [{ severity: "P3", issue: "unverified" }]);
});

test("parseGoalVerdict extracts the verdict object amid prose", () => {
  const output = [
    "I checked {some notes} and the workspace.",
    '{"verdict":"NOT-YET","summary":"no"}',
    'trailing {"other":true} prose',
  ].join("\n");
  assert.deepEqual(parseGoalVerdict(output), {
    verdict: "NOT-YET",
    summary: "no",
  });

  const twoVerdicts = parseGoalVerdict(
    '{"verdict":"NOT-YET"} middle {"verdict":"PROMISE-DONE","summary":"ok"}',
  );
  assert.equal(twoVerdicts, null);

  const bracesInStrings = parseGoalVerdict(
    'prefix {"verdict":"PROMISE-DONE","summary":"use {x} here"} suffix',
  );
  assert.deepEqual(bracesInStrings, {
    verdict: "PROMISE-DONE",
    summary: "use {x} here",
  });

  assert.equal(parseGoalVerdict("no json here"), null);
  assert.deepEqual(parseGoalVerdict('{"note":"only"}'), { note: "only" });
});

test("buildGoalReviewPacket copies goal and evidence", () => {
  const store = new GoalStore();
  store.set("Ship it");
  store.setCriteria(["tests pass"]);
  store.setConstraints("no new dependencies");
  const packet = buildGoalReviewPacket({
    goal: store.get()!,
    finalClaim: "all done",
    changeEvidence: "src/x.ts changed",
  });
  assert.equal(packet.statement, "Ship it");
  assert.deepEqual(packet.criteria, ["tests pass"]);
  assert.equal(packet.constraints, "no new dependencies");
  assert.equal(packet.finalClaim, "all done");
  assert.equal(packet.changeEvidence, "src/x.ts changed");
  packet.criteria.push("extra");
  assert.deepEqual(store.get()?.criteria, ["tests pass"]);
});

test("work fingerprint is stable and content-sensitive outside git", () => {
  const dir = mkdtempSync(join(tmpdir(), "goal-fingerprint-"));
  const file = join(dir, "a.txt");
  writeFileSync(file, "one");
  const first = computeWorkFingerprint(dir, [file]);
  assert.match(first, /^[0-9a-f]{64}$/);
  assert.equal(computeWorkFingerprint(dir, [file]), first);
  writeFileSync(file, "two");
  assert.notEqual(computeWorkFingerprint(dir, [file]), first);

  const relative = computeWorkFingerprint(dir, ["a.txt"]);
  assert.equal(computeWorkFingerprint(dir, ["a.txt"]), relative);
});

test("work fingerprint tracks untracked files in a git workspace", () => {
  const version = spawnSync("git", ["--version"], { encoding: "utf8" });
  if (version.status !== 0) return;
  const dir = mkdtempSync(join(tmpdir(), "goal-fingerprint-git-"));
  const run = (...args: string[]) =>
    spawnSync("git", ["-C", dir, ...args], { encoding: "utf8" });
  assert.equal(run("init", "-q").status, 0);
  const file = join(dir, "a.txt");
  writeFileSync(file, "one");
  const first = computeWorkFingerprint(dir);
  assert.match(first, /^[0-9a-f]{64}$/);
  assert.equal(computeWorkFingerprint(dir), first);
  writeFileSync(file, "two");
  assert.notEqual(computeWorkFingerprint(dir), first);
});

test("work fingerprint and change evidence track commits between review rounds", async () => {
  const version = spawnSync("git", ["--version"], { encoding: "utf8" });
  if (version.status !== 0) return;
  const dir = mkdtempSync(join(tmpdir(), "goal-fingerprint-commit-"));
  const run = (...args: string[]) =>
    spawnSync("git", ["-C", dir, ...args], { encoding: "utf8" });
  assert.equal(run("init", "-q").status, 0);
  run("config", "user.email", "test@example.com");
  run("config", "user.name", "Test User");
  writeFileSync(join(dir, "app.txt"), "v1\n");
  run("add", "app.txt");
  assert.equal(run("commit", "-q", "-m", "initial").status, 0);

  const baseHead = await captureGitHeadAsync(dir);
  assert.ok(baseHead);
  const fp1 = await computeWorkFingerprintAsync(dir, [], { baseHead });

  // Commit a fix so working tree is completely clean again.
  writeFileSync(join(dir, "app.txt"), "v2-fixed\n");
  run("add", "app.txt");
  assert.equal(run("commit", "-q", "-m", "fix bug").status, 0);

  const fp2 = await computeWorkFingerprintAsync(dir, [], { baseHead });
  assert.notEqual(
    fp2,
    fp1,
    "committing between rounds must change fingerprint",
  );
  assert.notEqual(computeWorkFingerprint(dir, [], baseHead), fp1);

  const ev = await collectChangeEvidenceAsync(dir, [], { baseHead });
  assert.ok(ev.currentHead && ev.currentHead !== baseHead);
  assert.match(ev.changeEvidence, /fix bug/);
  assert.match(ev.changeEvidence, /\+v2-fixed/);
});

test("validator matches criteria by stable id as well as text", () => {
  const expected = [
    { id: "c1", text: "All unit tests pass without regressions" },
    { id: "c2", text: "Documentation is updated" },
  ];
  const result = validateGoalVerdict(
    {
      verdict: "PROMISE-DONE",
      criteria: [
        { id: "c1", met: true, evidence: "Tier-1 npm test exit 0" },
        {
          id: "c2",
          criterion: "docs updated",
          met: true,
          evidence: "docs/goals.md:10",
        },
      ],
      findings: [],
      summary: "verified by id",
    },
    expected,
  );
  assert.equal(result.verdict, "PROMISE-DONE");
});

test("runGoalChecks executes Tier-1 command criteria and streams results", async () => {
  const dir = mkdtempSync(join(tmpdir(), "goal-checks-"));
  const store = new GoalStore();
  store.set("Ship it", {
    criteria: [
      {
        text: "echo ok",
        check: { kind: "command", command: "echo check-pass" },
      },
      {
        text: "must fail",
        check: { kind: "command", command: "echo check-boom >&2; exit 2" },
      },
      { text: "semantic only" },
    ],
  });
  const started: string[] = [];
  const finished: string[] = [];
  const res = await runGoalChecks({
    workspace: dir,
    items: store.get()!.items,
    signal: new AbortController().signal,
    onCriterionStart: (item) => started.push(item.id),
    onCriterionResult: (item, r) => finished.push(`${item.id}:${r.passed}`),
  });
  assert.equal(res.ranCount, 2);
  assert.equal(res.allPassed, false);
  assert.deepEqual(started, ["c1", "c2"]);
  assert.deepEqual(finished, ["c1:true", "c2:false"]);
  assert.equal(res.results[0]?.exitCode, 0);
  assert.match(res.results[0]?.outputTail ?? "", /check-pass/);
  assert.equal(res.results[1]?.exitCode, 2);
  assert.match(res.results[1]?.outputTail ?? "", /check-boom/);
});

test("validator rejects cross-aliased criterion entry attempting to satisfy two criteria at once", () => {
  const result = validateGoalVerdict(
    {
      verdict: "PROMISE-DONE",
      criteria: [
        {
          id: "c2",
          criterion: "tests pass",
          met: true,
          evidence: "only one crafted entry",
        },
      ],
      findings: [],
      summary: "crafted",
    },
    [
      { id: "c1", text: "tests pass" },
      { id: "c2", text: "docs updated" },
    ],
  );
  assert.equal(result.verdict, "INCONCLUSIVE");
  assert.match(result.reason ?? "", /ambiguous criterion entry/);
});

test("computeWorkFingerprintAsync hashes full file contents beyond 512 KiB", async () => {
  const dir = mkdtempSync(join(tmpdir(), "goal-large-fp-"));
  const bigFile = join(dir, "big.bin");
  const prefix = "a".repeat(600 * 1024);
  writeFileSync(bigFile, prefix + "tail-v1");
  const fp1 = await computeWorkFingerprintAsync(dir, [bigFile]);
  writeFileSync(bigFile, prefix + "tail-v2");
  const fp2 = await computeWorkFingerprintAsync(dir, [bigFile]);
  assert.notEqual(
    fp2,
    fp1,
    "edits beyond 512 KiB must still change the work fingerprint",
  );
});

test("runGoalChecks escalates to SIGKILL when a timed-out check ignores SIGTERM", async () => {
  if (process.platform === "win32") return;
  const dir = mkdtempSync(join(tmpdir(), "goal-check-sigkill-"));
  const store = new GoalStore();
  store.set("Timeout test", {
    criteria: [
      {
        text: "ignores sigterm",
        check: {
          kind: "command",
          command: "trap '' TERM; sleep 30",
          timeoutMs: 120,
        },
      },
    ],
  });
  const started = Date.now();
  const res = await runGoalChecks({
    workspace: dir,
    items: store.get()!.items,
    signal: new AbortController().signal,
  });
  const elapsed = Date.now() - started;
  assert.equal(res.allPassed, false);
  assert.equal(res.results[0]?.timedOut, true);
  assert.ok(
    elapsed < 5_000,
    `expected bounded escalation kill, took ${elapsed}ms`,
  );
});
