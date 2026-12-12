import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { formatGraderLine } from "./graders.js";
import { snapshotOf } from "./baseline.js";
import type { BaselineData, BaselineSnapshot } from "./baseline.js";
import type { EvalReport, EvalSuite } from "./types.js";

interface WriteArtifactsOptions {
  report: EvalReport;
  taskMessages: any[];
  outDir: string;
  baselineData: BaselineData;
  selectedSuite?: EvalSuite;
  writeBaseline?: boolean;
}

export function writeRunArtifacts({
  report,
  taskMessages,
  outDir,
  baselineData,
  selectedSuite,
  writeBaseline,
}: WriteArtifactsOptions): void {
  const tasks = report.tasks;
  const baselinePath = join(outDir, "baseline.json");
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, "report.json"), JSON.stringify(report, null, 2));
  // per-task logs
  tasks.forEach((t, i) => {
    const transcript = (taskMessages[i] ?? [])
      .map((m: any) => JSON.stringify(m))
      .join("\n");
    const graderLines = t.graders.map(formatGraderLine).join("\n");
    writeFileSync(
      join(outDir, `${t.name}.log`),
      `pass=${t.pass}\nscore=${t.score}\nturns=${t.turns}\ninput=${t.inputTokens}\noutput=${t.outputTokens}\nwallMs=${t.wallMs}\nerror=${t.error ?? ""}\ncheckOutput=${t.checkOutput ?? ""}\n--- graders ---\n${graderLines}\n--- transcript ---\n${transcript}\n`,
    );
  });

  // Stable, durable artifact tree for this run. Layout:
  //   <outDir>/runs/<runId>/report.json
  //   <outDir>/runs/<runId>/outcome-snapshot.json
  //   <outDir>/runs/<runId>/trials/<task>[--trial-N]/transcript.json
  //   <outDir>/runs/<runId>/trials/<task>[--trial-N]/graders.json
  const runDir = join(outDir, "runs", report.runId);
  const trialsRoot = join(runDir, "trials");
  mkdirSync(trialsRoot, { recursive: true });
  writeFileSync(join(runDir, "report.json"), JSON.stringify(report, null, 2));
  writeFileSync(
    join(runDir, "outcome-snapshot.json"),
    JSON.stringify(
      {
        runId: report.runId,
        suite: report.suite,
        provider: report.provider,
        model: report.model,
        startedAt: report.startedAt,
        finishedAt: report.finishedAt,
        outcomes: tasks.map((t) => ({
          name: t.name,
          trialIndex: t.trialIndex,
          pass: t.pass,
          score: t.score,
          error: t.error,
          checkOutput: t.checkOutput,
        })),
      },
      null,
      2,
    ),
  );
  tasks.forEach((t, i) => {
    const label =
      (t.trialCount ?? 1) > 1 ? `${t.name}--trial-${t.trialIndex}` : t.name;
    const trialDir = join(trialsRoot, label);
    mkdirSync(trialDir, { recursive: true });
    writeFileSync(
      join(trialDir, "transcript.json"),
      JSON.stringify(taskMessages[i] ?? [], null, 2),
    );
    writeFileSync(
      join(trialDir, "graders.json"),
      JSON.stringify(
        {
          name: t.name,
          trialIndex: t.trialIndex,
          pass: t.pass,
          score: t.score,
          checkOutput: t.checkOutput,
          graders: t.graders,
        },
        null,
        2,
      ),
    );
  });
  // Pointer to the most recent run, so review needs no run id.
  writeFileSync(
    join(outDir, "latest.json"),
    JSON.stringify({ runId: report.runId }, null, 2),
  );

  // Writing a baseline is opt-in. With --suite, only that suite's snapshot is
  // written (other stored suites stay untouched); without it, the legacy
  // per-suite behavior is preserved for compatibility.
  if (writeBaseline) {
    const suites: Partial<Record<EvalSuite, BaselineSnapshot>> = {
      ...baselineData.suites,
    };
    if (selectedSuite) {
      // Scope the write to the selected suite only. A legacy shared baseline
      // is not promoted into any other suite by a suite-scoped write.
      suites[selectedSuite] = snapshotOf(
        report,
        report.tasks.filter((t) => t.suite === selectedSuite),
      );
    } else {
      // No --suite: keep writing one snapshot per suite present in the run.
      // A legacy shared baseline seeds any suite without a stored snapshot.
      if (baselineData.legacy) {
        if (!suites.regression) suites.regression = baselineData.legacy;
        if (!suites.capability) suites.capability = baselineData.legacy;
      }
      for (const suite of ["regression", "capability"] as EvalSuite[]) {
        const suiteTasks = report.tasks.filter((t) => t.suite === suite);
        if (suiteTasks.length) {
          suites[suite] = snapshotOf(report, suiteTasks);
        }
      }
    }
    writeFileSync(
      baselinePath,
      JSON.stringify({ version: 1, suites }, null, 2),
    );
  }
}
