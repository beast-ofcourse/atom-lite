// Reports test files that exceed the speed budgets in tests/README.md.
// Use with: node --test --test-reporter=./scripts/test-budget-reporter.mjs ...
import { relative } from "node:path";

const UNIT_BUDGET_MS = 2000;
const INTEGRATION_BUDGET_MS = 5000;
const E2E_BUDGET_MS = 30000;

function relativeFile(file) {
  return relative(process.cwd(), file).replaceAll("\\", "/");
}

function budgetFor(rel) {
  return rel.startsWith("tests/e2e/")
    ? { layer: "e2e", budgetMs: E2E_BUDGET_MS }
    : { layer: "unit/integration", budgetMs: INTEGRATION_BUDGET_MS };
}

export default async function* testBudgetReporter(source) {
  const files = new Map();
  const failures = [];
  for await (const event of source) {
    if (event.type !== "test:complete" && event.type !== "test:fail") continue;
    const data = event.data;
    if (!data?.file) continue;
    const rel = relativeFile(data.file);
    const isFileEntry = data.name === rel;
    if (event.type === "test:fail") {
      failures.push({ rel, name: data.name, error: data.details?.error });
    }
    if (!isFileEntry) continue;
    files.set(rel, {
      ...budgetFor(rel),
      durationMs: data.details?.duration_ms ?? 0,
    });
  }
  const overBudget = [...files.entries()]
    .filter(([, entry]) => entry.durationMs > entry.budgetMs)
    .sort((a, b) => b[1].durationMs - a[1].durationMs);
  for (const failure of failures) {
    process.stderr.write(
      `FAIL ${failure.rel} :: ${failure.name}: ${failure.error?.message ?? ""}\n`,
    );
  }
  process.stdout.write(
    `test budgets: ${files.size} files, ${overBudget.length} over budget ` +
      `(unit < ${UNIT_BUDGET_MS} ms, integration ${INTEGRATION_BUDGET_MS} ms, e2e ${E2E_BUDGET_MS} ms)\n`,
  );
  for (const [rel, entry] of overBudget) {
    process.stdout.write(
      `  ${Math.round(entry.durationMs)} ms > ${entry.budgetMs} ms  ${rel} (${entry.layer})\n`,
    );
  }
  if (overBudget.length > 0 || failures.length > 0) process.exitCode = 1;
}
